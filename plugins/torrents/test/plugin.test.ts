import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { Engine, type Download } from '../src/engine';
import type { PluginApi } from '../src/serikamoe';
import { readTorrent } from '../src/torrent-file';
import { magnetWithTrackers, mergeTrackers, parseMagnet, parseTrackerList } from '../src/trackers';

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-aria2c.mjs');
chmodSync(FAKE, 0o755);

describe('trackers and magnets', () => {
  it('parses tracker lists', () => {
    expect(parseTrackerList('udp://a.org:1337/announce\n\n# comment\nhttps://b.org/announce, http://c.org:80/announce\nnot-a-tracker\nudp://a.org:1337/announce')).toEqual([
      'udp://a.org:1337/announce',
      'https://b.org/announce',
      'http://c.org:80/announce',
    ]);
    expect(mergeTrackers(['a'], ['b', 'a'])).toEqual(['a', 'b']);
  });
  it('parses magnets, hex and base32', () => {
    const hex = 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=Home+Video&tr=http%3A%2F%2Ftracker.example.lan%3A6969%2Fannounce';
    expect(parseMagnet(hex)).toEqual({ infoHash: '0123456789abcdef0123456789abcdef01234567', name: 'Home Video', trackers: ['http://tracker.example.lan:6969/announce'] });
    const base32 = (hex: string) => {
      const bits = [...Buffer.from(hex, 'hex')].map((b) => b.toString(2).padStart(8, '0')).join('');
      return bits.match(/.{5}/g)!.map((b) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[parseInt(b, 2)]).join('');
    };
    expect(parseMagnet(`magnet:?xt=urn:btih:${base32('0123456789abcdef0123456789abcdef01234567')}`).infoHash).toBe('0123456789abcdef0123456789abcdef01234567');
    expect(() => parseMagnet('https://example.org')).toThrow(/magnet/);
    expect(() => parseMagnet('magnet:?dn=x')).toThrow(/info hash/);
  });
  it('appends missing trackers to a magnet', () => {
    const m = 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&tr=udp%3A%2F%2Fa.org%3A1';
    expect(magnetWithTrackers(m, ['udp://a.org:1', 'udp://b.org:2'])).toBe(`${m}&tr=udp%3A%2F%2Fb.org%3A2`);
  });
});

describe('torrent files', () => {
  it('reads name, size and info hash', () => {
    const info = 'd6:lengthi1234e4:name8:show.mkv12:piece lengthi16384e6:pieces20:aaaaaaaaaaaaaaaaaaaae';
    const torrent = Buffer.from(`d8:announce24:udp://tracker.example:804:info${info}e`);
    const t = readTorrent(torrent);
    expect(t).toMatchObject({ name: 'show.mkv', totalBytes: 1234, files: 1, trackers: ['udp://tracker.example:80'] });
    expect(t.infoHash).toMatch(/^[0-9a-f]{40}$/);
    expect(() => readTorrent(Buffer.from('hello'))).toThrow();
  });
});

/* ---------- the engine against the stand-in aria2c ---------- */

function fakeApi(settings: Record<string, unknown>) {
  const root = mkdtempSync(path.join(tmpdir(), 'torrents-plugin-'));
  const store = new Map<string, unknown>();
  const imports: Array<{ titleId: string; folder: string; season?: number }> = [];
  const episodes: Array<{ id: string; season: number; number: number; name: string | null; status: string | null }> = [];
  const encodes: Array<{ episodeId: string; file: string }> = [];
  const api = {
    apiVersion: 1,
    serikamoeVersion: '1.0.141',
    plugin: { id: 'torrents', name: 'Torrent downloads', version: '1.0.0' },
    paths: { media: path.join(root, 'media'), data: root, temp: path.join(root, 'tmp'), plugin: path.join(root, 'plugin') },
    on() {},
    registerRoute() {},
    registerAdminPage() {},
    schedule() {},
    log() {},
    settings: { get: () => ({ downloadFolder: 'Downloads', trackers: 'http://tracker.example.lan:6969/announce', allowedHosts: '', autoImport: true, maxActive: 3, maxDownloadKiB: 0, maxUploadKiB: 0, seedMinutes: 0, listenPort: 51413, aria2Path: FAKE, ...settings }), onChange() {} },
    storage: {
      async get(k: string) {
        return structuredClone(store.get(k));
      },
      async set(k: string, v: unknown) {
        store.set(k, structuredClone(v));
      },
      async delete(k: string) {
        store.delete(k);
      },
      async list(prefix = '') {
        return [...store.entries()].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => ({ key, value: structuredClone(value) }));
      },
    },
    library: {
      async listTitles() {
        return [{ id: 't1', title: 'Fake Show', kind: 'series' as const, year: 2026 }];
      },
      async getTitle() {
        return null;
      },
      async getEpisodes() {
        return structuredClone(episodes);
      },
      async createTitle() {
        return 'x';
      },
      async queueEncode(episodeId: string, file: string) {
        encodes.push({ episodeId, file });
        return 'm';
      },
      async importFolder(titleId: string, folder: string, opts?: { season?: number }) {
        imports.push({ titleId, folder, season: opts?.season });
        const files = readdirSync(folder, { recursive: true }).map(String).filter((f) => f.endsWith('.mkv'));
        return { queued: files.map((f, i) => ({ file: path.basename(f), season: 1, episode: i + 1 })), unmatched: [] };
      },
    },
  } as unknown as PluginApi;
  return { api, imports, root, episodes, encodes };
}

