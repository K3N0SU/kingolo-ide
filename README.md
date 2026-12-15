# Kingolo IDE

Kingolo IDE is a desktop code editor built on Electron, Monaco and xterm.js. It opens several repositories side by side and adds four things on top of a normal editor: a chat panel that can read, plan, edit and test code, a background job runner that splits a request into tasks across repos, a test explorer with coverage and watch mode, and a workbench for reading obfuscated JavaScript, bundles, Java class files and binaries.

![Kingolo IDE with a two-repo job](docs/screenshot.png)

| Chat with inline review | Agent run with checks | Debugger |
| --- | --- | --- |
| ![inline review](docs/inline-review.png) | ![agent](docs/agent.png) | ![debugger](docs/debugger.png) |

| Tests and coverage | Deobfuscation | Outline and call hierarchy |
| --- | --- | --- |
| ![coverage](docs/coverage.png) | ![deobfuscate](docs/deobfuscate.png) | ![outline](docs/outline.png) |

| Settings (Daylight theme) | Glass theme | Welcome page |
| --- | --- | --- |
| ![settings](docs/settings.png) | ![glass](docs/theme-glass.png) | ![welcome](docs/welcome.png) |

## Features

### Editor

- Multi-folder workspace, file tree, tabs, split editor, Zen mode, quick open (Ctrl+P), command palette (Ctrl+Shift+P) with every command and its key.
- Language servers over stdio. TypeScript and JavaScript use `tsc --lsp` from TypeScript 7. Python uses `pyright-langserver`, `basedpyright-langserver` or `pylsp` if one is on the PATH, or a command you set. Java uses a command you set, such as Eclipse JDT LS.
- From the language server: diagnostics, hover, completion, go to definition, implementation and type definition, find usages, rename across files, quick fixes and organize imports (Ctrl+.), signature help, format document and format on save, inlay hints, document symbols and call hierarchy.
- Outline view of the current file that follows the cursor, with a filter. Falls back to a simple parser when no language server is running.
- Call hierarchy panel (Ctrl+Alt+H): callers and callees, expanded lazily.
- Inline completions from the selected model, with a configurable delay.
- Next edit suggestions: after you change something, the editor predicts the matching edits elsewhere in the file (for example the other uses of a name you just renamed by hand). The old text is struck through, the new text is shown beside it, Tab applies it and moves to the next one, Escape dismisses it. This runs locally and needs no model.
- Ctrl+K edits the selection from a one-line instruction and shows the result as a diff you keep or revert.
- Local history: a snapshot on every save, which you can compare with or restore.
- Auto save, word wrap, minimap, whitespace, sticky scroll, bracket guides, font and size, all from Settings.

### Chat and agent

- Three modes. Ask answers questions and proposes edits that are written only after you accept them. Plan reads the code and writes a step-by-step plan without changing anything; "Act on this plan" (Ctrl+Shift+Enter) hands it to agent mode. Agent edits files and runs commands until the job is done.
- Plan mode is enforced by the tool layer: write, edit and command tools are not offered, and a call to one of them is refused.
- @-mentions attach files, folders and symbols. The current file can be attached with Ctrl+Alt+P.
- Proposed edits show up in the editor itself. Each change gets Keep and Reject buttons (Ctrl+Alt+Enter and Ctrl+Alt+Backspace at the cursor, Alt+F5 for the next change). When every change has a decision the kept ones are written. There is also a side-by-side review page and Keep all or Reject all.
- Checkpoints: before an agent run changes files, the original contents are saved. The history button lists them and restores any of them.
- After agent edits, the build and test commands of the touched repos run automatically, and failures go back to the agent for another round (number of rounds is a setting).
- Project memory in `.kingolo/memory.md` per folder. The agent can add notes to it with a `remember` tool, and its contents are included in every prompt. Ctrl+Alt+E opens it.
- Code search by meaning: chunks of every file are indexed and ranked with BM25, and with embeddings too if you enable them. The agent has a `semantic_search` tool and you can search the same index with Ctrl+Alt+Shift+S.
- Delegated research: the agent can start up to several read-only helpers in parallel to look into separate questions and report back.
- Web fetch: the agent can read a URL as plain text (off by default, private network addresses are blocked).
- Terminal awareness: the agent can read the recent output of your terminal tabs.
- MCP: stdio MCP servers listed in Settings are started, their tools are offered to the agent in agent mode, and their status and stderr are shown in Settings.

### Jobs

- A planner turns a request into a task graph across repos and checks it for unknown repos, missing dependencies and cycles. Workers run under a concurrency limit with tools for reading, writing, searching and running commands.
- Worktree mode runs each job in detached git worktrees and turns the result into a proposal you apply hunk by hunk.
- Per-task logs with streamed command output, cancel and retry, token and cost accounting, and resume after a crash or restart.

