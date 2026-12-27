<script lang="ts">
  import { onMount } from 'svelte';
  import type { LoroDoc, LoroText, UndoManager } from 'loro-crdt/base64';

  let { content = $bindable(), saving }: { content: string; saving: boolean } = $props();
  let undo = $state(false);
  let redo = $state(false);
  let ready = $state(false);
  let failed = $state(false);
  let doc: LoroDoc;
  let text: LoroText;
  let history: UndoManager;

  onMount(() => {
    let disposed = false;
    void import('loro-crdt/base64/index.js')
      .then(({ LoroDoc, UndoManager }) => {
        if (disposed) return;
        doc = new LoroDoc();
        text = doc.getText('body');
        text.insert(0, content);
        doc.commit();
        history = new UndoManager(doc, { mergeInterval: 500, maxUndoSteps: 100 });
        ready = true;
      })
      .catch(() => (failed = true));
    return () => {
      disposed = true;
      history?.free();
      text?.free();
      doc?.free();
    };
  });

  function sync() {
    undo = history.canUndo();
    redo = history.canRedo();
  }

  function restore(back: boolean) {
    if (!ready || saving || !(back ? undo : redo)) return;
    if (back) history.undo();
    else history.redo();
    content = text.toString();
    sync();
  }

  function shortcut(event: KeyboardEvent) {
    if (
      ready &&
      !event.isComposing &&
      (event.metaKey || event.ctrlKey) &&
      event.key.toLowerCase() === 'z'
    ) {
      event.preventDefault();
      restore(!event.shiftKey);
    }
  }

  function input(value: string) {
    content = value;
    if (!ready) return;
    try {
      text.update(value);
      doc.commit();
      sync();
    } catch {
      ready = false;
      failed = true;
    }
  }
</script>

<div class="source">
  <div class="row">
    <strong>Source</strong>
    <button disabled={!undo || saving || !ready} onclick={() => restore(true)}>Undo</button>
    <button disabled={!redo || saving || !ready} onclick={() => restore(false)}>Redo</button>
    <small>{content.length.toLocaleString()} chars</small>
  </div>
  {#if failed}<small role="status"
      >Editor history unavailable. Native text editing is still available.</small
    >{/if}
  <textarea
    aria-label="Document source"
    readonly={saving}
    spellcheck="false"
    value={content}
    onkeydown={shortcut}
    oninput={(event) => input(event.currentTarget.value)}
  ></textarea>
</div>

<style>
  .source {
    display: flex;
    flex-direction: column;
    min-height: 24rem;
  }
  textarea {
    resize: vertical;
    flex: 1;
    width: 100%;
    padding: 1.2rem;
    background: var(--bg);
    color: var(--text);
    border: 0;
    line-height: 1.65;
    font:
      14px/1.6 ui-monospace,
      monospace;
    tab-size: 2;
  }
  .row {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    background: var(--bg-elev-2);
    padding: 0.6rem 1rem;
  }
  small {
    margin-left: auto;
    color: var(--text-dim);
  }
  button {
    cursor: pointer;
    color: var(--accent);
    background: none;
    border: 0;
  }
  button:disabled {
    color: var(--text-faint);
    cursor: default;
  }
</style>
