// End-to-end: drives the real desktop app (Electron, hidden window) against a
// real server and a real Claude Code turn. Spends a few cents of tokens, which
// is why it lives in scripts/ and not test/.
//
//   node scripts/e2e-desktop.mjs [--screens <dir>]
//
// Covers: the app boots and signs itself in; the terminal runs a real shell in
// the task folder; a new task with "Own worktree" runs in its own branch and
// folder; the Changes pane shows exactly what it changed; commit and merge
// bring it into the project folder; removing the worktree cleans up.

import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron } from "playwright";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const screensArg = process.argv.indexOf("--screens");
const screens = screensArg > 0 ? process.argv[screensArg + 1] : null;
if (screens) mkdirSync(screens, { recursive: true });

const temp = mkdtempSync(path.join(os.tmpdir(), "wb-e2e-"));
const dataDir = path.join(temp, "data");
const project = path.join(temp, "demo-project");
mkdirSync(project);
const git = (...args) => execFileSync("git", args, { cwd: project, encoding: "utf8" });
git("init", "-q", "-b", "main");
git("config", "user.email", "e2e@example.invalid");
git("config", "user.name", "Workbench E2E");
git("config", "core.autocrlf", "false");
writeFileSync(path.join(project, "README.md"), "# Demo\n");
writeFileSync(path.join(project, ".gitignore"), ".env\nnode_modules/\nsetup-ran.txt\n");
git("add", ".");
git("commit", "-q", "-m", "first");
// What a worktree must carry over: an ignored secrets file and packages.
writeFileSync(path.join(project, ".env"), "DEMO_KEY=e2e\n");
mkdirSync(path.join(project, "node_modules", "demo-pkg"), { recursive: true });
writeFileSync(path.join(project, "node_modules", "demo-pkg", "index.js"), "module.exports = 42;\n");

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

let app;
let page = null;
const within = (promise, ms) =>
  Promise.race([promise, new Promise((resolve) => setTimeout(resolve, ms))]);
