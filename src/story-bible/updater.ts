import { CanonicalEntity, EntityType, MinorEntityReference, StoryBible, StoryBibleUpdate, storyBibleSchema } from "../domain/story-bible.js";
import { fingerprint } from "../utils/hash.js";
import { CanonicalOverlay } from "./canonical.js";
import { classifyEntityPersistenceSync } from "./granularity.js";
import { mergeEntityVisualEvidence, resolveEntityVisualEvidence } from "./visual-evidence.js";
import { boundedMinorReferenceEvidence } from "./minor-reference-evidence.js";
import { buildEffectiveIdentityIndex, effectiveEntityIdentity, isGenericCharacterLabel, matchesSuppressedIdentity, narrationMatchKinds, normalizeEntityName } from "./entity-identity.js";
import { logger } from "../utils/logger.js";
export { normalizeEntityName } from "./entity-identity.js";

type Named = { canonicalEnglishName: string; originalName: string; description: string; firstSeenChapter: number; lastSeenChapter: number; aliases?: string[]; gender?: string; pronouns?: string[]; identityEvidence?: { seenInNarration: boolean; seenInTranslation: boolean; seenInSource: boolean } | null };

function mergeNamed(existing: Named[], incoming: Named[]): Named[] {
  const output = structuredClone(existing);
  for (const item of incoming) {
    const match = output.find((old) =>
      (old.originalName && item.originalName && old.originalName === item.originalName) ||
      old.canonicalEnglishName.toLocaleLowerCase() === item.canonicalEnglishName.toLocaleLowerCase(),
    );
    if (!match) { output.push(item); continue; }
    // Existing canonical English is deliberately never overwritten.
    match.firstSeenChapter = Math.min(match.firstSeenChapter, item.firstSeenChapter);
    match.lastSeenChapter = Math.max(match.lastSeenChapter, item.lastSeenChapter);
    match.description = mergeDescription(match.description, item.description);
    if (match.aliases || item.aliases) match.aliases = [...new Set([...(match.aliases ?? []), ...(item.aliases ?? []), ...(match.canonicalEnglishName !== item.canonicalEnglishName ? [item.canonicalEnglishName] : [])])];
    if (!match.gender && item.gender) match.gender = item.gender;
    if (match.pronouns || item.pronouns) match.pronouns = [...new Set([...(match.pronouns ?? []), ...(item.pronouns ?? [])])];
  }
  return output;
}

const canonicalCategories: Array<[NonNullable<CanonicalEntity["sourceBucket"]>, EntityType]> = [
  ["characters", "character"],
  ["factions", "organization"],
  ["locations", "location"],
  ["abilities", "ability"],
  ["items", "item"],
  ["classes", "concept"],
  ["ranks", "concept"],
  ["creatures", "concept"],
  ["systemTerms", "concept"],
];

const canonicalCategoryTypeMap: Record<NonNullable<CanonicalEntity["sourceBucket"]>, EntityType> = Object.fromEntries(
  canonicalCategories,
) as Record<NonNullable<CanonicalEntity["sourceBucket"]>, EntityType>;

function expectedTypeForVisualField(field: string): EntityType | undefined {
  const prefix = field.split(".")[0];
  if (prefix === "creature") return "concept";
  if (
    prefix === "character" ||
    prefix === "location" ||
    prefix === "item" ||
    prefix === "organization" ||
    prefix === "ability" ||
    prefix === "concept"
  ) {
    return prefix;
  }
  return undefined;
}

