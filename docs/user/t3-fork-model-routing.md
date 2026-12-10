# How forkT chooses models for delegated tasks

Turn on **Coordinator routing** in **Settings → Threads → Coordinators and Inbox**. The main coordinator and each project coordinator then pick a model for each task they hand off, from any account you have connected. Turning it off keeps your pools and account choices for next time.

## Coordinator model

**Coordinator model**, in the same settings section, sets the model Main and new project coordinators start on. It counts as your own choice, so any provider works, even one outside every pool; with routing on, a pay-per-token account still needs the Plan pool to allow pay-per-token accounts. Left on **Automatic**, coordinators start on a model from the Plan pool. With routing on, forkT picks it as it does for Plan tasks and says why if none is eligible. With routing off, forkT takes the first Plan pool model on a signed-in account that does not bill per token (unless your Plan pool allows pay-per-token accounts), or your default model if there is none. A coordinator that is already open keeps its model; change it from that coordinator's chat.

When you message Main and its included Codex allowance is empty, Main can spend your available ChatGPT usage credits on the same account, even if your model pools disallow pay-per-token accounts. Codex enforces your balance and spending cap. Scheduled messages and delegated tasks still use the pool rules below.

## Model pools

Each kind of work has its own pool: **Plan**, **Build**, **Review**, **Quick** and **Explore**. A pool is the ordered list of models coordinators may use for that work, and only those. Edit the pools under **Model pools**. An entry can be one model, every model of a provider, or a model on any provider, so Gemini can come from Antigravity, Cursor or OpenCode, whichever you have connected.

The default pools hold capable mid-range models rather than each provider's largest one, ordered by independent coding benchmarks from November 2026, then by price:

| Pool    | Default models, in order                                                        |
| ------- | ------------------------------------------------------------------------------- |
| Plan    | Claude Sonnet, GPT-6 Sol, Gemini Orchestrator (Neon), Gemini 4 Neon             |
| Build   | Claude Sonnet, GPT-6 Sol, Gemini 4 Neon, Composer                               |
| Review  | Claude Sonnet, GLM 5, GPT-6 Sol, Gemini 4 Neon                                  |
| Quick   | Claude Haiku, Gemini 4 Hydrogen, DeepSeek Flash, GPT-6 Terra, MiniMax, Composer |
| Explore | Claude Haiku, Gemini 4 Hydrogen, DeepSeek Flash, GPT-6 Terra, Composer          |

Entries that match no connected model are skipped. To let coordinators use a flagship model such as Claude Fable or Opus or GPT-6 Astra, add it to a pool.

When a coordinator delegates, it says which kind of work the task is. If it does not, forkT guesses from the task text. Within the pool, forkT prefers:

1. Accounts that report their allowance and have more left than the pool's minimum.
2. Accounts that report no allowance, such as fx, Pi, and OpenCode models other than OpenCode Go. They may bill per use behind the scenes, so forkT uses them only when the pool lists that provider by name or allows pay-per-token accounts.
3. Pay-per-token accounts (API key, Bedrock, custom endpoint), and only when the pool allows them. forkT never moves work from a subscription to a pay-per-token account unless you allow it for that pool.

After that it follows the pool's order, then picks the account with the most allowance left.

If a task fails twice, the coordinator can retry it in a stronger pool: Quick and Explore move up to Build, and Build moves up to Plan. The reason is recorded. With the default pools, Build and Plan share their first models, so add a flagship to the Plan pool if you want a failed build to reach it.

## Seeing why

Hover a delegated task to see why forkT chose its model, for example "Build pool (stated). 62% left in the tightest reported window." Open **Settings → Usage → Limits** for detailed meters.

## Checks and overrides

forkT checks the chosen account again when the work starts and before each later turn, including reviews and tasks delegated by children. An excluded account, or one that has reached a limit, is not used. If a model has its own allowance, the account still needs allowance in its shared windows. A pool's minimum applies when forkT picks the model; work already running continues until the account runs out. A task keeps the billing rule of the pool that chose its account, even if you later switch it to another account or model: a turn on a pay-per-token account stops unless that pool allows them.

A model you choose yourself always wins: it skips the pool's list and minimum, but still needs a signed-in account with allowance left. A pay-per-token account still needs the pool to allow pay-per-token accounts, even when you name it, because a coordinator can name an account you never chose. Starting a thread yourself keeps the usual model controls. If forkT cannot find an eligible model, it says why and what to change.
