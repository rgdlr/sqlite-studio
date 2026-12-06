import type {
  CellValue,
  DbMeta,
  RowFilter,
  SchemaSnapshot,
  TableSchema,
  ViewInfo,
} from '../../shared/types.js';
import * as api from './api.js';
import { cellValueToFilterString } from './filter-utils.js';

export type StudioTab = 'data' | 'structure' | 'sql' | 'import' | 'info';
export type ThemeMode = 'light' | 'dark';

export interface ConfirmRequest {
  title: string;
  message: string;
  sql?: string | null;
  confirmLabel?: string;
  danger?: boolean;
  rebuilt?: boolean;
  onConfirm: () => Promise<void> | void;
}

const THEME_STORAGE_KEY = 'sqlite-studio-theme';

function detectInitialTheme(): ThemeMode {
  if (typeof window === 'undefined') return 'dark';
  const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
  if (stored === 'light' || stored === 'dark') return stored;
  return window.matchMedia?.('(prefers-color-scheme: light)').matches
    ? 'light'
    : 'dark';
}

function applyTheme(mode: ThemeMode): void {
  if (typeof document === 'undefined') return;
  document.documentElement.dataset.theme = mode;
  document.documentElement.classList.toggle('dark', mode === 'dark');
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, mode);
  } catch {
    // Ignore storage errors in restricted contexts
  }
}

class StudioState {
  meta = $state<DbMeta | null>(null);
  schema = $state<SchemaSnapshot | null>(null);
  activeTable = $state<string | null>(null);
  activeObjectKind = $state<'table' | 'view'>('table');
  activeTab = $state<StudioTab>('data');
  theme = $state<ThemeMode>(detectInitialTheme());
  includeInternal = $state(false);
  loading = $state(false);
  error = $state<string | null>(null);
  toast = $state<{ message: string; kind: 'info' | 'success' | 'error' } | null>(null);

  pendingFilters = $state<RowFilter[] | null>(null);
  modal = $state<null | 'db' | 'create-table' | 'create-view'>(null);
  confirm = $state<ConfirmRequest | null>(null);

  private toastTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    applyTheme(this.theme);
  }

  get activeTableSchema(): TableSchema | null {
    if (!this.schema || !this.activeTable || this.activeObjectKind !== 'table') {
      return null;
    }
    return this.schema.tables.find((t) => t.name === this.activeTable) ?? null;
  }

  get activeViewSchema(): ViewInfo | null {
    if (!this.schema || !this.activeTable || this.activeObjectKind !== 'view') {
      return null;
    }
    return this.schema.views.find((v) => v.name === this.activeTable) ?? null;
  }

  get isReadonly(): boolean {
    return this.meta?.readonly ?? false;
  }

  toggleTheme(): void {
    this.theme = this.theme === 'dark' ? 'light' : 'dark';
    applyTheme(this.theme);
  }

  showToast(message: string, kind: 'info' | 'success' | 'error' = 'info'): void {
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toast = { message, kind };
    this.toastTimer = setTimeout(() => {
      this.toast = null;
    }, 3500);
  }

  private syncActiveObject(preferredName?: string | null): void {
    if (!this.schema) {
      this.activeTable = null;
      return;
    }
    const target = preferredName ?? this.activeTable;
    if (target) {
      const tableMatch = this.schema.tables.find((t) => t.name === target);
      if (tableMatch) {
        this.activeTable = tableMatch.name;
        this.activeObjectKind = 'table';
        return;
      }
      const viewMatch = this.schema.views.find((v) => v.name === target);
      if (viewMatch) {
        this.activeTable = viewMatch.name;
        this.activeObjectKind = 'view';
        return;
      }
    }

    if (this.schema.tables.length > 0) {
      this.activeTable = this.schema.tables[0].name;
      this.activeObjectKind = 'table';
    } else if (this.schema.views.length > 0) {
      this.activeTable = this.schema.views[0].name;
      this.activeObjectKind = 'view';
    } else {
      this.activeTable = null;
      this.activeObjectKind = 'table';
    }
  }

  async loadSchema(preferredObject?: string | null): Promise<void> {
    if (!this.meta?.activePath) {
      this.schema = null;
      this.activeTable = null;
      return;
    }
    const snap = await api.getSchema(this.includeInternal);
    this.schema = snap;
    this.syncActiveObject(preferredObject);
  }

  async loadAll(preferredObject?: string | null): Promise<void> {
    this.loading = true;
    this.error = null;
    try {
      this.meta = await api.getMeta();
      await this.loadSchema(preferredObject);
    } catch (err) {
      this.error = err instanceof Error ? err.message : 'Failed to load database state';
    } finally {
      this.loading = false;
    }
  }

  async selectDatabase(
    action: 'switch' | 'open' | 'create',
    dbPath: string,
  ): Promise<void> {
    this.loading = true;
    this.error = null;
    try {
      this.meta = await api.selectDatabase(action, dbPath);
      this.activeTable = null;
      this.pendingFilters = null;
      await this.loadSchema();
      if (this.activeTab === 'info' && this.meta.activePath) {
        // Keep info tab if user is inspecting diagnostics
      } else {
        this.activeTab = 'data';
      }
      this.modal = null;
      this.showToast(`Switched to ${dbPath}`, 'success');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to select database';
      this.error = msg;
      this.showToast(msg, 'error');
      throw err;
    } finally {
      this.loading = false;
    }
  }

  selectObject(name: string, kind?: 'table' | 'view'): void {
    const resolvedKind =
      kind ??
      (this.schema?.views.some((v) => v.name === name) ? 'view' : 'table');
    this.activeTable = name;
    this.activeObjectKind = resolvedKind;
    this.pendingFilters = null;
    if (this.activeTab !== 'data' && this.activeTab !== 'structure') {
      this.activeTab = 'data';
    }
  }

  setTab(tab: StudioTab): void {
    this.activeTab = tab;
  }

  jumpToFkTarget(
    targetTable: string,
    targetColumn: string,
    value: CellValue,
  ): void {
    this.pendingFilters =
      value === null
        ? [{ column: targetColumn, op: 'IS NULL' }]
        : [
            {
              column: targetColumn,
              op: '=',
              value: cellValueToFilterString(value),
            },
          ];
    this.activeTable = targetTable;
    this.activeObjectKind = 'table';
    this.activeTab = 'data';
  }

  consumePendingFilters(): RowFilter[] | null {
    const next = this.pendingFilters;
    this.pendingFilters = null;
    return next;
  }

  requestConfirm(req: ConfirmRequest): void {
    this.confirm = req;
  }

  closeConfirm(): void {
    this.confirm = null;
  }
}

export const studio = new StudioState();
