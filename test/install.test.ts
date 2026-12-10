import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { commandLineFlags, parseCommandLine, subcommands } from "../src/cli.ts";
import { completionScript, completionShells, install, uninstall, update } from "../src/install.ts";
import { main } from "../src/main.ts";

const temporaryHome = () => fs.mkdtempSync(path.join(os.tmpdir(), "harness-home-"));
const launcherIn = (home: string) => path.join(home, ".local", "bin", "harness");

test("a lone subcommand word is a subcommand, a longer sentence is a prompt", () => {
  assert.equal(parseCommandLine(["install"]).subcommand, "install");
  assert.equal(parseCommandLine(["uninstall"]).subcommand, "uninstall");
  const prompt = parseCommandLine(["update", "the", "header"]);
  assert.equal(prompt.subcommand, undefined);
  assert.equal(prompt.prompt, "update the header");
});

test("completions takes the shell as its argument", () => {
  const options = parseCommandLine(["completions", "fish"]);
  assert.equal(options.subcommand, "completions");
  assert.equal(options.completionShell, "fish");
  assert.equal(parseCommandLine(["completions"]).subcommand, "completions");
});

test("install writes an executable launcher and completions, uninstall removes them", () => {
  const home = temporaryHome();
  const written = install(home);
  assert.equal(written.length, 1 + completionShells.length);
  assert.ok(written.includes(launcherIn(home)));
  assert.match(fs.readFileSync(launcherIn(home), "utf8"), /dist\/index\.js/);
  assert.ok(fs.statSync(launcherIn(home)).mode & 0o100);
  assert.deepEqual(install(home), written);
  assert.deepEqual(uninstall(home), written);
  for (const file of written) assert.equal(fs.existsSync(file), false);
});

test("a harness file from another tool is neither overwritten nor removed", () => {
  const home = temporaryHome();
  fs.mkdirSync(path.dirname(launcherIn(home)), { recursive: true });
  fs.writeFileSync(launcherIn(home), "#!/bin/sh\necho someone else\n");
  assert.throws(() => install(home), /another tool/);
  assert.deepEqual(uninstall(home), []);
  assert.equal(fs.readFileSync(launcherIn(home), "utf8"), "#!/bin/sh\necho someone else\n");
});

test("every completion script covers every subcommand and long flag", () => {
  const longFlagNames = commandLineFlags.filter((flag) => flag.startsWith("--")).map((flag) => flag.slice(2));
  for (const shell of completionShells)
    for (const word of [...subcommands, ...longFlagNames, ...completionShells, "opus"])
      assert.ok(completionScript(shell).includes(word), `${shell} completions miss ${word}`);
  for (const shell of completionShells) assert.doesNotMatch(completionScript(shell), /region/i);
});

test("update pulls, reinstalls dependencies, then reinstalls the launcher, stopping at the first failure", () => {
  const commands: string[] = [];
  update((command, commandArguments) => void commands.push([path.basename(command), ...commandArguments.map((argument) => path.basename(argument))].join(" ")));
  assert.deepEqual(commands, ["git pull --ff-only", "pnpm install --frozen-lockfile", `${path.basename(process.execPath)} index.js install`]);

  const attempted: string[] = [];
  assert.throws(() =>
    update((command) => {
      attempted.push(command);
      throw new Error("git pull failed");
    }),
  );
  assert.deepEqual(attempted, ["git"]);
});

test("harness completions prints the script for the named shell and rejects unknown shells", async (context) => {
  const printed: string[] = [];
  const writeToStdout = process.stdout.write.bind(process.stdout) as (chunk: unknown) => boolean;
  context.mock.method(process.stdout, "write", (chunk: unknown) => (typeof chunk === "string" ? printed.push(chunk) > 0 : writeToStdout(chunk)));
  await main(["completions", "fish"]);
  assert.equal(printed.join(""), completionScript("fish"));
  await assert.rejects(main(["completions", "tcsh"]), /Usage: harness completions bash\|zsh\|fish/);
});
