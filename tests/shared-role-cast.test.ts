import { inspectArtworkVisualPreflightForScenes } from "../src/visual-canon/preflight.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { atomicWriteJson } from "../src/storage/atomic-write.js";
import { fingerprint } from "../src/utils/hash.js";
import { storyPaths } from "../src/storage/paths.js";
import { mergeCanonicalEntities } from "../src/story-bible/canonical.js";
import { describe, expect, it } from "vitest";
import { canonicalEntitySchema, emptyStoryBible } from "../src/domain/story-bible.js";
import { createDefaultArtDirection } from "../src/domain/art-direction.js";
import { isSharedCharacterTitle } from "../src/story-bible/entity-identity.js";
import { duplicateScore, findDuplicateSuggestions } from "../src/story-bible/duplicate-detection.js";
import { resolveSceneVisualEntity } from "../src/scenes/identity.js";
import { auditSceneRoles, bindSceneRoles, loadRoleAssignments, prepareRoleCastDraft, replaceRoleVerification, scopeRoleFrameState, requireVerifiedSceneRoles, roleVerificationInputSchema, roleSceneAnchor } from "../src/scenes/role-cast.js";
import { sceneSchema } from "../src/scenes/types.js";
import { resolveVisualCanonPrompt } from "../src/visual-canon/resolver.js";
import { profileEvidenceAnchors } from "../src/visual-canon/profile-source-evidence.js";
import { testStory } from "./helpers.js";

const person = (id: number, canonicalName: string, aliases: string[] = []) => canonicalEntitySchema.parse({
  id: `ent_${String(id).padStart(24, "0")}`, type: "character", canonicalName, aliases, firstAppearance: 255, lastKnownAppearance: 255,
  provenance: [{ chapter: 255, kind: "extraction" }],
});
const captain = person(1, "Captain");
const hu = person(2, "Hu Zhenbang", ["Captain", "Family Head"]);
const other = person(3, "Spirit Race Captain", ["Captain", "Vice Guild Master"]);
const bible = { ...emptyStoryBible(), canonicalEntities: [captain, hu, other] };
const scene = sceneSchema.parse({ id: "scene-001", summary: "The Captain enters.", narrationText: "The Captain enters.", visualPrompt: "The Captain enters.",
  characters: ["Captain"], entityIds: [captain.id, other.id], startSeconds: 0, endSeconds: 5, artwork: {} });
const huRole = roleVerificationInputSchema.parse({
  title: "Captain", entityId: hu.id, chapter: 255, sceneId: scene.id, sceneAnchor: roleSceneAnchor(scene), slot: 0,
});

