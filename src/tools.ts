import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { z } from "zod";
import type Anthropic from "@anthropic-ai/sdk";

type Tool = Anthropic.Beta.BetaTool;

const MAX_OUTPUT = 30_000; // characters returned to the model per tool call
const IGNORED_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next", ".turbo", "coverage", ".cache", ".vercel"]);

export const READ_ONLY_TOOLS = new Set(["read_file", "list_files", "search", "explore"]);

/**
 * Tool definitions. The list is fixed for the whole session (and sorted
 * deterministically) so the prompt cache prefix never changes.
 */
export const TOOL_DEFS: Tool[] = [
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

export const SCHEMAS: Record<string, z.ZodTypeAny> = {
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

/** Resolve a model-supplied path and refuse anything outside the project root. */
export function confine(root: string, p: string | undefined): string {
  const target = path.resolve(root, p ?? ".");
  const rel = path.relative(root, target);
  if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
    throw new ToolError(`Path "${p}" is outside the project root.`);
  }
  if (fs.existsSync(target)) {
    const real = fs.realpathSync(target);
    const realRoot = fs.realpathSync(root);
    const rrel = path.relative(realRoot, real);
    if (rrel.startsWith("..") || path.isAbsolute(rrel)) throw new ToolError(`Path "${p}" resolves outside the project root.`);
  }
  return target;
}

function truncate(s: string): string {
  if (s.length <= MAX_OUTPUT) return s;
  const half = MAX_OUTPUT / 2;
  return `${s.slice(0, half)}\n\n... [${s.length - MAX_OUTPUT} characters omitted] ...\n\n${s.slice(-half)}`;
}

function globToRegex(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        re += ".*";
        i++;
        if (glob[i + 1] === "/") i++;
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else if ("\\^$.|+()[]{}".includes(c)) re += "\\" + c;
    else re += c;
  }
  // A pattern without a slash matches the file name anywhere.
  return glob.includes("/") ? new RegExp(`^${re}$`) : new RegExp(`(^|/)${re}$`);
}

function walk(root: string, dir: string, out: string[], limit = 5000) {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    if (out.length >= limit) return;
    if (e.name.startsWith(".") && e.name !== ".env.example" && e.isDirectory()) continue;
    if (IGNORED_DIRS.has(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(root, full, out, limit);
    else if (e.isFile()) out.push(path.relative(root, full).split(path.sep).join("/"));
  }
}

export function listFiles(root: string, dir?: string, pattern?: string): string[] {
  const base = confine(root, dir);
  const files: string[] = [];
  walk(root, base, files);
  if (!pattern) return files;
  const re = globToRegex(pattern);
  return files.filter((f) => re.test(f));
}

export function readFile(root: string, p: string, offset?: number, limit?: number): string {
  const file = confine(root, p);
  if (!fs.existsSync(file)) throw new ToolError(`File not found: ${p}`);
  if (fs.statSync(file).isDirectory()) throw new ToolError(`${p} is a directory. Use list_files.`);
  const buf = fs.readFileSync(file);
  if (buf.subarray(0, 8000).includes(0)) throw new ToolError(`${p} looks like a binary file.`);
  const lines = buf.toString("utf8").split("\n");
  const start = Math.max(1, offset ?? 1);
  const end = Math.min(lines.length, start - 1 + (limit ?? 2000));
  const body = lines
    .slice(start - 1, end)
    .map((l, i) => `${String(start + i).padStart(5)}\t${l}`)
    .join("\n");
  const more = end < lines.length ? `\n[${lines.length - end} more lines; use offset=${end + 1}]` : "";
  return truncate(body + more);
}

export function search(root: string, pattern: string, dir?: string, filePattern?: string): string {
  let re: RegExp;
  try {
    re = new RegExp(pattern);
  } catch (e) {
    throw new ToolError(`Invalid regular expression: ${(e as Error).message}`);
  }
  const files = listFiles(root, dir, filePattern);
  const hits: string[] = [];
  for (const f of files) {
    const full = path.join(root, f);
    let text: string;
    try {
      const buf = fs.readFileSync(full);
      if (buf.length > 2_000_000 || buf.subarray(0, 8000).includes(0)) continue;
      text = buf.toString("utf8");
    } catch {
      continue;
    }
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (re.test(lines[i])) {
        hits.push(`${f}:${i + 1}: ${lines[i].trim().slice(0, 300)}`);
        if (hits.length >= 300) return truncate(hits.join("\n") + "\n[stopped after 300 matches]");
      }
    }
  }
  return hits.length ? truncate(hits.join("\n")) : "No matches.";
}

export function writeFile(root: string, p: string, content: string): string {
  const file = confine(root, p);
  const existed = fs.existsSync(file);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return `${existed ? "Overwrote" : "Created"} ${p} (${content.split("\n").length} lines).`;
}

export function editFile(root: string, p: string, oldStr: string, newStr: string, replaceAll = false): string {
  const file = confine(root, p);
  if (!fs.existsSync(file)) throw new ToolError(`File not found: ${p}`);
  const text = fs.readFileSync(file, "utf8");
  const count = text.split(oldStr).length - 1;
  if (count === 0) throw new ToolError(`old_string not found in ${p}. Read the file again and copy the text exactly.`);
  if (count > 1 && !replaceAll)
    throw new ToolError(`old_string appears ${count} times in ${p}. Add more context or set replace_all.`);
  const out = replaceAll ? text.split(oldStr).join(newStr) : text.replace(oldStr, () => newStr);
  fs.writeFileSync(file, out);
  return `Edited ${p} (${replaceAll ? count : 1} replacement${count > 1 && replaceAll ? "s" : ""}).`;
}

/** Preview of an edit for the approval prompt. */
export function editPreview(oldStr: string, newStr: string): string {
  const cap = (s: string) => (s.length > 1500 ? s.slice(0, 1500) + "\n..." : s);
  const minus = cap(oldStr).split("\n").map((l) => `- ${l}`).join("\n");
  const plus = cap(newStr).split("\n").map((l) => `+ ${l}`).join("\n");
  return `${minus}\n${plus}`;
}

export function runCommand(root: string, command: string, timeoutSeconds = 120, signal?: AbortSignal): Promise<string> {
  const timeout = Math.min(Math.max(timeoutSeconds, 1), 600) * 1000;
  return new Promise((resolve) => {
    const isWin = process.platform === "win32";
    const child = spawn(isWin ? "cmd.exe" : "bash", isWin ? ["/d", "/s", "/c", command] : ["-lc", command], {
      cwd: root,
      env: { ...process.env, CI: "1", FORCE_COLOR: "0" },
      signal,
    });
    let out = "";
    const add = (d: Buffer) => {
      out += d.toString();
      if (out.length > MAX_OUTPUT * 4) out = out.slice(-MAX_OUTPUT * 2);
    };
    child.stdout.on("data", add);
    child.stderr.on("data", add);
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      out += `\n[timed out after ${timeout / 1000}s]`;
    }, timeout);
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve(`Failed to start command: ${e.message}`);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve(truncate(`${out.trimEnd()}\n[exit code ${code}]`));
    });
  });
}
