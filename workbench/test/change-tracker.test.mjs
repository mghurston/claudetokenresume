import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ChangeTracker, editedPath } from "../src/change-tracker.mjs";

const SESSION = "11111111-2222-3333-4444-555555555555";

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "wb-changes-"));
  const tracker = new ChangeTracker(path.join(root, ".data"));
  const work = path.join(root, "work");
  return { root, tracker, work, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test("editedPath only answers for file-editing tools", () => {
  assert.equal(editedPath("Bash", { command: "rm -rf x" }, "/w"), null);
  assert.equal(editedPath("Read", { file_path: "/w/a.txt" }, "/w"), null);
  assert.equal(editedPath("Write", { file_path: "a.txt" }, path.resolve("/w")), path.resolve("/w/a.txt"));
  assert.equal(
    editedPath("NotebookEdit", { notebook_path: path.resolve("/w/n.ipynb") }, "/w"),
    path.resolve("/w/n.ipynb"),
  );
});

test("a modified file diffs against its pre-task contents, not the previous edit", async () => {
  const { tracker, root, cleanup } = await fixture();
  try {
    const file = path.join(root, "a.txt");
    await writeFile(file, "one\ntwo\n");
    await tracker.recordOriginal(SESSION, file, { cwd: root });
    await writeFile(file, "one\nTWO\n");
    // A second edit in the same task must not move the baseline.
    await tracker.recordOriginal(SESSION, file, { cwd: root });
    await writeFile(file, "one\nTWO\nthree\n");

    const [change] = await tracker.list(SESSION);
    assert.equal(change.status, "modified");
    assert.equal(change.display, "a.txt");
    assert.equal(change.additions, 2);
    assert.equal(change.deletions, 1);
    assert.match(change.diff, /^-two$/m);
    assert.match(change.diff, /^\+three$/m);
  } finally {
    await cleanup();
  }
});

test("new files show as added and reverting deletes them", async () => {
  const { tracker, root, cleanup } = await fixture();
  try {
    const file = path.join(root, "new.txt");
    await tracker.recordOriginal(SESSION, file, { cwd: root });
    await writeFile(file, "hello\n");
    const [change] = await tracker.list(SESSION);
    assert.equal(change.status, "added");
    await tracker.revert(SESSION, change.key);
    assert.equal(existsSync(file), false);
    assert.deepEqual(await tracker.list(SESSION), []);
  } finally {
    await cleanup();
  }
});

test("reverting a modified file restores the original bytes", async () => {
  const { tracker, root, cleanup } = await fixture();
  try {
    const file = path.join(root, "keep.txt");
    await writeFile(file, "original\n");
    await tracker.recordOriginal(SESSION, file, { cwd: root });
    await writeFile(file, "changed\n");
    const [change] = await tracker.list(SESSION);
    await tracker.revert(SESSION, change.key);
    assert.equal(await readFile(file, "utf8"), "original\n");
    assert.deepEqual(await tracker.list(SESSION), []);
  } finally {
    await cleanup();
  }
});

test("a denied edit (recorded but never made) is not a change", async () => {
  const { tracker, root, cleanup } = await fixture();
  try {
    const file = path.join(root, "same.txt");
    await writeFile(file, "same\n");
    await tracker.recordOriginal(SESSION, file, { cwd: root });
    await tracker.recordOriginal(SESSION, path.join(root, "never.txt"), { cwd: root });
    assert.deepEqual(await tracker.list(SESSION), []);
  } finally {
    await cleanup();
  }
});

test("parallel recordings for one task all land in the manifest", async () => {
  const { tracker, root, cleanup } = await fixture();
  try {
    const files = Array.from({ length: 12 }, (_, index) => path.join(root, `f${index}.txt`));
    await Promise.all(files.map((file) => tracker.recordOriginal(SESSION, file, { cwd: root })));
    await Promise.all(files.map((file) => writeFile(file, "x\n")));
    assert.equal((await tracker.list(SESSION)).length, 12);
  } finally {
    await cleanup();
  }
});

test("tasks are tracked separately even in the same folder", async () => {
  const { tracker, root, cleanup } = await fixture();
  try {
    const other = "99999999-2222-3333-4444-555555555555";
    await tracker.recordOriginal(SESSION, path.join(root, "mine.txt"), { cwd: root });
    await tracker.recordOriginal(other, path.join(root, "theirs.txt"), { cwd: root });
    await writeFile(path.join(root, "mine.txt"), "m\n");
    await writeFile(path.join(root, "theirs.txt"), "t\n");
    assert.deepEqual((await tracker.list(SESSION)).map((change) => change.display), ["mine.txt"]);
    assert.deepEqual((await tracker.list(other)).map((change) => change.display), ["theirs.txt"]);
  } finally {
    await cleanup();
  }
});
