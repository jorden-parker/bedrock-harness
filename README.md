# bedrock-harness

A lightweight coding agent for your terminal, built for web development, that talks **only** to Amazon Bedrock. Bring your Bedrock API key and use Claude to plan features, write React components and pages, build HTML mockups and run your tests, while keeping an eye on what it costs.

## Why

- **Your data stays on Bedrock.** The harness process can only open connections to `bedrock-mantle.<region>.api.aws`. Every other outbound connection from the process is blocked, and there's no telemetry, no analytics, and no web search or fetch tools.
- **Cheap to run.** It uses prompt caching, server-side context compaction, a cheaper model for read-heavy research, and a daily cost tracker with an optional budget cap.
- **Small enough to read.** About 1,500 lines of TypeScript in `src/`.

## Quick start

```bash
git clone https://github.com/jorden-parker/bedrock-harness.git
cd bedrock-harness
pnpm install                 # also builds dist/
node dist/index.js install   # puts `harness` in ~/.local/bin and adds shell completions (optional)

export AWS_BEARER_TOKEN_BEDROCK=<your Bedrock API key>
harness --check-regions   # find out which region your key works in
cd ~/code/my-react-app && harness
```

Without installing, run `node /path/to/bedrock-harness/dist/index.js` instead, or use `pnpm dev -C ~/code/my-react-app` while hacking on the harness.

You'll need Node.js 20 or newer, [pnpm](https://pnpm.io) (`corepack enable pnpm` sets it up), and a Bedrock API key with access to the Claude models you want to use.

## Install, update, uninstall

| Command | What it does |
| --- | --- |
| `harness install` | Writes a launcher to `~/.local/bin/harness` and completions for bash, zsh and fish. |
| `harness update` | Runs `git pull --ff-only` and `pnpm install --frozen-lockfile` in the checkout, then installs again. |
| `harness uninstall` | Removes the launcher and the completions. Your config, usage log and the checkout stay. |
| `harness completions <bash\|zsh\|fish>` | Prints the completion script, if you want to load it yourself. |

`~/.local/bin` must be on your `PATH`. Fish loads its completions on its own. Bash needs the `bash-completion` package. Zsh needs `fpath=(~/.local/share/zsh/site-functions $fpath)` before `compinit` in `~/.zshrc`. Files named `harness` that another tool put in those places are never overwritten or removed.

A lone `install`, `update` or `uninstall` is a command. Anything longer, such as `harness update the header`, is a prompt.

## Using it

Type a request at the prompt, for example "add a dark mode toggle to the header". The agent reads your code, proposes edits and commands, and asks before each one: `y` approves, `n` declines, `a` approves that kind of action for the rest of the session.

| Command | What it does |
| --- | --- |
| `/plan <feature>` | Plan mode. The agent explores and writes `plans/<name>.md` without changing code. |
| `/build [plan]` | Leaves plan mode and implements the plan. |
| `/mockup <description>` | Builds a self-contained HTML mockup in `mockups/` (no CDNs or external assets). |
| `/component <description>` | Builds a React component that follows your project's conventions. |
| `/page <description>` | Builds a page or layout that fits your router (Next.js, React Router, Remix). |
| `/open <file>` | Opens a file, such as a mockup, in your browser. |
| `/cost` | Today's spend by model, plus the last 7 days. |
| `/budget <usd>` / `off` / `stop` / `warn` | Daily budget. `warn` (default) warns, `stop` refuses new requests. |
| `/model opus\|sonnet\|haiku\|<id>` | Switches model and starts a fresh conversation. |
| `/effort low\|medium\|high\|xhigh\|max` | How hard the model thinks. Lower is cheaper. |
| `/auto edits\|commands\|off` | Auto-approve edits or commands for this session. |
| `/regions [list]` | Tests which regions accept your key. |
| `/clear`, `/help`, `/exit` | |

Ctrl+C stops the current reply. Press it twice when idle to quit.

The status line above the prompt shows the model, effort, context size, this session's cost, and today's total.

### Project instructions

Put a `HARNESS.md` (or `CLAUDE.md` / `AGENTS.md`) in your project root to tell the agent about your stack and conventions. See [`HARNESS.example.md`](HARNESS.example.md).

## Configuration

Settings live in `~/.bedrock-harness/config.json`. Everything is optional:

```json
{
  "region": "us-east-2",
  "model": "anthropic.claude-opus-5-5",
  "exploreModel": "anthropic.claude-haiku-5-5",
  "effort": "medium",
  "dailyBudgetUsd": 5,
  "budgetMode": "warn",
  "priceMultiplier": 1,
  "prices": {
    "anthropic.claude-opus-5-5": { "input": 4, "output": 20, "cacheWrite": 5, "cacheRead": 0.2 }
  }
}
```

Environment variables: `AWS_BEARER_TOKEN_BEDROCK` (required), `HARNESS_REGION`, `HARNESS_MODEL`, `HARNESS_DAILY_BUDGET`, and `HARNESS_BASE_URL` (for a VPC endpoint).

## How it keeps costs down

- **Prompt caching.** The system prompt and tool list never change during a session, so every turn after the first reads the conversation from cache at a fraction of the input price.
- **Compaction.** When a conversation gets long, Bedrock summarises the older part server-side instead of resending everything.
- **A cheaper explorer.** The main model can hand broad questions ("how is routing set up?") to the `explore` tool, which runs on Claude Haiku and returns a short summary, so large file reads never enter the main conversation.
- **Effort control.** The default is `medium`. Use `/effort low` for simple edits and `high` for tricky bugs.
- **Daily tracker.** Every request's token usage is logged to `~/.bedrock-harness/usage.jsonl` and priced with the table in your config.

Costs are estimates. The default prices are Anthropic's list prices. Amazon Bedrock sets its own prices, and regional endpoints can carry a premium, so check [Bedrock pricing](https://aws.amazon.com/bedrock/pricing/) and set `prices` or `priceMultiplier` to match your bill.

## Data boundary details

- The harness only connects to `bedrock-mantle.<region>.api.aws` (or your `baseURL`). This is enforced in-process by `src/netguard.ts`.
- Your key is passed straight to the Bedrock client. It's never written to disk or logged.
- The model can't reach the internet itself, because there are no web tools. Commands it runs through `run_command` execute in your shell (for example `pnpm test`) and need your approval, so read each one before saying yes, and keep `/auto commands` off if that matters to you.
- Mockups are told to use no external resources, so opening one in a browser doesn't load anything from the internet.
- If the main model declines a request, the SDK retries it on a fallback model (`fallbackModel`, Claude Opus 4.8 by default). That retry also goes only to Bedrock.

## Development

```bash
pnpm dev -C ../some-project   # run from source
pnpm typecheck
pnpm test
pnpm build
```

## License

MIT
