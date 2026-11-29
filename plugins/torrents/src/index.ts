/**
 * Private tracker downloads for SerikaMoe: download from your own private or local tracker,
 * seedbox or home server with aria2, follow its feeds to grab new episodes automatically, and
 * hand finished downloads to the encoder. Ships no trackers, sources, indexers or search.
 * Adds Admin → Plugins → Downloads and Subscriptions, and /api/plugins/torrents/downloads.
 */
import { ARIA2_MISSING, downloadRoot, Engine, type Download, type Settings } from './engine';
import type { PageSection, PluginApi, Tone } from './serikamoe';
import { registerSubscriptionsPage } from './subscriptions-page';
import { Subscriptions } from './subscriptions';

let engine: Engine | null = null;


const PHASE: Record<Download['phase'], { label: string; tone: Tone }> = {
  starting: { label: 'Starting', tone: 'info' },
  metadata: { label: 'Finding peers', tone: 'info' },
  downloading: { label: 'Downloading', tone: 'info' },
  paused: { label: 'Paused', tone: 'warn' },
  seeding: { label: 'Seeding', tone: 'ok' },
  complete: { label: 'Done', tone: 'ok' },
  error: { label: 'Error', tone: 'error' },
};

function eta(d: Download): number | null {
  if (!d.down || !d.total || d.done >= d.total) return null;
  return (d.total - d.done) / d.down;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

export async function activate(api: PluginApi): Promise<void> {
  const e = new Engine(api);
  engine = e;
  // aria2 can take a moment; activate() must return quickly.
  void e.start().catch((err) => api.log('Failed to start:', err));

  const subs = new Subscriptions(api, e);
  api.schedule(2000, () => e.poll());
  // Feeds are checked on each subscription's own interval; this only looks for due ones.
  api.schedule(60_000, async () => {
    await subs.tick();
    await e.retryWaitingImports();
  });

  let last = JSON.stringify(api.settings.get());
  api.settings.onChange(async (s) => {
    const prev = JSON.parse(last) as Settings;
    last = JSON.stringify(s);
    const next = s as unknown as Settings;
    if (prev.aria2Path !== next.aria2Path || prev.listenPort !== next.listenPort || prev.downloadFolder !== next.downloadFolder) {
      api.log('Restarting aria2 with the new settings');
      await e.stop();
      await e.start();
    } else {
      await e.applyLimits();
    }
  });

  api.registerAdminPage({
    id: 'downloads',
    title: 'Downloads',
    icon: 'download',
    description: 'Downloads from your own trackers. Finished downloads can go straight into a title.',
    refreshMs: 2000,
    async render() {
      const [downloads, titles, trackers] = await Promise.all([e.list(), api.library.listTitles(), e.trackers()]);
      const sections: PageSection[] = [];
      if (!e.aria2Info.ok) sections.push({ type: 'notice', tone: 'warn', text: ARIA2_MISSING(e.aria2Info.error) });
      const active = downloads.filter((d) => ['starting', 'metadata', 'downloading'].includes(d.phase));
      sections.push({
        type: 'stats',
        items: [
          { label: 'Downloading', value: active.length },
          { label: 'Speed', value: `${(downloads.reduce((s, d) => s + (d.down || 0), 0) / 1024 / 1024).toFixed(1)} MB/s` },
          { label: 'Finished', value: downloads.filter((d) => d.phase === 'complete' || d.phase === 'seeding').length },
          { label: 'Your trackers', value: trackers.length, hint: 'From the plugin settings; none are built in' },
        ],
      });
      sections.push({
        type: 'form',
        id: 'add',
        title: 'Add a download',
        description: `Saved to ${downloadRoot(api, e.settings())}.`,
        action: 'add',
        submitLabel: 'Download',
        fields: [
          { name: 'magnet', label: 'Magnet link', type: 'textarea', placeholder: 'magnet:?xt=urn:btih:…' },
          { name: 'torrentFile', label: 'Or a .torrent file', type: 'file', accept: '.torrent' },
          { name: 'torrentUrl', label: 'Or a .torrent URL', type: 'url', placeholder: 'https://tracker.example.lan/download/123.torrent' },
          {
            name: 'titleId',
            label: 'When it’s done, add it to',
            type: 'select',
            default: '',
            options: [{ value: '', label: 'Nowhere, just download' }, ...titles.map((t) => ({ value: t.id, label: `${t.title}${t.year ? ` (${t.year})` : ''}` }))],
            hint: 'Files are matched to episodes by name (S01E05, “- 05”, “Episode 5”) and encoded.',
          },
          { name: 'season', label: 'Season (if the file names don’t say)', type: 'number', placeholder: '1' },
        ],
      });
      sections.push({
        type: 'table',
        title: 'Downloads',
        empty: 'Nothing downloading. Add a magnet link or a .torrent above, or follow your tracker’s feed under Subscriptions.',
        columns: [
          { key: 'name', label: 'Name' },
          { key: 'status', label: 'Status', kind: 'status' },
          { key: 'progress', label: 'Progress', kind: 'progress' },
          { key: 'size', label: 'Size', kind: 'bytes', wide: true },
          { key: 'speed', label: 'Speed', kind: 'speed', wide: true },
          { key: 'peers', label: 'Peers', wide: true },
          { key: 'eta', label: 'Time left', kind: 'duration', wide: true },
          { key: 'import', label: 'Library', wide: true },
        ],
        rows: downloads.map((d) => {
          const title = titles.find((t) => t.id === d.titleId);
          const canPause = ['starting', 'metadata', 'downloading', 'seeding'].includes(d.phase);
          return {
            id: d.id,
            tone: PHASE[d.phase].tone,
            cells: {
              name: d.label ? `${d.name} (${d.label})` : d.name,
              status: d.phase === 'error' && d.error ? `Error: ${d.error}` : PHASE[d.phase].label,
              progress: d.total ? Math.min(100, (d.done / d.total) * 100) : 0,
              size: d.total || null,
              speed: d.down || null,
              peers: d.peers || d.seeders ? `${d.peers} (${d.seeders} seeding)` : null,
              eta: eta(d),
              import: title ? `${title.title}: ${d.importMessage ?? (d.importState === 'waiting' ? 'waiting for the download' : '')}` : null,
            },
            actions: [
              ...(canPause ? [{ action: 'pause', label: 'Pause' }] : []),
              ...(d.phase === 'paused' || d.phase === 'error' ? [{ action: 'resume', label: d.phase === 'error' ? 'Retry' : 'Resume' }] : []),
              ...((d.phase === 'complete' || d.phase === 'seeding') && d.titleId && d.importState !== 'done' ? [{ action: 'import', label: 'Import' }] : []),
              { action: 'remove', label: 'Remove', confirm: 'Remove this download from the list? Downloaded files stay.' },
              { action: 'delete', label: 'Delete files', tone: 'danger' as const, confirm: 'Remove this download and delete its files?' },
            ],
          };
        }),
      });
      sections.push({
        type: 'text',
        title: 'Use responsibly',
        body: 'This plugin is for your own private or local tracker, seedbox or home server. It comes with no trackers, sources, indexers or search: it only downloads what you point it at.\n\nYou are responsible for what you download. Only download content you have the right to, and respect copyright and the laws where you live.',
      });
      return sections;
    },
    actions: {
      async add(input) {
        const file = input.torrentFile as { base64?: string } | undefined;
        const season = input.season === '' || input.season == null ? null : Number(input.season);
        const d = await e.add({
          magnet: str(input.magnet) || undefined,
          torrentBase64: file?.base64 || undefined,
          torrentUrl: str(input.torrentUrl) || undefined,
          titleId: str(input.titleId) || null,
          season: Number.isFinite(season) ? season : null,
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
        return { message: r.queued ? `Queued ${r.queued} episode${r.queued === 1 ? '' : 's'} for encoding` : 'No files matched an episode', tone: r.queued ? 'ok' : 'warn' };
      },
      async remove({ rowId }) {
        await e.remove(String(rowId), false);
        return { message: 'Removed from the list' };
      },
      async delete({ rowId }) {
        await e.remove(String(rowId), true);
        return { message: 'Removed and deleted the files' };
      },
    },
  });

  registerSubscriptionsPage(api, e, subs);

  // For scripts and automations (admins only).
  api.registerRoute('GET', '/downloads', async () => ({ downloads: await e.list() }));
  api.registerRoute('POST', '/downloads', async (req) => {
    const b = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const d = await e.add({ magnet: str(b.magnet) || undefined, torrentUrl: str(b.torrentUrl) || undefined, titleId: str(b.titleId) || null, season: typeof b.season === 'number' ? b.season : null });
    return Response.json({ download: d }, { status: 201 });
  });
}

export async function deactivate(): Promise<void> {
  await engine?.stop();
  engine = null;
}
