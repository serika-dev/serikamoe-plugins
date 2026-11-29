/**
 * The download manager. Each download is a record in the plugin's storage (`dl:<id>`);
 * aria2 does the BitTorrent work. A poll every two seconds copies aria2's progress into the
 * records, follows magnet metadata into the real download, and imports finished downloads
 * into the chosen title. On start, unfinished downloads are handed to aria2 again and pick
 * up from the partial files on disk.
 */
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { Aria2, aria2Version } from './aria2';
import type { PluginApi } from './serikamoe';
import { readTorrent } from './torrent-file';
import { fetchTrackerList, magnetWithTrackers, mergeTrackers, parseMagnet, parseTrackerList } from './trackers';

export type Phase = 'starting' | 'metadata' | 'downloading' | 'paused' | 'seeding' | 'complete' | 'error';
export type ImportState = 'none' | 'waiting' | 'done' | 'failed';

export interface Download {
  id: string;
  name: string;
  source: 'magnet' | 'torrent';
  magnet: string | null;
  infoHash: string | null;
  gid: string | null;
  phase: Phase;
  dir: string;
  total: number;
  done: number;
  down: number;
  up: number;
  peers: number;
  seeders: number;
  error: string | null;
  titleId: string | null;
  season: number | null;
  importState: ImportState;
  importMessage: string | null;
  createdAt: string;
  completedAt: string | null;
}

export interface Settings {
  downloadFolder: string;
  trackers: string;
  trackerListUrl: string;
  autoImport: boolean;
  maxActive: number | '';
  maxDownloadKiB: number | '';
  maxUploadKiB: number | '';
  seedMinutes: number | '';
  listenPort: number | '';
  aria2Path: string;
}

const KEY = 'dl:';
const LIST_KEY = 'trackerlist';
const MAX_TORRENT_BYTES = 10 * 1024 * 1024;
const ACTIVE: Phase[] = ['starting', 'metadata', 'downloading', 'seeding'];

const n = (v: number | '' | undefined, fallback: number) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);

export function downloadRoot(api: PluginApi, s: Settings): string {
  const folder = (s.downloadFolder || 'Downloads').trim();
  return path.resolve(path.isAbsolute(folder) ? folder : path.join(api.paths.media, folder));
}

export class Engine {
  aria2: Aria2 | null = null;
  aria2Info: { ok: true; version: string } | { ok: false; error: string } = { ok: false, error: 'Not checked yet' };
  private polling = false;

  constructor(private api: PluginApi) {}

  settings(): Settings {
    return this.api.settings.get<Settings & Record<string, unknown>>();
  }

  /** Checks aria2c, then re-adds downloads that were running when SerikaMoe stopped. */
  async start(): Promise<void> {
    const s = this.settings();
    try {
      this.aria2Info = { ok: true, version: await aria2Version(s.aria2Path || 'aria2c') };
    } catch (e) {
      this.aria2Info = { ok: false, error: (e as Error).message };
      this.api.log('aria2 is not available:', this.aria2Info.error);
      return;
    }
    this.aria2 = new Aria2({ binary: s.aria2Path || 'aria2c', dir: downloadRoot(this.api, s), listenPort: n(s.listenPort, 51413) });
    void this.refreshTrackerList();
    const pending = (await this.list()).filter((d) => ACTIVE.includes(d.phase) || d.phase === 'paused');
    if (!pending.length) return;
    await this.applyLimits();
    for (const d of pending) {
      try {
        await this.submit(d, d.phase === 'paused');
      } catch (e) {
        await this.save({ ...d, phase: 'error', error: (e as Error).message, gid: null });
      }
    }
  }

  async stop(): Promise<void> {
    await this.aria2?.stop();
  }