let engine: Engine | null = null;
afterEach(async () => {
  await engine?.stop();
  engine = null;
});

async function pollUntil(e: Engine, id: string, done: (d: Download) => boolean, tries = 20): Promise<Download> {
  for (let i = 0; i < tries; i++) {
    await e.poll();
    const d = (await e.get(id))!;
    if (done(d)) return d;
  }
  throw new Error(`Download never got there: ${JSON.stringify(await e.get(id))}`);
}

describe('download engine', () => {
  it('reports a missing aria2 clearly', async () => {
    const { api } = fakeApi({ aria2Path: '/nonexistent/aria2c' });
    engine = new Engine(api);
    await engine.start();
    expect(engine.aria2Info).toEqual({ ok: false, error: '/nonexistent/aria2c was not found' });
    await expect(engine.add({ magnet: 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567' })).rejects.toThrow(/aria2 isn’t installed/);
  });

  it('downloads a magnet with the user’s trackers and imports it into the title', async () => {
    const { api, imports } = fakeApi({});
    engine = new Engine(api);
    await engine.start();
    expect(engine.aria2Info.ok).toBe(true);
    const d = await engine.add({ magnet: 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=Fake+Show', titleId: 't1', season: 1 });
    expect(d).toMatchObject({ name: 'Fake Show', source: 'magnet', phase: 'metadata', importState: 'waiting' });
    expect(await engine.trackers()).toEqual(['http://tracker.example.lan:6969/announce']);

    const running = await pollUntil(engine, d.id, (x) => x.phase === 'downloading' && x.done > 0);
    expect(running.peers).toBe(5);
    const finished = await pollUntil(engine, d.id, (x) => x.phase === 'complete');
    expect(finished.done).toBe(finished.total);
    expect(finished.importState).toBe('done');
    expect(finished.importMessage).toBe('Queued 2 for encoding');
    expect(imports).toEqual([{ titleId: 't1', folder: d.dir, season: 1 }]);
    expect(existsSync(path.join(d.dir, 'Fake Show', 'Fake Show - 01.mkv'))).toBe(true);

    await expect(engine.add({ magnet: 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567' })).rejects.toThrow(/already in the list/);
  });

  it('pauses, resumes and removes with files', async () => {
    const { api } = fakeApi({});
    engine = new Engine(api);
    await engine.start();
    const d = await engine.add({ magnet: 'magnet:?xt=urn:btih:1111111111111111111111111111111111111111&dn=Other' });
    await pollUntil(engine, d.id, (x) => x.phase === 'downloading');
    await engine.pause(d.id);
    expect((await engine.get(d.id))?.phase).toBe('paused');
    await engine.resume(d.id);
    const done = await pollUntil(engine, d.id, (x) => x.phase === 'complete');
    expect(done.importState).toBe('none');
    await engine.remove(d.id, true);
    expect(await engine.get(d.id)).toBeUndefined();
    expect(existsSync(d.dir)).toBe(false);
  });

  it('re-adds unfinished downloads after a restart', async () => {
    const { api } = fakeApi({});
    engine = new Engine(api);
    await engine.start();
    const d = await engine.add({ magnet: 'magnet:?xt=urn:btih:2222222222222222222222222222222222222222&dn=Resume' });
    await engine.stop();
    engine = new Engine(api);
    await engine.start();
    const again = (await engine.get(d.id))!;
    expect(again.gid).toBeTruthy();
    expect(['metadata', 'starting']).toContain(again.phase);
    await pollUntil(engine, d.id, (x) => x.phase === 'complete');
  });

  it('sends a subscription download to its episode, waiting until the episode exists', async () => {
    const { api, episodes, encodes } = fakeApi({});
    engine = new Engine(api);
    await engine.start();
    const d = await engine.add({ magnet: 'magnet:?xt=urn:btih:3333333333333333333333333333333333333333&dn=Fake+Show', titleId: 't1', season: 1, episodeNumber: 2, subscriptionId: 's1', label: 'S01E02' });
    const finished = await pollUntil(engine, d.id, (x) => x.phase === 'complete');
    expect(finished).toMatchObject({ importState: 'waiting', importMessage: 'Waiting for S01E02 to be added to the title' });
    expect(encodes).toEqual([]);

    episodes.push({ id: 'e2', season: 1, number: 2, name: null, status: null });
    await engine.retryWaitingImports();
    expect((await engine.get(d.id))?.importState).toBe('done');
    expect(encodes).toHaveLength(1);
    expect(encodes[0].episodeId).toBe('e2');
    expect(encodes[0].file).toMatch(/\.mkv$/);
  });
});

describe('no built-in trackers', () => {
  it('ships no tracker defaults and ignores 1.0.0’s saved default list', async () => {
    const manifest = JSON.parse(readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'plugin.json'), 'utf8'));
    expect(manifest.settings.find((s: { name: string }) => s.name === 'trackers').default).toBe('');
    expect(manifest.settings.find((s: { name: string }) => s.name === 'trackerListUrl')).toBeUndefined();

    // The hash in engine.ts is of the old list; any other list the user typed is kept.
    const { api } = fakeApi({ trackers: 'http://tracker.example.lan:6969/announce\nudp://seedbox.example.lan:6969/announce' });
    const e = new Engine(api);
    expect(await e.trackers()).toEqual(['http://tracker.example.lan:6969/announce', 'udp://seedbox.example.lan:6969/announce']);
  });
});
