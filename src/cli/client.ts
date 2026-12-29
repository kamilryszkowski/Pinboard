import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureDataDirs, getBaseUrl, getConfig, type PinboardConfig } from "../server/config.js";
import { validatePublicUrl } from "../shared/utils.js";
import { BATCH_CAPABILITY } from "../shared/version.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export interface HealthResponse {
  ok: boolean;
  name: string;
  version: string;
  capabilities?: string[];
  pid: number;
  port: number;
  homeDir: string;
  publicUrl?: string | null;
}

const cachedServerPublicUrl = new Map<string, string | null>();

export function resolvePublicBaseUrl(
  config: PinboardConfig,
  health?: Pick<HealthResponse, "publicUrl"> | null
): string {
  const envRaw = process.env.PINBOARD_PUBLIC_URL?.trim();
  if (envRaw) {
    return validatePublicUrl(envRaw);
  }
  if (health && typeof health.publicUrl === "string" && health.publicUrl.trim()) {
    return validatePublicUrl(health.publicUrl);
  }
  const cacheKey = `${config.host}:${config.port}`;
  const cached = cachedServerPublicUrl.get(cacheKey);
  if (cached) return cached;
  return getBaseUrl(config);
}

export function setCachedServerPublicUrl(config: PinboardConfig, publicUrl: string | null): void {
  cachedServerPublicUrl.set(`${config.host}:${config.port}`, publicUrl);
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

export function isMatchingInstance(health: HealthResponse, config: PinboardConfig): boolean {
  return path.resolve(health.homeDir) === path.resolve(config.homeDir);
}

function assertMatchingInstance(health: HealthResponse, config: PinboardConfig): void {
  if (!isMatchingInstance(health, config)) {
    throw new Error(
      `Port ${config.port} is already in use by another Pinboard instance (running data dir: ${health.homeDir}, requested: ${config.homeDir}). Stop that instance or choose a different PINBOARD_PORT.`
    );
  }
}

function resolveServerEntry(): string {
  const sibling = path.resolve(__dirname, "server.js");
  if (fs.existsSync(sibling)) return sibling;
  const distCandidate = path.resolve(__dirname, "../../dist/server.js");
  if (fs.existsSync(distCandidate)) return distCandidate;
  throw new Error(
    `Could not locate dist/server.js (checked ${sibling} and ${distCandidate}). Run \`pnpm build\` first.`
  );
}

export async function ensureServerRunning(config = getConfig()): Promise<{
  health: HealthResponse;
  started: boolean;
  url: string;
}> {
  const existing = await checkHealth(config);
  if (existing) {
    assertMatchingInstance(existing, config);
    return { health: existing, started: false, url: getBaseUrl(config) };
  }

  ensureDataDirs(config);
  const serverEntry = resolveServerEntry();
  const logFd = fs.openSync(config.logFile, "a", 0o600);
  try {
    fs.chmodSync(config.logFile, 0o600);
  } catch {
    // ignore on platforms without chmod support
  }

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
  let earlyExitCode: number | null = null;
  let earlyExitSignal: NodeJS.Signals | null = null;
  child.once("exit", (code, signal) => {
    earlyExitCode = code;
    earlyExitSignal = signal;
  });
  child.unref();
  fs.closeSync(logFd);

  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    const health = await checkHealth(config);
    if (health) {
      assertMatchingInstance(health, config);
      return { health, started: true, url: getBaseUrl(config) };
    }
    if (earlyExitCode !== null || earlyExitSignal !== null) {
      throw new Error(
        `Pinboard server exited immediately on ${getBaseUrl(config)} (code=${earlyExitCode ?? earlyExitSignal}). Port ${config.port} may already be in use. Check logs at ${config.logFile}`
      );
    }
    await new Promise((r) => setTimeout(r, 120));
  }

  throw new Error(
    `Pinboard server failed to start on ${getBaseUrl(config)}. Check logs at ${config.logFile}`
  );
}

export async function stopServer(config = getConfig()): Promise<{ stopped: boolean; pid?: number }> {
  const health = await checkHealth(config);
  if (health) {
    assertMatchingInstance(health, config);
  }
  const pid = health?.pid;

  if (!pid) {
    // Server is not responding on this port — clean up stale pidFile if it belongs to this homeDir
    // without risking signaling a recycled PID belonging to an unrelated process.
    if (fs.existsSync(config.pidFile)) {
      try {
        const state = JSON.parse(fs.readFileSync(config.pidFile, "utf8")) as { homeDir?: string };
        if (!state.homeDir || path.resolve(state.homeDir) === path.resolve(config.homeDir)) {
          fs.unlinkSync(config.pidFile);
        }
      } catch {
        // ignore
      }
    }
    return { stopped: false };
  }

  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return { stopped: false, pid };
  }

  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const stillUp = await checkHealth(config);
    if (!stillUp || !isMatchingInstance(stillUp, config)) return { stopped: true, pid };
    await new Promise((r) => setTimeout(r, 100));
  }

  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // ignore
  }
  return { stopped: true, pid };
}

function readCliToken(config: PinboardConfig): string | null {
  try {
    if (!fs.existsSync(config.pidFile)) return null;
    const raw = JSON.parse(fs.readFileSync(config.pidFile, "utf8")) as {
      homeDir?: string;
      cliToken?: string;
    };
    if (raw.homeDir && path.resolve(raw.homeDir) !== path.resolve(config.homeDir)) {
      return null;
    }
    return typeof raw.cliToken === "string" && raw.cliToken.length > 0 ? raw.cliToken : null;
  } catch {
    return null;
  }
}

export async function apiRequest<T>(
  config: PinboardConfig,
  endpoint: string,
  init?: RequestInit
): Promise<T> {
  const { health } = await ensureServerRunning(config);
  setCachedServerPublicUrl(config, health.publicUrl ?? null);
  if (
    endpoint === "/api/batch" &&
    (!Array.isArray(health.capabilities) || !health.capabilities.includes(BATCH_CAPABILITY))
  ) {
    throw new Error(
      `Outdated Pinboard server at ${getBaseUrl(config)} (pid ${health.pid}, version ${health.version}, data: ${health.homeDir}) ` +
        `does not advertise ${BATCH_CAPABILITY}. No batch was sent. Once shared sessions are idle, ` +
        "update the server and restart it through its service manager or, for a standalone daemon, " +
        "run pinboard stop && pinboard start. Verify with pinboard status --json before retrying."
    );
  }
  const url = `${getBaseUrl(config)}${endpoint}`;
  const headers: Record<string, string> = {};
  if (init?.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  const cliToken = readCliToken(config);
  if (cliToken) {
    headers["X-Pinboard-Token"] = cliToken;
  }
  if (init?.headers) {
    Object.assign(headers, init.headers);
  }
  const res = await fetch(url, {
    ...init,
    headers,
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
