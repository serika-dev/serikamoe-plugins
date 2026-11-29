// Loads each plugin against a fake SerikaMoe plugin API and checks what it does.
// Run with: node --test
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, it } from 'node:test';

function fakeApi(id, settings = {}, extra = {}) {
  const manifest = JSON.parse(readFileSync(new URL(`../plugins/${id}/plugin.json`, import.meta.url)));
  const defaults = Object.fromEntries((manifest.settings ?? []).map((f) => [f.name, f.default ?? (f.type === 'toggle' ? false : '')]));
  const kv = new Map();
  const handlers = {};
  const pages = {};
  const logs = [];
  const api = {
    apiVersion: 1,
    serikamoeVersion: '1.0.141',
    plugin: { id, name: manifest.name, version: manifest.version },
    paths: { media: '/tmp', data: '/tmp', temp: '/tmp', plugin: '/tmp' },
    on: (event, fn) => ((handlers[event] ??= []).push(fn)),
    registerRoute() {},
    registerAdminPage: (p) => (pages[p.id] = p),
    schedule() {},
    log: (...a) => logs.push(a.join(' ')),
    settings: { get: () => ({ ...defaults, ...settings }), onChange() {} },
    storage: {
      get: async (k) => kv.get(k),
      set: async (k, v) => void kv.set(k, structuredClone(v)),
      delete: async (k) => void kv.delete(k),
      list: async (prefix = '') => [...kv].filter(([k]) => k.startsWith(prefix)).sort().map(([key, value]) => ({ key, value })),
    },
    library: {
      getTitle: async (tid) => ({ id: tid, title: 'Moonlit Harbor', kind: 'series', year: 2026, coverUrl: 'https://img.example/cover.jpg', anilistId: 1, malId: 2 }),
      getEpisodes: async () => [{ id: 'e1' }, { id: 'e2' }],
      getEpisode: async (eid) => ({ id: eid, titleId: 't1', season: 1, number: Number(eid.slice(1)), name: null, external: { anilistId: 1, malId: 2, serikaTrackId: null, episode: Number(eid.slice(1)) } }),
    },
    ...extra,
  };
  const emit = async (event, payload) => {
    for (const h of handlers[event] ?? []) await h(payload);
  };
  return { api, emit, kv, pages, logs, handlers, manifest };
}

let calls;
const realFetch = globalThis.fetch;
function mockFetch(respond) {
  calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init, body: init.body ? JSON.parse(init.body) : undefined });
    const r = (await respond(String(url), init)) ?? { status: 200, json: {} };
    return new Response(JSON.stringify(r.json ?? {}), { status: r.status ?? 200, headers: { 'Content-Type': 'application/json' } });
  };
}
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe('every plugin', () => {
  for (const id of ['discord-notifications', 'serikatrack-sync', 'webhooks']) {
    it(`${id} activates and registers an admin page`, async () => {
      const mod = await import(`../plugins/${id}/index.mjs`);
      const f = fakeApi(id);
      await mod.activate(f.api);
      assert.equal(Object.keys(f.pages).length, 1);
      const page = Object.values(f.pages)[0];
      const sections = await page.render({ user: { id: 'u1', username: 'owner', role: 'owner' } });
      assert.ok(Array.isArray(sections) && sections.length > 0);
      await mod.deactivate?.();
    });
  }
});

describe('discord-notifications', () => {
  const webhookUrl = 'https://discord.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz_ABCDEF';

  it('posts new titles without allowing mentions', async () => {
    const mod = await import('../plugins/discord-notifications/index.mjs');
    const f = fakeApi('discord-notifications', { webhookUrl, siteUrl: 'https://media.example.com/' });
    mockFetch(() => ({ status: 200 }));
    await mod.activate(f.api);
    await f.emit('title.added', { titleId: 't1', source: 'anilist' });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, `${webhookUrl}?wait=true`);
    assert.deepEqual(calls[0].body.allowed_mentions, { parse: [] });
    assert.equal(calls[0].body.embeds[0].url, 'https://media.example.com/title/t1');
    assert.equal((await f.api.storage.get('stats')).sent, 1);
    mod.deactivate();
  });

  it('refuses a webhook URL that is not Discord', async () => {
    const mod = await import('../plugins/discord-notifications/index.mjs');
    const f = fakeApi('discord-notifications', { webhookUrl: 'https://evil.example/api/webhooks/1/2' });
    mockFetch(() => ({ status: 200 }));
    await mod.activate(f.api);
    await assert.rejects(f.pages.activity.actions.test({}, { user: { username: 'owner' } }), /webhook URL/);
    assert.equal(calls.length, 0);
    mod.deactivate();
  });
});

