// End-to-end: text size, color-vision modes, and the live clock on a running
// step, in the real desktop app (hidden window) with a real Claude turn.
// Spends a few cents of tokens, which is why it lives in scripts/.
//
//   node scripts/e2e-accessibility.mjs [--screens <dir>]
//
// The clock exists because a long command used to look exactly like a frozen
// app: still dots and a grey card for a minute and a half.

import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron } from "playwright";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const temp = mkdtempSync(path.join(os.tmpdir(), "wb-a11y-"));
const dataDir = path.join(temp, "data");
const project = path.join(temp, "a11y-project");
mkdirSync(project);

const screensArg = process.argv.indexOf("--screens");
const screens = screensArg > 0 ? process.argv[screensArg + 1] : null;
if (screens) mkdirSync(screens, { recursive: true });
const snap = (name) => (screens ? page.screenshot({ path: path.join(screens, `${name}.png`) }) : null);

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}
const within = (promise, ms) =>
  Promise.race([promise, new Promise((resolve) => setTimeout(resolve, ms))]);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function launch() {
  return electron.launch({
    args: [root],
    cwd: root,
    env: {
      ...process.env,
      CLAUDE_STUDIO_DATA_DIR: dataDir,
      CLAUDE_WORKBENCH_HIDDEN: "1",
      CLAUDE_WORKBENCH_PORT: "4390",
    },
    timeout: 60000,
  });
}

async function quit(app, page) {
  const closed = new Promise((resolve) => app.once("close", resolve));
  await within(page?.evaluate(() => window.desktop.quit()).catch(() => {}), 15000);
  await within(closed, 15000);
  await within(app.close().catch(() => {}), 10000);
}

