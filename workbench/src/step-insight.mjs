// What a running step is doing, in plain words, and how long it can take.
//
// A clock alone does not help: "Running 1m 30s" does not say whether to wait
// or to stop. Nobody can know in advance how long a search will run, so this
// gives the two things that are actually knowable:
//
//   - expectedMs: an exact length, when the command states one (a sleep).
//   - limitMs: the latest it can run. Claude Code stops a foreground shell
//     command at its timeout (2 minutes unless the call or
//     BASH_DEFAULT_TIMEOUT_MS says otherwise, never more than 10).
//
// and a note saying why this kind of step can be slow, named after what it
// touches ("your Claude Code history", "a whole drive") when that is visible
// in the command.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SHELL_TOOLS = new Set(["Bash", "PowerShell"]);
const DEFAULT_SHELL_TIMEOUT_MS = 120_000;
const MAX_SHELL_TIMEOUT_MS = 600_000;

let settingsEnvCache = null;
function settingsEnv() {
  if (settingsEnvCache) return settingsEnvCache;
  try {
    const file = path.join(os.homedir(), ".claude", "settings.json");
    settingsEnvCache = JSON.parse(fs.readFileSync(file, "utf8"))?.env || {};
  } catch {
    settingsEnvCache = {};
  }
  return settingsEnvCache;
}

export function defaultShellTimeoutMs(env = { ...settingsEnv(), ...process.env }) {
  const configured = Number(env.BASH_DEFAULT_TIMEOUT_MS);
  const max = Number(env.BASH_MAX_TIMEOUT_MS) || MAX_SHELL_TIMEOUT_MS;
  const value = Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_SHELL_TIMEOUT_MS;
  return Math.min(value, max);
}

/** What a search or copy is aimed at, in words, if the command shows it. */
function describeTarget(command) {
  if (/[\\/]\.claude(?![\w.-])/i.test(command) || /(^|[\s;'"])(~|\$HOME)[\\/]\.claude/i.test(command)) {
    return {
      name: "your Claude Code history",
      why: "That folder holds every past chat, often gigabytes of text",
    };
  }
  if (/(^|[\s'"=(])([A-Za-z]:[\\/]?|\/[a-z]\/?)(?=$|[\s'"*)|;])/.test(command)) {
    return { name: "a whole drive", why: "That means every file on the drive" };
  }
  if (/node_modules|android-sdk|\.gradle|\bjdk\b/i.test(command)) {
    return { name: "a dependency or toolchain folder", why: "Those hold tens of thousands of files" };
  }
  return null;
}

function sleepSeconds(command) {
  const match =
    command.match(/Start-Sleep\s+(?:-Seconds\s+|-s\s+)?(\d+(?:\.\d+)?)/i) ||
    command.match(/(?:^|[\s;&|])sleep\s+(\d+(?:\.\d+)?)s?(?=$|[\s;&|])/i) ||
    command.match(/timeout\s+\/t\s+(\d+)/i);
  return match ? Number(match[1]) : null;
}

/** Why a shell command of this shape can take a while. */
function shellNote(command) {
  const recursiveSearch =
    /\b(grep|egrep)\b[^|;]*\s-[a-zA-Z]*[rR]/.test(command) ||
    /\b(rg|ripgrep|findstr\s+\/s|ag)\b/i.test(command) ||
    /\bfind\s+\S/.test(command) ||
    (/\b(Get-ChildItem|gci|dir|ls)\b/i.test(command) && /-Recurse\b|\s-r\b/i.test(command)) ||
    /Select-String[^|]*-Path[^|]*\*\*/i.test(command);
  if (recursiveSearch) {
    const target = describeTarget(command);
    return target
      ? `Searching every file in ${target.name}. ${target.why}, so this can take minutes.`
      : "Searching through a folder and everything inside it. On a big folder this can take minutes.";
  }
  if (/\b(robocopy|xcopy)\b|Copy-Item[^|;]*-Recurse|Move-Item|\bcp\s+-[a-zA-Z]*r|\bmv\s/i.test(command)) {
    const target = describeTarget(command);
    return `Copying or moving files${target ? ` in ${target.name}` : ""}. The time depends on how much there is.`;
  }
  if (/\b(npm|pnpm|yarn)\s+(install|ci|i)\b|\bpip3?\s+install\b|\bdotnet\s+restore\b|\bbundle\s+install\b/i.test(command)) {
    return "Installing packages. Downloads usually take one to a few minutes.";
  }
  if (/\bgradlew?\b|\bassemble|\bbundleRelease\b|\b(npm|pnpm|yarn)\s+run\s+build\b|\bvite\s+build\b|\bcargo\s+build\b|\bdotnet\s+build\b|\btsc\b|\bmsbuild\b/i.test(command)) {
    return "Building the project. Builds usually take one to five minutes.";
  }
  if (/\b(npm|pnpm|yarn)\s+(run\s+)?(test|e2e)\b|\bnode\s+--test\b|\bpytest\b|\bjest\b|\bvitest\b|\bplaywright\b|e2e-[\w-]+\.m?js/i.test(command)) {
    return "Running tests. A full test run can take several minutes.";
  }
  if (/\bgit\s+(clone|fetch|pull|push)\b|\bcurl\b|\bwget\b|Invoke-WebRequest|Invoke-RestMethod/i.test(command)) {
    return "Talking to a server over the network. Speed depends on the connection.";
  }
  return "Running a command. Most finish in a few seconds.";
}

/**
 * @returns {{ summary: string, note: string, limitMs: number|null,
 *             expectedMs: number|null, background: boolean }}
 */
export function describeStep(name, input = {}, env) {
  const description = typeof input?.description === "string" ? input.description.trim() : "";
  if (SHELL_TOOLS.has(name)) {
    const command = String(input?.command || "");
    const background = input?.run_in_background === true;
    const seconds = sleepSeconds(command);
    const timeout = Number(input?.timeout);
    const limitMs = background
      ? null
      : Math.min(
          Number.isFinite(timeout) && timeout > 0 ? timeout : defaultShellTimeoutMs(env),
          MAX_SHELL_TIMEOUT_MS,
        );
    return {
      summary: description,
      note: background
        ? "Started in the background. Claude carries on and checks on it later."
        : seconds !== null
          ? `Waiting ${seconds} seconds on purpose.`
          : shellNote(command),
      limitMs,
      expectedMs: seconds !== null && !background ? seconds * 1000 : null,
      background,
    };
  }
  if (name === "Agent" || name === "Task") {
    return {
      summary: description,
      note: "A helper agent is working on a sub-task. These often take several minutes.",
      limitMs: null,
      expectedMs: null,
      background: false,
    };
  }
  if (name === "WebFetch" || name === "WebSearch") {
    return {
      summary: description,
      note: "Reading the web. Usually under 30 seconds, longer for a slow site.",
      limitMs: null,
      expectedMs: null,
      background: false,
    };
  }
  return {
    summary: description,
    note: "This kind of step usually takes a second or two. If it is slow, the folder may be on a slow or network drive.",
    limitMs: null,
    expectedMs: null,
    background: false,
  };
}