describe('serikatrack-sync', () => {
  const user = { id: 'u1', username: 'owner', role: 'owner' };
  let mod;
  let f;
  beforeEach(async () => {
    mod = await import('../plugins/serikatrack-sync/index.mjs');
    f = fakeApi('serikatrack-sync');
  });

  it('links an account with a key', async () => {
    mockFetch((url) => (url.endsWith('/me') ? { json: { username: 'luna' } } : null));
    await mod.activate(f.api);
    const r = await f.pages.sync.actions.link({ key: 'st_abcdefghijklmnop' }, { user });
    assert.match(r.message, /@luna/);
    assert.equal(calls[0].init.headers.Authorization, 'Bearer st_abcdefghijklmnop');
    assert.equal((await f.api.storage.get('link:u1')).username, 'luna');
    const bad = await f.pages.sync.actions.link({ key: 'nope' }, { user });
    assert.equal(bad.ok, false);
  });

  it('raises progress on a finished episode and completes the show at the end', async () => {
    await f.api.storage.set('link:u1', { key: 'st_abcdefghijklmnop', username: 'luna' });
    mockFetch((url, init) => {
      if (url.includes('/anime/lookup?anilist_id=1')) return { json: { id: 77, episodes: 2, title: { romaji: 'Moonlit Harbor' } } };
      if (url.endsWith('/me/list/77') && (init.method ?? 'GET') === 'GET') return { status: 404 };
      return { json: {} };
    });
    await mod.activate(f.api);
    await f.emit('playback.progress', { userId: 'u1', profileId: 'u1', episodeId: 'e1', position: 1400, duration: 1440, completed: true });
    const put = calls.find((c) => c.init.method === 'PUT');
    assert.equal(put.url, 'https://track.serika.moe/api/v1/me/list/77');
    assert.equal(put.body.progress, 1);
    assert.equal(put.body.status, 'watching');
    calls.length = 0;
    await f.emit('playback.progress', { userId: 'u1', profileId: 'u1', episodeId: 'e2', position: 1400, duration: 1440, completed: true });
    const last = calls.find((c) => c.init.method === 'PUT');
    assert.equal(last.body.status, 'completed');
    assert.ok(last.body.completed_at);
  });

  it("ignores other profiles, unfinished episodes and unlinked accounts", async () => {
    await f.api.storage.set('link:u1', { key: 'st_abcdefghijklmnop', username: 'luna' });
    mockFetch(() => ({ json: {} }));
    await mod.activate(f.api);
    await f.emit('playback.progress', { userId: 'u1', profileId: 'kid', episodeId: 'e1', completed: true });
    await f.emit('playback.progress', { userId: 'u1', profileId: 'u1', episodeId: 'e1', completed: false });
    await f.emit('playback.progress', { userId: 'u2', profileId: 'u2', episodeId: 'e1', completed: true });
    assert.equal(calls.length, 0);
  });

  it('never lowers progress', async () => {
    await f.api.storage.set('link:u1', { key: 'st_abcdefghijklmnop', username: 'luna' });
    mockFetch((url) => {
      if (url.includes('/anime/lookup')) return { json: { id: 77, episodes: 12 } };
      if (url.endsWith('/me/list/77')) return { json: { status: 'watching', progress: 5 } };
      return { json: {} };
    });
    await mod.activate(f.api);
    await f.emit('playback.progress', { userId: 'u1', profileId: 'u1', episodeId: 'e3', completed: true });
    assert.equal(calls.filter((c) => c.init.method === 'PUT').length, 0);
  });

  const withInstanceKey = (key, settings = {}) =>
    fakeApi('serikatrack-sync', settings, { serikaTrack: { key: () => key, ownerUserId: async () => 'u1' } });
  const trackApi = (scopes) => (url, init) => {
    if (url.endsWith('/me')) return { json: { username: 'serika', scopes } };
    if (url.includes('/anime/lookup')) return { json: { id: 77, episodes: 12 } };
    if (url.endsWith('/me/list/77') && (init.method ?? 'GET') === 'GET') return { status: 404 };
    return { json: {} };
  };
  const sectionTypes = (s) => s.map((x) => x.type);

  it('uses the instance key for the owner, with no key form', async () => {
    f = withInstanceKey('st_instance_key_123');
    mockFetch(trackApi(['read', 'write']));
    await mod.activate(f.api);
    const page = await f.pages.sync.render({ user });
    assert.match(page[0].text, /Using this instance’s SerikaTrack key \(@serika\)/);
    assert.equal(page.find((s) => s.type === 'form').title, 'Use my own key instead');
    assert.equal(f.pages.sync.title, 'SerikaTrack Sync');

    calls.length = 0;
    await f.emit('playback.progress', { userId: 'u1', profileId: 'u1', episodeId: 'e1', completed: true });
    const put = calls.find((c) => c.init.method === 'PUT');
    assert.equal(put.init.headers.Authorization, 'Bearer st_instance_key_123');

    // Another admin isn't synced to the owner's list unless the setting says so.
    calls.length = 0;
    await f.emit('playback.progress', { userId: 'u2', profileId: 'u2', episodeId: 'e1', completed: true });
    assert.equal(calls.filter((c) => c.init.method === 'PUT').length, 0);
    const other = await f.pages.sync.render({ user: { id: 'u2', username: 'mod', role: 'admin' } });
    assert.match(other[0].text, /only syncs the owner’s watching/);
    assert.equal(other.find((s) => s.type === 'form').title, 'Link your account');
  });

  it('syncs everyone on the instance key when set to', async () => {
    f = withInstanceKey('st_instance_key_123', { instanceKeyFor: 'everyone' });
    mockFetch(trackApi(['read', 'write']));
    await mod.activate(f.api);
    await f.emit('playback.progress', { userId: 'u2', profileId: 'u2', episodeId: 'e1', completed: true });
    assert.ok(calls.find((c) => c.init.method === 'PUT'));
  });

  it('asks for a key when the instance key can only read, and says why', async () => {
    f = withInstanceKey('st_instance_key_123');
    mockFetch(trackApi(['read']));
    await mod.activate(f.api);
    const page = await f.pages.sync.render({ user });
    assert.equal(page[0].tone, 'warn');
    assert.match(page[0].text, /can only read/);
    assert.ok(sectionTypes(page).includes('form'));
    calls.length = 0;
    await f.emit('playback.progress', { userId: 'u1', profileId: 'u1', episodeId: 'e1', completed: true });
    assert.equal(calls.filter((c) => c.init.method === 'PUT').length, 0);
  });

  it('asks for a key when the instance has none, and prefers a linked key', async () => {
    f = withInstanceKey(null);
    mockFetch(trackApi(['read', 'write']));
    await mod.activate(f.api);
    const page = await f.pages.sync.render({ user });
    assert.match(page[0].text, /No SerikaTrack key is set up/);
    assert.ok(sectionTypes(page).includes('form'));

    const g = withInstanceKey('st_instance_key_123');
    await g.api.storage.set('link:u1', { key: 'st_abcdefghijklmnop', username: 'luna' });
    await mod.activate(g.api);
    const linked = await g.pages.sync.render({ user });
    assert.match(linked[0].text, /your own key, linked to @luna/);
    calls.length = 0;
    await g.emit('playback.progress', { userId: 'u1', profileId: 'u1', episodeId: 'e5', completed: true });
    assert.equal(calls.find((c) => c.init.method === 'PUT').init.headers.Authorization, 'Bearer st_abcdefghijklmnop');
  });

  it('refuses a read-only key when linking', async () => {
    mockFetch(trackApi(['read']));
    await mod.activate(f.api);
    const r = await f.pages.sync.actions.link({ key: 'st_abcdefghijklmnop' }, { user });
    assert.equal(r.ok, false);
    assert.match(r.message, /only read/);
  });
});

