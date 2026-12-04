import { readFile, rename, writeFile } from "node:fs/promises";

/**
 * Per-task facts the transcript does not carry: today, just the worktree a task
 * runs in. A task with no entry runs in its project folder, which is the
 * default and needs no record at all.
 */
export class TaskStore {
  constructor(file) {
    this.file = file;
    this.tasks = {};
    this.writing = Promise.resolve();
  }

  async init() {
    try {
      const parsed = JSON.parse(await readFile(this.file, "utf8"));
      this.tasks = parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      this.tasks = {};
    }
  }

  get(sessionId) {
    return this.tasks[sessionId] || null;
  }

  all() {
    return { ...this.tasks };
  }

  set(sessionId, value) {
    this.tasks[sessionId] = { ...(this.tasks[sessionId] || {}), ...value };
    return this.save();
  }

  delete(sessionId) {
    if (!(sessionId in this.tasks)) {
      return this.writing;
    }
    delete this.tasks[sessionId];
    return this.save();
  }

  save() {
    const snapshot = `${JSON.stringify(this.tasks, null, 2)}\n`;
    const temporary = `${this.file}.tmp`;
    this.writing = this.writing
      .catch(() => {})
      .then(async () => {
        await writeFile(temporary, snapshot, { mode: 0o600 });
        await rename(temporary, this.file);
      });
    return this.writing;
  }
}
