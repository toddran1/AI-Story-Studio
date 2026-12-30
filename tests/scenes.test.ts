import { hasDepictedIdentityMention } from "../src/scenes/presence-mentions.js";
import { checkPlannedShots } from "../src/scenes/shot-checks.js";
import { alignmentAudioFingerprint } from "../src/alignment/chapter-alignment.js";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { generateStoredArtwork, reviewStoredArtwork } from "../src/artwork/generator.js";
import { ImageProviderRouter } from "../src/artwork/router.js";
import { ImageProvider } from "../src/artwork/provider.js";
import { chapterSchema } from "../src/domain/chapter.js";
import { LLMProvider } from "../src/llm/provider.js";
import { applyStoredSceneRegeneration, planStoredScenes, previewStoredSceneRegeneration, sceneContentFingerprint, sceneEditFingerprint, scenePlanningFingerprint, updateStoredScene, updateStoredSceneManifest } from "../src/scenes/manifest.js";
import { getChapterStatusReadModel, invalidateChapterStatusDerivedReads } from "../apps/server/catalog.js";
import { sceneProposalSourceFingerprint } from "../src/scenes/regeneration.js";
import { SCENE_PLANNER_PROMPT_VERSION, scenePlannerInstructions } from "../src/scenes/prompts.js";
import { normalizeSceneTiming, validateSceneCoverage } from "../src/scenes/timing.js";
import { emptySceneAtEnd, enabledProductionScenes, retimeScenesToDuration } from "../src/scenes/production.js";
import { SceneManifest, sceneManifestSchema } from "../src/scenes/types.js";
import { atomicWrite, atomicWriteJson } from "../src/storage/atomic-write.js";
import { sceneImagePath, storyPaths } from "../src/storage/paths.js";
import { buildVideoArgs, VideoProcessor } from "../src/video/renderer.js";
import { renderStoredChapterVideo } from "../src/video/chapter-video.js";
import { testStory } from "./helpers.js";
import { sceneNarrationIssues } from "../src/scenes/narration-spans.js";
import { fingerprint } from "../src/utils/hash.js";
import { tokenizeNarration } from "../src/alignment/quality.js";
import { CONTEMPORARY_US_URBAN_FANTASY } from "../src/domain/art-direction.js";
import { createPreset, setDefaultPreset } from "../src/visual-canon/art-direction.js";
import { emptyStoryBible } from "../src/domain/story-bible.js";
import { planVisualScenes } from "../src/scenes/planner.js";


const PNG_1X1 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");

class SceneLLM implements LLMProvider { readonly name = "openai" as const; calls: any[] = []; async validateConfiguration() {} async generateText() { return { text: "" }; } async generateStructured<T>(request: any): Promise<any> { this.calls.push(request); return { value: request.schema.parse({ scenes: [{ summary: "Mara enters the observatory.", startSeconds: 0, endSeconds: 12, characters: ["Mara"], location: "Old Observatory", visualPrompt: "Mara beneath the brass telescope", importance: "major" }, { summary: "The star map ignites.", startSeconds: 12, endSeconds: 30, characters: ["Mara"], location: "Old Observatory", visualPrompt: "Blue constellations flare across the chamber", importance: "standard" }] }) as T }; } }
class FakeImages implements ImageProvider { readonly name = "openai"; readonly version = "fake-images-v1"; calls: any[] = []; async validateConfiguration() {} async generate(request: any) { this.calls.push(request); return { data: PNG_1X1, mimeType: "image/png" as const }; } }
class CaptureVideo implements VideoProcessor { readonly version = "capture-video"; input: any; async render(input: any, output: string, settings: any) { this.input = input; await atomicWrite(output, Buffer.from("video")); return { durationSeconds: 33, videoCodec: "h264", audioCodec: "aac", width: settings.width, height: settings.height, container: "mp4" }; } }

async function fixture() { const root = await mkdtemp(join(tmpdir(), "story-scenes-")); const story = testStory(); const paths = storyPaths(root, story.slug, 1); const now = new Date().toISOString(); const complete = { status: "complete" as const, fingerprint: "input", outputFingerprint: "output" }; const chapter = chapterSchema.parse({ chapter: 1, originalTitle: "The Observatory", sourceLanguage: story.sourceLanguage, outputLanguage: story.outputLanguage, counts: { originalCharacters: 50, englishWords: 20, narrationWords: 18 }, createdAt: now, updatedAt: now, stages: { ingestion: complete, translation: complete, narration: complete, qa: complete, storyBible: complete, tts: complete, audioMastering: complete, subtitles: { status: "pending" }, scenePlanning: { status: "pending" }, artwork: { status: "pending" }, video: { status: "pending" } }, audio: { durationSeconds: 30, codec: "mp3", container: "mp3" } }); await atomicWriteJson(paths.chapterMeta, chapter); await atomicWrite(paths.narration, "Mara entered the old observatory. Above her, a map of blue stars awakened."); await atomicWrite(paths.audio, Buffer.from("mastered")); return { root, story, paths }; }

