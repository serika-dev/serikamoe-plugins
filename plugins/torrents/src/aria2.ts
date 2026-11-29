/**
 * aria2 daemon manager + JSON-RPC client, ported from serika.moe's torrent engine
 * (SerikaStreaming src/modules/torrents/aria2.ts). Differences: the program path, download
 * folder, listen port and trackers come from the plugin's settings (trackers are passed per
 * download), and it doesn't pretend to be another BitTorrent client.
 *
 * One aria2c child process is spawned lazily and stopped when the plugin is disabled.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import path from 'node:path';

/** A single file inside an aria2 download. Paths are absolute on disk. */
export interface Aria2File {
  index: number;
  path: string;
  length: number;
  completedLength: number;
  selected: boolean;
}

/** Normalised status for one download (GID). */
export interface Aria2Status {
  gid: string;
  status: 'active' | 'waiting' | 'paused' | 'error' | 'complete' | 'removed';
  totalLength: number;
  completedLength: number;
  downloadSpeed: number;
  uploadSpeed: number;
  connections: number;
  numSeeders: number;
  infoHash: string | null;
  dir: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  /** GIDs this download spawned (magnet metadata → content download). */
  followedBy: string[];
  /** The torrent's name, once known. */
  name: string | null;
  seeder: boolean;
  files: Aria2File[];
}

export interface Aria2Options {
  binary: string;
  dir: string;
  listenPort: number;
}

interface RpcResponse<T> {
  id: string;
  result?: T;
  error?: { code: number; message: string };
}

const RPC_HOST = '127.0.0.1';

async function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, RPC_HOST, () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Runs `<binary> --version`; resolves the version line, or rejects with a readable message. */
export function aria2Version(binary: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let out = '';
    let child: ChildProcess;
    try {
      child = spawn(binary, ['--version'], { stdio: ['ignore', 'pipe', 'ignore'] });
    } catch (e) {
      reject(e);
      return;
    }
    const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
    child.stdout?.on('data', (d) => (out += String(d)));
    child.on('error', (e: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(new Error(e.code === 'ENOENT' ? `${binary} was not found` : e.message));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out.split('\n')[0]?.trim() || 'aria2');
      else reject(new Error(`${binary} --version exited with ${code}`));
    });
  });
}

export class Aria2 {
  private proc: ChildProcess | null = null;
  private startPromise: Promise<void> | null = null;
  private port = 0;
  private secret = '';
  private endpoint = '';
  private stopping = false;

  constructor(private opts: Aria2Options) {}

  /** Spawn aria2c (once) and wait until its RPC answers. */
  private async ensureStarted(): Promise<void> {
    if (this.proc && !this.proc.killed) return;
    if (this.startPromise) return this.startPromise;

    this.startPromise = (async () => {
      this.stopping = false;
      await fs.mkdir(this.opts.dir, { recursive: true });
      this.port = await findFreePort();
      this.secret = randomBytes(24).toString('hex');
      this.endpoint = `http://${RPC_HOST}:${this.port}/jsonrpc`;
      const listen = String(this.opts.listenPort || 51413);

      const args = [
        '--enable-rpc',
        '--rpc-listen-all=false',
        `--rpc-listen-port=${this.port}`,
        `--rpc-secret=${this.secret}`,
        `--dir=${this.opts.dir}`,
        '--file-allocation=none',
        // Reuse partial files already on disk, so a restart continues where it stopped.
        '--continue=true',
        '--allow-overwrite=true',
        '--auto-file-renaming=false',
        '--bt-remove-unselected-file=false',
        '--bt-max-peers=120',
        '--max-connection-per-server=16',
        '--enable-dht=true',
        '--enable-peer-exchange=true',
        '--bt-enable-lpd=true',
        '--dht-entry-point=dht.transmissionbt.com:6881',
        `--dht-listen-port=${listen}`,
        `--listen-port=${listen}`,
        '--bt-tracker-connect-timeout=10',
        '--bt-tracker-timeout=10',
        // The plugin keeps its own list of downloads and re-adds them on start, so aria2's
        // own session file would add everything twice.
      ];

      const proc = spawn(this.opts.binary, args, { stdio: ['ignore', 'ignore', 'pipe'] });
      this.proc = proc;
      let stderr = '';
      proc.stderr?.on('data', (d) => {
        stderr = (stderr + String(d)).slice(-4000);
      });
      proc.on('exit', (code) => {
        if (!this.stopping) console.error(`[torrents] aria2 exited (code ${code}) ${stderr.trim()}`);
        this.proc = null;
      });
      proc.on('error', (err) => {
        console.error('[torrents] failed to start aria2c:', err.message);
        this.proc = null;
      });

      const deadline = Date.now() + 10_000;
      let lastErr = '';
      while (Date.now() < deadline) {
        if (!this.proc) throw new Error(`aria2c did not start: is it installed? ${stderr.trim()}`);
        try {
          await this.call<{ version: string }>('aria2.getVersion');
          return;
        } catch (err) {
          lastErr = err instanceof Error ? err.message : String(err);
          await sleep(200);
        }
      }
      throw new Error(`aria2c RPC did not become ready: ${lastErr}`);
    })();

    try {
      await this.startPromise;
    } finally {
      this.startPromise = null;
    }
  }

