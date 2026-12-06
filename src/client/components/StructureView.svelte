<script lang="ts">
  import type { ColumnDraft, ColumnInfo, TableAlterInput, TableSchema } from '../../shared/types.js';
  import * as api from '../lib/api.js';
  import { sqlTokenStyle, tokenizeSql } from '../lib/sql-highlight.js';
  import { studio } from '../lib/state.svelte.js';
  import Icon from './Icon.svelte';

  const TYPES = ['INTEGER', 'TEXT', 'REAL', 'BLOB', 'NUMERIC'];
  const FK_ACTIONS = ['NO ACTION', 'RESTRICT', 'SET NULL', 'SET DEFAULT', 'CASCADE'];

  let table = $derived(studio.activeTableSchema);
  let view = $derived(studio.activeViewSchema);

  // Rename table inline form
  let renamingTable = $state(false);
  let newTableName = $state('');

  function defaultAddCol() {
    return {
      name: '',
      type: 'TEXT',
      notnull: false,
      unique: false,
      pk: false,
      dfltValue: '',
      check: '',
      checkOpen: false,
      fkEnabled: false,
      fkTable: '',
      fkColumn: '',
      fkOnUpdate: 'NO ACTION',
      fkOnDelete: 'NO ACTION',
    };
  }

  // Add Column form
  let addColOpen = $state(false);
  let addCol = $state(defaultAddCol());

  // Edit Column form
  let editColTarget = $state<string | null>(null);
  let editCol = $state({
    name: '',
    type: 'TEXT',
    notnull: false,
    unique: false,
    pk: false,
    autoincrement: false,
    dfltValue: '',
    fkEnabled: false,
    fkTable: '',
    fkColumn: '',
    fkOnUpdate: 'NO ACTION',
    fkOnDelete: 'NO ACTION',
  });

  // Create Index form
  let addIdxOpen = $state(false);
  let idxName = $state('');
  let idxCols = $state<string[]>([]);
  let idxUnique = $state(false);
  let idxWhere = $state('');

  let actionErr = $state<string | null>(null);

  $effect(() => {
    // Reset inline editors when switching selected object
    void studio.activeTable;
    renamingTable = false;
    addColOpen = false;
    addCol = defaultAddCol();
    editColTarget = null;
    addIdxOpen = false;
    actionErr = null;
  });

  function fkTargetCols(tblName: string): string[] {
    return (studio.schema?.tables.find((t) => t.name === tblName)?.columns ?? []).map((c) => c.name);
  }

  function isColUnique(t: TableSchema, colName: string): boolean {
    const lower = colName.toLowerCase();
    return t.indexes.some(
      (idx) =>
        idx.origin === 'u' &&
        idx.sql === null &&
        idx.unique &&
        idx.columns.length === 1 &&
        idx.columns[0].toLowerCase() === lower,
    );
  }

  function isColAutoinc(t: TableSchema, col: ColumnInfo): boolean {
    const pkCount = t.columns.filter((c) => c.pk > 0).length;
    return (
      col.pk > 0 &&
      pkCount === 1 &&
      col.type.trim().toUpperCase() === 'INTEGER' &&
      /\bAUTOINCREMENT\b/i.test(t.sql ?? '')
    );
  }

  function colFk(t: TableSchema, colName: string) {
    const lower = colName.toLowerCase();
    return t.foreignKeys.find((fk) => fk.from.toLowerCase() === lower) ?? null;
  }

  function singleColFk(t: TableSchema, colName: string) {
    const lower = colName.toLowerCase();
    return (
      t.foreignKeys.find(
        (fk) =>
          fk.from.toLowerCase() === lower &&
          t.foreignKeys.filter((other) => other.id === fk.id).length === 1,
      ) ?? null
    );
  }

  async function previewAndConfirmAlter(
    tblName: string,
    title: string,
    message: string,
    input: TableAlterInput,
    opts: { danger?: boolean; preferredAfter?: string; confirmLabel?: string } = {},
  ) {
    actionErr = null;
    try {
      const preview = await api.alterTable(tblName, input, true);
      studio.requestConfirm({
        title,
        message,
        sql: preview.sql,
        rebuilt: preview.rebuilt,
        danger: opts.danger,
        confirmLabel: opts.confirmLabel ?? 'Execute',
        onConfirm: async () => {
          await api.alterTable(tblName, input, false);
          addColOpen = false;
          addCol = defaultAddCol();
          editColTarget = null;
          renamingTable = false;
          await studio.loadSchema(opts.preferredAfter ?? tblName);
          studio.showToast(`${title} succeeded`, 'success');
        },
      });
    } catch (err) {
      actionErr = err instanceof Error ? err.message : 'Preview failed';
    }
  }

  function startRenameTable() {
    if (!table) return;
    newTableName = table.name;
    renamingTable = true;
    actionErr = null;
  }

  async function submitRenameTable(e: Event) {
    e.preventDefault();
    if (!table) return;
    const trimmed = newTableName.trim();
    if (!trimmed || trimmed === table.name) {
      renamingTable = false;
      return;
    }
    await previewAndConfirmAlter(
      table.name,
      `Rename Table "${table.name}"`,
      `Rename "${table.name}" to "${trimmed}"?`,
      { action: 'renameTable', newName: trimmed },
      { preferredAfter: trimmed, confirmLabel: 'Rename Table' },
    );
  }

  function confirmDropObject(kind: 'table' | 'view', name: string) {
    const kw = kind === 'table' ? 'TABLE' : 'VIEW';
    studio.requestConfirm({
      title: `Drop ${kind === 'table' ? 'Table' : 'View'} "${name}"`,
      message: `Permanently drop ${kind} "${name}" and all of its data? This cannot be undone.`,
      sql: `DROP ${kw} "${name.replace(/"/g, '""')}";`,
      danger: true,
      confirmLabel: `Drop ${kind === 'table' ? 'Table' : 'View'}`,
      onConfirm: async () => {
        await api.dropObject(kind, name);
        await studio.loadSchema(null);
        studio.showToast(`Dropped ${kind} "${name}"`, 'success');
      },
    });
  }

  async function submitAddColumn(e: Event) {
    e.preventDefault();
    if (!table) return;
    const col: ColumnDraft = {
      name: addCol.name.trim(),
      type: addCol.type.trim(),
      notnull: addCol.notnull,
      unique: addCol.unique,
      pk: addCol.pk,
      dfltValue: addCol.dfltValue.trim() ? addCol.dfltValue : null,
      check: addCol.check.trim() ? addCol.check.trim() : null,
      references:
        addCol.fkEnabled && addCol.fkTable
          ? {
              table: addCol.fkTable,
              column: addCol.fkColumn,
              onUpdate: addCol.fkOnUpdate,
              onDelete: addCol.fkOnDelete,
            }
          : null,
    };
    await previewAndConfirmAlter(
      table.name,
      `Add Column "${col.name}"`,
      `Add column "${col.name}" to "${table.name}"?`,
      { action: 'addColumn', column: col },
      { confirmLabel: 'Add Column' },
    );
  }

  function openEditColumn(col: ColumnInfo) {
    if (!table) return;
    const fk = singleColFk(table, col.name);
    editColTarget = col.name;
    editCol = {
      name: col.name,
      type: col.type,
      notnull: col.notnull,
      unique: isColUnique(table, col.name),
      pk: col.pk > 0,
      autoincrement: isColAutoinc(table, col),
      dfltValue: col.dfltValue ?? '',
      fkEnabled: fk !== null,
      fkTable: fk?.table ?? '',
      fkColumn: fk?.to ?? '',
      fkOnUpdate: fk?.onUpdate ?? 'NO ACTION',
      fkOnDelete: fk?.onDelete ?? 'NO ACTION',
    };
    actionErr = null;
  }

  async function submitEditColumn(e: Event) {
    e.preventDefault();
    if (!table || !editColTarget) return;
    const orig = table.columns.find((c) => c.name === editColTarget);
    if (!orig) return;

    const newName = editCol.name.trim();
    if (!newName) return;

    const origFk = singleColFk(table, orig.name);
    const sameAttrs =
      editCol.type.trim() === orig.type &&
      editCol.notnull === orig.notnull &&
      editCol.unique === isColUnique(table, orig.name) &&
      editCol.pk === orig.pk > 0 &&
      editCol.autoincrement === isColAutoinc(table, orig) &&
      (editCol.dfltValue.trim() || null) === (orig.dfltValue ?? null) &&
      editCol.fkEnabled === (origFk !== null) &&
      (!editCol.fkEnabled ||
        (editCol.fkTable === origFk?.table &&
          editCol.fkColumn === origFk?.to &&
          editCol.fkOnUpdate === origFk?.onUpdate &&
          editCol.fkOnDelete === origFk?.onDelete));

    if (sameAttrs && newName !== orig.name) {
      await previewAndConfirmAlter(
        table.name,
        `Rename Column "${orig.name}"`,
        `Rename column "${orig.name}" to "${newName}" in "${table.name}"?`,
        { action: 'renameColumn', oldName: orig.name, newName },
        { confirmLabel: 'Rename Column' },
      );
      return;
    }

    const column: ColumnDraft = {
      name: newName,
      originalName: orig.name,
      type: editCol.type.trim(),
      notnull: editCol.notnull,
      unique: editCol.unique,
      pk: editCol.pk,
      autoincrement:
        editCol.pk && !table.withoutRowid && editCol.type.trim().toUpperCase() === 'INTEGER'
          ? editCol.autoincrement
          : false,
      dfltValue: editCol.dfltValue.trim() ? editCol.dfltValue : null,
      references:
        editCol.fkEnabled && editCol.fkTable
          ? {
              table: editCol.fkTable,
              column: editCol.fkColumn,
              onUpdate: editCol.fkOnUpdate,
              onDelete: editCol.fkOnDelete,
            }
          : null,
    };

    await previewAndConfirmAlter(
      table.name,
      `Modify Column "${orig.name}"`,
      `Apply schema changes to column "${orig.name}" in "${table.name}"?`,
      {
        action: 'alterColumn',
        originalName: orig.name,
        column,
      },
      { confirmLabel: 'Apply Changes' },
    );
  }

  async function requestDropColumn(colName: string) {
    if (!table) return;
    await previewAndConfirmAlter(
      table.name,
      `Drop Column "${colName}"`,
      `Drop column "${colName}" from "${table.name}"? Data in this column will be lost.`,
      { action: 'dropColumn', columnName: colName },
      { danger: true, confirmLabel: 'Drop Column' },
    );
  }

  function toggleIdxCol(colName: string) {
    if (idxCols.includes(colName)) {
      idxCols = idxCols.filter((c) => c !== colName);
    } else {
      idxCols = [...idxCols, colName];
    }
    if (table && (!idxName.trim() || idxName.startsWith(`idx_${table.name}_`))) {
      idxName = idxCols.length > 0 ? `idx_${table.name}_${idxCols.join('_')}` : '';
    }
  }

  async function submitCreateIndex(e: Event) {
    e.preventDefault();
    if (!table || !idxName.trim() || idxCols.length === 0) return;
    actionErr = null;
    try {
      await api.createIndex({
        name: idxName.trim(),
        table: table.name,
        columns: idxCols,
        unique: idxUnique,
        where: idxWhere.trim() || undefined,
      });
      addIdxOpen = false;
      idxName = '';
      idxCols = [];
      idxUnique = false;
      idxWhere = '';
      await studio.loadSchema(table.name);
      studio.showToast('Index created', 'success');
    } catch (err) {
      actionErr = err instanceof Error ? err.message : 'Failed to create index';
    }
  }

  function confirmDropIndex(name: string) {
    if (!table) return;
    const tblName = table.name;
    studio.requestConfirm({
      title: `Drop Index "${name}"`,
      message: `Drop index "${name}" on "${tblName}"?`,
      sql: `DROP INDEX "${name.replace(/"/g, '""')}";`,
      danger: true,
      confirmLabel: 'Drop Index',
      onConfirm: async () => {
        await api.dropIndex(name);
        await studio.loadSchema(tblName);
        studio.showToast(`Dropped index "${name}"`, 'success');
      },
    });
  }

  function fullTableDdl(t: TableSchema): string {
    const parts: string[] = [];
    if (t.sql) parts.push(`${t.sql.replace(/;+$/, '')};`);
    for (const idx of t.indexes) {
      if (idx.sql) parts.push(`${idx.sql.replace(/;+$/, '')};`);
    }
    for (const tr of t.triggers) {
      if (tr.sql) parts.push(`${tr.sql.replace(/;+$/, '')};`);
    }
    return parts.join('\n\n');
  }

  async function copyDdl(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      studio.showToast('DDL copied to clipboard', 'success');
    } catch {
      studio.showToast('Clipboard copy failed', 'error');
    }
  }
