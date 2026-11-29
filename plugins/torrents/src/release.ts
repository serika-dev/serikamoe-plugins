/**
 * Reads what a release name says about itself: the group that made it, the season and
 * episode, a re-release version, the resolution, and whether it's a batch of many episodes.
 *
 *   [my-group] Some Show - 05v2 (1080p).mkv   → group my-group, episode 5, version 2, 1080p
 *   Some.Show.S02E07.720p.WEB-my-group        → group my-group, season 2, episode 7, 720p
 */

export interface ReleaseInfo {
  group: string | null;
  season: number | null;
  episode: number | null;
  version: number;
  resolution: number | null;
  /** A range like "01-12" or "Batch": many episodes in one torrent. */
  batch: boolean;
}

const EXT = /\.(mkv|mp4|avi|m4v|webm|ts|torrent)$/i;
const RES = /\b(2160|1440|1080|720|576|480)[pi]\b|\b(4k|uhd)\b/i;

function int(v: string | undefined): number | null {
  if (v == null) return null;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : null;
}

export function parseRelease(raw: string): ReleaseInfo {
  const name = raw.trim().replace(EXT, '');
  const out: ReleaseInfo = { group: null, season: null, episode: null, version: 1, resolution: null, batch: false };

  // Group: a leading [tag], else a trailing -GROUP (scene style, after the last dot or space).
  const lead = name.match(/^\s*[[(]([^\])]+)[\])]/);
  if (lead) out.group = lead[1].trim();
  else {
    const tail = name.match(/-([A-Za-z0-9][A-Za-z0-9_.]{1,30})(?:\s*\[[^\]]*\])?\s*$/);
    if (tail && !/^\d+$/.test(tail[1]) && !/^(\d{3,4}p|x26[45]|h26[45]|hevc|web|dl)$/i.test(tail[1])) out.group = tail[1];
  }

  const res = name.match(RES);
  if (res) out.resolution = res[1] ? Number(res[1]) : 2160;

  // Strip bracketed tags (group, resolution, checksums) so their digits don't look like episodes.
  const body = name.replace(/[[(][^\])]*[\])]/g, ' ').replace(/[._]/g, ' ');

  if (/\b(batch|complete series|complete season)\b/i.test(name)) out.batch = true;
  // "01-12" or "01 ~ 12"; "Season 3 - 08" is one episode, not a range.
  const range = body.match(/(?:^|\s)(\d{1,4})(?:-|\s?~\s?)(\d{1,4})(?=\s|$)/);
  if (range && Number(range[2]) > Number(range[1]) && !/\bS\d{1,2}E\d/i.test(body)) out.batch = true;

  let m: RegExpMatchArray | null;
  if ((m = body.match(/\bS(\d{1,2})\s?E(\d{1,4})(?:v(\d))?\b/i))) {
    out.season = int(m[1]);
    out.episode = int(m[2]);
    out.version = int(m[3]) ?? 1;
  } else if ((m = body.match(/\b(\d{1,2})x(\d{2,3})(?:v(\d))?\b/i))) {
    out.season = int(m[1]);
    out.episode = int(m[2]);
    out.version = int(m[3]) ?? 1;
  } else if ((m = body.match(/\b(?:E|EP|Ep\.?|Episode)\s?(\d{1,4})(?:v(\d))?\b/i))) {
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
