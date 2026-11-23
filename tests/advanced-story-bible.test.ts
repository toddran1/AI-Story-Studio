import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { getCanonicalEntitiesPage } from "../apps/server/catalog.js";
import { emptyStoryBible, storyBibleUpdateSchema } from "../src/domain/story-bible.js";
import { atomicWriteJson } from "../src/storage/atomic-write.js";
import { storyPaths } from "../src/storage/paths.js";
import { applyCanonicalOverlay, backfillCanonicalSnapshots, findDuplicateSuggestions, mergeCanonicalEntities, restoreCanonicalEntity, suppressCanonicalEntity, undoCanonicalMerge, updateCanonicalEntity } from "../src/story-bible/canonical.js";
import { analyzeAndPersistContinuity, detectContinuityFindings, resolveContinuityFinding } from "../src/story-bible/continuity.js";
import { retrieveRelevantContext } from "../src/story-bible/retrieval.js";
import { mergeStoryBible } from "../src/story-bible/updater.js";
import { buildSceneCanonPacket } from "../src/scenes/canon-packet.js";

const named = (name: string, chapter: number, extra: Record<string, unknown> = {}) => ({ canonicalEnglishName: name, originalName: "", description: `${name} at Chapter ${chapter}`, firstSeenChapter: chapter, lastSeenChapter: chapter, ...extra });
const update = (chapter: number, value: Record<string, unknown> = {}) => storyBibleUpdateSchema.parse({ chapterSummary: `Chapter ${chapter}`, ...value });

