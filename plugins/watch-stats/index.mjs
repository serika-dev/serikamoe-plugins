// Watch stats for SerikaMoe. https://github.com/serika-dev/serikamoe-plugins
//
// Counts watching from playback progress events, from the moment the plugin is installed.
// Nothing leaves the server. Storage:
//   day:<YYYY-MM-DD>       { s, c, p: { <profileId>: seconds } }
//   ty:<year>              { <titleId>: { s, c } }
//   pty:<profileId>:<year> { userId, s, c, t: { <titleId>: { s, c } } }
//   user:<userId>          { username }   (remembered when someone opens a page)

const FLUSH_MS = 60_000;
const MAX_STEP = 180; // seconds credited for one progress ping at most

/** Seconds of watching one progress ping adds, given the previous ping of the same episode. */
export function credit(prev, position, now) {
  if (!prev) return 0;
  const delta = position - prev.position;
  if (!(delta > 0)) return 0;
  // A jump far beyond the time that passed is a seek, not watching (2× for fast playback).
  const elapsed = Math.max(0, (now - prev.at) / 1000);
  return Math.min(delta, elapsed * 2 + 5, MAX_STEP);
}

const dayOf = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** Longest and current run of consecutive days in a sorted list of YYYY-MM-DD strings. */
export function streaks(days, today = dayOf(new Date())) {
  let longest = 0;
  let run = 0;
  let prev = null;
  for (const d of days) {
    const t = Date.parse(`${d}T12:00:00Z`);
    run = prev != null && Math.round((t - prev) / 86_400_000) === 1 ? run + 1 : 1;
    longest = Math.max(longest, run);
    prev = t;
  }
  const last = days.at(-1);
  const gap = last ? Math.round((Date.parse(`${today}T12:00:00Z`) - Date.parse(`${last}T12:00:00Z`)) / 86_400_000) : Infinity;
  return { longest, current: gap <= 1 ? run : 0 };
}

