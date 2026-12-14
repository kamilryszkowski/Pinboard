#!/usr/bin/env node
const major = Number.parseInt(process.versions.node.split(".")[0] || "0", 10);
if (Number.isNaN(major) || major < 24) {
  console.error(
    `Pinboard requires Node.js >= 24 (found v${process.versions.node}). Please upgrade Node.js and try again.`
  );
  process.exit(1);
}

const { main } = await import("../dist/cli.js");

await main(process.argv.slice(2));