export function mergeStoryBible(
  existing: StoryBible,
  update: StoryBibleUpdate,
  chapter: number,
  options?: { overlay?: CanonicalOverlay } | CanonicalOverlay,
): StoryBible {
  // Each merge copies the collections it edits, and schema parsing copies the
  // returned snapshot. Avoid a second deep copy of the entire prior chapter.
  const result = { ...existing } as Record<string, unknown>;
  const overlay = options && "version" in options ? options : options?.overlay;
  const canonical = mergeCanonicalHistory(existing, update, chapter, overlay);
  const legacyIdentity = buildEffectiveIdentityIndex(existing.canonicalEntities, overlay);
  for (const key of ["characters", "locations", "factions", "abilities", "classes", "ranks", "items", "creatures", "systemTerms"] as const) {
    const expectedType = canonicalCategoryTypeMap[key];
    const incoming = (update[key] as Named[]).flatMap((item) => {
      const resolution = legacyIdentity.resolve(
        [item.canonicalEnglishName, item.originalName, ...(item.aliases ?? [])],
        { expectedType },
      );
      if (resolution.status === "ambiguous" || (resolution.status === "none" && item.identityEvidence?.seenInNarration && !item.identityEvidence.seenInTranslation && !item.identityEvidence.seenInSource)) return [];
      if (resolution.status === "matched" && narrationMatchKinds.has(resolution.matchKind)) return [{ ...item, canonicalEnglishName: overlay?.overrides?.[resolution.entity.id]?.canonicalName ?? resolution.entity.canonicalName, originalName: resolution.entity.originalName || item.originalName }];
      return [item];
    });
    result[key] = mergeNamed(existing[key] as Named[], incoming);
  }
  result.relationships = mergeUnique(existing.relationships, update.relationships, (x) => `${x.subject}\0${x.relationship}\0${x.object}`);
  result.translationTerms = mergeTerms(existing.translationTerms, update.translationTerms);
  const visualIdentity = buildEffectiveIdentityIndex(canonical.entities, overlay);
  for (const observation of update.visualObservations) {
    const expectedType = expectedTypeForVisualField(observation.field);
    const resolution = visualIdentity.resolve([observation.entity], { expectedType });
    if (resolution.status !== "matched") continue;
    const entity = canonical.entities.find((candidate) => candidate.id === resolution.entity.id);
    if (!entity) continue;
    if (observation.field.split(".")[0] !== entity.type && !(observation.field.startsWith("creature.") && entity.type === "concept")) continue;
    if (entity.visualIdentityKind === "template" && observation.persistence === "changed") continue;
    mergeEntityVisualEvidence(entity, observation, chapter);
    if (observation.persistence === "changed") addTimeline(canonical.timeline, entity.id, chapter, "appearance", `${entity.canonicalName}: ${observation.field} changed to ${observation.value}`, undefined, undefined, observation.confidence);
  }
  result.canonicalEntities = canonical.entities; result.canonicalRelationships = canonical.relationships; result.entityTimeline = canonical.timeline;
  result.minorReferences = canonical.minorReferences;
  result.chapterSummaries = { ...existing.chapterSummaries, [String(chapter)]: update.chapterSummary };
  result.version = existing.version + 1;
  return storyBibleSchema.parse(result);
}

export function normalizeStoryBibleUpdate(update: StoryBibleUpdate, chapter: number): StoryBibleUpdate {
  const normalized = structuredClone(update);
  for (const key of ["characters", "locations", "factions", "abilities", "classes", "ranks", "items", "creatures", "systemTerms", "relationships", "translationTerms"] as const) {
    for (const item of normalized[key]) { item.firstSeenChapter = chapter; item.lastSeenChapter = chapter; }
  }
  for (const event of normalized.timelineEvents) event.chapter = chapter;
  for (const observation of normalized.visualObservations) observation.chapter = chapter;
  return normalized;
}

function mergeUnique<T extends { firstSeenChapter: number; lastSeenChapter: number }>(existing: T[], incoming: T[], key: (item: T) => string): T[] {
  const out = structuredClone(existing);
  for (const item of incoming) {
    const match = out.find((old) => key(old).toLowerCase() === key(item).toLowerCase());
    if (!match) out.push(item);
    else { match.firstSeenChapter = Math.min(match.firstSeenChapter, item.firstSeenChapter); match.lastSeenChapter = Math.max(match.lastSeenChapter, item.lastSeenChapter); }
  }
  return out;
}

function mergeTerms(existing: StoryBible["translationTerms"], incoming: StoryBibleUpdate["translationTerms"]) {
  const out = structuredClone(existing);
  for (const item of incoming) {
    const match = out.find((old) => old.original === item.original);
    if (!match) out.push(item);
    else {
      // The cumulative glossary records the established decision, not every
      // chapter's observations. The latter remain in each chapter's update.
      match.firstSeenChapter = Math.min(match.firstSeenChapter, item.firstSeenChapter);
      match.lastSeenChapter = Math.max(match.lastSeenChapter, item.lastSeenChapter);
      if (!match.notes && item.notes) match.notes = item.notes;
    }
  }
  return out;
}

