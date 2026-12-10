# bedrock-harness

A lightweight coding agent for your terminal, built for web development, that talks **only** to the Anthropic-compatible endpoint you point it at, such as your company's proxy. Bring the endpoint's URL and your key and use Claude to plan features, write React components and pages, build HTML mockups and run your tests, while keeping an eye on what it costs.

## Why

- **Your data stays on your endpoint.** The harness process can only open connections to the host in `HARNESS_BASE_URL`. Every other outbound connection from the process is blocked, and there's no telemetry, no analytics, and no web search or fetch tools.
- **Cheap to run.** It uses prompt caching, server-side context compaction, a cheaper model for read-heavy research, and a daily cost tracker with an optional budget cap.
- **Small enough to read.** About 1,650 lines of TypeScript in `src/`.

## Quick start

```bash
git clone https://github.com/jorden-parker/bedrock-harness.git
cd bedrock-harness
pnpm install                 # also builds dist/
node dist/index.js install   # puts `harness` in ~/.local/bin and adds shell completions (optional)
```

Copy the example settings and fill them in:

```bash
cp .env.example .env
```

```bash
HARNESS_BASE_URL=https://<your proxy>
HARNESS_API_KEY_COMMAND="jq -r '<field>' ~/<token file>"
```

Then:

```bash
harness --models   # the model ids your endpoint accepts
cd ~/code/my-react-app && harness
```

Without installing, run `node /path/to/bedrock-harness/dist/index.js` instead, or use `pnpm start -C ~/code/my-react-app` while hacking on the harness.

You'll need Node.js 20.12 or newer, [pnpm](https://pnpm.io) (`corepack enable pnpm` sets it up), and an endpoint that speaks the Anthropic Messages API, with a key for it. To use Anthropic directly, set `HARNESS_BASE_URL=https://api.anthropic.com`.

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
| `/models` | Lists the model ids your endpoint accepts. |
| `/clear`, `/help`, `/exit` | |

Ctrl+C stops the current reply. Press it twice when idle to quit.

The status line above the prompt shows the model, effort, context size, this session's cost, and today's total.

### Project instructions

Put a `HARNESS.md` (or `CLAUDE.md` / `AGENTS.md`) in your project root to tell the agent about your stack and conventions. See [`HARNESS.example.md`](HARNESS.example.md).

## Configuration

### Environment variables and `.env` files

| Variable | What it does |
| --- | --- |
| `HARNESS_BASE_URL` | Required. The Anthropic-compatible endpoint to talk to, such as your proxy. |
| `HARNESS_API_KEY_COMMAND` | A shell command that prints the API key. It runs before every request. |
| `ANTHROPIC_API_KEY` | The API key, when there is no key command. |
| `HARNESS_TOKEN_REFRESH_COMMAND` | A shell command that renews an expired key. It runs when the endpoint answers 401. |
| `HARNESS_MODEL` | `opus`, `sonnet`, `haiku`, or a model id your endpoint accepts. |
| `HARNESS_DAILY_BUDGET` | Daily budget in USD. |

Export them in your shell, or write them to a file in the `bedrock-harness` folder, one `NAME=value` per line. [`.env.example`](.env.example) lists them all. There is one file per endpoint:

| File | For | Read by |
| --- | --- | --- |
| `.env` | The real endpoint | `harness` and `pnpm start` |
| `.env.local` | A proxy running on this machine | `pnpm dev` |

- Each command reads only its own file, so a value missing from `.env.local` is never filled in from `.env`.
- An exported variable wins over the file, and the file wins over `config.json`.
- Both files are ignored by git. They are read from the `bedrock-harness` folder, whichever folder you run `harness` from.
- A `.env` in the project you are working on is never read, because it could point the harness at another endpoint or make it run a command.

### `config.json`

Other settings live in `~/.bedrock-harness/config.json`. Everything in it is optional:

```json
{
  "baseURL": "https://<your proxy>",
  "apiKeyCommand": "jq -r '<field>' ~/<token file>",
  "tokenRefreshCommand": "<the command that renews your token>",
  "model": "claude-opus-5-5",
  "exploreModel": "claude-haiku-5-5",
  "fallbackModel": "claude-opus-4-8",
  "effort": "medium",
  "dailyBudgetUsd": 5,
  "budgetMode": "warn",
  "priceMultiplier": 1,
  "prices": {
    "claude-opus-5-5": { "input": 4, "output": 20, "cacheWrite": 5, "cacheRead": 0.2 }
  }
}
```

