import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { z } from "zod";
import type Anthropic from "@anthropic-ai/sdk";
import { PACKAGE_ROOT } from "./config.js";

type Tool = Anthropic.Beta.BetaTool;

const MAX_TOOL_OUTPUT_CHARACTERS = 30_000;
const MAX_SEARCH_MATCHES = 300;
const IGNORED_DIRECTORIES = new Set(["node_modules", ".git", "dist", "build", ".next", ".turbo", "coverage", ".cache", ".vercel"]);

export const READ_ONLY_TOOLS = new Set(["read_file", "list_files", "search", "explore"]);

export const TOOL_DEFINITIONS: Tool[] = [
  {
    name: "read_file",
    description:
      "Read a text file from the project. Returns the contents with line numbers. Use offset/limit (1-based line numbers) for large files.",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path relative to the project root" },
        offset: { type: "integer", description: "First line to read (1-based)" },
        limit: { type: "integer", description: "Maximum number of lines" },
      },
      required: ["path"],
    },
  },
  {
    name: "list_files",
    description:
      "List files under a directory in the project (recursive, skips node_modules/.git/build output). Optionally filter with a glob-like pattern such as '**/*.tsx'.",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Directory relative to the project root. Defaults to the root." },
        pattern: { type: "string", description: "Optional filter, e.g. '*.tsx' or 'src/**/*.css'" },
      },
      required: [],
    },
  },
  {
    name: "search",
    description:
      "Search file contents in the project with a regular expression. Returns matching lines as path:line: text.",
    input_schema: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "JavaScript regular expression" },
        path: { type: "string", description: "Directory to search. Defaults to the project root." },
        file_pattern: { type: "string", description: "Optional file filter, e.g. '*.ts'" },
      },
      required: ["pattern"],
    },
  },
  {
    name: "write_file",
    description:
      "Create a new file or overwrite an existing one with the given contents. Prefer edit_file for small changes to existing files.",
    eager_input_streaming: true,
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path relative to the project root" },
        content: { type: "string", description: "Full file contents" },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "edit_file",
    description:
      "Replace an exact string in a file. old_string must appear exactly once unless replace_all is true. Include enough surrounding context to make it unique.",
    eager_input_streaming: true,
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string" },
        old_string: { type: "string" },
        new_string: { type: "string" },
        replace_all: { type: "boolean" },
      },
      required: ["path", "old_string", "new_string"],
    },
  },
  {
    name: "run_command",
    description:
      "Run a shell command in the project root (e.g. pnpm test, pnpm exec tsc --noEmit, pnpm lint). Use the project's package manager. The user approves each command. Output is truncated if long. Do not start long-running dev servers.",
    input_schema: {
      type: "object",
      properties: {
        command: { type: "string" },
        timeout_seconds: { type: "integer", description: "Default 120, max 600" },
      },
      required: ["command"],
    },
  },
  {
    name: "explore",
    description:
      "Hand a read-only research question to a cheaper, faster model that can read and search the project, and get back a concise summary. Use it for broad questions like 'how is routing set up?' or 'find every place that uses the Button component', so large file reads don't fill this conversation.",
    input_schema: {
      type: "object",
      properties: {
        question: { type: "string", description: "What to find out, with any hints about where to look" },
      },
      required: ["question"],
    },
  },
];

export const TOOL_INPUT_SCHEMAS: Record<string, z.ZodTypeAny> = {
  read_file: z.object({ path: z.string(), offset: z.number().int().optional(), limit: z.number().int().optional() }),
  list_files: z.object({ path: z.string().optional(), pattern: z.string().optional() }),
  search: z.object({ pattern: z.string(), path: z.string().optional(), file_pattern: z.string().optional() }),
  write_file: z.object({ path: z.string(), content: z.string() }),
  edit_file: z.object({
    path: z.string(),
    old_string: z.string(),
    new_string: z.string(),
    replace_all: z.boolean().optional(),
  }),
  run_command: z.object({ command: z.string(), timeout_seconds: z.number().int().optional() }),
  explore: z.object({ question: z.string() }),
};

export class ToolError extends Error {}

function leavesDirectory(pathFromDirectory: string): boolean {
  return pathFromDirectory === ".." || pathFromDirectory.startsWith(".." + path.sep) || path.isAbsolute(pathFromDirectory);
}

