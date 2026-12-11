#!/usr/bin/env node
// Assemble the print agent's files into one directory: the compiled printer
// modules it imports, dbus-next with its dependency tree (pure JavaScript,
// so a copy from any OS runs on the Pi), a package.json and a VERSION.
// Usage: node deploy/print-agent/bundle.mjs <out-dir> <version>
// Run `npx tsc` first; deploy.sh does both.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const [out, version] = process.argv.slice(2);
if (!out || !version) { console.error("usage: bundle.mjs <out-dir> <version>"); process.exit(2); }

// Only what agent.js reaches. A module added to that import graph must be
// listed here; the smoke start in deploy.sh fails loudly if one is missing.
const MODULES = ["agent.js", "agentProtocol.js", "link.js", "bluez.js", "mxw01.js"];

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "printer"), { recursive: true });
for (const m of MODULES) {
  const from = join(root, "dist", "printer", m);
  if (!existsSync(from)) { console.error(`${from} missing: run npx tsc first`); process.exit(1); }
  cpSync(from, join(out, "printer", m));
}

/** Node's lookup: <dir>/node_modules/<name>, then each parent's. */
function locate(name, fromDir) {
  for (let dir = fromDir; ; dir = dirname(dir)) {
    const candidate = join(dir, "node_modules", name);
    if (existsSync(join(candidate, "package.json"))) return candidate;
    if (dir === root || dirname(dir) === dir) return null;
  }
}

const copied = new Set();
function copyTree(name, fromDir, optional) {
  const dir = locate(name, fromDir);
  if (!dir) {
    if (optional) return; // usocket: a native extra dbus-next does without
    throw new Error(`dependency ${name} not installed: run npm ci`);
  }
  if (copied.has(dir)) return;
  copied.add(dir);
  cpSync(dir, join(out, relative(root, dir)), { recursive: true, filter: (src) => !/[\\/]node_modules[\\/]\.bin([\\/]|$)/.test(src) });
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  for (const dep of Object.keys(pkg.dependencies ?? {})) copyTree(dep, dir, false);
  for (const dep of Object.keys(pkg.optionalDependencies ?? {})) copyTree(dep, dir, true);
}
copyTree("dbus-next", root, false);

const rootPkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
writeFileSync(join(out, "package.json"), JSON.stringify({ name: "barista-print-agent", private: true, type: "module", license: rootPkg.license }, null, 2) + "\n");
writeFileSync(join(out, "VERSION"), version + "\n");
console.log(`bundled ${MODULES.length} modules and ${copied.size} packages into ${out}`);