describe("scene planning", () => {
  it("moves a cut to its supported cue and keeps a removed detail out of later shots", () => {
    const words = tokenizeNarration("The goblin fell. Asher gathered the arrows. He pocketed the crystal. He studied the body.");
    const sequence = { id: "forest" };
    const removed = { key: "embedded-arrows", visibility: "forbidden" as const,
      detail: "arrows embedded in the goblin", evidence: "Asher gathered the arrows." };
    const shots = [
      { sequence, narrationAnchor: "The goblin fell.", narrationStartWord: 0, narrationEndWord: 4 },
      { sequence, narrationAnchor: "He pocketed the crystal.", cutCue: "Asher gathered the arrows.",
        narrationStartWord: 4, narrationEndWord: 11, checkedState: [removed] },
      { sequence, narrationAnchor: "He studied the body.", cutCue: "He studied the body.",
        narrationStartWord: 11, narrationEndWord: words.length,
        checkedState: [{ ...removed, visibility: "required" as const }] },
    ];
    const result = checkPlannedShots(shots, words, true);
    expect(result.scenes.map(shot => shot.narrationStartWord)).toEqual([0, 3, 11]);
    expect(result.scenes[0]!.narrationEndWord).toBe(3);
    expect(result.scenes[2]!.checkedState).toEqual([removed]);
    expect(result.warnings).toEqual([expect.stringContaining("unsupported evidence")]);
  });

  it("does not move an unsupported cue earlier and can delay it to a sentence break", () => {
    const words = tokenizeNarration("He waited. Across the clearing, the branches moved. The goblin emerged.");
    const shots = [
      { narrationAnchor: "He waited.", narrationStartWord: 0, narrationEndWord: 5 },
      { narrationAnchor: "The goblin emerged.", cutCue: "unspoken cue", narrationStartWord: 5, narrationEndWord: words.length },
    ];
    const checked = checkPlannedShots(shots, words, true);
    expect(checked.scenes[1]).toMatchObject({ narrationStartWord: 8, cutCue: "The goblin emerged." });
    expect(checked.scenes[0]!.narrationEndWord).toBe(8);
  });

  it("discards proposed cut cues when neighboring anchors cannot be verified", () => {
    const words = tokenizeNarration("He waited. A door opened.");
    const shots = [
      { cutCue: "He waited.", narrationStartWord: 0, narrationEndWord: 2 },
      { cutCue: "A door opened.", narrationAnchor: "The gate closed.", narrationStartWord: 2, narrationEndWord: words.length },
    ];
    const checked = checkPlannedShots(shots, words, true);
    expect(checked.scenes.map(shot => shot.cutCue)).toEqual([null, null]);
    expect(checked.warnings).toEqual([expect.stringContaining("could not be verified")]);
  });

  it("rejects collapsed narration and anchors assigned to a different beat", () => {
    const scenes = [
      { startSeconds: 0, endSeconds: 20, narrationStartWord: 0, narrationEndWord: 67,
        narrationText: "Mara opens the door. The crowd goes quiet.", narrationAnchor: "the tower goes dark" },
      { startSeconds: 20, endSeconds: 30, narrationStartWord: 67, narrationEndWord: 68, narrationText: "the" },
      { startSeconds: 30, endSeconds: 40, narrationStartWord: 68, narrationEndWord: 69, narrationText: "end" },
    ];
    expect(sceneNarrationIssues(scenes)).toEqual([
      expect.stringContaining("within its assigned words"),
      expect.stringContaining("1 narration words to 10.0 seconds"),
      expect.stringContaining("1 narration words to 10.0 seconds"),
    ]);
  });
  it.each(["chapter", "summary"] as const)("reallocates collapsed slots during %s scene review", async sourceType => {
    const story = testStory();
    const passages = [
      "Mara enters the observatory. She pauses beneath the telescope and waits as the door closes behind her. A clock ticks steadily.",
      "The astronomer opens the star map. Bearings etch themselves onto the disk while tiny lights travel along the rim and into the dark.",
      "Mara lifts the brass lens. Reflected light forms a bright line across the bench and points directly up between the stone rafters.",
      "The tower lamp goes dark. The astronomer shuts the window as clouds pass by and the last of the evening light fades.",
    ];
    const narration = passages.join(" ");
    const words = tokenizeNarration(narration);
    const starts = passages.map((_, index) => tokenizeNarration(passages.slice(0, index).join(" ")).length);
    const anchors = ["Mara enters the observatory.", "The astronomer opens the star map.", "Mara lifts the brass lens.", "The tower lamp goes dark."];
    const provider = new SceneLLM();
    provider.generateStructured = async request => {
      provider.calls.push(request);
      const proposed = [0, words.length - 3, words.length - 2, words.length - 1];
      return { value: request.schema.parse({ scenes: proposed.map((start, i) => ({
        summary: anchors[i], visualPrompt: `Still frame ${i + 1} showing the observatory action.`,
        startSeconds: 10 * i, endSeconds: 10 * (i + 1),
        narrationStartWord: start, narrationEndWord: proposed[i + 1] ?? words.length,
        narrationAnchor: anchors[i],
      })) }) };
    };
    const result = await planVisualScenes(provider, story.pipeline.scenePlanner, {
      sourceType, sourceId: "fixture", sourceLabel: "Observatory", narration, durationSeconds: 40,
      bible: emptyStoryBible(), settings: story.scenes, targetSceneCount: 4, exactSceneCount: true, reviewDraft: true,
    });
    expect(result.value.scenes.map(scene => scene.narrationStartWord)).toEqual(starts);
    expect(result.warnings).toContain("Rebound scene cuts to the reviewed narration anchors.");
    expect(provider.calls).toHaveLength(2);
  });
  it("treats shot exclusions and completed exits as context without hiding actual appearances", () => {
    expect(hasDepictedIdentityMention("Seraphina remains off-frame.", ["Seraphina"])).toBe(false);
    expect(hasDepictedIdentityMention("Use a single instant without adding injuries or showing Zhang Yongxing.", ["Zhang", "Zhang Yongxing"])).toBe(false);
    expect(hasDepictedIdentityMention("The leader looks toward the exit where Asher has disappeared. Keep Asher Sterling off-frame.", ["Asher", "Asher Sterling"])).toBe(false);
    expect(hasDepictedIdentityMention("Keep Asher off-frame. Asher stands beside Seraphina.", ["Asher", "Asher Sterling"])).toBe(true);
  });

  it.each([["chapter", false], ["summary", false], ["chapter", true], ["summary", true], ["chapter", "persistent"], ["summary", "persistent"]] as const)("keeps off-screen cast out of %s artwork (correction needed: %s)", async (sourceType, conflict) => {
    const { story } = await fixture();
    const narration = "Zhang gave the order earlier. The leader turns toward Seraphina.";
    const provider = new SceneLLM();
    provider.generateStructured = async request => {
      provider.calls.push(request);
      return { value: request.schema.parse({ scenes: [{
        summary: "The leader follows Zhang's order.",
        visualPrompt: conflict && (provider.calls.length === 2 || (conflict === "persistent" && provider.calls.length === 3)) ? "Zhang stands beside the leader." : "The leader turns toward Seraphina.",
        characters: ["The leader", "Zhang"], startSeconds: 0, endSeconds: 20,
        narrationStartWord: 0, narrationEndWord: tokenizeNarration(narration).length,
        narrationAnchor: "The leader turns toward Seraphina.",
        castPresence: [
          { character: "The leader", status: "present", evidence: "The leader turns toward Seraphina." },
          { character: "Zhang", status: "off_screen", evidence: "Zhang gave the order earlier." },
          { character: "Seraphina", status: "present", evidence: "Seraphina steps outside." },
        ],
      }] }) };
    };
    const result = await planVisualScenes(provider, story.pipeline.scenePlanner, {
      sourceType, sourceId: "fixture", sourceLabel: "Ambush", narration, durationSeconds: 20,
      bible: emptyStoryBible(), settings: story.scenes, targetSceneCount: 1, reviewDraft: true,
    });
    expect(result.value.scenes[0]).toMatchObject({ characters: ["The leader"], summary: "The leader follows Zhang's order." });
    expect(result.value.scenes[0]!.castPresence?.map(entry => entry.character)).toEqual(["The leader", "Zhang"]);
    expect(provider.calls).toHaveLength(conflict ? 3 : 2);
    if (conflict) expect(provider.calls[2].instructions).toContain("Artwork prompt includes Zhang");
    if (conflict === "persistent") {
      expect(result.value.scenes[0]).toMatchObject({ castPresenceReview: expect.stringContaining("Zhang") });
      expect(result.warnings).toContain("Scene planning saved with cast conflicts requiring artwork review.");
    }
  });

  it("rejects an unsupported narration anchor during artwork preflight before the provider runs", async () => {
    const { root, story, paths } = await fixture();
    const result = await planStoredScenes({ root, story, chapter: 1, provider: new SceneLLM() });
    result.manifest.scenes[0]!.narrationAnchor = "Mara climbs the clock tower";
    await atomicWriteJson(paths.scenesManifest, result.manifest);
    const provider = new FakeImages();
    await expect(generateStoredArtwork({ root, story, chapter: 1, provider })).rejects.toThrow("scene plan needs narration review");
    expect(provider.calls).toHaveLength(0);
  });
  it("saves an anchored timing correction without replacing the approved image versions", async () => {
    const { root, story, paths } = await fixture();
    await planStoredScenes({ root, story, chapter: 1, provider: new SceneLLM() });
    await generateStoredArtwork({ root, story, chapter: 1, provider: new FakeImages() });
    await reviewStoredArtwork({ root, story, chapter: 1, sceneId: "scene-001", review: "approved" });
    const before = JSON.parse(await readFile(paths.scenesManifest, "utf8")) as SceneManifest;
    const revised = [
      { ...before.scenes[0]!, startSeconds: 0, endSeconds: 14, narrationStartWord: 0, narrationEndWord: 5,
        narrationText: "Mara entered the old observatory.", narrationAnchor: "Mara entered the old observatory." },
      { ...before.scenes[1]!, startSeconds: 14, endSeconds: 30, narrationStartWord: 5, narrationEndWord: 13,
        narrationText: "Above her, a map of blue stars awakened.", narrationAnchor: "a map of blue stars awakened." },
    ];
    const after = await updateStoredSceneManifest({ root, story, chapter: 1, scenes: revised,
      narrationCorrection: { expectedManifestFingerprint: fingerprint(before) } });
    expect(after.scenes.map(scene => scene.startSeconds)).toEqual([0, 14]);
    expect(after.scenes[0]!.artwork).toEqual(before.scenes[0]!.artwork);
    expect(after.scenes[1]!.artwork.versions).toEqual(before.scenes[1]!.artwork.versions);
  });
  it("uses a selected visual setting preset in scene planning and live-action rendering", async () => {
    const { root, story } = await fixture();
    const preset = await createPreset(root, story.slug, CONTEMPORARY_US_URBAN_FANTASY);
    await setDefaultPreset(root, story.slug, preset.id);
    const planner = new SceneLLM();
    await planStoredScenes({ root, story, chapter: 1, provider: planner });
    expect(planner.calls[0]?.input).toContain("use contemporary U.S. locations");
    const artwork = new FakeImages();
    await generateStoredArtwork({ root, story, chapter: 1, provider: artwork });
    expect(artwork.calls[0]?.prompt).toContain("Render one believable live-action still");
    expect(artwork.calls[0]?.prompt).toContain("use contemporary U.S. locations");
  });
  it("normalizes structured scenes into full, non-overlapping chapter coverage", () => { const story = testStory(); const scenes = normalizeSceneTiming([{ summary: "A", startSeconds: 2, endSeconds: 10, characters: [], visualPrompt: "A", importance: "standard", location: undefined }, { summary: "B", startSeconds: 14, endSeconds: 20, characters: [], visualPrompt: "B", importance: "major", location: undefined }], 30, story.scenes); validateSceneCoverage(scenes, 30); expect(scenes[0]!.startSeconds).toBe(0); expect(scenes.at(-1)!.endSeconds).toBe(30); expect(scenes[1]!.startSeconds).toBe(scenes[0]!.endSeconds); });
  it("enforces configured scene duration bounds", () => { const story = testStory(); const raw = [{ summary: "A", startSeconds: 0, endSeconds: 60, characters: [], visualPrompt: "A", importance: "standard" as const, location: undefined }]; expect(() => normalizeSceneTiming(raw, 60, story.scenes)).toThrow("at least 2"); expect(() => validateSceneCoverage([{ ...raw[0]!, id: "scene-001", artwork: { status: "pending", review: "unreviewed", versions: [] }, entityIds: [] }], 60, story.scenes)).toThrow("maximum"); });
  it("derives contiguous enabled timelines without changing stored scene timing", async () => {
    const { root, story } = await fixture();
    const planned = await planStoredScenes({ root, story, chapter: 1, provider: new SceneLLM() });
    const stored = structuredClone(planned.manifest.scenes);
    const activeMiddleOmitted = structuredClone(stored);
    activeMiddleOmitted[0]!.endSeconds = 20; activeMiddleOmitted[1]!.startSeconds = 20; activeMiddleOmitted[1]!.endSeconds = 40; activeMiddleOmitted[1]!.disabled = true; activeMiddleOmitted[2] = { ...structuredClone(activeMiddleOmitted[1]!), id: "scene-003", startSeconds: 40, endSeconds: 60, disabled: false };
    const timeline = retimeScenesToDuration(enabledProductionScenes(activeMiddleOmitted), 60);
    expect(timeline.map((scene) => [scene.id, scene.startSeconds, scene.endSeconds])).toEqual([["scene-001", 0, 30], ["scene-003", 30, 60]]);
    expect(activeMiddleOmitted[1]!.startSeconds).toBe(20);
    for (const disabledIndexes of [[0], [2], [0, 1], [1, 2]] as number[][]) {
      const scenes = structuredClone(activeMiddleOmitted);
      for (const index of disabledIndexes) scenes[index]!.disabled = true;
      const enabled = enabledProductionScenes(scenes);
      if (!enabled.length) continue;
      const result = retimeScenesToDuration(enabled, 60);
      expect(result[0]!.startSeconds).toBe(0);
      expect(result.at(-1)!.endSeconds).toBe(60);
      expect(result.slice(1).every((scene, index) => scene.startSeconds === result[index]!.endSeconds)).toBe(true);
    }
    const oneEnabled = retimeScenesToDuration(enabledProductionScenes(activeMiddleOmitted.map((scene, index) => ({ ...scene, disabled: index !== 1 }))), 60);
    expect(oneEnabled).toHaveLength(1);
    expect(oneEnabled[0]).toMatchObject({ startSeconds: 0, endSeconds: 60 });
  });
  it("keeps verified spoken cuts even when a shot exceeds the estimated pacing limit", async () => {
    const { root, story, paths } = await fixture();
    story.scenes.maximumDurationSeconds = 20;
    const narration = await readFile(paths.narration, "utf8");
    const words = tokenizeNarration(narration).map((text, index) => {
      const start = index < 5 ? index : 24 + (index - 5) * 0.5;
      return { text, start, end: start + 0.2, confidence: 1, matched: true };
    });
    await atomicWriteJson(paths.alignment, {
      version: 1, chapter: 1, mode: "aligned", engine: "test", engineVersion: "1",
      createdAt: new Date().toISOString(), audioFingerprint: await alignmentAudioFingerprint(paths.audio),
      narrationFingerprint: fingerprint(narration), inputFingerprint: "test",
      metrics: { matchedWordPercentage: 100, matchedWordCount: words.length, unmatchedWordCount: 0,
        alignmentDurationSeconds: 29, audioDurationSeconds: 30, maximumGapSeconds: 0 }, words,
    });
    const provider = new SceneLLM();
    const { manifest } = await planStoredScenes({ root, story, chapter: 1, provider });
    expect(manifest.timingMethod).toBe("aligned");
    const cutWord = manifest.scenes[1]!.narrationStartWord!;
    expect(manifest.scenes[0]!.endSeconds).toBe(words[cutWord]!.start);
    expect(manifest.scenes[0]!.endSeconds).toBeGreaterThan(20);
    expect(manifest.scenes[1]!.endSeconds).toBe(30);
  });

  it("uses the next chapter as context in drafting and review without adding a call", async () => {
    const { root, story } = await fixture();
    const next = storyPaths(root, story.slug, 2);
    await atomicWrite(next.english, "The next morning, the telescope was gone.");
    const provider = new SceneLLM();
    const result = await planStoredScenes({ root, story, chapter: 1, provider });
    expect(provider.calls).toHaveLength(2);
    for (const call of provider.calls) {
      expect(call.input).toContain('"chapter":2,"position":"after","excerpt":"The next morning, the telescope was gone."');
    }
    expect(result.manifest.scenes.map(scene => scene.narrationText).join(" ")).not.toContain("the telescope was gone");
  });

  it("uses canonical Story Bible context and reuses its planning fingerprint", async () => { const { root, story } = await fixture(); const provider = new SceneLLM(); const first = await planStoredScenes({ root, story, chapter: 1, provider }); const second = await planStoredScenes({ root, story, chapter: 1, provider }); expect(first.reused).toBe(false); expect(second.reused).toBe(true); expect(provider.calls).toHaveLength(2); expect(provider.calls[1].input).toContain("DRAFT SCENES TO REVIEW"); expect(provider.calls[0].input).toContain("CANONICAL STORY BIBLE"); expect(scenePlanningFingerprint("n", "b", "a", story.scenes, "openai", "one")).not.toBe(scenePlanningFingerprint("n", "b", "a", story.scenes, "openai", "two")); expect(scenePlanningFingerprint("n", "b", "a1", story.scenes, "openai", "one")).not.toBe(scenePlanningFingerprint("n", "b", "a2", story.scenes, "openai", "one")); });
  it("uses the saved scene count when regenerating without a count override", async () => {
    const { root, story } = await fixture();
    await planStoredScenes({ root, story, chapter: 1, provider: new SceneLLM() });
    story.scenes.maximumDurationSeconds = 10;
    const provider = new SceneLLM();
    const result = await planStoredScenes({ root, story, chapter: 1, provider, force: true });
    expect(provider.calls[0].input).toContain("TARGET SCENE COUNT: exactly 2");
    expect(result.manifest.scenes).toHaveLength(2);
  });
  it("lets the blank UI count use automatic pacing even when the chapter has a saved count", async () => {
    const { root, story } = await fixture();
    await planStoredScenes({ root, story, chapter: 1, provider: new SceneLLM() });
    const provider = new SceneLLM();
    await planStoredScenes({ root, story, chapter: 1, provider, automaticPacing: true });
    expect(provider.calls[0].input).toContain("TARGET SCENE COUNT: approximately");
    expect(provider.calls[0].input).toContain("ALLOWED SCENE COUNT:");
    const { value } = await new SceneLLM().generateStructured(provider.calls[0]);
    expect(provider.calls[0].schema.safeParse({ scenes: Array.from({ length: 100 }, () => value.scenes[0]) }).success).toBe(false);
  });
  it("enforces a requested count before spending on draft review", async () => {
    const { root, story } = await fixture();
    const provider = new SceneLLM();
    await expect(planStoredScenes({ root, story, chapter: 1, provider, targetSceneCount: 1 }))
      .rejects.toThrow("Exactly 1 scenes were requested");
    expect(provider.calls).toHaveLength(1);
    expect(provider.calls[0].input).toContain("TARGET SCENE COUNT: exactly 1");
  });
  it("retries a transient scene-planner failure", async () => { const { root, story } = await fixture(); const provider = new SceneLLM(); const generate = provider.generateStructured.bind(provider); let attempts = 0; provider.generateStructured = async (request: any) => { if (++attempts === 1) throw Object.assign(new Error("temporarily unavailable"), { status: 503, headers: { "retry-after": "0" } }); return generate(request); }; await expect(planStoredScenes({ root, story, chapter: 1, provider })).resolves.toMatchObject({ reused: false }); expect(attempts).toBe(3); });
  it("retries a transient review failure without creating a second draft", async () => {
    const { root, story } = await fixture();
    const provider = new SceneLLM();
    const generate = provider.generateStructured.bind(provider);
    const stages: string[] = [];
    provider.generateStructured = async request => {
      const isReview = request.input.includes("DRAFT SCENES TO REVIEW");
      stages.push(isReview ? "review" : "draft");
      if (stages.length === 2) throw Object.assign(new Error("temporarily unavailable"), { status: 503, headers: { "retry-after": "0" } });
      return generate(request);
    };
    await expect(planStoredScenes({ root, story, chapter: 1, provider })).resolves.toMatchObject({ reused: false });
    expect(stages).toEqual(["draft", "review", "review"]);
  });
  it("identifies a copied narration prompt and rejects it if review leaves it intact", async () => {
    const { root, story, paths } = await fixture();
    const copied = await readFile(paths.narration, "utf8");
    const provider = new SceneLLM();
    const generate = provider.generateStructured.bind(provider);
    provider.generateStructured = async request => {
      const response = await generate(request);
      if (request.input.includes("DRAFT SCENES TO REVIEW")) {
        expect(request.input).toContain('"copiedNarrationPrompt":true');
      }
      response.value.scenes[0].visualPrompt = copied;
      return response;
    };
    await expect(planStoredScenes({ root, story, chapter: 1, provider })).rejects.toThrow("copies the narration");
  });
  it("keeps the automatic draft when review tries to change the scene count", async () => {
    const { root, story } = await fixture();
    const provider = new SceneLLM();
    const generate = provider.generateStructured.bind(provider);
    provider.generateStructured = async request => {
      const response = await generate(request);
      if (!request.input.includes("DRAFT SCENES TO REVIEW")) return response;
      expect(request.instructions).toContain("Return exactly 2 scenes");
      return { value: request.schema.parse({ scenes: response.value.scenes.slice(0, 1) }) };
    };
    const result = await planStoredScenes({ root, story, chapter: 1, provider });
    expect(result.manifest.scenes.map(scene => scene.summary)).toEqual(["Mara enters the observatory.", "The star map ignites."]);
    expect(result.warnings).toContain("Scene review returned a different scene count. Kept the 2-scene draft.");
    expect(provider.calls).toHaveLength(2);
  });
  it.each([true, false])("applies a boundary correction only when it covers narration (valid=%s)", async valid => {
    const { root, story } = await fixture();
    const provider = new SceneLLM();
    const generate = provider.generateStructured.bind(provider);
    provider.generateStructured = async request => {
      const response = await generate(request);
      const scenes = response.value.scenes;
      const review = request.input.includes("DRAFT SCENES TO REVIEW");
      if (review) expect(request.input).toContain("assignedNarration");
      scenes[0].narrationStartWord = 0;
      scenes[0].narrationEndWord = review ? 5 : 7;
      scenes[1].narrationStartWord = review ? (valid ? 5 : 6) : 7;
      scenes[1].narrationEndWord = 13;
      if (review) scenes[0].visualPrompt = "Revised observatory shot";
      return response;
    };
    const { manifest, warnings } = await planStoredScenes({ root, story, chapter: 1, provider });
    expect(manifest.scenes[0]).toMatchObject({
      narrationEndWord: valid ? 5 : 7,
      visualPrompt: valid ? "Revised observatory shot" : "Mara beneath the brass telescope",
    });
    expect(manifest.scenes[1]?.narrationStartWord).toBe(manifest.scenes[0]?.narrationEndWord);
    expect(manifest.scenes[1]?.narrationEndWord).toBe(13);
    expect(provider.calls).toHaveLength(valid ? 2 : 3);
    if (!valid) expect(warnings).toContain("Scene review returned invalid narration boundaries and could not preserve the original spans on retry. Kept the draft.");
  });
  it("accepts shot improvements when a bounded retry keeps the original narration partition", async () => {
    const { root, story } = await fixture();
    const provider = new SceneLLM();
    const generate = provider.generateStructured.bind(provider);
    provider.generateStructured = async request => {
      const response = await generate(request);
      const [first, second] = response.value.scenes;
      const fixed = request.instructions.includes("Keep every supplied draft word span exactly");
      const review = request.input.includes("DRAFT SCENES TO REVIEW");
      Object.assign(first, {
        narrationStartWord: 0, narrationEndWord: 7,
        ...(review ? { visualPrompt: "Mara looks up at the brass telescope through the open hatch." } : {}),
      });
      Object.assign(second, { narrationStartWord: review && !fixed ? 8 : 7, narrationEndWord: 13 });
      return response;
    };
    const result = await planStoredScenes({ root, story, chapter: 1, provider });
    expect(result.manifest.scenes[0]).toMatchObject({ narrationEndWord: 7, visualPrompt: expect.stringContaining("open hatch") });
    expect(result.warnings).toContain("Scene review returned invalid narration boundaries. Reviewed again using the original scene spans.");
    expect(provider.calls).toHaveLength(3);
  });
  it("keeps manual edits as the image-generation source of truth", async () => { const { root, story } = await fixture(); const result = await planStoredScenes({ root, story, chapter: 1, provider: new SceneLLM() }); const scenes = structuredClone(result.manifest.scenes); scenes[0]!.visualPrompt = "A manually art-directed brass observatory"; const updated = await updateStoredSceneManifest({ root, story, chapter: 1, scenes }); expect(updated.manuallyEdited).toBe(true); expect(updated.manualRevision).toBe(1); expect(updated.scenes[0]!.visualPrompt).toContain("manually art-directed"); expect(updated.scenes[0]!.artwork.status).toBe("pending"); });
  it("saves only the selected chapter scene and rejects an outdated draft", async () => {
    const { root, story } = await fixture();
    const planned = await planStoredScenes({ root, story, chapter: 1, provider: new SceneLLM() });
    const original = planned.manifest.scenes[0]!;
    const edited = { ...original, visualPrompt: "A revised brass telescope", artwork: { ...original.artwork, review: "approved" as const } };
    const updated = await updateStoredScene({ root, story, chapter: 1, sceneId: original.id, scene: edited, expectedFingerprint: sceneContentFingerprint(original) });
    expect(updated.scenes[0]!.visualPrompt).toBe(edited.visualPrompt);
    expect(updated.scenes[0]!.artwork.review).toBe("unreviewed");
    expect(updated.scenes[1]).toEqual(planned.manifest.scenes[1]);
    await expect(updateStoredScene({ root, story, chapter: 1, sceneId: original.id, scene: edited, expectedFingerprint: sceneContentFingerprint(original) })).rejects.toThrow("changed since it was opened");
  });
  it("saves single and bulk scene drafts with display-only artwork dimensions", async () => {
    const { root, story } = await fixture();
    await planStoredScenes({ root, story, chapter: 1, provider: new SceneLLM() });
    await generateStoredArtwork({ root, story, chapter: 1, provider: new FakeImages(), sceneId: "scene-001" });
    const { scenes } = sceneManifestSchema.parse(JSON.parse(await readFile(storyPaths(root, story.slug, 1).scenesManifest, "utf8")));
    const original = scenes[0]!;
    const versions = original.artwork.versions;
    expect(versions.length).toBeGreaterThan(0);
    const draft = { ...original, summary: "Cast edit", artwork: {
      ...original.artwork, versions: versions.map(version => ({ ...version, original: { width: 1280, height: 720 } })),
    } };
    const single = await updateStoredScene({ root, story, chapter: 1, sceneId: original.id, scene: draft, expectedFingerprint: sceneEditFingerprint(original) });
    expect(single.scenes[0]?.summary).toBe("Cast edit");
    expect(single.scenes[0]?.artwork.versions).toEqual(versions);
    const bulk = await updateStoredSceneManifest({ root, story, chapter: 1, scenes: [{ ...draft, summary: "Bulk edit" }, ...single.scenes.slice(1)] });
    expect(bulk.scenes[0]?.summary).toBe("Bulk edit");
    expect(bulk.scenes[0]?.artwork.versions).toEqual(versions);
  });

  it("re-resolves Chapter scene entity IDs from edited character names and removes stale identities", async () => {
    const { root, story, paths } = await fixture();
    await atomicWriteJson(paths.bibleUpdate, { chapterSummary: "Two canonical characters.", characters: [
      { canonicalEnglishName: "Mara", originalName: "瑪拉", description: "", firstSeenChapter: 1, lastSeenChapter: 1, aliases: ["Mara Vale"] },
      { canonicalEnglishName: "Zhang Yongxing", originalName: "张永兴", description: "", firstSeenChapter: 1, lastSeenChapter: 1, aliases: [] },
    ] });
    const planned = await planStoredScenes({ root, story, chapter: 1, provider: new SceneLLM() });
    let scene = planned.manifest.scenes[0]!;
    const maraId = scene.entityIds![0]!;
    const saveCharacters = async (characters: string[]) => {
      const result = await updateStoredScene({ root, story, chapter: 1, sceneId: scene.id, scene: { ...scene, characters, entityIds: scene.entityIds }, expectedFingerprint: sceneContentFingerprint(scene) });
      scene = result.scenes[0]!;
      return scene.entityIds ?? [];
    };
    const zhangIds = await saveCharacters(["Zhang Yongxing"]);
    expect(zhangIds).toHaveLength(1); expect(zhangIds[0]).not.toBe(maraId);
    expect(await saveCharacters([])).toEqual([]);
    const both = await saveCharacters(["Mara", "Zhang Yongxing"]);
    expect(both).toHaveLength(2);
    const reordered = await saveCharacters(["Zhang Yongxing", "Mara"]);
    expect(reordered).toEqual([...both].reverse());
    expect(await saveCharacters(["Unresolved name"])).toEqual([]);
    expect(await saveCharacters(["Mara Vale"])).toEqual([maraId]);
    const currentManifest = sceneManifestSchema.parse(JSON.parse(await readFile(paths.scenesManifest, "utf8")));
    const bulkSaved = await updateStoredSceneManifest({ root, story, chapter: 1, scenes: currentManifest.scenes.map((item, index) => index === 0 ? { ...item, characters: ["Zhang Yongxing"], entityIds: [maraId] } : item) });
    expect(bulkSaved.scenes[0]!.entityIds).toHaveLength(1);
    expect(bulkSaved.scenes[0]!.entityIds[0]).not.toBe(maraId);
  });
  it("rejects stale single-scene saves when any editable field changed, but ignores artwork-only changes", async () => {
    const { root, story, paths } = await fixture();
    const planned = await planStoredScenes({ root, story, chapter: 1, provider: new SceneLLM() });
    const original = planned.manifest.scenes[0]!;
    const variants: Array<[string, Partial<typeof original>]> = [
      ["disabled", { disabled: true }],
      ["entityIds", { entityIds: ["ent_000000000000000000000001"] }],
      ["direction", { direction: { lighting: "blue" } as NonNullable<typeof original.direction> }],
      ["overrides", { overrides: { customVisualPrompt: "hand-set" } as NonNullable<typeof original.overrides> }],
      ["visualChanges", { visualChanges: { characters: [{ name: "Mara", op: "update", set: { wardrobe: "red coat" } }] } }],
      ["characters", { characters: ["Someone else"] }],
      ["timing", { startSeconds: 0.25, endSeconds: 12.25 }],
    ];
    for (const [field, patch] of variants) {
      await atomicWriteJson(paths.scenesManifest, { ...planned.manifest, scenes: [{ ...original, ...patch }, planned.manifest.scenes[1]] });
      await expect(updateStoredScene({ root, story, chapter: 1, sceneId: original.id, scene: original, expectedFingerprint: sceneContentFingerprint(original) }), field).rejects.toThrow("changed since it was opened");
    }
    await atomicWriteJson(paths.scenesManifest, { ...planned.manifest, scenes: [{ ...original, artwork: { ...original.artwork, status: "complete", review: "approved", imageFingerprint: "image-only-change" } }, planned.manifest.scenes[1]] });
    const saved = await updateStoredScene({ root, story, chapter: 1, sceneId: original.id, scene: { ...original, visualPrompt: "Edited after image review" }, expectedFingerprint: sceneContentFingerprint(original) });
    expect(saved.scenes[0]!.visualPrompt).toBe("Edited after image review");
    expect(saved.scenes[0]!.artwork.imageFingerprint).toBe("image-only-change");
  });
  it("proposal fingerprints track all editable scene and narration-linked inputs", async () => {
    const { root, story } = await fixture();
    const scene = (await planStoredScenes({ root, story, chapter: 1, provider: new SceneLLM() })).manifest.scenes[0]!;
    const original = sceneProposalSourceFingerprint(scene);
    const variants: Array<Partial<typeof scene>> = [
      { characters: ["Zhang Yongxing"], entityIds: ["ent_000000000000000000000001"] },
      { entityIds: ["ent_000000000000000000000001"] },
      { disabled: true },
      { direction: { lighting: "blue" } as NonNullable<typeof scene.direction> },
      { overrides: { customVisualPrompt: "new" } as NonNullable<typeof scene.overrides> },
      { visualChanges: { environment: { set: { weather: "rain" } } } },
      { startSeconds: scene.startSeconds + 0.1 },
      { narrationText: "A different linked narration span" },
    ];
    for (const patch of variants) expect(sceneProposalSourceFingerprint({ ...scene, ...patch })).not.toBe(original);
    expect(sceneProposalSourceFingerprint({ ...scene, artwork: { ...scene.artwork, review: "approved" } })).toBe(original);
  });
  it("limits a selected Chapter artwork dry run to the requested scenes without image calls", async () => {
    const { root, story } = await fixture();
    await planStoredScenes({ root, story, chapter: 1, provider: new SceneLLM() });
    const images = new FakeImages();
    const report = await generateStoredArtwork({ root, story, chapter: 1, provider: images, sceneIds: ["scene-002"], dryRun: true });
    expect(report.sceneIds).toEqual(["scene-002"]);
    expect(images.calls).toHaveLength(0);
    await expect(generateStoredArtwork({ root, story, chapter: 1, provider: images, sceneIds: ["scene-099"], dryRun: true })).rejects.toThrow("not found");
  });
  it("does not mark Chapter artwork complete when a selected job leaves another scene ungenerated", async () => {
    const { root, story, paths } = await fixture();
    await planStoredScenes({ root, story, chapter: 1, provider: new SceneLLM() });
    const images = new FakeImages();
    const result = await generateStoredArtwork({ root, story, chapter: 1, provider: images, sceneIds: ["scene-001"] });
    expect(result.generated).toBe(1);
    const chapter = chapterSchema.parse(JSON.parse(await readFile(paths.chapterMeta, "utf8")));
    expect(chapter.stages.artwork.status).toBe("pending");
  });
  it("previews chapter scene regeneration without writes and rejects a stale proposal", async () => {
    const { root, story, paths } = await fixture();
    await planStoredScenes({ root, story, chapter: 1, provider: new SceneLLM() });
    const provider = new SceneLLM();
    provider.generateStructured = async (request: any) => ({ value: request.schema.parse({ visualPrompt: "A more cinematic brass observatory" }) });
    const before = await readFile(paths.scenesManifest, "utf8");
    const proposal = await previewStoredSceneRegeneration({ root, story, chapter: 1, sceneId: "scene-001", mode: "image_prompt", provider });
    expect(proposal.proposed.visualPrompt).toBe("A more cinematic brass observatory");
    expect(await readFile(paths.scenesManifest, "utf8")).toBe(before);
    const applied = await applyStoredSceneRegeneration({ root, story, chapter: 1, sceneId: "scene-001", proposal });
    expect(applied.scenes[0]!.visualPrompt).toBe(proposal.proposed.visualPrompt);
    expect(applied.scenes[0]!.summary).toBe(proposal.current.summary);
    await expect(applyStoredSceneRegeneration({ root, story, chapter: 1, sceneId: "scene-001", proposal })).rejects.toThrow("changed since the proposal");
    const currentScene = applied.scenes[0]!;
    const nextProposal = await previewStoredSceneRegeneration({ root, story, chapter: 1, sceneId: currentScene.id, mode: "image_prompt", provider });
    await updateStoredScene({ root, story, chapter: 1, sceneId: currentScene.id, scene: { ...currentScene, direction: { lighting: "blue" } }, expectedFingerprint: sceneContentFingerprint(currentScene) });
    await expect(applyStoredSceneRegeneration({ root, story, chapter: 1, sceneId: currentScene.id, proposal: nextProposal })).rejects.toThrow("changed since the proposal");
  });
  it("documents per-scene fields, the importance rubric, and subtitle timing usage", () => {
    expect(SCENE_PLANNER_PROMPT_VERSION).toBe("scene-planner-v52-separation-review");
    expect(scenePlannerInstructions).toMatch(/summary.*characters.*location/s);
    expect(scenePlannerInstructions).toMatch(/major for a pivotal set-piece.*standard for a normal story beat.*transition for connective/s);
    expect(scenePlannerInstructions).toMatch(/OPTIONAL SUBTITLE TIMING is provided, use it/i);
  });
});

