#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const home = os.homedir();
const force = process.argv.includes("--force");

const pinboardHome = process.env.PINBOARD_HOME
  ? path.resolve(process.env.PINBOARD_HOME)
  : path.join(home, ".pinboard");
const installRoot = path.join(pinboardHome, "install");

const requiredBuildFiles = [
  path.join(repoRoot, "dist", "cli.js"),
  path.join(repoRoot, "dist", "server.js"),
  path.join(repoRoot, "dist", "web", "index.html"),
];
for (const file of requiredBuildFiles) {
  if (!fs.existsSync(file)) {
    console.error(`Build output missing: ${file}\nRun "pnpm build" before "pnpm install:global".`);
    process.exit(1);
  }
}

/**
 * Installs a self-contained runtime copy into `~/.pinboard/install` so deleting
 * the cloned repository later does not break the installed CLI or agent skills.
 */
function installStandaloneRuntime() {
  fs.mkdirSync(pinboardHome, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(pinboardHome, 0o700);
  } catch {
    // ignore on platforms without POSIX chmod
  }

  const stageDir = path.join(pinboardHome, `.install-stage-${process.pid}-${Date.now()}`);
  const backupDir = path.join(pinboardHome, `.install-backup-${process.pid}-${Date.now()}`);

  try {
    fs.mkdirSync(stageDir, { recursive: true });
    fs.cpSync(path.join(repoRoot, "bin"), path.join(stageDir, "bin"), { recursive: true });
    fs.cpSync(path.join(repoRoot, "dist"), path.join(stageDir, "dist"), { recursive: true });
    fs.cpSync(path.join(repoRoot, "skills"), path.join(stageDir, "skills"), { recursive: true });

    for (const metaFile of ["package.json", "LICENSE", "THIRD_PARTY_NOTICES.md"]) {
      const src = path.join(repoRoot, metaFile);
      if (fs.existsSync(src)) {
        fs.cpSync(src, path.join(stageDir, metaFile));
      }
    }

    fs.chmodSync(path.join(stageDir, "bin", "pinboard.mjs"), 0o755);

    const hadExisting = fs.existsSync(installRoot);
    if (hadExisting) {
      fs.renameSync(installRoot, backupDir);
    }
    try {
      fs.renameSync(stageDir, installRoot);
    } catch (err) {
      if (hadExisting && fs.existsSync(backupDir)) {
        fs.renameSync(backupDir, installRoot);
      }
      throw err;
    }
    if (hadExisting && fs.existsSync(backupDir)) {
      fs.rmSync(backupDir, { recursive: true, force: true });
    }
  } catch (err) {
    if (fs.existsSync(stageDir)) {
      fs.rmSync(stageDir, { recursive: true, force: true });
    }
    throw err;
  }

  console.log(`✓ Installed standalone runtime: ${installRoot}`);
}

installStandaloneRuntime();

const skillSourceDir = path.join(installRoot, "skills", "pinboard");
const cliBinSource = path.join(installRoot, "bin", "pinboard.mjs");
const legacySkillSourceDir = path.resolve(repoRoot, "skills", "pinboard");
const legacyCliBinSource = path.resolve(repoRoot, "bin", "pinboard.mjs");

let hadConflicts = false;

function createSymlinkCrossPlatform(target, linkPath, isDir) {
  fs.symlinkSync(target, linkPath, isDir && process.platform === "win32" ? "junction" : undefined);
}

/**
 * Safely links `linkPath -> target` WITHOUT overwriting or deleting any pre-existing
 * file, directory, or foreign symlink unless `--force` is explicitly provided.
 * Only adds the `pinboard` entry inside parent skill folders — never touches other skills.
 * Smoothly upgrades a symlink that previously pointed directly to this repo checkout.
 */
function safeSymlink(target, linkPath, label, previousManagedTargets = [], isDir = false) {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  const resolvedTarget = path.resolve(target);
  const resolvedPrevious = new Set(previousManagedTargets.map((p) => path.resolve(p)));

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
      if (resolvedPrevious.has(currentLinkTarget)) {
        fs.unlinkSync(linkPath);
        createSymlinkCrossPlatform(resolvedTarget, linkPath, isDir);
        console.log(`✓ Migrated ${label}: ${linkPath} -> ${resolvedTarget}`);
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

  createSymlinkCrossPlatform(resolvedTarget, linkPath, isDir);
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
  safeSymlink(skillSourceDir, dest, "skill", [legacySkillSourceDir], true);
}

// 2. Link global `pinboard` CLI binary into ~/.local/bin/pinboard (on PATH)
const localBinDir = path.join(home, ".local", "bin");
const localBinLink = path.join(localBinDir, "pinboard");
safeSymlink(cliBinSource, localBinLink, "CLI", [legacyCliBinSource], false);

const pathEntries = (process.env.PATH || "").split(path.delimiter).map((p) => path.resolve(p));
const localBinOnPath = pathEntries.includes(path.resolve(localBinDir));

if (hadConflicts) {
  console.warn(
    "\nCompleted with skipped paths above. Existing files were left untouched. Inspect them or re-run with `--force` to replace."
  );
  process.exitCode = 1;
} else {
  console.log(
    "\nDone! Installed standalone runtime (safe to delete this clone).\nTry: pinboard status (if already running, restart with: pinboard stop && pinboard start)"
  );
  if (!localBinOnPath && process.platform !== "win32") {
    console.log(
      `\nNote: ${localBinDir} is not currently in your PATH.\nAdd this to your shell profile (~/.zshrc or ~/.bashrc):\n  export PATH="$HOME/.local/bin:$PATH"`
    );
  }
}
