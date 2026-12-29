<script lang="ts">
  import { onDestroy } from 'svelte';
  import Button from './Button.svelte';
  import Modal from './Modal.svelte';

  let open = $state(false);
  let title = $state('');
  let message = $state('');
  let action = $state('');
  let danger = $state(false);
  let accepted = false;
  let resolve: ((answer: boolean) => void) | undefined;

  /** Resolve only after the native dialog closes, including Escape and unmount. */
  export function ask(heading: string, body: string, label: string, destructive = false) {
    if (resolve) return Promise.resolve(false);
    title = heading;
    message = body;
    action = label;
    danger = destructive;
    accepted = false;
    open = true;
    return new Promise<boolean>((settle) => {
      resolve = settle;
    });
  }

  function finish() {
    resolve?.(accepted);
    resolve = undefined;
  }

  onDestroy(() => resolve?.(false));
</script>

<Modal bind:open {title} closeOnBackdrop={false} onclose={finish}>
  <p>{message}</p>
  {#snippet footer()}
    <Button variant="secondary" onclick={() => (open = false)}>Cancel</Button>
    <Button
      variant={danger ? 'danger' : 'primary'}
      onclick={() => {
        accepted = true;
        open = false;
      }}>{action}</Button
    >
  {/snippet}
</Modal>

<style>
  p {
    white-space: pre-line;
    overflow-wrap: anywhere;
    line-height: 1.6;
  }
</style>
