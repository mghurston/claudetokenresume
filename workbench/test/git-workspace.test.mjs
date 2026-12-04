import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  commit,
  createWorktree,
  git,
  gitInfo,
  mergeWorktree,
  removeWorktree,
  uncommittedChanges,
  worktreeStatus,
} from "../src/git-workspace.mjs";
import { listDirectory, readPreview } from "../src/file-tree.mjs";

const SESSION = "abcdef12-2222-3333-4444-555555555555";

async function repo() {
  const root = await mkdtemp(path.join(os.tmpdir(), "wb-git-"));
  await git(root, ["init", "-q", "-b", "main"]);
  await git(root, ["config", "user.email", "test@example.invalid"]);
  await git(root, ["config", "user.name", "Workbench Test"]);
  await git(root, ["config", "core.autocrlf", "false"]);
  await writeFile(path.join(root, "README.md"), "hello\n");
  await git(root, ["add", "."]);
  await git(root, ["commit", "-q", "-m", "first"]);
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test("a plain folder is simply not a repo, never an error", async () => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "wb-plain-"));
  try {
    assert.deepEqual(await gitInfo(folder), { isRepo: false });
    assert.equal(await uncommittedChanges(folder), null);
    await assert.rejects(createWorktree(folder, SESSION), /not a git repository/);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("worktree lifecycle: create, commit, merge, remove", async () => {
  const { root, cleanup } = await repo();
  try {
    const worktree = await createWorktree(root, SESSION);
    assert.equal(worktree.branch, "claude/task-abcdef12");
    assert.equal(worktree.base, "main");
    assert.ok(existsSync(path.join(worktree.path, "README.md")));
    // Kept out of the main folder's status without touching .gitignore.
    assert.equal((await git(root, ["status", "--porcelain"])).trim(), "");
    assert.equal(existsSync(path.join(root, ".gitignore")), false);

    await writeFile(path.join(worktree.path, "feature.txt"), "new\n");
    assert.deepEqual(await worktreeStatus(worktree), { exists: true, dirty: 1, ahead: 0 });
    await assert.rejects(mergeWorktree(worktree), /uncommitted/);

    await commit(worktree.path, "Add feature");
    assert.deepEqual(await worktreeStatus(worktree), { exists: true, dirty: 0, ahead: 1 });
    // The main folder has not seen it yet: that is the point of a worktree.
    assert.equal(existsSync(path.join(root, "feature.txt")), false);

    assert.deepEqual(await mergeWorktree(worktree), { merged: 1 });
    assert.equal(await readFile(path.join(root, "feature.txt"), "utf8"), "new\n");

    await removeWorktree(worktree);
    assert.equal(existsSync(worktree.path), false);
    assert.equal((await git(root, ["branch", "--list", worktree.branch])).trim(), "");
  } finally {
    await cleanup();
  }
});

test("merge refuses when the main folder moved to another branch", async () => {
  const { root, cleanup } = await repo();
  try {
    const worktree = await createWorktree(root, SESSION);
    await writeFile(path.join(worktree.path, "x.txt"), "x\n");
    await commit(worktree.path, "x");
    await git(root, ["checkout", "-q", "-b", "elsewhere"]);
    await assert.rejects(mergeWorktree(worktree), /on elsewhere, not main/);
  } finally {
    await cleanup();
  }
});

test("a conflicting merge is undone and leaves the main folder clean", async () => {
  const { root, cleanup } = await repo();
  try {
    const worktree = await createWorktree(root, SESSION);
    await writeFile(path.join(worktree.path, "README.md"), "from task\n");
    await commit(worktree.path, "task edit");
    await writeFile(path.join(root, "README.md"), "from main\n");
    await commit(root, "main edit");
    await assert.rejects(mergeWorktree(worktree), /undone/);
    assert.equal(await readFile(path.join(root, "README.md"), "utf8"), "from main\n");
    assert.equal((await git(root, ["status", "--porcelain"])).trim(), "");
  } finally {
    await cleanup();
  }
});

test("commit with paths stages only that task's files", async () => {
  const { root, cleanup } = await repo();
  try {
    await writeFile(path.join(root, "mine.txt"), "m\n");
    await writeFile(path.join(root, "someone-elses.txt"), "s\n");
    await commit(root, "only mine", { paths: [path.join(root, "mine.txt")] });
    const status = await git(root, ["status", "--porcelain"]);
    assert.match(status, /someone-elses\.txt/);
    assert.doesNotMatch(status, /mine\.txt$/m);
  } finally {
    await cleanup();
  }
});

test("whole-folder view lists modified and untracked files with diffs", async () => {
  const { root, cleanup } = await repo();
  try {
    await writeFile(path.join(root, "README.md"), "hello\nmore\n");
    await writeFile(path.join(root, "fresh.txt"), "fresh\n");
    const { changes } = await uncommittedChanges(root);
    const byName = Object.fromEntries(changes.map((change) => [change.display, change]));
    assert.equal(byName["README.md"].status, "modified");
    assert.equal(byName["README.md"].additions, 1);
    assert.equal(byName["fresh.txt"].status, "added");
    assert.match(byName["fresh.txt"].diff, /^\+fresh$/m);
  } finally {
    await cleanup();
  }
});

test("the file tree stays inside its folder", async () => {
  const { root, cleanup } = await repo();
  try {
    await mkdir(path.join(root, "src"));
    await writeFile(path.join(root, "src", "a.js"), "console.log(1)\n");
    const top = await listDirectory(root, "");
    assert.deepEqual(top.items.map((item) => item.name), ["src", ".git", "README.md"]);
    assert.equal(top.items[1].heavy, true);
    const preview = await readPreview(root, "src/a.js");
    assert.equal(preview.content, "console.log(1)\n");
    await assert.rejects(listDirectory(root, ".."), /outside/);
    await assert.rejects(readPreview(root, "../../etc/passwd"), /outside/);
  } finally {
    await cleanup();
  }
});