describe("artwork generation", () => {
  it("keeps chapter audio covered after adding and enabling a blank scene", async () => {
    const { root, story } = await fixture();
    const planned = await planStoredScenes({ root, story, chapter: 1, provider: new SceneLLM() });
    const blank = emptySceneAtEnd(planned.manifest.scenes, planned.manifest.durationSeconds);
    const added = await updateStoredSceneManifest({ root, story, chapter: 1, scenes: [...planned.manifest.scenes, blank] });
    expect(added.scenes[2]).toMatchObject({ id: "scene-003", disabled: true, summary: "", visualPrompt: "" });
    expect(added.scenes.filter((scene) => !scene.disabled).map((scene) => [scene.startSeconds, scene.endSeconds])).toEqual([[0, 12], [12, 30]]);
    await expect(updateStoredSceneManifest({ root, story, chapter: 1, scenes: added.scenes.map((scene) => scene.id === blank.id ? { ...scene, disabled: false } : scene) })).rejects.toThrow("Fill in");
    const enabled = await updateStoredSceneManifest({ root, story, chapter: 1, scenes: added.scenes.map((scene) => scene.id === blank.id ? { ...scene, disabled: false, summary: "A new beat", visualPrompt: "A new frame" } : scene) });
    const active = enabled.scenes.filter((scene) => !scene.disabled);
    expect(active[0]!.startSeconds).toBe(0);
    expect(active[1]!.startSeconds).toBe(active[0]!.endSeconds);
    expect(active[2]!.startSeconds).toBe(active[1]!.endSeconds);
    expect(active[2]!.endSeconds).toBe(30);
    const removed = await updateStoredSceneManifest({ root, story, chapter: 1, scenes: enabled.scenes.filter((scene) => scene.id !== blank.id) });
    expect(emptySceneAtEnd(removed.scenes, removed.durationSeconds, removed.nextSceneNumber).id).toBe("scene-004");
  });
  it("supports dry-run estimates, partial regeneration, fingerprints, and review states", async () => { const { root, story, paths } = await fixture(); await planStoredScenes({ root, story, chapter: 1, provider: new SceneLLM() }); const images = new FakeImages(); const estimate = await generateStoredArtwork({ root, story, chapter: 1, provider: images, dryRun: true }); expect(estimate.imagesToGenerate).toBe(2); expect(images.calls).toHaveLength(0); const one = await generateStoredArtwork({ root, story, chapter: 1, provider: images, sceneId: "scene-001" }); expect(one.generated).toBe(1); expect(images.calls).toHaveLength(1); const reused = await generateStoredArtwork({ root, story, chapter: 1, provider: images, sceneId: "scene-001" }); expect(reused.generated).toBe(0); await reviewStoredArtwork({ root, story, chapter: 1, sceneId: "scene-001", review: "approved" }); const manifest = sceneManifestSchema.parse(JSON.parse(await readFile(paths.scenesManifest, "utf8"))); expect(manifest.scenes[0]!.artwork.review).toBe("approved"); expect(manifest.scenes[0]!.artwork.versions[0]?.promptFingerprint).toBe(manifest.scenes[0]!.artwork.fingerprint); });
  it("excludes disabled scenes from artwork generation, preflight, freshness, and stage counts while preserving their history", async () => {
    const { root, story, paths } = await fixture();
    const planned = await planStoredScenes({ root, story, chapter: 1, provider: new SceneLLM() });
    const manifest = structuredClone(planned.manifest);
    manifest.scenes[1]!.disabled = true;
    manifest.scenes[1]!.artwork.status = "pending";
    manifest.scenes[1]!.artwork.review = "rejected";
    manifest.scenes[1]!.artwork.error = "preserved disabled history";
    await atomicWriteJson(paths.scenesManifest, manifest);
    const images = new FakeImages();
    const estimate = await generateStoredArtwork({ root, story, chapter: 1, provider: images, dryRun: true });
    expect(estimate.imagesToGenerate).toBe(1);
    expect(estimate.sceneIds).toEqual(["scene-001"]);
    expect(estimate.preflight?.entities.flatMap((entity: any) => entity.affectedSceneIds)).not.toContain("1:scene-002");
    const selectedDisabled = await generateStoredArtwork({ root, story, chapter: 1, provider: images, sceneIds: ["scene-002"], dryRun: true });
    expect(selectedDisabled.imagesToGenerate).toBe(0);
    expect(selectedDisabled.skippedDisabledSceneIds).toEqual(["scene-002"]);
    const selectedDisabledRun = await generateStoredArtwork({ root, story, chapter: 1, provider: images, sceneId: "scene-002" });
    expect(selectedDisabledRun.generated).toBe(0);
    expect(selectedDisabledRun.skippedDisabledSceneIds).toEqual(["scene-002"]);
    expect(images.calls).toHaveLength(0);
    const generated = await generateStoredArtwork({ root, story, chapter: 1, provider: images });
    expect(generated.generated).toBe(1);
    expect(images.calls).toHaveLength(1);
    const saved = sceneManifestSchema.parse(JSON.parse(await readFile(paths.scenesManifest, "utf8")));
    expect(saved.scenes[1]).toMatchObject({ disabled: true, artwork: { status: "pending", review: "rejected", error: "preserved disabled history" } });
    expect((await generateStoredArtwork({ root, story, chapter: 1, provider: images, dryRun: true })).imagesToGenerate).toBe(0);
    const chapter = chapterSchema.parse(JSON.parse(await readFile(paths.chapterMeta, "utf8")));
    expect(chapter.stages.artwork.status).toBe("complete");
    expect(chapter.scenes).toEqual({ total: 2, generated: 1, approved: 0 });
  });
  it("reuses matching artwork after a scene is re-enabled", async () => {
    const { root, story, paths } = await fixture();
    await planStoredScenes({ root, story, chapter: 1, provider: new SceneLLM() });
    const images = new FakeImages();
    await generateStoredArtwork({ root, story, chapter: 1, provider: images });
    const before = sceneManifestSchema.parse(JSON.parse(await readFile(paths.scenesManifest, "utf8")));
    const disabledArtwork = structuredClone(before.scenes[1]!.artwork);
    before.scenes[1]!.disabled = true;
    await atomicWriteJson(paths.scenesManifest, before);
    expect((await generateStoredArtwork({ root, story, chapter: 1, provider: images })).generated).toBe(0);
    const enabledAgain = sceneManifestSchema.parse(JSON.parse(await readFile(paths.scenesManifest, "utf8")));
    enabledAgain.scenes[1]!.disabled = false;
    await atomicWriteJson(paths.scenesManifest, enabledAgain);
    expect((await generateStoredArtwork({ root, story, chapter: 1, provider: images })).generated).toBe(0);
    expect(images.calls).toHaveLength(2);
    const after = sceneManifestSchema.parse(JSON.parse(await readFile(paths.scenesManifest, "utf8")));
    expect(after.scenes[1]!.artwork).toEqual(disabledArtwork);
  });
  it("keeps the Chapter artwork aggregate ready when a finished scene is disabled", async () => {
    const { root, story, paths } = await fixture();
    await planStoredScenes({ root, story, chapter: 1, provider: new SceneLLM() });
    await generateStoredArtwork({ root, story, chapter: 1, provider: new FakeImages() });
    const scene = sceneManifestSchema.parse(JSON.parse(await readFile(paths.scenesManifest, "utf8"))).scenes[1]!;
    const history = structuredClone(scene.artwork);
    await updateStoredScene({ root, story, chapter: 1, sceneId: scene.id, scene: { ...scene, disabled: true }, expectedFingerprint: sceneContentFingerprint(scene) });
    const chapter = chapterSchema.parse(JSON.parse(await readFile(paths.chapterMeta, "utf8")));
    const after = sceneManifestSchema.parse(JSON.parse(await readFile(paths.scenesManifest, "utf8")));
    expect(chapter.stages.artwork.status).toBe("complete");
    expect(chapter.stages.video.status).toBe("pending");
    expect(after.scenes[1]!.artwork).toEqual(history);
    expect(after.scenes[1]!.disabled).toBe(true);
  });
  it("regenerates only edited scenes, remakes art after style changes, and leaves TTS untouched", async () => { const { root, story, paths } = await fixture(); const planner = new SceneLLM(); const planned = await planStoredScenes({ root, story, chapter: 1, provider: planner }); const images = new FakeImages(); await generateStoredArtwork({ root, story, chapter: 1, provider: images }); const beforeChapter = chapterSchema.parse(JSON.parse(await readFile(paths.chapterMeta, "utf8"))); const edited = structuredClone(planned.manifest.scenes); edited[1]!.visualPrompt = "A hand-directed cobalt constellation map"; await updateStoredSceneManifest({ root, story, chapter: 1, scenes: edited }); const partial = await generateStoredArtwork({ root, story, chapter: 1, provider: images }); expect(partial.generated).toBe(1); expect(images.calls).toHaveLength(3); const restyled = { ...story, artwork: { ...story.artwork, stylePrompt: `${story.artwork.stylePrompt}, watercolor texture` } }; const styleRun = await generateStoredArtwork({ root, story: restyled, chapter: 1, provider: images }); expect(styleRun.generated).toBe(2); expect(images.calls).toHaveLength(5); expect(planner.calls).toHaveLength(2); const afterChapter = chapterSchema.parse(JSON.parse(await readFile(paths.chapterMeta, "utf8"))); expect(afterChapter.stages.tts).toEqual(beforeChapter.stages.tts); });
  it("routes providers without coupling scene planning to a vendor", () => { const images = new FakeImages(); expect(new ImageProviderRouter(new Map([["openai", images]])).forName("openai")).toBe(images); expect(() => new ImageProviderRouter(new Map()).forName("missing")).toThrow("not registered"); });
  it("verifies cached image bytes and does not require credentials for an intact cache hit", async () => {
    const { root, story, paths } = await fixture(); await planStoredScenes({ root, story, chapter: 1, provider: new SceneLLM() }); const images = new FakeImages(); await generateStoredArtwork({ root, story, chapter: 1, provider: images, sceneId: "scene-001" });
    const cacheOnly: ImageProvider = { name: images.name, version: images.version, validateConfiguration: async () => { throw new Error("missing key"); }, generate: (request) => images.generate(request) }; await expect(generateStoredArtwork({ root, story, chapter: 1, provider: cacheOnly, sceneId: "scene-001" })).resolves.toMatchObject({ generated: 0, reused: 1 });
    await atomicWrite(sceneImagePath(root, story.slug, 1, "scene-001"), Buffer.from("tampered")); await expect(reviewStoredArtwork({ root, story, chapter: 1, sceneId: "scene-001", review: "approved" })).rejects.toThrow("intact");
    await generateStoredArtwork({ root, story, chapter: 1, provider: images, sceneId: "scene-001" }); expect(images.calls).toHaveLength(2); expect((await readFile(paths.scenesManifest, "utf8"))).toContain("imageFingerprint");
  });
  it("retries a transient image-provider failure", async () => { const { root, story } = await fixture(); await planStoredScenes({ root, story, chapter: 1, provider: new SceneLLM() }); const images = new FakeImages(); const generate = images.generate.bind(images); let attempts = 0; images.generate = async (request: any) => { if (++attempts === 1) throw Object.assign(new Error("temporarily unavailable"), { status: 503, headers: { "retry-after": "0" } }); return generate(request); }; await expect(generateStoredArtwork({ root, story, chapter: 1, provider: images, sceneId: "scene-001" })).resolves.toMatchObject({ generated: 1 }); expect(attempts).toBe(2); });
  it("derives composition orientation from the configured artwork size", async () => {
    const { root, story } = await fixture(); await planStoredScenes({ root, story, chapter: 1, provider: new SceneLLM() });
    const landscapeImages = new FakeImages(); await generateStoredArtwork({ root, story, chapter: 1, provider: landscapeImages, sceneId: "scene-001" }); expect(landscapeImages.calls[0].prompt).toContain("landscape-safe composition");
    const portraitStory = { ...story, artwork: { ...story.artwork, aspectRatio: "9:16" as const, size: "1024x1536" as const } }; const portraitImages = new FakeImages(); await generateStoredArtwork({ root, story: portraitStory, chapter: 1, provider: portraitImages, sceneId: "scene-002" }); expect(portraitImages.calls[0].prompt).toContain("portrait-safe composition");
    expect(landscapeImages.calls[0].prompt).not.toContain("16:9-safe");
  });
});

