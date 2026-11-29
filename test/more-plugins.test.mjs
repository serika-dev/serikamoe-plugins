// Tests for push-notifications, anilist-sync, watch-stats, storage-report and rss-feed,
// against a fake SerikaMoe plugin API. Run with: node --test
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

const owner = { id: 'u1', username: 'owner', role: 'owner' };

function fakeApi(id, settings = {}, extra = {}) {
  const manifest = JSON.parse(readFileSync(new URL(`../plugins/${id}/plugin.json`, import.meta.url)));
  const defaults = Object.fromEntries((manifest.settings ?? []).map((f) => [f.name, f.default ?? (f.type === 'toggle' ? false : '')]));
  const kv = new Map();
  const handlers = {};
  const pages = {};
  const routes = {};
  const schedules = [];
  const logs = [];
  const api = {
    apiVersion: 1,
    serikamoeVersion: '1.0.141',
    plugin: { id, name: manifest.name, version: manifest.version },
    paths: { media: '/nonexistent', data: '/nonexistent', temp: '/nonexistent', plugin: '/nonexistent' },
    on: (event, fn) => ((handlers[event] ??= []).push(fn)),
    registerRoute: (method, p, fn, opts) => (routes[`${method} ${p}`] = { fn, auth: opts?.auth ?? 'admin' }),
    registerAdminPage: (p) => (pages[p.id] = p),
    schedule: (ms, fn) => schedules.push(fn),
    log: (...a) => logs.push(a.join(' ')),
    settings: { get: () => ({ ...defaults, ...settings }), onChange() {} },
    storage: {
      get: async (k) => structuredClone(kv.get(k)),
      set: async (k, v) => void kv.set(k, structuredClone(v)),
      delete: async (k) => void kv.delete(k),
      list: async (prefix = '') => [...kv].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, value]) => ({ key, value: structuredClone(value) })),
    },
    library: {
      getTitle: async (tid) => ({ id: tid, title: tid === 't2' ? 'Paper Lanterns' : 'Moonlit Harbor', kind: 'series', year: 2026, coverUrl: 'https://img.example/cover.jpg', anilistId: 1, malId: 2 }),
      getEpisodes: async () => [{ id: 'e1' }, { id: 'e2' }],
      getEpisode: async (eid) => ({ id: eid, titleId: eid.startsWith('x') ? 't2' : 't1', season: 1, number: Number(eid.replace(/\D/g, '')), name: null, external: { anilistId: 101, malId: 2, serikaTrackId: null, episode: Number(eid.replace(/\D/g, '')) } }),
    },
    ...extra,
  };
  const emit = async (event, payload) => {
    for (const h of handlers[event] ?? []) await h(payload);
  };
  return { api, emit, kv, pages, routes, schedules, logs, handlers, manifest };
}

let calls;
const realFetch = globalThis.fetch;
function mockFetch(respond) {
  calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init, body: init.body ? JSON.parse(init.body) : undefined });
    const r = (await respond(String(url), init, init.body ? JSON.parse(init.body) : undefined)) ?? { status: 200, json: {} };
    return new Response(JSON.stringify(r.json ?? {}), { status: r.status ?? 200, headers: { 'Content-Type': 'application/json', ...(r.headers ?? {}) } });
  };
}
afterEach(() => {
  globalThis.fetch = realFetch;
});

const route = (f, key, params = {}, url = 'https://media.example.com/x', user = owner) => f.routes[key].fn(new Request(url), { params, url: new URL(url), user });

describe('the new plugins', () => {
  for (const id of ['push-notifications', 'anilist-sync', 'watch-stats', 'storage-report', 'rss-feed']) {
    it(`${id} activates and renders its admin page`, async () => {
      const mod = await import(`../plugins/${id}/index.mjs`);
      const f = fakeApi(id);
      await mod.activate(f.api);
      assert.equal(Object.keys(f.pages).length, 1);
      const sections = await Object.values(f.pages)[0].render({ user: owner });
      assert.ok(Array.isArray(sections) && sections.length > 0);
      for (const s of sections) assert.ok(['text', 'notice', 'stats', 'form', 'table', 'actions'].includes(s.type), `unknown section ${s.type}`);
      await mod.deactivate?.();
    });
  }
});

