/**
 * Policy for a reviewed Docs occurrence (T16392). The caller is a trusted host,
 * never an HTTP deserializer. A pin alone is neither a grant nor a standing.
 */
import { createHash } from 'node:crypto';
import type {
  IncludedText,
  InclusionRequest,
  InclusionSnapshot,
} from '@cleocode/contracts/docs/inclusion.js';
import { canonicalJson } from '../store/sync/sealer-values.js';

function digest(value: object): string {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
}

function readApproved(
  request: InclusionRequest,
  view: InclusionSnapshot,
  seen: Set<string>,
): IncludedText | null {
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
  const key = canonicalJson([pin.docUid, pin.versionUid, pin.field]);
  if (seen.has(key) || seen.size >= 64) return null;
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
  seen.add(key);
  try {
    for (const premise of row.premises) {
      if (!premise.field) return null;
      if (premise.field !== pin.field || premise.role === 'evidence' || premise.role === 'part_of')
        continue;
      if (
        !['overrides', 'depends_on', 'pull-in'].includes(premise.role) ||
        !premise.target ||
        !readApproved({ ...request, pin: premise.target, purpose: 'current' }, view, seen)
      )
        return null;
    }
    const { docUid, docVersion, versionUid, citation } = pin;
    const identity = { docUid, docVersion, versionUid, citation };
    const content = row.content;
    if (content.kind === 'sections') {
      if (
        pin.decisionId !== null ||
        purpose !== 'current' ||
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
        !successor ||
        successor.field !== pin.field ||
        successor.authorityUid === pin.authorityUid
      )
        return null;
      return readApproved({ ...request, pin: successor, purpose: 'current' }, view, seen);
    }
    if (
      purpose === 'current' &&
      (content.standing !== 'current' || content.discloseStanding !== true)
    )
      return null;
    const text =
      pin.field === 'rationale' && content.ledgerRationale !== content.fields.rationale
        ? 'changed since review'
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
): readonly IncludedText[] | null {
  if (!requests.length || requests.length > 1024) return null;
  if (
    requests.some(
      (r) =>
        r.actor !== requests[0]?.actor ||
        r.project !== requests[0]?.project ||
        r.lineage !== requests[0]?.lineage,
    )
  )
    return null;
  const select = (view: InclusionSnapshot) => {
    // Bound repeated fan-out as well as depth, without deduplicating authorization checks.
    let remaining = 1024;
    const bounded: InclusionSnapshot = {
      read: (request) => (--remaining >= 0 ? view.read(request) : null),
      successors: (pin) => view.successors(pin),
    };
    return requests.map((request) =>
      remaining > 0 ? readApproved(request, bounded, new Set()) : null,
    );
  };
  try {
    const initial = select(snapshot());
    if (initial.includes(null)) return null;
    const delivered = select(snapshot());
    if (
      !delivered.every((entry): entry is IncludedText => entry !== null) ||
      canonicalJson(initial) !== canonicalJson(delivered)
    )
      return null;
    return delivered;
  } catch {
    // An unavailable snapshot must not leak host errors or an earlier answer.
    return null;
  }
}
