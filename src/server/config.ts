import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface PinboardConfig {
  homeDir: string;
  dbPath: string;
  assetsDir: string;
  pidFile: string;
  logFile: string;
  host: string;
  port: number;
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
    pidFile: path.join(homeDir, "server.json"),
    logFile: path.join(homeDir, "server.log"),
    host,
    port,
  };
}

export function ensureDataDirs(config: PinboardConfig): void {
  fs.mkdirSync(config.homeDir, { recursive: true });
  fs.mkdirSync(config.assetsDir, { recursive: true });
}

export function getBaseUrl(config: Pick<PinboardConfig, "host" | "port">): string {
  const displayHost = config.host === "127.0.0.1" || config.host === "0.0.0.0" ? "localhost" : config.host;
  return `http://${displayHost}:${config.port}`;
}
