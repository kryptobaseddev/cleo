<script lang="ts">
  import { onMount } from 'svelte';
  import { page } from '$app/stores';
  import ProjectSelector from '$lib/components/ProjectSelector.svelte';
  import ThemeSwitcher from '$lib/components/shell/ThemeSwitcher.svelte';
  import { createThemeStore } from '$lib/stores/theme.svelte.js';
  import { setProjectNavigation, studioNavigation } from '$lib/navigation.js';
  import type { LayoutData } from './$types';

  // Font faces — loaded once, globally. Fontsource emits CSS that
  // registers @font-face rules for Inter Variable and JetBrains Mono
  // Variable. Together they weigh ~32kb gzipped with font-display: swap.
  import '@fontsource-variable/inter';
  import '@fontsource-variable/jetbrains-mono';

  // Design-system globals — tokens (CSS custom properties) + base
  // reset. MUST be imported before any component-scoped style block
  // so var(--...) resolves everywhere.
  import '$lib/styles/tokens.css';
  import '$lib/styles/base.css';

  interface Props {
    data: LayoutData;
    children: import('svelte').Snippet;
  }
  let { data, children }: Props = $props();
  const projectNavigation = $state({ editing: false, switching: false });
  setProjectNavigation(projectNavigation);

  const theme = createThemeStore();
  onMount(() => theme.hydrate());

  const nav = $derived(studioNavigation($page.url.pathname, data.activeProjectId));
</script>

<a class="skip-link" href="#main">Skip to content</a>

<div class="studio-shell">
  <header class="studio-header">
    <a href="/" class="studio-logo" aria-label="Cleo Studio home">
      <img src={theme.light ? '/symbol-light.svg' : '/symbol-dark.svg'} alt="" width="28" height="28" />
      <span class="logo-text">Cleo Studio</span>
    </a>

    <ProjectSelector
      projects={data.projects}
      activeProjectId={data.activeProjectId}
    />

    <nav class="studio-nav" aria-label="Primary">
      {#each nav.main as item}
        <a
          href={item.href}
          class="nav-link"
          class:active={item.active}
          title={item.description}
          aria-current={item.active ? 'page' : undefined}
        >{item.label}</a>
      {/each}
    </nav>
    <ThemeSwitcher {theme} />
  </header>

  {#if nav.section.length}
    <nav class="section-nav" aria-label="Section">
      {#each nav.section as item}
        <a
          href={item.href}
          class="nav-link"
          class:active={item.active}
          title={item.description}
          aria-current={item.active ? 'page' : undefined}
          data-sveltekit-preload-data={item.href === '/brain' ? 'off' : 'hover'}
        >{item.label}</a>
      {/each}
    </nav>
  {/if}

  <main id="main" class="studio-main" tabindex="-1">
    {@render children()}
  </main>
</div>

<style>
  /* Global focus ring — applied to every focusable element that lands
   * focus via the keyboard (NOT via mouse). Tokens resolve to 0ms
   * under reduced-motion so the ring still appears instantly for
   * accessibility. */
  :global(*:focus-visible) {
    outline: 2px solid var(--focus);
    outline-offset: 2px;
    box-shadow: var(--shadow-focus);
  }

  .studio-shell {
    display: flex;
    flex-direction: column;
    min-height: 100vh;
  }

  .studio-header {
    display: flex;
    align-items: center;
    gap: var(--space-4);
    padding: 0 var(--space-6);
    height: 3rem;
    background: var(--bg-elev-1);
    border-bottom: 1px solid var(--border);
    position: sticky;
    top: 0;
    z-index: 100;
    backdrop-filter: blur(10px) saturate(160%);
    -webkit-backdrop-filter: blur(10px) saturate(160%);
  }

  .studio-logo {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    text-decoration: none;
    color: var(--text);
    flex-shrink: 0;
  }

  .studio-logo:focus-visible {
    outline: none;
    box-shadow: var(--shadow-focus);
    border-radius: var(--radius-sm);
  }

  .logo-text {
    font-weight: 650;
    letter-spacing: -0.02em;
  }

  @media (width <= 540px) {
    .logo-text { display: none; }
  }

  .studio-nav {
    overflow-x: auto;
    min-width: 0;
    scrollbar-width: thin;
    display: flex;
    gap: var(--space-1);
    margin-left: auto;
  }

  .section-nav {
    display: flex;
    gap: var(--space-1);
    overflow-x: auto;
    scrollbar-width: thin;
    padding: var(--space-2) var(--space-4);
    border-bottom: 1px solid var(--border);
  }

  .nav-link {
    white-space: nowrap;
    padding: var(--space-1) var(--space-3);
    border-radius: var(--radius-sm);
    text-decoration: none;
    font-size: var(--text-sm);
    font-weight: 500;
    color: var(--text-dim);
    transition: color var(--ease), background var(--ease);
  }

  .nav-link:hover {
    color: var(--text);
    background: var(--bg-elev-2);
  }

  .nav-link.active {
    color: var(--active-label);
    background: var(--accent-soft);
  }

  .nav-link:focus-visible {
    outline: none;
    box-shadow: var(--shadow-focus);
  }

  .studio-main {
    flex: 1;
    padding: var(--space-8) var(--space-6);
  }

  .studio-main:focus {
    outline: none;
  }

  @media (width <= 900px) {
    .studio-header {
      flex-wrap: wrap;
      height: auto;
      padding: var(--space-2) var(--space-4);
      gap: var(--space-2);
    }

    .studio-nav {
      order: 1;
      flex-basis: 100%;
    }

    .studio-main {
      padding: var(--space-4);
    }
  }
</style>
