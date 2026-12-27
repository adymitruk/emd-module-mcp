#!/usr/bin/env node
/**
 * Sync sibling framework files into ./vendor so `emd-mcp` runs standalone
 * when installed via `npx -y emd-mcp` or cloned as a portable Agent Plugin.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(pkgRoot, "..", "..");
const vendorRoot = path.join(pkgRoot, "vendor");

const ASSETS = [
  ["diagram", "compile.js"],
  ["diagram", "builder.js"],
  ["modules", "analyzer", "core.js"],
  ["modules", "export", "model.js"],
  ["modules", "export", "exporters.js"],
  ["modules", "edit", "module.json"],
  ["event-modeling-instructions.md"],
];

let copied = 0;
let missing = [];

for (const parts of ASSETS) {
  const src = path.join(repoRoot, ...parts);
  const dst = path.join(vendorRoot, ...parts);
  if (!fs.existsSync(src)) {
    if (!fs.existsSync(dst)) {
      missing.push(parts.join("/"));
    }
    continue;
  }
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  copied += 1;
}

if (missing.length) {
  console.error(`[emd-mcp] vendor-sync warning: missing assets (${missing.join(", ")})`);
} else {
  console.log(`[emd-mcp] synced ${copied} vendored asset(s) into ${vendorRoot}`);
}
