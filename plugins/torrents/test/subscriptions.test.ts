import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Engine } from '../src/engine';
import { parseFeed } from '../src/feed';
import { parseHosts, safeGet, withKey } from '../src/net';
import { parseRelease } from '../src/release';
import type { PluginApi } from '../src/serikamoe';
import { fromForm, judge, Subscriptions, type Seen, type Subscription } from '../src/subscriptions';

const HASH = (c: string) => c.repeat(40);

describe('release names', () => {
  it('reads group, episode, version and resolution', () => {
    expect(parseRelease('[my-group] Some Show - 05v2 (1080p) [ABCD1234].mkv')).toEqual({ group: 'my-group', season: null, episode: 5, version: 2, resolution: 1080, batch: false });
    expect(parseRelease('Some.Show.S02E07.720p.WEB.h264-mygroup')).toMatchObject({ group: 'mygroup', season: 2, episode: 7, version: 1, resolution: 720 });
    expect(parseRelease('Some Show 1x03 480p')).toMatchObject({ season: 1, episode: 3, resolution: 480 });
    expect(parseRelease('[grp] Some Show E12 [2160p]')).toMatchObject({ group: 'grp', episode: 12, resolution: 2160 });
    expect(parseRelease('Some Show Episode 4')).toMatchObject({ episode: 4 });
    expect(parseRelease('Some Show Season 3 - 08')).toMatchObject({ season: 3, episode: 8 });
  });
  it('spots batches and names without an episode', () => {
    expect(parseRelease('[my-group] Some Show - 01-12 (1080p)')).toMatchObject({ batch: true, episode: null });
    expect(parseRelease('[my-group] Some Show (Batch) [1080p]')).toMatchObject({ batch: true, episode: null });
    expect(parseRelease('Some Show 2026 1080p')).toMatchObject({ episode: null, resolution: 1080 });
  });
  it('doesn’t take a checksum or resolution for an episode', () => {
    expect(parseRelease('[my-group] Some Show [1080p][12345678]').episode).toBeNull();
  });
});

const RSS = `<?xml version="1.0"?>
<rss version="2.0" xmlns:torznab="http://torznab.com/schemas/2015/feed">
<channel><title>Home tracker</title>
<item><title>[my-group] Some Show - 02 (1080p)</title><guid>g2</guid><pubDate>Tue, 03 Nov 2026 12:00:00 GMT</pubDate>
  <enclosure url="http://tracker.example.lan/dl/2.torrent" length="734003200" type="application/x-bittorrent"/></item>
<item><title><![CDATA[[my-group] Some Show - 01 (1080p) & more]]></title><guid>g1</guid><pubDate>Tue, 27 Oct 2026 12:00:00 GMT</pubDate>
  <link>magnet:?xt=urn:btih:${HASH('a')}&amp;dn=one</link>
  <torznab:attr name="size" value="700000000"/></item>
<item><title>No link at all</title><guid>g0</guid></item>
</channel></rss>`;

const ATOM = `<feed xmlns="http://www.w3.org/2005/Atom"><title>Seedbox</title>
<entry><title>Some.Show.S01E03.720p-grp</title><id>urn:x:3</id><updated>2026-11-10T10:00:00Z</updated>
<link rel="alternate" href="http://seedbox.example.lan/view/3"/><link rel="enclosure" type="application/x-bittorrent" href="http://seedbox.example.lan/dl/3.torrent" length="123"/></entry>
</feed>`;

const TORZNAB = `<rss><channel><item><title>[my-group] Some Show - 04 (720p)</title><guid>http://t.lan/details/4</guid>
<link>http://t.lan/api?t=get&amp;id=4</link>
<torznab:attr name="infohash" value="${HASH('B')}"/><torznab:attr name="magneturl" value="magnet:?xt=urn:btih:${HASH('b')}"/><torznab:attr name="size" value="1048576"/></item></channel></rss>`;

