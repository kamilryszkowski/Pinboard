import fs from "node:fs";
import { createPinboardServer } from "./api.js";
import { ensureDataDirs, getBaseUrl, getConfig } from "./config.js";

export async function startServer(overrides?: { port?: number; host?: string; homeDir?: string }) {
  const config = getConfig(overrides);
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
    startedAt: new Date().toISOString(),
  };
  fs.writeFileSync(config.pidFile, JSON.stringify(state, null, 2));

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

// Run directly when executed as entry point
const isEntry =
  process.argv[1] &&
  (process.argv[1].endsWith("server.js") || process.argv[1].endsWith("server/index.ts"));

if (isEntry) {
  startServer().catch((err) => {
    console.error("Failed to start Pinboard server:", err);
    process.exit(1);
  });
}
