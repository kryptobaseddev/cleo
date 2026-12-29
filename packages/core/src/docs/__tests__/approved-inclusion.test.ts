import { createHash } from 'node:crypto';
import type {
  InclusionPin,
  InclusionPremise,
  InclusionRequest,
  InclusionSnapshot,
  ReviewedDecision,
  ReviewedInclusion,
} from '@cleocode/contracts/docs/inclusion.js';
import { describe, expect, it } from 'vitest';
import { canonicalJson } from '../../store/sync/sealer-values.js';
import { resolveApprovedInclusions } from '../approved-inclusion.js';

const hash = (body: object) => createHash('sha256').update(canonicalJson(body)).digest('hex');
const content: ReviewedDecision = {
  kind: 'decision',
  fields: { decision: 'Archive the maps.', rationale: 'Survey complete.' },
  decisionId: 'D4',
  ledgerDecision: 'Archive the maps.',
  ledgerRationale: 'Survey complete.',
  standing: 'current',
  discloseStanding: true,
};
const pin: InclusionPin = {
  project: 'alpine',
  lineage: 'collection',
  docUid: 'map',
  docVersion: 3,
  versionUid: 'v3',
  authorityUid: 'ledger4',
  decisionId: 'D4',
  approvalUid: 'review1',
  sourceSha256: hash(content.fields),
  premisesSha256: hash([]),
  citation: 'atlas',
  field: 'decision',
  occurrence: 'slot',
};
const request: InclusionRequest = {
  actor: 'reader',
  project: pin.project,
  lineage: pin.lineage,
  purpose: 'current',
  pin,
};
const row: ReviewedInclusion = {
  actor: request.actor,
  receipt: pin,
  access: 'allow',
  sourceSha256: pin.sourceSha256,
  premises: [],
  content,
};
function read(target: InclusionRequest, record: ReviewedInclusion | null) {
  return (
    resolveApprovedInclusions([target], () => ({
      read: () => record,
      successors: () => null,
    }))?.[0] ?? null
  );
}
describe('approved Docs inclusions', () => {
  it('rejects a changed identity or ledger decision with unchanged quoted bytes', () => {
    expect(read(request, row)?.text).toBe(content.fields.decision);
    for (const field of [
      'project',
      'lineage',
      'docUid',
      'versionUid',
      'sourceSha256',
      'approvalUid',
      'authorityUid',
      'occurrence',
      'citation',
      'field',
    ]) {
      expect(read(request, { ...row, receipt: { ...pin, [field]: 'other' } })).toBeNull();
    }
    expect(
      read(request, { ...row, content: { ...content, ledgerDecision: 'Changed' } }),
    ).toBeNull();
    expect(read(request, { ...row, actor: 'other' })).toBeNull();
    expect(read(request, { ...row, content: { ...content, standing: 'pending' } })).toBeNull();
    expect(read(request, { ...row, content: { ...content, standing: 'withdrawn' } })).toBeNull();
  });
  it('keeps the decision when only its rationale changed and conceals restricted successor state', () => {
    const changed = { ...content, ledgerRationale: 'Updated reason.' };
    const rationale = { ...pin, field: 'rationale' };
    expect(read(request, { ...row, content: changed })?.text).toBe(content.fields.decision);
    expect(
      read({ ...request, pin: rationale }, { ...row, receipt: rationale, content: changed })?.text,
    ).toBe('changed since review');
    const past = read(
      { ...request, purpose: 'history' },
      { ...row, content: { ...content, standing: 'replaced', discloseStanding: false } },
    );
    expect(past?.text).toBe(content.fields.decision);
    expect(past).not.toHaveProperty('state');
    expect(past).not.toHaveProperty('newer');
  });
  it('follows a unique successor only with both receipts and both grants', () => {
    const next = {
      ...pin,
      docUid: 'archive',
      versionUid: 'next',
      authorityUid: 'ledger5',
      decisionId: 'D5',
      citation: 'two',
      approvalUid: 'review2',
    };
    const follow: InclusionRequest = { ...request, purpose: 'follow-current' };
    const before: ReviewedInclusion = { ...row, content: { ...content, standing: 'replaced' } };
    const after: ReviewedInclusion = {
      ...row,
      receipt: next,
      content: { ...content, decisionId: 'D5' },
    };
    function followTo(
      first: ReviewedInclusion | null,
      last: ReviewedInclusion | null,
      targets: InclusionPin[],
    ) {
      return resolveApprovedInclusions([follow], () => ({
        read: (r) => (r.pin === pin ? first : last),
        successors: () => targets,
      }));
    }
    expect(followTo(before, after, [next])?.[0]?.decisionId).toBe('D5');
    expect(followTo(null, after, [next])).toBeNull();
    expect(followTo(before, null, [next])).toBeNull();
    expect(followTo(before, after, [next, next])).toBeNull();
    const other = { ...next, project: 'coast' };
    expect(followTo(before, { ...after, receipt: other }, [other])).toBeNull();
  });
  it('uses the original obligation list even when a required link disappears', () => {
    const dependency = { ...pin, docUid: 'river', versionUid: 'bank' };
    const optional: InclusionPremise = { role: 'part_of', field: pin.field, target: dependency };
    for (const role of ['overrides', 'depends_on', 'pull-in', 'evidence', 'part_of'] as const) {
      const premises = [optional, { ...optional, role }];
      const origin = { ...pin, premisesSha256: hash(premises) };
      const parent = { ...row, receipt: origin, premises };
      const target = { ...request, pin: origin };
      const view: InclusionSnapshot = {
        read: (r) => (r.pin === origin ? parent : null),
        successors: () => null,
      };
      const result = resolveApprovedInclusions([target], () => view);
      if (role === 'evidence' || role === 'part_of')
        expect(result?.[0]).toEqual(read(request, row));
      else expect(result).toBeNull();
      expect(read(target, { ...parent, premises: [] })).toBeNull();
      expect(
        resolveApprovedInclusions([target], () => ({
          ...view,
          read: (r) => (r.pin === origin ? parent : { ...row, receipt: dependency }),
        }))?.[0]?.text,
      ).toBe(content.fields.decision);
    }
  });
  it('checks every duplicate and withholds all copies on final revocation or unavailable authority', () => {
    let checks = 0;
    expect(
      resolveApprovedInclusions([request, request], () => ({
        read: () => (++checks === 3 ? null : row),
        successors: () => null,
      })),
    ).toBeNull();
    expect(checks).toBe(4);
    expect(
      resolveApprovedInclusions([request], () => {
        throw new Error('private failure');
      }),
    ).toBeNull();
  });
  it('checks canonical section identity, source, title and index even on a hit', () => {
    const section = { id: 'contours', text: 'Two hills.', title: '' };
    const sections = [section];
    const source = hash(sections);
    const receipt = {
      ...pin,
      field: 'text',
      decisionId: null,
      sourceSha256: source,
      citation: section.id + '@' + hash(section),
    };
    const block = {
      kind: 'sections' as const,
      sections,
      sectionId: section.id,
      artifactSha256: hash({ format: 1, sections, source }),
    };
    const entry = { ...row, receipt, sourceSha256: source, content: block };
    const select = { ...request, pin: receipt };
    expect(read(select, entry)?.text).toBe(section.text);
    for (const patch of [
      { sectionId: '' },
      { sectionId: 'another' },
      { sections: [{ ...section, title: 'new' }] },
      { artifactSha256: source },
    ]) {
      expect(read(select, { ...entry, content: { ...block, ...patch } })).toBeNull();
    }
  });
});
