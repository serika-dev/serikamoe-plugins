#!/usr/bin/env node
/**
 * A stand-in for aria2c, for tests and demos on machines without aria2. It speaks the
 * parts of aria2's JSON-RPC the plugin uses (with the secret token), "downloads" 1 MB per
 * status poll, and on completion writes episode files into the download's folder: copies of
 * FAKE_ARIA2_SOURCE when that's set (a real video, so SerikaMoe can encode it), otherwise a
 * few bytes. Magnets first finish a metadata download that is followed by the content.
 *
 *   fake-aria2c.mjs --enable-rpc --rpc-listen-port=6800 --rpc-secret=x --dir=/downloads
 */
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const arg = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
if (process.argv.includes('--version')) {
  console.log('aria2 version 1.37.0 (fake, for testing)');
  process.exit(0);
}
const port = Number(arg('rpc-listen-port') || 6800);
const secret = arg('rpc-secret') || '';
const defaultDir = arg('dir') || process.cwd();
const EPISODES = Number(process.env.FAKE_ARIA2_EPISODES || 2);
const STEP = 1024 * 1024;

const downloads = new Map();
let next = 1;
const gid = () => (next++).toString(16).padStart(16, '0');

function add(kind, options, name, hash = 'a'.repeat(40)) {
  const id = gid();
  downloads.set(id, { gid: id, kind, name, hash, dir: options.dir || defaultDir, total: kind === 'metadata' ? 1 : 3 * STEP, done: 0, status: options.pause === 'true' ? 'paused' : 'active', followedBy: [], trackers: options['bt-tracker'] || '' });
  return id;
}

function finish(d) {
  if (d.kind === 'metadata') {
    d.followedBy = [add('content', { dir: d.dir }, d.name, d.hash)];
    return;
  }
  const folder = path.join(d.dir, d.name);
  mkdirSync(folder, { recursive: true });
  for (let i = 1; i <= EPISODES; i++) {
    const file = path.join(folder, `${d.name} - ${String(i).padStart(2, '0')}.mkv`);
    if (process.env.FAKE_ARIA2_SOURCE) copyFileSync(process.env.FAKE_ARIA2_SOURCE, file);
    else writeFileSync(file, `fake episode ${i}`);
  }
}

function status(d) {
  if (d.status === 'active') {
    d.done = Math.min(d.total, d.done + STEP);
    if (d.done >= d.total) {
      d.status = 'complete';
      finish(d);
    }
  }
  const files =
    d.kind === 'metadata'
      ? [{ index: '1', path: `[METADATA]${d.name}`, length: '1', completedLength: String(d.done), selected: 'true' }]
      : Array.from({ length: EPISODES }, (_, i) => ({ index: String(i + 1), path: path.join(d.dir, d.name, `${d.name} - ${String(i + 1).padStart(2, '0')}.mkv`), length: String(d.total / EPISODES), completedLength: String(d.done / EPISODES), selected: 'true' }));
  return {
    gid: d.gid,
    status: d.status,
    totalLength: String(d.total),
    completedLength: String(d.done),
    downloadSpeed: d.status === 'active' ? String(STEP) : '0',
    uploadSpeed: '0',
    connections: d.status === 'active' ? '5' : '0',
    numSeeders: d.status === 'active' ? '3' : '0',
    infoHash: d.hash,
    dir: d.dir,
    followedBy: d.followedBy,
    files,
    ...(d.kind === 'content' ? { bittorrent: { info: { name: d.name } } } : {}),
    seeder: 'false',
  };
}

const methods = {
  'aria2.getVersion': () => ({ version: '1.37.0-fake', enabledFeatures: ['BitTorrent'] }),
  'aria2.addUri': ([uris, options = {}]) => {
    const params = new URLSearchParams(String(uris[0]).split('?')[1] || '');
    const hash = (params.get('xt') || '').replace(/^urn:btih:/i, '').toLowerCase() || undefined;
    return add('metadata', options, params.get('dn') || 'Fake Show', hash);
  },
  'aria2.addTorrent': ([, , options = {}]) => add('content', options, process.env.FAKE_ARIA2_NAME || 'Fake Torrent'),
  'aria2.tellStatus': ([id]) => {
    const d = downloads.get(id);
    if (!d) throw Object.assign(new Error(`GID ${id} is not found`), { code: 1 });
    return status(d);
  },
  'aria2.forcePause': ([id]) => {
    const d = downloads.get(id);
    if (d && d.status === 'active') d.status = 'paused';
    return id;
  },
  'aria2.unpause': ([id]) => {
    const d = downloads.get(id);
    if (d && d.status === 'paused') d.status = 'active';
    return id;
  },
  'aria2.forceRemove': ([id]) => {
    const d = downloads.get(id);
    if (d) d.status = 'removed';
    return id;
  },
  'aria2.removeDownloadResult': ([id]) => (downloads.delete(id), 'OK'),
  'aria2.changeGlobalOption': () => 'OK',
  'aria2.forceShutdown': () => {
    setTimeout(() => process.exit(0), 50);
    return 'OK';
  },
};

http
  .createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      let msg;
      try {
        msg = JSON.parse(body);
      } catch {
        res.writeHead(400).end();
        return;
      }
      const [token, ...params] = msg.params || [];
      const reply = (payload) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...payload }));
      };
      if (token !== `token:${secret}`) return reply({ error: { code: 1, message: 'Unauthorized' } });
      const fn = methods[msg.method];
      if (!fn) return reply({ error: { code: 1, message: `No such method: ${msg.method}` } });
      try {
        reply({ result: fn(params) });
      } catch (e) {
        reply({ error: { code: e.code || 1, message: e.message } });
      }
    });
  })
  .listen(port, '127.0.0.1');
