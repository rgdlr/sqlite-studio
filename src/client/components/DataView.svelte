<script lang="ts">
  import type {
    CellValue,
    ColumnInfo,
    FilterOperator,
    ForeignKeyInfo,
    RowFilter,
    RowsPage,
  } from '../../shared/types.js';
  import * as api from '../lib/api.js';
  import {
    cellValueToEditString,
    formatCellDisplay,
    formatFilterSummary,
    formatJsonPretty,
    isBlobValue,
    isJsonLike,
    parseCellEditInput,
  } from '../lib/filter-utils.js';
  import { studio } from '../lib/state.svelte.js';
  import Icon from './Icon.svelte';
  import TransferInfoView from './TransferInfoView.svelte';

  const OPERATORS: FilterOperator[] = [
    '=',
    '!=',
    '<',
    '<=',
    '>',
    '>=',
    'LIKE',
    'NOT LIKE',
    'IS NULL',
    'IS NOT NULL',
    'IN',
  ];

  let page = $state(1);
  let pageSize = $state(50);
  let sortBy = $state<string | undefined>(undefined);
  let sortDir = $state<'asc' | 'desc' | undefined>(undefined);
  let search = $state('');
  let filters = $state<RowFilter[]>([]);

  let rowsPage = $state<RowsPage | null>(null);
  let loading = $state(false);
  let loadError = $state<string | null>(null);

  // Filter builder UI
  let showFilterForm = $state(false);
  let newFilterCol = $state('');
  let newFilterOp = $state<FilterOperator>('=');
  let newFilterVal = $state('');

  // Export dropdown
  let exportMenuOpen = $state(false);
  let importDrawerOpen = $state(false);

  // Selection for bulk delete
  let selectedIndices = $state<number[]>([]);
  let confirmDeleteOpen = $state(false);
  let deleting = $state(false);

  // Inline editing
  let editingCell = $state<{
    rowIdx: number;
    colName: string;
    value: string;
    isNull: boolean;
    original: CellValue;
  } | null>(null);
  let savingCell = $state(false);
  let editInputEl = $state<HTMLInputElement | null>(null);

  // FK lookup helper (shared by inline edit & Add Row)
  let fkOptions = $state<Array<{ value: CellValue; label: string }>>([]);
  let fkLookupLoading = $state(false);
  let fkLookupTarget = $state<string | null>(null);

  // JSON / long-text inspector modal
  let inspectCell = $state<{
    rowIdx: number;
    col: ColumnInfo;
    text: string;
    prettyJson: string | null;
    isNull: boolean;
    original: CellValue;
  } | null>(null);

  // Add Row modal
  type AddFieldState = {
    mode: 'default' | 'null' | 'value';
    text: string;
    blob: CellValue | null;
  };
  let addModalOpen = $state(false);
  let addFields = $state<Record<string, AddFieldState>>({});
  let addSubmitting = $state(false);
  let addError = $state<string | null>(null);

  let searchTimer: ReturnType<typeof setTimeout> | null = null;
  let lastLoadedTable = $state<string | null>(null);

  let visibleColumns = $derived(
    (rowsPage?.columns ?? []).filter((c) => c.hidden !== 1),
  );

  let fkMap = $derived.by(() => {
    const map = new Map<string, ForeignKeyInfo>();
    const fks = studio.activeTableSchema?.foreignKeys ?? [];
    for (const fk of fks) {
      if (!map.has(fk.from)) {
        map.set(fk.from, fk);
      }
    }
    return map;
  });

  let canMutate = $derived(
    !studio.isReadonly &&
      studio.activeObjectKind === 'table' &&
      rowsPage !== null &&
      rowsPage.rowIdMode !== 'none',
  );

  let totalPages = $derived(
    rowsPage ? Math.max(1, Math.ceil(rowsPage.total / rowsPage.pageSize)) : 1,
  );

  let allPageSelected = $derived(
    !!rowsPage &&
      rowsPage.rows.length > 0 &&
      selectedIndices.length === rowsPage.rows.length,
  );

  function resolveFkTargetColumn(fk: ForeignKeyInfo): string {
    if (fk.to) return fk.to;
    const parent = studio.schema?.tables.find((t) => t.name === fk.table);
    const pk = parent?.columns.find((c) => c.pk > 0);
    return pk?.name ?? 'rowid';
  }

  async function fetchRows(allowPageClamp = true) {
    const tableName = studio.activeTable;
    if (!tableName) {
      rowsPage = null;
      return;
    }
    loading = true;
    loadError = null;
    try {
      const res = await api.getRows(tableName, {
        page,
        pageSize,
        sortBy,
        sortDir,
        search: search.trim() || undefined,
        filters: filters.length > 0 ? filters : undefined,
      });
      if (studio.activeTable !== tableName) return;
      if (allowPageClamp && res.total > 0 && res.rows.length === 0 && page > 1) {
        page = Math.max(1, Math.ceil(res.total / res.pageSize));
        await fetchRows(false);
        return;
      }
      rowsPage = res;
      selectedIndices = [];
      editingCell = null;
      if (!newFilterCol && res.columns.length > 0) {
        newFilterCol = res.columns.find((c) => c.hidden !== 1)?.name ?? '';
      }
    } catch (err) {
      loadError = err instanceof Error ? err.message : 'Failed to load rows';
    } finally {
      loading = false;
    }
  }

  $effect(() => {
    const table = studio.activeTable;
    const pending = studio.pendingFilters;
    if (!table) {
      lastLoadedTable = null;
      rowsPage = null;
      return;
    }
    if (table !== lastLoadedTable || pending !== null) {
      lastLoadedTable = table;
      page = 1;
      sortBy = undefined;
      sortDir = undefined;
      search = '';
      selectedIndices = [];
      editingCell = null;
      showFilterForm = false;
      newFilterCol = '';
      const consumed = studio.consumePendingFilters();
      filters = consumed ?? [];
      void fetchRows();
    }
  });

  function handleSearchInput(e: Event) {
    search = (e.currentTarget as HTMLInputElement).value;
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      page = 1;
      void fetchRows();
    }, 220);
  }

  function cycleSort(colName: string) {
    if (sortBy !== colName) {
      sortBy = colName;
      sortDir = 'asc';
    } else if (sortDir === 'asc') {
      sortDir = 'desc';
    } else {
      sortBy = undefined;
      sortDir = undefined;
    }
    page = 1;
    void fetchRows();
  }

  function addFilter(e: Event) {
    e.preventDefault();
    if (!newFilterCol) return;
    const noValue = newFilterOp === 'IS NULL' || newFilterOp === 'IS NOT NULL';
    const next: RowFilter = noValue
      ? { column: newFilterCol, op: newFilterOp }
      : { column: newFilterCol, op: newFilterOp, value: newFilterVal };
    filters = [...filters, next];
    newFilterVal = '';
    showFilterForm = false;
    page = 1;
    void fetchRows();
  }

  function removeFilter(idx: number) {
    filters = filters.filter((_, i) => i !== idx);
    page = 1;
    void fetchRows();
  }

  function clearFilters() {
    filters = [];
    search = '';
    page = 1;
    void fetchRows();
  }

  function toggleRowSelection(idx: number) {
    if (selectedIndices.includes(idx)) {
      selectedIndices = selectedIndices.filter((i) => i !== idx);
    } else {
      selectedIndices = [...selectedIndices, idx];
    }
  }

  function toggleAllSelection() {
    if (!rowsPage) return;
    if (allPageSelected) {
      selectedIndices = [];
    } else {
      selectedIndices = rowsPage.rows.map((_, idx) => idx);
    }
  }

  async function confirmBulkDelete() {
    if (!studio.activeTable || !rowsPage || selectedIndices.length === 0) return;
    deleting = true;
    try {
      const rowKeys = selectedIndices.map((idx) => rowsPage!.rows[idx].__rowKey);
      const res = await api.deleteRows(studio.activeTable, rowKeys);
      confirmDeleteOpen = false;
      studio.showToast(`Deleted ${res.deleted} row(s)`, 'success');
      await Promise.all([fetchRows(), studio.loadSchema(studio.activeTable)]);
    } catch (err) {
      studio.showToast(
        err instanceof Error ? err.message : 'Delete failed',
        'error',
      );
    } finally {
      deleting = false;
    }
  }

  function startEditCell(rowIdx: number, col: ColumnInfo, val: CellValue) {
    if (!canMutate || col.hidden !== 0 || isBlobValue(val)) return;
    if (editingCell?.rowIdx === rowIdx && editingCell?.colName === col.name) return;
    editingCell = {
      rowIdx,
      colName: col.name,
      value: cellValueToEditString(val),
      isNull: val === null,
      original: val,
    };
    fkOptions = [];
    fkLookupTarget = null;
  }

  function focusEditInput(node: HTMLInputElement) {
    editInputEl = node;
    node.focus();
    if (!editingCell?.isNull) {
      node.select();
    }
    return {
      destroy() {
        if (editInputEl === node) {
          editInputEl = null;
        }
      },
    };
  }

  function cancelInlineEdit() {
    editingCell = null;
    fkOptions = [];
    fkLookupTarget = null;
  }

  function handleEditorKeydown(e: KeyboardEvent) {
    if (e.key === 'Escape') {
      e.preventDefault();
      cancelInlineEdit();
    } else if (e.key === 'Enter' && e.currentTarget === editInputEl) {
      e.preventDefault();
      void saveInlineEdit();
    }
  }

  function handleEditorFocusOut(e: FocusEvent) {
    const container = e.currentTarget as HTMLElement;
    const next = e.relatedTarget as Node | null;
    if (next && container.contains(next)) {
      return;
    }
    void saveInlineEdit();
  }

  function toggleEditingNull() {
    if (!editingCell) return;
    editingCell.isNull = !editingCell.isNull;
    editInputEl?.focus();
    if (!editingCell.isNull) {
      queueMicrotask(() => {
        editInputEl?.select();
      });
    }
  }

  async function saveInlineEdit() {
    if (!editingCell || !rowsPage || !studio.activeTable || savingCell) return;
    const current = editingCell;
    const col = rowsPage.columns.find((c) => c.name === current.colName);
    if (!col) return;

    const nextVal = parseCellEditInput(
      current.value,
      current.isNull,
      current.original,
      col.type,
    );

    if (JSON.stringify(nextVal) === JSON.stringify(current.original)) {
      editingCell = null;
      return;
    }

    savingCell = true;
    try {
      const row = rowsPage.rows[current.rowIdx];
      await api.updateRow(studio.activeTable, row.__rowKey, {
        [col.name]: nextVal,
      });
      editingCell = null;
      await fetchRows();
    } catch (err) {
      studio.showToast(
        err instanceof Error ? err.message : 'Update failed',
        'error',
      );
    } finally {
      savingCell = false;
    }
  }

  async function loadFkSuggestions(colName: string, q = '') {
    if (!studio.activeTable) return;
    fkLookupLoading = true;
    fkLookupTarget = colName;
    try {
      const res = await api.lookupFkRows(studio.activeTable, colName, q);
      fkOptions = res.items;
    } catch {
      fkOptions = [];
    } finally {
      fkLookupLoading = false;
    }
  }

  function fileToBase64(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = String(reader.result ?? '');
        const commaIdx = result.indexOf(',');
        resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
      };
      reader.onerror = () => reject(new Error('Failed to read file'));
      reader.readAsDataURL(file);
    });
  }

  async function uploadBlobCell(rowIdx: number, colName: string, e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file || !rowsPage || !studio.activeTable) return;
    try {
      const base64 = await fileToBase64(file);
      const row = rowsPage.rows[rowIdx];
      await api.updateRow(studio.activeTable, row.__rowKey, {
        [colName]: {
          __type: 'blob',
          byteLength: file.size,
          hexPreview: '',
          base64,
        },
      });
      studio.showToast(`Uploaded ${file.name} (${file.size} B)`, 'success');
      await fetchRows();
    } catch (err) {
      studio.showToast(
        err instanceof Error ? err.message : 'BLOB upload failed',
        'error',
      );
    }
  }

  async function clearBlobToNull(rowIdx: number, colName: string) {
    if (!rowsPage || !studio.activeTable || !canMutate) return;
    try {
      await api.updateRow(studio.activeTable, rowsPage.rows[rowIdx].__rowKey, {
        [colName]: null,
      });
      await fetchRows();
    } catch (err) {
      studio.showToast(
        err instanceof Error ? err.message : 'Failed to clear cell',
        'error',
      );
    }
  }

  function openInspector(rowIdx: number, col: ColumnInfo, val: CellValue) {
    const raw = cellValueToEditString(val);
    inspectCell = {
      rowIdx,
      col,
      text: raw,
      prettyJson: isJsonLike(val) ? formatJsonPretty(raw) : null,
      isNull: val === null,
      original: val,
    };
  }

  async function saveInspector() {
    if (!inspectCell || !rowsPage || !studio.activeTable || !canMutate) return;
    const target = inspectCell;
    const nextVal = parseCellEditInput(
      target.text,
      target.isNull,
      target.original,
      target.col.type,
    );
    try {
      await api.updateRow(studio.activeTable, rowsPage.rows[target.rowIdx].__rowKey, {
        [target.col.name]: nextVal,
      });
      inspectCell = null;
      await fetchRows();
      studio.showToast('Cell updated', 'success');
    } catch (err) {
      studio.showToast(
        err instanceof Error ? err.message : 'Update failed',
        'error',
      );
    }
  }

  function openAddRowModal() {
    const initial: Record<string, AddFieldState> = {};
    for (const col of visibleColumns) {
      if (col.hidden !== 0) continue;
      const hasDefault = col.dfltValue !== null || col.pk > 0;
      initial[col.name] = {
        mode: hasDefault ? 'default' : col.notnull ? 'value' : 'null',
        text: '',
        blob: null,
      };
    }
    addFields = initial;
    addError = null;
    fkOptions = [];
    fkLookupTarget = null;
    addModalOpen = true;
  }

  async function handleAddFile(colName: string, e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    const base64 = await fileToBase64(file);
    addFields[colName] = {
      mode: 'value',
      text: file.name,
      blob: {
        __type: 'blob',
        byteLength: file.size,
        hexPreview: '',
        base64,
      },
    };
  }

  async function submitAddRow(e: Event, keepOpen = false) {
    e.preventDefault();
    if (!studio.activeTable) return;
    addSubmitting = true;
    addError = null;
    try {
      const values: Record<string, CellValue> = {};
      for (const col of visibleColumns) {
        const field = addFields[col.name];
        if (!field || field.mode === 'default') continue;
        if (field.mode === 'null') {
          values[col.name] = null;
        } else if (field.blob) {
          values[col.name] = field.blob;
        } else {
          values[col.name] = parseCellEditInput(field.text, false, null, col.type);
        }
      }
      await api.insertRow(studio.activeTable, values);
      studio.showToast('Row inserted', 'success');
      if (keepOpen) {
        openAddRowModal();
      } else {
        addModalOpen = false;
      }
      await Promise.all([fetchRows(), studio.loadSchema(studio.activeTable)]);
    } catch (err) {
      addError = err instanceof Error ? err.message : 'Insert failed';
    } finally {
      addSubmitting = false;
    }
  }
