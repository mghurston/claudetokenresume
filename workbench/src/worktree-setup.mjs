import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, copyFile, lstat, mkdir, readFile, rmdir, stat, symlink, unlink } from "node:fs/promises";
import path from "node:path";
import { git } from "./git-workspace.mjs";

/**
 * A new worktree is a fresh checkout: everything git ignores is missing from
 * it, which is exactly what a project needs to run (`.env`, keystore and
 * local.properties files, installed packages, a project-local JDK or SDK).
 * Tasks then fail in confusing ways. This fills the gap in two ways:
 *
 * - **Copy** small ignored files. With a `.worktreeinclude` file at the repo
 *   root (Claude Code's own convention, `.gitignore` syntax), exactly the
 *   ignored files it matches; without one, every ignored file up to 1 MB
 *   that is not a document or media file.
 * - **Link** big dependency and toolchain folders instead of copying them
 *   (gigabytes, in some projects). A junction on Windows, a symlink elsewhere.
 *   The worktree shares the main folder's copy, so installing a package from
 *   a worktree installs it for the main folder too.
 *
 * Links must be removed before the worktree is deleted: `git worktree remove`
 * leaves a junction behind, and nothing here may ever delete through a link.
 */

export const LINK_DIRECTORIES = new Set([
  "node_modules",
  ".venv",
  "venv",
  "jdk",
  "android-sdk",
  "gradle-dist",
  ".gradle-home",
  ".avd",
]);

export const MAX_COPY_BYTES = 1024 * 1024;
export const INCLUDE_FILE = ".worktreeinclude";
const SETUP_TIMEOUT_MS = 10 * 60 * 1000;
const OUTPUT_TAIL_BYTES = 4000;
// Documents and media are never what a worktree needs to run, and some are
// private (a pay stub, say). A .worktreeinclude can still list them.
const NOT_CODE = /\.(pdf|docx?|xlsx?|pptx?|odt|rtf|png|jpe?g|gif|webp|bmp|ico|heic|tiff?|mp3|wav|ogg|flac|m4a|mp4|mov|avi|mkv|zip|7z|rar|tar|gz)$/i;
const JUNK = /(^|\/)(\.DS_Store|Thumbs\.db|desktop\.ini)$|\.log$/i;

function isOwnClaudeData(relative) {
  return relative === ".claude" || relative.startsWith(".claude/");
}

function splitNul(output) {
  return String(output || "").split("\0").filter(Boolean);
}

function underLinked(relative, links) {
  return links.some((link) => relative === link || relative.startsWith(`${link}/`));
}

/** Ignored entries from git: files, and whole ignored folders (trailing `/`). */
async function ignoredEntries(repoRoot) {
  const output = await git(repoRoot, ["status", "--ignored", "--porcelain=v1", "-z"]);
  return splitNul(output)
    .filter((entry) => entry.startsWith("!! "))
    .map((entry) => entry.slice(3))
    .filter((relative) => !isOwnClaudeData(relative));
}

/**
 * What a new worktree of `repoRoot` would get. Never throws for an ordinary
 * repo; `copy` and `link` are repo-relative with forward slashes.
 */
export async function planSetup(repoRoot) {
  const entries = await ignoredEntries(repoRoot);
  const link = entries
    .filter((entry) => entry.endsWith("/"))
    .map((entry) => entry.slice(0, -1))
    .filter((relative) => LINK_DIRECTORIES.has(path.posix.basename(relative)));

  const includePath = path.join(repoRoot, INCLUDE_FILE);
  const useInclude = existsSync(includePath);
  let candidates;
  if (useInclude) {
    // Git does the pattern matching, so the syntax is exactly .gitignore's.
    const matched = splitNul(
      await git(repoRoot, ["ls-files", "--others", "--ignored", "-z", `--exclude-from=${includePath}`]),
    );
    // Claude Code copies a match only if git also ignores it. Every match is
    // untracked already, so dropping the untracked-but-not-ignored ones (new
    // work, usually a short list) leaves exactly the ignored ones.
    const notIgnored = new Set(
      splitNul(await git(repoRoot, ["ls-files", "--others", "--exclude-standard", "-z"])),
    );
    candidates = matched.filter((relative) => !notIgnored.has(relative));
  } else {
    candidates = entries.filter((entry) => !entry.endsWith("/"));
  }

  const copy = [];
  const skipped = [];
  for (const relative of candidates) {
    if (isOwnClaudeData(relative) || underLinked(relative, link) || JUNK.test(relative)) continue;
    let info;
    try {
      info = await stat(path.join(repoRoot, relative));
    } catch {
      continue;
    }
    if (!info.isFile()) continue;
    // A .worktreeinclude is an explicit list, so its size is the user's call.
    if (!useInclude && NOT_CODE.test(relative)) {
      skipped.push({ path: relative, reason: "document or media file" });
      continue;
    }
    if (!useInclude && info.size > MAX_COPY_BYTES) {
      skipped.push({ path: relative, reason: "larger than 1 MB" });
      continue;
    }
    copy.push(relative);
  }
  return { source: useInclude ? "worktreeinclude" : "default", copy, link, skipped };
}

