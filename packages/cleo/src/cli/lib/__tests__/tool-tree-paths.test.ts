import { describe, expect, it } from 'vitest';
import { buildToolTree, ToolTreeFilterError } from '../tool-tree.js';

describe('exact command discovery', () => {
  it.each([
    'names',
    'index',
    'full',
  ] as const)('restricts the CLI slice and discloses operation scope in %s', async (detail) => {
    const tree = await buildToolTree({ command: '  memory   diary read  ', detail });
    const parent = await buildToolTree({ command: 'memory', detail });
    expect(tree.cli).toEqual(parent.cli.filter((node) => node.path === 'memory diary read'));
    expect(tree.summary.cliCommands).toBe(1);
    expect(tree.operations).toEqual([]);
    expect(tree.next.join(' ')).toContain('cleo ops --tree --command memory');
    expect(tree.gaps).toEqual(parent.gaps);
  });

  it('preserves child usage and branches without projecting sibling dispatches', async () => {
    const family = await buildToolTree({ command: 'memory diary' });
    expect(family.cli.map((node) => node.path)).toEqual([
      'memory diary',
      'memory diary read',
      'memory diary write',
    ]);
    const leaf = await buildToolTree({ command: 'review verdict' });
    expect(leaf.cli[0]?.usage).toContain('cleo review verdict <pr> --task');
    expect(leaf.cli[0]?.args?.some((a) => a.name === 'task' && a.required)).toBe(true);
    expect(leaf.cli[0]?.ops).toBeUndefined();
  });

  it('refuses missing paths, inherited keys, empty commands and incompatible filters', async () => {
    for (const command of [
      'memory toString',
      'review verdict extra',
      'memory __proto__',
      '  ',
      '',
    ]) {
      await expect(buildToolTree({ command })).rejects.toBeInstanceOf(ToolTreeFilterError);
    }
    await expect(buildToolTree({ command: '  ' })).rejects.toMatchObject({
      message: 'Supply a command or omit --command.',
      suggestion: undefined,
    });
    await expect(buildToolTree({ command: 'review verdct' })).rejects.toThrow('review verdict');
    for (const filters of [{ mcpOnly: true }, { domain: 'memory' }]) {
      await expect(buildToolTree({ command: 'memory find', ...filters })).rejects.toMatchObject({
        field: 'command',
        suggestion: 'memory',
      });
    }
  });
});
