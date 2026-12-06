<script lang="ts">
  import { studio } from '../lib/state.svelte.js';
  import Icon from './Icon.svelte';

  let {
    open = false,
    onClose,
  }: {
    open?: boolean;
    onClose?: () => void;
  } = $props();

  let filterText = $state('');
  let expanded = $state<Record<string, boolean>>({});

  let filteredTables = $derived.by(() => {
    const q = filterText.trim().toLowerCase();
    const list = studio.schema?.tables ?? [];
    if (!q) return list;
    return list.filter((t) => t.name.toLowerCase().includes(q));
  });

  let filteredViews = $derived.by(() => {
    const q = filterText.trim().toLowerCase();
    const list = studio.schema?.views ?? [];
    if (!q) return list;
    return list.filter((v) => v.name.toLowerCase().includes(q));
  });

  function toggleExpand(key: string, e: Event) {
    e.stopPropagation();
    expanded[key] = !expanded[key];
  }

  function toggleInternal() {
    studio.includeInternal = !studio.includeInternal;
    void studio.loadSchema();
  }

  async function handleDbSwitch(e: Event) {
    const path = (e.currentTarget as HTMLSelectElement).value;
    if (!path || path === studio.meta?.activePath) return;
    await studio.selectDatabase('switch', path);
  }
</script>

