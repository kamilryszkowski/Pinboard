#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const home = os.homedir();
const force = process.argv.includes("--force");

const skillSourceDir = path.join(repoRoot, "skills", "pinboard");
const cliBinSource = path.join(repoRoot, "bin", "pinboard.mjs");

let hadConflicts = false;

/**
 * Safely links `linkPath -> target` WITHOUT overwriting or deleting any pre-existing
 * file, directory, or foreign symlink unless `--force` is explicitly provided.
 * Only adds the `pinboard` entry inside parent skill folders — never touches other skills.
 */
function safeSymlink(target, linkPath, label) {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  const resolvedTarget = path.resolve(target);

  let existingStat = null;
  try {
    existingStat = fs.lstatSync(linkPath);
  } catch {
    // Does not exist yet — safe to create
  }

  if (existingStat) {
    if (existingStat.isSymbolicLink()) {
      const currentLinkTarget = path.resolve(path.dirname(linkPath), fs.readlinkSync(linkPath));
      if (currentLinkTarget === resolvedTarget) {
        console.log(`✓ Already linked ${label}: ${linkPath} -> ${resolvedTarget}`);
        return;
      }
      if (!force) {
        hadConflicts = true;
        console.warn(
          `! Skipped ${label}: ${linkPath} already points to ${currentLinkTarget} (re-run with --force to replace this symlink)`
        );
        return;
      }
      fs.unlinkSync(linkPath);
    } else {
      // Real file or directory — NEVER delete automatically
      if (!force) {
        hadConflicts = true;
        console.warn(
          `! Skipped ${label}: ${linkPath} already exists (${
            existingStat.isDirectory() ? "directory" : "file"
          }). Existing files were preserved. Remove/rename it manually or re-run with --force to replace.`
        );
        return;
      }
      if (existingStat.isDirectory()) {
        fs.rmSync(linkPath, { recursive: true, force: true });
      } else {
        fs.unlinkSync(linkPath);
      }
    }
  }

  fs.symlinkSync(resolvedTarget, linkPath);
  console.log(`✓ Linked ${label}: ${linkPath} -> ${resolvedTarget}`);
}

// 1. Add only the `pinboard` skill entry inside Antigravity / Codex / Claude skill folders
const skillTargets = [
  path.join(home, ".agents", "skills", "pinboard"),
  path.join(home, ".codex", "skills", "pinboard"),
];

if (fs.existsSync(path.join(home, ".claude"))) {
  skillTargets.push(path.join(home, ".claude", "skills", "pinboard"));
}

for (const dest of skillTargets) {
  safeSymlink(skillSourceDir, dest, "skill");
}

// 2. Link global `pinboard` CLI binary into ~/.local/bin/pinboard (on PATH)
const localBinLink = path.join(home, ".local", "bin", "pinboard");
fs.chmodSync(cliBinSource, 0o755);
safeSymlink(cliBinSource, localBinLink, "CLI");

if (hadConflicts) {
  console.warn(
    "\nCompleted with skipped paths above. Existing files were left untouched. Inspect them or re-run with `--force` to replace."
  );
  process.exitCode = 1;
} else {
  console.log("\nDone! Try running: pinboard status");
}