describe("advanced Story Bible continuity", () => {
  it("keeps stable IDs, resolves aliases, preserves history, and traces provenance", () => {
    let bible = mergeStoryBible(emptyStoryBible(), update(12, { characters: [named("Su Ming", 12, { aliases: ["Xiao Ming"] }), named("Lin Yue", 12)], relationships: [{ subject: "Su Ming", object: "Lin Yue", relationship: "friend", firstSeenChapter: 12, lastSeenChapter: 12 }] }), 12);
    const id = bible.canonicalEntities.find((item) => item.canonicalName === "Su Ming")!.id;
    bible = mergeStoryBible(bible, update(147, { characters: [named("Doctor Su", 147, { aliases: ["Su Ming"], status: "Azure Sect member" })], abilities: [named("Flame Technique", 147)], relationships: [{ subject: "Su Ming", object: "Flame Technique", relationship: "uses", firstSeenChapter: 147, lastSeenChapter: 147 }], timelineEvents: [{ entity: "Su Ming", type: "ability_gained", relatedEntity: "Flame Technique", summary: "Gains Flame Technique", chapter: 147 }] }), 147);
    const su = bible.canonicalEntities.find((item) => item.id === id)!;
    expect(su.aliases).toContain("Doctor Su"); expect(su.firstAppearance).toBe(12); expect(su.lastKnownAppearance).toBe(147); expect(su.provenance.map((item) => item.chapter)).toEqual([12, 147]);
    expect(bible.entityTimeline.filter((item) => item.entityId === id).map((item) => item.type)).toEqual(expect.arrayContaining(["appearance", "status_change", "ability_gained"]));
    expect(bible.canonicalRelationships.some((item) => item.sourceEntityId === id && item.type === "uses")).toBe(true);
  });

  it("protects canonical names and supports reversible, history-preserving merges", async () => {
    const root = await mkdtemp(join(tmpdir(), "canonical-bible-")); let bible = mergeStoryBible(emptyStoryBible(), update(1, { characters: [named("Su Ming", 1), named("Doctor Su", 1)] }), 1); const [su, doctor] = bible.canonicalEntities;
    const edited = await updateCanonicalEntity(root, "demo-story", bible, su!.id, { canonicalName: "Su Ming", aliases: ["Xiao Ming", "Young Master Su"], canonicalNameLocked: true, notes: "Editor-approved spelling" }); bible = edited.bible;
    expect(bible.canonicalEntities.find((item) => item.id === su!.id)).toMatchObject({ canonicalNameLocked: true, origin: "manual", notes: "Editor-approved spelling" });
    const merged = await mergeCanonicalEntities(root, "demo-story", bible, su!.id, [doctor!.id], "Same character"); const target = merged.bible.canonicalEntities.find((item) => item.id === su!.id)!;
    expect(target.aliases).toEqual(expect.arrayContaining(["Doctor Su", "Xiao Ming"])); expect(target.mergedFromIds).toContain(doctor!.id); expect(merged.bible.entityTimeline.every((item) => item.entityId !== doctor!.id)).toBe(true);
    await undoCanonicalMerge(root, "demo-story", bible, merged.merge.id); const restored = await applyCanonicalOverlay(root, "demo-story", bible); expect(restored.bible.canonicalEntities.map((item) => item.id)).toEqual(expect.arrayContaining([su!.id, doctor!.id]));
  });

  it("keeps removed merged aliases and their narration rules removed after reload and rebuild", async () => {
    const root = await mkdtemp(join(tmpdir(), "canonical-alias-removal-"));
    const base = mergeStoryBible(emptyStoryBible(), update(1, { characters: [named("Feixue", 1, { aliases: ["Little Xue"] }), named("Luo Xiaoxue", 1, { aliases: ["Lucine", "girl"] }), named("Snow Maiden", 1)] }), 1);
    const [target, source] = base.canonicalEntities;
    source!.aliasNarrationRules = [{ alias: "Lucine", behavior: "custom", replacement: "Lucine Luo" }];
    await mergeCanonicalEntities(root, "demo-story", base, target!.id, [source!.id], "Same character");
    const edited = await updateCanonicalEntity(root, "demo-story", base, target!.id, { aliases: ["Little Xue"], aliasNarrationRules: [] });
    expect(edited.bible.canonicalEntities[0]!.aliases).toEqual(["Little Xue"]);
    for (const input of [base, edited.bible, emptyStoryBible()]) {
      const reloaded = (await applyCanonicalOverlay(root, "demo-story", input)).bible.canonicalEntities.find((entity) => entity.id === target!.id)!;
      expect(reloaded.aliases).toEqual(["Little Xue"]);
      expect(reloaded.aliasNarrationRules).toEqual([]);
    }
    await updateCanonicalEntity(root, "demo-story", base, target!.id, { aliases: [] });
    expect((await applyCanonicalOverlay(root, "demo-story", base)).bible.canonicalEntities[0]!.aliases).toEqual([]);
    const third = base.canonicalEntities.find((entity) => entity.canonicalName === "Snow Maiden")!;
    const later = await mergeCanonicalEntities(root, "demo-story", base, target!.id, [third.id], "Another identity");
    expect(later.bible.canonicalEntities.find((entity) => entity.id === target!.id)!.aliases).toEqual(["Snow Maiden"]);
    const undone = await undoCanonicalMerge(root, "demo-story", base, later.merge.id);
    expect(undone.bible.canonicalEntities.find((entity) => entity.id === target!.id)!.aliases).toEqual([]);
  });

  it("keeps an explicit no-override alias choice over a merged source custom rule", async () => {
    const root = await mkdtemp(join(tmpdir(), "canonical-alias-no-override-"));
    const base = mergeStoryBible(emptyStoryBible(), update(1, { characters: [
      named("Nong Guanghe", 1, { aliases: ["Family Head"] }),
      named("Old Patriarch Nong", 1),
    ] }), 1);
    const [target, source] = base.canonicalEntities;
    target!.aliases = ["Family Head"];
    source!.aliases = ["Family Head"];
    source!.aliasNarrationRules = [{ alias: "Family Head", behavior: "custom", replacement: "Family O.G." }];
    const merged = await mergeCanonicalEntities(root, "demo-story", base, target!.id, [source!.id], "Same person");
    const edited = await updateCanonicalEntity(root, "demo-story", merged.bible, target!.id, {
      aliasNarrationRules: [{ alias: "Family Head", behavior: "no_override" }],
    });
    expect(edited.bible.canonicalEntities.find((item) => item.id === target!.id)!.aliasNarrationRules).toEqual([
      { alias: "Family Head", behavior: "no_override" },
    ]);
    const reloaded = await applyCanonicalOverlay(root, "demo-story", base);
    expect(reloaded.bible.canonicalEntities.find((item) => item.id === target!.id)!.aliasNarrationRules).toEqual([
      { alias: "Family Head", behavior: "no_override" },
    ]);
  });

  it("keeps a protected canonical record visible when a partial rebuild omits its automatic entity", async () => {
    const root = await mkdtemp(join(tmpdir(), "canonical-bible-orphan-"));
    const complete = mergeStoryBible(emptyStoryBible(), update(4, { characters: [named("Su Qiang", 4, { originalName: "苏强" })] }), 4);
    const su = complete.canonicalEntities[0]!;
    await updateCanonicalEntity(root, "demo-story", complete, su.id, { localizedNaming: { locale: "en-US", fullName: "Barrett Sterling", usageMode: "ai_contextual" } });
    const partial = emptyStoryBible();
    const restored = await applyCanonicalOverlay(root, "demo-story", partial);
    expect(restored.bible.canonicalEntities).toEqual(expect.arrayContaining([expect.objectContaining({ id: su.id, canonicalName: "Su Qiang", originalName: "苏强", localizedNaming: expect.objectContaining({ fullName: "Barrett Sterling" }), origin: "manual" })]));
  });

  it("persists manual type corrections and reconciles incompatible standard status", async () => {
    const root = await mkdtemp(join(tmpdir(), "canonical-type-"));
    const base = mergeStoryBible(emptyStoryBible(), update(1, { locations: [named("Hundred Treasures Pavilion", 1, { originalName: "百宝阁", status: "under siege" })] }), 1);
    const entity = base.canonicalEntities[0]!;
    const result = await updateCanonicalEntity(root, "demo-story", base, entity.id, { type: "organization", preferredNarrationName: "Vega Treasures Pavilion" });
    expect(result.bible.canonicalEntities[0]).toMatchObject({ id: entity.id, type: "organization", status: "unknown", preferredNarrationName: "Vega Treasures Pavilion" });
    expect((await applyCanonicalOverlay(root, "demo-story", emptyStoryBible())).bible.canonicalEntities[0]?.type).toBe("organization");
    await expect(updateCanonicalEntity(root, "demo-story", base, entity.id, { type: "invalid" })).rejects.toThrow();
    const custom = await updateCanonicalEntity(root, "demo-story", base, entity.id, { type: "location", status: "Bound to a pocket realm" });
    expect(custom.bible.canonicalEntities[0]).toMatchObject({ type: "location", status: "Bound to a pocket realm" });
  });

  it("keeps suppression auditable and recoverable without creating a minor reference", async () => {
    const root = await mkdtemp(join(tmpdir(), "canonical-suppress-"));
    const base = mergeStoryBible(emptyStoryBible(), update(1, { characters: [named("Erroneous Hero", 1, { originalName: "错名" })] }), 1);
    const entity = base.canonicalEntities[0]!;
    await updateCanonicalEntity(root, "demo-story", base, entity.id, { preferredNarrationName: "False Name" });
    const removed = await suppressCanonicalEntity(root, "demo-story", base, entity.id, "Duplicate residue");
    expect(removed.bible.canonicalEntities).toEqual([]);
    expect(removed.bible.minorReferences).toEqual([]);
    expect(removed.overlay.suppressions[0]?.snapshot).toMatchObject({ id: entity.id, preferredNarrationName: "False Name" });
    expect((await applyCanonicalOverlay(root, "demo-story", emptyStoryBible())).bible.canonicalEntities).toEqual([]);
    const rediscovered = structuredClone(base);
    rediscovered.canonicalEntities[0]!.id = "ent_bbbbbbbbbbbbbbbbbbbbbbbb";
    expect((await applyCanonicalOverlay(root, "demo-story", rediscovered)).bible.canonicalEntities).toEqual([]);
    rediscovered.canonicalEntities[0]!.originalName = "Different original";
    expect((await applyCanonicalOverlay(root, "demo-story", rediscovered)).bible.canonicalEntities.map((item) => item.id)).toContain("ent_bbbbbbbbbbbbbbbbbbbbbbbb");
    const restored = await restoreCanonicalEntity(root, "demo-story", emptyStoryBible(), entity.id);
    expect(restored.bible.canonicalEntities[0]).toMatchObject({ id: entity.id, preferredNarrationName: "False Name" });
  });

  it("omits suppressed relationship and timeline references without altering the source snapshot", async () => {
    const root = await mkdtemp(join(tmpdir(), "canonical-suppress-links-"));
    const base = mergeStoryBible(emptyStoryBible(), update(1, { characters: [named("Hero", 1), named("False Hero", 1)], relationships: [{ subject: "Hero", object: "False Hero", relationship: "knows", firstSeenChapter: 1, lastSeenChapter: 1 }] }), 1);
    const removedId = base.canonicalEntities.find((item) => item.canonicalName === "False Hero")!.id;
    const originalRelationshipCount = base.canonicalRelationships.length;
    const result = await suppressCanonicalEntity(root, "demo-story", base, removedId, "Incorrect identity");
    expect(result.bible.canonicalRelationships.every((item) => item.sourceEntityId !== removedId && item.targetEntityId !== removedId)).toBe(true);
    expect(result.bible.entityTimeline.every((item) => item.entityId !== removedId && item.relatedEntityId !== removedId)).toBe(true);
    expect(base.canonicalRelationships).toHaveLength(originalRelationshipCount);
  });

  it("removes a duplicate canonical record while preserving its name as another entity's alias", async () => {
    const root = await mkdtemp(join(tmpdir(), "canonical-alias-suppress-"));
    const base = mergeStoryBible(emptyStoryBible(), update(1, { characters: [named("Hades", 1), named("Nether King", 1)] }), 1);
    const hades = base.canonicalEntities.find((item) => item.canonicalName === "Hades")!;
    const duplicate = base.canonicalEntities.find((item) => item.canonicalName === "Nether King")!;
    await updateCanonicalEntity(root, "demo-story", base, hades.id, { aliases: ["Nether King"] });
    const removed = await suppressCanonicalEntity(root, "demo-story", base, duplicate.id, "Duplicate alias of Hades");
    expect(removed.bible.canonicalEntities.map((item) => item.id)).toEqual([hades.id]);
    expect(removed.bible.canonicalEntities[0]?.aliases).toContain("Nether King");
  });

  it("merges a reviewed narration duplicate without turning its rendering into a story alias", async () => {
    const root = await mkdtemp(join(tmpdir(), "narration-duplicate-merge-"));
    const base = mergeStoryBible(emptyStoryBible(), update(1, { characters: [named("Luo Xiaoxue", 1, { originalName: "罗小雪" }), named("Asher", 1)] }), 1);
    const target = base.canonicalEntities.find((item) => item.canonicalName === "Luo Xiaoxue")!;
    target.preferredNarrationName = "Lucine Luo";
    const source = { ...structuredClone(target), id: "ent_aaaaaaaaaaaaaaaaaaaaaaaa", canonicalName: "Lucine Luo", originalName: "", preferredNarrationName: undefined, aliases: [], firstAppearance: 2, lastKnownAppearance: 2, provenance: [{ chapter: 2, kind: "extraction" as const, origin: "automatic" as const }] };
    base.canonicalEntities.push(source);
    const asher = base.canonicalEntities.find((item) => item.canonicalName === "Asher")!;
    base.canonicalRelationships.push({ id: "rel_aaaaaaaaaaaaaaaaaaaaaaaa", sourceEntityId: source.id, targetEntityId: asher.id, type: "ally", startChapter: 2, state: "current", provenance: [], locked: false, origin: "automatic" });
    const merged = await mergeCanonicalEntities(root, "demo-story", base, target.id, [source.id], "Reviewed narration duplicate", { kind: "narration_rendering_duplicate" });
    expect(merged.merge.kind).toBe("narration_rendering_duplicate");
    const survivor = merged.bible.canonicalEntities.find((item) => item.id === target.id)!;
    expect(merged.bible.canonicalEntities).toHaveLength(2);
    expect(survivor.canonicalName).toBe("Luo Xiaoxue");
    expect(survivor.preferredNarrationName).toBe("Lucine Luo");
    expect(survivor.aliases).not.toContain("Lucine Luo");
    expect(survivor.mergedFromIds).toContain(source.id);
    expect(survivor.provenance.some((item) => item.chapter === 2)).toBe(true);
    expect(merged.bible.canonicalRelationships.some((item) => item.sourceEntityId === target.id && item.targetEntityId === asher.id)).toBe(true);
  });

  it("requires resolving incompatible manual narration names before a merge", async () => {
    const root = await mkdtemp(join(tmpdir(), "canonical-merge-names-"));
    const base = mergeStoryBible(emptyStoryBible(), update(1, { characters: [named("Alpha Hero", 1), named("Beta Hero", 1)] }), 1);
    const [target, source] = base.canonicalEntities;
    await updateCanonicalEntity(root, "demo-story", base, target!.id, { preferredNarrationName: "Vega" });
    await updateCanonicalEntity(root, "demo-story", base, source!.id, { preferredNarrationName: "Orion" });
    await expect(mergeCanonicalEntities(root, "demo-story", base, target!.id, [source!.id], "Same identity")).rejects.toThrow(/Conflicting narration naming/);
    await updateCanonicalEntity(root, "demo-story", base, source!.id, { preferredNarrationName: null });
    const merged = await mergeCanonicalEntities(root, "demo-story", base, target!.id, [source!.id], "Same identity");
    expect(merged.bible.canonicalEntities.find((item) => item.id === target!.id)?.preferredNarrationName).toBe("Vega");
  });

  it("surfaces identical canonical labels across entity types for review", () => {
    const base = mergeStoryBible(emptyStoryBible(), update(1, { characters: [named("Hundred Treasures Pavilion", 1)] }), 1);
    const entities = [base.canonicalEntities[0]!, { ...base.canonicalEntities[0]!, id: "ent_aaaaaaaaaaaaaaaaaaaaaaaa", type: "organization" as const }];
    expect(findDuplicateSuggestions(entities)).toEqual(expect.arrayContaining([expect.objectContaining({ recommendation: "needs_review" })]));
  });

  it("resolves chained merge references and rejects merge cycles", async () => {
    const root = await mkdtemp(join(tmpdir(), "canonical-chain-")); const base = mergeStoryBible(emptyStoryBible(), update(1, { characters: [named("Alpha", 1), named("Beta", 1), named("Gamma", 1)], relationships: [{ subject: "Alpha", object: "Beta", relationship: "ally", firstSeenChapter: 1, lastSeenChapter: 1 }] }), 1); const [alpha, beta, gamma] = base.canonicalEntities;
    await mergeCanonicalEntities(root, "demo-story", base, beta!.id, [alpha!.id], "First merge"); const chained = await mergeCanonicalEntities(root, "demo-story", base, gamma!.id, [beta!.id], "Second merge");
    expect(chained.bible.canonicalEntities.map((item) => item.id)).toEqual([gamma!.id]); expect(chained.bible.canonicalRelationships[0]).toMatchObject({ sourceEntityId: gamma!.id, targetEntityId: gamma!.id });
    const cycleRoot = await mkdtemp(join(tmpdir(), "canonical-cycle-")); await mergeCanonicalEntities(cycleRoot, "demo-story", base, beta!.id, [alpha!.id], "A to B"); await expect(mergeCanonicalEntities(cycleRoot, "demo-story", base, alpha!.id, [beta!.id], "B to A")).rejects.toThrow(/cycle/);
  });

  it("preserves a merge source and its references while the destination is absent", async () => {
    const root = await mkdtemp(join(tmpdir(), "canonical-missing-target-"));
    const base = mergeStoryBible(emptyStoryBible(), update(1, { characters: [named("Alpha", 1), named("Beta", 1)], relationships: [{ subject: "Alpha", object: "Beta", relationship: "ally", firstSeenChapter: 1, lastSeenChapter: 1 }] }), 1);
    const [alpha, beta] = base.canonicalEntities;
    await mergeCanonicalEntities(root, "demo-story", base, beta!.id, [alpha!.id], "Same person");
    const partial = structuredClone(base); partial.canonicalEntities = [alpha!];
    const result = await applyCanonicalOverlay(root, "demo-story", partial);
    expect(result.bible.canonicalEntities.map((entity) => entity.id)).toContain(alpha!.id);
    expect(result.bible.canonicalRelationships[0]?.sourceEntityId).toBe(alpha!.id);
    expect(result.bible.entityTimeline.some((event) => event.entityId === alpha!.id)).toBe(true);
  });

  it("backfills legacy protected records and allows editing their recovered snapshots", async () => {
    const root = await mkdtemp(join(tmpdir(), "canonical-legacy-"));
    const base = mergeStoryBible(emptyStoryBible(), update(4, { characters: [named("Su Qiang", 4, { originalName: "苏强" })] }), 4);
    const id = base.canonicalEntities[0]!.id;
    await atomicWriteJson(storyPaths(root, "demo-story", 1).bibleCanonicalManual, { version: 1, overrides: { [id]: { preferredNarrationName: "Barrett Sterling", updatedAt: new Date().toISOString() } }, merges: [] });
    expect(await backfillCanonicalSnapshots(root, "demo-story", base)).toBe(1);
    expect(await backfillCanonicalSnapshots(root, "demo-story", base)).toBe(0);
    const result = await updateCanonicalEntity(root, "demo-story", emptyStoryBible(), id, { notes: "Recovered record" });
    expect(result.bible.canonicalEntities[0]).toMatchObject({ id, preferredNarrationName: "Barrett Sterling", notes: "Recovered record" });
  });

  it("learns aliases and provenance while canonical records are locked", () => {
    let bible = mergeStoryBible(emptyStoryBible(), update(1, { characters: [named("Su Ming", 1), named("Lin Yue", 1)], relationships: [{ subject: "Su Ming", object: "Lin Yue", relationship: "friend", firstSeenChapter: 1, lastSeenChapter: 1, locked: true }] }), 1); const su = bible.canonicalEntities.find((item) => item.canonicalName === "Su Ming")!; su.canonicalNameLocked = true;
    bible = mergeStoryBible(bible, update(2, { characters: [named("Doctor Su", 2, { aliases: ["Su Ming"] })], relationships: [{ subject: "Su Ming", object: "Lin Yue", relationship: "friend", firstSeenChapter: 2, lastSeenChapter: 2 }] }), 2);
    expect(bible.canonicalEntities.find((item) => item.id === su.id)?.aliases).toContain("Doctor Su"); expect(bible.canonicalRelationships[0]?.provenance.map((item) => item.chapter)).toEqual([1, 2]);
  });

  it("suggests deterministic duplicates but never merges them automatically", () => { const bible = mergeStoryBible(emptyStoryBible(), update(1, { characters: [named("Su Ming", 1), named("Doctor Su", 1)] }), 1); const suggestions = findDuplicateSuggestions(bible.canonicalEntities); expect(suggestions[0]).toMatchObject({ confidence: .78, entities: [{ name: "Su Ming" }, { name: "Doctor Su" }] }); expect(bible.canonicalEntities).toHaveLength(2); });

  it("detects status, location, relationship, identity, and ownership conflicts", () => {
    let bible = mergeStoryBible(emptyStoryBible(), update(12, { characters: [named("Su Ming", 12), named("Lin Yue", 12)], relationships: [{ subject: "Su Ming", object: "Lin Yue", relationship: "friend", firstSeenChapter: 12, lastSeenChapter: 12 }] }), 12);
    bible = mergeStoryBible(bible, update(402, { characters: [named("Elder Han", 402)], timelineEvents: [{ entity: "Elder Han", type: "death", summary: "Elder Han dies", status: "dead", chapter: 402 }] }), 402);
    bible = mergeStoryBible(bible, update(418, { characters: [named("Elder Han", 418)] }), 418);
    bible = mergeStoryBible(bible, update(930, { characters: [named("Doctor Su", 930)] }), 930);
    bible = mergeStoryBible(bible, update(1204, { timelineEvents: [{ entity: "Su Ming", relatedEntity: "Lin Yue", type: "relationship_change", summary: "Su Ming claims he has never met Lin Yue", chapter: 1204 }] }), 1204);
    const types = detectContinuityFindings(bible).map((item) => item.type); expect(types).toEqual(expect.arrayContaining(["status_conflict", "relationship_conflict"]));
    expect(findDuplicateSuggestions(bible.canonicalEntities).some((item) => item.entities.some((entity) => entity.name === "Doctor Su"))).toBe(true);
  });

  it("reports one reviewable post-death finding per death episode", () => {
    let bible = mergeStoryBible(emptyStoryBible(), update(1, { characters: [named("Elder Han", 1)], timelineEvents: [{ entity: "Elder Han", type: "death", summary: "Elder Han dies", chapter: 1 }] }), 1);
    for (const chapter of [2, 3, 4]) bible = mergeStoryBible(bible, update(chapter, { characters: [named("Elder Han", chapter)] }), chapter);
    const findings = detectContinuityFindings(bible).filter((item) => item.type === "status_conflict");
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ severity: "warning", chapters: [1, 2] });
  });

  it("adds a cited current-state brief without using future facts", () => {
    let bible = mergeStoryBible(emptyStoryBible(), update(1, { characters: [named("Elder Han", 1)], timelineEvents: [{ entity: "Elder Han", type: "location", summary: "At the eastern gate", chapter: 1 }] }), 1);
    bible = mergeStoryBible(bible, update(2, { timelineEvents: [{ entity: "Elder Han", type: "death", summary: "Elder Han dies", chapter: 2 }] }), 2);
    const earlier = retrieveRelevantContext(bible, "Elder Han", 2);
    expect(earlier.chapterState?.[0]).toMatchObject({ location: "At the eastern gate", evidenceChapters: [1] });
    expect(earlier.chapterState?.[0]?.status).not.toBe("recorded dead");
    const later = retrieveRelevantContext(bible, "Elder Han", 3);
    expect(later.chapterState?.[0]).toMatchObject({ status: "recorded dead", location: "At the eastern gate", evidenceChapters: [2, 1] });
  });

  it("recalls a relevant old event after it leaves the recent-summary window", () => {
    let bible = mergeStoryBible(emptyStoryBible(), update(1, { characters: [named("Elder Han", 1)], timelineEvents: [{ entity: "Elder Han", type: "revelation", summary: "Elder Han hid the silver compass in the old tower", chapter: 1 }] }), 1);
    for (let chapter = 2; chapter <= 8; chapter++) bible = mergeStoryBible(bible, update(chapter, { chapterSummary: `Routine travel ${chapter}` }), chapter);
    const context = retrieveRelevantContext(bible, "The silver compass was found near the old tower.", 9);
    expect(context.historicalRecall).toContainEqual(expect.objectContaining({ chapter: 1, kind: "event", text: expect.stringContaining("silver compass") }));
    expect(context.chapterSummaries["1"]).toBeUndefined();
  });

  it("recalls a cited old event when the new chapter names the character in Chinese", () => {
    const bible = mergeStoryBible(emptyStoryBible(), update(1, { characters: [named("Elder Han", 1, { originalName: "韩长老" })], timelineEvents: [{ entity: "Elder Han", type: "revelation", summary: "Elder Han learned the sealed gate's secret", chapter: 1 }] }), 1);
    const context = retrieveRelevantContext(bible, "韩长老回来了。", 100);
    expect(context.historicalRecall).toContainEqual(expect.objectContaining({ chapter: 1, kind: "event", text: expect.stringContaining("sealed gate") }));
  });

  it("supplies scene planning with beat-specific, dated canon", () => {
    const bible = mergeStoryBible(emptyStoryBible(), update(1, { characters: [named("Elder Han", 1), named("Lin Yue", 1)], timelineEvents: [{ entity: "Elder Han", type: "location", summary: "Elder Han entered the old tower", chapter: 1 }] }), 1);
    const context = retrieveRelevantContext(bible, "Elder Han entered.\n\nLin Yue waited.", 2);
    const packet = JSON.parse(buildSceneCanonPacket(context, "Elder Han entered.\n\nLin Yue waited.", 1)!);
    expect(packet).toHaveLength(2);
    expect(packet[0].entities[0]).toMatchObject({ name: "Elder Han", state: { location: "Elder Han entered the old tower", evidenceChapters: [1] } });
    expect(packet[1].entities[0].name).toBe("Lin Yue");
    const longNarration = [...Array.from({ length: 19 }, (_, index) => `Quiet passage ${index}.`), "Elder Han returns."].join("\n\n");
    const finalBeat = JSON.parse(buildSceneCanonPacket(context, longNarration, 1)!);
    expect(finalBeat).toContainEqual(expect.objectContaining({ beat: 20 }));
  });

  it("persists dismissals and keeps them after relevant re-analysis", async () => {
    const root = await mkdtemp(join(tmpdir(), "continuity-review-")); let bible = mergeStoryBible(emptyStoryBible(), update(1, { characters: [named("Elder Han", 1)], timelineEvents: [{ entity: "Elder Han", type: "death", summary: "Dies", status: "dead", chapter: 1 }] }), 1); bible = mergeStoryBible(bible, update(2, { characters: [named("Elder Han", 2)] }), 2);
    const first = await analyzeAndPersistContinuity(root, "demo-story", bible, 2); const finding = first.document.findings[0]!; await resolveContinuityFinding(root, "demo-story", finding.id, "dismissed", "Reported death was a disguise"); const again = await analyzeAndPersistContinuity(root, "demo-story", bible, 2); expect(again.document.findings[0]).toMatchObject({ status: "dismissed", resolutionNote: "Reported death was a disguise" });
  });

  it("carries a legacy post-death dismissal into the grouped finding", async () => {
    const root = await mkdtemp(join(tmpdir(), "continuity-legacy-review-"));
    let bible = mergeStoryBible(emptyStoryBible(), update(1, { characters: [named("Elder Han", 1)], timelineEvents: [{ entity: "Elder Han", type: "death", summary: "Dies", chapter: 1 }] }), 1);
    bible = mergeStoryBible(bible, update(2, { characters: [named("Elder Han", 2)] }), 2);
    const first = await analyzeAndPersistContinuity(root, "demo-story", bible, 2);
    const legacy = { ...first.document, findings: first.document.findings.map((item) => ({ ...item, id: `ctf_${"f".repeat(24)}`, status: "dismissed" as const, resolutionNote: "A flashback" })) };
    await atomicWriteJson(storyPaths(root, "demo-story", 1).continuityReview, legacy);
    const next = await analyzeAndPersistContinuity(root, "demo-story", bible, 2);
    expect(next.document.findings).toHaveLength(1);
    expect(next.document.findings[0]).toMatchObject({ status: "dismissed", resolutionNote: "A flashback" });
  });

  it("paginates and searches large canonical indexes by alias or localized name", async () => { const root = await mkdtemp(join(tmpdir(), "bible-page-")); const characters = Array.from({ length: 125 }, (_, index) => named(`Character ${String(index + 1).padStart(3, "0")}`, 1, { aliases: index === 77 ? ["The Archivist"] : [] })); const bible = mergeStoryBible(emptyStoryBible(), update(1, { characters }), 1); bible.canonicalEntities[77]!.localizedNaming = { locale: "en-US", fullName: "Amelia Vale", shortName: "Amelia", usageMode: "ai_contextual" }; await atomicWriteJson(storyPaths(root, "demo-story", 1).bible, bible); const page = await getCanonicalEntitiesPage(root, "demo-story", { page: 2, pageSize: 50, type: "character", sort: "name" }); expect(page).toMatchObject({ page: 2, pages: 3, total: 125 }); expect(page.items).toHaveLength(50); const search = await getCanonicalEntitiesPage(root, "demo-story", { page: 1, pageSize: 10, query: "archivist" }); expect(search.items).toHaveLength(1); expect(search.items[0]?.aliases).toContain("The Archivist"); const localized = await getCanonicalEntitiesPage(root, "demo-story", { page: 1, pageSize: 10, query: "Amelia Vale" }); expect(localized.items[0]?.localizedNaming?.shortName).toBe("Amelia"); });

  it("matches multi-word queries token-by-token against the combined searchable text", async () => {
    const root = await mkdtemp(join(tmpdir(), "bible-tokens-"));
    const bible = mergeStoryBible(emptyStoryBible(), update(1, { characters: [named("Qain Yi", 1, { aliases: ["Sword Saint"] }), named("Qain Luo", 1), named("Yi Chen", 1)] }), 1);
    await atomicWriteJson(storyPaths(root, "demo-story", 1).bible, bible);
    const both = await getCanonicalEntitiesPage(root, "demo-story", { page: 1, pageSize: 10, query: "Qain Yi" });
    expect(both.items.map((item) => item.canonicalName)).toEqual(["Qain Yi"]);
    const acrossFields = await getCanonicalEntitiesPage(root, "demo-story", { page: 1, pageSize: 10, query: "qain sword" });
    expect(acrossFields.items.map((item) => item.canonicalName)).toEqual(["Qain Yi"]);
    const missing = await getCanonicalEntitiesPage(root, "demo-story", { page: 1, pageSize: 10, query: "qainyi" });
    expect(missing.items).toHaveLength(0);
  });

  it("serves the atomic Story Bible snapshot without replaying malformed chapter history", async () => { const root = await mkdtemp(join(tmpdir(), "bible-snapshot-")); const bible = mergeStoryBible(emptyStoryBible(), update(1, { characters: [named("Snapshot Hero", 1)] }), 1); const paths = storyPaths(root, "demo-story", 1); await atomicWriteJson(paths.bible, bible); await atomicWriteJson(paths.bibleUpdate, { malformed: true }); const page = await getCanonicalEntitiesPage(root, "demo-story", { page: 1, pageSize: 10 }); expect(page.items[0]?.canonicalName).toBe("Snapshot Hero"); });

  it("retrieves bounded relevant context from a synthetic 1,600-chapter history", () => {
    let bible = emptyStoryBible();
    for (let chapter = 1; chapter <= 1600; chapter++) bible = mergeStoryBible(bible, update(chapter, { characters: [named(chapter % 2 ? "Su Ming" : "Doctor Su", chapter, { aliases: [chapter % 2 ? "Doctor Su" : "Su Ming"] })], relationships: chapter === 147 ? [{ subject: "Su Ming", object: "Azure Sect", relationship: "member of", firstSeenChapter: chapter, lastSeenChapter: chapter }] : chapter === 612 ? [{ subject: "Su Ming", object: "Azure Sect", relationship: "member of", firstSeenChapter: chapter, lastSeenChapter: chapter, endChapter: chapter, state: "historical" }] : [] }), chapter);
    const context = retrieveRelevantContext(bible, "Doctor Su remembers Azure Sect.", 1601, { maxEntities: 8, maxTimelineEvents: 12, maxCharacters: 7000 }); const su = context.canonicalEntities.find((item) => item.canonicalName === "Su Ming");
    expect(su?.lastKnownAppearance).toBe(1600); expect(context.canonicalEntities.length).toBeLessThanOrEqual(8); expect(context.entityTimeline.length).toBeLessThanOrEqual(12); expect(JSON.stringify(context).length).toBeLessThanOrEqual(7000);
  });

  it("enforces a small context character budget even with oversized entity fields", () => { let bible = mergeStoryBible(emptyStoryBible(), update(1, { characters: [named("Verbose Hero", 1, { aliases: Array.from({ length: 50 }, (_, index) => `Hero Alias ${index}`), description: "x".repeat(9000) })] }), 1); const context = retrieveRelevantContext(bible, "Verbose Hero", 2, { maxCharacters: 1000 }); expect(JSON.stringify(context).length).toBeLessThanOrEqual(1000); });
});
