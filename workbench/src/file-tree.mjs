import { open, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { looksBinary } from "./change-tracker.mjs";

/**
 * The file tree beside a task. Read-only: it lists one folder level at a time
 * and previews text files, always confined to the task's own folder.
 */

const PREVIEW_BYTES = 512 * 1024;

// Shown, but listed last and never expanded automatically: they are real and
// sometimes worth opening, but almost never what you are looking for.
const HEAVY = new Set(["node_modules", ".git", "dist", "build", ".next", "__pycache__", ".venv"]);

export function isInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

async function resolveInside(root, relative = "") {
  const realRoot = await realpath(root);
  const target = path.resolve(realRoot, relative || ".");
  if (!isInside(realRoot, target)) {
    throw Object.assign(new Error("That path is outside the task folder."), { statusCode: 400 });
  }
  const realTarget = await realpath(target);
  if (!isInside(realRoot, realTarget)) {
    throw Object.assign(new Error("That path leads outside the task folder."), { statusCode: 400 });
  }
  return { realRoot, target: realTarget };
}

export async function listDirectory(root, relative = "") {
  const { realRoot, target } = await resolveInside(root, relative);
  const entries = await readdir(target, { withFileTypes: true });
  const items = [];
  for (const entry of entries) {
    const full = path.join(target, entry.name);
    let isDirectory = entry.isDirectory();
    if (entry.isSymbolicLink()) {
      try {
        isDirectory = (await stat(full)).isDirectory();
      } catch {
        continue;
      }
    }
    items.push({
      name: entry.name,
      path: path.relative(realRoot, full).split(path.sep).join("/"),
      isDirectory,
      heavy: isDirectory && HEAVY.has(entry.name),
    });
  }
  items.sort((left, right) => {
    if (left.isDirectory !== right.isDirectory) return left.isDirectory ? -1 : 1;
    if (left.heavy !== right.heavy) return left.heavy ? 1 : -1;
    return left.name.localeCompare(right.name, undefined, { sensitivity: "base" });
  });
  return { root: realRoot, path: path.relative(realRoot, target).split(path.sep).join("/"), items };
}

export async function readPreview(root, relative) {
  const { target } = await resolveInside(root, relative);
  const info = await stat(target);
  if (!info.isFile()) {
    throw Object.assign(new Error("That is not a file."), { statusCode: 400 });
  }
  const handle = await open(target, "r");
  try {
    const length = Math.min(info.size, PREVIEW_BYTES);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, 0);
    if (looksBinary(buffer)) {
      return { path: target, size: info.size, binary: true, content: null, truncated: false };
    }
    return {
      path: target,
      size: info.size,
      binary: false,
      content: buffer.toString("utf8"),
      truncated: info.size > PREVIEW_BYTES,
    };
  } finally {
    await handle.close();
  }
}
