import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureDataDirs, getBaseUrl, getConfig, type PinboardConfig } from "../server/config.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export interface HealthResponse {
  ok: boolean;
  name: string;
  version: string;
  pid: number;
  port: number;
  homeDir: string;
}

export async function checkHealth(config: PinboardConfig): Promise<HealthResponse | null> {
  const url = `${getBaseUrl(config)}/api/health`;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1200);
    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) return null;
    const data = (await res.json()) as HealthResponse;
    return data.ok && data.name === "pinboard" ? data : null;
  } catch {
    return null;
  }
}

function resolveServerEntry(): string {
  // When bundled to dist/cli.js, server is dist/server.js
  const sibling = path.resolve(__dirname, "server.js");
  if (fs.existsSync(sibling)) return sibling;
  const distCandidate = path.resolve(__dirname, "../../dist/server.js");
  if (fs.existsSync(distCandidate)) return distCandidate;
  throw new Error(`Could not locate dist/server.js (checked ${sibling} and ${distCandidate}). Run \`pnpm build\` first.`);
}

export async function ensureServerRunning(config = getConfig()): Promise<{
  health: HealthResponse;
  started: boolean;
  url: string;
}> {
  const existing = await checkHealth(config);
  if (existing) {
    return { health: existing, started: false, url: getBaseUrl(config) };
  }

  ensureDataDirs(config);
  const serverEntry = resolveServerEntry();
  const logFd = fs.openSync(config.logFile, "a");

  const child = spawn(process.execPath, [serverEntry], {
    detached: true,
    stdio: ["ignore", logFd, logFd],
    env: {
      ...process.env,
      PINBOARD_HOME: config.homeDir,
      PINBOARD_PORT: String(config.port),
      PINBOARD_HOST: config.host,
    },
  });
  child.unref();
  fs.closeSync(logFd);

  // Poll until healthy (up to 6s)
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    const health = await checkHealth(config);
    if (health) {
      return { health, started: true, url: getBaseUrl(config) };
    }
    await new Promise((r) => setTimeout(r, 120));
  }

  throw new Error(
    `Pinboard server failed to start on ${getBaseUrl(config)}. Check logs at ${config.logFile}`
  );
}

export async function stopServer(config = getConfig()): Promise<{ stopped: boolean; pid?: number }> {
  const health = await checkHealth(config);
  let pid = health?.pid;

  if (!pid && fs.existsSync(config.pidFile)) {
    try {
      const state = JSON.parse(fs.readFileSync(config.pidFile, "utf8")) as { pid?: number };
      pid = state.pid;
    } catch {
      // ignore
    }
  }

  if (!pid) return { stopped: false };

  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return { stopped: false, pid };
  }

  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const stillUp = await checkHealth(config);
    if (!stillUp) return { stopped: true, pid };
    await new Promise((r) => setTimeout(r, 100));
  }

  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // ignore
  }
  return { stopped: true, pid };
}

export async function apiRequest<T>(
  config: PinboardConfig,
  endpoint: string,
  init?: RequestInit
): Promise<T> {
  await ensureServerRunning(config);
  const url = `${getBaseUrl(config)}${endpoint}`;
  const res = await fetch(url, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers || {}),
    },
  });

  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }

  if (!res.ok) {
    const msg =
      typeof parsed === "object" && parsed && "error" in parsed
        ? String((parsed as { error: string }).error)
        : `HTTP ${res.status}: ${text}`;
    throw new Error(msg);
  }

  return parsed as T;
}
