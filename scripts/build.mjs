#!/usr/bin/env node
/**
 * Packs every plugin in plugins/ into dist/<id>-<version>.zip and writes index.json, the
 * marketplace index SerikaMoe reads.
 *
 *   node scripts/build.mjs                 build, and add new versions to index.json
 *   node scripts/build.mjs --check         fail if index.json isn't up to date (CI)
 *   node scripts/build.mjs --local=http://localhost:8765
 *                                          also write dist/index.json pointing at dist/ on
 *                                          that address, for trying the marketplace locally
 *
 * Zips are stored (not compressed) with fixed dates and sorted entries, so the same files
 * always give the same bytes and the same SHA-256, on any machine and any Node version.
 * A version already in index.json may never change: bump the version in plugin.json.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { crc32 } from 'node:zlib';

const ROOT = path.resolve(import.meta.dirname, '..');
const RELEASES = 'https://github.com/serika-dev/serikamoe-plugins/releases/download';
const HOMEPAGE = 'https://github.com/serika-dev/serikamoe-plugins';
const args = process.argv.slice(2);
const check = args.includes('--check');
const local = args.find((a) => a.startsWith('--local='))?.slice(8).replace(/\/+$/, '');

const SEMVER = /^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$/;
const ID = /^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$/;
// TypeScript plugins ship only their bundle (scripts/bundle.mjs), not their source.
const EXCLUDE = new Set(['meta.json', 'node_modules', 'test', 'tests', 'src', 'tsconfig.json']);

/** Files of a plugin folder, as [archive path, bytes], sorted. */
function files(dir, prefix = '') {
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    if (name.startsWith('.') || EXCLUDE.has(name)) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...files(full, `${prefix}${name}/`));
    else out.push([`${prefix}${name}`, readFileSync(full)]);
  }
  return out;
}

/** A stored zip with fixed timestamps. */
function zip(entries) {
  const date = ((2026 - 1980) << 9) | (1 << 5) | 1;
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, data] of entries) {
    const nameBuf = Buffer.from(name);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(10, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0314, 4); // made by Unix
    central.writeUInt16LE(10, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38); // regular file, rw-r--r--
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

/** The "## <version>" section of a plugin's CHANGELOG.md. */
function changelog(dir, version) {
  const file = path.join(dir, 'CHANGELOG.md');
  if (!existsSync(file)) return undefined;
  const text = readFileSync(file, 'utf8');
  const m = text.match(new RegExp(`^##\\s+${version.replace(/\./g, '\\.')}\\b.*$([\\s\\S]*?)(?=^##\\s|(?![\\s\\S]))`, 'm'));
  const body = m?.[1].trim();
  return body ? body.slice(0, 5000) : undefined;
}

function fail(message) {
  console.error(`✗ ${message}`);
  process.exit(1);
}

const indexFile = path.join(ROOT, 'index.json');
const previous = existsSync(indexFile) ? JSON.parse(readFileSync(indexFile, 'utf8')) : { plugins: [] };
const previousById = new Map(previous.plugins.map((p) => [p.id, p]));
const dist = path.join(ROOT, 'dist');
if (!check) {
  rmSync(dist, { recursive: true, force: true });
  mkdirSync(dist, { recursive: true });
}

const plugins = [];
const localPlugins = [];
const pluginsDir = path.join(ROOT, 'plugins');
for (const folder of readdirSync(pluginsDir).sort()) {
  const dir = path.join(pluginsDir, folder);
  if (!statSync(dir).isDirectory()) continue;
  const manifest = JSON.parse(readFileSync(path.join(dir, 'plugin.json'), 'utf8'));
  const meta = existsSync(path.join(dir, 'meta.json')) ? JSON.parse(readFileSync(path.join(dir, 'meta.json'), 'utf8')) : {};
  if (manifest.id !== folder) fail(`plugins/${folder}: plugin.json id is "${manifest.id}"; it must match the folder name`);
  if (!ID.test(manifest.id)) fail(`${folder}: bad plugin id`);
  if (!SEMVER.test(manifest.version)) fail(`${folder}: version must look like 1.2.3`);
  if (!manifest.name || !manifest.main) fail(`${folder}: plugin.json needs a name and a main`);
  if (!existsSync(path.join(dir, manifest.main))) fail(`${folder}: ${manifest.main} is missing`);

  const archive = zip(files(dir));
  const sha256 = createHash('sha256').update(archive).digest('hex');
  const file = `${manifest.id}-${manifest.version}.zip`;
  if (!check) writeFileSync(path.join(dist, file), archive);

  const old = previousById.get(manifest.id);
  const oldSame = old?.versions.find((v) => v.version === manifest.version);
  if (oldSame && oldSame.sha256 !== sha256) {
    fail(`${manifest.id} ${manifest.version} changed since it was published. Bump the version in plugins/${folder}/plugin.json.`);
  }
  const current = {
    version: manifest.version,
    url: `${RELEASES}/${manifest.id}-v${manifest.version}/${file}`,
    sha256,
    ...(manifest.minSerikaMoe && { minSerikaMoe: manifest.minSerikaMoe }),
    apiVersion: manifest.apiVersion ?? 1,
    ...(changelog(dir, manifest.version) && { changelog: changelog(dir, manifest.version) }),
    publishedAt: oldSame?.publishedAt ?? new Date().toISOString().slice(0, 10),
    size: archive.length,
  };
  const versions = [current, ...(old?.versions ?? []).filter((v) => v.version !== manifest.version)];
  const entry = {
    id: manifest.id,
    name: manifest.name,
    description: manifest.description,
    author: manifest.author,
    homepage: manifest.homepage ?? `${HOMEPAGE}/tree/main/plugins/${folder}`,
    ...(meta.icon && { icon: meta.icon }),
    license: meta.license ?? 'MIT',
    tags: meta.tags ?? [],
    versions,
  };
  plugins.push(entry);
  localPlugins.push({ ...entry, versions: [{ ...current, url: `${local}/${file}` }] });
  console.log(`  ${file}  ${sha256}`);
}

// Plugins removed from plugins/ stay listed (people may have them installed), unless marked removed.
for (const old of previous.plugins) {
  if (!plugins.some((p) => p.id === old.id) && !old.removed) plugins.push(old);
}
plugins.sort((a, b) => a.id.localeCompare(b.id));

const index = { name: 'SerikaMoe plugins', homepage: HOMEPAGE, plugins };
const text = `${JSON.stringify(index, null, 2)}\n`;

if (check) {
  const have = existsSync(indexFile) ? readFileSync(indexFile, 'utf8') : '';
  if (have !== text) fail('index.json is out of date: run `node scripts/build.mjs` and commit it.');
  console.log('✓ index.json is up to date');
} else {
  writeFileSync(indexFile, text);
  if (local) writeFileSync(path.join(dist, 'index.json'), `${JSON.stringify({ name: 'SerikaMoe plugins (local)', plugins: localPlugins }, null, 2)}\n`);
  console.log(`✓ ${plugins.length} plugin${plugins.length === 1 ? '' : 's'}: dist/ and index.json${local ? `, dist/index.json for ${local}` : ''}`);
}
