import esbuild from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const define = {
  __PINBOARD_VERSION__: JSON.stringify(pkg.version || "0.1.0"),
};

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
    define,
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
    define,
    sourcemap: true,
  }),
]);

console.log("Built dist/server.js and dist/cli.js");
