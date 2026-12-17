# Claude Token Resume: Claude Watch, Studio and Workbench

> **Made by mghurston** · Website: **https://www.michaelghurston.com/** · Links: **https://linktr.ee/mghurston**

Three tools that keep Claude Code working when you hit a usage limit. Each one
reads your exact reset time and picks the work back up the moment the limit
lifts.

| Tool | What it is | Runs on | Start it |
|------|------------|---------|----------|
| **[Claude Workbench](workbench/)** | The newest: a desktop app for Claude Code. Several tasks at once, a review panel showing each task's file changes, a file browser and a terminal. | Windows, macOS | `Claude Workbench.cmd` / `.command` |
| **[Claude CLI Studio](claudewebui/)** | A chat-style window for Claude Code in your browser, with your past conversations in a sidebar. | Windows, macOS, Linux | `Claude Studio.cmd` / `.command` |
| **Claude Watch** | A small Windows app. It waits out the limit, then reopens each project in its own terminal window. | Windows | `Claude Watch.cmd` |

Workbench and Studio resume inside the app: a message you send while capped
waits, then runs in the same conversation when the limit lifts. Watch reopens
your sessions in terminal windows instead.

## Requirements

- [Claude Code](https://claude.com/claude-code) installed and signed in
  (run `claude` once in a terminal).
- **Workbench and Studio:** Node.js 20.10 or newer. The first start installs
  everything else, which takes a few minutes.
- **Watch:** Windows 10 or 11. Nothing to install.

On macOS, Finder needs permission to run `Claude Studio.command` once:
`chmod +x "Claude Studio.command"`. `Claude Workbench.command` is already set.

## Claude Workbench

A desktop app for Claude Code, in [`workbench/`](workbench/). It keeps
everything Studio does and adds:

- **Active tasks.** Run several conversations at once. The top of the sidebar
  shows which are working, waiting for your permission, parked until the limit
  resets, or done.
- **Changes.** See every file a task created, edited or deleted, with a diff.
  Revert a file, or commit in a git project. Works in any folder, git or not.
- **Own worktree, optional.** A task in a git project can get its own branch
  and folder so parallel tasks can't collide. Off by default.
- **Files and terminal.** Browse and preview the task's folder, and use a real
  shell in it.
- **Accessibility.** Ctrl and + / - / 0 changes the text size. The
  Accessibility button offers palettes for red-green and blue-yellow color
  blindness and a high-contrast mode.
- **Slow steps explain themselves.** A step that runs more than a few seconds
  says what it is doing, why that kind of step can be slow, and the latest it
  can end.

Closing the window hides it to the tray (menu bar on macOS), and running work
continues. Quit from the tray icon or the Quit button in the sidebar. See
[`workbench/README.md`](workbench/README.md).

## Claude CLI Studio

A chat-style window for Claude Code, in [`claudewebui/`](claudewebui/). It uses
the same login, `CLAUDE.md`, tools and permission prompts as the terminal, with
your real conversations in the sidebar. It opens in its own window (Edge,
Chrome or Brave in app mode), or a normal browser tab if none of those is
installed.

It carries the same limit watch:

- **It resumes in the app.** Click **Queue for reset** and send: the message
  waits, then runs in the conversation you already have open when the limit
  lifts. Parked messages survive a restart.
- **Checking is mostly free.** Claude Code reports your limits during any
  running conversation, so Studio only makes its own check while a message is
  parked and nothing is running.

See [`claudewebui/README.md`](claudewebui/README.md) for the full guide.

## Claude Watch

Arm it **before or after** you hit the cap. It reads your **exact reset time**,
waits until then, and the moment work is flowing again it reopens the most
recent session of each selected project in its **own visible terminal**:

```
claude --resume <session-id> [--permission-mode <mode>] "<your wake prompt>"
```

Those windows are yours to watch and drive. Nothing runs out of sight. By
default it then re-arms and rides out the next cap too, so it can run
unattended all day.

### Using it

Double-click **`Claude Watch.cmd`**, or run:

```powershell
powershell -ExecutionPolicy Bypass -File .\claude-watch-ui.ps1
```

Then:

1. Click **+ Add project** and pick each Claude project folder you want to
   watch. The list is saved to `projects.txt` (kept off GitHub) and persists
   between runs. **Remove** drops the highlighted row. Only folders you add
   ever appear.
2. Tick the projects to continue. Each row shows the newest session and last
   activity, or "no Claude session yet" if Claude has never run there.
3. Set **Poll at most every (min)** (default 30, from 5 to 240). The tool waits
   until the known reset time, but re-checks at least this often.
4. Pick **Permissions** for the resumed session. `acceptEdits` (the default)
   keeps it moving through file edits but still pauses for risky operations;
   `bypassPermissions` never pauses; `default` asks about everything, which
   stalls an unattended resume at the first prompt.
5. Edit the **wake prompt** if you want.
6. Leave **Keep watching after each reset** ticked to ride out every cap.
7. Click **Start watching**. The same button becomes **Stop**.

On reset it opens a terminal per ticked project, shows a notification and
plays a sound. Each window runs a small launcher saved in `logs\resume-*.cmd`.
The windows stay open, the tool never closes them, and each later cycle opens
fresh ones.

**Stop** or closing the window ends the run. Only the check this tool started
is touched: your own Claude Code sessions and the resume windows are never
closed.

## How all three detect the limit

- **They read the real limit, not text.** A tiny request using the login
  Claude Code already stores returns the same numbers as the Claude app's
  usage panel: whether you are capped, and the exact time the blocking window
  resets. While you are capped the request is refused and **costs nothing**,
  but it still reports the reset time.
- **A spent window is not the same as being blocked.** If overage credits are
  paying for your requests, work keeps flowing even though the 5-hour window
  reads as used up, so nothing resumes against a limit you never actually hit.
- **They wait on whichever window is blocking.** If the weekly limit is the one
  refusing work, they wait for the weekly reset, not the 5-hour one.
- **They resume only after a real cap lifts.** Arm one while you are not capped
  and it simply keeps waiting. Nothing runs until it has seen a real cap and
  then seen it lift.
- **One check covers every project**, since the limit is per account.
- **Long waits are safe.** The reset time is recorded from the first check. If
  your stored login expires meanwhile, the tool falls back to that time rather
  than refreshing your login itself.

## Your credentials stay yours

This repo contains **no API key and no token**, and never has. At run time the
tools read the login Claude Code already stores on **your** machine:

```powershell
$credPath = Join-Path $env:USERPROFILE ".claude\.credentials.json"
```

That path belongs to whoever runs the tool, so it always uses your own Claude
Code login. Nothing ever writes to that file, since rewriting it could sign
you out of Claude Code.

- **Workbench and Studio** only listen on `127.0.0.1`, so nothing else on your
  network can reach them, and they run your locally installed Claude Code.
  Their settings live in `~/.claude-workbench` and `~/.claude-cli-studio`.
  `/login` asks Claude Code to sign you in itself.
- **Watch** keeps your project list (`projects.txt`) and its resume launchers
  (`logs/`) on your machine only. Both are excluded from git.

## Troubleshooting (Watch)

- **"running scripts is disabled"**: launch via `Claude Watch.cmd`, or include
  `-ExecutionPolicy Bypass` as shown above.
- **It says "Armed" and nothing happens**: correct when you are not capped yet.
  It keeps checking and resumes only after it has seen a real cap lift.
- **It keeps waiting though the 5-hour window looks spent**: overage credits
  are covering your requests, so there is no cap to wait out.
- **No notification appears**: Focus Assist or Do Not Disturb hides Windows
  notifications. You will still hear the sound.
- **A row shows "(no Claude session yet)"**: Claude has never run in that
  folder. Run `claude` there once, then **Refresh**.
- **"Couldn't read limit status"**: it couldn't read your login or reach the
  API. Run `claude` once to confirm you're signed in and check your network.
  The log line shows the detail.

For Studio and Workbench, see their own guides.

## Files

| Path | What it is |
|------|------------|
| `workbench/` | Claude Workbench, the desktop app |
| `Claude Workbench.cmd` / `.command` | Double-click launchers for Workbench (Windows / macOS) |
| `claudewebui/` | Claude CLI Studio |
| `Claude Studio.cmd` / `.command` | Double-click launchers for Studio (Windows / macOS) |
| `claude-watch-ui.ps1` | Claude Watch |
| `Claude Watch.cmd` | Double-click launcher for Watch |
| `CLAUDE.md` | Notes for working on this repo |
| `.gitattributes` | Keeps the launchers' line endings correct for each system |
| `projects.txt`, `logs/` | Watch's saved project list and generated launchers (created when you use it, never committed) |