export function contextBeforeChapter(bible: StoryBible, chapter: number, recentSummaryCount = 5): StoryBible {
  const result = structuredClone(bible);
  for (const key of ["characters", "locations", "factions", "abilities", "classes", "ranks", "items", "creatures", "systemTerms", "relationships", "translationTerms"] as const) {
    (result[key] as Array<{ firstSeenChapter: number }>) = result[key].filter((item) => item.firstSeenChapter < chapter) as never;
  }
  result.canonicalEntities = result.canonicalEntities.filter((item) => item.firstAppearance < chapter);
  for (const entity of result.canonicalEntities) if (entity.visualEvidence) {
    entity.visualEvidence = entity.visualEvidence.filter((item) => item.chapter < chapter).map((item) => {
      const provenance = item.provenance.filter((source) => source.chapter < chapter);
      const confidence = provenance.reduce((score, source, index) => index ? Math.min(1, score + (1 - score) * source.confidence * 0.5) : source.confidence, 0);
      return { ...item, provenance, confidence, lastObservedChapter: Math.max(...provenance.map((source) => source.chapter)), status: item.persistence === "temporary" ? "temporary" as const : "current" as const };
    });
    if (entity.visualEvidenceDecisions) entity.visualEvidenceDecisions = entity.visualEvidenceDecisions.filter((decision) => entity.visualEvidence!.some((item) => item.id === decision.evidenceId));
    const resolved = resolveEntityVisualEvidence(entity, chapter - 1);
    for (const item of entity.visualEvidence) {
      if (item.persistence === "temporary") continue;
      if (resolved.conflicts[item.field]?.some((candidate) => candidate.id === item.id)) item.status = "conflict";
      else if (resolved.values[item.field]?.id !== item.id) item.status = "historical";
    }
  }
  const ids = new Set(result.canonicalEntities.map((item) => item.id));
  result.canonicalRelationships = result.canonicalRelationships.filter((item) => item.startChapter < chapter && ids.has(item.sourceEntityId) && ids.has(item.targetEntityId));
  result.entityTimeline = result.entityTimeline.filter((item) => item.chapter < chapter && ids.has(item.entityId));
  const earlierSummaries = Object.entries(result.chapterSummaries)
    .filter(([number]) => Number(number) < chapter)
    .sort(([a], [b]) => Number(a) - Number(b));
  result.chapterSummaries = Object.fromEntries(recentSummaryCount === 0 ? [] : earlierSummaries.slice(-recentSummaryCount));
  // The cumulative file may include this chapter from an earlier run. Context
  // versioning must describe only prior chapters so reruns remain cache-stable.
  // This value participates in fingerprints and therefore includes the chapter
  // numbers, not merely the number of retained summaries.
  result.version = bible.version;
  return result;
}

