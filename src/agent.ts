import type Anthropic from "@anthropic-ai/sdk";
import { APIError, BetaFallbackState } from "@anthropic-ai/sdk";
import type { AnthropicBedrockMantle } from "@anthropic-ai/bedrock-sdk";
import type { Config } from "./config.js";
import { recordUsage, spentToday, fmtUsd } from "./cost.js";
import { EXPLORE_SYSTEM, PLAN_MODE_NOTE } from "./prompts.js";
import {
  TOOL_DEFS,
  SCHEMAS,
  READ_ONLY_TOOLS,
  ToolError,
  confine,
  editFile,
  editPreview,
  listFiles,
  readFile,
  runCommand,
  search,
  writeFile,
} from "./tools.js";
import { color, ensureNewline, line, out } from "./ui.js";
import path from "node:path";

type MessageParam = Anthropic.Beta.BetaMessageParam;
type ToolResult = Anthropic.Beta.BetaToolResultBlockParam;
type ToolUse = Anthropic.Beta.BetaToolUseBlock;

export type Ask = (question: string) => Promise<string>;

const BETAS: Anthropic.Beta.AnthropicBeta[] = ["compact-2026-01-12"];
const MAX_TURN_STEPS = 60;

export class BudgetExceededError extends Error {}

export class Agent {
  messages: MessageParam[] = [];
  planMode = false;
  sessionUsd = 0;
  lastInputTokens = 0;
  private fallbackState = new BetaFallbackState();
  private abort: AbortController | null = null;

  constructor(
    private client: AnthropicBedrockMantle,
    public config: Config,
    private system: string,
    public root: string,
    private ask: Ask,
  ) {}

  get project() {
    return path.basename(this.root);
  }

  reset() {
    this.messages = [];
    this.fallbackState = new BetaFallbackState();
    this.lastInputTokens = 0;
  }

  interrupt() {
    this.abort?.abort();
  }

  get busy() {
    return this.abort !== null;
  }

  private checkBudget() {
    const cap = this.config.dailyBudgetUsd;
    if (cap == null) return;
    const spent = spentToday();
    if (spent >= cap) {
      if (this.config.budgetMode === "stop") {
        throw new BudgetExceededError(
          `Daily budget of ${fmtUsd(cap)} reached (spent ${fmtUsd(spent)} today). Raise it with /budget <amount> or /budget off.`,
        );
      }
      line(color.yellow(`⚠ Daily budget of ${fmtUsd(cap)} reached (spent ${fmtUsd(spent)} today).`));
    }
  }

  async run(userText: string): Promise<void> {
    const text = this.planMode ? `${PLAN_MODE_NOTE}\n\n${userText}` : userText;
    this.messages.push({ role: "user", content: [{ type: "text", text }] });
    this.abort = new AbortController();
    try {
      for (let step = 0; step < MAX_TURN_STEPS; step++) {
        this.checkBudget();
        const message = await this.request();
        if (!message) return;
        this.messages.push({ role: "assistant", content: message.content as Anthropic.Beta.BetaContentBlockParam[] });

        if (message.stop_reason === "refusal") {
          line(color.red("\nThe model declined this request."));
          return;
        }
        if (message.stop_reason === "pause_turn" || message.stop_reason === "compaction") continue;

        const toolUses = message.content.filter((b): b is ToolUse => b.type === "tool_use");
        if (toolUses.length === 0) {
          if (message.stop_reason === "max_tokens") line(color.yellow("\n[Reply hit the max_tokens limit.]"));
          return;
        }
        if (message.stop_reason === "max_tokens") {
          this.messages.push({
            role: "user",
            content: toolUses.map((t) => ({
              type: "tool_result" as const,
              tool_use_id: t.id,
              is_error: true,
              content: "Your output hit max_tokens and this tool call was cut off. Split the work into smaller steps.",
            })),
          });
          continue;
        }
        const results = await this.runTools(toolUses);
        this.messages.push({ role: "user", content: results });
        if (this.abort.signal.aborted) return;
      }
      line(color.yellow(`\n[Stopped after ${MAX_TURN_STEPS} steps. Say "continue" to keep going.]`));
    } finally {
      this.abort = null;
    }
  }

