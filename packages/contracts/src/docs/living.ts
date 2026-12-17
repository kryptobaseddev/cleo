/**
 * Living-docs contracts: the wire shapes of the block-level doc engine.
 *
 * A living doc is one SSoT doc whose markdown body is edited by block, not
 * replaced whole (D11272). This module declares the shapes every surface
 * (CLI, daemon gateway, Studio, Nexus share) exchanges with the core engine:
 * blocks and their hashes, revisions and deltas, guarded edit ops, comment
 * threads and their anchors, suggestions, widget specs, share grants and the
 * doc event stream.
 *
 * Types and zod schemas only (gate 10): every object schema is strict, so an
 * unknown key is refused by name instead of being silently dropped. The logic
 * that resolves targets, applies ops and re-anchors threads lives in
 * `packages/core/src/docs/`.
 *
 * Anchor shapes adapt Plannotator's Annotation record (packages/ui/types.ts,
 * Apache-2.0, commit 90876bca8c764fd999c60094d19b6bd7f6b1f930): one optional
 * field per surface, exactly one set, so a stored anchor keeps parsing when a
 * new surface is added.
 *
 * @task T15018
 * @epic T15008
 * @see living-docs-engine (spec, T15017)
 */

import { z } from 'zod';

// ─── Limits ───────────────────────────────────────────────────────────────────

/** Most comment threads one doc may hold (Claude Docs parity). @task T15018 */
export const DOC_THREADS_MAX = 1000;

/** Most comments one thread may hold (Claude Docs parity). @task T15018 */
export const DOC_COMMENTS_PER_THREAD_MAX = 100;

/** Longest comment body, in UTF-8 bytes (Claude Docs parity). @task T15018 */
export const DOC_COMMENT_BODY_MAX_BYTES = 4096;

/**
 * Most suggested edits one `suggest: true` batch may carry (Claude Docs
 * parity). Each op of such a batch is one suggested edit. @task T15018
 */
export const DOC_SUGGESTIONS_PER_BATCH_MAX = 64;

/** Most marks and most annotations one chart widget may declare. @task T15018 */
export const DOC_CHART_ITEMS_MAX = 8;

// ─── Identity primitives ──────────────────────────────────────────────────────

/**
 * Block id: `<docShort>.<n>`, where `docShort` is exactly the first 8
 * characters of the doc uid (lowercase hex) and `n` a per-doc counter that
 * only rises, written without leading zeros. Never reused, even after a delete.
 *
 * @task T15018
 */
export const docBlockIdSchema = z.string().regex(/^[0-9a-f]{8}\.(?:0|[1-9][0-9]*)$/);

/**
 * Block hash: the first 8 hex characters of sha256 over the block's
 * normalized markdown. Guards compare it.
 *
 * @task T15018
 */
export const docBlockHashSchema = z.string().regex(/^[0-9a-f]{8}$/);

/**
 * Revision: the DAG ordinal of a version of the doc uid. Every accepted
 * write adds one.
 *
 * @task T15018
 */
export const docRevSchema = z.number().int().nonnegative();

/** ISO-8601 UTC instant. */
const instantSchema = z.iso.datetime();

/** Non-empty identifier (doc uid, thread id, comment id, author id …). */
const idSchema = z.string().min(1);

// ─── Blocks ───────────────────────────────────────────────────────────────────

/** Every block type the parser emits. @task T15018 */
export const DOC_BLOCK_TYPES = [
  'heading',
  'paragraph',
  'listItem',
  'quote',
  'table',
  'code',
  'thematicBreak',
  'image',
  'footnoteDefinition',
  'question',
  'pending',
  'details',
  'widget',
] as const;

/** Zod schema for {@link DocBlockType}. @task T15018 */
export const docBlockTypeSchema = z.enum(DOC_BLOCK_TYPES);

/** One top-level markdown construct's kind. @task T15018 */
export type DocBlockType = z.infer<typeof docBlockTypeSchema>;

/** Zod schema for {@link DocSpan}. @task T15018 */
export const docSpanSchema = z.strictObject({
  /** First source line of the block, 1-based. */
  startLine: z.number().int().positive(),
  /** Last source line of the block, 1-based and inclusive. */
  endLine: z.number().int().positive(),
});