function mergeCanonicalHistory(existing: StoryBible, update: StoryBibleUpdate, chapter: number, overlay?: CanonicalOverlay) {
  const entities = structuredClone(existing.canonicalEntities);
  const identityIndex = buildEffectiveIdentityIndex(entities, overlay);
  const relationships = structuredClone(existing.canonicalRelationships);
  const timeline = structuredClone(existing.entityTimeline);
  let minorReferences = structuredClone(existing.minorReferences ?? []);

  const ensure = (name: string, type: EntityType = "concept", originalName = "", description = "", aliases: string[] = [], status = "unknown", confidence?: number) => {
    // Preserve existing protected aliases, but never add an extracted role or
    // kinship word to a person's global identity.
    if (type === "character") {
      aliases = aliases.filter(alias => !isGenericCharacterLabel(alias));
      if (isGenericCharacterLabel(originalName)) originalName = "";
      if (!originalName && isGenericCharacterLabel(name)) return undefined;
    }
    const rawEntityId = stableId("ent", { type, identity: normalizeName(originalName || name) });
    const resolution = identityIndex.resolve([name, originalName, ...aliases], { expectedType: type });
    // A prior concept can have been promoted to a character without changing
    // its stable ID. Resolve that exact ID before treating a shared name as
    // ambiguous or adding a second row with the same ID.
    let entity = entities.find((candidate) => candidate.id === rawEntityId);
    if (!entity && resolution.status === "ambiguous") return undefined;
    entity ??= resolution.status === "matched" ? entities.find((candidate) => candidate.id === resolution.entity.id) : undefined;
    if (!entity) {
      entity = { id: rawEntityId, type, canonicalName: name, aliases: uniqueNames([name, ...aliases]).filter((value) => normalizeName(value) !== normalizeName(name)), originalName, description, aliasNarrationRules: [], firstAppearance: chapter, lastKnownAppearance: chapter, status, notes: "", canonicalNameLocked: false, origin: "automatic", provenance: [], mergedFromIds: [] };
      entities.push(entity);
      identityIndex.add(effectiveEntityIdentity(entity, overlay?.overrides?.[entity.id]));
    } else {
      entity.firstAppearance = Math.min(entity.firstAppearance, chapter);
      entity.lastKnownAppearance = Math.max(entity.lastKnownAppearance, chapter);
      let identityChanged = false;
      if (entity.type === "concept" && type !== "concept") {
        entity.type = type;
        identityChanged = true;
      }
      const currentAliases = entity.aliases;
      const updatedAliases = uniqueNames([...currentAliases, ...aliases, ...((type !== "character" || !isGenericCharacterLabel(name)) && normalizeName(name) !== normalizeName(entity.canonicalName) && !narrationMatchKinds.has(resolution.status === "matched" ? resolution.matchKind : "canonical") ? [name] : [])]);
      if (updatedAliases.length !== currentAliases.length || updatedAliases.some((a, idx) => a !== currentAliases[idx])) {
        entity.aliases = updatedAliases;
        identityChanged = true;
      }
      entity.description = mergeDescription(entity.description, description);
      if (!entity.originalName && originalName) {
        entity.originalName = originalName;
        identityChanged = true;
      }
      if (identityChanged) {
        identityIndex.replace(effectiveEntityIdentity(entity, overlay?.overrides?.[entity.id]));
        logger.debug({ event: "story_bible.identity_index_replaced", chapter, entityId: entity.id, type: entity.type });
      }
      if (status && status !== "unknown" && status !== entity.status) {
        addTimeline(timeline, entity.id, chapter, "status_change", `${entity.canonicalName}: ${entity.status} → ${status}`, undefined, status, confidence);
        entity.status = status;
      }
    }
    addProvenance(entity, chapter, "extraction", confidence);
    return entity;
  };

  for (const [category, type] of canonicalCategories) {
    for (const raw of update[category] as Array<any>) {
      const rawEntityId = stableId("ent", { type, identity: normalizeName(raw.originalName || raw.canonicalEnglishName) });
      const suppressed = overlay?.suppressions?.some((suppression) =>
        matchesSuppressedIdentity(
          {
            id: rawEntityId,
            name: raw.canonicalEnglishName,
            originalName: raw.originalName,
            aliases: raw.aliases,
            type,
          },
          suppression,
          overlay?.overrides?.[suppression.entityId],
        ),
      );
      if (suppressed) {
        logger.debug({
          event: "story_bible.suppressed_identity_matched",
          chapter,
          name: raw.canonicalEnglishName,
          type,
        });
        continue;
      }
      const keys = new Set([raw.canonicalEnglishName, raw.originalName, ...(raw.aliases ?? [])].map(normalizeName).filter(Boolean));
      const resolution = identityIndex.resolve([raw.canonicalEnglishName, raw.originalName, ...(raw.aliases ?? [])], { expectedType: type });
      if (resolution.status === "matched" || entities.some((candidate) => candidate.id === rawEntityId)) {
        logger.debug({ event: "story_bible.identity_resolved", chapter, extractedName: raw.canonicalEnglishName, entityId: resolution.status === "matched" ? resolution.entity.id : rawEntityId, matchKind: resolution.status === "matched" ? resolution.matchKind : "stable_id" });
        const entity = ensure(raw.canonicalEnglishName, type, raw.originalName, raw.description, raw.aliases ?? [], raw.status ?? "unknown", raw.confidence);
        if (!entity) continue;
        entity.sourceBucket ??= category;
        if (category === "creatures" && raw.visualIdentityKind) entity.visualIdentityKind ??= raw.visualIdentityKind;
        addTimeline(timeline, entity.id, chapter, "appearance", `${entity.canonicalName} appears`, undefined, undefined, raw.confidence);
        continue;
      }

      const isPromoted = overlay?.promotions?.some((p) => keys.has(normalizeName(p.name)));
      if (isPromoted) {
        const refIndex = minorReferences.findIndex((ref) => keys.has(normalizeName(ref.name)));
        if (refIndex >= 0) minorReferences.splice(refIndex, 1);
      }
      const existingRef = !isPromoted ? minorReferences.find((ref) => keys.has(normalizeName(ref.name)) || (ref.originalName && keys.has(normalizeName(ref.originalName))) || ref.aliases.some((a) => keys.has(normalizeName(a)))) : undefined;
      if (existingRef) {
        existingRef.lastSeenChapter = Math.max(existingRef.lastSeenChapter ?? chapter, chapter);
        existingRef.occurrenceCount = (existingRef.occurrenceCount ?? 1) + 1;
        existingRef.sourceEvidence = boundedMinorReferenceEvidence([...existingRef.sourceEvidence, { chapter }]);
        if ((existingRef.occurrenceCount ?? 1) >= 5 && !existingRef.parentEntityId) {
          existingRef.status = "promotion_candidate";
        }
        continue;
      }

      const classification = classifyEntityPersistenceSync(
        {
          name: raw.canonicalEnglishName,
          originalName: raw.originalName,
          type,
          description: raw.description,
          aliases: raw.aliases,
          firstSeenChapter: chapter,
          lastSeenChapter: chapter,
        },
        {
          canonicalEntities: entities,
          minorReferences,
          demotions: overlay?.demotions,
          promotions: overlay?.promotions,
          demotedEntityIds: new Set(overlay?.demotions?.map((d) => d.entityId) ?? []),
          promotedReferenceIds: new Set(overlay?.promotions?.map((p) => p.referenceId) ?? []),
          parentAssignments: overlay?.parentAssignments,
          manualOverrides: overlay?.overrides,
        },
      );

      const narrationOnly = raw.identityEvidence?.seenInNarration && !raw.identityEvidence.seenInTranslation && !raw.identityEvidence.seenInSource;
      if (resolution.status === "ambiguous") logger.warn({ event: "story_bible.identity_ambiguous", chapter, extractedName: raw.canonicalEnglishName, candidateIds: resolution.candidates.map((candidate) => candidate.entity.id) });
      if (narrationOnly) logger.debug({ event: "story_bible.narration_only_identity_deferred", chapter, extractedName: raw.canonicalEnglishName });
      if (resolution.status === "ambiguous" || narrationOnly || classification.disposition === "minor_reference" || classification.disposition === "needs_review") {
        const refId = `ref_${fingerprint({ name: raw.canonicalEnglishName, type, origin: raw.originalName }).slice(0, 24)}`;
        minorReferences.push({
          id: refId,
          name: raw.canonicalEnglishName,
          originalName: raw.originalName || undefined,
          type: type as any,
          parentEntityId: classification.parentEntityId,
          aliases: raw.aliases ?? [],
          firstSeenChapter: chapter,
          lastSeenChapter: chapter,
          occurrenceCount: 1,
          disposition: resolution.status === "ambiguous" || narrationOnly || classification.disposition === "needs_review" ? "needs_review" : "minor_reference",
          source: "automatic",
          sourceEvidence: [{ chapter }],
          contextNotes: narrationOnly ? "Identity appears only in narration; awaiting source or translation confirmation." : undefined,
          status: resolution.status === "ambiguous" || narrationOnly || classification.disposition === "needs_review" ? "promotion_candidate" : "minor",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });
        continue;
      }

      const entity = ensure(raw.canonicalEnglishName, type, raw.originalName, raw.description, raw.aliases ?? [], raw.status ?? "unknown", raw.confidence);
      if (!entity) continue;
      entity.sourceBucket ??= category;
        if (category === "creatures" && raw.visualIdentityKind) entity.visualIdentityKind ??= raw.visualIdentityKind;
      addTimeline(timeline, entity.id, chapter, "appearance", `${entity.canonicalName} appears`, undefined, undefined, raw.confidence);
    }
  }

  const resolveEntityOrParent = (name: string, diagnostic: string, endpoint?: string): CanonicalEntity | undefined => {
    const norm = normalizeName(name);
    if (!norm) return undefined;
    const resolution = identityIndex.resolve([name]);
    if (resolution.status === "matched") return entities.find((entity) => entity.id === resolution.entity.id);
    if (resolution.status === "ambiguous") {
      logger.warn({ event: `${diagnostic}_ambiguous`, chapter, endpoint, name, candidateIds: resolution.candidates.map((candidate) => candidate.entity.id) });
      return undefined;
    }
    const ref = minorReferences.find((r) => normalizeName(r.name) === norm || (r.originalName && normalizeName(r.originalName) === norm) || (r.aliases ?? []).some((a) => normalizeName(a) === norm));
    if (ref) {
      if (ref.parentEntityId) {
        const parent = entities.find((e) => e.id === ref.parentEntityId);
        if (parent && !overlay?.suppressions.some((item) => item.entityId === parent.id) && !overlay?.demotions.some((item) => item.entityId === parent.id)) return parent;
      }
      return undefined;
    }
    const isDemoted = overlay?.demotions?.some((d) => {
      const demotedNames = [
        d.name,
        d.originalName,
        ...(overlay?.overrides?.[d.entityId]?.aliases ?? []),
      ].filter(Boolean);
      return demotedNames.some((n) => normalizeName(n!) === norm);
    });
    if (!isDemoted) logger.debug({ event: `${diagnostic}_unresolved`, chapter, endpoint, name });
    return undefined;
  };

  for (const raw of update.relationships) {
    const source = resolveEntityOrParent(raw.subject, "story_bible.relationship_endpoint", "subject");
    const target = resolveEntityOrParent(raw.object, "story_bible.relationship_endpoint", "object");
    if (!source || !target || source.id === target.id) continue;
    const key = `${source.id}\0${normalizeName(raw.relationship)}\0${target.id}`;
    let relation = relationships.find((item) => `${item.sourceEntityId}\0${normalizeName(item.type)}\0${item.targetEntityId}` === key);
    const provenance = { chapter, kind: "relationship" as const, confidence: raw.confidence, origin: "automatic" as const };
    if (!relation) {
      relation = { id: stableId("rel", { key }), sourceEntityId: source.id, targetEntityId: target.id, type: raw.relationship, startChapter: chapter, endChapter: raw.endChapter, state: raw.state ?? "current", confidence: raw.confidence, provenance: [provenance], locked: raw.locked ?? false, origin: "automatic" };
      relationships.push(relation);
    } else {
      if (!relation.locked) {
        relation.endChapter = raw.endChapter ?? relation.endChapter;
        relation.state = raw.state ?? relation.state;
        relation.confidence = raw.confidence ?? relation.confidence;
      }
      if (!relation.provenance.some((item) => item.chapter === chapter)) relation.provenance.push(provenance);
    }
  }

  for (const raw of update.timelineEvents) {
    const entity = resolveEntityOrParent(raw.entity, "story_bible.timeline_entity");
    if (!entity) continue;
    const related = raw.relatedEntity ? resolveEntityOrParent(raw.relatedEntity, "story_bible.timeline_related_entity") : undefined;
    addTimeline(timeline, entity.id, chapter, raw.type, raw.summary, related?.id, raw.status, raw.confidence);
    if (raw.status && raw.status !== entity.status) entity.status = raw.status;
  }

  const canonicalNameMap = new Set(
    entities.flatMap((e) => [e.canonicalName, e.originalName, ...e.aliases].map(normalizeName)).filter(Boolean),
  );
  minorReferences = minorReferences.filter((ref) => !canonicalNameMap.has(normalizeName(ref.name)));

  return { entities, relationships, timeline, minorReferences };
}

