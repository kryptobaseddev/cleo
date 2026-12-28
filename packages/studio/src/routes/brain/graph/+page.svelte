<script lang="ts">
  import { onMount } from 'svelte';
  import type { MemoryGraphResponse } from '../../api/memory/graph/+server.js';

  let stats = $state<MemoryGraphResponse>();
  let failed = $state(false);

  onMount(() => {
    const controller = new AbortController();
    void fetch('/api/memory/graph', { signal: controller.signal })
      .then(async (response) => {
        if (response.ok) stats = await response.json();
        else failed = true;
      })
      .catch(() => {
        if (!controller.signal.aborted) failed = true;
      });
    return () => controller.abort();
  });
</script>

<svelte:head><title>Memory links · Brain — CLEO Studio</title></svelte:head>

<section>
  <h1>Memory links</h1>
  <p>See how project memories are connected. Open the project map to follow individual links.</p>
  <nav aria-label="Explore memories">
    <a href="/brain?scope=brain&view=flat">2D memory map</a>
    <a href="/brain?scope=brain&view=3d">3D memory map</a>
    <a href="/brain/search">Find a memory</a>
  </nav>
  {#if failed}
    <p role="alert">Memory statistics are unavailable for this project.</p>
  {:else if stats}
    <dl>
      <div><dt>Memories</dt><dd>{stats.total_nodes.toLocaleString()}</dd></div>
      <div><dt>Links</dt><dd>{stats.total_edges.toLocaleString()}</dd></div>
      <div><dt>Links per memory</dt><dd>{stats.average_edges_per_node.toFixed(2)}</dd></div>
    </dl>
    {#if stats.total_edges}
      <h2>Links by type</h2>
      {#each Object.entries(stats.edge_type_distribution).sort((a, b) => b[1] - a[1]) as [kind, count]}
        <div class="row">
          <span>{kind}</span>
          <meter min="0" max={stats.total_edges} value={count} aria-label={kind}></meter>
          <strong>{count.toLocaleString()}</strong>
        </div>
      {/each}
    {:else}
      <p>No memory links recorded yet.</p>
    {/if}
  {:else}
    <p role="status">Loading memory links…</p>
  {/if}
</section>

<style>
  section { max-width: 58rem; margin-inline: auto; }
  p, dt { color: var(--text-dim); }
  nav, dl { display: flex; gap: var(--space-4); flex-wrap: wrap; margin-block: var(--space-6); }
  a { color: var(--accent); }
  dl > div { flex: 1 1 10rem; padding: var(--space-4); border: 1px solid var(--border); border-radius: var(--radius-md); }
  dd { margin: var(--space-2) 0 0; font-size: var(--text-2xl); }
  .row { display: grid; grid-template-columns: 1fr 2fr auto; gap: var(--space-4); align-items: center; padding-block: var(--space-2); }
  meter { width: 100%; }
</style>