  private async request(): Promise<Anthropic.Beta.BetaMessage | null> {
    const signal = this.abort!.signal;
    let jsonRetries = 0;
    for (;;) {
      const stream = this.client.beta.messages.stream(
        {
          model: this.config.model,
          max_tokens: this.config.maxTokens,
          system: [{ type: "text", text: this.system }],
          tools: TOOL_DEFS,
          messages: this.messages,
          thinking: { type: "adaptive", display: "summarized" },
          output_config: { effort: this.config.effort },
          cache_control: { type: "ephemeral" },
          betas: BETAS,
          context_management: { edits: [{ type: "compact_20260112" }] },
        },
        { signal, fallbackState: this.fallbackState },
      );

      let inThinking = false;
      let printedText = false;
      stream.on("streamEvent", (ev) => {
        if (ev.type === "content_block_start") {
          const b = ev.content_block;
          if (b.type === "thinking") {
            inThinking = true;
            out(color.dim("\n✻ "));
          } else if (b.type === "text") {
            if (inThinking || printedText) out("\n");
            inThinking = false;
          } else if (b.type === "tool_use") {
            inThinking = false;
          } else if (b.type === "compaction") {
            line(color.dim("\n[Compacting earlier conversation to save tokens...]"));
          } else if (b.type === "fallback") {
            line(color.yellow(`\n[Main model declined; continuing on ${b.to.model}]`));
          }
        } else if (ev.type === "content_block_delta") {
          if (ev.delta.type === "thinking_delta") out(color.dim(ev.delta.thinking));
          else if (ev.delta.type === "text_delta") {
            printedText = true;
            out(ev.delta.text);
          }
        }
      });

      let message: Anthropic.Beta.BetaMessage;
      try {
        message = await stream.finalMessage();
        jsonRetries = 0;
      } catch (err) {
        if (signal.aborted) {
          line(color.yellow("\n[Interrupted]"));
          return null;
        }
        if (err instanceof APIError || jsonRetries++ >= 2) throw err;
        line(color.dim("\n[Tool input could not be parsed or the connection dropped; retrying]"));
        continue;
      }
      ensureNewline();

      const usd = recordUsage(this.config, this.config.model, message.usage, this.project);
      this.sessionUsd += usd;
      const u = message.usage;
      this.lastInputTokens = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
      return message;
    }
  }

  private async approve(prompt: string, kind: "edit" | "command"): Promise<boolean> {
    if (kind === "edit" && this.config.autoApproveEdits) return true;
    if (kind === "command" && this.config.autoApproveCommands) return true;
    const ans = (await this.ask(`${prompt}\n${color.bold("Allow?")} [y]es / [n]o / [a]lways this session: `)).trim().toLowerCase();
    if (ans === "a" || ans === "always") {
      if (kind === "edit") this.config.autoApproveEdits = true;
      else this.config.autoApproveCommands = true;
      return true;
    }
    return ans === "y" || ans === "yes";
  }

  private async runTools(uses: ToolUse[]): Promise<ToolResult[]> {
    const results: ToolResult[] = [];
    for (const use of uses) {
      if (this.abort?.signal.aborted) {
        results.push({ type: "tool_result", tool_use_id: use.id, is_error: true, content: "Interrupted by the user." });
        continue;
      }
      try {
        const content = await this.runTool(use);
        results.push({ type: "tool_result", tool_use_id: use.id, content });
      } catch (e) {
        const msg = e instanceof ToolError ? e.message : `Tool failed: ${(e as Error).message}`;
        line(color.red(`  ✗ ${msg}`));
        results.push({ type: "tool_result", tool_use_id: use.id, is_error: true, content: msg });
      }
    }
    return results;
  }

