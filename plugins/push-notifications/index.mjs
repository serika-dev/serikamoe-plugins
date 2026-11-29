// Push notifications for SerikaMoe: ntfy, Gotify, Telegram or Pushover.
// https://github.com/serika-dev/serikamoe-plugins
//
// Requests only go to the server you set (ntfy, Gotify) or to the service's own API
// (api.telegram.org, api.pushover.net).

const BATCH_MS = 60_000;
const MAX_LOG = 50;
const UA = 'SerikaMoe-PushNotifications/1.0';
const TOPIC = /^[A-Za-z0-9_-]{1,64}$/;
const TELEGRAM_TOKEN = /^\d{5,15}:[A-Za-z0-9_-]{30,64}$/;
const TELEGRAM_CHAT = /^-?\d{3,20}$|^@[A-Za-z0-9_]{5,32}$/;

const clip = (s, n) => (s && s.length > n ? `${s.slice(0, n - 1)}…` : s || '');
const escapeHtml = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);

export function episodeLabel(e) {
  if (e.season === 0) return `Special ${e.number}`;
  return e.season > 1 ? `S${e.season} E${e.number}` : `Episode ${e.number}`;
}

/** Whether `now` falls in a "HH:MM-HH:MM" window (which may cross midnight). */
export function inQuietHours(spec, now = new Date()) {
  const m = String(spec || '').trim().match(/^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/);
  if (!m) return false;
  const [from, to] = [Number(m[1]) * 60 + Number(m[2]), Number(m[3]) * 60 + Number(m[4])];
  if (from > 1440 || to > 1440 || from === to) return false;
  const t = now.getHours() * 60 + now.getMinutes();
  return from < to ? t >= from && t < to : t >= from || t < to;
}

/** A server address the owner typed: http(s) only, without a trailing slash. */
function serverUrl(raw, what) {
  const s = String(raw || '').trim().replace(/\/+$/, '');
  let u;
  try {
    u = new URL(s);
  } catch {
    throw new Error(`Set the ${what} address in the plugin settings first`);
  }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password) throw new Error(`The ${what} address must start with https:// (or http:// on your own network)`);
  return s;
}

async function check(res, service) {
  if (res.ok) return;
  let detail = '';
  try {
    const data = await res.json();
    detail = data.description || data.error || data.message || (data.errors && data.errors.join(', ')) || '';
  } catch {}
  if (res.status === 401 || res.status === 403) throw new Error(`${service} refused the token${detail ? `: ${clip(detail, 120)}` : ''}`);
  throw new Error(`${service} answered ${res.status}${detail ? `: ${clip(detail, 160)}` : ''}`);
}

/**
 * Sends one notification. `msg` is { title, body, url?, quiet? }.
 * Exported for the tests.
 */
export async function deliver(s, msg) {
  const signal = AbortSignal.timeout(15_000);
  const quiet = Boolean(msg.quiet);
  switch (s.service || 'ntfy') {
    case 'ntfy': {
      const server = serverUrl(s.ntfyServer || 'https://ntfy.sh', 'ntfy server');
      const topic = String(s.ntfyTopic || '').trim();
      if (!TOPIC.test(topic)) throw new Error('Set an ntfy topic (letters, digits, - and _) in the plugin settings');
      const headers = { 'Content-Type': 'application/json', 'User-Agent': UA };
      if (s.ntfyToken) headers.Authorization = `Bearer ${String(s.ntfyToken).trim()}`;
      const res = await fetch(`${server}/`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ topic, title: clip(msg.title, 250), message: clip(msg.body, 3500), click: msg.url, priority: quiet ? 2 : 3, tags: msg.tags }),
        signal,
      });
      return check(res, 'ntfy');
    }
    case 'gotify': {
      const server = serverUrl(s.gotifyServer, 'Gotify server');
      const token = String(s.gotifyToken || '').trim();
      if (!token) throw new Error('Set the Gotify application token in the plugin settings');
      const res = await fetch(`${server}/message`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Gotify-Key': token, 'User-Agent': UA },
        body: JSON.stringify({
          title: clip(msg.title, 250),
          message: clip(msg.body, 3500),
          priority: quiet ? 1 : 5,
          extras: msg.url ? { 'client::notification': { click: { url: msg.url } } } : undefined,
        }),
        signal,
      });
      return check(res, 'Gotify');
    }
    case 'telegram': {
      const token = String(s.telegramToken || '').trim();
      const chat = String(s.telegramChat || '').trim();
      if (!TELEGRAM_TOKEN.test(token)) throw new Error('Set the Telegram bot token from @BotFather in the plugin settings');
      if (!TELEGRAM_CHAT.test(chat)) throw new Error('Set the Telegram chat id in the plugin settings (Find my chat id helps)');
      const text = [`<b>${escapeHtml(clip(msg.title, 250))}</b>`, escapeHtml(clip(msg.body, 3500)), msg.url ? `<a href="${escapeHtml(msg.url)}">Open in SerikaMoe</a>` : '']
        .filter(Boolean)
        .join('\n');
      const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': UA },
        body: JSON.stringify({ chat_id: chat, text, parse_mode: 'HTML', disable_notification: quiet, link_preview_options: { is_disabled: true } }),
        signal,
      });
      return check(res, 'Telegram');
    }
    case 'pushover': {
      const token = String(s.pushoverToken || '').trim();
      const user = String(s.pushoverUser || '').trim();
      if (!/^[A-Za-z0-9]{30}$/.test(token) || !/^[A-Za-z0-9]{30}$/.test(user)) throw new Error('Set the Pushover application token and user key in the plugin settings');
      const res = await fetch('https://api.pushover.net/1/messages.json', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': UA },
        body: JSON.stringify({ token, user, title: clip(msg.title, 250), message: clip(msg.body, 1000), url: msg.url, url_title: msg.url ? 'Open in SerikaMoe' : undefined, priority: quiet ? -1 : 0 }),
        signal,
      });
      return check(res, 'Pushover');
    }
    default:
      throw new Error(`Unknown service "${s.service}"`);
  }
}

