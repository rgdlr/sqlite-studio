<script lang="ts">
  import type { ColumnDraft, TableCreateInput } from '../../shared/types.js';
  import * as api from '../lib/api.js';
  import { sqlTokenStyle, tokenizeSql } from '../lib/sql-highlight.js';
  import { studio } from '../lib/state.svelte.js';
  import Icon from './Icon.svelte';

  const TYPES = ['INTEGER', 'TEXT', 'REAL', 'BLOB', 'NUMERIC'];
  const FK_ACTIONS = ['NO ACTION', 'RESTRICT', 'SET NULL', 'SET DEFAULT', 'CASCADE'];

  interface ColFormRow {
    uid: number;
    name: string;
    type: string;
    pk: boolean;
    autoincrement: boolean;
    notnull: boolean;
    unique: boolean;
    dfltValue: string;
    check: string;
    fkEnabled: boolean;
    fkTable: string;
    fkColumn: string;
    fkOnUpdate: string;
    fkOnDelete: string;
    checkOpen?: boolean;
  }

  let nextUid = 2;
  function makeDefaultCol(): ColFormRow {
    return {
      uid: nextUid++,
      name: '',
      type: 'TEXT',
      pk: false,
      autoincrement: false,
      notnull: false,
      unique: false,
      dfltValue: '',
      check: '',
      fkEnabled: false,
      fkTable: '',
      fkColumn: '',
      fkOnUpdate: 'NO ACTION',
      fkOnDelete: 'NO ACTION',
    };
  }

  // Create Table state
  let tableName = $state('');
  let strict = $state(false);
  let withoutRowid = $state(false);
  let cols = $state<ColFormRow[]>([
    {
      uid: 1,
      name: 'id',
      type: 'INTEGER',
      pk: true,
      autoincrement: true,
      notnull: false,
      unique: false,
      dfltValue: '',
      check: '',
      fkEnabled: false,
      fkTable: '',
      fkColumn: '',
      fkOnUpdate: 'NO ACTION',
      fkOnDelete: 'NO ACTION',
    },
  ]);
  let showCreatePreview = $state(false);
  let createPreviewSql = $state<string | null>(null);
  let createErr = $state<string | null>(null);
  let creatingTable = $state(false);

  // Create View state
  let viewName = $state('');
  let viewSelectSql = $state('SELECT ');
  let viewReplace = $state(false);
  let viewErr = $state<string | null>(null);
  let creatingView = $state(false);

  // Open/Create DB modal state
  let dbAction = $state<'open' | 'create'>('open');
  let dbPath = $state('');
  let dbErr = $state<string | null>(null);
  let dbSubmitting = $state(false);

  // Confirm modal state
  let confirmBusy = $state(false);
  let confirmErr = $state<string | null>(null);

  $effect(() => {
    if (studio.modal === 'create-table') {
      tableName = '';
      strict = false;
      withoutRowid = false;
      cols = [
        {
          uid: nextUid++,
          name: 'id',
          type: 'INTEGER',
          pk: true,
          autoincrement: true,
          notnull: false,
          unique: false,
          dfltValue: '',
          check: '',
          fkEnabled: false,
          fkTable: '',
          fkColumn: '',
          fkOnUpdate: 'NO ACTION',
          fkOnDelete: 'NO ACTION',
        },
      ];
      showCreatePreview = false;
      createPreviewSql = null;
      createErr = null;
    } else if (studio.modal === 'create-view') {
      viewName = '';
      viewSelectSql = 'SELECT ';
      viewReplace = false;
      viewErr = null;
    } else if (studio.modal === 'db') {
      dbAction = 'open';
      dbPath = '';
      dbErr = null;
    }
  });

  $effect(() => {
    if (studio.confirm) {
      confirmErr = null;
      confirmBusy = false;
    }
  });

  function buildTableInput(): TableCreateInput {
    const columns: ColumnDraft[] = cols.map((c) => ({
      name: c.name.trim(),
      type: c.type.trim(),
      pk: c.pk,
      autoincrement: c.pk && !withoutRowid && c.type.trim().toUpperCase() === 'INTEGER' ? c.autoincrement : false,
      notnull: c.notnull,
      unique: c.unique,
      dfltValue: c.dfltValue.trim() ? c.dfltValue : null,
      check: c.check.trim() ? c.check.trim() : null,
      references:
        c.fkEnabled && c.fkTable
          ? {
              table: c.fkTable,
              column: c.fkColumn,
              onUpdate: c.fkOnUpdate,
              onDelete: c.fkOnDelete,
            }
          : null,
    }));
    return { name: tableName.trim(), columns, withoutRowid, strict };
  }

  async function refreshCreatePreview() {
    createErr = null;
    try {
      const res = await api.createTable(buildTableInput(), true);
      createPreviewSql = res.sql;
    } catch (err) {
      createPreviewSql = null;
      createErr = err instanceof Error ? err.message : 'Preview failed';
    }
  }

  async function toggleCreatePreview() {
    showCreatePreview = !showCreatePreview;
    if (showCreatePreview) {
      await refreshCreatePreview();
    }
  }

  async function handleCreateTable(e: Event) {
    e.preventDefault();
    creatingTable = true;
    createErr = null;
    try {
      const target = tableName.trim();
      await api.createTable(buildTableInput(), false);
      studio.modal = null;
      await studio.loadSchema(target);
      studio.selectObject(target, 'table');
      studio.showToast(`Created table "${target}"`, 'success');
    } catch (err) {
      createErr = err instanceof Error ? err.message : 'Failed to create table';
    } finally {
      creatingTable = false;
    }
  }

  async function handleCreateView(e: Event) {
    e.preventDefault();
    creatingView = true;
    viewErr = null;
    try {
      const target = viewName.trim();
      await api.createView({ name: target, selectSql: viewSelectSql, replace: viewReplace });
      studio.modal = null;
      await studio.loadSchema(target);
      studio.selectObject(target, 'view');
      studio.showToast(`Created view "${target}"`, 'success');
    } catch (err) {
      viewErr = err instanceof Error ? err.message : 'Failed to create view';
    } finally {
      creatingView = false;
    }
  }

  async function handleDbSubmit(e: Event) {
    e.preventDefault();
    const target = dbPath.trim();
    if (!target) return;
    dbSubmitting = true;
    dbErr = null;
    try {
      await studio.selectDatabase(dbAction, target);
    } catch (err) {
      dbErr = err instanceof Error ? err.message : 'Failed to open database';
    } finally {
      dbSubmitting = false;
    }
  }

  async function handleDbSwitch(targetPath: string) {
    dbErr = null;
    try {
      await studio.selectDatabase('switch', targetPath);
    } catch (err) {
      dbErr = err instanceof Error ? err.message : 'Failed to switch database';
    }
  }

  async function runConfirm() {
    if (!studio.confirm || confirmBusy) return;
    confirmBusy = true;
    confirmErr = null;
    try {
      await studio.confirm.onConfirm();
      studio.closeConfirm();
    } catch (err) {
      confirmErr = err instanceof Error ? err.message : 'Operation failed';
    } finally {
      confirmBusy = false;
    }
  }

  function fkTargetCols(tblName: string): string[] {
    return (studio.schema?.tables.find((t) => t.name === tblName)?.columns ?? []).map((c) => c.name);
  }
