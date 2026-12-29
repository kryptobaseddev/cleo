<script lang="ts">
  import type { KnowledgeRef, KnowledgeSearch } from '@cleocode/contracts/docs-library.js';
  import type { LoroDoc, LoroText, UndoManager } from 'loro-crdt/base64';
  import { tick, untrack, type Snippet } from 'svelte';
  import { page } from '$app/state';
  import Confirm from '$lib/ui/Confirm.svelte';
  import Note from './Note.svelte';
  import Preview from './Preview.svelte';
  import { noteBlocks, queryText } from './render.js';

  let {
    content = $bindable(),
    editing = $bindable(),
    saving,
    writable,
    project,
    card,
    search,
  }: {
    content: string;
    editing: boolean;
    saving: boolean;
    writable: boolean;
    project: string;
    card: Snippet<[KnowledgeRef]>;
    search: (term: string) => void;
  } = $props();

  let confirmation: Confirm;
  let surface: HTMLDivElement;

  $effect(() => {
    const hash = page.url.hash;
    if (!hash || editing || !surface) return;
    let heading: string;
    try {
      heading = decodeURIComponent(hash.slice(1)).trim().toLowerCase();
    } catch {
      return;
    }
    const target = Array.from(surface.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6')).find(
      (node) => node.textContent?.trim().toLowerCase() === heading,
    );
    if (target) {
      target.scrollIntoView({ block: 'center' });
      target.tabIndex = -1;
      target.focus({ preventScroll: true });
    }
  });
  let base = $state('');
  let active = $state(-1);
  let area: HTMLTextAreaElement | undefined;
  let lookup = $state<string>();
  let matches = $state<KnowledgeRef[]>([]);
  const blocks = $derived(noteBlocks(active < 0 ? content : base));
  const current = $derived(blocks[active]);
  const end = $derived(current ? current.end + content.length - base.length : 0);

  let undo = $state(false);
  let redo = $state(false);
  let ready = $state(false);
  let failed = $state(false);
  let doc: LoroDoc | undefined;
  let text: LoroText | undefined;
  let history: UndoManager | undefined;

  $effect(() => {
    if (!editing) return;
    const initial = untrack(() => content);
    let disposed = false;
    void import('loro-crdt/base64/index.js')
      .then(({ LoroDoc, UndoManager }) => {
        if (disposed) return;
        doc = new LoroDoc();
        text = doc.getText('body');
        text.insert(0, initial);
        doc.commit();
        history = new UndoManager(doc, { mergeInterval: 500, maxUndoSteps: 100 });
        ready = true;
        if (initial !== content) input(content);
      })
      .catch(() => (failed = true));
    return () => {
      disposed = true;
      ready = undo = redo = false;
      history?.free();
      text?.free();
      doc?.free();
      history = text = doc = undefined;
    };
  });

  function sync() {
    if (!history) return;
    undo = history.canUndo();
    redo = history.canRedo();
  }

  function restore(back: boolean) {
    if (!ready || !history || !text || saving || !(back ? undo : redo)) return;
    if (back) history.undo();
    else history.redo();
    active = -1;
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
    if (!ready || !text || !doc) return;
    try {
      text.update(value);
      doc.commit();
      sync();
    } catch {
      ready = false;
      failed = true;
    }
  }

  $effect(() => {
    if (!editing) active = -1;
    if (active < 0) lookup = undefined;
  });

  $effect(() => {
    const q = lookup;
    const scope = project;
    matches = [];
    if (q === undefined) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const params = new URLSearchParams({ project: scope, q });
        const response = await fetch('/api/docs?' + params, { signal: controller.signal });
        if (!response.ok) return;
        const result: KnowledgeSearch = await response.json();
        if (!controller.signal.aborted)
          matches = result.hits.filter((h) => h.source !== 'akb' || h.citation).slice(0, 5);
      } catch {
        // Typing a reference by hand remains available when offline.
      }
    }, 140);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  });

  /** Enter the same block editor used by a direct click on the document. */
  export function editFirst() {
    const index = blocks.findIndex((b) => b.token.type !== 'code' || b.token.lang !== 'cleo-html');
    if (index >= 0) openBlock(index);
    else editing = true;
  }

  function openBlock(index: number) {
    if (!writable || saving) return;
    const start =
      blocks[index].start + (active >= 0 && index > active ? content.length - base.length : 0);
    editing = true;
    lookup = undefined;
    base = content;
    active = blocks.findIndex((b) => b.start <= start && b.end >= start);
  }

  function focusBlock(node: HTMLTextAreaElement) {
    area = node;
    node.focus();
    node.setSelectionRange(node.value.length, node.value.length);
    fit(node);
    return {
      destroy() {
        if (area === node) area = undefined;
      },
    };
  }

  function fit(node: HTMLTextAreaElement) {
    node.style.height = 'auto';
    node.style.height = node.scrollHeight + 4 + 'px';
  }

  function change(node: HTMLTextAreaElement) {
    if (!current || saving) return;
    const eol =
      base.slice(current.start, current.end).match(/\r\n?|\n/)?.[0] ??
      base.match(/\r\n?|\n/)?.[0] ??
      '\n';
    input(
      base.slice(0, current.start) + node.value.replaceAll('\n', eol) + base.slice(current.end),
    );
    fit(node);
    lookup = /\[\[([^\]\n]{0,120})$/.exec(node.value.slice(0, node.selectionStart))?.[1];
  }

  function insert(value: string, back = 0, prefix = 0) {
    if (!area || saving) return;
    const begin = Math.max(0, area.selectionStart - prefix);
    area.setRangeText(value, begin, area.selectionEnd, 'end');
    const cursor = area.selectionEnd - back;
    area.setSelectionRange(cursor, cursor);
    area.focus();
    change(area);
  }

  function reference(hit: KnowledgeRef) {
    const target =
      hit.source === 'akb' ? hit.citation : hit.source === 'memory' ? 'memory:' + hit.id : hit.id;
    if (
      lookup === undefined ||
      !area ||
      !area.value.slice(0, area.selectionStart).endsWith('[[' + lookup)
    )
      return;
    insert('[[' + target + ']]', 0, 2 + lookup.length);
  }

  async function removeBlock() {
    if (
      !current ||
      saving ||
      !(await confirmation.ask(
        'Delete block?',
        'Remove this block from your draft? You can undo the change before saving.',
        'Delete block',
        true,
      ))
    )
      return;
    input(content.slice(0, current.start) + content.slice(end));
    active = -1;
  }

  async function append() {
    editing = true;
    const eol = content.match(/\r\n?|\n/)?.[0] ?? '\n';
    const prefix =
      content + (content.endsWith(eol + eol) ? '' : content.endsWith(eol) ? eol : eol + eol);
    input(prefix + 'New paragraph');
    base = content;
    active = blocks.length - 1;
    await tick();
    area?.select();
  }
</script>

<Confirm bind:this={confirmation} />
<div class="note" bind:this={surface} onkeydown={shortcut} role="group" aria-label="Document">
  {#if editing}
    <div class="tools">
      <button disabled={!undo || saving || !ready} onclick={() => restore(true)}>Undo</button>
      <button disabled={!redo || saving || !ready} onclick={() => restore(false)}>Redo</button>
      {#if failed}<small role="status">Native text editing only</small>{/if}
      <small>Click a paragraph to edit · ⌘/Ctrl + Enter to finish</small>
    </div>
  {/if}
  {#each blocks as block, i}
    {@const query = block.token.type === 'code' ? '' : queryText(block.token.raw)}
    {@const widget = block.token.type === 'code' && block.token.lang === 'cleo-html'}
    <div class="note-block" class:active={editing && i === active}>
      {#if editing && i === active}
        <textarea
          rows="1"
          use:focusBlock
          aria-label="Markdown block"
          readonly={saving}
          value={content.slice(block.start, end)}
          oninput={(event) => change(event.currentTarget)}
          onkeydown={(event) => {
            if (event.isComposing) return;
            if (
              event.key === 'Escape' ||
              (event.key === 'Enter' && (event.metaKey || event.ctrlKey))
            ) {
              event.preventDefault();
              active = -1;
            }
          }}
          onpointerup={() => (lookup = undefined)}
        ></textarea>
        {#if lookup !== undefined && matches.length}
          <div class="suggestions" aria-label="Link a record">
            {#each matches as hit}
              <button onclick={() => reference(hit)}>{hit.source} · {hit.id} · {hit.title}</button>
            {/each}
          </div>
        {/if}
        <div class="tools">
          <button disabled={saving} onclick={() => insert('[[')}>Link</button>
          <button disabled={saving} onclick={() => insert('#')}># Tag</button>
          <button disabled={saving} onclick={() => insert('@')}>@ Mention</button>
          <button disabled={saving} onclick={() => insert('\n\n<CleoQuery q="" />', 4)}
            >Live query</button
          >
          <button class="danger" disabled={saving} onclick={removeBlock}>Delete block</button>
          <button disabled={saving} onclick={() => (active = -1)}>Done</button>
        </div>
      {:else}
        {#if query || widget}
          <Preview content={block.token.raw} {card} {project} queryOnly={!!query} />
        {:else}
          <div
            class:write={writable}
            onpointerup={(event) => {
              if (
                event.button !== 0 ||
                !(event.target instanceof Element) ||
                event.target.closest('a,button') ||
                !window.getSelection()?.isCollapsed
              )
                return;
              openBlock(i);
            }}
          >
            <Note token={block.token} {project} {search} />
          </div>
        {/if}
        {#if writable && !widget}
          <button
            class="edit"
            aria-label={'Edit block ' + (i + 1)}
            disabled={saving}
            onclick={() => openBlock(i)}>Edit</button
          >
        {/if}
      {/if}
    </div>
  {/each}
  {#if writable && editing}
    <button disabled={saving} onclick={append}>+ Paragraph</button>
  {/if}
</div>

<style>
  .note {
    width: min(100%, 74ch);
    margin: 0 auto;
    font-size: 1rem;
    line-height: 1.7;
    overflow-wrap: anywhere;
  }
  .note-block {
    position: relative;
    padding: 0.45em 2.8rem 0.45em 0.65em;
    border-radius: 0.45rem;
    overflow: auto;
  }
  .write {
    min-height: 1.65rem;
    cursor: text;
  }
  .note-block:has(.write):hover {
    background: var(--bg-elev-2);
  }
  .edit {
    position: absolute;
    top: 0.4rem;
    right: 0.15rem;
    opacity: 0;
  }
  .note-block:hover .edit,
  .edit:focus-visible {
    opacity: 1;
  }
  @media (hover: none) {
    .edit {
      opacity: 1;
    }
  }
  .active {
    padding-right: 0.65em;
    background: var(--bg);
    box-shadow: inset 3px 0 var(--accent);
  }
  textarea {
    box-sizing: border-box;
    display: block;
    overflow: hidden;
    resize: none;
    width: 100%;
    padding: 0;
    border: 0;
    outline: none;
    color: var(--text);
    background: transparent;
    font: inherit;
    tab-size: 2;
  }
  .tools {
    display: flex;
    gap: 0.35rem;
    flex-wrap: wrap;
    align-items: center;
  }
  small {
    font-size: 0.78rem;
    color: var(--text-dim);
    margin-left: auto;
  }
  button {
    cursor: pointer;
    border: 0;
    color: var(--accent);
    background: transparent;
    font: 500 0.82rem/1.45 system-ui;
    padding: 0.35em 0.6em;
    border-radius: 0.25rem;
  }
  button:hover,
  button:focus-visible {
    background: var(--accent-soft);
  }
  button:disabled {
    cursor: default;
    color: var(--text-faint);
  }
  .danger {
    color: var(--danger);
    margin-left: auto;
  }
  .suggestions {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    background: var(--bg-elev-1);
    padding: 0.35rem;
  }
</style>
