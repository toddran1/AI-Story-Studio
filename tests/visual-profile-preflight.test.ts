import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { generateStoredArtwork } from "../src/artwork/generator.js";
import { canonicalEntitySchema, emptyStoryBible } from "../src/domain/story-bible.js";
import { updateCanonicalEntity, loadStoryBibleWithCanonicalOverlay } from "../src/story-bible/canonical.js";
import { getVisualProfile, updateVisualProfile } from "../src/visual-canon/profiles.js";
import { inspectArtworkVisualPreflight } from "../src/visual-canon/preflight.js";
import { sceneManifestSchema } from "../src/scenes/types.js";
import { atomicWriteJson } from "../src/storage/atomic-write.js";
import { storyPaths } from "../src/storage/paths.js";
import { testStory } from "./helpers.js";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");

const characterId = "ent_111111111111111111111111";
const locationId = "ent_222222222222222222222222";
const now = "2026-01-01T00:00:00.000Z";
const roots: string[] = [];

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "visual-preflight-")); roots.push(root);
  const story = testStory(); const paths = storyPaths(root, story.slug, 1);
  await atomicWriteJson(paths.bible, { ...emptyStoryBible(), canonicalEntities: [
    canonicalEntitySchema.parse({ id: characterId, type: "character", canonicalName: "Mara", aliases: [], description: "A young astronomer.", firstAppearance: 1, lastKnownAppearance: 1 }),
    canonicalEntitySchema.parse({ id: locationId, type: "location", canonicalName: "Old Observatory", aliases: [], description: "A brass-domed observatory.", firstAppearance: 1, lastKnownAppearance: 1 }),
  ] });
  await atomicWriteJson(paths.scenesManifest, sceneManifestSchema.parse({ version: 1, chapter: 1, durationSeconds: 20, planningFingerprint: "scene-plan", planner: { provider: "test", model: "test", promptVersion: "1" }, createdAt: now, updatedAt: now, scenes: [
    { id: "scene-001", summary: "Mara enters.", startSeconds: 0, endSeconds: 10, characters: ["Mara"], location: "Old Observatory", visualPrompt: "Mara under the brass telescope", importance: "major", artwork: {} },
    { id: "scene-002", summary: "Mara studies the sky.", startSeconds: 10, endSeconds: 20, characters: ["Mara"], location: "Old Observatory", visualPrompt: "Mara sees stars", importance: "standard", artwork: {} },
  ] }));
  return { root, story, paths };
}

afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

