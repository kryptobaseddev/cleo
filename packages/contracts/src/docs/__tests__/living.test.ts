/**
 * Round-trip and unknown-key tests for the living-docs contracts (T15018).
 *
 * @task T15018
 */

import { describe, expect, it } from 'vitest';
import {
  DOC_ANCHOR_KINDS,
  DOC_EVENT_TYPES,
  DOC_OP_KINDS,
  type DocAnchor,
  type DocEvent,
  type DocOp,
  type DocWidgetSpec,
  docAnchorSchema,
  docBlockSchema,
  docCommentSchema,
  docDeltaSchema,
  docEventSchema,
  docGuardSchema,
  docOpBatchSchema,
  docOpSchema,
  docShareGrantSchema,
  docSuggestionSchema,
  docWidgetSpecSchema,
} from '../living.js';

const AT = '2026-12-17T06:00:00.000Z';

const OPS: Record<(typeof DOC_OP_KINDS)[number], DocOp> = {
  insert: {
    op: 'insert',
    at: { after: { blockId: '01a28291.4' } },
    markdown: 'New para.',
    ifHash: '0a1b2c3d',
  },
  replace: { op: 'replace', target: { find: 'old words', occurrence: 1 }, markdown: 'new words' },
  delete: { op: 'delete', target: { blockId: '01a28291.5' }, through: '01a28291.7' },
  move: { op: 'move', target: { blockId: '01a28291.9' }, to: { endOfSection: '01a28291.1' } },
  set: { op: 'set', target: { blockId: '01a28291.2' }, attrs: { headingLevel: 3 } },
  resolvePending: { op: 'resolvePending', target: { blockId: '01a28291.3' }, markdown: '## Goals' },
};

const ANCHORS: Record<(typeof DOC_ANCHOR_KINDS)[number], DocAnchor> = {
  text: { text: { blockId: '01a28291.4', quote: 'stable ids', blockHash: 'deadbeef' } },
  block: { block: { blockId: '01a28291.4' } },
  doc: { doc: {} },
  widgetPart: { widgetPart: { blockId: '01a28291.8', partId: 'box-api', label: 'API' } },
  imageRegion: {
    imageRegion: { blockId: '01a28291.6', box: { x: 0, y: 4, width: 20, height: 10 } },
  },
  htmlPart: { htmlPart: { blockId: '01a28291.7', selector: '#total', textFingerprint: 'f00d' } },
};

describe('DocOp', () => {
  for (const kind of DOC_OP_KINDS) {
    it(`round-trips ${kind}`, () => {
      expect(docOpSchema.parse(OPS[kind])).toEqual(OPS[kind]);
    });

    it(`refuses an unknown key on ${kind}`, () => {
      const result = docOpSchema.safeParse({ ...OPS[kind], extra: 1 });
      expect(result.success).toBe(false);
      expect(JSON.stringify(result.error?.issues)).toContain('extra');
    });
  }

  it('refuses an unknown key inside a target', () => {
    expect(
      docOpSchema.safeParse({ op: 'delete', target: { blockId: '01a28291.5', find: 'x' } }).success,
    ).toBe(false);
  });

  it('refuses an unknown op kind and a malformed hash guard', () => {
    expect(docOpSchema.safeParse({ op: 'rename', target: { blockId: '01a28291.5' } }).success).toBe(
      false,
    );
    expect(docGuardSchema.safeParse({ ifRev: 3, ifHash: 'XYZ' }).success).toBe(false);
  });

  it('round-trips a batch with a rev guard', () => {
    const batch = { ops: Object.values(OPS), ifRev: 12, suggest: false, answering: 'thr-1' };
    expect(docOpBatchSchema.parse(batch)).toEqual(batch);
    expect(docOpBatchSchema.safeParse({ ops: [] }).success).toBe(false);
  });
});