### Tests

- Discovers Vitest, Jest, Mocha, node:test, pytest, cargo test, go test, Gradle and Maven projects and lists their tests in a tree.
- Run all, a file, or one test from the tree or from the gutter. Results show in the tree, in the gutter and in the test output panel.
- Coverage: Vitest (with a coverage provider installed), Jest, node:test, pytest-cov and go test write a coverage report that is drawn in the editor gutter: covered, missed and partly covered lines.
- Watch mode (Ctrl+Alt+W): saving a file reruns the test files that import it.
- Flaky check: rerun a failing test several times and label it flaky if the results differ.
- "Fix with agent" on a failed test, and "Write tests for this file" (Ctrl+Alt+Y) which asks the agent to add tests and lists the uncovered lines if coverage is known.

### Debugger

- Node.js debugging over the inspector protocol: breakpoints with conditions (F9 in the gutter), continue, pause, step over, into and out (F5, F6, F10, F11, Shift+F11), stop (Shift+F5), pause on uncaught or all exceptions.
- Variables by scope with lazy expansion, watch expressions, call stack, and a debug console that evaluates in the paused frame.

### Reverse engineering

- Deobfuscation workbench for JavaScript, with passes you can toggle: unpack `eval` and `Function` packers, normalize, decode string arrays (including rotated arrays, by running their decoder functions), fold constants, inline proxy functions, unflatten switch-based control flow, remove dead code, beautify. Names can be suggested by the model. The result opens side by side with the original.
- Bundle splitter for webpack 4 and 5 and browserify: lists modules with their ids, sizes and dependencies, and opens each one.
- Hex viewer for any file (Ctrl+Alt+X), with offsets, ASCII, go to offset and byte inspection. Binary files open in it automatically.
- Java class viewer: constant pool, fields, methods and bytecode for `.class` files. If a decompiler jar such as CFR is in `tools/` or `KINGOLO_DECOMPILER` points to one, it also shows decompiled source.

### Terminal and remote

- Integrated terminal on node-pty with several tabs, and a pipe-based fallback.
- Dev containers: a folder with `.devcontainer/devcontainer.json` or a Dockerfile can be opened as a terminal inside the container.
- SSH terminals to hosts listed in Settings or typed in the new terminal picker.

### Look and settings

- Four themes: Midnight, Glass, Daylight and High contrast. They apply to the editor, terminal and the rest of the UI. UI scale is adjustable.
- A settings page with a control for every option, grouped by section and searchable.
- Welcome page with recent workspaces and common actions, and a searchable keyboard shortcut reference (Ctrl+Alt+K).

### Safety

- Shell commands ask for approval (once, always for this repo, or deny). File access outside the workspace asks too.
- Dry run records writes and commands without performing them.
- Every tool call and approval decision is written to an audit log, shown in the Audit tab.
- API keys are encrypted with Electron `safeStorage`. If encryption is unavailable the key is not stored.

## Model providers

| Provider | What you need |
| --- | --- |
| Scripted (offline demo) | Nothing. Deterministic answers for trying the UI and for the tests. |
| Google Gemini | An API key from Google AI Studio. Default model `gemini-3.8-flash`. |
| Anthropic | An API key. Default model `claude-sonnet-5-5`. |
| OpenAI-compatible | A base URL and, if the server needs one, a key. Works with OpenAI and with local servers that speak the same API. |
| Ollama | A running Ollama server. Default model `qwen2.5-coder`. |
| Claude Code (your Claude plan) | Claude Code installed and signed in with your Claude Pro or Max account. Runs `claude -p` with its own tools turned off, so the IDE's tools, approvals and diffs still apply. Default model `sonnet`. Anthropic's terms limit using consumer plans through other apps, so this is at your own risk. |
| Codex CLI (your ChatGPT plan) | The Codex CLI installed and signed in with `codex login`. Runs `codex exec` in a read-only sandbox. Default model is whatever Codex picks for your plan. |

Pick the provider and model in Settings. Each provider remembers its own model. Prices per model for the cost display are editable.

The two subscription providers do not use an API key. The IDE starts the installed command line tool for each model turn, sends the conversation and a description of the IDE's tools on stdin, and reads tool calls back from a `<tool_calls>` block in the reply. Settings has a Check sign-in button for each one.

## Setup

Requires Node 22 or newer and git. Built and tested on Windows 11 with Node 24.

```
npm install
npm run build      # type check, renderer bundle, main and preload bundle into out/
npm start          # launch the app
npm test           # vitest
npm run dist       # Windows installer and portable build in dist/
```

