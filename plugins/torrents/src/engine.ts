/**
 * The download manager. Each download is a record in the plugin's storage (`dl:<id>`);
 * aria2 does the BitTorrent work. A poll every two seconds copies aria2's progress into the
 * records, follows magnet metadata into the real download, and imports finished downloads
 * into the chosen title. On start, unfinished downloads are handed to aria2 again and pick
 * up from the partial files on disk.
 */
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { Aria2, aria2Version } from './aria2';
import type { PluginApi } from './serikamoe';
import { readTorrent } from './torrent-file';
import { magnetWithTrackers, parseMagnet, parseTrackerList } from './trackers';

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
  /** Set for downloads a feed subscription started: the episode it's for. */
  subscriptionId?: string | null;
  episodeNumber?: number | null;
  label?: string | null;
  createdAt: string;
  completedAt: string | null;
}

export interface Settings {
  downloadFolder: string;
  trackers: string;
  allowedHosts: string;
  autoImport: boolean;
  maxActive: number | '';
  maxDownloadKiB: number | '';
  maxUploadKiB: number | '';
  seedMinutes: number | '';
  listenPort: number | '';
  aria2Path: string;
}

const KEY = 'dl:';
/** SHA-256 of 1.0.0's default tracker list, so it's recognised (and not used) if it was saved unchanged. */
const OLD_DEFAULT_TRACKERS_SHA256 = 'dbf31655e93541414f7bce2b534694df06de15d3e327288d0d6675f4a428c777';
const MAX_TORRENT_BYTES = 10 * 1024 * 1024;
const ACTIVE: Phase[] = ['starting', 'metadata', 'downloading', 'seeding'];
const VIDEO = /\.(mkv|mp4|m4v|avi|webm|mov|ts|m2ts|wmv|flv)$/i;

/** Video files in a download, biggest first (the episode, not a sample or extra). */
export async function videoFiles(dir: string): Promise<string[]> {
  const out: Array<{ file: string; size: number }> = [];
  const walk = async (d: string, depth: number) => {
    const items = await fs.readdir(d, { withFileTypes: true }).catch(() => []);
    for (const it of items) {
      const full = path.join(d, it.name);
      if (it.isDirectory() && depth < 4) await walk(full, depth + 1);
      else if (it.isFile() && VIDEO.test(it.name) && !/\bsample\b/i.test(it.name)) out.push({ file: full, size: (await fs.stat(full)).size });
    }
  };
  await walk(dir, 0);
  return out.sort((a, b) => b.size - a.size).map((f) => f.file);
}

const n = (v: number | '' | undefined, fallback: number) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);

/** What the admin pages say when aria2c can't be started. */
export const ARIA2_MISSING = (error: string) =>
  `aria2 isn’t installed on this server (${error}). Install it and restart the plugin: on Debian or Ubuntu run “sudo apt install aria2”; in Docker add “RUN apt-get update && apt-get install -y aria2” to an image based on SerikaMoe’s; on macOS “brew install aria2”. Or set the aria2c program in the plugin’s settings.`;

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

  /**
   * The user's own trackers from the settings. None are built in; 1.0.0 shipped a default
   * list of public trackers, which is ignored if it was saved unchanged.
   */
  async trackers(): Promise<string[]> {
    const list = parseTrackerList(this.settings().trackers);
    return createHash('sha256').update(list.join('\n')).digest('hex') === OLD_DEFAULT_TRACKERS_SHA256 ? [] : list;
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
  async add(input: {
    magnet?: string;
    torrentBase64?: string;
    torrentUrl?: string;
    titleId?: string | null;
    season?: number | null;
    episodeNumber?: number | null;
    subscriptionId?: string | null;
    label?: string | null;
  }): Promise<Download> {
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
      subscriptionId: input.subscriptionId ?? null,
      episodeNumber: input.episodeNumber ?? null,
      label: input.label ?? null,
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
    if (d.episodeNumber != null && !titleId) return this.importEpisode(d, target);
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

  /**
   * A subscription download is for one episode: its biggest video file goes to that episode.
   * When the episode isn't in the title yet (a new weekly one), it waits and is tried again.
   */
  private async importEpisode(d: Download, titleId: string): Promise<{ queued: number; unmatched: string[] }> {
    const season = d.season ?? 1;
    const label = d.label || `S${String(season).padStart(2, '0')}E${String(d.episodeNumber).padStart(2, '0')}`;
    const ep = (await this.api.library.getEpisodes(titleId)).find((e) => e.season === season && e.number === d.episodeNumber);
    if (!ep) {
      await this.save({ ...d, importState: 'waiting', importMessage: `Waiting for ${label} to be added to the title` });
      return { queued: 0, unmatched: [] };
    }
    const [file] = await videoFiles(d.dir);
    if (!file) {
      await this.save({ ...d, importState: 'failed', importMessage: 'No video file in the download' });
      return { queued: 0, unmatched: [] };
    }
    try {
      await this.api.library.queueEncode(ep.id, file);
      await this.save({ ...d, importState: 'done', importMessage: `Queued ${label} for encoding` });
      return { queued: 1, unmatched: [] };
    } catch (e) {
      await this.save({ ...d, importState: 'failed', importMessage: (e as Error).message });
      throw e;
    }
  }

  /** Tries again for finished subscription downloads whose episode didn't exist yet. */
  async retryWaitingImports(): Promise<void> {
    if (this.settings().autoImport === false) return;
    for (const d of await this.list()) {
      if (d.episodeNumber == null || !d.titleId || d.importState !== 'waiting' || !d.completedAt) continue;
      await this.importEpisode(d, d.titleId).catch(() => {});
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
