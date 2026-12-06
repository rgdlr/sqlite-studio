<script lang="ts">
  import { onMount } from 'svelte';
  import DataView from './components/DataView.svelte';
  import Icon from './components/Icon.svelte';
  import Modals from './components/Modals.svelte';
  import Sidebar from './components/Sidebar.svelte';
  import SqlView from './components/SqlView.svelte';
  import StructureView from './components/StructureView.svelte';
  import TransferInfoView from './components/TransferInfoView.svelte';
  import { studio, type StudioTab } from './lib/state.svelte.js';

  let welcomeAction = $state<'open' | 'create'>('open');
  let welcomePath = $state('');
  let welcomeSubmitting = $state(false);
  let welcomeError = $state<string | null>(null);
  let sidebarOpen = $state(false);

  const TABS: Array<{ id: StudioTab; label: string }> = [
    { id: 'data', label: 'Data' },
    { id: 'structure', label: 'Structure' },
  ];

  onMount(() => {
    void studio.loadAll();
  });

  async function handleWelcomeSubmit(e: Event) {
    e.preventDefault();
    const target = welcomePath.trim();
    if (!target) return;
    welcomeSubmitting = true;
    welcomeError = null;
    try {
      await studio.selectDatabase(welcomeAction, target);
      welcomePath = '';
    } catch (err) {
      welcomeError = err instanceof Error ? err.message : 'Failed to open database';
    } finally {
      welcomeSubmitting = false;
    }
  }
</script>