let app;
let page = null;
try {
  app = await launch();
  page = await app.firstWindow();
  page.on("pageerror", (error) => console.log(`page error: ${error.message}`));
  await page.waitForSelector("#statusDot.connected", { timeout: 60000 });
  // Real key input through the window, the way a keyboard delivers it.
  // Playwright's own keyboard goes in through the debugger, which skips the
  // shell's before-input-event, so it cannot exercise the shortcut at all.
  const press = (keyCode, code) =>
    app.evaluate(({ BrowserWindow }, [keyCode, code]) => {
      const contents = BrowserWindow.getAllWindows()[0].webContents;
      contents.sendInputEvent({ type: "keyDown", keyCode, code, modifiers: ["control"] });
      contents.sendInputEvent({ type: "keyUp", keyCode, code, modifiers: ["control"] });
    }, [keyCode, code]);
  const zoom = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.getZoomFactor());

  // ---- Text size from the keyboard -------------------------------------
  await page.click("#messageInput");
  await press("=");
  await sleep(300);
  check("Ctrl and = enlarges the text", Math.abs((await zoom()) - 1.1) < 0.01, String(await zoom()));
  await press("=");
  await press("numadd", "NumpadAdd");
  await sleep(300);
  check("repeated, and from the numpad", Math.abs((await zoom()) - 1.5) < 0.01, String(await zoom()));
  await press("-");
  await sleep(300);
  check("Ctrl and - shrinks it", Math.abs((await zoom()) - 1.25) < 0.01, String(await zoom()));
  const typed = await page.inputValue("#messageInput");
  check("the zoom keys do not type into the composer", typed === "", JSON.stringify(typed));

  // ---- The dialog ------------------------------------------------------
  await page.click("#accessibilityButton");
  await page.waitForSelector("#accessibilityDialog[open]");
  check("dialog shows the current size", (await page.textContent("#zoomValue")) === "125%", await page.textContent("#zoomValue"));
  await page.click("#zoomInButton");
  await sleep(300);
  check("A+ in the dialog enlarges it", Math.abs((await zoom()) - 1.5) < 0.01 && (await page.textContent("#zoomValue")) === "150%");

  const success = () =>
    page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--success").trim());
  const standardSuccess = await success();
  await page.check('input[name="vision"][value="red-green"]');
  const redGreen = await success();
  check("Red-green safe swaps green for blue", redGreen !== standardSuccess && /^#(0063a6|56b4e9)$/i.test(redGreen), `${standardSuccess} -> ${redGreen}`);
  await page.check('input[name="vision"][value="high-contrast"]');
  check("High contrast applies", (await page.evaluate(() => document.documentElement.dataset.vision)) === "high-contrast");
  await page.check('input[name="vision"][value="blue-yellow"]');
  await page.click('#accessibilityDialog button[type="submit"]');

  // ---- Both settings survive a restart ---------------------------------
  await quit(app, page);
  app = null;
  const savedZoom = JSON.parse(readFileSync(path.join(dataDir, "window.json"), "utf8")).zoom;
  check("text size is saved", Math.abs(savedZoom - 1.5) < 0.01, String(savedZoom));
  app = await launch();
  page = await app.firstWindow();
  page.on("pageerror", (error) => console.log(`page error: ${error.message}`));
  await page.waitForSelector("#statusDot.connected", { timeout: 60000 });
  await sleep(500);
  check("text size is restored after a restart", Math.abs((await zoom()) - 1.5) < 0.01, String(await zoom()));
  check(
    "color mode is restored after a restart",
    (await page.evaluate(() => document.documentElement.dataset.vision)) === "blue-yellow",
  );
  await page.click("#messageInput");
  await press("0");
  await sleep(300);
  check("Ctrl and 0 resets the size", Math.abs((await zoom()) - 1) < 0.01, String(await zoom()));

  // ---- A long step shows a live clock ----------------------------------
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
  const added = await call("/api/projects", { name: "A11y Project", path: project });
  check("project added", added.status === 201, JSON.stringify(added.body));
  await page.reload();
  await page.waitForSelector("#statusDot.connected", { timeout: 30000 });
  const projectId = (await call("/api/bootstrap")).body.projects.find((item) => item.name === "A11y Project")?.id;
  await page.click(`[data-new-project="${projectId}"]`);
  await page.selectOption("#modeSelect", "bypassPermissions");
  await page.fill(
    "#messageInput",
    "Run exactly this one PowerShell command and nothing else: Start-Sleep -Seconds 12. Then reply with the single word done.",
  );
  await page.click("#sendButton");
  await page.waitForSelector(".activity-card.running", { timeout: 120000 });
  await sleep(2500);
  const first = await page.textContent(".activity-card.running .activity-status");
  await sleep(2200);
  const second = await page.textContent(".activity-card.running .activity-status").catch(() => "");
  check(
    "a running step shows a clock that moves",
    /^Running \d+s$/.test(first) && /^Running \d+s$/.test(second) && first !== second,
    `${first} -> ${second}`,
  );
  const dotsUnderStep = await page.evaluate(() => {
    const card = document.querySelector(".activity-card.running");
    return Boolean(card?.closest(".message")?.querySelector(".message-content > .typing-indicator"));
  });
  check("no stale typing dots sit above a running step", !dotsUnderStep);
  await page.waitForSelector(".activity-card.running .activity-note:not([hidden])", { timeout: 10000 });
  const sleepNote = await page.textContent(".activity-card.running .activity-note-text");
  await snap("step-running-exact");
  check(
    "after a few seconds it says what the step is doing and when it ends",
    /Waiting 12 seconds on purpose\. Should finish at about \d{1,2}:\d{2}:\d{2}/.test(sleepNote),
    sleepNote,
  );
  await page.waitForFunction(() => !document.querySelector(".activity-card.running"), null, { timeout: 120000 });
  const finished = await page.evaluate(() => {
    const card = [...document.querySelectorAll(".activity-card")].at(-1);
    return { cls: card?.className, status: card?.querySelector(".activity-status")?.textContent };
  });
  check(
    "a finished step says how long it took",
    /complete/.test(finished.cls || "") && /^\d+s$/.test(finished.status || ""),
    JSON.stringify(finished),
  );

  // The note promises a command cannot run past its limit. Hold Claude Code
  // to that: a 45-second ping under a 10-second limit must end near 10s.
  const before = await page.locator(".activity-card").count();
  await page.fill(
    "#messageInput",
    "Run exactly this one PowerShell command with the tool's timeout parameter set to 10000: ping -n 46 127.0.0.1. Do not retry, do not run it in the background. Then reply with the single word over.",
  );
  await page.click("#sendButton");
  await page.waitForFunction((count) => document.querySelectorAll(".activity-card").length > count, before, { timeout: 120000 });
  await page.waitForSelector(".activity-card.running .activity-note:not([hidden])", { timeout: 15000 });
  const limitNote = await page.textContent(".activity-card.running .activity-note-text");
  const limitedCard = await page.evaluateHandle(() => document.querySelector(".activity-card.running"));
  await snap("step-running-limit");
  for (const factor of [1.5, 2]) {
    await app.evaluate(({ BrowserWindow }, f) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(f), factor);
    await sleep(700);
    await snap(`step-running-zoom-${factor * 100}`);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    check(`nothing spills sideways at ${factor * 100}% text`, overflow <= 1, `${overflow}px`);
  }
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1));
  check(
    "a command with no known length gives the latest it can end",
    /cannot run past \d{1,2}:\d{2}:\d{2}.*10s limit/.test(limitNote),
    limitNote,
  );
  await page.waitForFunction((card) => !card.classList.contains("running"), limitedCard, { timeout: 120000, polling: 100 });
  const limited = await page.evaluate((card) => ({
    wallSeconds: Math.round((Date.now() - Number(card.dataset.startedAt)) / 1000),
    cls: card.className,
    status: card.querySelector(".activity-status")?.textContent || "",
  }), limitedCard);
  await snap("step-finished");
  check(
    "Claude Code really stops a command at its limit",
    limited.wallSeconds >= 9 && limited.wallSeconds <= 20,
    `${limited.wallSeconds}s on the clock`,
  );
  check(
    "a command stopped at its limit says so, not a green check",
    /timed-out/.test(limited.cls) && !/complete/.test(limited.cls) && limited.status === "Stopped at its 10s limit",
    JSON.stringify(limited),
  );
} catch (error) {
  check("run completed", false, error.message.split("\n")[0]);
  const cards = await page
    ?.evaluate(() => [...document.querySelectorAll(".activity-card")].map((card) => `${card.className} | ${card.innerText.replace(/\s+/g, " ")}`))
    .catch(() => []);
  for (const card of cards || []) console.log(`  card: ${card}`);
} finally {
  if (app) await quit(app, page);
  try {
    rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  } catch {
    console.log(`(could not delete ${temp})`);
  }
  const transcripts = path.join(os.homedir(), ".claude", "projects");
  const marker = path.basename(temp).replace(/[^A-Za-z0-9]/g, "-");
  for (const name of readdirSync(transcripts)) {
    if (name.includes(marker)) rmSync(path.join(transcripts, name), { recursive: true, force: true });
  }
}

const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
