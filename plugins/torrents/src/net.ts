/**
 * Fetching feeds and .torrent files from the user's own trackers. Private trackers often live
 * on the home network (http://tracker.lan), so plain http and private addresses are allowed,
 * but only to hosts the user configured: a subscription's feed address, or one listed in the
 * plugin's "Allowed hosts" setting. Redirects are followed by hand and checked the same way,
 * so a feed can't point the server at anything else. Cloud metadata addresses are always
 * refused. Every request has a timeout and a size limit.
 */
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

const MAX_REDIRECTS = 3;

/** Lower-cased host[:port] for a URL. */
export function hostOf(url: string): string {
  const u = new URL(url);
  return u.host.toLowerCase();
}

/** Host names from the "Allowed hosts" setting (one per line, URLs are fine too). */
export function parseHosts(text: string | null | undefined): string[] {
  const out: string[] = [];
  const words = (text ?? '')
    .split('\n')
    .map((line) => line.replace(/#.*/, ''))
    .join(' ')
    .split(/[\s,]+/);
  for (const raw of words) {
    const t = raw.trim();
    if (!t) continue;
    try {
      const h = hostOf(/^[a-z]+:\/\//i.test(t) ? t : `http://${t}`);
      if (!out.includes(h)) out.push(h);
    } catch {
      /* not a host */
    }
  }
  return out;
}

function hostAllowed(host: string, allowed: string[]): boolean {
  const bare = host.replace(/:\d+$/, '');
  return allowed.some((a) => a === host || (!a.includes(':') && a === bare));
}

function isMetadataAddress(ip: string): boolean {
  const v4 = ip.replace(/^::ffff:/i, '');
  return /^169\.254\./.test(v4) || /^fe80:/i.test(ip) || v4 === '100.100.100.200' || /^fd00:ec2::254$/i.test(ip);
}

async function assertSafe(url: URL, allowed: string[]): Promise<void> {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Only http:// and https:// addresses can be used');
  if (url.username || url.password) throw new Error('Put the passkey in the subscription, not in the address');
  if (!hostAllowed(url.host.toLowerCase(), allowed)) {
    throw new Error(`${url.host} isn’t one of your trackers. Add it under Allowed hosts in the plugin’s settings if it’s yours.`);
  }
  const name = url.hostname.replace(/^\[|\]$/g, '');
  if (/^metadata(\.google\.internal)?$/i.test(name)) throw new Error('That address is refused');
  const ips = isIP(name) ? [name] : (await lookup(name, { all: true })).map((r) => r.address);
  if (ips.some(isMetadataAddress)) throw new Error('That address is refused');
}

export interface SafeFetchOptions {
  allowed: string[];
  maxBytes: number;
  timeoutMs?: number;
  accept?: string;
}

/** GETs a URL on an allowed host and returns its body, following up to three checked redirects. */
export async function safeGet(url: string, opts: SafeFetchOptions): Promise<{ body: Buffer; contentType: string }> {
  let current = new URL(url);
  const signal = AbortSignal.timeout(opts.timeoutMs ?? 20_000);
  for (let hop = 0; ; hop++) {
    await assertSafe(current, opts.allowed);
    const res = await fetch(current, {
      redirect: 'manual',
      signal,
      headers: { 'User-Agent': 'SerikaMoe-Torrents', ...(opts.accept ? { Accept: opts.accept } : {}) },
    });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      if (hop >= MAX_REDIRECTS) throw new Error('Too many redirects');
      const next = res.headers.get('location')!;
      // A tracker may redirect a download straight to a magnet link.
      if (/^magnet:\?/i.test(next)) return { body: Buffer.from(next), contentType: 'x-magnet' };
      current = new URL(next, current);
      continue;
    }
    if (!res.ok) throw new Error(`${current.host} answered ${res.status}${res.status === 401 || res.status === 403 ? ' (check the passkey or API key)' : ''}`);
    const declared = Number(res.headers.get('content-length') || 0);
    if (declared > opts.maxBytes) throw new Error('The response is too large');
    const chunks: Buffer[] = [];
    let size = 0;
    if (res.body) {
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        size += chunk.byteLength;
        if (size > opts.maxBytes) throw new Error('The response is too large');
        chunks.push(Buffer.from(chunk));
      }
    }
    return { body: Buffer.concat(chunks), contentType: res.headers.get('content-type') ?? '' };
  }
}

/** Puts a passkey or API key into a feed address: replaces {passkey}, or adds ?<param>=<key>. */
export function withKey(url: string, key: string | null | undefined, param: string): string {
  const k = key?.trim();
  if (!k) return url.replace(/\{passkey\}/g, '');
  if (url.includes('{passkey}')) return url.replace(/\{passkey\}/g, encodeURIComponent(k));
  const u = new URL(url);
  u.searchParams.set(param || 'apikey', k);
  return u.toString();
}
