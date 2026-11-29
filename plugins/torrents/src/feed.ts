/**
 * Reads RSS 2.0, Atom and Torznab feeds into a flat list of items. Torznab is RSS with
 * <torznab:attr name="…" value="…"/> extras (size, infohash, magneturl), which most private
 * trackers and indexer front-ends can serve. Small and forgiving on purpose: no XML library.
 */

export interface FeedItem {
  /** Stable id: the infohash if known, else the guid, else the link. */
  id: string;
  title: string;
  guid: string | null;
  magnet: string | null;
  torrentUrl: string | null;
  infoHash: string | null;
  size: number | null;
  publishedAt: string | null;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

export function decodeXml(s: string): string {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, c: string) => c)
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, e: string) => {
      if (e[0] === '#') {
        const code = e[1] === 'x' || e[1] === 'X' ? Number.parseInt(e.slice(2), 16) : Number.parseInt(e.slice(1), 10);
        return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : all;
      }
      return ENTITIES[e.toLowerCase()] ?? all;
    })
    .trim();
}

function tag(block: string, name: string): string | null {
  const m = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i'));
  return m ? decodeXml(m[1]) : null;
}

function attrs(el: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of el.matchAll(/([\w:-]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) out[m[1].toLowerCase()] = decodeXml(m[3] ?? m[4] ?? '');
  return out;
}

function elements(block: string, name: string): Array<Record<string, string>> {
  return [...block.matchAll(new RegExp(`<${name}\\b([^>]*?)/?>`, 'gi'))].map((m) => attrs(m[1]));
}

const isMagnet = (s: string | null | undefined): s is string => !!s && /^magnet:\?/i.test(s.trim());
const isHttp = (s: string | null | undefined): s is string => !!s && /^https?:\/\//i.test(s.trim());

function hashFromMagnet(m: string): string | null {
  const h = m.match(/xt=urn:btih:([0-9a-f]{40})/i);
  return h ? h[1].toLowerCase() : null;
}

function date(s: string | null): string | null {
  if (!s) return null;
  const t = Date.parse(s);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

/** Parses a feed. Throws when the text isn't RSS or Atom at all. */
export function parseFeed(xml: string): FeedItem[] {
  const isAtom = /<feed[\s>]/i.test(xml) && !/<rss[\s>]/i.test(xml);
  if (!isAtom && !/<rss[\s>]|<channel[\s>]/i.test(xml)) throw new Error('That address didn’t return an RSS, Atom or Torznab feed');
  const blocks = [...xml.matchAll(isAtom ? /<entry\b[\s\S]*?<\/entry>/gi : /<item\b[\s\S]*?<\/item>/gi)].map((m) => m[0]);
  const items: FeedItem[] = [];
  for (const b of blocks) {
    const title = tag(b, 'title');
    if (!title) continue;
    const extra: Record<string, string> = {};
    for (const a of elements(b, '(?:torznab|newznab):attr')) if (a.name) extra[a.name.toLowerCase()] = a.value ?? '';

    const enclosure = elements(b, 'enclosure')[0];
    const links = isAtom ? elements(b, 'link') : [];
    const atomEnclosure = links.find((l) => l.rel === 'enclosure') ?? links.find((l) => /bittorrent/i.test(l.type ?? ''));
    const link = isAtom ? (links.find((l) => !l.rel || l.rel === 'alternate')?.href ?? null) : tag(b, 'link');
    const guid = tag(b, isAtom ? 'id' : 'guid');

    const magnet = [extra.magneturl, enclosure?.url, atomEnclosure?.href, link, guid].map((s) => s?.trim()).find(isMagnet) ?? null;
    // The enclosure is the .torrent; failing that, trackers and Torznab put the download in <link>.
    const torrentUrl = [enclosure?.url, atomEnclosure?.href, link].map((s) => s?.trim()).find(isHttp) ?? null;
    const infoHash = (extra.infohash && /^[0-9a-f]{40}$/i.test(extra.infohash) ? extra.infohash.toLowerCase() : null) ?? (magnet ? hashFromMagnet(magnet) : null);
    const sizeRaw = extra.size ?? enclosure?.length ?? atomEnclosure?.length ?? tag(b, 'size');
    const size = sizeRaw && /^\d+$/.test(sizeRaw) && Number(sizeRaw) > 0 ? Number(sizeRaw) : null;
    if (!magnet && !torrentUrl) continue;
    items.push({
      id: infoHash ?? guid ?? magnet ?? torrentUrl!,
      title,
      guid,
      magnet,
      torrentUrl,
      infoHash,
      size,
      publishedAt: date(tag(b, isAtom ? '(?:updated|published)' : 'pubDate')),
    });
  }
  return items;
}
