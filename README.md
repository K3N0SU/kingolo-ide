# ClickScript

ClickScript is a desktop IDE (Electron, Monaco, xterm.js) with a built-in task orchestrator. You describe a job in plain language; a planner agent backed by Google Gemini splits it into tasks with dependencies, and worker agents run those tasks in parallel across the repos in your workspace: reading code, editing files, searching, and running shell commands such as builds and tests. Jobs run in the background with live status and logs, and can be cancelled, retried and resumed after a restart.

![ClickScript running a two-repo job](docs/screenshot.png)

The screenshot shows a job run with the scripted provider in worktree mode. Each repo got its TODO fixed, both repos were built, and the web app's contract test ran against the freshly built API service. The diffs are waiting for review on the right, and the job log for the test task is open at the bottom.

| Hunk review | Source control | Command palette |
| --- | --- | --- |
| ![review](docs/review.png) | ![source control](docs/source-control.png) | ![palette](docs/palette.png) |

## What it does

Editor
- Multi-folder workspace, file tree, tabs, Monaco editing, Ctrl+S to save.
- Integrated terminal on node-pty (PowerShell on Windows, your shell elsewhere), with a pipe-based fallback if node-pty fails to load.
- Search across all workspace folders, Ctrl+P quick open, Ctrl+Shift+P command palette.
- Language servers over stdio. TypeScript and JavaScript use the `tsc --lsp` binary that ships with TypeScript 7, giving diagnostics, hover, completion and go to definition in Monaco. A Java server (for example Eclipse JDT LS) can be configured by command in Settings.
- Source control panel per repo: status, stage and unstage, commit, switch or create branches, and a side-by-side diff against HEAD.

Agents
- A planner turns the request into a task graph (each task targets one repo and may depend on others) and checks it for unknown repos, missing dependencies and cycles before anything runs.
- Workers run under a concurrency limit and call tools through Gemini function calling: `list_dir`, `read_file`, `write_file`, `search`, `find_symbol`, `repo_map`, `run_command`, `finish`, `fail`.
- Cross-repo jobs: a task in one repo can depend on tasks in another, for example "build api-service, then run web-app's tests against its output".
- Worktree mode: each run gets a detached git worktree per repo under one parent folder, so relative paths between sibling repos still work. Builds and tests run in the worktrees. When the run ends the changes become a proposal that you review hunk by hunk and apply, partially or fully, to the real checkout.
- Context packing: a symbol index (TypeScript, JavaScript, Java, Kotlin, Python, Rust, Go) gives the planner a repo outline and gives each worker a short list of the symbols and lines that match its task, within a character budget.
- Token and cost accounting per task and per run, from Gemini's usage metadata. Prices per model are editable in Settings.
- The jobs panel shows status (queued, running, done, failed, cancelled, blocked), a dependency graph with live timers, per-task logs with streamed command output, cancel and retry per task, and cancel for the whole run.
- Runs, logs and proposals are saved to disk as they change. If the app is closed or crashes during a run, the run comes back as interrupted and Resume continues it without redoing finished tasks.

