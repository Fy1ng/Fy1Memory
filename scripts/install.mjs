#!/usr/bin/env node
/**
 * Installs or updates the Fy1 Memory plugin into ~/.gemini/config/plugins/fy1-memory/
 * without touching persistent user memories or secrets in plugin_data/fy1-memory/.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const targetRoot = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'fy1-memory');

const COPY_ITEMS = [
  'plugin.json',
  'package.json',
  'package-lock.json',
  'hooks.json',
  'mcp_config.json',
  'assets',
  'rules',
  'lib',
  'scripts',
  'sidecars',
];

function copyRecursive(src, dst) {
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true });
    for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
      if (ent.name === '.git' || ent.name === 'node_modules') continue;
      copyRecursive(path.join(src, ent.name), path.join(dst, ent.name));
    }
  } else {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
}

fs.mkdirSync(targetRoot, { recursive: true });

// Remove old code subdirectories cleanly (preserve node_modules junction if present)
for (const item of COPY_ITEMS) {
  const src = path.join(repoRoot, item);
  const dst = path.join(targetRoot, item);
  if (!fs.existsSync(src)) continue;
  if (fs.existsSync(dst)) {
    fs.rmSync(dst, { recursive: true, force: true });
  }
  copyRecursive(src, dst);
}

// Link node_modules via Windows Junction (or symlink on Unix) to reuse installed ONNX binaries without duplicating 300MB
const rawNm = path.join(repoRoot, 'node_modules');
const srcNm = fs.existsSync(rawNm) ? fs.realpathSync(rawNm) : rawNm;
const dstNm = path.join(targetRoot, 'node_modules');
if (fs.existsSync(srcNm)) {
  if (fs.existsSync(dstNm)) {
    const lstat = fs.lstatSync(dstNm);
    if (lstat.isSymbolicLink()) {
      fs.unlinkSync(dstNm);
    } else {
      fs.rmSync(dstNm, { recursive: true, force: true });
    }
  }
  fs.symlinkSync(srcNm, dstNm, process.platform === 'win32' ? 'junction' : 'dir');
}

console.log(`Installed fy1-memory to ${targetRoot}`);
