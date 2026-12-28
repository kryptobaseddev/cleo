<script lang="ts">
  import { goto, invalidateAll } from '$app/navigation';
  import { page } from '$app/state';
  import type { LearningDetail, PatternDetail } from '@cleocode/contracts/memory';
  import { memoryHref } from '$lib/navigation.js';
  import { Button } from '$lib/ui';
  import ConfidenceBadge from './ConfidenceBadge.svelte';
  import LearningModal from './LearningModal.svelte';
  import Pagination from './Pagination.svelte';
  import PatternModal from './PatternModal.svelte';
  import QualityBar from './QualityBar.svelte';
  import TierBadge from './TierBadge.svelte';

  interface Props {
    kind: 'pattern' | 'learning';
    records: (PatternDetail | LearningDetail)[] | null;
    total: number;
    filtered: number;
  }

  let { kind, records, total, filtered }: Props = $props();
  let open = $state(false);
  let message = $state('');
  const project = $derived(page.data.activeProjectId);
  const params = $derived(page.url.searchParams);
  const offset = $derived(Math.max(0, Number(params.get('offset')) || 0));
  const title = $derived(kind === 'pattern' ? 'Patterns' : 'Learnings');
  const types = $derived(kind === 'pattern'
    ? ['workflow', 'blocker', 'success', 'failure', 'optimization']
    : ['semantic', 'episodic', 'procedural']);

  function changePage(start: number) {
    const url = new URL(page.url);
    url.searchParams.set('offset', String(start));
    void goto(url);
  }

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
  {#key page.url.href}
    <form method="GET" action={page.url.pathname} role="search">
      <input name="q" type="search" aria-label="Search records" placeholder="Search all {title.toLowerCase()}" maxlength="256" value={params.get('q') ?? ''} />
      <select name="tier" aria-label="Memory tier" value={params.get('tier') ?? ''}>
        <option value="">All tiers</option>
        {#each ['short', 'medium', 'long'] as value}<option {value}>{value}</option>{/each}
      </select>
      <select name="type" aria-label="Type" value={params.get('type') ?? ''}>
        <option value="">All types</option>
        {#each types as value}<option {value}>{value}</option>{/each}
      </select>
      <select name="status" aria-label="Status" value={params.get('status') ?? ''}>
        <option value="">Current records</option>
        <option value="verified">Verified</option>
        <option value="prune">Prune candidates</option>
        <option value="invalidated">Invalidated</option>
      </select>
      <label>Min. quality
        <input name="min_quality" type="number" min="0" max="1" step="0.01" placeholder="0–1" value={params.get('min_quality') ?? ''} />
      </label>
      {#if kind === 'learning'}
        <select name="confidence" aria-label="Confidence" value={params.get('confidence') ?? ''}>
          <option value="">All confidence levels</option>
          {#each ['high', 'medium', 'low', 'unknown'] as value}<option {value}>{value}</option>{/each}
        </select>
        <label><input type="checkbox" name="actionable" value="1" checked={params.get('actionable') === '1'} /> Actionable only</label>
      {:else}
        <select name="impact" aria-label="Impact" value={params.get('impact') ?? ''}>
          <option value="">All impact levels</option>
          {#each ['high', 'medium', 'low'] as value}<option {value}>{value}</option>{/each}
        </select>
      {/if}
      <select name="sort" aria-label="Sort" value={params.get('sort') ?? 'created_desc'}>
        <option value="created_desc">Newest</option>
        <option value="created_asc">Oldest</option>
        <option value="citation_desc">Most cited</option>
        <option value="quality_desc">Highest quality</option>
      </select>
      <Button type="submit">Apply</Button>
      <a href={page.url.pathname}>Clear</a>
    </form>
  {/key}
  {#if message}<p role="status">{message}</p>{/if}
  {#if records === null}
    <p role="alert">Could not read {title.toLowerCase()} for the selected project.</p>
  {:else}
    <p>{filtered} of {total} records · <a href={'/brain/search?q=' + encodeURIComponent(params.get('q') ?? '')}>Search all memory</a></p>
    {#each records as row (row.id)}
      <article>
        <div class="meta">
          <code>{row.id}</code>
          <TierBadge tier={row.memoryTier} />
          <QualityBar score={row.qualityScore} />
          {#if 'pattern' in row}
            <span>{row.patternType ?? 'Pattern'} · {row.frequency}× seen</span>
            {#if row.impact}<span>{row.impact} impact</span>{/if}
          {:else}
            {#if row.learningType}<span>{row.learningType}</span>{/if}
            <ConfidenceBadge confidence={row.confidence === null ? 'unknown' : row.confidence >= 0.7 ? 'high' : row.confidence >= 0.4 ? 'medium' : 'low'} value={row.confidence} />
            {#if row.actionable}<span>Actionable</span>{/if}
          {/if}
          {#if row.verified}<span>Verified</span>{/if}
          {#if row.pruneCandidate}<span>Prune candidate</span>{/if}
          {#if row.invalidAt}<strong>Invalidated {row.invalidAt.slice(0, 10)}</strong>{/if}
          <span>{('pattern' in row ? row.extractedAt : row.createdAt).slice(0, 10)} · {row.citationCount} citations</span>
        </div>
        <details>
          <summary>{'pattern' in row ? row.pattern : row.insight}</summary>
          {#if 'pattern' in row}
            {#if row.context}<p>{row.context}</p>{/if}
            {#if row.antiPattern}<p><b>Anti-pattern</b> {row.antiPattern}</p>{/if}
            {#if row.mitigation}<p><b>Mitigation</b> {row.mitigation}</p>{/if}
            {#if row.successRate !== null}<p>Success rate {Math.round(row.successRate * 100)}%</p>{/if}
          {:else}
            {#if row.source}<p><b>Source</b> {row.source}</p>{/if}
            {#if row.application}<p><b>Application</b> {row.application}</p>{/if}
            {#if row.applicableTypes.length}<p><b>Applies to</b> {row.applicableTypes.join(', ')}</p>{/if}
          {/if}
        </details>
        {#if project}<a href={memoryHref(project, row.id)}>Open record and connections</a>{/if}
      </article>
    {:else}
      <p>{total ? 'No records match this page.' : 'No records yet.'}</p>
    {/each}
    {#if filtered > 50 || offset > 0}
      <Pagination {offset} total={filtered} limit={50} onChange={changePage} />
    {/if}
  {/if}
</section>

{#if kind === 'pattern'}
  <PatternModal bind:open onSuccess={saved} onError={failed} />
{:else}
  <LearningModal bind:open onSuccess={saved} onError={failed} />
{/if}

<style>
  section { max-width: 66rem; margin-inline: auto; overflow-wrap: anywhere; }
  header, form, .meta { display: flex; align-items: center; gap: var(--space-3); flex-wrap: wrap; }
  header { justify-content: space-between; margin-bottom: var(--space-5); }
  input, select { background: var(--bg-elev-2); color: var(--text); padding: var(--space-2) var(--space-3); border: 1px solid var(--border); border-radius: var(--radius-sm); }
  input[type='search'] { flex: 1 1 14rem; min-width: 0; }
  p, .meta { color: var(--text-dim); }
  .meta { font-size: var(--text-sm); }
  article { padding-block: var(--space-4); border-top: 1px solid var(--border); }
  summary { font-size: var(--text-md); cursor: pointer; margin-block: var(--space-2); white-space: pre-wrap; }
  a { color: var(--accent); }
</style>
