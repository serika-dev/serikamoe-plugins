/**
 * SerikaMoe plugin API v1 types (from SerikaMoe's src/lib/plugins/types.ts and
 * ui-schema.ts; see its docs/plugins.md). Types only: nothing here ends up in the bundle.
 */

export type Tone = 'info' | 'ok' | 'warn' | 'error';

export interface FormField {
  name: string;
  label: string;
  type: 'text' | 'textarea' | 'number' | 'password' | 'url' | 'select' | 'toggle' | 'file';
  placeholder?: string;
  hint?: string;
  required?: boolean;
  options?: Array<{ value: string; label: string }>;
  accept?: string;
  default?: string | number | boolean;
}

export type CellKind = 'text' | 'progress' | 'bytes' | 'speed' | 'date' | 'duration' | 'status';

export interface RowAction {
  action: string;
  label: string;
  tone?: 'default' | 'danger';
  confirm?: string;
}

export type PageSection =
  | { type: 'text'; title?: string; body: string }
  | { type: 'notice'; tone: Tone; text: string }
  | { type: 'stats'; items: Array<{ label: string; value: string | number; hint?: string }> }
  | { type: 'form'; id: string; title?: string; description?: string; fields: FormField[]; submitLabel?: string; action: string }
  | {
      type: 'table';
      title?: string;
      columns: Array<{ key: string; label: string; kind?: CellKind; wide?: boolean }>;
      rows: Array<{ id: string; cells: Record<string, string | number | null>; tone?: Tone; actions?: RowAction[] }>;
      empty?: string;
    }
  | { type: 'actions'; buttons: Array<RowAction & { primary?: boolean }> };

export interface ActionResult {
  ok?: boolean;
  message?: string;
  tone?: Tone;
}

export interface ActionContext {
  user: { id: string; username: string; role: string };
}

export interface HookEvents {
  'title.added': { titleId: string; source: string };
  'title.deleted': { titleId: string };
  'media.queued': { mediaId: string; episodeId: string; sourcePath: string };
  'media.ready': { mediaId: string; episodeId: string };
  'media.failed': { mediaId: string; episodeId: string; error: string };
  'library.scanned': { libraryId: string; kind: string; added: number; removed: number };
  'user.created': { userId: string; username: string };
  'playback.progress': { userId: string; episodeId: string; position: number; duration: number; completed: boolean };
}

export interface RouteContext {
  params: Record<string, string>;
  url: URL;
  user: { id: string; username: string; role: string } | null;
}

export interface PluginApi {
  readonly apiVersion: number;
  readonly serikamoeVersion: string;
  readonly plugin: { id: string; name: string; version: string };
  readonly paths: { media: string; data: string; temp: string; plugin: string };
  on<K extends keyof HookEvents>(event: K, handler: (payload: HookEvents[K]) => void | Promise<void>): void;
  registerRoute(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    handler: (req: Request, ctx: RouteContext) => unknown,
    opts?: { auth?: 'admin' | 'user' | 'public' },
  ): void;
  registerAdminPage(page: {
    id: string;
    title: string;
    icon?: string;
    description?: string;
    refreshMs?: number;
    render(ctx: ActionContext): PageSection[] | Promise<PageSection[]>;
    actions?: Record<string, (input: Record<string, unknown>, ctx: ActionContext) => ActionResult | void | Promise<ActionResult | void>>;
  }): void;
  schedule(intervalMs: number, fn: () => void | Promise<void>): void;
  log(...args: unknown[]): void;
  settings: {
    get<T extends Record<string, unknown> = Record<string, unknown>>(): T;
    onChange(fn: (settings: Record<string, unknown>) => void | Promise<void>): void;
  };
  storage: {
    get<T = unknown>(key: string): Promise<T | undefined>;
    set(key: string, value: unknown): Promise<void>;
    delete(key: string): Promise<void>;
    list<T = unknown>(prefix?: string): Promise<Array<{ key: string; value: T }>>;
  };
  library: {
    listTitles(): Promise<Array<{ id: string; title: string; kind: 'series' | 'movie'; year: number | null }>>;
    getTitle(id: string): Promise<{ id: string; title: string; kind: 'series' | 'movie'; year: number | null } | null>;
    getEpisodes(titleId: string): Promise<Array<{ id: string; season: number; number: number; name: string | null; status: string | null }>>;
    createTitle(input: { title: string; kind: 'series' | 'movie'; episodes?: number }): Promise<string>;
    queueEncode(episodeId: string, filePath: string): Promise<string>;
    importFolder(titleId: string, folder: string, opts?: { season?: number }): Promise<{ queued: Array<{ file: string; season: number; episode: number }>; unmatched: string[] }>;
  };
}