describe('webhooks', () => {
  it('signs deliveries with the secret', async () => {
    const mod = await import('../plugins/webhooks/index.mjs');
    const f = fakeApi('webhooks', { urls: 'https://hooks.example/a\nnot a url', secret: 's3cret' });
    mockFetch(() => ({ status: 204 }));
    await mod.activate(f.api);
    await f.emit('media.ready', { mediaId: 'm1', episodeId: 'e4' });
    assert.equal(calls.length, 1);
    const { init } = calls[0];
    assert.equal(init.headers['X-SerikaMoe-Event'], 'media.ready');
    assert.equal(init.headers['X-SerikaMoe-Signature'], `sha256=${createHmac('sha256', 's3cret').update(init.body).digest('hex')}`);
    const body = JSON.parse(init.body);
    assert.equal(body.data.episode.number, 4);
    assert.equal(body.data.title.title, 'Moonlit Harbor');
    mod.deactivate();
  });

  it('only sends the events that are switched on', async () => {
    const mod = await import('../plugins/webhooks/index.mjs');
    const f = fakeApi('webhooks', { urls: 'https://hooks.example/a', events: 'user.created' });
    mockFetch(() => ({ status: 200 }));
    await mod.activate(f.api);
    await f.emit('media.ready', { mediaId: 'm1', episodeId: 'e1' });
    await f.emit('user.created', { userId: 'u9', username: 'new' });
    assert.deepEqual(calls.map((c) => c.body.event), ['user.created']);
    mod.deactivate();
  });
});
