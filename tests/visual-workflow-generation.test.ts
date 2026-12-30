import { generateStoredArtwork, backingArtworkVersion } from "../src/artwork/generator.js";
import { generateReviewedChapterArtwork } from "../src/artwork/chapter-review.js";
import { fingerprint } from "../src/utils/hash.js";
import { VISUAL_CHECK_CATEGORIES } from "../src/artwork/visual-check.js";
import { describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StudioOperations } from "../apps/server/operations.js";
import { JobManager } from "../apps/server/job-manager.js";
import { loadEnvironment } from "../src/config/env.js";
import { LLMRouter } from "../src/llm/router.js";
import type { LLMProvider } from "../src/llm/provider.js";
import type { ImageProvider, ImageGenerationRequest } from "../src/artwork/provider.js";
import { canonicalEntitySchema, emptyStoryBible } from "../src/domain/story-bible.js";
import { chapterSchema } from "../src/domain/chapter.js";
import { visualProfileSchema } from "../src/domain/visual-profile.js";
import { sceneManifestSchema, sceneSchema } from "../src/scenes/types.js";
import { atomicWrite, atomicWriteJson } from "../src/storage/atomic-write.js";
import { storyPaths, sceneImagePath, sceneVersionImagePath, sceneVersionProductionImagePath } from "../src/storage/paths.js";
import { addVisualReferenceImage, loadVisualProfiles, saveVisualProfiles, generateStyleSheet } from "../src/visual-canon/profiles.js";
import { planReferenceBatch, runReferenceBatch } from "../src/visual-canon/reference-batch.js";
import { visualCheckResponseSchema } from "../src/artwork/visual-check.js";
import { upscaleFingerprint } from "../src/artwork/upscaler.js";
import { resolveTargetDimensions } from "../src/artwork/resolution.js";
import { pngWithDims, testStory } from "./helpers.js";
const id = "ent_0123456789abcdef01234567";
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const PNG2 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkWPjfDwAEfQHzx5tC9AAAAABJRU5ErkJggg==", "base64");
class Images implements ImageProvider {
  name = "openai"; version = "fake-v1"; requests: ImageGenerationRequest[] = []; failAt?: number;
  async validateConfiguration() {}
  async generate(request: ImageGenerationRequest) { this.requests.push(request); if (this.failAt === this.requests.length) throw new Error("Fake provider failed"); return { data: PNG2, mimeType: "image/png" as const }; }
}
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "visual-generation-")); const story = testStory(); story.artwork.model = "gpt-image-2.5-flare"; story.artwork.outputResolution = "native";
  const paths = storyPaths(root, story.slug, 1); const now = new Date().toISOString();
  const entity = canonicalEntitySchema.parse({ id, type: "concept", sourceBucket: "creatures", canonicalName: "Goblin", firstAppearance: 1, lastKnownAppearance: 1 });
  await atomicWriteJson(paths.storyConfig, story); await atomicWriteJson(paths.bible, { ...emptyStoryBible(), canonicalEntities: [entity] });
  const profile = visualProfileSchema.parse({ id: "goblin", entityId: id, visualType: "creature", creatureIdentity: "template", status: "approved", appearance: "Living green goblin", creature: { anatomy: "Green living flesh" }, createdAt: now, updatedAt: now, creatureForms: [{ id: "zombie", name: "Zombie", state: "zombie", status: "draft", appearance: "Gray rotting goblin", referenceIds: [] }, { id: "skeleton", name: "Skeleton", state: "skeleton", status: "draft", appearance: "Bare skeleton goblin without flesh", referenceIds: [] }] });
  await saveVisualProfiles(root, story.slug, { [id]: profile });
  const base = await addVisualReferenceImage(root, story.slug, id, { data: PNG, role: "primary_reference", source: "uploaded", approved: true });
  const scene = sceneSchema.parse({ id: "scene-001", startSeconds: 0, endSeconds: 10, summary: "Goblins rose", visualPrompt: "Two zombie goblins", creatureGroups: [{ id: "g", entity: id, label: "Zombie goblins", state: "zombie", count: 2, formId: "zombie", appearance: "Gray rotten flesh" }], artwork: { status: "complete", review: "approved", approvedVersionId: "v1", versions: [{ id: "v1", versionNumber: 1, sceneId: "scene-001", imagePath: "scene-001-v1.png", imageFingerprint: fingerprint(PNG.toString("base64")), prompt: "Old", promptFingerprint: "old", createdAt: now, provider: "openai", model: story.artwork.model, review: "approved" }] } });
  const manifest = sceneManifestSchema.parse({ chapter: 1, version: 1, durationSeconds: 10, planningFingerprint: "fixture", planner: { provider: "openai", model: "fake", promptVersion: "fake" }, createdAt: now, updatedAt: now, scenes: [scene] });
  await atomicWriteJson(paths.scenesManifest, manifest); await atomicWrite(sceneVersionImagePath(root, story.slug, 1, scene.id, 1), PNG);
  await atomicWriteJson(paths.chapterMeta, chapterSchema.parse({ storyId: story.id, chapter: 1, title: "Goblins", sourceLanguage: "zh-CN", outputLanguage: "en-US", counts: { originalCharacters: 0, englishWords: 0, narrationWords: 0 }, createdAt: now, updatedAt: now, stages: Object.fromEntries(["ingestion", "translation", "narration", "storyBible", "tts"].map(stage => [stage, { status: "pending" }])) }));
  return { root, story, paths, profile: (await loadVisualProfiles(root, story.slug))[id]!, base: base.reference, scene, manifest };
}
async function finish(operations: StudioOperations, jobId: string) {
  await vi.waitFor(() => expect(["completed", "failed", "paused"]).toContain(operations.jobs.get(jobId)?.status)); await operations.jobs.flushDurable(); return operations.jobs.get(jobId)!;
}

