import { CanonicalEntity, StoryBible, storyBibleSchema } from "../domain/story-bible.js";
import { contextBeforeChapter, normalizeEntityName } from "./updater.js";
import { isGenericCharacterLabel, normalizeAliasSpelling } from "./entity-identity.js";

export type StoryContextOptions = { recentSummaryCount?: number; maxEntities?: number; maxRelationships?: number; maxTimelineEvents?: number; maxCharacters?: number; narrationNamingEntities?: CanonicalEntity[] };
export function retrieveRelevantContext(
  bible: StoryBible,
  chapterText: string,
  chapter: number,
  options: StoryContextOptions = {},
) {
  const prior = contextBeforeChapter(bible, chapter, options.recentSummaryCount ?? 5);
  const normalizedText = normalizeEntityName(chapterText);
  const maxEntities = options.maxEntities ?? 60;

  for (const naming of options.narrationNamingEntities ?? []) {
    if (
      naming.firstAppearance > chapter ||
      (!naming.localizedNaming && !naming.preferredNarrationName && !naming.aliasNarrationRules.length)
    ) {
      continue;
    }
    const mentioned = [naming.canonicalName, naming.originalName, ...naming.aliases].some((name) => {
      if (naming.type === "character" && isGenericCharacterLabel(name)) return false;
      const key = normalizeEntityName(name);
      return key.length >= 2 && normalizedText.includes(key);
    });
    if (!mentioned) continue;
    const existing = prior.canonicalEntities.find((item) => item.id === naming.id);
    if (existing) {
      existing.localizedNaming = naming.localizedNaming;
      existing.preferredNarrationName = naming.preferredNarrationName;
      existing.aliasNarrationRules = naming.aliasNarrationRules;
      existing.aliases = [...new Set([...existing.aliases, ...naming.aliases])];
    } else {
      prior.canonicalEntities.push({
        ...naming,
        description: "",
        notes: "",
        status: "unknown",
        lastKnownAppearance: Math.min(naming.lastKnownAppearance, chapter),
        provenance: naming.provenance.filter((item) => item.chapter <= chapter).slice(-1),
        mergedFromIds: [],
      });
    }
  }

  const scored = prior.canonicalEntities
    .map((entity) => {
      const names = [entity.canonicalName, entity.originalName, ...entity.aliases].filter(Boolean);
      const mentioned = names.some((name) => {
        if (entity.type === "character" && isGenericCharacterLabel(name)) return false;
        const key = normalizeEntityName(name);
        return key.length >= 2 && normalizedText.includes(key);
      });
      const recent = entity.lastKnownAppearance >= chapter - 10;
      return { entity, score: mentioned ? 1000 : entity.canonicalNameLocked ? 500 : recent ? 100 : 0 };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || b.entity.lastKnownAppearance - a.entity.lastKnownAppearance)
    .slice(0, maxEntities);

  if (!scored.length) {
    scored.push(
      ...prior.canonicalEntities
        .slice()
        .sort((a, b) => b.lastKnownAppearance - a.lastKnownAppearance)
        .slice(0, Math.min(12, maxEntities))
        .map((entity) => ({ entity, score: 1 })),
    );
  }

  const entities = scored.map((item) => item.entity);
  const ids = new Set(entities.map((item) => item.id));
  const relations = prior.canonicalRelationships
    .filter((item) => ids.has(item.sourceEntityId) || ids.has(item.targetEntityId))
    .sort((a, b) => b.startChapter - a.startChapter)
    .slice(0, options.maxRelationships ?? 100);
  for (const relation of relations) {
    ids.add(relation.sourceEntityId);
    ids.add(relation.targetEntityId);
  }

  // Preserve relevance order so budget trimming removes peripheral entities first.
  const selectedEntities = [...entities, ...prior.canonicalEntities.filter(item => ids.has(item.id) && !entities.some(entity => entity.id === item.id))].slice(0, maxEntities);
  const selectedIds = new Set(selectedEntities.map((item) => item.id));
  const names = new Set(
    selectedEntities.flatMap((item) => [item.canonicalName, item.originalName, ...item.aliases]
      .filter((name) => item.type !== "character" || !isGenericCharacterLabel(name))
      .map(normalizeEntityName)),
  );

  const result = structuredClone(prior);
  result.merges = [];
  // Identity-review bookkeeping is for persistence, never model-facing context.
  result.rejectedMergePairs = [];
  result.granularityAudits = [];

  // Minor-reference relevance selection (single authoritative pass)
  result.minorReferences = (prior.minorReferences ?? [])
    .filter((ref) => {
      const refNames = [ref.name, ref.originalName, ...(ref.aliases ?? [])].filter(Boolean);
      const isMentioned = refNames.some((name) => {
        const key = normalizeEntityName(name!);
        return key.length >= 3 && normalizedText.includes(key);
      });
      if (!isMentioned) return false;
      if (!ref.parentEntityId) return true;
      return selectedIds.has(ref.parentEntityId);
    })
    .slice(0, 10);

  result.canonicalEntities = selectedEntities.map((item) => ({ ...item, provenance: item.provenance.slice(-20) }));
  result.canonicalRelationships = relations
    .filter((item) => selectedIds.has(item.sourceEntityId) && selectedIds.has(item.targetEntityId))
    .map((item) => ({ ...item, provenance: item.provenance.slice(-20) }));
  result.entityTimeline = prior.entityTimeline
    .filter((item) => selectedIds.has(item.entityId))
    .sort((a, b) => b.chapter - a.chapter)
    .slice(0, options.maxTimelineEvents ?? 120)
    .sort((a, b) => a.chapter - b.chapter);

  // Keep a small, cited state snapshot even when the context budget later
  // removes older timeline events. Never infer facts from future chapters.
  result.chapterState = selectedEntities.slice(0, 20).map((entity) => {
    const events = prior.entityTimeline.filter((event) => event.entityId === entity.id).sort((a, b) => b.chapter - a.chapter);
    const statusEvent = events.find((event) => event.type === "death" || event.type === "resurrection" || event.type === "status_change");
    const locationEvent = events.find((event) => event.type === "location");
    const recentChange = events[0];
    const evidenceChapters = [...new Set([statusEvent?.chapter, locationEvent?.chapter, recentChange?.chapter].filter((value): value is number => value !== undefined))];
    return {
      entityId: entity.id, name: entity.canonicalName,
      status: statusEvent?.type === "death" ? "recorded dead" : statusEvent?.type === "resurrection" ? "recorded resurrected" : statusEvent?.status ?? (entity.lastKnownAppearance < chapter ? entity.status : undefined),
      location: locationEvent?.summary.slice(0, 180), recentChange: recentChange?.summary.slice(0, 180), evidenceChapters,
    };
  });
  const mentionedIds = new Set(scored.filter((item) => item.score === 1000).map((item) => item.entity.id));
  result.historicalRecall = retrieveHistoricalRecall(prior, bible.chapterSummaries, chapterText, chapter, selectedIds, mentionedIds);

  // Legacy / category filtering
  for (const key of [
    "characters",
    "locations",
    "factions",
    "abilities",
    "classes",
    "ranks",
    "items",
    "creatures",
    "systemTerms",
  ] as const) {
    result[key] = result[key].filter(
      (item) =>
        names.has(normalizeEntityName(item.canonicalEnglishName)) ||
        names.has(normalizeEntityName(item.originalName)),
    ) as never;
  }
  result.relationships = result.relationships
    .filter((item) => names.has(normalizeEntityName(item.subject)) || names.has(normalizeEntityName(item.object)))
    .slice(0, options.maxRelationships ?? 100);

  // Translation-term filtering
  result.translationTerms = result.translationTerms
    .filter(
      (item) =>
        item.locked ||
        normalizedText.includes(normalizeEntityName(item.original)) ||
        normalizedText.includes(normalizeEntityName(item.canonicalEnglish)),
    )
    .sort((a, b) => {
      const score = (term: typeof a) => Number(normalizedText.includes(normalizeEntityName(term.original))) * 2 + Number(!!term.locked);
      return score(b) - score(a);
    })
    .slice(0, 120);

  // Sound-only metadata removal
  for (const entity of result.canonicalEntities) {
    delete entity.pronunciation;
  }

  // Context-budget trimming
  const maxCharacters = options.maxCharacters ?? 32_000;
  if (!Number.isSafeInteger(maxCharacters) || maxCharacters < 1) {
    throw new Error("Story context maxCharacters must be a positive integer");
  }

  const length = () => JSON.stringify(result).length;

  // Compact entity detail before shedding useful context.
  for (const entity of result.canonicalEntities) {
    entity.mergedFromIds = [];
    entity.provenance = (entity.provenance ?? []).slice(-1);
    entity.description = (entity.description ?? "").slice(0, 240);
    entity.notes = (entity.notes ?? "").slice(0, 240);
    entity.aliases = (entity.aliases ?? []).slice(0, 12).map((value) => value.slice(0, 120));
    entity.canonicalName = (entity.canonicalName ?? "").slice(0, 120);
    entity.originalName = (entity.originalName ?? "").slice(0, 120);
    entity.preferredNarrationName = entity.preferredNarrationName?.slice(0, 120);
    if (entity.localizedNaming) {
      entity.localizedNaming = {
        ...entity.localizedNaming,
        fullName: entity.localizedNaming.fullName?.slice(0, 120),
        shortName: entity.localizedNaming.shortName?.slice(0, 120),
        notes: entity.localizedNaming.notes?.slice(0, 240),
      };
    }
    entity.aliasNarrationRules = (entity.aliasNarrationRules ?? [])
      .filter((rule) =>
        (entity.aliases ?? []).some((alias) => normalizeAliasSpelling(alias) === normalizeAliasSpelling(rule.alias)),
      )
      .slice(0, 12)
      .map((rule) => ({
        ...rule,
        alias: rule.alias.slice(0, 120),
        replacement: rule.replacement?.slice(0, 120),
      }));
    entity.status = (entity.status ?? "unknown").slice(0, 120);
  }

  // 1. Remove old timeline events
  while (length() > maxCharacters && result.entityTimeline.length) {
    result.entityTimeline.shift();
  }

  // 2. Remove canonical relationships
  while (length() > maxCharacters && result.canonicalRelationships.length) {
    result.canonicalRelationships.pop();
  }

  // 3. Remove excess minor references
  while (length() > maxCharacters && (result.minorReferences?.length ?? 0)) {
    result.minorReferences!.pop();
  }

  // Long-range recall is useful, but established names take priority.
  while (length() > maxCharacters && result.historicalRecall.length) result.historicalRecall.pop();

  // 4. Remove translation terms
  while (length() > maxCharacters && result.translationTerms.length) {
    result.translationTerms.pop();
  }

  // 5. Remove older chapter summaries
  while (length() > maxCharacters && Object.keys(result.chapterSummaries).length) {
    delete result.chapterSummaries[Object.keys(result.chapterSummaries)[0]!];
  }

  // 6. Remove legacy/category data when necessary
  if (length() > maxCharacters) {
    for (const key of [
      "characters",
      "locations",
      "factions",
      "abilities",
      "classes",
      "ranks",
      "items",
      "creatures",
      "systemTerms",
    ] as const) {
      result[key] = [] as never;
    }
    result.relationships = [];
    result.minorReferences = [];
  }

  // 7. Remove lower-priority canonical entities if still required
  while (length() > maxCharacters && result.canonicalEntities.length) {
    const removed = result.canonicalEntities.pop()!;
    result.canonicalRelationships = result.canonicalRelationships.filter(
      (item) => item.sourceEntityId !== removed.id && item.targetEntityId !== removed.id,
    );
    result.entityTimeline = result.entityTimeline.filter(
      (item) => item.entityId !== removed.id && item.relatedEntityId !== removed.id,
    );
    result.minorReferences = (result.minorReferences ?? []).filter(
      (item) => !item.parentEntityId || item.parentEntityId !== removed.id,
    );
  }
  const retainedIds = new Set(result.canonicalEntities.map((entity) => entity.id));
  result.chapterState = result.chapterState.filter((item) => retainedIds.has(item.entityId));

  while (length() > maxCharacters && result.chapterState.length) result.chapterState.pop();

  // 8. Final fallback cleanup
  if (length() > maxCharacters) {
    result.canonicalRelationships = [];
    result.entityTimeline = [];
    result.translationTerms = [];
    result.minorReferences = [];
    result.chapterSummaries = {};
    result.historicalRecall = [];
  }

  // 9. Final schema validation
  const parsed = storyBibleSchema.parse(result);
  const actual = JSON.stringify(parsed).length;
  if (actual > maxCharacters) {
    throw new Error(`Story context budget ${maxCharacters} is smaller than the minimum serializable context (${actual})`);
  }

  return parsed;
}

const recallStopwords = new Set(["about", "after", "again", "before", "chapter", "could", "from", "have", "into", "that", "their", "there", "these", "this", "those", "with", "would"]);
function recallTokens(value: string): Set<string> {
  return new Set((value.toLocaleLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []).filter((word) => !recallStopwords.has(word)).slice(0, 600));
}

function retrieveHistoricalRecall(prior: StoryBible, summaries: StoryBible["chapterSummaries"], text: string, chapter: number, selectedIds: Set<string>, mentionedIds: Set<string>): NonNullable<StoryBible["historicalRecall"]> {
  const query = recallTokens(text);
  if (!query.size && !mentionedIds.size) return [];
  const score = (candidate: string) => [...recallTokens(candidate)].reduce((total, word) => total + Number(query.has(word)), 0);
  const candidates: Array<{ score: number; item: NonNullable<StoryBible["historicalRecall"]>[number] }> = [];
  for (const event of prior.entityTimeline) {
    if (event.chapter >= chapter - 5) continue;
    const matches = score(event.summary);
    const meaningful = ["revelation", "relationship_change", "ability_gained", "ability_lost", "death", "resurrection", "rank_change", "status_change"].includes(event.type);
    if (matches < 2 && !(matches && selectedIds.has(event.entityId)) && !(meaningful && mentionedIds.has(event.entityId))) continue;
    candidates.push({ score: matches * 10 + Number(selectedIds.has(event.entityId)) + (meaningful && mentionedIds.has(event.entityId) ? 2 : 0), item: { chapter: event.chapter, kind: "event", text: event.summary.slice(0, 240), entityId: event.entityId } });
  }
  for (const [number, summary] of Object.entries(summaries)) {
    const sourceChapter = Number(number);
    if (!Number.isSafeInteger(sourceChapter) || sourceChapter < 1 || sourceChapter >= chapter - 5) continue;
    const matches = score(summary);
    if (matches < 2) continue;
    candidates.push({ score: matches * 10, item: { chapter: sourceChapter, kind: "summary", text: summary.slice(0, 240) } });
  }
  return candidates.sort((a, b) => b.score - a.score || b.item.chapter - a.item.chapter).slice(0, 6).map(({ item }) => item);
}
