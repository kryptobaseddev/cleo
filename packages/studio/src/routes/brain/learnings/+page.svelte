<script lang="ts">
  import MemoryRecords from '$lib/components/memory/MemoryRecords.svelte';
  import type { PageData } from './$types';

  interface Props {
    data: PageData;
  }

  let { data }: Props = $props();
</script>

<MemoryRecords kind="learning" records={data.initial?.learnings ?? null} total={data.initial?.total ?? 0} filtered={data.initial?.filtered ?? 0} />
