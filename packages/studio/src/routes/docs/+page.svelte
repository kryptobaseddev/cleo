<script lang="ts">
  import type {
    DocChanges,
    KnowledgeRecord,
    KnowledgeRef,
    KnowledgeSearch,
  } from '@cleocode/contracts/docs-library.js';
  import { beforeNavigate, goto } from '$app/navigation';
  import { page } from '$app/state';
  import { activateProject, getProjectNavigation, switchDocsHref } from '$lib/navigation.js';
  import Confirm from '$lib/ui/Confirm.svelte';
  import { urlFor } from './links.js';
  import type { PageData } from './$types';
  import Editor from './Editor.svelte';
  import { sameWidgets } from './render.js';
  import Preview from './Preview.svelte';
  import { refreshDocsList } from './render.js';

  let { data }: { data: PageData } = $props();
  const sources = ['doc', 'page', 'memory', 'akb'] as const;
  const names = $derived(new Map(data.projects.map((p) => [p.projectId, p.name])));
  const selected = $derived(page.url.searchParams.get('id'));
  const standalone = $derived(page.url.searchParams.get('view') === 'page');
  const navigation = getProjectNavigation();
  let scope = $state(page.url.searchParams.get('project') ?? '');
  let source = $state('');
  let query = $state(page.url.searchParams.get('q')?.slice(0, 256) ?? '');
  let offset = $state(0);
  let result = $state<KnowledgeSearch>();
  let tag = '';
  let record = $state<KnowledgeRecord>();
  let duplicates = $state<KnowledgeRef[]>([]);
  let checking = $state(false);
  let duplicateIssues = $state(false);
  let pending = $state(false);
  let editing = $state(false);
  let creating = $state(false);
  let saving = $state(false);
  let draft = $state('');
  let owner = $state('');
  let slug = $state('');
  let error = $state('');
  let changed = $state(false);
  let refresh = $state(0);
  const project = $derived(creating ? (data.activeProjectId ?? '') : (record?.project ?? ''));
  const dirty = $derived(editing && (creating || record?.content !== draft));
  const groups = $derived.by(() => {
    const rows = new Map<string, Record<KnowledgeRef['source'], number>>();
    for (const hit of result?.hits ?? []) {
      const row = rows.get(hit.project) ?? { doc: 0, page: 0, memory: 0, akb: 0 };
      row[hit.source]++;
      rows.set(hit.project, row);
    }
    return rows;
  });
  const editable = $derived(record?.source === 'doc' && !record.html);
  const writable = $derived(!navigation.switching && !!project && data.activeProjectId === project);
  let confirmation: Confirm;
  let editor: Editor;

  beforeNavigate(({ cancel, willUnload, to }) => {
    if (saving) return cancel();
    if (!dirty || willUnload) return;
    cancel();
    if (to) void cancelEdit(to.url);
  });

  function search(term: string) {
    if (standalone) {
      window.open('/docs?' + new URLSearchParams({ project, q: term }), '_blank', 'noopener');
      return;
    }
    query = term;
    scope = project;
    source = '';
    offset = 0;
  }

  $effect(() => {
    navigation.editing = editing || saving;
    return () => {
      navigation.editing = false;
    };
  });

  function changeScope(next: string) {
    scope = next;
    offset = 0;
    result = undefined;
    if (!next) return;
    const href = switchDocsHref(page.url, next, query);
    if (href) {
      record = undefined;
      void goto(href, { replaceState: true, keepFocus: true });
    }
  }

  $effect(() => {
    const params = new URLSearchParams({
      project: scope,
      q: query,
      source,
      offset: String(offset),
    });
    const controller = new AbortController();
    refresh;
    pending = true;
    const timer = setTimeout(async () => {
      try {
        const response = await fetch('/api/docs?' + params, { signal: controller.signal });
        if (!response.ok) throw new Error();
        const next: KnowledgeSearch = await response.json();
        if (!controller.signal.aborted) result = next;
      } catch {
        if (!controller.signal.aborted)
          result = {
            hits: [],
            issues: ['Search unavailable. Try refreshing.'],
            unconfigured: [],
            more: false,
          };
      } finally {
        if (!controller.signal.aborted) pending = false;
      }
    }, 200);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  });

  $effect(() => {
    const search = page.url.search;
    const controller = new AbortController();
    record = undefined;
    tag = '';
    editing = creating = changed = false;
    error = '';
    const selection = selected;
    const target = selection ? page.url.searchParams.get('project') : scope;
    if (!selection && !target) return;
    const watch =
      target && (!selection || !['memory', 'akb'].includes(page.url.searchParams.get('source') || ''));
    let cursor = '';
    let firstRead = true;
    let recheck = 0;
    let loading = false;
    async function load() {
      if (loading || saving || creating || document.hidden) return;
      loading = true;
      const prior = record;
      try {
        const now = Date.now();
        if (watch && target && (!selection || !firstRead)) {
          const params = new URLSearchParams({ project: target, changes: '1' });
          if (cursor) params.set('cursor', cursor);
          const check = await fetch('/api/docs?' + params, { signal: controller.signal });
          if (controller.signal.aborted || saving || creating) return;
          if (check.status === 503) return;
          if (check.status === 410) {
            cursor = '';
            refresh++;
          } else if (check.ok) {
            const batch: DocChanges = await check.json();
            if (controller.signal.aborted || saving || creating) return;
            if (batch.state === 'delta' || batch.state === 'baseline') {
              cursor = batch.cursor;
              if (refreshDocsList(batch)) refresh++;
              // Revalidate links and file availability even if the text heads stayed identical.
              else if (batch.state === 'delta' && now < recheck) return;
            }
          } else if ([403, 404, 409].includes(check.status)) {
            cursor = '';
            result = undefined;
            if (editing) changed = true;
            else record = undefined;
            throw new Error('Project access is no longer available.');
          }
        }
        firstRead = false;
        if (!selection) return;
        const response = await fetch('/api/docs' + search, {
          headers: tag ? { 'if-none-match': tag } : {},
          signal: controller.signal,
        });
        if (controller.signal.aborted || saving || creating || record !== prior) return;
        if (response.status === 304) {
          if (!editing) error = '';
          recheck = now + 60000;
          return;
        }
        if ([403, 404, 409, 410].includes(response.status)) {
          if (editing) changed = true;
          else {
            record = undefined;
            tag = '';
          }
          if (prior) refresh++;
        }
        if (!response.ok)
          throw new Error('Could not open this record. Check its source and project.');
        const next: KnowledgeRecord = await response.json();
        if (controller.signal.aborted || saving || record !== prior) return;
        recheck = now + 60000;
        if (editing) {
          changed = true;
          return;
        }
        error = '';
        tag = response.headers.get('etag') ?? '';
        record = next;
        draft = next.content;
        if (scope && scope !== next.project) scope = next.project;
      } catch (cause) {
        recheck = 0;
        if (!controller.signal.aborted && prior?.source === 'akb' && record === prior) {
          record = undefined;
          tag = '';
          refresh++;
        }
        if (!controller.signal.aborted)
          error = cause instanceof Error ? cause.message : 'Could not refresh';
      } finally {
        loading = false;
      }
    }
    void Promise.resolve().then(load);
    const timer = setInterval(load, 8000);
    window.addEventListener('online', load, { signal: controller.signal });
    document.addEventListener('visibilitychange', load, { signal: controller.signal });
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  });

  $effect(() => {
    const current = creating ? undefined : record;
    const compare = dirty ? draft : undefined;
    duplicates = [];
    duplicateIssues = checking = false;
    if (compare === undefined ? !current?.sha256 : !compare.trim()) return;
    checking = true;
    const controller = new AbortController();
    const timer = setTimeout(
      async () => {
        try {
          let hash = current?.sha256;
          if (compare !== undefined) {
            const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(compare));
            hash = Array.from(new Uint8Array(bytes), (n) => n.toString(16).padStart(2, '0')).join(
              '',
            );
          }
          const response = await fetch('/api/docs?sha256=' + hash, { signal: controller.signal });
          if (!response.ok) throw new Error();
          const data: KnowledgeSearch = await response.json();
          if (!controller.signal.aborted) {
            duplicateIssues = data.issues.length > 0 || data.more;
            duplicates = data.hits.filter(
              (d) => d.project !== current?.project || d.id !== current?.id,
            );
          }
        } catch {
          if (!controller.signal.aborted) duplicateIssues = true;
        } finally {
          if (!controller.signal.aborted) checking = false;
        }
      },
      compare === undefined ? 0 : 800,
    );
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  });

  function download() {
    const file = URL.createObjectURL(new Blob([draft], { type: 'text/plain;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = file;
    link.download = (creating ? slug : record?.id || 'draft') + (record?.html ? '.html' : '.md');
    link.click();
    setTimeout(() => URL.revokeObjectURL(file), 1000);
  }

  function begin() {
    if (!data.activeProjectId) return;
    creating = editing = true;
    slug = owner = error = '';
    draft = '# Untitled\n\n';
  }

  async function cancelEdit(destination?: URL) {
    if (
      dirty &&
      !(await confirmation.ask(
        'Discard changes?',
        'Your saved version stays intact. Unsaved edits will be lost.',
        'Discard changes',
        true,
      ))
    )
      return;
    editing = creating = false;
    draft = record?.content ?? '';
    error = '';
    if (destination) await goto(destination);
    else if (changed) window.location.reload();
  }

  async function switchForEdit() {
    const id = project;
    if (
      !id ||
      editing ||
      navigation.switching ||
      !(await confirmation.ask(
        'Switch active project?',
        'Make ' + names.get(id) + ' active in Studio and reopen this note for editing?',
        'Switch project',
      ))
    )
      return;
    if (id !== project) return;
    navigation.switching = true;
    try {
      if (await activateProject(id)) window.location.reload();
      else error = 'Could not activate this project.';
    } catch {
      error = 'Could not confirm the switch. Reload before trying again.';
    } finally {
      navigation.switching = false;
    }
  }

  async function removeNote() {
    const current = record;
    const expected = tag;
    if (!current?.taskOwner || !writable || saving) return;
    if (
      !(await confirmation.ask(
        'Remove note from ' + current.taskOwner + '?',
        'Remove “' +
          current.id +
          '” from ' +
          names.get(project) +
          '? This removes its last task reference. The note may become unavailable. Download a copy first if you need it.',
        'Remove note',
        true,
      ))
    )
      return;
    if (record !== current || expected !== tag || !writable) {
      error = 'The note changed. Review the latest version before removing it.';
      return;
    }
    saving = true;
    error = '';
    try {
      const params = new URLSearchParams({ project, id: current.id, owner: current.taskOwner });
      const response = await fetch('/api/docs?' + params, {
        method: 'DELETE',
        headers: { 'if-match': expected },
      });
      if (!response.ok)
        throw new Error((await response.json()).message || 'Could not confirm removal.');
      record = undefined;
      saving = false;
      refresh++;
      await goto('/docs?' + new URLSearchParams({ project }), { replaceState: true });
    } catch (cause) {
      error = cause instanceof Error ? cause.message : 'Could not confirm removal.';
    } finally {
      saving = false;
    }
  }

  async function save() {
    if (!dirty || saving || !writable) return;
    if (
      (creating && slug.endsWith('-page')) ||
      /^\s*(?:<!doctype html|<html\b)/i.test(draft) ||
      !sameWidgets(creating ? '' : (record?.content ?? ''), draft)
    ) {
      error =
        'Interactive HTML belongs in an agent-authored Page. Link it here with [[slug-page]].';
      return;
    }
    if (
      !(await confirmation.ask(
        creating ? 'Create document?' : 'Save changes?',
        'Save “' +
          (creating ? slug : record?.id) +
          '” as a draft in ' +
          names.get(project) +
          '?' +
          (duplicates.length ? ' An identical copy already exists.' : ''),
        'Accept',
      ))
    )
      return;
    if (!writable || saving || !dirty) return;
    saving = true;
    error = '';
    try {
      const params = new URLSearchParams({ project, id: creating ? slug : (record?.id ?? '') });
      if (creating) params.set('owner', owner);
      const response = await fetch('/api/docs?' + params, {
        method: 'POST',
        body: draft,
        headers: creating ? { 'if-none-match': '*' } : { 'if-match': tag },
      });
      if (!response.ok) {
        const failure = await response.json();
        throw new Error(failure.message || 'Save failed. Check the current version.');
      }
      const saved: KnowledgeRecord = await response.json();
      editing = creating = changed = saving = false;
      tag = response.headers.get('etag') ?? '';
      record = saved;
      offset = 0;
      refresh++;
      await goto(urlFor(saved));
    } catch (cause) {
      error = cause instanceof Error ? cause.message : 'Save could not be confirmed.';
    } finally {
      saving = false;
    }
  }
</script>

<svelte:head><title>{record?.title ?? 'Docs'} · CLEO Studio</title></svelte:head>
<svelte:window
  onbeforeunload={(event) => {
    if (dirty || saving) event.preventDefault();
  }}
/>

{#snippet card(hit: KnowledgeRef)}
  <a
    class="hit"
    href={urlFor(hit)}
    class:current={record?.project === hit.project &&
      record?.id === hit.id &&
      record?.source === hit.source}
  >
    <small><b>{hit.source}</b> {names.get(hit.project) ?? hit.project}</small>
    <strong>{hit.title}</strong>
    {#if hit.id !== hit.title}<code>{hit.id}</code>{/if}
    {#if hit.stale || hit.marks?.length}<small class="warning"
        >{hit.stale ? 'Stale ' : ''}{hit.marks?.join(' · ')}</small
      >{/if}
  </a>
{/snippet}

<Confirm bind:this={confirmation} />

<div class="library" class:standalone>
  {#if !standalone}
    <aside>
      <header>
        <h1>Docs</h1>
        <button onclick={() => refresh++}>Refresh</button>
      </header>
      <input
        type="search"
        aria-label="Search knowledge"
        placeholder="Search knowledge…"
        maxlength="256"
        bind:value={query}
        oninput={() => (offset = 0)}
      />
      <div class="filters">
        <select
          aria-label="Project"
          value={scope}
          disabled={editing || navigation.switching}
          onchange={(event) => changeScope(event.currentTarget.value)}
        >
          <option value="">All projects</option>
          {#each data.projects as p}<option value={p.projectId}>{p.name}</option>{/each}
        </select>
        <select aria-label="Source" bind:value={source} onchange={() => (offset = 0)}>
          <option value="">All sources</option><option value="doc">Docs</option><option value="page"
            >Pages</option
          >
          <option value="memory">Memory</option><option value="akb">AKB</option>
        </select>
      </div>
      <div class="filters">
        <button disabled={editing || navigation.switching || !data.activeProjectId} onclick={begin}
          >+ Doc</button
        >
        <button
          onclick={() => {
            source = 'page';
            offset = 0;
          }}>Browse Pages</button
        >
      </div>
      {#if !data.activeProjectId}<small>Select a project in the header to write.</small>{/if}
      <div aria-live="polite">
        {#if pending}<small>Searching…</small>
        {:else if result}
          {#each result.issues as issue}<p class="warning">{issue}</p>{/each}
          {#if result.unconfigured.length}<small
              >AKB unconfigured in {result.unconfigured.length} project(s).</small
            >{/if}
          {#if !result.hits.length}<p>
              {!query && ['akb', 'memory'].includes(source)
                ? 'Enter a search term.'
                : 'No matches in available sources.'}
            </p>{/if}
        {/if}
      </div>
      <div class="results" aria-busy={pending}>
        {#each result?.hits ?? [] as hit}{@render card(hit)}{/each}
      </div>
      {#if offset || result?.more}
        <div class="filters">
          <button disabled={!offset} onclick={() => (offset -= 25)}>Previous</button><button
            disabled={!result?.more}
            onclick={() => (offset += 25)}>Next</button
          >
        </div>
      {/if}
    </aside>
  {/if}

  <article>
    {#if error}<p class="warning" role="alert">{error}</p>{/if}
    {#if changed}<p class="warning" role="status">
        A newer version is available. Your draft is still here.
      </p>{/if}
    {#if creating || record}
      <header>
        <div>
          <small
            >{names.get(project)} / {creating
              ? 'New document'
              : record?.detail || record?.source}</small
          >
          <h2>{creating ? 'Create in Docs' : record?.id}</h2>
        </div>
        <div class="actions">
          {#if editing}
            <button onclick={download}>Download draft</button>
            <button disabled={saving} onclick={() => cancelEdit()}>Cancel</button>
            <button
              class="primary"
              disabled={!writable ||
                saving ||
                !dirty ||
                !draft.trim() ||
                (creating && (!slug || !owner))}
              onclick={save}>{saving ? 'Saving…' : 'Save draft'}</button
            >
          {:else if record}
            <a href={urlFor(record, !standalone)}>{standalone ? 'Library' : 'Expand'}</a>
            {#if editable}
              <button onclick={download}>Download</button>
              {#if record.taskOwner && writable}
                <button class="danger" disabled={saving} onclick={removeNote}>Remove note</button>
              {/if}
              {#if project === data.activeProjectId}
                <button
                  class="primary"
                  disabled={!writable || saving}
                  onclick={() => editor.editFirst()}>Edit document</button
                >
              {:else}
                <button class="primary" disabled={navigation.switching} onclick={switchForEdit}
                  >Switch project to edit</button
                >
              {/if}
            {:else if record.source === 'page'}
              <small>Agent-authored Page</small>
            {/if}
          {/if}
        </div>
      </header>
      {#if creating}
        <div class="filters">
          <input placeholder="task e.g. T123" aria-label="Owning task" bind:value={owner} />
          <input
            placeholder="document-slug"
            aria-label="Document slug"
            bind:value={slug}
            maxlength="64"
          />
        </div>
        <small>Save a Markdown note in the active project. Agents create interactive Pages.</small>
      {:else if editable && project !== data.activeProjectId}
        <small
          >This document belongs to {names.get(project)}. Switch to that project to make changes.</small
        >
      {/if}
      {#if editing}
        <small>[[document]] · #tag · @mention · &lt;CleoQuery q="term" /&gt;</small>
        {#if dirty && duplicates.length}
          <p class="warning" role="status">
            This draft already exists. Review the connections below before saving.
          </p>
        {/if}
      {/if}
      <div class="canvas">
        {#if editable || creating}
          {#key creating}
            <Editor
              bind:this={editor}
              bind:content={draft}
              bind:editing
              {saving}
              {writable}
              {project}
              {card}
              {search}
            />
          {/key}
        {:else if record?.source === 'page'}
          <div class="preview">
            <Preview htmlPage={record.html} content={record.content} {project} {card} />
          </div>
        {:else if record}
          <div>
            <h2>{record.title}</h2>
            <p>
              {record.citation ?? ''}
              {record.trust ?? ''}
              {record.stale ? 'Stale' : ''}
              {record.marks?.join(' · ') ?? ''}
            </p>
            <dl>
              {#each Object.entries(record.fields ?? {}) as [key, value]}
                <dt>{key}</dt>
                <dd>{value}</dd>
              {/each}
            </dl>
            <details open={!!record.provenance || !Object.keys(record.fields ?? {}).length}>
              <summary>Full record</summary>
              <pre>{record.content}</pre>
            </details>
          </div>
        {/if}
      </div>
      {#if record || creating}
        {@const links = creating ? [] : (record?.links ?? [])}
        <section>
          <h3>Connections</h3>
          {#if checking}
            <small>Checking for identical content…</small>
          {:else if record?.sha256 || creating}
            <small
              >{duplicates.length} identical {duplicates.length === 1
                ? 'copy'
                : 'copies'}{duplicateIssues ? ' · partial coverage' : ''}</small
            >
          {/if}
          {#if links.length || duplicates.length}
            <table>
              <thead><tr><th>Relation</th><th>Project</th><th>Record</th></tr></thead>
              <tbody>
                {#each [...links, ...duplicates] as link}
                  <tr
                    ><td>{link.sha256 ? 'Identical content' : (link.detail ?? 'Reference')}</td><td
                      >{names.get(link.project) ?? link.project}</td
                    ><td
                      ><a href={urlFor(link)} target={dirty ? '_blank' : undefined} rel="noopener"
                        >{link.title}</a
                      ></td
                    ></tr
                  >
                {/each}
              </tbody>
            </table>
          {:else}<p>No linked records.</p>{/if}
        </section>
      {/if}
    {:else if selected}
      {#if !error}<p role="status">Opening…</p>{/if}
    {:else}
      <div class="intro">
        <small>Knowledge library</small>
        <h2>Docs &amp; Pages</h2>
        <p>
          Search across your projects or open a document to explore its connections. Search terms
          also match memory and connected AKB entries.
        </p>
        {#if groups.size}
          <table class="overview">
            <caption>Matches on this page</caption>
            <thead
              ><tr><th>Project</th><th>Docs</th><th>Pages</th><th>Memory</th><th>AKB</th></tr
              ></thead
            >
            <tbody>
              {#each groups as [id, row]}
                <tr>
                  <td>{names.get(id)}</td>
                  {#each sources as kind}
                    <td>
                      {#if row[kind]}
                        <button
                          aria-label={`Show ${kind} results from ${names.get(id)}`}
                          onclick={() => {
                            scope = id;
                            source = kind;
                            offset = 0;
                          }}>{row[kind]}</button
                        >
                      {:else}—{/if}
                    </td>
                  {/each}
                </tr>
              {/each}
            </tbody>
          </table>
        {/if}
        <div class="examples">
          <div>
            <b>Docs</b>
            <p>
              Click a paragraph to edit it. Link notes with <code>[[slug]]</code>, search
              <code>#tags</code>
              and follow <code>@mentions</code>.
            </p>
          </div>
          <div>
            <b>Pages</b>
            <p>
              Agents publish HTML and live queries through Cleo Docs. Open a Page to explore its
              data and run trusted interactions.
            </p>
          </div>
        </div>
      </div>
    {/if}
  </article>
</div>

<style>
  .library {
    display: grid;
    grid-template-columns: minmax(17rem, 21rem) minmax(0, 1fr);
    gap: 1.5rem;
    max-width: 110rem;
    margin: auto;
    line-height: 1.5;
  }
  .standalone {
    display: block;
    max-width: 82rem;
  }
  aside,
  article,
  section,
  .intro {
    display: flex;
    flex-direction: column;
    gap: 0.85rem;
    min-width: 0;
  }
  aside {
    position: sticky;
    top: 4.5rem;
    max-height: calc(100dvh - 6rem);
  }
  article {
    padding: 1.5rem;
    border: 1px solid var(--border);
    border-radius: 1rem;
    background: var(--bg-elev-1);
    min-height: calc(100dvh - 7rem);
    overflow-wrap: anywhere;
  }
  h1,
  h2,
  h3 {
    font-weight: 620;
    line-height: 1.25;
    letter-spacing: -0.03em;
  }
  h1 {
    font-size: 1.7rem;
  }
  h2 {
    font-size: 1.25rem;
  }
  h3 {
    font-size: 1rem;
  }
  header,
  .filters,
  .actions {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    justify-content: space-between;
  }
  header {
    flex-wrap: wrap;
  }
  input,
  button,
  select {
    padding: 0.55rem 0.7rem;
    color: var(--text);
    background: var(--bg-elev-2);
    border: 1px solid var(--border-strong);
    border-radius: 0.5rem;
    font: inherit;
    min-width: 0;
  }
  select,
  button {
    cursor: pointer;
  }
  button:hover:not(:disabled),
  select:hover,
  .hit:hover {
    border-color: var(--accent);
  }
  button:disabled {
    opacity: 0.55;
    cursor: default;
  }
  button.primary {
    background: var(--accent);
    color: var(--on-accent);
    font-weight: 600;
  }
  .filters > * {
    flex: 1;
  }
  small,
  code,
  p {
    color: var(--text-dim);
  }
  .results {
    overflow: auto;
    flex: 1;
    min-height: 5rem;
  }
  a,
  b {
    color: var(--link);
  }
  a.hit {
    border: 1px solid transparent;
    text-decoration: none;
    padding: 0.7rem 0.85rem;
    display: flex;
    flex-direction: column;
    gap: 0.18rem;
    overflow-wrap: anywhere;
    color: var(--text);
    border-radius: 0.55rem;
  }
  a.current {
    background: var(--accent-soft);
    border-color: var(--accent);
  }
  .hit b,
  .intro small {
    text-transform: uppercase;
    letter-spacing: 0.09em;
    margin-right: 0.5rem;
    font-size: 0.7rem;
    color: var(--accent);
  }
  .hit strong {
    font-weight: 550;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .canvas {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    min-height: 48dvh;
    flex: 1;
  }
  .danger {
    color: var(--danger);
  }
  .actions {
    flex-wrap: wrap;
  }
  .preview {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }
  pre {
    white-space: pre-wrap;
    margin-top: 1rem;
  }
  section {
    border-top: 1px solid var(--border);
    padding-top: 1rem;
  }
  table {
    border-collapse: collapse;
    text-align: left;
    table-layout: fixed;
  }
  th,
  td {
    padding: 0.65rem;
    border-bottom: 1px solid var(--border);
  }
  th {
    color: var(--text-dim);
    font-weight: 500;
  }
  dt,
  caption {
    color: var(--text-dim);
    text-align: left;
    margin-top: 1rem;
  }
  dd {
    white-space: pre-wrap;
  }
  summary {
    cursor: pointer;
    color: var(--accent);
    margin-top: 1rem;
  }
  .overview button {
    font-variant-numeric: tabular-nums;
    padding: 0.2rem 0.6rem;
    color: var(--accent);
  }
  .overview th:first-child {
    width: 30%;
  }
  .overview td:not(:first-child),
  .overview th:not(:first-child) {
    text-align: center;
  }
  .warning {
    color: var(--warning);
  }
  .intro {
    width: min(100%, 41rem);
    margin: auto;
    gap: 1.5rem;
  }
  .intro h2 {
    font-size: clamp(2rem, 5vw, 4rem);
  }
  .examples {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 1.5rem;
  }
  .examples div {
    border-top: 1px solid var(--border-strong);
    padding-top: 1rem;
  }

  @media (max-width: 880px) {
    .library,
    .examples {
      grid-template-columns: minmax(0, 1fr);
    }
    .overview th,
    .overview td {
      font-size: 0.75rem;
      padding: 0.3rem;
    }
    aside {
      position: static;
      max-height: none;
    }
    .results {
      max-height: 15rem;
    }
    article {
      padding: 1rem;
    }
    article:has(.canvas) {
      min-height: 35rem;
    }
  }
</style>
