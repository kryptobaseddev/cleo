import {
  atom,
  Button,
  Callout,
  Code,
  Heading,
  Input,
  List,
  ListItem,
  plugin,
  Row,
  read,
  Stack,
  set,
  Text,
} from 'orca';
import type { CodeLocation, CodePage } from './codemap-protocol.ts';
import type { WorkspaceSelection } from './protocol.ts';

type Entry = { location: CodeLocation; page: CodePage };
type View = { query: string; history: Entry[]; busy?: boolean; error?: string };
const store = atom<View>({ query: '', history: [] });
let pending: AbortController | undefined;

/** Discard navigation and suppress late replies from the previous project. */
export function resetCodeMap(): void {
  pending?.abort();
  set(store, { query: '', history: [] });
}

/** All graph requests originate in a click. Back navigation reuses prior results. */
export function codeMapView(selection: WorkspaceSelection, openTask: (id: string) => void) {
  const view = read(store);
  const { query, history, busy } = view;
  const entry = history.at(-1);
  const value = query.trim();
  async function load(location: CodeLocation, reload = false) {
    if (busy) return;
    const request = new AbortController();
    pending = request;
    set(store, { ...view, busy: true, error: undefined });
    try {
      const page = await plugin.request(
        'cleo.codeMap',
        { ...location, selection, reload },
        { signal: request.signal, timeoutMs: 25000 },
      );
      if (!request.signal.aborted)
        set(store, { query, history: [...(reload ? [] : history.slice(-19)), { location, page }] });
    } catch (error) {
      if (!request.signal.aborted)
        set(store, {
          ...view,
          error: error instanceof Error ? error.message : 'Unable to read the project index.',
        });
    }
  }
  return (
    <Stack gap="sm">
      <Row gap="xs">
        <Button size="sm" disabled={busy} onPress={() => load({ mode: 'tree', value: '' }, true)}>
          {entry ? 'Reload files' : 'Browse files'}
        </Button>
        {history.length > 1 ? (
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onPress={() => set(store, { query, history: history.slice(0, -1) })}
          >
            Back
          </Button>
        ) : null}
      </Row>
      <Input
        label="Find a symbol or file"
        placeholder="Function, class or script path"
        maxLength={250}
        disabled={busy}
        value={query}
        onChange={(query) => set(store, { ...view, query })}
      />
      <Button
        size="sm"
        variant="outline"
        disabled={busy || !value}
        onPress={() => load({ mode: 'search', value })}
      >
        Search Nexus
      </Button>
      {busy ? (
        <Row>
          <Text muted>Reading index…</Text>
          <Button
            size="sm"
            variant="ghost"
            onPress={() => {
              pending?.abort();
              set(store, { query, history });
            }}
          >
            Cancel
          </Button>
        </Row>
      ) : null}
      {view.error ? (
        <Callout tone="warning">
          <Text>{view.error}</Text>
        </Callout>
      ) : null}
      {!entry ? (
        <Text muted>
          Explore indexed directories and scripts, then select a symbol to trace its calls, impact
          and related work.
        </Text>
      ) : (
        <Stack gap="xs">
          <Heading level={3}>{entry.page.title}</Heading>
          <Text muted size="xs">
            {entry.page.note}
          </Text>
          {entry.location.mode === 'context' ? (
            <Row gap="xs">
              <Button
                size="sm"
                disabled={busy}
                onPress={() => load({ mode: 'impact', value: entry.location.value })}
              >
                Impact
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onPress={() => load({ mode: 'links', value: entry.location.value })}
              >
                Tasks &amp; BRAIN
              </Button>
            </Row>
          ) : null}
          {entry.page.rows.length ? (
            <List label={entry.page.title}>
              {entry.page.rows.map(({ title, description, target, task }, i) => (
                <ListItem
                  key={String(i)}
                  title={title}
                  description={description}
                  disabled={busy}
                  onPress={target ? () => load(target) : task ? () => openTask(task) : undefined}
                />
              ))}
            </List>
          ) : (
            <Text muted>
              {entry.location.mode === 'context'
                ? 'No indexed call edges.'
                : 'No indexed matches in this view.'}
            </Text>
          )}
          {entry.page.next ? (
            <Button
              size="sm"
              disabled={busy}
              onPress={() => entry.page.next && load(entry.page.next)}
            >
              More entries
            </Button>
          ) : null}
          {entry.page.source ? <Code block>{entry.page.source}</Code> : null}
        </Stack>
      )}
    </Stack>
  );
}