Safety
- Every shell command asks for approval in the UI (allow once, always for this repo, deny). File reads and writes inside the workspace or the run's worktrees are allowed; anything outside asks.
- Dry run records what would be written or executed without doing it.
- Every tool call and approval decision goes to an audit log (`audit.jsonl` in the app's data folder, also shown in the Audit tab).
- The Gemini API key is encrypted with Electron `safeStorage` (DPAPI on Windows, Keychain on macOS, libsecret on Linux) and never written in plain text. If encryption is unavailable the app refuses to store the key.

## How it works

- `src/main/orchestrator/scheduler.ts` is a generic DAG scheduler: validation, concurrency limit, abort signals, blocking of dependents on failure, automatic and manual retry, and restoring task state after a restart.
- `src/main/orchestrator/orchestrator.ts` drives a run: planner, then scheduler over worker agents, plus usage accounting, persistence (`services/runStore.ts`), worktree setup and the proposal flow (`services/git.ts`).
- `src/main/orchestrator/agents.ts` holds the planner and worker loops on top of a small `ModelProvider` interface. `providers/gemini.ts` uses `@google/genai` with function declarations and retries rate limits and server errors; `providers/mock.ts` is a deterministic scripted provider used by the tests and by the app when no key is set.
- `src/main/orchestrator/tools.ts` and `permissions.ts` implement the tools and the approval gate; `audit.ts` writes the audit log.
- `src/main/services/` also has the shell runner (process tree kill on cancel), search, settings, terminal, LSP client and symbol index.
- The renderer (`src/renderer/`) is plain TypeScript and DOM, bundled by Vite. It talks to the main process only through the preload bridge in `src/main/preload.ts`.

The default model is `gemini-3.8-flash`, taken from Google's model list. The model field accepts any Gemini model id and suggests the stable and preview ids that list contained when this was written. The default price for that model ($0.75 input and $3.75 output per million tokens) is Google's published introductory rate, which runs until the end of 2026. Check the current numbers and edit them in Settings.

## Build, run, test

Requires Node 22 or newer and git. Tested on Windows 11 with Node 24.

```
npm install
npm run build      # type check, renderer bundle, main/preload bundle into out/
npm start          # launch the app
npm test           # vitest
```

npm 11 blocks dependency install scripts by default. If `npm install` reports that node-pty or esbuild scripts were skipped, run `npm approve-scripts node-pty esbuild protobufjs` and then `npm rebuild`. If Electron's binary is missing, run `node node_modules/electron/install.js`.

Without an API key the app uses the scripted provider, which plans a fixed job over whatever repos are open: inspect each repo, build it with the detected command (`npm run build`, Gradle, Cargo or make), run tests that depend on every build, and write a report. If the request asks to fix TODOs it also adds an edit task per repo. Set `CLICKSCRIPT_DEMO=1` to open the two example repos in `examples/` on first start.

To use Gemini, open Settings, choose Google Gemini, paste a key from Google AI Studio and save.

`npm run screenshot` does not build; run `npm run build` first. It launches the built app with Playwright against git copies of the examples, runs a worktree job, asks the language server for a hover, applies part of a proposal, opens a diff and the palette, then kills the whole process tree in the middle of a second run, relaunches the app and resumes that run. It writes the images in `docs/` and prints what it observed.

### Tests

`npm test` runs 59 tests in 8 files:

- Scheduler: dependency order, the concurrency limit, cancelling queued and running tasks, failure blocking dependents, automatic and manual retry, plan validation.
- Orchestrator with the scripted provider: planning, parallel workers, approvals, dry run, cancellation, retries.
- Permissions and audit: path containment, approval rules, "always for this repo", audit file.
- End to end with real shell commands: `npm run build` in copies of both example repos plus the cross-repo contract test; a worktree run that fixes TODOs, builds and tests in the worktrees, proposes diffs, and leaves the real checkouts untouched until the hunks are applied, after which the real repos build and pass their test; a failing command failing its task; cancel killing a long-running process.
- Persistence: a run killed mid-way is restored as interrupted by a new orchestrator and resumed without re-running finished tasks.
- Worktree proposals: partial hunk application, retry continuing in the same worktree.
- Token and cost accounting, symbol index across languages, repo map and packed context.
- Git service: status, staging, commit, branches, diff parsing and partial patches.
- Language server: diagnostics, hover, definition and completion against the real `tsc --lsp`.

## Limitations

- Live Gemini runs are not tested. No API key was available, so the Gemini provider has only been type checked; everything agent-related was exercised through the scripted provider, which goes through the same planner, worker, tool and permission code.
- The Java language server path is not tested; no JDT LS install was available. Only the TypeScript server has been run.
- Worktrees contain tracked files only. Untracked or ignored files, such as `node_modules`, are not copied, so a build that needs installed packages has to install them in the worktree first. Folders that are not git repos run in place even in worktree mode.
- Search is a plain recursive file walk in Node. ripgrep was not available on the development machine.
- The symbol index is regex based, not a parser. It finds top-level and member declarations in common styles and will miss some.
- Cost numbers are only as good as the prices in Settings; the scripted provider estimates tokens as characters divided by four.
- After a hard kill, a terminal shell started by the old instance can outlive it until it exits on its own.
- One `npm run build` failed once with a crash inside Vite during this work and passed on every rerun; it did not reproduce.
- Built and run on Windows only. The code has POSIX paths for process killing and shells, but they have not been run.

## License

MIT. See [LICENSE](LICENSE).
