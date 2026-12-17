# Claude Workbench

A desktop app for Claude Code on Windows and macOS. Run several tasks at once,
review what each one changed, and keep working through usage limits.

It is the successor to Claude CLI Studio (`../claudewebui`) and keeps everything
Studio does: the same login and CLAUDE.md as the terminal, permission modes
including Autopilot, `/btw`, slash commands, file attachments, usage meters,
and messages parked until your usage window resets.

## Start it

Double-click **Claude Workbench.cmd** (Windows) or **Claude Workbench.command**
(macOS) in the folder above this one. The first start installs dependencies,
which takes a few minutes.

From a terminal: `npm install`, then `npm start`.

It needs Node.js 20.10 or newer and Claude Code installed and signed in. The
app itself (Electron) is downloaded by the first install.

Closing the window hides it. Running tasks, parked messages and the usage
watch keep going in the background. To stop the app, right-click the tray icon
(menu-bar icon on macOS) and choose Quit, or use Quit in the sidebar. If
anything is still running, it asks first.

## What is new compared with Studio

- **Active tasks.** The top of the sidebar lists every task that is working,
  waiting for your permission, parked until reset, or finished since you last
  looked. Click one to jump to it. Permission prompts say which task is asking.
- **Own worktree, optional.** When you start a task in a git project, the
  "Own worktree" switch gives it its own branch and folder
  (`<project>/.claude/worktrees/task-xxxxxxxx`, branch `claude/task-xxxxxxxx`)
  so parallel tasks can't collide. It is **off by default**: a task normally
  works straight in your project folder, and projects don't need git at all.
- **Worktree setup.** A new worktree is missing everything git ignores, so
  Workbench brings it over: small ignored files such as `.env` are copied
  (or exactly the ones a `.worktreeinclude` file lists), and big folders
  such as `node_modules` or a project's own JDK and Android SDK are linked
  rather than copied. Open "Worktree setup" in the Changes panel to see
  what a new worktree would get, and to add a command to run in each one
  (for example `npm ci`).
- **Changes.** The right-hand panel shows every file the task created, edited
  or deleted, with a diff, compared with how the file was before the task
  touched it. This works in any folder, git or not. You can revert a file, and
  in a git project you can commit. A task in a shared folder commits only its
  own files. In a worktree, you can also merge into the branch it came from,
  then remove the worktree. "Whole folder" shows everything git sees as
  uncommitted, including changes made by shell commands, which the per-task
  view can't see.
- **Files.** Browse the task's folder, preview a file, and add it to your
  message with Mention (`@path`).
- **Terminal.** A real shell in the task's folder, one per folder, kept alive
  while you switch tasks (Ctrl+\`).

## Accessibility

- **Text size.** Ctrl and + / - / 0 (Cmd on a Mac), the number pad, or Ctrl
  and the mouse wheel. Kept the next time you open the app.
- **Colors.** The Accessibility button in the sidebar footer offers palettes
  for red-green and blue-yellow color blindness, and a high-contrast mode.
  Finished, failed and stopped steps also carry a symbol, so color is never
  the only signal.
- **Slow steps explain themselves.** A step that runs more than a few
  seconds says what it is doing, why that kind of step can be slow, and the
  latest it can end.

## Layout

| Path | What it is |
|------|------------|
| `electron/main.cjs` | Desktop shell: window, tray, server process, terminals |
| `electron/preload.cjs` | The only calls the page can make into the shell |
| `server.mjs` | Local server (from Studio) plus the task, change and file routes |
| `src/change-tracker.mjs` | Keeps each file's pre-task copy, builds diffs, reverts |
| `src/git-workspace.mjs` | Worktrees, commit, merge, whole-folder changes |
| `src/worktree-setup.mjs` | What a new worktree gets: copied files, linked folders, setup command |
| `src/file-tree.mjs` | Read-only file listing and preview, confined to the task folder |
| `src/task-store.mjs` | Which task has which worktree |
| `src/step-insight.mjs` | What a running step is doing, and the latest it can end |
| `public/workbench.js` / `.css` | Task list, review panel, files, terminal |

The other files in `src/` and `public/` are Studio's, carried over: see
[`../claudewebui/README.md`](../claudewebui/README.md).

Data lives in `~/.claude-workbench` (separate from Studio's, so both can run at
once), and the log is `~/.claude-workbench/workbench.log`.
`CLAUDE_STUDIO_DATA_DIR` moves the data folder, and `CLAUDE_WORKBENCH_PORT`
sets the first port it tries (default 4180).

## Tests

- `npm test`: unit tests, no tokens spent.
- `npm run e2e`: drives the real app in a hidden window through a real Claude
  turn (a few cents): terminal, worktree task, changes, commit, merge, remove.
- `node scripts/e2e-accessibility.mjs`: text size keys, color modes, and the
  running-step messages, including a real command stopped at its time limit
  (a few cents).
- `e2e-conversation.mjs`, `e2e-permission-mode.mjs`, `e2e-queue.mjs` and
  `e2e-ui.mjs` in `scripts/`: the Studio checks, run against Workbench's
  server (a few cents each).
