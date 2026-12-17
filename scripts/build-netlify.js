#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, '_site');

const STATIC_FILES = [
  'index.html',
  'styles.css',
  'sw.js',
  'manifest.webmanifest',
  'domain.json',
  'icon-180.png',
  'icon-192.png',
  'icon-512.png',
];

const STATIC_DIRS = [
  'js',
];

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

for (const file of STATIC_FILES) {
  const src = path.join(ROOT, file);
  if (!fs.existsSync(src)) {
    throw new Error(`Thiếu tệp tĩnh bắt buộc cho bản build Netlify: ${file}`);
  }
  fs.copyFileSync(src, path.join(OUT, file));
}

for (const dir of STATIC_DIRS) {
  const srcDir = path.join(ROOT, dir);
  if (!fs.existsSync(srcDir)) {
    throw new Error(`Thiếu thư mục tĩnh bắt buộc cho bản build Netlify: ${dir}`);
  }
  fs.cpSync(srcDir, path.join(OUT, dir), { recursive: true });
}

console.log(`✔ Đã đóng gói bản tĩnh Netlify tại ${path.relative(ROOT, OUT)}/ (${STATIC_FILES.length} tệp + ${STATIC_DIRS.length} thư mục)`);