</script>

<div class="flex-1 overflow-y-auto p-4 space-y-5 text-xs">
  {#if !studio.activeTable}
    <div class="h-full flex flex-col items-center justify-center text-center py-16 space-y-2">
      <p class="text-sm font-medium">No table or view selected</p>
      <p style="color: var(--muted);">Select an object from the sidebar to inspect or edit its structure.</p>
    </div>
  {:else if studio.activeObjectKind === 'view' && view}
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div class="flex items-center gap-2">
        <Icon name="view" size={16} />
        <h2 class="text-base font-semibold">{view.name}</h2>
        <span class="px-2 py-0.5 rounded text-[10px] font-semibold border" style="background: var(--accent-soft); border-color: var(--accent); color: var(--accent);">
          VIEW
        </span>
      </div>
      {#if !studio.isReadonly}
        <button
          type="button"
          onclick={() => confirmDropObject('view', view.name)}
          class="h-7 px-2.5 rounded border flex items-center gap-1.5 cursor-pointer"
          style="background: var(--danger-soft); border-color: var(--danger); color: var(--danger);"
        >
          <Icon name="trash" size={13} />
          <span>Drop View</span>
        </button>
      {/if}
    </div>

    <section class="rounded-lg border overflow-hidden" style="background: var(--surface); border-color: var(--border);">
      <div class="px-3 py-2 border-b font-semibold" style="border-color: var(--border); background: var(--surface-2);">
        View Columns ({view.columns.length})
      </div>
      <table class="w-full text-left border-collapse">
        <thead>
          <tr class="border-b text-[11px]" style="border-color: var(--border); color: var(--muted);">
            <th class="px-3 py-2">#</th>
            <th class="px-3 py-2">Name</th>
            <th class="px-3 py-2">Type</th>
          </tr>
        </thead>
        <tbody>
          {#each view.columns as col (col.cid)}
            <tr class="border-b last:border-b-0" style="border-color: var(--border);">
              <td class="px-3 py-1.5 tabular-nums" style="color: var(--muted);">{col.cid}</td>
              <td class="px-3 py-1.5 font-mono-code font-medium">{col.name}</td>
              <td class="px-3 py-1.5 font-mono-code uppercase" style="color: var(--muted);">{col.type || 'ANY'}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </section>

    {#if view.sql}
      <section class="rounded-lg border overflow-hidden" style="background: var(--surface); border-color: var(--border);">
        <div class="px-3 py-2 border-b flex items-center justify-between" style="border-color: var(--border); background: var(--surface-2);">
          <span class="font-semibold">View DDL</span>
          <button type="button" onclick={() => copyDdl(view.sql ?? '')} class="underline cursor-pointer" style="color: var(--accent);">Copy</button>
        </div>
        <pre class="p-3 font-mono-code text-[11px] overflow-x-auto whitespace-pre-wrap">{#each tokenizeSql(view.sql) as tok}<span style={sqlTokenStyle(tok.type)}>{tok.text}</span>{/each}</pre>
      </section>
    {/if}
  {:else if table}
    <!-- Table Header -->
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div class="flex flex-wrap items-center gap-2">
        <Icon name="table" size={16} />
        {#if renamingTable}
          <form onsubmit={submitRenameTable} class="flex items-center gap-1.5">
            <input
              type="text"
              bind:value={newTableName}
              class="h-7 px-2 rounded border font-mono-code text-xs outline-none"
              style="background: var(--surface); border-color: var(--accent); color: var(--text);"
            />
            <button type="submit" class="h-7 px-2.5 rounded font-medium cursor-pointer" style="background: var(--accent); color: var(--accent-fg);">
              Preview
            </button>
            <button type="button" onclick={() => (renamingTable = false)} class="h-7 px-2 rounded border cursor-pointer" style="border-color: var(--border);">
              Cancel
            </button>
          </form>
        {:else}
          <h2 class="text-base font-semibold">{table.name}</h2>
        {/if}
        <span class="px-2 py-0.5 rounded text-[11px] tabular-nums border" style="background: var(--surface-2); border-color: var(--border); color: var(--muted);">
          {table.rowCount} rows
        </span>
        {#if table.strict}
          <span class="px-1.5 py-0.5 rounded text-[10px] font-mono-code border" style="background: var(--accent-soft); border-color: var(--accent); color: var(--accent);">STRICT</span>
        {/if}
        {#if table.withoutRowid}
          <span class="px-1.5 py-0.5 rounded text-[10px] font-mono-code border" style="background: var(--surface-2); border-color: var(--border); color: var(--muted);">WITHOUT ROWID</span>
        {/if}
      </div>

      <div class="flex items-center gap-2">
        {#if !studio.isReadonly && !table.name.startsWith('sqlite_')}
          <button
            type="button"
            onclick={startRenameTable}
            class="h-7 px-2.5 rounded border flex items-center gap-1 cursor-pointer"
            style="background: var(--surface); border-color: var(--border);"
          >
            <Icon name="edit" size={12} />
            <span>Rename Table</span>
          </button>
          <button
            type="button"
            onclick={() => confirmDropObject('table', table.name)}
            class="h-7 px-2.5 rounded border flex items-center gap-1 cursor-pointer"
            style="background: var(--danger-soft); border-color: var(--danger); color: var(--danger);"
          >
            <Icon name="trash" size={12} />
            <span>Drop Table</span>
          </button>
        {/if}
      </div>
    </div>

    {#if actionErr}
      <div class="px-3 py-2 rounded border font-medium" style="background: var(--danger-soft); border-color: var(--danger); color: var(--danger);">
        {actionErr}
      </div>
    {/if}

    <!-- Columns Panel -->
    <section class="rounded-lg border overflow-hidden" style="background: var(--surface); border-color: var(--border);">
      <div class="px-3 py-2 border-b flex items-center justify-between" style="border-color: var(--border); background: var(--surface-2);">
        <span class="font-semibold">Columns ({table.columns.length})</span>
        {#if !studio.isReadonly && !table.name.startsWith('sqlite_')}
          <button
            type="button"
            onclick={() => {
              addColOpen = !addColOpen;
              editColTarget = null;
              actionErr = null;
            }}
            class="h-7 px-2.5 rounded border font-medium flex items-center gap-1 cursor-pointer"
            style="background: var(--surface); border-color: var(--border); color: var(--accent);"
          >
            <Icon name="plus" size={12} />
            <span>Add Column</span>
          </button>
        {/if}
      </div>

      {#if addColOpen}
        <form onsubmit={submitAddColumn} class="p-3.5 border-b space-y-3" style="border-color: var(--border); background: var(--bg);">
          <div class="grid grid-cols-1 sm:grid-cols-12 gap-2.5">
            <label class="sm:col-span-5 flex flex-col gap-1">
              <span class="text-[11px] font-medium" style="color: var(--muted);">Name</span>
              <input
                type="text"
                bind:value={addCol.name}
                required
                placeholder="column_name"
                class="st-input font-mono-code"
                style="background: var(--surface);"
              />
            </label>
            <label class="sm:col-span-3 flex flex-col gap-1">
              <span class="text-[11px] font-medium" style="color: var(--muted);">Type</span>
              <input
                type="text"
                list="struct-col-types"
                bind:value={addCol.type}
                placeholder="TYPE"
                class="st-input font-mono-code uppercase"
                style="background: var(--surface);"
              />
            </label>
            <label class="sm:col-span-4 flex flex-col gap-1">
              <span class="text-[11px] font-medium" style="color: var(--muted);">Default</span>
              <input
                type="text"
                bind:value={addCol.dfltValue}
                placeholder="Optional (e.g. 0, 'a')"
                class="st-input font-mono-code"
                style="background: var(--surface);"
              />
            </label>
          </div>

          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[11px]">
              <label class="flex items-center gap-1.5 cursor-pointer" title="Primary Key">
                <input type="checkbox" bind:checked={addCol.pk} />
                <span>Primary Key</span>
              </label>
              <label class="flex items-center gap-1.5 cursor-pointer" title="NOT NULL">
                <input type="checkbox" bind:checked={addCol.notnull} />
                <span>Not Null</span>
              </label>
              <label class="flex items-center gap-1.5 cursor-pointer" title="UNIQUE">
                <input type="checkbox" bind:checked={addCol.unique} />
                <span>Unique</span>
              </label>
            </div>

            <div class="flex items-center gap-1.5">
              <button
                type="button"
                onclick={() => (addCol.fkEnabled = !addCol.fkEnabled)}
                class="h-6 px-2 rounded-md border text-[11px] font-medium cursor-pointer"
                style={addCol.fkEnabled
                  ? 'background: var(--accent-soft); border-color: var(--accent); color: var(--accent);'
                  : 'background: var(--surface); border-color: var(--border); color: var(--muted);'}
                title="Foreign Key"
              >
                Foreign Key
              </button>
              <button
                type="button"
                onclick={() => (addCol.checkOpen = !addCol.checkOpen)}
                class="h-6 px-2 rounded-md border text-[11px] font-medium cursor-pointer"
                style={addCol.checkOpen || addCol.check.trim()
                  ? 'background: var(--accent-soft); border-color: var(--accent); color: var(--accent);'
                  : 'background: var(--surface); border-color: var(--border); color: var(--muted);'}
                title="CHECK constraint"
              >
                Check
              </button>
            </div>
          </div>

          {#if addCol.checkOpen || addCol.check.trim()}
            <div class="flex items-center gap-2">
              <span class="text-[11px] font-mono-code font-medium shrink-0" style="color: var(--muted);">
                CHECK
              </span>
              <input
                type="text"
                bind:value={addCol.check}
                placeholder="e.g. price >= 0"
                class="flex-1 st-input font-mono-code text-[11px]"
                style="background: var(--surface);"
              />
            </div>
          {/if}

          {#if addCol.fkEnabled}
            <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">
              <label class="flex flex-col gap-1">
                <span class="text-[10px] font-medium" style="color: var(--muted);">References table</span>
                <select
                  bind:value={addCol.fkTable}
                  onchange={() => (addCol.fkColumn = fkTargetCols(addCol.fkTable)[0] ?? '')}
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
                  bind:value={addCol.fkColumn}
                  class="st-input text-[11px]"
                  style="background: var(--surface);"
                >
                  <option value="">Select column...</option>
                  {#each fkTargetCols(addCol.fkTable) as tc (tc)}
                    <option value={tc}>{tc}</option>
                  {/each}
                </select>
              </label>
              <label class="flex flex-col gap-1">
                <span class="text-[10px] font-medium" style="color: var(--muted);">On delete</span>
                <select
                  bind:value={addCol.fkOnDelete}
                  class="st-input text-[11px]"
                  style="background: var(--surface);"
                >
                  {#each FK_ACTIONS as act (act)}<option value={act}>{act}</option>{/each}
                </select>
              </label>
            </div>
          {/if}

          <div class="flex justify-end gap-2 pt-0.5">
            <button type="button" onclick={() => (addColOpen = false)} class="h-7 px-3 rounded-md border cursor-pointer" style="background: var(--surface); border-color: var(--border);">Cancel</button>
            <button type="submit" class="h-7 px-3 rounded-md font-semibold cursor-pointer" style="background: var(--accent); color: var(--accent-fg);">Preview &amp; Add</button>
          </div>
        </form>
      {/if}

      <div class="overflow-x-auto">
        <table class="w-full text-left border-collapse">
          <thead>
            <tr class="border-b text-[11px]" style="border-color: var(--border); color: var(--muted);">
              <th class="px-3 py-2">Name</th>
              <th class="px-3 py-2">Type</th>
              <th class="px-3 py-2">Constraints</th>
              <th class="px-3 py-2">Default</th>
              <th class="px-3 py-2">Foreign Key</th>
              {#if !studio.isReadonly}
                <th class="px-3 py-2 text-right">Actions</th>
              {/if}
            </tr>
          </thead>
          <tbody>
            {#each table.columns as col (col.name)}
              {@const fk = colFk(table, col.name)}
              {@const uq = isColUnique(table, col.name)}
              {@const ai = isColAutoinc(table, col)}
              <tr class="border-b last:border-b-0" style="border-color: var(--border);">
                <td class="px-3 py-2 font-mono-code font-medium">
                  <span class="flex items-center gap-1.5">
                    {col.name}
                    {#if col.hidden === 2}
                      <span class="px-1 rounded text-[10px]" style="background: var(--surface-2); color: var(--muted);">VIRTUAL</span>
                    {:else if col.hidden === 3}
                      <span class="px-1 rounded text-[10px]" style="background: var(--surface-2); color: var(--muted);">STORED</span>
                    {:else if col.hidden === 1}
                      <span class="px-1 rounded text-[10px]" style="background: var(--surface-2); color: var(--muted);">HIDDEN</span>
                    {/if}
                  </span>
                </td>
                <td class="px-3 py-2 font-mono-code uppercase" style="color: var(--muted);">{col.type || 'ANY'}</td>
                <td class="px-3 py-2">
                  <div class="flex flex-wrap gap-1">
                    {#if col.pk > 0}
                      <span class="px-1.5 py-0.5 rounded text-[10px] font-semibold" style="background: var(--accent-soft); color: var(--accent);">
                        PK{col.pk > 1 ? ` #${col.pk}` : ''}{ai ? ' AI' : ''}
                      </span>
                    {/if}
                    {#if col.notnull}
                      <span class="px-1.5 py-0.5 rounded text-[10px]" style="background: var(--surface-2); color: var(--text);">NOT NULL</span>
                    {/if}
                    {#if uq}
                      <span class="px-1.5 py-0.5 rounded text-[10px]" style="background: var(--surface-2); color: var(--text);">UNIQUE</span>
                    {/if}
                  </div>
                </td>
                <td class="px-3 py-2 font-mono-code" style="color: var(--muted);">{col.dfltValue ?? '—'}</td>
                <td class="px-3 py-2 font-mono-code">
                  {#if fk}
                    <button
                      type="button"
                      onclick={() => studio.selectObject(fk.table, 'table')}
                      class="underline cursor-pointer"
                      style="color: var(--accent);"
                    >
                      {fk.table}.{fk.to}
                    </button>
                  {:else}
                    <span style="color: var(--muted);">—</span>
                  {/if}
                </td>
                {#if !studio.isReadonly}
                  <td class="px-3 py-2 text-right">
                    {#if col.hidden === 0 && !table.name.startsWith('sqlite_')}
                      <div class="inline-flex items-center gap-1">
                        <button
                          type="button"
                          onclick={() => (editColTarget === col.name ? (editColTarget = null) : openEditColumn(col))}
                          class="px-2 py-1 rounded border text-[11px] cursor-pointer"
                          style="background: var(--surface-2); border-color: var(--border);"
                        >
                          Edit
                        </button>
                        <button
                          type="button"
                          disabled={table.columns.filter((c) => c.hidden === 0).length <= 1}
                          onclick={() => requestDropColumn(col.name)}
                          class="px-2 py-1 rounded border text-[11px] cursor-pointer disabled:opacity-30"
                          style="background: var(--danger-soft); border-color: var(--danger); color: var(--danger);"
                        >
                          Drop
                        </button>
                      </div>
                    {/if}
                  </td>
                {/if}
              </tr>

              {#if editColTarget === col.name}
                {@const aiDisabled = !editCol.pk || table.withoutRowid || editCol.type.trim().toUpperCase() !== 'INTEGER'}
                <tr class="border-b" style="border-color: var(--border); background: var(--bg);">
                  <td colspan={studio.isReadonly ? 5 : 6} class="p-3.5">
                    <form onsubmit={submitEditColumn} class="space-y-3">
                      <div class="grid grid-cols-1 sm:grid-cols-12 gap-2.5">
                        <label class="sm:col-span-5 flex flex-col gap-1">
                          <span class="text-[11px] font-medium" style="color: var(--muted);">Name</span>
                          <input
                            type="text"
                            bind:value={editCol.name}
                            required
                            class="st-input font-mono-code"
                            style="background: var(--surface);"
                          />
                        </label>
                        <label class="sm:col-span-3 flex flex-col gap-1">
                          <span class="text-[11px] font-medium" style="color: var(--muted);">Type</span>
                          <input
                            type="text"
                            list="struct-col-types"
                            bind:value={editCol.type}
                            class="st-input font-mono-code uppercase"
                            style="background: var(--surface);"
                          />
                        </label>
                        <label class="sm:col-span-4 flex flex-col gap-1">
                          <span class="text-[11px] font-medium" style="color: var(--muted);">Default</span>
                          <input
                            type="text"
                            bind:value={editCol.dfltValue}
                            placeholder="Optional (e.g. 0, 'a')"
                            class="st-input font-mono-code"
                            style="background: var(--surface);"
                          />
                        </label>
                      </div>

                      <div class="flex flex-wrap items-center justify-between gap-2">
                        <div class="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[11px]">
                          <label class="flex items-center gap-1.5 cursor-pointer" title="Primary Key">
                            <input type="checkbox" bind:checked={editCol.pk} />
                            <span>Primary Key</span>
                          </label>
                          <label
                            class="flex items-center gap-1.5 cursor-pointer"
                            class:opacity-45={aiDisabled}
                            title="AUTOINCREMENT (requires single INTEGER PK)"
                          >
                            <input
                              type="checkbox"
                              bind:checked={editCol.autoincrement}
                              disabled={aiDisabled}
                            />
                            <span>Autoinc</span>
                          </label>
                          <label class="flex items-center gap-1.5 cursor-pointer" title="NOT NULL">
                            <input type="checkbox" bind:checked={editCol.notnull} />
                            <span>Not Null</span>
                          </label>
                          <label class="flex items-center gap-1.5 cursor-pointer" title="UNIQUE">
                            <input type="checkbox" bind:checked={editCol.unique} />
                            <span>Unique</span>
                          </label>
                        </div>

                        <button
                          type="button"
                          onclick={() => (editCol.fkEnabled = !editCol.fkEnabled)}
                          class="h-6 px-2 rounded-md border text-[11px] font-medium cursor-pointer"
                          style={editCol.fkEnabled
                            ? 'background: var(--accent-soft); border-color: var(--accent); color: var(--accent);'
                            : 'background: var(--surface); border-color: var(--border); color: var(--muted);'}
                          title="Foreign Key"
                        >
                          Foreign Key
                        </button>
                      </div>

                      {#if editCol.fkEnabled}
                        <div class="grid grid-cols-2 sm:grid-cols-4 gap-2">
                          <label class="flex flex-col gap-1">
                            <span class="text-[10px] font-medium" style="color: var(--muted);">References table</span>
                            <select
                              bind:value={editCol.fkTable}
                              onchange={() => (editCol.fkColumn = fkTargetCols(editCol.fkTable)[0] ?? '')}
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
                              bind:value={editCol.fkColumn}
                              class="st-input text-[11px]"
                              style="background: var(--surface);"
                            >
                              <option value="">Select column...</option>
                              {#each fkTargetCols(editCol.fkTable) as tc (tc)}
                                <option value={tc}>{tc}</option>
                              {/each}
                            </select>
                          </label>
                          <label class="flex flex-col gap-1">
                            <span class="text-[10px] font-medium" style="color: var(--muted);">On delete</span>
                            <select
                              bind:value={editCol.fkOnDelete}
                              class="st-input text-[11px]"
                              style="background: var(--surface);"
                            >
                              {#each FK_ACTIONS as act (act)}<option value={act}>{act}</option>{/each}
                            </select>
                          </label>
                          <label class="flex flex-col gap-1">
                            <span class="text-[10px] font-medium" style="color: var(--muted);">On update</span>
                            <select
                              bind:value={editCol.fkOnUpdate}
                              class="st-input text-[11px]"
                              style="background: var(--surface);"
                            >
                              {#each FK_ACTIONS as act (act)}<option value={act}>{act}</option>{/each}
                            </select>
                          </label>
                        </div>
                      {/if}

                      <div class="flex justify-end gap-2 pt-0.5">
                        <button type="button" onclick={() => (editColTarget = null)} class="h-7 px-3 rounded-md border cursor-pointer" style="background: var(--surface); border-color: var(--border);">Cancel</button>
                        <button type="submit" class="h-7 px-3 rounded-md font-semibold cursor-pointer" style="background: var(--accent); color: var(--accent-fg);">Preview SQL &amp; Save</button>
                      </div>
                    </form>
                  </td>
                </tr>
              {/if}
            {/each}
          </tbody>
        </table>
      </div>
    </section>

    <!-- Indexes Panel -->
    <section class="rounded-lg border overflow-hidden" style="background: var(--surface); border-color: var(--border);">
      <div class="px-3 py-2 border-b flex items-center justify-between" style="border-color: var(--border); background: var(--surface-2);">
        <span class="font-semibold">Indexes ({table.indexes.length})</span>
        {#if !studio.isReadonly && !table.name.startsWith('sqlite_')}
          <button
            type="button"
            onclick={() => {
              addIdxOpen = !addIdxOpen;
              actionErr = null;
            }}
            class="h-7 px-2.5 rounded border font-medium flex items-center gap-1 cursor-pointer"
            style="background: var(--surface); border-color: var(--border); color: var(--accent);"
          >
            <Icon name="plus" size={12} />
            <span>Create Index</span>
          </button>
        {/if}
      </div>

      {#if addIdxOpen}
        <form onsubmit={submitCreateIndex} class="p-3 border-b space-y-2.5" style="border-color: var(--border); background: var(--bg);">
          <div class="flex flex-wrap items-center gap-2">
            <input
              type="text"
              bind:value={idxName}
              required
              placeholder="idx_table_col"
              class="flex-1 min-w-44 h-7 px-2 rounded border font-mono-code outline-none"
              style="background: var(--surface); border-color: var(--border); color: var(--text);"
            />
            <label class="flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" bind:checked={idxUnique} />
              <span>UNIQUE</span>
            </label>
            <input
              type="text"
              bind:value={idxWhere}
              placeholder="Optional WHERE predicate (partial index)"
              class="flex-1 min-w-48 h-7 px-2 rounded border font-mono-code outline-none"
              style="background: var(--surface); border-color: var(--border); color: var(--text);"
            />
          </div>
          <div class="flex flex-wrap items-center gap-1.5">
            <span style="color: var(--muted);">Columns (click in order):</span>
            {#each table.columns as col (col.name)}
              {@const orderIdx = idxCols.indexOf(col.name)}
              <button
                type="button"
                onclick={() => toggleIdxCol(col.name)}
                class="h-6 px-2 rounded border font-mono-code text-[11px] cursor-pointer"
                style={orderIdx >= 0
                  ? 'background: var(--accent-soft); border-color: var(--accent); color: var(--accent);'
                  : 'background: var(--surface); border-color: var(--border); color: var(--text);'}
              >
                {orderIdx >= 0 ? `${orderIdx + 1}. ` : ''}{col.name}
              </button>
            {/each}
          </div>
          <div class="flex justify-end gap-1.5">
            <button type="button" onclick={() => (addIdxOpen = false)} class="h-7 px-2.5 rounded border cursor-pointer" style="border-color: var(--border);">Cancel</button>
            <button type="submit" disabled={!idxName.trim() || idxCols.length === 0} class="h-7 px-3 rounded font-semibold cursor-pointer disabled:opacity-40" style="background: var(--accent); color: var(--accent-fg);">
              Create Index
            </button>
          </div>
        </form>
      {/if}

      {#if table.indexes.length === 0}
        <div class="px-3 py-3" style="color: var(--muted);">No indexes defined on this table.</div>
      {:else}
        <table class="w-full text-left border-collapse">
          <thead>
            <tr class="border-b text-[11px]" style="border-color: var(--border); color: var(--muted);">
              <th class="px-3 py-2">Name</th>
              <th class="px-3 py-2">Columns</th>
              <th class="px-3 py-2">Attributes</th>
              {#if !studio.isReadonly}
                <th class="px-3 py-2 text-right">Actions</th>
              {/if}
            </tr>
          </thead>
          <tbody>
            {#each table.indexes as idx (idx.name)}
              <tr class="border-b last:border-b-0" style="border-color: var(--border);">
                <td class="px-3 py-2 font-mono-code font-medium">{idx.name}</td>
                <td class="px-3 py-2 font-mono-code">{idx.columns.join(', ') || '(expression)'}</td>
                <td class="px-3 py-2">
                  <div class="flex flex-wrap gap-1">
                    {#if idx.unique}<span class="px-1.5 py-0.5 rounded text-[10px]" style="background: var(--accent-soft); color: var(--accent);">UNIQUE</span>{/if}
                    {#if idx.partial}<span class="px-1.5 py-0.5 rounded text-[10px]" style="background: var(--surface-2);">PARTIAL</span>{/if}
                    <span class="px-1.5 py-0.5 rounded text-[10px]" style="background: var(--surface-2); color: var(--muted);">origin:{idx.origin}</span>
                  </div>
                </td>
                {#if !studio.isReadonly}
                  <td class="px-3 py-2 text-right">
                    {#if idx.origin === 'c' && !idx.name.startsWith('sqlite_autoindex_')}
                      <button
                        type="button"
                        onclick={() => confirmDropIndex(idx.name)}
                        class="px-2 py-1 rounded border text-[11px] cursor-pointer"
                        style="background: var(--danger-soft); border-color: var(--danger); color: var(--danger);"
                      >
                        Drop
                      </button>
                    {/if}
                  </td>
                {/if}
              </tr>
            {/each}
          </tbody>
        </table>
      {/if}
    </section>

    <!-- Foreign Keys Panel -->
    <section class="rounded-lg border overflow-hidden" style="background: var(--surface); border-color: var(--border);">
      <div class="px-3 py-2 border-b font-semibold" style="border-color: var(--border); background: var(--surface-2);">
        Foreign Keys ({table.foreignKeys.length})
      </div>
      {#if table.foreignKeys.length === 0}
        <div class="px-3 py-3" style="color: var(--muted);">No foreign keys on this table.</div>
      {:else}
        <table class="w-full text-left border-collapse">
          <thead>
            <tr class="border-b text-[11px]" style="border-color: var(--border); color: var(--muted);">
              <th class="px-3 py-2">Column</th>
              <th class="px-3 py-2">References</th>
              <th class="px-3 py-2">ON UPDATE</th>
              <th class="px-3 py-2">ON DELETE</th>
            </tr>
          </thead>
          <tbody>
            {#each table.foreignKeys as fk (`${fk.id}-${fk.seq}`)}
              <tr class="border-b last:border-b-0" style="border-color: var(--border);">
                <td class="px-3 py-2 font-mono-code font-medium">{fk.from}</td>
                <td class="px-3 py-2 font-mono-code">
                  <button
                    type="button"
                    onclick={() => studio.selectObject(fk.table, 'table')}
                    class="underline cursor-pointer"
                    style="color: var(--accent);"
                  >
                    {fk.table}.{fk.to}
                  </button>
                </td>
                <td class="px-3 py-2 font-mono-code" style="color: var(--muted);">{fk.onUpdate}</td>
                <td class="px-3 py-2 font-mono-code" style="color: var(--muted);">{fk.onDelete}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      {/if}
    </section>

    <!-- Raw DDL Viewer -->
    {#if table.sql}
      {@const ddlText = fullTableDdl(table)}
      <section class="rounded-lg border overflow-hidden" style="background: var(--surface); border-color: var(--border);">
        <div class="px-3 py-2 border-b flex items-center justify-between" style="border-color: var(--border); background: var(--surface-2);">
          <span class="font-semibold">Raw DDL</span>
          <button type="button" onclick={() => copyDdl(ddlText)} class="underline cursor-pointer" style="color: var(--accent);">
            Copy DDL
          </button>
        </div>
        <pre class="p-3 font-mono-code text-[11px] overflow-x-auto whitespace-pre-wrap">{#each tokenizeSql(ddlText) as tok}<span style={sqlTokenStyle(tok.type)}>{tok.text}</span>{/each}</pre>
      </section>
    {/if}

    <datalist id="struct-col-types">
      {#each TYPES as t (t)}<option value={t}></option>{/each}
    </datalist>
  {/if}
</div>
