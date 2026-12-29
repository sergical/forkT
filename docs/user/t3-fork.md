# forkT

forkT is an independent fork of [T3 Code](https://github.com/pingdotgg/t3code). Download [forkT for Apple silicon Macs](https://getforkt.com/download). Visit [forkT on GitHub](https://github.com/sergical/forkT) for the project.

To reuse accounts on this computer, choose **Settings → Providers → Import providers**. You can also import during setup. forkT brings over provider settings, model order, hidden models, favorites and the default model, preserving your existing choices. It leaves sign-ins and environment variables in T3 Code. Check each account’s status and sign in again if needed. Changes in either app stay separate.

## Work across projects

**Main coordinator** opens on the home screen. Ask Main for work across projects, or choose **Coordinator** in a project folder to work directly with that project. You can change a coordinator’s model and permission mode in its composer.

On macOS, **⌘1** opens Main and **⌘2** opens **Inbox**. Other sidebar shortcuts start at **⌘3**. You can also open Inbox, a coordinator or Dream from **Settings → Threads**.

On web and desktop, type `@` and part of a project name to choose a project. Exact project and folder names appear first. If two projects share a name, check the folder path before choosing. Typing a project name directly can highlight it with its icon and color. The text stays editable. Work starts when you send your message.

For suggestions when you haven't named a project, turn on **Settings → Labs → Jev project suggestions** and save a TypeSafe API key. This is off by default. Once enabled, pausing while typing in Main sends draft text and project names to TypeSafe, which may charge for requests. Choose a suggestion to add its name to your draft. You can undo it before sending. The switch applies to this device and environment. The key is shared by devices connected to that environment.

You can ask for several things across projects in one message. Main groups the work by project, answers status questions itself, and starts independent requests together. Each request gets its own worker thread, so a later one doesn’t wait for earlier work in the same project. A request that builds on an earlier one starts after that one reports. If a worker reaches a usage limit, Main hears about it right away. When the worker resumes, its result goes to the project’s coordinator, and you can open the worker from Main’s report. A free project coordinator can also split a request with several results among workers. When the reports arrive, Main brings the results and any blockers together. If a project has no coordinator yet, Main’s first handoff creates one. Main leaves an archived coordinator alone.

On desktop and web, running work shows in the sidebar, under its project folder. Main lists a pending request above the conversation when the sidebar isn’t showing its workers, for example before any has started, while the sidebar is closed or searching, or when its folder or heading is collapsed. When several projects take work from the same message, Main counts the reports received for that message. You can keep using Main or open a worker to follow its progress. Questions, plan reviews and approvals go to **Inbox** on the project’s machine. When a project reports back, Main shows a short digest of each outcome and its entry leaves the pending list. The project’s conversation keeps the full report. Select the quoted opening under the digest to go to that reply.

In the sidebar’s folder view, workers started for a new Main request appear together under its title. While any of them is working or needs you, they show in the open folder. Collapse that heading to put the workers away. Expand **All threads** to see the rest of the project’s work, including finished requests. A **+** after the count means there’s older history to load. Threads you started yourself and older workers without a recorded request remain separate.

To put a project aside, right-click its name and choose **Hide from sidebar**. This only changes the list on this device. Work continues and questions still reach **Inbox**. To bring the folder back, expand **Hidden projects** and choose **Show in sidebar**. To remove a finished project from project pickers too, [archive it in Settings](project-settings.md#pin-and-archive-projects).

## Memory and Dream

Open **Settings → Memories** from Settings, the sidebar shortcut, or with **⌘K** to browse saved memory.

In Auto mode, tell the project coordinator “remember this rule for this project” or ask it to update a saved rule. Main can do the same for its own cross-project decisions. Project memory is shared by that project's threads and worktrees. The main coordinator has its own notes for cross-project work and conversations outside a project. Personal preferences can be included across projects on the same environment. New project threads start with a compact index of current project decisions. Coordinators see an index of active decisions in their own scope, can open a decision and its evidence, and can browse the rest when the index exceeds the prompt budget. Relevant notes are included in later agent turns; current instructions and code still take precedence. Read an entry to see its source excerpts and revisions. Forgetting removes its saved content, source copies, and history from memory; it does not erase original conversations or context already delivered to an agent.

When a run finishes, forkT asks your text generation model what the agents learned and saves up to three new notes to project or Main memory. Main automatically captures only standing decisions or preferences you explicitly stated. Changes to existing notes go through Dream review. Every automatic note links to the messages it came from, and a saved decision must quote words you typed yourself, not a prompt from another agent or a scheduled task. Notes saved this way show an **auto** badge and an **Undo** on the note; **Memories → Activity** lists recent automatic changes with **Undo**. Turn off **Automatic memory capture** in **Memories → Settings** to stop it. Personal preferences are never saved automatically.

On desktop and web, **Memories → Review** can flag a newer project decision with a title similar to a note in Main. Compare the wording before you decide. **Keep Main’s note** confirms the current wording. **Replace Main’s note** copies the project title and text into Main, where other projects can use it. The original project note and its sources stay in that project. You can still see the previous version in Main’s note history.

A note can cite code as `path:line` at a commit. Before a note goes into an agent's brief, forkT checks that the cited lines are still in the file; if not, the note is marked **Code changed** and left out until someone revises it. Dream considers older notes for review. Notes stay saved until they are archived or forgotten. In long threads, later turns get up to three relevant notes the thread hasn't seen recently, along with the index of decisions.

Dream reviews Main and each project separately. All worktrees in a project share its notes. Main reviews its own conversation and cross-project notes. Personal preferences stay outside Dream. Each scope becomes eligible after three finished runs and 30 quiet minutes, at most once a day. Turn off **Automatic Dream reviews** in **Memories → Settings** to pause scheduled reviews.

A Dream can finish with no suggestions. It looks for a standing instruction or a specific fix worth repeating, and compares proposed actions with saved notes and suggestions awaiting your decision. Main needs your words setting a standing rule, or evidence from separate conversations or at least 30 minutes apart. Project preferences and decisions also need a message you wrote.

When you upgrade, forkT rechecks open suggestions. Older proposals that lack support or repeat a saved rule leave the queue. You can reopen them with **Undo** in the original review under **Activity**. Saved notes and past decisions stay intact.

On desktop and web, open **Memories → Review**, choose Main or a project and select **Review now**. A review can reuse an active or unchanged result. Compare the current and proposed wording, check the source messages, then save or keep each note. You can undo a decision from the review while the note is still unchanged. **Activity** includes previous reviews and unsuccessful attempts.

In **Memories → Settings**, choose the environment and a **Dream reviewer**. By default Dream follows the coordinator. You can select a different account and model without changing your chats. **Fallback reviewer** is off by default. If the primary account reports an exhausted allowance before a review starts, forkT can send the same evidence to the fallback you chose. That account may charge for usage. Providers that do not report limits cannot trigger this switch. On mobile, choose a single environment in **Settings → Threads** to configure the reviewer.

Dream asks the selected reviewer for suggestions. No tool permissions are required. forkT checks the account, source messages, and note revisions before saving the review. If the reply has an invalid format or cites a message outside the review, forkT asks the same reviewer for one correction. The extra turn may count toward your usage. If the correction fails, your notes stay unchanged.

On desktop and web, **Dream** in the chat header shows how many suggestions are waiting for you in that conversation. Open a suggestion to compare the wording and check its sources. You can decide there and undo your last decision without leaving the chat. Open **Activity** for earlier reviews, including failed runs and automatic changes. An automatic Dream can archive one exact duplicate when the kept note already includes all its evidence. The review lists the change with **Undo saved changes**. Other memory changes wait for your decision. Choose **Save note** to add a memory, **Update note** to revise it, or **Archive** to retire it. **Dismiss** and **Keep as is** leave your notes unchanged. Proposed changes to `AGENTS.md`, `CLAUDE.md` or a project skill show the exact text; choose **Open as branch** to have an agent make the edit in a new worktree thread you can review and merge. Dream never changes your files or personal preferences directly. An automatic review that finds nothing leaves your chat quiet. Dream reads up to 60 recent message excerpts and a limited set of saved memories, including older and flagged entries. It can miss changes outside that sample.

## Choose a checkout for project work

When asking Main to hand work to a project, name the checkout if the work needs a particular branch or uncommitted changes. The handoff reports its starting folder. To give a project a standing handoff checkout, set `projectHandoffCheckout` to its absolute path in that project's entry under `projectSettingsOverrides` in the environment's server settings. A checkout named in a request takes precedence. With neither set, work starts in the project folder.

Your project coordinator uses the project’s **Workspace** setting when it hands work to a worker. Choose **New worktree** for a separate checkout or **Current checkout** to share the coordinator’s working files. In a project with several repositories, forkT prepares the selected repositories. A plain folder with no repositories stays shared. You can override the setting for one task, for example by asking a reviewer to use the current checkout to see your uncommitted edits.

The [delegation guide](t3-fork-model-routing.md) explains how coordinators choose an account and model for child tasks.

## Inbox

Answer questions, review plans, and approve or decline requests in **Inbox**. The sidebar shows the number of decisions waiting. Each item links to the thread that asked, and Back returns to your place in the queue. For app access, open **Approval details** to check what the provider supplied. **Approve** allows the requested call once. **Decline** refuses it. A longer grant, when available, is a separate choice. When you choose a response, the item leaves Inbox immediately. Each response has its own **Undo** notification for 12 seconds before it sends. You can undo responses in any order. Dismissing a notification leaves its send time unchanged. Reloading the app before a response sends cancels it. If delivery fails, Inbox restores any request that still needs an answer. When the agent that asked marks one option as its recommendation, Inbox labels it **Recommended** and starts with it selected; nothing is sent until you press Send. Memory and coordinator state live on the project's environment; they are not synchronized between machines.

## Diagnostics

Packaged forkT sends crash reports, diagnostic logs and performance traces to Sentry. Agent traces include the provider, model, timing, token counts when available, tool names, result sizes when available and identifiers that group turns by conversation. By default, they omit prompt and reply text, tool inputs and tool results. Launch forkT with `T3_FORK_SENTRY=0` or `DO_NOT_TRACK=1` to turn off automatic reporting. A managed policy that disables telemetry also turns it off. Browsers connected to your forkT server respect the server setting and the browser’s Do Not Track preference.

To share new messages from one conversation with Sentry, open its thread menu and turn on **Send new messages and replies to Sentry**. You can turn it off in the same menu. Sharing starts off for each conversation, including workers. Sharing messages alone does not share tool contents. Turning off sharing also stops any separately enabled tool reporting for that conversation. Full tool reporting sends unfiltered arguments and results to Sentry. These can include credentials, code, file contents and messages from other people.

In **Sentry → Explore → Agents**, the LLM call count shows how many provider turns forkT observed. A provider can make several internal requests during one turn. The summary shows the last user input for each turn and groups its assistant updates. To see an initial question, a mid-turn instruction, and progress in their original order, open the chat span and read its input and output messages by their `ordinal` values.

## Import projects

To bring existing work over, choose **Import from T3 Code** during setup or in **Settings → Projects** for the computer that has the files. Select the project folders and worktrees you want. forkT opens those checkouts in place, including uncommitted changes. Removing a checkout on disk affects both apps. Chats, credentials and running tasks stay with T3 Code.

New installations keep data in `~/.forkt`. When your existing profile is in `~/.t3-fork-lab`, forkT keeps using it so worktree paths and launchers continue to work. An explicit home directory still takes precedence.

## Update forkT desktop

Release builds check [forkT releases](https://github.com/sergical/forkT/releases) on GitHub. Use **Check for Updates** to check manually. Save your work before restarting.

A local Mac build uses the same controls and only looks for builds prepared on that Mac. With signing and notarization configured, run `vp run dist:desktop:local` from the checkout to prepare a new build. Open forkT to download and restart when ready. The command does not publish a release or start a scheduled job.

## Try UI changes in forkT desktop

Use [Custom Frontends](custom-frontends.md) for changes to the composer, sidebar or other web views. Start with a checkout that matches your installed **forkT** version. Main, Dream, memory, Inbox and Jev rely on forkT’s server. Changes to that server, the desktop bridge or the messages they exchange need a matching full build.

1. From the checkout root, run `vp i` and then `vp run build:fork-frontend`. Add `--watch` to rebuild as you edit.
2. Save any unsent work. In forkT, choose **View → Use Custom Frontend…** and select `apps/web/build/fork-frontend` inside that checkout. Only choose **Trust and Use** for code you trust with your conversations and connected environments.
3. Choose **View → Restore Bundled Frontend** when you finish or before updating forkT. The window reloads when you switch. Your server and running tasks stay up.

For live edits with Vite, run `vp run dev:web` instead and use the printed Local URL. Leave the server address unset so the desktop app supplies its own connections.