try {
  app = await electron.launch({
    args: [root],
    cwd: root,
    env: {
      ...process.env,
      CLAUDE_STUDIO_DATA_DIR: dataDir,
      CLAUDE_WORKBENCH_HIDDEN: "1",
      CLAUDE_WORKBENCH_PORT: "4380",
    },
    timeout: 60000,
  });
  page = await app.firstWindow();
  page.on("pageerror", (error) => console.log(`page error: ${error.message}`));
  await page.waitForSelector("#statusDot.connected", { timeout: 60000 });
  check("app boots and signs itself in", true);
  check("desktop bridge is present", await page.evaluate(() => Boolean(window.desktop?.term)));

  // Restart: the server exits 75, the shell respawns it on the same port with
  // the same tokens, and the page reconnects without a sign-in card.
  const shellPid = await app.evaluate(() => process.pid);
  await page.click("#restartButton");
  // The page reloads itself once the new server answers.
  await Promise.all([page.waitForEvent("load", { timeout: 60000 }), page.click("#restartConfirm")]);
  await page.waitForSelector("#statusDot.connected", { timeout: 60000 });
  check(
    "Restart brings the server back and stays signed in",
    (await page.locator("#signinOverlay").isHidden()) && shellPid === (await app.evaluate(() => process.pid)),
  );

  // Register the temp project through the same API the dialogs use.
  const call = (url, body) =>
    page.evaluate(
      async ([url, body]) => {
        const token = localStorage.getItem("claude-cli-studio-token");
        const response = await fetch(url, {
          method: body ? "POST" : "GET",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: body ? JSON.stringify(body) : undefined,
        });
        return { status: response.status, body: await response.json() };
      },
      [url, body],
    );
  await call("/api/scans", { path: temp });
  const added = await call("/api/projects", { name: "Demo Project", path: project });
  check("project added", added.status === 201, JSON.stringify(added.body));
  await page.reload();
  await page.waitForSelector("#statusDot.connected", { timeout: 30000 });
  const projectId = await page.evaluate(async () => {
    const token = localStorage.getItem("claude-cli-studio-token");
    const response = await fetch("/api/bootstrap", { headers: { Authorization: `Bearer ${token}` } });
    const body = await response.json();
    return body.projects.find((item) => item.name === "Demo Project")?.id;
  });
  await page.click(`[data-new-project="${projectId}"]`);

  // Worktree switch appears for a new task in a git project.
  await page.waitForSelector("#worktreeToggle:not(.hidden)", { timeout: 15000 });
  check("worktree switch offered for a git project", true);

  // Terminal: a real shell, in the project folder.
  await page.click("#terminalToggle");
  await page.waitForSelector(".xterm-rows", { timeout: 20000 });
  await page.waitForTimeout(2500);
  await page.locator(".terminal-instance:not(.hidden) .xterm-helper-textarea").focus();
  // The marker only exists if the shell actually evaluated the expression;
  // the typed command line itself never contains it.
  const command =
    process.platform === "win32"
      ? 'echo ("WB_TERM_" + (6*7) + "_OK"); (Get-Location).Path\r'
      : 'echo "WB_TERM_$((6*7))_OK"; pwd\r';
  await page.keyboard.type(command);
  await page.waitForTimeout(2500);
  const termText = await page.locator(".terminal-instance:not(.hidden) .xterm-rows").innerText();
  check("terminal runs a shell", termText.includes("WB_TERM_42_OK"));
  check(
    "terminal starts in the project folder",
    termText.toLowerCase().replace(/\\/g, "/").includes(path.basename(project).toLowerCase()),
  );
  await page.click("#terminalToggle");

  // Worktree setup, from the project's own card: preview, then save a command.
  if ((await page.getAttribute("#inspectorToggle", "aria-pressed")) !== "true") {
    await page.click("#inspectorToggle");
  }
  await page.waitForSelector(".setup-box", { timeout: 15000 });
  await page.click(".setup-box summary");
  await page.waitForSelector(".setup-body input", { timeout: 20000 });
  const preview = (await page.locator(".setup-body").innerText()).replace(/\s+/g, " ");
  check(
    "Worktree setup previews what a new worktree gets",
    preview.includes("Copied: .env") && preview.includes("Linked, not copied: node_modules"),
    preview.slice(0, 160),
  );
  if (screens) await page.screenshot({ path: path.join(screens, "setup-preview.png") });
  const composerFits = await page.evaluate(() => {
    const row = document.querySelector(".composer-controls");
    const last = [...row.children].filter((node) => node.offsetParent).pop();
    const rowBox = row.getBoundingClientRect();
    const lastBox = last.getBoundingClientRect();
    return row.scrollWidth <= row.clientWidth + 1 && lastBox.right <= rowBox.right + 1;
  });
  check("composer controls all fit with the side panel open", composerFits);
  await page.fill(
    ".setup-body input",
    `node -e "require('fs').writeFileSync('setup-ran.txt', process.cwd())"`,
  );
  await page.click(".setup-body button");
  await page.waitForTimeout(1000);
  const savedCommand = await page.evaluate(async (id) => {
    const token = localStorage.getItem("claude-cli-studio-token");
    const response = await fetch(`/api/worktree-setup?projectId=${encodeURIComponent(id)}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    return (await response.json()).command;
  }, projectId);
  check("setup command is saved for the project", /setup-ran\.txt/.test(savedCommand || ""), savedCommand);

  // A real task in its own worktree.
  await page.click("#worktreeToggle");
  await page.selectOption("#modeSelect", "bypassPermissions");
  await page.fill(
    "#messageInput",
    "Create a file named hello.txt in the current directory containing exactly the line: hi from workbench. Do nothing else and do not run any shell commands.",
  );
  await page.click("#sendButton");
  await page.waitForSelector(".task-row.status-working", { timeout: 30000 });
  check("task shows as Working in the task list", true);
  const sessionId = await page.evaluate(
    () => document.querySelector(".task-row")?.dataset.sessionId,
  );
  await page.waitForFunction(
    () => !document.querySelector(".task-row.status-working"),
    null,
    { timeout: 240000 },
  );
  const worktreePath = path.join(project, ".claude", "worktrees", `task-${sessionId.slice(0, 8)}`);
  const listed = await page
    .waitForSelector(
      `[data-project-id="${projectId}"] .session-item[data-session-id="${sessionId}"]`,
      { timeout: 20000 },
    )
    .then(() => true, () => false);
  check("worktree task is listed under its project in the sidebar", listed);
  check("file created inside the worktree", existsSync(path.join(worktreePath, "hello.txt")));
  check("project folder untouched while the task works", !existsSync(path.join(project, "hello.txt")));
  let linkOk = false;
  try {
    linkOk =
      lstatSync(path.join(worktreePath, "node_modules")).isSymbolicLink() &&
      readFileSync(path.join(worktreePath, "node_modules", "demo-pkg", "index.js"), "utf8").includes("42");
  } catch {
    linkOk = false;
  }
  const ranIn = existsSync(path.join(worktreePath, "setup-ran.txt"))
    ? readFileSync(path.join(worktreePath, "setup-ran.txt"), "utf8")
    : "";
  check(
    "setup command ran inside the new worktree",
    path.resolve(ranIn).toLowerCase() === path.resolve(worktreePath).toLowerCase(),
    ranIn,
  );
  check(
    "worktree got the ignored .env copied and node_modules linked",
    existsSync(path.join(worktreePath, ".env")) &&
      readFileSync(path.join(worktreePath, ".env"), "utf8") === "DEMO_KEY=e2e\n" &&
      linkOk,
  );
  check(
    "branch pill shows the task branch",
    (await page.textContent("#taskBranch")).trim() === `claude/task-${sessionId.slice(0, 8)}`,
  );

  // Review pane.
  if ((await page.getAttribute("#inspectorToggle", "aria-pressed")) !== "true") {
    await page.click("#inspectorToggle");
  }
  await page.click("#inspectorRefresh");
  await page.waitForSelector(".change-item", { timeout: 20000 });
  const changeText = await page.locator(".change-item").first().innerText();
  const setupLine = (await page.locator(".setup-line").innerText().catch(() => "")).trim();
  check(
    "Changes panel says what setup carried over",
    setupLine === "Set up: copied 1 ignored file; linked node_modules",
    setupLine,
  );
  const commandLine = (await page.locator(".setup-output summary").innerText().catch(() => "")).trim();
  check("Changes panel reports the setup command finished", commandLine.startsWith("Setup command finished"), commandLine);
  if (screens) await page.screenshot({ path: path.join(screens, "setup-result.png") });
  check("Changes pane lists hello.txt as added", /A\s*hello\.txt/.test(changeText), changeText.replace(/\s+/g, " "));
  await page.click(".change-item .change-header");
  await page.waitForSelector(".diff-line.add", { timeout: 5000 });
  check(
    "diff shows the added line",
    (await page.locator(".diff-line.add").first().innerText()).includes("hi from workbench"),
  );
  if (screens) await page.screenshot({ path: path.join(screens, "review.png") });

  // Files tab.
  await page.click('[data-inspector-tab="files"]');
  await page.waitForSelector(".file-row", { timeout: 10000 });
  await page.click('.file-row.file:has-text("hello.txt")');
  await page.waitForFunction(
    () => document.querySelector("#filePreviewBody")?.textContent.includes("hi from workbench"),
    null,
    { timeout: 10000 },
  );
  check("file tree previews the task's file", true);
  await page.click('[data-inspector-tab="changes"]');

  // Commit, merge, remove.
  await page.fill("#commitMessage", "Add hello.txt");
  await page.click("#commitButton");
  await page.waitForFunction(
    () => /1 commit ahead/.test(document.querySelector("#workspaceCard")?.textContent || ""),
    null,
    { timeout: 20000 },
  );
  check("commit lands on the task branch", true);
  // Answer Merge/Remove inside the page. A real confirm() is a native
  // window that Windows draws even when the app is hidden, and one reached
  // the desktop during a run. The listener stays as a backup.
  await page.evaluate(() => {
    window.confirm = () => true;
  });
  page.on("dialog", (dialog) => dialog.accept());
  await page.click("#mergeButton");
  await page.waitForTimeout(3000);
  check(
    "merge brings the file into the project folder",
    existsSync(path.join(project, "hello.txt")) &&
      readFileSync(path.join(project, "hello.txt"), "utf8").includes("hi from workbench"),
  );
  await page.click("#removeWorktreeButton");
  await page.waitForTimeout(4000);
  const toasts = await page.locator("#toastRegion").innerText();
  if (toasts.trim()) console.log(`toasts: ${toasts.replace(/\s+/g, " ")}`);
  check("remove deletes the worktree folder", !existsSync(worktreePath));
  check(
    "removing the worktree leaves the real node_modules and .env alone",
    existsSync(path.join(project, "node_modules", "demo-pkg", "index.js")) &&
      existsSync(path.join(project, ".env")),
  );
  check(
    "remove deletes the task branch",
    git("branch", "--list", `claude/task-${sessionId.slice(0, 8)}`).trim() === "",
  );
  if (screens) await page.screenshot({ path: path.join(screens, "after.png") });

  // Two tasks at once, both in the plain project folder (no worktree).
  for (const word of ["ALPHA", "BRAVO"]) {
    await page.click(`[data-new-project="${projectId}"]`);
    await page.waitForSelector("#messageInput:not([disabled])");
    await page.fill(
      "#messageInput",
      `Use the Bash tool to run exactly this command: sleep 20. Then reply with the single word ${word}.`,
    );
    await page.click("#sendButton");
    await page.waitForFunction(
      (count) => document.querySelectorAll(".task-row.status-working").length >= count,
      word === "ALPHA" ? 1 : 2,
      { timeout: 30000 },
    ).catch(() => {});
  }
  const working = await page.locator(".task-row.status-working").count();
  check("two tasks run at the same time in the task list", working === 2, `${working} working`);
  await page.waitForFunction(
    () => !document.querySelector(".task-row.status-working"),
    null,
    { timeout: 240000 },
  );
  const doneRows = await page.locator(".task-row.status-done").count();
  check("the one not being viewed is marked Done", doneRows >= 1, `${doneRows} done`);
  if (screens) await page.screenshot({ path: path.join(screens, "parallel.png") });

  // ---- The OS-drawn parts: tray menu, close-to-tray, native quit dialog.
  // Playwright cannot click those, so these go through the shell's test hooks
  // (electron/main.cjs, hidden test mode only) which call the same menu items
  // and replace the native dialog with a recorder that answers for us.
  const hooks = (fn, arg) => app.evaluate(fn, arg);

  // ---- A reload must close the shells the old page opened.
  const terminalShellPid = async () => {
    // One terminal per folder: open the panel if it is closed, then use the
    // terminal that is showing.
    if (await page.locator("#terminalPanel.hidden").count()) await page.click("#terminalToggle");
    await page.waitForSelector(".terminal-instance:visible", { timeout: 20000 });
    await page.waitForTimeout(3000);
    await page.click(".terminal-instance:visible");
    await page.keyboard.type("echo WBPID-$PID-END");
    await page.keyboard.press("Enter");
    for (let i = 0; i < 40; i += 1) {
      await page.waitForTimeout(500);
      const text = await page.locator(".terminal-instance:visible").innerText().catch(() => "");
      const match = text.match(/WBPID-([0-9]+)-END/);
      if (match) return Number(match[1]);
    }
    return null;
  };
  const isAlive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const firstShell = await terminalShellPid();
  await page.reload();
  await page.waitForSelector("#statusDot.connected", { timeout: 30000 });
  const secondShell = await terminalShellPid();
  await page.waitForTimeout(1500);
  check(
    "reloading the page closes the old page's terminal shell",
    firstShell && secondShell && !isAlive(firstShell) && isAlive(secondShell),
    JSON.stringify({ old: firstShell && isAlive(firstShell), current: secondShell && isAlive(secondShell) }),
  );
  if (!(await page.locator("#terminalPanel.hidden").count())) await page.click("#terminalToggle");
  const sectionStart = new Date();

  await page.click(`[data-new-project="${projectId}"]`);
  await page.waitForSelector("#messageInput:not([disabled])");
  await page.fill(
    "#messageInput",
    "Use the Bash tool to run exactly this command: sleep 40. Then reply with the single word DONE.",
  );
  await page.click("#sendButton");
  await page.waitForSelector(".task-row.status-working", { timeout: 30000 });

  const status = await hooks(() => global.workbenchTestHooks.pollStatus());
  const trayItems = await hooks(() => global.workbenchTestHooks.trayItems());
  const statusItem = trayItems.find((item) => item.enabled === false && item.label);
  check(
    "tray menu shows the running task",
    status.running === 1 && /1 working/.test(statusItem?.label || ""),
    statusItem?.label,
  );

  // Make the window "shown" without putting anything on screen, then close it.
  await hooks(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    win.setOpacity(0);
    win.showInactive();
  });
  const shown = await hooks(() => global.workbenchTestHooks.windowState());
  await hooks(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  await page.waitForTimeout(1500);
  const afterClose = await hooks(() => global.workbenchTestHooks.windowState());
  const stillWorking = await hooks(() => global.workbenchTestHooks.pollStatus());
  check(
    "closing the window hides it and the task keeps running",
    shown.visible && afterClose.exists && !afterClose.visible && stillWorking.running === 1,
    JSON.stringify({ shown, afterClose, running: stillWorking.running }),
  );

  // ---- A crashed page comes back on its own, and the task is unaffected.
  // Playwright's page handle dies with the crash, so this talks to the page
  // through the main process from here on.
  await hooks(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].webContents.forcefullyCrashRenderer(),
  );
  let recovered = false;
  for (let i = 0; i < 40 && !recovered; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    recovered = await hooks(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]
        .webContents.executeJavaScript("Boolean(document.querySelector('#statusDot.connected'))")
        .catch(() => false),
    );
  }
  const afterCrash = await hooks(() => global.workbenchTestHooks.pollStatus());
  check(
    "a crashed page reloads itself and the task keeps running",
    recovered && afterCrash.running === 1,
    JSON.stringify({ recovered, running: afterCrash.running }),
  );
  page = null;

  // Quit from the tray while working: the native dialog must ask. Cancel first.
  const serverPid = await hooks(() => global.workbenchTestHooks.serverPid());
  await hooks(({ dialog }, answer) => {
    global.dialogsSeen = [];
    dialog.showMessageBox = async (...args) => {
      global.dialogsSeen.push(args.find((value) => value && value.buttons));
      return { response: answer };
    };
  }, 1);
  await hooks(() => global.workbenchTestHooks.clickTrayItem("Quit"));
  await new Promise((resolve) => setTimeout(resolve, 2500));
  const asked = await hooks(() => global.dialogsSeen);
  const aliveAfterCancel = await hooks(() => global.workbenchTestHooks.pollStatus());
  check(
    "tray Quit while working asks first, and Cancel keeps everything running",
    asked.length === 1 &&
      /working/.test(asked[0]?.detail || "") &&
      aliveAfterCancel.running === 1 &&
      (await hooks(() => global.workbenchTestHooks.serverPid())) === serverPid,
    asked[0]?.detail?.split("\n")[0],
  );

  // Now confirm: the app exits, the server goes with it, nothing is orphaned.
  await hooks(({ dialog }) => {
    dialog.showMessageBox = async (...args) => {
      global.dialogsSeen.push(args.find((value) => value && value.buttons));
      return { response: 0 };
    };
  });
  const exited = new Promise((resolve) => app.once("close", () => resolve(true)));
  await hooks(() => global.workbenchTestHooks.clickTrayItem("Quit")).catch(() => {});
  const didExit = await within(exited, 30000);
  let serverGone = true;
  try {
    process.kill(serverPid, 0);
    serverGone = false;
  } catch {
    serverGone = true;
  }
  check("confirming Quit exits the app and stops the server", didExit === true && serverGone);
  if (process.platform === "win32") {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    // Anything node/claude/cmd started since this section began and still
    // alive is an orphan of the quit (the CLI or the MCP servers it spawned).
    const since = sectionStart.toISOString();
    const leftovers = execFileSync(
      "powershell",
      [
        "-NoProfile",
        "-Command",
        `(Get-CimInstance Win32_Process | Where-Object { $_.CreationDate -gt [datetime]'${since}' -and $_.Name -match '^(node|claude|cmd|electron)\\.exe$' -and $_.ProcessId -ne ${process.pid} }).Count`,
      ],
      { encoding: "utf8" },
    ).trim();
    check("quitting mid-task leaves no processes behind", leftovers === "0", `${leftovers} left`);
  }
  app = null;
} catch (error) {
  check("run completed", false, error.message.split("\n")[0]);
} finally {
  // Quit through the shell's own path so it stops the server and the
  // terminals; killing Electron outright would orphan the server process.
  // Every step is bounded: a cleanup that waits forever hides the result.
  if (app) {
    const closed = new Promise((resolve) => app.once("close", resolve));
    await within(page?.evaluate(() => window.desktop.quit()).catch(() => {}), 15000);
    await within(closed, 15000);
    await within(app.close().catch(() => {}), 10000);
  }
  try {
    rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  } catch {
    console.log(`(could not delete ${temp})`);
  }
  // Claude Code keeps a transcript folder per working directory. These are
  // this run's, named after its unique temp folder; leaving them would put
  // test chats in the user's session list.
  const transcripts = path.join(os.homedir(), ".claude", "projects");
  const marker = path.basename(temp).replace(/[^A-Za-z0-9]/g, "-");
  for (const name of (await import("node:fs")).readdirSync(transcripts)) {
    if (name.includes(marker)) {
      rmSync(path.join(transcripts, name), { recursive: true, force: true });
    }
  }
}

const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