const SERVICE_NAMES = { ntfy: 'ntfy', gotify: 'Gotify', telegram: 'Telegram', pushover: 'Pushover' };

/** Whether the chosen service has what it needs, without sending anything. */
export function configured(s) {
  switch (s.service || 'ntfy') {
    case 'ntfy':
      return TOPIC.test(String(s.ntfyTopic || '').trim());
    case 'gotify':
      return Boolean(String(s.gotifyServer || '').trim() && String(s.gotifyToken || '').trim());
    case 'telegram':
      return TELEGRAM_TOKEN.test(String(s.telegramToken || '').trim()) && TELEGRAM_CHAT.test(String(s.telegramChat || '').trim());
    case 'pushover':
      return Boolean(String(s.pushoverToken || '').trim() && String(s.pushoverUser || '').trim());
    default:
      return false;
  }
}

export function activate(api) {
  const pending = new Map(); // titleId → { episodes, timer, first }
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

  async function log(text, ok, error) {
    const entries = (await api.storage.get('log')) ?? [];
    entries.unshift({ at: new Date().toISOString(), text: clip(text, 200), ok, error: error ? clip(String(error), 300) : null });
    await api.storage.set('log', entries.slice(0, MAX_LOG));
    const stats = (await api.storage.get('stats')) ?? { sent: 0, failed: 0 };
    stats[ok ? 'sent' : 'failed'] += 1;
    await api.storage.set('stats', stats);
  }

  /** Notifications go out one at a time, in order. */
  function send(msg) {
    const s = settings();
    const full = { ...msg, quiet: msg.quiet ?? inQuietHours(s.quiet) };
    const p = queue
      .then(() => deliver(s, full))
      .then(
        () => log(msg.title, true),
        async (e) => {
          api.log(`Couldn't send "${msg.title}": ${e.message}`);
          await log(msg.title, false, e.message);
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
    const eps = t.kind === 'movie' ? [] : await api.library.getEpisodes(titleId);
    const what = t.kind === 'movie' ? 'Movie' : `Series, ${eps.length} episode${eps.length === 1 ? '' : 's'}`;
    await send({ title: `New: ${t.title}`, body: [what, t.year].filter(Boolean).join(' · '), url: titleUrl(t.id), tags: ['tv'] }).catch(() => {});
  });

  async function flush(titleId) {
    const entry = pending.get(titleId);
    pending.delete(titleId);
    if (!entry?.episodes.length) return;
    const t = await api.library.getTitle(titleId);
    if (!t) return;
    const eps = entry.episodes.sort((a, b) => a.season - b.season || a.number - b.number);
    const lines = eps.slice(0, 8).map((e) => `${episodeLabel(e)}${e.name ? `: ${clip(e.name, 60)}` : ''}`);
    if (eps.length > 8) lines.push(`and ${eps.length - 8} more`);
    const head = t.kind === 'movie' ? 'Ready to watch' : eps.length === 1 ? 'New episode' : `${eps.length} new episodes`;
    await send({ title: `${t.title}`, body: t.kind === 'movie' ? head : `${head}\n${lines.join('\n')}`, url: titleUrl(t.id), tags: ['clapper'] }).catch(() => {});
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
    await send({ title: 'Encode failed', body: `${t ? `${t.title} · ${episodeLabel(e)}\n` : ''}${clip(error, 400)}`, url: t ? titleUrl(t.id) : undefined, tags: ['warning'], quiet: false }).catch(() => {});
  });

  api.on('user.created', async ({ username }) => {
    if (!settings().onUsers) return;
    await send({ title: 'New account', body: `${username} joined SerikaMoe.`, tags: ['wave'] }).catch(() => {});
  });

  api.registerAdminPage({
    id: 'push',
    title: 'Push notifications',
    icon: 'activity',
    description: 'What was sent to your phone, and a test notification.',
    async render() {
      const s = settings();
      const service = SERVICE_NAMES[s.service || 'ntfy'] || s.service;
      const stats = (await api.storage.get('stats')) ?? { sent: 0, failed: 0 };
      const entries = (await api.storage.get('log')) ?? [];
      const sections = [
        configured(s)
          ? { type: 'notice', tone: 'ok', text: `Sending through ${service}.${inQuietHours(s.quiet) ? ' Quiet hours are on right now.' : ''}` }
          : { type: 'notice', tone: 'warn', text: `Fill in the ${service} fields in this plugin’s settings to start.` },
        { type: 'stats', items: [{ label: 'Sent', value: stats.sent }, { label: 'Failed', value: stats.failed }, { label: 'Waiting', value: [...pending.values()].reduce((n, p) => n + p.episodes.length, 0), hint: 'episodes batched' }] },
        {
          type: 'actions',
          buttons: [
            { action: 'test', label: 'Send a test notification', primary: true },
            ...((s.service || 'ntfy') === 'telegram' ? [{ action: 'chats', label: 'Find my chat id' }] : []),
            { action: 'clear', label: 'Clear the log', confirm: 'Clear the list of sent notifications?' },
          ],
        },
      ];
      const chats = await api.storage.get('chats');
      if (chats?.length && (s.service || 'ntfy') === 'telegram') {
        sections.push({
          type: 'table',
          title: 'Chats that messaged your bot',
          columns: [
            { key: 'id', label: 'Chat id' },
            { key: 'name', label: 'Name' },
            { key: 'type', label: 'Type', wide: true },
          ],
          rows: chats.map((c) => ({ id: String(c.id), cells: { id: String(c.id), name: c.name, type: c.type } })),
        });
      }
      sections.push({
        type: 'table',
        title: 'Recent notifications',
        columns: [
          { key: 'at', label: 'When', kind: 'date' },
          { key: 'text', label: 'Notification' },
          { key: 'status', label: 'Result', kind: 'status' },
        ],
        rows: entries.map((e, i) => ({ id: String(i), cells: { at: e.at, text: e.text, status: e.ok ? 'Sent' : e.error || 'Failed' }, tone: e.ok ? 'ok' : 'error' })),
        empty: 'Nothing sent yet.',
      });
      return sections;
    },
    actions: {
      async test(_input, ctx) {
        await send({ title: 'SerikaMoe is connected', body: `Test sent by ${ctx.user.username}. New titles and episodes will show up here.`, quiet: false });
        return { message: 'Sent. Check your phone.', tone: 'ok' };
      },
      async chats() {
        const token = String(settings().telegramToken || '').trim();
        if (!TELEGRAM_TOKEN.test(token)) return { ok: false, message: 'Save your bot token in the settings first.', tone: 'warn' };
        const res = await fetch(`https://api.telegram.org/bot${token}/getUpdates?limit=50`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15_000) });
        await check(res, 'Telegram');
        const data = await res.json();
        const seen = new Map();
        for (const u of data.result ?? []) {
          const chat = (u.message || u.channel_post || u.my_chat_member || u.edited_message)?.chat;
          if (chat) seen.set(chat.id, { id: chat.id, type: chat.type, name: chat.title || [chat.first_name, chat.last_name].filter(Boolean).join(' ') || chat.username || '' });
        }
        await api.storage.set('chats', [...seen.values()]);
        return seen.size
          ? { message: `Found ${seen.size} chat${seen.size === 1 ? '' : 's'}. Copy the id into the plugin settings.`, tone: 'ok' }
          : { message: 'No messages yet. Send your bot any message in Telegram, then try again.', tone: 'warn' };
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
