import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface PinboardConfig {
  homeDir: string;
  dbPath: string;
  assetsDir: string;
  cropsDir: string;
  pidFile: string;
  logFile: string;
  host: string;
  port: number;
}

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1";
}

export function getConfig(overrides?: Partial<PinboardConfig>): PinboardConfig {
  const homeDir =
    overrides?.homeDir ||
    process.env.PINBOARD_HOME ||
    path.join(os.homedir(), ".pinboard");
  const port = Number(overrides?.port ?? process.env.PINBOARD_PORT ?? 4789);
  const host = overrides?.host || process.env.PINBOARD_HOST || "127.0.0.1";

  return {
    homeDir,
    dbPath: path.join(homeDir, "pinboard.db"),
    assetsDir: path.join(homeDir, "assets"),
    cropsDir: path.join(homeDir, "crops"),
    pidFile: path.join(homeDir, "server.json"),
    logFile: path.join(homeDir, "server.log"),
    host,
    port,
  };
}

export function ensureDataDirs(config: PinboardConfig): void {
  fs.mkdirSync(config.homeDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(config.assetsDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(config.cropsDir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(config.homeDir, 0o700);
    fs.chmodSync(config.assetsDir, 0o700);
    fs.chmodSync(config.cropsDir, 0o700);
  } catch {
    // ignore on platforms without POSIX chmod
  }
}

export function getBaseUrl(config: Pick<PinboardConfig, "host" | "port">): string {
  const displayHost =
    config.host === "127.0.0.1" || config.host === "0.0.0.0" || config.host === "::1"
      ? "localhost"
      : config.host;
  return `http://${displayHost}:${config.port}`;
}