describe('resolvePending targets and block ids', () => {
  it('accepts a block id or a quote', () => {
    const byId = {
      op: 'resolvePending',
      target: { blockId: '01a28291.3' },
      markdown: 'x',
    } as const;
    const byQuote = {
      op: 'resolvePending',
      target: { find: 'Goals: quarterly outcomes', occurrence: 0 },
      markdown: 'x',
    } as const;
    expect(docOpSchema.parse(byId)).toEqual(byId);
    expect(docOpSchema.parse(byQuote)).toEqual(byQuote);
  });

  it('takes exactly the 8-character uid prefix and a counter without leading zeros', () => {
    const block = {
      hash: '0a1b2c3d',
      type: 'paragraph',
      parentId: null,
      span: { startLine: 1, endLine: 1 },
    } as const;
    expect(docBlockSchema.safeParse({ ...block, id: '01a28291.0' }).success).toBe(true);
    for (const id of [
      'a.1',
      '01a2829.1',
      '01a282911.1',
      '01A28291.1',
      '01a28291.01',
      '01a28291.',
    ]) {
      expect(docBlockSchema.safeParse({ ...block, id }).success).toBe(false);
    }
  });
});

describe('DocAnchor', () => {
  for (const kind of DOC_ANCHOR_KINDS) {
    it(`round-trips ${kind}`, () => {
      expect(docAnchorSchema.parse(ANCHORS[kind])).toEqual(ANCHORS[kind]);
    });

    it(`refuses an unknown key on ${kind}`, () => {
      const inner = Object.values(ANCHORS[kind])[0];
      expect(docAnchorSchema.safeParse({ [kind]: { ...inner, extra: 1 } }).success).toBe(false);
    });
  }

  it('refuses an unknown surface, no surface and two surfaces', () => {
    expect(docAnchorSchema.safeParse({ cell: { blockId: '01a28291.4' } }).success).toBe(false);
    expect(docAnchorSchema.safeParse({}).success).toBe(false);
    expect(docAnchorSchema.safeParse({ ...ANCHORS.block, ...ANCHORS.doc }).success).toBe(false);
  });
});

describe('chart provenance', () => {
  const marks = [{ type: 'line', x: 'day', y: 'runs' }] as const;
  const producedBy = { tool: 'cleo ci runs', callId: 'call-9', producedAt: AT };

  it('requires the producing tool call for a blob source', () => {
    const chart = { kind: 'chart', marks, data: { blobId: 'sha-1', producedBy } } as const;
    expect(docWidgetSpecSchema.parse(chart)).toEqual(chart);
    expect(
      docWidgetSpecSchema.safeParse({ kind: 'chart', marks, data: { blobId: 'sha-1' } }).success,
    ).toBe(false);
  });

  it('accepts inline rows with or without a producing tool call', () => {
    const rows = [{ day: 'mon', runs: 3 }];
    for (const data of [{ rows }, { rows, producedBy }]) {
      expect(docWidgetSpecSchema.safeParse({ kind: 'chart', marks, data }).success).toBe(true);
    }
  });
});

