// Torrent downloads 1.0.0 for SerikaMoe. Built from https://github.com/serika-dev/serikamoe-plugins/tree/main/plugins/torrents/src

// plugins/torrents/src/engine.ts
import { randomUUID } from "node:crypto";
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
function mergeTrackers(...lists) {
  const out = [];
  for (const list of lists) for (const t of list) if (!out.includes(t)) out.push(t);
  return out.slice(0, 300);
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
async function fetchTrackerList(url) {
  const u = new URL(url);
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("Tracker list URLs must be http(s)");
  const res = await fetch(u, { signal: AbortSignal.timeout(2e4), headers: { "User-Agent": "SerikaMoe-Torrents" } });
  if (!res.ok) throw new Error(`Tracker list answered ${res.status}`);
  const text = await res.text();
  if (text.length > 1024 * 1024) throw new Error("Tracker list is too large");
  return parseTrackerList(text);
}

// plugins/torrents/src/engine.ts
var KEY = "dl:";
var LIST_KEY = "trackerlist";
var MAX_TORRENT_BYTES = 10 * 1024 * 1024;
var ACTIVE = ["starting", "metadata", "downloading", "seeding"];
var n = (v, fallback) => typeof v === "number" && Number.isFinite(v) ? v : fallback;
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
    void this.refreshTrackerList();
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
  async trackers() {
    const s = this.settings();
    const fromList = (await this.api.storage.get(LIST_KEY))?.trackers ?? [];
    return mergeTrackers(parseTrackerList(s.trackers), s.trackerListUrl ? fromList : []);
  }
  /** Fetches the public tracker list (if one is set) at most every 6 hours. */
  async refreshTrackerList(force = false) {
    const url = this.settings().trackerListUrl?.trim();
    if (!url) return;
    const cached = await this.api.storage.get(LIST_KEY);
    if (!force && cached && cached.url === url && Date.now() - Date.parse(cached.at) < 6 * 36e5) return;
    try {
      const trackers = await fetchTrackerList(url);
      await this.api.storage.set(LIST_KEY, { at: (/* @__PURE__ */ new Date()).toISOString(), url, trackers });
      this.api.log(`Loaded ${trackers.length} trackers from ${url}`);
    } catch (e) {
      this.api.log("Couldn\u2019t load the tracker list:", e.message);
    }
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
  api.schedule(2e3, () => e.poll());
  api.schedule(6 * 36e5, () => e.refreshTrackerList());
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
    if (prev.trackerListUrl !== next.trackerListUrl) await e.refreshTrackerList(true);
  });
  api.registerAdminPage({
    id: "downloads",
    title: "Downloads",
    icon: "download",
    description: "Torrent and magnet downloads. Finished downloads can go straight into a title.",
    refreshMs: 2e3,
    async render() {
      const [downloads, titles, trackers] = await Promise.all([e.list(), api.library.listTitles(), e.trackers()]);
      const sections = [];
      if (!e.aria2Info.ok) {
        sections.push({
          type: "notice",
          tone: "warn",
          text: `aria2 isn\u2019t installed on this server (${e.aria2Info.error}). Install it and restart the plugin: on Debian or Ubuntu run \u201Csudo apt install aria2\u201D; in Docker add \u201CRUN apt-get update && apt-get install -y aria2\u201D to an image based on SerikaMoe\u2019s; on macOS \u201Cbrew install aria2\u201D. Or set the aria2c program in the plugin\u2019s settings.`
        });
      }
      const active = downloads.filter((d) => ["starting", "metadata", "downloading"].includes(d.phase));
      sections.push({
        type: "stats",
        items: [
          { label: "Downloading", value: active.length },
          { label: "Speed", value: `${(downloads.reduce((s, d) => s + (d.down || 0), 0) / 1024 / 1024).toFixed(1)} MB/s` },
          { label: "Finished", value: downloads.filter((d) => d.phase === "complete" || d.phase === "seeding").length },
          { label: "Trackers", value: trackers.length, hint: "From the plugin settings" }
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
          { name: "torrentUrl", label: "Or a .torrent URL", type: "url", placeholder: "https://\u2026/file.torrent" },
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
        empty: "Nothing downloading. Add a magnet link or a .torrent above.",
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
              name: d.name,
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
        body: "You are responsible for what you download. Only download content you have the right to, and respect copyright and the laws where you live."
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
