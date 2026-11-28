// track.serika.moe sync for SerikaMoe. https://github.com/serika-dev/serikamoe-plugins
//
// Each admin links their own track.serika.moe account on the plugin's page with an API key
// that has the write scope. When they finish an episode, the matching list entry's progress
// is raised (never lowered).

const MAX_LOG = 50;
const KEY = /^st_[A-Za-z0-9_-]{10,200}$/;
const today = () => new Date().toISOString().slice(0, 10);

class TrackError extends Error {}

export function activate(api) {
  const recent = new Map(); // `${userId}:${episodeId}` → time, so repeated "completed" pings sync once

  const base = () => {
    const raw = String(api.settings.get().apiUrl || 'https://track.serika.moe/api/v1').trim().replace(/\/+$/, '');
    if (!/^https:\/\//.test(raw)) throw new TrackError('The API address must start with https://');
    return raw;
  };

  async function call(key, method, path, body) {
    const res = await fetch(`${base()}${path}`, {
      method,
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json', 'User-Agent': 'SerikaMoe-SerikaTrackSync/1.0', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 404) return null;
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) throw new TrackError('track.serika.moe rejected the API key');
    if (res.status === 403) throw new TrackError('The API key needs the write scope (make a new key with “write” on track.serika.moe)');
    if (res.status === 429) throw new TrackError('track.serika.moe is rate-limiting this key; try again later');
    if (!res.ok) throw new TrackError(data?.error?.message || `track.serika.moe answered ${res.status}`);
    return data;
  }

  async function log(entry) {
    const entries = (await api.storage.get('log')) ?? [];
    entries.unshift({ at: new Date().toISOString(), ...entry });
    await api.storage.set('log', entries.slice(0, MAX_LOG));
  }

  /** The track.serika.moe media for an episode's AniList / MAL entry, cached. */
  async function media(key, ext) {
    const q = ext.anilistId ? `anilist_id=${ext.anilistId}` : ext.malId ? `mal_id=${ext.malId}` : null;
    const cacheKey = ext.anilistId ? `lookup:anilist:${ext.anilistId}` : ext.malId ? `lookup:mal:${ext.malId}` : `lookup:track:${ext.serikaTrackId}`;
    const hit = await api.storage.get(cacheKey);
    if (hit && Date.now() - hit.at < 7 * 86_400_000) return hit.media;
    const found = q ? await call(key, 'GET', `/anime/lookup?${q}`) : await call(key, 'GET', `/anime/${ext.serikaTrackId}`);
    const m = found ? { id: found.id, episodes: found.episodes ?? null, title: found.title?.english || found.title?.romaji || `#${found.id}` } : null;
    await api.storage.set(cacheKey, { at: Date.now(), media: m });
    return m;
  }

  async function sync(link, episodeId) {
    const ep = await api.library.getEpisode(episodeId);
    if (!ep) return;
    const title = await api.library.getTitle(ep.titleId);
    const label = `${title?.title ?? 'Unknown'} ${ep.season > 1 ? `S${ep.season} ` : ''}E${ep.number}`;
    if (!ep.external) return log({ text: label, result: 'Not linked to AniList or MAL', tone: 'warn' });
    const m = await media(link.key, ep.external);
    if (!m) return log({ text: label, result: 'Not on track.serika.moe', tone: 'warn' });
    const entry = await call(link.key, 'GET', `/me/list/${m.id}`);
    const progress = ep.external.episode;
    if (entry && (entry.status === 'completed' || (entry.progress ?? 0) >= progress)) {
      return log({ text: label, result: `Already at episode ${entry.progress ?? 0}`, tone: 'info' });
    }
    const done = Boolean(api.settings.get().markCompleted) && m.episodes && progress >= m.episodes;
    const body = { progress, status: done ? 'completed' : entry?.status === 'rewatching' ? 'rewatching' : 'watching' };
    if (!entry?.started_at) body.started_at = today();
    if (done) body.completed_at = today();
    await call(link.key, 'PUT', `/me/list/${m.id}`, body);
    await log({ text: label, result: done ? `${m.title}: completed` : `${m.title}: episode ${progress}`, tone: 'ok' });
  }

  api.on('playback.progress', async ({ userId, profileId, episodeId, completed }) => {
    if (!completed) return;
    if (api.settings.get().profiles !== 'all' && profileId !== userId) return;
    const link = await api.storage.get(`link:${userId}`);
    if (!link?.key) return;
    const id = `${userId}:${episodeId}`;
    const last = recent.get(id);
    if (last && Date.now() - last < 6 * 3_600_000) return;
    recent.set(id, Date.now());
    if (recent.size > 2000) recent.delete(recent.keys().next().value);
    try {
      await sync(link, episodeId);
    } catch (e) {
      recent.delete(id); // try again next time
      api.log(`Sync failed: ${e.message}`);
      await log({ text: episodeId, result: e.message, tone: 'error' });
    }
  });

  api.registerAdminPage({
    id: 'sync',
    title: 'track.serika.moe',
    icon: 'activity',
    description: 'Link your track.serika.moe account, and see what was synced.',
    async render(ctx) {
      const link = await api.storage.get(`link:${ctx.user.id}`);
      const entries = (await api.storage.get('log')) ?? [];
      const links = await api.storage.list('link:');
      return [
        link
          ? { type: 'notice', tone: 'ok', text: `Your account is linked to @${link.username} on track.serika.moe. Episodes you finish move your list along.` }
          : { type: 'notice', tone: 'info', text: 'Link your account: on track.serika.moe go to Settings → API, create a key with the write scope, and paste it below.' },
        link
          ? { type: 'actions', buttons: [{ action: 'unlink', label: 'Unlink my account', tone: 'danger', confirm: 'Stop syncing your watching to track.serika.moe?' }] }
          : {
              type: 'form',
              id: 'link',
              title: 'Link your account',
              fields: [{ name: 'key', label: 'API key', type: 'password', placeholder: 'st_…', required: true, hint: 'Stored in this SerikaMoe’s database. Only you can unlink it here; delete the key on track.serika.moe to revoke it anywhere.' }],
              submitLabel: 'Link',
              action: 'link',
            },
        { type: 'stats', items: [{ label: 'Linked accounts', value: links.length }, { label: 'Synced', value: entries.filter((e) => e.tone === 'ok').length, hint: 'recently' }] },
        {
          type: 'table',
          title: 'Recent syncs',
          columns: [
            { key: 'at', label: 'When', kind: 'date' },
            { key: 'text', label: 'Episode' },
            { key: 'result', label: 'Result', kind: 'status' },
          ],
          rows: entries.map((e, i) => ({ id: String(i), cells: { at: e.at, text: e.text, result: e.result }, tone: e.tone })),
          empty: 'Nothing synced yet. Finish an episode of a title linked to AniList or MyAnimeList.',
        },
      ];
    },
    actions: {
      async link(input, ctx) {
        const key = String(input.key || '').trim();
        if (!KEY.test(key)) return { ok: false, tone: 'error', message: 'That doesn’t look like a track.serika.moe API key (they start with st_)' };
        const me = await call(key, 'GET', '/me');
        const username = me?.username ?? me?.user?.username;
        if (!username) return { ok: false, tone: 'error', message: 'track.serika.moe didn’t accept the key' };
        await api.storage.set(`link:${ctx.user.id}`, { key, username, linkedAt: new Date().toISOString() });
        return { message: `Linked to @${username}.`, tone: 'ok' };
      },
      async unlink(_input, ctx) {
        await api.storage.delete(`link:${ctx.user.id}`);
        return { message: 'Unlinked.' };
      },
    },
  });
}
