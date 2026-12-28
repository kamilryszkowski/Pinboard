import fs from "node:fs";
import { createPinboardServer } from "./api.js";
import { ensureDataDirs, getBaseUrl, getConfig, isLoopbackHost } from "./config.js";

export async function startServer(overrides?: { port?: number; host?: string; homeDir?: string }) {
  const config = getConfig(overrides);

  if (!isLoopbackHost(config.host) && process.env.PINBOARD_ALLOW_REMOTE !== "1") {
    throw new Error(
      `Refusing to bind unauthenticated Pinboard server to non-loopback host "${config.host}". Use 127.0.0.1/localhost, or set PINBOARD_ALLOW_REMOTE=1 explicitly if you understand the risks.`
    );
  }

  ensureDataDirs(config);

  const handle = createPinboardServer(config);

  await new Promise<void>((resolve, reject) => {
    handle.server.once("error", reject);
    handle.server.listen(config.port, config.host, () => {
      handle.server.off("error", reject);
      resolve();
    });
  });

  const state = {
    pid: process.pid,
    host: config.host,
    port: config.port,
    url: getBaseUrl(config),
    homeDir: config.homeDir,
    cliToken: handle.cliToken,
    startedAt: new Date().toISOString(),
  };
  fs.writeFileSync(config.pidFile, JSON.stringify(state, null, 2), { mode: 0o600 });

  const cleanup = async () => {
    try {
      if (fs.existsSync(config.pidFile)) {
        const cur = JSON.parse(fs.readFileSync(config.pidFile, "utf8"));
        if (cur.pid === process.pid) fs.unlinkSync(config.pidFile);
      }
    } catch {
      // ignore
    }
    await handle.close();
    process.exit(0);
  };

  process.on("SIGINT", cleanup);
  process.on("SIGTERM", cleanup);

  console.log(`Pinboard server listening on ${state.url} (data: ${config.homeDir})`);
  return handle;
}

const entryArg = process.argv[1]?.replace(/\\/g, "/");
const isEntry =
  Boolean(entryArg) &&
  (entryArg!.endsWith("/server.js") ||
    entryArg === "server.js" ||
    entryArg!.endsWith("/server/index.ts"));

if (isEntry) {
  startServer().catch((err) => {
    console.error("Failed to start Pinboard server:", err);
    process.exit(1);
  });
}