/** A block's source span in the stored markdown body. @task T15018 */
export type DocSpan = z.infer<typeof docSpanSchema>;

/** Zod schema for {@link DocBlock}. @task T15018 */
export const docBlockSchema = z.strictObject({
  /** Stable block id. */
  id: docBlockIdSchema,
  /** Hash of the block's normalized markdown. */
  hash: docBlockHashSchema,
  /** Block kind. */
  type: docBlockTypeSchema,
  /** Parent block id (a nested list item's item), or null for a top-level block. */
  parentId: docBlockIdSchema.nullable(),
  /** Source span in the body at this block's rev. */
  span: docSpanSchema,
  /** Normalized markdown, present when a read asks for text. */
  text: z.string().optional(),
  /** Rev the block last changed in, present when a read asks for attribution. */
  changedRev: docRevSchema.optional(),
});

/** One block of a living doc, as the block index records it. @task T15018 */
export type DocBlock = z.infer<typeof docBlockSchema>;

// ─── Revisions ────────────────────────────────────────────────────────────────

/** Zod schema for {@link DocRev}. @task T15018 */
export const docRevRecordSchema = z.strictObject({
  /** The doc uid. */
  docUid: idSchema,
  /** The rev (DAG ordinal). */
  rev: docRevSchema,
  /** The version uid this rev names. */
  versionUid: idSchema,
  /** Who wrote it (session, agent or person id), or null when unknown. */
  author: idSchema.nullable(),
  /** When the version was written. */
  createdAt: instantSchema,
});

/** One revision of a living doc. @task T15018 */
export type DocRev = z.infer<typeof docRevRecordSchema>;

// ─── Targets and guards ───────────────────────────────────────────────────────

/** Zod schema for a target naming a block by id. @task T15018 */
export const docBlockTargetSchema = z.strictObject({
  /** The target block id. */
  blockId: docBlockIdSchema,
});

/** Zod schema for a target naming an exact quote inside one block. @task T15018 */
export const docFindTargetSchema = z.strictObject({
  /** Exact text that must resolve to one span in one block. */
  find: z.string().min(1),
  /** 0-based match index when the quote occurs more than once. */
  occurrence: z.number().int().nonnegative().optional(),
});

/** Zod schema for {@link DocTarget}. @task T15018 */
export const docTargetSchema = z.union([docBlockTargetSchema, docFindTargetSchema]);

/** What an op acts on: a block id, or a quote inside one block. @task T15018 */
export type DocTarget = z.infer<typeof docTargetSchema>;

/** Zod schema for {@link DocGuard}. @task T15018 */
export const docGuardSchema = z.strictObject({
  /** The head rev the writer read; checked on the batch. */
  ifRev: docRevSchema.optional(),
  /** The target block hash the writer read; checked per op. */
  ifHash: docBlockHashSchema.optional(),
});

/**
 * Optimistic-concurrency guard. A moved head with unchanged target hashes
 * still applies; a moved target hash refuses with `E_DOC_GUARD_MISMATCH`.
 *
 * @task T15018
 */
export type DocGuard = z.infer<typeof docGuardSchema>;

/** Zod schema for {@link DocPlacement}. @task T15018 */
export const docPlacementSchema = z.union([
  z.strictObject({ before: docTargetSchema }),
  z.strictObject({ after: docTargetSchema }),
  z.strictObject({ endOfSection: docBlockIdSchema }),
]);

/**
 * Where inserted or moved blocks go: before or after a target, or at the end
 * of the section a heading block opens.
 *
 * @task T15018
 */
export type DocPlacement = z.infer<typeof docPlacementSchema>;

// ─── Ops ──────────────────────────────────────────────────────────────────────

/** Every op kind. @task T15018 */
export const DOC_OP_KINDS = [
  'insert',
  'replace',
  'delete',
  'move',
  'set',
  'resolvePending',
] as const;

/** Zod schema for {@link DocInsertOp}. @task T15018 */
export const docInsertOpSchema = z.strictObject({
  op: z.literal('insert'),
  /** Where the new blocks go. */
  at: docPlacementSchema,
  /** Markdown to insert; may hold several blocks. */
  markdown: z.string().min(1),
  /** Hash guard on the placement's anchor block. */
  ifHash: docBlockHashSchema.optional(),
});

