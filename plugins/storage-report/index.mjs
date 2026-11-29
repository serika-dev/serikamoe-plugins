// Storage report for SerikaMoe. https://github.com/serika-dev/serikamoe-plugins
//
// Measures free space and what uses it. Read-only: it never deletes or moves a file. The
// only request it makes is the optional alert to the webhook you set.

import { lstat, readdir, stat, statfs } from 'node:fs/promises';
import path from 'node:path';

const MAX_ENTRIES = 2_000_000;
const GB = 1024 ** 3;
const OLD_WORK_MS = 2 * 86_400_000;
const LABELS = {
  encoded: 'Encoded video',
  library: 'Uploads',
  uploads: 'Uploads',
  thumbs: 'Thumbnails',
  avatars: 'Profile pictures',
  banners: 'Profile banners',
  tmp: 'Work files',
  'plugin-data': 'Plugin data',
  plugins: 'Installed plugins',
  covers: 'Covers',
};

const yieldNow = () => new Promise((r) => setImmediate(r));

/**
 * Total size and file count of a folder (symlinks aren't followed). `olderThan` also counts
 * files last changed before that time. Exported for the tests.
 */
export async function measure(dir, { olderThan, budget = { left: MAX_ENTRIES } } = {}) {
  const out = { bytes: 0, files: 0, oldBytes: 0, oldFiles: 0, truncated: false };
  const walk = async (d) => {
    const items = await readdir(d, { withFileTypes: true }).catch(() => []);
    for (const it of items) {
      if (--budget.left <= 0) {
        out.truncated = true;
        return;
      }
      if (budget.left % 2000 === 0) await yieldNow();
      const full = path.join(d, it.name);
      if (it.isDirectory()) await walk(full);
      else if (it.isFile()) {
        const st = await lstat(full).catch(() => null);
        if (!st) continue;
        out.bytes += st.size;
        out.files += 1;
        if (olderThan && st.mtimeMs < olderThan) {
          out.oldBytes += st.size;
          out.oldFiles += 1;
        }
      }
    }
  };
  await walk(dir);
  return out;
}

/** Whether a disk is past the warning line. Exported for the tests. */
export function isLow(disk, warnPercent, warnGb) {
  if (!disk.total) return false;
  const used = ((disk.total - disk.free) / disk.total) * 100;
  return (warnPercent > 0 && used >= warnPercent) || (warnGb > 0 && disk.free < warnGb * GB);
}

const fmt = (b) => (b >= GB ? `${(b / GB).toFixed(1)} GB` : `${Math.round(b / 1024 ** 2)} MB`);