### The key and token expiry

- `HARNESS_API_KEY_COMMAND` is a shell command that prints the key. It runs before every request, so a token that another program renews in a file is picked up without restarting. Without it, the key is `ANTHROPIC_API_KEY`, read once per request from the environment.
- `HARNESS_TOKEN_REFRESH_COMMAND` runs when the endpoint answers 401. The key is then read again and the request is sent once more. A second 401 is reported.
- The key is sent as both `Authorization: Bearer` and `x-api-key`, because proxies differ in which header they read.

### Model names

Model names are sent as you give them. `opus`, `sonnet` and `haiku` stand for `claude-opus-5-5`, `claude-sonnet-5-5` and `claude-haiku-5-5`. If your endpoint uses other names, run `harness --models` and set `model`, `exploreModel` and `fallbackModel` to ids from that list.

## How it keeps costs down

- **Prompt caching.** The system prompt and tool list never change during a session, so every turn after the first reads the conversation from cache at a fraction of the input price.
- **Compaction.** When a conversation gets long, the API summarises the older part server-side instead of resending everything.
- **A cheaper explorer.** The main model can hand broad questions ("how is routing set up?") to the `explore` tool, which runs on Claude Haiku and returns a short summary, so large file reads never enter the main conversation.
- **Effort control.** The default is `medium`. Use `/effort low` for simple edits and `high` for tricky bugs.
- **Daily tracker.** Every request's token usage is logged to `~/.bedrock-harness/usage.jsonl` and priced with the table in your config.

Costs are estimates: token counts from each response, times the price of the model the response names. The default prices are Anthropic's list prices. A price applies to any model name that contains its id, so `us.anthropic.claude-opus-5-5` is priced as `claude-opus-5-5`. A model with no price counts as $0, so add it to `prices` if `/cost` shows one. Set `priceMultiplier` if your provider charges a premium.

## Data boundary details

- The harness only connects to the host in `HARNESS_BASE_URL`, over HTTPS (plain HTTP is allowed for localhost only). This is enforced in-process by `src/netguard.ts`. Your key command and token refresh command are separate processes, so the guard doesn't apply to them.
- Your key is passed straight to the Anthropic client. The harness never writes it to disk or logs it.
- The model can't reach the internet itself, because there are no web tools. Commands it runs through `run_command` execute in your shell (for example `pnpm test`) and need your approval, so read each one before saying yes, and keep `/auto commands` off if that matters to you.
- Commands from `run_command` don't get `ANTHROPIC_API_KEY`, `HARNESS_API_KEY_COMMAND`, `HARNESS_TOKEN_REFRESH_COMMAND` or `AWS_BEARER_TOKEN_BEDROCK`. They are separate processes, so the network guard doesn't cover them. A command that reads your token file directly can still see the key.
- The model can't write or edit files inside the `bedrock-harness` folder, even when your project contains it. So it can't plant settings in `.env` or change the harness's code.
- Mockups are told to use no external resources, so opening one in a browser doesn't load anything from the internet.
- If the main model declines a request, the SDK retries it on a fallback model (`fallbackModel`, Claude Opus 4.8 by default). That retry also goes only to your endpoint.

## Development

```bash
pnpm start -C ../some-project   # run from source against the real endpoint (.env)
pnpm dev -C ../some-project     # run from source against a local proxy (.env.local)
pnpm typecheck
pnpm test
pnpm build
```

`pnpm test` never reads either file; the tests talk to servers they start themselves.

### Testing against a local proxy

1. Start your proxy's development server.
2. Run `cp .env.example .env.local` and set `HARNESS_BASE_URL=http://localhost:<port>` in it. Plain `http://` is allowed for `localhost` and `127.0.0.1` only.
3. Run `pnpm dev --models` to list the models it accepts.
4. Run `pnpm dev -C ../some-project "say hello"` to send one prompt.

## License

MIT
