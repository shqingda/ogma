# Changelog

## Unreleased

- A tool call whose arguments were cut off or are not valid JSON is no longer run with no arguments; the model is told why and asked to send it again.
- A reply that ends without a finish reason counts as a dropped connection and is asked for again while it has no text yet.
- Commands and searches in a working directory that is gone say so, instead of "ENOENT: posix_spawn rg".
- A session near its context limit first clears old tool results when that frees a quarter of its budget or more, and is summarized only when that is not enough. Files read, listings and searches become one line that says how to get them again, and commands keep the start and end of their output. The latest three results and other tools' stay whole, and the session on disk keeps everything.
- Context summaries are written as a handoff, with what is in progress, constraints, decisions and background. A constraint in the last summary that the next one dropped is put back. Models with a window of 128k or more may use up to 16 KB for it, instead of 8 KB.
- A model request that fails for a passing reason (rate limit, overload, server error, dropped connection) is sent again, up to 6 times, as long as the reply has no text yet. Waits double from 1 to 30 seconds or follow the server's `retry-after`; a longer request than 60 seconds, or a used-up quota, fails at once. ACP v2 clients get `_ogma/session/retry`.
- A reply that goes silent no longer hangs the turn: 5 minutes without a byte (10 before the first), or 20 with keepalives but no content, count as a failed request.
- Long command output keeps its start and its end, where errors usually are, instead of only its start.
- A run stops when the model spins: 20 identical tool calls in a row with identical results (calls that take 2 seconds or more count as waiting), or thinking that repeats one passage over and over.
- Reading and searching tools of one reply run at the same time, up to six, and so do several `subagent` calls, three of them within the limit of four busy agents; more wait for one to end. Their results keep the order the model asked in. Everything that writes or runs commands still goes one by one.
- `tool_search` matches words in any order, best match first. A query such as "create issue" used to find nothing.
- Long tasks go on. One prompt stopped after 32 model calls, and a session refused every further prompt after 128 of them or $10 until it was opened again. The limits are now for each prompt, subagents included: 1,000 calls and $10; a subagent has 200 calls. Calls a subscription sign-in covers do not count toward the $10, which is their list price and not money spent. Daily and monthly caps in `budget` are unchanged.
- Sign-ins and API keys are kept in `credentials.json` in the data directory, readable only by you, and no longer in the system keychain, which asked for its password after each update of a self-contained build. Sign in once more after updating; the old `ogma.providers` keychain entries are no longer used and can be deleted.

## 0.5.0