export function activate(api) {
  let running = null;
  const s = () => api.settings.get();

  // Remember which episode each encode belongs to, so encoded folders can be named.
  api.on('media.queued', ({ mediaId, episodeId }) => api.storage.set(`media:${mediaId}`, episodeId));
  api.on('media.ready', ({ mediaId, episodeId }) => api.storage.set(`media:${mediaId}`, episodeId));

  async function disk(p, kind) {
    const st = await stat(p).catch(() => null);
    if (!st) return null;
    const fs = await statfs(p).catch(() => null);
    if (!fs) return null;
    return { dev: String(st.dev), path: p, kind, total: fs.blocks * fs.bsize, free: fs.bavail * fs.bsize };
  }

  async function run() {
    const started = Date.now();
    const { data, media, temp } = api.paths;
    const budget = { left: MAX_ENTRIES };

    // Disks, one row per device.
    const disks = new Map();
    for (const [p, kind] of [
      [data, 'Data'],
      [media, 'Media'],
      [temp, 'Work files'],
    ]) {
      if (!p) continue;
      const d = await disk(p, kind);
      if (!d) continue;
      const seen = disks.get(d.dev);
      if (seen) seen.kind = `${seen.kind}, ${kind.toLowerCase()}`;
      else disks.set(d.dev, d);
    }

    // What's in the data folder.
    const folders = [];
    for (const it of await readdir(data, { withFileTypes: true }).catch(() => [])) {
      if (!it.isDirectory() || it.name.startsWith('.')) continue;
      const m = await measure(path.join(data, it.name), { olderThan: it.name === 'tmp' ? Date.now() - OLD_WORK_MS : undefined, budget });
      folders.push({ name: it.name, label: LABELS[it.name] ?? it.name, ...m });
    }
    let dbBytes = 0;
    for (const it of await readdir(data, { withFileTypes: true }).catch(() => [])) {
      if (it.isFile() && /\.(db|db-wal|db-shm|sqlite)$/.test(it.name)) dbBytes += (await lstat(path.join(data, it.name)).catch(() => ({ size: 0 }))).size;
    }
    if (dbBytes) folders.push({ name: 'database', label: 'Database', bytes: dbBytes, files: 1, oldBytes: 0, oldFiles: 0 });
    if (temp && !path.resolve(temp).startsWith(path.resolve(data) + path.sep)) {
      folders.push({ name: 'temp', label: 'Work files (outside the data folder)', ...(await measure(temp, { olderThan: Date.now() - OLD_WORK_MS, budget })) });
    }
    let mediaSize = null;
    if (media && s().measureMedia !== false) mediaSize = await measure(media, { budget });

    // Encoded video per title.
    const encodedRoot = path.join(data, 'encoded', 'media');
    const perTitle = new Map();
    let unknown = { bytes: 0, count: 0 };
    for (const it of await readdir(encodedRoot, { withFileTypes: true }).catch(() => [])) {
      if (!it.isDirectory()) continue;
      const m = await measure(path.join(encodedRoot, it.name), { budget });
      const episodeId = await api.storage.get(`media:${it.name}`);
      const ep = episodeId ? await api.library.getEpisode(episodeId).catch(() => null) : null;
      if (!ep) {
        unknown = { bytes: unknown.bytes + m.bytes, count: unknown.count + 1 };
        continue;
      }
      const row = perTitle.get(ep.titleId) ?? { bytes: 0, count: 0 };
      perTitle.set(ep.titleId, { bytes: row.bytes + m.bytes, count: row.count + 1 });
    }
    const titles = [];
    for (const [id, v] of [...perTitle].sort((a, b) => b[1].bytes - a[1].bytes).slice(0, 25)) {
      titles.push({ id, title: (await api.library.getTitle(id).catch(() => null))?.title ?? 'A removed title', ...v });
    }

    const report = {
      at: new Date().toISOString(),
      ms: Date.now() - started,
      disks: [...disks.values()],
      folders: folders.sort((a, b) => b.bytes - a.bytes),
      media: mediaSize,
      titles,
      unknown,
      truncated: budget.left <= 0,
    };
    await api.storage.set('report', report);
    await alert(report);
    return report;
  }

  async function alert(report) {
    const url = String(s().alertUrl || '').trim();
    for (const d of report.disks) {
      if (!isLow(d, Number(s().warnPercent ?? 90), Number(s().warnGb ?? 20))) continue;
      api.log(`Low on space: ${d.path} has ${fmt(d.free)} free of ${fmt(d.total)}`);
      if (!/^https:\/\//.test(url)) continue;
      const key = `alerted:${d.dev}`;
      if (Date.now() - ((await api.storage.get(key)) ?? 0) < 86_400_000) continue;
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'User-Agent': 'SerikaMoe-StorageReport/1.0' },
          body: JSON.stringify({
            event: 'disk.low',
            message: `SerikaMoe: ${d.kind} disk is low on space, ${fmt(d.free)} free of ${fmt(d.total)}`,
            path: d.path,
            freeBytes: d.free,
            totalBytes: d.total,
            percentUsed: Math.round(((d.total - d.free) / d.total) * 1000) / 10,
          }),
          signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok) throw new Error(`the webhook answered ${res.status}`);
        await api.storage.set(key, Date.now());
      } catch (e) {
        api.log(`Couldn't send the low-space alert: ${e.message}`);
      }
    }
  }

  const start = () => {
    running ??= run()
      .catch((e) => api.log(`Measuring failed: ${e.message}`))
      .finally(() => (running = null));
    return running;
  };

  // Check every 15 minutes whether a measurement is due.
  api.schedule(15 * 60_000, async () => {
    const report = await api.storage.get('report');
    const every = Math.min(168, Math.max(1, Number(s().intervalHours) || 6)) * 3600_000;
    if (!report || Date.now() - Date.parse(report.at) >= every) await start();
  });
  const first = setTimeout(() => api.storage.get('report').then((r) => (r ? null : start())), 10_000);
  first.unref?.();
  stop = () => clearTimeout(first);

  api.registerAdminPage({
    id: 'storage',
    title: 'Storage',
    icon: 'cpu',
    description: 'How full your disks are, and what uses the space.',
    refreshMs: 10_000,
    async render() {
      const r = await api.storage.get('report');
      const warnPercent = Number(s().warnPercent ?? 90);
      const warnGb = Number(s().warnGb ?? 20);
      if (!r) {
        return [
          { type: 'notice', tone: 'info', text: running ? 'Measuring… this can take a while for a big media folder.' : 'Not measured yet.' },
          { type: 'actions', buttons: [{ action: 'measure', label: 'Measure now', primary: true }] },
        ];
      }
      const low = r.disks.filter((d) => isLow(d, warnPercent, warnGb));
      const work = r.folders.filter((f) => f.oldBytes > 0).reduce((n, f) => n + f.oldBytes, 0);
      const encoded = r.folders.find((f) => f.name === 'encoded');
      const sections = [];
      for (const d of low) sections.push({ type: 'notice', tone: 'warn', text: `The ${d.kind.toLowerCase()} disk is nearly full: ${fmt(d.free)} free of ${fmt(d.total)}. Encodes fail when it runs out.` });
      if (work > 512 * 1024 ** 2) sections.push({ type: 'notice', tone: 'info', text: `${fmt(work)} of work files are older than two days. They're usually left over from stopped or crashed encodes, and can be deleted from the work folder while nothing is encoding.` });
      if (r.truncated) sections.push({ type: 'notice', tone: 'warn', text: 'There were too many files to count them all, so some sizes are too low.' });
      sections.push(
        {
          type: 'stats',
          items: [
            { label: 'Encoded video', value: fmt(encoded?.bytes ?? 0) },
            { label: 'Media folder', value: r.media ? fmt(r.media.bytes) : 'Not measured', hint: r.media ? `${r.media.files.toLocaleString()} files` : undefined },
            { label: 'Free space', value: fmt(Math.min(...r.disks.map((d) => d.free), Infinity) || 0), hint: 'on the fullest disk' },
            { label: 'Measured', value: running ? 'Now…' : new Date(r.at).toLocaleString(), hint: running ? undefined : `took ${Math.max(1, Math.round(r.ms / 1000))} s` },
          ],
        },
        {
          type: 'table',
          title: 'Disks',
          columns: [
            { key: 'kind', label: 'Holds' },
            { key: 'used', label: 'Used', kind: 'progress' },
            { key: 'free', label: 'Free', kind: 'bytes' },
            { key: 'total', label: 'Size', kind: 'bytes', wide: true },
            { key: 'path', label: 'Folder', wide: true },
          ],
          rows: r.disks.map((d) => ({ id: d.dev, cells: { kind: d.kind, used: d.total ? ((d.total - d.free) / d.total) * 100 : 0, free: d.free, total: d.total, path: d.path } })),
        },
        {
          type: 'table',
          title: 'In the data folder',
          columns: [
            { key: 'label', label: 'What' },
            { key: 'bytes', label: 'Size', kind: 'bytes' },
            { key: 'files', label: 'Files', wide: true },
          ],
          rows: r.folders.map((f) => ({ id: f.name, cells: { label: f.label, bytes: f.bytes, files: f.files.toLocaleString() } })),
        },
        {
          type: 'table',
          title: 'Encoded video by title',
          columns: [
            { key: 'title', label: 'Title' },
            { key: 'bytes', label: 'Size', kind: 'bytes' },
            { key: 'count', label: 'Encodes', wide: true },
          ],
          rows: [
            ...r.titles.map((t) => ({ id: t.id, cells: { title: t.title, bytes: t.bytes, count: t.count } })),
            ...(r.unknown.count ? [{ id: 'unknown', cells: { title: 'Encoded before this plugin was installed', bytes: r.unknown.bytes, count: r.unknown.count } }] : []),
          ],
          empty: 'No encoded video in local storage (or it lives in an S3 bucket).',
        },
        { type: 'actions', buttons: [{ action: 'measure', label: running ? 'Measuring…' : 'Measure now', primary: true }] },
      );
      return sections;
    },
    actions: {
      async measure() {
        if (running) return { message: 'Already measuring.' };
        start();
        return { message: 'Measuring. The page updates when it’s done.' };
      },
    },
  });
}

let stop = () => {};

export function deactivate() {
  stop();
}
