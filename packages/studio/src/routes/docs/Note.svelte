<script lang="ts">
  import type { MarkedToken, Token } from 'marked';
  import { linked, noteParts, urlFor } from './links.js';

  let {
    token,
    project,
    search,
  }: {
    token: Token;
    project: string;
    search: (term: string) => void;
  } = $props();

  // No extension tokens are registered. Unknown syntax falls back to escaped source.
  function builtin(value: Token): value is MarkedToken {
    return [
      'paragraph',
      'heading',
      'text',
      'strong',
      'em',
      'del',
      'code',
      'codespan',
      'blockquote',
      'link',
      'image',
      'escape',
      'list',
      'list_item',
      'table',
      'br',
      'hr',
      'space',
    ].includes(value.type);
  }
</script>

{#snippet prose(items: Token[])}
  {#each items as item}
    {#if !builtin(item)}
      {item.raw}
    {:else if item.type === 'paragraph'}
      <p>{@render prose(item.tokens)}</p>
    {:else if item.type === 'heading'}
      <svelte:element this={'h' + item.depth}>{@render prose(item.tokens)}</svelte:element>
    {:else if item.type === 'text' && item.tokens}
      {@render prose(item.tokens)}
    {:else if item.type === 'text'}
      {#each noteParts(item.raw) as part, i}
        {#if i % 2 === 0}{part}
        {:else if part.startsWith('[[')}
          {@const [target, label] = part.slice(2, -2).split('|')}
          <a href={urlFor(linked(project, target.split('#')[0].trim()))}>{label || target}</a>
        {:else}
          <button class="mention" onclick={() => search(part)}>{part}</button>
        {/if}
      {/each}
    {:else if item.type === 'strong'}<strong>{@render prose(item.tokens)}</strong>
    {:else if item.type === 'em'}<em>{@render prose(item.tokens)}</em>
    {:else if item.type === 'del'}<del>{@render prose(item.tokens)}</del>
    {:else if item.type === 'blockquote'}<blockquote>{@render prose(item.tokens)}</blockquote>
    {:else if item.type === 'code'}<pre><code>{item.text}</code></pre>
    {:else if item.type === 'codespan'}<code>{item.raw.replace(/^`+|`+$/g, '')}</code>
    {:else if item.type === 'escape'}{item.raw.slice(1)}
    {:else if item.type === 'link'}
      {#if /^https?:\/\//i.test(item.href)}
        <a href={item.href} rel="noopener noreferrer" target="_blank">{item.text}</a>
      {:else}{item.text}{/if}
    {:else if item.type === 'list'}
      {#if item.ordered}<ol start={item.start || 1}>{@render prose(item.items)}</ol>
      {:else}<ul>{@render prose(item.items)}</ul>{/if}
    {:else if item.type === 'list_item'}
      <li>
        {#if item.task}{item.checked ? '☑ ' : '☐ '}{/if}{@render prose(item.tokens)}
      </li>
    {:else if item.type === 'table'}
      <table>
        <thead
          ><tr
            >{#each item.header as cell}<th>{@render prose(cell.tokens)}</th>{/each}</tr
          ></thead
        >
        <tbody
          >{#each item.rows as row}<tr
              >{#each row as cell}<td>{@render prose(cell.tokens)}</td>{/each}</tr
            >{/each}</tbody
        >
      </table>
    {:else if item.type === 'br'}<br />
    {:else if item.type === 'hr'}<hr />
    {:else if item.type !== 'space'}{item.raw}{/if}
  {/each}
{/snippet}

{@render prose([token])}

<style>
  :global(.note-block) :global(:is(h1, h2, h3, h4, h5, h6)) {
    line-height: 1.24;
    letter-spacing: -0.03em;
    font-weight: 620;
    margin: 0.35em 0 0.15em;
  }
  :global(.note-block h1) {
    font-size: 2rem;
  }
  :global(.note-block h2) {
    font-size: 1.52rem;
  }
  :global(.note-block h3) {
    font-size: 1.2rem;
  }
  a,
  .mention {
    color: var(--link);
    text-decoration: underline;
    text-underline-offset: 0.17em;
  }
  .mention {
    color: var(--accent);
    background: var(--accent-soft);
    padding: 0 0.3em;
    border: 0;
    border-radius: 0.3em;
    text-decoration: none;
    font: inherit;
    cursor: pointer;
  }
  code,
  pre {
    font:
      0.92em/1.6 ui-monospace,
      monospace;
    border-radius: 0.4em;
    background: var(--bg-elev-2);
    padding: 0.1em 0.3em;
  }
  pre {
    overflow: auto;
    padding: 1em;
  }
  blockquote {
    border-left: 3px solid var(--accent);
    padding-left: 1rem;
    color: var(--text-dim);
  }
  table {
    border-collapse: collapse;
  }
  th,
  td {
    border: 1px solid var(--border);
    padding: 0.35em 0.6em;
  }
  ul,
  ol {
    padding-left: 1.6em;
  }
  ul {
    list-style: disc;
  }
  ol {
    list-style: decimal;
  }
</style>
