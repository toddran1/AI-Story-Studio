import { subscriptionProcessing } from "../src/cost/subscription-processing.js";
import { getChapterStatusReadRevision } from "../src/studio/chapter-status-revision.js";
import { mkdtemp, readFile, rm, writeFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testStory, pngWithDims } from "./helpers.js";
import { VISUAL_CHECK_CATEGORIES } from "../src/artwork/visual-check.js";
import { atomicWrite, atomicWriteJson } from "../src/storage/atomic-write.js";
import * as atomicWrites from "../src/storage/atomic-write.js";
import { storyPaths } from "../src/storage/paths.js";
import { chapterSchema } from "../src/domain/chapter.js";
import { qaStateSchema } from "../src/domain/qa.js";
import { transitionQaFinding } from "../src/qa/review.js";
import { prepareAgentRun, confirmAgentRun, nextAgentRequest, submitAgentResponse, failAgentRequest, reportAgentRun, resumeAgentRun, type AgentRun } from "../src/agent-processing/service.js";
import { inventory, inventoryFingerprint, recoverTransactions, commitSnapshot, copySnapshot, copyStoryBibleCheckpoints } from "../src/agent-processing/snapshot.js";
import * as fileFingerprints from "../src/utils/file-fingerprint.js";
import { importedChapterFingerprint } from "../src/source/importer.js";
import { fingerprint } from "../src/utils/hash.js";
import { runAgentCommand } from "../apps/cli/agent.js";
import { canonicalEntitySchema, emptyStoryBible } from "../src/domain/story-bible.js";
import { sceneManifestSchema } from "../src/scenes/types.js";

import * as agentRuntime from "../src/agent-processing/runtime.js";

const translation = 'Chapter 1\nThe star lamp lit up. He said, "Welcome."';
const source = '第一章\n星灯亮起。他说道：“欢迎。”';
const pass = { status: "pass", score: 1, issues: [], checks: { completeness: "pass", names: "pass", numbers: "pass", terminology: "pass", dialogue: "pass", storyConsistency: "pass", narrationFidelity: "pass" } };
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "story-agent-"));
  await atomicWriteJson(storyPaths(root, "demo-story", 1).storyConfig, testStory());
  for (const number of [1, 2, 3]) await atomicWrite(storyPaths(root, "demo-story", number).original, source);
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Network forbidden in agent tests"); }));
});
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllGlobals(); await rm(root, { recursive: true, force: true }); });
async function plan(stages = ["translation", "narration"] as string[], chapters = [1], extra = {}) {
  return prepareAgentRun(root, { story: "demo-story", chapters, stages, agent: "codex", model: "session-model", ...extra });
}
async function start(run: AgentRun) {
  await confirmAgentRun(root, run.input.story, run.id, run.planFingerprint);
  return nextAgentRequest(root, run.input.story, run.id);
}
async function respond(run: AgentRun, value: unknown) {
  const file = join(root, "response");
  await writeFile(file, Buffer.isBuffer(value) ? value : typeof value === "string" ? value : JSON.stringify(value));
  return submitAgentResponse(root, run.input.story, run.id, run.request!.id, file);
}
async function core() {
  let run = await start(await plan());
  run = await respond(run, translation);
  return respond(run, translation);
}
async function metadata(chapter = 1) { return chapterSchema.parse(JSON.parse(await readFile(storyPaths(root, "demo-story", chapter).chapterMeta, "utf8"))); }

