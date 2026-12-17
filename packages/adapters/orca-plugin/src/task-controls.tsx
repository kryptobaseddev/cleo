import { atom, Button, Callout, Input, plugin, Row, read, Stack, set, Text } from 'orca';
import type { WorkspaceSelection } from './protocol.ts';

type Controls = {
  selection: WorkspaceSelection;
  taskId: string;
  disabled: boolean;
  perform: (request: () => Promise<{ message: string }>) => Promise<void>;
};

type Draft = { target: string; text: string; pending?: 'block' | 'complete' };
const draft = atom<Draft>({ target: '', text: '' });

/** Task edits stay scoped to the displayed workspace and task until the final click. */
export function TaskControls({ selection, taskId, disabled, perform }: Controls) {
  const target = JSON.stringify([selection.id, selection.hostId, selection.path, taskId]);
  const current = read(draft);
  const { text, pending } = current.target === target ? current : { text: '', pending: undefined };
  const busy = disabled || !!pending;
  function submit(action: 'start' | 'note' | 'block' | 'complete') {
    if (disabled || ((action === 'block' || action === 'complete') && pending !== action)) return;
    set(draft, { target, text });
    void perform(() =>
      plugin.request(
        'cleo.action',
        {
          selection,
          taskId,
          action,
          ...(action === 'note' || action === 'block' ? { text } : {}),
          ...(action === pending ? { confirmed: true } : {}),
        },
        { timeoutMs: 60000 },
      ),
    );
  }
  return (
    <Stack gap="xs">
      <Row gap="xs">
        <Button size="sm" disabled={busy} onPress={() => submit('start')}>
          Start
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onPress={() => set(draft, { target, text, pending: 'complete' })}
        >
          Complete
        </Button>
      </Row>
      <Input
        label="Note or block reason"
        placeholder="Plain text, one line"
        maxLength={2000}
        disabled={busy}
        value={text}
        onChange={(value) => set(draft, { target, text: value })}
      />
      <Row gap="xs">
        <Button
          size="sm"
          variant="outline"
          disabled={busy || !text.trim()}
          onPress={() => submit('note')}
        >
          Add note
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={busy || !text.trim()}
          onPress={() => set(draft, { target, text, pending: 'block' })}
        >
          Block
        </Button>
      </Row>
      {pending ? (
        <Callout
          tone="warning"
          title={pending === 'complete' ? `Complete ${taskId}?` : `Block ${taskId}?`}
        >
          <Text>
            {pending === 'complete'
              ? 'CLEO checks evidence and skips merging. It may remove a worktree after verifying cleanup is safe.'
              : text}
          </Text>
          <Row gap="xs">
            <Button size="sm" disabled={disabled} onPress={() => submit(pending)}>
              {pending === 'complete' ? 'Confirm completion' : 'Confirm block'}
            </Button>
            <Button size="sm" variant="ghost" onPress={() => set(draft, { target, text })}>
              Cancel
            </Button>
          </Row>
        </Callout>
      ) : null}
    </Stack>
  );
}