/** Insert markdown; the engine returns the new block ids. @task T15018 */
export type DocInsertOp = z.infer<typeof docInsertOpSchema>;

/** Zod schema for {@link DocReplaceOp}. @task T15018 */
export const docReplaceOpSchema = z.strictObject({
  op: z.literal('replace'),
  /** A block id replaces the block; a quote replaces only that span. */
  target: docTargetSchema,
  /** Replacement markdown. Block id and comment anchors are kept. */
  markdown: z.string(),
  /** Hash guard on the target block. */
  ifHash: docBlockHashSchema.optional(),
});

/** Replace a block or a quoted span inside it. @task T15018 */
export type DocReplaceOp = z.infer<typeof docReplaceOpSchema>;

/** Zod schema for {@link DocDeleteOp}. @task T15018 */
export const docDeleteOpSchema = z.strictObject({
  op: z.literal('delete'),
  /** The block or quoted span to delete. */
  target: docTargetSchema,
  /** Last block of a range that starts at `target` (block targets only). */
  through: docBlockIdSchema.optional(),
  /** Hash guard on the target block. */
  ifHash: docBlockHashSchema.optional(),
});

/** Delete a block, a range of blocks or a quoted span. @task T15018 */
export type DocDeleteOp = z.infer<typeof docDeleteOpSchema>;

/** Zod schema for {@link DocMoveOp}. @task T15018 */
export const docMoveOpSchema = z.strictObject({
  op: z.literal('move'),
  /** The block to move, with its children. */
  target: docTargetSchema,
  /** Its new place. */
  to: docPlacementSchema,
  /** Hash guard on the moved block. */
  ifHash: docBlockHashSchema.optional(),
});

/** Move a block and its children. @task T15018 */
export type DocMoveOp = z.infer<typeof docMoveOpSchema>;

/** Zod schema for {@link DocBlockAttrs}. @task T15018 */
export const docBlockAttrsSchema = z.strictObject({
  /** Heading level, 1 to 6. */
  headingLevel: z.number().int().min(1).max(6).optional(),
  /** List kind of a list item. */
  listKind: z.enum(['bullet', 'ordered', 'task']).optional(),
  /** Checkbox state of a task list item. */
  checked: z.boolean().optional(),
  /** Widget config, validated against the widget's own spec by the engine. */
  widget: z.lazy(() => docWidgetSpecSchema).optional(),
});

/** Block attributes that are not text. @task T15018 */
export type DocBlockAttrs = z.infer<typeof docBlockAttrsSchema>;

/** Zod schema for {@link DocSetOp}. @task T15018 */
export const docSetOpSchema = z.strictObject({
  op: z.literal('set'),
  /** The block whose attributes change. */
  target: docTargetSchema,
  /** The attributes to set. */
  attrs: docBlockAttrsSchema,
  /** Hash guard on the target block. */
  ifHash: docBlockHashSchema.optional(),
});

/** Set non-text block attributes. @task T15018 */
export type DocSetOp = z.infer<typeof docSetOpSchema>;

/** Zod schema for {@link DocResolvePendingOp}. @task T15018 */
export const docResolvePendingOpSchema = z.strictObject({
  op: z.literal('resolvePending'),
  /** The pending block, by id or by a quote inside it. */
  target: docTargetSchema,
  /** The real content that replaces it. */
  markdown: z.string().min(1),
  /** Hash guard on the pending block. */
  ifHash: docBlockHashSchema.optional(),
});

/** Replace a pending block with content; emits `pending.ended`. @task T15018 */
export type DocResolvePendingOp = z.infer<typeof docResolvePendingOpSchema>;

/** Zod schema for {@link DocOp}. @task T15018 */
export const docOpSchema = z.discriminatedUnion('op', [
  docInsertOpSchema,
  docReplaceOpSchema,
  docDeleteOpSchema,
  docMoveOpSchema,
  docSetOpSchema,
  docResolvePendingOpSchema,
]);

/** One guarded block edit. @task T15018 */
export type DocOp = z.infer<typeof docOpSchema>;

