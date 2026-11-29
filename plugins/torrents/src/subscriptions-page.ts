/**
 * Admin → Plugins → Subscriptions: the list of feed subscriptions, an add/edit form, and a
 * results table that shows either a feed test ("what would download") or a subscription's
 * history. Which subscription is being edited or looked at is kept in the plugin's storage,
 * so the page stays as you left it.
 */
import { ARIA2_MISSING, type Engine } from './engine';
import { hostOf } from './net';
import type { FormField, PageSection, PluginApi, RowAction } from './serikamoe';
import { fromForm, MIN_INTERVAL, type CheckRow, type Subscription, type Subscriptions } from './subscriptions';

interface Focus {
  id: string;
  kind: 'test' | 'history';
  name: string;
  at: string;
  rows?: CheckRow[];
}

const UI_EDIT = 'ui:editing';
const UI_FOCUS = 'ui:focus';

const RESOLUTIONS = [
  { value: '', label: 'Any' },
  { value: '2160', label: '2160p (4K)' },
  { value: '1080', label: '1080p' },
  { value: '720', label: '720p' },
  { value: '480', label: '480p' },
];

function when(iso: string | null): string {
  if (!iso) return 'Never';
  const mins = Math.round((Date.now() - Date.parse(iso)) / 60_000);
  if (mins < 1) return 'Just now';
  if (mins < 60) return `${mins} min ago`;
  if (mins < 48 * 60) return `${Math.round(mins / 60)} h ago`;
  return new Date(iso).toLocaleDateString();
}

function filters(s: Subscription): string {
  const parts = [
    s.groups && `group ${s.groups}`,
    s.contains && `“${s.contains}”`,
    s.regex && 'pattern',
    s.resolution && `${s.resolution}p`,
    s.exclude && `not ${s.exclude}`,
    (s.minMB || s.maxMB) && `${s.minMB ?? 0}–${s.maxMB ?? '∞'} MB`,
  ].filter(Boolean);
  return parts.length ? parts.join(', ') : 'Everything in the feed';
}

