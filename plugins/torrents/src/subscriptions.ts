/**
 * Feed subscriptions: follow an RSS, Atom or Torznab feed from your own tracker and download
 * new releases that match, straight into a title's season. Each subscription is checked on
 * its own interval; weekly episodes are simply picked up when they appear in the feed.
 *
 * Storage: `sub:<id>` the subscription, `subseen:<id>` what it has already handled (feed item
 * ids and the episode versions it downloaded), `subhist:<id>` its last 100 events.
 */
import { randomUUID } from 'node:crypto';
import type { Engine } from './engine';
import { parseFeed, type FeedItem } from './feed';
import { hostOf, parseHosts, safeGet, withKey } from './net';
import { parseRelease, type ReleaseInfo } from './release';
import type { PluginApi } from './serikamoe';

export interface Subscription {
  id: string;
  name: string;
  feedUrl: string;
  /** Passkey or API key, kept out of the address. */
  key: string;
  keyParam: string;
  groups: string;
  contains: string;
  regex: string;
  resolution: number | null;
  exclude: string;
  minMB: number | null;
  maxMB: number | null;
  titleId: string | null;
  season: number | null;
  episodeOffset: number;
  replaceReleases: boolean;
  backfill: boolean;
  intervalMinutes: number;
  paused: boolean;
  /** Set after the first check: from then on everything new counts. */
  primed: boolean;
  createdAt: string;
  lastCheckedAt: string | null;
  lastError: string | null;
}

export interface Seen {
  ids: string[];
  /** "season:episode" → the version downloaded. */
  episodes: Record<string, number>;
}

export interface HistoryEntry {
  at: string;
  title: string;
  outcome: 'downloaded' | 'skipped' | 'error';
  detail: string;
}

export type Verdict =
  | { ok: true; release: ReleaseInfo; season: number | null; episode: number | null; replaces: boolean }
  | { ok: false; release: ReleaseInfo; reason: string; quiet?: boolean };

const MAX_FEED_BYTES = 5 * 1024 * 1024;
const MAX_TORRENT_BYTES = 10 * 1024 * 1024;
export const MIN_INTERVAL = 10;

const words = (s: string) =>
  s
    .split(',')
    .map((w) => w.trim().toLowerCase())
    .filter(Boolean);
const normalise = (s: string) => s.toLowerCase().replace(/[._]+/g, ' ').replace(/\s+/g, ' ');

/** Checks a feed item against a subscription's filters. Pure, so it's easy to test. */
export function judge(
  sub: Pick<Subscription, 'groups' | 'contains' | 'regex' | 'resolution' | 'exclude' | 'minMB' | 'maxMB' | 'season' | 'episodeOffset' | 'replaceReleases'>,
  item: Pick<FeedItem, 'title' | 'size'>,
  seen: Seen,
  opts: { movie?: boolean } = {},
): Verdict {
  const release = parseRelease(item.title);
  const title = normalise(item.title);
  const groups = words(sub.groups);
  if (groups.length && !(release.group && groups.includes(release.group.toLowerCase()))) {
    return { ok: false, release, reason: release.group ? `From ${release.group}, not ${sub.groups}` : 'No release group in the name', quiet: true };
  }
  if (sub.contains.trim() && !title.includes(normalise(sub.contains.trim()))) return { ok: false, release, reason: `Doesn’t contain “${sub.contains.trim()}”`, quiet: true };
  if (sub.regex.trim()) {
    let re: RegExp;
    try {
      re = new RegExp(sub.regex.trim(), 'i');
    } catch {
      return { ok: false, release, reason: 'The pattern isn’t valid' };
    }
    if (!re.test(item.title)) return { ok: false, release, reason: 'Doesn’t match the pattern', quiet: true };
  }
  const excluded = words(sub.exclude).find((w) => title.includes(normalise(w)));
  if (excluded) return { ok: false, release, reason: `Contains “${excluded}”`, quiet: true };
  if (sub.resolution && release.resolution !== sub.resolution) {
    return { ok: false, release, reason: release.resolution ? `${release.resolution}p, not ${sub.resolution}p` : 'No resolution in the name' };
  }
  if (item.size != null) {
    const mb = item.size / 1024 / 1024;
    if (sub.minMB && mb < sub.minMB) return { ok: false, release, reason: `Smaller than ${sub.minMB} MB` };
    if (sub.maxMB && mb > sub.maxMB) return { ok: false, release, reason: `Larger than ${sub.maxMB} MB` };
  }
  if (release.batch) return { ok: false, release, reason: 'A batch of several episodes' };

  if (opts.movie) {
    if (Object.keys(seen.episodes).length) return { ok: false, release, reason: 'Already downloaded' };
    return { ok: true, release, season: null, episode: null, replaces: false };
  }
  if (release.episode == null) return { ok: false, release, reason: 'No episode number in the name' };
  if (sub.season != null && release.season != null && release.season !== sub.season) return { ok: false, release, reason: `Season ${release.season}, not ${sub.season}`, quiet: true };
  const season = sub.season ?? release.season ?? 1;
  const episode = release.episode + (sub.episodeOffset || 0);
  if (episode < 1) return { ok: false, release, reason: `Episode ${release.episode} is before this season` };
  const had = seen.episodes[`${season}:${episode}`];
  if (had != null) {
    if (!sub.replaceReleases || release.version <= had) return { ok: false, release, reason: `Already have episode ${episode}${had > 1 ? ` (v${had})` : ''}` };
    return { ok: true, release, season, episode, replaces: true };
  }
  return { ok: true, release, season, episode, replaces: false };
}