export function confine(root: string, relativePath: string | undefined): string {
  const target = path.resolve(root, relativePath ?? ".");
  if (leavesDirectory(path.relative(root, target))) throw new ToolError(`Path "${relativePath}" is outside the project root.`);
  let deepestExistingPath = target;
  while (!fs.lstatSync(deepestExistingPath, { throwIfNoEntry: false })) deepestExistingPath = path.dirname(deepestExistingPath);
  let realPath: string;
  try {
    realPath = fs.realpathSync(deepestExistingPath);
  } catch {
    throw new ToolError(`Path "${relativePath}" goes through a broken link.`);
  }
  if (leavesDirectory(path.relative(fs.realpathSync(root), realPath))) throw new ToolError(`Path "${relativePath}" resolves outside the project root.`);
  return target;
}

function truncate(text: string): string {
  if (text.length <= MAX_TOOL_OUTPUT_CHARACTERS) return text;
  const half = MAX_TOOL_OUTPUT_CHARACTERS / 2;
  return `${text.slice(0, half)}\n\n... [${text.length - MAX_TOOL_OUTPUT_CHARACTERS} characters omitted] ...\n\n${text.slice(-half)}`;
}

function globToRegex(glob: string): RegExp {
  let regexSource = "";
  for (let index = 0; index < glob.length; index++) {
    const character = glob[index];
    if (character === "*") {
      if (glob[index + 1] === "*") {
        regexSource += ".*";
        index++;
        if (glob[index + 1] === "/") index++;
      } else regexSource += "[^/]*";
    } else if (character === "?") regexSource += "[^/]";
    else if ("\\^$.|+()[]{}".includes(character)) regexSource += "\\" + character;
    else regexSource += character;
  }
  return glob.includes("/") ? new RegExp(`^${regexSource}$`) : new RegExp(`(^|/)${regexSource}$`);
}

function walk(root: string, directory: string, files: string[], limit = 5000) {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of entries) {
    if (files.length >= limit) return;
    if (entry.name.startsWith(".") && entry.isDirectory()) continue;
    if (IGNORED_DIRECTORIES.has(entry.name)) continue;
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) walk(root, fullPath, files, limit);
    else if (entry.isFile()) files.push(path.relative(root, fullPath).split(path.sep).join("/"));
  }
}

export function listFiles(root: string, directory?: string, pattern?: string): string[] {
  const baseDirectory = confine(root, directory);
  const files: string[] = [];
  walk(root, baseDirectory, files);
  if (!pattern) return files;
  const patternRegex = globToRegex(pattern);
  return files.filter((file) => patternRegex.test(file));
}

export function readFile(root: string, relativePath: string, offset?: number, limit?: number): string {
  const file = confine(root, relativePath);
  if (!fs.existsSync(file)) throw new ToolError(`File not found: ${relativePath}`);
  if (fs.statSync(file).isDirectory()) throw new ToolError(`${relativePath} is a directory. Use list_files.`);
  const buffer = fs.readFileSync(file);
  if (buffer.subarray(0, 8000).includes(0)) throw new ToolError(`${relativePath} looks like a binary file.`);
  const lines = buffer.toString("utf8").split("\n");
  const start = Math.max(1, offset ?? 1);
  const end = Math.min(lines.length, start - 1 + (limit ?? 2000));
  const body = lines
    .slice(start - 1, end)
    .map((line, index) => `${String(start + index).padStart(5)}\t${line}`)
    .join("\n");
  const more = end < lines.length ? `\n[${lines.length - end} more lines; use offset=${end + 1}]` : "";
  return truncate(body + more);
}

