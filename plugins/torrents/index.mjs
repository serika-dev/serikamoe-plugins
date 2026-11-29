// Private Tracker Downloads 1.1.2 for SerikaMoe. Built from https://github.com/serika-dev/serikamoe-plugins/tree/main/plugins/torrents/src

// plugins/torrents/src/engine.ts
import { createHash as createHash2, randomUUID } from "node:crypto";
import { promises as fs2 } from "node:fs";
import path2 from "node:path";

// plugins/torrents/src/aria2.ts
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import net from "node:net";
import path from "node:path";
var RPC_HOST = "127.0.0.1";
async function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, RPC_HOST, () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}
var sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function aria2Version(binary) {
  return new Promise((resolve, reject) => {
    let out = "";
    let child;
    try {
      child = spawn(binary, ["--version"], { stdio: ["ignore", "pipe", "ignore"] });
    } catch (e) {
      reject(e);
      return;
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), 1e4);
    child.stdout?.on("data", (d) => out += String(d));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(new Error(e.code === "ENOENT" ? `${binary} was not found` : e.message));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out.split("\n")[0]?.trim() || "aria2");
      else reject(new Error(`${binary} --version exited with ${code}`));
    });
  });
}
var Aria2 = class {
  constructor(opts) {
    this.opts = opts;
  }
  proc = null;
  startPromise = null;
  port = 0;
  secret = "";
  endpoint = "";
  stopping = false;
  /** Spawn aria2c (once) and wait until its RPC answers. */
  async ensureStarted() {
    if (this.proc && !this.proc.killed) return;
    if (this.startPromise) return this.startPromise;
    this.startPromise = (async () => {
      this.stopping = false;
      await fs.mkdir(this.opts.dir, { recursive: true });
      this.port = await findFreePort();
      this.secret = randomBytes(24).toString("hex");
      this.endpoint = `http://${RPC_HOST}:${this.port}/jsonrpc`;
      const listen = String(this.opts.listenPort || 51413);
      const args = [
        "--enable-rpc",
        "--rpc-listen-all=false",
        `--rpc-listen-port=${this.port}`,
        `--rpc-secret=${this.secret}`,
        `--dir=${this.opts.dir}`,
        "--file-allocation=none",
        // Reuse partial files already on disk, so a restart continues where it stopped.
        "--continue=true",
        "--allow-overwrite=true",
        "--auto-file-renaming=false",
        "--bt-remove-unselected-file=false",
        "--bt-max-peers=120",
        "--max-connection-per-server=16",
        "--enable-dht=true",
        "--enable-peer-exchange=true",
        "--bt-enable-lpd=true",
        "--dht-entry-point=dht.transmissionbt.com:6881",
        `--dht-listen-port=${listen}`,
        `--listen-port=${listen}`,
        "--bt-tracker-connect-timeout=10",
        "--bt-tracker-timeout=10"
        // The plugin keeps its own list of downloads and re-adds them on start, so aria2's
        // own session file would add everything twice.
      ];
      const proc = spawn(this.opts.binary, args, { stdio: ["ignore", "ignore", "pipe"] });
      this.proc = proc;
      let stderr = "";
      proc.stderr?.on("data", (d) => {
        stderr = (stderr + String(d)).slice(-4e3);
      });
      proc.on("exit", (code) => {
        if (!this.stopping) console.error(`[torrents] aria2 exited (code ${code}) ${stderr.trim()}`);
        this.proc = null;
      });
      proc.on("error", (err) => {
        console.error("[torrents] failed to start aria2c:", err.message);
        this.proc = null;
      });
      const deadline = Date.now() + 1e4;
      let lastErr = "";
      while (Date.now() < deadline) {
        if (!this.proc) throw new Error(`aria2c did not start: is it installed? ${stderr.trim()}`);
        try {
          await this.call("aria2.getVersion");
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
  get running() {
    return Boolean(this.proc && !this.proc.killed);
  }
  /** Low-level JSON-RPC call. The secret token is prepended automatically. */
  async call(method, params = []) {
    if (method !== "aria2.getVersion") await this.ensureStarted();
    const res = await fetch(this.endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: randomBytes(6).toString("hex"), method, params: [`token:${this.secret}`, ...params] }),
      signal: AbortSignal.timeout(15e3)
    });
    if (!res.ok) throw new Error(`aria2 RPC HTTP ${res.status}`);
    const json = await res.json();
    if (json.error) throw new Error(`aria2 ${method}: ${json.error.message}`);
    return json.result;
  }
  async ready() {
    await this.ensureStarted();
  }
  /** Add a torrent from its raw metainfo. Returns the download GID. */
  addTorrent(metainfo, options = {}) {
    return this.call("aria2.addTorrent", [metainfo.toString("base64"), [], options]);
  }
  /** Add a magnet URI. Returns the (metadata) GID; the content download is followedBy. */
  addUri(uri, options = {}) {
    return this.call("aria2.addUri", [[uri], options]);
  }
  async pause(gid) {
    await this.call("aria2.forcePause", [gid]).catch(() => {
    });
  }
  async unpause(gid) {
    await this.call("aria2.unpause", [gid]).catch(() => {
    });
  }
  /** Stop and forget a download (does not delete files on disk). */
  async remove(gid) {
    await this.call("aria2.forceRemove", [gid]).catch(() => {
    });
    await this.call("aria2.removeDownloadResult", [gid]).catch(() => {
    });
  }
  async setGlobalOptions(options) {
    await this.call("aria2.changeGlobalOption", [options]);
  }
  async tellStatus(gid) {
    return normalizeStatus(await this.call("aria2.tellStatus", [gid, STATUS_KEYS]));
  }
  /** Stops the daemon (downloads stop; partial files stay for resuming). */
  async stop() {
    this.stopping = true;
    if (!this.proc) return;
    await this.call("aria2.forceShutdown").catch(() => {
    });
    const p = this.proc;
    await new Promise((resolve) => {
      const t = setTimeout(() => {
        p.kill("SIGKILL");
        resolve();
      }, 3e3);
      p.once("exit", () => {
        clearTimeout(t);
        resolve();
      });
    });
    this.proc = null;
  }
};
var STATUS_KEYS = [
  "gid",
  "status",
  "totalLength",
  "completedLength",
  "downloadSpeed",
  "uploadSpeed",
  "connections",
  "numSeeders",
  "infoHash",
  "dir",
  "errorCode",
  "errorMessage",
  "followedBy",
  "files",
  "bittorrent",
  "seeder"
];
function num(v) {
  const n2 = Number(v ?? 0);
  return Number.isFinite(n2) ? n2 : 0;
}
function normalizeStatus(raw) {
  return {
    gid: raw.gid,
    status: raw.status ?? "error",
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
    seeder: raw.seeder === "true",
    files: (raw.files ?? []).map((f) => ({
      index: num(f.index),
      path: f.path,
      length: num(f.length),
      completedLength: num(f.completedLength),
      selected: f.selected === "true"
    }))
  };
}

// plugins/torrents/src/torrent-file.ts
import { createHash } from "node:crypto";
function decode(buf, pos, spans, depth = 0) {
  if (depth > 64) throw new Error("Torrent file is nested too deeply");
  const c = buf[pos];
  if (c === 105) {
    const end = buf.indexOf(101, pos);
    if (end < 0) throw new Error("Corrupt torrent file");
    return { value: Number(buf.toString("ascii", pos + 1, end)), end: end + 1 };
  }
  if (c === 108) {
    const list = [];
    let p = pos + 1;
    while (buf[p] !== 101) {
      if (p >= buf.length) throw new Error("Corrupt torrent file");
      const d = decode(buf, p, void 0, depth + 1);
      list.push(d.value);
      p = d.end;
    }
    return { value: list, end: p + 1 };
  }
  if (c === 100) {
    const dict = {};
    let p = pos + 1;
    while (buf[p] !== 101) {
      if (p >= buf.length) throw new Error("Corrupt torrent file");
      const k = decode(buf, p, void 0, depth + 1);
      if (!Buffer.isBuffer(k.value)) throw new Error("Corrupt torrent file");
      const key = k.value.toString("utf8");
      const v = decode(buf, k.end, void 0, depth + 1);
      if (depth === 0 && spans) spans.set(key, [k.end, v.end]);
      dict[key] = v.value;
      p = v.end;
    }
    return { value: dict, end: p + 1 };
  }
  if (c >= 48 && c <= 57) {
    const colon = buf.indexOf(58, pos);
    if (colon < 0) throw new Error("Corrupt torrent file");
    const len = Number(buf.toString("ascii", pos, colon));
    const start = colon + 1;
    if (!Number.isFinite(len) || start + len > buf.length) throw new Error("Corrupt torrent file");
    return { value: buf.subarray(start, start + len), end: start + len };
  }
  throw new Error("This isn\u2019t a .torrent file");
}
function readTorrent(buf) {
  const spans = /* @__PURE__ */ new Map();
  const root = decode(buf, 0, spans).value;
  if (!root || typeof root !== "object" || Array.isArray(root) || Buffer.isBuffer(root)) throw new Error("This isn\u2019t a .torrent file");
  const info = root.info;
  const span = spans.get("info");
  if (!info || !span) throw new Error("The torrent file has no info section");
  const name = Buffer.isBuffer(info.name) ? info.name.toString("utf8") : "Unnamed torrent";
  const files = Array.isArray(info.files) ? info.files : null;
  const totalBytes = files ? files.reduce((s, f) => s + (typeof f.length === "number" ? f.length : 0), 0) : typeof info.length === "number" ? info.length : 0;
  const r = root;
  const trackers = [];
  if (Buffer.isBuffer(r.announce)) trackers.push(r.announce.toString("utf8"));
  if (Array.isArray(r["announce-list"])) {
    for (const tier of r["announce-list"]) if (Array.isArray(tier)) {
      for (const t of tier) if (Buffer.isBuffer(t)) trackers.push(t.toString("utf8"));
    }
  }
  return {
    name,
    infoHash: createHash("sha1").update(buf.subarray(span[0], span[1])).digest("hex"),
    totalBytes,
    files: files ? files.length : 1,
    trackers: [...new Set(trackers)]
  };
}

// plugins/torrents/src/trackers.ts
var TRACKER = /^(udp|https?|wss?):\/\/[^\s/?#]+(:\d+)?(\/[^\s]*)?$/i;
function parseTrackerList(text) {
  if (!text) return [];
  const out = [];
  for (const raw of text.split(/[\s,]+/)) {
    const t = raw.trim();
    if (!t || t.startsWith("#")) continue;
    if (TRACKER.test(t) && !out.includes(t)) out.push(t);
  }
  return out;
}
function parseMagnet(uri) {
  const text = uri.trim();
  if (!/^magnet:\?/i.test(text)) throw new Error("That isn\u2019t a magnet link");
  const params = new URLSearchParams(text.slice(text.indexOf("?") + 1));
  const xt = params.getAll("xt").find((v) => /^urn:btih:/i.test(v));
  if (!xt) throw new Error("The magnet link has no BitTorrent info hash (xt=urn:btih:\u2026)");
  let hash = xt.slice(9);
  if (/^[a-z2-7]{32}$/i.test(hash)) hash = base32ToHex(hash);
  if (!/^[0-9a-f]{40}$/i.test(hash)) throw new Error("The magnet link\u2019s info hash is malformed");
  return { infoHash: hash.toLowerCase(), name: params.get("dn"), trackers: params.getAll("tr").filter((t) => TRACKER.test(t)) };
}
function base32ToHex(s) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const c of s.toUpperCase()) bits += alphabet.indexOf(c).toString(2).padStart(5, "0");
  let hex = "";
  for (let i = 0; i + 4 <= bits.length; i += 4) hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
  return hex;
}
function magnetWithTrackers(uri, trackers) {
  const have = new Set(parseMagnet(uri).trackers);
  const extra = trackers.filter((t) => !have.has(t)).map((t) => `tr=${encodeURIComponent(t)}`);
  return extra.length ? `${uri.trim()}&${extra.join("&")}` : uri.trim();
}

// plugins/torrents/src/engine.ts
var KEY = "dl:";
var OLD_DEFAULT_TRACKERS_SHA256 = "dbf31655e93541414f7bce2b534694df06de15d3e327288d0d6675f4a428c777";
var MAX_TORRENT_BYTES = 10 * 1024 * 1024;
var ACTIVE = ["starting", "metadata", "downloading", "seeding"];
var VIDEO = /\.(mkv|mp4|m4v|avi|webm|mov|ts|m2ts|wmv|flv)$/i;
async function videoFiles(dir) {
  const out = [];
  const walk = async (d, depth) => {
    const items = await fs2.readdir(d, { withFileTypes: true }).catch(() => []);
    for (const it of items) {
      const full = path2.join(d, it.name);
      if (it.isDirectory() && depth < 4) await walk(full, depth + 1);
      else if (it.isFile() && VIDEO.test(it.name) && !/\bsample\b/i.test(it.name)) out.push({ file: full, size: (await fs2.stat(full)).size });
    }
  };
  await walk(dir, 0);
  return out.sort((a, b) => b.size - a.size).map((f) => f.file);
}
var n = (v, fallback) => typeof v === "number" && Number.isFinite(v) ? v : fallback;
var ARIA2_MISSING = (error) => `aria2 isn\u2019t installed on this server (${error}). Install it and restart the plugin: on Debian or Ubuntu run \u201Csudo apt install aria2\u201D; in Docker add \u201CRUN apt-get update && apt-get install -y aria2\u201D to an image based on SerikaMoe\u2019s; on macOS \u201Cbrew install aria2\u201D. Or set the aria2c program in the plugin\u2019s settings.`;
function downloadRoot(api, s) {
  const folder = (s.downloadFolder || "Downloads").trim();
  return path2.resolve(path2.isAbsolute(folder) ? folder : path2.join(api.paths.media, folder));
}
var Engine = class {
  constructor(api) {
    this.api = api;
  }
  aria2 = null;
  aria2Info = { ok: false, error: "Not checked yet" };
  polling = false;
  settings() {
    return this.api.settings.get();
  }
  /** Checks aria2c, then re-adds downloads that were running when SerikaMoe stopped. */
  async start() {
    const s = this.settings();
    try {
      this.aria2Info = { ok: true, version: await aria2Version(s.aria2Path || "aria2c") };
    } catch (e) {
      this.aria2Info = { ok: false, error: e.message };
      this.api.log("aria2 is not available:", this.aria2Info.error);
      return;
    }
    this.aria2 = new Aria2({ binary: s.aria2Path || "aria2c", dir: downloadRoot(this.api, s), listenPort: n(s.listenPort, 51413) });
    const pending = (await this.list()).filter((d) => ACTIVE.includes(d.phase) || d.phase === "paused");
    if (!pending.length) return;
    await this.applyLimits();
    for (const d of pending) {
      try {
        await this.submit(d, d.phase === "paused");
      } catch (e) {
        await this.save({ ...d, phase: "error", error: e.message, gid: null });
      }
    }
  }
  async stop() {
    await this.aria2?.stop();
  }
  async list() {
    return (await this.api.storage.list(KEY)).map((r) => r.value).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  get(id) {
    return this.api.storage.get(KEY + id);
  }
  save(d) {
    return this.api.storage.set(KEY + d.id, d);
  }
  requireAria2() {
    if (!this.aria2 || !this.aria2Info.ok) throw new Error("aria2 isn\u2019t installed on this server, so torrents can\u2019t be downloaded yet. See the note at the top of this page.");
    return this.aria2;
  }
  /**
   * The user's own trackers from the settings. None are built in; 1.0.0 shipped a default
   * list of public trackers, which is ignored if it was saved unchanged.
   */
  async trackers() {
    const list = parseTrackerList(this.settings().trackers);
    return createHash2("sha256").update(list.join("\n")).digest("hex") === OLD_DEFAULT_TRACKERS_SHA256 ? [] : list;
  }
  async applyLimits() {
    if (!this.aria2?.running) return;
    const s = this.settings();
    const kib = (v) => n(v, 0) > 0 ? `${Math.round(n(v, 0))}K` : "0";
    await this.aria2.setGlobalOptions({
      "max-concurrent-downloads": String(Math.max(1, Math.min(20, n(s.maxActive, 3)))),
      "max-overall-download-limit": kib(s.maxDownloadKiB),
      "max-overall-upload-limit": kib(s.maxUploadKiB)
    }).catch((e) => this.api.log("Couldn\u2019t apply limits:", e.message));
  }
  /** Hands a download to aria2 (new, or again after a restart). */
  async submit(d, paused = false) {
    const aria2 = this.requireAria2();
    await fs2.mkdir(d.dir, { recursive: true });
    const trackers = await this.trackers();
    const options = {
      dir: d.dir,
      "seed-time": String(Math.max(0, n(this.settings().seedMinutes, 0))),
      ...trackers.length ? { "bt-tracker": trackers.join(",") } : {},
      ...paused ? { pause: "true" } : {}
    };
    let gid;
    if (d.source === "torrent") {
      const buf = await fs2.readFile(this.torrentPath(d.id));
      gid = await aria2.addTorrent(buf, options);
    } else {
      gid = await aria2.addUri(magnetWithTrackers(d.magnet, trackers), options);
    }
    await this.applyLimits();
    await this.save({ ...d, gid, phase: paused ? "paused" : d.source === "magnet" && !d.total ? "metadata" : "starting", error: null });
  }
  torrentPath(id) {
    return path2.join(this.api.paths.plugin, "torrents", `${id}.torrent`);
  }
  /** Adds a download from a magnet link, a .torrent file (base64) or a .torrent URL. */
  async add(input) {
    this.requireAria2();
    const id = randomUUID();
    const s = this.settings();
    const base = {
      id,
      gid: null,
      phase: "starting",
      dir: path2.join(downloadRoot(this.api, s), id.slice(0, 8)),
      total: 0,
      done: 0,
      down: 0,
      up: 0,
      peers: 0,
      seeders: 0,
      error: null,
      titleId: input.titleId || null,
      season: input.season ?? null,
      importState: input.titleId ? "waiting" : "none",
      importMessage: null,
      subscriptionId: input.subscriptionId ?? null,
      episodeNumber: input.episodeNumber ?? null,
      label: input.label ?? null,
      createdAt: (/* @__PURE__ */ new Date()).toISOString(),
      completedAt: null
    };
    let torrent = null;
    if (input.torrentBase64) torrent = Buffer.from(input.torrentBase64, "base64");
    else if (input.torrentUrl) torrent = await this.download(input.torrentUrl);
    let d;
    if (torrent) {
      if (torrent.length > MAX_TORRENT_BYTES) throw new Error("That .torrent file is too large");
      const info = readTorrent(torrent);
      await this.assertNotDuplicate(info.infoHash);
      await fs2.mkdir(path2.dirname(this.torrentPath(id)), { recursive: true });
      await fs2.writeFile(this.torrentPath(id), torrent);
      d = { ...base, name: info.name, source: "torrent", magnet: null, infoHash: info.infoHash, total: info.totalBytes };
    } else if (input.magnet?.trim()) {
      const m = parseMagnet(input.magnet);
      await this.assertNotDuplicate(m.infoHash);
      d = { ...base, name: m.name || `Magnet ${m.infoHash.slice(0, 8)}`, source: "magnet", magnet: input.magnet.trim(), infoHash: m.infoHash };
    } else {
      throw new Error("Paste a magnet link, or choose a .torrent file or URL");
    }
    await this.save(d);
    try {
      await this.submit(d);
    } catch (e) {
      await this.save({ ...d, phase: "error", error: e.message });
      throw e;
    }
    this.api.log(`Added ${d.name}`);
    return await this.get(id);
  }
  async assertNotDuplicate(infoHash) {
    const dup = (await this.list()).find((d) => d.infoHash === infoHash && d.phase !== "error");
    if (dup) throw new Error(`That torrent is already in the list (${dup.name})`);
  }
  async download(url) {
    const u = new URL(url);
    if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("Torrent URLs must be http(s)");
    const res = await fetch(u, { signal: AbortSignal.timeout(3e4), headers: { "User-Agent": "SerikaMoe-Torrents" } });
    if (!res.ok) throw new Error(`Downloading the .torrent failed (${res.status})`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_TORRENT_BYTES) throw new Error("That .torrent file is too large");
    return buf;
  }
  async pause(id) {
    const d = await this.get(id);
    if (!d?.gid) throw new Error("That download isn\u2019t running");
    await this.requireAria2().pause(d.gid);
    await this.save({ ...d, phase: "paused", down: 0, up: 0 });
  }
  async resume(id) {
    const d = await this.get(id);
    if (!d) throw new Error("Download not found");
    if (d.phase === "error" || !d.gid) return this.submit({ ...d, error: null });
    await this.requireAria2().unpause(d.gid);
    await this.save({ ...d, phase: "downloading" });
  }
  async remove(id, deleteFiles) {
    const d = await this.get(id);
    if (!d) return;
    if (d.gid && this.aria2?.running) await this.aria2.remove(d.gid);
    await this.api.storage.delete(KEY + id);
    await fs2.rm(this.torrentPath(id), { force: true }).catch(() => {
    });
    if (deleteFiles) {
      const root = downloadRoot(this.api, this.settings());
      if (path2.resolve(d.dir).startsWith(root + path2.sep)) await fs2.rm(d.dir, { recursive: true, force: true });
    }
  }
  /** Matches the finished files to the title's episodes and queues encodes. */
  async import(id, titleId, season) {
    const d = await this.get(id);
    if (!d) throw new Error("Download not found");
    const target = titleId || d.titleId;
    if (!target) throw new Error("Choose a title to import into");
    if (d.episodeNumber != null && !titleId) return this.importEpisode(d, target);
    try {
      const r = await this.api.library.importFolder(target, d.dir, { season: season ?? d.season ?? void 0 });
      const message = r.queued.length ? `Queued ${r.queued.length} for encoding${r.unmatched.length ? `; ${r.unmatched.length} not matched` : ""}` : `No files matched an episode${r.unmatched.length ? ` (${r.unmatched.slice(0, 3).join(", ")})` : ""}`;
      await this.save({ ...d, titleId: target, importState: r.queued.length ? "done" : "failed", importMessage: message });
      return { queued: r.queued.length, unmatched: r.unmatched };
    } catch (e) {
      await this.save({ ...d, titleId: target, importState: "failed", importMessage: e.message });
      throw e;
    }
  }
  /**
   * A subscription download is for one episode: its biggest video file goes to that episode.
   * When the episode isn't in the title yet (a new weekly one), it waits and is tried again.
   */
  async importEpisode(d, titleId) {
    const season = d.season ?? 1;
    const label = d.label || `S${String(season).padStart(2, "0")}E${String(d.episodeNumber).padStart(2, "0")}`;
    const ep = (await this.api.library.getEpisodes(titleId)).find((e) => e.season === season && e.number === d.episodeNumber);
    if (!ep) {
      await this.save({ ...d, importState: "waiting", importMessage: `Waiting for ${label} to be added to the title` });
      return { queued: 0, unmatched: [] };
    }
    const [file] = await videoFiles(d.dir);
    if (!file) {
      await this.save({ ...d, importState: "failed", importMessage: "No video file in the download" });
      return { queued: 0, unmatched: [] };
    }
    try {
      await this.api.library.queueEncode(ep.id, file);
      await this.save({ ...d, importState: "done", importMessage: `Queued ${label} for encoding` });
      return { queued: 1, unmatched: [] };
    } catch (e) {
      await this.save({ ...d, importState: "failed", importMessage: e.message });
      throw e;
    }
  }
  /** Tries again for finished subscription downloads whose episode didn't exist yet. */
  async retryWaitingImports() {
    if (this.settings().autoImport === false) return;
    for (const d of await this.list()) {
      if (d.episodeNumber == null || !d.titleId || d.importState !== "waiting" || !d.completedAt) continue;
      await this.importEpisode(d, d.titleId).catch(() => {
      });
    }
  }
  /** Copies aria2's progress into the records. Called every two seconds. */
  async poll() {
    if (this.polling || !this.aria2?.running) return;
    this.polling = true;
    try {
      for (const d of await this.list()) {
        if (!d.gid || !(ACTIVE.includes(d.phase) || d.phase === "paused")) continue;
        let st;
        try {
          st = await this.aria2.tellStatus(d.gid);
        } catch (e) {
          if (/not found/i.test(e.message)) await this.submit(d, d.phase === "paused").catch(() => {
          });
          continue;
        }
        let next = { ...d };
        if (st.followedBy.length) {
          next = { ...next, gid: st.followedBy[0], phase: "downloading" };
          await this.save(next);
          continue;
        }
        const isMetadata = d.source === "magnet" && st.files.some((f) => f.path.includes("[METADATA]"));
        next.total = st.totalLength || d.total;
        next.done = st.completedLength;
        next.down = st.downloadSpeed;
        next.up = st.uploadSpeed;
        next.peers = st.connections;
        next.seeders = st.numSeeders;
        if (st.name && !st.name.startsWith("[METADATA]")) next.name = st.name;
        if (st.infoHash && !next.infoHash) next.infoHash = st.infoHash;
        const finished = next.total > 0 && next.done >= next.total && !isMetadata;
        if (st.status === "error") {
          next = { ...next, phase: "error", error: st.errorMessage || `aria2 error ${st.errorCode}`, down: 0, up: 0 };
        } else if (st.status === "removed") {
          next = { ...next, phase: "error", error: "Removed from aria2", gid: null, down: 0, up: 0 };
        } else if (st.status === "paused") {
          next.phase = "paused";
        } else if (st.status === "complete" || finished && st.status === "active") {
          next.phase = st.status === "complete" ? "complete" : "seeding";
          next.completedAt ??= (/* @__PURE__ */ new Date()).toISOString();
          if (st.status === "complete") {
            next.down = 0;
            next.up = 0;
            await this.aria2.remove(d.gid).catch(() => {
            });
            next.gid = null;
          }
        } else {
          next.phase = isMetadata ? "metadata" : st.status === "waiting" ? "starting" : "downloading";
        }
        await this.save(next);
        if (finished && !d.completedAt) {
          this.api.log(`Finished ${next.name}`);
          if (next.titleId && next.importState === "waiting" && this.settings().autoImport !== false) {
            await this.import(next.id).catch((e) => this.api.log(`Import of ${next.name} failed:`, e.message));
          }
        }
      }
    } finally {
      this.polling = false;
    }
  }
};

// plugins/torrents/src/net.ts
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
var MAX_REDIRECTS = 3;
function hostOf(url) {
  const u = new URL(url);
  return u.host.toLowerCase();
}
function parseHosts(text) {
  const out = [];
  const words2 = (text ?? "").split("\n").map((line) => line.replace(/#.*/, "")).join(" ").split(/[\s,]+/);
  for (const raw of words2) {
    const t = raw.trim();
    if (!t) continue;
    try {
      const h = hostOf(/^[a-z]+:\/\//i.test(t) ? t : `http://${t}`);
      if (!out.includes(h)) out.push(h);
    } catch {
    }
  }
  return out;
}
function hostAllowed(host, allowed) {
  const bare = host.replace(/:\d+$/, "");
  return allowed.some((a) => a === host || !a.includes(":") && a === bare);
}
function isMetadataAddress(ip) {
  const v4 = ip.replace(/^::ffff:/i, "");
  return /^169\.254\./.test(v4) || /^fe80:/i.test(ip) || v4 === "100.100.100.200" || /^fd00:ec2::254$/i.test(ip);
}
async function assertSafe(url, allowed) {
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("Only http:// and https:// addresses can be used");
  if (url.username || url.password) throw new Error("Put the passkey in the subscription, not in the address");
  if (!hostAllowed(url.host.toLowerCase(), allowed)) {
    throw new Error(`${url.host} isn\u2019t one of your trackers. Add it under Allowed hosts in the plugin\u2019s settings if it\u2019s yours.`);
  }
  const name = url.hostname.replace(/^\[|\]$/g, "");
  if (/^metadata(\.google\.internal)?$/i.test(name)) throw new Error("That address is refused");
  const ips = isIP(name) ? [name] : (await lookup(name, { all: true })).map((r) => r.address);
  if (ips.some(isMetadataAddress)) throw new Error("That address is refused");
}
async function safeGet(url, opts) {
  let current = new URL(url);
  const signal = AbortSignal.timeout(opts.timeoutMs ?? 2e4);
  for (let hop = 0; ; hop++) {
    await assertSafe(current, opts.allowed);
    const res = await fetch(current, {
      redirect: "manual",
      signal,
      headers: { "User-Agent": "SerikaMoe-Torrents", ...opts.accept ? { Accept: opts.accept } : {} }
    });
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      if (hop >= MAX_REDIRECTS) throw new Error("Too many redirects");
      const next = res.headers.get("location");
      if (/^magnet:\?/i.test(next)) return { body: Buffer.from(next), contentType: "x-magnet" };
      current = new URL(next, current);
      continue;
    }
    if (!res.ok) throw new Error(`${current.host} answered ${res.status}${res.status === 401 || res.status === 403 ? " (check the passkey or API key)" : ""}`);
    const declared = Number(res.headers.get("content-length") || 0);
    if (declared > opts.maxBytes) throw new Error("The response is too large");
    const chunks = [];
    let size = 0;
    if (res.body) {
      for await (const chunk of res.body) {
        size += chunk.byteLength;
        if (size > opts.maxBytes) throw new Error("The response is too large");
        chunks.push(Buffer.from(chunk));
      }
    }
    return { body: Buffer.concat(chunks), contentType: res.headers.get("content-type") ?? "" };
  }
}
function withKey(url, key, param) {
  const k = key?.trim();
  if (!k) return url.replace(/\{passkey\}/g, "");
  if (url.includes("{passkey}")) return url.replace(/\{passkey\}/g, encodeURIComponent(k));
  const u = new URL(url);
  u.searchParams.set(param || "apikey", k);
  return u.toString();
}

// plugins/torrents/src/subscriptions.ts
import { randomUUID as randomUUID2 } from "node:crypto";

// plugins/torrents/src/feed.ts
var ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
function decodeXml(s) {
  return s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, c) => c).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, e) => {
    if (e[0] === "#") {
      const code = e[1] === "x" || e[1] === "X" ? Number.parseInt(e.slice(2), 16) : Number.parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 1114112 ? String.fromCodePoint(code) : all;
    }
    return ENTITIES[e.toLowerCase()] ?? all;
  }).trim();
}
function tag(block, name) {
  const m = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i"));
  return m ? decodeXml(m[1]) : null;
}
function attrs(el) {
  const out = {};
  for (const m of el.matchAll(/([\w:-]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) out[m[1].toLowerCase()] = decodeXml(m[3] ?? m[4] ?? "");
  return out;
}
function elements(block, name) {
  return [...block.matchAll(new RegExp(`<${name}\\b([^>]*?)/?>`, "gi"))].map((m) => attrs(m[1]));
}
var isMagnet = (s) => !!s && /^magnet:\?/i.test(s.trim());
var isHttp = (s) => !!s && /^https?:\/\//i.test(s.trim());
function hashFromMagnet(m) {
  const h = m.match(/xt=urn:btih:([0-9a-f]{40})/i);
  return h ? h[1].toLowerCase() : null;
}
function date(s) {
  if (!s) return null;
  const t = Date.parse(s);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}
function parseFeed(xml) {
  const isAtom = /<feed[\s>]/i.test(xml) && !/<rss[\s>]/i.test(xml);
  if (!isAtom && !/<rss[\s>]|<channel[\s>]/i.test(xml)) throw new Error("That address didn\u2019t return an RSS, Atom or Torznab feed");
  const blocks = [...xml.matchAll(isAtom ? /<entry\b[\s\S]*?<\/entry>/gi : /<item\b[\s\S]*?<\/item>/gi)].map((m) => m[0]);
  const items = [];
  for (const b of blocks) {
    const title = tag(b, "title");
    if (!title) continue;
    const extra = {};
    for (const a of elements(b, "(?:torznab|newznab):attr")) if (a.name) extra[a.name.toLowerCase()] = a.value ?? "";
    const enclosure = elements(b, "enclosure")[0];
    const links = isAtom ? elements(b, "link") : [];
    const atomEnclosure = links.find((l) => l.rel === "enclosure") ?? links.find((l) => /bittorrent/i.test(l.type ?? ""));
    const link = isAtom ? links.find((l) => !l.rel || l.rel === "alternate")?.href ?? null : tag(b, "link");
    const guid = tag(b, isAtom ? "id" : "guid");
    const magnet = [extra.magneturl, enclosure?.url, atomEnclosure?.href, link, guid].map((s) => s?.trim()).find(isMagnet) ?? null;
    const torrentUrl = [enclosure?.url, atomEnclosure?.href, link].map((s) => s?.trim()).find(isHttp) ?? null;
    const infoHash = (extra.infohash && /^[0-9a-f]{40}$/i.test(extra.infohash) ? extra.infohash.toLowerCase() : null) ?? (magnet ? hashFromMagnet(magnet) : null);
    const sizeRaw = extra.size ?? enclosure?.length ?? atomEnclosure?.length ?? tag(b, "size");
    const size = sizeRaw && /^\d+$/.test(sizeRaw) && Number(sizeRaw) > 0 ? Number(sizeRaw) : null;
    if (!magnet && !torrentUrl) continue;
    items.push({
      id: infoHash ?? guid ?? magnet ?? torrentUrl,
      title,
      guid,
      magnet,
      torrentUrl,
      infoHash,
      size,
      publishedAt: date(tag(b, isAtom ? "(?:updated|published)" : "pubDate"))
    });
  }
  return items;
}

// plugins/torrents/src/release.ts
var EXT = /\.(mkv|mp4|avi|m4v|webm|ts|torrent)$/i;
var RES = /\b(2160|1440|1080|720|576|480)[pi]\b|\b(4k|uhd)\b/i;
function int(v) {
  if (v == null) return null;
  const n2 = Number.parseInt(v, 10);
  return Number.isFinite(n2) ? n2 : null;
}
function parseRelease(raw) {
  const name = raw.trim().replace(EXT, "");
  const out = { group: null, season: null, episode: null, version: 1, resolution: null, batch: false };
  const lead = name.match(/^\s*[[(]([^\])]+)[\])]/);
  if (lead) out.group = lead[1].trim();
  else {
    const tail = name.match(/-([A-Za-z0-9][A-Za-z0-9_.]{1,30})(?:\s*\[[^\]]*\])?\s*$/);
    if (tail && !/^\d+$/.test(tail[1]) && !/^(\d{3,4}p|x26[45]|h26[45]|hevc|web|dl)$/i.test(tail[1])) out.group = tail[1];
  }
  const res = name.match(RES);
  if (res) out.resolution = res[1] ? Number(res[1]) : 2160;
  const body = name.replace(/[[(][^\])]*[\])]/g, " ").replace(/[._]/g, " ");
  if (/\b(batch|complete series|complete season)\b/i.test(name)) out.batch = true;
  const range = body.match(/(?:^|\s)(\d{1,4})(?:-|\s?~\s?)(\d{1,4})(?=\s|$)/);
  if (range && Number(range[2]) > Number(range[1]) && !/\bS\d{1,2}E\d/i.test(body)) out.batch = true;
  let m;
  if (m = body.match(/\bS(\d{1,2})\s?E(\d{1,4})(?:v(\d))?\b/i)) {
    out.season = int(m[1]);
    out.episode = int(m[2]);
    out.version = int(m[3]) ?? 1;
  } else if (m = body.match(/\b(\d{1,2})x(\d{2,3})(?:v(\d))?\b/i)) {
    out.season = int(m[1]);
    out.episode = int(m[2]);
    out.version = int(m[3]) ?? 1;
  } else if (m = body.match(/\b(?:E|EP|Ep\.?|Episode)\s?(\d{1,4})(?:v(\d))?\b/i)) {
    out.episode = int(m[1]);
    out.version = int(m[2]) ?? 1;
  } else if (!out.batch && (m = body.match(/\s-\s(\d{1,4})(?:v(\d))?(?=\s|$)/))) {
    out.episode = int(m[1]);
    out.version = int(m[2]) ?? 1;
  }
  if (out.season == null) {
    const s = body.match(/\b(?:S|Season\s?)(\d{1,2})\b/i);
    if (s) out.season = int(s[1]);
  }
  if (out.batch) out.episode = null;
  return out;
}

