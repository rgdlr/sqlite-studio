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
  let menuOpen = $state(false);

  let activeDbName = $derived(
    studio.meta?.databases.find((d) => d.path === studio.meta?.activePath)?.name ?? 'SQLite Studio'
  );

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

  async function switchDb(path: string) {
    menuOpen = false;
    if (!path || path === studio.meta?.activePath) return;
    await studio.selectDatabase('switch', path);
  }
</script>

<svelte:window
  onkeydown={(e) => {
    if (e.key === 'Escape' && menuOpen) menuOpen = false;
  }}
/>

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
  <div class="p-3 space-y-2.5 relative">
    <button
      type="button"
      onclick={() => (menuOpen = !menuOpen)}
      aria-expanded={menuOpen}
      aria-label="Workspace menu"
      class="w-full h-9 px-2.5 rounded-lg border flex items-center justify-between gap-2 cursor-pointer hover:opacity-95"
      style="background: var(--surface-2); border-color: var(--border); color: var(--text);"
    >
      <span class="flex items-center gap-2 min-w-0">
        <span
          class="w-6 h-6 rounded-md flex items-center justify-center shrink-0"
          style="background: var(--accent-soft); color: var(--accent);"
        >
          <Icon name="database" size={13} />
        </span>
        <span class="text-xs font-semibold truncate">{activeDbName}</span>
      </span>

      <span class="flex items-center gap-1.5 shrink-0">
        {#if studio.meta}
          <span
            class="inline-flex items-center gap-0.5 h-5 px-1.5 rounded text-[11px] font-medium"
            style={studio.meta.readonly
              ? 'background: var(--danger-soft); color: var(--danger);'
              : 'background: var(--accent-soft); color: var(--accent);'}
          >
            {#if studio.meta.readonly}
              <Icon name="lock" size={9} />
              RO
            {:else}
              RW
            {/if}
          </span>
        {/if}
        <span class="transition-transform {menuOpen ? 'rotate-90' : ''}" style="color: var(--muted);">
          <Icon name="chevron" size={13} />
        </span>
      </span>
    </button>

    {#if menuOpen}
      <div
        class="fixed inset-0 z-40"
        onclick={() => (menuOpen = false)}
        aria-hidden="true"
      ></div>
      <div
        class="st-menu absolute left-3 right-3 top-14 z-50 p-2.5 space-y-3 text-xs"
      >
        <div class="px-2 flex items-center justify-between">
          <span class="font-semibold tracking-tight">SQLite Studio</span>
          {#if studio.meta?.sqliteVersion}
            <span class="text-[11px] font-mono-code tabular-nums" style="color: var(--muted);">
              v{studio.meta.sqliteVersion}
            </span>
          {/if}
        </div>

        {#if studio.meta?.databases.length}
          <div class="space-y-1 max-h-44 overflow-y-auto">
            <div class="px-2 text-[11px] font-medium" style="color: var(--muted);">
              Databases
            </div>
            {#each studio.meta.databases as db (db.path)}
              {@const isCur = db.path === studio.meta.activePath}
              <button
                type="button"
                onclick={() => void switchDb(db.path)}
                class="w-full px-2 py-1.5 rounded-md flex items-center justify-between gap-2 text-left cursor-pointer {isCur ? '' : 'st-menu-item'}"
                style={isCur
                  ? 'background: var(--accent-soft); color: var(--accent); font-weight: 600;'
                  : 'color: var(--text);'}
                title={db.path}
              >
                <span class="truncate">{db.name}</span>
                {#if isCur}
                  <Icon name="check" size={12} />
                {/if}
              </button>
            {/each}
          </div>
        {/if}

        <div class="space-y-0.5">
          <button
            type="button"
            onclick={() => {
              menuOpen = false;
              studio.modal = 'db';
            }}
            class="st-menu-item w-full px-2 py-1.5 rounded-md flex items-center gap-2 text-left cursor-pointer"
            style="color: var(--text);"
          >
            <Icon name="plus" size={13} />
            <span>Open or create DB...</span>
          </button>

          <button
            type="button"
            onclick={() => studio.toggleTheme()}
            class="st-menu-item w-full px-2 py-1.5 rounded-md flex items-center justify-between text-left cursor-pointer"
            style="color: var(--text);"
          >
            <span class="flex items-center gap-2">
              <Icon name={studio.theme === 'dark' ? 'sun' : 'moon'} size={13} />
              <span>Theme</span>
            </span>
            <span class="text-[11px] capitalize" style="color: var(--muted);">{studio.theme}</span>
          </button>

          <label class="st-menu-item w-full px-2 py-1.5 rounded-md flex items-center justify-between cursor-pointer select-none">
            <span style="color: var(--text);">Internal tables</span>
            <input
              type="checkbox"
              checked={studio.includeInternal}
              onchange={toggleInternal}
            />
          </label>
        </div>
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

  <div class="flex-1 overflow-y-auto px-3 pb-3 space-y-4">
    <div class="space-y-0.5">
      <button
        type="button"
        onclick={() => {
          studio.setTab('sql');
          onClose?.();
        }}
        class="w-full px-2 py-1.5 rounded-md text-xs flex items-center gap-2 cursor-pointer transition-colors {studio.activeTab === 'sql' ? '' : 'st-menu-item'}"
        style={studio.activeTab === 'sql'
          ? 'background: var(--accent-soft); color: var(--accent); font-weight: 600;'
          : 'color: var(--text);'}
      >
        <Icon name="sql" size={14} />
        <span>SQL Console</span>
      </button>
      <button
        type="button"
        onclick={() => {
          studio.setTab('info');
          onClose?.();
        }}
        class="w-full px-2 py-1.5 rounded-md text-xs flex items-center gap-2 cursor-pointer transition-colors {studio.activeTab === 'info' ? '' : 'st-menu-item'}"
        style={studio.activeTab === 'info'
          ? 'background: var(--accent-soft); color: var(--accent); font-weight: 600;'
          : 'color: var(--text);'}
      >
        <Icon name="info" size={14} />
        <span>Database Info</span>
      </button>
    </div>

    <section>
      <div class="flex items-center justify-between px-1 mb-1.5">
        <span class="text-[11px] font-medium" style="color: var(--muted);">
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
            {@const isActive = studio.activeTab !== 'sql' && studio.activeTab !== 'info' && studio.activeTable === table.name && studio.activeObjectKind === 'table'}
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
      <div class="flex items-center justify-between px-1 mb-1.5">
        <span class="text-[11px] font-medium" style="color: var(--muted);">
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
            {@const isActive = studio.activeTab !== 'sql' && studio.activeTab !== 'info' && studio.activeTable === view.name && studio.activeObjectKind === 'view'}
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
</aside>