export function search(root: string, pattern: string, directory?: string, filePattern?: string): string {
  let regex: RegExp;
  try {
    regex = new RegExp(pattern);
  } catch (error) {
    throw new ToolError(`Invalid regular expression: ${(error as Error).message}`);
  }
  const files = listFiles(root, directory, filePattern);
  const hits: string[] = [];
  for (const file of files) {
    if (hits.length >= MAX_SEARCH_MATCHES) break;
    let text: string;
    try {
      const buffer = fs.readFileSync(path.join(root, file));
      if (buffer.length > 2_000_000 || buffer.subarray(0, 8000).includes(0)) continue;
      text = buffer.toString("utf8");
    } catch {
      continue;
    }
    text.split("\n").forEach((line, index) => {
      if (regex.test(line)) hits.push(`${file}:${index + 1}: ${line.trim().slice(0, 300)}`);
    });
  }
  if (hits.length === 0) return "No matches.";
  if (hits.length < MAX_SEARCH_MATCHES) return truncate(hits.join("\n"));
  return truncate(`${hits.slice(0, MAX_SEARCH_MATCHES).join("\n")}\n[stopped after ${MAX_SEARCH_MATCHES} matches]`);
}

const SECRET_VARIABLES = ["ANTHROPIC_API_KEY", "HARNESS_API_KEY_COMMAND", "HARNESS_TOKEN_REFRESH_COMMAND", "AWS_BEARER_TOKEN_BEDROCK"];

function confineWritable(root: string, relativePath: string): string {
  const file = confine(root, relativePath);
  let deepestExistingPath = file;
  while (!fs.existsSync(deepestExistingPath)) deepestExistingPath = path.dirname(deepestExistingPath);
  if (!leavesDirectory(path.relative(fs.realpathSync(PACKAGE_ROOT), fs.realpathSync(deepestExistingPath))))
    throw new ToolError(`Path "${relativePath}" is inside the harness itself, which the agent may not change.`);
  return file;
}

export function writeFile(root: string, relativePath: string, content: string): string {
  const file = confineWritable(root, relativePath);
  const existed = fs.existsSync(file);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return `${existed ? "Overwrote" : "Created"} ${relativePath} (${content.split("\n").length} lines).`;
}

export function editFile(root: string, relativePath: string, oldString: string, newString: string, replaceAll = false): string {
  const file = confineWritable(root, relativePath);
  if (!fs.existsSync(file)) throw new ToolError(`File not found: ${relativePath}`);
  const text = fs.readFileSync(file, "utf8");
  const count = text.split(oldString).length - 1;
  if (count === 0) throw new ToolError(`old_string not found in ${relativePath}. Read the file again and copy the text exactly.`);
  if (count > 1 && !replaceAll)
    throw new ToolError(`old_string appears ${count} times in ${relativePath}. Add more context or set replace_all.`);
  const editedText = replaceAll ? text.split(oldString).join(newString) : text.replace(oldString, () => newString);
  fs.writeFileSync(file, editedText);
  return `Edited ${relativePath} (${replaceAll ? count : 1} replacement${count > 1 && replaceAll ? "s" : ""}).`;
}

export function editPreview(oldString: string, newString: string): string {
  const shorten = (text: string) => (text.length > 1500 ? text.slice(0, 1500) + "\n..." : text);
  const removedLines = shorten(oldString).split("\n").map((line) => `- ${line}`).join("\n");
  const addedLines = shorten(newString).split("\n").map((line) => `+ ${line}`).join("\n");
  return `${removedLines}\n${addedLines}`;
}

export function runCommand(root: string, command: string, timeoutSeconds = 120, signal?: AbortSignal): Promise<string> {
  const timeoutMilliseconds = Math.min(Math.max(timeoutSeconds, 1), 600) * 1000;
  return new Promise((resolve) => {
    const isWindows = process.platform === "win32";
    const child = spawn(isWindows ? "cmd.exe" : "bash", isWindows ? ["/d", "/s", "/c", command] : ["-lc", command], {
      cwd: root,
      env: { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !SECRET_VARIABLES.includes(name))), CI: "1", FORCE_COLOR: "0" },
      signal,
    });
    let output = "";
    const appendOutput = (chunk: Buffer) => {
      output += chunk.toString();
      if (output.length > MAX_TOOL_OUTPUT_CHARACTERS * 4) output = output.slice(-MAX_TOOL_OUTPUT_CHARACTERS * 2);
    };
    child.stdout.on("data", appendOutput);
    child.stderr.on("data", appendOutput);
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      output += `\n[timed out after ${timeoutMilliseconds / 1000}s]`;
    }, timeoutMilliseconds);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve(`Failed to start command: ${error.message}`);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve(truncate(`${output.trimEnd()}\n[exit code ${code}]`));
    });
  });
}
