import type Anthropic from "@anthropic-ai/sdk";
import { APIError, BetaFallbackState } from "@anthropic-ai/sdk";
import type { AnthropicBedrockMantle } from "@anthropic-ai/bedrock-sdk";
import type { Config } from "./config.js";
import { recordUsage, spentToday, formatUsd } from "./cost.js";
import { EXPLORE_SYSTEM, PLAN_MODE_NOTE } from "./prompts.js";
import {
  TOOL_DEFINITIONS,
  TOOL_INPUT_SCHEMAS,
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
import { color, ensureNewline, print, printLine } from "./ui.js";
import path from "node:path";

type MessageParam = Anthropic.Beta.BetaMessageParam;
type ToolResult = Anthropic.Beta.BetaToolResultBlockParam;
type ToolUse = Anthropic.Beta.BetaToolUseBlock;
type ToolInput = Record<string, any>;

type Ask = (question: string) => Promise<string>;

const BETAS: Anthropic.Beta.AnthropicBeta[] = ["compact-2026-01-12"];
const MAX_TURN_STEPS = 60;
const STOP_REASONS_THAT_CONTINUE_THE_TURN = new Set<string | null>(["pause_turn", "compaction"]);
const CUT_OFF_BY_MAX_TOKENS = "Your output hit max_tokens and this tool call was cut off. Split the work into smaller steps.";

const readOnlyToolRunners: Record<string, (root: string, input: ToolInput) => string> = {
  read_file: (root, input) => readFile(root, input.path, input.offset, input.limit),
  list_files: (root, input) => {
    const files = listFiles(root, input.path, input.pattern);
    const listed = files.slice(0, 1000).join("\n") || "No files.";
    return files.length > 1000 ? `${listed}\n[${files.length - 1000} more]` : listed;
  },
  search: (root, input) => search(root, input.pattern, input.path, input.file_pattern),
};

const blockStartPrinters: Record<string, (block: any) => unknown> = {
  thinking: () => print(color.dim("\n✻ ")),
  text: ensureNewline,
  compaction: () => printLine(color.dim("\n[Compacting earlier conversation to save tokens...]")),
  fallback: (block) => printLine(color.yellow(`\n[Main model declined; continuing on ${block.to.model}]`)),
};

function printStreamEvent(event: Anthropic.Beta.BetaRawMessageStreamEvent) {
  if (event.type === "content_block_start") return blockStartPrinters[event.content_block.type]?.(event.content_block);
  if (event.type !== "content_block_delta") return;
  if (event.delta.type === "thinking_delta") print(color.dim(event.delta.thinking));
  else if (event.delta.type === "text_delta") print(event.delta.text);
}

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
    const dailyBudget = this.config.dailyBudgetUsd;
    if (dailyBudget == null) return;
    const spent = spentToday();
    if (spent >= dailyBudget) {
      if (this.config.budgetMode === "stop") {
        throw new BudgetExceededError(
          `Daily budget of ${formatUsd(dailyBudget)} reached (spent ${formatUsd(spent)} today). Raise it with /budget <amount> or /budget off.`,
        );
      }
      printLine(color.yellow(`⚠ Daily budget of ${formatUsd(dailyBudget)} reached (spent ${formatUsd(spent)} today).`));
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
          printLine(color.red("\nThe model declined this request."));
          return;
        }
        if (STOP_REASONS_THAT_CONTINUE_THE_TURN.has(message.stop_reason)) continue;

        const cutOff = message.stop_reason === "max_tokens";
        const toolUses = message.content.filter((block): block is ToolUse => block.type === "tool_use");
        if (toolUses.length === 0) {
          if (cutOff) printLine(color.yellow("\n[Reply hit the max_tokens limit.]"));
          return;
        }
        this.messages.push({ role: "user", content: await this.runTools(toolUses, cutOff) });
        if (this.abort.signal.aborted) return;
      }
      printLine(color.yellow(`\n[Stopped after ${MAX_TURN_STEPS} steps. Say "continue" to keep going.]`));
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
          tools: TOOL_DEFINITIONS,
          messages: this.messages,
          thinking: { type: "adaptive", display: "summarized" },
          output_config: { effort: this.config.effort },
          cache_control: { type: "ephemeral" },
          betas: BETAS,
          context_management: { edits: [{ type: "compact_20260112" }] },
        },
        { signal, fallbackState: this.fallbackState },
      );

      stream.on("streamEvent", printStreamEvent);

      let message: Anthropic.Beta.BetaMessage;
      try {
        message = await stream.finalMessage();
        jsonRetries = 0;
      } catch (error) {
        if (signal.aborted) {
          printLine(color.yellow("\n[Interrupted]"));
          return null;
        }
        if (error instanceof APIError || jsonRetries++ >= 2) throw error;
        printLine(color.dim("\n[Tool input could not be parsed or the connection dropped; retrying]"));
        continue;
      }
      ensureNewline();

      const costUsd = recordUsage(this.config, this.config.model, message.usage, this.project);
      this.sessionUsd += costUsd;
      const usage = message.usage;
      this.lastInputTokens = (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
      return message;
    }
  }

  private async approve(prompt: string, kind: "edit" | "command"): Promise<boolean> {
    if (kind === "edit" && this.config.autoApproveEdits) return true;
    if (kind === "command" && this.config.autoApproveCommands) return true;
    const answer = (await this.ask(`${prompt}\n${color.bold("Allow?")} [y]es / [n]o / [a]lways this session: `)).trim().toLowerCase();
    if (answer === "a" || answer === "always") {
      if (kind === "edit") this.config.autoApproveEdits = true;
      else this.config.autoApproveCommands = true;
      return true;
    }
    return answer === "y" || answer === "yes";
  }

  private async runTools(toolUses: ToolUse[], cutOff: boolean): Promise<ToolResult[]> {
    const results: ToolResult[] = [];
    for (const toolUse of toolUses) {
      const interrupted = this.abort?.signal.aborted ? "Interrupted by the user." : undefined;
      const reasonNotToRun = cutOff ? CUT_OFF_BY_MAX_TOKENS : interrupted;
      if (reasonNotToRun) {
        results.push({ type: "tool_result", tool_use_id: toolUse.id, is_error: true, content: reasonNotToRun });
        continue;
      }
      try {
        const content = await this.runTool(toolUse);
        results.push({ type: "tool_result", tool_use_id: toolUse.id, content });
      } catch (error) {
        const errorMessage = error instanceof ToolError ? error.message : `Tool failed: ${(error as Error).message}`;
        printLine(color.red(`  ✗ ${errorMessage}`));
        results.push({ type: "tool_result", tool_use_id: toolUse.id, is_error: true, content: errorMessage });
      }
    }
    return results;
  }

  private toolRunners: Record<string, (input: ToolInput) => string | Promise<string>> = {
    read_file: (input) => {
      printLine(color.dim(`  → read ${input.path}${input.offset ? `:${input.offset}` : ""}`));
      return readOnlyToolRunners.read_file(this.root, input);
    },
    list_files: (input) => {
      printLine(color.dim(`  → list ${input.path ?? "."}${input.pattern ? ` (${input.pattern})` : ""}`));
      return readOnlyToolRunners.list_files(this.root, input);
    },
    search: (input) => {
      printLine(color.dim(`  → search /${input.pattern}/${input.file_pattern ? ` in ${input.file_pattern}` : ""}`));
      return readOnlyToolRunners.search(this.root, input);
    },
    write_file: async (input) => {
      confine(this.root, input.path);
      const lines: string[] = input.content.split("\n");
      const more = lines.length > 30 ? color.dim(`\n  ... (${lines.length} lines total)`) : "";
      const approved = await this.approve(`\n${color.cyan(`✎ Write ${input.path}`)}\n${color.dim(lines.slice(0, 30).join("\n"))}${more}`, "edit");
      if (!approved) return "The user declined this write.";
      const result = writeFile(this.root, input.path, input.content);
      printLine(color.green(`  ✓ ${result}`));
      return result;
    },
    edit_file: async (input) => {
      confine(this.root, input.path);
      const approved = await this.approve(`\n${color.cyan(`✎ Edit ${input.path}`)}\n${colorDiff(editPreview(input.old_string, input.new_string))}`, "edit");
      if (!approved) return "The user declined this edit.";
      const result = editFile(this.root, input.path, input.old_string, input.new_string, input.replace_all);
      printLine(color.green(`  ✓ ${result}`));
      return result;
    },
    run_command: async (input) => {
      const approved = await this.approve(`\n${color.cyan("$ " + input.command)}`, "command");
      if (!approved) return "The user declined to run this command.";
      const result = await runCommand(this.root, input.command, input.timeout_seconds, this.abort?.signal);
      const tail = result.split("\n").slice(-8).join("\n");
      printLine(color.dim(tail.replace(/^/gm, "  ")));
      return result;
    },
    explore: (input) => {
      printLine(color.dim(`  → explore (${this.config.exploreModel.replace("anthropic.", "")}): ${input.question}`));
      return this.explore(input.question);
    },
  };

  private async runTool(toolUse: ToolUse): Promise<string> {
    const schema = TOOL_INPUT_SCHEMAS[toolUse.name];
    if (!schema) throw new ToolError(`Unknown tool ${toolUse.name}`);
    const parsed = schema.safeParse(toolUse.input);
    if (!parsed.success) {
      throw new ToolError(`Invalid input for ${toolUse.name}: ${parsed.error.message}. Raw: ${JSON.stringify(toolUse.input).slice(0, 500)}`);
    }
    const input = parsed.data as ToolInput;
    const writesPlan = toolUse.name === "write_file" && path.relative(this.root, confine(this.root, input.path)).startsWith("plans" + path.sep);
    if (this.planMode && !READ_ONLY_TOOLS.has(toolUse.name) && !writesPlan) {
      throw new ToolError("Plan mode is on: only reading and writing the plan under plans/ is allowed.");
    }
    return this.toolRunners[toolUse.name](input);
  }

  private async explore(question: string): Promise<string> {
    const tools = TOOL_DEFINITIONS.filter((tool) => Object.hasOwn(readOnlyToolRunners, tool.name)).map((tool) => {
      const { eager_input_streaming: _eagerInputStreaming, ...rest } = tool;
      return rest;
    });
    const messages: MessageParam[] = [{ role: "user", content: question }];
    let spent = 0;
    for (let step = 0; step < 25; step++) {
      this.checkBudget();
      const message = await this.client.beta.messages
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
      const costUsd = recordUsage(this.config, this.config.exploreModel, message.usage, this.project);
      spent += costUsd;
      this.sessionUsd += costUsd;
      messages.push({ role: "assistant", content: message.content as Anthropic.Beta.BetaContentBlockParam[] });
      const toolUses = message.content.filter((block): block is ToolUse => block.type === "tool_use");
      if (toolUses.length === 0 || message.stop_reason === "end_turn") {
        const text = message.content
          .filter((block): block is Anthropic.Beta.BetaTextBlock => block.type === "text")
          .map((block) => block.text)
          .join("\n");
        printLine(color.dim(`  ✓ explore done (${formatUsd(spent)})`));
        return text || "(The explorer returned no answer.)";
      }
      const results: ToolResult[] = [];
      for (const toolUse of toolUses) {
        try {
          const input = TOOL_INPUT_SCHEMAS[toolUse.name].parse(toolUse.input) as ToolInput;
          results.push({ type: "tool_result", tool_use_id: toolUse.id, content: readOnlyToolRunners[toolUse.name](this.root, input) });
        } catch (error) {
          results.push({ type: "tool_result", tool_use_id: toolUse.id, is_error: true, content: (error as Error).message });
        }
      }
      messages.push({ role: "user", content: results });
    }
    return "The explorer ran out of steps before finishing.";
  }
}

function colorDiff(diff: string): string {
  return diff
    .split("\n")
    .map((diffLine) => (diffLine.startsWith("- ") ? color.red(diffLine) : diffLine.startsWith("+ ") ? color.green(diffLine) : diffLine))
    .join("\n");
}
