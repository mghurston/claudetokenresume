import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { createTwoFilesPatch } from "diff";
import { removeLinks } from "./worktree-setup.mjs";

/**
 * Git, when a folder happens to be a repository. Nothing here is required:
 * a task can run in any plain folder, and every caller treats "not a repo" as
 * an ordinary answer rather than an error.
 *
 * A worktree is opt-in per task. It gives the task its own checkout on its own
 * branch, under `<repo>/.claude/worktrees/<name>` (the same place Claude Code's
 * own `--worktree` uses), so parallel tasks cannot trip over each other.
 */

const execFileAsync = promisify(execFile);
const MAX_DIFF_BYTES = 400 * 1024;

export async function git(cwd, args, { allowFailure = false } = {}) {
  try {
    const { stdout } = await execFileAsync("git", args, {
      cwd,
      windowsHide: true,
      maxBuffer: 32 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
    });
    return stdout;
  } catch (error) {
    if (allowFailure) {
      return null;
    }
    const detail = String(error.stderr || error.stdout || error.message).trim();
    const wrapped = new Error(detail || `git ${args[0]} failed.`);
    wrapped.git = true;
    throw wrapped;
  }
}

/** Is this folder inside a repository, and on what branch. Never throws. */
export async function gitInfo(directory) {
  if (!directory || !existsSync(directory)) {
    return { isRepo: false };
  }
  const top = await git(directory, ["rev-parse", "--show-toplevel"], { allowFailure: true });
  if (!top) {
    return { isRepo: false };
  }
  const branch = (
    (await git(directory, ["rev-parse", "--abbrev-ref", "HEAD"], { allowFailure: true })) || ""
  ).trim();
  const hasCommits = Boolean(
    await git(directory, ["rev-parse", "--verify", "HEAD"], { allowFailure: true }),
  );
  return {
    isRepo: true,
    root: path.resolve(top.trim()),
    branch: branch && branch !== "HEAD" ? branch : null,
    hasCommits,
  };
}

export function worktreeName(sessionId) {
  return `task-${String(sessionId).slice(0, 8).toLowerCase()}`;
}

/** Keeps `.claude/worktrees/` out of `git status` without touching .gitignore. */
async function excludeWorktreeFolder(repoRoot) {
  const commonDir = (await git(repoRoot, ["rev-parse", "--git-common-dir"])).trim();
  const exclude = path.resolve(repoRoot, commonDir, "info", "exclude");
  await mkdir(path.dirname(exclude), { recursive: true });
  const existing = existsSync(exclude) ? await readFile(exclude, "utf8") : "";
  if (!existing.split(/\r?\n/).includes(".claude/worktrees/")) {
    const prefix = existing && !existing.endsWith("\n") ? "\n" : "";
    await appendFile(exclude, `${prefix}.claude/worktrees/\n`);
  }
}

/**
 * Creates the task's worktree on a new branch off whatever the main folder is
 * on now. Returns what is needed to merge or remove it later.
 */
export async function createWorktree(directory, sessionId) {
  const info = await gitInfo(directory);
  if (!info.isRepo) {
    throw new Error("That folder is not a git repository, so it cannot have a worktree.");
  }
  if (!info.hasCommits) {
    throw new Error("That repository has no commits yet. Make a first commit, then try again.");
  }
  const name = worktreeName(sessionId);
  const branch = `claude/${name}`;
  const worktreePath = path.join(info.root, ".claude", "worktrees", name);
  const base = info.branch || (await git(info.root, ["rev-parse", "HEAD"])).trim();
  await excludeWorktreeFolder(info.root);
  await git(info.root, ["worktree", "add", "-b", branch, worktreePath, base]);
  return {
    path: worktreePath,
    branch,
    base,
    repoRoot: info.root,
    createdAt: new Date().toISOString(),
  };
}

/** Uncommitted file count and commits ahead of base, for the task header. */
export async function worktreeStatus(worktree) {
  if (!existsSync(worktree.path)) {
    return { exists: false, dirty: 0, ahead: 0 };
  }
  const porcelain = (await git(worktree.path, ["status", "--porcelain"], { allowFailure: true })) || "";
  const ahead = await git(
    worktree.path,
    ["rev-list", "--count", `${worktree.base}..HEAD`],
    { allowFailure: true },
  );
  return {
    exists: true,
    dirty: porcelain.split("\n").filter(Boolean).length,
    ahead: Number.parseInt(ahead || "0", 10) || 0,
  };
}

/**
 * Commits in `directory`. With `paths`, stages exactly those (a task sharing a
 * folder must not sweep up another task's work); without, stages everything,
 * which is right for a worktree that only this task uses.
 */
export async function commit(directory, message, { paths = null } = {}) {
  const text = String(message || "").trim();
  if (!text) {
    throw new Error("Write a commit message first.");
  }
  if (paths) {
    const inside = [];
    for (const filePath of paths) {
      const relative = path.relative(directory, filePath);
      if (!relative.startsWith("..") && !path.isAbsolute(relative)) {
        inside.push(relative);
      }
    }
    if (!inside.length) {
      throw new Error("This task has no file changes in that folder to commit.");
    }
    await git(directory, ["add", "-A", "--", ...inside]);
  } else {
    await git(directory, ["add", "-A"]);
  }
  const staged = await git(directory, ["diff", "--cached", "--name-only"]);
  if (!staged.trim()) {
    throw new Error("Nothing to commit: the changes are already committed or were put back.");
  }
  await git(directory, ["commit", "-m", text]);
  return (await git(directory, ["rev-parse", "--short", "HEAD"])).trim();
}