</script>

<svelte:window
  onkeydown={(e) => {
    if (e.key === 'Escape') {
      if (studio.confirm && !confirmBusy) studio.closeConfirm();
      else if (studio.modal) studio.modal = null;
    }
  }}
/>

{#if studio.modal === 'create-table'}
  <div
    class="st-drawer-backdrop"
    role="presentation"
    onclick={(e) => {
      if (e.target === e.currentTarget && !creatingTable) studio.modal = null;
    }}
  >
    <div class="st-drawer !max-w-2xl">
      <div class="st-modal-head">
        <div class="flex items-center gap-2">
          <span style="color: var(--accent);"><Icon name="table" size={15} /></span>
          <h2 class="text-sm font-semibold">Create Table</h2>
        </div>
        <button type="button" onclick={() => (studio.modal = null)} class="p-1 rounded opacity-70 hover:opacity-100 cursor-pointer" aria-label="Close">
          <Icon name="x" size={15} />
        </button>
      </div>

      <form onsubmit={handleCreateTable} class="flex-1 flex flex-col min-h-0">
        <div class="flex-1 overflow-y-auto px-5 py-4 space-y-5 text-xs">
          <div class="space-y-2.5">
            <div class="flex flex-wrap items-end justify-between gap-3">
              <label class="flex-1 min-w-52 flex flex-col gap-1.5">
                <span class="text-[11px] font-medium" style="color: var(--muted);">Table Name</span>
                <input
                  type="text"
                  bind:value={tableName}
                  required
                  placeholder="e.g. orders"
                  class="st-input font-mono-code"
                />
              </label>

              <div class="flex items-center gap-4 h-8 shrink-0">
                <label class="flex items-center gap-1.5 cursor-pointer">
                  <input type="checkbox" bind:checked={strict} />
                  <span class="font-mono-code text-[11px]">STRICT</span>
                </label>
                <label class="flex items-center gap-1.5 cursor-pointer">
                  <input type="checkbox" bind:checked={withoutRowid} />
                  <span class="font-mono-code text-[11px]">WITHOUT ROWID</span>
                </label>
              </div>
            </div>
          </div>

          <div class="space-y-2.5">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div
                class="grid grid-cols-2 p-0.5 rounded-md border"
                style="background: var(--surface-2); border-color: var(--border);"
              >
                <button
                  type="button"
                  onclick={() => (showCreatePreview = false)}
                  class="h-6 px-2.5 rounded text-[11px] font-medium cursor-pointer"
                  style={!showCreatePreview
                    ? 'background: var(--surface); color: var(--text); box-shadow: 0 1px 2px rgba(0,0,0,0.12);'
                    : 'color: var(--muted);'}
                >
                  Columns ({cols.length})
                </button>
                <button
                  type="button"
                  onclick={() => {
                    showCreatePreview = true;
                    void refreshCreatePreview();
                  }}
                  class="h-6 px-2.5 rounded text-[11px] font-medium cursor-pointer"
                  style={showCreatePreview
                    ? 'background: var(--surface); color: var(--text); box-shadow: 0 1px 2px rgba(0,0,0,0.12);'
                    : 'color: var(--muted);'}
                >
                  SQL Preview
                </button>
              </div>

              {#if !showCreatePreview}
                <button
                  type="button"
                  onclick={() => (cols = [...cols, makeDefaultCol()])}
                  class="h-7 px-2.5 rounded-md border text-[11px] font-medium flex items-center gap-1 cursor-pointer transition-colors hover:border-[var(--muted)]"
                  style="background: var(--surface-2); border-color: var(--border); color: var(--accent);"
                >
                  <Icon name="plus" size={12} />
                  <span>Add Column</span>
                </button>
              {:else}
                <button
                  type="button"
                  onclick={refreshCreatePreview}
                  class="h-7 px-2.5 rounded-md border text-[11px] font-medium flex items-center gap-1 cursor-pointer transition-colors hover:border-[var(--muted)]"
                  style="background: var(--surface-2); border-color: var(--border); color: var(--text);"
                >
                  <Icon name="refresh" size={12} />
                  <span>Refresh</span>
                </button>
              {/if}
            </div>

            {#if !showCreatePreview}
              <div class="space-y-2.5">
                <div
                  class="hidden sm:grid sm:grid-cols-12 gap-2.5 px-3 text-[11px] font-medium"
                  style="color: var(--muted);"
                >
                  <span class="col-span-5">Name</span>
                  <span class="col-span-3">Type</span>
                  <span class="col-span-3">Default</span>
                  <span class="col-span-1"></span>
                </div>
                {#each cols as col, idx (col.uid)}
                  {@const aiDisabled = !col.pk || withoutRowid || col.type.trim().toUpperCase() !== 'INTEGER'}
                  <div class="p-3 rounded-lg border space-y-2.5" style="background: var(--surface-2); border-color: var(--border);">
                    <div class="grid grid-cols-1 sm:grid-cols-12 gap-2.5 items-center">
                      <input
                        type="text"
                        bind:value={col.name}
                        required
                        placeholder="column_name"
                        class="sm:col-span-5 st-input font-mono-code"
                        style="background: var(--surface);"
                      />
                      <input
                        type="text"
                        list="sqlite-col-types"
                        bind:value={col.type}
                        placeholder="TYPE"
                        class="sm:col-span-3 st-input font-mono-code uppercase"
                        style="background: var(--surface);"
                      />
                      <input
                        type="text"
                        bind:value={col.dfltValue}
                        placeholder="DEFAULT (0, 'a')"
                        class="sm:col-span-3 st-input font-mono-code"
                        style="background: var(--surface);"
                      />
                      <div class="sm:col-span-1 flex justify-end">
                        <button
                          type="button"
                          disabled={cols.length <= 1}
                          onclick={() => (cols = cols.filter((_, i) => i !== idx))}
                          class="p-1.5 rounded opacity-70 hover:opacity-100 disabled:opacity-30 cursor-pointer"
                          style="color: var(--danger);"
                          aria-label="Remove column"
                        >
                          <Icon name="trash" size={13} />
                        </button>
                      </div>
                    </div>

                    <div class="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                      <div class="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[11px]">
                        <label class="flex items-center gap-1.5 cursor-pointer" title="Primary Key">
                          <input type="checkbox" bind:checked={col.pk} />
                          <span>Primary Key</span>
                        </label>
                        <label
                          class="flex items-center gap-1.5 cursor-pointer"
                          class:opacity-45={aiDisabled}
                          title="AUTOINCREMENT (requires single INTEGER PK)"
                        >
                          <input
                            type="checkbox"
                            bind:checked={col.autoincrement}
                            disabled={aiDisabled}
                          />
                          <span>Autoinc</span>
                        </label>
                        <label class="flex items-center gap-1.5 cursor-pointer" title="NOT NULL">
                          <input type="checkbox" bind:checked={col.notnull} />
                          <span>Not Null</span>
                        </label>
                        <label class="flex items-center gap-1.5 cursor-pointer" title="UNIQUE">
                          <input type="checkbox" bind:checked={col.unique} />
                          <span>Unique</span>
                        </label>
                      </div>

                      <div class="flex items-center gap-1.5">
                        <button
                          type="button"
                          onclick={() => (col.fkEnabled = !col.fkEnabled)}
                          class="h-6 px-2 rounded-md border text-[11px] font-medium cursor-pointer"
                          style={col.fkEnabled
                            ? 'background: var(--accent-soft); border-color: var(--accent); color: var(--accent);'
                            : 'background: var(--surface); border-color: var(--border); color: var(--muted);'}
                          title="Foreign Key"
                        >
                          Foreign Key
                        </button>
                        <button
                          type="button"
                          onclick={() => (col.checkOpen = !col.checkOpen)}
                          class="h-6 px-2 rounded-md border text-[11px] font-medium cursor-pointer"
                          style={col.checkOpen || col.check.trim()
                            ? 'background: var(--accent-soft); border-color: var(--accent); color: var(--accent);'
                            : 'background: var(--surface); border-color: var(--border); color: var(--muted);'}
                          title="CHECK constraint"
                        >
                          Check
                        </button>
                      </div>
                    </div>

                    {#if col.checkOpen || col.check.trim()}
                      <div class="flex items-center gap-2 pt-0.5">
                        <span class="text-[11px] font-mono-code font-medium shrink-0" style="color: var(--muted);">
                          CHECK
                        </span>
                        <input
                          type="text"
                          bind:value={col.check}
                          placeholder="e.g. price >= 0"
                          class="flex-1 st-input font-mono-code text-[11px]"
                          style="background: var(--surface);"
                        />
                      </div>
                    {/if}

                    {#if col.fkEnabled}
                      <div class="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-0.5">
                        <label class="flex flex-col gap-1">
                          <span class="text-[10px] font-medium" style="color: var(--muted);">References table</span>
                          <select
                            bind:value={col.fkTable}
                            onchange={() => {
                              const targetCols = fkTargetCols(col.fkTable);
                              col.fkColumn = targetCols[0] ?? '';
                            }}
                            class="st-input text-[11px]"
                            style="background: var(--surface);"
                          >
                            <option value="">Select table...</option>
                            {#each studio.schema?.tables ?? [] as t (t.name)}
                              <option value={t.name}>{t.name}</option>
                            {/each}
                          </select>
                        </label>
                        <label class="flex flex-col gap-1">
                          <span class="text-[10px] font-medium" style="color: var(--muted);">Column</span>
                          <select
                            bind:value={col.fkColumn}
                            class="st-input text-[11px]"
                            style="background: var(--surface);"
                          >
                            <option value="">Select column...</option>
                            {#each fkTargetCols(col.fkTable) as tc (tc)}
                              <option value={tc}>{tc}</option>
                            {/each}
                          </select>
                        </label>
                        <label class="flex flex-col gap-1">
                          <span class="text-[10px] font-medium" style="color: var(--muted);">On delete</span>
                          <select
                            bind:value={col.fkOnDelete}
                            title="ON DELETE"
                            class="st-input text-[11px]"
                            style="background: var(--surface);"
                          >
                            {#each FK_ACTIONS as act (act)}
                              <option value={act}>{act}</option>
                            {/each}
                          </select>
                        </label>
                        <label class="flex flex-col gap-1">
                          <span class="text-[10px] font-medium" style="color: var(--muted);">On update</span>
                          <select
                            bind:value={col.fkOnUpdate}
                            title="ON UPDATE"
                            class="st-input text-[11px]"
                            style="background: var(--surface);"
                          >
                            {#each FK_ACTIONS as act (act)}
                              <option value={act}>{act}</option>
                            {/each}
                          </select>
                        </label>
                      </div>
                    {/if}
                  </div>
                {/each}
              </div>
            {:else}
              <div class="rounded-lg border p-3.5" style="background: var(--bg); border-color: var(--border);">
                {#if createPreviewSql}
                  <pre class="font-mono-code text-[11px] whitespace-pre-wrap overflow-x-auto">{#each tokenizeSql(createPreviewSql) as tok}<span style={sqlTokenStyle(tok.type)}>{tok.text}</span>{/each}</pre>
                {:else}
                  <p class="text-[11px]" style="color: var(--muted);">Enter a table name and at least one column to preview DDL.</p>
                {/if}
              </div>
            {/if}
          </div>
        </div>

        <div class="st-modal-foot text-xs !justify-between">
          <div class="min-w-0 truncate text-[11px]">
            {#if createErr}
              <span class="font-medium" style="color: var(--danger);">{createErr}</span>
            {:else}
              <span style="color: var(--muted);">
                {cols.length} column{cols.length === 1 ? '' : 's'}
              </span>
            {/if}
          </div>

          <div class="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onclick={() => (studio.modal = null)}
              class="h-8 px-3 rounded-md border cursor-pointer"
              style="background: var(--surface); border-color: var(--border);"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={creatingTable || !tableName.trim()}
              class="h-8 px-4 rounded-md font-semibold cursor-pointer disabled:opacity-50"
              style="background: var(--accent); color: var(--accent-fg);"
            >
              {creatingTable ? 'Creating...' : 'Create Table'}
            </button>
          </div>
        </div>
      </form>

      <datalist id="sqlite-col-types">
        {#each TYPES as t (t)}
          <option value={t}></option>
        {/each}
      </datalist>
    </div>
  </div>
{/if}

{#if studio.modal === 'create-view'}
  <div
    class="st-drawer-backdrop"
    role="presentation"
    onclick={(e) => {
      if (e.target === e.currentTarget && !creatingView) studio.modal = null;
    }}
  >
    <div class="st-drawer !max-w-xl">
      <div class="st-modal-head">
        <div class="flex items-center gap-2">
          <span style="color: var(--accent);"><Icon name="view" size={15} /></span>
          <h2 class="text-sm font-semibold">Create View</h2>
        </div>
        <button type="button" onclick={() => (studio.modal = null)} class="p-1 rounded opacity-70 hover:opacity-100 cursor-pointer" aria-label="Close">
          <Icon name="x" size={15} />
        </button>
      </div>

      <form onsubmit={handleCreateView} class="flex-1 flex flex-col min-h-0 text-xs">
        <div class="flex-1 overflow-y-auto px-5 py-4 space-y-4">
          <div class="flex flex-wrap items-end gap-3">
            <label class="flex-1 min-w-44 flex flex-col gap-1.5">
              <span class="text-[11px] font-medium" style="color: var(--muted);">View Name</span>
              <input
                type="text"
                bind:value={viewName}
                required
                placeholder="e.g. active_users"
                class="st-input font-mono-code"
              />
            </label>
            <label class="flex items-center gap-1.5 h-8 cursor-pointer">
              <input type="checkbox" bind:checked={viewReplace} />
              <span>Replace if exists</span>
            </label>
          </div>

          <label class="flex flex-col gap-1.5">
            <span class="text-[11px] font-medium" style="color: var(--muted);">SELECT Query</span>
            <textarea
              bind:value={viewSelectSql}
              rows="7"
              required
              placeholder="SELECT id, name FROM users WHERE active = 1"
              class="w-full p-3 rounded-lg border font-mono-code outline-none transition-colors focus:border-[var(--accent)]"
              style="background: var(--surface-2); border-color: var(--border); color: var(--text);"
            ></textarea>
          </label>
        </div>

        <div class="st-modal-foot text-xs !justify-between">
          <div class="min-w-0 truncate text-[11px]">
            {#if viewErr}
              <span class="font-medium" style="color: var(--danger);">{viewErr}</span>
            {/if}
          </div>
          <div class="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onclick={() => (studio.modal = null)}
              class="h-8 px-3 rounded-md border cursor-pointer"
              style="background: var(--surface); border-color: var(--border);"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={creatingView || !viewName.trim() || !viewSelectSql.trim()}
              class="h-8 px-4 rounded-md font-semibold cursor-pointer disabled:opacity-50"
              style="background: var(--accent); color: var(--accent-fg);"
            >
              {creatingView ? 'Creating...' : 'Create View'}
            </button>
          </div>
        </div>
      </form>
    </div>
  </div>
{/if}

{#if studio.modal === 'db'}
  <div
    class="st-backdrop"
    role="presentation"
    onclick={(e) => {
      if (e.target === e.currentTarget && !dbSubmitting) studio.modal = null;
    }}
  >
    <div class="st-modal max-w-md">
      <div class="st-modal-head">
        <div class="flex items-center gap-2">
          <span style="color: var(--accent);"><Icon name="database" size={15} /></span>
          <h2 class="text-sm font-semibold">Open or Create Database</h2>
        </div>
        <button type="button" onclick={() => (studio.modal = null)} class="p-1 rounded opacity-70 hover:opacity-100 cursor-pointer" aria-label="Close">
          <Icon name="x" size={15} />
        </button>
      </div>

      <form onsubmit={handleDbSubmit} class="flex flex-col text-xs">
        <div class="p-5 space-y-4">
          <div
            class="grid grid-cols-2 p-0.5 rounded-md border"
            style="background: var(--surface-2); border-color: var(--border);"
          >
            <button
              type="button"
              disabled={studio.isReadonly}
              onclick={() => (dbAction = 'open')}
              class="h-7 rounded font-medium cursor-pointer disabled:opacity-40"
              style={dbAction === 'open'
                ? 'background: var(--surface); color: var(--text); box-shadow: 0 1px 2px rgba(0,0,0,0.12);'
                : 'color: var(--muted);'}
            >
              Open Existing
            </button>
            <button
              type="button"
              disabled={studio.isReadonly}
              onclick={() => (dbAction = 'create')}
              class="h-7 rounded font-medium cursor-pointer disabled:opacity-40"
              style={dbAction === 'create'
                ? 'background: var(--surface); color: var(--text); box-shadow: 0 1px 2px rgba(0,0,0,0.12);'
                : 'color: var(--muted);'}
            >
              Create New
            </button>
          </div>

          <label class="flex flex-col gap-1.5">
            <span class="text-[11px] font-medium" style="color: var(--muted);">Database Path</span>
            <input
              type="text"
              disabled={studio.isReadonly}
              bind:value={dbPath}
              placeholder={dbAction === 'create' ? './studio.db' : './path/to/file.sqlite'}
              class="st-input font-mono-code disabled:opacity-40"
            />
          </label>

          {#if studio.meta?.databases.length}
            <div class="space-y-1.5">
              <span class="text-[11px] font-medium" style="color: var(--muted);">Detected Databases</span>
              <div class="max-h-36 overflow-y-auto space-y-1">
                {#each studio.meta.databases as db (db.path)}
                  <button
                    type="button"
                    onclick={() => void handleDbSwitch(db.path)}
                    class="w-full px-3 py-2 rounded-lg border text-left flex items-center justify-between cursor-pointer transition-colors hover:border-[var(--muted)]"
                    style={db.path === studio.meta.activePath
                      ? 'background: var(--accent-soft); border-color: var(--accent); color: var(--accent);'
                      : 'background: var(--surface-2); border-color: var(--border); color: var(--text);'}
                  >
                    <span class="font-medium truncate">{db.name}</span>
                    <span class="text-[10px] font-mono-code truncate ml-2" style="color: var(--muted);">{db.path}</span>
                  </button>
                {/each}
              </div>
            </div>
          {/if}
        </div>

        <div class="st-modal-foot text-xs !justify-between">
          <div class="min-w-0 truncate text-[11px]">
            {#if dbErr}
              <span class="font-medium" style="color: var(--danger);">{dbErr}</span>
            {/if}
          </div>
          <div class="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onclick={() => (studio.modal = null)}
              class="h-8 px-3 rounded-md border cursor-pointer"
              style="background: var(--surface); border-color: var(--border);"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={studio.isReadonly || dbSubmitting || !dbPath.trim()}
              class="h-8 px-4 rounded-md font-semibold cursor-pointer disabled:opacity-50"
              style="background: var(--accent); color: var(--accent-fg);"
            >
              {dbSubmitting ? 'Working...' : dbAction === 'create' ? 'Create Database' : 'Open Database'}
            </button>
          </div>
        </div>
      </form>
    </div>
  </div>
{/if}

{#if studio.confirm}
  <div
    class="st-backdrop"
    role="presentation"
    onclick={(e) => {
      if (e.target === e.currentTarget && !confirmBusy) studio.closeConfirm();
    }}
  >
    <div class="st-modal max-w-xl">
      <div class="st-modal-head">
        <div class="flex items-center gap-2">
          {#if studio.confirm.danger}
            <span style="color: var(--danger);"><Icon name="warning" size={16} /></span>
          {/if}
          <h2 class="text-sm font-semibold">{studio.confirm.title}</h2>
        </div>
        <button
          type="button"
          disabled={confirmBusy}
          onclick={() => studio.closeConfirm()}
          class="p-1 rounded opacity-70 hover:opacity-100 cursor-pointer"
          aria-label="Close"
        >
          <Icon name="x" size={15} />
        </button>
      </div>

      <div class="p-4 space-y-3 text-xs">
        <p style="color: var(--text);">{studio.confirm.message}</p>

        {#if studio.confirm.rebuilt}
          <div
            class="px-3 py-2 rounded-md border text-[11px] flex items-center gap-2"
            style="background: var(--accent-soft); border-color: var(--accent); color: var(--accent);"
          >
            <Icon name="info" size={14} />
            <span>SQLite requires a safe 12-step table rebuild (transactional copy, indexes &amp; triggers preserved).</span>
          </div>
        {/if}

        {#if studio.confirm.sql}
          <div class="space-y-1">
            <span class="text-[11px] font-semibold uppercase tracking-wider" style="color: var(--muted);">
              SQL Preview
            </span>
            <pre
              class="p-3 rounded-lg border font-mono-code text-[11px] max-h-60 overflow-auto whitespace-pre-wrap"
              style="background: var(--bg); border-color: var(--border);"
            >{#each tokenizeSql(studio.confirm.sql) as tok}<span style={sqlTokenStyle(tok.type)}>{tok.text}</span>{/each}</pre>
          </div>
        {/if}

        {#if confirmErr}
          <p class="font-medium" style="color: var(--danger);">{confirmErr}</p>
        {/if}
      </div>

      <div class="st-modal-foot text-xs">
        <button
          type="button"
          disabled={confirmBusy}
          onclick={() => studio.closeConfirm()}
          class="h-8 px-3 rounded-md border cursor-pointer"
          style="background: var(--surface); border-color: var(--border);"
        >
          Cancel
        </button>
        <button
          type="button"
          disabled={confirmBusy}
          onclick={runConfirm}
          class="h-8 px-4 rounded-md font-semibold cursor-pointer disabled:opacity-50"
          style={studio.confirm.danger
            ? 'background: var(--danger); color: #fff;'
            : 'background: var(--accent); color: var(--accent-fg);'}
        >
          {confirmBusy ? 'Executing...' : (studio.confirm.confirmLabel ?? 'Execute')}
        </button>
      </div>
    </div>
  </div>
{/if}
