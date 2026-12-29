<script lang="ts">
  import type { KnowledgeRef, KnowledgeSearch } from '@cleocode/contracts/docs-library.js';
  import { renderPage } from './render.js';
  import type { Snippet } from 'svelte';

  let {
    content,
    project,
    card,
    htmlPage = false,
    queryOnly = false,
  }: {
    content: string;
    htmlPage?: boolean;
    queryOnly?: boolean;
    project: string;
    card: Snippet<[KnowledgeRef]>;
  } = $props();

  let source = $state('');
  let running = $state(false);
  let results = $state<KnowledgeSearch>();
  let unavailable = $state(false);

  // Only the declarative query component runs in Studio. HTML never receives its data.
  const { srcdoc, query, interactive } = $derived(renderPage(source, htmlPage, running));

  $effect(() => {
    const next = content;
    running = false;
    const timer = setTimeout(() => (source = next), 120);
    return () => clearTimeout(timer);
  });

  $effect(() => {
    const q = query;
    const scope = project;
    results = undefined;
    unavailable = false;
    if (!q || !scope) return;
    const controller = new AbortController();
    const params = new URLSearchParams({ project: scope, q });
    async function refresh() {
      try {
        const response = await fetch('/api/docs?' + params, { signal: controller.signal });
        if (!response.ok) throw new Error();
        const data: KnowledgeSearch = await response.json();
        if (!controller.signal.aborted) {
          results = data;
          unavailable = false;
        }
      } catch {
        if (!controller.signal.aborted) unavailable = true;
      }
    }
    void refresh();
    const timer = setInterval(() => {
      if (!document.hidden) void refresh();
    }, 15000);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  });
</script>

{#if interactive}
  <div class="run">
    <button onclick={() => (running = !running)}>{running ? 'Stop scripts' : 'Run page'}</button>
    <small>Scripts run in a sandbox. Only run pages you trust.</small>
  </div>
{/if}
{#if !queryOnly}
  {#key running}
    <iframe
      title="Document preview"
      sandbox={running ? 'allow-scripts' : ''}
      referrerpolicy="no-referrer"
      {srcdoc}
    ></iframe>
  {/key}
{/if}
{#if query}
  <section>
    <strong>Live results · {query}</strong>
    {#if unavailable}<p>Refresh failed.</p>{/if}
    {#if results}
      {#each results.hits.slice(0, 6) as hit}{@render card(hit)}{:else}<p>No matches.</p>{/each}
      {#each results.issues as issue}<p>{issue}</p>{/each}
    {:else if !unavailable}<p>Searching…</p>{/if}
  </section>
{/if}

<style>
  iframe {
    width: 100%;
    min-height: 22rem;
    flex: 1;
    border: 0;
    background: var(--bg-elev-1);
  }
  .run,
  section {
    padding: 1rem;
    border-block: 1px solid var(--border);
  }
  button {
    color: var(--accent);
    background: var(--accent-soft);
    padding: 0.45rem 0.75rem;
    border: 0;
    border-radius: 0.4rem;
    cursor: pointer;
  }
  small {
    margin-left: 0.6rem;
    color: var(--text-dim);
  }
</style>
