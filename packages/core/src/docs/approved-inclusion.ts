/**
 * Policy for a reviewed Docs occurrence (T16392). The caller is a trusted host,
 * never an HTTP deserializer. A pin alone is neither a grant nor a standing.
 */
import { createHash } from 'node:crypto';
import type {
  IncludedText,
  InclusionLimitHandler,
  InclusionPin,
  InclusionRequest,
  InclusionSnapshot,
  ReviewedInclusion,
} from '@cleocode/contracts/docs/inclusion.js';
import { canonicalJson } from '../store/sync/sealer-values.js';

function digest(value: object): string {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
}

const LIMIT = Symbol('limit reached');
type ReadResult = IncludedText | typeof LIMIT | null;

function selectContent(
  request: InclusionRequest,
  row: ReviewedInclusion,
  view: InclusionSnapshot,
): IncludedText | InclusionPin | null {
  const { pin, purpose } = request;
  const { docUid, docVersion, versionUid, citation } = pin;
  const identity = { docUid, docVersion, versionUid, citation };
  const content = row.content;
  if (content.kind === 'sections') {
    if (
      pin.decisionId !== null ||
      purpose === 'follow-current' ||
      (content.standing !== 'current' &&
        !(purpose === 'history' && content.standing === 'replaced')) ||
      pin.field !== 'text' ||
      !content.sectionId ||
      !Array.isArray(content.sections)
    )
      return null;
    const { sections } = content;
    if (
      digest(sections) !== pin.sourceSha256 ||
      new Set(sections.map((s) => s.id)).size !== sections.length
    )
      return null;
    const sorted = [...sections].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    if (
      digest({ format: 1, sections: sorted, source: pin.sourceSha256 }) !== content.artifactSha256
    )
      return null;
    const section = sections.find((s) => s.id === content.sectionId);
    if (
      !section ||
      typeof section.text !== 'string' ||
      (section.title !== undefined && typeof section.title !== 'string') ||
      citation !== section.id + '@' + digest(section)
    )
      return null;
    return { ...identity, text: section.text };
  }
  if (
    content.kind !== 'decision' ||
    !content.decisionId ||
    content.decisionId !== pin.decisionId ||
    !content.fields.decision ||
    content.ledgerDecision !== content.fields.decision ||
    digest(content.fields) !== pin.sourceSha256 ||
    !Object.hasOwn(content.fields, pin.field) ||
    typeof content.fields[pin.field] !== 'string' ||
    (content.standing !== 'current' && content.standing !== 'replaced')
  )
    return null;
  if (purpose === 'follow-current') {
    const candidates = view.successors(pin);
    const successor = candidates?.[0];
    if (
      content.standing !== 'replaced' ||
      candidates?.length !== 1 ||
      !successor?.authorityUid ||
      !successor.decisionId ||
      successor.field !== pin.field ||
      successor.authorityUid === pin.authorityUid
    )
      return null;
    return successor;
  }
  if (
    purpose === 'current' &&
    (content.standing !== 'current' || content.discloseStanding !== true)
  )
    return null;
  const text =
    pin.field === 'rationale' && content.ledgerRationale !== content.fields.rationale
      ? typeof content.ledgerRationale === 'string'
        ? 'changed since review'
        : 'unavailable'
      : content.fields[pin.field];
  if (typeof text !== 'string' || (pin.field !== 'decision' && pin.field !== 'rationale'))
    return null;
  return {
    ...identity,
    decisionId: content.decisionId,
    text,
    ...(content.discloseStanding === true
      ? { state: content.standing, newer: content.standing === 'replaced' }
      : {}),
  };
}