export interface CheckRow {
  title: string;
  episode: string | null;
  size: number | null;
  result: string;
  tone: 'ok' | 'info' | 'warn' | 'error';
}

export class Subscriptions {
  private running = new Set<string>();

  constructor(
    private api: PluginApi,
    private engine: Engine,
  ) {}

  async list(): Promise<Subscription[]> {
    return (await this.api.storage.list<Subscription>('sub:')).map((r) => r.value).sort((a, b) => a.name.localeCompare(b.name));
  }

  get(id: string): Promise<Subscription | undefined> {
    return this.api.storage.get<Subscription>(`sub:${id}`);
  }

  async seen(id: string): Promise<Seen> {
    return (await this.api.storage.get<Seen>(`subseen:${id}`)) ?? { ids: [], episodes: {} };
  }

  async history(id: string): Promise<HistoryEntry[]> {
    return (await this.api.storage.get<HistoryEntry[]>(`subhist:${id}`)) ?? [];
  }

  private async log(id: string, entries: HistoryEntry[]) {
    if (!entries.length) return;
    const prev = await this.history(id);
    // An error that repeats on every check (tracker down, aria2 missing) is logged once.
    const fresh = entries.filter((e) => !(e.outcome === 'error' && prev.slice(0, 20).some((p) => p.outcome === 'error' && p.title === e.title && p.detail === e.detail)));
    if (!fresh.length) return;
    const all = [...fresh.reverse(), ...prev].slice(0, 100);
    await this.api.storage.set(`subhist:${id}`, all);
  }