/**
 * Merges the task branch into its base, in the main folder. Refuses rather than
 * guessing: uncommitted work in the worktree, or the main folder sitting on a
 * different branch, both stop it with a plain explanation. A conflicted merge
 * is aborted so the main folder is left exactly as it was.
 */
export async function mergeWorktree(worktree) {
  const status = await worktreeStatus(worktree);
  if (!status.exists) {
    throw new Error("The worktree folder is gone.");
  }
  if (status.dirty) {
    throw new Error(
      `The worktree has ${status.dirty} uncommitted change${status.dirty === 1 ? "" : "s"}. Commit them first.`,
    );
  }
  if (!status.ahead) {
    throw new Error("The task branch has no commits to merge yet.");
  }
  const main = await gitInfo(worktree.repoRoot);
  if (main.branch !== worktree.base) {
    throw new Error(
      `The main folder is on ${main.branch || "a detached commit"}, not ${worktree.base}. Switch it back to ${worktree.base} first.`,
    );
  }
  try {
    await git(worktree.repoRoot, ["merge", "--no-ff", "--no-edit", worktree.branch]);
  } catch (error) {
    await git(worktree.repoRoot, ["merge", "--abort"], { allowFailure: true });
    throw new Error(`The merge stopped and was undone, so nothing changed: ${error.message}`);
  }
  return { merged: status.ahead };
}

export async function removeWorktree(worktree, { force = false, deleteBranch = true } = {}) {
  if (existsSync(worktree.path)) {
    // Links first: git leaves a junction behind, and a delete must never
    // reach through one into the main folder's packages or toolchain.
    const problems = await removeLinks(worktree.path, worktree.setup?.linked || []);
    if (problems.length) {
      throw new Error(`Did not remove the worktree: ${problems.join("; ")}`);
    }
    // Windows will not delete a folder another process is still sitting in,
    // and a CLI that was just told to stop can take a moment to go. A failed
    // attempt may have deleted part of the checkout, so retries use --force:
    // removal was already decided, and what is left now looks "modified".
    let attempt = 0;
    for (;;) {
      try {
        await git(worktree.repoRoot, [
          "worktree",
          "remove",
          ...(force || attempt > 0 ? ["--force"] : []),
          worktree.path,
        ]);
        break;
      } catch (error) {
        const busy = /permission denied|resource busy|being used|directory not empty/i.test(error.message);
        if (!busy || attempt >= 6) throw error;
        attempt += 1;
        await new Promise((resolve) => setTimeout(resolve, 700 * attempt));
      }
    }
  } else {
    await git(worktree.repoRoot, ["worktree", "prune"], { allowFailure: true });
  }
  if (deleteBranch) {
    await git(worktree.repoRoot, ["branch", force ? "-D" : "-d", worktree.branch], {
      allowFailure: !force,
    });
  }
}

/**
 * Every uncommitted change in a repository folder, for the "whole folder" view
 * of the review pane. Includes untracked files, diffed against nothing.
 */
export async function uncommittedChanges(directory) {
  const info = await gitInfo(directory);
  if (!info.isRepo) {
    return null;
  }
  const raw = (await git(directory, ["status", "--porcelain=v1", "-z", "--untracked-files=all"])) || "";
  const parts = raw.split("\0").filter(Boolean);
  const changes = [];
  let budget = MAX_DIFF_BYTES;
  for (let index = 0; index < parts.length; index += 1) {
    const entry = parts[index];
    const code = entry.slice(0, 2);
    const relative = entry.slice(3);
    if (code[0] === "R" || code[0] === "C") {
      index += 1;
    }
    const absolute = path.join(info.root, relative);
    const status = code === "??" || code.includes("A") ? "added" : code.includes("D") ? "deleted" : "modified";
    let diff = "";
    if (budget > 0) {
      if (code === "??") {
        const text = await readFile(absolute).catch(() => null);
        if (text && !text.subarray(0, 8000).includes(0)) {
          diff = createTwoFilesPatch(relative, relative, "", text.toString("utf8"), "", "");
        }
      } else if (info.hasCommits) {
        diff = (await git(info.root, ["diff", "HEAD", "--", relative], { allowFailure: true })) || "";
      }
      if (diff.length > budget) {
        diff = `${diff.slice(0, budget)}\n… diff truncated …\n`;
      }
      budget -= diff.length;
    }
    let additions = 0;
    let deletions = 0;
    for (const line of diff.split("\n")) {
      if (line.startsWith("+++") || line.startsWith("---")) continue;
      if (line.startsWith("+")) additions += 1;
      else if (line.startsWith("-")) deletions += 1;
    }
    changes.push({
      key: null,
      path: absolute,
      display: relative,
      status,
      binary: !diff && status !== "deleted",
      additions,
      deletions,
      diff,
      canRevert: false,
    });
  }
  return { branch: info.branch, root: info.root, changes };
}