describe("scene artwork video selection", () => {
  it("keeps presentation through full replanning, but never gives it to a new scene", async () => {
    const { root, story, paths } = await fixture();
    const planned = await planStoredScenes({ root, story, chapter: 1, provider: new SceneLLM() });
    const scenes = structuredClone(planned.manifest.scenes);
    scenes[0]!.videoTreatment = { motion: "pan_left" };
    await updateStoredSceneManifest({ root, story, chapter: 1, scenes });
    const provider = new SceneLLM();
    provider.generateStructured = async (request: any) => ({ value: request.schema.parse({ scenes: [
      { summary: "Replanned observatory", startSeconds: 0, endSeconds: 12, characters: ["Mara"], visualPrompt: "New observatory angle", importance: "major" },
      { summary: "Replanned stars", startSeconds: 12, endSeconds: 20, characters: ["Mara"], visualPrompt: "Different stars", importance: "standard" },
      { summary: "New final beat", startSeconds: 20, endSeconds: 30, characters: ["Mara"], visualPrompt: "An unfamiliar doorway", importance: "standard" },
    ] }) });
    const replanned = await planStoredScenes({ root, story: { ...story, scenes: { ...story.scenes, targetDurationSeconds: 10 } }, chapter: 1, provider, force: true, targetSceneCount: 3 });
    expect(replanned.manifest.scenes[0]!.videoTreatment).toEqual({ motion: "pan_left" });
    expect(replanned.manifest.scenes[2]!.videoTreatment).toBeUndefined();
    expect(sceneManifestSchema.parse(JSON.parse(await readFile(paths.scenesManifest, "utf8"))).scenes[0]!.videoTreatment).toEqual({ motion: "pan_left" });
  });
  it("keeps edit concurrency separate from artwork and rejects a second stale treatment save", async () => {
    const { root, story } = await fixture();
    const scene = (await planStoredScenes({ root, story, chapter: 1, provider: new SceneLLM() })).manifest.scenes[0]!;
    const changed = { ...scene, videoTreatment: { motion: "pan_left" as const } };
    expect(sceneEditFingerprint(changed)).not.toBe(sceneEditFingerprint(scene));
    expect(sceneContentFingerprint(changed)).toBe(sceneContentFingerprint(scene));
    await updateStoredScene({ root, story, chapter: 1, sceneId: scene.id, scene: changed, expectedFingerprint: sceneEditFingerprint(scene) });
    await expect(updateStoredScene({ root, story, chapter: 1, sceneId: scene.id, scene: { ...scene, videoTreatment: { motion: "zoom_out" } }, expectedFingerprint: sceneEditFingerprint(scene) })).rejects.toThrow("changed since it was opened");
  });
  it("retains the old chapter MP4 while presentation becomes stale and rerenders current", async () => {
    const { root, story, paths } = await fixture();
    const videoStory = { ...story, video: { ...story.video, subtitleMode: "none" as const } };
    await planStoredScenes({ root, story: videoStory, chapter: 1, provider: new SceneLLM() });
    await generateStoredArtwork({ root, story: videoStory, chapter: 1, provider: new FakeImages() });
    const manifest = sceneManifestSchema.parse(JSON.parse(await readFile(paths.scenesManifest, "utf8")));
    for (const scene of manifest.scenes) scene.artwork.review = "approved";
    await atomicWriteJson(paths.scenesManifest, manifest);
    const processor = new CaptureVideo();
    await renderStoredChapterVideo({ root, story: videoStory, chapter: 1, processor });
    expect((await getChapterStatusReadModel(root, story.slug))[0]).toMatchObject({ video: "complete", videoStale: false, videoAvailable: true });
    const previousVideo = await readFile(paths.video);
    const scene = sceneManifestSchema.parse(JSON.parse(await readFile(paths.scenesManifest, "utf8"))).scenes[0]!;
    await updateStoredScene({ root, story: videoStory, chapter: 1, sceneId: scene.id, scene: { ...scene, videoTreatment: { motion: "still" } }, expectedFingerprint: sceneEditFingerprint(scene) });
    await invalidateChapterStatusDerivedReads(root, story.slug);
    expect(await readFile(paths.video)).toEqual(previousVideo);
    expect((await getChapterStatusReadModel(root, story.slug))[0]).toMatchObject({ video: "stale", videoStale: true, videoAvailable: true, scenePlanning: "complete", artwork: "complete", audioMastering: "complete" });
    const staleChapter = chapterSchema.parse(JSON.parse(await readFile(paths.chapterMeta, "utf8")));
    expect(staleChapter.stages.subtitles.status).toBe("pending");
    await renderStoredChapterVideo({ root, story: videoStory, chapter: 1, processor });
    await invalidateChapterStatusDerivedReads(root, story.slug);
    expect((await getChapterStatusReadModel(root, story.slug))[0]).toMatchObject({ video: "complete", videoStale: false });
  });
  it("changes only the chapter video input when a scene treatment is edited", async () => {
    const { root, story, paths } = await fixture();
    await planStoredScenes({ root, story, chapter: 1, provider: new SceneLLM() });
    await generateStoredArtwork({ root, story, chapter: 1, provider: new FakeImages() });
    const initial = sceneManifestSchema.parse(JSON.parse(await readFile(paths.scenesManifest, "utf8")));
    const scene = initial.scenes[0]!;
    const result = await updateStoredScene({ root, story, chapter: 1, sceneId: scene.id, scene: { ...scene, videoTreatment: { motion: "pan_left", transitionOut: { mode: "slide", durationSeconds: 0.4 } } }, expectedFingerprint: sceneContentFingerprint(scene) });
    expect(result.scenes[0]!.artwork.imageFingerprint).toBe(scene.artwork.imageFingerprint);
    expect(result.manualRevision).toBe(initial.manualRevision);
    const chapter = chapterSchema.parse(JSON.parse(await readFile(paths.chapterMeta, "utf8")));
    expect(chapter.stages.audioMastering.status).toBe("complete");
    expect(chapter.stages.scenePlanning.status).toBe("complete");
    expect(chapter.stages.artwork.status).toBe("complete");
    expect(result.scenes[0]!.videoTreatment?.motion).toBe("pan_left");
    const reset = await updateStoredScene({ root, story, chapter: 1, sceneId: scene.id, scene: { ...result.scenes[0], videoTreatment: undefined }, expectedFingerprint: sceneEditFingerprint(result.scenes[0]!) });
    expect(reset.scenes[0]!.videoTreatment).toBeUndefined();
    expect(reset.scenes[0]!.artwork.imageFingerprint).toBe(scene.artwork.imageFingerprint);
  });
  it("uses a complete approved scene reel and emits ordered FFmpeg image inputs", async () => { const { root, story, paths } = await fixture(); await planStoredScenes({ root, story, chapter: 1, provider: new SceneLLM() }); const images = new FakeImages(); await generateStoredArtwork({ root, story, chapter: 1, provider: images }); const raw = JSON.parse(await readFile(paths.scenesManifest, "utf8")) as SceneManifest; for (const scene of raw.scenes) scene.artwork.review = "approved"; await atomicWriteJson(paths.scenesManifest, raw); const video = new CaptureVideo(); await renderStoredChapterVideo({ root, story: { ...story, video: { ...story.video, subtitleMode: "none" } }, chapter: 1, processor: video }); expect(video.input.sceneArtwork).toHaveLength(2); const command = buildVideoArgs({ ...video.input, audioDurationSeconds: 30 }, "out.mp4", { ...story.video, subtitleMode: "none" }).join(" "); expect(command).toContain("scene-001-v1.png"); expect(command).toContain("xfade=transition=fade"); });
  it("omits disabled Chapter artwork, re-times active scenes to audio, and fingerprints enablement only", async () => {
    const { root, story, paths } = await fixture();
    const planned = await planStoredScenes({ root, story, chapter: 1, provider: new SceneLLM() });
    const threeScenePlan = structuredClone(planned.manifest);
    const third = structuredClone(threeScenePlan.scenes[1]!);
    third.id = "scene-003"; third.summary = "A third visual beat."; third.startSeconds = 20; third.endSeconds = 30;
    threeScenePlan.scenes[0]!.startSeconds = 0; threeScenePlan.scenes[0]!.endSeconds = 10;
    threeScenePlan.scenes[1]!.startSeconds = 10; threeScenePlan.scenes[1]!.endSeconds = 20;
    threeScenePlan.scenes.push(third);
    await atomicWriteJson(paths.scenesManifest, sceneManifestSchema.parse(threeScenePlan));
    await generateStoredArtwork({ root, story, chapter: 1, provider: new FakeImages() });
    const manifest = sceneManifestSchema.parse(JSON.parse(await readFile(paths.scenesManifest, "utf8")));
    for (const scene of manifest.scenes) scene.artwork.review = "approved";
    const preservedDisabledImageFingerprint = manifest.scenes[1]!.artwork.imageFingerprint;
    await atomicWriteJson(paths.scenesManifest, manifest);
    const videoStory = { ...story, video: { ...story.video, subtitleMode: "none" as const } };
    const renderer = new CaptureVideo();
    const first = await renderStoredChapterVideo({ root, story: videoStory, chapter: 1, processor: renderer });
    expect(first.reused).toBe(false);
    expect(renderer.input.sceneArtwork).toHaveLength(3);
    const disabledManifest = sceneManifestSchema.parse(JSON.parse(await readFile(paths.scenesManifest, "utf8")));
    disabledManifest.scenes[1]!.disabled = true;
    disabledManifest.scenes[1]!.artwork.review = "rejected";
    disabledManifest.scenes[1]!.artwork.status = "failed";
    await atomicWriteJson(paths.scenesManifest, disabledManifest);
    await atomicWrite(sceneImagePath(root, story.slug, 1, "scene-002"), "corrupt disabled art");
    const disabledRender = await renderStoredChapterVideo({ root, story: videoStory, chapter: 1, processor: renderer });
    expect(disabledRender.reused).toBe(false);
    expect(renderer.input.sceneArtwork).toHaveLength(2);
    expect(renderer.input.sceneArtwork.map((item: any) => item.durationSeconds)).toEqual([15, 15]);
    expect(renderer.input.sceneArtwork.reduce((sum: number, item: any) => sum + item.durationSeconds, 0)).toBe(30);
    expect(renderer.input.sceneArtwork.map((item: any) => item.path)).not.toContain(sceneImagePath(root, story.slug, 1, "scene-002"));
    const changedDisabledHistory = sceneManifestSchema.parse(JSON.parse(await readFile(paths.scenesManifest, "utf8")));
    changedDisabledHistory.scenes[1]!.artwork.review = "unreviewed";
    changedDisabledHistory.scenes[1]!.artwork.fingerprint = "changed-disabled-fingerprint";
    await atomicWriteJson(paths.scenesManifest, changedDisabledHistory);
    expect((await renderStoredChapterVideo({ root, story: videoStory, chapter: 1, processor: renderer })).reused).toBe(true);
    const reenabled = sceneManifestSchema.parse(JSON.parse(await readFile(paths.scenesManifest, "utf8")));
    reenabled.scenes[1]!.disabled = false;
    reenabled.scenes[1]!.artwork.status = "complete";
    reenabled.scenes[1]!.artwork.review = "approved";
    reenabled.scenes[1]!.artwork.imageFingerprint = preservedDisabledImageFingerprint;
    await atomicWriteJson(paths.scenesManifest, reenabled);
    await atomicWrite(sceneImagePath(root, story.slug, 1, "scene-002"), PNG_1X1);
    expect((await renderStoredChapterVideo({ root, story: videoStory, chapter: 1, processor: renderer })).reused).toBe(false);
    expect(renderer.input.sceneArtwork).toHaveLength(3);
  });
  it("uses intact unreviewed scene images instead of falling back", async () => { const { root, story } = await fixture(); await planStoredScenes({ root, story, chapter: 1, provider: new SceneLLM() }); await generateStoredArtwork({ root, story, chapter: 1, provider: new FakeImages() }); await reviewStoredArtwork({ root, story, chapter: 1, sceneId: "scene-001", review: "approved" }); const video = new CaptureVideo(); await renderStoredChapterVideo({ root, story: { ...story, video: { ...story.video, subtitleMode: "none", backgroundMode: "gradient" } }, chapter: 1, processor: video }); expect(video.input.sceneArtwork).toHaveLength(2); expect(video.input.cover).toBeUndefined(); });
});