  async list(): Promise<Download[]> {
    return (await this.api.storage.list<Download>(KEY)).map((r) => r.value).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  get(id: string): Promise<Download | undefined> {
    return this.api.storage.get<Download>(KEY + id);
  }

  private save(d: Download): Promise<void> {
    return this.api.storage.set(KEY + d.id, d);
  }

  private requireAria2(): Aria2 {
    if (!this.aria2 || !this.aria2Info.ok) throw new Error('aria2 isn’t installed on this server, so torrents can’t be downloaded yet. See the note at the top of this page.');
    return this.aria2;
  }

  async trackers(): Promise<string[]> {
    const s = this.settings();
    const fromList = (await this.api.storage.get<{ at: string; trackers: string[] }>(LIST_KEY))?.trackers ?? [];
    return mergeTrackers(parseTrackerList(s.trackers), s.trackerListUrl ? fromList : []);
  }

  /** Fetches the public tracker list (if one is set) at most every 6 hours. */
  async refreshTrackerList(force = false): Promise<void> {
    const url = this.settings().trackerListUrl?.trim();
    if (!url) return;
    const cached = await this.api.storage.get<{ at: string; url: string; trackers: string[] }>(LIST_KEY);
    if (!force && cached && cached.url === url && Date.now() - Date.parse(cached.at) < 6 * 3600_000) return;
    try {
      const trackers = await fetchTrackerList(url);
      await this.api.storage.set(LIST_KEY, { at: new Date().toISOString(), url, trackers });
      this.api.log(`Loaded ${trackers.length} trackers from ${url}`);
    } catch (e) {
      this.api.log('Couldn’t load the tracker list:', (e as Error).message);
    }
  }

  async applyLimits(): Promise<void> {
    if (!this.aria2?.running) return;
    const s = this.settings();
    const kib = (v: number | '' | undefined) => (n(v, 0) > 0 ? `${Math.round(n(v, 0))}K` : '0');
    await this.aria2
      .setGlobalOptions({
        'max-concurrent-downloads': String(Math.max(1, Math.min(20, n(s.maxActive, 3)))),
        'max-overall-download-limit': kib(s.maxDownloadKiB),
        'max-overall-upload-limit': kib(s.maxUploadKiB),
      })
      .catch((e) => this.api.log('Couldn’t apply limits:', (e as Error).message));
  }

  /** Hands a download to aria2 (new, or again after a restart). */
  private async submit(d: Download, paused = false): Promise<void> {
    const aria2 = this.requireAria2();
    await fs.mkdir(d.dir, { recursive: true });
    const trackers = await this.trackers();
    const options: Record<string, string> = {
      dir: d.dir,
      'seed-time': String(Math.max(0, n(this.settings().seedMinutes, 0))),
      ...(trackers.length ? { 'bt-tracker': trackers.join(',') } : {}),
      ...(paused ? { pause: 'true' } : {}),
    };
    let gid: string;
    if (d.source === 'torrent') {
      const buf = await fs.readFile(this.torrentPath(d.id));
      gid = await aria2.addTorrent(buf, options);
    } else {
      gid = await aria2.addUri(magnetWithTrackers(d.magnet!, trackers), options);
    }
    await this.applyLimits();
    await this.save({ ...d, gid, phase: paused ? 'paused' : d.source === 'magnet' && !d.total ? 'metadata' : 'starting', error: null });
  }

  private torrentPath(id: string): string {
    return path.join(this.api.paths.plugin, 'torrents', `${id}.torrent`);
  }

  /** Adds a download from a magnet link, a .torrent file (base64) or a .torrent URL. */
  async add(input: { magnet?: string; torrentBase64?: string; torrentUrl?: string; titleId?: string | null; season?: number | null }): Promise<Download> {
    this.requireAria2();
    const id = randomUUID();
    const s = this.settings();
    const base: Omit<Download, 'name' | 'source' | 'magnet' | 'infoHash'> = {
      id,
      gid: null,
      phase: 'starting',
      dir: path.join(downloadRoot(this.api, s), id.slice(0, 8)),
      total: 0,
      done: 0,
      down: 0,
      up: 0,
      peers: 0,
      seeders: 0,
      error: null,
      titleId: input.titleId || null,
      season: input.season ?? null,
      importState: input.titleId ? 'waiting' : 'none',
      importMessage: null,
      createdAt: new Date().toISOString(),
      completedAt: null,
    };

    let torrent: Buffer | null = null;
    if (input.torrentBase64) torrent = Buffer.from(input.torrentBase64, 'base64');
    else if (input.torrentUrl) torrent = await this.download(input.torrentUrl);

    let d: Download;
    if (torrent) {
      if (torrent.length > MAX_TORRENT_BYTES) throw new Error('That .torrent file is too large');
      const info = readTorrent(torrent);
      await this.assertNotDuplicate(info.infoHash);
      await fs.mkdir(path.dirname(this.torrentPath(id)), { recursive: true });
      await fs.writeFile(this.torrentPath(id), torrent);
      d = { ...base, name: info.name, source: 'torrent', magnet: null, infoHash: info.infoHash, total: info.totalBytes };
    } else if (input.magnet?.trim()) {
      const m = parseMagnet(input.magnet);
      await this.assertNotDuplicate(m.infoHash);
      d = { ...base, name: m.name || `Magnet ${m.infoHash.slice(0, 8)}`, source: 'magnet', magnet: input.magnet.trim(), infoHash: m.infoHash };
    } else {
      throw new Error('Paste a magnet link, or choose a .torrent file or URL');
    }
    await this.save(d);
    try {
      await this.submit(d);
    } catch (e) {
      await this.save({ ...d, phase: 'error', error: (e as Error).message });
      throw e;
    }
    this.api.log(`Added ${d.name}`);
    return (await this.get(id))!;
  }

  private async assertNotDuplicate(infoHash: string) {
    const dup = (await this.list()).find((d) => d.infoHash === infoHash && d.phase !== 'error');
    if (dup) throw new Error(`That torrent is already in the list (${dup.name})`);
  }

  private async download(url: string): Promise<Buffer> {
    const u = new URL(url);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('Torrent URLs must be http(s)');
    const res = await fetch(u, { signal: AbortSignal.timeout(30_000), headers: { 'User-Agent': 'SerikaMoe-Torrents' } });
    if (!res.ok) throw new Error(`Downloading the .torrent failed (${res.status})`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_TORRENT_BYTES) throw new Error('That .torrent file is too large');
    return buf;
  }

  async pause(id: string) {
    const d = await this.get(id);
    if (!d?.gid) throw new Error('That download isn’t running');
    await this.requireAria2().pause(d.gid);
    await this.save({ ...d, phase: 'paused', down: 0, up: 0 });
  }

  async resume(id: string) {
    const d = await this.get(id);
    if (!d) throw new Error('Download not found');
    if (d.phase === 'error' || !d.gid) return this.submit({ ...d, error: null });
    await this.requireAria2().unpause(d.gid);
    await this.save({ ...d, phase: 'downloading' });
  }

  async remove(id: string, deleteFiles: boolean) {
    const d = await this.get(id);
    if (!d) return;
    if (d.gid && this.aria2?.running) await this.aria2.remove(d.gid);
    await this.api.storage.delete(KEY + id);
    await fs.rm(this.torrentPath(id), { force: true }).catch(() => {});
    if (deleteFiles) {
      const root = downloadRoot(this.api, this.settings());
      // Only ever delete inside the download folder.
      if (path.resolve(d.dir).startsWith(root + path.sep)) await fs.rm(d.dir, { recursive: true, force: true });
    }
  }

  /** Matches the finished files to the title's episodes and queues encodes. */
  async import(id: string, titleId?: string | null, season?: number | null): Promise<{ queued: number; unmatched: string[] }> {
    const d = await this.get(id);
    if (!d) throw new Error('Download not found');
    const target = titleId || d.titleId;
    if (!target) throw new Error('Choose a title to import into');
    try {
      const r = await this.api.library.importFolder(target, d.dir, { season: season ?? d.season ?? undefined });
      const message = r.queued.length
        ? `Queued ${r.queued.length} for encoding${r.unmatched.length ? `; ${r.unmatched.length} not matched` : ''}`
        : `No files matched an episode${r.unmatched.length ? ` (${r.unmatched.slice(0, 3).join(', ')})` : ''}`;
      await this.save({ ...d, titleId: target, importState: r.queued.length ? 'done' : 'failed', importMessage: message });
      return { queued: r.queued.length, unmatched: r.unmatched };
    } catch (e) {
      await this.save({ ...d, titleId: target, importState: 'failed', importMessage: (e as Error).message });
      throw e;
    }
  }

  /** Copies aria2's progress into the records. Called every two seconds. */
  async poll(): Promise<void> {
    if (this.polling || !this.aria2?.running) return;
    this.polling = true;
    try {
      for (const d of await this.list()) {
        if (!d.gid || !(ACTIVE.includes(d.phase) || d.phase === 'paused')) continue;
        let st;
        try {
          st = await this.aria2.tellStatus(d.gid);
        } catch (e) {
          // aria2 forgot it (restarted): hand it over again.
          if (/not found/i.test((e as Error).message)) await this.submit(d, d.phase === 'paused').catch(() => {});
          continue;
        }
        let next: Download = { ...d };
        if (st.followedBy.length) {
          // The magnet's metadata is in; the real download continues under a new GID.
          next = { ...next, gid: st.followedBy[0], phase: 'downloading' };
          await this.save(next);
          continue;
        }
        const isMetadata = d.source === 'magnet' && st.files.some((f) => f.path.includes('[METADATA]'));
        next.total = st.totalLength || d.total;
        next.done = st.completedLength;
        next.down = st.downloadSpeed;
        next.up = st.uploadSpeed;
        next.peers = st.connections;
        next.seeders = st.numSeeders;
        if (st.name && !st.name.startsWith('[METADATA]')) next.name = st.name;
        if (st.infoHash && !next.infoHash) next.infoHash = st.infoHash;
        const finished = next.total > 0 && next.done >= next.total && !isMetadata;

        if (st.status === 'error') {
          next = { ...next, phase: 'error', error: st.errorMessage || `aria2 error ${st.errorCode}`, down: 0, up: 0 };
        } else if (st.status === 'removed') {
          next = { ...next, phase: 'error', error: 'Removed from aria2', gid: null, down: 0, up: 0 };
        } else if (st.status === 'paused') {
          next.phase = 'paused';
        } else if (st.status === 'complete' || (finished && st.status === 'active')) {
          next.phase = st.status === 'complete' ? 'complete' : 'seeding';
          next.completedAt ??= new Date().toISOString();
          if (st.status === 'complete') {
            next.down = 0;
            next.up = 0;
            await this.aria2.remove(d.gid).catch(() => {});
            next.gid = null;
          }
        } else {
          next.phase = isMetadata ? 'metadata' : st.status === 'waiting' ? 'starting' : 'downloading';
        }
        await this.save(next);

        if (finished && !d.completedAt) {
          this.api.log(`Finished ${next.name}`);
          if (next.titleId && next.importState === 'waiting' && this.settings().autoImport !== false) {
            await this.import(next.id).catch((e) => this.api.log(`Import of ${next.name} failed:`, (e as Error).message));
          }
        }
      }
    } finally {
      this.polling = false;
    }
  }
}