describe('feeds', () => {
  it('reads RSS with enclosures, CDATA and magnets', () => {
    const items = parseFeed(RSS);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ id: 'g2', title: '[my-group] Some Show - 02 (1080p)', torrentUrl: 'http://tracker.example.lan/dl/2.torrent', magnet: null, size: 734003200, publishedAt: '2026-11-03T12:00:00.000Z' });
    expect(items[1]).toMatchObject({ id: HASH('a'), title: '[my-group] Some Show - 01 (1080p) & more', magnet: `magnet:?xt=urn:btih:${HASH('a')}&dn=one`, infoHash: HASH('a'), size: 700000000 });
  });
  it('reads Atom', () => {
    expect(parseFeed(ATOM)).toEqual([
      { id: 'urn:x:3', title: 'Some.Show.S01E03.720p-grp', guid: 'urn:x:3', magnet: null, torrentUrl: 'http://seedbox.example.lan/dl/3.torrent', infoHash: null, size: 123, publishedAt: '2026-11-10T10:00:00.000Z' },
    ]);
  });
  it('reads Torznab extras', () => {
    expect(parseFeed(TORZNAB)[0]).toMatchObject({ id: HASH('b'), infoHash: HASH('b'), magnet: `magnet:?xt=urn:btih:${HASH('b')}`, torrentUrl: 'http://t.lan/api?t=get&id=4', size: 1048576 });
  });
  it('refuses things that aren’t feeds', () => {
    expect(() => parseFeed('<html><body>Login</body></html>')).toThrow(/RSS, Atom or Torznab/);
  });
});

const base: Parameters<typeof judge>[0] = { groups: '', contains: '', regex: '', resolution: null, exclude: '', minMB: null, maxMB: null, season: 1, episodeOffset: 0, replaceReleases: true };
const none: Seen = { ids: [], episodes: {} };

describe('filters', () => {
  const item = (title: string, size: number | null = 700 * 1024 * 1024) => ({ title, size });
  it('filters by group, name, pattern, resolution, words and size', () => {
    const sub = { ...base, groups: 'my-group, other', contains: 'some show', resolution: 1080, exclude: 'preview', minMB: 100, maxMB: 2000 };
    expect(judge(sub, item('[my-group] Some Show - 05 (1080p)'), none)).toMatchObject({ ok: true, season: 1, episode: 5 });
    expect(judge(sub, item('[Other] Some.Show - 05 (1080p)'), none)).toMatchObject({ ok: true });
    expect(judge(sub, item('[stranger] Some Show - 05 (1080p)'), none)).toMatchObject({ ok: false, reason: 'From stranger, not my-group, other' });
    expect(judge(sub, item('[my-group] Another Show - 05 (1080p)'), none)).toMatchObject({ ok: false, reason: 'Doesn’t contain “some show”' });
    expect(judge(sub, item('[my-group] Some Show - 05 (720p)'), none)).toMatchObject({ ok: false, reason: '720p, not 1080p' });
    expect(judge(sub, item('[my-group] Some Show - 05 Preview (1080p)'), none)).toMatchObject({ ok: false, reason: 'Contains “preview”' });
    expect(judge(sub, item('[my-group] Some Show - 05 (1080p)', 10 * 1024 * 1024), none)).toMatchObject({ ok: false, reason: 'Smaller than 100 MB' });
    expect(judge(sub, item('[my-group] Some Show - 05 (1080p)', 5000 * 1024 * 1024), none)).toMatchObject({ ok: false, reason: 'Larger than 2000 MB' });
    expect(judge({ ...base, regex: '^\\[my-group\\] Some Show - \\d+' }, item('[my-group] Some Show - 05'), none).ok).toBe(true);
    expect(judge({ ...base, regex: '^nope' }, item('[my-group] Some Show - 05'), none)).toMatchObject({ ok: false, reason: 'Doesn’t match the pattern' });
    expect(judge(base, item('[my-group] Some Show - 01-12'), none)).toMatchObject({ ok: false, reason: 'A batch of several episodes' });
    expect(judge(base, item('Some Show S02E05'), none)).toMatchObject({ ok: false, reason: 'Season 2, not 1' });
  });
  it('applies the episode offset', () => {
    expect(judge({ ...base, season: 2, episodeOffset: -12 }, item('[g] Some Show - 13'), none)).toMatchObject({ ok: true, season: 2, episode: 1 });
    expect(judge({ ...base, season: 2, episodeOffset: -12 }, item('[g] Some Show - 12'), none)).toMatchObject({ ok: false });
  });
  it('downloads an episode once, unless a newer version comes', () => {
    const seen: Seen = { ids: [], episodes: { '1:5': 1 } };
    expect(judge(base, item('[g] Some Show - 05'), seen)).toMatchObject({ ok: false, reason: 'Already have episode 5' });
    expect(judge(base, item('[g] Some Show - 05v2'), seen)).toMatchObject({ ok: true, replaces: true });
    expect(judge({ ...base, replaceReleases: false }, item('[g] Some Show - 05v2'), seen)).toMatchObject({ ok: false });
    expect(judge(base, item('[g] Some Show - 05v2'), { ids: [], episodes: { '1:5': 2 } })).toMatchObject({ ok: false });
  });
  it('reads the form', () => {
    expect(fromForm({ name: ' Weekly ', feedUrl: 'http://t.lan/rss', resolution: '1080', minMB: '', season: '2', episodeOffset: '-12', backfill: false, replaceReleases: true, intervalMinutes: '30' })).toMatchObject({
      name: 'Weekly',
      resolution: 1080,
      minMB: null,
      season: 2,
      episodeOffset: -12,
      backfill: false,
      intervalMinutes: 30,
    });
  });
});

