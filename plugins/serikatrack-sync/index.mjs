// SerikaTrack Sync for SerikaMoe. https://github.com/serika-dev/serikamoe-plugins
//
// When someone finishes an episode, the matching entry on their track.serika.moe list moves
// along (never back). It uses the track.serika.moe key the owner already set up for this
// instance (Admin → Settings → Metadata) when that key can write, so nobody has to paste it
// again. Admins can link their own key instead, and must when the instance has no key or a
// read-only one.

const MAX_LOG = 50;
const KEY = /^st_[A-Za-z0-9_-]{10,200}$/;
const CHECK_MS = 2 * 60_000;
const today = () => new Date().toISOString().slice(0, 10);

class TrackError extends Error {}

export function activate(api) {
  const recent = new Map(); // `${userId}:${episodeId}` → time, so repeated "completed" pings sync once
  let checked = null; // { key, at, status } for the instance key

  const base = () => {
    const raw = String(api.settings.get().apiUrl || 'https://track.serika.moe/api/v1').trim().replace(/\/+$/, '');
    if (!/^https:\/\//.test(raw)) throw new TrackError('The API address must start with https://');
    return raw;
  };

  async function call(key, method, path, body) {
    const res = await fetch(`${base()}${path}`, {
      method,
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json', 'User-Agent': 'SerikaMoe-SerikaTrackSync/1.1', ...(body ? { 'Content-Type': 'application/json' } : {}) },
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

  /** The instance's own key (needs the "serikatrack" permission; older SerikaMoe has no api.serikaTrack), or null. */
  function instanceKey() {
    try {
      return api.serikaTrack?.key?.() || null;
    } catch {
      return null;
    }
  }

  /**
   * Whether the instance key can be used:
   *   { state: 'none' } | { state: 'ok' | 'readonly', username, ownerId } | { state: 'error', message }
   */
  async function instance(fresh = false) {
    const key = instanceKey();
    if (!key) return { state: 'none' };
    if (!fresh && checked && checked.key === key && Date.now() - checked.at < CHECK_MS) return checked.status;
    let status;
    try {
      const me = await call(key, 'GET', '/me');
      const username = me?.username ?? me?.user?.username ?? null;
      const scopes = Array.isArray(me?.scopes) ? me.scopes : [];
      const ownerId = await api.serikaTrack.ownerUserId().catch(() => null);
      status = { state: scopes.includes('write') ? 'ok' : 'readonly', username, ownerId };
    } catch (e) {
      status = { state: 'error', message: e.message };
    }
    checked = { key, at: Date.now(), status };
    return status;
  }

  /** The key a user's watching syncs with: their own linked key, else the instance key if it's theirs to use. */
  async function keyFor(userId) {
    const link = await api.storage.get(`link:${userId}`);
    if (link?.key) return link.key;
    const inst = await instance();
    if (inst.state !== 'ok') return null;
    if (api.settings.get().instanceKeyFor === 'everyone' || userId === inst.ownerId) return instanceKey();
    return null;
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

  async function sync(key, episodeId) {
    const ep = await api.library.getEpisode(episodeId);
    if (!ep) return;
    const title = await api.library.getTitle(ep.titleId);
    const label = `${title?.title ?? 'Unknown'} ${ep.season > 1 ? `S${ep.season} ` : ''}E${ep.number}`;
    if (!ep.external) return log({ text: label, result: 'Not linked to AniList or MAL', tone: 'warn' });
    const m = await media(key, ep.external);
    if (!m) return log({ text: label, result: 'Not on track.serika.moe', tone: 'warn' });
    const entry = await call(key, 'GET', `/me/list/${m.id}`);
    const progress = ep.external.episode;
    if (entry && (entry.status === 'completed' || (entry.progress ?? 0) >= progress)) {
      return log({ text: label, result: `Already at episode ${entry.progress ?? 0}`, tone: 'info' });
    }
    const done = Boolean(api.settings.get().markCompleted) && m.episodes && progress >= m.episodes;
    const body = { progress, status: done ? 'completed' : entry?.status === 'rewatching' ? 'rewatching' : 'watching' };
    if (!entry?.started_at) body.started_at = today();
    if (done) body.completed_at = today();
    await call(key, 'PUT', `/me/list/${m.id}`, body);
    await log({ text: label, result: done ? `${m.title}: completed` : `${m.title}: episode ${progress}`, tone: 'ok' });
  }

  api.on('playback.progress', async ({ userId, profileId, episodeId, completed }) => {
    if (!completed) return;
    if (api.settings.get().profiles !== 'all' && profileId !== userId) return;
    const id = `${userId}:${episodeId}`;
    const last = recent.get(id);
    if (last && Date.now() - last < 6 * 3_600_000) return;
    const key = await keyFor(userId);
    if (!key) return;
    recent.set(id, Date.now());
    if (recent.size > 2000) recent.delete(recent.keys().next().value);
    try {
      await sync(key, episodeId);
    } catch (e) {
      recent.delete(id); // try again next time
      api.log(`Sync failed: ${e.message}`);
      await log({ text: episodeId, result: e.message, tone: 'error' });
    }
  });

  const keyForm = (title, description) => ({
    type: 'form',
    id: 'link',
    title,
    description,
    fields: [{ name: 'key', label: 'API key', type: 'password', placeholder: 'st_…', required: true, hint: 'Stored in this SerikaMoe’s database. Only you can unlink it here; delete the key on track.serika.moe to revoke it anywhere.' }],
    submitLabel: 'Link',
    action: 'link',
  });
  const HOW = 'On track.serika.moe go to Settings → API keys and create a key with the write scope.';

  api.registerAdminPage({
    id: 'sync',
    title: 'SerikaTrack Sync',
    icon: 'activity',
    description: 'Keeps track.serika.moe lists up to date as you watch, and shows what was synced.',
    async render(ctx) {
      const link = await api.storage.get(`link:${ctx.user.id}`);
      const entries = (await api.storage.get('log')) ?? [];
      const links = await api.storage.list('link:');
      const inst = await instance(true);
      const who = inst.username ? ` (@${inst.username})` : '';
      const forMe = inst.state === 'ok' && (api.settings.get().instanceKeyFor === 'everyone' || ctx.user.id === inst.ownerId);
      const top = [];

      if (link) {
        top.push({ type: 'notice', tone: 'ok', text: `Your watching syncs with your own key, linked to @${link.username} on track.serika.moe.` });
        top.push({ type: 'actions', buttons: [{ action: 'unlink', label: inst.state === 'ok' ? 'Unlink my key' : 'Unlink my account', tone: 'danger', confirm: 'Stop using your own key?' }] });
      } else if (forMe) {
        top.push({ type: 'notice', tone: 'ok', text: `Using this instance’s SerikaTrack key${who}. Episodes you finish move that list along; there’s no key to enter.` });
        top.push(keyForm('Use my own key instead', `Only if you want your watching on a different track.serika.moe account. ${HOW}`));
      } else if (inst.state === 'ok') {
        top.push({ type: 'notice', tone: 'info', text: `This instance’s SerikaTrack key${who} only syncs the owner’s watching. Link your own key to sync yours.` });
        top.push(keyForm('Link your account', HOW));
      } else if (inst.state === 'readonly') {
        top.push({ type: 'notice', tone: 'warn', text: `This instance’s SerikaTrack key${who} can only read, so it can’t update a list. Make a key with the write scope on track.serika.moe and put it in Admin → Settings → Metadata, or link one below just for you.` });
        top.push(keyForm('Link your account', HOW));
      } else if (inst.state === 'error') {
        top.push({ type: 'notice', tone: 'warn', text: `This instance’s SerikaTrack key couldn’t be used: ${inst.message}. Fix it in Admin → Settings → Metadata, or link your own key below.` });
        top.push(keyForm('Link your account', HOW));
      } else {
        top.push({ type: 'notice', tone: 'info', text: `No SerikaTrack key is set up for this instance yet. Add one in Admin → Settings → Metadata to sync for the owner without entering it here, or link your own key below. ${HOW}` });
        top.push(keyForm('Link your account', ''));
      }

      const instanceLabel = { ok: 'In use', readonly: 'Read only', error: 'Not working', none: 'None' }[inst.state];
      return [
        ...top,
        {
          type: 'stats',
          items: [
            { label: 'Instance key', value: instanceLabel, hint: inst.username ? `@${inst.username}` : undefined },
            { label: 'Own keys linked', value: links.length },
            { label: 'Synced', value: entries.filter((e) => e.tone === 'ok').length, hint: 'recently' },
          ],
        },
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
        if (Array.isArray(me?.scopes) && !me.scopes.includes('write')) {
          return { ok: false, tone: 'error', message: 'That key can only read. Make one with the write scope on track.serika.moe.' };
        }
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