/** Makes ignore rules hold for links too: git sees a symlink as a file, not a folder. */
async function excludeLinks(repoRoot, links) {
  if (!links.length) return;
  const commonDir = (await git(repoRoot, ["rev-parse", "--git-common-dir"])).trim();
  const exclude = path.resolve(repoRoot, commonDir, "info", "exclude");
  await mkdir(path.dirname(exclude), { recursive: true });
  const existing = existsSync(exclude) ? await readFile(exclude, "utf8") : "";
  const lines = new Set(existing.split(/\r?\n/));
  const missing = links.map((link) => `/${link}`).filter((line) => !lines.has(line));
  if (!missing.length) return;
  const prefix = existing && !existing.endsWith("\n") ? "\n" : "";
  await appendFile(exclude, `${prefix}${missing.join("\n")}\n`);
}

/** Copies and links into a freshly created worktree. Never throws per item. */
export async function applySetup(repoRoot, worktreePath, plan) {
  const copied = [];
  const linked = [];
  const errors = [];
  for (const relative of plan.copy) {
    const target = path.join(worktreePath, relative);
    try {
      if (existsSync(target)) continue;
      await mkdir(path.dirname(target), { recursive: true });
      await copyFile(path.join(repoRoot, relative), target);
      copied.push(relative);
    } catch (error) {
      errors.push(`${relative}: ${error.message}`);
    }
  }
  for (const relative of plan.link) {
    const target = path.join(worktreePath, relative);
    try {
      if (existsSync(target)) continue;
      await mkdir(path.dirname(target), { recursive: true });
      await symlink(path.join(repoRoot, relative), target, process.platform === "win32" ? "junction" : "dir");
      linked.push(relative);
    } catch (error) {
      errors.push(`${relative}: ${error.message}`);
    }
  }
  try {
    await excludeLinks(repoRoot, linked);
  } catch (error) {
    errors.push(`ignore rules: ${error.message}`);
  }
  return { source: plan.source, copied, linked, errors };
}

/**
 * Removes the links this module made, never what they point at. Only an
 * entry that is itself a link is touched; a real folder in its place is left
 * alone and reported.
 */
export async function removeLinks(worktreePath, links = []) {
  const problems = [];
  for (const relative of links) {
    const target = path.join(worktreePath, relative);
    let info;
    try {
      info = await lstat(target);
    } catch {
      continue;
    }
    if (!info.isSymbolicLink()) {
      problems.push(`${relative} is no longer a link, so it was left alone`);
      continue;
    }
    try {
      await unlink(target);
    } catch {
      try {
        await rmdir(target);
      } catch (error) {
        problems.push(`${relative}: ${error.message}`);
      }
    }
  }
  return problems;
}

/**
 * Stops the command and everything it started. Killing only the shell leaves
 * the real work (an install, say) running on its own, holding the folder.
 */
function killTree(child) {
  if (process.platform === "win32") {
    execFile("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true }, () => {});
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

/** Runs the project's setup command in the worktree, through the system shell. */
export function runSetupCommand(cwd, command, { timeoutMs = SETUP_TIMEOUT_MS, env = process.env } = {}) {
  return new Promise((resolve) => {
    let output = "";
    let settled = false;
    const keep = (chunk) => {
      output = (output + chunk.toString()).slice(-OUTPUT_TAIL_BYTES);
    };
    const child = spawn(command, {
      cwd,
      env,
      shell: true,
      windowsHide: true,
      // Its own process group off Windows, so the whole tree can be stopped.
      detached: process.platform !== "win32",
    });
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ command, ...result, output: output.trim() });
    };
    const timer = setTimeout(() => {
      killTree(child);
      finish({ ok: false, code: null, error: `Stopped after ${Math.round(timeoutMs / 60000)} minutes.` });
    }, timeoutMs);
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    child.on("error", (error) => finish({ ok: false, code: null, error: error.message }));
    child.on("close", (code) => finish({ ok: code === 0, code }));
  });
}
