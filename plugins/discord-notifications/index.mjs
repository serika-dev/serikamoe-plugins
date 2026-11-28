// Discord notifications for SerikaMoe. https://github.com/serika-dev/serikamoe-plugins

const WEBHOOK = /^https:\/\/(?:(?:canary|ptb)\.)?(?:discord\.com|discordapp\.com)\/api\/webhooks\/\d{5,25}\/[\w-]{20,200}$/;
const COLOR = 0x8b5cf6;
const BATCH_MS = 60_000;
const MAX_LOG = 50;

/** Keeps a message inside Discord's limits. */
const clip = (s, n) => (s && s.length > n ? `${s.slice(0, n - 1)}…` : s || '');

function episodeLabel(e) {
  if (e.season === 0) return `Special ${e.number}`;
  return e.season > 1 ? `S${e.season} E${e.number}` : `Episode ${e.number}`;
}

export function activate(api) {
  /** titleId → { episodes, timer } */
  const pending = new Map();
  let queue = Promise.resolve();
  stop = () => {
    for (const p of pending.values()) clearTimeout(p.timer);
    pending.clear();
  };

  const settings = () => api.settings.get();
  const titleUrl = (id) => {
    const base = String(settings().siteUrl || '').trim().replace(/\/+$/, '');
    return /^https?:\/\//.test(base) ? `${base}/title/${encodeURIComponent(id)}` : undefined;
  };

  async function log(kind, text, ok, error) {
    const entries = (await api.storage.get('log')) ?? [];
    entries.unshift({ at: new Date().toISOString(), kind, text: clip(text, 200), ok, error: error ? clip(String(error), 300) : null });
    await api.storage.set('log', entries.slice(0, MAX_LOG));
    const stats = (await api.storage.get('stats')) ?? { sent: 0, failed: 0 };
    stats[ok ? 'sent' : 'failed'] += 1;
    await api.storage.set('stats', stats);
  }

  /** Sends one message, waiting out Discord's rate limit once if needed. Messages go one at a time. */
  function send(kind, summary, embed) {
    const run = async () => {
      const url = String(settings().webhookUrl || '').trim();
      if (!WEBHOOK.test(url)) throw new Error('Set a Discord webhook URL in the plugin settings first');
      const body = JSON.stringify({
        username: clip(String(settings().botName || 'SerikaMoe'), 80),
        allowed_mentions: { parse: [] },
        embeds: [{ color: COLOR, timestamp: new Date().toISOString(), ...embed }],
      });
      for (let attempt = 0; attempt < 2; attempt++) {
        const res = await fetch(`${url}?wait=true`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'User-Agent': 'SerikaMoe-DiscordNotifications/1.0' },
          body,
          signal: AbortSignal.timeout(15_000),
        });
        if (res.status === 429 && attempt === 0) {
          const wait = Math.min(Number((await res.json().catch(() => ({}))).retry_after) || 2, 30);
          await new Promise((r) => setTimeout(r, wait * 1000));
          continue;
        }
        if (!res.ok) throw new Error(`Discord answered ${res.status}${res.status === 404 ? ' (the webhook was deleted?)' : ''}`);
        return;
      }
      throw new Error('Discord kept rate-limiting the webhook');
    };
    const p = queue.then(run).then(
      () => log(kind, summary, true),
      async (e) => {
        api.log(`Couldn't send "${summary}": ${e.message}`);
        await log(kind, summary, false, e.message);
        throw e;
      },
    );
    queue = p.catch(() => {});
    return p;
  }

  api.on('title.added', async ({ titleId }) => {
    if (!settings().onTitle) return;
    const t = await api.library.getTitle(titleId);
    if (!t) return;
    const eps = await api.library.getEpisodes(titleId);
    await send('title', `Added ${t.title}`, {
      author: { name: 'New in the library' },
      title: clip(t.title, 256),
      url: titleUrl(t.id),
      description: [t.kind === 'movie' ? 'Movie' : `Series · ${eps.length} episode${eps.length === 1 ? '' : 's'}`, t.year].filter(Boolean).join(' · '),
      thumbnail: /^https:\/\//.test(t.coverUrl || '') ? { url: t.coverUrl } : undefined,
    }).catch(() => {});
  });

  async function flush(titleId) {
    const entry = pending.get(titleId);
    pending.delete(titleId);
    if (!entry?.episodes.length) return;
    const t = await api.library.getTitle(titleId);
    if (!t) return;
    const eps = entry.episodes.sort((a, b) => a.season - b.season || a.number - b.number);
    const lines = eps.slice(0, 15).map((e) => `**${episodeLabel(e)}**${e.name ? ` · ${clip(e.name, 80)}` : ''}`);
    if (eps.length > 15) lines.push(`and ${eps.length - 15} more`);
    await send('episodes', `${eps.length} new for ${t.title}`, {
      author: { name: t.kind === 'movie' ? 'Ready to watch' : eps.length === 1 ? 'New episode' : `${eps.length} new episodes` },
      title: clip(t.title, 256),
      url: titleUrl(t.id),
      description: t.kind === 'movie' ? undefined : lines.join('\n'),
      thumbnail: /^https:\/\//.test(t.coverUrl || '') ? { url: t.coverUrl } : undefined,
    }).catch(() => {});
  }

  api.on('media.ready', async ({ episodeId }) => {
    if (!settings().onEpisodes) return;
    const e = await api.library.getEpisode(episodeId);
    if (!e) return;
    const entry = pending.get(e.titleId) ?? { episodes: [], timer: null, first: Date.now() };
    if (!entry.episodes.some((x) => x.id === e.id)) entry.episodes.push(e);
    clearTimeout(entry.timer);
    // Wait for more episodes of the same title, but never longer than five minutes.
    const wait = Math.max(0, Math.min(BATCH_MS, entry.first + 5 * BATCH_MS - Date.now()));
    entry.timer = setTimeout(() => flush(e.titleId).catch((err) => api.log(err.message)), wait);
    pending.set(e.titleId, entry);
  });

  api.on('media.failed', async ({ episodeId, error }) => {
    if (!settings().onFailed) return;
    const e = await api.library.getEpisode(episodeId);
    const t = e && (await api.library.getTitle(e.titleId));
    await send('failed', `Encode failed${t ? ` for ${t.title}` : ''}`, {
      color: 0xef4444,
      author: { name: 'Encode failed' },
      title: t ? clip(`${t.title} · ${episodeLabel(e)}`, 256) : 'Unknown episode',
      url: t ? titleUrl(t.id) : undefined,
      description: `\`\`\`\n${clip(error, 900)}\n\`\`\``,
    }).catch(() => {});
  });

  api.on('user.created', async ({ username }) => {
    if (!settings().onUsers) return;
    await send('user', `New account ${username}`, { author: { name: 'New account' }, title: clip(username, 256) }).catch(() => {});
  });

  api.registerAdminPage({
    id: 'activity',
    title: 'Discord',
    icon: 'activity',
    description: 'What was sent to Discord, and a test message.',
    async render() {
      const stats = (await api.storage.get('stats')) ?? { sent: 0, failed: 0 };
      const entries = (await api.storage.get('log')) ?? [];
      const configured = WEBHOOK.test(String(settings().webhookUrl || '').trim());
      return [
        configured
          ? { type: 'notice', tone: 'ok', text: 'Connected to a Discord webhook.' }
          : { type: 'notice', tone: 'warn', text: 'Add your Discord webhook URL in this plugin’s settings to start.' },
        { type: 'stats', items: [{ label: 'Sent', value: stats.sent }, { label: 'Failed', value: stats.failed }, { label: 'Waiting', value: [...pending.values()].reduce((n, p) => n + p.episodes.length, 0), hint: 'episodes batched' }] },
        { type: 'actions', buttons: [{ action: 'test', label: 'Send a test message', primary: true }, { action: 'clear', label: 'Clear the log', confirm: 'Clear the list of sent messages?' }] },
        {
          type: 'table',
          title: 'Recent messages',
          columns: [
            { key: 'at', label: 'When', kind: 'date' },
            { key: 'text', label: 'Message' },
            { key: 'status', label: 'Result', kind: 'status' },
          ],
          rows: entries.map((e, i) => ({ id: String(i), cells: { at: e.at, text: e.text, status: e.ok ? 'Sent' : e.error || 'Failed' }, tone: e.ok ? 'ok' : 'error' })),
          empty: 'Nothing sent yet.',
        },
      ];
    },
    actions: {
      async test(_input, ctx) {
        await send('test', 'Test message', { title: 'SerikaMoe is connected', description: `Sent by ${ctx.user.username} from Admin → Discord. New titles and episodes will show up here.` });
        return { message: 'Sent. Check your Discord channel.', tone: 'ok' };
      },
      async clear() {
        await api.storage.set('log', []);
        await api.storage.set('stats', { sent: 0, failed: 0 });
        return { message: 'Cleared.' };
      },
    },
  });
}

let stop = () => {};

export function deactivate() {
  stop();
}