<div class="h-full flex flex-col overflow-hidden">
  {#if studio.loading && !studio.meta}
    <div class="flex-1 flex items-center justify-center text-sm" style="color: var(--muted);">
      Loading SQLite Studio...
    </div>
  {:else if studio.error && !studio.meta}
    <div class="flex-1 flex flex-col items-center justify-center p-6 gap-3 text-xs">
      <p style="color: var(--danger);">{studio.error}</p>
      <button
        type="button"
        onclick={() => void studio.loadAll()}
        class="h-8 px-3 rounded border cursor-pointer"
        style="background: var(--surface-2); border-color: var(--border);"
      >
        Retry
      </button>
    </div>
  {:else if studio.meta && studio.meta.activePath === null}
    <main class="flex-1 flex items-center justify-center p-6">
      <div
        class="w-full max-w-md rounded-xl border p-6 shadow-xl space-y-5"
        style="background: var(--surface); border-color: var(--border);"
      >
        <div class="flex items-center justify-between gap-3">
          <div class="flex items-center gap-3 min-w-0">
            <div
              class="w-10 h-10 rounded-lg flex items-center justify-center shrink-0"
              style="background: var(--accent-soft); color: var(--accent);"
            >
              <Icon name="database" size={20} />
            </div>
            <div class="min-w-0">
              <h1 class="text-base font-semibold">No Database Open</h1>
              <p class="text-xs truncate" style="color: var(--muted);">
                No SQLite databases were detected in {studio.meta.cwd}.
              </p>
            </div>
          </div>
          <button
            type="button"
            onclick={() => studio.toggleTheme()}
            class="w-8 h-8 rounded-md border flex items-center justify-center shrink-0 cursor-pointer"
            style="background: var(--surface-2); border-color: var(--border); color: var(--text);"
            aria-label="Toggle theme"
          >
            <Icon name={studio.theme === 'dark' ? 'sun' : 'moon'} size={15} />
          </button>
        </div>

        <form onsubmit={handleWelcomeSubmit} class="space-y-3 text-xs">
          <div class="flex gap-1.5">
            <button
              type="button"
              disabled={studio.isReadonly}
              onclick={() => (welcomeAction = 'open')}
              class="flex-1 py-1.5 rounded-md border font-medium cursor-pointer disabled:opacity-40"
              style={welcomeAction === 'open'
                ? 'background: var(--accent-soft); border-color: var(--accent); color: var(--accent);'
                : 'background: var(--surface-2); border-color: var(--border); color: var(--muted);'}
            >
              Open Existing .db
            </button>
            <button
              type="button"
              disabled={studio.isReadonly}
              onclick={() => (welcomeAction = 'create')}
              class="flex-1 py-1.5 rounded-md border font-medium cursor-pointer disabled:opacity-40"
              style={welcomeAction === 'create'
                ? 'background: var(--accent-soft); border-color: var(--accent); color: var(--accent);'
                : 'background: var(--surface-2); border-color: var(--border); color: var(--muted);'}
            >
              Create New .db
            </button>
          </div>

          <input
            type="text"
            disabled={studio.isReadonly}
            bind:value={welcomePath}
            placeholder={welcomeAction === 'create' ? './studio.db' : './path/to/database.sqlite'}
            class="w-full h-9 px-3 rounded-md border font-mono-code outline-none disabled:opacity-40"
            style="background: var(--surface-2); border-color: var(--border); color: var(--text);"
          />

          {#if welcomeError}
            <p style="color: var(--danger);">{welcomeError}</p>
          {/if}

          <button
            type="submit"
            disabled={studio.isReadonly || welcomeSubmitting || !welcomePath.trim()}
            class="w-full h-9 rounded-md font-semibold cursor-pointer disabled:opacity-50"
            style="background: var(--accent); color: var(--accent-fg);"
          >
            {welcomeSubmitting
              ? 'Opening...'
              : welcomeAction === 'create'
                ? 'Create Database'
                : 'Open Database'}
          </button>
        </form>
      </div>
    </main>
  {:else}
    <div class="flex-1 flex min-h-0 overflow-hidden">
      <Sidebar open={sidebarOpen} onClose={() => (sidebarOpen = false)} />

      <main class="flex-1 flex flex-col min-w-0 min-h-0">
        <!-- Workspace Header -->
        <div
          class="h-11 px-3 border-b flex items-center justify-between gap-2 shrink-0"
          style="background: var(--surface); border-color: var(--border);"
        >
          <div class="flex items-center gap-2 min-w-0">
            <button
              type="button"
              onclick={() => (sidebarOpen = !sidebarOpen)}
              class="md:hidden w-7 h-7 rounded-md border flex items-center justify-center shrink-0 cursor-pointer"
              style="background: var(--surface-2); border-color: var(--border); color: var(--text);"
              aria-label="Toggle schema sidebar"
              title="Toggle schema sidebar"
            >
              <Icon name="menu" size={14} />
            </button>
            {#if studio.activeTab === 'sql' || studio.activeTab === 'info'}
              <div class="flex items-center gap-2 px-1 text-xs font-semibold truncate">
                <span style="color: var(--accent);">
                  <Icon name={studio.activeTab === 'sql' ? 'sql' : 'info'} size={14} />
                </span>
                <span>{studio.activeTab === 'sql' ? 'SQL Console' : 'Database Info'}</span>
              </div>
            {:else if studio.activeTable}
              <div class="flex items-center gap-2 px-1 text-xs font-semibold truncate">
                <span style="color: var(--accent);">
                  <Icon name={studio.activeObjectKind === 'view' ? 'view' : 'table'} size={14} />
                </span>
                <span class="truncate">{studio.activeTable}</span>
              </div>
            {/if}
          </div>

          {#if studio.activeTable && studio.activeTab !== 'sql' && studio.activeTab !== 'info'}
            <div
              class="grid grid-cols-2 p-0.5 rounded-md border text-xs shrink-0"
              style="background: var(--surface-2); border-color: var(--border);"
            >
              {#each TABS as tab (tab.id)}
                <button
                  type="button"
                  onclick={() => studio.setTab(tab.id)}
                  class="h-6 px-2.5 rounded font-medium whitespace-nowrap cursor-pointer"
                  style={studio.activeTab === tab.id
                    ? 'background: var(--surface); color: var(--text); box-shadow: 0 1px 2px rgba(0,0,0,0.12);'
                    : 'color: var(--muted);'}
                >
                  {tab.label}
                </button>
              {/each}
            </div>
          {/if}
        </div>

        <!-- Active View -->
        {#if studio.activeTab === 'data'}
          {#if studio.activeTable}
            <DataView />
          {:else}
            <div class="flex-1 flex flex-col items-center justify-center p-6 text-center space-y-3">
              <div
                class="w-11 h-11 rounded-full flex items-center justify-center"
                style="background: var(--surface-2); color: var(--muted);"
              >
                <Icon name="table" size={20} />
              </div>
              <div class="space-y-1">
                <p class="text-sm font-medium">No table or view selected</p>
                <p class="text-xs" style="color: var(--muted);">
                  Select a table from the sidebar, or create a new one.
                </p>
              </div>
              {#if !studio.isReadonly}
                <button
                  type="button"
                  onclick={() => (studio.modal = 'create-table')}
                  class="h-8 px-3 rounded-md text-xs font-semibold cursor-pointer"
                  style="background: var(--accent); color: var(--accent-fg);"
                >
                  Create Table
                </button>
              {/if}
            </div>
          {/if}
        {:else if studio.activeTab === 'structure'}
          <StructureView />
        {:else if studio.activeTab === 'sql'}
          <SqlView />
        {:else if studio.activeTab === 'info'}
          <TransferInfoView mode="info" />
        {/if}
      </main>
    </div>
  {/if}

  <Modals />

  {#if studio.toast}
    <div
      class="fixed bottom-4 right-4 z-50 px-3.5 py-2 rounded-lg border shadow-lg text-xs font-medium flex items-center gap-2"
      style={studio.toast.kind === 'error'
        ? 'background: var(--surface); border-color: var(--danger); color: var(--danger);'
        : studio.toast.kind === 'success'
          ? 'background: var(--surface); border-color: var(--success); color: var(--success);'
          : 'background: var(--surface); border-color: var(--border); color: var(--text);'}
    >
      <span>{studio.toast.message}</span>
    </div>
  {/if}
</div>