/* ---------- fetching and checking against a local "tracker" ---------- */

let server: Server;
let origin = '';
const routes = new Map<string, (res: import('node:http').ServerResponse) => void>();
const hits: string[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    hits.push(req.url ?? '');
    const route = routes.get((req.url ?? '').split('?')[0]);
    if (route) route(res);
    else res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

const feed = (items: string) => `<rss><channel>${items}</channel></rss>`;
const rssItem = (n: number, extra = '') =>
  `<item><title>[my-group] Some Show - ${String(n).padStart(2, '0')}${extra} (1080p)</title><guid>ep${n}${extra}</guid><pubDate>${new Date(Date.UTC(2026, 10, n)).toUTCString()}</pubDate><enclosure url="ORIGIN/dl/${n}${extra}.torrent" type="application/x-bittorrent"/></item>`;

describe('safe fetching', () => {
  it('only fetches from allowed hosts and checks redirects', async () => {
    routes.set('/ok', (res) => res.writeHead(200, { 'content-type': 'text/xml' }).end('<rss/>'));
    routes.set('/away', (res) => res.writeHead(302, { location: 'http://elsewhere.example.lan/x' }).end());
    routes.set('/big', (res) => res.writeHead(200).end('x'.repeat(2000)));
    const host = new URL(origin).host;
    expect((await safeGet(`${origin}/ok`, { allowed: [host], maxBytes: 100 })).body.toString()).toBe('<rss/>');
    await expect(safeGet(`${origin}/ok`, { allowed: ['tracker.example.lan'], maxBytes: 100 })).rejects.toThrow(/isn’t one of your trackers/);
    await expect(safeGet(`${origin}/away`, { allowed: [host], maxBytes: 100 })).rejects.toThrow(/elsewhere\.example\.lan isn’t one of your trackers/);
    await expect(safeGet(`${origin}/big`, { allowed: [host], maxBytes: 100 })).rejects.toThrow(/too large/);
    await expect(safeGet('http://169.254.169.254/latest', { allowed: ['169.254.169.254'], maxBytes: 100 })).rejects.toThrow(/refused/);
    await expect(safeGet('file:///etc/passwd', { allowed: [''], maxBytes: 100 })).rejects.toThrow(/http/);
  });
  it('parses allowed hosts and adds keys', () => {
    expect(parseHosts('tracker.example.lan\nhttp://seedbox.example.lan:8080/x, # note\n')).toEqual(['tracker.example.lan', 'seedbox.example.lan:8080']);
    expect(withKey('http://t.lan/rss?cat=1', 'k&1', 'passkey')).toBe('http://t.lan/rss?cat=1&passkey=k%261');
    expect(withKey('http://t.lan/rss/{passkey}/feed', 'abc', 'apikey')).toBe('http://t.lan/rss/abc/feed');
    expect(withKey('http://t.lan/rss', '', 'apikey')).toBe('http://t.lan/rss');
  });
});

function fakeApi() {
  const store = new Map<string, unknown>();
  const episodes = [
    { id: 'e1', season: 1, number: 1, name: null, status: 'ready' },
    { id: 'e2', season: 1, number: 2, name: null, status: null },
    { id: 'e3', season: 1, number: 3, name: null, status: null },
  ];
  const api = {
    settings: { get: () => ({ allowedHosts: '' }) },
    log() {},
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
        return [...store.entries()].filter(([k]) => k.startsWith(prefix)).map(([key, value]) => ({ key, value: structuredClone(value) }));
      },
    },
    library: {
      async getTitle(id: string) {
        return id === 't1' ? { id, title: 'Some Show', kind: 'series', year: 2026 } : null;
      },
      async getEpisodes() {
        return episodes;
      },
    },
  } as unknown as PluginApi;
  const added: Array<Record<string, unknown>> = [];
  const engine = {
    async add(input: Record<string, unknown>) {
      if (added.some((a) => a.torrentBase64 === input.torrentBase64 && input.torrentBase64)) throw new Error('That torrent is already in the list (x)');
      added.push(input);
      return { id: `d${added.length}`, name: 'x' };
    },
    async list() {
      return [];
    },
  } as unknown as Engine;
  return { api, engine, added, subs: new Subscriptions(api, engine) };
}