  /** Validates and stores a subscription (new when `id` is empty). Returns it. */
  async save(input: Partial<Subscription> & { id?: string }): Promise<Subscription> {
    const prev = input.id ? await this.get(input.id) : undefined;
    if (input.id && !prev) throw new Error('That subscription no longer exists');
    const feedUrl = (input.feedUrl ?? prev?.feedUrl ?? '').trim();
    if (!feedUrl) throw new Error('Enter the feed address from your tracker');
    let u: URL;
    try {
      u = new URL(feedUrl.replace(/\{passkey\}/g, 'x'));
    } catch {
      throw new Error('The feed address isn’t a valid URL');
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('The feed address must start with http:// or https://');
    const regex = (input.regex ?? prev?.regex ?? '').trim();
    if (regex.length > 200) throw new Error('The pattern is too long');
    if (regex) {
      try {
        new RegExp(regex, 'i');
      } catch {
        throw new Error('The pattern isn’t a valid regular expression');
      }
    }
    if (input.titleId) {
      const title = await this.api.library.getTitle(input.titleId);
      if (!title) throw new Error('That title no longer exists');
    }
    const sub: Subscription = {
      id: prev?.id ?? randomUUID(),
      name: (input.name ?? prev?.name ?? '').trim() || u.hostname,
      feedUrl,
      key: input.key?.trim() ? input.key.trim() : (prev?.key ?? ''),
      keyParam: (input.keyParam ?? prev?.keyParam ?? 'apikey').trim() || 'apikey',
      groups: (input.groups ?? prev?.groups ?? '').trim(),
      contains: (input.contains ?? prev?.contains ?? '').trim(),
      regex,
      resolution: input.resolution !== undefined ? input.resolution : (prev?.resolution ?? null),
      exclude: (input.exclude ?? prev?.exclude ?? '').trim(),
      minMB: input.minMB !== undefined ? input.minMB : (prev?.minMB ?? null),
      maxMB: input.maxMB !== undefined ? input.maxMB : (prev?.maxMB ?? null),
      titleId: input.titleId !== undefined ? input.titleId || null : (prev?.titleId ?? null),
      season: input.season !== undefined ? input.season : (prev?.season ?? null),
      episodeOffset: input.episodeOffset ?? prev?.episodeOffset ?? 0,
      replaceReleases: input.replaceReleases ?? prev?.replaceReleases ?? true,
      backfill: input.backfill ?? prev?.backfill ?? false,
      intervalMinutes: Math.max(MIN_INTERVAL, Math.round(input.intervalMinutes ?? prev?.intervalMinutes ?? 60)),
      paused: input.paused ?? prev?.paused ?? false,
      primed: prev?.primed ?? false,
      createdAt: prev?.createdAt ?? new Date().toISOString(),
      lastCheckedAt: prev?.lastCheckedAt ?? null,
      lastError: prev?.lastError ?? null,
    };
    if (sub.minMB != null && sub.maxMB != null && sub.minMB > sub.maxMB) throw new Error('The minimum size is larger than the maximum');
    await this.api.storage.set(`sub:${sub.id}`, sub);
    return sub;
  }

  async remove(id: string) {
    await this.api.storage.delete(`sub:${id}`);
    await this.api.storage.delete(`subseen:${id}`);
    await this.api.storage.delete(`subhist:${id}`);
  }

  async setPaused(id: string, paused: boolean) {
    const sub = await this.get(id);
    if (!sub) throw new Error('That subscription no longer exists');
    await this.api.storage.set(`sub:${id}`, { ...sub, paused });
  }

  private allowedHosts(sub: Pick<Subscription, 'feedUrl'>): string[] {
    const hosts = parseHosts(String(this.api.settings.get().allowedHosts ?? ''));
    return [hostOf(sub.feedUrl.replace(/\{passkey\}/g, 'x')), ...hosts];
  }

  async fetchItems(sub: Pick<Subscription, 'feedUrl' | 'key' | 'keyParam'>): Promise<FeedItem[]> {
    const { body } = await safeGet(withKey(sub.feedUrl, sub.key, sub.keyParam), {
      allowed: this.allowedHosts(sub),
      maxBytes: MAX_FEED_BYTES,
      accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.5',
    });
    // Oldest first, so episodes are downloaded (and logged) in order.
    return parseFeed(body.toString('utf8')).sort((a, b) => (a.publishedAt ?? '').localeCompare(b.publishedAt ?? ''));
  }

  /**
   * Checks one subscription. With `dryRun` nothing is downloaded or remembered: the rows say
   * what would happen. `draft` lets the add form test a subscription before saving it.
   */
  async check(subOrDraft: Subscription, opts: { dryRun?: boolean } = {}): Promise<CheckRow[]> {
    const sub = subOrDraft;
    if (!opts.dryRun && this.running.has(sub.id)) return [];
    this.running.add(sub.id);
    const rows: CheckRow[] = [];
    const history: HistoryEntry[] = [];
    try {
      const items = await this.fetchItems(sub);
      const seen = opts.dryRun ? structuredClone(await this.seen(sub.id)) : await this.seen(sub.id);
      const title = sub.titleId ? await this.api.library.getTitle(sub.titleId) : null;
      const episodes = title && title.kind === 'series' ? await this.api.library.getEpisodes(title.id) : [];
      const movie = title?.kind === 'movie';
      const priming = !sub.primed && !sub.backfill;

      for (const item of items) {
        if (seen.ids.includes(item.id)) {
          if (opts.dryRun) rows.push({ title: item.title, episode: null, size: item.size, result: 'Already handled', tone: 'info' });
          continue;
        }
        const v = judge(sub, item, seen, { movie });
        const epLabel = v.ok && v.episode != null ? `S${String(v.season).padStart(2, '0')}E${String(v.episode).padStart(2, '0')}${v.release.version > 1 ? ` v${v.release.version}` : ''}` : null;
        if (!v.ok) {
          rows.push({ title: item.title, episode: null, size: item.size, result: v.reason, tone: v.quiet ? 'info' : 'warn' });
          if (!opts.dryRun) {
            seen.ids.push(item.id);
            if (!v.quiet) history.push({ at: new Date().toISOString(), title: item.title, outcome: 'skipped', detail: v.reason });
          }
          continue;
        }
        const libEp = v.episode != null ? episodes.find((e) => e.season === v.season && e.number === v.episode) : undefined;
        if (!v.replaces && libEp && /^(ready|encoding|queued)$/i.test(libEp.status ?? '')) {
          rows.push({ title: item.title, episode: epLabel, size: item.size, result: 'Already in the library', tone: 'info' });
          if (!opts.dryRun) {
            seen.ids.push(item.id);
            seen.episodes[`${v.season}:${v.episode}`] = v.release.version;
          }
          continue;
        }
        if (priming) {
          rows.push({ title: item.title, episode: epLabel, size: item.size, result: opts.dryRun ? 'Matches, but was posted before the subscription (only new ones download)' : 'Skipped: posted before the subscription', tone: 'info' });
          if (!opts.dryRun) {
            seen.ids.push(item.id);
            if (v.episode != null) seen.episodes[`${v.season}:${v.episode}`] = Math.max(seen.episodes[`${v.season}:${v.episode}`] ?? 0, v.release.version);
          }
          continue;
        }
        if (opts.dryRun) {
          rows.push({ title: item.title, episode: epLabel, size: item.size, result: v.replaces ? 'Would download (newer version)' : 'Would download', tone: 'ok' });
          if (v.episode != null) seen.episodes[`${v.season}:${v.episode}`] = v.release.version;
          else seen.episodes['movie'] = 1;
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
            label: epLabel,
          });
          rows.push({ title: item.title, episode: epLabel, size: item.size, result: 'Downloading', tone: 'ok' });
          history.push({ at: new Date().toISOString(), title: item.title, outcome: 'downloaded', detail: epLabel ? `${epLabel}${v.replaces ? ', replaces the older version' : ''}` : d.name });
          seen.ids.push(item.id);
          if (v.episode != null) seen.episodes[`${v.season}:${v.episode}`] = v.release.version;
          else seen.episodes['movie'] = 1;
        } catch (e) {
          const msg = (e as Error).message;
          const duplicate = /already in the list/i.test(msg);
          rows.push({ title: item.title, episode: epLabel, size: item.size, result: duplicate ? 'Already downloading' : `Failed: ${msg}`, tone: duplicate ? 'info' : 'error' });
          if (duplicate) seen.ids.push(item.id);
          else history.push({ at: new Date().toISOString(), title: item.title, outcome: 'error', detail: msg });
          // Without aria2 nothing else can download either; try again next time.
          if (/aria2 isn’t installed/.test(msg)) break;
        }
      }
      if (!opts.dryRun) {
        seen.ids = seen.ids.slice(-3000);
        await this.api.storage.set(`subseen:${sub.id}`, seen);
        const fresh = await this.get(sub.id);
        if (fresh) await this.api.storage.set(`sub:${sub.id}`, { ...fresh, primed: true, lastCheckedAt: new Date().toISOString(), lastError: null });
        await this.log(sub.id, history);
      }
      return rows;
    } catch (e) {
      if (!opts.dryRun) {
        const fresh = await this.get(sub.id);
        if (fresh) await this.api.storage.set(`sub:${sub.id}`, { ...fresh, lastCheckedAt: new Date().toISOString(), lastError: (e as Error).message });
        await this.log(sub.id, [{ at: new Date().toISOString(), title: 'Checking the feed', outcome: 'error', detail: (e as Error).message }]);
      }
      throw e;
    } finally {
      this.running.delete(sub.id);
    }
  }

  /** A magnet link or .torrent (fetched through the same host checks) for a feed item. */
  private async source(sub: Subscription, item: FeedItem): Promise<{ magnet?: string; torrentBase64?: string }> {
    if (item.torrentUrl) {
      try {
        const { body, contentType } = await safeGet(item.torrentUrl, { allowed: this.allowedHosts(sub), maxBytes: MAX_TORRENT_BYTES, accept: 'application/x-bittorrent, */*' });
        if (contentType === 'x-magnet') return { magnet: body.toString('utf8') };
        if (body[0] === 0x64 /* "d": a bencoded dictionary */) return { torrentBase64: body.toString('base64') };
        if (!item.magnet) throw new Error('The tracker didn’t send a .torrent file (check the passkey)');
      } catch (e) {
        if (!item.magnet) throw e;
      }
    }
    if (item.magnet) return { magnet: item.magnet };
    throw new Error('The feed item has no .torrent or magnet link');
  }

  /** Runs every due, unpaused subscription. Called every minute. */
  async tick(now = Date.now()): Promise<void> {
    for (const sub of await this.list()) {
      if (sub.paused) continue;
      const last = sub.lastCheckedAt ? Date.parse(sub.lastCheckedAt) : 0;
      if (now - last < sub.intervalMinutes * 60_000) continue;
      await this.check(sub).catch((e) => this.api.log(`Checking “${sub.name}” failed:`, (e as Error).message));
    }
  }
}

/** Reads the add/edit form into subscription fields. */
export function fromForm(input: Record<string, unknown>): Partial<Subscription> {
  const s = (k: string) => (typeof input[k] === 'string' ? (input[k] as string).trim() : '');
  const num = (k: string) => {
    const v = input[k];
    if (v === '' || v == null) return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  return {
    name: s('name'),
    feedUrl: s('feedUrl'),
    key: s('key'),
    keyParam: s('keyParam') || 'apikey',
    groups: s('groups'),
    contains: s('contains'),
    regex: s('regex'),
    resolution: num('resolution') || null,
    exclude: s('exclude'),
    minMB: num('minMB'),
    maxMB: num('maxMB'),
    titleId: s('titleId') || null,
    season: num('season'),
    episodeOffset: num('episodeOffset') ?? 0,
    replaceReleases: input.replaceReleases !== false,
    backfill: input.backfill === true,
    intervalMinutes: num('intervalMinutes') ?? 60,
  };
}