function addTimeline(timeline: StoryBible["entityTimeline"], entityId: string, chapter: number, type: StoryBible["entityTimeline"][number]["type"], summary: string, relatedEntityId?: string, status?: string, confidence?: number) { const id = stableId("evt", { entityId, chapter, type, summary: normalizeName(summary), relatedEntityId }); if (timeline.some((item) => item.id === id)) return; timeline.push({ id, entityId, chapter, type, summary, relatedEntityId, status, confidence, origin: "automatic", provenance: { chapter, kind: "event", confidence, origin: "automatic" } }); }
function addProvenance(entity: CanonicalEntity, chapter: number, kind: "extraction", confidence?: number) { if (!entity.provenance.some((item) => item.chapter === chapter && item.kind === kind)) entity.provenance.push({ chapter, kind, confidence, origin: "automatic" }); }
function stableId(prefix: "ent" | "rel" | "evt", value: unknown) { return `${prefix}_${fingerprint(value).slice(0, 24)}`; }
function normalizeName(value: string | undefined | null) { return normalizeEntityName(value); }
function uniqueNames(values: string[]) { const seen = new Set<string>(); return values.filter((value) => { const key = value.normalize("NFKD").toLocaleLowerCase().replace(/[^\p{L}\p{N}]/gu, ""); if (!key || seen.has(key)) return false; seen.add(key); return true; }); }

function mergeDescription(existing: string, incoming: string): string {
  if (!incoming) return existing;
  const normalize = (value: string) => value.replace(/\s+/g, " ").trim().toLocaleLowerCase();
  if (normalize(existing).includes(normalize(incoming))) return existing;
  const combined = [existing.trim(), incoming.trim()].filter(Boolean).join(" ");
  return combined.length <= 4000 ? combined : `${combined.slice(0, 3999).trimEnd()}…`;
}