// plugins/torrents/src/subscriptions.ts
var MAX_FEED_BYTES = 5 * 1024 * 1024;
var MAX_TORRENT_BYTES2 = 10 * 1024 * 1024;
var MIN_INTERVAL = 10;
var words = (s) => s.split(",").map((w) => w.trim().toLowerCase()).filter(Boolean);
var normalise = (s) => s.toLowerCase().replace(/[._]+/g, " ").replace(/\s+/g, " ");
function judge(sub, item, seen, opts = {}) {
  const release = parseRelease(item.title);
  const title = normalise(item.title);
  const groups = words(sub.groups);
  if (groups.length && !(release.group && groups.includes(release.group.toLowerCase()))) {
    return { ok: false, release, reason: release.group ? `From ${release.group}, not ${sub.groups}` : "No release group in the name", quiet: true };
  }
  if (sub.contains.trim() && !title.includes(normalise(sub.contains.trim()))) return { ok: false, release, reason: `Doesn\u2019t contain \u201C${sub.contains.trim()}\u201D`, quiet: true };
  if (sub.regex.trim()) {
    let re;
    try {
      re = new RegExp(sub.regex.trim(), "i");
    } catch {
      return { ok: false, release, reason: "The pattern isn\u2019t valid" };
    }
    if (!re.test(item.title)) return { ok: false, release, reason: "Doesn\u2019t match the pattern", quiet: true };
  }
  const excluded = words(sub.exclude).find((w) => title.includes(normalise(w)));
  if (excluded) return { ok: false, release, reason: `Contains \u201C${excluded}\u201D`, quiet: true };
  if (sub.resolution && release.resolution !== sub.resolution) {
    return { ok: false, release, reason: release.resolution ? `${release.resolution}p, not ${sub.resolution}p` : "No resolution in the name" };
  }
  if (item.size != null) {
    const mb = item.size / 1024 / 1024;
    if (sub.minMB && mb < sub.minMB) return { ok: false, release, reason: `Smaller than ${sub.minMB} MB` };
    if (sub.maxMB && mb > sub.maxMB) return { ok: false, release, reason: `Larger than ${sub.maxMB} MB` };
  }
  if (release.batch) return { ok: false, release, reason: "A batch of several episodes" };
  if (opts.movie) {
    if (Object.keys(seen.episodes).length) return { ok: false, release, reason: "Already downloaded" };
    return { ok: true, release, season: null, episode: null, replaces: false };
  }
  if (release.episode == null) return { ok: false, release, reason: "No episode number in the name" };
  if (sub.season != null && release.season != null && release.season !== sub.season) return { ok: false, release, reason: `Season ${release.season}, not ${sub.season}`, quiet: true };
  const season = sub.season ?? release.season ?? 1;
  const episode = release.episode + (sub.episodeOffset || 0);
  if (episode < 1) return { ok: false, release, reason: `Episode ${release.episode} is before this season` };
  const had = seen.episodes[`${season}:${episode}`];
  if (had != null) {
    if (!sub.replaceReleases || release.version <= had) return { ok: false, release, reason: `Already have episode ${episode}${had > 1 ? ` (v${had})` : ""}` };
    return { ok: true, release, season, episode, replaces: true };
  }
  return { ok: true, release, season, episode, replaces: false };
}
var Subscriptions = class {
  constructor(api, engine2) {
    this.api = api;
    this.engine = engine2;
  }
  running = /* @__PURE__ */ new Set();
  async list() {
    return (await this.api.storage.list("sub:")).map((r) => r.value).sort((a, b) => a.name.localeCompare(b.name));
  }
  get(id) {
    return this.api.storage.get(`sub:${id}`);
  }
  async seen(id) {
    return await this.api.storage.get(`subseen:${id}`) ?? { ids: [], episodes: {} };
  }
  async history(id) {
    return await this.api.storage.get(`subhist:${id}`) ?? [];
  }
  async log(id, entries) {
    if (!entries.length) return;
    const prev = await this.history(id);
    const fresh = entries.filter((e) => !(e.outcome === "error" && prev.slice(0, 20).some((p) => p.outcome === "error" && p.title === e.title && p.detail === e.detail)));
    if (!fresh.length) return;
    const all = [...fresh.reverse(), ...prev].slice(0, 100);
    await this.api.storage.set(`subhist:${id}`, all);
  }
  /** Validates and stores a subscription (new when `id` is empty). Returns it. */
  async save(input) {
    const prev = input.id ? await this.get(input.id) : void 0;
    if (input.id && !prev) throw new Error("That subscription no longer exists");
    const feedUrl = (input.feedUrl ?? prev?.feedUrl ?? "").trim();
    if (!feedUrl) throw new Error("Enter the feed address from your tracker");
    let u;
    try {
      u = new URL(feedUrl.replace(/\{passkey\}/g, "x"));
    } catch {
      throw new Error("The feed address isn\u2019t a valid URL");
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("The feed address must start with http:// or https://");
    const regex = (input.regex ?? prev?.regex ?? "").trim();
    if (regex.length > 200) throw new Error("The pattern is too long");
    if (regex) {
      try {
        new RegExp(regex, "i");
      } catch {
        throw new Error("The pattern isn\u2019t a valid regular expression");
      }
    }
    if (input.titleId) {
      const title = await this.api.library.getTitle(input.titleId);
      if (!title) throw new Error("That title no longer exists");
    }
    const sub = {
      id: prev?.id ?? randomUUID2(),
      name: (input.name ?? prev?.name ?? "").trim() || u.hostname,
      feedUrl,
      key: input.key?.trim() ? input.key.trim() : prev?.key ?? "",
      keyParam: (input.keyParam ?? prev?.keyParam ?? "apikey").trim() || "apikey",
      groups: (input.groups ?? prev?.groups ?? "").trim(),
      contains: (input.contains ?? prev?.contains ?? "").trim(),
      regex,
      resolution: input.resolution !== void 0 ? input.resolution : prev?.resolution ?? null,
      exclude: (input.exclude ?? prev?.exclude ?? "").trim(),
      minMB: input.minMB !== void 0 ? input.minMB : prev?.minMB ?? null,
      maxMB: input.maxMB !== void 0 ? input.maxMB : prev?.maxMB ?? null,
      titleId: input.titleId !== void 0 ? input.titleId || null : prev?.titleId ?? null,
      season: input.season !== void 0 ? input.season : prev?.season ?? null,
      episodeOffset: input.episodeOffset ?? prev?.episodeOffset ?? 0,
      replaceReleases: input.replaceReleases ?? prev?.replaceReleases ?? true,
      backfill: input.backfill ?? prev?.backfill ?? false,
      intervalMinutes: Math.max(MIN_INTERVAL, Math.round(input.intervalMinutes ?? prev?.intervalMinutes ?? 60)),
      paused: input.paused ?? prev?.paused ?? false,
      primed: prev?.primed ?? false,
      createdAt: prev?.createdAt ?? (/* @__PURE__ */ new Date()).toISOString(),
      lastCheckedAt: prev?.lastCheckedAt ?? null,
      lastError: prev?.lastError ?? null
    };
    if (sub.minMB != null && sub.maxMB != null && sub.minMB > sub.maxMB) throw new Error("The minimum size is larger than the maximum");
    await this.api.storage.set(`sub:${sub.id}`, sub);
    return sub;
  }
  async remove(id) {
    await this.api.storage.delete(`sub:${id}`);
    await this.api.storage.delete(`subseen:${id}`);
    await this.api.storage.delete(`subhist:${id}`);
  }
  async setPaused(id, paused) {
    const sub = await this.get(id);
    if (!sub) throw new Error("That subscription no longer exists");
    await this.api.storage.set(`sub:${id}`, { ...sub, paused });
  }
  allowedHosts(sub) {
    const hosts = parseHosts(String(this.api.settings.get().allowedHosts ?? ""));
    return [hostOf(sub.feedUrl.replace(/\{passkey\}/g, "x")), ...hosts];
  }
  async fetchItems(sub) {
    const { body } = await safeGet(withKey(sub.feedUrl, sub.key, sub.keyParam), {
      allowed: this.allowedHosts(sub),
      maxBytes: MAX_FEED_BYTES,
      accept: "application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.5"
    });
    return parseFeed(body.toString("utf8")).sort((a, b) => (a.publishedAt ?? "").localeCompare(b.publishedAt ?? ""));
  }
  /**
   * Checks one subscription. With `dryRun` nothing is downloaded or remembered: the rows say
   * what would happen. `draft` lets the add form test a subscription before saving it.
   */
  async check(subOrDraft, opts = {}) {
    const sub = subOrDraft;
    if (!opts.dryRun && this.running.has(sub.id)) return [];
    this.running.add(sub.id);
    const rows = [];
    const history = [];
    try {
      const items = await this.fetchItems(sub);
      const seen = opts.dryRun ? structuredClone(await this.seen(sub.id)) : await this.seen(sub.id);
      const title = sub.titleId ? await this.api.library.getTitle(sub.titleId) : null;
      const episodes = title && title.kind === "series" ? await this.api.library.getEpisodes(title.id) : [];
      const movie = title?.kind === "movie";
      const priming = !sub.primed && !sub.backfill;
      for (const item of items) {
        if (seen.ids.includes(item.id)) {
          if (opts.dryRun) rows.push({ title: item.title, episode: null, size: item.size, result: "Already handled", tone: "info" });
          continue;
        }
        const v = judge(sub, item, seen, { movie });
        const epLabel = v.ok && v.episode != null ? `S${String(v.season).padStart(2, "0")}E${String(v.episode).padStart(2, "0")}${v.release.version > 1 ? ` v${v.release.version}` : ""}` : null;
        if (!v.ok) {
          rows.push({ title: item.title, episode: null, size: item.size, result: v.reason, tone: v.quiet ? "info" : "warn" });
          if (!opts.dryRun) {
            seen.ids.push(item.id);
            if (!v.quiet) history.push({ at: (/* @__PURE__ */ new Date()).toISOString(), title: item.title, outcome: "skipped", detail: v.reason });
          }
          continue;
        }
        const libEp = v.episode != null ? episodes.find((e) => e.season === v.season && e.number === v.episode) : void 0;
        if (!v.replaces && libEp && /^(ready|encoding|queued)$/i.test(libEp.status ?? "")) {
          rows.push({ title: item.title, episode: epLabel, size: item.size, result: "Already in the library", tone: "info" });
          if (!opts.dryRun) {
            seen.ids.push(item.id);
            seen.episodes[`${v.season}:${v.episode}`] = v.release.version;
          }
          continue;
        }
        if (priming) {
          rows.push({ title: item.title, episode: epLabel, size: item.size, result: opts.dryRun ? "Matches, but was posted before the subscription (only new ones download)" : "Skipped: posted before the subscription", tone: "info" });
          if (!opts.dryRun) {
            seen.ids.push(item.id);
            if (v.episode != null) seen.episodes[`${v.season}:${v.episode}`] = Math.max(seen.episodes[`${v.season}:${v.episode}`] ?? 0, v.release.version);
          }
          continue;
        }
        if (opts.dryRun) {
          rows.push({ title: item.title, episode: epLabel, size: item.size, result: v.replaces ? "Would download (newer version)" : "Would download", tone: "ok" });
          if (v.episode != null) seen.episodes[`${v.season}:${v.episode}`] = v.release.version;
          else seen.episodes["movie"] = 1;
          continue;
        }
        try {
          const source = await this.source(sub, item);
          const d = await this.engine.add({
            ...source,
            titleId: sub.titleId,
            season: v.season,
            episodeNumber: v.episode,
            subscriptionId: sub.id,
            label: epLabel
          });
          rows.push({ title: item.title, episode: epLabel, size: item.size, result: "Downloading", tone: "ok" });
          history.push({ at: (/* @__PURE__ */ new Date()).toISOString(), title: item.title, outcome: "downloaded", detail: epLabel ? `${epLabel}${v.replaces ? ", replaces the older version" : ""}` : d.name });
          seen.ids.push(item.id);
          if (v.episode != null) seen.episodes[`${v.season}:${v.episode}`] = v.release.version;
          else seen.episodes["movie"] = 1;
        } catch (e) {
          const msg = e.message;
          const duplicate = /already in the list/i.test(msg);
          rows.push({ title: item.title, episode: epLabel, size: item.size, result: duplicate ? "Already downloading" : `Failed: ${msg}`, tone: duplicate ? "info" : "error" });
          if (duplicate) seen.ids.push(item.id);
          else history.push({ at: (/* @__PURE__ */ new Date()).toISOString(), title: item.title, outcome: "error", detail: msg });
          if (/aria2 isn’t installed/.test(msg)) break;
        }
      }
      if (!opts.dryRun) {
        seen.ids = seen.ids.slice(-3e3);
        await this.api.storage.set(`subseen:${sub.id}`, seen);
        const fresh = await this.get(sub.id);
        if (fresh) await this.api.storage.set(`sub:${sub.id}`, { ...fresh, primed: true, lastCheckedAt: (/* @__PURE__ */ new Date()).toISOString(), lastError: null });
        await this.log(sub.id, history);
      }
      return rows;
    } catch (e) {
      if (!opts.dryRun) {
        const fresh = await this.get(sub.id);
        if (fresh) await this.api.storage.set(`sub:${sub.id}`, { ...fresh, lastCheckedAt: (/* @__PURE__ */ new Date()).toISOString(), lastError: e.message });
        await this.log(sub.id, [{ at: (/* @__PURE__ */ new Date()).toISOString(), title: "Checking the feed", outcome: "error", detail: e.message }]);
      }
      throw e;
    } finally {
      this.running.delete(sub.id);
    }
  }
  /** A magnet link or .torrent (fetched through the same host checks) for a feed item. */
  async source(sub, item) {
    if (item.torrentUrl) {
      try {
        const { body, contentType } = await safeGet(item.torrentUrl, { allowed: this.allowedHosts(sub), maxBytes: MAX_TORRENT_BYTES2, accept: "application/x-bittorrent, */*" });
        if (contentType === "x-magnet") return { magnet: body.toString("utf8") };
        if (body[0] === 100) return { torrentBase64: body.toString("base64") };
        if (!item.magnet) throw new Error("The tracker didn\u2019t send a .torrent file (check the passkey)");
      } catch (e) {
        if (!item.magnet) throw e;
      }
    }
    if (item.magnet) return { magnet: item.magnet };
    throw new Error("The feed item has no .torrent or magnet link");
  }
  /** Runs every due, unpaused subscription. Called every minute. */
  async tick(now = Date.now()) {
    for (const sub of await this.list()) {
      if (sub.paused) continue;
      const last = sub.lastCheckedAt ? Date.parse(sub.lastCheckedAt) : 0;
      if (now - last < sub.intervalMinutes * 6e4) continue;
      await this.check(sub).catch((e) => this.api.log(`Checking \u201C${sub.name}\u201D failed:`, e.message));
    }
  }
};
function fromForm(input) {
  const s = (k) => typeof input[k] === "string" ? input[k].trim() : "";
  const num2 = (k) => {
    const v = input[k];
    if (v === "" || v == null) return null;
    const n2 = Number(v);
    return Number.isFinite(n2) ? n2 : null;
  };
  return {
    name: s("name"),
    feedUrl: s("feedUrl"),
    key: s("key"),
    keyParam: s("keyParam") || "apikey",
    groups: s("groups"),
    contains: s("contains"),
    regex: s("regex"),
    resolution: num2("resolution") || null,
    exclude: s("exclude"),
    minMB: num2("minMB"),
    maxMB: num2("maxMB"),
    titleId: s("titleId") || null,
    season: num2("season"),
    episodeOffset: num2("episodeOffset") ?? 0,
    replaceReleases: input.replaceReleases !== false,
    backfill: input.backfill === true,
    intervalMinutes: num2("intervalMinutes") ?? 60
  };
}

// plugins/torrents/src/subscriptions-page.ts
var UI_EDIT = "ui:editing";
var UI_FOCUS = "ui:focus";
var RESOLUTIONS = [
  { value: "", label: "Any" },
  { value: "2160", label: "2160p (4K)" },
  { value: "1080", label: "1080p" },
  { value: "720", label: "720p" },
  { value: "480", label: "480p" }
];
function when(iso) {
  if (!iso) return "Never";
  const mins = Math.round((Date.now() - Date.parse(iso)) / 6e4);
  if (mins < 1) return "Just now";
  if (mins < 60) return `${mins} min ago`;
  if (mins < 48 * 60) return `${Math.round(mins / 60)} h ago`;
  return new Date(iso).toLocaleDateString();
}
function filters(s) {
  const parts = [
    s.groups && `group ${s.groups}`,
    s.contains && `\u201C${s.contains}\u201D`,
    s.regex && "pattern",
    s.resolution && `${s.resolution}p`,
    s.exclude && `not ${s.exclude}`,
    (s.minMB || s.maxMB) && `${s.minMB ?? 0}\u2013${s.maxMB ?? "\u221E"} MB`
  ].filter(Boolean);
  return parts.length ? parts.join(", ") : "Everything in the feed";
}
function formFields(sub, titles) {
  return [
    { name: "name", label: "Name", type: "text", placeholder: "My show, weekly", default: sub?.name ?? "" },
    {
      name: "feedUrl",
      label: "Feed address",
      type: "url",
      required: true,
      placeholder: "http://tracker.example.lan/rss?cat=tv or \u2026/api?t=tvsearch&q=\u2026",
      hint: "An RSS, Atom or Torznab feed from your own tracker. Put {passkey} where the key goes, or leave it out and fill in the key below.",
      default: sub?.feedUrl ?? ""
    },
    {
      name: "key",
      label: "Passkey or API key",
      type: "password",
      placeholder: sub?.key ? "Saved (leave blank to keep it)" : "Optional",
      hint: "Kept in this plugin\u2019s storage and never shown again."
    },
    {
      name: "keyParam",
      label: "Key goes in",
      type: "select",
      default: sub?.keyParam ?? "apikey",
      options: [
        { value: "apikey", label: "?apikey= (Torznab)" },
        { value: "passkey", label: "?passkey=" },
        { value: "key", label: "?key=" },
        { value: "token", label: "?token=" }
      ]
    },
    { name: "groups", label: "Release group", type: "text", placeholder: "my-group", hint: "Only releases from this group. Several: separate with commas.", default: sub?.groups ?? "" },
    { name: "contains", label: "Name contains", type: "text", placeholder: "My Show", default: sub?.contains ?? "" },
    { name: "resolution", label: "Resolution", type: "select", default: sub?.resolution ? String(sub.resolution) : "", options: RESOLUTIONS },
    { name: "exclude", label: "Leave out names with", type: "text", placeholder: "sample, preview", hint: "Separate words with commas.", default: sub?.exclude ?? "" },
    { name: "regex", label: "Pattern (advanced)", type: "text", placeholder: "^\\[my-group\\] My Show - \\d+", hint: "A regular expression the name must match. Optional.", default: sub?.regex ?? "" },
    { name: "minMB", label: "Minimum size (MB)", type: "number", placeholder: "0", default: sub?.minMB ?? "" },
    { name: "maxMB", label: "Maximum size (MB)", type: "number", placeholder: "No limit", default: sub?.maxMB ?? "" },
    {
      name: "titleId",
      label: "Add downloads to",
      type: "select",
      default: sub?.titleId ?? "",
      options: [{ value: "", label: "Nowhere, just download" }, ...titles.map((t) => ({ value: t.id, label: `${t.title}${t.year ? ` (${t.year})` : ""}` }))],
      hint: "Each episode goes to the matching episode of this title and is encoded."
    },
    { name: "season", label: "Season", type: "number", placeholder: "From the name, else 1", default: sub?.season ?? "" },
    {
      name: "episodeOffset",
      label: "Episode number offset",
      type: "number",
      default: sub?.episodeOffset ?? 0,
      hint: "For releases numbered across seasons: \u221212 turns episode 13 into episode 1 of this season."
    },
    { name: "intervalMinutes", label: "Check every (minutes)", type: "number", default: sub?.intervalMinutes ?? 60, hint: `At least ${MIN_INTERVAL}. Weekly episodes are picked up when they appear.` },
    { name: "replaceReleases", label: "Replace with newer versions (v2, v3\u2026)", type: "toggle", default: sub?.replaceReleases ?? true },
    {
      name: "backfill",
      label: "Also download what\u2019s already in the feed",
      type: "toggle",
      default: sub?.backfill ?? false,
      hint: "Off: only releases posted from now on."
    },
    { name: "testOnly", label: "Only test it (show what would download, save nothing)", type: "toggle", default: false }
  ];
}
function registerSubscriptionsPage(api, engine2, subs) {
  const focus = async (f) => f ? api.storage.set(UI_FOCUS, f) : api.storage.delete(UI_FOCUS);
  const requireSub = async (id) => {
    const sub = await subs.get(String(id));
    if (!sub) throw new Error("That subscription no longer exists");
    return sub;
  };
  api.registerAdminPage({
    id: "subscriptions",
    title: "Subscriptions",
    icon: "activity",
    description: "Follow your own tracker\u2019s RSS or Torznab feed and download new episodes as they appear.",
    async render() {
      const [list, titles, editingId, current] = await Promise.all([
        subs.list(),
        api.library.listTitles(),
        api.storage.get(UI_EDIT),
        api.storage.get(UI_FOCUS)
      ]);
      const editing = editingId ? list.find((s) => s.id === editingId) ?? null : null;
      const downloads = await engine2.list();
      const sections = [];
      if (!engine2.aria2Info.ok) sections.push({ type: "notice", tone: "warn", text: ARIA2_MISSING(engine2.aria2Info.error) });
      const week = Date.now() - 7 * 864e5;
      sections.push({
        type: "stats",
        items: [
          { label: "Subscriptions", value: list.length },
          { label: "Active", value: list.filter((s) => !s.paused).length },
          { label: "Downloaded this week", value: downloads.filter((d) => d.subscriptionId && Date.parse(d.createdAt) > week).length },
          { label: "With problems", value: list.filter((s) => s.lastError).length }
        ]
      });
      sections.push({
        type: "table",
        title: "Subscriptions",
        empty: "No subscriptions yet. Add your tracker\u2019s feed below.",
        columns: [
          { key: "name", label: "Name" },
          { key: "status", label: "Status", kind: "status" },
          { key: "target", label: "Goes to" },
          { key: "filters", label: "Filters", wide: true },
          { key: "feed", label: "Feed", wide: true },
          { key: "checked", label: "Last check", wide: true }
        ],
        rows: list.map((s) => {
          const title = titles.find((t) => t.id === s.titleId);
          const actions = [
            { action: "check", label: "Check now" },
            { action: "test", label: "Test" },
            { action: "history", label: "History" },
            { action: "edit", label: "Edit" },
            s.paused ? { action: "resume", label: "Resume" } : { action: "pause", label: "Pause" },
            { action: "delete", label: "Delete", tone: "danger", confirm: `Delete \u201C${s.name}\u201D? Its downloads stay.` }
          ];
          let feed = "";
          try {
            feed = hostOf(s.feedUrl.replace(/\{passkey\}/g, "x"));
          } catch {
          }
          return {
            id: s.id,
            tone: s.lastError ? "error" : s.paused ? "warn" : "ok",
            cells: {
              name: s.name,
              status: s.lastError ? `Error: ${s.lastError}` : s.paused ? "Paused" : `Every ${s.intervalMinutes} min`,
              target: title ? `${title.title}${s.season != null ? `, season ${s.season}` : ""}` : "Download only",
              filters: filters(s),
              feed,
              checked: when(s.lastCheckedAt)
            },
            actions
          };
        })
      });
      if (current) {
        if (current.kind === "test") {
          const matches = (current.rows ?? []).filter((r) => r.tone === "ok").length;
          sections.push({
            type: "table",
            title: `Test: ${current.name} (${matches} would download)`,
            empty: "The feed is empty, or has no items with a .torrent or magnet link.",
            columns: [
              { key: "title", label: "Release" },
              { key: "result", label: "Result", kind: "status" },
              { key: "episode", label: "Episode", wide: true },
              { key: "size", label: "Size", kind: "bytes", wide: true }
            ],
            rows: (current.rows ?? []).slice(-100).reverse().map((r, i) => ({ id: String(i), tone: r.tone, cells: { title: r.title, result: r.result, episode: r.episode, size: r.size } }))
          });
        } else {
          const history = await subs.history(current.id);
          sections.push({
            type: "table",
            title: `History: ${current.name}`,
            empty: "Nothing has happened yet. Releases that match will show up here.",
            columns: [
              { key: "at", label: "When", kind: "date" },
              { key: "title", label: "Release" },
              { key: "outcome", label: "What happened", kind: "status" },
              { key: "detail", label: "Details", wide: true }
            ],
            rows: history.map((h, i) => ({
              id: String(i),
              tone: h.outcome === "downloaded" ? "ok" : h.outcome === "error" ? "error" : "info",
              cells: { at: h.at, title: h.title, outcome: h.outcome === "downloaded" ? "Downloaded" : h.outcome === "error" ? "Failed" : "Skipped", detail: h.detail }
            }))
          });
        }
        sections.push({ type: "actions", buttons: [{ action: "closeFocus", label: current.kind === "test" ? "Close the test" : "Close the history" }] });
      }
      sections.push({
        type: "form",
        // A new id per subscription, so the form starts from that subscription's values.
        id: editing ? `edit-${editing.id}` : "new",
        title: editing ? `Edit \u201C${editing.name}\u201D` : "Add a subscription",
        description: "Releases are matched by name: S01E05, \u201C - 05\u201D and \u201CE05\u201D are understood, and v2 re-releases can replace v1.",
        action: "save",
        submitLabel: editing ? "Save changes" : "Add subscription",
        fields: formFields(editing, titles)
      });
      if (editing) sections.push({ type: "actions", buttons: [{ action: "cancelEdit", label: "Stop editing" }] });
      sections.push({
        type: "text",
        title: "How it works",
        body: "Each subscription reads a feed from your own tracker on its interval, picks the releases that pass its filters, and downloads each episode once. When the download finishes, the episode\u2019s video goes to the title you chose and is encoded. If that episode isn\u2019t in the title yet, it waits and is added as soon as it is.\n\nFeeds and .torrent files are only fetched from your feed\u2019s own host and the hosts listed under Allowed hosts in the plugin\u2019s settings."
      });
      return sections;
    },
    actions: {
      async save(input) {
        const editingId = await api.storage.get(UI_EDIT);
        const fields = fromForm(input);
        if (input.testOnly === true) {
          const prev = editingId ? await subs.get(editingId) : void 0;
          const draft = {
            ...prev ?? { id: `draft-${Date.now()}`, primed: false, paused: false, createdAt: (/* @__PURE__ */ new Date()).toISOString(), lastCheckedAt: null, lastError: null },
            ...fields,
            key: fields.key || prev?.key || ""
          };
          if (!draft.feedUrl) throw new Error("Enter the feed address from your tracker");
          const rows = await subs.check(draft, { dryRun: true });
          await focus({ id: draft.id, kind: "test", name: draft.name || "New subscription", at: (/* @__PURE__ */ new Date()).toISOString(), rows });
          const n2 = rows.filter((r) => r.tone === "ok").length;
          return { ok: false, tone: "info", message: `${rows.length} item${rows.length === 1 ? "" : "s"} in the feed, ${n2} would download. Nothing was saved.` };
        }
        const sub = await subs.save({ ...fields, id: editingId || void 0 });
        await api.storage.delete(UI_EDIT);
        return { message: editingId ? `Saved \u201C${sub.name}\u201D` : `Added \u201C${sub.name}\u201D. It\u2019s checked within a minute.` };
      },
      async edit({ rowId }) {
        await requireSub(rowId);
        await api.storage.set(UI_EDIT, String(rowId));
      },
      async cancelEdit() {
        await api.storage.delete(UI_EDIT);
      },
      async check({ rowId }) {
        const sub = await requireSub(rowId);
        const rows = await subs.check(sub);
        const started = rows.filter((r) => r.result === "Downloading").length;
        const failed = rows.filter((r) => r.tone === "error");
        await focus({ id: sub.id, kind: "history", name: sub.name, at: (/* @__PURE__ */ new Date()).toISOString() });
        if (failed.length) {
          const first = failed[0].result.replace(/^Failed: /, "").replace(/[.\s]+$/, "");
          return {
            message: `${started ? `Started ${started}, but ` : ""}${failed.length} couldn\u2019t be downloaded: ${first}${failed.length > 1 ? " (see the history)" : ""}. They\u2019re tried again on the next check.`,
            tone: started ? "warn" : "error"
          };
        }
        return { message: started ? `Started ${started} download${started === 1 ? "" : "s"}` : "Nothing new to download", tone: started ? "ok" : "info" };
      },
      async test({ rowId }) {
        const sub = await requireSub(rowId);
        const rows = await subs.check(sub, { dryRun: true });
        await focus({ id: sub.id, kind: "test", name: sub.name, at: (/* @__PURE__ */ new Date()).toISOString(), rows });
        return { message: `${rows.filter((r) => r.tone === "ok").length} would download now`, tone: "info" };
      },
      async history({ rowId }) {
        const sub = await requireSub(rowId);
        await focus({ id: sub.id, kind: "history", name: sub.name, at: (/* @__PURE__ */ new Date()).toISOString() });
      },
      async closeFocus() {
        await focus(null);
      },
      async pause({ rowId }) {
        await subs.setPaused(String(rowId), true);
        return { message: "Paused" };
      },
      async resume({ rowId }) {
        await subs.setPaused(String(rowId), false);
        return { message: "Resumed" };
      },
      async delete({ rowId }) {
        await subs.remove(String(rowId));
        if (await api.storage.get(UI_EDIT) === rowId) await api.storage.delete(UI_EDIT);
        if ((await api.storage.get(UI_FOCUS))?.id === rowId) await focus(null);
        return { message: "Deleted" };
      }
    }
  });
}

// plugins/torrents/src/index.ts
var engine = null;
var PHASE = {
  starting: { label: "Starting", tone: "info" },
  metadata: { label: "Finding peers", tone: "info" },
  downloading: { label: "Downloading", tone: "info" },
  paused: { label: "Paused", tone: "warn" },
  seeding: { label: "Seeding", tone: "ok" },
  complete: { label: "Done", tone: "ok" },
  error: { label: "Error", tone: "error" }
};
function eta(d) {
  if (!d.down || !d.total || d.done >= d.total) return null;
  return (d.total - d.done) / d.down;
}
function str(v) {
  return typeof v === "string" ? v.trim() : "";
}
async function activate(api) {
  const e = new Engine(api);
  engine = e;
  void e.start().catch((err) => api.log("Failed to start:", err));
  const subs = new Subscriptions(api, e);
  api.schedule(2e3, () => e.poll());
  api.schedule(6e4, async () => {
    await subs.tick();
    await e.retryWaitingImports();
  });
  let last = JSON.stringify(api.settings.get());
  api.settings.onChange(async (s) => {
    const prev = JSON.parse(last);
    last = JSON.stringify(s);
    const next = s;
    if (prev.aria2Path !== next.aria2Path || prev.listenPort !== next.listenPort || prev.downloadFolder !== next.downloadFolder) {
      api.log("Restarting aria2 with the new settings");
      await e.stop();
      await e.start();
    } else {
      await e.applyLimits();
    }
  });
  api.registerAdminPage({
    id: "downloads",
    title: "Downloads",
    icon: "download",
    description: "Downloads from your own trackers. Finished downloads can go straight into a title.",
    refreshMs: 2e3,
    async render() {
      const [downloads, titles, trackers] = await Promise.all([e.list(), api.library.listTitles(), e.trackers()]);
      const sections = [];
      if (!e.aria2Info.ok) sections.push({ type: "notice", tone: "warn", text: ARIA2_MISSING(e.aria2Info.error) });
      const active = downloads.filter((d) => ["starting", "metadata", "downloading"].includes(d.phase));
      sections.push({
        type: "stats",
        items: [
          { label: "Downloading", value: active.length },
          { label: "Speed", value: `${(downloads.reduce((s, d) => s + (d.down || 0), 0) / 1024 / 1024).toFixed(1)} MB/s` },
          { label: "Finished", value: downloads.filter((d) => d.phase === "complete" || d.phase === "seeding").length },
          { label: "Your trackers", value: trackers.length, hint: "From the plugin settings; none are built in" }
        ]
      });
      sections.push({
        type: "form",
        id: "add",
        title: "Add a download",
        description: `Saved to ${downloadRoot(api, e.settings())}.`,
        action: "add",
        submitLabel: "Download",
        fields: [
          { name: "magnet", label: "Magnet link", type: "textarea", placeholder: "magnet:?xt=urn:btih:\u2026" },
          { name: "torrentFile", label: "Or a .torrent file", type: "file", accept: ".torrent" },
          { name: "torrentUrl", label: "Or a .torrent URL", type: "url", placeholder: "https://tracker.example.lan/download/123.torrent" },
          {
            name: "titleId",
            label: "When it\u2019s done, add it to",
            type: "select",
            default: "",
            options: [{ value: "", label: "Nowhere, just download" }, ...titles.map((t) => ({ value: t.id, label: `${t.title}${t.year ? ` (${t.year})` : ""}` }))],
            hint: "Files are matched to episodes by name (S01E05, \u201C- 05\u201D, \u201CEpisode 5\u201D) and encoded."
          },
          { name: "season", label: "Season (if the file names don\u2019t say)", type: "number", placeholder: "1" }
        ]
      });
      sections.push({
        type: "table",
        title: "Downloads",
        empty: "Nothing downloading. Add a magnet link or a .torrent above, or follow your tracker\u2019s feed under Subscriptions.",
        columns: [
          { key: "name", label: "Name" },
          { key: "status", label: "Status", kind: "status" },
          { key: "progress", label: "Progress", kind: "progress" },
          { key: "size", label: "Size", kind: "bytes", wide: true },
          { key: "speed", label: "Speed", kind: "speed", wide: true },
          { key: "peers", label: "Peers", wide: true },
          { key: "eta", label: "Time left", kind: "duration", wide: true },
          { key: "import", label: "Library", wide: true }
        ],
        rows: downloads.map((d) => {
          const title = titles.find((t) => t.id === d.titleId);
          const canPause = ["starting", "metadata", "downloading", "seeding"].includes(d.phase);
          return {
            id: d.id,
            tone: PHASE[d.phase].tone,
            cells: {
              name: d.label ? `${d.name} (${d.label})` : d.name,
              status: d.phase === "error" && d.error ? `Error: ${d.error}` : PHASE[d.phase].label,
              progress: d.total ? Math.min(100, d.done / d.total * 100) : 0,
              size: d.total || null,
              speed: d.down || null,
              peers: d.peers || d.seeders ? `${d.peers} (${d.seeders} seeding)` : null,
              eta: eta(d),
              import: title ? `${title.title}: ${d.importMessage ?? (d.importState === "waiting" ? "waiting for the download" : "")}` : null
            },
            actions: [
              ...canPause ? [{ action: "pause", label: "Pause" }] : [],
              ...d.phase === "paused" || d.phase === "error" ? [{ action: "resume", label: d.phase === "error" ? "Retry" : "Resume" }] : [],
              ...(d.phase === "complete" || d.phase === "seeding") && d.titleId && d.importState !== "done" ? [{ action: "import", label: "Import" }] : [],
              { action: "remove", label: "Remove", confirm: "Remove this download from the list? Downloaded files stay." },
              { action: "delete", label: "Delete files", tone: "danger", confirm: "Remove this download and delete its files?" }
            ]
          };
        })
      });
      sections.push({
        type: "text",
        title: "Use responsibly",
        body: "This plugin is for your own private or local tracker, seedbox or home server. It comes with no trackers, sources, indexers or search: it only downloads what you point it at.\n\nYou are responsible for what you download. Only download content you have the right to, and respect copyright and the laws where you live."
      });
      return sections;
    },
    actions: {
      async add(input) {
        const file = input.torrentFile;
        const season = input.season === "" || input.season == null ? null : Number(input.season);
        const d = await e.add({
          magnet: str(input.magnet) || void 0,
          torrentBase64: file?.base64 || void 0,
          torrentUrl: str(input.torrentUrl) || void 0,
          titleId: str(input.titleId) || null,
          season: Number.isFinite(season) ? season : null
        });
        return { message: `Added ${d.name}` };
      },
      async pause({ rowId }) {
        await e.pause(String(rowId));
      },
      async resume({ rowId }) {
        await e.resume(String(rowId));
      },
      async import({ rowId }) {
        const r = await e.import(String(rowId));
        return { message: r.queued ? `Queued ${r.queued} episode${r.queued === 1 ? "" : "s"} for encoding` : "No files matched an episode", tone: r.queued ? "ok" : "warn" };
      },
      async remove({ rowId }) {
        await e.remove(String(rowId), false);
        return { message: "Removed from the list" };
      },
      async delete({ rowId }) {
        await e.remove(String(rowId), true);
        return { message: "Removed and deleted the files" };
      }
    }
  });
  registerSubscriptionsPage(api, e, subs);
  api.registerRoute("GET", "/downloads", async () => ({ downloads: await e.list() }));
  api.registerRoute("POST", "/downloads", async (req) => {
    const b = await req.json().catch(() => ({}));
    const d = await e.add({ magnet: str(b.magnet) || void 0, torrentUrl: str(b.torrentUrl) || void 0, titleId: str(b.titleId) || null, season: typeof b.season === "number" ? b.season : null });
    return Response.json({ download: d }, { status: 201 });
  });
}
async function deactivate() {
  await engine?.stop();
  engine = null;
}
export {
  activate,
  deactivate
};
