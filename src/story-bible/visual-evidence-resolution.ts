import { isConditionalVisualObservation } from "../visual-canon/appearance-policy.js";
import type { CanonicalEntity, VisualEvidence } from "../domain/story-bible.js";

export type ResolvedVisualEvidence = { values: Record<string, VisualEvidence>; conflicts: Record<string, VisualEvidence[]>; needsReview: Record<string, VisualEvidence[]>; temporary: VisualEvidence[]; conditional: VisualEvidence[] };

/** Resolve an entity at a historical chapter without mutating its evidence. */
export function resolveEntityVisualEvidence(entity: CanonicalEntity, chapter: number): ResolvedVisualEvidence {
  const byField = new Map<string, VisualEvidence[]>();
  const temporary: VisualEvidence[] = [];
  const conditional: VisualEvidence[] = [];
  const decisions = entity.visualEvidenceDecisions ?? [];
  for (const item of entity.visualEvidence ?? []) {
    if (item.chapter > chapter) continue;
    if (decisions.some((decision) => decision.action === "dismiss" && decision.evidenceId === item.id)) continue;
    if (item.condition || isConditionalVisualObservation(item)) {
      conditional.push(item);
      if (item.chapter === chapter) temporary.push(item);
      continue;
    }
    if (item.persistence === "temporary") {
      if (item.chapter === chapter) temporary.push(item);
      continue;
    }
    const list = byField.get(item.field) ?? [];
    list.push(item);
    byField.set(item.field, list);
  }
  const values: Record<string, VisualEvidence> = {};
  const conflicts: Record<string, VisualEvidence[]> = {};
  const needsReview: Record<string, VisualEvidence[]> = {};
  for (const [field, records] of byField) {
    const selectedDecision = [...decisions].reverse().find((decision) => decision.field === field && decision.action !== "dismiss" && records.some((item) => item.id === decision.evidenceId && item.chapter <= chapter));
    const selected = selectedDecision ? records.find((item) => item.id === selectedDecision.evidenceId) : undefined;
    const uncertain = records.filter(item => item.persistence === "changed" && item.id !== selected?.id &&
      item.source !== "manual" && !item.provenance.some(source => source.chapter <= chapter && source.confidence >= .8));
    const eligible = records.filter(item => !uncertain.includes(item));
    const boundary = Math.max(0, ...eligible.filter((item) => item.persistence === "changed").map((item) => item.chapter), ...decisions.filter((decision) => decision.field === field && decision.action === "change").map((decision) => records.find((item) => item.id === decision.evidenceId)?.chapter ?? 0));
    const pending = uncertain.filter(item => item.chapter >= Math.max(boundary, selected?.chapter ?? 0));
    if (pending.length) needsReview[field] = pending;
    const current = eligible.filter((item) => item.chapter >= boundary);
    if (!current.length) continue;
    if (selected && selected.chapter >= boundary) {
      values[field] = selected;
      continue;
    }
    const concepts = new Map<string, VisualEvidence[]>();
    for (const item of current) concepts.set(item.normalizedValue, [...(concepts.get(item.normalizedValue) ?? []), item]);
    if (concepts.size > 1) {
      conflicts[field] = current;
      continue;
    }
    // A matching later observation corroborates an established change without
    // turning it into a new baseline or replacing its onset chapter.
    const establishedChange = current.find(item => item.persistence === "changed" && item.chapter === boundary);
    values[field] = establishedChange ?? current.sort((left, right) => right.lastObservedChapter - left.lastObservedChapter || right.confidence - left.confidence)[0]!;
  }
  return { values, conflicts, needsReview, temporary, conditional };
}


/** Chapter-scoped lasting changes for scene planning and artwork. */
export function resolveLastingVisualChanges(entity: CanonicalEntity, chapter: number) {
  if (entity.visualIdentityKind === "template") return [];
  const evidence = resolveEntityVisualEvidence(entity, chapter);
  return Object.values(evidence.values).filter(item => item.persistence === "changed" ||
    entity.visualEvidenceDecisions?.some(decision => decision.action === "change" && decision.evidenceId === item.id));
}