describe('subscriptions', () => {
  const serve = (items: string) => {
    routes.set('/rss', (res) => res.writeHead(200, { 'content-type': 'application/rss+xml' }).end(feed(items).replaceAll('ORIGIN', origin)));
  };
  for (const name of ['1', '2', '3', '4', '2v2']) routes.set(`/dl/${name}.torrent`, (res) => res.writeHead(200).end(`d4:name${name.length}:${name}e`));

  it('tests a feed without downloading, then downloads only new episodes', async () => {
    const { subs, added } = fakeApi();
    serve(rssItem(1) + rssItem(2));
    const sub = await subs.save({ name: 'Weekly', feedUrl: `${origin}/rss`, key: 'secret', keyParam: 'passkey', groups: 'my-group', titleId: 't1', season: 1 });
    expect(sub).toMatchObject({ backfill: false, primed: false, intervalMinutes: 60, replaceReleases: true });

    const test = await subs.check(sub, { dryRun: true });
    expect(test.map((r) => r.result)).toEqual(['Already in the library', 'Matches, but was posted before the subscription (only new ones download)']);
    expect(added).toHaveLength(0);
    expect(hits.some((h) => h.includes('passkey=secret'))).toBe(true);

    // First real check: what's already in the feed is remembered, not downloaded.
    await subs.check((await subs.get(sub.id))!);
    expect(added).toHaveLength(0);
    expect((await subs.get(sub.id))?.primed).toBe(true);

    // Episode 3 is posted a week later.
    serve(rssItem(1) + rssItem(2) + rssItem(3));
    const rows = await subs.check((await subs.get(sub.id))!);
    expect(rows.find((r) => r.result === 'Downloading')).toMatchObject({ episode: 'S01E03' });
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({ titleId: 't1', season: 1, episodeNumber: 3, subscriptionId: sub.id, label: 'S01E03' });
    expect(Buffer.from(String(added[0].torrentBase64), 'base64').toString()).toBe('d4:name1:3e');

    // Checking again changes nothing; a v2 of episode 2 replaces it.
    await subs.check((await subs.get(sub.id))!);
    expect(added).toHaveLength(1);
    serve(rssItem(1) + rssItem(2) + rssItem(3) + rssItem(2, 'v2'));
    await subs.check((await subs.get(sub.id))!);
    expect(added).toHaveLength(2);
    expect(added[1]).toMatchObject({ episodeNumber: 2, label: 'S01E02 v2' });

    const history = await subs.history(sub.id);
    expect(history.map((h) => h.outcome)).toEqual(['downloaded', 'downloaded']);
    expect(history[0].detail).toBe('S01E02 v2, replaces the older version');
  });

  it('backfills when asked, and records feed errors', async () => {
    const { subs, added } = fakeApi();
    serve(rssItem(2) + rssItem(3));
    const sub = await subs.save({ feedUrl: `${origin}/rss`, titleId: 't1', season: 1, backfill: true });
    await subs.check(sub);
    expect(added.map((a) => a.episodeNumber)).toEqual([2, 3]);

    routes.set('/rss', (res) => res.writeHead(403).end());
    await expect(subs.check((await subs.get(sub.id))!)).rejects.toThrow(/403 \(check the passkey/);
    expect((await subs.get(sub.id))?.lastError).toMatch(/403/);
    expect((await subs.history(sub.id))[0]).toMatchObject({ outcome: 'error', title: 'Checking the feed' });
    // The same error on the next check isn't logged again.
    await expect(subs.check((await subs.get(sub.id))!)).rejects.toThrow(/403/);
    expect((await subs.history(sub.id)).filter((h) => h.outcome === 'error')).toHaveLength(1);
  });

  it('refuses .torrent links on hosts that aren’t allowed', async () => {
    const { subs, added } = fakeApi();
    routes.set('/rss', (res) =>
      res.writeHead(200).end(feed(`<item><title>[g] Some Show - 02</title><guid>x</guid><enclosure url="http://elsewhere.example.lan/2.torrent"/></item>`)),
    );
    const sub = await subs.save({ feedUrl: `${origin}/rss`, titleId: 't1', season: 1, backfill: true });
    const rows = await subs.check(sub);
    expect(rows[0].result).toMatch(/Failed: elsewhere\.example\.lan isn’t one of your trackers/);
    expect(added).toHaveLength(0);
  });

  it('checks due subscriptions on their own interval and skips paused ones', async () => {
    const { subs } = fakeApi();
    serve(rssItem(1));
    const a = await subs.save({ name: 'a', feedUrl: `${origin}/rss`, intervalMinutes: 60 });
    const b = await subs.save({ name: 'b', feedUrl: `${origin}/rss`, intervalMinutes: 15 });
    const c = await subs.save({ name: 'c', feedUrl: `${origin}/rss`, paused: true });
    expect((await subs.save({ id: a.id, intervalMinutes: 1 })).intervalMinutes).toBe(10);
    const t0 = Date.now();
    await subs.tick(t0);
    const checked = async () => Object.fromEntries((await subs.list()).map((s) => [s.name, s.lastCheckedAt]));
    const first = await checked();
    expect(first.a && first.b).toBeTruthy();
    expect(first.c).toBeNull();

    hits.length = 0;
    await subs.tick(t0 + 5 * 60_000); // nothing due
    expect(hits.filter((h) => h.startsWith('/rss'))).toHaveLength(0);
    await subs.tick(t0 + 20 * 60_000); // a (10 min) and b (15 min) are due
    expect(hits.filter((h) => h.startsWith('/rss'))).toHaveLength(2);
    void b;
    void c;
  });

  it('validates what it saves', async () => {
    const { subs } = fakeApi();
    await expect(subs.save({ feedUrl: '' })).rejects.toThrow(/feed address/);
    await expect(subs.save({ feedUrl: 'ftp://t.lan/rss' })).rejects.toThrow(/http/);
    await expect(subs.save({ feedUrl: 'http://t.lan/rss', regex: '([' })).rejects.toThrow(/regular expression/);
    await expect(subs.save({ feedUrl: 'http://t.lan/rss', titleId: 'gone' })).rejects.toThrow(/no longer exists/);
    await expect(subs.save({ feedUrl: 'http://t.lan/rss', minMB: 10, maxMB: 5 })).rejects.toThrow(/minimum/);
    const s = await subs.save({ feedUrl: 'http://t.lan/rss/{passkey}', key: 'abc' });
    expect(s.name).toBe('t.lan');
    // Leaving the key blank on edit keeps it.
    expect((await subs.save({ id: s.id, key: '' })).key).toBe('abc');
  });
});

void ({} as Subscription);
