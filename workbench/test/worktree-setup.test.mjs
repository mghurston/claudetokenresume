import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createWorktree, git, removeWorktree } from "../src/git-workspace.mjs";
import { applySetup, planSetup, runSetupCommand } from "../src/worktree-setup.mjs";

const SESSION = "fedcba98-2222-3333-4444-555555555555";

/**
 * Shaped like the real projects this exists for: a web/mobile repo with
 * `.env`, Android local files and node_modules, and an Android repo that keeps
 * its JDK and SDK inside the project.
 */
async function projectRepo() {
  const root = await mkdtemp(path.join(os.tmpdir(), "wb-setup-"));
  await git(root, ["init", "-q", "-b", "main"]);
  await git(root, ["config", "user.email", "test@example.invalid"]);
  await git(root, ["config", "user.name", "Workbench Test"]);
  await git(root, ["config", "core.autocrlf", "false"]);
  await writeFile(
    path.join(root, ".gitignore"),
    ["node_modules/", ".env", "android/keystore.properties", "local.properties", "jdk/", "build/", "big.bin", "*.pdf", ".claude/", ""].join("\n"),
  );
  await writeFile(path.join(root, "README.md"), "hello\n");
  await mkdir(path.join(root, "android"));
  await writeFile(path.join(root, "android", "build.gradle"), "// tracked\n");
  await git(root, ["add", "."]);
  await git(root, ["commit", "-q", "-m", "first"]);

  await writeFile(path.join(root, ".env"), "API_KEY=abc\n");
  await writeFile(path.join(root, "android", "keystore.properties"), "storePassword=x\n");
  await writeFile(path.join(root, "local.properties"), "sdk.dir=C\\:\\\\sdk\n");
  await writeFile(path.join(root, "big.bin"), Buffer.alloc(1024 * 1024 + 1));
  await mkdir(path.join(root, "node_modules", "left-pad"), { recursive: true });
  await writeFile(path.join(root, "node_modules", "left-pad", "index.js"), "module.exports = 1;\n");
  await mkdir(path.join(root, "jdk", "bin"), { recursive: true });
  await writeFile(path.join(root, "jdk", "bin", "java.txt"), "pretend\n");
  await mkdir(path.join(root, "build"));
  await writeFile(path.join(root, "build", "out.txt"), "stale build output\n");
  await mkdir(path.join(root, ".claude"), { recursive: true });
  await writeFile(path.join(root, ".claude", "settings.local.json"), "{}\n");
  await writeFile(path.join(root, "draft.md"), "untracked, not ignored\n");
  await writeFile(path.join(root, "pay-stub.pdf"), "%PDF private\n");
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test("default plan: copies small ignored files, links packages and toolchains, skips the rest", async () => {
  const { root, cleanup } = await projectRepo();
  try {
    const plan = await planSetup(root);
    assert.equal(plan.source, "default");
    assert.deepEqual([...plan.copy].sort(), [".env", "android/keystore.properties", "local.properties"]);
    assert.deepEqual([...plan.link].sort(), ["jdk", "node_modules"]);
    assert.deepEqual(
      [...plan.skipped].sort((a, b) => a.path.localeCompare(b.path)),
      [
        { path: "big.bin", reason: "larger than 1 MB" },
        { path: "pay-stub.pdf", reason: "document or media file" },
      ],
    );
  } finally {
    await cleanup();
  }
});

test(".worktreeinclude decides what is copied, and only ignored files qualify", async () => {
  const { root, cleanup } = await projectRepo();
  try {
    await writeFile(path.join(root, ".worktreeinclude"), ".env\nbig.bin\ndraft.md\nREADME.md\n");
    const plan = await planSetup(root);
    assert.equal(plan.source, "worktreeinclude");
    // draft.md is untracked but not ignored, README.md is tracked: neither copies.
    // big.bin is listed explicitly, so the 1 MB default does not apply.
    assert.deepEqual([...plan.copy].sort(), [".env", "big.bin"]);
    assert.deepEqual([...plan.link].sort(), ["jdk", "node_modules"]);
  } finally {
    await cleanup();
  }
});

test("a worktree gets the files and links, stays clean, and removal never touches the originals", async () => {
  const { root, cleanup } = await projectRepo();
  try {
    const worktree = await createWorktree(root, SESSION);
    worktree.setup = await applySetup(root, worktree.path, await planSetup(root));
    assert.deepEqual(worktree.setup.errors, []);

    assert.equal(await readFile(path.join(worktree.path, ".env"), "utf8"), "API_KEY=abc\n");
    assert.ok(existsSync(path.join(worktree.path, "android", "keystore.properties")));
    assert.ok((await lstat(path.join(worktree.path, "node_modules"))).isSymbolicLink());
    assert.equal(
      await readFile(path.join(worktree.path, "node_modules", "left-pad", "index.js"), "utf8"),
      "module.exports = 1;\n",
    );
    assert.ok(!existsSync(path.join(worktree.path, "build")), "build output is not carried over");
    assert.ok(!existsSync(path.join(worktree.path, "big.bin")));

    // Nothing copied or linked may show up as a change to commit.
    assert.equal((await git(worktree.path, ["status", "--porcelain"])).trim(), "");

    await removeWorktree(worktree, { force: true });
    assert.ok(!existsSync(worktree.path), "the worktree folder is fully gone");
    assert.ok(existsSync(path.join(root, "node_modules", "left-pad", "index.js")), "real packages survive");
    assert.ok(existsSync(path.join(root, "jdk", "bin", "java.txt")), "real toolchain survives");
    assert.equal(await readFile(path.join(root, ".env"), "utf8"), "API_KEY=abc\n");
  } finally {
    await cleanup();
  }
});

test("removal refuses when a linked path was replaced by a real folder", async () => {
  const { root, cleanup } = await projectRepo();
  try {
    const worktree = await createWorktree(root, SESSION);
    worktree.setup = await applySetup(root, worktree.path, await planSetup(root));
    await rm(path.join(worktree.path, "node_modules"), { recursive: false, force: true }).catch(() => {});
    // Simulate a fresh install inside the worktree replacing the link.
    await import("node:fs/promises").then(({ unlink, rmdir }) =>
      unlink(path.join(worktree.path, "node_modules")).catch(() => rmdir(path.join(worktree.path, "node_modules")).catch(() => {})),
    );
    await mkdir(path.join(worktree.path, "node_modules"));
    await assert.rejects(removeWorktree(worktree, { force: true }), /no longer a link/);
    assert.ok(existsSync(path.join(root, "node_modules", "left-pad", "index.js")));
  } finally {
    await git(root, ["worktree", "remove", "--force", path.join(root, ".claude", "worktrees", "task-fedcba98")], {
      allowFailure: true,
    });
    await cleanup();
  }
});

test("the setup command runs in the worktree and reports failure with its output", async () => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "wb-cmd-"));
  try {
    const ok = await runSetupCommand(folder, "node -e \"require('fs').writeFileSync('ran.txt','yes')\"");
    assert.equal(ok.ok, true);
    assert.equal(await readFile(path.join(folder, "ran.txt"), "utf8"), "yes");

    const bad = await runSetupCommand(folder, "node -e \"console.error('install broke'); process.exit(3)\"");
    assert.equal(bad.ok, false);
    assert.equal(bad.code, 3);
    assert.match(bad.output, /install broke/);

    const slow = await runSetupCommand(folder, "node -e \"setTimeout(() => {}, 60000)\"", { timeoutMs: 1500 });
    assert.equal(slow.ok, false);
    assert.match(slow.error, /Stopped after/);
    // The command it started must be gone too, or this folder stays locked.
    await new Promise((resolve) => setTimeout(resolve, 1500));
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
