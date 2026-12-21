#!/usr/bin/env node
// Bundles the Electron main process and the window's preload into dist/desktop/. Run after `pnpm build`, which
// produces the backend (dist/server.mjs) and the frontend (dist/client) it serves.
import { build } from 'esbuild';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const rootDir = join(dirname(fileURLToPath(import.meta.url)), '..');

await build({
  entryPoints: { main: join(rootDir, 'desktop/main.ts'), preload: join(rootDir, 'desktop/preload.ts') },
  outdir: join(rootDir, 'dist/desktop'),
  outExtension: { '.js': '.cjs' },
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  external: ['electron'],
  sourcemap: true,
  logLevel: 'info',
});
