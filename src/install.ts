import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { commandLineFlags, subcommands, type Subcommand } from "./cli.js";
import { COMMON_REGIONS } from "./client.js";
import { HOME_DIR, MODEL_ALIASES } from "./config.js";
import { color, printLine } from "./ui.js";

export const completionShells = ["bash", "zsh", "fish"] as const;
type CompletionShell = (typeof completionShells)[number];

const OWNERSHIP_MARKER = "bedrock-harness";
const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const builtEntryPoint = path.join(packageRoot, "dist", "index.js");
const singleQuoted = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

const launcherScript = `#!/bin/sh
# ${OWNERSHIP_MARKER} launcher
exec node ${singleQuoted(builtEntryPoint)} "$@"
`;

const models = Object.keys(MODEL_ALIASES).join(" ");
const regions = COMMON_REGIONS.join(" ");
const commandNames = subcommands.join(" ");
const shellNames = completionShells.join(" ");

const completionScripts: Record<CompletionShell, string> = {
  bash: `# ${OWNERSHIP_MARKER} completions for bash
_harness() {
  local current="\${COMP_WORDS[COMP_CWORD]}" previous="\${COMP_WORDS[COMP_CWORD-1]}" candidates=""
  case "$previous" in
    -m|--model) candidates="${models}" ;;
    --region) candidates="${regions}" ;;
    -C|--cwd) COMPREPLY=($(compgen -d -- "$current")); return ;;
    completions) candidates="${shellNames}" ;;
    *)
      if [[ "$current" == -* ]]; then candidates="${commandLineFlags.join(" ")}"
      elif [[ $COMP_CWORD -eq 1 ]]; then candidates="${commandNames}"
      fi ;;
  esac
  COMPREPLY=($(compgen -W "$candidates" -- "$current"))
}
complete -F _harness harness
`,
  zsh: `#compdef harness
# ${OWNERSHIP_MARKER} completions for zsh
local context state state_descr line
typeset -A opt_args
_arguments \\
  '(-m --model)'{-m,--model}'[Model]:model:(${models})' \\
  '--region[AWS region]:region:(${regions})' \\
  '(-C --cwd)'{-C,--cwd}'[Project directory]:directory:_directories' \\
  '--check-regions[Test which regions accept your key]' \\
  '(-h --help)'{-h,--help}'[Show help]' \\
  '1:command:(${commandNames})' \\
  '2:shell:->shell'
[[ $state == shell && $line[1] == completions ]] && _values shell ${shellNames}
`,
  fish: `# ${OWNERSHIP_MARKER} completions for fish
complete -c harness -f
complete -c harness -n __fish_use_subcommand -a "${commandNames}"
complete -c harness -n "__fish_seen_subcommand_from completions" -a "${shellNames}"
complete -c harness -s m -l model -x -a "${models}" -d "Model"
complete -c harness -l region -x -a "${regions}" -d "AWS region"
complete -c harness -s C -l cwd -x -a "(__fish_complete_directories)" -d "Project directory"
complete -c harness -l check-regions -d "Test which regions accept your key"
complete -c harness -s h -l help -d "Show help"
`,
};

export const completionScript = (shell: CompletionShell) => completionScripts[shell];

const binDirectory = (home: string) => path.join(home, ".local", "bin");
const zshFunctionsDirectory = (home: string) => path.join(home, ".local", "share", "zsh", "site-functions");

function installedFiles(home: string): Record<string, string> {
  return {
    [path.join(binDirectory(home), "harness")]: launcherScript,
    [path.join(home, ".local", "share", "bash-completion", "completions", "harness")]: completionScripts.bash,
    [path.join(zshFunctionsDirectory(home), "_harness")]: completionScripts.zsh,
    [path.join(home, ".config", "fish", "completions", "harness.fish")]: completionScripts.fish,
  };
}

const belongsToAnotherTool = (file: string) => fs.existsSync(file) && !fs.readFileSync(file, "utf8").includes(OWNERSHIP_MARKER);

export function install(home = os.homedir()): string[] {
  const files = installedFiles(home);
  const foreignFiles = Object.keys(files).filter(belongsToAnotherTool);
  if (foreignFiles.length) throw new Error(`Not overwriting files that belong to another tool: ${foreignFiles.join(", ")}`);
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  fs.chmodSync(path.join(binDirectory(home), "harness"), 0o755);
  return Object.keys(files);
}

export function uninstall(home = os.homedir()): string[] {
  const ownFiles = Object.keys(installedFiles(home)).filter((file) => fs.existsSync(file) && !belongsToAnotherTool(file));
  for (const file of ownFiles) fs.rmSync(file);
  return ownFiles;
}

type CommandRunner = (command: string, commandArguments: string[]) => void;

const runInPackageRoot: CommandRunner = (command, commandArguments) => {
  const { status } = spawnSync(command, commandArguments, { cwd: packageRoot, stdio: "inherit" });
  if (status !== 0) throw new Error(`${command} ${commandArguments.join(" ")} failed`);
};

export function update(run: CommandRunner = runInPackageRoot) {
  run("git", ["pull", "--ff-only"]);
  run("pnpm", ["install", "--frozen-lockfile"]);
  run(process.execPath, [builtEntryPoint, "install"]);
}

const printFiles = (heading: string, files: string[]) => printLine([heading, ...files.map((file) => `  ${file}`)].join("\n"));

const subcommandRunners: Record<Subcommand, (completionShell?: string) => void> = {
  install: () => {
    const home = os.homedir();
    printFiles(color.green("Installed:"), install());
    if (!(process.env.PATH ?? "").split(path.delimiter).includes(binDirectory(home)))
      printLine(color.yellow(`Add ${binDirectory(home)} to your PATH to run \`harness\`.`));
    printLine(color.dim(`zsh only: put \`fpath=(${zshFunctionsDirectory(home)} $fpath)\` before compinit in ~/.zshrc.`));
  },
  update: () => update(),
  uninstall: () => {
    printFiles("Removed:", uninstall());
    printLine(color.dim(`Kept your config and usage log in ${HOME_DIR}, and the checkout in ${packageRoot}.`));
  },
  completions: (completionShell) => {
    const shell = completionShells.find((name) => name === completionShell);
    if (!shell) throw new Error(`Usage: harness completions ${completionShells.join("|")}`);
    process.stdout.write(completionScripts[shell]);
  },
};

export const runSubcommand = (subcommand: Subcommand, completionShell?: string) => subcommandRunners[subcommand](completionShell);
