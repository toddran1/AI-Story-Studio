import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LLMRouter } from "../src/llm/router.js";
import { atomicWrite, atomicWriteJson } from "../src/storage/atomic-write.js";
import { storyPaths } from "../src/storage/paths.js";
import { SummaryService } from "../src/summaries/service.js";
import { MockLLM, testStory } from "./helpers.js";
import { describe, expect, it } from "vitest";
import { sceneSchema } from "../src/scenes/types.js";
import { tokenizeNarration } from "../src/alignment/quality.js";
import { canonicalEntitySchema, emptyStoryBible } from "../src/domain/story-bible.js";
import { activeIdentityReveals, cutAtIdentityReveals, identityRevealPath, identityRevealSchema, scopeIdentityBible, verifyRecapReveal, verifyIdentitySource, verifyNarrationReveal, verifySceneReveal, visualRevealWord } from "../src/story-bible/identity-reveals.js";

const link = identityRevealSchema.parse({
  personaId: "ent_1594b292f62550d16bd1c0a5",
  identityId: "ent_eeef6fd0d3b2f447a390669f",
  personaName: "Yixue",
  identityNames: ["Lich King", "巫妖王"],
  sharedLabels: ["Girl in the Land of Corpses"],
  hiddenVisualDetails: ["a blue flame in its chest"],
  firstChapter: 131,
  revealChapter: 136,
  sourceTransformation: "依雪也不裝了",
  sourceConfirmation: "【名稱 ：巫妖王】",
  narrationTransformation: "Yixue dropped the act",
  narrationConfirmation: "[Name: Lich King]",
});
const source = "第136章终极Boss，巫妖王\n\n依雪也不裝了\n\n【名稱 ：巫妖王】";
const narration = "Yixue smiled. Yixue dropped the act. Her body began to change. [Name: Lich King]";
const aligned = tokenizeNarration(narration).map((text, index) => ({ text, start: index * 2, end: index * 2 + 1, matched: true }));
const scene = { id: "scene-001", narrationStartWord: 0, characters: ["Yixue"], entityIds: [link.personaId], summary: "Yixue smiles", visualPrompt: "A girl smiles." };