describe('push-notifications', () => {
  it('knows quiet hours across midnight', async () => {
    const { inQuietHours } = await import('../plugins/push-notifications/index.mjs');
    const at = (h, m = 0) => new Date(2026, 0, 1, h, m);
    assert.equal(inQuietHours('23:00-08:00', at(23, 30)), true);
    assert.equal(inQuietHours('23:00-08:00', at(7, 59)), true);
    assert.equal(inQuietHours('23:00-08:00', at(8, 0)), false);
    assert.equal(inQuietHours('13:00-14:00', at(13, 30)), true);
    assert.equal(inQuietHours('nonsense', at(1)), false);
  });

  it('sends to ntfy with the token, quietly in quiet hours', async () => {
    const { deliver } = await import('../plugins/push-notifications/index.mjs');
    mockFetch(() => ({ status: 200 }));
    await deliver({ service: 'ntfy', ntfyServer: 'https://ntfy.example.com/', ntfyTopic: 'my-topic', ntfyToken: 'tk_abc' }, { title: 'T', body: 'B', url: 'https://m.example/title/1', quiet: true });
    assert.equal(calls[0].url, 'https://ntfy.example.com/');
    assert.equal(calls[0].init.headers.Authorization, 'Bearer tk_abc');
    assert.deepEqual([calls[0].body.topic, calls[0].body.priority, calls[0].body.click], ['my-topic', 2, 'https://m.example/title/1']);
  });

  it('escapes Telegram HTML and refuses a bad token without sending', async () => {
    const { deliver } = await import('../plugins/push-notifications/index.mjs');
    mockFetch(() => ({ status: 200, json: { ok: true } }));
    await deliver({ service: 'telegram', telegramToken: `123456789:${'A'.repeat(35)}`, telegramChat: '-1001234' }, { title: '<b>x</b> & y', body: 'a<b' });
    assert.match(calls[0].url, /^https:\/\/api\.telegram\.org\/bot123456789:A+\/sendMessage$/);
    assert.match(calls[0].body.text, /&lt;b&gt;x&lt;\/b&gt; &amp; y/);
    await assert.rejects(deliver({ service: 'telegram', telegramToken: 'nope', telegramChat: '1' }, { title: 't', body: 'b' }), /bot token/);
    assert.equal(calls.length, 1);
  });

  it('sends Gotify and Pushover in their own formats', async () => {
    const { deliver } = await import('../plugins/push-notifications/index.mjs');
    mockFetch(() => ({ status: 200 }));
    await deliver({ service: 'gotify', gotifyServer: 'http://gotify.lan', gotifyToken: 'AbC' }, { title: 'T', body: 'B' });
    assert.equal(calls[0].url, 'http://gotify.lan/message');
    assert.equal(calls[0].init.headers['X-Gotify-Key'], 'AbC');
    await deliver({ service: 'pushover', pushoverToken: 'a'.repeat(30), pushoverUser: 'b'.repeat(30) }, { title: 'T', body: 'B', quiet: true });
    assert.equal(calls[1].url, 'https://api.pushover.net/1/messages.json');
    assert.equal(calls[1].body.priority, -1);
  });

  it('logs failures with the reason', async () => {
    const mod = await import('../plugins/push-notifications/index.mjs');
    const f = fakeApi('push-notifications', { ntfyTopic: 'topic' });
    await mod.activate(f.api);
    mockFetch(() => ({ status: 403, json: { error: 'forbidden' } }));
    await f.emit('title.added', { titleId: 't1', source: 'manual' });
    await new Promise((r) => setTimeout(r, 10));
    const log = f.kv.get('log');
    assert.equal(log[0].ok, false);
    assert.match(log[0].error, /refused the token/);
    mod.deactivate();
  });
});