  private async runTool(use: ToolUse): Promise<string> {
    const schema = SCHEMAS[use.name];
    if (!schema) throw new ToolError(`Unknown tool ${use.name}`);
    const parsed = schema.safeParse(use.input);
    if (!parsed.success) {
      throw new ToolError(`Invalid input for ${use.name}: ${parsed.error.message}. Raw: ${JSON.stringify(use.input).slice(0, 500)}`);
    }
    const a = parsed.data as any;
    const root = this.root;

    if (this.planMode && !READ_ONLY_TOOLS.has(use.name)) {
      const planPath = use.name === "write_file" ? String(a.path).replace(/\\/g, "/") : "";
      if (!(use.name === "write_file" && planPath.startsWith("plans/"))) {
        throw new ToolError("Plan mode is on: only reading and writing the plan under plans/ is allowed.");
      }
    }

    switch (use.name) {
      case "read_file":
        line(color.dim(`  → read ${a.path}${a.offset ? `:${a.offset}` : ""}`));
        return readFile(root, a.path, a.offset, a.limit);
      case "list_files": {
        line(color.dim(`  → list ${a.path ?? "."}${a.pattern ? ` (${a.pattern})` : ""}`));
        const files = listFiles(root, a.path, a.pattern);
        return files.length ? files.slice(0, 1000).join("\n") + (files.length > 1000 ? `\n[${files.length - 1000} more]` : "") : "No files.";
      }
      case "search":
        line(color.dim(`  → search /${a.pattern}/${a.file_pattern ? ` in ${a.file_pattern}` : ""}`));
        return search(root, a.pattern, a.path, a.file_pattern);
      case "write_file": {
        confine(root, a.path);
        const preview = a.content.split("\n").slice(0, 30).join("\n");
        const more = a.content.split("\n").length > 30 ? color.dim(`\n  ... (${a.content.split("\n").length} lines total)`) : "";
        const ok = await this.approve(`\n${color.cyan(`✎ Write ${a.path}`)}\n${color.dim(preview)}${more}`, "edit");
        if (!ok) return "The user declined this write.";
        const r = writeFile(root, a.path, a.content);
        line(color.green(`  ✓ ${r}`));
        return r;
      }
      case "edit_file": {
        confine(root, a.path);
        const ok = await this.approve(`\n${color.cyan(`✎ Edit ${a.path}`)}\n${colorDiff(editPreview(a.old_string, a.new_string))}`, "edit");
        if (!ok) return "The user declined this edit.";
        const r = editFile(root, a.path, a.old_string, a.new_string, a.replace_all);
        line(color.green(`  ✓ ${r}`));
        return r;
      }
      case "run_command": {
        const ok = await this.approve(`\n${color.cyan("$ " + a.command)}`, "command");
        if (!ok) return "The user declined to run this command.";
        const r = await runCommand(root, a.command, a.timeout_seconds, this.abort?.signal);
        const tail = r.split("\n").slice(-8).join("\n");
        line(color.dim(tail.replace(/^/gm, "  ")));
        return r;
      }
      case "explore":
        line(color.dim(`  → explore (${this.config.exploreModel.replace("anthropic.", "")}): ${a.question}`));
        return this.explore(a.question);
    }
    throw new ToolError(`Unknown tool ${use.name}`);
  }

  private async explore(question: string): Promise<string> {
    const tools = TOOL_DEFS.filter((t) => ["read_file", "list_files", "search"].includes(t.name)).map((t) => {
      const { eager_input_streaming: _e, ...rest } = t;
      return rest;
    });
    const messages: MessageParam[] = [{ role: "user", content: question }];
    let spent = 0;
    for (let i = 0; i < 25; i++) {
      this.checkBudget();
      const msg = await this.client.beta.messages
        .stream(
          {
            model: this.config.exploreModel,
            max_tokens: 16000,
            system: EXPLORE_SYSTEM,
            tools,
            messages,
            output_config: { effort: "low" },
            cache_control: { type: "ephemeral" },
          },
          { signal: this.abort?.signal },
        )
        .finalMessage();
      const usd = recordUsage(this.config, this.config.exploreModel, msg.usage, this.project);
      spent += usd;
      this.sessionUsd += usd;
      messages.push({ role: "assistant", content: msg.content as Anthropic.Beta.BetaContentBlockParam[] });
      const uses = msg.content.filter((b): b is ToolUse => b.type === "tool_use");
      if (uses.length === 0 || msg.stop_reason === "end_turn") {
        const text = msg.content
          .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
          .map((b) => b.text)
          .join("\n");
        line(color.dim(`  ✓ explore done (${fmtUsd(spent)})`));
        return text || "(The explorer returned no answer.)";
      }
      const results: ToolResult[] = [];
      for (const u of uses) {
        try {
          const p = SCHEMAS[u.name].parse(u.input) as Record<string, string | number | undefined>;
          let content: string;
          if (u.name === "read_file") content = readFile(this.root, p.path as string, p.offset as number, p.limit as number);
          else if (u.name === "list_files") content = listFiles(this.root, p.path as string, p.pattern as string).slice(0, 1000).join("\n") || "No files.";
          else content = search(this.root, p.pattern as string, p.path as string, p.file_pattern as string);
          results.push({ type: "tool_result", tool_use_id: u.id, content });
        } catch (e) {
          results.push({ type: "tool_result", tool_use_id: u.id, is_error: true, content: (e as Error).message });
        }
      }
      messages.push({ role: "user", content: results });
    }
    return "The explorer ran out of steps before finishing.";
  }
}

function colorDiff(s: string): string {
  return s
    .split("\n")
    .map((l) => (l.startsWith("- ") ? color.red(l) : l.startsWith("+ ") ? color.green(l) : l))
    .join("\n");
}