describe('widgets, suggestions, shares and events', () => {
  it('round-trips each widget spec and refuses unknown chart keys', () => {
    const widgets: DocWidgetSpec[] = [
      {
        kind: 'chart',
        marks: [{ type: 'bar', x: 'status', y: 'count' }],
        data: { query: { name: 'tasks', params: { parent: 'T15008' } } },
      },
      { kind: 'diagram', spec: { boxes: [{ id: 'api' }] } },
      { kind: 'html', html: '<p>hi</p>' },
      {
        kind: 'question',
        prompt: 'Renderer?',
        mode: 'pickOne',
        choices: ['js', 'pandoc'],
        recommended: 'js',
      },
    ];
    for (const w of widgets) expect(docWidgetSpecSchema.parse(w)).toEqual(w);
    for (const spec of [null, [], 'boxes', 3]) {
      expect(docWidgetSpecSchema.safeParse({ kind: 'diagram', spec }).success).toBe(false);
    }
    expect(docWidgetSpecSchema.safeParse({ ...widgets[0], theme: 'dark' }).success).toBe(false);
  });

  it('round-trips a suggestion and caps its ops', () => {
    const s = {
      id: 's1',
      docUid: 'u1',
      baseRev: 4,
      ops: [OPS.replace],
      author: 'agent-a',
      status: 'open',
      decidedBy: null,
    } as const;
    expect(docSuggestionSchema.parse(s)).toEqual(s);
  });

  it('caps a suggest batch at 64 suggested edits, not an applied batch', () => {
    const ops = Array(65).fill(OPS.replace);
    expect(docOpBatchSchema.safeParse({ ops, suggest: true }).success).toBe(false);
    expect(docOpBatchSchema.safeParse({ ops: ops.slice(0, 64), suggest: true }).success).toBe(true);
    expect(docOpBatchSchema.safeParse({ ops }).success).toBe(true);
  });

  it('measures comment bodies in UTF-8 bytes', () => {
    const comment = {
      id: 'c1',
      threadId: 't1',
      inReplyTo: null,
      author: 'p1',
      authorKind: 'person',
      createdAt: AT,
      editedAt: null,
    } as const;
    expect(docCommentSchema.safeParse({ ...comment, body: 'a'.repeat(4096) }).success).toBe(true);
    // 1366 three-byte characters: 1366 code units but 4098 bytes.
    expect(docCommentSchema.safeParse({ ...comment, body: '€'.repeat(1366) }).success).toBe(false);
    expect(docCommentSchema.safeParse({ ...comment, body: '😀'.repeat(1025) }).success).toBe(false);
  });

  it('keeps link grants viewer only', () => {
    const g = {
      docUid: 'u1',
      granteeKind: 'link',
      grantee: 'tok',
      role: 'viewer',
      grantedBy: 'owner',
      grantedAt: AT,
      revokedAt: null,
    } as const;
    expect(docShareGrantSchema.parse(g)).toEqual(g);
    expect(docShareGrantSchema.safeParse({ ...g, role: 'editor' }).success).toBe(false);
  });

  it('round-trips every event type', () => {
    const block = {
      id: '01a28291.4',
      hash: '0a1b2c3d',
      type: 'paragraph',
      parentId: null,
      span: { startLine: 3, endLine: 4 },
      text: 'Hi.',
    } as const;
    const thread = {
      id: 't1',
      docUid: 'u1',
      anchor: ANCHORS.text,
      anchored: true,
      status: 'open',
      to: 'any-agent',
      suggestionId: null,
      createdRev: 2,
      answeredRev: null,
    } as const;
    const events: Record<(typeof DOC_EVENT_TYPES)[number], DocEvent> = {
      snapshot: { type: 'snapshot', docUid: 'u1', rev: 2, blocks: [block], threads: [thread] },
      rev: {
        type: 'rev',
        docUid: 'u1',
        rev: 3,
        delta: {
          fromRev: 2,
          toRev: 3,
          changed: [block],
          gone: ['01a28291.5'],
          moved: [],
          gaps: [{ after: null, count: 4 }],
          threads: [],
          comments: [],
        },
      },
      thread: { type: 'thread', docUid: 'u1', rev: 3, action: 'addressed', thread },
      suggestion: {
        type: 'suggestion',
        docUid: 'u1',
        rev: 3,
        action: 'add',
        suggestion: {
          id: 's1',
          docUid: 'u1',
          baseRev: 3,
          ops: [OPS.delete],
          author: 'a',
          status: 'open',
          decidedBy: null,
        },
      },
      'pending.ended': { type: 'pending.ended', docUid: 'u1', rev: 4, blockId: '01a28291.3' },
      presence: { type: 'presence', docUid: 'u1', actor: 'p1', actorKind: 'person', state: 'join' },
    };
    for (const type of DOC_EVENT_TYPES) {
      expect(docEventSchema.parse(events[type])).toEqual(events[type]);
      expect(docEventSchema.safeParse({ ...events[type], extra: true }).success).toBe(false);
    }
    expect(docBlockSchema.safeParse({ ...block, id: 'not an id' }).success).toBe(false);
  });

  it('requires text on every changed block of a delta', () => {
    const changed = {
      id: '01a28291.4',
      hash: '0a1b2c3d',
      type: 'paragraph',
      parentId: null,
      span: { startLine: 3, endLine: 4 },
    } as const;
    const delta = {
      fromRev: 2,
      toRev: 3,
      gone: [],
      moved: [],
      gaps: [],
      threads: [],
      comments: [],
    };
    expect(
      docDeltaSchema.safeParse({ ...delta, changed: [{ ...changed, text: 'Hi.' }] }).success,
    ).toBe(true);
    expect(docDeltaSchema.safeParse({ ...delta, changed: [changed] }).success).toBe(false);
    expect(
      docDeltaSchema.safeParse({ ...delta, changed: [{ ...changed, text: 'Hi.', extra: 1 }] })
        .success,
    ).toBe(false);
  });
});
