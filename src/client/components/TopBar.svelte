<script lang="ts">
  import { studio } from '../lib/state.svelte.js';
  import Icon from './Icon.svelte';

  let {
    onToggleSidebar,
  }: {
    onToggleSidebar?: () => void;
  } = $props();

  let dbPopoverOpen = $state(false);
  let dbAction = $state<'open' | 'create'>('open');
  let dbPathInput = $state('');
  let dbSubmitting = $state(false);
  let dbErr = $state<string | null>(null);

  async function handleSwitch(e: Event) {
    const path = (e.currentTarget as HTMLSelectElement).value;
    if (!path || path === studio.meta?.activePath) return;
    await studio.selectDatabase('switch', path);
  }

  async function submitDbAction(e: Event) {
    e.preventDefault();
    const target = dbPathInput.trim();
    if (!target) return;
    dbSubmitting = true;
    dbErr = null;
    try {
      await studio.selectDatabase(dbAction, target);
      dbPathInput = '';
      dbPopoverOpen = false;
    } catch (err) {
      dbErr = err instanceof Error ? err.message : 'Failed to open database';
    } finally {
      dbSubmitting = false;
    }
  }
</script>

<header
  class="h-12 shrink-0 flex items-center justify-between gap-2 px-3 border-b"
  style="background: var(--surface); border-color: var(--border);"