{#if open}
  <div
    class="md:hidden fixed inset-0 z-30 bg-black/45"
    onclick={() => onClose?.()}
    aria-hidden="true"
  ></div>
{/if}

<aside
  class="{open ? 'fixed inset-y-0 left-0 z-40 flex shadow-2xl' : 'hidden'} md:static md:flex md:shadow-none w-64 shrink-0 border-r flex-col min-h-0 select-none"
  style="background: var(--surface); border-color: var(--border);"
>
  <div class="p-2.5 border-b space-y-2" style="border-color: var(--border);">
    <div class="flex items-center justify-between gap-2">
      <div class="flex items-center gap-2 font-semibold text-sm tracking-tight min-w-0">
        <span
          class="w-7 h-7 rounded-md flex items-center justify-center shrink-0"
          style="background: var(--accent-soft); color: var(--accent);"
        >
          <Icon name="database" size={15} />
        </span>
        <span class="truncate">SQLite Studio</span>
      </div>

      <div class="flex items-center gap-1.5 shrink-0">
        {#if studio.meta}
          <span
            class="inline-flex items-center gap-1 h-6 px-1.5 rounded text-[10px] font-semibold tracking-wide border"
            style={studio.meta.readonly
              ? 'background: var(--danger-soft); border-color: var(--danger); color: var(--danger);'
              : 'background: var(--accent-soft); border-color: var(--accent); color: var(--accent);'}
          >
            {#if studio.meta.readonly}
              <Icon name="lock" size={10} />
              RO
            {:else}
              RW
            {/if}
          </span>
        {/if}

        <button
          type="button"
          onclick={() => studio.toggleTheme()}
          class="w-7 h-7 rounded-md border flex items-center justify-center cursor-pointer hover:opacity-90"
          style="background: var(--surface-2); border-color: var(--border); color: var(--text);"
          title={studio.theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
          aria-label="Toggle theme"
        >
          <Icon name={studio.theme === 'dark' ? 'sun' : 'moon'} size={14} />
        </button>
      </div>
    </div>

    {#if studio.meta}
      <div class="flex items-center gap-1.5">
        {#if studio.meta.databases.length > 0}
          <select
            aria-label="Active database"
            value={studio.meta.activePath ?? ''}
            onchange={handleDbSwitch}
            class="st-input flex-1 min-w-0 font-medium truncate"
          >
            {#each studio.meta.databases as db (db.path)}
              <option value={db.path} title={db.path}>{db.name}</option>
            {/each}
          </select>
        {/if}
        <button
          type="button"
          onclick={() => (studio.modal = 'db')}
          class="h-8 {studio.meta.databases.length > 0 ? 'w-8 justify-center' : 'flex-1 justify-center gap-1.5 px-2.5'} rounded-md border text-xs font-medium flex items-center shrink-0 cursor-pointer hover:opacity-90"
          style="background: var(--surface-2); border-color: var(--border); color: var(--text);"
          title="Open or create a database file"
          aria-label="Open or create a database file"
        >
          <Icon name="plus" size={13} />
          {#if studio.meta.databases.length === 0}
            <span>Open / New DB</span>
          {/if}
        </button>
      </div>
    {/if}

    <div class="relative flex items-center">
      <span class="absolute left-2.5 pointer-events-none" style="color: var(--muted);">
        <Icon name="search" size={13} />
      </span>
      <input
        type="text"
        bind:value={filterText}
        placeholder="Filter tables & views..."
        class="w-full h-8 pl-8 pr-7 rounded-md border text-xs outline-none"
        style="background: var(--surface-2); border-color: var(--border); color: var(--text);"
      />
      {#if filterText}
        <button
          type="button"
          onclick={() => (filterText = '')}
          class="absolute right-2 opacity-70 hover:opacity-100 cursor-pointer"
          aria-label="Clear filter"
        >
          <Icon name="x" size={12} />
        </button>
      {/if}
    </div>
  </div>

  <div class="flex-1 overflow-y-auto p-2 space-y-4">
    <section>
      <div class="flex items-center justify-between px-1.5 mb-1">
        <span class="text-[11px] font-semibold uppercase tracking-wider" style="color: var(--muted);">
          Tables ({filteredTables.length})
        </span>
        <button
          type="button"
          disabled={studio.isReadonly || !studio.meta?.activePath}
          onclick={() => (studio.modal = 'create-table')}
          class="w-5 h-5 rounded flex items-center justify-center hover:opacity-80 cursor-pointer disabled:opacity-30"
          style="color: var(--accent);"
          title="Create Table"
          aria-label="Create Table"
        >
          <Icon name="plus" size={13} />
        </button>
      </div>

      {#if filteredTables.length === 0}
        <div class="px-2 py-2 text-xs" style="color: var(--muted);">
          {studio.schema ? 'No matching tables' : 'No schema loaded'}
        </div>
      {:else}
        <ul class="space-y-0.5">
          {#each filteredTables as table (table.name)}
            {@const isActive = studio.activeTable === table.name && studio.activeObjectKind === 'table'}
            {@const expandKey = `t:${table.name}`}
            {@const isExpanded = !!expanded[expandKey]}
            {@const fkSet = new Set(table.foreignKeys.map((fk) => fk.from))}
            <li>
              <div
                role="button"
                tabindex="0"
                onclick={() => {
                  studio.selectObject(table.name, 'table');
                  onClose?.();
                }}
                onkeydown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    studio.selectObject(table.name, 'table');
                    onClose?.();
                  }
                }}
                class="group flex items-center gap-1.5 px-1.5 py-1.5 rounded-md text-xs cursor-pointer transition-colors"
                style={isActive
                  ? 'background: var(--accent-soft); color: var(--accent); font-weight: 600;'
                  : 'color: var(--text);'}
              >
                <button
                  type="button"
                  onclick={(e) => toggleExpand(expandKey, e)}
                  class="w-4 h-4 flex items-center justify-center rounded opacity-70 hover:opacity-100 cursor-pointer transition-transform {isExpanded ? 'rotate-90' : ''}"
                  aria-label="Toggle columns"
                >
                  <Icon name="chevron" size={12} />
                </button>
                <Icon name="table" size={13} />
                <span class="truncate flex-1">{table.name}</span>
                <span
                  class="text-[10px] px-1.5 py-0.5 rounded tabular-nums"
                  style="background: var(--surface-2); color: var(--muted);"
                >
                  {table.rowCount}
                </span>
              </div>

              {#if isExpanded}
                <ul class="ml-6 mt-0.5 mb-1 space-y-0.5 border-l pl-2" style="border-color: var(--border);">
                  {#each table.columns as col (col.name)}
                    {@const fk = fkSet.has(col.name) ? table.foreignKeys.find((f) => f.from === col.name) : null}
                    <li class="flex items-center justify-between gap-1.5 py-0.5 text-[11px]" style="color: var(--muted);">
                      <span class="flex items-center gap-1 min-w-0 truncate">
                        {#if col.pk > 0}
                          <span style="color: var(--warning);" title="Primary Key">
                            <Icon name="key" size={11} />
                          </span>
                        {:else if fk}
                          <span style="color: var(--accent);" title={fk.to ? `FK → ${fk.table}.${fk.to}` : `FK → ${fk.table}`}>
                            <Icon name="link" size={11} />
                          </span>
                        {/if}
                        <span class="truncate" style={col.pk > 0 ? 'color: var(--text);' : ''}>{col.name}</span>
                      </span>
                      <span class="font-mono-code text-[10px] uppercase shrink-0 opacity-80">
                        {col.type || 'ANY'}
                      </span>
                    </li>
                  {/each}
                </ul>
              {/if}
            </li>
          {/each}
        </ul>
      {/if}
    </section>

    <section>
      <div class="flex items-center justify-between px-1.5 mb-1">
        <span class="text-[11px] font-semibold uppercase tracking-wider" style="color: var(--muted);">
          Views ({filteredViews.length})
        </span>
        <button
          type="button"
          disabled={studio.isReadonly || !studio.meta?.activePath}
          onclick={() => (studio.modal = 'create-view')}
          class="w-5 h-5 rounded flex items-center justify-center hover:opacity-80 cursor-pointer disabled:opacity-30"
          style="color: var(--accent);"
          title="Create View"
          aria-label="Create View"
        >
          <Icon name="plus" size={13} />
        </button>
      </div>

      {#if filteredViews.length === 0}
        <div class="px-2 py-1 text-xs" style="color: var(--muted);">None</div>
      {:else}
        <ul class="space-y-0.5">
          {#each filteredViews as view (view.name)}
            {@const isActive = studio.activeTable === view.name && studio.activeObjectKind === 'view'}
            {@const expandKey = `v:${view.name}`}
            {@const isExpanded = !!expanded[expandKey]}
            <li>
              <div
                role="button"
                tabindex="0"
                onclick={() => {
                  studio.selectObject(view.name, 'view');
                  onClose?.();
                }}
                onkeydown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    studio.selectObject(view.name, 'view');
                    onClose?.();
                  }
                }}
                class="flex items-center gap-1.5 px-1.5 py-1.5 rounded-md text-xs cursor-pointer transition-colors"
                style={isActive
                  ? 'background: var(--accent-soft); color: var(--accent); font-weight: 600;'
                  : 'color: var(--text);'}
              >
                <button
                  type="button"
                  onclick={(e) => toggleExpand(expandKey, e)}
                  class="w-4 h-4 flex items-center justify-center rounded opacity-70 hover:opacity-100 cursor-pointer transition-transform {isExpanded ? 'rotate-90' : ''}"
                  aria-label="Toggle view columns"
                >
                  <Icon name="chevron" size={12} />
                </button>
                <Icon name="view" size={13} />
                <span class="truncate flex-1">{view.name}</span>
              </div>

              {#if isExpanded}
                <ul class="ml-6 mt-0.5 mb-1 space-y-0.5 border-l pl-2" style="border-color: var(--border);">
                  {#each view.columns as col (col.name)}
                    <li class="flex items-center justify-between gap-1.5 py-0.5 text-[11px]" style="color: var(--muted);">
                      <span class="truncate">{col.name}</span>
                      <span class="font-mono-code text-[10px] uppercase shrink-0 opacity-80">
                        {col.type || 'ANY'}
                      </span>
                    </li>
                  {/each}
                </ul>
              {/if}
            </li>
          {/each}
        </ul>
      {/if}
    </section>
  </div>

  <div class="p-2.5 border-t text-xs flex items-center justify-between gap-2" style="border-color: var(--border);">
    <label class="flex items-center gap-2 cursor-pointer select-none" style="color: var(--muted);">
      <input
        type="checkbox"
        checked={studio.includeInternal}
        onchange={toggleInternal}
      />
      <span>Internal (sqlite_*)</span>
    </label>
    {#if studio.meta?.sqliteVersion}
      <span class="text-[10px] font-mono-code tabular-nums shrink-0" style="color: var(--muted);">
        v{studio.meta.sqliteVersion}
      </span>
    {/if}
  </div>
</aside>