  get running(): boolean {
    return Boolean(this.proc && !this.proc.killed);
  }

  /** Low-level JSON-RPC call. The secret token is prepended automatically. */
  async call<T>(method: string, params: unknown[] = []): Promise<T> {
    if (method !== 'aria2.getVersion') await this.ensureStarted();
    const res = await fetch(this.endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: randomBytes(6).toString('hex'), method, params: [`token:${this.secret}`, ...params] }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`aria2 RPC HTTP ${res.status}`);
    const json = (await res.json()) as RpcResponse<T>;
    if (json.error) throw new Error(`aria2 ${method}: ${json.error.message}`);
    return json.result as T;
  }

  async ready(): Promise<void> {
    await this.ensureStarted();
  }

  /** Add a torrent from its raw metainfo. Returns the download GID. */
  addTorrent(metainfo: Buffer, options: Record<string, string> = {}): Promise<string> {
    return this.call<string>('aria2.addTorrent', [metainfo.toString('base64'), [], options]);
  }

  /** Add a magnet URI. Returns the (metadata) GID; the content download is followedBy. */
  addUri(uri: string, options: Record<string, string> = {}): Promise<string> {
    return this.call<string>('aria2.addUri', [[uri], options]);
  }

  async pause(gid: string): Promise<void> {
    await this.call('aria2.forcePause', [gid]).catch(() => {});
  }

  async unpause(gid: string): Promise<void> {
    await this.call('aria2.unpause', [gid]).catch(() => {});
  }

  /** Stop and forget a download (does not delete files on disk). */
  async remove(gid: string): Promise<void> {
    await this.call('aria2.forceRemove', [gid]).catch(() => {});
    await this.call('aria2.removeDownloadResult', [gid]).catch(() => {});
  }

  async setGlobalOptions(options: Record<string, string>): Promise<void> {
    await this.call('aria2.changeGlobalOption', [options]);
  }

  async tellStatus(gid: string): Promise<Aria2Status> {
    return normalizeStatus(await this.call<RawStatus>('aria2.tellStatus', [gid, STATUS_KEYS]));
  }

  /** Stops the daemon (downloads stop; partial files stay for resuming). */
  async stop(): Promise<void> {
    this.stopping = true;
    if (!this.proc) return;
    await this.call('aria2.forceShutdown').catch(() => {});
    const p = this.proc;
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        p.kill('SIGKILL');
        resolve();
      }, 3000);
      p.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
    });
    this.proc = null;
  }
}

const STATUS_KEYS = [
  'gid', 'status', 'totalLength', 'completedLength', 'downloadSpeed', 'uploadSpeed', 'connections', 'numSeeders',
  'infoHash', 'dir', 'errorCode', 'errorMessage', 'followedBy', 'files', 'bittorrent', 'seeder',
];

interface RawFile {
  index: string;
  path: string;
  length: string;
  completedLength: string;
  selected: string;
}

interface RawStatus {
  gid: string;
  status: string;
  totalLength?: string;
  completedLength?: string;
  downloadSpeed?: string;
  uploadSpeed?: string;
  connections?: string;
  numSeeders?: string;
  infoHash?: string;
  dir?: string;
  errorCode?: string;
  errorMessage?: string;
  followedBy?: string[];
  files?: RawFile[];
  bittorrent?: { info?: { name?: string } };
  seeder?: string;
}

function num(v: string | undefined): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
}

export function normalizeStatus(raw: RawStatus): Aria2Status {
  return {
    gid: raw.gid,
    status: (raw.status as Aria2Status['status']) ?? 'error',
    totalLength: num(raw.totalLength),
    completedLength: num(raw.completedLength),
    downloadSpeed: num(raw.downloadSpeed),
    uploadSpeed: num(raw.uploadSpeed),
    connections: num(raw.connections),
    numSeeders: num(raw.numSeeders),
    infoHash: raw.infoHash ?? null,
    dir: raw.dir ?? null,
    errorCode: raw.errorCode ?? null,
    errorMessage: raw.errorMessage ?? null,
    followedBy: Array.isArray(raw.followedBy) ? raw.followedBy : [],
    name: raw.bittorrent?.info?.name ?? (raw.files?.[0]?.path ? path.basename(raw.files[0].path) : null),
    seeder: raw.seeder === 'true',
    files: (raw.files ?? []).map((f) => ({
      index: num(f.index),
      path: f.path,
      length: num(f.length),
      completedLength: num(f.completedLength),
      selected: f.selected === 'true',
    })),
  };
}
