<script lang="ts">
  import { STUDIO_THEME_LABELS, type ThemeStore } from '$lib/stores/theme.svelte.js';

  interface Props {
    theme: ThemeStore;
  }

  let { theme }: Props = $props();

  function choose(value: string): void {
    const selected = theme.themes.find((item) => item === value);
    if (selected) theme.set(selected);
  }
</script>

<div class="theme-switcher" role="group" aria-label="Studio appearance">
  <select aria-label="Theme palette" value={theme.active} onchange={(event) => choose(event.currentTarget.value)}>
    {#each theme.themes as name (name)}
      <option value={name}>{STUDIO_THEME_LABELS[name]}</option>
    {/each}
  </select>
  <button
    type="button"
    aria-label={theme.light ? 'Use dark mode' : 'Use light mode'}
    title={theme.light ? 'Use dark mode' : 'Use light mode'}
    onclick={() => theme.toggleLight()}
  >
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
      {#if theme.light}
        <path d="M20.5 14A9 9 0 0 1 10 3.5 9 9 0 1 0 20.5 14Z" />
      {:else}
        <circle cx="12" cy="12" r="4" />
        <path d="M12 1v3m0 16v3M1 12h3m16 0h3M4 4l2 2m12 12 2 2M4 20l2-2M18 6l2-2" />
      {/if}
    </svg>
  </button>
</div>

<style>
  .theme-switcher {
    display: flex;
    gap: var(--space-1);
  }

  select, button {
    background: var(--bg-elev-1);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    font-size: var(--text-xs);
    height: 2rem;
    padding-inline: var(--space-2);
    cursor: pointer;
  }

  button {
    display: grid;
    place-items: center;
  }

  :is(select, button):hover { border-color: var(--accent); }
</style>
