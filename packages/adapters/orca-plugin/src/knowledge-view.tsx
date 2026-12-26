import {
  atom,
  Button,
  Callout,
  Heading,
  Input,
  List,
  ListItem,
  plugin,
  Row,
  read,
  Select,
  Stack,
  set,
  Text,
} from 'orca';
import type { Collection, KnowledgeResult, KnowledgeRow } from './knowledge-protocol.ts';
import type { WorkspaceSelection } from './protocol.ts';

type Kind = 'brain' | 'docs';
type Page = { index: number; result: KnowledgeResult };
type View = {
  collection: Collection;
  query: string;
  list?: Page;
  record?: Page & { row: KnowledgeRow };
  busy?: boolean;
  error?: string;
};

const collections = [
  { value: 'brain', label: 'Recent observations · Search all memory' },
  { value: 'decision', label: 'Decisions' },
  { value: 'lesson', label: 'Lessons' },
] as const;
const views = {
  docs: atom<View>({ collection: 'docs', query: '' }),
  brain: atom<View>({ collection: 'brain', query: '' }),
};
const pending: Partial<Record<Kind, AbortController>> = {};

/** Drop all search terms and content when leaving a project, even during an in-flight read. */
export function resetKnowledge(): void {
  for (const kind of ['brain', 'docs'] as const) {
    pending[kind]?.abort();
    set(views[kind], { collection: kind, query: '' });
  }
}

async function requestPage(
  selection: WorkspaceSelection,
  kind: Kind,
  index: number,
  row?: KnowledgeRow,
  value = read(views[kind]).query,
) {
  const store = views[kind];
  const view = read(store);
  const { collection, query, list } = view;
  pending[kind]?.abort();
  const request = new AbortController();
  pending[kind] = request;
  const base = value === query ? view : { collection, query: value };
  set(store, { ...base, busy: true, error: undefined });
  try {
    const result = await plugin.request(
      'cleo.knowledge',
      { selection, collection, query: value.trim(), page: index, ...(row ? { id: row.id } : {}) },
      { signal: request.signal },
    );
    if (request.signal.aborted) return;
    if (!result.ok) {
      set(store, { ...base, busy: false, error: result.message });
      return;
    }
    set(
      store,
      row
        ? { collection, query: value, list, record: { row, index, result } }
        : { collection, query: value, list: { index, result } },
    );
  } catch {
    if (!request.signal.aborted)
      set(store, {
        ...base,
        busy: false,
        error: 'Could not read this project. Check the selected workspace and try again.',
      });
  }
}

/** Open documents attached to a work item from its explicit Docs action. */
export function openTaskDocs(selection: WorkspaceSelection, id: string): Promise<void> {
  set(views.docs, { collection: 'docs', query: id });
  return requestPage(selection, 'docs', 0);
}

/** Project BRAIN and Docs. Only user actions start reads, including pagination. */
export function knowledgeView(
  selection: WorkspaceSelection,
  kind: Kind,
  openTask: (id: string) => void,
) {
  const store = views[kind];
  const view = read(store);
  const { collection, query, busy, list, record } = view;
  const page = record ?? list;
  function edit(next: Collection, value: string) {
    pending[kind]?.abort();
    set(store, { collection: next, query: value });
  }
  function load(index: number, row?: KnowledgeRow, value = query) {
    return requestPage(selection, kind, index, row, value);
  }
  const tasks = [...new Set([...(record?.row.tasks ?? []), ...(record?.result.tasks ?? [])])];
  return (
    <Stack gap="sm">
      {record ? (
        <Stack gap="xs">
          <Button
            size="sm"
            variant="ghost"
            onPress={() => {
              pending[kind]?.abort();
              set(store, { collection, query, list });
            }}
          >
            Back to results
          </Button>
          <Heading level={3}>{record.row.title}</Heading>
          <Text muted>{record.row.description}</Text>
        </Stack>
      ) : (
        <Stack gap="sm">
          {kind === 'brain' ? (
            <Select
              label="BRAIN"
              value={collection}
              options={collections}
              onChange={(value) => {
                const match = collections.find((item) => item.value === value);
                if (match) edit(match.value, query);
              }}
            />
          ) : null}
          <Input
            label={
              kind === 'docs' ? 'Search CLEO Docs or enter a task ID' : 'Search project memory'
            }
            type="search"
            maxLength={160}
            value={query}
            onChange={(value) => edit(collection, value)}
            onSubmit={(value) => void load(0, undefined, value)}
          />
          <Button size="sm" disabled={busy} onPress={() => void load(0)}>
            {query.trim()
              ? 'Search'
              : collection === 'docs'
                ? 'Browse latest documents'
                : collection === 'brain'
                  ? 'Browse recent observations'
                  : collection === 'decision'
                    ? 'Browse decisions'
                    : 'Browse lessons'}
          </Button>
        </Stack>
      )}
      {busy ? <Text muted>Loading…</Text> : null}
      {view.error ? (
        <Callout tone="warning">
          <Text>{view.error}</Text>
        </Callout>
      ) : null}
      {page?.result.notice ? (
        <Callout>
          <Text>{page.result.notice}</Text>
        </Callout>
      ) : null}
      {record ? (
        <Stack gap="sm">
          {tasks.length ? (
            <Row wrap gap="xs">
              {tasks.map((id) => (
                <Button key={id} variant="outline" size="sm" onPress={() => openTask(id)}>
                  {id}
                </Button>
              ))}
            </Row>
          ) : null}
          <Text>{record.result.body || 'No text in this record.'}</Text>
        </Stack>
      ) : list ? (
        list.result.rows.length ? (
          <List label="Project results">
            {list.result.rows.map((row) => (
              <ListItem
                key={row.id}
                title={row.title}
                description={row.description}
                disabled={busy}
                onPress={() => void load(0, row)}
              />
            ))}
          </List>
        ) : (
          <Text muted>No project matches on this page.</Text>
        )
      ) : null}
      {page && (page.index > 0 || page.result.more) ? (
        <Row gap="sm">
          <Button
            size="sm"
            variant="outline"
            disabled={busy || !page.index}
            onPress={() => void load(page.index - 1, record?.row)}
          >
            Previous
          </Button>
          <Text muted>{`Page ${page.index + 1}`}</Text>
          <Button
            size="sm"
            variant="outline"
            disabled={busy || !page.result.more}
            onPress={() => void load(page.index + 1, record?.row)}
          >
            Next
          </Button>
        </Row>
      ) : null}
    </Stack>
  );
}
