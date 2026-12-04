import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { createTwoFilesPatch } from "diff";

/**
 * What a task changed, for the review pane. Works in any folder, git or not.
 *
 * A PreToolUse hook calls `recordOriginal` before every file-editing tool runs,
 * and the first call per file per session keeps a copy of the file as it was
 * (or a note that it did not exist yet). The diff is then "that copy versus the
 * file on disk now", so it is scoped to the one task even when several tasks
 * share a folder, and it needs no repository.
 *
 * What it cannot see: files changed by shell commands. The pane says so, and in
 * a git folder offers the repository-wide view as well.
 */

export const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
export const EDIT_TOOL_MATCHER = [...EDIT_TOOLS].join("|");

const MAX_ORIGINAL_BYTES = 2 * 1024 * 1024;
const MAX_DIFF_BYTES = 400 * 1024;

/** The absolute path an edit tool is about to touch, or null. */
export function editedPath(toolName, input, cwd) {
  if (!EDIT_TOOLS.has(toolName) || !input || typeof input !== "object") {
    return null;
  }
  const candidate = input.file_path || input.notebook_path;
  if (typeof candidate !== "string" || !candidate.trim()) {
    return null;
  }
  return path.resolve(cwd || process.cwd(), candidate);
}

function fileKey(filePath) {
  const normal = process.platform === "win32" ? filePath.toLowerCase() : filePath;
  return createHash("sha256").update(normal).digest("hex").slice(0, 32);
}

export function looksBinary(buffer) {
  const sample = buffer.subarray(0, 8000);
  return sample.includes(0);
}

async function readCurrent(filePath) {
  try {
    return await readFile(filePath);
  } catch (error) {
    if (error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

function countLines(patch) {
  let additions = 0;
  let deletions = 0;
  for (const line of patch.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) additions += 1;
    else if (line.startsWith("-")) deletions += 1;
  }
  return { additions, deletions };
}

export class ChangeTracker {
  constructor(directory) {
    this.directory = directory;
    this.locks = new Map();
  }

  sessionDirectory(sessionId) {
    return path.join(this.directory, sessionId);
  }

  manifestPath(sessionId) {
    return path.join(this.sessionDirectory(sessionId), "manifest.json");
  }

  /** Serializes work per session: parallel tool calls must not race the manifest. */
  withLock(sessionId, work) {
    const previous = this.locks.get(sessionId) || Promise.resolve();
    const next = previous.then(work, work);
    this.locks.set(
      sessionId,
      next.catch(() => {}),
    );
    return next;
  }

  async readManifest(sessionId) {
    try {
      return JSON.parse(await readFile(this.manifestPath(sessionId), "utf8"));
    } catch {
      return { files: {} };
    }
  }

  async writeManifest(sessionId, manifest) {
    await mkdir(this.sessionDirectory(sessionId), { recursive: true, mode: 0o700 });
    await writeFile(this.manifestPath(sessionId), `${JSON.stringify(manifest, null, 2)}\n`, {
      mode: 0o600,
    });
  }

  /**
   * Keeps the file's pre-task contents. Only the first call per file counts:
   * later edits in the same task must still compare against the true original.
   */
  recordOriginal(sessionId, filePath, { cwd = null } = {}) {
    return this.withLock(sessionId, async () => {
      const manifest = await this.readManifest(sessionId);
      const key = fileKey(filePath);
      if (manifest.files[key]) {
        return false;
      }
      const current = await readCurrent(filePath);
      const entry = {
        path: filePath,
        cwd,
        existed: current !== null,
        binary: current ? looksBinary(current) : false,
        tooLarge: current ? current.length > MAX_ORIGINAL_BYTES : false,
        recordedAt: new Date().toISOString(),
      };
      if (current && !entry.tooLarge) {
        await mkdir(this.sessionDirectory(sessionId), { recursive: true, mode: 0o700 });
        await writeFile(path.join(this.sessionDirectory(sessionId), key), current, {
          mode: 0o600,
        });
      }
      manifest.files[key] = entry;
      await this.writeManifest(sessionId, manifest);
      return true;
    });
  }

  async original(sessionId, key) {
    return readFile(path.join(this.sessionDirectory(sessionId), key));
  }

  /** Every file this task touched that differs from its original now. */
  async list(sessionId) {
    const manifest = await this.readManifest(sessionId);
    const changes = [];
    for (const [key, entry] of Object.entries(manifest.files)) {
      const current = await readCurrent(entry.path).catch(() => null);
      const base = entry.cwd || path.dirname(entry.path);
      const relative = path.relative(base, entry.path) || path.basename(entry.path);
      const display = relative.startsWith("..") ? entry.path : relative;

      let status;
      if (!entry.existed && current === null) {
        continue;
      } else if (!entry.existed) {
        status = "added";
      } else if (current === null) {
        status = "deleted";
      } else {
        status = "modified";
      }

      const change = {
        key,
        path: entry.path,
        display: display.split(path.sep).join("/"),
        status,
        binary: entry.binary || (current ? looksBinary(current) : false),
        tooLarge: entry.tooLarge,
        canRevert: !entry.tooLarge,
        additions: 0,
        deletions: 0,
        diff: "",
      };

      if (change.binary || change.tooLarge) {
        if (status === "modified" && !entry.tooLarge) {
          const before = await this.original(sessionId, key);
          if (current && before.equals(current)) continue;
        }
        changes.push(change);
        continue;
      }

      const beforeText = entry.existed ? (await this.original(sessionId, key)).toString("utf8") : "";
      const afterText = current ? current.toString("utf8") : "";
      if (status === "modified" && beforeText === afterText) {
        continue;
      }
      let patch = createTwoFilesPatch(
        change.display,
        change.display,
        beforeText,
        afterText,
        "",
        "",
        { context: 3 },
      );
      Object.assign(change, countLines(patch));
      if (patch.length > MAX_DIFF_BYTES) {
        patch = `${patch.slice(0, MAX_DIFF_BYTES)}\n… diff truncated …\n`;
      }
      change.diff = patch;
      changes.push(change);
    }
    changes.sort((left, right) => left.display.localeCompare(right.display));
    return changes;
  }

  /** Puts one file back the way it was before the task touched it. */
  revert(sessionId, key) {
    return this.withLock(sessionId, async () => {
      const manifest = await this.readManifest(sessionId);
      const entry = manifest.files[key];
      if (!entry) {
        throw new Error("That file is not part of this task's changes.");
      }
      if (entry.tooLarge) {
        throw new Error("That file was too large to keep a copy of, so it cannot be put back.");
      }
      if (entry.existed) {
        await mkdir(path.dirname(entry.path), { recursive: true });
        await writeFile(entry.path, await this.original(sessionId, key));
      } else {
        await rm(entry.path, { force: true });
      }
      return entry.path;
    });
  }

  /** Paths this task touched, for committing exactly those and nothing else. */
  async touchedPaths(sessionId) {
    const manifest = await this.readManifest(sessionId);
    return Object.values(manifest.files).map((entry) => entry.path);
  }

  forget(sessionId) {
    return this.withLock(sessionId, () =>
      rm(this.sessionDirectory(sessionId), { recursive: true, force: true }),
    );
  }
}
