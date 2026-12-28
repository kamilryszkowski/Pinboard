#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const nodeMajor = Number.parseInt(process.versions.node.split(".")[0] || "0", 10);
if (Number.isNaN(nodeMajor) || nodeMajor < 24) {
  console.error(
    `Pinboard requires Node.js >= 24 (found v${process.versions.node}). Please upgrade Node.js and try again.`
  );
  process.exit(1);
}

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

const MANAGED_TOP_ENTRIES = new Set([
  "bin",
  "dist",
  "skills",
  "package.json",
  "LICENSE",
  "THIRD_PARTY_NOTICES.md",
  ".pinboard-runtime.json",
]);

function walkRelativeEntries(rootDir, relPrefix = "") {
  const results = [];
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    const full = path.join(rootDir, entry.name);
    if (entry.isSymbolicLink()) {
      results.push({ rel, kind: "symlink" });
    } else if (entry.isDirectory()) {
      results.push({ rel, kind: "dir" });
      results.push(...walkRelativeEntries(full, rel));
    } else {
      results.push({ rel, kind: "file" });
    }
  }
  return results;
}

const LEGACY_DIST_FILE_RE =
  /^dist\/(?:cli\.js(?:\.map)?|server\.js(?:\.map)?|web\/(?:index\.html|favicon\.svg|apple-touch-icon\.png|assets\/index-[A-Za-z0-9_-]+\.(?:js|css)(?:\.map)?))$/;
const LEGACY_ALLOWED_DIRS = new Set([
  "bin",
  "dist",
  "dist/web",
  "dist/web/assets",
  "skills",
  "skills/pinboard",
]);

/**
 * Verifies an existing `installRoot` contains ONLY Pinboard-managed runtime files
 * so we NEVER silently delete unrelated user files without `--force`.
 */
function inspectExistingInstallRoot(dir) {
  let stat = null;
  try {
    stat = fs.lstatSync(dir);
  } catch {
    return { exists: false, managed: true, unexpected: [] };
  }

  if (stat.isSymbolicLink()) {
    return { exists: true, managed: false, kind: "symlink", unexpected: [dir] };
  }
  if (!stat.isDirectory()) {
    return { exists: true, managed: false, kind: "file", unexpected: [dir] };
  }

  const topEntries = fs.readdirSync(dir);
  if (topEntries.length === 0) {
    return { exists: true, managed: true, kind: "directory", unexpected: [] };
  }

  const unexpected = [];
  for (const name of topEntries) {
    if (!MANAGED_TOP_ENTRIES.has(name)) {
      unexpected.push(name);
    }
  }

  // Must look like a Pinboard runtime (manifest or bin/pinboard.mjs + dist/cli.js)
  const manifestPath = path.join(dir, ".pinboard-runtime.json");
  let manifestFiles = null;
  let manifestDirs = null;
  if (fs.existsSync(manifestPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      if (parsed?.app === "pinboard" && Array.isArray(parsed.files)) {
        manifestFiles = new Set([...parsed.files, ".pinboard-runtime.json"]);
        manifestDirs = new Set();
        for (const rel of parsed.files) {
          let cur = path.posix.dirname(rel);
          while (cur && cur !== ".") {
            manifestDirs.add(cur);
            cur = path.posix.dirname(cur);
          }
        }
      }
    } catch {
      // corrupt manifest -> treat as unmanaged
    }
  }

  const looksLikeLegacyPinboard =
    fs.existsSync(path.join(dir, "bin", "pinboard.mjs")) &&
    fs.existsSync(path.join(dir, "dist", "cli.js")) &&
    fs.existsSync(path.join(dir, "dist", "server.js"));

  if (!manifestFiles && !looksLikeLegacyPinboard) {
    return {
      exists: true,
      managed: false,
      kind: "directory",
      unexpected: unexpected.length ? unexpected : topEntries,
    };
  }

  const allEntries = walkRelativeEntries(dir);
  for (const entry of allEntries) {
    if (entry.kind === "symlink") {
      unexpected.push(entry.rel);
      continue;
    }
    if (entry.kind === "dir") {
      const allowedDir = manifestDirs ? manifestDirs.has(entry.rel) : LEGACY_ALLOWED_DIRS.has(entry.rel);
      if (!allowedDir) unexpected.push(`${entry.rel}/`);
      continue;
    }
    if (manifestFiles) {
      if (!manifestFiles.has(entry.rel)) unexpected.push(entry.rel);
    } else {
      const allowedLegacy =
        entry.rel === "bin/pinboard.mjs" ||
        entry.rel === "skills/pinboard/SKILL.md" ||
        entry.rel === "package.json" ||
        entry.rel === "LICENSE" ||
        entry.rel === "THIRD_PARTY_NOTICES.md" ||
        LEGACY_DIST_FILE_RE.test(entry.rel);
      if (!allowedLegacy) unexpected.push(entry.rel);
    }
  }

  return {
    exists: true,
    managed: unexpected.length === 0,
    kind: "directory",
    unexpected,
  };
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

  const inspection = inspectExistingInstallRoot(installRoot);
  if (inspection.exists && !inspection.managed && !force) {
    const sample = inspection.unexpected.slice(0, 5).join(", ");
    console.error(
      `! Refusing to overwrite ${installRoot}: found existing non-Pinboard ${inspection.kind || "content"} (${sample}).\nExisting files were left untouched. Move/remove them manually or re-run with --force to replace.`
    );
    process.exit(1);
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

    const stagedFiles = walkRelativeEntries(stageDir)
      .filter((f) => f.kind === "file")
      .map((f) => f.rel)
      .sort();
    fs.writeFileSync(
      path.join(stageDir, ".pinboard-runtime.json"),
      JSON.stringify({ app: "pinboard", files: stagedFiles }, null, 2)
    );

    const hadExisting = inspection.exists;
    if (hadExisting) {
      if (inspection.kind === "symlink") {
        fs.unlinkSync(installRoot);
      } else {
        fs.renameSync(installRoot, backupDir);
      }
    }
    try {
      fs.renameSync(stageDir, installRoot);
    } catch (err) {
      if (hadExisting && inspection.kind !== "symlink" && fs.existsSync(backupDir)) {
        fs.renameSync(backupDir, installRoot);
      }
      throw err;
    }
    if (hadExisting && inspection.kind !== "symlink" && fs.existsSync(backupDir)) {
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
    "\nDone! Installed standalone runtime (safe to delete this clone).\nCheck batch support with pinboard status --json (look for batch-v1).\nRunning servers are unchanged. When idle, restart managed services through their service manager or run pinboard stop && pinboard start for a standalone daemon."
  );
  if (!localBinOnPath && process.platform !== "win32") {
    console.log(
      `\nNote: ${localBinDir} is not currently in your PATH.\nAdd this to your shell profile (~/.zshrc or ~/.bashrc):\n  export PATH="$HOME/.local/bin:$PATH"`
    );
  }
}
