# ogma

Independent TypeScript coding agent with a fullscreen TUI. See [TODO.md](TODO.md) for implementation and acceptance status.

## Run

Install the macOS Apple Silicon CLI (bundles its own Node.js runtime):

```sh
curl -fsSL https://github.com/shqingda/ogma/releases/latest/download/install.sh | sh
```

Run `ogma` or `og`. Use `ogma update --check` to compare versions and `ogma update` to install the release. Details: [TUI installation guide](docs/install-release.md).

Building from source requires **Node 26.12.1+**, the pnpm version pinned in `package.json`, and `rg`. macOS is the initial supported host. The installer and Ogma itself say when `rg` is missing and print the install command (`brew install ripgrep`, or the Homebrew address when Homebrew is missing).

Installing or building from source also requires a C11 compiler: Xcode Command Line Tools on macOS, or `build-essential` on Linux. Installation and build compile the small file-operation helper; the built CLI includes that executable. After pulling native helper changes, run `pnpm build` or `pnpm install` before using either `pnpm dev` or `pnpm start`. File tools refuse to run if it is unavailable.

```sh
pnpm install
pnpm build
pnpm start --demo
```

`--demo` starts a fresh offline session unless an offline session is explicitly selected; it cannot restore a live-model session implicitly. The demo model never calls tools. An explicit `!COMMAND` still runs a real sandboxed command under the normal permission policy.

For a real model, open **Actions → Models and provider accounts**, or enter `/model` and switch to **Providers**. For an xAI subscription, choose **xAI → Sign in with SuperGrok or X Premium**. Kimi For Coding also takes a subscription sign-in (**Sign in with Kimi Code**). It uses Kimi's own client ID, as Pi does, because Kimi offers no third-party sign-in; the account is at your own risk. Existing subscribers can use their saved login directly; no API key is required:

```sh
pnpm start --provider xai --model grok-4.7
```

`--models` lists Ogma's built-in model table (`provider/model` and context window); models added by **Refresh model catalog** appear in `/model`. `--base-url` supports OpenAI-compatible local or hosted servers. Provider credentials stay in the host process. Browsing `/model` lists built-in and cached models without reading saved credentials; saved-provider status comes from metadata, not credential validation. Credentials are read when using a provider or explicitly connecting/refreshing it. **Refresh model catalog** on a provider asks it for its model list with your credential and adds models Ogma's table lacks; most providers give no prices or limits, so those models get a 32,000-token window, no reasoning setting and no price (cost shows $0). They are kept in `discovered-models.json`. Nothing is fetched unless you choose Refresh. Interactive provider sign-in saves credentials in `credentials.json` in the data directory, readable only by you; only provider/type metadata is written to `auth-index.json`. Enter saves the model with the active session. Ctrl+S also saves the default for new sessions. `/context-window`, `/thinking`, and `/speed` separate **active** and **default**: Enter applies the chosen value immediately; Ctrl+S also saves the default. Add `default` to edit only defaults for new sessions. `/settings` saves display, attention bell and startup preferences immediately. Plain `pnpm start` restores the last opened session in this workspace, including its model settings. Use `/new` or `pnpm start --new` for a new session. `--session ID` selects a specific session. No task is automatically replayed.

```sh
pnpm start --provider local --model your-model --base-url http://localhost:11434/v1
pnpm start --trust                         # permit workspace file edits
pnpm start -p 'Explain this project'       # noninteractive; approvals denied
pnpm start --prompt-file tasks/review.md  # UTF-8 file under --cwd, up to 128 KiB
printf 'Summarize the pending work.\n' | pnpm start --prompt-file -
pnpm start --rpc                          # versioned JSONL client protocol
pnpm start -p 'List the TODOs' --json     # one JSON event per line
pnpm start --acp                          # Agent Client Protocol, for editors such as Zed
```

Ctrl+C stops a one-shot prompt and releases the session. Use `ogma --continue -p '…'` to send a follow-up immediately.

With `--json`, a one-shot prompt prints a `session` line (`sessionId`, `cwd`, `model`) and then every event of the run as one JSON line, as the session records it (`text.delta`, `tool.start`, `tool.end`, `run.end` and others). The exit code is 1 when the run fails. A reader that closes the pipe early, such as `head`, stops the run.

