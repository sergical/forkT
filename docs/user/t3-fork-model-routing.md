# How forkT chooses models for delegated tasks

Turn on **Coordinator routing** in **Settings → Threads → Coordinators and Inbox**. The main coordinator and each project coordinator then pick a model for each task they hand off, from any account you have connected. Turning it off keeps your pools and account choices for next time.

## Model pools

Each kind of work has its own pool: **Plan**, **Build**, **Review**, **Quick** and **Explore**. A pool is the ordered list of models coordinators may use for that work, and only those. Edit the pools under **Model pools**. An entry can be one model, every model of a provider, or a model on any provider, so Gemini can come from Antigravity, Cursor or OpenCode, whichever you have connected.

The default pools follow independent coding benchmarks from November 2026. Planning goes first to Claude Fable and Opus, then GPT-6 Astra and Gemini 4 Neon. Building goes to Sonnet, Opus, GPT-6 Sol and Gemini 4 Neon. Reviews go to Opus and Sonnet first. Quick and Explore work goes to fast, cheap models such as Haiku, Gemini 4 Hydrogen and DeepSeek Flash. Entries that match no connected model are skipped.

When a coordinator delegates, it says which kind of work the task is. If it does not, forkT guesses from the task text. Within the pool, forkT prefers:

1. Accounts that report their allowance and have more left than the pool's minimum.
2. Accounts that report no allowance, such as fx, Pi, and OpenCode models other than OpenCode Go. They may bill per use behind the scenes, so forkT uses them only when the pool lists that provider by name or allows pay-per-token accounts.
3. Pay-per-token accounts (API key, Bedrock, custom endpoint), and only when the pool allows them. forkT never moves work from a subscription to a pay-per-token account unless you allow it for that pool.

After that it follows the pool's order, then picks the account with the most allowance left.

If a task fails twice, the coordinator can retry it in a stronger pool: Quick and Explore move up to Build, and Build moves up to Plan. The reason is recorded.

## Seeing why

Hover a delegated task to see why forkT chose its model, for example "Build pool (stated). 62% left in the tightest reported window." Open **Settings → Usage → Limits** for detailed meters.

## Checks and overrides

forkT checks the chosen account again when the work starts and before each later turn, including reviews and tasks delegated by children. An excluded account, or one that has reached a limit, is not used. If a model has its own allowance, the account still needs allowance in its shared windows. A pool's minimum applies when forkT picks the model; work already running continues until the account runs out. A task keeps the billing rule of the pool that chose its account, even if you later switch it to another account or model: a turn on a pay-per-token account stops unless that pool allows them.

A model you choose yourself always wins: it skips the pool's list and minimum, but still needs a signed-in account with allowance left. A pay-per-token account still needs the pool to allow pay-per-token accounts, even when you name it, because a coordinator can name an account you never chose. Starting a thread yourself keeps the usual model controls. If forkT cannot find an eligible model, it says why and what to change.
