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
import { c, ensureNewline, line, out } from "./ui.js";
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
    public cfg: Config,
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

  /** Cancel the request or command in flight (Ctrl+C). */
  interrupt() {
    this.abort?.abort();
  }

  get busy() {
    return this.abort !== null;
  }

  private checkBudget() {
    const cap = this.cfg.dailyBudgetUsd;
    if (cap == null) return;
    const spent = spentToday();
    if (spent >= cap) {
      if (this.cfg.budgetMode === "stop") {
        throw new BudgetExceededError(
          `Daily budget of ${fmtUsd(cap)} reached (spent ${fmtUsd(spent)} today). Raise it with /budget <amount> or /budget off.`,
        );
      }
      line(c.yellow(`⚠ Daily budget of ${fmtUsd(cap)} reached (spent ${fmtUsd(spent)} today).`));
    }
  }

  /** Run one user turn: call the model, run tools, repeat until it's done. */
  async run(userText: string): Promise<void> {
    const text = this.planMode ? `${PLAN_MODE_NOTE}\n\n${userText}` : userText;
    this.messages.push({ role: "user", content: [{ type: "text", text }] });
    this.abort = new AbortController();
    try {
      for (let step = 0; step < MAX_TURN_STEPS; step++) {
        this.checkBudget();
        const message = await this.request();
        if (!message) return; // interrupted
        this.messages.push({ role: "assistant", content: message.content as Anthropic.Beta.BetaContentBlockParam[] });

        if (message.stop_reason === "refusal") {
          line(c.red("\nThe model declined this request."));
          return;
        }
        if (message.stop_reason === "pause_turn" || message.stop_reason === "compaction") continue;

        const toolUses = message.content.filter((b): b is ToolUse => b.type === "tool_use");
        if (toolUses.length === 0) {
          if (message.stop_reason === "max_tokens") line(c.yellow("\n[Reply hit the max_tokens limit.]"));
          return;
        }
        if (message.stop_reason === "max_tokens") {
          // A tool input cut off at max_tokens can parse as a valid but truncated object.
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
      line(c.yellow(`\n[Stopped after ${MAX_TURN_STEPS} steps. Say "continue" to keep going.]`));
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
          model: this.cfg.model,
          max_tokens: this.cfg.maxTokens,
          system: [{ type: "text", text: this.system }],
          tools: TOOL_DEFS,
          messages: this.messages,
          thinking: { type: "adaptive", display: "summarized" },
          output_config: { effort: this.cfg.effort },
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
            out(c.dim("\n✻ "));
          } else if (b.type === "text") {
            if (inThinking || printedText) out("\n");
            inThinking = false;
          } else if (b.type === "tool_use") {
            inThinking = false;
          } else if (b.type === "compaction") {
            line(c.dim("\n[Compacting earlier conversation to save tokens...]"));
          } else if (b.type === "fallback") {
            line(c.yellow(`\n[Main model declined; continuing on ${b.to.model}]`));
          }
        } else if (ev.type === "content_block_delta") {
          if (ev.delta.type === "thinking_delta") out(c.dim(ev.delta.thinking));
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
          line(c.yellow("\n[Interrupted]"));
          // Drop the trailing user message only if nothing was answered yet.
          return null;
        }
        if (err instanceof APIError || jsonRetries++ >= 2) throw err;
        line(c.dim("\n[Tool input could not be parsed or the connection dropped; retrying]"));
        continue;
      }
      ensureNewline();

      const usd = recordUsage(this.cfg, this.cfg.model, message.usage, this.project);
      this.sessionUsd += usd;
      const u = message.usage;
      this.lastInputTokens = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
      return message;
    }
  }

  private async approve(prompt: string, kind: "edit" | "command"): Promise<boolean> {
    if (kind === "edit" && this.cfg.autoApproveEdits) return true;
    if (kind === "command" && this.cfg.autoApproveCommands) return true;
    const ans = (await this.ask(`${prompt}\n${c.bold("Allow?")} [y]es / [n]o / [a]lways this session: `)).trim().toLowerCase();
    if (ans === "a" || ans === "always") {
      if (kind === "edit") this.cfg.autoApproveEdits = true;
      else this.cfg.autoApproveCommands = true;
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
        line(c.red(`  ✗ ${msg}`));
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
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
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
        line(c.dim(`  → read ${a.path}${a.offset ? `:${a.offset}` : ""}`));
        return readFile(root, a.path, a.offset, a.limit);
      case "list_files": {
        line(c.dim(`  → list ${a.path ?? "."}${a.pattern ? ` (${a.pattern})` : ""}`));
        const files = listFiles(root, a.path, a.pattern);
        return files.length ? files.slice(0, 1000).join("\n") + (files.length > 1000 ? `\n[${files.length - 1000} more]` : "") : "No files.";
      }
      case "search":
        line(c.dim(`  → search /${a.pattern}/${a.file_pattern ? ` in ${a.file_pattern}` : ""}`));
        return search(root, a.pattern, a.path, a.file_pattern);
      case "write_file": {
        confine(root, a.path);
        const preview = a.content.split("\n").slice(0, 30).join("\n");
        const more = a.content.split("\n").length > 30 ? c.dim(`\n  ... (${a.content.split("\n").length} lines total)`) : "";
        const ok = await this.approve(`\n${c.cyan(`✎ Write ${a.path}`)}\n${c.dim(preview)}${more}`, "edit");
        if (!ok) return "The user declined this write.";
        const r = writeFile(root, a.path, a.content);
        line(c.green(`  ✓ ${r}`));
        return r;
      }
      case "edit_file": {
        confine(root, a.path);
        const ok = await this.approve(`\n${c.cyan(`✎ Edit ${a.path}`)}\n${colorDiff(editPreview(a.old_string, a.new_string))}`, "edit");
        if (!ok) return "The user declined this edit.";
        const r = editFile(root, a.path, a.old_string, a.new_string, a.replace_all);
        line(c.green(`  ✓ ${r}`));
        return r;
      }
      case "run_command": {
        const ok = await this.approve(`\n${c.cyan("$ " + a.command)}`, "command");
        if (!ok) return "The user declined to run this command.";
        const r = await runCommand(root, a.command, a.timeout_seconds, this.abort?.signal);
        const tail = r.split("\n").slice(-8).join("\n");
        line(c.dim(tail.replace(/^/gm, "  ")));
        return r;
      }
      case "explore":
        line(c.dim(`  → explore (${this.cfg.exploreModel.replace("anthropic.", "")}): ${a.question}`));
        return this.explore(a.question);
    }
    throw new ToolError(`Unknown tool ${use.name}`);
  }

  /** Read-only sub-agent on the cheaper explore model. */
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
            model: this.cfg.exploreModel,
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
      const usd = recordUsage(this.cfg, this.cfg.exploreModel, msg.usage, this.project);
      spent += usd;
      this.sessionUsd += usd;
      messages.push({ role: "assistant", content: msg.content as Anthropic.Beta.BetaContentBlockParam[] });
      const uses = msg.content.filter((b): b is ToolUse => b.type === "tool_use");
      if (uses.length === 0 || msg.stop_reason === "end_turn") {
        const text = msg.content
          .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
          .map((b) => b.text)
          .join("\n");
        line(c.dim(`  ✓ explore done (${fmtUsd(spent)})`));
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
    .map((l) => (l.startsWith("- ") ? c.red(l) : l.startsWith("+ ") ? c.green(l) : l))
    .join("\n");
}