function readApproved(
  request: InclusionRequest,
  view: InclusionSnapshot,
  seen: Set<string>,
  consume: () => boolean,
): ReadResult {
  const { actor, project, lineage, pin, purpose } = request;
  if (
    !actor ||
    !project ||
    !lineage ||
    !pin ||
    pin.project !== project ||
    pin.lineage !== lineage ||
    !pin.docUid ||
    !pin.versionUid ||
    !pin.approvalUid ||
    !pin.authorityUid ||
    !pin.occurrence ||
    !pin.field ||
    !pin.citation ||
    !Number.isSafeInteger(pin.docVersion) ||
    pin.docVersion < 1 ||
    !['current', 'history', 'follow-current'].includes(purpose)
  )
    return null;
  const key = canonicalJson([
    pin.docUid,
    pin.versionUid,
    pin.field,
    pin.decisionId ?? pin.citation,
  ]);
  if (seen.has(key)) return null;
  if (seen.size >= 64 || !consume()) return LIMIT;
  const row = view.read(request);
  if (
    !row ||
    row.access !== 'allow' ||
    row.actor !== actor ||
    canonicalJson(row.receipt) !== canonicalJson(pin) ||
    row.sourceSha256 !== pin.sourceSha256 ||
    !Array.isArray(row.premises) ||
    digest(row.premises) !== pin.premisesSha256
  )
    return null;
  const selected = selectContent(request, row, view);
  if (!selected) return null;
  seen.add(key);
  try {
    for (const premise of row.premises) {
      if (!premise.field) return null;
      if (premise.field !== pin.field || premise.role === 'evidence' || premise.role === 'part_of')
        continue;
      if (!['overrides', 'depends_on', 'pull-in'].includes(premise.role) || !premise.target)
        return null;
      const dependency = readApproved(
        {
          ...request,
          pin: premise.target,
          purpose: purpose === 'history' ? 'history' : 'current',
        },
        view,
        seen,
        consume,
      );
      if (dependency === null || dependency === LIMIT) return dependency;
    }
    return 'authorityUid' in selected
      ? readApproved({ ...request, pin: selected, purpose: 'current' }, view, seen, consume)
      : selected;
  } finally {
    seen.delete(key);
  }
}

/**
 * Recheck each occurrence, including duplicates, in a fresh final snapshot.
 * Return one neutral refusal if the complete answer cannot be authorized.
 * Never pass a cached resolution as a snapshot or reuse the output after delivery.
 */
export function resolveApprovedInclusions(
  requests: readonly InclusionRequest[],
  snapshot: () => InclusionSnapshot,
  onLimit?: InclusionLimitHandler,
): readonly IncludedText[] | null {
  if (!requests.length) return null;
  const select = (view: InclusionSnapshot) => {
    let remaining = 1024;
    const consume = () => remaining-- > 0;
    const entries: ReadResult[] = [];
    for (const request of requests) {
      if (
        request.actor !== requests[0]?.actor ||
        request.project !== requests[0]?.project ||
        request.lineage !== requests[0]?.lineage
      )
        return [null];
      const entry = readApproved(request, view, new Set(), consume);
      entries.push(entry);
      if (entry === LIMIT) break;
    }
    return entries;
  };
  try {
    const initial = select(snapshot());
    if (initial.includes(null)) {
      if (initial.includes(LIMIT)) onLimit?.(null);
      return null;
    }
    const delivered = select(snapshot());
    if (initial.includes(LIMIT) || delivered.includes(LIMIT)) {
      const allowed =
        initial.includes(LIMIT) &&
        delivered.includes(LIMIT) &&
        !delivered.includes(null) &&
        canonicalJson(initial.slice(0, -1)) === canonicalJson(delivered.slice(0, -1));
      onLimit?.(allowed ? 'limit reached' : null);
      return null;
    }
    if (
      !delivered.every((entry): entry is IncludedText => entry !== null && entry !== LIMIT) ||
      canonicalJson(initial) !== canonicalJson(delivered)
    )
      return null;
    return delivered;
  } catch {
    // An unavailable snapshot must not leak host errors or an earlier answer.
    return null;
  }
}
