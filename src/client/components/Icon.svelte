<script lang="ts">
  export type IconName =
    | 'table'
    | 'view'
    | 'key'
    | 'link'
    | 'sql'
    | 'plus'
    | 'trash'
    | 'refresh'
    | 'download'
    | 'upload'
    | 'sun'
    | 'moon'
    | 'database'
    | 'lock'
    | 'warning'
    | 'search'
    | 'chevron'
    | 'filter'
    | 'x'
    | 'check'
    | 'edit'
    | 'info'
    | 'play'
    | 'code'
    | 'menu';

  let {
    name,
    size = 15,
    class: className = '',
  }: {
    name: IconName;
    size?: number;
    class?: string;
  } = $props();
</script>

<svg
  width={size}
  height={size}
  viewBox="0 0 16 16"
  fill="none"
  stroke="currentColor"
  stroke-width="1.5"
  stroke-linecap="round"
  stroke-linejoin="round"
  class="shrink-0 {className}"
  aria-hidden="true"
>
  {#if name === 'table'}
    <rect x="2" y="2.5" width="12" height="11" rx="1.5" />
    <path d="M2 6h12M6.5 6v7.5M10.5 6v7.5" />
  {:else if name === 'view'}
    <path d="M1.5 8s2.5-4.5 6.5-4.5S14.5 8 14.5 8s-2.5 4.5-6.5 4.5S1.5 8 1.5 8z" />
    <circle cx="8" cy="8" r="1.75" />
  {:else if name === 'key'}
    <circle cx="5.5" cy="7.5" r="2.75" />
    <path d="M8 7.5h6v2.5M11.5 7.5v2" />
  {:else if name === 'link'}
    <path d="M6.5 9.5l3-3M5 7L3.5 8.5a2.1 2.1 0 003 3L8 10m1-6l1.5-1.5a2.1 2.1 0 013 3L12 7" />
  {:else if name === 'sql' || name === 'code'}
    <path d="M5.5 4.5L2 8l3.5 3.5M10.5 4.5L14 8l-3.5 3.5M9 3.5l-2 9" />
  {:else if name === 'plus'}
    <path d="M8 3v10M3 8h10" />
  {:else if name === 'trash'}
    <path d="M2.5 4.5h11M6 4.5V3h4v1.5M4.5 4.5l.5 8.5h6l.5-8.5" />
  {:else if name === 'refresh'}
    <path d="M13.5 8a5.5 5.5 0 11-1.4-3.7M13.5 2.5v2.5H11" />
  {:else if name === 'download'}
    <path d="M8 2.5v8M5 7.5l3 3 3-3M2.5 12.5v1h11v-1" />
  {:else if name === 'upload'}
    <path d="M8 10.5v-8M5 5.5l3-3 3 3M2.5 12.5v1h11v-1" />
  {:else if name === 'sun'}
    <circle cx="8" cy="8" r="3" />
    <path d="M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M12.6 3.4l-1.1 1.1M4.5 11.5l-1.1 1.1" />
  {:else if name === 'moon'}
    <path d="M13 9.5A5.5 5.5 0 016.5 3a5.5 5.5 0 106.5 6.5z" />
  {:else if name === 'database'}
    <ellipse cx="8" cy="4" rx="5" ry="1.8" />
    <path d="M3 4v8c0 1 2.2 1.8 5 1.8s5-.8 5-1.8V4M3 8c0 1 2.2 1.8 5 1.8s5-.8 5-1.8" />
  {:else if name === 'lock'}
    <rect x="3.5" y="7" width="9" height="6.5" rx="1.2" />
    <path d="M5.5 7V5a2.5 2.5 0 015 0v2" />
  {:else if name === 'warning'}
    <path d="M8 2.2L1.8 13.2h12.4L8 2.2zM8 6.5v3.2" />
    <circle cx="8" cy="11.5" r=".4" fill="currentColor" />
  {:else if name === 'search'}
    <circle cx="7" cy="7" r="4.2" />
    <path d="M10.2 10.2L13.8 13.8" />
  {:else if name === 'chevron'}
    <path d="M6 4l4 4-4 4" />
  {:else if name === 'filter'}
    <path d="M2 3.5h12l-4.5 5v4l-3 1.5v-5.5L2 3.5z" />
  {:else if name === 'x'}
    <path d="M4 4l8 8M12 4l-8 8" />
  {:else if name === 'check'}
    <path d="M3.2 8.2l3.1 3.1 6.5-6.6" />
  {:else if name === 'edit'}
    <path d="M11.5 2.5l2 2L5.5 12.5H3.5v-2l8-8z" />
  {:else if name === 'info'}
    <circle cx="8" cy="8" r="6" />
    <path d="M8 7.2v4M8 5h.01" />
  {:else if name === 'play'}
    <path d="M4.5 3l8 5-8 5V3z" fill="currentColor" />
  {:else if name === 'menu'}
    <path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" />
  {/if}
</svg>
