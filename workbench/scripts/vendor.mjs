// Run before every start. Copies the terminal's browser files into public/vendor
// (the server only serves public/), and fetches Electron's binary if npm skipped
// its install step, which it can do silently.

import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const vendor = path.join(root, "public", "vendor");
mkdirSync(vendor, { recursive: true });

const files = [
  ["@xterm/xterm/lib/xterm.mjs", "xterm.mjs"],
  ["@xterm/xterm/css/xterm.css", "xterm.css"],
  ["@xterm/addon-fit/lib/addon-fit.mjs", "addon-fit.mjs"],
];
for (const [source, target] of files) {
  copyFileSync(path.join(root, "node_modules", source), path.join(vendor, target));
}

const electronPath = path.join(root, "node_modules", "electron", "path.txt");
if (!existsSync(electronPath)) {
  console.log("Downloading Electron (first run only)…");
  execFileSync(process.execPath, [path.join(root, "node_modules", "electron", "install.js")], {
    stdio: "inherit",
  });
}