</script>

<div class="flex-1 flex flex-col min-h-0">
  <!-- Toolbar -->
  <div
    class="px-3 py-2 border-b flex flex-wrap items-center justify-between gap-2"
    style="background: var(--surface); border-color: var(--border);"
  >
    <div class="flex flex-wrap items-center gap-2 min-w-0">
      <div class="relative flex items-center">
        <span class="absolute left-2.5 pointer-events-none" style="color: var(--muted);">
          <Icon name="search" size={13} />
        </span>
        <input
          type="text"
          value={search}
          oninput={handleSearchInput}
          placeholder="Quick search..."
          class="h-8 w-52 pl-8 pr-3 rounded-md border text-xs outline-none"
          style="background: var(--surface-2); border-color: var(--border); color: var(--text);"
        />
      </div>

      <button
        type="button"
        onclick={() => (showFilterForm = !showFilterForm)}
        class="h-8 px-2.5 rounded-md border text-xs font-medium flex items-center gap-1.5 cursor-pointer"
        style={showFilterForm
          ? 'background: var(--accent-soft); border-color: var(--accent); color: var(--accent);'
          : 'background: var(--surface-2); border-color: var(--border); color: var(--text);'}
      >
        <Icon name="filter" size={13} />
        <span>Filter</span>
      </button>

      {#each filters as filter, idx (idx)}
        <span
          class="inline-flex items-center gap-1.5 h-7 px-2 rounded-md border text-xs font-mono-code"
          style="background: var(--accent-soft); border-color: var(--accent); color: var(--accent);"
        >
          <span>{formatFilterSummary(filter)}</span>
          <button
            type="button"
            onclick={() => removeFilter(idx)}
            class="hover:opacity-75 cursor-pointer"
            aria-label="Remove filter"
          >
            <Icon name="x" size={11} />
          </button>
        </span>
      {/each}

      {#if filters.length > 0 || search.trim().length > 0}
        <button
          type="button"
          onclick={clearFilters}
          class="text-xs underline cursor-pointer"
          style="color: var(--muted);"
        >
          Clear
        </button>
      {/if}
    </div>

    <div class="flex items-center gap-2">
      {#if selectedIndices.length > 0 && canMutate}
        <button
          type="button"
          onclick={() => (confirmDeleteOpen = true)}
          class="h-8 px-2.5 rounded-md border text-xs font-medium flex items-center gap-1.5 cursor-pointer"
          style="background: var(--danger-soft); border-color: var(--danger); color: var(--danger);"
        >
          <Icon name="trash" size={13} />
          <span>Delete ({selectedIndices.length})</span>
        </button>
      {/if}

      <button
        type="button"
        disabled={!canMutate}
        onclick={openAddRowModal}
        class="h-8 px-2.5 rounded-md text-xs font-medium whitespace-nowrap flex items-center gap-1.5 cursor-pointer disabled:opacity-40 shrink-0"
        style="background: var(--accent); color: var(--accent-fg);"
      >
        <Icon name="plus" size={13} />
        <span>Add Row</span>
      </button>

      {#if studio.activeTable}
        {#if !studio.isReadonly}
          <button
            type="button"
            onclick={() => (importDrawerOpen = true)}
            class="h-8 px-2.5 rounded-md border text-xs font-medium whitespace-nowrap flex items-center gap-1.5 cursor-pointer shrink-0"
            style="background: var(--surface-2); border-color: var(--border); color: var(--text);"
          >
            <Icon name="upload" size={13} />
            <span>Import</span>
          </button>
        {/if}

        <div class="relative shrink-0">
          <button
            type="button"
            onclick={() => (exportMenuOpen = !exportMenuOpen)}
            class="h-8 px-2.5 rounded-md border text-xs font-medium whitespace-nowrap flex items-center gap-1.5 cursor-pointer"
            style="background: var(--surface-2); border-color: var(--border); color: var(--text);"
          >
            <Icon name="download" size={13} />
            <span>Export</span>
          </button>
          {#if exportMenuOpen}
            <div
              class="absolute right-0 top-9 z-40 w-32 py-1 rounded-md border shadow-lg text-xs"
              style="background: var(--surface); border-color: var(--border);"
            >
              {#each ['csv', 'json', 'sql'] as fmt (fmt)}
                <a
                  href={api.getExportTableUrl(studio.activeTable, fmt as 'csv' | 'json' | 'sql')}
                  download
                  onclick={() => (exportMenuOpen = false)}
                  class="block px-3 py-1.5 uppercase hover:opacity-80"
                  style="color: var(--text);"
                >
                  {fmt}
                </a>
              {/each}
            </div>
          {/if}
        </div>
      {/if}

      <button
        type="button"
        onclick={() => fetchRows()}
        class="w-8 h-8 rounded-md border flex items-center justify-center cursor-pointer"
        style="background: var(--surface-2); border-color: var(--border); color: var(--text);"
        title="Refresh rows"
        aria-label="Refresh rows"
      >
        <Icon name="refresh" size={14} class={loading ? 'animate-spin' : ''} />
      </button>
    </div>
  </div>

  <!-- Filter Builder Bar -->
  {#if showFilterForm && rowsPage}
    <form
      onsubmit={addFilter}
      class="px-3 py-2 border-b flex flex-wrap items-center gap-2 text-xs"
      style="background: var(--surface-2); border-color: var(--border);"
    >
      <select
        bind:value={newFilterCol}
        class="h-7 px-2 rounded border outline-none"
        style="background: var(--surface); border-color: var(--border); color: var(--text);"
      >
        {#each visibleColumns as col (col.name)}
          <option value={col.name}>{col.name}</option>
        {/each}
      </select>

      <select
        bind:value={newFilterOp}
        class="h-7 px-2 rounded border font-mono-code outline-none"
        style="background: var(--surface); border-color: var(--border); color: var(--text);"
      >
        {#each OPERATORS as op (op)}
          <option value={op}>{op}</option>
        {/each}
      </select>

      {#if newFilterOp !== 'IS NULL' && newFilterOp !== 'IS NOT NULL'}
        <input
          type="text"
          bind:value={newFilterVal}
          placeholder={newFilterOp === 'IN' ? 'val1, val2, ...' : newFilterOp.includes('LIKE') ? '%pattern%' : 'Value...'}
          class="h-7 px-2.5 rounded border w-48 outline-none"
          style="background: var(--surface); border-color: var(--border); color: var(--text);"
        />
      {/if}

      <button
        type="submit"
        class="h-7 px-3 rounded font-medium cursor-pointer"
        style="background: var(--accent); color: var(--accent-fg);"
      >
        Apply
      </button>
      <button
        type="button"
        onclick={() => (showFilterForm = false)}
        class="h-7 px-2 rounded border cursor-pointer"
        style="background: var(--surface); border-color: var(--border); color: var(--muted);"
      >
        Cancel
      </button>
    </form>
  {/if}

  <!-- Error banner -->
  {#if loadError}
    <div
      class="px-3 py-2 border-b text-xs flex items-center gap-2"
      style="background: var(--danger-soft); border-color: var(--danger); color: var(--danger);"
    >
      <Icon name="warning" size={14} />
      <span>{loadError}</span>
    </div>
  {/if}

  <!-- Data Grid -->
  <div class="flex-1 overflow-auto min-h-0">
    {#if rowsPage}
      <table class="w-full border-collapse text-xs">
        <thead class="sticky top-0 z-10" style="background: var(--surface-2);">
          <tr>
            {#if canMutate}
              <th
                class="w-9 px-2 py-2 border-b border-r text-center"
                style="border-color: var(--border);"
              >
                <input
                  type="checkbox"
                  checked={allPageSelected}
                  onchange={toggleAllSelection}
                  aria-label="Select all rows on page"
                />
              </th>
            {/if}

            {#each visibleColumns as col (col.name)}
              {@const fk = fkMap.get(col.name)}
              <th
                class="px-3 py-2 border-b border-r text-left font-semibold whitespace-nowrap select-none"
                style="border-color: var(--border);"
              >
                <button
                  type="button"
                  onclick={() => cycleSort(col.name)}
                  class="w-full flex items-center justify-between gap-2 text-left cursor-pointer hover:opacity-80"
                >
                  <span class="flex items-center gap-1.5">
                    {#if col.pk > 0}
                      <span style="color: var(--warning);" title="Primary Key">
                        <Icon name="key" size={11} />
                      </span>
                    {:else if fk}
                      <span style="color: var(--accent);" title={`FK → ${fk.table}.${resolveFkTargetColumn(fk)}`}>
                        <Icon name="link" size={11} />
                      </span>
                    {/if}
                    <span>{col.name}</span>
                    <span class="font-mono-code text-[10px] font-normal uppercase" style="color: var(--muted);">
                      {col.type || 'ANY'}
                    </span>
                  </span>
                  {#if sortBy === col.name}
                    <span style="color: var(--accent);">{sortDir === 'asc' ? '▲' : '▼'}</span>
                  {/if}
                </button>
              </th>
            {/each}
          </tr>
        </thead>

        <tbody>
          {#if rowsPage.rows.length === 0}
            <tr>
              <td
                colspan={visibleColumns.length + (canMutate ? 1 : 0)}
                class="px-4 py-10 text-center text-xs"
                style="color: var(--muted);"
              >
                {loading ? 'Loading rows...' : 'No rows match the current query.'}
              </td>
            </tr>
          {:else}
            {#each rowsPage.rows as row, rowIdx (rowIdx)}
              {@const isSelected = selectedIndices.includes(rowIdx)}
              <tr
                class="border-b transition-colors"
                style="border-color: var(--border); {isSelected ? 'background: var(--accent-soft);' : ''}"
              >
                {#if canMutate}
                  <td
                    class="px-2 py-1.5 border-r text-center"
                    style="border-color: var(--border);"
                  >
                    <input
                      type="checkbox"
                      checked={isSelected}
                      onchange={() => toggleRowSelection(rowIdx)}
                      aria-label={`Select row ${rowIdx + 1}`}
                    />
                  </td>
                {/if}

                {#each visibleColumns as col (col.name)}
                  {@const val = row.cells[col.name] ?? null}
                  {@const disp = formatCellDisplay(val)}
                  {@const fk = fkMap.get(col.name)}
                  {@const isEditing =
                    editingCell?.rowIdx === rowIdx && editingCell?.colName === col.name}

                  <td
                    class="px-3 py-1.5 border-r max-w-80 align-middle font-mono-code"
                    style="border-color: var(--border);"
                    ondblclick={() => startEditCell(rowIdx, col, val)}
                  >
                    {#if isEditing && editingCell}
                      <div
                        class="relative flex items-center gap-1"
                        onfocusout={handleEditorFocusOut}
                      >
                        <input
                          use:focusEditInput
                          type="text"
                          readonly={editingCell.isNull}
                          value={editingCell.isNull ? '' : editingCell.value}
                          oninput={(e) => {
                            if (editingCell && !editingCell.isNull) {
                              editingCell.value = e.currentTarget.value;
                            }
                          }}
                          onkeydown={handleEditorKeydown}
                          placeholder={editingCell.isNull ? 'NULL' : '(empty string)'}
                          class="flex-1 min-w-20 h-6 px-1.5 rounded border text-xs outline-none {editingCell.isNull ? 'opacity-70 italic' : ''}"
                          style="background: var(--bg); border-color: var(--accent); color: var(--text);"
                        />
                        <button
                          type="button"
                          onmousedown={(e) => e.preventDefault()}
                          onclick={toggleEditingNull}
                          onkeydown={handleEditorKeydown}
                          class="h-6 px-1.5 rounded border text-[10px] font-semibold cursor-pointer"
                          style={editingCell.isNull
                            ? 'background: var(--accent); border-color: var(--accent); color: var(--accent-fg);'
                            : 'background: var(--surface-2); border-color: var(--border); color: var(--muted);'}
                          title="Toggle SQL NULL"
                        >
                          NULL
                        </button>
                        {#if fk}
                          <button
                            type="button"
                            onmousedown={(e) => e.preventDefault()}
                            onclick={() => void loadFkSuggestions(col.name, editingCell?.value ?? '')}
                            onkeydown={handleEditorKeydown}
                            class="h-6 px-1.5 rounded border text-[10px] cursor-pointer"
                            style="background: var(--surface-2); border-color: var(--border); color: var(--accent);"
                            title="Lookup parent FK rows"
                          >
                            FK
                          </button>
                        {/if}
                        <button
                          type="button"
                          disabled={savingCell}
                          onmousedown={(e) => e.preventDefault()}
                          onclick={() => void saveInlineEdit()}
                          onkeydown={handleEditorKeydown}
                          class="h-6 w-6 rounded border flex items-center justify-center cursor-pointer disabled:opacity-50"
                          style="background: var(--accent); border-color: var(--accent); color: var(--accent-fg);"
                          title="Save (Enter)"
                          aria-label="Save cell"
                        >
                          <Icon name="check" size={11} />
                        </button>
                        <button
                          type="button"
                          onmousedown={(e) => e.preventDefault()}
                          onclick={cancelInlineEdit}
                          onkeydown={handleEditorKeydown}
                          class="h-6 w-6 rounded border flex items-center justify-center cursor-pointer"
                          style="background: var(--surface-2); border-color: var(--border); color: var(--muted);"
                          title="Cancel (Escape)"
                          aria-label="Cancel cell edit"
                        >
                          <Icon name="x" size={11} />
                        </button>

                        {#if fk && fkLookupTarget === col.name && (fkOptions.length > 0 || fkLookupLoading)}
                          <div
                            class="absolute left-0 top-7 z-40 w-64 max-h-44 overflow-auto rounded border shadow-xl text-xs"
                            style="background: var(--surface); border-color: var(--border);"
                          >
                            {#if fkLookupLoading}
                              <div class="p-2" style="color: var(--muted);">Loading...</div>
                            {:else}
                              {#each fkOptions as item, idx (idx)}
                                <button
                                  type="button"
                                  onmousedown={(e) => e.preventDefault()}
                                  onclick={() => {
                                    if (!editingCell) return;
                                    editingCell.isNull = item.value === null;
                                    editingCell.value = cellValueToEditString(item.value);
                                    fkOptions = [];
                                    fkLookupTarget = null;
                                    void saveInlineEdit();
                                  }}
                                  class="w-full text-left px-2.5 py-1.5 truncate hover:opacity-80 cursor-pointer border-b"
                                  style="border-color: var(--border); color: var(--text);"
                                >
                                  {item.label}
                                </button>
                              {/each}
                            {/if}
                          </div>
                        {/if}
                      </div>
                    {:else if isBlobValue(val)}
                      <div class="flex items-center gap-1.5 text-[11px]">
                        <span
                          class="px-1.5 py-0.5 rounded border truncate"
                          style="background: var(--surface-2); border-color: var(--border); color: var(--muted);"
                          title={disp.fullText}
                        >
                          {disp.text}
                        </span>
                        {#if studio.activeTable}
                          <a
                            href={api.getBlobDownloadUrl(studio.activeTable, col.name, row.__rowKey)}
                            download
                            class="p-1 rounded hover:opacity-75"
                            style="color: var(--accent);"
                            title="Download BLOB"
                          >
                            <Icon name="download" size={12} />
                          </a>
                        {/if}
                        {#if canMutate}
                          <label
                            class="p-1 rounded hover:opacity-75 cursor-pointer"
                            style="color: var(--text);"
                            title="Upload new BLOB file"
                          >
                            <Icon name="upload" size={12} />
                            <input
                              type="file"
                              class="hidden"
                              onchange={(e) => void uploadBlobCell(rowIdx, col.name, e)}
                            />
                          </label>
                          <button
                            type="button"
                            onclick={() => void clearBlobToNull(rowIdx, col.name)}
                            class="p-1 rounded hover:opacity-75 cursor-pointer"
                            style="color: var(--muted);"
                            title="Set to NULL"
                          >
                            <Icon name="x" size={11} />
                          </button>
                        {/if}
                      </div>
                    {:else}
                      <div class="flex items-center justify-between gap-1.5 min-w-0">
                        {#if canMutate && col.hidden === 0}
                          <button
                            type="button"
                            ondblclick={() => startEditCell(rowIdx, col, val)}
                            onkeydown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                startEditCell(rowIdx, col, val);
                              }
                            }}
                            class="truncate flex-1 text-left outline-none cursor-text {disp.kind === 'null' ? 'italic' : ''}"
                            style={disp.kind === 'null'
                              ? 'color: var(--muted);'
                              : disp.kind === 'number' || disp.kind === 'bigint'
                                ? 'color: var(--tok-num);'
                                : disp.kind === 'json'
                                  ? 'color: var(--tok-str);'
                                  : 'color: var(--text);'}
                            title={disp.fullText}
                          >
                            {disp.text === '' ? '""' : disp.text}
                          </button>
                        {:else}
                          <span
                            class="truncate flex-1 {disp.kind === 'null' ? 'italic' : ''}"
                            style={disp.kind === 'null'
                              ? 'color: var(--muted);'
                              : disp.kind === 'number' || disp.kind === 'bigint'
                                ? 'color: var(--tok-num);'
                                : disp.kind === 'json'
                                  ? 'color: var(--tok-str);'
                                  : 'color: var(--text);'}
                            title={disp.fullText}
                          >
                            {disp.text === '' ? '""' : disp.text}
                          </span>
                        {/if}

                        <div class="flex items-center gap-1 shrink-0">
                          {#if fk && val !== null}
                            <button
                              type="button"
                              onclick={() =>
                                studio.jumpToFkTarget(
                                  fk.table,
                                  resolveFkTargetColumn(fk),
                                  val,
                                )}
                              class="px-1 py-0.5 rounded text-[10px] border hover:opacity-80 cursor-pointer flex items-center gap-0.5"
                              style="background: var(--accent-soft); border-color: var(--accent); color: var(--accent);"
                              title={`Jump to ${fk.table}.${resolveFkTargetColumn(fk)}`}
                            >
                              <Icon name="link" size={10} />
                            </button>
                          {/if}

                          {#if disp.kind === 'json' || (typeof val === 'string' && val.length > 60)}
                            <button
                              type="button"
                              onclick={() => openInspector(rowIdx, col, val)}
                              class="px-1 py-0.5 rounded text-[10px] border hover:opacity-80 cursor-pointer"
                              style="background: var(--surface-2); border-color: var(--border); color: var(--muted);"
                              title="Inspect full value / JSON"
                            >
                              {disp.kind === 'json' ? 'JSON' : '•••'}
                            </button>
                          {/if}

                          {#if canMutate && val === null && /blob/i.test(col.type)}
                            <label
                              class="p-0.5 rounded hover:opacity-75 cursor-pointer"
                              style="color: var(--accent);"
                              title="Upload BLOB"
                            >
                              <Icon name="upload" size={11} />
                              <input
                                type="file"
                                class="hidden"
                                onchange={(e) => void uploadBlobCell(rowIdx, col.name, e)}
                              />
                            </label>
                          {/if}
                        </div>
                      </div>
                    {/if}
                  </td>
                {/each}
              </tr>
            {/each}
          {/if}
        </tbody>
      </table>
    {/if}
  </div>

  <!-- Pagination Footer -->
  <div
    class="px-3 py-2 border-t flex flex-wrap items-center justify-between gap-2 text-xs"
    style="background: var(--surface); border-color: var(--border); color: var(--muted);"
  >
    <div class="flex items-center gap-3">
      {#if rowsPage}
        {@const start = rowsPage.total === 0 ? 0 : (rowsPage.page - 1) * rowsPage.pageSize + 1}
        {@const end = Math.min(rowsPage.total, rowsPage.page * rowsPage.pageSize)}
        <span class="tabular-nums">
          {start}–{end} of {rowsPage.total} row{rowsPage.total === 1 ? '' : 's'}
        </span>
        {#if rowsPage.rowIdMode === 'none'}
          <span
            class="px-1.5 py-0.5 rounded border text-[11px]"
            style="background: var(--surface-2); border-color: var(--border);"
          >
            Read-only grid (no rowid / PK)
          </span>
        {/if}
      {/if}
    </div>

    <div class="flex items-center gap-2">
      <select
        aria-label="Rows per page"
        value={pageSize}
        onchange={(e) => {
          pageSize = Number((e.currentTarget as HTMLSelectElement).value);
          page = 1;
          void fetchRows();
        }}
        class="h-7 px-2 rounded border text-xs outline-none"
        style="background: var(--surface-2); border-color: var(--border); color: var(--text);"
      >
        {#each [25, 50, 100, 250] as size (size)}
          <option value={size}>{size} / page</option>
        {/each}
      </select>

      <button
        type="button"
        disabled={page <= 1}
        onclick={() => {
          page--;
          void fetchRows();
        }}
        class="h-7 px-2.5 rounded border cursor-pointer disabled:opacity-40"
        style="background: var(--surface-2); border-color: var(--border); color: var(--text);"
      >
        Prev
      </button>

      <span class="tabular-nums px-1">
        Page {page} / {totalPages}
      </span>

      <button
        type="button"
        disabled={page >= totalPages}
        onclick={() => {
          page++;
          void fetchRows();
        }}
        class="h-7 px-2.5 rounded border cursor-pointer disabled:opacity-40"
        style="background: var(--surface-2); border-color: var(--border); color: var(--text);"
      >
        Next
      </button>
    </div>
  </div>
</div>

<!-- Add Row Slide-over Drawer -->
{#if addModalOpen}
  <div
    class="st-drawer-backdrop"
    role="presentation"
    onclick={(e) => {
      if (e.target === e.currentTarget && !addSubmitting) addModalOpen = false;
    }}
  >
    <div class="st-drawer">
      <div class="st-modal-head">
        <div class="flex items-center gap-2 min-w-0">
          <span style="color: var(--accent);"><Icon name="plus" size={15} /></span>
          <h3 class="text-sm font-semibold truncate">New Row — {studio.activeTable}</h3>
        </div>
        <button
          type="button"
          onclick={() => (addModalOpen = false)}
          class="p-1 rounded opacity-70 hover:opacity-100 cursor-pointer"
          aria-label="Close"
        >
          <Icon name="x" size={14} />
        </button>
      </div>

      <form onsubmit={(e) => void submitAddRow(e, false)} class="flex-1 flex flex-col min-h-0">
        <div class="flex-1 overflow-y-auto px-5 py-4 space-y-4 text-xs">
          {#each visibleColumns as col (col.name)}
            {@const field = addFields[col.name]}
            {@const fk = fkMap.get(col.name)}
            {@const canAuto = col.dfltValue !== null || (col.pk > 0 && /int/i.test(col.type))}
            {#if field}
              <div class="space-y-1.5">
                <div class="flex items-center justify-between gap-2">
                  <label for={`add-${col.name}`} class="font-medium flex items-center gap-1.5 min-w-0">
                    <span class="truncate">{col.name}</span>
                    <span class="font-mono-code text-[10px] uppercase shrink-0" style="color: var(--muted);">
                      {col.type || 'ANY'}
                    </span>
                    {#if col.notnull && !canAuto}
                      <span class="text-[10px] font-semibold" style="color: var(--danger);" title="Required">*</span>
                    {/if}
                  </label>

                  <div class="flex items-center gap-1 text-[10px] shrink-0">
                    {#if !col.notnull}
                      <button
                        type="button"
                        onclick={() => {
                          addFields[col.name].mode = field.mode === 'null' ? 'value' : 'null';
                        }}
                        class="px-1.5 py-0.5 rounded border font-mono-code cursor-pointer"
                        style={field.mode === 'null'
                          ? 'background: var(--accent-soft); border-color: var(--accent); color: var(--accent);'
                          : 'background: var(--surface-2); border-color: var(--border); color: var(--muted);'}
                        title="Set SQL NULL"
                      >
                        NULL
                      </button>
                    {/if}
                    {#if canAuto}
                      <button
                        type="button"
                        onclick={() => {
                          addFields[col.name].mode = field.mode === 'default' ? 'value' : 'default';
                        }}
                        class="px-1.5 py-0.5 rounded border font-mono-code cursor-pointer"
                        style={field.mode === 'default'
                          ? 'background: var(--accent-soft); border-color: var(--accent); color: var(--accent);'
                          : 'background: var(--surface-2); border-color: var(--border); color: var(--muted);'}
                        title="Use column default / auto-increment"
                      >
                        AUTO
                      </button>
                    {/if}
                  </div>
                </div>

                <div class="flex items-center gap-1.5">
                  <input
                    id={`add-${col.name}`}
                    type="text"
                    value={field.mode === 'value' ? field.text : ''}
                    oninput={(e) => {
                      addFields[col.name].mode = 'value';
                      addFields[col.name].blob = null;
                      addFields[col.name].text = (e.currentTarget as HTMLInputElement).value;
                    }}
                    placeholder={field.mode === 'null'
                      ? 'NULL'
                      : field.mode === 'default'
                        ? `AUTO (${col.dfltValue ?? 'ROWID'})`
                        : col.dfltValue
                          ? `Default: ${col.dfltValue}`
                          : 'Enter value...'}
                    class="st-input flex-1 font-mono-code {field.mode !== 'value' ? 'opacity-65 italic' : ''}"
                  />
                  {#if /blob/i.test(col.type)}
                    <label
                      class="h-8 px-2.5 rounded-md border flex items-center gap-1 cursor-pointer shrink-0"
                      style="background: var(--surface-2); border-color: var(--border);"
                      title="Upload file as BLOB"
                    >
                      <Icon name="upload" size={12} />
                      <span>File</span>
                      <input
                        type="file"
                        class="hidden"
                        onchange={(e) => void handleAddFile(col.name, e)}
                      />
                    </label>
                  {/if}
                  {#if fk}
                    <button
                      type="button"
                      onclick={() => void loadFkSuggestions(col.name, addFields[col.name].text)}
                      class="h-8 px-2.5 rounded-md border flex items-center gap-1 cursor-pointer shrink-0"
                      style="background: var(--surface-2); border-color: var(--border); color: var(--accent);"
                      title="Browse referenced rows"
                    >
                      <Icon name="link" size={12} />
                      <span>FK</span>
                    </button>
                  {/if}
                </div>

                {#if fk && fkLookupTarget === col.name && fkOptions.length > 0}
                  <div
                    class="max-h-36 overflow-auto rounded-md border text-xs"
                    style="background: var(--surface-2); border-color: var(--border);"
                  >
                    {#each fkOptions as item, idx (idx)}
                      <button
                        type="button"
                        onclick={() => {
                          addFields[col.name].text = cellValueToEditString(item.value);
                          addFields[col.name].mode = item.value === null ? 'null' : 'value';
                          fkOptions = [];
                          fkLookupTarget = null;
                        }}
                        class="w-full text-left px-2.5 py-1.5 border-b truncate hover:opacity-80 cursor-pointer"
                        style="border-color: var(--border);"
                      >
                        {item.label}
                      </button>
                    {/each}
                  </div>
                {/if}
              </div>
            {/if}
          {/each}

        </div>

        <div class="st-modal-foot text-xs !justify-between">
          <div class="min-w-0 truncate text-[11px]">
            {#if addError}
              <span class="font-medium" style="color: var(--danger);">{addError}</span>
            {:else}
              <span style="color: var(--muted);">
                {visibleColumns.length} field{visibleColumns.length === 1 ? '' : 's'}
              </span>
            {/if}
          </div>

          <div class="flex items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={addSubmitting}
              onclick={() => (addModalOpen = false)}
              class="h-8 px-3 rounded-md border cursor-pointer"
              style="background: var(--surface); border-color: var(--border);"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={addSubmitting}
              onclick={(e) => void submitAddRow(e, true)}
              class="h-8 px-3 rounded-md border font-medium cursor-pointer disabled:opacity-50"
              style="background: var(--surface); border-color: var(--border); color: var(--text);"
            >
              Insert &amp; Another
            </button>
            <button
              type="submit"
              disabled={addSubmitting}
              class="h-8 px-4 rounded-md font-semibold cursor-pointer disabled:opacity-50"
              style="background: var(--accent); color: var(--accent-fg);"
            >
              {addSubmitting ? 'Inserting...' : 'Insert Row'}
            </button>
          </div>
        </div>
      </form>
    </div>
  </div>
{/if}

<!-- JSON / Long-Text Inspector Modal -->
{#if inspectCell}
  <div
    class="st-backdrop"
    role="presentation"
    onclick={(e) => {
      if (e.target === e.currentTarget) inspectCell = null;
    }}
  >
    <div class="st-modal max-w-xl max-h-[85vh]">
      <div class="st-modal-head">
        <div class="flex items-center gap-2 min-w-0">
          <span class="text-sm font-semibold truncate">{inspectCell.col.name}</span>
          <span class="font-mono-code text-[11px] uppercase shrink-0" style="color: var(--muted);">
            {inspectCell.col.type || 'ANY'}
          </span>
        </div>
        <button
          type="button"
          onclick={() => (inspectCell = null)}
          class="p-1 rounded opacity-70 hover:opacity-100 cursor-pointer"
          aria-label="Close"
        >
          <Icon name="x" size={14} />
        </button>
      </div>

      <div class="p-5 space-y-3 overflow-y-auto text-xs">
        {#if inspectCell.prettyJson}
          <div class="flex justify-end">
            <button
              type="button"
              onclick={() => {
                if (inspectCell?.prettyJson) inspectCell.text = inspectCell.prettyJson;
              }}
              class="h-7 px-2.5 rounded-md border text-[11px] font-medium cursor-pointer transition-colors hover:border-[var(--muted)]"
              style="background: var(--surface-2); border-color: var(--border); color: var(--accent);"
            >
              Format JSON
            </button>
          </div>
        {/if}

        <textarea
          rows="12"
          readonly={!canMutate}
          disabled={inspectCell.isNull}
          bind:value={inspectCell.text}
          class="w-full p-3 rounded-lg border font-mono-code text-xs outline-none transition-colors focus:border-[var(--accent)] disabled:opacity-50"
          style="background: var(--surface-2); border-color: var(--border); color: var(--text);"
        ></textarea>
      </div>

      <div class="st-modal-foot text-xs !justify-between">
        {#if canMutate}
          <label class="flex items-center gap-2 cursor-pointer">
            <input type="checkbox" bind:checked={inspectCell.isNull} />
            <span>Set as SQL NULL</span>
          </label>
        {:else}
          <span></span>
        {/if}

        <div class="flex items-center gap-2">
          <button
            type="button"
            onclick={() => (inspectCell = null)}
            class="h-8 px-3 rounded-md border cursor-pointer"
            style="background: var(--surface); border-color: var(--border);"
          >
            Close
          </button>
          {#if canMutate}
            <button
              type="button"
              onclick={() => void saveInspector()}
              class="h-8 px-4 rounded-md font-semibold cursor-pointer"
              style="background: var(--accent); color: var(--accent-fg);"
            >
              Save Value
            </button>
          {/if}
        </div>
      </div>
    </div>
  </div>
{/if}

<!-- Bulk Delete Confirmation Modal -->
{#if confirmDeleteOpen}
  <div class="st-backdrop">
    <div class="st-modal max-w-sm">
      <div class="st-modal-head">
        <div class="flex items-center gap-2">
          <span style="color: var(--danger);"><Icon name="warning" size={15} /></span>
          <h3 class="text-sm font-semibold">Confirm Deletion</h3>
        </div>
        <button
          type="button"
          disabled={deleting}
          onclick={() => (confirmDeleteOpen = false)}
          class="p-1 rounded opacity-70 hover:opacity-100 cursor-pointer"
          aria-label="Close"
        >
          <Icon name="x" size={14} />
        </button>
      </div>
      <div class="p-4 text-xs">
        <p style="color: var(--muted);">
          Delete {selectedIndices.length} selected row{selectedIndices.length === 1 ? '' : 's'} from
          <strong style="color: var(--text);">{studio.activeTable}</strong>? This cannot be undone.
        </p>
      </div>
      <div class="st-modal-foot text-xs">
        <button
          type="button"
          disabled={deleting}
          onclick={() => (confirmDeleteOpen = false)}
          class="h-8 px-3 rounded-md border cursor-pointer"
          style="background: var(--surface); border-color: var(--border);"
        >
          Cancel
        </button>
        <button
          type="button"
          disabled={deleting}
          onclick={() => void confirmBulkDelete()}
          class="h-8 px-3.5 rounded-md font-semibold cursor-pointer disabled:opacity-50"
          style="background: var(--danger); color: #fff;"
        >
          {deleting ? 'Deleting...' : 'Delete'}
        </button>
      </div>
    </div>
  </div>
{/if}

{#if importDrawerOpen}
  <div
    class="st-drawer-backdrop"
    role="presentation"
    onclick={(e) => {
      if (e.target === e.currentTarget) importDrawerOpen = false;
    }}
  >
    <div class="st-drawer !max-w-2xl">
      <div class="st-modal-head">
        <div class="flex items-center gap-2">
          <span style="color: var(--accent);"><Icon name="upload" size={15} /></span>
          <h3 class="text-sm font-semibold">Import CSV / JSON</h3>
        </div>
        <button
          type="button"
          onclick={() => (importDrawerOpen = false)}
          class="p-1 rounded opacity-70 hover:opacity-100 cursor-pointer"
          aria-label="Close"
        >
          <Icon name="x" size={14} />
        </button>
      </div>
      <TransferInfoView
        mode="import"
        onClose={() => (importDrawerOpen = false)}
        onImported={() => {
          importDrawerOpen = false;
          void fetchRows();
        }}
      />
    </div>
  </div>
{/if}
