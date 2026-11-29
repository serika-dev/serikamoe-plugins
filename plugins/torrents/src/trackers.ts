/** Tracker lists and magnet links. */

const TRACKER = /^(udp|https?|wss?):\/\/[^\s/?#]+(:\d+)?(\/[^\s]*)?$/i;

/** Tracker URLs from text: one per line (commas and spaces work too); comments with #. */
export function parseTrackerList(text: string | null | undefined): string[] {
  if (!text) return [];
  const out: string[] = [];
  for (const raw of text.split(/[\s,]+/)) {
    const t = raw.trim();
    if (!t || t.startsWith('#')) continue;
    if (TRACKER.test(t) && !out.includes(t)) out.push(t);
  }
  return out;
}

/** Merges lists, keeping the first occurrence of each tracker. aria2 handles a few hundred fine. */
export function mergeTrackers(...lists: string[][]): string[] {
  const out: string[] = [];
  for (const list of lists) for (const t of list) if (!out.includes(t)) out.push(t);
  return out.slice(0, 300);
}

export interface MagnetInfo {
  infoHash: string;
  name: string | null;
  trackers: string[];
}

/** Parses a magnet link (BitTorrent v1 btih, hex or base32). Throws on anything else. */
export function parseMagnet(uri: string): MagnetInfo {
  const text = uri.trim();
  if (!/^magnet:\?/i.test(text)) throw new Error('That isn’t a magnet link');
  const params = new URLSearchParams(text.slice(text.indexOf('?') + 1));
  const xt = params.getAll('xt').find((v) => /^urn:btih:/i.test(v));
  if (!xt) throw new Error('The magnet link has no BitTorrent info hash (xt=urn:btih:…)');
  let hash = xt.slice(9);
  if (/^[a-z2-7]{32}$/i.test(hash)) hash = base32ToHex(hash);
  if (!/^[0-9a-f]{40}$/i.test(hash)) throw new Error('The magnet link’s info hash is malformed');
  return { infoHash: hash.toLowerCase(), name: params.get('dn'), trackers: params.getAll('tr').filter((t) => TRACKER.test(t)) };
}

function base32ToHex(s: string): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const c of s.toUpperCase()) bits += alphabet.indexOf(c).toString(2).padStart(5, '0');
  let hex = '';
  for (let i = 0; i + 4 <= bits.length; i += 4) hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
  return hex;
}

/** The magnet link with `trackers` appended as tr= parameters (so metadata lookup uses them too). */
export function magnetWithTrackers(uri: string, trackers: string[]): string {
  const have = new Set(parseMagnet(uri).trackers);
  const extra = trackers.filter((t) => !have.has(t)).map((t) => `tr=${encodeURIComponent(t)}`);
  return extra.length ? `${uri.trim()}&${extra.join('&')}` : uri.trim();
}

/** Downloads a tracker list (text, max 1 MB). */
export async function fetchTrackerList(url: string): Promise<string[]> {
  const u = new URL(url);
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('Tracker list URLs must be http(s)');
  const res = await fetch(u, { signal: AbortSignal.timeout(20_000), headers: { 'User-Agent': 'SerikaMoe-Torrents' } });
  if (!res.ok) throw new Error(`Tracker list answered ${res.status}`);
  const text = await res.text();
  if (text.length > 1024 * 1024) throw new Error('Tracker list is too large');
  return parseTrackerList(text);
}