describe("role titles in Story Bible and artwork", () => {
  it("keeps an explicitly selected cast identity without restoring its generic title", () => {
    const selected = sceneSchema.parse({ ...scene, characters: [hu.id] });
    const cast = bindSceneRoles(selected, bible.canonicalEntities, [], 255);
    expect(cast.scene.characters).toEqual([hu.id]);
    expect(cast.requests).toEqual([]);
  });

  it("recognizes English, ordinal, hyphenated and Chinese roles without stripping a qualified identity", () => {
    for (const title of ["Captain", "Family Head", "Old Family Head", "Vice-Guild Master", "Second Young Master", "副會長", "二少爺"]) {
      expect(isSharedCharacterTitle(title)).toBe(true);
    }
    expect(isSharedCharacterTitle("Spirit Race Captain")).toBe(false);
    expect(isSharedCharacterTitle("Lich King")).toBe(false);
  });

  it("does not suggest merging title holders or use titles as appearance evidence", () => {
    expect(duplicateScore(captain, hu).confidence).toBe(0);
    expect(findDuplicateSuggestions([captain, hu, other])).toEqual([]);
    const office = { ...person(15, "Guild Master"), type: "concept" as const, originalName: "会长" };
    const holder = { ...person(16, "Guild Master"), originalName: "會長" };
    expect(findDuplicateSuggestions([office, holder])).toEqual([]);
    expect(profileEvidenceAnchors(hu)).toEqual(["Hu Zhenbang"]);
    expect(resolveSceneVisualEntity("Captain", bible.canonicalEntities).resolution).toBe("unresolved");
    expect(resolveSceneVisualEntity("Captain", [hu]).resolution).toBe("unresolved");
  });

  it.each(["Family Head", "Vice-Guild Master", "Second Young Master"])("keeps %s from resolving to another holder", title => {
    const bare = person(10, title);
    const first = person(11, "First Holder", [title]);
    const next = person(12, "Next Holder", [title]);
    expect(findDuplicateSuggestions([bare, first, next])).toEqual([]);
    expect(resolveSceneVisualEntity(title, [bare, first, next]).entityId).toBeUndefined();
    const cast = bindSceneRoles({ ...scene, characters: [title], entityIds: [first.id, next.id], narrationText: `The ${title} enters.`, summary: `The ${title} enters.`, visualPrompt: `The ${title} enters.` }, [bare, first, next], [], 255);
    expect(cast.unresolved).toEqual([title]);
    expect(cast.scene.entityIds).toEqual([]);
  });

  it("blocks a previously suggested title-only merge at the write boundary", async () => {
    const root = await mkdtemp(join(tmpdir(), "role-cast-merge-"));
    try {
      await expect(mergeCanonicalEntities(root, "demo-story", bible, hu.id, [captain.id], "Old suggestion"))
        .rejects.toThrow(/shared title cannot identify a merge/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("drops legacy guessed IDs from artwork and uses only the explicitly assigned holder", () => {
    const resolve = (cast: typeof scene) => resolveVisualCanonPrompt({
      scene: cast, bible, story: testStory(), artDirection: createDefaultArtDirection("cinematic").presets[0],
      visualProfiles: {}, chapter: 255,
    });
    const unbound = resolve(scene);
    expect(unbound.resolvedEntities).toEqual([]);
    expect(unbound.prompt).toContain("unnamed participant");
    expect(resolve(bindSceneRoles(scene, bible.canonicalEntities, [huRole], 255).scene).resolvedEntities.map(entity => entity.entityId)).toEqual([hu.id]);
    expect(auditSceneRoles(scene, bible.canonicalEntities, [huRole], 255)?.suspectIds).toEqual([captain.id, other.id]);
    expect(bindSceneRoles(scene, bible.canonicalEntities, [huRole], 257).unresolved).toEqual(["Captain"]);
  });

  it("verifies repeated titles independently, even in the same scene", () => {
    const entities = bible.canonicalEntities;
    const two = { ...scene, characters: ["Captain", "Captain"] };
    const first = { ...huRole, sceneAnchor: roleSceneAnchor(two) };
    const second = { ...first, slot: 1, entityId: other.id };
    expect(bindSceneRoles(two, entities, [first], 255).requests).toEqual([{ title: "Captain", slot: 1 }]);
    expect(bindSceneRoles(two, entities, [first, second], 255).scene.characters).toEqual([hu.id, other.id]);
    const nextScene = { ...scene, id: "scene-002" };
    const next = { ...huRole, sceneId: nextScene.id, sceneAnchor: roleSceneAnchor(nextScene), entityId: other.id };
    expect(bindSceneRoles(nextScene, entities, [huRole], 255).requests).toHaveLength(1);
    expect(bindSceneRoles(nextScene, entities, [huRole, next], 255).scene.characters).toEqual([other.id]);
    expect(bindSceneRoles({ ...scene, narrationText: "The Captain leaves." }, entities, [huRole], 255).requests).toHaveLength(1);
  });

  it("holds artwork until the cast is verified, including a deliberately unnamed recap character", () => {
    const summaryId = "sum_00000000-0000-4000-8000-000000000001";
    const match = bindSceneRoles(scene, bible.canonicalEntities, [huRole], undefined, summaryId);
    expect(() => requireVerifiedSceneRoles(scene, match.unresolved)).toThrow(/Verify the cast/);
    const unnamed = { ...huRole, chapter: undefined, summaryId, entityId: null };
    const verified = bindSceneRoles(scene, bible.canonicalEntities, [unnamed], undefined, summaryId);
    expect(() => requireVerifiedSceneRoles(scene, verified.unresolved)).not.toThrow();
    expect(verified.scene.entityIds).toEqual([]);
    expect(verified.scene.characters).toEqual(["Captain"]);
  });

  it("requires fresh verification for legacy anchors that only identified the passage", async () => {
    const root = await mkdtemp(join(tmpdir(), "role-cast-upgrade-"));
    try {
      const path = join(storyPaths(root, "demo-story", 255).story, "role-assignments.json");
      await atomicWriteJson(path, [
        { title: "Captain", entityId: other.id, fromChapter: 230, throughChapter: 270 },
        { title: "Captain", entityId: hu.id, fromChapter: 255, throughChapter: 255, sceneId: scene.id, sceneAnchor: fingerprint(scene.narrationText ?? scene.summary) },
      ]);
      const verifications = await loadRoleAssignments(root, "demo-story");
      expect(verifications).toHaveLength(1);
      expect(bindSceneRoles(scene, bible.canonicalEntities, verifications, 255).unresolved).toEqual(["Captain"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("flags a planner replacing a title with an unsupported name", () => {
    const guessed = { ...scene, characters: [hu.canonicalName] };
    expect(prepareRoleCastDraft({ ...scene, visualPrompt: "Hu Zhenbang enters." }, bible.canonicalEntities).visualPrompt).toBe(scene.narrationText);
    const draft = prepareRoleCastDraft(guessed, bible.canonicalEntities);
    expect(draft.characters).toEqual(["Captain"]);
    expect(bindSceneRoles(draft, bible.canonicalEntities, [], 255).requests).toEqual([{ title: "Captain", slot: 0 }]);
    expect(prepareRoleCastDraft({ ...guessed, narrationText: "Captain Hu Zhenbang enters." }, bible.canonicalEntities).characters).toEqual([hu.canonicalName]);
  });
  it("asks for omitted depicted titles and recognizes a nonbreaking hyphen", () => {
    const passage = "The Vice‑Guild Master opens the gate.";
    const omitted = { ...scene, characters: [], narrationText: passage, visualPrompt: passage, summary: "The gate opens." };
    const reviewed = auditSceneRoles(omitted, bible.canonicalEntities, [], 255);
    expect(reviewed?.requests).toEqual([{ title: "Vice‑Guild Master", slot: 0 }]);
    const verified = { ...huRole, title: "Vice‑Guild Master", sceneAnchor: reviewed!.sceneAnchor };
    expect(bindSceneRoles(omitted, bible.canonicalEntities, [verified], 255).scene.characters).toEqual([hu.id]);
    const named = { ...omitted, narrationText: "Vice‑Guild Master Hu Zhenbang opens the gate." };
    expect(bindSceneRoles(named, bible.canonicalEntities, [], 255).scene.characters).toEqual([hu.id]);
  });

  it("invalidates both approvals when identical roles swap visual placement or the depicted chapter changes", () => {
    const two = { ...scene, characters: ["Captain", "Captain"], visualPrompt: "The first captain is on the left; the second is on the right." };
    const approvals = [{ ...huRole, sceneAnchor: roleSceneAnchor(two) },
      { ...huRole, slot: 1, sceneAnchor: roleSceneAnchor(two), entityId: other.id }];
    expect(bindSceneRoles(two, bible.canonicalEntities, approvals, 255).unresolved).toEqual([]);
    const swapped = { ...two, visualPrompt: "The second captain is on the left; the first is on the right." };
    const flashback = { ...two, overrides: { wardrobeOverrides: {}, appearanceChapter: 250 } };
    for (const changed of [swapped, flashback]) {
      expect(bindSceneRoles(changed, bible.canonicalEntities, approvals, 255).requests.map(request => request.slot)).toEqual([0, 1]);
    }
  });

  it("requires confirmation even when an invented named holder has no role alias", () => {
    const aliasFree = { ...hu, aliases: [] };
    const entities = [aliasFree, other];
    const sceneWithGuess = { ...scene, characters: [hu.canonicalName], visualPrompt: "Hu Zhenbang enters." };
    expect(prepareRoleCastDraft(sceneWithGuess, entities).characters).toEqual(["Captain"]);
    const named = { ...scene, narrationText: "Captain Hu Zhenbang enters." };
    expect(bindSceneRoles(named, entities, [], 255).scene.characters).toEqual([hu.id]);
    const ambiguous = { ...named, narrationText: "Captain Hu Zhenbang enters. The captain of another troop follows." };
    expect(bindSceneRoles(ambiguous, entities, [], 255).unresolved).toEqual(["Captain"]);
  });

  it("retires the equivalent migrated verification when replacing it", () => {
    const legacy = { ...huRole, slot: undefined, sceneAnchor: fingerprint(scene.narrationText) };
    const replacement = { ...huRole, entityId: other.id };
    const records = replaceRoleVerification([legacy], replacement);
    expect(records).toEqual([replacement]);
    expect(bindSceneRoles(scene, bible.canonicalEntities, records, 255).scene.characters).toEqual([other.id]);
    expect(bindSceneRoles(scene, bible.canonicalEntities, records.filter(entry => entry !== replacement), 255).unresolved).toEqual(["Captain"]);
  });

  it("lists active cast review by slot and retains only grounded inherited character state", async () => {
    const root = await mkdtemp(join(tmpdir(), "role-cast-preflight-"));
    try {
      const multi = { ...scene, narrationText: "The Captain guides us into town. Later, the Captain closes the east gate.", characters: ["Captain", "Captain"] };
      const context = { bible, visualProfiles: {} };
      const report = await inspectArtworkVisualPreflightForScenes({ root, slug: "demo-story", context,
        candidates: [{ id: "chapter:255", scene: multi, chapter: 255 }, { id: "disabled", scene: { ...scene, disabled: true }, chapter: 256 }] });
      expect(report.ready).toBe(false);
      expect(report.castReviews.map(row => row.slot)).toEqual([0, 1]);
      expect(auditSceneRoles({ ...scene, disabled: true }, bible.canonicalEntities, [], 255)).toBeUndefined();
      const excerpts = bindSceneRoles(multi, bible.canonicalEntities, [], 255).requests.map(item => item.excerpt);
      expect(excerpts.every(Boolean)).toBe(true);
      const cast = bindSceneRoles(scene, bible.canonicalEntities, [huRole], 255);
      const state = scopeRoleFrameState({ characters: [
        { entityId: hu.id, name: hu.canonicalName, injuries: "bandaged arm" },
        { entityId: hu.id, name: "Captain", wardrobe: "incorrect cloak" },
        { entityId: other.id, name: other.canonicalName, wardrobe: "other outfit" },
      ], objects: [{ name: "sword", wornBy: "Captain" }], environment: { description: "East gate" } }, cast.scene, bible.canonicalEntities);
      expect(state?.characters).toEqual([{ entityId: hu.id, name: hu.canonicalName, injuries: "bandaged arm" }]);
      expect(state?.environment?.description).toBe("East gate");
      expect(state?.objects).toEqual([]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

});