/** Zod schema for {@link DocOpBatch}. @task T15018 */
export const docOpBatchSchema = z
  .strictObject({
    /** Ops applied atomically: all or none. */
    ops: z.array(docOpSchema).min(1),
    /** Head rev the writer read. */
    ifRev: docRevSchema.optional(),
    /** Store as suggestions instead of applying (at most 64 ops). */
    suggest: z.boolean().optional(),
    /** Thread this edit answers; the thread records the edit's rev. */
    answering: idSchema.optional(),
  })
  .refine((batch) => batch.suggest !== true || batch.ops.length <= DOC_SUGGESTIONS_PER_BATCH_MAX, {
    message: `a suggest batch carries at most ${DOC_SUGGESTIONS_PER_BATCH_MAX} suggested edits`,
  });

/** One `docs.ops` write: a batch of ops, one rev. @task T15018 */
export type DocOpBatch = z.infer<typeof docOpBatchSchema>;

// ─── Anchors ──────────────────────────────────────────────────────────────────

/** The six anchor surfaces. @task T15018 */
export const DOC_ANCHOR_KINDS = [
  'text',
  'block',
  'doc',
  'widgetPart',
  'imageRegion',
  'htmlPart',
] as const;

/** Zod schema for {@link DocTextAnchor}. @task T15018 */
export const docTextAnchorSchema = z.strictObject({
  /** Block holding the quote. */
  blockId: docBlockIdSchema,
  /** The anchored quote. */
  quote: z.string().min(1),
  /** 0-based match index of the quote in the block. */
  occurrence: z.number().int().nonnegative().optional(),
  /** Block hash when the anchor was made. */
  blockHash: docBlockHashSchema,
});

/** A quote inside one block. @task T15018 */
export type DocTextAnchor = z.infer<typeof docTextAnchorSchema>;

/** Zod schema for {@link DocBlockAnchor}. @task T15018 */
export const docBlockAnchorSchema = z.strictObject({
  /** The whole block the note is on. */
  blockId: docBlockIdSchema,
});

/** A whole-block note. @task T15018 */
export type DocBlockAnchor = z.infer<typeof docBlockAnchorSchema>;

/** Zod schema for {@link DocWholeAnchor}. @task T15018 */
export const docWholeAnchorSchema = z.strictObject({});

/** A whole-doc note; carries no fields. @task T15018 */
export type DocWholeAnchor = z.infer<typeof docWholeAnchorSchema>;

/** Zod schema for {@link DocWidgetPartAnchor}. @task T15018 */
export const docWidgetPartAnchorSchema = z.strictObject({
  /** The widget block. */
  blockId: docBlockIdSchema,
  /** Addressable part id inside the widget (a diagram box, edge or group). */
  partId: z.string().min(1),
  /** The part's label when anchored, checked on re-anchoring. */
  label: z.string().optional(),
});

/** A part of a widget (adapted from Plannotator diagram-anchor.ts). @task T15018 */
export type DocWidgetPartAnchor = z.infer<typeof docWidgetPartAnchorSchema>;

/** Zod schema for {@link DocImageBox}. @task T15018 */
export const docImageBoxSchema = z.strictObject({
  x: z.number().nonnegative(),
  y: z.number().nonnegative(),
  width: z.number().positive(),
  height: z.number().positive(),
});

/** A box in an image's own pixel space. @task T15018 */
export type DocImageBox = z.infer<typeof docImageBoxSchema>;

/** Zod schema for {@link DocImageRegionAnchor}. @task T15018 */
export const docImageRegionAnchorSchema = z.strictObject({
  /** The image block. */
  blockId: docBlockIdSchema,
  /** Region in the image's own pixels. */
  box: docImageBoxSchema,
});

/** A region of an image (adapted from Plannotator image-region.ts). @task T15018 */
export type DocImageRegionAnchor = z.infer<typeof docImageRegionAnchorSchema>;

/** Zod schema for {@link DocHtmlPartAnchor}. @task T15018 */
export const docHtmlPartAnchorSchema = z.strictObject({
  /** The HTML artifact block. */
  blockId: docBlockIdSchema,
  /** A selector verified against the artifact when anchored. */
  selector: z.string().min(1),
  /** Fingerprint of the selected element's text. */
  textFingerprint: z.string().min(1),
});

/** An element of an HTML artifact (adapted from Plannotator html-anchor.ts). @task T15018 */
export type DocHtmlPartAnchor = z.infer<typeof docHtmlPartAnchorSchema>;

