/**
 * The desktop workbench around the conversation: the active-task list, the
 * review pane (changes and files), the terminal, and the per-task worktree
 * switch.
 *
 * app.js owns the conversation and calls in through a handful of hooks
 * (`activeChanged`, `claudeEvent`, `streamPayload`, `renderTasks`). Everything
 * here degrades in a plain browser tab: no terminal, no "open in app", the rest
 * works.
 */

const INSPECTOR_KEY = "claude-workbench-inspector";
const INSPECTOR_WIDTH_KEY = "claude-workbench-inspector-width";
const TERMINAL_HEIGHT_KEY = "claude-workbench-terminal-height";

const $ = (selector) => document.querySelector(selector);

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function button(label, className, onClick, title) {
  const node = element("button", className, label);
  node.type = "button";
  if (title) node.title = title;
  node.addEventListener("click", (event) => {
    event.stopPropagation();
    onClick(event);
  });
  return node;
}

function debounce(work, delay) {
  let timer = null;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => work(...args), delay);
  };
}

function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

export function createWorkbench(ctx) {
  const { state, api, showToast } = ctx;
  const desktop = window.desktop || null;
  document.body.classList.toggle("is-desktop", Boolean(desktop));

  const el = {
    taskTitle: $("#taskTitle"),
    taskList: $("#taskList"),
    branch: $("#taskBranch"),
    worktreeToggle: $("#worktreeToggle"),
    inspector: $("#inspector"),
    inspectorToggle: $("#inspectorToggle"),
    inspectorResizer: $("#inspectorResizer"),
    inspectorRefresh: $("#inspectorRefresh"),
    changesPane: $("#changesPane"),
    changesCount: $("#changesCount"),
    filesPane: $("#filesPane"),
    workspaceCard: $("#workspaceCard"),
    scopeSwitch: $("#scopeSwitch"),
    changeList: $("#changeList"),
    commitBox: $("#commitBox"),
    commitMessage: $("#commitMessage"),
    commitButton: $("#commitButton"),
    worktreeActions: $("#worktreeActions"),
    mergeButton: $("#mergeButton"),
    removeWorktreeButton: $("#removeWorktreeButton"),
    fileRoot: $("#fileRoot"),
    fileTree: $("#fileTree"),
    filePreview: $("#filePreview"),
    filePreviewName: $("#filePreviewName"),
    filePreviewBody: $("#filePreviewBody"),
    filePreviewBack: $("#filePreviewBack"),
    fileMention: $("#fileMention"),
    fileOpen: $("#fileOpen"),
    terminalToggle: $("#terminalToggle"),
    terminalPanel: $("#terminalPanel"),
    terminalHost: $("#terminalHost"),
    terminalTitle: $("#terminalTitle"),
    terminalNew: $("#terminalNew"),
    terminalClose: $("#terminalClose"),
    terminalResizer: $("#terminalResizer"),
  };

  const wb = {
    permissions: new Map(), // sessionId -> Set(requestId)
    finished: new Map(), // sessionId -> "done" | "failed", until you look at it
    workspace: null,
    workspaceKey: null,
    workspaceLoad: 0,
    tab: "changes",
    scope: "task",
    expanded: new Set(),
    changes: [],
    previewPath: null,
    terminals: new Map(), // cwd -> { id, term, fit, host, alive }
    activeTerminal: null,
    xterm: null,
  };

  // ---------------------------------------------------------------------------
  // Helpers over app state

  function projectIdFor(sessionId) {
    for (const project of state.bootstrap?.projects || []) {
      if (project.sessions.some((session) => session.id === sessionId)) return project.id;
    }
    const queued = state.queue.find((entry) => entry.sessionId === sessionId);
    return queued?.projectId || state.activeProjectId;
  }

  function projectNameFor(sessionId) {
    const id = projectIdFor(sessionId);
    return state.bootstrap?.projects.find((project) => project.id === id)?.name || "";
  }

  function titleFor(sessionId) {
    if (sessionId === state.activeSessionId && state.activeSessionTitle) {
      return state.activeSessionTitle;
    }
    return ctx.sessionById(sessionId)?.title || "New task";
  }

  function taskRecord(sessionId) {
    return state.bootstrap?.tasks?.[sessionId] || null;
  }

  // ---------------------------------------------------------------------------
  // Active tasks: everything running, waiting on you, parked, or finished and
  // not yet looked at. Parallel work is only useful if you can see it.

  function taskStatus(sessionId) {
    if (wb.permissions.get(sessionId)?.size) return { key: "needs", label: "Needs you" };
    if (state.runningSessions.has(sessionId)) return { key: "working", label: "Working" };
    if (state.queue.some((entry) => entry.sessionId === sessionId)) {
      return { key: "parked", label: "Waiting for reset" };
    }
    const finished = wb.finished.get(sessionId);
    if (finished === "failed") return { key: "failed", label: "Stopped with an error" };
    if (finished === "done") return { key: "done", label: "Done" };
    return null;
  }

  function renderTasks() {
    const ids = new Set([
      ...state.runningSessions,
      ...wb.permissions.keys(),
      ...state.queue.map((entry) => entry.sessionId),
      ...wb.finished.keys(),
    ]);
    const rows = [...ids]
      .map((sessionId) => ({ sessionId, status: taskStatus(sessionId) }))
      .filter((row) => row.status);
    const order = { needs: 0, failed: 1, working: 2, done: 3, parked: 4 };
    rows.sort((left, right) => order[left.status.key] - order[right.status.key]);

    el.taskList.replaceChildren();
    el.taskList.classList.toggle("hidden", rows.length === 0);
    el.taskTitle.classList.toggle("hidden", rows.length === 0);
    for (const { sessionId, status } of rows) {
      const row = element("button", `task-row status-${status.key}`);
      row.type = "button";
      row.dataset.sessionId = sessionId;
      if (sessionId === state.activeSessionId) row.classList.add("active");
      const dot = element("span", "task-dot");
      const text = element("span", "task-text");
      text.append(element("span", "task-name", titleFor(sessionId)));
      const meta = [status.label, projectNameFor(sessionId)];
      const branch = taskRecord(sessionId)?.worktree?.branch;
      if (branch) meta.push(branch);
      text.append(element("span", "task-meta", meta.filter(Boolean).join(" · ")));
      row.append(dot, text);
      row.title = `${titleFor(sessionId)}: ${status.label}`;
      row.addEventListener("click", () => ctx.selectSession(sessionId, projectIdFor(sessionId)));
      el.taskList.append(row);
    }
  }

  // ---------------------------------------------------------------------------
  // Workspace: where the open task (or the new one about to start) runs.

  async function loadWorkspace({ force = false } = {}) {
    const key = state.activeSessionId
      ? `session:${state.activeSessionId}`
      : `project:${state.activeProjectId}`;
    if (!force && key === wb.workspaceKey && wb.workspace) {
      return wb.workspace;
    }
    const load = ++wb.workspaceLoad;
    const query = state.activeSessionId
      ? `sessionId=${encodeURIComponent(state.activeSessionId)}`
      : `projectId=${encodeURIComponent(state.activeProjectId)}`;
    let workspace = null;
    try {
      workspace = await api(`/api/workspace?${query}`);
    } catch {
      // A brand-new session can take a moment to be known; the next event retries.
      workspace = null;
    }
    if (load !== wb.workspaceLoad) return wb.workspace;
    if (key !== wb.workspaceKey) {
      wb.expanded.clear();
      wb.previewPath = null;
    }
    wb.workspaceKey = key;
    wb.workspace = workspace;
    renderWorkspaceChrome();
    return workspace;
  }

  function renderWorkspaceChrome() {
    const workspace = wb.workspace;
    const worktree = workspace?.worktree;
    if (worktree?.branch && worktree.exists !== false) {
      el.branch.textContent = worktree.branch;
      el.branch.title = `Own worktree: ${worktree.path}`;
      el.branch.classList.remove("hidden");
    } else if (workspace?.git?.isRepo && workspace.git.branch && state.activeSessionId) {
      el.branch.textContent = workspace.git.branch;
      el.branch.title = "Working directly in the project folder";
      el.branch.classList.remove("hidden");
    } else {
      el.branch.classList.add("hidden");
    }

    // Only a new task can choose, and only in a repository with a commit.
    const canChoose = !state.activeSessionId && workspace?.git?.isRepo && workspace.git.hasCommits;
    el.worktreeToggle.classList.toggle("hidden", !canChoose);
    if (!canChoose) setWorktreePressed(false);
  }

  function setWorktreePressed(pressed) {
    el.worktreeToggle.setAttribute("aria-pressed", String(pressed));
    el.worktreeToggle.classList.toggle("active", pressed);
  }

  el.worktreeToggle.addEventListener("click", () => {
    setWorktreePressed(el.worktreeToggle.getAttribute("aria-pressed") !== "true");
  });

  // ---------------------------------------------------------------------------
  // Inspector: changes and files

  function inspectorOpen() {
    return !el.inspector.classList.contains("hidden");
  }

  function setInspector(open) {
    el.inspector.classList.toggle("hidden", !open);
    document.body.classList.toggle("inspector-open", open);
    el.inspectorToggle.setAttribute("aria-pressed", String(open));
    localStorage.setItem(INSPECTOR_KEY, open ? "1" : "0");
    if (open) refreshInspector();
  }

  function selectTab(tab) {
    wb.tab = tab;
    for (const node of document.querySelectorAll("[data-inspector-tab]")) {
      node.classList.toggle("active", node.dataset.inspectorTab === tab);
    }
    el.changesPane.classList.toggle("hidden", tab !== "changes");
    el.filesPane.classList.toggle("hidden", tab !== "files");
    refreshInspector();
  }

  async function refreshInspector({ force = false } = {}) {
    await loadWorkspace({ force });
    if (!inspectorOpen()) {
      // The count on the tab is still worth keeping current.
      if (state.activeSessionId) loadChanges({ quiet: true });
      return;
    }
    if (wb.tab === "changes") {
      renderWorkspaceCard();
      await loadChanges();
    } else {
      await renderFileRoot();
    }
  }

  const refreshSoon = debounce(() => refreshInspector({ force: true }), 700);

  function renderWorkspaceCard() {
    const workspace = wb.workspace;
    el.workspaceCard.replaceChildren();
    if (!workspace) {
      el.workspaceCard.append(element("p", "muted", "No folder is known for this task yet."));
      return;
    }
    const folder = element("div", "workspace-folder");
    folder.append(element("code", null, workspace.cwd));
    if (desktop) {
      folder.append(
        button("Show", "link-button", () => desktop.showItem(workspace.cwd).catch(reportError), "Show in your file manager"),
      );
    }
    el.workspaceCard.append(folder);

    const facts = [];
    if (workspace.worktree && workspace.worktree.exists !== false) {
      const worktree = workspace.worktree;
      facts.push(`Own worktree on ${worktree.branch}, branched from ${worktree.base}`);
      facts.push(
        `${worktree.ahead} commit${worktree.ahead === 1 ? "" : "s"} ahead · ${worktree.dirty} uncommitted file${worktree.dirty === 1 ? "" : "s"}`,
      );
    } else if (workspace.git?.isRepo) {
      facts.push(
        `Working directly in the project folder${workspace.git.branch ? ` on ${workspace.git.branch}` : ""}`,
      );
    } else {
      facts.push("Plain folder (not a git repository)");
    }
    for (const fact of facts) el.workspaceCard.append(element("p", "muted", fact));

    if (workspace.worktree?.setup) {
      renderSetupResult(workspace.worktree.setup);
    } else if (workspace.git?.isRepo && !workspace.worktree && workspace.projectId) {
      el.workspaceCard.append(setupSection(workspace.projectId));
    }
  }

  function plural(count, word) {
    return `${count} ${word}${count === 1 ? "" : "s"}`;
  }

  /** What was carried into this task's worktree, and how its setup command went. */
  function renderSetupResult(setup) {
    const parts = [];
    if (setup.copied?.length) parts.push(`copied ${plural(setup.copied.length, "ignored file")}`);
    if (setup.linked?.length) parts.push(`linked ${setup.linked.join(", ")}`);
    const line = element("p", "muted setup-line", parts.length ? `Set up: ${parts.join("; ")}` : "Set up: nothing to carry over");
    if (setup.copied?.length) line.title = setup.copied.join(", ");
    el.workspaceCard.append(line);
    for (const problem of setup.errors || []) {
      el.workspaceCard.append(element("p", "muted danger-text", problem));
    }
    if (setup.command) {
      const ran = setup.command;
      const status = ran.ok
        ? `Setup command finished: ${ran.command}`
        : `Setup command failed (${ran.error || `exit ${ran.code}`}): ${ran.command}`;
      const result = element("details", "setup-output");
      result.append(element("summary", ran.ok ? "muted" : "muted danger-text", status));
      if (ran.output) result.append(element("pre", null, ran.output));
      el.workspaceCard.append(result);
    }
  }

  /**
   * For a repo worked on directly: what a new worktree of it would get, and
   * the optional command to run in each one. Loaded only when opened.
   */
  function setupSection(projectId) {
    const section = element("details", "setup-box");
    section.append(element("summary", null, "Worktree setup"));
    const body = element("div", "setup-body");
    section.append(body);
    let loaded = false;
    const render = (data) => {
      body.replaceChildren();
      const plan = data.plan;
      body.append(
        element(
          "p",
          "muted",
          plan.source === "worktreeinclude"
            ? "New worktrees get the ignored files listed in .worktreeinclude."
            : "New worktrees get every git-ignored file up to 1 MB, except documents and media. Add a .worktreeinclude file to choose instead.",
        ),
      );
      const copyLine = element(
        "p",
        "muted",
        plan.copy.length ? `Copied: ${plan.copy.join(", ")}` : "Copied: nothing",
      );
      body.append(copyLine);
      body.append(
        element(
          "p",
          "muted",
          plan.link.length
            ? `Linked, not copied: ${plan.link.join(", ")} (shared with this folder)`
            : "Linked: nothing",
        ),
      );
      if (plan.skipped?.length) {
        body.append(element("p", "muted", `Skipped: ${plan.skipped.map((item) => `${item.path} (${item.reason})`).join(", ")}`));
      }
      const row = element("div", "commit-box");
      const input = element("input");
      input.type = "text";
      input.placeholder = "Setup command, optional (for example: npm ci)";
      input.value = data.command || "";
      input.setAttribute("aria-label", "Command to run in each new worktree");
      const save = button("Save", "button secondary", async () => {
        try {
          render(
            await api("/api/worktree-setup", {
              method: "POST",
              body: JSON.stringify({ projectId, command: input.value }),
            }),
          );
          showToast(input.value.trim() ? "Setup command saved" : "Setup command cleared");
        } catch (error) {
          reportError(error);
        }
      });
      row.append(input, save);
      body.append(row);
    };
    section.addEventListener("toggle", async () => {
      if (!section.open || loaded) return;
      loaded = true;
      body.replaceChildren(element("p", "muted", "Checking the folder…"));
      try {
        render(await api(`/api/worktree-setup?projectId=${encodeURIComponent(projectId)}`));
      } catch (error) {
        loaded = false;
        body.replaceChildren(element("p", "muted danger-text", error.message));
      }
    });
    return section;
  }

  async function loadChanges({ quiet = false } = {}) {
    const sessionId = state.activeSessionId;
    if (!sessionId) {
      wb.changes = [];
      renderChangeCount();
      if (!quiet) {
        el.changeList.replaceChildren(
          element("p", "empty-note", "Start a task to see the files it changes here."),
        );
        el.scopeSwitch.classList.add("hidden");
        el.commitBox.classList.add("hidden");
        el.worktreeActions.classList.add("hidden");
      }
      return;
    }
    let payload;
    try {
      payload = await api(`/api/sessions/${sessionId}/changes?scope=${wb.scope}`);
    } catch (error) {
      if (!quiet) el.changeList.replaceChildren(element("p", "empty-note", error.message));
      return;
    }
    if (sessionId !== state.activeSessionId) return;
    wb.changes = payload.changes || [];
    if (payload.workspace) {
      wb.workspace = payload.workspace;
      renderWorkspaceChrome();
    }
    renderChangeCount();
    if (!quiet || inspectorOpen()) renderChanges();
  }

  function renderChangeCount() {
    const count = wb.scope === "task" ? wb.changes.length : null;
    el.changesCount.textContent = count ? String(count) : "";
    el.changesCount.classList.toggle("hidden", !count);
  }

  function diffNode(diff) {
    const pre = element("pre", "diff");
    const lines = diff.split("\n");
    // Skip the file header lines; the row above already names the file.
    let index = 0;
    while (index < lines.length && !lines[index].startsWith("@@")) index += 1;
    for (; index < lines.length; index += 1) {
      const line = lines[index];
      let kind = "ctx";
      if (line.startsWith("@@")) kind = "hunk";
      else if (line.startsWith("+")) kind = "add";
      else if (line.startsWith("-")) kind = "del";
      else if (line.startsWith("\\")) kind = "note";
      pre.append(element("span", `diff-line ${kind}`, line || " "));
    }
    return pre;
  }

  function renderChanges() {
    const workspace = wb.workspace;
    const isRepo = Boolean(workspace?.git?.isRepo);
    el.scopeSwitch.classList.toggle("hidden", !isRepo);
    for (const node of el.scopeSwitch.querySelectorAll("[data-scope]")) {
      node.classList.toggle("active", node.dataset.scope === wb.scope);
    }

    el.changeList.replaceChildren();
    if (!wb.changes.length) {
      el.changeList.append(
        element(
          "p",
          "empty-note",
          wb.scope === "task"
            ? "No file changes from this task yet. (Changes made by shell commands only show under Whole folder, in a git repository.)"
            : "Nothing uncommitted in this folder.",
        ),
      );
    }
    for (const change of wb.changes) {
      const id = change.key || change.path;
      const item = element("div", `change-item status-${change.status}`);
      const header = element("div", "change-header");
      header.tabIndex = 0;
      const letter = { added: "A", modified: "M", deleted: "D" }[change.status] || "?";
      header.append(element("span", "change-letter", letter));
      header.append(element("span", "change-path", change.display));
      header.title = change.path;
      if (change.binary || change.tooLarge) {
        header.append(element("span", "change-stat", change.tooLarge ? "large file" : "binary"));
      } else {
        const stat = element("span", "change-stat");
        stat.append(element("span", "plus", `+${change.additions}`), element("span", "minus", `−${change.deletions}`));
        header.append(stat);
      }
      const actions = element("span", "change-actions");
      if (change.canRevert) {
        actions.append(button("Revert", "link-button", () => revertChange(change), "Put this file back the way it was before this task"));
      }
      if (desktop && change.status !== "deleted") {
        actions.append(button("Open", "link-button", () => desktop.openPath(change.path).catch(reportError), "Open with the default app"));
      }
      header.append(actions);
      const toggle = () => {
        if (wb.expanded.has(id)) wb.expanded.delete(id);
        else wb.expanded.add(id);
        renderChanges();
      };
      header.addEventListener("click", toggle);
      header.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          toggle();
        }
      });
      item.append(header);
      if (wb.expanded.has(id) && change.diff) item.append(diffNode(change.diff));
      el.changeList.append(item);
    }

    const canCommit = isRepo && Boolean(state.activeSessionId);
    el.commitBox.classList.toggle("hidden", !canCommit);
    if (canCommit) {
      el.commitMessage.placeholder = workspace.worktree
        ? "Commit message (commits everything in the worktree)"
        : "Commit message (commits only this task's files)";
    }
    const hasWorktree = Boolean(workspace?.worktree && workspace.worktree.exists !== false);
    el.worktreeActions.classList.toggle("hidden", !hasWorktree);
    if (hasWorktree) {
      el.mergeButton.textContent = `Merge into ${workspace.worktree.base}`;
    }
  }

  function reportError(error) {
    showToast(error.message || String(error), "error");
  }

  async function revertChange(change) {
    if (!window.confirm(`Put ${change.display} back the way it was before this task?`)) return;
    try {
      await api(`/api/sessions/${state.activeSessionId}/changes/revert`, {
        method: "POST",
        body: JSON.stringify({ key: change.key }),
      });
      showToast(`Reverted ${change.display}`);
      await loadChanges();
    } catch (error) {
      reportError(error);
    }
  }

  el.commitBox.addEventListener("submit", async (event) => {
    event.preventDefault();
    const message = el.commitMessage.value.trim();
    if (!message) {
      el.commitMessage.focus();
      return;
    }
    el.commitButton.disabled = true;
    try {
      const result = await api(`/api/sessions/${state.activeSessionId}/commit`, {
        method: "POST",
        body: JSON.stringify({ message }),
      });
      el.commitMessage.value = "";
      showToast(`Committed ${result.commit}`);
      await refreshInspector({ force: true });
    } catch (error) {
      reportError(error);
    } finally {
      el.commitButton.disabled = false;
    }
  });

  el.mergeButton.addEventListener("click", async () => {
    const worktree = wb.workspace?.worktree;
    if (!worktree) return;
    if (!window.confirm(`Merge ${worktree.branch} into ${worktree.base} in the project folder?`)) return;
    try {
      const result = await api(`/api/sessions/${state.activeSessionId}/worktree/merge`, {
        method: "POST",
        body: "{}",
      });
      showToast(`Merged ${result.merged} commit${result.merged === 1 ? "" : "s"} into ${worktree.base}`);
      await refreshInspector({ force: true });
    } catch (error) {
      reportError(error);
    }
  });

  el.removeWorktreeButton.addEventListener("click", async () => {
    const worktree = wb.workspace?.worktree;
    if (!worktree) return;
    const unmerged = worktree.ahead > 0 || worktree.dirty > 0;
    const warning = unmerged
      ? `\n\nIt has ${worktree.ahead} unmerged commit(s) and ${worktree.dirty} uncommitted file(s). They will be deleted.`
      : "";
    if (
      !window.confirm(
        `Remove the worktree folder and its branch ${worktree.branch}? The conversation is kept, and continues in the project folder.${warning}`,
      )
    ) {
      return;
    }
    try {
      await api(`/api/sessions/${state.activeSessionId}/worktree/remove`, {
        method: "POST",
        body: JSON.stringify({ force: unmerged }),
      });
      showToast("Worktree removed");
      closeTerminalFor(worktree.path);
      await ctx.refreshBootstrap();
      await refreshInspector({ force: true });
    } catch (error) {
      reportError(error);
    }
  });

  for (const node of el.scopeSwitch.querySelectorAll("[data-scope]")) {
    node.addEventListener("click", () => {
      wb.scope = node.dataset.scope;
      wb.expanded.clear();
      loadChanges();
    });
  }

  // ---- Files

  async function renderFileRoot() {
    const workspace = wb.workspace;
    el.fileRoot.replaceChildren();
    el.fileTree.replaceChildren();
    if (!workspace) {
      el.fileTree.append(element("p", "empty-note", "Pick a project to browse its files."));
      return;
    }
    el.fileRoot.append(element("code", null, workspace.cwd));
    if (wb.previewPath) {
      showPreview(wb.previewPath);
      return;
    }
    el.filePreview.classList.add("hidden");
    el.fileTree.classList.remove("hidden");
    await renderDirectory(el.fileTree, "", 0);
  }

  async function renderDirectory(container, relative, depth) {
    const root = wb.workspace?.cwd;
    let listing;
    try {
      listing = await api(
        `/api/fs/list?root=${encodeURIComponent(root)}&path=${encodeURIComponent(relative)}`,
      );
    } catch (error) {
      container.append(element("p", "empty-note", error.message));
      return;
    }
    for (const item of listing.items) {
      const row = element("button", `file-row ${item.isDirectory ? "dir" : "file"}${item.heavy ? " heavy" : ""}`);
      row.type = "button";
      row.style.paddingLeft = `${10 + depth * 14}px`;
      row.append(element("span", "file-glyph", item.isDirectory ? "▸" : "·"), element("span", "file-name", item.name));
      row.title = item.path;
      container.append(row);
      if (item.isDirectory) {
        const children = element("div", "file-children hidden");
        container.append(children);
        let loaded = false;
        row.addEventListener("click", async () => {
          const opening = children.classList.contains("hidden");
          children.classList.toggle("hidden", !opening);
          row.querySelector(".file-glyph").textContent = opening ? "▾" : "▸";
          if (opening && !loaded) {
            loaded = true;
            await renderDirectory(children, item.path, depth + 1);
          }
        });
      } else {
        row.addEventListener("click", () => showPreview(item.path));
      }
    }
    if (!listing.items.length) container.append(element("p", "empty-note", "Empty folder"));
  }

  async function showPreview(relative) {
    const root = wb.workspace?.cwd;
    wb.previewPath = relative;
    el.fileTree.classList.add("hidden");
    el.filePreview.classList.remove("hidden");
    el.filePreviewName.textContent = relative;
    el.filePreviewBody.textContent = "Loading…";
    try {
      const preview = await api(
        `/api/fs/read?root=${encodeURIComponent(root)}&path=${encodeURIComponent(relative)}`,
      );
      el.filePreview.dataset.absolute = preview.path;
      el.filePreviewBody.textContent = preview.binary
        ? "Binary file: no preview."
        : `${preview.content}${preview.truncated ? "\n\n… preview truncated …" : ""}`;
    } catch (error) {
      el.filePreviewBody.textContent = error.message;
    }
  }

  el.filePreviewBack.addEventListener("click", () => {
    wb.previewPath = null;
    renderFileRoot();
  });
  el.fileMention.addEventListener("click", () => {
    if (wb.previewPath) ctx.insertText(`@${wb.previewPath} `);
  });
  el.fileOpen.addEventListener("click", () => {
    const target = el.filePreview.dataset.absolute;
    if (desktop && target) desktop.openPath(target).catch(reportError);
  });

  for (const node of document.querySelectorAll("[data-inspector-tab]")) {
    node.addEventListener("click", () => selectTab(node.dataset.inspectorTab));
  }
  el.inspectorToggle.addEventListener("click", () => setInspector(!inspectorOpen()));
  el.inspectorRefresh.addEventListener("click", () => {
    wb.previewPath = wb.tab === "files" ? wb.previewPath : null;
    refreshInspector({ force: true });
  });

  // ---------------------------------------------------------------------------
  // Terminal: one shell per folder, kept alive while you switch tasks.

  async function loadXterm() {
    if (wb.xterm) return wb.xterm;
    const [{ Terminal }, { FitAddon }] = await Promise.all([
      import("/vendor/xterm.mjs"),
      import("/vendor/addon-fit.mjs"),
    ]);
    wb.xterm = { Terminal, FitAddon };
    return wb.xterm;
  }

  function terminalTheme() {
    return {
      background: cssVar("--surface-subtle") || "#161b22",
      foreground: cssVar("--text") || "#e6edf3",
      cursor: cssVar("--accent") || "#58a6ff",
      selectionBackground: cssVar("--accent-soft") || "#13233a",
    };
  }

  if (desktop) {
    desktop.term.onData((id, data) => {
      for (const entry of wb.terminals.values()) {
        if (entry.id === id) entry.term.write(data);
      }
    });
    desktop.term.onExit((id) => {
      for (const entry of wb.terminals.values()) {
        if (entry.id === id) {
          entry.alive = false;
          entry.term.write("\r\n\x1b[2m[shell exited, use New shell to start another]\x1b[0m\r\n");
        }
      }
    });
  }

  function terminalOpen() {
    return !el.terminalPanel.classList.contains("hidden");
  }

  async function showTerminal() {
    if (!desktop) {
      showToast("The terminal is part of the desktop app.");
      return;
    }
    el.terminalPanel.classList.remove("hidden");
    el.terminalToggle.setAttribute("aria-pressed", "true");
    document.body.classList.add("terminal-open");
    const workspace = await loadWorkspace();
    const cwd = workspace?.cwd || "";
    await attachTerminal(cwd);
  }

  function hideTerminal() {
    el.terminalPanel.classList.add("hidden");
    el.terminalToggle.setAttribute("aria-pressed", "false");
    document.body.classList.remove("terminal-open");
  }

  async function attachTerminal(cwd, { fresh = false } = {}) {
    const { Terminal, FitAddon } = await loadXterm();
    let entry = wb.terminals.get(cwd);
    if (entry && fresh) {
      closeTerminalFor(cwd);
      entry = null;
    }
    if (!entry) {
      const host = element("div", "terminal-instance");
      el.terminalHost.append(host);
      const term = new Terminal({
        fontFamily: 'Cascadia Mono, Consolas, "SF Mono", Menlo, monospace',
        fontSize: 13,
        cursorBlink: true,
        theme: terminalTheme(),
        scrollback: 5000,
      });
      const fit = new FitAddon();
      term.loadAddon(fit);
      term.open(host);
      entry = { id: null, term, fit, host, alive: true };
      wb.terminals.set(cwd, entry);
      fit.fit();
      const created = await desktop.term.create({ cwd, cols: term.cols, rows: term.rows });
      entry.id = created.id;
      term.onData((data) => {
        if (entry.alive) desktop.term.write(entry.id, data);
      });
      term.onResize(({ cols, rows }) => {
        if (entry.alive) desktop.term.resize(entry.id, cols, rows);
      });
    }
    for (const other of wb.terminals.values()) {
      other.host.classList.toggle("hidden", other !== entry);
    }
    wb.activeTerminal = entry;
    el.terminalTitle.textContent = cwd || "Terminal";
    requestAnimationFrame(() => {
      entry.fit.fit();
      entry.term.focus();
    });
  }

  function closeTerminalFor(cwd) {
    const entry = wb.terminals.get(cwd);
    if (!entry) return;
    if (entry.id && entry.alive) desktop?.term.kill(entry.id);
    entry.term.dispose();
    entry.host.remove();
    wb.terminals.delete(cwd);
  }

  el.terminalToggle.addEventListener("click", () => (terminalOpen() ? hideTerminal() : showTerminal()));
  el.terminalClose.addEventListener("click", hideTerminal);
  el.terminalNew.addEventListener("click", async () => {
    const cwd = wb.workspace?.cwd || "";
    await attachTerminal(cwd, { fresh: true });
  });

  new ResizeObserver(() => {
    if (terminalOpen()) wb.activeTerminal?.fit.fit();
  }).observe(el.terminalHost);

  // ---------------------------------------------------------------------------
  // Resizers

  function dragResize(handle, { onMove, onEnd }) {
    handle.addEventListener("pointerdown", (event) => {
      event.preventDefault();
      handle.setPointerCapture(event.pointerId);
      document.body.classList.add("dragging");
      const move = (moveEvent) => onMove(moveEvent);
      const up = () => {
        handle.removeEventListener("pointermove", move);
        handle.removeEventListener("pointerup", up);
        document.body.classList.remove("dragging");
        onEnd?.();
      };
      handle.addEventListener("pointermove", move);
      handle.addEventListener("pointerup", up);
    });
  }

  function setInspectorWidth(width) {
    const clamped = Math.round(Math.min(Math.max(width, 300), Math.max(320, window.innerWidth * 0.6)));
    document.documentElement.style.setProperty("--inspector-width", `${clamped}px`);
    return clamped;
  }
  let inspectorWidth = setInspectorWidth(Number(localStorage.getItem(INSPECTOR_WIDTH_KEY)) || 420);
  dragResize(el.inspectorResizer, {
    onMove: (event) => {
      inspectorWidth = setInspectorWidth(window.innerWidth - event.clientX);
    },
    onEnd: () => localStorage.setItem(INSPECTOR_WIDTH_KEY, String(inspectorWidth)),
  });

  function setTerminalHeight(height) {
    const clamped = Math.round(Math.min(Math.max(height, 120), window.innerHeight * 0.7));
    document.documentElement.style.setProperty("--terminal-height", `${clamped}px`);
    return clamped;
  }
  let terminalHeight = setTerminalHeight(Number(localStorage.getItem(TERMINAL_HEIGHT_KEY)) || 260);
  dragResize(el.terminalResizer, {
    onMove: (event) => {
      const bottom = el.terminalPanel.getBoundingClientRect().bottom;
      terminalHeight = setTerminalHeight(bottom - event.clientY);
    },
    onEnd: () => localStorage.setItem(TERMINAL_HEIGHT_KEY, String(terminalHeight)),
  });

  document.addEventListener("keydown", (event) => {
    if (event.ctrlKey && !event.shiftKey && event.key === "`") {
      event.preventDefault();
      terminalOpen() ? hideTerminal() : showTerminal();
    } else if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "e") {
      event.preventDefault();
      setInspector(!inspectorOpen());
    }
  });

  // ---------------------------------------------------------------------------
  // Hooks called from app.js

  // "Done" means "finished since you last looked", so it only clears when the
  // window is actually in front of you, not when a background refresh
  // re-renders the open task.
  function markSeen() {
    if (state.activeSessionId && document.hasFocus() && wb.finished.delete(state.activeSessionId)) {
      renderTasks();
    }
  }
  window.addEventListener("focus", markSeen);

  const activeChanged = debounce(async () => {
    markSeen();
    await refreshInspector();
    if (terminalOpen() && wb.workspace?.cwd !== undefined) {
      const cwd = wb.workspace?.cwd || "";
      if (wb.activeTerminal !== wb.terminals.get(cwd)) attachTerminal(cwd);
    }
    renderTasks();
  }, 60);

  function claudeEvent({ sessionId, event }) {
    if (event.type === "session.idle" || event.type === "session.error") {
      const failed = event.type === "session.error";
      const looking = sessionId === state.activeSessionId && document.hasFocus();
      if (!looking || failed) wb.finished.set(sessionId, failed ? "failed" : "done");
    }
    if (event.type === "session.running") wb.finished.delete(sessionId);
    if (
      sessionId === state.activeSessionId &&
      (event.type === "tool.end" || event.type === "session.idle")
    ) {
      refreshSoon();
    }
    // The first event of a brand-new task is when its workspace becomes known.
    if (sessionId === state.activeSessionId && !wb.workspace) refreshSoon();
    queueMicrotask(renderTasks);
  }

  function streamPayload(payload) {
    if (payload.type === "connected") {
      wb.permissions.clear();
    } else if (payload.type === "permission-request") {
      if (!wb.permissions.has(payload.sessionId)) wb.permissions.set(payload.sessionId, new Set());
      wb.permissions.get(payload.sessionId).add(payload.requestId);
    } else if (payload.type === "permission-resolved") {
      for (const [sessionId, requests] of wb.permissions) {
        requests.delete(payload.requestId);
        if (!requests.size) wb.permissions.delete(sessionId);
      }
    } else if (payload.type !== "watch-changed" && payload.type !== "watch-released") {
      return;
    }
    queueMicrotask(renderTasks);
  }

  /** Read by sendMessage: should the new task get its own worktree? */
  function wantsWorktree() {
    const wanted =
      !state.activeSessionId &&
      !el.worktreeToggle.classList.contains("hidden") &&
      el.worktreeToggle.getAttribute("aria-pressed") === "true";
    // Creating it, copying files and any setup command happen before the
    // first message is sent, which can take a moment.
    if (wanted) showToast("Creating the worktree and setting it up…");
    return wanted;
  }

  function permissionLabel(sessionId) {
    if (!sessionId || sessionId === state.activeSessionId) return "";
    return titleFor(sessionId);
  }

  setInspector(localStorage.getItem(INSPECTOR_KEY) === "1");

  return {
    activeChanged,
    claudeEvent,
    streamPayload,
    renderTasks,
    wantsWorktree,
    permissionLabel,
    refreshWorkspace: () => loadWorkspace({ force: true }),
  };
}