describe("Artwork Visual Profile Preflight", () => {
  it("accepts approved partial character and location profiles while leaving omitted fields unset", async () => {
    const { root, story } = await fixture();
    await updateVisualProfile(root, story.slug, characterId, { character: { hairColor: "ink black", eyeColor: "smoky gray" } });
    const draft = await inspectArtworkVisualPreflight({ root, slug: story.slug, chapters: [1] });
    expect(draft.requiresDecision).toEqual(expect.arrayContaining([expect.objectContaining({ entityId: characterId, state: "draft_profile" })]));
    await updateVisualProfile(root, story.slug, characterId, { status: "approved" });
    await updateVisualProfile(root, story.slug, locationId, { visualType: "location", location: { architecture: "brass dome" }, status: "approved" });
    const approved = await inspectArtworkVisualPreflight({ root, slug: story.slug, chapters: [1] });
    expect(approved.ready).toBe(true);
    expect(approved.requiresDecision).toEqual([]);
    expect(approved.entities.map((entity) => entity.state)).toEqual(["approved_profile", "approved_profile"]);
    expect((await getVisualProfile(root, story.slug, characterId))?.character?.skinTone).toBeUndefined();
  });
  it("deduplicates visually present canonical entities and blocks missing or draft profiles without provider work", async () => {
    const { root, story } = await fixture();
    const preflight = await inspectArtworkVisualPreflight({ root, slug: story.slug, chapters: [1] });
    expect(preflight.ready).toBe(false);
    expect(preflight.entities).toEqual(expect.arrayContaining([
      expect.objectContaining({ entityId: characterId, state: "missing_profile", affectedSceneIds: ["1:scene-001", "1:scene-002"] }),
      expect.objectContaining({ entityId: locationId, state: "missing_profile", affectedSceneIds: ["1:scene-001", "1:scene-002"] }),
    ]));
    await updateVisualProfile(root, story.slug, characterId, { visualType: "character" });
    const drafted = await inspectArtworkVisualPreflight({ root, slug: story.slug, chapters: [1] });
    expect(drafted.entities.find((entity) => entity.entityId === characterId)).toMatchObject({ state: "draft_profile" });
  });

  it("blocks repeated named cast and conflicting prop aliases without treating ownership as visibility", async () => {
    const { root, story, paths } = await fixture();
    const telescopeId = "ent_333333333333333333333333";
    const bible = await loadStoryBibleWithCanonicalOverlay(root, story.slug);
    bible.canonicalEntities.find(entity => entity.id === characterId)!.aliases.push("Mara Vale");
    bible.canonicalEntities.push(canonicalEntitySchema.parse({
      id: telescopeId, type: "item", canonicalName: "Pocket Telescope", aliases: ["Spyglass"],
      firstAppearance: 1, lastKnownAppearance: 1,
    }));
    await atomicWriteJson(paths.bible, bible);
    const manifest = sceneManifestSchema.parse(JSON.parse(await readFile(paths.scenesManifest, "utf8")));
    manifest.scenes[0]!.characters = ["Mara", "Mara Vale", "Student", "Student"];
    manifest.scenes[0]!.visualChanges = { characters: [{
      name: "Mara", op: "update",
      set: { visibleEquipment: [telescopeId], concealedItems: ["Spyglass"] },
    }] };
    manifest.scenes[1]!.visualChanges = { characters: [{
      name: "Mara", op: "update", set: { carriedItems: ["Spyglass"], concealedItems: ["Spyglass"] },
    }] };
    await atomicWriteJson(paths.scenesManifest, manifest);
    const request = { root, slug: story.slug, chapters: [1], allowUnprofiledEntityIds: [characterId, locationId, telescopeId] };
    const report = await inspectArtworkVisualPreflight(request);
    expect(report).toMatchObject({ ready: false, requiresDecision: [], sceneIssues: [
      { sceneId: "scene-001", chapter: 1, kind: "duplicate_cast", message: expect.stringContaining("Mara Vale") },
      { sceneId: "scene-001", chapter: 1, kind: "prop_visibility", message: expect.stringContaining("Pocket Telescope") },
    ] });
    expect(await inspectArtworkVisualPreflight({ ...request, sceneId: "scene-002" })).toMatchObject({ ready: true, sceneIssues: [] });

    await atomicWriteJson(paths.chapterMeta, { chapter: 1, sourceLanguage: story.sourceLanguage, outputLanguage: story.outputLanguage, counts: { originalCharacters: 1, englishWords: 1, narrationWords: 1 }, createdAt: now, updatedAt: now, stages: { ingestion: { status: "complete", fingerprint: "a", outputFingerprint: "a" }, translation: { status: "complete", fingerprint: "b", outputFingerprint: "b" }, narration: { status: "complete", fingerprint: "c", outputFingerprint: "c" }, qa: { status: "complete", fingerprint: "d", outputFingerprint: "d" }, storyBible: { status: "complete", fingerprint: "e", outputFingerprint: "e" }, tts: { status: "pending" } } });
    let calls = 0;
    const provider = { name: story.artwork.provider, version: "test", validateConfiguration: async () => { calls++; }, generate: async () => { calls++; return { data: PNG, mimeType: "image/png" as const }; } };
    await expect(generateStoredArtwork({ root, story, chapter: 1, provider, allowUnprofiledEntityIds: request.allowUnprofiledEntityIds }))
      .rejects.toThrow(/scene-001.*Mara Vale.*Pocket Telescope/);
    expect(calls).toBe(0);
  });

  it("uses approved profiles first, permits one-time fallback without persistence, and respects persistent skip", async () => {
    const { root, story } = await fixture();
    await updateVisualProfile(root, story.slug, characterId, { visualType: "character", status: "approved", appearance: "A sharp-eyed astronomer." });
    const oneTime = await inspectArtworkVisualPreflight({ root, slug: story.slug, chapters: [1], allowUnprofiledEntityIds: [locationId] });
    expect(oneTime.ready).toBe(true);
    expect(oneTime.entities.find((entity) => entity.entityId === characterId)).toMatchObject({ state: "approved_profile" });
    expect((await loadStoryBibleWithCanonicalOverlay(root, story.slug)).canonicalEntities.find((entity) => entity.id === locationId)?.visualProfilePolicy).toBeUndefined();
    const base = await loadStoryBibleWithCanonicalOverlay(root, story.slug, { includeCanonicalOverlay: false });
    await updateCanonicalEntity(root, story.slug, base, locationId, { visualProfilePolicy: { mode: "skip" } });
    const skipped = await inspectArtworkVisualPreflight({ root, slug: story.slug, chapters: [1] });
    expect(skipped.ready).toBe(true);
    expect(skipped.entities.find((entity) => entity.entityId === locationId)).toMatchObject({ state: "skip_profile", policy: "skip" });
  });

  it("does not let a stale skip suppress a newly approved profile", async () => {
    const { root, story } = await fixture();
    const base = await loadStoryBibleWithCanonicalOverlay(root, story.slug, { includeCanonicalOverlay: false });
    await updateCanonicalEntity(root, story.slug, base, characterId, { visualProfilePolicy: { mode: "skip" } });
    await updateVisualProfile(root, story.slug, characterId, { visualType: "character", status: "approved", appearance: "Mara's established profile." });
    const preflight = await inspectArtworkVisualPreflight({ root, slug: story.slug, chapters: [1], allowUnprofiledEntityIds: [locationId] });
    expect(preflight.entities.find((entity) => entity.entityId === characterId)).toMatchObject({ state: "approved_profile" });
  });

  it("rejects generation before an image provider can be called when a decision is unresolved", async () => {
    const { root, story, paths } = await fixture();
    await atomicWriteJson(paths.chapterMeta, { chapter: 1, sourceLanguage: story.sourceLanguage, outputLanguage: story.outputLanguage, counts: { originalCharacters: 1, englishWords: 1, narrationWords: 1 }, createdAt: now, updatedAt: now, stages: { ingestion: { status: "complete", fingerprint: "a", outputFingerprint: "a" }, translation: { status: "complete", fingerprint: "b", outputFingerprint: "b" }, narration: { status: "complete", fingerprint: "c", outputFingerprint: "c" }, qa: { status: "complete", fingerprint: "d", outputFingerprint: "d" }, storyBible: { status: "complete", fingerprint: "e", outputFingerprint: "e" }, tts: { status: "pending" } } });
    let calls = 0;
    const provider = { name: story.artwork.provider, version: "test", validateConfiguration: async () => { calls++; }, generate: async () => { calls++; return { data: Buffer.from("png"), mimeType: "image/png" as const }; } };
    await expect(generateStoredArtwork({ root, story, chapter: 1, provider })).rejects.toThrow("Visual Profile Check required");
    expect(calls).toBe(0);
  });

  it("does not require a profile decision for artwork that can be reused, but does when forced", async () => {
    const { root, story, paths } = await fixture();
    await atomicWriteJson(paths.chapterMeta, { chapter: 1, sourceLanguage: story.sourceLanguage, outputLanguage: story.outputLanguage, counts: { originalCharacters: 1, englishWords: 1, narrationWords: 1 }, createdAt: now, updatedAt: now, stages: { ingestion: { status: "complete", fingerprint: "a", outputFingerprint: "a" }, translation: { status: "complete", fingerprint: "b", outputFingerprint: "b" }, narration: { status: "complete", fingerprint: "c", outputFingerprint: "c" }, qa: { status: "complete", fingerprint: "d", outputFingerprint: "d" }, storyBible: { status: "complete", fingerprint: "e", outputFingerprint: "e" }, tts: { status: "pending" } } });
    let calls = 0;
    const provider = { name: story.artwork.provider, version: "test", validateConfiguration: async () => {}, generate: async () => { calls++; return { data: PNG, mimeType: "image/png" as const }; } };
    await generateStoredArtwork({ root, story, chapter: 1, provider, allowUnprofiledEntityIds: [characterId, locationId] });
    const reused = await generateStoredArtwork({ root, story, chapter: 1, provider });
    expect(reused).toMatchObject({ generated: 0, reused: 2 });
    expect(calls).toBe(2);
    await expect(generateStoredArtwork({ root, story, chapter: 1, provider, sceneId: "scene-001", force: true })).rejects.toThrow("Visual Profile Check required");
  });

  it("does not ask for profiles for context-only ability and organization IDs", async () => {
    const { root, story, paths } = await fixture();
    const abilityId = "ent_333333333333333333333333";
    const organizationId = "ent_444444444444444444444444";
    const raw = sceneManifestSchema.parse(JSON.parse(await readFile(paths.scenesManifest, "utf8")));
    raw.scenes[0]!.characters = []; raw.scenes[0]!.location = undefined; raw.scenes[0]!.entityIds = [abilityId, organizationId];
    await atomicWriteJson(paths.scenesManifest, raw);
    const bible = await loadStoryBibleWithCanonicalOverlay(root, story.slug);
    bible.canonicalEntities.push(
      canonicalEntitySchema.parse({ id: abilityId, type: "ability", canonicalName: "Star Sight", aliases: [], description: "A magical ability.", firstAppearance: 1, lastKnownAppearance: 1 }),
      canonicalEntitySchema.parse({ id: organizationId, type: "organization", canonicalName: "Astral Society", aliases: [], description: "A scholarly group.", firstAppearance: 1, lastKnownAppearance: 1 }),
    );
    await atomicWriteJson(paths.bible, bible);
    const preflight = await inspectArtworkVisualPreflight({ root, slug: story.slug, chapters: [1], sceneId: "scene-001" });
    expect(preflight).toMatchObject({ ready: true, entities: [] });
  });
  it("recognizes a visible creature concept as a creature profile candidate", async () => {
    const { root, story, paths } = await fixture();
    const creatureId = "ent_555555555555555555555555";
    const raw = sceneManifestSchema.parse(JSON.parse(await readFile(paths.scenesManifest, "utf8")));
    raw.scenes[0]!.entityIds = [creatureId];
    await atomicWriteJson(paths.scenesManifest, raw);
    const bible = await loadStoryBibleWithCanonicalOverlay(root, story.slug);
    bible.canonicalEntities.push(canonicalEntitySchema.parse({ id: creatureId, type: "concept", sourceBucket: "creatures", canonicalName: "Ash Wolf", aliases: [], description: "A beast.", firstAppearance: 1, lastKnownAppearance: 1, visualEvidence: [{ id: "ve_555555555555555555555555", field: "creature.coloration", value: "gray", normalizedValue: "gray", chapter: 1, lastObservedChapter: 1, confidence: 0.9, persistence: "persistent", status: "current", source: "source_text", provenance: [{ chapter: 1, excerpt: "The Ash Wolf had gray fur.", confidence: 0.9 }] }] }));
    await atomicWriteJson(paths.bible, bible);
    const preflight = await inspectArtworkVisualPreflight({ root, slug: story.slug, chapters: [1], sceneId: "scene-001" });
    expect(preflight.entities.find((item) => item.entityId === creatureId)).toMatchObject({ state: "missing_profile" });
    expect((await updateVisualProfile(root, story.slug, creatureId, {})).visualType).toBe("creature");
  });
});