/** Zod schema for {@link DocAnchor}: exactly one surface field set. @task T15018 */
export const docAnchorSchema = z
  .strictObject({
    text: docTextAnchorSchema.optional(),
    block: docBlockAnchorSchema.optional(),
    doc: docWholeAnchorSchema.optional(),
    widgetPart: docWidgetPartAnchorSchema.optional(),
    imageRegion: docImageRegionAnchorSchema.optional(),
    htmlPart: docHtmlPartAnchorSchema.optional(),
  })
  .refine((anchor) => Object.values(anchor).filter((v) => v !== undefined).length === 1, {
    message: 'an anchor sets exactly one of: text, block, doc, widgetPart, imageRegion, htmlPart',
  });

/**
 * Where a thread is pinned: one optional field per surface, exactly one set.
 *
 * @task T15018
 */
export type DocAnchor = z.infer<typeof docAnchorSchema>;

// ─── Threads and comments ─────────────────────────────────────────────────────

/** Zod schema for {@link DocThread}. @task T15018 */
export const docThreadSchema = z.strictObject({
  id: idSchema,
  docUid: idSchema,
  /** Where the thread is pinned. */
  anchor: docAnchorSchema,
  /** False when the anchor no longer resolves at the head; never dropped. */
  anchored: z.boolean(),
  status: z.enum(['open', 'resolved']),
  /** Agent id or `any-agent` the thread is addressed to, or null. */
  to: idSchema.nullable(),
  /** Suggestion this is the talk thread of, or null. */
  suggestionId: idSchema.nullable(),
  /** Rev the thread was opened at. */
  createdRev: docRevSchema,
  /** Rev of the edit that answered it, or null. */
  answeredRev: docRevSchema.nullable(),
});

/** An anchored comment thread. @task T15018 */
export type DocThread = z.infer<typeof docThreadSchema>;

/** Zod schema for {@link DocComment}. @task T15018 */
export const docCommentSchema = z.strictObject({
  id: idSchema,
  threadId: idSchema,
  /** Parent comment in the same thread, or null for a root. */
  inReplyTo: idSchema.nullable(),
  author: idSchema,
  authorKind: z.enum(['person', 'agent']),
  /** Comment text, at most {@link DOC_COMMENT_BODY_MAX_BYTES} UTF-8 bytes. */
  body: z
    .string()
    .min(1)
    .refine(
      (body) => {
        let bytes = 0;
        for (const ch of body) {
          const cp = ch.codePointAt(0) ?? 0;
          bytes += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
        }
        return bytes <= DOC_COMMENT_BODY_MAX_BYTES;
      },
      { message: `a comment body is at most ${DOC_COMMENT_BODY_MAX_BYTES} UTF-8 bytes` },
    ),
  createdAt: instantSchema,
  editedAt: instantSchema.nullable(),
});

/** One comment in a thread. @task T15018 */
export type DocComment = z.infer<typeof docCommentSchema>;

// ─── Suggestions ──────────────────────────────────────────────────────────────

/** Zod schema for {@link DocSuggestion}. @task T15018 */
export const docSuggestionSchema = z.strictObject({
  id: idSchema,
  docUid: idSchema,
  /** Rev the ops were written against; accept guards on it. */
  baseRev: docRevSchema,
  ops: z.array(docOpSchema).min(1),
  author: idSchema,
  /** `stale` when a target changed since `baseRev` and accept refused. */
  status: z.enum(['open', 'accepted', 'rejected', 'stale']),
  /** Who accepted or rejected it, or null while open. */
  decidedBy: idSchema.nullable(),
});

/** A stored, unapplied op batch. @task T15018 */
export type DocSuggestion = z.infer<typeof docSuggestionSchema>;

// ─── Widgets ──────────────────────────────────────────────────────────────────

/** Zod schema for {@link DocChartMark}. @task T15018 */
export const docChartMarkSchema = z.strictObject({
  type: z.enum(['bar', 'line', 'area', 'point']),
  /** Field on the x axis. */
  x: z.string().min(1),
  /** Field on the y axis. */
  y: z.string().min(1),
  /** Field that splits the mark into series. */
  series: z.string().optional(),
});

