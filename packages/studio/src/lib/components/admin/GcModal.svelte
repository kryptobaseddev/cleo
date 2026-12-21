<!--
  GcModal — read-only GC report powered by `cleo gc --report`.

  Safety pattern:
    Studio never deletes host-level transcripts or directories outside the
    selected project. This modal surfaces the read-only disk, RAM, and stale
    state report alongside dry-run CLI remedies for the operator to run in
    their terminal.

  @task T990
  @task T15314
  @wave 1E
-->
<script lang="ts">
  import { Button, Modal } from '$lib/ui';

  interface GcReportItem {
    id: string;
    owner: string;
    detail: string;
    remedy?: {
      dryRun?: string;
      note?: string;
    };
  }

  interface GcReportSection {
    totalBytes: number;
    items: GcReportItem[];
  }

  interface GcReportData {
    readOnly?: boolean;
    disk?: GcReportSection;
    ram?: GcReportSection;
    stale?: GcReportSection;
    [key: string]: unknown;
  }

  interface Props {
    open?: boolean;
    onClose?: () => void;
  }

  let { open = $bindable(true), onClose }: Props = $props();

  let loading = $state(false);
  let result = $state<GcReportData | null>(null);
  let errorMsg = $state<string | null>(null);

  function handleClose(): void {
    open = false;
    onClose?.();
  }

  function formatBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
  }

  async function runGcReport(): Promise<void> {
    loading = true;
    errorMsg = null;
    result = null;

    try {
      const res = await fetch('/api/project/gc', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const env = (await res.json()) as {
        success: boolean;
        data?: GcReportData;
        error?: { message: string };
      };
      if (!env.success) {
        errorMsg = env.error?.message ?? 'GC report failed';
      } else {
        result = env.data ?? {};
      }
    } catch (err) {
      errorMsg = err instanceof Error ? err.message : 'Unexpected error';
    } finally {
      loading = false;
    }
  }

  $effect(() => {
    if (open && result === null && !loading) {
      void runGcReport();
    }
  });
</script>

<Modal bind:open title="GC Report (Read-Only)" maxWidth={44} onclose={handleClose}>
  <div class="body">
    <p class="description">
      Runs read-only <code>cleo gc --report</code> to inspect disk, RAM, and stale state with
      dry-run CLI remedies. Nothing is deleted from Studio.
    </p>

    {#if errorMsg}
      <div class="alert" role="alert">{errorMsg}</div>
    {/if}

    {#if result}
      <div class="result">
        <div class="result-head">
          <span class="tag tag-readonly">READ-ONLY</span>
          {#if result.disk}
            <span class="result-summary">
              Disk: {formatBytes(result.disk.totalBytes)} ({result.disk.items.length} item{result.disk.items.length === 1 ? '' : 's'})
            </span>
          {/if}
          {#if result.stale}
            <span class="result-summary">
              Stale: {result.stale.items.length} item{result.stale.items.length === 1 ? '' : 's'}
            </span>
          {/if}
        </div>
        {#if result.disk && result.disk.items.length > 0}
          <ul class="item-list">
            {#each result.disk.items.slice(0, 6) as item (item.id)}
              <li class="item-row">
                <div class="item-owner">{item.owner}</div>
                <div class="item-detail">{item.detail}</div>
                {#if item.remedy?.dryRun}
                  <code class="item-remedy">{item.remedy.dryRun}</code>
                {/if}
              </li>
            {/each}
          </ul>
        {/if}
      </div>
    {/if}
  </div>

  {#snippet footer()}
    <Button variant="ghost" onclick={handleClose}>Close</Button>
    <Button variant="secondary" onclick={runGcReport} {loading}>
      {loading ? 'Loading' : 'Refresh Report'}
    </Button>
  {/snippet}
</Modal>

<style>
  .body {
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
  }

  .description {
    font-size: var(--text-sm);
    color: var(--text-dim);
    line-height: var(--leading-normal);
    margin: 0;
  }

  .description code {
    font-family: var(--font-mono);
    background: var(--bg-elev-1);
    color: var(--accent);
    padding: 1px var(--space-2);
    border-radius: var(--radius-xs);
  }

  .alert {
    background: var(--danger-soft);
    border: 1px solid color-mix(in srgb, var(--danger) 40%, transparent);
    color: var(--danger);
    padding: var(--space-3);
    font-size: var(--text-sm);
    border-radius: var(--radius-md);
  }

  .result {
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
    padding: var(--space-3);
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
  }

  .result-head {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    flex-wrap: wrap;
  }

  .tag {
    font-family: var(--font-mono);
    font-size: var(--text-2xs);
    padding: 2px var(--space-2);
    border-radius: var(--radius-xs);
    text-transform: uppercase;
    letter-spacing: 0.08em;
    font-weight: 700;
  }

  .tag-readonly {
    background: var(--info-soft, var(--bg-elev-2));
    color: var(--info, var(--accent));
  }

  .result-summary {
    font-size: var(--text-sm);
    color: var(--text-dim);
  }

  .item-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    max-height: 280px;
    overflow-y: auto;
  }

  .item-row {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
    padding: var(--space-2);
    background: var(--bg-elev-1);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
  }

  .item-owner {
    font-size: var(--text-xs);
    font-weight: 600;
    color: var(--text);
  }

  .item-detail {
    font-size: var(--text-xs);
    color: var(--text-dim);
  }

  .item-remedy {
    font-family: var(--font-mono);
    font-size: var(--text-2xs);
    color: var(--accent);
    word-break: break-all;
  }
</style>