describe("Yixue's identity reveal", () => {
  it("verifies the source body anchors and rejects an early name in narration", () => {
    expect(() => verifyIdentitySource(source, [link], 136)).not.toThrow();
    expect(() => verifyIdentitySource(source.replace(link.sourceTransformation, ""), [link], 136)).toThrow(/no longer match/);
    expect(() => verifyNarrationReveal(narration, [link], 136)).not.toThrow();
    expect(() => verifyNarrationReveal("Chapter 136: The Lich King. " + narration, [link], 136)).toThrow(/before/);
    expect(() => verifyNarrationReveal(narration, [link], 135)).toThrow(/before/);
    expect(() => verifyNarrationReveal("Yixue was secretly the undead ruler who controlled all ten waves.\n\n" + narration, [link], 136)).toThrow(/before/);
    expect(() => verifyNarrationReveal("Yixue smiled. Asher walked away.", [link], 136)).toThrow(/omits/);
    expect(activeIdentityReveals([link], 137)).toEqual([]);
  });

  it("drops future identity context while retaining the presented persona record", () => {
    const bible = emptyStoryBible();
    bible.canonicalEntities = [
      canonicalEntitySchema.parse({ id: link.personaId, type: "character", canonicalName: "Yixue", aliases: ["Lich King"], description: "Revealed as the Lich King.", firstAppearance: 131, lastKnownAppearance: 136 }),
      canonicalEntitySchema.parse({ id: link.identityId, type: "character", canonicalName: "Lich King", firstAppearance: 137, lastKnownAppearance: 137 }),
    ];
    bible.chapterSummaries = { 135: "Yixue speaks.", 136: "Yixue reveals she is the Lich King." };
    const scoped = scopeIdentityBible(bible, [link]);
    expect(scoped.canonicalEntities.map(entity => entity.id)).toEqual([link.personaId]);
    expect(scoped.canonicalEntities[0]?.aliases).toEqual(link.sharedLabels);
    expect(JSON.stringify(scoped)).not.toContain("Lich King");
    expect(bible.canonicalEntities).toHaveLength(2);
  });

  it("blocks a transformed cast or prompt until the transformation word", () => {
    const word = visualRevealWord(narration, link, 136);
    expect(word).toBe(2);
    expect(verifySceneReveal(scene, narration, [link], 136)).toEqual([link]);
    const transformed = { ...scene, characters: ["Lich King"], entityIds: [link.identityId] };
    expect(() => verifySceneReveal(transformed, narration, [link], 136)).toThrow(/before the transformation/);
    expect(() => verifySceneReveal({ ...scene, visualPrompt: "The Lich King appears" }, narration, [link], 136)).toThrow();
    expect(() => verifySceneReveal({ ...scene, visualPrompt: "A blue flame in its chest lights the cave." }, narration, [link], 136)).toThrow();
    const bound = { ...transformed, narrationStartWord: word, narrationEndWord: aligned.length,
      narrationText: aligned.slice(word).map(item => item.text).join(" "), startSeconds: aligned[word]!.start };
    expect(verifySceneReveal(bound, narration, [link], 136, aligned)).toEqual([]);
    expect(() => verifySceneReveal(bound, narration, [link], 136)).toThrow(/verified timing/);
    expect(() => verifySceneReveal({ ...bound, narrationText: undefined }, narration, [link], 136, aligned)).toThrow();
    expect(() => verifySceneReveal({ ...bound, startSeconds: 0 }, narration, [link], 136, aligned)).toThrow();
    expect(() => verifySceneReveal({ ...transformed, narrationStartWord: word }, "Changed narration.", [link], 136)).toThrow();
  });
  it("preserves the disguise in later flashbacks and leaves unrelated characters' cues alone", () => {
    const flashback = { ...scene, overrides: { appearanceChapter: 135 } };
    expect(verifySceneReveal(flashback, "Asher remembered Yixue.", [link], 140)).toEqual([link]);
    expect(() => verifySceneReveal({ ...flashback, characters: ["Lich King"], entityIds: [link.identityId] }, "", [link], 140)).toThrow();
    expect(() => verifyNarrationReveal("In a flashback, Yixue was already the Lich King.", [link], 140)).toThrow(/flashback/);
    expect(() => verifyNarrationReveal("Later, they remembered the Lich King.", [link], 140)).not.toThrow();
    const other = { ...scene, characters: ["Other Skeleton"], entityIds: [], visualPrompt: "Other Skeleton has a blue flame in its chest." };
    expect(() => verifySceneReveal(other, narration, [link], 135)).not.toThrow();
    expect(() => verifySceneReveal({ ...other, characters: ["Yixue", "Other Skeleton"] }, narration, [link], 135)).not.toThrow();
    expect(() => verifySceneReveal({ ...other, characters: ["Yixue", "Other Skeleton"], visualPrompt: "Yixue has a blue flame in its chest." }, narration, [link], 135)).toThrow();
  });

  it("keeps reveal beats in order across a recap and checks the recap's own audio clock", () => {
    const coverage = [135, 136, 137];
    expect(() => verifyRecapReveal(narration, [link], coverage)).not.toThrow();
    expect(() => verifyRecapReveal("The Lich King appeared as Yixue. " + narration, [link], coverage)).toThrow();
    expect(() => verifyRecapReveal(narration, [link], [135, 137])).toThrow();
    expect(() => verifyRecapReveal("The Lich King fought.", [link], [137])).not.toThrow();
    const start = visualRevealWord(narration, link, 136);
    const post = { ...scene, characters: ["Lich King"], entityIds: [link.identityId], narrationStartWord: start,
      narrationEndWord: aligned.length, narrationText: aligned.slice(start).map(word => word.text).join(" "), startSeconds: aligned[start]!.start };
    const frames = [sceneSchema.parse({ ...scene, startSeconds: 0, endSeconds: 4, artwork: { status: "pending" } }),
      sceneSchema.parse({ ...post, endSeconds: 12, artwork: { status: "pending" } })];
    const hidden = frames.map(frame => verifySceneReveal(frame, narration, [link], 135, aligned, coverage));
    expect(cutAtIdentityReveals(frames, hidden)[0]?.videoTreatment?.transitionOut?.mode).toBe("cut");
    expect(frames[0]?.videoTreatment).toBeUndefined();
    expect(verifySceneReveal(post, narration, [link], 135, aligned, coverage)).toEqual([]);
    expect(() => verifySceneReveal({ ...post, startSeconds: 0 }, narration, [link], 135, aligned, coverage)).toThrow();
    expect(() => verifySceneReveal({ ...post, overrides: { appearanceChapter: 135 } }, narration, [link], 135, aligned, coverage)).toThrow();
    expect(() => verifySceneReveal({ ...post, overrides: { appearanceChapter: 135 } }, "Later recap", [link], 137, undefined, [137])).toThrow();
  });

  it("rejects a recap whose final combine pass reorders the reveal", async () => {
    const root = await mkdtemp(join(tmpdir(), "identity-recap-"));
    try {
      const slug = "demo-story";
      const mock = new MockLLM("openai", [
        "Yixue smiled.", narration, "The Lich King fought.", "The Lich King was there from the start. " + narration,
        "Yixue smiled.", narration, "The Lich King fought.", narration + " The Lich King fought.",
      ]);
      const service = new SummaryService(root, new LLMRouter(new Map([["openai", mock]])));
      await atomicWriteJson(storyPaths(root, slug, 135).storyConfig, testStory());
      await atomicWriteJson(identityRevealPath(root, slug), [link]);
      for (const chapter of [135, 136, 137]) await atomicWrite(storyPaths(root, slug, chapter).english, chapter === 136 ? narration : "Chapter text");
      const request = { title: "Yixue recap", from: 135, to: 137, chunkSize: 1, sourceMode: "translated" };
      await expect(service.generate(slug, request)).rejects.toThrow(/before/);
      await expect(service.generate(slug, request)).resolves.toMatchObject({ status: "complete", text: narration + " The Lich King fought." });
      expect(mock.calls[3]?.instructions).toContain("Preserve the timing");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

});