- Shared `SQLiteStore` worker and `ProviderCatalog` across workspaces in `ogma --acp`, plus automatic idle session (`releaseSession`) and workspace `Runtime` reclamation; `_ogma/changes/*` and `_ogma/session/fork_points` now also work on closed stored sessions.
- Unified resource inspection and model-role settings in `@ogma/runtime/control-surface`, and added `cacheRead` / `cacheWrite` Prompt Cache token telemetry to `usage_update` `_meta["dev.ogma/extensions"].tokens` (emitted before `idle`). Removed forced startup GC.
- `ogma --acp` also speaks ACP v2 (schema `v2.0.0-beta.6`) when the client asks for version 2: prompts answered on acceptance, `state_update`, structured diffs with `git_patch`, terminals, subagents as child sessions, `session/resume` with replay, list, delete, titles, idempotency keys and config options, plus `_ogma/*` methods for sign-in, changes, forking, compaction and context usage. It passes the official `acp-tck` 0.5.0 v2 suite with no failures. v1 is unchanged, except at two edges that the version router now answers for both versions: a request sent before `initialize` gets `-32600`, and a JSON array (batch) gets one `-32600`. New dependency: `@agentclientprotocol/sdk` 2.14.0.
- `ogma --acp` no longer pauses its standard input between messages. This is meant to stop requests from staying unread, and so unanswered, on a busy machine under Bun, which the packaged binary uses.
- ACP v2 sessions take the editor's MCP servers (stdio and HTTP, connected for that session only), `additionalDirectories` (treated as workspace by file tools and the sandbox) and `systemPrompt` (`append` and `override`). `ask_user` becomes a form `elicitation/create` for editors that support forms. Subagents are announced even for sessions in Plan mode.
- More `_ogma/*` methods for desktop front ends: generated session titles (after the first turn, and on request), a suggested next prompt, side questions that stay out of the session (the answer can stream), rewinding the file edits of the turns since a prompt, replacing those turns with a summary, listing skills, roles, prompt templates, hooks and MCP servers, git worktrees, and the subagent, light and fallback models. When a fallback model answers, the client is told.
- ACP v2 while a session works: `_ogma/session/steer` adds an instruction to the running turn and a notification says when it entered the conversation; cancelling a queued prompt's request now withdraws it (it used to run anyway); the permission mode belongs to one session, can change during a run, and decides the sandbox for that session only; a permission answer can carry the reason for a refusal or a changed command, which is checked again by hooks, permission mode and sandbox before it runs.
- ACP v2: Plan mode is the config option `plan`. Listed changes carry their hashes and times, a diff can be read in full, `_ogma/changes/amend` takes back part of a recorded edit, `_ogma/session/fork` can start the copy in another folder (`cwd`), and `_ogma/session/clear_mode` returns a session to asking before every edit and command. A redone change stays with the run that made it.
- A session whose process crashed can be used again at once. Ogma records which process runs a session and takes over when that process is provably gone; otherwise it waits for the 30-second lease as before.
- Several accounts of one provider: sign in with an account label, pick the account per session, and name it in model names as `provider@account/model` (for `fallback`, `subagentModel`, `lightModel` and subagent roles). Each account keeps its own saved credential.
- `config.json` takes `subagentModel` (for subagents whose role and call name no model) and `lightModel` (for titles, suggestions, and the summaries of `/compact` and automatic compaction; when it fails on a summary, the session's model writes it).
- An exhausted quota or balance (HTTP 402, or an error that says so) now moves on to the `fallback` models, like a rate limit.
- `web_fetch` reads one http(s) URL and returns its text (HTML as readable text with links). Each fetch asks for approval; 5 MB, 30 s and 5 same-origin redirects at most; a redirect to another origin is reported, not followed.
- `web_search` finds pages through DuckDuckGo's results page, without an API key: up to 10 titles, URLs and snippets, with optional domain filters. Each search asks for approval and names the query and the site it is sent to. When the site limits searches or its page cannot be read, the tool fails with that reason instead of reporting no results.
- `edit_file` takes several edits in one call (`edits`, applied in order, all or nothing) and `replaceAll`. `write_file` no longer needs the whole old text to replace a file: the session must have read or written its current version, so a file that changed since is not overwritten.
- `read_file` reads images for models that accept them and the text of PDFs, page by page.
- With `lspServers` configured, `write_file` and `edit_file` report the language server's errors and warnings for the file they changed.
- `/init` asks the model to draft `AGENTS.md` from the repository. `/review [BRANCH]` reviews the uncommitted changes, or everything since the branch left `BRANCH`, without editing.
- `/fork` lists your prompts: pick one to branch the conversation before it, with that prompt in the composer to edit and resend. `/fork all` (or **Whole conversation**) copies everything, as before.
- Prompt templates: `~/.ogma/prompts/NAME.md` and `.ogma/prompts/NAME.md` become `/NAME` commands, with `$ARGUMENTS` and `$1`–`$9`.
- Subagent roles: `~/.ogma/agents/NAME.md` and `.ogma/agents/NAME.md` give a child its instructions, model and tool limit. A `subagent` call may also choose `model` and `tools`, but cannot widen a role's tools.
- `-p … --json` prints the session and then every event of the run as JSON lines; the exit code is 1 when the run fails.
- `ogma --acp`: the Agent Client Protocol on stdio, so editors such as Zed can drive Ogma, with Ogma's approvals shown as the editor's permission requests.
- `~/.ogma/keybindings.json` rebinds editor, list and conversation keys. `ogma mcp add|list|remove` edits `mcpServers` without opening `config.json`.
- `hooks` in `config.json` runs commands on `tool.before` (exit code 2 blocks the tool), `tool.after` (exit code 2 sends feedback to the model) and `run.end`.
- `/market` without an index shows how to set one up. The installer and Ogma's startup say when `rg` is missing and how to install it.
- Long sessions: scrolling past the bottom of a loaded older page now reads the next newer page in place, as scrolling past the top already read the older one.
- `/older`, `/newer` and `/latest` no longer appear in completion, since scrolling pages the conversation; typed in full they still work, and Ctrl+P and `/help` list them.
- Dependencies: `node-forge` 1.4.4 (fixes the 1.4.2 advisories that `pnpm audit` reported; the release proof is regenerated), pnpm 12.21.0, and `actions/download-artifact` v8.0.2 pinned by commit in the release workflow.
- Cleanup: the manual `check.yml` workflow (it repeated the release checks), the raw JSON reports, screenshots and capture scripts under `docs/validation/` (the Markdown records keep the conclusions; Git history keeps the files), the retired Ogham mark under `brand/archive/`, the old plans and lists under `docs/history/`, and stale `.gitignore` entries are removed. Packages are built only for a GitHub Release.

- The system prompt states the local date, the platform, the Git branch read at startup and what the command sandbox allows, so the model no longer has to discover the sandbox by failing. It is built when an Agent starts or resources reload, not per turn.
- Instructions are layered: `~/.ogma/AGENTS.md` (the Ogma home), then `AGENTS.md` in each directory from the Git root down to the workspace, with `CLAUDE.md` read where a directory has no `AGENTS.md`, then `.ogma/AGENTS.md`. The most specific files keep their text when the 32,000-character budget runs out. Starting in a subdirectory now picks up the repository's root instructions.
- `sandbox` in `~/.ogma/config.json`: `allowRead`, `allowWrite` and `allowedDomains` widen the macOS command sandbox for toolchains, caches and package registries; allowed domains also open the system TLS settings in `/etc/ssl`. Credential directories (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/gh`, `~/Library/Keychains` and others) and the Ogma home stay closed even inside an allowed path; `.git` stays read-only. `/status` shows the additions.
- The bell setting is now **Attention bell**: besides a finished run it rings when a run fails, an approval is requested (also in a background session) or the agent asks a question. Stopping a run does not ring. It stays off by default.
- Slash completion on a bare `/` lists everyday commands only. Low-frequency ones (`/resume`, `/delete`, `/rename`, `/close`, `/plugin-stop`, `/attach`, `/paste-image`, `/context-window`, `/thinking`, `/speed`, `/storage`, `/tools`, `/read`) still complete once you type a prefix such as `/th`; `/login`, `/logout`, `/exit`, `/steer` and `/questions` stay out of completion, while Ctrl+P and `/help` list every command.
- Slash commands with predefined choices (`/plan`, `/tasks`, `/context-window`, `/thinking`, `/speed`, `/permissions`, `/market`) now provide argument option completions, triggered automatically after completing a command or typing a space after it.
- Removed `/follow`: use `/settings` to toggle whether Enter steers or queues while a run is active; the status bar now shows `Enter: steer` or `Enter: queue`.
- Documentation: `--models` lists the built-in model table, approvals describe all three choices, and manual terminal acceptance is recorded as done.
- Fixed: `Alt+↑`/`↓` and `Ctrl+↑`/`↓` jump between your prompts again. The jump looks for a prompt mark that no message carried, so the keys did nothing in any terminal; each of your messages now carries the mark, which is never written to the terminal.
- Documentation: Mac keyboards reach PgUp/PgDn as `Fn+↑`/`↓` and Alt as Option. Terminal.app sends no Shift or Option combination of ↑/↓ until you add them under Settings → Profiles → Keyboard; README lists the four sequences. The command sandbox limits reads and writes, not which programs start: a binary under `$HOME` runs without an entry, but its directory and data need `sandbox.allowRead`.

- `/market`: find and install skills and MCP servers from JSON indexes you list in `market.indexes` (https or local files). Skills are cloned from git at the version the index pins (a dropped connection is retried twice) and registered in place; MCP servers are written to `mcpServers` and load at the next host start. Installing needs `--trusted`; `/market remove NAME` undoes it.
- Long sessions load lazily: scrolling to the top of the conversation reads the earlier page in place, keeping your position. Ctrl+P → Read earlier still works.
- Hidden sessions idle for 5 minutes (`OGMA_SESSION_RECLAIM_MS` to change, 0 for never) release their rendered conversation to save memory, and show the latest messages again when selected, in both the standalone and attached TUIs. Sessions are not closed or deleted, and drafts stay. Attached mode rebinds the host session before painting, because a hidden view's local snapshot can forget which session it had.
- Codebase index (still off by default): quotas raised to 2,000 files and 10,000 chunks, and vector search keeps parsed vectors in memory instead of parsing each stored vector per query.

- Kimi For Coding takes a Kimi Code subscription sign-in (**Sign in with Kimi Code**, a device code), as in pi-ai 1.5.2. The sign-in uses Kimi's own client ID, since Kimi offers no third-party sign-in: the account is at your own risk.
- **Refresh model catalog** now asks the provider for its models with your saved credential and adds the ones Ogma's table lacks, kept in `discovered-models.json`. Without prices or limits in the listing, they get a 32,000-token window, no reasoning setting and no price. Signing in no longer fetches anything; only Refresh does.
- `read_file` says where the file ends: `[Lines 1-200 of 950; 750 more. Use offset=201 to continue.]` when lines remain, and `[End of file: N lines.]` when a read stops exactly at its limit. A final newline no longer counts as a line in these notes.
- Native programmatic tool calling: on Anthropic's API with a supported model (the Claude 5 family, Opus 4.5+ and Sonnet 4.5+; not Haiku 4.5), codemode runs in Anthropic's own code execution, which calls Ogma's tools directly; Ogma's QuickJS codemode is left out of those requests. Other providers, other models and custom base URLs keep Ogma's codemode. `codemode.engine` in `~/.ogma/config.json` chooses: `auto` (default: the provider's when it has one, otherwise Ogma's), `native` (the provider's or none) or `local` (always Ogma's). Code execution container time is billed by Anthropic separately and is not in Ogma's cost estimate. Runs the user interrupts, and history shown to another provider or engine, are replayed as ordinary tool calls and text.
- Context estimates calibrate per model from the prompt tokens each provider reports, so Chinese and code no longer overestimate by the conservative factor once a reply has arrived. `/context` names the method (`conservative-heuristic` or `calibrated-heuristic`).
- Spend is recorded across sessions and restarts. `budget.dailyUsd` and `budget.monthlyUsd` in `~/.ogma/config.json` stop new model calls at the cap; `/status` shows today's and this month's spend.
- `fallback` in `~/.ogma/config.json` lists up to four `provider/model` names tried in order when the model is overloaded, rate limited, failing with a server error or unreachable before it has replied. Bad requests and authentication errors are not retried elsewhere, nor are replies cut off midway; fallbacks with a smaller context window are skipped.
- `/worktree` lists git worktrees; `/worktree NAME` adds one beside the repository on branch NAME and prints the command to start Ogma there.
- Settings › Motion › Reduced (or `OGMA_REDUCED_MOTION=1`) shows activity as still text without a spinner.
- codemode: its description now lists typed signatures for the tools available in each request, and states what every call returns. Script errors read `TypeError: … (line 2:5)`, at the script's own line. A failed tool call names itself and its arguments, and failures the script ignored are listed after its output. Output over 32,000 characters is saved to a file in the session's output directory and returned as its head plus the path. Printing past 4 MB drops later prints instead of failing the script. Strings print without JSON quotes. The default timeout is now 120 s (was 30 s). Timeout, concurrency, output and argument limits can be set under `codemode` in `~/.ogma/config.json`.
- A quieter conversation layout. Your messages carry a `›` in a three-column left margin instead of a background band, replies are indented to the same column, and messages are separated by exactly one blank line. Each tool call is one muted row: a status mark (`●` running, `✓` done, `✗` failed, `■` stopped), the tool, its target and how long it took. The composer has only the rule above it, with the activity spinner and follow-up/steer labels drawn on it. Key hints move into a single-line status bar, which drops usage and then the model before the hints, while Disconnected, Failed, Waiting and Stopped always stay. Menus and approvals use the same borderless style, sit just above the status bar and leave the conversation visible above them. Search fields use the `›` prompt.
- Hikaro is now **Ogma**. The command is `ogma`, with the short alias `og` (was `hikaro`/`hk`). Data lives in `~/.ogma` (override with `--home` or `OGMA_HOME`), saved logins use the Keychain service `ogma.providers`, environment variables use the `OGMA_` prefix, project skills live in `.ogma/skills` and file locks are `<file>.ogma-lock`. Nothing is migrated: sign in again, and existing `~/.hikaro` data stays untouched. The source repository is `shqingda/ogma` (private); installs and `ogma update` download releases from the public `shqingda/ogma-releases`.
- Replaced `pi-tui` with Ogma's own terminal kernel and editor, ported from pi-tui 1.5.2 (MIT): text width and wrapping, Markdown, images, key parsing and bindings, the process terminal, the render loop and the alternate screen. pi-tui is no longer installed. Image and terminal environment overrides use the `OGMA_` prefix (`OGMA_IMAGE_PROTOCOL`, `OGMA_TRUE_COLOR`, `OGMA_HYPERLINKS`, `OGMA_ESC_TIMEOUT`, `OGMA_PROGRAM_STATUS`) instead of `PI_`.
- `/model` opens on Providers until a provider is connected, then shows the models of the provider you signed in to. The Models list only includes connected providers (signed in or configured through the environment).
- Removed the Pi process integration: `--backend pi`, `--install-pi`, `--pi-command`, the Pi extension (`/hikaro` inside Pi) and its `pi-bridge.json` settings. To unregister an existing entry, run `pi remove ~/.hikaro/pi-extension.mjs` and delete that file.

## 0.4.0 — 2026-11-01

- Enter while running interjects, as in Codex: a reply the model is still thinking or writing is cut short (what it wrote is kept) and it answers again with your message. A running tool is never interrupted; the instruction applies once it finishes and the step's remaining tool calls are skipped. `/follow` and Ctrl+X Enter queue instead.
- `/context` now shows context usage: used / window, a bar by category and the room left before auto-compact. `/context-window` sets the window size (the old `/context` picker). The Context workbench tab stays reachable from the tab bar.
- `/help` and slash completion come from one command list per mode. In attached mode `/delete` opens the session picker instead of being sent to plugins.
- The header shows when a background session needs attention (Ctrl+O). Menus name the Enter action; settings show each value inline. Text questions show the question while you type.
- Scrolling up shows "↓ PageDown" centered on its own row above the composer, on the terminal background; clicking it returns to the latest message. Offline demo mode accepts images. Pasted images become inline `[Image #N]` tokens that delete as one unit and come back with Ctrl+Z. Pasted images are copied at paste time, so a macOS screenshot thumbnail that disappears can still be sent. Clicking a token previews it in the terminal: full resolution in Kitty-protocol terminals (Warp, Ghostty, kitty, WezTerm), half blocks elsewhere.
- `/exit` works like `/quit`. Session lists label Delete Ctrl+D and Rename Ctrl+R.
- The user-message background follows a terminal or system appearance switch without restarting. Choosing a model also makes it the default for new sessions.
- Sent prompts are no longer restored into the next draft. The Pi extension builds again and its view no longer loses a row.

## 0.3.0 — 2026-10-26

- Install the macOS Apple Silicon CLI with `curl -fsSL https://github.com/shqingda/hikaro/releases/latest/download/install.sh | sh`. The package bundles Node.js 26.12.1; `hk` is a short alias and `hikaro update` reinstalls the latest release, keeping the previous one for rollback.
- Pi reopens the workspace's previous Hikaro session; Ctrl+D or `/back` returns to Pi after Hikaro disconnects. Full notes: [v0.3.0](docs/releases/v0.3.0.md). Sections below marked Unreleased shipped in this release.

## Unreleased — ergonomics

- Exit takes two steps: when idle, Ctrl+C first clears the draft (Ctrl+Z restores it), and a second press within 2 seconds exits. Ctrl+D deletes forward inside a draft and asks for a second press when a draft or running task would be left. Esc in the conversation stops a run. The exit message names the command you ran (`ogma`, `og`, `pnpm start`).
- An unknown `/x` keeps the draft and suggests the nearest command; Enter again sends it as a message. Usage hints and "not while running" blocks show as notices and give the command back, without a red Failed.
- Approval panel: **Allow for this session** (`a`), Allow once (`y`), Deny (`n`, the default). Esc and Ctrl+C are also ignored for the first 500 ms. A session grant matches one exact operation (file and access, full command, or tool arguments), lives in memory only, and is never offered for sensitive paths, Git control files, writes outside the workspace or unsandboxed commands. `/permissions` lists and revokes grants; attached clients pass the choice to the host.
- Keys a Mac keyboard reaches: Shift+PgUp/PgDn and Shift+↑/↓ scroll, Alt+↑/↓ jump between prompts, Ctrl+F searches the conversation, Ctrl+T moves focus like F6, Ctrl+R finds an earlier prompt, Shift+Tab switches Ask and Approve for me, Ctrl+L redraws. Mouse copy uses `pbcopy` on a local Mac and reports a failed copy.
- Feedback: Enter shows "Sending…" at once (about 1 ms instead of 60 ms on the first prompt); the composer counts seconds while working; a failed run says what to do next. A narrow status bar keeps the model (long IDs keep their start and end). `/model provider/model` no longer changes the default.
- While a run is going: `/settings` opens, `/changes` reviews diffs read-only (rollback once the run ends), earlier history loads at the top, and the last 3 prompts always stay in the transcript, which stays bounded on long runs.
- Exiting while tasks run asks in a panel (Enter stops them and exits, Esc keeps working). Attached clients still detach at once; the Ctrl+C hint says how many tasks keep running on the host.
- A failed run's error line is read back with history, after the message it followed, so reopening a session still shows what failed. It comes from the stored run result and never enters the model's context.
- Ctrl+P lists every slash command; `/help` groups keys by Conversation, Composer, Menus and Approvals; Ctrl+P → Preview an attached image opens an `[Image #N]` from the keyboard.
- Attached clients load the model center's modules while idle: the first `/model` opens in about 50 ms instead of 130 ms.
- NO_COLOR keeps focus visible with reverse video; a terminal without truecolor gets the nearest 256-color theme.
- `pnpm bench:ux` and `bench:ux:check` measure the waits a user feels (Enter, reply, Ctrl+O, session switch, `/model`, resize) in both modes against a frozen baseline.

## Unreleased — startup latency

- Empty TUI sessions initialize Markdown when the first message is rendered, preserving full formatting on restored history.
- Attached clients avoid rewriting unchanged durable operation journals and paint the first ready frame immediately after restoring session, history and drafts. Standalone startup tail latency remains above the target in some measured runs; see [validation](docs/validation/startup-optimization-20261024.md).

## Unreleased — change reapplication

- TUI `/changes` can reapply a reverted edit after explicit confirmation. Reapplication refuses conflicting newer contents and creates a new undoable journal entry. Shared hosts advertise `changes.redo`; older hosts do not show this action.

## Unreleased — search and portable exports

- TUI: `/search [TEXT]` searches the current session's complete message text in standalone and attached mode. Browse bounded result pages and open the original message in sections.
- TUI: `/export` saves stored message images beside Markdown using relative links. Copy the `.md.assets` directory with the Markdown file. Generic external attachments and tool artifacts are not yet bundled.

## 0.1.0 — release candidate, not yet published

Initial supported host: macOS arm64, Node 24.21 or later. The current distribution is an npm tarball; Node, npm and `rg` are external prerequisites. Other host platforms are not release-qualified.

### Included

- Fullscreen TUI with persistent sessions, model selection, subscription sign-in, file/image references, bounded history reading and unsent-draft recovery.
- Workspace file and shell tools with permissions, explicit approval, visible failure and cancellation outcomes. File changes can be reviewed and individually rolled back with conflict checks.
- Shared host and attached TUI, durable command receipts, explicit recovery of queued prompts, steering and unanswered host questions, recent execution history and steering queue controls. Restored steering requires confirmation from its original client and applies at the next model turn.
- Read-only planning, structured questions and reviewed execution; optional MCP, skills, plugins and Pi integration within documented compatibility limits.
- macOS arm64 packaging with a production dependency lock, SHA-256 checks, empty-cache install validation and a verified node-forge security backport.

### Upgrade and rollback

Stop all writers and back up the complete data directory before upgrading. Keep the previous install. Rollback requires that install and the pre-upgrade data backup; it does not retain tasks created after the backup. Credentials remain in Keychain and are not included in a data-folder backup. See [installation and rollback](docs/install-release.md).

### Remaining release acceptance

The user passed Chinese input, mixed-character editing, multiline paste, resize and the fixed Ctrl+D draft recovery checks. Candidate e0fb56a includes durable steering and the paged diff protocol, and passed clean-machine installation/recovery and same-package real subscription acceptance. Process-local network/rate-limit/stream failures and cancellation recover through explicit subscription requests. Assistive-technology results and final publication remain open. The engineering record of that time was removed on 2026-11-23 and stays in Git history; a candidate build is not a completed public release.

### Known boundaries

Usage budgets are not restored across host restarts. Unknown work is not automatically retried. The distribution draft targets verified candidate e0fb56a; later product changes require a new validated candidate. Full history search, clipboard-image capture, portable attachment export, batch rollback/redo, nested task trees and complete third-party plugin compatibility remain outstanding. Closing a plugin result panel does not cancel plugin code. See [the complete backlog](TODO.md).
