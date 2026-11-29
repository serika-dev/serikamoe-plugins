// New releases feed for SerikaMoe. https://github.com/serika-dev/serikamoe-plugins
//
// Keeps a list of what became watchable and serves it as RSS 2.0 and JSON Feed 1.1 at an
// unguessable address. Makes no outgoing requests.

import { randomBytes, timingSafeEqual } from 'node:crypto';

const GROUP_MS = 3600_000;

const xml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);

export function episodeLabel(e) {
  if (e.season === 0) return `Special ${e.number}`;
  return e.season > 1 ? `S${e.season} E${e.number}` : `Episode ${e.number}`;
}

/** The feed entry for an item, in plain fields both formats use. Exported for the tests. */
export function entry(item, base) {
  const link = `${base}/title/${encodeURIComponent(item.titleId)}`;
  if (item.type === 'title') {
    const what = item.kind === 'movie' ? 'Movie' : 'Series';
    return { id: `serikamoe:title:${item.titleId}`, title: `New: ${item.title}`, link, date: item.at, text: [what, item.year].filter(Boolean).join(' · '), image: item.coverUrl };
  }
  const eps = [...item.episodes].sort((a, b) => a.season - b.season || a.number - b.number);
  const head = eps.length === 1 ? episodeLabel(eps[0]) : `${eps.length} new episodes`;
  const lines = eps.slice(0, 20).map((e) => `${episodeLabel(e)}${e.name ? `: ${e.name}` : ''}`);
  if (eps.length > 20) lines.push(`and ${eps.length - 20} more`);
  return { id: `serikamoe:episodes:${item.titleId}:${item.started}`, title: `${item.title}: ${head}`, link, date: item.at, text: lines.join('\n'), image: item.coverUrl };
}

export function rss(feed, entries) {
  const items = entries
    .map(
      (e) => `<item><title>${xml(e.title)}</title><link>${xml(e.link)}</link><guid isPermaLink="false">${xml(e.id)}</guid><pubDate>${new Date(e.date).toUTCString()}</pubDate><description>${xml(e.text.replace(/\n/g, '<br>'))}</description>${
        /^https?:\/\//.test(e.image || '') ? `<media:thumbnail url="${xml(e.image)}"/>` : ''
      }</item>`,
    )
    .join('');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/"><channel><title>${xml(feed.title)}</title><link>${xml(feed.home)}</link><description>What's new on ${xml(feed.title)}</description><lastBuildDate>${new Date(entries[0]?.date ?? Date.now()).toUTCString()}</lastBuildDate>${items}</channel></rss>\n`;
}