describe("subscription processing", () => {
  it.each(["codex", "antigravity"])("publishes a complete Source Name Index through the %s CLI with no network", async agent => {
    const story = "demo-story";
    const paths = storyPaths(root, story, 1);
    const texts = ["星灯亮起。星灯在发光。", "星灯熄灭。"];
    const chapters = await Promise.all(texts.map(async (text, index) => {
      const chapter = index + 1;
      const ref = { chapter, sourceId: `source-${chapter}`, sourceType: "text" as const, metadata: {} };
      const file = `chapters/${String(chapter).padStart(4, "0")}.txt`;
      await atomicWrite(join(paths.source, file), text);
      return { chapter, file, ref, fingerprint: importedChapterFingerprint(ref, text) };
    }));
    await atomicWriteJson(paths.sourceManifest, { version: 1, adapterVersion: "fixture", type: "text", origin: { path: "fixture.txt", name: "fixture" }, fingerprint: "a".repeat(64), importedAt: new Date().toISOString(), warnings: [], unnumberedSections: [], chapters });
    const cli = async (...args: string[]) => {
      const result = await runAgentCommand(args, root);
      if (!("stage" in result) || result.stage !== "sourceNameIndex") throw new Error("Expected a source-name run");
      return result;
    };
    const preview = await cli("prepare", "--story", story, "--chapters", "all", "--stages", "sourceNameIndex", "--agent", agent, "--model", "session-model");
    const runArgs = ["--story", story, "--run", preview.id];
    expect(preview).toMatchObject({ status: "awaiting-confirmation", totalPassages: 2, chapterSelection: "1-2", chapterCount: 2, apiRequests: 0 });
    expect(preview).not.toHaveProperty("request");
    await expect(cli("next", ...runArgs)).rejects.toThrow("Confirm");
    await cli("confirm", ...runArgs, "--plan", preview.planFingerprint);
    const first = await cli("next", ...runArgs);
    if (!first.request) throw new Error("Expected the first passage");
    expect(first.request).toMatchObject({ input: texts[0], chapter: 1, schemaName: "source_name_index" });
    const file = join(root, "agent-response.json");
    await writeFile(file, "{}");
    const invalid = await cli("respond", ...runArgs, "--request", first.request.id, "--file", file);
    expect(invalid).toMatchObject({ status: "needs-input", completedPassages: 0 });
    await writeFile(file, JSON.stringify({ entities: [{
      sourceName: "星灯", aliases: [], type: "item", displayName: "Star Lamp", description: "A lamp.", importance: "recurring", suggestedName: "Starlight", reason: "Shorter.",
    }] }));
    const second = await cli("respond", ...runArgs, "--request", first.request.id, "--file", file);
    if (!second.request) throw new Error("Expected the second passage");
    expect(second.request.chapter).toBe(2);
    const { loadSourceNameIndex } = await import("../src/naming/source-index.js");
    expect(await loadSourceNameIndex(root, story)).toBeUndefined();
    await cli("fail", ...runArgs, "--request", second.request.id, "--outcome", "needs-input", "--reason", "Host paused");
    const resumed = await cli("resume", ...runArgs);
    expect(resumed).toMatchObject({ completedPassages: 1, request: { id: second.request.id } });
    const final = await cli("respond", ...runArgs, "--request", second.request.id, "--file", file);
    expect(final).toMatchObject({ status: "complete", completedPassages: 2, result: { entries: 1 }, apiRequests: 0 });
    expect(await loadSourceNameIndex(root, story)).toMatchObject({
      subscription: { runId: preview.id, agent, model: "session-model", apiRequests: 0 },
      entries: [{ sourceName: "星灯", mentions: 3, chapters: [{ chapter: 1, count: 2 }, { chapter: 2, count: 1 }] }],
    });
    const { saveSourceNameRules } = await import("../src/naming/source-index.js");
    const { canonicalEntitySchema } = await import("../src/domain/story-bible.js");
    const entityId = "ent_0123456789abcdef01234567";
    await saveSourceNameRules(root, story, { sample: canonicalEntitySchema.parse({
      id: entityId, type: "item", originalName: "星灯", canonicalName: "Star Lamp", firstAppearance: 1, lastKnownAppearance: 2,
      localizedNaming: { locale: "en-US", fullName: "Starlight", usageMode: "always_full" },
    }) });
    await atomicWrite(paths.english, "The Star Lamp lit up.");
    let narrationRun = await start(await plan(["narration"], [1], { agent }));
    expect(narrationRun.request?.schemaName).toBe("source_name_translation_bridge");
    narrationRun = await respond(narrationRun, { mappings: [{ id: entityId, renderings: ["Star Lamp"] }] });
    expect(narrationRun.request?.input).toContain("Starlight");
    expect((await respond(narrationRun, "The Star Lamp lit up.")).status).toBe("complete");
    expect(await readFile(paths.narration, "utf8")).toBe("The Starlight lit up.");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("retains the verified replay prefix outside the disposable snapshot", async () => {
    await atomicWriteJson(storyPaths(root, "demo-story", 1).bibleUpdate, { chapterSummary: "The lamp awakens." });
    let run = await start(await plan(["translation"], [2], { force: true }));
    const checkpoint = join(storyPaths(root, "demo-story", 1).story, "agent-runs", run.id, "rebuild-checkpoint.json");
    expect(JSON.parse(await readFile(checkpoint, "utf8"))).toMatchObject({ throughChapter: 1, bible: { chapterSummaries: { "1": "The lamp awakens." } } });
    run = await respond(run, translation);
    expect(run.status).toBe("complete");
    expect(run.steps[0]?.status).toBe("complete");
    expect(JSON.parse(await readFile(checkpoint, "utf8"))).toMatchObject({ throughChapter: 1 });
    expect(fetch).not.toHaveBeenCalled();
  });
  it("returns an unanswered request without executing replay and still detects story edits", async () => {
    const run = await start(await plan(["translation"]));
    const spy = vi.spyOn(agentRuntime, "executeAgentStage");
    expect((await nextAgentRequest(root, "demo-story", run.id)).request).toEqual(run.request);
    expect(spy).not.toHaveBeenCalled();
    await atomicWrite(storyPaths(root, "demo-story", 1).original, "Edited source");
    expect((await nextAgentRequest(root, "demo-story", run.id)).status).toBe("needs-input");
  });
  it("copies derived checkpoints without including them in the content inventory or publishing them", async () => {
    const story = storyPaths(root, "demo-story", 1).story;
    const cache = join("cache", "story-bible-checkpoints", "0100.json");
    const before = await inventory(story, { chapters: [1] });
    await atomicWrite(join(story, cache), "corrupt cache is verified by the rebuild reader");
    expect(await inventory(story, { chapters: [1] })).toEqual(before);
    const target = join(root, "snapshot-cache");
    await copyStoryBibleCheckpoints(story, target);
    expect(await readFile(join(target, cache), "utf8")).toContain("corrupt cache");
    await symlink(join(story, cache), join(story, "cache", "story-bible-checkpoints", "0200.json"));
    await expect(copyStoryBibleCheckpoints(story, target)).rejects.toThrow("Invalid checkpoint file");
  });
  it("requires matching confirmation and preserves all content during preview and requests", async () => {
    const story = storyPaths(root, "demo-story", 1).story;
    const before = inventoryFingerprint(await inventory(story));
    const run = await plan();
    await expect(nextAgentRequest(root, "demo-story", run.id)).rejects.toThrow("Confirm");
    await expect(confirmAgentRun(root, "demo-story", run.id, "incorrect")).rejects.toThrow("preview");
    const request = await start(run);
    expect(request.request?.instructions).toContain("translate");
    expect(inventoryFingerprint(await inventory(story))).toBe(before);
    expect(await reportAgentRun(root, "demo-story", run.id)).toEqual(request);
  });
  it("commits translation/narration using ordinary artifacts, fingerprints, provenance, and reuse", async () => {
    const priorRevision = await getChapterStatusReadRevision(root, "demo-story");
    const run = await core();
    expect(await getChapterStatusReadRevision(root, "demo-story")).not.toBe(priorRevision);
    expect(run.status).toBe("complete");
    expect(run.steps.map((step) => step.status)).toEqual(["complete", "complete"]);
    const chapter = await metadata();
    expect(chapter.stages.translation.provider).toBe("codex");
    const external = await subscriptionProcessing(root, "demo-story");
    expect(external.map(item => item.stage)).toEqual(["narration", "translation"]);
    expect(external.every(item => item.apiCostUsd === 0 && item.chapter === 1)).toBe(true);
    expect(await subscriptionProcessing(root, "demo-story", { stage: "tts" })).toEqual([]);
    expect(await subscriptionProcessing(root, "demo-story", { chapterFrom: 2 })).toEqual([]);
    expect(chapter.stages.narration.model).toBe("session-model");
    expect(chapter.stages.narration.execution?.apiRequests).toBe(0);
    expect(chapter.stages.narration.outputFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(chapter.stages.narration.manualAcceptance).toBeDefined();
    expect(chapter.stages.tts.status).toBe("pending");
    expect(await readFile(storyPaths(root, "demo-story", 1).narrationTts, "utf8")).toBe(translation);
    const reused = await start(await plan());
    expect(reused.steps.map((step) => step.status)).toEqual(["reused", "reused"]);
    expect(fetch).not.toHaveBeenCalled();
  });
  it("rejects stale previews and paused requests without overwriting manual edits", async () => {
    const preview = await plan();
    await atomicWrite(storyPaths(root, "demo-story", 1).original, source + "新内容");
    await expect(start(preview)).rejects.toThrow("Story changed");
    const run = await start(await plan(["translation"]));
    await atomicWrite(storyPaths(root, "demo-story", 1).english, "Manual translation");
    const stopped = await respond(run, translation);
    expect(stopped.status).toBe("needs-input");
    expect(await readFile(storyPaths(root, "demo-story", 1).english, "utf8")).toBe("Manual translation");
  });
  it("continues after refusal/summary substitution and blocks dependent work", async () => {
    let run = await start(await plan(undefined, [2, 1]));
    run = await respond(run, "I cannot provide a translation of this chapter. I can offer a summary instead.");
    expect(run.steps[0]?.status).toBe("refused");
    expect(run.steps[1]?.status).toBe("blocked");
    expect(run.steps[2]?.chapter).toBe(2);
    expect(run.request?.kind).toBe("text");
    run = await respond(run, translation); run = await respond(run, translation);
    expect(run.status).toBe("complete");
    expect((await metadata(1)).stages.translation.status).toBe("failed");
  });
  it("reports explicit tool refusals and missing scene prerequisites without paying for audio", async () => {
    const run = await start(await plan(["translation"], [1, 2]));
    const next = await failAgentRequest(root, "demo-story", run.id, run.request!.id, "refused", "Model refused the chapter");
    expect(next.steps[0]?.status).toBe("refused");
    expect(next.request).toBeDefined();
    await expect(plan(["scenePlanning", "artwork"])).rejects.toThrow(/own subscription run/);
    await expect(plan(["artwork"], [1, 2])).rejects.toThrow(/scene plans.*1, 2/);
    const scenes = await start(await plan(["scenePlanning"]));
    expect(scenes.steps.every((step) => step.status === "blocked")).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });
  it("persists critical QA and continues batch QA while retaining dismissals", async () => {
    await core();
    let chapter2 = await start(await plan(undefined, [2]));
    chapter2 = await respond(chapter2, translation); await respond(chapter2, translation);
    let qa = await start(await plan(["qa"], [1, 2], { force: true }));
    expect(qa.request?.schemaName).toBe("chapter_qa");
    const failure = { ...pass, status: "fail", score: .5, checks: { ...pass.checks, numbers: "fail" }, issues: [{ category: "numbers", severity: "fail", message: "A numeric fact changed", evidence: "The lamp was described as seven rather than six" }] };
    qa = await respond(qa, failure);
    expect(qa.steps[0]?.quality).toBe("fail");
    expect(qa.request).toBeDefined();
    await respond(qa, pass);
    const paths = storyPaths(root, "demo-story", 1);
    const saved = qaStateSchema.parse(JSON.parse(await readFile(paths.qa, "utf8")));
    expect((await metadata()).stages.qa.status).toBe("complete");
    expect(saved.findings.some((finding) => finding.severity === "fail")).toBe(true);
    await atomicWriteJson(paths.qa, transitionQaFinding(saved, saved.findings.find((finding) => finding.severity === "fail")!.id, "dismiss"));
    let recheck = await start(await plan(["qa"], [1], { force: true }));
    expect(recheck.request?.input).toContain("dismissed");
    recheck = await respond(recheck, pass);
    expect(recheck.status).toBe("complete");
    const retained = qaStateSchema.parse(JSON.parse(await readFile(paths.qa, "utf8")));
    expect(retained.findings.some((finding) => finding.status === "dismissed")).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });
  it("rejects invalid structured output without committing corrupt QA", async () => {
    await core();
    const run = await start(await plan(["qa"]));
    const failed = await respond(run, { status: "pass" });
    expect(failed.status).toBe("needs-input");
    await expect(readFile(storyPaths(root, "demo-story", 1).qa)).rejects.toThrow();
    const corrected = await respond(failed, pass);
    expect(corrected.steps[0]?.status).toBe("complete");
  });
  it("pauses on requested stop-on-error and resumes at the next chapter", async () => {
    const run = await start(await plan(["translation"], [1, 2], { continueOnError: false }));
    const stopped = await failAgentRequest(root, "demo-story", run.id, run.request!.id, "refused", "Refused");
    expect(stopped.status).toBe("needs-input");
    expect(stopped.cursor).toBe(1);
    const resumed = await resumeAgentRun(root, "demo-story", run.id);
    expect(resumed.request).toBeDefined();
    expect(resumed.steps[resumed.cursor]?.chapter).toBe(2);
  });
  it("preserves a valid translation on a failed regeneration and records the attempt", async () => {
    await core();
    const run = await start(await plan(["translation"], [1], { force: true }));
    await respond(run, "I cannot provide a translation of this chapter. I can offer a summary instead.");
    expect(await readFile(storyPaths(root, "demo-story", 1).english, "utf8")).toBe(translation);
    const retained = await metadata();
    expect(retained.stages.translation.status).toBe("complete");
    expect(retained.stages.translation.lastAgentAttempt?.status).toBe("refused");
  });
  it("blocks later canonical updates across an earlier refused chapter", async () => {
    const run = await start(await plan(["translation", "narration", "qa", "storyBible"], [1, 2]));
    let next = await failAgentRequest(root, "demo-story", run.id, run.request!.id, "refused", "Refused");
    next = await respond(next, translation); next = await respond(next, translation); next = await respond(next, pass);
    expect(next.status).toBe("complete");
    expect(next.contextGaps).toContain(1);
    expect(next.steps.find((step) => step.chapter === 2 && step.stage === "storyBible")?.reason).toContain("context gap");
  });
  it("commits Story Bible updates and runs local continuity without an API request", async () => {
    await core();
    await respond(await start(await plan(["qa"])), pass);
    let run = await start(await plan(["storyBible", "continuity"]));
    expect(run.request?.schemaName).toBe("story_bible_update");
    run = await respond(run, { chapterSummary: "The star lamp lit up and a welcome was spoken." });
    expect(run.steps.map((step) => step.status)).toEqual(["complete", "complete"]);
    expect((await metadata()).stages.continuity.provider).toBe("local");
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each([
    { agent: "codex", nativeModel: "gpt-image-2.6-flare", bookProvider: "gemini", bookModel: "gemini-3.1-flash-image" },
    { agent: "antigravity", nativeModel: "gemini-3.1-flash-image", bookProvider: "openai", bookModel: "gpt-image-2.6-flare" },
  ] as const)("imports $agent native artwork independently of the book provider", async ({ agent, nativeModel, bookProvider, bookModel }) => {
    await core();
    const paths = storyPaths(root, "demo-story", 1);
    const manifest = sceneManifestSchema.parse({ version: 1, chapter: 1, durationSeconds: 20, planningFingerprint: "fixture", planner: { provider: "openai", model: "fixture", promptVersion: "fixture" }, manualRevision: 0, manuallyEdited: false, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), scenes: [{ id: "scene-001", startSeconds: 0, endSeconds: 20, durationSeconds: 20, summary: "A lamp lights up", narrationExcerpt: translation, visualPrompt: "A star lamp lighting up in an empty room", characters: [], artwork: { status: "pending" } }] });
    await atomicWriteJson(paths.scenesManifest, manifest);
    const story = testStory();
    story.artwork = { ...story.artwork, provider: bookProvider, model: bookModel };
    await atomicWriteJson(paths.storyConfig, story);
    await expect(plan(["artwork"], [1], { agent, imageModel: bookModel })).rejects.toThrow(/native image platform/);
    await expect(plan(["artwork"], [1, 2], { agent, imageModel: nativeModel })).rejects.toThrow(/enabled scenes for chapters 2/);

    const entity = canonicalEntitySchema.parse({ id: "ent_000000000000000000000123", canonicalName: "Mara", type: "character", firstAppearance: 1, lastKnownAppearance: 1 });
    await atomicWriteJson(paths.bible, { ...emptyStoryBible(), canonicalEntities: [entity] });
    await atomicWriteJson(paths.scenesManifest, { ...manifest, scenes: [{ ...manifest.scenes[0], characters: ["Mara"], visualPrompt: "Mara lights a lamp" }] });
    await expect(plan(["artwork"], [1], { agent, imageModel: nativeModel })).rejects.toThrow(/Mara/);
    await atomicWriteJson(paths.scenesManifest, manifest);

    const run = await start(await plan(["artwork"], [1], { agent, imageModel: nativeModel, force: true }));
    expect(run.inventoryMode).toBe("artwork-v2");
    expect(run.request).toMatchObject({ kind: "image", configuredModel: nativeModel });
    await expect(readFile(join(paths.scenesDirectory, "scene-001.png"))).rejects.toThrow();
    if (agent === "codex") {
      const runFile = join(paths.story, "agent-runs", run.id, "run.json");
      await atomicWriteJson(runFile, {
        ...run, inventoryMode: "full", storyFingerprint: inventoryFingerprint(await inventory(paths.story)),
      });
      const migrated = await nextAgentRequest(root, run.input.story, run.id);
      expect(migrated).toMatchObject({ inventoryMode: "artwork-v2", approvedAt: run.approvedAt, request: run.request });
    }
    const checkedArtwork = { summary: "The visible shot matches.", ...Object.fromEntries(VISUAL_CHECK_CATEGORIES.map(key => [key, { status: "match", observation: "The requirement is visible." }])) };
    const defect = { ...checkedArtwork, summary: "The lamp is missing.", composition: {
      status: "mismatch", impact: "blocking", requirement: "Show the lamp.", observation: "The table is empty.", defectKey: "missing-lamp",
    } };
    const firstCheck = await respond(run, pngWithDims(1536, 1024));
    expect(firstCheck.request).toMatchObject({ kind: "structured", schemaName: "artwork_visual_check", configuredModel: "session-model" });
    expect(firstCheck.request?.references.length).toBeGreaterThan(0);
    const complete = await respond(firstCheck, checkedArtwork);
    expect(complete.steps[0]?.status, complete.steps[0]?.reason).toBe("complete");
    const saved = sceneManifestSchema.parse(JSON.parse(await readFile(paths.scenesManifest, "utf8")));
    expect(saved.scenes[0]?.artwork.versions?.[0]).toMatchObject({ provider: agent, model: nativeModel, review: "approved" });
    expect(JSON.parse(await readFile(paths.storyConfig, "utf8")).artwork).toMatchObject({ provider: bookProvider, model: bookModel });
    expect(saved.scenes[0]?.artwork.approvedVersionId).toBe("v1");
    await atomicWriteJson(paths.storyConfig, { ...story, artwork: { ...story.artwork, stylePrompt: "Ink wash with warm lamplight" } });
    let replacement = await start(await plan(["artwork"], [1], { agent, imageModel: nativeModel, force: true }));
    for (const width of [1024, 1100, 1200]) {
      expect(replacement.request?.kind).toBe("image");
      replacement = await respond(replacement, pngWithDims(width, 1024));
      expect(replacement.request?.schemaName).toBe("artwork_visual_check");
      replacement = await respond(replacement, defect);
    }
    expect(replacement.steps[0]?.status, replacement.steps[0]?.reason).toBe("complete");
    expect(replacement.steps[0]?.reason).toContain("Artwork needs manual review for scene-001");
    const updated = sceneManifestSchema.parse(JSON.parse(await readFile(paths.scenesManifest, "utf8")));
    expect(updated.scenes[0]?.artwork.approvedVersionId).toBe("v1");
    expect(updated.scenes[0]?.artwork.versions).toEqual([
      expect.objectContaining({ id: "v1", review: "approved" }),
      expect.objectContaining({ id: "v2", provider: agent, model: nativeModel }),
      expect.objectContaining({ id: "v3", provider: agent, model: nativeModel }),
      expect.objectContaining({ id: "v4", review: "needs-regeneration", provider: agent, model: nativeModel }),
    ]);
    expect(await readFile(join(paths.scenesDirectory, "scene-001-v4.png.visual-check.json"), "utf8")).toContain("missing-lamp");
    expect(fetch).not.toHaveBeenCalled();
  });
  it("keeps artwork dependencies while ignoring media that cannot affect the run", async () => {
    const paths = storyPaths(root, "demo-story", 2);
    const previous = storyPaths(root, "demo-story", 1);
    const style = { chapter: 3, sceneId: "scene-001", versionNumber: 2 };
    const styleImage = join(storyPaths(root, "demo-story", 3).scenesDirectory, "scene-001-v2.png");
    const files = [paths.alignment, paths.scenesManifest, previous.visualContinuityManual,
      styleImage, join(paths.scenesDirectory, "scene-001-v1.png"),
      join(paths.visualProfilesDirectory, "ent_000000000000000000000123", "primary.png")];
    await atomicWriteJson(paths.artDirection, { presets: [{ styleReference: style }] });
    for (const file of files) await atomicWrite(file, "{}");
    const scope = { chapters: [2], artwork: true as const };
    const before = await inventory(paths.story, scope);
    for (const file of files) expect(before[file.slice(paths.story.length + 1)]).toBeDefined();
    await atomicWrite(previous.video, "unrelated video");
    await atomicWrite(paths.audio, "unrelated audio");
    await atomicWrite(join(previous.scenesDirectory, "scene-002-v1.png"), "unrelated frame");
    expect(await inventory(paths.story, scope)).toEqual(before);
    await atomicWrite(styleImage, "changed reference");
    expect(inventoryFingerprint(await inventory(paths.story, scope))).not.toBe(inventoryFingerprint(before));
  });
  it("plans timed scenes from existing mastered audio without requesting paid audio", async () => {
    await core();
    await respond(await start(await plan(["qa"])), pass);
    await respond(await start(await plan(["storyBible"])), { chapterSummary: "A star lamp lights up." });
    const paths = storyPaths(root, "demo-story", 1);
    const chapter = await metadata();
    chapter.audio = { durationSeconds: 20, codec: "mp3", container: "mp3" };
    chapter.stages.audioMastering.status = "complete";
    await atomicWrite(paths.audio, "ID3 existing mastered audio");
    await atomicWriteJson(paths.chapterMeta, chapter);
    await atomicWrite(storyPaths(root, "demo-story", 2).narration, "The wizard returns at dawn.");
    let run = await start(await plan(["scenePlanning"]));
    expect(run.inventoryMode).toBe("scenes-v1");
    expect(run.request?.schemaName).toBe("chapter_scene_plan");
    expect(run.request?.input).toContain("The wizard returns at dawn.");
    await atomicWriteJson(join(paths.story, "agent-runs", run.id, "run.json"), {
      ...run, inventoryMode: "full", storyFingerprint: inventoryFingerprint(await inventory(paths.story)),
    });
    run = await nextAgentRequest(root, run.input.story, run.id);
    expect(run.inventoryMode).toBe("scenes-v1");
    expect(run.request?.schemaName).toBe("chapter_scene_plan");
    await atomicWrite(paths.video, "unrelated video created during scene planning");
    await atomicWrite(paths.audioRaw, "unrelated raw audio");
    run = await respond(run, { scenes: [{ summary: "The star lamp lights up.", startSeconds: 0, endSeconds: 20, characters: [], visualPrompt: "An illuminated star lamp in a room", importance: "standard" }] });
    expect(run.request?.input).toContain("DRAFT SCENES TO REVIEW");
    run = await respond(run, { scenes: [{ summary: "The star lamp lights up.", startSeconds: 0, endSeconds: 19, characters: [], visualPrompt: "A single star lamp lights the dark room", importance: "standard" }] });
    expect(run.steps[0]?.status, run.steps[0]?.reason).toBe("complete");
    const saved = sceneManifestSchema.parse(JSON.parse(await readFile(paths.scenesManifest, "utf8")));
    expect(saved.scenes[0]?.visualPrompt).toBe("A single star lamp lights the dark room");
    expect(saved.planner.provider).toBe("codex");
    expect(saved.durationSeconds).toBe(20);
    expect(await readFile(paths.video, "utf8")).toBe("unrelated video created during scene planning");
    expect(await readFile(paths.audioRaw, "utf8")).toBe("unrelated raw audio");
    expect(fetch).not.toHaveBeenCalled();
  });
  it("rolls back a durable interrupted commit on recovery", async () => {
    const run = await plan();
    const story = storyPaths(root, "demo-story", 1).story;
    const transaction = join(story, "agent-runs", run.id, "transaction");
    await atomicWrite(join(transaction, "before", "story.json"), await readFile(join(story, "story.json")));
    await atomicWriteJson(join(transaction, "journal.json"), { version: 1, paths: ["story.json", "new.txt"], existing: ["story.json"] });
    await atomicWrite(join(story, "story.json"), "broken"); await atomicWrite(join(story, "new.txt"), "new");
    await recoverTransactions(story);
    expect(JSON.parse(await readFile(join(story, "story.json"), "utf8")).slug).toBe("demo-story");
    await expect(readFile(join(story, "new.txt"))).rejects.toThrow();
  });
  it("rolls back artifacts and the run checkpoint if publication fails", async () => {
    const run = await plan();
    const story = storyPaths(root, "demo-story", 1).story;
    const runDir = join(story, "agent-runs", run.id);
    const before = await inventory(story);
    const snapshot = join(root, "snapshot-fixture");
    await copySnapshot(story, snapshot, before);
    await atomicWrite(join(snapshot, "new.txt"), "generated output");
    const checkpointPath = join("agent-runs", run.id, "run.json");
    const originalCheckpoint = await readFile(join(story, checkpointPath), "utf8");
    const originalWrite = atomicWrites.atomicWrite;
    const spy = vi.spyOn(atomicWrites, "atomicWrite").mockImplementation(async (path, data) => {
      if (path === join(story, checkpointPath)) { spy.mockRestore(); throw new Error("Simulated checkpoint failure"); }
      return originalWrite(path, data);
    });
    await expect(commitSnapshot(story, snapshot, runDir, before, await inventory(snapshot), { path: checkpointPath, data: "new checkpoint" })).rejects.toThrow("checkpoint failure");
    await expect(readFile(join(story, "new.txt"))).rejects.toThrow();
    expect(await readFile(join(story, checkpointPath), "utf8")).toBe(originalCheckpoint);
  });
  it("protects a manual edit made after an interrupted commit", async () => {
    const run = await plan();
    const story = storyPaths(root, "demo-story", 1).story;
    const transaction = join(story, "agent-runs", run.id, "transaction");
    const hash = (text: string) => fingerprint(Buffer.from(text).toString("base64"));
    await atomicWrite(join(transaction, "before", "protected.txt"), "old");
    await atomicWriteJson(join(transaction, "journal.json"), { version: 1, paths: ["protected.txt"], existing: ["protected.txt"], beforeHashes: { "protected.txt": hash("old") }, afterHashes: { "protected.txt": hash("generated") } });
    await atomicWrite(join(story, "protected.txt"), "manual correction");
    await expect(recoverTransactions(story)).rejects.toThrow("Recovery blocked");
    expect(await readFile(join(story, "protected.txt"), "utf8")).toBe("manual correction");
  });
  it("cleans a committed journal without rolling back completed outputs", async () => {
    const run = await plan();
    const story = storyPaths(root, "demo-story", 1).story;
    const transaction = join(story, "agent-runs", run.id, "transaction");
    await atomicWriteJson(join(transaction, "journal.json"), { version: 1, paths: ["done.txt"], existing: [], committed: true });
    await atomicWrite(join(story, "done.txt"), "completed output");
    await recoverTransactions(story);
    expect(await readFile(join(story, "done.txt"), "utf8")).toBe("completed output");
  });
  it("never hashes or snapshots unrelated media and preserves media changed during a text request", async () => {
    const paths = storyPaths(root, "demo-story", 1);
    await atomicWrite(paths.audio, Buffer.alloc(1024 * 1024, 7));
    await atomicWrite(join(paths.scenesDirectory, "scene-001.png"), pngWithDims(16, 16));
    await atomicWrite(join(storyPaths(root, "demo-story", 3).ttsWorking, "large.mp3"), "unrelated");
    const hashSpy = vi.spyOn(fileFingerprints, "fileFingerprint");
    let run = await start(await plan(["translation"]));
    expect(run.inventoryMode).toBe("text-v1");
    expect(hashSpy.mock.calls.some(([path]) => /\.(mp3|png)$/.test(path))).toBe(false);
    await atomicWrite(paths.audio, "media edited while agent works");
    run = await respond(run, translation);
    expect(run.status).toBe("complete");
    expect(await readFile(paths.audio, "utf8")).toBe("media edited while agent works");
    expect(await readFile(join(paths.scenesDirectory, "scene-001.png"))).toEqual(pngWithDims(16, 16));
  });
  it("detects edits and additions to canonical history outside the selected chapter", async () => {
    const run = await start(await plan(["translation"], [2]));
    await atomicWriteJson(storyPaths(root, "demo-story", 1).bibleUpdate, { chapterSummary: "New prior canon" });
    const stopped = await respond(run, translation);
    expect(stopped.status).toBe("needs-input");
    expect(stopped.diagnostic).toContain("Story changed");
    await expect(readFile(storyPaths(root, "demo-story", 2).english)).rejects.toThrow();
  });
  it("retains selected imported sources without copying other source chapters", async () => {
    const paths = storyPaths(root, "demo-story", 1);
    const ref = { chapter: 1, sourceId: "source-1", sourceType: "text" as const, metadata: {} };
    await atomicWrite(join(paths.sourceChapters, "0001.txt"), source);
    await atomicWrite(join(paths.sourceChapters, "0002.txt"), "Unselected original");
    await atomicWriteJson(paths.sourceManifest, { version: 1, adapterVersion: "fixture", type: "text", origin: { path: "fixture.txt", name: "fixture" }, fingerprint: "a".repeat(64), importedAt: new Date().toISOString(), warnings: [], unnumberedSections: [], chapters: [{ chapter: 1, file: "chapters/0001.txt", ref, fingerprint: importedChapterFingerprint(ref, source) }] });
    const hashSpy = vi.spyOn(fileFingerprints, "fileFingerprint");
    const run = await start(await plan(["translation"]));
    expect(run.request?.input).toContain(source);
    expect(hashSpy.mock.calls.some(([path]) => path.endsWith("/source/chapters/0002.txt"))).toBe(false);
    expect((await respond(run, translation)).status).toBe("complete");
  });
  it("upgrades a legacy confirmed run without losing its request, approval, or outputs", async () => {
    const paths = storyPaths(root, "demo-story", 1);
    await atomicWrite(paths.audio, "Legacy media");
    const run = await start(await plan(["translation"]));
    const legacy = { ...run, inventoryMode: undefined, storyFingerprint: inventoryFingerprint(await inventory(paths.story)) };
    await atomicWriteJson(join(paths.story, "agent-runs", run.id, "run.json"), legacy);
    const upgraded = await nextAgentRequest(root, "demo-story", run.id);
    expect(upgraded.inventoryMode).toBe("text-v1");
    expect(upgraded.approvedAt).toBe(run.approvedAt);
    expect(upgraded.planFingerprint).toBe(run.planFingerprint);
    expect(upgraded.request?.id).toBe(run.request?.id);
    expect((await respond(upgraded, translation)).status).toBe("complete");
    expect(await readFile(paths.audio, "utf8")).toBe("Legacy media");
  });
  it("does not upgrade a legacy baseline after a manual edit", async () => {
    const run = await start(await plan(["translation"]));
    const paths = storyPaths(root, "demo-story", 1);
    await atomicWriteJson(join(paths.story, "agent-runs", run.id, "run.json"), { ...run, inventoryMode: undefined, storyFingerprint: inventoryFingerprint(await inventory(paths.story)) });
    await atomicWrite(paths.english, "Manual correction");
    await expect(nextAgentRequest(root, "demo-story", run.id)).rejects.toThrow("Story changed");
    expect(await readFile(paths.english, "utf8")).toBe("Manual correction");
  });
  it("rejects symlinks in relevant inputs while skipping unrelated media directories", async () => {
    const paths = storyPaths(root, "demo-story", 1);
    await symlink(join(root, "missing-media"), paths.segments);
    expect((await start(await plan(["translation"]))).request).toBeDefined();
    await symlink(join(root, "missing-context"), paths.bibleManual);
    await expect(plan(["translation"])).rejects.toThrow("symlink");
  });
  it("parses mixed chapter selections and rejects paid stages and unsafe identities", async () => {
    const run = await runAgentCommand(["prepare", "--story", "demo-story", "--chapters", "3,1-2,1", "--stages", "translation", "--agent", "antigravity", "--model", "unknown"], root) as AgentRun;
    expect(run.input.chapters).toEqual([1, 2, 3]);
    await expect(plan(["tts"])).rejects.toThrow();
    await expect(prepareAgentRun(root, { story: "../private", chapters: [1], stages: ["translation"], agent: "codex", model: "unknown" })).rejects.toThrow();
  });
});