describe('anilist-sync', () => {
  it('plans forward-only changes', async () => {
    const { plan } = await import('../plugins/anilist-sync/index.mjs');
    const now = new Date(2026, 10, 29);
    const opts = { addToList: true, markCompleted: true, now };
    assert.deepEqual(plan({ id: 5, episodes: 12, mediaListEntry: null }, 1, opts), { mediaId: 5, progress: 1, status: 'CURRENT', startedAt: { year: 2026, month: 11, day: 29 } });
    assert.deepEqual(plan({ id: 5, episodes: 12, mediaListEntry: { status: 'CURRENT', progress: 3 } }, 4, opts), { mediaId: 5, progress: 4 });
    assert.equal(plan({ id: 5, episodes: 12, mediaListEntry: { status: 'CURRENT', progress: 6 } }, 4, opts), null);
    assert.equal(plan({ id: 5, episodes: 12, mediaListEntry: { status: 'COMPLETED', progress: 12 } }, 12, opts), null);
    assert.equal(plan({ id: 5, episodes: 12, mediaListEntry: null }, 1, { ...opts, addToList: false }), null);
    assert.deepEqual(plan({ id: 5, episodes: 12, mediaListEntry: { status: 'CURRENT', progress: 11 } }, 12, opts), { mediaId: 5, progress: 12, status: 'COMPLETED', completedAt: { year: 2026, month: 11, day: 29 } });
    assert.deepEqual(plan({ id: 5, episodes: null, mediaListEntry: { status: 'PAUSED', progress: 2 } }, 3, opts), { mediaId: 5, progress: 3, status: 'CURRENT' });
  });

  it('links with a token and syncs a finished episode to the linked entry', async () => {
    const mod = await import('../plugins/anilist-sync/index.mjs');
    const f = fakeApi('anilist-sync');
    await mod.activate(f.api);
    mockFetch((url, init, body) => {
      if (body.query.includes('Viewer')) return { json: { data: { Viewer: { id: 9, name: 'luna' } } } };
      if (body.query.includes('Media(')) return { json: { data: { Media: { id: body.variables.id, episodes: 12, mediaListEntry: { status: 'CURRENT', progress: 1 } } } } };
      return { json: { data: { SaveMediaListEntry: { id: 1, status: 'CURRENT', progress: body.variables.progress } } } };
    });
    const r = await f.pages.anilist.actions.link({ token: 'x'.repeat(40) }, { user: owner });
    assert.match(r.message, /luna/);
    await f.emit('playback.progress', { userId: 'u1', profileId: 'u1', episodeId: 'e2', position: 1400, duration: 1420, completed: true });
    const save = calls.find((c) => c.body.query.includes('SaveMediaListEntry'));
    assert.deepEqual([save.body.variables.mediaId, save.body.variables.progress], [101, 2]);
    assert.equal(save.init.headers.Authorization, `Bearer ${'x'.repeat(40)}`);
    assert.equal(f.kv.get('log')[0].ok, true);
    // The same episode again doesn't sync twice; other profiles don't count by default.
    const n = calls.length;
    await f.emit('playback.progress', { userId: 'u1', profileId: 'u1', episodeId: 'e2', position: 1410, duration: 1420, completed: true });
    await f.emit('playback.progress', { userId: 'u1', profileId: 'p2', episodeId: 'e3', position: 1410, duration: 1420, completed: true });
    assert.equal(calls.length, n);
  });

  it('records a rejected token as a failed sync', async () => {
    const mod = await import('../plugins/anilist-sync/index.mjs');
    const f = fakeApi('anilist-sync');
    await mod.activate(f.api);
    await f.api.storage.set('link:u1', { token: 'y'.repeat(40), username: 'owner', name: 'luna' });
    mockFetch(() => ({ status: 401, json: { errors: [{ message: 'Invalid token', status: 401 }] } }));
    await f.emit('playback.progress', { userId: 'u1', profileId: 'u1', episodeId: 'e5', position: 1, duration: 1, completed: true });
    assert.match(f.kv.get('log')[0].error, /rejected the token/);
  });
});