describe("visual workflow generation", () => {
  it("generates and approves only the requested creature form and reuses its sheet", async () => {
    const f = await fixture();
    try {
      const image = new Images();
      const operations = new StudioOperations(f.root, loadEnvironment({}), undefined, { image });
      const selection = [{ entityId: id, scopes: [{ kind: "form", id: "zombie", state: "zombie" }] }];
      for (let attempt = 0; attempt < 2; attempt++) {
        const started = await operations.startVisualProfileAutoApproval(f.story.slug, selection);
        const job = await finish(operations, started.id);
        expect(job.result).toEqual({ status: "completed", outcomes: [{ label: "Goblin · zombie" }] });
      }
      const profile = (await loadVisualProfiles(f.root, f.story.slug))[id]!;
      expect(profile.creatureForms?.find(form => form.id === "zombie")?.status).toBe("approved");
      expect(profile.creatureForms?.find(form => form.id === "skeleton")?.status).toBe("draft");
      expect(image.requests).toHaveLength(1);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });

  it("resumes review of a saved chapter frame without buying another initial image", async () => {
    const f = await fixture();
    try {
      f.profile.creatureForms![0]!.status = "approved";
      await saveVisualProfiles(f.root, f.story.slug, { [id]: f.profile });
      f.scene.artwork = sceneSchema.parse({ ...f.scene, artwork: { status: "pending" } }).artwork;
      f.manifest.scenes = [f.scene];
      await atomicWriteJson(f.paths.scenesManifest, f.manifest);
      const provider = new Images();
      const request = { root: f.root, story: f.story, chapter: 1, provider };
      await generateStoredArtwork(request);
      const planner = {
        name: "openai", supportsImageInputs: true, async validateConfiguration() {},
        async generateText() { throw new Error("Unexpected text request"); },
        generateStructured: vi.fn(async request => {
          expect(JSON.parse(request.input).shotBrief).toContain("Two zombie goblins");
          expect(provider.requests[0]?.prompt).toContain(JSON.parse(request.input).shotBrief);
          return { value: request.schema.parse({
            summary: "Correct still",
            ...Object.fromEntries(VISUAL_CHECK_CATEGORIES.map(category => [category, { status: "match", observation: "Visible requirements match" }])),
          }) };
        }),
      } satisfies LLMProvider;
      const completed = await generateReviewedChapterArtwork({ ...request, qa: () => planner });
      expect(completed.artworkReview).toMatchObject([{ sceneId: f.scene.id, outcome: "passed", versionId: "v1" }]);
      expect(provider.requests).toHaveLength(1);
      expect(planner.generateStructured).toHaveBeenCalledTimes(1);
      const saved = sceneManifestSchema.parse(JSON.parse(await readFile(f.paths.scenesManifest, "utf8")));
      expect(saved.scenes[0]?.artwork.approvedVersionId).toBe("v1");
      expect((await generateReviewedChapterArtwork({ ...request, qa: () => planner })).artworkReview).toEqual([]);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });
  it("reviews the grounded chapter prompt without an image call and protects the proposal from context changes", async () => {
    const f = await fixture();
    try {
      const narration = "Two zombie goblins rose beside the wall.";
      await atomicWrite(f.paths.narration, narration);
      f.manifest.scenes[0]!.narrationText = narration;
      await atomicWriteJson(f.paths.scenesManifest, f.manifest);
      const images = new Images();
      const findings = [{ issue: "The existing prompt has no focal action.", recommendation: "Show the goblins rising together with the wall behind them." }];
      const revised = "Two zombie goblins rising together in the foreground, a stone wall behind them.";
      let input: Record<string, unknown> = {};
      const llm: LLMProvider = {
        name: "openai", validateConfiguration: async () => {},
        generateText: async () => { throw new Error("Expected structured review"); },
        generateStructured: async request => {
          expect(request.schemaName).toBe("scene_image_prompt_review");
          input = JSON.parse(request.input);
          return { value: request.schema.parse({ findings, visualPrompt: revised }) };
        },
      };
      const operations = new StudioOperations(f.root, loadEnvironment({}), undefined, {
        image: images, scenePlanner: llm,
      });
      const request = [f.story.slug, 1, f.scene.id] as const;
      const stored = await readFile(f.paths.scenesManifest, "utf8");
      const proposal = await operations.previewChapterSceneRegeneration(...request, "review_image_prompt");
      expect(proposal).toMatchObject({ findings, proposed: { visualPrompt: revised } });
      expect(input).toMatchObject({ narration, scene: { visualPrompt: f.scene.visualPrompt }, artworkBrief: expect.stringContaining(f.scene.visualPrompt) });
      expect(input.sceneIssues).toEqual(expect.arrayContaining([expect.stringContaining("requires an approved zombie form")]));
      expect(await readFile(f.paths.scenesManifest, "utf8")).toBe(stored);
      expect(images.requests).toHaveLength(0);

      await operations.updateSceneContinuity(...request, { note: "The left wall remains in shadow." });
      await expect(operations.applyChapterSceneRegeneration(...request, proposal)).rejects.toThrow("changed since the proposal");
      const fresh = await operations.previewChapterSceneRegeneration(...request, "review_image_prompt");
      const applied = await operations.applyChapterSceneRegeneration(...request, fresh);
      expect(applied.scenes[0]).toMatchObject({ visualPrompt: revised, narrationText: narration, creatureGroups: f.scene.creatureGroups, startSeconds: f.scene.startSeconds, endSeconds: f.scene.endSeconds });
      expect(applied.scenes[0]!.artwork.versions).toEqual(f.scene.artwork.versions);
      expect(images.requests).toHaveLength(0);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });
  it("conditions a skeleton sheet on an approved identity image without inheriting living anatomy", async () => {
    const f = await fixture(); try {
      const images = new Images(); const generated = await generateStyleSheet(f.root, f.story.slug, id, images, f.story, { creatureFormId: "skeleton" });
      expect(images.requests[0]?.referenceImages?.map(image => image.referenceId)).toEqual([f.base.id]);
      expect(images.requests[0]?.prompt).toContain("Bare skeleton goblin without flesh"); expect(images.requests[0]?.prompt).not.toContain("Green living flesh");
      expect(generated.reference).toMatchObject({ approved: false, provenance: { identityMode: "image-conditioned", identityReferenceIds: [f.base.id] } });
      f.story.artwork.model = "gpt-image-1";
      const fallback = await generateStyleSheet(f.root, f.story.slug, id, images, f.story, { creatureFormId: "skeleton" });
      expect(images.requests[1]?.referenceImages).toBeUndefined(); expect(fallback.reference.provenance?.identityMode).toBe("text-only");
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });
  it("retries failed entries while reusing saved candidates and detecting damaged image files", async () => {
    const f = await fixture(); try {
      const images = new Images(); images.failAt = 2;
      const input = { selection: [{ entityId: id, kind: "form", scopeId: "zombie" }, { entityId: id, kind: "form", scopeId: "skeleton" }] };
      const plan = await planReferenceBatch(f.root, f.story, images, input); expect(plan.imageCount).toBe(2); expect(plan.estimatedCostUsd).toBeUndefined(); expect(plan.costNote).toContain("reported billable token usage");
      const result = await runReferenceBatch(f.root, f.story, images, plan, () => undefined);
      expect(result.status).toBe("completed_with_errors"); expect(result.outcomes.map(item => item.status)).toEqual(["generated", "failed"]);
      const retry = await planReferenceBatch(f.root, f.story, images, input); expect(retry.imageCount).toBe(1); expect(retry.entries[0]?.reuseReferenceId).toBe(result.outcomes[0]?.referenceId);
      images.failAt = undefined; await runReferenceBatch(f.root, f.story, images, retry, () => undefined); expect(images.requests).toHaveLength(3);
      const saved = (await loadVisualProfiles(f.root, f.story.slug))[id]!;
      const candidate = saved.references.find(ref => ref.id === result.outcomes[0]?.referenceId)!;
      const provenance = candidate.provenance!;
      candidate.provenance = { ...provenance, rejectedAt: new Date().toISOString() };
      await saveVisualProfiles(f.root, f.story.slug, { [id]: saved });
      expect((await planReferenceBatch(f.root, f.story, images, input)).entries[0]?.reuseReferenceId).toBeUndefined();
      candidate.provenance = provenance;
      await saveVisualProfiles(f.root, f.story.slug, { [id]: saved });
      await atomicWrite(candidate.imagePath, PNG);
      expect((await planReferenceBatch(f.root, f.story, images, input)).imageCount).toBe(1);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });
  it("stops before the next image and rejects a changed plan before any provider call", async () => {
    const f = await fixture(); try {
      const images = new Images(); const operations = new StudioOperations(f.root, loadEnvironment({}), undefined, { image: images });
      const input = { selection: [{ entityId: id, kind: "form" as const, scopeId: "zombie" }] };
      const plan = await operations.planVisualReferences(f.story.slug, input);
      const paused = await runReferenceBatch(f.root, f.story, images, plan, () => undefined, () => true); expect(paused.status).toBe("paused");
      f.profile.creatureForms![0]!.appearance = "Changed zombie"; await saveVisualProfiles(f.root, f.story.slug, { [id]: f.profile });
      const job = await operations.startVisualReferences(f.story.slug, { ...input, planFingerprint: plan.fingerprint });
      expect((await finish(operations, job.id)).status).toBe("failed"); expect(images.requests).toHaveLength(0);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });
  it("requires explicit inclusion of protected scenes and preserves their approved version when generating a candidate", async () => {
    const f = await fixture(); try {
      f.profile.creatureForms![0]!.status = "approved"; await saveVisualProfiles(f.root, f.story.slug, { [id]: f.profile });
      const images = new Images(); const operations = new StudioOperations(f.root, loadEnvironment({}), undefined, { image: images });
      const input = { entityId: id, selection: [{ chapter: 1, sceneId: f.scene.id }] };
      const blocked = await operations.planVisualRegeneration(f.story.slug, input); expect(blocked.imageCount).toBe(0); expect(blocked.entries[0]?.blockedReason).toContain("protected");
      const plan = await operations.planVisualRegeneration(f.story.slug, { ...input, includeProtected: true });
      const job = await operations.startVisualRegeneration(f.story.slug, { ...input, includeProtected: true, planFingerprint: plan.fingerprint });
      expect((await finish(operations, job.id)).status).toBe("completed");
      const manifest = sceneManifestSchema.parse(JSON.parse(await readFile(f.paths.scenesManifest, "utf8")));
      expect(manifest.scenes[0]?.artwork.approvedVersionId).toBe("v1"); expect(manifest.scenes[0]?.artwork.versions).toHaveLength(2); expect(manifest.scenes[0]?.artwork.versions[1]?.review).toBe("unreviewed");
      expect(await readFile(sceneVersionImagePath(f.root, f.story.slug, 1, f.scene.id, 1))).toEqual(PNG);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });
  it("retains an approved chapter image when a replacement provider fails", async () => {
    const f = await fixture(); try {
      f.profile.creatureForms![0]!.status = "approved"; await saveVisualProfiles(f.root, f.story.slug, { [id]: f.profile });
      const images = new Images(); images.failAt = 1;
      const operations = new StudioOperations(f.root, loadEnvironment({}), undefined, { image: images });
      const input = { entityId: id, selection: [{ chapter: 1, sceneId: f.scene.id }], includeProtected: true };
      const plan = await operations.planVisualRegeneration(f.story.slug, input);
      const job = await operations.startVisualRegeneration(f.story.slug, { ...input, planFingerprint: plan.fingerprint });
      expect((await finish(operations, job.id)).status).toBe("failed");
      const manifest = sceneManifestSchema.parse(JSON.parse(await readFile(f.paths.scenesManifest, "utf8")));
      expect(manifest.scenes[0]!.artwork).toMatchObject({ status: "complete", review: "approved", approvedVersionId: "v1" });
      expect(await readFile(sceneVersionImagePath(f.root, f.story.slug, 1, f.scene.id, 1))).toEqual(PNG);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });
  it("rechecks a disputed signature feature from a crop before ordering a repair", async () => {
    const f = await fixture();
    const images = new Images();
    try {
      f.profile.creatureForms![0]!.status = "approved";
      await saveVisualProfiles(f.root, f.story.slug, { [id]: f.profile });
      const original = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAIAAAACACAAAAADmVT4XAAAA80lEQVR4nO3O5yKCAQBA0S9FiRRSUpKIFDJSaWrIysrKlqyGVIjSePUew597nuAIgqhLLOnukcp65X39igGlanBoWD2i0Y7qxvSGceOEadI8NW2ZmbXO2ezzC4uOpeWVVeeay+1Z9/r8gWBoIxyJxjbjW9s7u3uJ/YPDo+PkyenZ+UXq8ur65vbu/iH9mHl6fnl9y+byhffiR6lc+fz6rv781up/jWarLRAgQIAAAQIECBAgQIAAAQIECBAgQIAAAQIECBAgQIAAAQIECBAgQIAAAQIECBAgQIAAAQIECBAgQIAAAQIECBAgQIAAAQIE/jvQAd3A4OI6M1YOAAAAAElFTkSuQmCC", "base64");
      await atomicWrite(sceneVersionImagePath(f.root, f.story.slug, 1, f.scene.id, 1), original);
      f.manifest.scenes[0]!.artwork.versions[0]!.imageFingerprint = fingerprint(original.toString("base64"));
      await atomicWriteJson(f.paths.scenesManifest, f.manifest);
      let rechecked = false;
      const llm: LLMProvider = {
        name: "openai", supportsImageInputs: true,
        async validateConfiguration() {},
        async generateText() { throw new Error("Not used"); },
        async generateStructured(request) {
          const focused = request.schemaName === "artwork_focused_recheck";
          if (focused) {
            rechecked = true;
            expect(request.images?.[0]?.data).toEqual(original);
            expect(request.images?.at(-1)?.data).not.toEqual(original);
            expect(request.instructions).toContain("magnified crop of IMAGE 1");
          }
          const findings = Object.fromEntries(VISUAL_CHECK_CATEGORIES.map(category => [
            category, { status: "match", observation: "Visible." },
          ]));
          return { value: request.schema.parse({ summary: "Signature check", ...findings,
            signatureFeatures: focused ? findings.signatureFeatures : { status: "mismatch", observation: "Streak looks absent.",
              region: { x: .25, y: .25, width: .5, height: .5 } } }) };
        },
      };
      const operations = new StudioOperations(f.root, loadEnvironment({}), undefined, { image: images, llm: new LLMRouter(new Map([["openai", llm]])) });
      const target = { chapter: 1, sceneId: f.scene.id, versionId: "v1" };
      const { sourceFingerprint } = await operations.getArtworkVisualCheck(f.story.slug, target);
      const job = await operations.startArtworkReviewAndRepair(f.story.slug, { target, sourceFingerprint });
      const finished = await finish(operations, job.id);
      expect(finished.status, finished.error).toBe("completed");
      expect(finished.result).toMatchObject({ outcome: "passed", repairs: 0 });
      expect(rechecked).toBe(true);
      expect(images.requests).toHaveLength(0);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });
  it("runs an advisory image check, reuses it, flags changed artwork and never changes approval", async () => {
    const f = await fixture(); try {
      f.profile.creatureForms![0]!.status = "approved"; await saveVisualProfiles(f.root, f.story.slug, { [id]: f.profile });
      const response = visualCheckResponseSchema.parse({ summary: "Count needs review", crowdDiversity: { status: "not_applicable", observation: "No extras" }, identity: { status: "match", observation: "Goblin shapes" }, creatureForm: { status: "match", observation: "Rotting flesh" }, count: { status: "mismatch", impact: "blocking", requirement: "Two goblins visible.", defectKey: "missing-goblin", observation: "Only one goblin is visible" }, signatureFeatures: { status: "uncertain", observation: "Too small to see" }, composition: { status: "match", observation: "Clear scene" } });
      const requests: any[] = [];
      const llm: LLMProvider = { name: "openai", supportsImageInputs: true, async validateConfiguration() {}, async generateText() { throw new Error("Not used"); }, async generateStructured(request) { requests.push(request); return { value: request.schema.parse(response) }; } };
      const operations = new StudioOperations(f.root, loadEnvironment({}), undefined, { llm: new LLMRouter(new Map([["openai", llm]])) });
      const input = { target: { chapter: 1, sceneId: f.scene.id, versionId: "v1" } };
      const first = await operations.startArtworkVisualCheck(f.story.slug, input); const done = await finish(operations, first.id);
      expect(done.status, JSON.stringify(done.error)).toBe("completed"); expect((done.result as any).check.count.status).toBe("mismatch"); expect(requests[0].images[0].data).toEqual(PNG);
      const reused = await operations.startArtworkVisualCheck(f.story.slug, input); await finish(operations, reused.id); expect(requests).toHaveLength(1);
      expect((await operations.getArtworkVisualCheck(f.story.slug, input.target)).stale).toBe(false);
      expect(JSON.parse(requests[0].input).productionAspectRatio).toBeNull();
      const settings = f.story.artwork;
      settings.outputResolution = "1080p";
      settings.upscaling = "automatic";
      settings.aspectRatio = "16:9";
      await atomicWriteJson(f.paths.storyConfig, f.story);
      const target = resolveTargetDimensions(settings.outputResolution, settings.aspectRatio)!;
      const productionImage = pngWithDims(target.width, target.height);
      const version = f.manifest.scenes[0]!.artwork.versions[0]!;
      version.upscale = {
        engine: settings.upscaler, sourceFingerprint: version.imageFingerprint, sourceDimensions: { width: 1536, height: 1024 },
        targetDimensions: target, finalDimensions: target, status: "applied",
        fingerprint: upscaleFingerprint({ originalFingerprint: version.imageFingerprint, resolution: settings.outputResolution,
          upscaling: settings.upscaling, engine: settings.upscaler, target }),
        outputFingerprint: fingerprint(productionImage.toString("base64")),
      };
      await atomicWrite(sceneVersionProductionImagePath(f.root, f.story.slug, 1, f.scene.id, 1), productionImage);
      await atomicWriteJson(f.paths.scenesManifest, f.manifest);
      expect((await operations.getArtworkVisualCheck(f.story.slug, input.target)).stale).toBe(true);
      const productionCheck = await operations.startArtworkVisualCheck(f.story.slug, input);
      expect((await finish(operations, productionCheck.id)).status).toBe("completed");
      expect(JSON.parse(requests[1].input).productionAspectRatio).toEqual({ width: target.width, height: target.height, expected: "16:9" });
      expect(requests[1].images[0].data).toEqual(PNG);
      await atomicWrite(sceneVersionImagePath(f.root, f.story.slug, 1, f.scene.id, 1), PNG2);
      expect((await operations.getArtworkVisualCheck(f.story.slug, input.target)).stale).toBe(true);
      const damagedCheck = await operations.startArtworkVisualCheck(f.story.slug, input);
      expect((await finish(operations, damagedCheck.id)).status).toBe("failed");
      expect(requests).toHaveLength(2);
      const manifest = sceneManifestSchema.parse(JSON.parse(await readFile(f.paths.scenesManifest, "utf8"))); expect(manifest.scenes[0]?.artwork.approvedVersionId).toBe("v1"); expect(manifest.scenes[0]?.artwork.review).toBe("approved");
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });
  it("retains a stop request made before a visual job registers its pause handler", async () => {
    const root = await mkdtemp(join(tmpdir(), "visual-early-stop-")); let release!: () => void;
    try {
      const jobs = new JobManager(); let stopped = false;
      const job = await jobs.createDurable(join(root, "jobs"), "test", async control => {
        await new Promise<void>(resolve => { release = resolve; });
        control.setPause(() => { stopped = true; });
        return { status: stopped ? "paused" : "completed" };
      }, {}, "visualWorkflow");
      await vi.waitFor(() => expect(release).toBeTypeOf("function"));
      expect(jobs.pause(job.id)).toBe(true); release();
      await vi.waitFor(() => expect(jobs.get(job.id)?.status).toBe("paused"));
      await jobs.flushDurable();
    } finally { release?.(); await rm(root, { recursive: true, force: true }); }
  });
  it("restores interrupted visual jobs as paused without replaying paid work", async () => {
    const root = await mkdtemp(join(tmpdir(), "visual-job-restore-")); let release!: () => void;
    try {
      const jobs = new JobManager(); const directory = join(root, "jobs");
      const job = await jobs.createDurable(directory, "test", async control => { control.update({ index: 2, total: 3, outcomes: [{ key: "done", status: "generated" }] }); await new Promise<void>(resolve => { release = resolve; }); return { status: "completed" }; }, { operation: "references" }, "visualWorkflow");
      await vi.waitFor(() => expect(jobs.get(job.id)?.status).toBe("running")); await jobs.flushDurable();
      const restored = new JobManager(); await restored.restoreDurable(directory);
      expect(restored.get(job.id)).toMatchObject({ type: "visualWorkflow", status: "paused", progress: { outcomes: [{ status: "generated" }] } });
      release(); await vi.waitFor(() => expect(jobs.get(job.id)?.status).toBe("completed")); await jobs.flushDurable();
    } finally { release?.(); await rm(root, { recursive: true, force: true }); }
  });
  it("builds a source-backed storyboard without calling image or QA providers", async () => {
    const f = await fixture(); try {
      f.profile.creatureForms![0]!.status = "approved"; await saveVisualProfiles(f.root, f.story.slug, { [id]: f.profile });
      f.manifest.scenes[0]!.narrationText = "The goblins rose under moonlight.";
      f.manifest.scenes[0]!.visualChanges = { environment: { set: { timeOfDay: "night" } } };
      await atomicWriteJson(f.paths.scenesManifest, f.manifest);
      const images = new Images(); const operations = new StudioOperations(f.root, loadEnvironment({}), undefined, { image: images });
      const board = await operations.imageStoryboard(f.story.slug, { chapters: [1] });
      expect(board.rows).toHaveLength(1);
      expect(board.rows[0]).toMatchObject({ status: "unchecked", protected: true, needsAttention: true });
      expect(board.rows[0]!.facts).toEqual(expect.arrayContaining([expect.objectContaining({ field: "timeOfDay", value: "night", passage: "The goblins rose under moonlight." })]));
      expect(board.rows[0]!.check?.sourceFingerprint).toBeTruthy();
      expect(images.requests).toHaveLength(0);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });
  it("repairs an exact source frame into a new version while retaining the approved production image", async () => {
    const f = await fixture(); try {
      f.profile.creatureForms![0]!.status = "approved"; await saveVisualProfiles(f.root, f.story.slug, { [id]: f.profile });
      const images = new Images(); const operations = new StudioOperations(f.root, loadEnvironment({}), undefined, { image: images });
      const target = { chapter: 1, sceneId: f.scene.id };
      const context = await operations.getArtworkVisualCheck(f.story.slug, target);
      const input = { target, repair: { sourceVersionId: "v1", instruction: "Remove the sword; preserve the goblin faces and scene composition." }, sourceFingerprint: context.sourceFingerprint };
      const rejected = await operations.startImageRepair(f.story.slug, { ...input, sourceFingerprint: "changed" });
      expect((await finish(operations, rejected.id)).status).toBe("failed"); expect(images.requests).toHaveLength(0);
      const job = await operations.startImageRepair(f.story.slug, input);
      expect((await finish(operations, job.id)).status).toBe("completed");
      expect(images.requests[0]?.referenceImages?.[0]?.data).toEqual(PNG);
      expect(images.requests[0]?.prompt).toContain("TARGETED REPAIR");
      expect(images.requests[0]?.prompt).toContain("Reference image 1 is the source frame to edit.");
      expect(images.requests[0]?.prompt).toContain("Remove the sword");
      const manifest = sceneManifestSchema.parse(JSON.parse(await readFile(f.paths.scenesManifest, "utf8")));
      expect(manifest.scenes[0]?.artwork.approvedVersionId).toBe("v1");
      expect(manifest.scenes[0]?.artwork.versions).toHaveLength(2);
      expect(manifest.scenes[0]?.artwork.versions[1]?.provenance?.repair).toMatchObject(input.repair);
      expect(await readFile(sceneVersionImagePath(f.root, f.story.slug, 1, f.scene.id, 1))).toEqual(PNG);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });
  it.each([
    { category: "identity", observation: "A duplicate of the foreground character appears in the background." },
    { category: "crowdDiversity", observation: "The extras on both sides have matching hair and jackets." },
  ])("repairs a confirmed $category mismatch, rechecks the new version, and stops on a pass", async ({ category, observation }) => {
    const f = await fixture();
    try {
      f.profile.creatureForms![0]!.status = "approved";
      await saveVisualProfiles(f.root, f.story.slug, { [id]: f.profile });
      const images = new Images();
      let checks = 0;
      const llm: LLMProvider = {
        name: "openai", supportsImageInputs: true,
        async validateConfiguration() {},
        async generateText() { throw new Error("Not used"); },
        async generateStructured(request) {
          checks++;
          const findings = Object.fromEntries(VISUAL_CHECK_CATEGORIES.map(category => [
            category, { status: "match", observation: "Matches visible evidence." },
          ]));
          if (checks === 1) Object.assign(findings[category]!, { status: "mismatch", impact: "blocking", requirement: "The scene requires this visible detail.", defectKey: `fixture-${category.toLowerCase()}`, observation });
          return { value: request.schema.parse({ summary: "Crowd identity review", ...findings }) };
        },
      };
      const operations = new StudioOperations(f.root, loadEnvironment({}), undefined, { image: images, llm: new LLMRouter(new Map([["openai", llm]])) });
      const target = { chapter: 1, sceneId: f.scene.id, versionId: "v1" };
      const { sourceFingerprint } = await operations.getArtworkVisualCheck(f.story.slug, target);
      const job = await operations.startArtworkReviewAndRepair(f.story.slug, { target, sourceFingerprint, passingScore: 90, maxRepairs: 2 });
      const finished = await finish(operations, job.id);
      expect(finished.status, finished.error).toBe("completed");
      expect(finished.result).toMatchObject({ outcome: "passed", versionId: "v2", repairs: 1, imageRequests: 1, attempts: [{ versionId: "v1", score: 92 }, { versionId: "v2", score: 100 }] });
      expect(checks).toBe(2);
      expect(images.requests).toHaveLength(1);
      expect(images.requests[0]?.prompt).toContain(observation);
      expect(images.requests[0]?.prompt).toContain("preserving the focal cast, crowd presence");
      const manifest = sceneManifestSchema.parse(JSON.parse(await readFile(f.paths.scenesManifest, "utf8")));
      expect(manifest.scenes[0]?.artwork.approvedVersionId).toBe("v1");
      expect(manifest.scenes[0]?.artwork.versions[1]?.review).toBe("unreviewed");
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });
  it("automatically checks protected artwork, reuses the check, and never regenerates the approved frame", async () => {
    const f = await fixture(); try {
      f.profile.creatureForms![0]!.status = "approved"; await saveVisualProfiles(f.root, f.story.slug, { [id]: f.profile });
      let checks = 0;
      const llm: LLMProvider = { name: "openai", supportsImageInputs: true, async validateConfiguration() {}, async generateText() { throw new Error("Not used"); }, async generateStructured(request) { checks++; return { value: request.schema.parse({ summary: "Matches the current frame", ...Object.fromEntries(VISUAL_CHECK_CATEGORIES.map(category => [category, { status: "match", observation: "Matches supported visible facts" }])) }) }; } };
      const images = new Images(); const operations = new StudioOperations(f.root, loadEnvironment({}), undefined, { image: images, llm: new LLMRouter(new Map([["openai", llm]])) });
      const input = { scope: { chapters: [1] }, budgetUsd: 1, maxRequests: 2, checkAllowanceUsd: .25 };
      const plan = await operations.planImageAutomation(f.story.slug, input);
      const job = await operations.startImageAutomation(f.story.slug, { ...input, planFingerprint: plan.fingerprint });
      const done = await finish(operations, job.id);
      expect(done.status, JSON.stringify(done.error)).toBe("completed");
      expect(done.result).toMatchObject({ status: "completed", reservedUsd: .25, requests: 1, outcomes: [{ status: "ready" }] });
      const next = await operations.planImageAutomation(f.story.slug, input);
      const repeated = await operations.startImageAutomation(f.story.slug, { ...input, planFingerprint: next.fingerprint });
      expect((await finish(operations, repeated.id)).result).toMatchObject({ requests: 0 });
      expect(images.requests).toHaveLength(0); expect(checks).toBe(1);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });
  it("queues unsafe continuity and drafts a missing profile once without generating unapproved artwork", async () => {
    const f = await fixture();
    try {
      f.story.pipeline.storyBible = { provider: "openai", model: "draft-model" };
      await atomicWriteJson(f.paths.storyConfig, f.story);
      const mara = canonicalEntitySchema.parse({ id: "ent_aaaaaaaaaaaaaaaaaaaaaaaa", type: "character", canonicalName: "Mara", firstAppearance: 1, lastKnownAppearance: 2 });
      await atomicWriteJson(f.paths.bible, { ...emptyStoryBible(), canonicalEntities: [mara] });
      const scene = { ...f.scene, characters: ["Mara"], creatureGroups: [], artwork: {} };
      await atomicWriteJson(f.paths.scenesManifest, sceneManifestSchema.parse({ ...f.manifest, scenes: [
        { ...scene, visualChanges: { transition: "flashback" } },
        { ...scene, id: "scene-002", visualChanges: { transition: "time_jump" } },
        { ...scene, id: "scene-003" },
      ] }));
      let drafts = 0;
      const llm: LLMProvider = {
        name: "openai", supportsImageInputs: true,
        async validateConfiguration() {},
        async generateText() { throw new Error("Unexpected text request"); },
        async generateStructured(request) {
          if (request.schemaName !== "visual_profile_completion") return { value: request.schema.parse({
            summary: "Matches", ...Object.fromEntries(VISUAL_CHECK_CATEGORIES.map(category => [category, { status: "match", observation: "Matches" }])),
          }) };
          drafts++;
          return { value: request.schema.parse({ values: [{ field: "appearance", value: "Dark curly hair and a narrow face" }] }) };
        },
      };
      const images = new Images();
      const operations = new StudioOperations(f.root, loadEnvironment({}), undefined, { image: images, llm: new LLMRouter(new Map([["openai", llm]])) });
      const input = { scope: { chapters: [1] } };
      const plan = await operations.planImageAutomation(f.story.slug, input);
      expect(plan.blocked[0]?.reason).toContain("Appearance Chapter");
      expect(plan.profileDrafts).toEqual(["Mara"]);
      const job = await operations.startImageAutomation(f.story.slug, { ...input, planFingerprint: plan.fingerprint });
      expect((await finish(operations, job.id)).result).toMatchObject({ status: "completed_with_exceptions", requests: 2 });
      expect(await operations.imageDraftReport(f.story.slug)).toMatchObject({ outcomes: expect.arrayContaining([
        expect.objectContaining({ key: "chapter:1:scene-001", error: expect.stringContaining("Appearance Chapter") }),
        expect.objectContaining({ entityId: mara.id, status: "profile_review", referenceId: expect.any(String) }),
      ]) });
      expect((await loadVisualProfiles(f.root, f.story.slug))[mara.id]).toMatchObject({ status: "draft", references: [{ approved: false }], appearance: "Dark curly hair and a narrow face" });
      expect(drafts).toBe(1);
      expect(images.requests).toHaveLength(1);
      const report = await operations.imageDraftReport(f.story.slug) as { updatedAt: string; outcomes: Array<{ entityId?: string; referenceId?: string }> };
      const queued = report.outcomes.find(item => item.entityId === mara.id)!;
      const rejected = await operations.rejectImageDraftReference(f.story.slug, {
        entityId: mara.id, referenceId: queued.referenceId, reportUpdatedAt: report.updatedAt,
        regenerate: false, feedback: "Use a blue coat",
      });
      await finish(operations, rejected.id);
      expect(images.requests).toHaveLength(1);
      let nextReport = await operations.imageDraftReport(f.story.slug) as typeof report;
      await expect(operations.approveImageDraftReference(f.story.slug, { entityId: mara.id, referenceId: queued.referenceId, reportUpdatedAt: nextReport.updatedAt })).rejects.toThrow("not awaiting");
      const replacementJob = await operations.rejectImageDraftReference(f.story.slug, {
        entityId: mara.id, referenceId: queued.referenceId, reportUpdatedAt: nextReport.updatedAt,
        feedback: "Use a blue coat",
      });
      await finish(operations, replacementJob.id);
      expect(images.requests[1]?.prompt).toContain("Use a blue coat");
      nextReport = await operations.imageDraftReport(f.story.slug) as typeof report;
      const candidate = nextReport.outcomes.find(item => item.entityId === mara.id)!;
      expect(candidate.referenceId).not.toBe(queued.referenceId);
      const history = (await loadVisualProfiles(f.root, f.story.slug))[mara.id]!;
      expect(history.references).toHaveLength(2);
      expect(history.references.every(ref => !ref.approved)).toBe(true);
      expect(history.references[0]?.provenance).toMatchObject({ rejectionFeedback: "Use a blue coat" });
      expect(history.references[1]?.replacesReferenceId).toBe(queued.referenceId);
      const approval = { entityId: mara.id, referenceId: candidate.referenceId!, reportUpdatedAt: nextReport.updatedAt };
      const resumed = await operations.approveImageDraftReference(f.story.slug, approval);
      const completed = await finish(operations, resumed.id);
      expect(completed.result).toMatchObject({ status: "completed_with_exceptions" });
      expect(images.requests).toHaveLength(4);
      const approved = (await loadVisualProfiles(f.root, f.story.slug))[mara.id]!;
      expect(approved.status).toBe("approved");
      expect(approved.references[0]?.approved).toBe(false);
      expect(approved.references[1]?.approved).toBe(true);
      const result = await operations.imageDraftReport(f.story.slug) as { config: { budgetUsd: number; maxRequests: number }; outcomes: Array<{ key: string; status: string }> };
      expect(result.config).toMatchObject({ budgetUsd: 7.5, maxRequests: 47 });
      expect(result.outcomes.filter(item => item.status === "ready")).toHaveLength(2);
      await expect(operations.approveImageDraftReference(f.story.slug, approval)).rejects.toThrow("Refresh");

    } finally { await rm(f.root, { recursive: true, force: true }); }
  });

  it("validates all selected sheets before bulk approval and resumes their shared scene once", async () => {
    const f = await fixture();
    try {
      f.story.pipeline.storyBible = { provider: "openai", model: "draft-model" };
      await atomicWriteJson(f.paths.storyConfig, f.story);
      const entities = ["Mara", "Lucine"].map((name, index) => canonicalEntitySchema.parse({
        id: index ? "ent_bbbbbbbbbbbbbbbbbbbbbbbb" : "ent_aaaaaaaaaaaaaaaaaaaaaaaa",
        type: "character", canonicalName: name, firstAppearance: 1, lastKnownAppearance: 1,
      }));
      await atomicWriteJson(f.paths.bible, { ...emptyStoryBible(), canonicalEntities: entities });
      await atomicWriteJson(f.paths.scenesManifest, sceneManifestSchema.parse({
        ...f.manifest, scenes: [{ ...f.scene, characters: entities.map(entity => entity.canonicalName), creatureGroups: [], artwork: {} }],
      }));
      const llm: LLMProvider = {
        name: "openai", supportsImageInputs: true, async validateConfiguration() {},
        async generateText() { throw new Error("Unexpected text request"); },
        async generateStructured(request) {
          return { value: request.schema.parse(request.schemaName === "visual_profile_completion"
            ? { values: [{ field: "appearance", value: "Curly hair and a blue coat" }] }
            : { summary: "Matches", ...Object.fromEntries(VISUAL_CHECK_CATEGORIES.map(category => [category, { status: "match", observation: "Matches" }])) }) };
        },
      };
      const images = new Images();
      const operations = new StudioOperations(f.root, loadEnvironment({}), undefined, { image: images, llm: new LLMRouter(new Map([["openai", llm]])) });
      const plan = await operations.planImageAutomation(f.story.slug, { scope: { chapters: [1] } });
      await finish(operations, (await operations.startImageAutomation(f.story.slug, { ...plan.input, planFingerprint: plan.fingerprint })).id);
      let report = await operations.imageDraftReport(f.story.slug) as { updatedAt: string; outcomes: Array<{ entityId: string; referenceId: string; status: string }> };
      let selection = report.outcomes.filter(item => item.status === "profile_review").map(({ entityId, referenceId }) => ({ entityId, referenceId }));
      expect(selection).toHaveLength(2);
      const continuation = await operations.continueImageAutomation(f.story.slug, { reportUpdatedAt: report.updatedAt });
      expect((await finish(operations, continuation.id)).result).toMatchObject({ requests: 4, reservedUsd: 3 });
      expect(images.requests).toHaveLength(2);
      report = await operations.imageDraftReport(f.story.slug) as typeof report;
      expect(report.outcomes.filter(item => item.status === "profile_review").map(({ entityId, referenceId }) => ({ entityId, referenceId }))).toEqual(selection);

      await expect(operations.approveImageDraftReferences(f.story.slug, {
        reportUpdatedAt: report.updatedAt, selection: [selection[0], { ...selection[1], referenceId: "missing" }],
      })).rejects.toThrow("not awaiting");
      const unchanged = await loadVisualProfiles(f.root, f.story.slug);
      expect(selection.every(item => unchanged[item.entityId]?.status === "draft")).toBe(true);
      const invalid = await operations.rejectImageDraftReferences(f.story.slug, {
        reportUpdatedAt: report.updatedAt,
        selection: [selection[0], { ...selection[1], referenceId: "missing" }],
      });
      expect((await finish(operations, invalid.id)).status).toBe("failed");
      expect((await loadVisualProfiles(f.root, f.story.slug))[selection[0]!.entityId]?.references[0]?.provenance?.rejectedAt).toBeUndefined();
      images.failAt = 3;
      const replacements = await operations.rejectImageDraftReferences(f.story.slug, {
        reportUpdatedAt: report.updatedAt,
        selection: selection.map((item, index) => ({ ...item, feedback: index ? "Green coat" : "Red coat" })),
      });
      await finish(operations, replacements.id);
      expect(images.requests[2]?.prompt).toContain("Red coat");
      expect(images.requests[3]?.prompt).toContain("Green coat");
      report = await operations.imageDraftReport(f.story.slug) as typeof report;
      expect(report.outcomes.filter(item => item.status === "reference_failed")).toHaveLength(1);
      expect(report.outcomes.filter(item => item.status === "profile_review")).toHaveLength(1);
      images.failAt = undefined;
      const successful = report.outcomes.find(item => item.status === "profile_review")!;
      const refused = await operations.rejectImageDraftReferences(f.story.slug, {
        reportUpdatedAt: report.updatedAt, selection: [{ entityId: successful.entityId, referenceId: successful.referenceId }], retryFailedOnly: true,
      });
      expect((await finish(operations, refused.id)).status).toBe("failed");
      expect(images.requests).toHaveLength(4);
      const retry = await operations.rejectImageDraftReferences(f.story.slug, {
        reportUpdatedAt: report.updatedAt,
        selection: [{ ...selection[0], feedback: "Red coat" }], retryFailedOnly: true,
      });
      await finish(operations, retry.id);
      report = await operations.imageDraftReport(f.story.slug) as typeof report;
      selection = report.outcomes.filter(item => item.status === "profile_review").map(({ entityId, referenceId }) => ({ entityId, referenceId }));
      expect(selection).toHaveLength(2);
      expect(selection).toContainEqual({ entityId: successful.entityId, referenceId: successful.referenceId });
      const resumed = await operations.approveImageDraftReferences(f.story.slug, { reportUpdatedAt: report.updatedAt, selection });
      expect((await finish(operations, resumed.id)).result).toMatchObject({ status: "completed", requests: 2 });
      const approved = await loadVisualProfiles(f.root, f.story.slug);
      expect(selection.every(item => approved[item.entityId]?.references.some(ref => ref.id === item.referenceId && ref.approved))).toBe(true);
      expect(images.requests).toHaveLength(6);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });

  it("retries an interrupted first sheet before any candidate image exists", async () => {
    const f = await fixture();
    try {
      f.profile.status = "draft";
      f.profile.references = [];
      await saveVisualProfiles(f.root, f.story.slug, { [id]: f.profile });
      const updatedAt = new Date().toISOString();
      await atomicWriteJson(join(f.paths.story, "image-draft-latest.json"), {
        version: 1, config: { scope: { chapters: [1] } }, scope: { chapters: [1] },
        status: "running", requests: 0, reservedUsd: 0, updatedAt,
        outcomes: [{ key: "Goblin", entityId: id, status: "reference_pending", repairs: 0, profileRevision: f.profile.revision }],
      });
      const images = new Images();
      const operations = new StudioOperations(f.root, loadEnvironment({}), undefined, { image: images });
      expect(await operations.imageDraftReport(f.story.slug)).toMatchObject({ status: "paused" });
      const job = await operations.rejectImageDraftReferences(f.story.slug, {
        reportUpdatedAt: updatedAt, selection: [{ entityId: id }], retryFailedOnly: true,
      });
      expect((await finish(operations, job.id)).status).toBe("completed");
      expect(images.requests).toHaveLength(1);
      const saved = (await loadVisualProfiles(f.root, f.story.slug))[id]!;
      expect(saved.references).toHaveLength(1);
      expect(saved.references[0]?.approved).toBe(false);
      expect(await operations.imageDraftReport(f.story.slug)).toMatchObject({
        requests: 1, outcomes: [{ status: "profile_review", referenceId: saved.references[0]!.id }],
      });
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });

  it("keeps unattempted sheets retryable when a replacement batch exhausts its budget", async () => {
    const f = await fixture();
    try {
      const secondId = "ent_aaaaaaaaaaaaaaaaaaaaaaaa";
      const bible = emptyStoryBible();
      bible.canonicalEntities = [id, secondId].map(entityId => canonicalEntitySchema.parse({ id: entityId, type: "character", canonicalName: entityId === id ? "Mara" : "Lucine", firstAppearance: 1, lastKnownAppearance: 1 }));
      await atomicWriteJson(f.paths.bible, bible);
      await saveVisualProfiles(f.root, f.story.slug, Object.fromEntries([id, secondId].map(entityId => [entityId, { ...f.profile, entityId, status: "draft", references: [] }])));
      const updatedAt = new Date().toISOString();
      await atomicWriteJson(join(f.paths.story, "image-draft-latest.json"), {
        version: 1, config: { scope: { chapters: [1] }, budgetUsd: 1, maxRequests: 1 }, scope: { chapters: [1] },
        status: "paused", requests: 0, reservedUsd: 0, updatedAt,
        outcomes: [id, secondId].map(entityId => ({ key: entityId, entityId, status: "reference_pending", repairs: 0, profileRevision: f.profile.revision })),
      });
      const images = new Images();
      const operations = new StudioOperations(f.root, loadEnvironment({}), undefined, { image: images });
      const job = await operations.rejectImageDraftReferences(f.story.slug, {
        reportUpdatedAt: updatedAt, selection: [id, secondId].map(entityId => ({ entityId })), retryFailedOnly: true,
      });
      await finish(operations, job.id);
      expect(images.requests).toHaveLength(1);
      expect(await operations.imageDraftReport(f.story.slug)).toMatchObject({
        status: "budget_reached", requests: 1,
        outcomes: [{ status: "profile_review" }, { status: "reference_pending" }],
      });
      const report = await operations.imageDraftReport(f.story.slug) as { updatedAt: string; outcomes: Array<{ referenceId?: string }> };
      const approval = await operations.approveImageDraftReference(f.story.slug, { entityId: id, referenceId: report.outcomes[0]!.referenceId, reportUpdatedAt: report.updatedAt });
      expect((await finish(operations, approval.id)).result).toMatchObject({ status: "budget_reached", approved: 1 });
      expect((await loadVisualProfiles(f.root, f.story.slug))[id]?.references[0]?.approved).toBe(true);
      expect(await operations.imageDraftReport(f.story.slug)).toMatchObject({ requests: 1, outcomes: [{ status: "reference_pending", entityId: secondId }] });
      expect(images.requests).toHaveLength(1);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });

  it("stops before a paid check when the reserved-cost limit is exhausted", async () => {
    const f = await fixture(); try {
      f.profile.creatureForms![0]!.status = "approved"; await saveVisualProfiles(f.root, f.story.slug, { [id]: f.profile });
      let checks = 0;
      const llm: LLMProvider = { name: "openai", supportsImageInputs: true, async validateConfiguration() {}, async generateText() { throw new Error("Not used"); }, async generateStructured() { checks++; throw new Error("Must not run"); } };
      const operations = new StudioOperations(f.root, loadEnvironment({}), undefined, { llm: new LLMRouter(new Map([["openai", llm]])) });
      const input = { scope: { chapters: [1] }, budgetUsd: .1, checkAllowanceUsd: .25 };
      const plan = await operations.planImageAutomation(f.story.slug, input);
      const job = await operations.startImageAutomation(f.story.slug, { ...input, planFingerprint: plan.fingerprint });
      expect((await finish(operations, job.id)).result).toMatchObject({ status: "budget_reached", requests: 0, reservedUsd: 0 });
      expect(checks).toBe(0);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });

  it("generates and checks a draft, performs only the bounded repair, and leaves the unresolved mismatch for review", async () => {
    const f = await fixture(); try {
      f.profile.creatureForms![0]!.status = "approved"; await saveVisualProfiles(f.root, f.story.slug, { [id]: f.profile });
      delete f.manifest.scenes[0]!.artwork.approvedVersionId; f.manifest.scenes[0]!.artwork.review = "needs-regeneration"; f.manifest.scenes[0]!.artwork.versions[0]!.review = "unreviewed";
      await atomicWriteJson(f.paths.scenesManifest,f.manifest);
      let checks=0;
      const llm: LLMProvider = { name:"openai",supportsImageInputs:true,async validateConfiguration(){},async generateText(){throw new Error("Not used");},async generateStructured(request){checks++;return {value:request.schema.parse({summary:"Sword should be absent",...Object.fromEntries(VISUAL_CHECK_CATEGORIES.map(category=>[category,{status:category==="equipment"?"mismatch":"match",observation:category==="equipment"?"An extra sword is visible":"Matches",...(category==="equipment"?{impact:"blocking",requirement:"Keep the extra sword out of frame.",defectKey:"extra-sword"}:{})}]))})};} };
      const images = new Images(); const operations = new StudioOperations(f.root,loadEnvironment({}),undefined,{image:images,llm:new LLMRouter(new Map([["openai",llm]]))});
      const input={scope:{chapters:[1]},budgetUsd:5,maxRepairs:1}; const plan=await operations.planImageAutomation(f.story.slug,input);
      const job=await operations.startImageAutomation(f.story.slug,{...input,planFingerprint:plan.fingerprint}); const done=await finish(operations,job.id);
      expect(done.result,JSON.stringify(done.result)).toMatchObject({status:"completed_with_exceptions",requests:4,outcomes:[{status:"mismatch",repairs:1}]});
      expect(images.requests).toHaveLength(2); expect(checks).toBe(2);
      expect(images.requests[1]?.prompt).toContain("TARGETED REPAIR");
      const manifest=sceneManifestSchema.parse(JSON.parse(await readFile(f.paths.scenesManifest,"utf8")));
      expect(manifest.scenes[0]?.artwork.approvedVersionId).toBeUndefined(); expect(manifest.scenes[0]?.artwork.versions).toHaveLength(3);
      expect(manifest.scenes[0]?.artwork.versions.at(-1)?.provenance?.referenceImageCount).toBe(images.requests[1]?.referenceImages?.length);
      const report = await operations.imageDraftReport(f.story.slug);
      const resumed = await operations.continueImageAutomation(f.story.slug, { reportUpdatedAt: report?.updatedAt });
      expect((await finish(operations, resumed.id)).result).toMatchObject({ requests: 4, outcomes: [{ status: "mismatch", repairs: 1 }] });
      expect(images.requests).toHaveLength(2);
      expect(checks).toBe(2);
    }finally{await rm(f.root,{recursive:true,force:true});}
  });

  it("repairs a corrupt review cache instead of permanently blocking a fresh check", async () => {
    const f=await fixture();try{
      f.profile.creatureForms![0]!.status="approved";await saveVisualProfiles(f.root,f.story.slug,{[id]:f.profile});
      let calls=0;const llm:LLMProvider={name:"openai",supportsImageInputs:true,async validateConfiguration(){},async generateText(){throw new Error("Not used");},async generateStructured(request){calls++;return {value:request.schema.parse({summary:"Matches",...Object.fromEntries(VISUAL_CHECK_CATEGORIES.map(c=>[c,{status:"match",observation:"Matches"}]))})};}};
      const operations=new StudioOperations(f.root,loadEnvironment({}),undefined,{llm:new LLMRouter(new Map([["openai",llm]]))});
      await atomicWrite(`${sceneVersionImagePath(f.root,f.story.slug,1,f.scene.id,1)}.visual-check.json`,"{ invalid");
      const target={chapter:1,sceneId:f.scene.id};expect((await operations.getArtworkVisualCheck(f.story.slug,target)).check).toBeNull();
      const job=await operations.startArtworkVisualCheck(f.story.slug,{target});expect((await finish(operations,job.id)).status).toBe("completed");expect(calls).toBe(1);
    }finally{await rm(f.root,{recursive:true,force:true});}
  });
  it("honors a pause after generation before issuing the next QA request", async () => {
    const f=await fixture();try{
      f.profile.creatureForms![0]!.status="approved";await saveVisualProfiles(f.root,f.story.slug,{[id]:f.profile});
      delete f.manifest.scenes[0]!.artwork.approvedVersionId;f.manifest.scenes[0]!.artwork.review="needs-regeneration";await atomicWriteJson(f.paths.scenesManifest,f.manifest);
      let checks=0;let jobId=""; let allowCheck = false;const llm:LLMProvider={name:"openai",supportsImageInputs:true,async validateConfiguration(){},async generateText(){throw new Error("Not used");},async generateStructured(request){checks++; if (!allowCheck) throw new Error("QA must not run after pause"); return { value: request.schema.parse({ summary: "Matches", ...Object.fromEntries(VISUAL_CHECK_CATEGORIES.map(category => [category, { status: "match", observation: "Matches" }])) }) };}};
      const images=new Images();const operations=new StudioOperations(f.root,loadEnvironment({}),undefined,{image:images,llm:new LLMRouter(new Map([["openai",llm]]))});
      const generate=images.generate.bind(images);images.generate=async request=>{const result=await generate(request);operations.jobs.pause(jobId);return result;};
      const input={scope:{chapters:[1]}};const plan=await operations.planImageAutomation(f.story.slug,input);const job=await operations.startImageAutomation(f.story.slug,{...input,planFingerprint:plan.fingerprint});jobId=job.id;
      const done=await finish(operations,job.id);expect(done.result).toMatchObject({status:"paused",requests:1});expect(checks).toBe(0);expect(images.requests).toHaveLength(1);
      allowCheck = true;
      const report = await operations.imageDraftReport(f.story.slug);
      const resumed = await operations.continueImageAutomation(f.story.slug, { reportUpdatedAt: report?.updatedAt });
      expect((await finish(operations, resumed.id)).result).toMatchObject({ status: "completed", requests: 2, reservedUsd: 1.25 });
      expect(images.requests).toHaveLength(1);
      expect(checks).toBe(1);
    }finally{await rm(f.root,{recursive:true,force:true});}
  });
  it("paginates the storyboard without resolving or reading every frame", async () => {
    const f=await fixture();try{
      f.profile.creatureForms![0]!.status="approved";await saveVisualProfiles(f.root,f.story.slug,{[id]:f.profile});
      f.manifest.scenes=[1,2,3].map(n=>{const scene=structuredClone(f.scene);scene.id=`scene-${String(n).padStart(3,"0")}`;scene.artwork.versions.forEach(v=>{v.sceneId=scene.id;});return scene;});await atomicWriteJson(f.paths.scenesManifest,f.manifest);
      const operations=new StudioOperations(f.root,loadEnvironment({}));const preview=vi.spyOn(operations,"previewSceneVisuals");
      const board=await operations.imageStoryboard(f.story.slug,{chapters:[1],offset:1,limit:1});
      expect(board).toMatchObject({totalRows:3,offset:1,hasMore:true});expect(board.rows.map(r=>r.scene.id)).toEqual(["scene-002"]);expect(preview).toHaveBeenCalledTimes(1);
    }finally{await rm(f.root,{recursive:true,force:true});}
  });

  it("retains manually accepted production art without an approved-version ID when creating a repair", async () => {
    const f=await fixture();try{
      f.profile.creatureForms![0]!.status="approved";await saveVisualProfiles(f.root,f.story.slug,{[id]:f.profile});
      const art=f.manifest.scenes[0]!.artwork;delete art.approvedVersionId;art.review="unreviewed";art.manuallyEdited=true;art.imageFingerprint=fingerprint(PNG.toString("base64"));art.versions[0]!.imageFingerprint=art.imageFingerprint;
      await atomicWriteJson(f.paths.scenesManifest,f.manifest);await atomicWrite(sceneImagePath(f.root,f.story.slug,1,f.scene.id),PNG);
      const images=new Images();const operations=new StudioOperations(f.root,loadEnvironment({}),undefined,{image:images});const target={chapter:1,sceneId:f.scene.id};const check=await operations.getArtworkVisualCheck(f.story.slug,target);
      const job=await operations.startImageRepair(f.story.slug,{target,repair:{sourceVersionId:"v1",instruction:"Remove the sword"},sourceFingerprint:check.sourceFingerprint});
      expect((await finish(operations,job.id)).status).toBe("completed");
      const saved=sceneManifestSchema.parse(JSON.parse(await readFile(f.paths.scenesManifest,"utf8"))).scenes[0]!;
      expect(saved.artwork.versions).toHaveLength(2);expect(saved.artwork.manuallyEdited).toBe(true);expect(backingArtworkVersion(saved)?.id).toBe("v1");
      expect(await readFile(sceneImagePath(f.root,f.story.slug,1,f.scene.id))).toEqual(PNG);
    }finally{await rm(f.root,{recursive:true,force:true});}
  });
  it("backs up a legacy original before generating its first replacement", async () => {
    const f=await fixture();try{
      f.profile.creatureForms![0]!.status="approved";await saveVisualProfiles(f.root,f.story.slug,{[id]:f.profile});
      const art=f.manifest.scenes[0]!.artwork;art.versions=[];delete art.approvedVersionId;art.review="unreviewed";art.imageFingerprint=fingerprint(PNG.toString("base64"));
      await atomicWriteJson(f.paths.scenesManifest,f.manifest);await atomicWrite(sceneImagePath(f.root,f.story.slug,1,f.scene.id),PNG);
      const images=new Images();await generateStoredArtwork({root:f.root,story:f.story,chapter:1,provider:images,force:true});
      expect(await readFile(sceneVersionImagePath(f.root,f.story.slug,1,f.scene.id,1))).toEqual(PNG);
      expect(await readFile(sceneImagePath(f.root,f.story.slug,1,f.scene.id))).toEqual(PNG2);
    }finally{await rm(f.root,{recursive:true,force:true});}
  });

});
