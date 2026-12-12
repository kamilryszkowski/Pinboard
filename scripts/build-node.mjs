import esbuild from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

fs.mkdirSync(path.join(root, "dist"), { recursive: true });

await Promise.all([
  esbuild.build({
    entryPoints: [path.join(root, "src/server/index.ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    outfile: path.join(root, "dist/server.js"),
    external: ["node:*"],
    sourcemap: true,
  }),
  esbuild.build({
    entryPoints: [path.join(root, "src/cli/index.ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    outfile: path.join(root, "dist/cli.js"),
    external: ["node:*"],
    sourcemap: true,
  }),
]);

console.log("Built dist/server.js and dist/cli.js");