>
  <div class="flex items-center gap-2 sm:gap-3 min-w-0">
    {#if studio.meta?.activePath && onToggleSidebar}
      <button
        type="button"
        onclick={onToggleSidebar}
        class="md:hidden w-8 h-8 rounded-md border flex items-center justify-center shrink-0 cursor-pointer"
        style="background: var(--surface-2); border-color: var(--border); color: var(--text);"
        aria-label="Toggle schema sidebar"
        title="Toggle schema sidebar"
      >
        <Icon name="menu" size={15} />
      </button>
    {/if}

    <div class="flex items-center gap-2 font-semibold text-sm tracking-tight shrink-0">
      <span
        class="w-7 h-7 rounded-md flex items-center justify-center"
        style="background: var(--accent-soft); color: var(--accent);"
      >
        <Icon name="database" size={16} />
      </span>
      <span class="hidden sm:inline">SQLite Studio</span>
    </div>

    {#if studio.meta}
      <div class="flex items-center gap-1.5 min-w-0">
        {#if studio.meta.databases.length > 0}
          <select
            aria-label="Active database"
            value={studio.meta.activePath ?? ''}
            onchange={handleSwitch}
            class="h-8 px-2 sm:px-2.5 rounded-md border text-xs font-medium min-w-0 max-w-36 sm:max-w-64 truncate outline-none"
            style="background: var(--surface-2); border-color: var(--border); color: var(--text);"
          >
            {#each studio.meta.databases as db (db.path)}
              <option value={db.path} title={db.path}>{db.name}</option>
            {/each}
          </select>
        {/if}

        <div class="relative shrink-0">
          <button
            type="button"
            onclick={() => {
              dbPopoverOpen = !dbPopoverOpen;
              dbErr = null;
            }}
            class="h-8 px-2 sm:px-2.5 rounded-md border text-xs font-medium whitespace-nowrap flex items-center gap-1.5 hover:opacity-90 cursor-pointer"
            style="background: var(--surface-2); border-color: var(--border); color: var(--text);"
            title="Open or create a database file"
            aria-label="Open or create a database file"
          >
            <Icon name="plus" size={13} />
            <span class="hidden sm:inline">Open / New</span>
          </button>

          {#if dbPopoverOpen}
            <div
              class="fixed sm:absolute left-3 right-3 sm:left-0 sm:right-auto top-13 sm:top-10 z-50 sm:w-80 p-3 rounded-lg border shadow-xl"
              style="background: var(--surface); border-color: var(--border);"
            >
              <form onsubmit={submitDbAction} class="space-y-2.5">
                <div class="flex items-center justify-between">
                  <span class="text-xs font-semibold">Open or Create Database</span>
                  <button
                    type="button"
                    onclick={() => (dbPopoverOpen = false)}
                    class="p-0.5 rounded opacity-70 hover:opacity-100 cursor-pointer"
                    aria-label="Close"
                  >
                    <Icon name="x" size={13} />
                  </button>
                </div>

                <div class="flex gap-1 text-xs">
                  <button
                    type="button"
                    disabled={studio.isReadonly}
                    onclick={() => (dbAction = 'open')}
                    class="flex-1 py-1 rounded border font-medium cursor-pointer disabled:opacity-40"
                    style={dbAction === 'open'
                      ? 'background: var(--accent-soft); border-color: var(--accent); color: var(--accent);'
                      : 'background: var(--surface-2); border-color: var(--border); color: var(--muted);'}
                  >
                    Open Existing
                  </button>
                  <button
                    type="button"
                    disabled={studio.isReadonly}
                    onclick={() => (dbAction = 'create')}
                    class="flex-1 py-1 rounded border font-medium cursor-pointer disabled:opacity-40"
                    style={dbAction === 'create'
                      ? 'background: var(--accent-soft); border-color: var(--accent); color: var(--accent);'
                      : 'background: var(--surface-2); border-color: var(--border); color: var(--muted);'}
                  >
                    Create New
                  </button>
                </div>

                <input
                  type="text"
                  disabled={studio.isReadonly}
                  bind:value={dbPathInput}
                  placeholder={dbAction === 'create' ? './new-app.db' : './path/to/file.db'}
                  class="w-full h-8 px-2.5 rounded border text-xs font-mono-code outline-none disabled:opacity-40"
                  style="background: var(--surface-2); border-color: var(--border); color: var(--text);"
                />
                <div class="text-[11px] truncate" style="color: var(--muted);" title={studio.meta.cwd}>
                  cwd: {studio.meta.cwd}
                </div>

                {#if dbErr}
                  <p class="text-[11px]" style="color: var(--danger);">{dbErr}</p>
                {/if}

                <div class="flex justify-end gap-2">
                  <button
                    type="submit"
                    disabled={studio.isReadonly || dbSubmitting || !dbPathInput.trim()}
                    class="h-7 px-3 rounded text-xs font-medium cursor-pointer disabled:opacity-50"
                    style="background: var(--accent); color: var(--accent-fg);"
                  >
                    {dbSubmitting ? 'Working...' : dbAction === 'create' ? 'Create' : 'Open'}
                  </button>
                </div>
              </form>
            </div>
          {/if}
        </div>
      </div>
    {/if}
  </div>

  <div class="flex items-center gap-2 shrink-0">
    {#if studio.meta}
      {#if studio.meta.sqliteVersion}
        <span
          class="hidden sm:inline-flex items-center px-2 py-0.5 rounded text-[11px] font-mono-code border"
          style="background: var(--surface-2); border-color: var(--border); color: var(--muted);"
        >
          SQLite {studio.meta.sqliteVersion}
        </span>
      {/if}

      <span
        class="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-semibold tracking-wide border"
        style={studio.meta.readonly
          ? 'background: var(--danger-soft); border-color: var(--danger); color: var(--danger);'
          : 'background: var(--accent-soft); border-color: var(--accent); color: var(--accent);'}
      >
        {#if studio.meta.readonly}
          <Icon name="lock" size={11} />
          READ-ONLY
        {:else}
          RW
        {/if}
      </span>
    {/if}

    <button
      type="button"
      onclick={() => studio.setTab('info')}
      disabled={!studio.meta?.activePath}
      class="h-8 px-2.5 rounded-md border text-xs font-medium flex items-center gap-1.5 cursor-pointer disabled:opacity-40"
      style={studio.activeTab === 'info'
        ? 'background: var(--accent-soft); border-color: var(--accent); color: var(--accent);'
        : 'background: var(--surface-2); border-color: var(--border); color: var(--text);'}
      title="Database Info & Maintenance"
    >
      <Icon name="info" size={14} />
      <span class="hidden sm:inline">Info</span>
    </button>

    <button
      type="button"
      onclick={() => studio.toggleTheme()}
      class="w-8 h-8 rounded-md border flex items-center justify-center cursor-pointer hover:opacity-90"
      style="background: var(--surface-2); border-color: var(--border); color: var(--text);"
      title={studio.theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
      aria-label="Toggle theme"
    >
      <Icon name={studio.theme === 'dark' ? 'sun' : 'moon'} size={15} />
    </button>
  </div>
</header>
