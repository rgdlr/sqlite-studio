<script lang="ts">
  import { untrack } from 'svelte';
  import type { DbDiagnostics } from '../../shared/types.js';
  import * as api from '../lib/api.js';
  import { parseCsvPreview } from '../lib/csv.js';
  import { studio } from '../lib/state.svelte.js';
  import Icon from './Icon.svelte';

  let {
    mode,
    onImported,
    onClose,
  }: {
    mode: 'import' | 'info';
    onImported?: () => void;
    onClose?: () => void;
  } = $props();

  // Import state
  let importFormat = $state<'csv' | 'json'>('csv');
  let importContent = $state('');
  let targetMode = $state<'existing' | 'new'>('existing');
  let existingTable = $state('');
  let newTableName = $state('');
  let emptyStringAsNull = $state(true);
  let columnMap = $state<Record<string, string>>({});
  let reviewTab = $state<'mapping' | 'preview'>('mapping');
  let importing = $state(false);
  let importError = $state<string | null>(null);
  let importResult = $state<{ inserted: number; table: string } | null>(null);

  // Info / Maintenance state
  let diagnostics = $state<DbDiagnostics | null>(null);
  let infoLoading = $state(false);
  let infoError = $state<string | null>(null);
  let maintBusy = $state<string | null>(null);
  let maintResult = $state<{ action: string; ok: boolean; detail: string } | null>(null);

  $effect(() => {
    const tables = studio.schema?.tables ?? [];
    const activeTbl = studio.activeTable;
    const activeKind = studio.activeObjectKind;
    untrack(() => {
      if (!existingTable || !tables.some((t) => t.name === existingTable)) {
        existingTable =
          activeKind === 'table' && activeTbl
            ? activeTbl
            : (tables[0]?.name ?? '');
      }
      if (tables.length === 0) {
        targetMode = 'new';
      }
    });
  });

  $effect(() => {
    if (mode === 'info' && studio.meta?.activePath) {
      void loadDiagnostics();
    }
  });

  let preview = $derived.by((): {
    headers: string[];
    rows: string[][];
    totalRows: number;
    error: string | null;
  } => {
    if (!importContent.trim()) {
      return { headers: [], rows: [], totalRows: 0, error: null };
    }
    if (importFormat === 'csv') {
      const res = parseCsvPreview(importContent, 10);
      return { ...res, error: null };
    }
    try {
      const parsed: unknown = JSON.parse(importContent);
      if (!Array.isArray(parsed)) {
        return { headers: [], rows: [], totalRows: 0, error: 'JSON must be an array of objects' };
      }
      const headerSet = new Set<string>();
      for (const item of parsed) {
        if (typeof item !== 'object' || item === null || Array.isArray(item)) {
          return { headers: [], rows: [], totalRows: 0, error: 'Each JSON item must be an object' };
        }
        for (const k of Object.keys(item)) headerSet.add(k);
      }
      const headers = Array.from(headerSet);
      const rows = parsed.slice(0, 10).map((obj) =>
        headers.map((h) => {
          const val = (obj as Record<string, unknown>)[h];
          if (val === null || val === undefined) return '';
          return typeof val === 'object' ? JSON.stringify(val) : String(val);
        }),
      );
      return { headers, rows, totalRows: parsed.length, error: null };
    } catch (err) {
      return {
        headers: [],
        rows: [],
        totalRows: 0,
        error: err instanceof Error ? err.message : 'Invalid JSON',
      };
    }
  });

  let existingCols = $derived(
    (studio.schema?.tables.find((t) => t.name === existingTable)?.columns ?? [])
      .filter((c) => c.hidden === 0)
      .map((c) => c.name),
  );

  // Sync default identity mappings when preview headers change
  $effect(() => {
    const headers = preview.headers;
    untrack(() => {
      const next: Record<string, string> = {};
      for (const h of headers) {
        next[h] = Object.hasOwn(columnMap, h) ? columnMap[h] : h;
      }
      columnMap = next;
    });
  });

  function handleFileUpload(e: Event) {
    const file = (e.currentTarget as HTMLInputElement).files?.[0];
    if (!file) return;
    if (file.name.toLowerCase().endsWith('.json')) {
      importFormat = 'json';
    } else if (file.name.toLowerCase().endsWith('.csv')) {
      importFormat = 'csv';
    }
    if (!newTableName.trim()) {
      newTableName = file.name.replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9_]/g, '_') || 'imported';
    }
    const reader = new FileReader();
    reader.onload = () => {
      importContent = typeof reader.result === 'string' ? reader.result : '';
      importResult = null;
      importError = null;
    };
    reader.readAsText(file);
  }

  async function executeImport() {
    const target = targetMode === 'new' ? newTableName.trim() : existingTable;
    if (!target || !importContent.trim()) return;
    importing = true;
    importError = null;
    importResult = null;
    try {
      const res = await api.importData(target, {
        format: importFormat,
        content: importContent,
        createTable: targetMode === 'new',
        columnMap,
        emptyStringAsNull,
      });
      importResult = res;
      await studio.loadSchema(res.table);
      studio.showToast(`Imported ${res.inserted} rows into "${res.table}"`, 'success');
      onImported?.();
    } catch (err) {
      importError = err instanceof Error ? err.message : 'Import failed';
    } finally {
      importing = false;
    }
  }

  async function loadDiagnostics() {
    infoLoading = true;
    infoError = null;
    try {
      diagnostics = await api.getDiagnostics();
    } catch (err) {
      infoError = err instanceof Error ? err.message : 'Failed to load diagnostics';
    } finally {
      infoLoading = false;
    }
  }

  async function handleMaintenance(action: api.MaintenanceAction) {
    maintBusy = action;
    infoError = null;
    try {
      const res = await api.runMaintenance(action);
      maintResult = { action, ...res };
      await loadDiagnostics();
      if (action !== 'integrity_check') {
        await studio.loadSchema();
      }
      studio.showToast(`${action}: ${res.detail}`, res.ok ? 'success' : 'error');
    } catch (err) {
      infoError = err instanceof Error ? err.message : 'Maintenance action failed';
    } finally {
      maintBusy = null;
    }
  }

  function formatBytes(bytes: number | null): string {
    if (bytes === null) return 'N/A';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }
