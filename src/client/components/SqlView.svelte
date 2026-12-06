<script lang="ts">
  import type { SqlStatementResult } from '../../shared/types.js';
  import * as api from '../lib/api.js';
  import { formatCellDisplay } from '../lib/filter-utils.js';
  import { sqlTokenStyle, tokenizeSql } from '../lib/sql-highlight.js';
  import { studio } from '../lib/state.svelte.js';
  import Icon from './Icon.svelte';

  const TABS_KEY = 'sqlite-studio-sql-tabs';
  const HISTORY_KEY = 'sqlite-studio-sql-history';
  const SQL_KW = [
    'SELECT', 'FROM', 'WHERE', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET',
    'DELETE', 'JOIN', 'LEFT', 'INNER', 'ON', 'GROUP', 'BY', 'HAVING',
    'ORDER', 'ASC', 'DESC', 'LIMIT', 'OFFSET', 'DISTINCT', 'AS', 'AND', 'OR',
    'NOT', 'NULL', 'IS', 'IN', 'LIKE', 'PRAGMA', 'EXPLAIN', 'QUERY', 'PLAN',
  ];

  interface QueryTab {
    id: string;
    title: string;
    sql: string;
  }

  interface HistoryItem {
    id: string;
    sql: string;
    ts: number;
    durationMs: number;
    ok: boolean;
    error?: string;
  }

  interface AcItem {
    label: string;
    kind: string;
  }

  function loadInitialTabs(): { tabs: QueryTab[]; activeId: string } {
    try {
      const raw = window.localStorage.getItem(TABS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as { tabs?: QueryTab[]; activeId?: string };
        if (Array.isArray(parsed.tabs) && parsed.tabs.length > 0) {
          return {
            tabs: parsed.tabs,
            activeId: parsed.activeId ?? parsed.tabs[0].id,
          };
        }
      }
    } catch {
      // Ignore corrupt storage
    }
    const first: QueryTab = {
      id: 'tab-1',
      title: 'Query 1',
      sql: studio.activeTable
        ? `SELECT * FROM "${studio.activeTable.replace(/"/g, '""')}" LIMIT 100;`
        : 'SELECT sqlite_version();',
    };
    return { tabs: [first], activeId: first.id };
  }

  function loadInitialHistory(): HistoryItem[] {
    try {
      const raw = window.localStorage.getItem(HISTORY_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed;
      }
    } catch {
      // Ignore corrupt storage
    }
    return [];
  }

  const initial = loadInitialTabs();
  let tabs = $state<QueryTab[]>(initial.tabs);
  let activeTabId = $state(initial.activeId);
  let history = $state<HistoryItem[]>(loadInitialHistory());

  let wrapInTx = $state(false);
  let running = $state(false);
  let runError = $state<string | null>(null);
  let results = $state<SqlStatementResult[]>([]);
  let activeResultIdx = $state(0);

  let showHistory = $state(false);
  let historySearch = $state('');
  let chipTable = $state<string | null>(null);

  let textareaEl = $state<HTMLTextAreaElement | null>(null);
  let preEl = $state<HTMLPreElement | null>(null);

  // Autocomplete
  let acOpen = $state(false);
  let acItems = $state<AcItem[]>([]);
  let acIdx = $state(0);
  let acPrefixStart = $state(0);
  let acPrefixEnd = $state(0);

  let activeTab = $derived(tabs.find((t) => t.id === activeTabId) ?? tabs[0]);
  let currentResult = $derived(results[activeResultIdx] ?? null);

  let filteredHistory = $derived.by(() => {
    const q = historySearch.trim().toLowerCase();
    if (!q) return history;
    return history.filter((h) => h.sql.toLowerCase().includes(q));
  });

  let chipColumns = $derived.by(() => {
    if (!chipTable || !studio.schema) return [];
    const t = studio.schema.tables.find((x) => x.name === chipTable);
    if (t) return t.columns.map((c) => c.name);
    const v = studio.schema.views.find((x) => x.name === chipTable);
    return v ? v.columns.map((c) => c.name) : [];
  });

  $effect(() => {
    try {
      window.localStorage.setItem(TABS_KEY, JSON.stringify({ tabs, activeId: activeTabId }));
    } catch {
      // Ignore storage quota errors
    }
  });

  $effect(() => {
    try {
      window.localStorage.setItem(HISTORY_KEY, JSON.stringify(history.slice(0, 100)));
    } catch {
      // Ignore storage quota errors
    }
  });

  function updateActiveSql(nextSql: string) {
    tabs = tabs.map((t) => (t.id === activeTab.id ? { ...t, sql: nextSql } : t));
  }

  function addTab() {
    const num = tabs.length + 1;
    const id = `tab-${Date.now()}`;
    const next: QueryTab = { id, title: `Query ${num}`, sql: '' };
    tabs = [...tabs, next];
    activeTabId = id;
    acOpen = false;
  }

  function closeTab(id: string, e: Event) {
    e.stopPropagation();
    if (tabs.length === 1) {
      tabs = [{ ...tabs[0], sql: '' }];
      return;
    }
    const idx = tabs.findIndex((t) => t.id === id);
    const nextTabs = tabs.filter((t) => t.id !== id);
    tabs = nextTabs;
    if (activeTabId === id) {
      activeTabId = nextTabs[Math.max(0, idx - 1)].id;
    }
  }

  function syncScroll() {
    if (!textareaEl || !preEl) return;
    preEl.scrollTop = textareaEl.scrollTop;
    preEl.scrollLeft = textareaEl.scrollLeft;
  }

  function computeAutocomplete(force = false) {
    if (!textareaEl) return;
    const pos = textareaEl.selectionStart;
    const before = activeTab.sql.slice(0, pos);
    const match = /([A-Za-z0-9_$]+(?:\.[A-Za-z0-9_$]*)?)$/.exec(before);
    if (!match && !force) {
      acOpen = false;
      return;
    }

    const token = match ? match[1] : '';
    const dotIdx = token.indexOf('.');
    const items: AcItem[] = [];

    if (dotIdx >= 0) {
      const tbl = token.slice(0, dotIdx).toLowerCase();
      const colPref = token.slice(dotIdx + 1).toLowerCase();
      acPrefixStart = pos - (token.length - dotIdx - 1);
      acPrefixEnd = pos;
      const t = studio.schema?.tables.find((x) => x.name.toLowerCase() === tbl);
      const v = studio.schema?.views.find((x) => x.name.toLowerCase() === tbl);
      for (const c of (t?.columns ?? v?.columns ?? [])) {
        if (!colPref || c.name.toLowerCase().startsWith(colPref)) {
          items.push({ label: c.name, kind: `${c.type || 'col'}` });
        }
      }
    } else {
      const pref = token.toLowerCase();
      if (!force && pref.length < 1) {
        acOpen = false;
        return;
      }
      acPrefixStart = pos - token.length;
      acPrefixEnd = pos;
      const seen = new Set<string>();
      for (const t of studio.schema?.tables ?? []) {
        if ((!pref || t.name.toLowerCase().includes(pref)) && !seen.has(t.name)) {
          seen.add(t.name);
          items.push({ label: t.name, kind: 'table' });
        }
      }
      for (const v of studio.schema?.views ?? []) {
        if ((!pref || v.name.toLowerCase().includes(pref)) && !seen.has(v.name)) {
          seen.add(v.name);
          items.push({ label: v.name, kind: 'view' });
        }
      }
      for (const t of studio.schema?.tables ?? []) {
        for (const c of t.columns) {
          if ((!pref || c.name.toLowerCase().startsWith(pref)) && !seen.has(c.name)) {
            seen.add(c.name);
            items.push({ label: c.name, kind: `col (${t.name})` });
          }
        }
      }
      for (const kw of SQL_KW) {
        if ((!pref || kw.toLowerCase().startsWith(pref)) && !seen.has(kw)) {
          seen.add(kw);
          items.push({ label: kw, kind: 'keyword' });
        }
      }
    }

    acItems = items.slice(0, 12);
    acIdx = 0;
    acOpen = acItems.length > 0;
  }

  function acceptAutocomplete(item: AcItem) {
    if (!textareaEl) return;
    const sql = activeTab.sql;
    const next = sql.slice(0, acPrefixStart) + item.label + sql.slice(acPrefixEnd);
    const cursor = acPrefixStart + item.label.length;
    updateActiveSql(next);
    acOpen = false;
    requestAnimationFrame(() => {
      if (textareaEl) {
        textareaEl.focus();
        textareaEl.setSelectionRange(cursor, cursor);
      }
    });
  }

  function insertTextAtCursor(snippet: string) {
    if (!textareaEl) {
      updateActiveSql(activeTab.sql + (activeTab.sql ? ' ' : '') + snippet);
      return;
    }
    const start = textareaEl.selectionStart;
    const end = textareaEl.selectionEnd;
    const sql = activeTab.sql;
    const next = sql.slice(0, start) + snippet + sql.slice(end);
    const cursor = start + snippet.length;
    updateActiveSql(next);
    requestAnimationFrame(() => {
      if (textareaEl) {
        textareaEl.focus();
        textareaEl.setSelectionRange(cursor, cursor);
      }
    });
  }

  function handleKeyDown(e: KeyboardEvent) {
    if (acOpen) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        acIdx = (acIdx + 1) % acItems.length;
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        acIdx = (acIdx - 1 + acItems.length) % acItems.length;
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        acceptAutocomplete(acItems[acIdx]);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        acOpen = false;
        return;
      }
    }

    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      void runQuery(true);
      return;
    }

    if (e.ctrlKey && e.key === ' ') {
      e.preventDefault();
      computeAutocomplete(true);
      return;
    }

    if (e.key === 'Tab' && textareaEl) {
      e.preventDefault();
      const start = textareaEl.selectionStart;
      const end = textareaEl.selectionEnd;
      const sql = activeTab.sql;
      updateActiveSql(sql.slice(0, start) + '  ' + sql.slice(end));
      requestAnimationFrame(() => {
        if (textareaEl) {
          textareaEl.setSelectionRange(start + 2, start + 2);
        }
      });
    }
  }

  async function runQuery(useSelection = true) {
    if (running) return;
    let sqlToRun = activeTab.sql;
    if (useSelection && textareaEl && textareaEl.selectionStart !== textareaEl.selectionEnd) {
      sqlToRun = activeTab.sql.slice(textareaEl.selectionStart, textareaEl.selectionEnd);
    }
    if (!sqlToRun.trim()) return;

    running = true;
    runError = null;
    acOpen = false;
    const t0 = performance.now();

    try {
      const res = await api.executeSql(sqlToRun, wrapInTx);
      results = res.results;
      activeResultIdx = 0;

      const totalMs = res.results.reduce((s, r) => s + r.durationMs, 0);
      history = [
        { id: `h-${Date.now()}`, sql: sqlToRun.trim(), ts: Date.now(), durationMs: totalMs, ok: true },
        ...history,
      ].slice(0, 100);

      if (/\b(CREATE|DROP|ALTER|INSERT|UPDATE|DELETE)\b/i.test(sqlToRun)) {
        void studio.loadSchema();
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Query failed';
      runError = msg;
      results = [];
      history = [
        {
          id: `h-${Date.now()}`,
          sql: sqlToRun.trim(),
          ts: Date.now(),
          durationMs: Math.round(performance.now() - t0),
          ok: false,
          error: msg,
        },
        ...history,
      ].slice(0, 100);
    } finally {
      running = false;
    }
  }

  async function exportCurrent(format: 'csv' | 'json') {
    if (!currentResult) return;
    try {
      const blob = await api.exportQueryResult(currentResult.columns, currentResult.rows, format);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `query-result.${format}`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      studio.showToast(err instanceof Error ? err.message : 'Export failed', 'error');
    }
  }
</script>

<div class="flex-1 flex min-h-0 overflow-hidden text-xs">
  <div class="flex-1 flex flex-col min-w-0 min-h-0">
    <!-- Console Tab Strip & Actions -->
    <div class="px-3 py-1.5 border-b flex flex-wrap items-center justify-between gap-2" style="background: var(--surface); border-color: var(--border);">
      <div class="flex items-center gap-1 overflow-x-auto">
        {#each tabs as tab (tab.id)}
          <div
            role="button"
            tabindex="0"
            onclick={() => (activeTabId = tab.id)}
            onkeydown={(e) => {
              if (e.key === 'Enter') activeTabId = tab.id;
            }}
            class="h-7 px-2.5 rounded border flex items-center gap-1.5 cursor-pointer shrink-0"
            style={tab.id === activeTab.id
              ? 'background: var(--accent-soft); border-color: var(--accent); color: var(--accent); font-weight: 600;'
              : 'background: var(--surface-2); border-color: var(--border); color: var(--muted);'}
          >
            <span>{tab.title}</span>
            <button
              type="button"
              onclick={(e) => closeTab(tab.id, e)}
              class="opacity-60 hover:opacity-100 cursor-pointer"
              aria-label="Close query tab"
            >
              <Icon name="x" size={11} />
            </button>
          </div>
        {/each}
        <button
          type="button"
          onclick={addTab}
          class="w-7 h-7 rounded border flex items-center justify-center cursor-pointer"
          style="background: var(--surface-2); border-color: var(--border); color: var(--text);"
          title="New query tab"
          aria-label="New query tab"
        >
          <Icon name="plus" size={13} />
        </button>
      </div>

      <div class="flex items-center gap-2">
        <label class="flex items-center gap-1.5 cursor-pointer" style="color: var(--muted);">
          <input type="checkbox" bind:checked={wrapInTx} />
          <span>Transaction</span>
        </label>
        <button
          type="button"
          onclick={() => (showHistory = !showHistory)}
          class="h-7 px-2.5 rounded border flex items-center gap-1 cursor-pointer"
          style={showHistory
            ? 'background: var(--accent-soft); border-color: var(--accent); color: var(--accent);'
            : 'background: var(--surface-2); border-color: var(--border);'}
        >
          <span>History ({history.length})</span>
        </button>
        <button
          type="button"
          disabled={running || !activeTab.sql.trim()}
          onclick={() => runQuery(true)}
          class="h-7 px-3 rounded font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
          style="background: var(--accent); color: var(--accent-fg);"
          title="Run query or selection (Ctrl/Cmd+Enter)"
        >
          <Icon name="play" size={12} />
          <span>{running ? 'Running...' : 'Run'}</span>
        </button>
      </div>
    </div>

    <!-- Schema Chips -->
    {#if studio.schema && (studio.schema.tables.length > 0 || studio.schema.views.length > 0)}
      <div class="px-3 py-1.5 border-b flex flex-col gap-1" style="background: var(--bg); border-color: var(--border);">
        <div class="flex items-center gap-1.5 overflow-x-auto">
          <span class="text-[11px] shrink-0" style="color: var(--muted);">Schema:</span>
          {#each studio.schema.tables as t (t.name)}
            <button
              type="button"
              onclick={() => {
                chipTable = chipTable === t.name ? null : t.name;
                insertTextAtCursor(t.name);
              }}
              class="px-2 py-0.5 rounded border font-mono-code text-[11px] shrink-0 cursor-pointer"
              style={chipTable === t.name
                ? 'background: var(--accent-soft); border-color: var(--accent); color: var(--accent);'
                : 'background: var(--surface); border-color: var(--border); color: var(--text);'}
            >
              {t.name}
            </button>
          {/each}
          {#each studio.schema.views as v (v.name)}
            <button
              type="button"
              onclick={() => {
                chipTable = chipTable === v.name ? null : v.name;
                insertTextAtCursor(v.name);
              }}
              class="px-2 py-0.5 rounded border font-mono-code text-[11px] shrink-0 cursor-pointer"
              style={chipTable === v.name
                ? 'background: var(--accent-soft); border-color: var(--accent); color: var(--accent);'
                : 'background: var(--surface); border-color: var(--border); color: var(--muted);'}
            >
              {v.name} (view)
            </button>
          {/each}
        </div>
        {#if chipColumns.length > 0}
          <div class="flex items-center gap-1 overflow-x-auto">
            <span class="text-[10px] shrink-0" style="color: var(--muted);">{chipTable}:</span>
            {#each chipColumns as colName (colName)}
              <button
                type="button"
                onclick={() => insertTextAtCursor(colName)}
                class="px-1.5 py-0.5 rounded font-mono-code text-[10px] shrink-0 cursor-pointer"
                style="background: var(--surface-2); color: var(--muted);"
              >
                {colName}
              </button>
            {/each}
          </div>
        {/if}
      </div>
    {/if}

    <!-- Layered Syntax-Highlighted Editor -->
    <div class="relative h-48 shrink-0 border-b" style="background: var(--bg); border-color: var(--border);">
      <pre
        bind:this={preEl}
        aria-hidden="true"
        class="absolute inset-0 m-0 p-3 font-mono-code text-xs leading-5 whitespace-pre-wrap break-words overflow-auto pointer-events-none"
      >{#each tokenizeSql(activeTab.sql) as tok}<span style={sqlTokenStyle(tok.type)}>{tok.text}</span>{/each}{activeTab.sql.endsWith('\n') ? ' ' : ''}</pre>
      <textarea
        bind:this={textareaEl}
        value={activeTab.sql}
        oninput={(e) => {
          updateActiveSql((e.currentTarget as HTMLTextAreaElement).value);
          computeAutocomplete(false);
        }}
        onscroll={syncScroll}
        onkeydown={handleKeyDown}
        onblur={() => setTimeout(() => (acOpen = false), 150)}
        spellcheck="false"
        placeholder="Write SQL here... (Ctrl/Cmd+Enter to run, Ctrl+Space for autocomplete)"
        class="relative z-10 w-full h-full p-3 font-mono-code text-xs leading-5 bg-transparent text-transparent outline-none resize-none overflow-auto"
        style="caret-color: var(--text);"
      ></textarea>

      {#if acOpen}
        <div
          class="absolute left-3 bottom-2 z-20 w-72 max-h-44 overflow-y-auto rounded-lg border shadow-xl"
          style="background: var(--surface); border-color: var(--border);"
        >
          {#each acItems as item, idx (`${item.label}-${item.kind}`)}
            <button
              type="button"
              onmousedown={(e) => {
                e.preventDefault();
                acceptAutocomplete(item);
              }}
              class="w-full px-2.5 py-1.5 text-left flex items-center justify-between gap-2 cursor-pointer text-[11px]"
              style={idx === acIdx
                ? 'background: var(--accent-soft); color: var(--accent);'
                : 'color: var(--text);'}
            >
              <span class="font-mono-code font-medium truncate">{item.label}</span>
              <span class="text-[10px] shrink-0" style="color: var(--muted);">{item.kind}</span>
            </button>
          {/each}
        </div>
      {/if}
    </div>

    <!-- Results Area -->
    <div class="flex-1 flex flex-col min-h-0 overflow-hidden">
      {#if runError}
        <div class="m-3 p-3 rounded-lg border font-mono-code" style="background: var(--danger-soft); border-color: var(--danger); color: var(--danger);">
          {runError}
        </div>
      {:else if results.length === 0}
        <div class="flex-1 flex items-center justify-center p-6" style="color: var(--muted);">
          Run a query with <span class="mx-1 px-1.5 py-0.5 rounded border font-mono-code" style="border-color: var(--border);">Ctrl/Cmd+Enter</span> to see results.
        </div>
      {:else if currentResult}
        <div class="px-3 py-1.5 border-b flex flex-wrap items-center justify-between gap-2 shrink-0" style="background: var(--surface); border-color: var(--border);">
          <div class="flex flex-wrap items-center gap-2">
            {#if results.length > 1}
              <div class="flex items-center gap-1">
                {#each results as res, idx (idx)}
                  <button
                    type="button"
                    onclick={() => (activeResultIdx = idx)}
                    class="px-2 py-0.5 rounded border text-[11px] cursor-pointer"
                    style={idx === activeResultIdx
                      ? 'background: var(--accent-soft); border-color: var(--accent); color: var(--accent);'
                      : 'background: var(--surface-2); border-color: var(--border);'}
                  >
                    Stmt {idx + 1}
                  </button>
                {/each}
              </div>
            {/if}

            <span class="tabular-nums" style="color: var(--muted);">
              {currentResult.durationMs.toFixed(1)} ms
            </span>
            {#if currentResult.columns.length > 0}
              <span style="color: var(--success);">
                {currentResult.rows.length} row{currentResult.rows.length === 1 ? '' : 's'}
              </span>
            {:else}
              <span style="color: var(--success);">
                {currentResult.changes} change{currentResult.changes === 1 ? '' : 's'}
                {#if currentResult.lastInsertRowid !== null}
                  · rowid {typeof currentResult.lastInsertRowid === 'object' ? currentResult.lastInsertRowid.value : currentResult.lastInsertRowid}
                {/if}
              </span>
            {/if}
          </div>

          {#if currentResult.columns.length > 0}
            <div class="flex items-center gap-1.5">
              <button
                type="button"
                onclick={() => exportCurrent('csv')}
                class="h-6 px-2 rounded border flex items-center gap-1 cursor-pointer text-[11px]"
                style="background: var(--surface-2); border-color: var(--border);"
              >
                <Icon name="download" size={11} />
                <span>CSV</span>
              </button>
              <button
                type="button"
                onclick={() => exportCurrent('json')}
                class="h-6 px-2 rounded border flex items-center gap-1 cursor-pointer text-[11px]"
                style="background: var(--surface-2); border-color: var(--border);"
              >
                <Icon name="download" size={11} />
                <span>JSON</span>
              </button>
            </div>
          {/if}
        </div>

        {#if currentResult.columns.length > 0}
          <div class="flex-1 overflow-auto">
            <table class="w-full text-left border-collapse">
              <thead class="sticky top-0 z-10" style="background: var(--surface-2);">
                <tr class="border-b" style="border-color: var(--border);">
                  {#each currentResult.columns as col, cIdx (cIdx)}
                    <th class="px-3 py-1.5 font-semibold font-mono-code whitespace-nowrap border-r last:border-r-0" style="border-color: var(--border);">
                      {col}
                    </th>
                  {/each}
                </tr>
              </thead>
              <tbody>
                {#each currentResult.rows as row, rIdx (rIdx)}
                  <tr class="border-b" style="border-color: var(--border);">
                    {#each currentResult.columns as col, cIdx (cIdx)}
                      {@const disp = formatCellDisplay(row[col] ?? null)}
                      <td
                        class="px-3 py-1.5 font-mono-code whitespace-nowrap max-w-80 truncate border-r last:border-r-0"
                        style="border-color: var(--border); {disp.kind === 'null' ? 'color: var(--muted); font-style: italic;' : ''}"
                        title={disp.fullText}
                      >
                        {disp.text}
                      </td>
                    {/each}
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        {:else}
          <div class="p-4" style="color: var(--muted);">
            Statement executed successfully ({currentResult.changes} rows affected).
          </div>
        {/if}
      {/if}
    </div>
  </div>

  <!-- Query History Drawer -->
  {#if showHistory}
    <aside class="w-72 shrink-0 border-l flex flex-col min-h-0" style="background: var(--surface); border-color: var(--border);">
      <div class="p-2.5 border-b space-y-2" style="border-color: var(--border);">
        <div class="flex items-center justify-between">
          <span class="font-semibold">Query History</span>
          <button
            type="button"
            onclick={() => (history = [])}
            class="text-[11px] underline cursor-pointer"
            style="color: var(--danger);"
          >
            Clear
          </button>
        </div>
        <input
          type="text"
          bind:value={historySearch}
          placeholder="Search history..."
          class="w-full h-7 px-2 rounded border outline-none"
          style="background: var(--surface-2); border-color: var(--border); color: var(--text);"
        />
      </div>

      <div class="flex-1 overflow-y-auto p-2 space-y-1.5">
        {#if filteredHistory.length === 0}
          <p class="p-2 text-center" style="color: var(--muted);">No matching queries</p>
        {:else}
          {#each filteredHistory as item (item.id)}
            <button
              type="button"
              onclick={() => updateActiveSql(item.sql)}
              class="w-full p-2 rounded border text-left space-y-1 cursor-pointer hover:opacity-90"
              style="background: var(--surface-2); border-color: var(--border);"
            >
              <div class="flex items-center justify-between text-[10px]" style="color: var(--muted);">
                <span style="color: {item.ok ? 'var(--success)' : 'var(--danger)'};">
                  {item.ok ? `${item.durationMs.toFixed(1)} ms` : 'ERROR'}
                </span>
                <span>{new Date(item.ts).toLocaleTimeString()}</span>
              </div>
              <pre class="font-mono-code text-[11px] whitespace-pre-wrap line-clamp-3">{item.sql}</pre>
            </button>
          {/each}
        {/if}
      </div>
    </aside>
  {/if}
</div>
