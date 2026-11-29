#!/usr/bin/env node
/**
 * Bundles plugins written in TypeScript: every plugins/<id>/src/index.ts becomes
 * plugins/<id>/index.mjs, which is committed and packed by scripts/build.mjs. Most plugins are
 * plain index.mjs files and don't need this.
 *
 *   node scripts/bundle.mjs           rebuild the bundles
 *   node scripts/bundle.mjs --check   fail if a committed bundle doesn't match its source (CI)
 *
 * esbuild is pinned to an exact version in package.json, so the same source always gives the
 * same bundle (and so the same zip and SHA-256).
 */
import { build } from 'esbuild';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const check = process.argv.includes('--check');
let stale = 0;

for (const id of readdirSync(path.join(ROOT, 'plugins')).sort()) {
  const dir = path.join(ROOT, 'plugins', id);
  const entry = path.join(dir, 'src', 'index.ts');
  if (!existsSync(entry)) continue;
  const manifest = JSON.parse(readFileSync(path.join(dir, 'plugin.json'), 'utf8'));
  const result = await build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    write: false,
    outfile: path.join(dir, manifest.main),
    banner: { js: `// ${manifest.name} ${manifest.version} for SerikaMoe. Built from https://github.com/serika-dev/serikamoe-plugins/tree/main/plugins/${id}/src` },
    legalComments: 'inline',
    logLevel: 'warning',
  });
  const code = result.outputFiles[0].text;
  const file = path.join(dir, manifest.main);
  const have = existsSync(file) ? readFileSync(file, 'utf8') : '';
  if (check) {
    if (have !== code) {
      console.error(`✗ plugins/${id}/${manifest.main} doesn't match its source: run \`npm run bundle\` and commit it.`);
      stale++;
    } else console.log(`✓ plugins/${id}/${manifest.main}`);
  } else {
    writeFileSync(file, code);
    console.log(`  plugins/${id}/${manifest.main}`);
  }
}
if (stale) process.exit(1);