npm 11 blocks dependency install scripts by default. If `npm install` reports that node-pty or esbuild scripts were skipped, run `npm approve-scripts node-pty esbuild protobufjs` and then `npm rebuild`. If Electron's binary is missing, run `node node_modules/electron/install.js`.

`npm run dist` writes `dist/Kingolo-IDE-Setup-0.1.0.exe` (NSIS installer) and a portable exe.

Without a key the app uses the scripted provider. Set `KINGOLO_DEMO=1` to open the two example repos in `examples/` on first start.

`npm run screenshot` (after `npm run build`) launches the built app with Playwright against git copies of the examples, runs a job, reviews and applies a proposal, kills and resumes a run, uses the chat in ask and agent mode, runs tests with coverage, debugs a script, and writes the images in `docs/`.

## Keyboard shortcuts

The full list, searchable, is under Ctrl+Alt+K in the app. The most used ones:

| Action | Keys |
| --- | --- |
| Command palette | Ctrl+Shift+P |
| Go to file | Ctrl+P |
| Go to symbol in workspace | Ctrl+T |
| Search the code by meaning | Ctrl+Alt+Shift+S |
| Settings | Ctrl+, |
| Chat | Ctrl+L |
| Ask, Plan, Agent mode | Ctrl+Alt+1, Ctrl+Alt+2, Ctrl+Alt+3 |
| Act on the plan | Ctrl+Shift+Enter |
| Edit selection with an instruction | Ctrl+K |
| Keep or reject the change at the cursor | Ctrl+Alt+Enter, Ctrl+Alt+Backspace |
| Apply the next edit suggestion | Tab |
| Quick fix | Ctrl+. |
| Rename symbol | F2 |
| Find usages | Shift+F12 |
| Call hierarchy | Ctrl+Alt+H |
| Outline | Ctrl+Alt+O |
| Run all tests | Ctrl+Alt+T |
| Test watch mode | Ctrl+Alt+W |
| Coverage in the editor | Ctrl+Alt+C |
| Write tests for this file | Ctrl+Alt+Y |
| Start or continue debugging | F5 |
| Toggle breakpoint | F9 |
| Step over, into, out | F10, F11, Shift+F11 |
| Deobfuscate the current file | Ctrl+Alt+D |
| Hex viewer | Ctrl+Alt+X |
| Terminal | Ctrl+\` |
| New terminal (local, container, SSH) | Ctrl+Shift+\` |
| Toggle bottom panel | Ctrl+J |
| Zen mode | Ctrl+Alt+Z |

## How it is organised

- `src/main/` is the Electron main process. `orchestrator/` holds the job planner, scheduler, workers and model providers. `chat/` holds the chat service, code index, verification loop and web fetch. `services/` has the git, LSP, debugger, MCP, terminal, test runner, settings and search services. `deobf/` has the deobfuscation passes, bundle splitter and class file parser.
- `src/renderer/` is plain TypeScript and DOM bundled by Vite. It talks to the main process only through the preload bridge in `src/main/preload.ts`, typed in `src/shared/api.ts`.
- `src/shared/` has types and logic used by both sides, such as the next edit predictor and settings validation.

## Tests

`npm test` runs 313 tests in 32 files. They cover the scheduler, orchestrator and permissions; real builds and tests of the example repos in git worktrees; the chat service in all three modes, checkpoints, memory, delegation and the verify loop; model provider request and response mapping, including the Claude Code and Codex command lines and the tool call protocol; the language server client against the real `tsc --lsp`; the Node debugger against real `node --inspect` processes; MCP against a real stdio server; test discovery, result and coverage parsing against real `node --test` runs; the deobfuscation passes against code from `javascript-obfuscator`; the class file parser; next edit prediction; keyboard shortcut parsing; and the settings, welcome and shortcut pages.

## Limitations

- The API key providers are not tested against the real services, because no API keys were available. Their request and response mapping is unit tested and everything else was run with the scripted provider. The Claude Code provider was run against a signed-in Claude Code for a two-turn tool call round trip. The Codex provider was not run against a real Codex install.
- The debugger supports Node.js only, without source maps. Attaching to a running process can only disconnect, not stop it.
- MCP servers are stdio only.
- The Python language server was not installed on the development machine, so that path is untested. `tsc --lsp` returns no document highlights.
- Embedding search was tested with a stubbed embeddings endpoint only.
- The Java class viewer does not decode generics signatures or annotations, and the external decompiler path was not run.
- The bundle splitter does not follow webpack chunks loaded at runtime. Packer unpacking handles top-level `eval` and `Function` calls only.
- Dev containers and SSH terminals were not run end to end; they need Docker or an SSH host.
- Worktrees contain tracked files only, so builds that need `node_modules` must install them in the worktree.
- Built and run on Windows only.

## License

MIT. See [LICENSE](LICENSE).