/** One chart mark. @task T15018 */
export type DocChartMark = z.infer<typeof docChartMarkSchema>;

/** Zod schema for {@link DocToolCallProvenance}. @task T15018 */
export const docToolCallProvenanceSchema = z.strictObject({
  /** The tool or command that produced the data. */
  tool: idSchema,
  /** The tool call's id, when the caller has one. */
  callId: idSchema.optional(),
  /** When the data was produced. */
  producedAt: instantSchema,
});

/** The tool call that produced a chart's stored data. @task T15018 */
export type DocToolCallProvenance = z.infer<typeof docToolCallProvenanceSchema>;

/** Zod schema for {@link DocChartSource}. @task T15018 */
export const docChartSourceSchema = z.union([
  z.strictObject({
    rows: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))),
    /** The tool call that produced the rows; absent when a person typed them. */
    producedBy: docToolCallProvenanceSchema.optional(),
  }),
  z.strictObject({
    blobId: idSchema,
    /** The tool call that produced the blob. */
    producedBy: docToolCallProvenanceSchema,
  }),
  z.strictObject({
    query: z.strictObject({
      name: z.enum(['tasks', 'decisions', 'ci-runs', 'docs-stats']),
      params: z.record(z.string(), z.string()).optional(),
    }),
  }),
]);

/**
 * Chart data with its provenance: inline rows (with the producing tool call
 * when a tool made them), a blob and the tool call that produced it, or a
 * named live query whose name and params are its provenance.
 *
 * @task T15018
 */
export type DocChartSource = z.infer<typeof docChartSourceSchema>;

/** Zod schema for {@link DocChartSpec}. @task T15018 */
export const docChartSpecSchema = z.strictObject({
  kind: z.literal('chart'),
  marks: z.array(docChartMarkSchema).min(1).max(DOC_CHART_ITEMS_MAX),
  data: docChartSourceSchema,
  axes: z
    .strictObject({
      x: z.strictObject({ label: z.string() }).optional(),
      y: z.strictObject({ label: z.string() }).optional(),
    })
    .optional(),
  legend: z.boolean().optional(),
  annotations: z
    .array(
      z.strictObject({
        text: z.string().min(1),
        x: z.union([z.string(), z.number()]).optional(),
        y: z.number().optional(),
      }),
    )
    .max(DOC_CHART_ITEMS_MAX)
    .optional(),
});

/** A `cleo-chart` widget: a closed grammar, unknown keys refused. @task T15018 */
export type DocChartSpec = z.infer<typeof docChartSpecSchema>;

/** Zod schema for {@link DocDiagramSpec}. @task T15018 */
export const docDiagramSpecSchema = z.strictObject({
  kind: z.literal('diagram'),
  /**
   * A `@plannotator/diagrams` spec object. Contracts may not depend on that
   * library, so this schema refuses anything but a JSON object (null, arrays
   * and primitives included) and core validates the object against the
   * library's own validator before any write.
   */
  spec: z.record(z.string(), z.json()),
});

/** A `cleo-diagram` widget. @task T15018 */
export type DocDiagramSpec = z.infer<typeof docDiagramSpecSchema>;

/** Zod schema for {@link DocHtmlSpec}. @task T15018 */
export const docHtmlSpecSchema = z.strictObject({
  kind: z.literal('html'),
  /** The artifact source, rendered only in a sandboxed iframe. */
  html: z.string(),
});

/** A `cleo-html` sandboxed artifact. @task T15018 */
export type DocHtmlSpec = z.infer<typeof docHtmlSpecSchema>;

/** Zod schema for {@link DocQuestionSpec}. @task T15018 */
export const docQuestionSpecSchema = z.strictObject({
  kind: z.literal('question'),
  prompt: z.string().min(1),
  mode: z.enum(['pickOne', 'pickAny', 'freeText']),
  /** Choices; empty for free text. */
  choices: z.array(z.string().min(1)),
  /** The recommended choice. */
  recommended: z.string().optional(),
});

/** A `:::question` decision block; answers are recorded as CLEO decisions. @task T15018 */
export type DocQuestionSpec = z.infer<typeof docQuestionSpecSchema>;

/** Zod schema for {@link DocWidgetSpec}. @task T15018 */
export const docWidgetSpecSchema = z.discriminatedUnion('kind', [
  docChartSpecSchema,
  docDiagramSpecSchema,
  docHtmlSpecSchema,
  docQuestionSpecSchema,
]);