describe('watch-stats', () => {
  it('credits real watching, not seeks', async () => {
    const { credit } = await import('../plugins/watch-stats/index.mjs');
    assert.equal(credit(null, 100, 0), 0);
    assert.equal(credit({ position: 100, at: 0 }, 110, 10_000), 10);
    assert.equal(credit({ position: 100, at: 0 }, 900, 10_000), 25); // a seek: capped at 2× the time passed + 5
    assert.equal(credit({ position: 100, at: 0 }, 50, 10_000), 0);
  });

  it('finds streaks', async () => {
    const { streaks } = await import('../plugins/watch-stats/index.mjs');
    assert.deepEqual(streaks(['2026-01-01', '2026-01-02', '2026-01-03', '2026-01-05'], '2026-01-05'), { longest: 3, current: 1 });
    assert.deepEqual(streaks(['2026-02-27', '2026-02-28', '2026-03-01'], '2026-03-02'), { longest: 3, current: 3 });
    assert.deepEqual(streaks(['2026-01-01'], '2026-01-09'), { longest: 1, current: 0 });
    assert.deepEqual(streaks([], '2026-01-09'), { longest: 0, current: 0 });
  });

  it('counts watching per profile and title, and gives each account only its own year', async () => {
    const mod = await import('../plugins/watch-stats/index.mjs');
    const f = fakeApi('watch-stats');
    await mod.activate(f.api);
    const t0 = Date.now();
    const realNow = Date.now;
    try {
      let now = t0;
      Date.now = () => now;
      // An hour of watching, one ping a minute.
      for (let i = 0; i <= 60; i++) {
        now = t0 + i * 60_000;
        await f.emit('playback.progress', { userId: 'u1', profileId: 'u1', episodeId: 'e1', position: i * 60, duration: 3700, completed: i === 60 });
      }
      await f.emit('playback.progress', { userId: 'u2', profileId: 'u2', episodeId: 'x7', position: 1, duration: 1400, completed: true });
    } finally {
      Date.now = realNow;
    }
    const year = new Date().getFullYear();
    const mine = await route(f, 'GET /me', {}, 'https://media.example.com/api/plugins/watch-stats/me', owner);
    assert.equal(mine.episodes, 1);
    assert.equal(mine.top[0].title, 'Moonlit Harbor');
    assert.equal(mine.hours, 1);
    const theirs = await route(f, 'GET /me', {}, 'https://m.example/x', { id: 'u2', username: 'guest', role: 'member' });
    assert.equal(theirs.top[0].title, 'Paper Lanterns');
    assert.equal(theirs.top.length, 1);
    assert.equal(f.routes['GET /me'].auth, 'user');
    const page = await route(f, 'GET /wrapped', {}, 'https://m.example/x', owner);
    const html = await page.text();
    assert.match(html, new RegExp(`Your <em>${year}</em>`));
    assert.match(page.headers.get('Content-Security-Policy'), /default-src 'none'/);
    assert.ok(f.kv.get(`pty:u1:${year}`));
  });

  it('escapes names on the year-in-review page', async () => {
    const { wrappedPage } = await import('../plugins/watch-stats/index.mjs');
    const html = wrappedPage('<script>', { year: 2026, hours: 1, episodes: 1, titles: 1, days: 1, streak: 1, top: [{ title: '<img src=x>', hours: 1, episodes: 1 }], byMonth: Array(12).fill(0) });
    assert.doesNotMatch(html, /<script>|<img/);
  });
});