function formFields(sub: Subscription | null, titles: Array<{ id: string; title: string; year: number | null }>): FormField[] {
  return [
    { name: 'name', label: 'Name', type: 'text', placeholder: 'My show, weekly', default: sub?.name ?? '' },
    {
      name: 'feedUrl',
      label: 'Feed address',
      type: 'url',
      required: true,
      placeholder: 'http://tracker.example.lan/rss?cat=tv or …/api?t=tvsearch&q=…',
      hint: 'An RSS, Atom or Torznab feed from your own tracker. Put {passkey} where the key goes, or leave it out and fill in the key below.',
      default: sub?.feedUrl ?? '',
    },
    {
      name: 'key',
      label: 'Passkey or API key',
      type: 'password',
      placeholder: sub?.key ? 'Saved (leave blank to keep it)' : 'Optional',
      hint: 'Kept in this plugin’s storage and never shown again.',
    },
    {
      name: 'keyParam',
      label: 'Key goes in',
      type: 'select',
      default: sub?.keyParam ?? 'apikey',
      options: [
        { value: 'apikey', label: '?apikey= (Torznab)' },
        { value: 'passkey', label: '?passkey=' },
        { value: 'key', label: '?key=' },
        { value: 'token', label: '?token=' },
      ],
    },
    { name: 'groups', label: 'Release group', type: 'text', placeholder: 'my-group', hint: 'Only releases from this group. Several: separate with commas.', default: sub?.groups ?? '' },
    { name: 'contains', label: 'Name contains', type: 'text', placeholder: 'My Show', default: sub?.contains ?? '' },
    { name: 'resolution', label: 'Resolution', type: 'select', default: sub?.resolution ? String(sub.resolution) : '', options: RESOLUTIONS },
    { name: 'exclude', label: 'Leave out names with', type: 'text', placeholder: 'sample, preview', hint: 'Separate words with commas.', default: sub?.exclude ?? '' },
    { name: 'regex', label: 'Pattern (advanced)', type: 'text', placeholder: '^\\[my-group\\] My Show - \\d+', hint: 'A regular expression the name must match. Optional.', default: sub?.regex ?? '' },
    { name: 'minMB', label: 'Minimum size (MB)', type: 'number', placeholder: '0', default: sub?.minMB ?? '' },
    { name: 'maxMB', label: 'Maximum size (MB)', type: 'number', placeholder: 'No limit', default: sub?.maxMB ?? '' },
    {
      name: 'titleId',
      label: 'Add downloads to',
      type: 'select',
      default: sub?.titleId ?? '',
      options: [{ value: '', label: 'Nowhere, just download' }, ...titles.map((t) => ({ value: t.id, label: `${t.title}${t.year ? ` (${t.year})` : ''}` }))],
      hint: 'Each episode goes to the matching episode of this title and is encoded.',
    },
    { name: 'season', label: 'Season', type: 'number', placeholder: 'From the name, else 1', default: sub?.season ?? '' },
    {
      name: 'episodeOffset',
      label: 'Episode number offset',
      type: 'number',
      default: sub?.episodeOffset ?? 0,
      hint: 'For releases numbered across seasons: −12 turns episode 13 into episode 1 of this season.',
    },
    { name: 'intervalMinutes', label: 'Check every (minutes)', type: 'number', default: sub?.intervalMinutes ?? 60, hint: `At least ${MIN_INTERVAL}. Weekly episodes are picked up when they appear.` },
    { name: 'replaceReleases', label: 'Replace with newer versions (v2, v3…)', type: 'toggle', default: sub?.replaceReleases ?? true },
    {
      name: 'backfill',
      label: 'Also download what’s already in the feed',
      type: 'toggle',
      default: sub?.backfill ?? false,
      hint: 'Off: only releases posted from now on.',
    },
    { name: 'testOnly', label: 'Only test it (show what would download, save nothing)', type: 'toggle', default: false },
  ];
}