export function jsonFeed(feed, entries) {
  return {
    version: 'https://jsonfeed.org/version/1.1',
    title: feed.title,
    home_page_url: feed.home,
    feed_url: feed.self,
    items: entries.map((e) => ({ id: e.id, url: e.link, title: e.title, content_text: e.text, date_published: new Date(e.date).toISOString(), image: /^https?:\/\//.test(e.image || '') ? e.image : undefined })),
  };
}

function sameToken(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

export function activate(api) {
  const s = () => api.settings.get();
  const max = () => Math.min(200, Math.max(10, Number(s().maxItems) || 50));
  let chain = Promise.resolve();
  /** Changes to the item list run one after another. */
  const update = (fn) => (chain = chain.then(async () => {
    const items = (await api.storage.get('items')) ?? [];
    await api.storage.set('items', fn(items).slice(0, max()));
  }).catch((e) => api.log(e.message)));

  const token = async () => {
    let t = await api.storage.get('token');
    if (!t) {
      t = randomBytes(24).toString('hex');
      await api.storage.set('token', t);
    }
    return t;
  };
  token();

  api.on('title.added', async ({ titleId }) => {
    if (s().titles === false) return;
    const t = await api.library.getTitle(titleId);
    if (!t) return;
    await update((items) => [{ type: 'title', titleId, title: t.title, kind: t.kind, year: t.year, coverUrl: t.coverUrl ?? null, at: new Date().toISOString() }, ...items]);
  });

  api.on('media.ready', async ({ episodeId }) => {
    if (s().episodes === false) return;
    const e = await api.library.getEpisode(episodeId);
    if (!e) return;
    const t = await api.library.getTitle(e.titleId);
    if (!t || t.kind === 'movie') return; // a movie is announced as a new title
    const ep = { id: e.id, season: e.season, number: e.number, name: e.name };
    const now = Date.now();
    await update((items) => {
      const i = items.findIndex((x) => x.type === 'episodes' && x.titleId === e.titleId && now - x.started < GROUP_MS);
      if (i >= 0) {
        const item = items[i];
        if (!item.episodes.some((x) => x.id === ep.id)) item.episodes.push(ep);
        item.at = new Date(now).toISOString();
        return [item, ...items.slice(0, i), ...items.slice(i + 1)];
      }
      return [{ type: 'episodes', titleId: e.titleId, title: t.title, coverUrl: t.coverUrl ?? null, episodes: [ep], started: now, at: new Date(now).toISOString() }, ...items];
    });
  });

  const baseFor = (url) => {
    const set = String(s().siteUrl || '').trim().replace(/\/+$/, '');
    return /^https?:\/\//.test(set) ? set : url.origin;
  };

  async function feed(ctx) {
    if (!sameToken(ctx.params.token, await token())) return null;
    await chain;
    const base = baseFor(ctx.url);
    const items = (await api.storage.get('items')) ?? [];
    return { meta: { title: String(s().feedTitle || 'New on SerikaMoe'), home: base, self: `${base}${ctx.url.pathname}` }, entries: items.map((i) => entry(i, base)) };
  }

  const notFound = () => new Response('Not found', { status: 404 });

  api.registerRoute(
    'GET',
    '/rss/:token',
    async (_req, ctx) => {
      const f = await feed(ctx);
      if (!f) return notFound();
      return new Response(rss(f.meta, f.entries), { headers: { 'Content-Type': 'application/rss+xml; charset=utf-8', 'Cache-Control': 'private, max-age=300', 'X-Robots-Tag': 'noindex' } });
    },
    { auth: 'public' },
  );

  api.registerRoute(
    'GET',
    '/json/:token',
    async (_req, ctx) => {
      const f = await feed(ctx);
      if (!f) return notFound();
      return new Response(JSON.stringify(jsonFeed(f.meta, f.entries)), { headers: { 'Content-Type': 'application/feed+json; charset=utf-8', 'Cache-Control': 'private, max-age=300', 'X-Robots-Tag': 'noindex' } });
    },
    { auth: 'public' },
  );

  api.registerAdminPage({
    id: 'feed',
    title: 'Releases feed',
    icon: 'activity',
    description: 'A private feed of new titles and episodes for feed readers.',
    async render() {
      const t = await token();
      const site = String(s().siteUrl || '').trim().replace(/\/+$/, '');
      const base = /^https?:\/\//.test(site) ? site : '';
      const items = (await api.storage.get('items')) ?? [];
      return [
        { type: 'notice', tone: 'info', text: 'Anyone with these links can see what’s in your library (titles and covers, never the video). Make a new link if one gets out.' },
        {
          type: 'text',
          title: 'Your feed',
          body: `RSS: ${base}/api/plugins/rss-feed/rss/${t}\n\nJSON Feed: ${base}/api/plugins/rss-feed/json/${t}${base ? '' : '\n\nPut your SerikaMoe address in this plugin’s settings to see the full links.'}`,
        },
        { type: 'stats', items: [{ label: 'Items', value: items.length, hint: `of ${max()} kept` }, { label: 'Latest', value: items[0] ? new Date(items[0].at).toLocaleString() : 'Nothing yet' }] },
        {
          type: 'table',
          title: 'In the feed',
          columns: [
            { key: 'at', label: 'When', kind: 'date' },
            { key: 'title', label: 'Item' },
          ],
          rows: items.slice(0, 30).map((i, n) => ({ id: String(n), cells: { at: i.at, title: entry(i, '').title } })),
          empty: 'Nothing yet. New titles and episodes appear here as they’re added.',
        },
        {
          type: 'actions',
          buttons: [
            { action: 'rotate', label: 'Make a new link', confirm: 'The old links stop working. Continue?' },
            { action: 'clear', label: 'Empty the feed', tone: 'danger', confirm: 'Remove every item from the feed?' },
          ],
        },
      ];
    },
    actions: {
      async rotate() {
        await api.storage.set('token', randomBytes(24).toString('hex'));
        return { message: 'New links made. Update them in your feed reader.', tone: 'ok' };
      },
      async clear() {
        await update(() => []);
        return { message: 'The feed is empty.' };
      },
    },
  });
}