describe('storage-report', () => {
  it('measures folders and old work files, and flags low disks', async () => {
    const { measure, isLow } = await import('../plugins/storage-report/index.mjs');
    const dir = mkdtempSync(path.join(tmpdir(), 'sr-'));
    try {
      mkdirSync(path.join(dir, 'a', 'b'), { recursive: true });
      writeFileSync(path.join(dir, 'a', 'one'), Buffer.alloc(1000));
      writeFileSync(path.join(dir, 'a', 'b', 'two'), Buffer.alloc(500));
      const old = new Date(Date.now() - 5 * 86_400_000);
      utimesSync(path.join(dir, 'a', 'b', 'two'), old, old);
      const m = await measure(dir, { olderThan: Date.now() - 86_400_000 });
      assert.deepEqual([m.bytes, m.files, m.oldBytes, m.oldFiles], [1500, 2, 500, 1]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const GB = 1024 ** 3;
    assert.equal(isLow({ total: 100 * GB, free: 5 * GB }, 90, 0), true);
    assert.equal(isLow({ total: 100 * GB, free: 50 * GB }, 90, 20), false);
    assert.equal(isLow({ total: 1000 * GB, free: 15 * GB }, 0, 20), true);
  });

  it('reports encoded video per title from a real data folder', async () => {
    const mod = await import('../plugins/storage-report/index.mjs');
    const dir = mkdtempSync(path.join(tmpdir(), 'sr-'));
    try {
      mkdirSync(path.join(dir, 'encoded', 'media', 'm1', 'hls'), { recursive: true });
      mkdirSync(path.join(dir, 'encoded', 'media', 'm2'), { recursive: true });
      mkdirSync(path.join(dir, 'thumbs'));
      writeFileSync(path.join(dir, 'encoded', 'media', 'm1', 'hls', 'seg.ts'), Buffer.alloc(4000));
      writeFileSync(path.join(dir, 'encoded', 'media', 'm2', 'seg.ts'), Buffer.alloc(100));
      writeFileSync(path.join(dir, 'serika.db'), Buffer.alloc(50));
      const f = fakeApi('storage-report', { measureMedia: false });
      f.api.paths = { data: dir, media: dir, temp: path.join(dir, 'tmp'), plugin: dir };
      await mod.activate(f.api);
      await f.emit('media.ready', { mediaId: 'm1', episodeId: 'e1' });
      await f.pages.storage.actions.measure();
      for (let i = 0; i < 100 && !f.kv.get('report'); i++) await new Promise((r) => setTimeout(r, 10));
      const r = f.kv.get('report');
      assert.equal(r.titles[0].title, 'Moonlit Harbor');
      assert.equal(r.titles[0].bytes, 4000);
      assert.deepEqual(r.unknown, { bytes: 100, count: 1 });
      assert.ok(r.folders.some((x) => x.label === 'Database' && x.bytes === 50));
      assert.ok(r.disks.length >= 1);
      const sections = await f.pages.storage.render({ user: owner });
      assert.ok(sections.some((s) => s.type === 'table' && s.title === 'Encoded video by title'));
      mod.deactivate();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('rss-feed', () => {
  it('serves RSS and JSON only with the right code, grouping episodes per title', async () => {
    const mod = await import('../plugins/rss-feed/index.mjs');
    const f = fakeApi('rss-feed', { siteUrl: 'https://media.example.com/' });
    await mod.activate(f.api);
    await f.emit('title.added', { titleId: 't1', source: 'manual' });
    await f.emit('media.ready', { mediaId: 'm1', episodeId: 'e1' });
    await f.emit('media.ready', { mediaId: 'm2', episodeId: 'e2' });
    await f.emit('media.ready', { mediaId: 'm3', episodeId: 'x3' });
    const token = f.kv.get('token');
    assert.match(token, /^[0-9a-f]{48}$/);
    assert.equal(f.routes['GET /rss/:token'].auth, 'public');

    const bad = await route(f, 'GET /rss/:token', { token: 'nope' });
    assert.equal(bad.status, 404);

    const res = await route(f, 'GET /rss/:token', { token });
    const body = await res.text();
    assert.match(res.headers.get('Content-Type'), /rss\+xml/);
    assert.equal((body.match(/<item>/g) ?? []).length, 3);
    assert.match(body, /Moonlit Harbor: 2 new episodes/);
    assert.match(body, /<link>https:\/\/media\.example\.com\/title\/t1<\/link>/);

    const json = await (await route(f, 'GET /json/:token', { token })).json();
    assert.equal(json.version, 'https://jsonfeed.org/version/1.1');
    assert.equal(json.items[0].title, 'Paper Lanterns: Episode 3');
  });

  it('escapes titles in the XML', async () => {
    const { rss, entry } = await import('../plugins/rss-feed/index.mjs');
    const xml = rss({ title: 'A & B', home: 'https://x' }, [entry({ type: 'title', titleId: 't', title: '<Tom & "Jerry">', kind: 'movie', year: 2026, at: new Date().toISOString() }, 'https://x')]);
    assert.match(xml, /New: &lt;Tom &amp; &quot;Jerry&quot;&gt;/);
    assert.doesNotMatch(xml, /<Tom/);
  });

  it('makes a new code on request, and the old one stops working', async () => {
    const mod = await import('../plugins/rss-feed/index.mjs');
    const f = fakeApi('rss-feed');
    await mod.activate(f.api);
    await new Promise((r) => setTimeout(r, 5));
    const old = f.kv.get('token');
    await f.pages.feed.actions.rotate();
    assert.notEqual(f.kv.get('token'), old);
    assert.equal((await route(f, 'GET /json/:token', { token: old })).status, 404);
  });
});