/** Any widget block's spec. @task T15018 */
export type DocWidgetSpec = z.infer<typeof docWidgetSpecSchema>;

// ─── Sharing ──────────────────────────────────────────────────────────────────

/** Doc roles, strongest first. @task T15018 */
export const DOC_ROLES = ['owner', 'editor', 'commenter', 'viewer'] as const;

/** Zod schema for {@link DocShareGrant}. @task T15018 */
export const docShareGrantSchema = z
  .strictObject({
    docUid: idSchema,
    granteeKind: z.enum(['person', 'agent', 'link']),
    /** Person id, agent id or link token. */
    grantee: idSchema,
    /** Owner is never granted; the project owner holds it. */
    role: z.enum(['editor', 'commenter', 'viewer']),
    grantedBy: idSchema,
    grantedAt: instantSchema,
    revokedAt: instantSchema.nullable(),
  })
  .refine((grant) => grant.granteeKind !== 'link' || grant.role === 'viewer', {
    message: 'an anyone-with-link grant is viewer only',
  });

/** One share grant on a doc. @task T15018 */
export type DocShareGrant = z.infer<typeof docShareGrantSchema>;

// ─── Events ───────────────────────────────────────────────────────────────────

/** Zod schema for {@link DocDelta}. @task T15018 */
export const docDeltaSchema = z.strictObject({
  fromRev: docRevSchema,
  toRev: docRevSchema,
  /** Blocks added or changed since `fromRev`; each carries its text. */
  changed: z.array(docBlockSchema.extend({ text: z.string() })),
  /** Ids of blocks deleted since `fromRev`. */
  gone: z.array(docBlockIdSchema),
  /** Moved blocks and the block they now follow (null: first). */
  moved: z.array(z.strictObject({ blockId: docBlockIdSchema, after: docBlockIdSchema.nullable() })),
  /** Unchanged runs, reported as counts and never resent. */
  gaps: z.array(
    z.strictObject({ after: docBlockIdSchema.nullable(), count: z.number().int().positive() }),
  ),
  /** Threads opened or changed since `fromRev`. */
  threads: z.array(docThreadSchema),
  /** Comments added or changed since `fromRev`. */
  comments: z.array(docCommentSchema),
});

/** What changed between two revs (`read --since-rev`). @task T15018 */
export type DocDelta = z.infer<typeof docDeltaSchema>;

/** Every doc event type. @task T15018 */
export const DOC_EVENT_TYPES = [
  'snapshot',
  'rev',
  'thread',
  'suggestion',
  'pending.ended',
  'presence',
] as const;

/** Zod schema for {@link DocEvent}. @task T15018 */
export const docEventSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('snapshot'),
    docUid: idSchema,
    rev: docRevSchema,
    blocks: z.array(docBlockSchema),
    threads: z.array(docThreadSchema),
  }),
  z.strictObject({
    type: z.literal('rev'),
    docUid: idSchema,
    rev: docRevSchema,
    delta: docDeltaSchema,
  }),
  z.strictObject({
    type: z.literal('thread'),
    docUid: idSchema,
    rev: docRevSchema,
    action: z.enum(['add', 'update', 'resolve', 'reopen', 'addressed']),
    thread: docThreadSchema,
  }),
  z.strictObject({
    type: z.literal('suggestion'),
    docUid: idSchema,
    rev: docRevSchema,
    action: z.enum(['add', 'accept', 'reject', 'stale']),
    suggestion: docSuggestionSchema,
  }),
  z.strictObject({
    type: z.literal('pending.ended'),
    docUid: idSchema,
    rev: docRevSchema,
    blockId: docBlockIdSchema,
  }),
  z.strictObject({
    type: z.literal('presence'),
    docUid: idSchema,
    actor: idSchema,
    actorKind: z.enum(['person', 'agent']),
    state: z.enum(['join', 'active', 'leave']),
    /** Block the actor is on, when known. */
    blockId: docBlockIdSchema.optional(),
  }),
]);

/** One event on a doc's stream (`GET /docs/events`). @task T15018 */
export type DocEvent = z.infer<typeof docEventSchema>;
