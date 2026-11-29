// AniList Sync for SerikaMoe. https://github.com/serika-dev/serikamoe-plugins
//
// When someone finishes an episode, the matching entry on their AniList moves along (never
// back). Each admin links their own AniList account with a token from AniList's own
// authorisation page. Only graphql.anilist.co is contacted.

const GRAPHQL = 'https://graphql.anilist.co';
const MAX_LOG = 50;
const UA = 'SerikaMoe-AniListSync/1.0';

const today = (d = new Date()) => ({ year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate() });

class AniListError extends Error {}

const VIEWER = 'query { Viewer { id name siteUrl } }';
const ENTRY = `query ($id: Int) {
  Media(id: $id, type: ANIME) { id episodes title { userPreferred } mediaListEntry { id status progress } }
}`;
const SAVE = `mutation ($mediaId: Int, $progress: Int, $status: MediaListStatus, $startedAt: FuzzyDateInput, $completedAt: FuzzyDateInput) {
  SaveMediaListEntry(mediaId: $mediaId, progress: $progress, status: $status, startedAt: $startedAt, completedAt: $completedAt) { id status progress }
}`;

/** One GraphQL call, waiting out AniList's rate limit once. Exported for the tests. */
export async function anilist(token, query, variables = {}) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetch(GRAPHQL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${token}`, 'User-Agent': UA },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 429 && attempt === 0) {
      const wait = Math.min(Number(res.headers.get('retry-after')) || 30, 60);
      await new Promise((r) => setTimeout(r, wait * 1000));
      continue;
    }
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 || data.errors?.some((e) => e.status === 401 || /invalid token/i.test(e.message || ''))) {
      throw new AniListError('AniList rejected the token (it may have expired; link the account again)');
    }
    if (res.status === 404 || data.errors?.some((e) => e.status === 404)) return null;
    if (!res.ok || data.errors?.length) throw new AniListError(data.errors?.[0]?.message || `AniList answered ${res.status}`);
    return data.data;
  }
  throw new AniListError('AniList kept rate-limiting the request; try again later');
}

/**
 * What to save for an entry after finishing episode `episode`, or null to leave it alone.
 * Progress only ever moves forward. Exported for the tests.
 */
export function plan(media, episode, opts) {
  const entry = media.mediaListEntry;
  if (!entry && !opts.addToList) return null;
  if (entry?.status === 'COMPLETED') return null;
  if (entry && (entry.progress ?? 0) >= episode) return null;
  const total = media.episodes || null;
  const last = total != null && episode >= total;
  const out = { mediaId: media.id, progress: total ? Math.min(episode, total) : episode };
  if (last && opts.markCompleted && entry?.status !== 'REPEATING') {
    out.status = 'COMPLETED';
    out.completedAt = today(opts.now);
  } else if (!entry || ['PLANNING', 'PAUSED', 'DROPPED'].includes(entry.status)) {
    out.status = 'CURRENT';
  }
  if (!entry || entry.status === 'PLANNING') out.startedAt = today(opts.now);
  return out;
}

export function activate(api) {
  const recent = new Map(); // `${userId}:${episodeId}` → time, so repeated "completed" pings sync once

  async function log(entry) {
    const entries = (await api.storage.get('log')) ?? [];
    entries.unshift({ at: new Date().toISOString(), ...entry });
    await api.storage.set('log', entries.slice(0, MAX_LOG));
  }

  async function sync({ userId, profileId, episodeId }) {
    const link = await api.storage.get(`link:${userId}`);
    if (!link?.token) return;
    const s = api.settings.get();
    if ((s.profiles || 'main') === 'main' && profileId && profileId !== userId) return;
    const key = `${userId}:${episodeId}`;
    if (Date.now() - (recent.get(key) ?? 0) < 6 * 3600_000) return;
    recent.set(key, Date.now());
    if (recent.size > 2000) recent.delete(recent.keys().next().value);

    const ep = await api.library.getEpisode(episodeId);
    const ref = ep?.external;
    if (!ep || !ref?.anilistId) return; // not linked to an AniList entry
    const title = (await api.library.getTitle(ep.titleId))?.title || 'Unknown title';
    try {
      const data = await anilist(link.token, ENTRY, { id: ref.anilistId });
      if (!data?.Media) throw new AniListError(`AniList has no anime with id ${ref.anilistId}`);
      const change = plan(data.Media, ref.episode, { addToList: s.addToList !== false, markCompleted: s.markCompleted !== false });
      if (!change) return;
      const saved = await anilist(link.token, SAVE, change);
      const status = saved?.SaveMediaListEntry?.status ?? change.status;
      await api.storage.set(`link:${userId}`, { ...link, lastSync: new Date().toISOString() });
      await log({ user: link.username, title, text: `Episode ${change.progress}${status === 'COMPLETED' ? ', completed' : ''}`, ok: true });
    } catch (e) {
      recent.delete(key);
      api.log(`Couldn't sync ${title} for ${link.username}: ${e.message}`);
      await log({ user: link.username, title, text: `Episode ${ref.episode}`, ok: false, error: String(e.message).slice(0, 300) });
    }
  }

  api.on('playback.progress', (p) => (p.completed ? sync(p) : undefined));

  api.registerAdminPage({
    id: 'anilist',
    title: 'AniList Sync',
    icon: 'activity',
    description: 'Link your AniList account, and see what was synced.',
    async render(ctx) {
      const s = api.settings.get();
      const mine = await api.storage.get(`link:${ctx.user.id}`);
      const links = await api.storage.list('link:');
      const entries = (await api.storage.get('log')) ?? [];
      const clientId = String(s.clientId || '').trim();
      const sections = [];
      if (mine?.token) {
        sections.push({ type: 'notice', tone: 'ok', text: `Your account is linked to AniList as ${mine.name}. Finished episodes move your progress there.` });
        sections.push({ type: 'actions', buttons: [{ action: 'check', label: 'Check the link' }, { action: 'unlink', label: 'Unlink my AniList', tone: 'danger', confirm: 'Stop syncing your watching to AniList?' }] });
      } else {
        sections.push({ type: 'notice', tone: 'info', text: 'Link your AniList account to keep your list up to date as you watch.' });
        sections.push({
          type: 'text',
          title: 'How to link',
          body: clientId
            ? `1. Open https://anilist.co/api/v2/oauth/authorize?client_id=${encodeURIComponent(clientId)}&response_type=token and approve.\n2. Copy the token AniList shows you and paste it below.`
            : '1. On anilist.co/settings/developer, create a client with the redirect URL https://anilist.co/api/v2/oauth/pin and put its id in this plugin’s settings.\n2. Come back here: a link will appear that gives you a token to paste below.',
        });
        sections.push({
          type: 'form',
          id: 'link',
          title: 'Link my AniList',
          fields: [{ name: 'token', label: 'AniList token', type: 'password', required: true, hint: 'Stored in this SerikaMoe’s database. Revoke it any time under AniList → Settings → Apps.' }],
          submitLabel: 'Link',
          action: 'link',
        });
      }
      sections.push({
        type: 'table',
        title: 'Linked accounts',
        columns: [
          { key: 'user', label: 'Account' },
          { key: 'anilist', label: 'AniList' },
          { key: 'last', label: 'Last synced', kind: 'date', wide: true },
        ],
        rows: links.map(({ key, value }) => ({ id: key, cells: { user: value.username, anilist: value.name, last: value.lastSync ?? null } })),
        empty: 'Nobody has linked an account yet.',
      });
      sections.push({
        type: 'table',
        title: 'Recent syncs',
        columns: [
          { key: 'at', label: 'When', kind: 'date' },
          { key: 'title', label: 'Title' },
          { key: 'what', label: 'Change' },
          { key: 'user', label: 'Account', wide: true },
          { key: 'status', label: 'Result', kind: 'status' },
        ],
        rows: entries.map((e, i) => ({ id: String(i), cells: { at: e.at, title: e.title, what: e.text, user: e.user, status: e.ok ? 'Synced' : e.error || 'Failed' }, tone: e.ok ? 'ok' : 'error' })),
        empty: 'Nothing synced yet. Finish an episode of a show that has an AniList entry.',
      });
      return sections;
    },
    actions: {
      async link(input, ctx) {
        const token = String(input.token || '').trim();
        if (token.length < 20 || /\s/.test(token)) return { ok: false, message: 'That doesn’t look like an AniList token.', tone: 'error' };
        const data = await anilist(token, VIEWER);
        if (!data?.Viewer) return { ok: false, message: 'AniList didn’t accept that token.', tone: 'error' };
        await api.storage.set(`link:${ctx.user.id}`, { token, username: ctx.user.username, name: data.Viewer.name, anilistId: data.Viewer.id, linkedAt: new Date().toISOString() });
        return { message: `Linked to AniList as ${data.Viewer.name}.`, tone: 'ok' };
      },
      async check(_input, ctx) {
        const link = await api.storage.get(`link:${ctx.user.id}`);
        if (!link?.token) return { ok: false, message: 'Your account isn’t linked.', tone: 'warn' };
        const data = await anilist(link.token, VIEWER);
        return { message: `The link works: signed in to AniList as ${data?.Viewer?.name ?? link.name}.`, tone: 'ok' };
      },
      async unlink(_input, ctx) {
        await api.storage.delete(`link:${ctx.user.id}`);
        return { message: 'Unlinked. You can also revoke the token under AniList → Settings → Apps.' };
      },
    },
  });
}