export function registerSubscriptionsPage(api: PluginApi, engine: Engine, subs: Subscriptions): void {
  const focus = async (f: Focus | null) => (f ? api.storage.set(UI_FOCUS, f) : api.storage.delete(UI_FOCUS));
  const requireSub = async (id: unknown) => {
    const sub = await subs.get(String(id));
    if (!sub) throw new Error('That subscription no longer exists');
    return sub;
  };

  api.registerAdminPage({
    id: 'subscriptions',
    title: 'Subscriptions',
    icon: 'activity',
    description: 'Follow your own tracker’s RSS or Torznab feed and download new episodes as they appear.',
    async render() {
      const [list, titles, editingId, current] = await Promise.all([
        subs.list(),
        api.library.listTitles(),
        api.storage.get<string>(UI_EDIT),
        api.storage.get<Focus>(UI_FOCUS),
      ]);
      const editing = editingId ? (list.find((s) => s.id === editingId) ?? null) : null;
      const downloads = await engine.list();
      const sections: PageSection[] = [];
      if (!engine.aria2Info.ok) sections.push({ type: 'notice', tone: 'warn', text: ARIA2_MISSING(engine.aria2Info.error) });

      const week = Date.now() - 7 * 86400_000;
      sections.push({
        type: 'stats',
        items: [
          { label: 'Subscriptions', value: list.length },
          { label: 'Active', value: list.filter((s) => !s.paused).length },
          { label: 'Downloaded this week', value: downloads.filter((d) => d.subscriptionId && Date.parse(d.createdAt) > week).length },
          { label: 'With problems', value: list.filter((s) => s.lastError).length },
        ],
      });

      sections.push({
        type: 'table',
        title: 'Subscriptions',
        empty: 'No subscriptions yet. Add your tracker’s feed below.',
        columns: [
          { key: 'name', label: 'Name' },
          { key: 'status', label: 'Status', kind: 'status' },
          { key: 'target', label: 'Goes to' },
          { key: 'filters', label: 'Filters', wide: true },
          { key: 'feed', label: 'Feed', wide: true },
          { key: 'checked', label: 'Last check', wide: true },
        ],
        rows: list.map((s) => {
          const title = titles.find((t) => t.id === s.titleId);
          const actions: RowAction[] = [
            { action: 'check', label: 'Check now' },
            { action: 'test', label: 'Test' },
            { action: 'history', label: 'History' },
            { action: 'edit', label: 'Edit' },
            s.paused ? { action: 'resume', label: 'Resume' } : { action: 'pause', label: 'Pause' },
            { action: 'delete', label: 'Delete', tone: 'danger', confirm: `Delete “${s.name}”? Its downloads stay.` },
          ];
          let feed = '';
          try {
            feed = hostOf(s.feedUrl.replace(/\{passkey\}/g, 'x'));
          } catch {
            /* stays empty */
          }
          return {
            id: s.id,
            tone: s.lastError ? 'error' : s.paused ? 'warn' : 'ok',
            cells: {
              name: s.name,
              status: s.lastError ? `Error: ${s.lastError}` : s.paused ? 'Paused' : `Every ${s.intervalMinutes} min`,
              target: title ? `${title.title}${s.season != null ? `, season ${s.season}` : ''}` : 'Download only',
              filters: filters(s),
              feed,
              checked: when(s.lastCheckedAt),
            },
            actions,
          };
        }),
      });

      if (current) {
        if (current.kind === 'test') {
          const matches = (current.rows ?? []).filter((r) => r.tone === 'ok').length;
          sections.push({
            type: 'table',
            title: `Test: ${current.name} (${matches} would download)`,
            empty: 'The feed is empty, or has no items with a .torrent or magnet link.',
            columns: [
              { key: 'title', label: 'Release' },
              { key: 'result', label: 'Result', kind: 'status' },
              { key: 'episode', label: 'Episode', wide: true },
              { key: 'size', label: 'Size', kind: 'bytes', wide: true },
            ],
            rows: (current.rows ?? []).slice(-100).reverse().map((r, i) => ({ id: String(i), tone: r.tone, cells: { title: r.title, result: r.result, episode: r.episode, size: r.size } })),
          });
        } else {
          const history = await subs.history(current.id);
          sections.push({
            type: 'table',
            title: `History: ${current.name}`,
            empty: 'Nothing has happened yet. Releases that match will show up here.',
            columns: [
              { key: 'at', label: 'When', kind: 'date' },
              { key: 'title', label: 'Release' },
              { key: 'outcome', label: 'What happened', kind: 'status' },
              { key: 'detail', label: 'Details', wide: true },
            ],
            rows: history.map((h, i) => ({
              id: String(i),
              tone: h.outcome === 'downloaded' ? 'ok' : h.outcome === 'error' ? 'error' : 'info',
              cells: { at: h.at, title: h.title, outcome: h.outcome === 'downloaded' ? 'Downloaded' : h.outcome === 'error' ? 'Failed' : 'Skipped', detail: h.detail },
            })),
          });
        }
        sections.push({ type: 'actions', buttons: [{ action: 'closeFocus', label: current.kind === 'test' ? 'Close the test' : 'Close the history' }] });
      }

      sections.push({
        type: 'form',
        // A new id per subscription, so the form starts from that subscription's values.
        id: editing ? `edit-${editing.id}` : 'new',
        title: editing ? `Edit “${editing.name}”` : 'Add a subscription',
        description: 'Releases are matched by name: S01E05, “ - 05” and “E05” are understood, and v2 re-releases can replace v1.',
        action: 'save',
        submitLabel: editing ? 'Save changes' : 'Add subscription',
        fields: formFields(editing, titles),
      });
      if (editing) sections.push({ type: 'actions', buttons: [{ action: 'cancelEdit', label: 'Stop editing' }] });

      sections.push({
        type: 'text',
        title: 'How it works',
        body: 'Each subscription reads a feed from your own tracker on its interval, picks the releases that pass its filters, and downloads each episode once. When the download finishes, the episode’s video goes to the title you chose and is encoded. If that episode isn’t in the title yet, it waits and is added as soon as it is.\n\nFeeds and .torrent files are only fetched from your feed’s own host and the hosts listed under Allowed hosts in the plugin’s settings.',
      });
      return sections;
    },
    actions: {
      async save(input) {
        const editingId = await api.storage.get<string>(UI_EDIT);
        const fields = fromForm(input);
        if (input.testOnly === true) {
          const prev = editingId ? await subs.get(editingId) : undefined;
          const draft: Subscription = {
            ...(prev ?? ({ id: `draft-${Date.now()}`, primed: false, paused: false, createdAt: new Date().toISOString(), lastCheckedAt: null, lastError: null } as Subscription)),
            ...fields,
            key: fields.key || prev?.key || '',
          } as Subscription;
          if (!draft.feedUrl) throw new Error('Enter the feed address from your tracker');
          const rows = await subs.check(draft, { dryRun: true });
          await focus({ id: draft.id, kind: 'test', name: draft.name || 'New subscription', at: new Date().toISOString(), rows });
          const n = rows.filter((r) => r.tone === 'ok').length;
          // ok: false keeps the form filled in.
          return { ok: false, tone: 'info', message: `${rows.length} item${rows.length === 1 ? '' : 's'} in the feed, ${n} would download. Nothing was saved.` };
        }
        const sub = await subs.save({ ...fields, id: editingId || undefined });
        await api.storage.delete(UI_EDIT);
        return { message: editingId ? `Saved “${sub.name}”` : `Added “${sub.name}”. It’s checked within a minute.` };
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
        const started = rows.filter((r) => r.result === 'Downloading').length;
        const failed = rows.filter((r) => r.tone === 'error');
        await focus({ id: sub.id, kind: 'history', name: sub.name, at: new Date().toISOString() });
        if (failed.length) {
          const first = failed[0].result.replace(/^Failed: /, '').replace(/[.\s]+$/, '');
          return {
            message: `${started ? `Started ${started}, but ` : ''}${failed.length} couldn’t be downloaded: ${first}${failed.length > 1 ? ' (see the history)' : ''}. They’re tried again on the next check.`,
            tone: started ? 'warn' : 'error',
          };
        }
        return { message: started ? `Started ${started} download${started === 1 ? '' : 's'}` : 'Nothing new to download', tone: started ? 'ok' : 'info' };
      },
      async test({ rowId }) {
        const sub = await requireSub(rowId);
        const rows = await subs.check(sub, { dryRun: true });
        await focus({ id: sub.id, kind: 'test', name: sub.name, at: new Date().toISOString(), rows });
        return { message: `${rows.filter((r) => r.tone === 'ok').length} would download now`, tone: 'info' };
      },
      async history({ rowId }) {
        const sub = await requireSub(rowId);
        await focus({ id: sub.id, kind: 'history', name: sub.name, at: new Date().toISOString() });
      },
      async closeFocus() {
        await focus(null);
      },
      async pause({ rowId }) {
        await subs.setPaused(String(rowId), true);
        return { message: 'Paused' };
      },
      async resume({ rowId }) {
        await subs.setPaused(String(rowId), false);
        return { message: 'Resumed' };
      },
      async delete({ rowId }) {
        await subs.remove(String(rowId));
        if ((await api.storage.get<string>(UI_EDIT)) === rowId) await api.storage.delete(UI_EDIT);
        if ((await api.storage.get<Focus>(UI_FOCUS))?.id === rowId) await focus(null);
        return { message: 'Deleted' };
      },
    },
  });
}