</script>

{#if mode === 'import'}
  <div class="flex-1 overflow-y-auto px-5 py-4 space-y-5 text-xs">
    <div class="space-y-2">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <span class="text-[11px] font-medium" style="color: var(--muted);">Source Data</span>
        <div class="flex items-center gap-2">
          <div
            class="grid grid-cols-2 p-0.5 rounded-md border"
            style="background: var(--surface-2); border-color: var(--border);"
          >
            <button
              type="button"
              onclick={() => (importFormat = 'csv')}
              class="h-6 px-2.5 rounded text-[11px] font-medium cursor-pointer"
              style={importFormat === 'csv'
                ? 'background: var(--surface); color: var(--text); box-shadow: 0 1px 2px rgba(0,0,0,0.12);'
                : 'color: var(--muted);'}
            >
              CSV
            </button>
            <button
              type="button"
              onclick={() => (importFormat = 'json')}
              class="h-6 px-2.5 rounded text-[11px] font-medium cursor-pointer"
              style={importFormat === 'json'
                ? 'background: var(--surface); color: var(--text); box-shadow: 0 1px 2px rgba(0,0,0,0.12);'
                : 'color: var(--muted);'}
            >
              JSON
            </button>
          </div>

          <label class="h-7 px-2.5 rounded-md border flex items-center gap-1.5 text-[11px] font-medium cursor-pointer transition-colors hover:border-[var(--muted)]" style="background: var(--surface-2); border-color: var(--border);">
            <Icon name="upload" size={12} />
            <span>Upload File</span>
            <input type="file" accept=".csv,.json,text/csv,application/json" onchange={handleFileUpload} class="hidden" />
          </label>

          {#if importContent}
            <button
              type="button"
              onclick={() => {
                importContent = '';
                importError = null;
                importResult = null;
              }}
              class="h-7 px-2 rounded-md border text-[11px] cursor-pointer transition-colors hover:border-[var(--muted)]"
              style="background: var(--surface-2); border-color: var(--border); color: var(--muted);"
            >
              Clear
            </button>
          {/if}
        </div>
      </div>

      <textarea
        bind:value={importContent}
        rows="6"
        placeholder={importFormat === 'csv' ? 'id,name\n1,Alice\n2,Bob' : '[{"id": 1, "name": "Alice"}]'}
        class="w-full p-3 rounded-lg border font-mono-code text-xs outline-none transition-colors focus:border-[var(--accent)]"
        style="background: var(--surface-2); border-color: var(--border); color: var(--text);"
      ></textarea>
    </div>

    <div class="space-y-3">
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div class="flex flex-col gap-1.5">
          <span class="text-[11px] font-medium" style="color: var(--muted);">Destination</span>
          <div
            class="grid grid-cols-2 p-0.5 rounded-md border"
            style="background: var(--surface-2); border-color: var(--border);"
          >
            <button
              type="button"
              disabled={(studio.schema?.tables.length ?? 0) === 0}
              onclick={() => (targetMode = 'existing')}
              class="h-7 px-3 rounded font-medium cursor-pointer disabled:opacity-40"
              style={targetMode === 'existing'
                ? 'background: var(--surface); color: var(--text); box-shadow: 0 1px 2px rgba(0,0,0,0.12);'
                : 'color: var(--muted);'}
            >
              Existing Table
            </button>
            <button
              type="button"
              onclick={() => (targetMode = 'new')}
              class="h-7 px-3 rounded font-medium cursor-pointer"
              style={targetMode === 'new'
                ? 'background: var(--surface); color: var(--text); box-shadow: 0 1px 2px rgba(0,0,0,0.12);'
                : 'color: var(--muted);'}
            >
              New Table
            </button>
          </div>
        </div>

        <label class="flex flex-col gap-1.5">
          <span class="text-[11px] font-medium" style="color: var(--muted);">
            {targetMode === 'existing' ? 'Target Table' : 'New Table Name'}
          </span>
          {#if targetMode === 'existing'}
            <select bind:value={existingTable} class="st-input">
              {#each studio.schema?.tables ?? [] as t (t.name)}
                <option value={t.name}>{t.name}</option>
              {/each}
            </select>
          {:else}
            <input
              type="text"
              bind:value={newTableName}
              placeholder="e.g. imported_rows"
              class="st-input font-mono-code"
            />
          {/if}
        </label>
      </div>

      <label class="inline-flex items-center gap-2 cursor-pointer">
        <input type="checkbox" bind:checked={emptyStringAsNull} />
        <span>Treat empty <code class="font-mono-code">""</code> as <code class="font-mono-code">NULL</code></span>
      </label>
    </div>

    {#if preview.headers.length > 0 && !preview.error}
      <div class="space-y-2.5">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <span class="text-[11px] font-medium" style="color: var(--muted);">
            {reviewTab === 'mapping' ? 'Column Mapping' : `Row Preview (${preview.rows.length} of ${preview.totalRows})`}
          </span>
          <div
            class="grid grid-cols-2 p-0.5 rounded-md border"
            style="background: var(--surface-2); border-color: var(--border);"
          >
            <button
              type="button"
              onclick={() => (reviewTab = 'mapping')}
              class="h-6 px-2.5 rounded text-[11px] font-medium cursor-pointer"
              style={reviewTab === 'mapping'
                ? 'background: var(--surface); color: var(--text); box-shadow: 0 1px 2px rgba(0,0,0,0.12);'
                : 'color: var(--muted);'}
            >
              Mapping ({preview.headers.length})
            </button>
            <button
              type="button"
              disabled={preview.rows.length === 0}
              onclick={() => (reviewTab = 'preview')}
              class="h-6 px-2.5 rounded text-[11px] font-medium cursor-pointer disabled:opacity-40"
              style={reviewTab === 'preview'
                ? 'background: var(--surface); color: var(--text); box-shadow: 0 1px 2px rgba(0,0,0,0.12);'
                : 'color: var(--muted);'}
            >
              Preview ({preview.rows.length})
            </button>
          </div>
        </div>

        {#if reviewTab === 'mapping'}
          <div class="overflow-x-auto rounded-lg border" style="border-color: var(--border);">
            <table class="w-full text-left border-collapse">
              <thead>
                <tr class="border-b text-[11px]" style="border-color: var(--border); background: var(--surface-2); color: var(--muted);">
                  <th class="px-3 py-2 font-medium">Source</th>
                  <th class="px-3 py-2 font-medium">Sample</th>
                  <th class="px-3 py-2 font-medium">Target Column</th>
                  <th class="px-3 py-2 font-medium text-center">Skip</th>
                </tr>
              </thead>
              <tbody>
                {#each preview.headers as h, idx (idx)}
                  {@const skipped = columnMap[h] === ''}
                  <tr
                    class="border-b last:border-b-0 transition-opacity"
                    class:opacity-45={skipped}
                    style="border-color: var(--border);"
                  >
                    <td class="px-3 py-2 font-mono-code">{h}</td>
                    <td class="px-3 py-2 font-mono-code max-w-40 truncate" style="color: var(--muted);">
                      {preview.rows[0]?.[idx] ?? '—'}
                    </td>
                    <td class="px-3 py-1.5">
                      {#if targetMode === 'existing' && existingCols.length > 0}
                        <select
                          disabled={skipped}
                          value={columnMap[h] ?? h}
                          onchange={(e) => (columnMap = { ...columnMap, [h]: (e.currentTarget as HTMLSelectElement).value })}
                          class="st-input !h-7 font-mono-code text-[11px] disabled:opacity-40"
                        >
                          <option value={h}>{h}</option>
                          {#each existingCols as ec (ec)}
                            {#if ec !== h}
                              <option value={ec}>{ec}</option>
                            {/if}
                          {/each}
                        </select>
                      {:else}
                        <input
                          type="text"
                          disabled={skipped}
                          value={columnMap[h] ?? h}
                          oninput={(e) => (columnMap = { ...columnMap, [h]: (e.currentTarget as HTMLInputElement).value })}
                          class="st-input !h-7 font-mono-code text-[11px] disabled:opacity-40"
                        />
                      {/if}
                    </td>
                    <td class="px-3 py-2 text-center">
                      <input
                        type="checkbox"
                        checked={skipped}
                        onchange={(e) => {
                          const checked = (e.currentTarget as HTMLInputElement).checked;
                          columnMap = { ...columnMap, [h]: checked ? '' : h };
                        }}
                      />
                    </td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        {:else if preview.rows.length > 0}
          <div class="overflow-x-auto max-h-56 rounded-lg border" style="border-color: var(--border);">
            <table class="w-full text-left border-collapse">
              <thead>
                <tr class="border-b text-[11px]" style="border-color: var(--border); background: var(--surface-2); color: var(--muted);">
                  {#each preview.headers as h, ci (ci)}
                    <th class="px-3 py-2 font-mono-code font-medium whitespace-nowrap">{h}</th>
                  {/each}
                </tr>
              </thead>
              <tbody>
                {#each preview.rows as r, ri (ri)}
                  <tr class="border-b last:border-b-0" style="border-color: var(--border);">
                    {#each preview.headers as _, ci (ci)}
                      <td class="px-3 py-1.5 font-mono-code whitespace-nowrap max-w-48 truncate">{r[ci] ?? ''}</td>
                    {/each}
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        {/if}
      </div>
    {/if}
  </div>

  <div class="st-modal-foot text-xs !justify-between">
    <div class="min-w-0 truncate text-[11px]">
      {#if importError}
        <span class="font-medium" style="color: var(--danger);">{importError}</span>
      {:else if preview.error}
        <span class="font-medium" style="color: var(--danger);">{preview.error}</span>
      {:else if importResult}
        <span class="font-medium" style="color: var(--success);">
          Inserted {importResult.inserted} row{importResult.inserted === 1 ? '' : 's'} into "{importResult.table}".
        </span>
      {:else if preview.headers.length > 0}
        <span style="color: var(--muted);">
          {preview.headers.length} column{preview.headers.length === 1 ? '' : 's'} · {preview.totalRows} row{preview.totalRows === 1 ? '' : 's'}
        </span>
      {:else}
        <span style="color: var(--muted);">Paste or upload CSV/JSON</span>
      {/if}
    </div>

    <div class="flex items-center gap-2 shrink-0">
      {#if onClose}
        <button
          type="button"
          onclick={onClose}
          class="h-8 px-3 rounded-md border cursor-pointer"
          style="background: var(--surface); border-color: var(--border);"
        >
          Cancel
        </button>
      {/if}
      <button
        type="button"
        disabled={studio.isReadonly || importing || !importContent.trim() || !!preview.error || (targetMode === 'new' ? !newTableName.trim() : !existingTable)}
        onclick={executeImport}
        class="h-8 px-4 rounded-md font-semibold cursor-pointer disabled:opacity-40"
        style="background: var(--accent); color: var(--accent-fg);"
      >
        {importing
          ? 'Importing...'
          : preview.totalRows > 0
            ? `Import ${preview.totalRows} row${preview.totalRows === 1 ? '' : 's'}`
            : 'Import Data'}
      </button>
    </div>
  </div>
{:else}
  <div class="flex-1 overflow-y-auto p-5 text-xs">
    <div class="max-w-4xl space-y-8">
    <!-- Info & Maintenance View -->
    <section class="rounded-lg border p-4 space-y-4" style="background: var(--surface); border-color: var(--border);">
      <div class="flex items-center justify-between">
        <div class="flex items-center gap-2">
          <Icon name="info" size={15} />
          <h2 class="text-sm font-semibold">Database Diagnostics</h2>
        </div>
        <button
          type="button"
          disabled={infoLoading}
          onclick={loadDiagnostics}
          class="h-8 px-2.5 rounded-md border flex items-center gap-1.5 cursor-pointer"
          style="background: var(--surface-2); border-color: var(--border);"
        >
          <Icon name="refresh" size={12} />
          <span>Refresh</span>
        </button>
      </div>

      {#if infoError}
        <p style="color: var(--danger);">{infoError}</p>
      {/if}

      {#if diagnostics}
        <div class="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
          <div class="p-2.5 rounded-md border col-span-2 sm:col-span-3 lg:col-span-4 space-y-0.5" style="background: var(--surface-2); border-color: var(--border);">
            <div class="text-[11px]" style="color: var(--muted);">Database Path</div>
            <div class="font-mono-code truncate" title={diagnostics.path}>{diagnostics.path}</div>
          </div>
          <div class="p-2.5 rounded-md border space-y-0.5" style="background: var(--surface-2); border-color: var(--border);">
            <div class="text-[11px]" style="color: var(--muted);">File Size</div>
            <div class="font-semibold tabular-nums">{formatBytes(diagnostics.fileSize)}</div>
          </div>
          <div class="p-2.5 rounded-md border space-y-0.5" style="background: var(--surface-2); border-color: var(--border);">
            <div class="text-[11px]" style="color: var(--muted);">WAL / SHM Size</div>
            <div class="font-semibold tabular-nums">{formatBytes(diagnostics.walSize)} / {formatBytes(diagnostics.shmSize)}</div>
          </div>
          <div class="p-2.5 rounded-md border space-y-0.5" style="background: var(--surface-2); border-color: var(--border);">
            <div class="text-[11px]" style="color: var(--muted);">Journal Mode</div>
            <div class="font-mono-code font-semibold uppercase">{diagnostics.journalMode}</div>
          </div>
          <div class="p-2.5 rounded-md border space-y-0.5" style="background: var(--surface-2); border-color: var(--border);">
            <div class="text-[11px]" style="color: var(--muted);">Foreign Keys</div>
            <div class="font-mono-code font-semibold">{diagnostics.foreignKeys ? 'ON' : 'OFF'}</div>
          </div>
          <div class="p-2.5 rounded-md border space-y-0.5" style="background: var(--surface-2); border-color: var(--border);">
            <div class="text-[11px]" style="color: var(--muted);">Page Size</div>
            <div class="font-semibold tabular-nums">{diagnostics.pageSize} B</div>
          </div>
          <div class="p-2.5 rounded-md border space-y-0.5" style="background: var(--surface-2); border-color: var(--border);">
            <div class="text-[11px]" style="color: var(--muted);">Page Count</div>
            <div class="font-semibold tabular-nums">{diagnostics.pageCount}</div>
          </div>
          <div class="p-2.5 rounded-md border space-y-0.5" style="background: var(--surface-2); border-color: var(--border);">
            <div class="text-[11px]" style="color: var(--muted);">Freelist Pages</div>
            <div class="font-semibold tabular-nums">{diagnostics.freelistCount}</div>
          </div>
          <div class="p-2.5 rounded-md border space-y-0.5" style="background: var(--surface-2); border-color: var(--border);">
            <div class="text-[11px]" style="color: var(--muted);">Encoding / Auto-Vacuum</div>
            <div class="font-mono-code font-semibold">{diagnostics.encoding} / {diagnostics.autoVacuum}</div>
          </div>
        </div>
      {:else if infoLoading}
        <p style="color: var(--muted);">Loading diagnostics...</p>
      {/if}
    </section>

    <section class="rounded-lg border p-4 space-y-3" style="background: var(--surface); border-color: var(--border);">
      <h2 class="text-sm font-semibold">Maintenance &amp; Pragmas</h2>

      <div class="flex flex-wrap gap-2">
        <button
          type="button"
          disabled={maintBusy !== null}
          onclick={() => handleMaintenance('integrity_check')}
          class="h-8 px-3 rounded border font-medium cursor-pointer disabled:opacity-40"
          style="background: var(--surface-2); border-color: var(--border);"
        >
          {maintBusy === 'integrity_check' ? 'Checking...' : 'integrity_check'}
        </button>

        <button
          type="button"
          disabled={studio.isReadonly || maintBusy !== null}
          onclick={() => handleMaintenance('vacuum')}
          class="h-8 px-3 rounded border font-medium cursor-pointer disabled:opacity-40"
          style="background: var(--surface-2); border-color: var(--border);"
        >
          {maintBusy === 'vacuum' ? 'Running...' : 'VACUUM'}
        </button>

        <button
          type="button"
          disabled={studio.isReadonly || maintBusy !== null}
          onclick={() => handleMaintenance('analyze')}
          class="h-8 px-3 rounded border font-medium cursor-pointer disabled:opacity-40"
          style="background: var(--surface-2); border-color: var(--border);"
        >
          {maintBusy === 'analyze' ? 'Running...' : 'ANALYZE'}
        </button>

        <button
          type="button"
          disabled={studio.isReadonly || maintBusy !== null}
          onclick={() => handleMaintenance('wal_checkpoint')}
          class="h-8 px-3 rounded border font-medium cursor-pointer disabled:opacity-40"
          style="background: var(--surface-2); border-color: var(--border);"
        >
          {maintBusy === 'wal_checkpoint' ? 'Checkpointing...' : 'WAL Checkpoint'}
        </button>

        {#if diagnostics}
          {@const isWal = diagnostics.journalMode.toLowerCase() === 'wal'}
          <button
            type="button"
            disabled={studio.isReadonly || maintBusy !== null}
            onclick={() => handleMaintenance(isWal ? 'journal_delete' : 'journal_wal')}
            class="h-8 px-3 rounded border font-medium cursor-pointer disabled:opacity-40"
            style="background: var(--accent-soft); border-color: var(--accent); color: var(--accent);"
          >
            {isWal ? 'Switch Journal → DELETE' : 'Switch Journal → WAL'}
          </button>
        {/if}
      </div>

      {#if maintResult}
        <div
          class="px-3 py-2 rounded border font-mono-code"
          style={maintResult.ok
            ? 'background: var(--surface-2); border-color: var(--success); color: var(--success);'
            : 'background: var(--danger-soft); border-color: var(--danger); color: var(--danger);'}
        >
          [{maintResult.action}] {maintResult.detail}
        </div>
      {/if}
    </section>
    </div>
  </div>
{/if}