`ogma --acp` speaks the [Agent Client Protocol](https://agentclientprotocol.com) on stdin and stdout, so an editor can drive Ogma. The version is chosen at `initialize`: a client that asks for 2 gets ACP v2 (schema `v2.0.0-beta.6`, through the official SDK), any other gets v1. Each `session/new` starts a new Ogma session in the editor's workspace; replies, thinking and tool calls stream as `session/update`, and Ogma's approval prompts become the editor's permission requests (**Allow once**, **Allow for this session** when the operation allows it, **Deny**). Prompts can carry text, images and embedded files. Over v2 a prompt is answered as soon as it is accepted, the turn's progress arrives as `state_update`, file edits come as structured diffs with a `git_patch`, terminals and subagents appear as their own items, and `session/resume`, `session/list`, `session/delete` and `session/set_title` work. Each session has its own permission mode, which the editor can change during a run. Ogma's own features (steering a running turn, sign-in, the change history with undo and redo, forking, compaction, context usage) are `_ogma/*` methods, described in [docs/specs/acp-ogma-extensions.md](docs/specs/acp-ogma-extensions.md). Over v2 the editor can also give a session its own MCP servers (stdio or HTTP; connected when the session opens, each tool call still asks), extra workspace directories (`additionalDirectories`, which file tools and the command sandbox treat like the workspace) and a system prompt (`append` or `override`); when the editor supports form elicitation, the agent's structured questions (`ask_user`) appear as its forms. Over v1, MCP servers sent by the editor are not connected (Ogma uses the servers in its own `config.json`). Not offered: `session/load`. In Zed, add an agent server whose command is `ogma` with the argument `--acp`.

`ogma mcp list`, `ogma mcp add NAME -- COMMAND [ARGS...]` (`--env KEY=VALUE` for the server's environment, `--force` to replace one), `ogma mcp add NAME --url URL` and `ogma mcp remove NAME` edit `mcpServers` in `~/.ogma/config.json` (or `--home PATH`) without opening the file. Put options before `--`; everything after it is the server command. Servers connect at the next start, and `list` shows only the names of environment values.

`ogma sessions` lists saved session IDs and titles in the current workspace. Use `ogma sessions "release notes"` to search by title or ID. Each page shows up to 50 matches; use `--offset 50` for the next page. Add `--json` for an object containing `items` (`id`, original `title`, and `createdAt` in Unix milliseconds) and `nextOffset`, which is `null` on the last page.

Use `ogma sessions "release notes" --all` to search every workspace in the same data directory. This overrides `--cwd` and adds the workspace path between each ID and title (or a `cwd` field with `--json`). To resume or export a result, pass its workspace with `--cwd` and its ID with `--session`.

`ogma --export` exports the last opened session in the current workspace and prints the absolute path to its Markdown file. Use `--session ID` to choose another saved session or `--cwd PATH` to select the workspace. Command-line exports omit model thinking. Copy the accompanying `.assets` directory alongside the Markdown file when sharing attachments.

Native TUI permissions default to **Ask for approval**: workspace file edits and sandboxed commands are allowed; external file access, unrestricted commands, MCP and browser actions ask for approval. `/permissions` selects **Ask for approval**, **Approve for me**, or **Full Access**, and saves the choice for the current canonical workspace in `~/.ogma/permissions.json` (or the selected home). Enter applies it immediately while agents are idle. `/permissions ask`, `/permissions auto`, and `/permissions full` select a mode directly.

**Approve for me** uses conservative local rules, with no extra model request. Ordinary workspace file operations and literal directory commands can pass automatically. File reads and text searches share per-resource authorization, including canonical paths; sensitive resources require approval before content is scanned. Shell content scans and Git queries ask because they can read multiple sensitive files. The optional index excludes sensitive paths and rechecks cached hits. Git control files require approval even in Ask mode; Git queries always use the workspace sandbox with execution hooks disabled. Commands remain in the macOS workspace sandbox: no network, writes only in the workspace and a temporary directory, `.git` read-only, and outside the workspace only system tool paths readable. `sandbox` in `~/.ogma/config.json` adds read paths, write paths and network domains (see Optional integrations); `/status` shows them. **Full Access** permits external file tools and runs shell/PTY commands on the host with network access, without approval. Existing processes retain the access they had when started.

When approval is needed in the foreground session, its work area shows the tool, target or command, and reason. Background approvals add a Needs attention badge; they do not take the current input focus. Use ↑/↓ to choose **Allow once** (`y`), **Allow for this session** (`a`) or **Deny** (`n`, selected initially), then Enter; Esc or Ctrl+C denies. Keys in the first 500 ms are ignored. Session grants match the exact operation and are never offered for sensitive paths, Git control files, writes outside the workspace or unsandboxed commands. PgUp/PgDn scroll long details. Your draft stays intact. If the window cannot show the controls and details, resize it before allowing. Ordinary workspace files such as `README.md` do not require manual approval in **Approve for me**; a guessed path outside the workspace still does.

Noninteractive/RPC hosts keep the existing `--trust` and per-operation approval behavior; they do not inherit the TUI's saved mode. Third-party in-process plugins are trusted code.

The current permission mode stays visible independently of the usage footer. Short menus use arrow keys without a search field; model, provider and session lists retain search. Settings keep the selected row after each save.

Ctrl+S appears only on actual model choices and active model-setting values. Provider/authentication steps and default-only settings use Enter. Narrow panels wrap values and descriptions, keep the selected choice and reserve Enter/Esc hints. If the available space cannot show the selected content, the panel asks you to resize. Real PTY acceptance at 36×18, 60×18 and 100×24 covers keyboard navigation, resizing, cancellation, draft retention and status feedback. See [validation evidence](docs/validation.md). macOS Terminal appearance, IME candidate windows and mouse selection passed manual acceptance on 2026-11-15; a dedicated assistive-technology review is out of scope.

File candidates use the required `rg` executable and respect ignore rules. Type `@rdme` for fuzzy matches or `@docs/` to narrow the directory; paths containing spaces are quoted automatically. Search is asynchronous and cancellable, capped at 20,000 file paths / 4 MiB of listing output and 20 displayed candidates; narrow the directory in very large workspaces. Context can preview a selected attachment locally with the same protected path checks. Submission validates the file again; previewing does not send it to a model. `pnpm dev` runs source directly; after pulling changes, use `pnpm build` before `pnpm start`.

The `read_file`, `write_file` and `edit_file` tools require UTF-8 text. Invalid encoding is reported rather than replaced with unreadable characters; rejected edits leave the original bytes intact. File reads report output truncation, and `offset`/`limit` select line ranges. A single very long line can still exceed the output limit. Other encodings require an explicit conversion before using these text tools.

`read_file` also reads PNG, JPEG, GIF and WebP images (up to 4 MiB) when the model accepts images, and gives the text of a PDF page by page (`[Page 2 of 9]`, read with macOS PDFKit). A scanned PDF without a text layer has no text. Text files over 2 MB are refused. `edit_file` takes one `oldText`/`newText` pair (`replaceAll` for every match) or an `edits` list of up to 100 pairs applied in order; it changes nothing unless every edit applies. `write_file` replaces an existing file only when this session has read or written its current version (or `expected` gives its exact text), so a file changed since is not overwritten.

`web_fetch` reads one http(s) URL and returns its text: HTML becomes readable text with links. Each fetch asks for approval in Ask mode (one-shot prompts deny it). Limits: 5 MB, 30 s, 5 redirects within the same origin; a redirect to another origin is reported, not followed. The page text is marked as untrusted.

`web_search` finds pages and returns up to 10 titles, URLs and snippets, optionally limited to or excluding some domains. It reads DuckDuckGo's HTML results page and needs no API key. **The query is sent to DuckDuckGo**, so each search asks for approval like `web_fetch`, showing the query and the site. The site may limit automated searches or change its page; the tool then reports an error rather than "no results".

## Task workbench

Conversation, Changes, Activity, Plan and Context are separate working views. Changes opens file diffs, read markers and existing rollback/redo operations. Activity manages queue entries, interventions, terminals, child tasks and durable run history; reading it never pauses execution. Object readers retain selection, search IDs, titles, descriptions and groups, and show actions next to the inspected object. Search ignores case and matches all space-separated terms. Long message readers provide bounded parts, search, copy and reference-to-draft actions.

Home/End select the first/last item in an object list, or scroll to the beginning/end of an open detail. PgUp/PgDn move through the list or detail by page.

The header displays workspace information only. Commands (Ctrl+P) opens models, sessions, tools and views; Ctrl+O opens the session picker. Conversation shows the composer; browsing views show a list, detail reader and visible action buttons, with a return-to-conversation control. F6 can focus the preserved composer. Menus and permission review share a bounded surface; drafts stay in memory while a panel is open. At 100 columns details can appear beside the list; below 100 columns they become a full page. Native and attached clients monitor up to eight sessions, including background work and approvals. Closing a running view keeps it monitored. Close an idle view through Commands to free a slot; no running session is terminated to make room.

Running Enter interjects into the observed run, as in Codex: a reply the model is still streaming or thinking is cut short (what it already wrote is kept) and the model answers again with the instruction. A running tool is never interrupted; the instruction applies once it finishes, the step's remaining tool calls are skipped with paired results and the model sees the instruction on its next turn. Use `/settings` to make Enter queue a separate task instead; the status bar shows `Enter: steer` or `Enter: queue`. Submitted, applied and unapplied states follow durable receipts and consumption events. A run ending concurrently preserves the draft rather than silently starting another task. Reconnection never resends an uncertain prompt, intervention or approval automatically.

`/model` includes Models and Providers with a continuous return path. When no provider is connected yet it opens on Providers, and after sign-in it lists that provider's models. Models lists only connected providers (signed in or configured through the environment); choose a provider under Providers to browse its models before connecting. Disconnect removes the saved local credential, not a remote token; environment credentials can remain active. Saved credential metadata is not proof that a service call succeeded.

## Terminal controls

| Command | Action |
| --- | --- |
| `/help` | Commands available in this mode, grouped, with keys; completion uses the same list. A bare `/` lists everyday commands; low-frequency ones (`/resume`, `/thinking`, `/paste-image`, `/read` and others) complete once you type a prefix; `/older`, `/newer` and `/latest` work when typed but do not complete, commands with predefined options (`/plan`, `/tasks`, `/context-window`, `/thinking`, `/speed`, `/permissions`, `/market`) also complete their arguments, and Ctrl+P and `/help` list them all |
| `/new`, `/sessions [QUERY]`, `/resume [ID]` | Session picker searches titles and IDs across the current workspace, with bounded result pages; Delete/Ctrl+D opens confirmation; Keep session is selected by default; select Delete session to confirm, or Esc to cancel |
| `/delete [QUERY]`, `/close` | Choose a session to delete; close an idle view while running work stays monitored |
| `/plan`, `/tasks`, `/changes`, `/search [TEXT]` | Planning, queued work and terminals, file-change review (read-only while a run is going; rollback once it ends), or search this session’s message text. Open a search result to read at the match and page in either direction. |
| `/rename TITLE` | Rename the current session; Ctrl+R renames a selected session in `/sessions` |
| `/export` | Export the session as Markdown with its attachments. Thinking is included only when enabled in display settings. |
| `/skill:NAME [TASK]` | Invoke a discovered Skill; Skill and plugin commands appear in completion |
| `/fork [all]`, `/compact [FOCUS]` | `/fork` lists your prompts: choose one to start a new session from the conversation before it, with that prompt in the composer to edit and send again. **Whole conversation** (or `/fork all`) copies everything. `/compact` creates a continuation summary |
| `/init`, `/review [BRANCH]` | Ask the model to draft `AGENTS.md` from the repository's files; review the uncommitted changes, or everything since the branch left `BRANCH`, read-only, with findings by file:line and severity |
| `/NAME [ARGS]` (prompt templates) | Send a Markdown template from `~/.ogma/prompts/NAME.md` or `.ogma/prompts/NAME.md` (the project's wins) as your message. `$ARGUMENTS` and `$1`–`$9` take the arguments; without them the arguments are appended. Front matter may give `description` and `argument-hint` for completion. Built-in commands keep their names |
| `/attach PATH`, `@file`, `@"path with spaces"` | Attach UTF-8 files or PNG/JPEG/GIF/WebP images; `@` opens fuzzy file search, ↑/↓ selects, Tab/Enter completes, Esc closes |
| `/model` | Models and Providers: search, favorites/recent models, defaults, reasoning/context, Connect, Sign in again, Disconnect |
| `/login`, `/logout` | Compatibility routes into the model center; no separate authentication forms |
| `/settings` | Tool details, thinking visibility, usage footer, attention bell (rings when a run finishes or fails, an approval is requested in any session, or the agent asks a question; not when you stop a run) and startup behavior; opens while a run is going |
| `/permissions [ask\|auto\|full]` | Select workspace permissions; Enter applies and saves; Esc closes. **Allowed for this session** lists the session grants and revokes them one by one or all at once |
| `/context` | Context usage: used / window, a bar by category (system prompt, tools, messages, reply reserve, free) and room left before auto-compact |
| `/context-window [SIZE] [default]` | Set the context window (for example `256k`); `default` edits the default for new sessions |
| `/thinking`, `/speed` | Reasoning strength and service tier, also available inside the model center |
| `!COMMAND` | Run a terminal command under the current permission mode, without a model request |
| `/resources`, `/status` | Skills/instructions and current session/model usage |
| `/model provider/model` | Switch this session's model while idle; it does not change the default (Ctrl+S in `/model` saves one) |
| `/steer text` | Interject into the active run (switch Enter between steer and queue in `/settings`; shown in the status bar) |
| `/older`, `/newer`, `/latest` | Page through history. Scrolling past the top or bottom of the 40 loaded messages reads the next page in place |
| `/read NUMBER PART` | Read a long message in bounded sections |
| `/tools` | Toggle tool details |
| `Ctrl+P`, `Ctrl+O` | Search actions and every slash command (one that needs an argument goes to the composer); switch sessions |
| `F6` or `Ctrl+T`, `Shift+F6`, `Esc` | Move focus between regions; return from the current local view |
| `Enter`, `Ctrl+X` then `Enter` | Send when idle; intervene when running. The separate shortcut queues a later task. An unknown `/x` keeps the draft and suggests the nearest command; Enter again sends it as a message |
| `Esc` (conversation, while running) | Stop the run; the output so far stays |
| `Ctrl+C` | Stop the selected run. When idle: the first press clears the draft (Ctrl+Z restores it), a second press within 2 seconds exits |
| `Ctrl+D`, `/quit`, `/exit` | Exit. Ctrl+D deletes forward when a character follows the cursor, and asks for a second press when it would leave a draft. If exiting would stop running tasks, a panel asks first: Enter stops them and exits, Esc keeps working. Attached clients detach at once; host tasks keep running |
| `Shift+Enter` | New line |
| `Shift+PgUp`/`Shift+PgDn`, `Shift+↑`/`Shift+↓` | Scroll the conversation a page or a line. On a Mac keyboard PgUp/PgDn is `Fn+↑`/`Fn+↓` and Alt is Option. Terminal.app's default keyboard profile maps no Shift or Option combination of ↑/↓, so there `Shift+↑`/`↓` and `Alt+↑`/`↓` do not reach Ogma until you add them (below); `Fn+Shift+↑`/`↓` and the trackpad scroll without setup |
| `Alt+↑`/`Alt+↓`, `Ctrl+↑`/`Ctrl+↓` | Jump to the previous or next of your prompts |
| `Ctrl+F` (empty composer) | Search the conversation |
| `Ctrl+R` | Find an earlier prompt and put it in the composer |
| `Shift+Tab` | Switch between Ask and Approve for me; Full Access only through `/permissions` |
| `Ctrl+L` | Redraw the screen |
| Approval panel `y` / `a` / `n` | Allow once / allow this exact operation for the session / deny. Esc and Ctrl+C deny. Keys in the first 500 ms are ignored. Sensitive paths, Git control files, writes outside the workspace and unsandboxed commands are never offered for the session |
| Paste or drag an image | Inserts an `[Image #N]` token that deletes as one unit; the file is copied at paste time. Click the token to preview it in the terminal (Esc closes, O opens Preview) |
| `Ctrl+Z` (or `Ctrl+-`) | Undo in the composer, including a deleted image |
| `Ctrl+Shift+F` | Search the visible terminal document |
| Mouse selection | Copies the selection; on a local Mac through `pbcopy`, so a failed copy says "Copy failed" |

To use `Shift+↑`/`↓` and `Alt+↑`/`↓` in Terminal.app, open Settings → Profiles → Keyboard and add four keys with the action **Send Text**: ⇧↑ `\033[1;2A`, ⇧↓ `\033[1;2B`, ⌥↑ `\033[1;3A`, ⌥↓ `\033[1;3B` (press Esc in the text field to enter `\033`). iTerm2 and most other terminals send these already.

`~/.ogma/keybindings.json` changes editor, list and conversation keys by binding id, for example `{ "tui.editor.undo": ["ctrl+-", "ctrl+z"] }`; an empty list turns a binding off. It is read when the TUI starts; unknown ids, bad keys and conflicts are reported at startup and the rest still applies.

Draft edits are coalesced and scheduled for saving after 300 ms, including during continuous typing. Saves are serialized per TUI instance, flushed on submission/session switches/orderly exit, and restored after a process crash. The last interval plus any pending storage write can still be lost; this is not recovery of in-memory queued prompts or an interrupted model run. Expanded pasted text is saved. Temporary extension inputs use separate undo, prompt history and cut/paste history. Closing them restores the draft’s cursor, folded pastes and editing history. Storage failures appear near the editor. The existing 100,000-character draft limit remains. Each monitored session retains its editor, view selection, search and reading position. Deleting the current session first activates an available replacement or a new blank session.

File references are loaded on submission, including `--prompt`; Context also supports a bounded local preview. Text and image attachments cannot be sent as interventions: use Queue, and the draft remains intact until that explicit choice. External and sensitive files follow the current permission policy and protected reads. Failed or cancelled preparation keeps the draft. Limits remain eight references, 128 KiB per text file, 256 KiB combined text and 4 MiB combined attachment bytes. Images require explicitly supported provider capabilities. General binary files are saved with the turn for portable `/export`; their bytes never enter model requests or UI snapshots. Attached submissions must also fit the host's 1 MiB frame; oversized input is rejected before sending. Export includes an `.assets` directory and explains unavailable files. macOS clipboard-image capture is available. See the [input contract](docs/specs/prompt-attachments.md).

Execution, connection, permission and intervention states appear in the bottom status bar; the editor shows input intent. Thinking status is independent of whether reasoning text is displayed.

Data defaults to `~/.ogma`; override with `--home` or `OGMA_HOME`. Sessions are SQLite event streams. Large tool results are saved as artifacts. Process logs have a 50 MiB cap, reported when reached.

Custom `--base-url` endpoints use credentials bound to their normalized URL, separately from built-in providers. Save a key from an environment variable with `--base-url https://example.com/v1 --endpoint-key-env MY_ENDPOINT_KEY`; subsequent runs using the same home and endpoint reuse it. Without an endpoint key, requests are anonymous. Provider keys are never automatically sent to a custom endpoint. URLs must use HTTP(S), without embedded credentials, query parameters or fragments.

Optionally add `--endpoint-capabilities '{"contextWindow":64000,"maxOutputTokens":8192,"images":false,"reasoning":["off","high"]}'` on the host. The declaration belongs to that endpoint and model and is saved with the session or model default. Omitted fields remain unknown: the existing 32,768-token context and 8,192-token output fallbacks apply, and image input is refused until `images:true` is declared. Explicit `images:false` also rejects image input. Reasoning levels declare standard OpenAI `reasoning_effort` values; compatible endpoints expose only the default speed tier. Settings panels label unknown capabilities instead of borrowing capabilities from an identically named built-in model. Changing the endpoint or model does not copy the old declaration.

Official file updates serialize by canonical path, acquire an exclusive `<file>.ogma-lock`, and replace content atomically. A second process receives a conflict instead of silently overwriting an update. A crash can leave a lock containing the writer PID: inspect the writer and file before manually removing it. Editors, shell commands and third-party plugins do not participate in this lock protocol.

File reads and updates use opened directory handles, rejecting symbolic links introduced after path authorization. Updates, locks and temporary-file cleanup stay attached to the authorized directory even if another process renames it. Search and index retrieval use the same protected file reads; search passes the resulting bytes to ripgrep rather than reopening filenames. Direct reads remain limited to 2 MB, index files to 256 kB, and search/update snapshots to 16 MiB.

Usage and model-call/cost budgets belong to the in-memory Agent and its shared child-agent budget, not to persistent session history. Reconstructing an Agent or restarting the host creates a fresh budget; resuming history does not restore usage limits. Context fitting accounts for system instructions, tool definitions, message payloads, image allowances, output reserve and a safety margin. Its conservative token estimate is not a model tokenizer. At 85% of the available input budget, or before old turns would be omitted, automatic compaction summarizes completed turns into a transactional checkpoint in the same session. Open **Context → Automatic summary** to read the latest saved checkpoint and see which events it covers. Original messages remain available; the current user turn and tool pairs stay exact. Summary requests consume the shared budget, respect cancellation and leases, and must fit before a checkpoint commits. Restart restores the checkpoint. An oversized current turn fails visibly. Manual `/compact` creates a continuation session. The completed run in Activity shows its session ID for use with `/resume ID`. Add a focus, for example `/compact preserve the migration steps and unresolved test failures`, to guide each part of the summary. See the [compaction contract](docs/specs/auto-compaction.md).

The shared host supports local TUI connections over authenticated Unix sockets, durable command receipts and recovery without replaying unknown outcomes. Start `pnpm start --host --demo`, then `pnpm start --attach` in another terminal with identical `--cwd` and `--home` values. Ctrl+D detaches the TUI while work continues. See the [shared-host guide](docs/shared-host.md).

## Pi libraries

Ogma's terminal kernel and editor are its own, ported from
[`pi-tui`](https://github.com/earendil-works/pi) 1.5.2 (MIT). Model access and
credentials are Ogma's own too (fetch and SSE, no vendor SDK). Both `pi-ai`
and `pi-tui` were replaced and removed in 2026-11; parity tests replay their
recorded behaviour. Ogma runs its own agent loop and does not launch,
embed or talk to the Pi coding agent.

Ogma owns its workbench presentation: a top line with the workspace and
branch, one column of messages, user messages marked with `›` and no role
labels, tool calls folded into one row with a status mark, and a one-line
status bar with the model and permission mode. Menus and approval panels take
the composer's place above the status bar, under a single rule. `/tools` also
expands results already loaded in the view. Menus show full selected-item
descriptions with PgUp/PgDn; approval panels select **Deny** initially. The
theme follows the terminal's light/dark background and honors `NO_COLOR`.
Native and attached views share this presentation. See the
[interface contract](docs/specs/tui-workbench.md).

## Optional integrations

Copy the relevant entries from [config.example.json](templates/config.example.json) into `~/.ogma/config.json`. All integrations are disabled unless configured. Project files cannot silently enable executable plugins or servers.

- MCP: stdio and Streamable HTTP; deferred tool discovery through `tool_search`. `ogma mcp add|list|remove` edits `mcpServers` from the shell.
- Skills: `.agents/skills` and `.ogma/skills`.
- Instructions: `AGENTS.md` in the Ogma home (`~/.ogma/AGENTS.md`), then in each directory from the Git repository root down to the workspace (`CLAUDE.md` where a directory has no `AGENTS.md`), then the workspace's `.ogma/AGENTS.md`. Outside a repository only the workspace directory is read. The files share 32,000 characters; the most specific keep their text first. `/resources` lists the files in use. The system prompt also states the date, platform, Git branch and sandbox limits.
- Sandbox: `sandbox.allowRead` and `sandbox.allowWrite` (absolute or `~/` paths, up to 32 each) open more of the file system to sandboxed commands, for example a toolchain under `~/.nvm` or a cache directory; `sandbox.allowedDomains` (host names, `*.` and `:port` allowed) lets them reach those hosts through the sandbox proxy, and opens the system TLS settings in `/etc/ssl` so clients such as `curl` and `git` can verify certificates. `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.netrc`, `~/.npmrc`, `~/.config/gh`, `~/.docker`, `~/.kube`, `~/Library/Keychains` and the Ogma home stay closed even inside an allowed path, and `.git` stays read-only. Only your own `config.json` can widen the sandbox; restart the host after changing it. The sandbox limits what commands read and write, not which programs start: a binary such as `~/go/bin/gopls` runs without an entry, but it cannot list its own directory or read its data (for gopls, `~/Library/Application Support/go/telemetry`) until those paths are allowed.
- LSP: definitions, references, document symbols, diagnostics with version/staleness metadata. With `lspServers` configured, `write_file` and `edit_file` add that file's errors and warnings to their result (up to 20 lines, waiting at most 4 s). Starting a server asks once per session in Ask mode; after a refusal that session does not ask again.
- Codebase index (off by default; `index.enabled`): local keyword search over up to 2,000 files / 10,000 chunks; optional hybrid vector retrieval through any OpenAI-compatible `/embeddings` endpoint (`index.embedding`: `url`, `model`, `apiKeyEnv`), a local server included, with explicit approval before code is sent. Unchanged files are not re-embedded.
- Market: with no index configured, `/market` shows the three setup steps and an example entry. `/market QUERY` searches the JSON indexes listed in `market.indexes` (https URLs or local files; there is no Ogma server). `/market install NAME --trusted` clones a skill from git at the tag or commit the index pins and registers it like `/resources install`, or writes an MCP server to `mcpServers` (loaded at the next host start). `/market list` and `/market remove NAME` undo it. Index format: `{ "plugins": [{ "name", "kind": "skill", "version", "description", "source": { "git", "ref", "path" } }, { "name", "kind": "mcp", "version", "description", "server": { "command", "args" } }] }`.
- Browser: isolated Playwright profile; run `pnpm exec playwright install chromium` before enabling it.
- Plugins: tools, commands, providers, event listeners, and text views. See [plugin API](docs/plugins.md).
- codemode: the model composes tools in a sandboxed QuickJS script. Limits are set under `codemode` (`timeoutMs`, default 120000; `concurrency`, 8; `outputChars`, 32000; `outputCapBytes`; `argumentBytes`; `resultBytes`). `codemode.engine` picks whose code execution runs it: `auto` (default; Anthropic's programmatic tool calling on supported Claude models through api.anthropic.com, Ogma's QuickJS elsewhere), `native` or `local`. Anthropic bills code execution container time separately; Ogma's cost estimate does not include it.
- Spend and fallback: `budget` (`dailyUsd`, `monthlyUsd`) caps spend across sessions and restarts; `fallback` lists `provider/model` names tried when the model is unavailable (rate limit, overload, exhausted quota) before replying.
- Model roles: `subagentModel` is used by subagents whose role and call name no model; `lightModel` writes session titles, suggested prompts and context summaries (`/compact` and automatic compaction); the session's own model takes over when it is not set, or fails on a summary. Any model name may pick another signed-in account of its provider as `provider@account/model`.
- Orchestration: bounded subagents, dependency graphs, shared budgets, persistent one-shot scheduled jobs. A running host is required. Interrupted jobs do not replay automatically.
- Subagent roles: `~/.ogma/agents/NAME.md` or `.ogma/agents/NAME.md` (the project's wins). Front matter may give `description`, `model` (`provider/model`) and `tools` (comma separated); the text becomes the child's instructions. A `subagent` call names the `role` and may also pass `model` and `tools`; a call can narrow a role's tools, never widen them.
- Hooks: `hooks` lists commands run on `tool.before`, `tool.after` or `run.end`, each with an optional `matcher` (a regular expression for the whole tool name) and `timeoutMs` (default 10000). A command gets the event as JSON on stdin, runs in the workspace with your permissions outside the sandbox, and sees `OGMA_HOOK_EVENT`, `OGMA_SESSION_ID` and `OGMA_TOOL`. On `tool.before`, exit code 2 blocks the tool and its stderr is the reason the model sees; on `tool.after`, exit code 2 gives its stderr to the model. Other failures are warnings. Only your own `config.json` can declare hooks.

For configured MCP servers, `/mcp` shows connection state, discovered tool count, active calls and the latest error. Use `/mcp connect SERVER`, `/mcp disconnect SERVER`, `/mcp reconnect SERVER` or `/mcp refresh SERVER` to manage them explicitly. In the attached TUI, open `/plugins` and choose the `mcp` command with the same arguments, or the `mcp-status` view. These user commands run through the existing trusted plugin flow; model calls to `mcp_connect` still require approval and accept the same optional `action`. Active calls and competing management operations block connection changes. Failed refreshes retain the previous tools; disconnect and unexpected connection loss remove them. Reconnection is explicit.

## Validation

Use the affected test path or filter once, for example `pnpm exec vitest run tests/session-search.test.ts`. Skip tests for documentation and pure styling. Full suites and benchmarks run only when explicitly needed. Correctness checks run locally with `pnpm ci:check`; performance measurement is an explicit local command. See the [harness and performance guide](docs/harness-performance.md) for workloads, budgets and evidence limitations.

`pnpm test` runs the application suites in `tests/` with Vitest, then the release/build script checks with Node's test runner. Use `pnpm test:scripts` for the script checks alone. Generated acceptance workspaces under `artifacts/` are evidence, not application test suites.

Read [validation status](docs/validation.md) for measured results and remaining acceptance checks. The core and TUI are implemented; remaining daily-use acceptance work is tracked in TODO.md.

Source installation, macOS arm64 candidate tarballs (`pnpm release:pack` / `pnpm check:release`, built only for a GitHub Release), upgrade/rollback precautions and isolated installation checks: [TUI installation guide](docs/install-release.md).

Local preflight: `pnpm ci:check`. GitHub Actions are reserved for explicitly approved releases. See [local validation](docs/local-validation.md).
