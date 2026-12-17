import assert from "node:assert/strict";
import test from "node:test";
import { defaultShellTimeoutMs, describeStep } from "../src/step-insight.mjs";

const env = {};

test("the search that looked frozen is explained, with its limit", () => {
  // The command from the session that sat for 89 seconds with no word of why.
  const step = describeStep(
    "Bash",
    {
      command:
        "cd /c/Users/mghur/.claude; grep -rlI -iE 'G:[\\\\/]+claude|/g/claude' --include='*.json' . 2>/dev/null | grep -v '/projects/' | head -30",
      description: "Find config files that mention G drive project paths",
    },
    env,
  );
  assert.equal(step.summary, "Find config files that mention G drive project paths");
  assert.match(step.note, /Claude Code history/);
  assert.match(step.note, /can take minutes/);
  assert.equal(step.limitMs, 120000);
  assert.equal(step.expectedMs, null);
});

test("a recursive listing of a whole drive names the drive", () => {
  const step = describeStep("PowerShell", { command: "Get-ChildItem G:\\ -Recurse -Filter *.md" }, env);
  assert.match(step.note, /a whole drive/);
});

test("a plain listing is not called a search", () => {
  const step = describeStep("PowerShell", { command: "Get-ChildItem G:\\ -Force" }, env);
  assert.doesNotMatch(step.note, /Searching/);
});

test("a sleep has an exact length", () => {
  assert.equal(describeStep("PowerShell", { command: "Start-Sleep -Seconds 9" }, env).expectedMs, 9000);
  assert.equal(describeStep("Bash", { command: "sleep 5 && echo hi" }, env).expectedMs, 5000);
});

test("the limit follows the call's own timeout, then the setting, capped at 10 minutes", () => {
  assert.equal(describeStep("Bash", { command: "npm test", timeout: 300000 }, env).limitMs, 300000);
  assert.equal(describeStep("Bash", { command: "npm test", timeout: 9e9 }, env).limitMs, 600000);
  assert.equal(defaultShellTimeoutMs({ BASH_DEFAULT_TIMEOUT_MS: "240000" }), 240000);
  assert.equal(defaultShellTimeoutMs({ BASH_DEFAULT_TIMEOUT_MS: "9999999" }), 600000);
  assert.equal(defaultShellTimeoutMs({}), 120000);
});

test("a background command has no limit to wait for", () => {
  const step = describeStep("Bash", { command: "npm run dev", run_in_background: true }, env);
  assert.equal(step.limitMs, null);
  assert.match(step.note, /background/);
});

test("common slow commands get a reason", () => {
  assert.match(describeStep("Bash", { command: "npm install" }, env).note, /Installing packages/);
  assert.match(describeStep("Bash", { command: "./gradlew bundleRelease" }, env).note, /Building/);
  assert.match(describeStep("Bash", { command: "node --test" }, env).note, /tests/);
  assert.match(describeStep("Bash", { command: "git push origin main" }, env).note, /network/);
  assert.match(describeStep("Bash", { command: "robocopy G:\\a G:\\b /E" }, env).note, /Copying/);
});

test("non-shell tools get a note but no limit", () => {
  const agent = describeStep("Agent", { description: "Survey the repo", prompt: "..." }, env);
  assert.equal(agent.summary, "Survey the repo");
  assert.match(agent.note, /several minutes/);
  assert.equal(agent.limitMs, null);
  assert.match(describeStep("WebFetch", { url: "https://example.com" }, env).note, /web/);
  assert.equal(describeStep("Read", { file_path: "C:\\x.txt" }, env).summary, "");
});
