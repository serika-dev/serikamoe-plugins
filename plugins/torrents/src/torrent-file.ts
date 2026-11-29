/** Just enough bencode to check a .torrent file and read its name, size and info hash. */
import { createHash } from 'node:crypto';

type BValue = number | Buffer | BValue[] | { [k: string]: BValue };

interface Decoded {
  value: BValue;
  end: number;
}

function decode(buf: Buffer, pos: number, spans?: Map<string, [number, number]>, depth = 0): Decoded {
  if (depth > 64) throw new Error('Torrent file is nested too deeply');
  const c = buf[pos];
  if (c === 0x69) {
    // i<number>e
    const end = buf.indexOf(0x65, pos);
    if (end < 0) throw new Error('Corrupt torrent file');
    return { value: Number(buf.toString('ascii', pos + 1, end)), end: end + 1 };
  }
  if (c === 0x6c) {
    // l…e
    const list: BValue[] = [];
    let p = pos + 1;
    while (buf[p] !== 0x65) {
      if (p >= buf.length) throw new Error('Corrupt torrent file');
      const d = decode(buf, p, undefined, depth + 1);
      list.push(d.value);
      p = d.end;
    }
    return { value: list, end: p + 1 };
  }
  if (c === 0x64) {
    // d…e
    const dict: { [k: string]: BValue } = {};
    let p = pos + 1;
    while (buf[p] !== 0x65) {
      if (p >= buf.length) throw new Error('Corrupt torrent file');
      const k = decode(buf, p, undefined, depth + 1);
      if (!Buffer.isBuffer(k.value)) throw new Error('Corrupt torrent file');
      const key = k.value.toString('utf8');
      const v = decode(buf, k.end, undefined, depth + 1);
      if (depth === 0 && spans) spans.set(key, [k.end, v.end]);
      dict[key] = v.value;
      p = v.end;
    }
    return { value: dict, end: p + 1 };
  }
  if (c >= 0x30 && c <= 0x39) {
    const colon = buf.indexOf(0x3a, pos);
    if (colon < 0) throw new Error('Corrupt torrent file');
    const len = Number(buf.toString('ascii', pos, colon));
    const start = colon + 1;
    if (!Number.isFinite(len) || start + len > buf.length) throw new Error('Corrupt torrent file');
    return { value: buf.subarray(start, start + len), end: start + len };
  }
  throw new Error('This isn’t a .torrent file');
}

export interface TorrentInfo {
  name: string;
  infoHash: string;
  totalBytes: number;
  files: number;
  trackers: string[];
}

export function readTorrent(buf: Buffer): TorrentInfo {
  const spans = new Map<string, [number, number]>();
  const root = decode(buf, 0, spans).value;
  if (!root || typeof root !== 'object' || Array.isArray(root) || Buffer.isBuffer(root)) throw new Error('This isn’t a .torrent file');
  const info = (root as Record<string, BValue>).info as Record<string, BValue> | undefined;
  const span = spans.get('info');
  if (!info || !span) throw new Error('The torrent file has no info section');
  const name = Buffer.isBuffer(info.name) ? info.name.toString('utf8') : 'Unnamed torrent';
  const files = Array.isArray(info.files) ? (info.files as Array<Record<string, BValue>>) : null;
  const totalBytes = files ? files.reduce((s, f) => s + (typeof f.length === 'number' ? f.length : 0), 0) : typeof info.length === 'number' ? info.length : 0;
  const r = root as Record<string, BValue>;
  const trackers: string[] = [];
  if (Buffer.isBuffer(r.announce)) trackers.push(r.announce.toString('utf8'));
  if (Array.isArray(r['announce-list'])) {
    for (const tier of r['announce-list'] as BValue[]) if (Array.isArray(tier)) for (const t of tier) if (Buffer.isBuffer(t)) trackers.push(t.toString('utf8'));
  }
  return {
    name,
    infoHash: createHash('sha1').update(buf.subarray(span[0], span[1])).digest('hex'),
    totalBytes,
    files: files ? files.length : 1,
    trackers: [...new Set(trackers)],
  };
}
