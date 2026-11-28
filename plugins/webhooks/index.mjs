// Webhooks for SerikaMoe. https://github.com/serika-dev/serikamoe-plugins
//
// Every request is a POST with a JSON body:
//   { "id": "<uuid>", "event": "media.ready", "sentAt": "<ISO time>", "data": { … } }
// and the headers X-SerikaMoe-Event, X-SerikaMoe-Delivery and, with a secret,
// X-SerikaMoe-Signature: sha256=<hex HMAC-SHA256 of the raw body>.

import { createHmac, randomUUID } from 'node:crypto';

const EVENTS = ['title.added', 'title.deleted', 'media.queued', 'media.ready', 'media.failed', 'library.scanned', 'user.created', 'playback.completed'];
const MAX_LOG = 100;
const RETRIES = [0, 5_000, 30_000];

function lines(v) {
  return String(v || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function activate(api) {
  let timers = new Set();
  stop = () => {
    for (const t of timers) clearTimeout(t);
    timers = new Set();
  };

  const urls = () => lines(api.settings.get().urls).filter((u) => /^https?:\/\/[^\s]+$/.test(u));
  const enabled = () => new Set(lines(api.settings.get().events));

  async function record(entry) {
    const entries = (await api.storage.get('log')) ?? [];
    entries.unshift(entry);
    await api.storage.set('log', entries.slice(0, MAX_LOG));
  }

  async function deliver(url, event, body, attempt = 0) {
    const secret = String(api.settings.get().secret || '');
    const id = JSON.parse(body).id;
    const headers = { 'Content-Type': 'application/json', 'User-Agent': 'SerikaMoe-Webhooks/1.0', 'X-SerikaMoe-Event': event, 'X-SerikaMoe-Delivery': id };
    if (secret) headers['X-SerikaMoe-Signature'] = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
    let status = 0;
    let error = null;
    try {
      const res = await fetch(url, { method: 'POST', headers, body, redirect: 'manual', signal: AbortSignal.timeout(10_000) });
      status = res.status;
      await res.body?.cancel().catch(() => {});
      if (status < 200 || status >= 300) error = `HTTP ${status}`;
    } catch (e) {
      error = e.name === 'TimeoutError' ? 'Timed out' : e.message;
    }
    const retryable = error && (status === 0 || status === 429 || status >= 500);
    if (retryable && attempt + 1 < RETRIES.length) {
      const t = setTimeout(() => {
        timers.delete(t);
        deliver(url, event, body, attempt + 1).catch(() => {});
      }, RETRIES[attempt + 1]);
      timers.add(t);
    }
    await record({ at: new Date().toISOString(), event, url: new URL(url).host, ok: !error, result: error ? `${error}${retryable && attempt + 1 < RETRIES.length ? ', retrying' : ''}` : `HTTP ${status}` });
    if (error && !retryable) api.log(`${event} → ${url}: ${error}`);
    return !error;
  }

  async function fire(event, data) {
    if (!enabled().has(event)) return;
    const targets = urls();
    if (!targets.length) return;
    const body = JSON.stringify({ id: randomUUID(), event, sentAt: new Date().toISOString(), instance: api.serikamoeVersion, data });
    await Promise.all(targets.map((u) => deliver(u, event, body)));
  }

  // Events enriched with the title and episode, so receivers don't have to call back.
  const withEpisode = async (payload) => {
    const ep = payload.episodeId ? await api.library.getEpisode(payload.episodeId) : null;
    const title = ep ? await api.library.getTitle(ep.titleId) : null;
    return { ...payload, episode: ep, title };
  };

  api.on('title.added', async (p) => fire('title.added', { ...p, title: await api.library.getTitle(p.titleId) }));
  api.on('title.deleted', (p) => fire('title.deleted', p));
  api.on('media.queued', async (p) => fire('media.queued', await withEpisode(p)));
  api.on('media.ready', async (p) => fire('media.ready', await withEpisode(p)));
  api.on('media.failed', async (p) => fire('media.failed', await withEpisode(p)));
  api.on('library.scanned', (p) => fire('library.scanned', p));
  api.on('user.created', (p) => fire('user.created', p));
  api.on('playback.progress', async (p) => {
    if (p.completed) await fire('playback.completed', await withEpisode(p));
  });

  api.registerAdminPage({
    id: 'deliveries',
    title: 'Webhooks',
    icon: 'activity',
    description: 'Deliveries to your webhook URLs.',
    async render() {
      const entries = (await api.storage.get('log')) ?? [];
      const unknown = [...enabled()].filter((e) => !EVENTS.includes(e));
      const sections = [];
      if (!urls().length) sections.push({ type: 'notice', tone: 'warn', text: 'Add at least one webhook URL in this plugin’s settings.' });
      if (unknown.length) sections.push({ type: 'notice', tone: 'warn', text: `Unknown events in the settings: ${unknown.join(', ')}. Known: ${EVENTS.join(', ')}.` });
      sections.push(
        {
          type: 'stats',
          items: [
            { label: 'URLs', value: urls().length },
            { label: 'Events', value: [...enabled()].filter((e) => EVENTS.includes(e)).length },
            { label: 'Failed', value: entries.filter((e) => !e.ok).length, hint: `of the last ${entries.length}` },
          ],
        },
        { type: 'actions', buttons: [{ action: 'test', label: 'Send a test event', primary: true }, { action: 'clear', label: 'Clear the log', confirm: 'Clear the delivery log?' }] },
        {
          type: 'table',
          title: 'Recent deliveries',
          columns: [
            { key: 'at', label: 'When', kind: 'date' },
            { key: 'event', label: 'Event' },
            { key: 'url', label: 'Host', wide: true },
            { key: 'result', label: 'Result', kind: 'status' },
          ],
          rows: entries.map((e, i) => ({ id: String(i), cells: { at: e.at, event: e.event, url: e.url, result: e.result }, tone: e.ok ? 'ok' : 'error' })),
          empty: 'Nothing delivered yet.',
        },
      );
      return sections;
    },
    actions: {
      async test(_input, ctx) {
        const targets = urls();
        if (!targets.length) return { ok: false, tone: 'error', message: 'Add a webhook URL first.' };
        const body = JSON.stringify({ id: randomUUID(), event: 'test', sentAt: new Date().toISOString(), instance: api.serikamoeVersion, data: { by: ctx.user.username } });
        const results = await Promise.all(targets.map((u) => deliver(u, 'test', body, RETRIES.length)));
        const ok = results.filter(Boolean).length;
        return { ok: ok === targets.length, tone: ok === targets.length ? 'ok' : 'error', message: `${ok} of ${targets.length} URL${targets.length === 1 ? '' : 's'} answered with success.` };
      },
      async clear() {
        await api.storage.set('log', []);
        return { message: 'Cleared.' };
      },
    },
  });
}

let stop = () => {};

export function deactivate() {
  stop();
}
