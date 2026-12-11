#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const home = os.homedir();

const skillSourceDir = path.join(repoRoot, "skills", "pinboard");
const cliBinSource = path.join(repoRoot, "bin", "pinboard.mjs");

function ensureSymlink(target, linkPath) {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  try {
    const stat = fs.lstatSync(linkPath);
    if (stat.isSymbolicLink() || stat.isFile()) {
      fs.unlinkSync(linkPath);
    } else if (stat.isDirectory()) {
      fs.rmSync(linkPath, { recursive: true, force: true });
    }
  } catch {
    // does not exist
  }
  fs.symlinkSync(target, linkPath);
}

// 1. Install skill for Antigravity (~/.agents/skills/pinboard) and Codex (~/.codex/skills/pinboard)
const skillTargets = [
  path.join(home, ".agents", "skills", "pinboard"),
  path.join(home, ".codex", "skills", "pinboard"),
];

// Also install for Claude Code if ~/.claude exists
if (fs.existsSync(path.join(home, ".claude"))) {
  skillTargets.push(path.join(home, ".claude", "skills", "pinboard"));
}

for (const dest of skillTargets) {
  ensureSymlink(skillSourceDir, dest);
  console.log(`✓ Linked skill: ${dest} -> ${skillSourceDir}`);
}

// 2. Link global `pinboard` CLI binary into ~/.local/bin/pinboard (on PATH)
const localBinLink = path.join(home, ".local", "bin", "pinboard");
fs.chmodSync(cliBinSource, 0o755);
ensureSymlink(cliBinSource, localBinLink);
console.log(`✓ Linked CLI:   ${localBinLink} -> ${cliBinSource}`);

console.log("\nDone! Try running: pinboard status");