const hours = (s) => Math.round((s / 3600) * 10) / 10;
const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export function activate(api) {
  const last = new Map(); // `${profileId}:${episodeId}` → { position, at }
  const finished = new Map(); // `${profileId}:${episodeId}` → time
  const titleOf = new Map(); // episodeId → titleId
  const names = new Map(); // titleId → title
  let buf = new Map(); // storage key → pending additions

  const add = (key, fn) => buf.set(key, [...(buf.get(key) ?? []), fn]);

  async function flush() {
    const work = buf;
    buf = new Map();
    for (const [key, fns] of work) {
      let doc = (await api.storage.get(key)) ?? {};
      for (const fn of fns) doc = fn(doc) ?? doc;
      await api.storage.set(key, doc);
    }
  }
  api.schedule(FLUSH_MS, flush);
  stop = flush;

  async function titleIdOf(episodeId) {
    if (titleOf.has(episodeId)) return titleOf.get(episodeId);
    const ep = await api.library.getEpisode(episodeId).catch(() => null);
    const id = ep?.titleId ?? null;
    titleOf.set(episodeId, id);
    if (titleOf.size > 5000) titleOf.delete(titleOf.keys().next().value);
    return id;
  }

  async function titleName(id) {
    if (!names.has(id)) names.set(id, (await api.library.getTitle(id).catch(() => null))?.title ?? 'A removed title');
    return names.get(id);
  }

  api.on('playback.progress', async ({ userId, profileId, episodeId, position, completed }) => {
    const now = Date.now();
    const k = `${profileId}:${episodeId}`;
    const s = credit(last.get(k), position, now);
    last.set(k, { position, at: now });
    if (last.size > 5000) last.delete(last.keys().next().value);
    let c = 0;
    if (completed && now - (finished.get(k) ?? 0) > 6 * 3600_000) {
      finished.set(k, now);
      if (finished.size > 5000) finished.delete(finished.keys().next().value);
      c = 1;
    }
    if (!s && !c) return;
    const titleId = await titleIdOf(episodeId);
    const d = new Date(now);
    const year = d.getFullYear();
    add(`day:${dayOf(d)}`, (doc) => ({ s: (doc.s ?? 0) + s, c: (doc.c ?? 0) + c, p: { ...doc.p, [profileId]: (doc.p?.[profileId] ?? 0) + s + c } }));
    if (!titleId) return;
    add(`ty:${year}`, (doc) => ({ ...doc, [titleId]: { s: (doc[titleId]?.s ?? 0) + s, c: (doc[titleId]?.c ?? 0) + c } }));
    add(`pty:${profileId}:${year}`, (doc) => ({
      userId,
      s: (doc.s ?? 0) + s,
      c: (doc.c ?? 0) + c,
      t: { ...doc.t, [titleId]: { s: (doc.t?.[titleId]?.s ?? 0) + s, c: (doc.t?.[titleId]?.c ?? 0) + c } },
    }));
  });

  const remember = async (user) => {
    const known = await api.storage.get(`user:${user.id}`);
    if (known?.username !== user.username) await api.storage.set(`user:${user.id}`, { username: user.username });
  };

  /** Days with watching for the given profiles (all when null), sorted. */
  async function activeDays(profileIds) {
    const days = await api.storage.list('day:');
    return days
      .filter(({ value }) => (profileIds ? profileIds.some((p) => value.p?.[p]) : value.s || value.c))
      .map(({ key }) => key.slice(4))
      .sort();
  }

  async function topTitles(map, n = 10) {
    const rows = Object.entries(map ?? {}).sort((a, b) => b[1].s - a[1].s || b[1].c - a[1].c).slice(0, n);
    return Promise.all(rows.map(async ([id, v]) => ({ id, title: await titleName(id), hours: hours(v.s), episodes: v.c })));
  }

  /** One account's year: its profiles' docs added together. */
  async function yearFor(userId, year) {
    await flush();
    const docs = (await api.storage.list('pty:')).filter(({ key, value }) => key.endsWith(`:${year}`) && value.userId === userId);
    const titles = {};
    let s = 0;
    let c = 0;
    for (const { value } of docs) {
      s += value.s ?? 0;
      c += value.c ?? 0;
      for (const [id, v] of Object.entries(value.t ?? {})) titles[id] = { s: (titles[id]?.s ?? 0) + v.s, c: (titles[id]?.c ?? 0) + v.c };
    }
    const profileIds = docs.map(({ key }) => key.split(':')[1]);
    const days = (await activeDays(profileIds.length ? profileIds : ['-'])).filter((d) => d.startsWith(`${year}-`));
    const byMonth = Array.from({ length: 12 }, () => 0);
    for (const { key, value } of await api.storage.list(`day:${year}-`)) {
      byMonth[Number(key.slice(9, 11)) - 1] += profileIds.reduce((n, p) => n + (value.p?.[p] ?? 0), 0);
    }
    return { year, hours: hours(s), episodes: c, titles: Object.keys(titles).length, days: days.length, streak: streaks(days).longest, top: await topTitles(titles, 5), byMonth: byMonth.map(hours) };
  }

  api.registerRoute(
    'GET',
    '/me',
    async (_req, ctx) => {
      if (api.settings.get().wrapped === false) return new Response(JSON.stringify({ error: 'The year in review is turned off' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
      await remember(ctx.user);
      const year = Number(ctx.url.searchParams.get('year')) || new Date().getFullYear();
      return yearFor(ctx.user.id, year);
    },
    { auth: 'user' },
  );

  api.registerRoute(
    'GET',
    '/wrapped',
    async (_req, ctx) => {
      if (api.settings.get().wrapped === false) return new Response('The year in review is turned off on this server.', { status: 404 });
      await remember(ctx.user);
      const year = Number(ctx.url.searchParams.get('year')) || new Date().getFullYear();
      return new Response(wrappedPage(ctx.user.username, await yearFor(ctx.user.id, year)), {
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, no-store', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:" },
      });
    },
    { auth: 'user' },
  );

  api.registerAdminPage({
    id: 'stats',
    title: 'Watch stats',
    icon: 'dashboard',
    description: 'What your household has watched since this plugin was installed.',
    async render(ctx) {
      await remember(ctx.user);
      await flush();
      const now = new Date();
      const viewYear = (await api.storage.get('viewYear')) ?? now.getFullYear();
      const days = await api.storage.list('day:');
      const total = days.reduce((n, { value }) => n + (value.s ?? 0), 0);
      const totalC = days.reduce((n, { value }) => n + (value.c ?? 0), 0);
      const weekAgo = dayOf(new Date(now.getTime() - 6 * 86_400_000));
      const week = days.filter(({ key }) => key.slice(4) >= weekAgo).reduce((n, { value }) => n + (value.s ?? 0), 0);
      const all = await activeDays(null);
      const years = [...new Set([now.getFullYear(), ...all.map((d) => Number(d.slice(0, 4)))])].sort((a, b) => b - a);
      const since = (await api.storage.get('since')) ?? null;

      // Profiles: who watched this year.
      const users = new Map((await api.storage.list('user:')).map(({ key, value }) => [key.slice(5), value.username]));
      const ptys = (await api.storage.list('pty:')).filter(({ key }) => key.endsWith(`:${viewYear}`));
      const profileRows = await Promise.all(
        ptys.map(async ({ key, value }) => {
          const pid = key.split(':')[1];
          const owner = users.get(value.userId);
          const label = pid === value.userId ? owner ?? `Account ${value.userId.slice(0, 6)}` : `${owner ? `${owner}’s` : 'A'} profile ${pid.slice(0, 6)}`;
          const st = streaks(await activeDays([pid]));
          return { id: pid, cells: { who: label, hours: hours(value.s ?? 0), episodes: value.c ?? 0, streak: st.current, longest: st.longest } };
        }),
      );
      profileRows.sort((a, b) => b.cells.hours - a.cells.hours);

      const recent = Array.from({ length: 14 }, (_, i) => dayOf(new Date(now.getTime() - i * 86_400_000)));
      const byDay = new Map(days.map(({ key, value }) => [key.slice(4), value]));
      const link = String(api.settings.get().siteUrl || '').trim().replace(/\/+$/, '');

      return [
        total || totalC
          ? { type: 'notice', tone: 'info', text: `Counting since ${since ? new Date(since).toLocaleDateString() : 'the plugin was installed'}. Watching before that isn't included.` }
          : { type: 'notice', tone: 'info', text: 'Nothing counted yet. Stats fill in as people watch.' },
        {
          type: 'stats',
          items: [
            { label: 'Hours watched', value: hours(total) },
            { label: 'Last 7 days', value: hours(week), hint: 'hours' },
            { label: 'Episodes finished', value: totalC },
            { label: 'Longest streak', value: streaks(all).longest, hint: 'days in a row' },
          ],
        },
        {
          type: 'form',
          id: 'year',
          title: 'Year',
          fields: [{ name: 'year', label: 'Show', type: 'select', default: String(viewYear), options: years.map((y) => ({ value: String(y), label: String(y) })) }],
          submitLabel: 'Show',
          action: 'year',
        },
        {
          type: 'table',
          title: `Top titles in ${viewYear}`,
          columns: [
            { key: 'title', label: 'Title' },
            { key: 'hours', label: 'Hours' },
            { key: 'episodes', label: 'Episodes finished', wide: true },
          ],
          rows: (await topTitles(await api.storage.get(`ty:${viewYear}`))).map((t) => ({ id: t.id, cells: { title: t.title, hours: t.hours, episodes: t.episodes } })),
          empty: 'Nothing watched this year yet.',
        },
        {
          type: 'table',
          title: `Profiles in ${viewYear}`,
          columns: [
            { key: 'who', label: 'Profile' },
            { key: 'hours', label: 'Hours' },
            { key: 'episodes', label: 'Episodes', wide: true },
            { key: 'streak', label: 'Current streak', wide: true },
            { key: 'longest', label: 'Longest streak' },
          ],
          rows: profileRows,
          empty: 'Nobody has watched anything this year yet.',
        },
        {
          type: 'table',
          title: 'Last 14 days',
          columns: [
            { key: 'day', label: 'Day' },
            { key: 'hours', label: 'Hours' },
            { key: 'episodes', label: 'Episodes finished' },
          ],
          rows: recent.map((d) => ({ id: d, cells: { day: d, hours: hours(byDay.get(d)?.s ?? 0), episodes: byDay.get(d)?.c ?? 0 } })),
        },
        {
          type: 'text',
          title: 'Year in review',
          body: `Everyone can see their own year at ${link || ''}/api/plugins/watch-stats/wrapped (add ?year=${viewYear - 1} for an earlier one). Turn it off in this plugin’s settings.`,
        },
        { type: 'actions', buttons: [{ action: 'reset', label: 'Reset all stats', tone: 'danger', confirm: 'Delete every count this plugin has collected? This can’t be undone.' }] },
      ];
    },
    actions: {
      async year(input) {
        const y = Number(input.year);
        if (Number.isInteger(y) && y > 2000 && y < 3000) await api.storage.set('viewYear', y);
      },
      async reset() {
        buf = new Map();
        for (const prefix of ['day:', 'ty:', 'pty:']) for (const { key } of await api.storage.list(prefix)) await api.storage.delete(key);
        await api.storage.set('since', new Date().toISOString());
        return { message: 'All stats deleted. Counting starts again now.' };
      },
    },
  });

  api.storage.get('since').then((v) => (v ? null : api.storage.set('since', new Date().toISOString())));
}

/** The year-in-review page: plain HTML, no scripts, nothing loaded from elsewhere. Exported for the tests. */
export function wrappedPage(username, y) {
  const max = Math.max(...y.byMonth, 0.1);
  const months = ['J', 'F', 'M', 'A', 'M', 'J', 'J', 'A', 'S', 'O', 'N', 'D'];
  const bars = y.byMonth
    .map((h, i) => `<div class="bar"><span style="height:${Math.round((h / max) * 100)}%" title="${h} h"></span><b>${months[i]}</b></div>`)
    .join('');
  const top = y.top.length
    ? `<ol>${y.top.map((t) => `<li><span>${escapeHtml(t.title)}</span><em>${t.hours} h · ${t.episodes} ep</em></li>`).join('')}</ol>`
    : '<p class="muted">Nothing watched yet this year.</p>';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Your ${y.year} on SerikaMoe</title>
<style>
:root{color-scheme:dark;--bg:#0d0618;--card:#1a0d2e;--line:#2d1b4d;--fg:#f4f0ff;--muted:#a99bc6;--accent:#a78bfa}
*{box-sizing:border-box}body{margin:0;background:radial-gradient(1200px 600px at 20% -10%,#3b1d72 0%,var(--bg) 60%);color:var(--fg);font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;min-height:100vh}
main{max-width:720px;margin:0 auto;padding:48px 16px 64px}
h1{font-size:clamp(2rem,6vw,3.25rem);line-height:1.05;margin:0 0 8px;letter-spacing:-.02em}h1 em{font-style:normal;color:var(--accent)}
.muted{color:var(--muted)}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin:32px 0}
.stat{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:18px}.stat strong{display:block;font-size:2rem;line-height:1.1}.stat span{color:var(--muted);font-size:.875rem}
section{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:20px;margin-top:16px}h2{font-size:1rem;margin:0 0 14px;color:var(--muted);font-weight:600;text-transform:uppercase;letter-spacing:.08em}
ol{margin:0;padding:0;list-style:none;counter-reset:n}li{counter-increment:n;display:flex;gap:12px;align-items:baseline;padding:10px 0;border-top:1px solid var(--line)}li:first-child{border-top:0}
li::before{content:counter(n);color:var(--accent);font-weight:800;width:1.5em}li span{flex:1;font-weight:600}li em{font-style:normal;color:var(--muted);font-size:.875rem;white-space:nowrap}
.chart{display:flex;gap:6px;align-items:flex-end;height:140px}.bar{flex:1;display:flex;flex-direction:column;align-items:center;gap:6px;height:100%}
.bar span{width:100%;margin-top:auto;background:linear-gradient(var(--accent),#7c3aed);border-radius:6px 6px 2px 2px;min-height:2px}.bar b{font-size:.75rem;color:var(--muted);font-weight:500}
footer{margin-top:32px;color:var(--muted);font-size:.875rem}
</style></head><body><main>
<p class="muted">${escapeHtml(username)}’s year in review</p>
<h1>Your <em>${y.year}</em> on SerikaMoe</h1>
<div class="grid">
<div class="stat"><strong>${y.hours}</strong><span>hours watched</span></div>
<div class="stat"><strong>${y.episodes}</strong><span>episodes finished</span></div>
<div class="stat"><strong>${y.titles}</strong><span>different titles</span></div>
<div class="stat"><strong>${y.streak}</strong><span>days in a row, at best</span></div>
</div>
<section><h2>Your top titles</h2>${top}</section>
<section><h2>Hours by month</h2><div class="chart">${bars}</div></section>
<footer>Counted on ${y.days} day${y.days === 1 ? '' : 's'}, all your profiles together, since the server started keeping stats.</footer>
</main></body></html>`;
}

let stop = async () => {};

export async function deactivate() {
  await stop();
}
