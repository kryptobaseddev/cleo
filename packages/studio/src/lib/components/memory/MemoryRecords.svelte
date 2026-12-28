<script lang="ts">
  import { invalidateAll } from '$app/navigation';
  import { memoryHref } from '$lib/navigation.js';
  import { page } from '$app/state';
  import type { LearningRecord, PatternRecord } from '@cleocode/contracts';
  import { Button } from '$lib/ui';
  import LearningModal from './LearningModal.svelte';
  import PatternModal from './PatternModal.svelte';

  interface Props {
    kind: 'pattern' | 'learning';
    records: (PatternRecord | LearningRecord)[] | null;
  }
  let { kind, records }: Props = $props();
  let text = $state('');
  let tier = $state('');
  let category = $state('');
  let order = $state('newest');
  let open = $state(false);
  let message = $state('');
  const project = $derived(page.data.activeProjectId);
  const title = $derived(kind === 'pattern' ? 'Patterns' : 'Learnings');
  const rows = $derived((records ?? []).map((record) => ({
    id: record.id,
    title: 'pattern' in record ? record.pattern : record.insight,
    detail: 'pattern' in record ? record.context : record.source,
    category: 'pattern' in record ? record.patternType : record.learningType,
    impact: 'pattern' in record ? record.impact : null,
    date: 'pattern' in record ? record.extractedAt : record.createdAt,
    tier: record.memoryTier,
    count: record.citationCount,
  })));
  const visible = $derived.by(() => {
    const query = text.trim().toLowerCase();
    return rows.filter((row) =>
      (!tier || row.tier === tier) && (!category || row.category === category) &&
      [row.title, row.id, row.detail].some((v) => v?.toLowerCase().includes(query))
    ).sort((a, b) => order === 'cited' ? b.count - a.count :
        order === 'oldest' ? a.date.localeCompare(b.date) : b.date.localeCompare(a.date));
  });

  async function saved(id: string) {
    open = false;
    message = 'Saved ' + id;
    await invalidateAll();
  }
  function failed(reason: string) {
    message = 'Save failed. ' + reason;
  }
</script>

<svelte:head><title>{title} · Brain — CLEO Studio</title></svelte:head>

<section>
  <header>
    <h1>{title}</h1>
    <Button variant="primary" onclick={() => (open = true)}>Add {kind}</Button>
  </header>
  <div class="filters">
    <input type="search" aria-label="Filter recent records" placeholder="Filter recent records" bind:value={text} />
    <select aria-label="Memory tier" bind:value={tier}>
      <option value="">All tiers</option>
      {#each [...new Set(rows.map((r) => r.tier))] as value}
        {#if value}<option {value}>{value}</option>{/if}
      {/each}
    </select>
    <select aria-label="Type" bind:value={category}>
      <option value="">All types</option>
      {#each [...new Set(rows.map((r) => r.category))] as value}
        {#if value}<option {value}>{value}</option>{/if}
      {/each}
    </select>
    <select aria-label="Sort" bind:value={order}>
      <option value="newest">Newest</option>
      <option value="oldest">Oldest</option>
      <option value="cited">Most cited</option>
    </select>
  </div>
  {#if message}<p role="status">{message}</p>{/if}
  {#if records === null}
    <p role="alert">Could not read {title.toLowerCase()} for the selected project.</p>
  {:else}
    <p>{visible.length} of {rows.length} recent records · <a href={'/brain/search?q=' + encodeURIComponent(text)}>Search all memory</a></p>
    {#each visible as row (row.id)}
      <article>
        <small>{row.date.slice(0, 10)} · {row.count} citations
          {#if row.tier} · {row.tier}{/if}
          {#if row.category} · {row.category}{/if}
          {#if row.impact} · {row.impact} impact{/if}
        </small>
        <h2>{row.title}</h2>
        {#if row.detail}<p>{row.detail}</p>{/if}
        {#if project}
          <a href={memoryHref(project, row.id)}>Open record and connections</a>
        {/if}
      </article>
    {:else}
      <p>{rows.length ? 'No matches in recent records.' : 'No records yet.'}</p>
    {/each}
  {/if}
</section>

{#if kind === 'pattern'}
  <PatternModal bind:open onSuccess={saved} onError={failed} />
{:else}
  <LearningModal bind:open onSuccess={saved} onError={failed} />
{/if}

<style>
  section { max-width: 66rem; margin-inline: auto; overflow-wrap: anywhere; }
  header, .filters { display: flex; align-items: center; gap: var(--space-3); flex-wrap: wrap; }
  header { justify-content: space-between; margin-bottom: var(--space-5); }
  input, select { background: var(--bg-elev-2); color: var(--text); padding: var(--space-2) var(--space-3); border: 1px solid var(--border); border-radius: var(--radius-sm); }
  input { flex: 1 1 14rem; min-width: 0; }
  p, small { color: var(--text-dim); }
  article { padding-block: var(--space-4); border-top: 1px solid var(--border); }
  h2 { font-size: var(--text-md); white-space: pre-wrap; }
  a { color: var(--accent); }
</style>
