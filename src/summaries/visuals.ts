import { retainShotChecks } from "../scenes/shot-checks.js";
import { SCENE_PLANNER_PROMPT_VERSION } from "../scenes/prompts.js";
import { summaryRevealFrame } from "./reveal-frame.js";
import { summaryVideoCastArtworkFingerprint } from "../video/cast-artwork.js";
import { bindSceneRoles, loadRoleAssignments, requireCurrentArtworkCast, requireVerifiedSceneRoles, RoleCastError, scopeRoleFrameState, verifyRoleArtworkPrompt, type SceneCastRequest } from "../scenes/role-cast.js";
import { cutAtIdentityReveals, IdentityRevealError, loadIdentityReveals, scopeIdentityBible, showsHiddenIdentity } from "../story-bible/identity-reveals.js";
import { commitRenderedVideo } from "../video/commit.js";
import { selectedMotionAsset } from "../video/motion-assets.js";
import { sceneMotionContext } from "../video/scene-motion.js";
import { artworkRepairSchema, prepareArtworkRepair } from "../artwork/repair.js";
import { pendingArtworkReview, runArtworkReview } from "../artwork/review.js";
import { artworkReviewIdentities, buildArtworkReviewInput } from "../artwork/review-input.js";
import { AUTOMATIC_ARTWORK_REPAIRS, AUTOMATIC_ARTWORK_SCORE } from "../artwork/visual-check.js";
import type { LLMProvider } from "../llm/provider.js";
import type { StageModelConfig } from "../domain/provider.js";
import { artworkIsProtected } from "../visual-canon/regeneration-selection.js";
import { prepareCreatureForms } from "../visual-canon/creature-forms.js";
import { invalidateSummaryReads } from "./read-revision.js";
import { randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { loadStory } from "../config/load-config.js";
import { storyPaths } from "../storage/paths.js";
import { atomicWrite, atomicWriteJson } from "../storage/atomic-write.js";
import { exists, readJsonIfExists } from "../storage/story-files.js";
import { fileFingerprint } from "../utils/file-fingerprint.js";
import { fingerprint } from "../utils/hash.js";
import { productionSceneFingerprint, sceneContentFingerprint } from "../scenes/manifest.js";
import { retimeScenesToDuration } from "../scenes/production.js";
import { resolveSceneVisualEntity } from "../scenes/identity.js";
import { sceneCreatureGroupSchema, sceneSchema, sceneDirectionSchema, sceneOverridesSchema, sceneVideoTreatmentSchema, artworkReviewSchema, type Scene, type ArtworkVersion } from "../scenes/types.js";
import { bindNarrationSpans, sceneNarrationIssues, timeNarrationScenes } from "../scenes/narration-spans.js";
import {
  generateSceneImage,
  loadApprovedVisualProfileReferences,
  loadApprovedStyleReference,
  selectApprovedArtworkVersion,
  composeReferencedScenePrompt,
  characterReferenceProvenance,
  OFFSCREEN_CONTINUITY_REASON,
  sentContinuityReference,
  validPngFingerprint,
  backingArtworkVersion,
  resolveBestProductionAssetForPaths,
  ensureArtworkVersionProductionAssetForPaths,
  syncCanonicalSceneImageForPaths,
  needsProductionDerivative,
  resolveUpscaler,
} from "../artwork/generator.js";
import { imageDimensions } from "../artwork/resolution.js";
import { resolveVideoSettings } from "../video/config.js";
import type { ImageProvider } from "../artwork/provider.js";
import type { ImageProviderRouter } from "../artwork/router.js";
import type { ImageUpscaler } from "../artwork/upscaler.js";
import type { VideoProcessor } from "../video/renderer.js";
import type { AlignmentConfig, AlignmentEngine } from "../alignment/types.js";
import { reconcileAndValidateAlignment } from "../alignment/quality.js";
import { generateSubtitleTiming } from "../subtitles/timing.js";
import { generateAlignedSubtitleTiming } from "../subtitles/aligned-timing.js";
import { toSrt } from "../subtitles/srt.js";
import { SummaryMediaService, summaryMediaPaths, summaryScenesInputSchema, summarySceneProposalSourceFingerprint, summarySceneRegenerationProposalSchema, SummarySceneProposalConflictError } from "./media.js";
import { summarySchema, summaryAudioAvailable, summaryNarrationTextAvailable, summaryScenePlanAvailable, type StorySummary, type SummaryJobOperation } from "./types.js";
import { summaryPath } from "./service.js";
import { validateSceneCoverage } from "../scenes/timing.js";
import { withUsageScope } from "../cost/context.js";
import { loadStoryBibleWithCanonicalOverlay } from "../story-bible/canonical.js";
import { loadVisualProfiles } from "../visual-canon/profiles.js";
import { loadStoryArtDirection } from "../visual-canon/art-direction.js";
import { resolveVisualCanonPrompt } from "../visual-canon/resolver.js";
import { artworkPreflightBlockMessage, inspectArtworkVisualPreflightForScenes } from "../visual-canon/preflight.js";
import { loadPromptReviewContext, type LoadSceneImagePromptContext } from "../scenes/regeneration.js";
import { continuityCanonicalEntities, loadVisualContinuityHistory, renderContinuityForPlanner, renderSceneContinuity, resolveVisualContinuity } from "../visual-canon/continuity.js";
import { visualContinuityOverlaySchema, visualContinuityOverrideEntrySchema, type VisualContinuityOverlay, type VisualContinuityReferenceDecision } from "../visual-canon/continuity-state.js";
import { MAX_REFERENCE_IMAGE_BYTES, MAX_REFERENCE_IMAGES, MAX_REFERENCE_TOTAL_BYTES, providerSupportsReferenceImages } from "../artwork/providers.js";
import type { StyleReference } from "../domain/art-direction.js";
import { seedStyleReferences } from "../visual-canon/art-direction.js";
import { resolveSummarySceneArtDirection } from "./art-direction.js";

export class SummaryArtifactNotFoundError extends Error {}

export const summaryVisualInputSchema = z.object({
  repair: artworkRepairSchema.optional(),
  force: z.boolean().default(false),
  subtitleMode: z.enum(["none", "burn", "soft", "both"]).optional(),
  missingOnly: z.boolean().default(false),
  dryRun: z.boolean().default(false),
  scenes: z.array(z.string().regex(/^scene-\d{3}$/)).min(1).max(100).optional(),
  allowUnprofiledEntityIds: z.array(z.string().regex(/^ent_[a-f0-9]{24}$/)).max(100).default([]),
}).strict();
export const summaryReupscaleInputSchema = z.object({
  sceneId: z.string().regex(/^scene-\d{3}$/).optional(),
  sceneIds: z.array(z.string().regex(/^scene-\d{3}$/)).min(1).max(100).optional(),
  versionNumber: z.number().int().positive().optional(),
}).strict();
export const summaryProduceInputSchema = summaryScenesInputSchema.safeExtend({
  missingOnly: z.boolean().default(false),
  dryRun: z.boolean().default(false),
  allowUnprofiledEntityIds: z.array(z.string().regex(/^ent_[a-f0-9]{24}$/)).max(100).default([]),
});
export const summaryTimingInputSchema = summaryScenesInputSchema.safeExtend({ timingOnly: z.boolean().default(false) });
export const summarySceneEditSchema = z.union([
  z.object({ scenes: z.array(sceneSchema).min(1).max(100) }).strict(),
  z.object({ acceptCurrent: z.literal(true) }).strict(),
]);
export const summarySingleSceneEditSchema = z.object({ scene: z.object({
  summary: z.string().trim().min(1).max(1000), visualPrompt: z.string().trim().min(1).max(8000),
  characters: z.array(z.string().trim().min(1)).max(20), entityIds: z.array(z.string().trim().min(1)).max(100),
  location: z.string().trim().max(300).optional(), startSeconds: z.number().min(0), endSeconds: z.number().positive(),
  disabled: z.boolean().optional(), importance: z.enum(["transition", "standard", "major"]),
  creatureGroups: z.array(sceneCreatureGroupSchema).max(30).optional(),
  direction: sceneDirectionSchema.optional(), overrides: sceneOverridesSchema.optional(), videoTreatment: sceneVideoTreatmentSchema.optional(),
  visualChanges: sceneSchema.shape.visualChanges,
}).strict() }).strict();
export type SummaryVisualProgress = (event: {
  type: string;
  summaryId?: string;
  operation?: SummaryJobOperation;
  phase?: string;
  detail?: string;
  scene?: string;
  index?: number;
  total?: number;
  completed?: number;
  imagesToGenerate?: number;
  reusable?: number;
  derivativesToBuild?: number;
}) => void;

/** Source adapter only. Image generation, prompts, alignment quality, captions,
 * TTS/mastering and video rendering all use the chapter production engines. */
export class SummaryVisualService {
  constructor(
    private readonly root: string,
    private readonly media: SummaryMediaService,
    private readonly images: ImageProviderRouter | ImageProvider,
    private readonly renderer: VideoProcessor,
    private readonly alignmentConfig: AlignmentConfig,
    private readonly aligner?: AlignmentEngine,
    private readonly upscaler?: ImageUpscaler,
    private readonly artworkQa?: (model: StageModelConfig) => LLMProvider,
  ) {}
  paths(slug: string, id: string) {
    const paths = summaryMediaPaths(this.root, slug, id);
    return {
      ...paths,
      video: join(paths.directory, "video.mp4"),
      subtitles: join(paths.directory, "subtitles.srt"),
      image: (scene: string) => {
        if (!/^scene-\d{3}$/.test(scene)) throw new Error("Invalid scene ID");
        return join(paths.directory, "artwork", `${scene}.png`);
      },
      sceneVersionImage: (scene: string, versionNumber: number) => {
        if (!/^scene-\d{3}$/.test(scene)) throw new Error("Invalid scene ID");
        return join(paths.directory, "artwork", `${scene}-v${versionNumber}.png`);
      },
      sceneVersionProductionImage: (scene: string, versionNumber: number) => {
        if (!/^scene-\d{3}$/.test(scene)) throw new Error("Invalid scene ID");
        return join(paths.directory, "artwork", `${scene}-v${versionNumber}-production.png`);
      },
    };
  }
  private save(slug: string, summary: StorySummary) { summary.updatedAt = new Date().toISOString(); return atomicWriteJson(summaryPath(this.root, slug, summary.id), summarySchema.parse(summary)).then(async () => { await invalidateSummaryReads(this.root, slug); return summary; }); }
  private async context(slug: string) {
    const story = await loadStory(storyPaths(this.root, slug, 1).storyConfig);
    const [bible, visualProfiles, artDirection] = await Promise.all([
      loadStoryBibleWithCanonicalOverlay(this.root, slug), loadVisualProfiles(this.root, slug), loadStoryArtDirection(this.root, slug),
    ]);
    const provider = "forName" in this.images ? this.images.forName(story.artwork.provider) : this.images;
    if (provider.name !== story.artwork.provider) throw new Error("Configured artwork provider does not match the available provider");
    return { story, bible, visualProfiles, artDirection, provider };
  }
  /** Keep Produce's early Visual Profile gate aligned with the exact fast path
   * used by scenes(). A plan qualifies only when scenes() itself will skip the
   * scene planner and retain that plan (retiming it locally if needed). */
  private willReuseScenePlan(summary: StorySummary, story: Awaited<ReturnType<typeof loadStory>>, options: z.infer<typeof summaryScenesInputSchema>) {
    const { force, ...pacing } = options;
    return Boolean(summary.scenePlan && summary.narration?.text?.trim() &&
      (summary.scenePlan.manuallyEdited || summary.scenePlan.planner.promptVersion === SCENE_PLANNER_PROMPT_VERSION) &&
      summary.scenes?.sourceFingerprint === fingerprint(summary.narration.text) &&
      summary.scenes.configurationFingerprint === fingerprint({ config: story.pipeline.scenePlanner, settings: story.scenes }) &&
      summary.scenes.outputFingerprint === productionSceneFingerprint(summary.scenePlan) &&
      !force && fingerprint(summary.scenePacing ?? pacing) === fingerprint(pacing));
  }
  private async loadSceneContinuityOverlay(slug: string, id: string) {
    const raw = await readJsonIfExists<unknown>(join(this.paths(slug, id).directory, "visual-continuity-manual.json"));
    return raw ? visualContinuityOverlaySchema.parse(raw) : visualContinuityOverlaySchema.parse({ version: 1, entries: [] });
  }
  async updateSceneContinuity(slug: string, id: string, sceneId: string, raw: unknown) {
    const input = visualContinuityOverrideEntrySchema.omit({ revision: true, updatedAt: true }).parse({ ...(typeof raw === "object" && raw !== null ? raw : {}), sceneId });
    const summary = await this.get(slug, id);
    const scene = summary.scenePlan?.scenes.find((item) => item.id === sceneId);
    if (!scene) throw new SummaryArtifactNotFoundError("Scene was not found");
    const overlay = await this.loadSceneContinuityOverlay(slug, id);
    const previous = overlay.entries.find((entry) => entry.sceneId === sceneId);
    const entry = visualContinuityOverrideEntrySchema.parse({ ...input, sceneContentFingerprint: sceneContentFingerprint(scene), revision: (previous?.revision ?? 0) + 1, updatedAt: new Date().toISOString() });
    const next = visualContinuityOverlaySchema.parse({ version: 1, entries: [...overlay.entries.filter((item) => item.sceneId !== sceneId), entry] });
    await atomicWriteJson(join(this.paths(slug, id).directory, "visual-continuity-manual.json"), next);
    if (summary.artwork) summary.artwork.status = "stale";
    if (summary.video) summary.video.status = "stale";
    await this.save(slug, summary);
    return this.sceneContinuityDetail(slug, id);
  }
  async resetSceneContinuity(slug: string, id: string, sceneId: string) {
    const summary = await this.get(slug, id);
    if (!summary.scenePlan?.scenes.some((item) => item.id === sceneId)) throw new SummaryArtifactNotFoundError("Scene was not found");
    const overlay = await this.loadSceneContinuityOverlay(slug, id);
    const next = visualContinuityOverlaySchema.parse({ version: 1, entries: overlay.entries.filter((item) => item.sceneId !== sceneId) });
    await atomicWriteJson(join(this.paths(slug, id).directory, "visual-continuity-manual.json"), next);
    if (summary.artwork) summary.artwork.status = "stale";
    if (summary.video) summary.video.status = "stale";
    await this.save(slug, summary);
    return this.sceneContinuityDetail(slug, id);
  }
  async sceneContinuityDetail(slug: string, id: string, draft?: Scene) {
    const summary = await this.get(slug, id);
    const stored = summary.scenePlan?.scenes ?? [];
    const scenes = draft ? [...stored.filter(scene => scene.id !== draft.id), draft].sort((a, b) => a.startSeconds - b.startSeconds) : stored;
    const resolved = await this.sceneContinuity(slug, id, scenes);
    return scenes.map((scene) => ({ sceneId: scene.id, continuity: resolved.get(scene.id)?.resolved }));
  }
  private async sceneContinuity(slug: string, id: string, scenes: readonly Scene[], context?: Pick<Awaited<ReturnType<SummaryVisualService["context"]>>, "bible" | "visualProfiles">) {
    const paths = this.paths(slug, id);
    const continuityScenes = await Promise.all(scenes.filter((scene) => !scene.disabled).map(async (scene) => {
      const approvedId = scene.artwork.approvedVersionId;
      const approved = scene.artwork.versions?.find((version) => version.id === approvedId && version.review === "approved");
      if (!approved) return { id: scene.id, sequence: scene.sequence, appearanceChapter: scene.overrides?.appearanceChapter, location: scene.location, visualChanges: scene.visualChanges, contentFingerprint: sceneContentFingerprint(scene) };
      const imagePath = paths.sceneVersionImage(scene.id, approved.versionNumber);
      const actual = await validPngFingerprint(imagePath).catch(() => undefined);
      if (!actual || actual !== approved.imageFingerprint) return { id: scene.id, sequence: scene.sequence, appearanceChapter: scene.overrides?.appearanceChapter, location: scene.location, visualChanges: scene.visualChanges, contentFingerprint: sceneContentFingerprint(scene),
        // Preserve the attempted identity for diagnostic provenance. imageInput
        // will verify it again before sending and will fingerprint text-only if
        // the file is missing, damaged, or unreadable.
        approvedArtwork: { versionId: approved.id, versionNumber: approved.versionNumber, imageFingerprint: approved.imageFingerprint } };
      return { id: scene.id, sequence: scene.sequence, appearanceChapter: scene.overrides?.appearanceChapter, location: scene.location, visualChanges: scene.visualChanges, contentFingerprint: sceneContentFingerprint(scene),
        approvedArtwork: { versionId: approved.id, versionNumber: approved.versionNumber, imageFingerprint: actual } };
    }));
    const [manualOverrides, bible, profiles] = await Promise.all([
      this.loadSceneContinuityOverlay(slug, id), context?.bible ?? loadStoryBibleWithCanonicalOverlay(this.root, slug), context?.visualProfiles ?? loadVisualProfiles(this.root, slug),
    ]);
    const entities = continuityCanonicalEntities(bible.canonicalEntities, profiles);
    let presentChapter = 0;
    let latestFlashbackChapter = 0;
    for (const scene of continuityScenes) {
      if (!scene.appearanceChapter) continue;
      if (scene.visualChanges?.transition === "flashback" || scene.appearanceChapter < presentChapter) {
        latestFlashbackChapter = Math.max(latestFlashbackChapter, scene.appearanceChapter);
      } else {
        presentChapter = scene.appearanceChapter;
      }
    }
    const history = latestFlashbackChapter ? await loadVisualContinuityHistory(this.root, slug, latestFlashbackChapter, entities) : undefined;
    const resolved = resolveVisualContinuity({ scenes: continuityScenes, manualOverrides, entities, history });
    return new Map(resolved.perScene.map((entry) => [entry.sceneId, { text: renderSceneContinuity(entry), decision: entry.referenceDecision, resolved: entry }]));
  }
  private async imageInput(slug: string, id: string, scene: Scene, visualContinuity?: string, continuityDecision?: VisualContinuityReferenceDecision, summaryDirection?: StorySummary["artDirectionOverride"], chapter?: number, loadedContext?: Awaited<ReturnType<SummaryVisualService["context"]>>, allowUnprofiledEntityIds?: readonly string[], frameState?: import("../visual-canon/continuity-state.js").VisualContinuityState, dryRun = false) {
    const context = loadedContext ?? await this.context(slug);
    const effectiveDirection = resolveSummarySceneArtDirection(context.artDirection, summaryDirection, scene);
    const effectiveScene = effectiveDirection.source === "disabled" ? { ...scene, direction: { ...sceneDirectionSchema.parse(scene.direction ?? {}), useStoryArtDirection: false } } : scene;
    const artDirection = effectiveDirection.preset;
    const reveals = await loadIdentityReveals(this.root, slug);
    const summary = reveals.length ? summarySchema.parse(await readJsonIfExists(summaryPath(this.root, slug, id))) : undefined;
    const verifyFrame = summary ? await summaryRevealFrame(this.root, slug, summary, reveals) : undefined;
    const hidden = verifyFrame?.(effectiveScene) ?? [];
    const bible = scopeIdentityBible(context.bible, hidden);
    const roleAssignments = await loadRoleAssignments(this.root, slug);
    const roles = bindSceneRoles(scene, bible.canonicalEntities, roleAssignments, undefined, id);
    requireVerifiedSceneRoles(scene, roles.unresolved, undefined, roles.requests);
    if (hidden.length) {
      visualContinuity = undefined;
      continuityDecision = undefined;
      frameState = undefined;
    } else if (roles.castFingerprint) {
      visualContinuity = undefined;
      continuityDecision = undefined;
      frameState = scopeRoleFrameState(frameState, roles.scene, bible.canonicalEntities);
      visualContinuity = frameState ? renderContinuityForPlanner(frameState) : undefined;
    }
    const visualProfiles = hidden.length
      ? Object.fromEntries(Object.entries(context.visualProfiles).filter(([id, profile]) => !showsHiddenIdentity({ id, profile }, hidden)))
      : context.visualProfiles;
    const resolved = resolveVisualCanonPrompt({ scene: { ...roles.scene, direction: effectiveScene.direction }, story: context.story, bible, artDirection, visualProfiles, visualContinuity, frameState, chapter, allowUnprofiledEntityIds, onCreatureFormIssue: dryRun ? () => {} : undefined });
    const verifyCastPrompt = (prompt: string) => verifyRoleArtworkPrompt(roles, bible.canonicalEntities, prompt);
    verifyCastPrompt(resolved.prompt);
    verifyFrame?.({ ...effectiveScene, visualPrompt: resolved.prompt });
    const castFingerprint = roles.castFingerprint;
    if (resolved.hasOffscreenCast && continuityDecision?.used) {
      continuityDecision = { ...continuityDecision, used: false, reason: OFFSCREEN_CONTINUITY_REASON };
    }
    const references = await loadApprovedVisualProfileReferences(this.root, context.story, resolved, { includeStyle: true, maxImages: continuityDecision?.used && resolved.resolvedEntities.filter(e => e.references?.some(r => r.approved)).length < MAX_REFERENCE_IMAGES ? MAX_REFERENCE_IMAGES - 1 : MAX_REFERENCE_IMAGES });
    const continuityReference = { kind: continuityDecision?.kind ?? "none", used: false, reason: continuityDecision?.reason } as { kind: string; used: boolean; reason?: string; sourceSceneId?: string; versionId?: string; versionNumber?: number; imageFingerprint?: string };
    if (continuityDecision?.used && continuityDecision.sourceSceneId && continuityDecision.versionNumber) {
      references.available += 1;
      continuityReference.sourceSceneId = continuityDecision.sourceSceneId;
      continuityReference.versionId = continuityDecision.versionId;
      continuityReference.versionNumber = continuityDecision.versionNumber;
      continuityReference.imageFingerprint = continuityDecision.imageFingerprint;
      if (!providerSupportsReferenceImages(context.story.artwork.provider, context.story.artwork.model)) {
        if (references.mode === "none") references.mode = "text-only";
        continuityReference.reason = "provider cannot consume reference images; textual continuity retained";
      } else if (references.images.length >= MAX_REFERENCE_IMAGES) {
        if (references.mode === "none") references.mode = "text-only";
        continuityReference.reason = "reference image count budget is full; textual continuity retained";
      } else {
        const sourcePath = this.paths(slug, id).sceneVersionImage(continuityDecision.sourceSceneId, continuityDecision.versionNumber);
        let actual: string | undefined;
        let data: Buffer | undefined;
        try {
          actual = await validPngFingerprint(sourcePath);
          if (actual === continuityDecision.imageFingerprint) data = await readFile(sourcePath);
        } catch {
          // Reference loading is best-effort. The textual continuity prompt is
          // still valid if the immutable image cannot be read at generation time.
          actual = undefined;
          data = undefined;
        }
        const totalBytes = references.images.reduce((sum, image) => sum + image.data.length, 0);
        if (data?.length && data.length <= MAX_REFERENCE_IMAGE_BYTES && totalBytes + data.length <= MAX_REFERENCE_TOTAL_BYTES) {
          references.images.push({ data, mimeType: "image/png", role: "previous-scene", sourceKind: "continuity" });
          references.mode = "images";
          continuityReference.used = true;
        } else { if (references.mode === "none") references.mode = "text-only"; continuityReference.reason = "approved previous-scene image unavailable or outside reference budget; textual continuity retained"; }
      }
    }
    const composePrompt = (images: typeof references.images) => composeReferencedScenePrompt(resolved, images);
    const prompt = composePrompt(references.images);
    verifyCastPrompt(prompt);
    verifyFrame?.({ ...effectiveScene, visualPrompt: prompt });
    const { provider: pName, model, quality, aspectRatio, size, outputFormat } = context.story.artwork;
    // Provenance keeps the attempted source and diagnostic reason. Fingerprints
    // include only the image actually sent; a text-only fallback has a stable
    // representation independent of unused source version/hash/error wording.
    const effectiveContinuityReference = continuityReference.used ? {
      kind: continuityReference.kind,
      used: true,
      sourceSceneId: continuityReference.sourceSceneId,
      versionId: continuityReference.versionId,
      versionNumber: continuityReference.versionNumber,
      imageFingerprint: continuityReference.imageFingerprint,
    } : { kind: continuityReference.kind, used: false, mode: "text-only" as const };
    return {
      ...context,
      prompt,
      composePrompt,
      resolved,
      reviewIdentities: artworkReviewIdentities(scene, bible, resolved, hidden),
      references,
      continuityReference,
      artDirectionProvenance: { source: effectiveDirection.source, presetId: effectiveDirection.source === "disabled" ? undefined : artDirection.id, presetName: effectiveDirection.source === "disabled" ? undefined : artDirection.name, missingPresetId: effectiveDirection.missingPresetId, fingerprint: resolved.artDirectionFingerprint },
      entityIds: resolved.resolvedEntities.map((entity) => entity.entityId),
      grounding: resolved.resolvedEntities.map((entity) => ({
        entityId: entity.entityId,
        name: entity.name,
        source: entity.hasApprovedProfile ? "approved Visual Profile" : context.bible.canonicalEntities.find((item) => item.id === entity.entityId)?.visualProfilePolicy?.mode === "skip" ? "Story Bible fallback (skip policy)" : "Story Bible fallback",
        reference: references.loadedEntityIds.includes(entity.entityId),
        primaryReference: references.loadedEntityIds.includes(entity.entityId) && (entity.references ?? []).some((reference) => reference.approved && reference.role === "primary_reference" && references.loadedReferenceIds.includes(reference.id)),
        profileRevision: entity.profileRevision,
        appearanceEra: entity.appearanceEra,
      })),
      castFingerprint,
      verifyCastPrompt,
      inputFingerprint: fingerprint({
        version: "summary-visual-canon-v4-reference-style-priority",
        prompt,
        references: references.loadedReferenceIds.map((id, index) => ({ id, fingerprint: references.referenceFingerprints[index] })),
        continuityReference: effectiveContinuityReference,
        artDirection: resolved.artDirectionFingerprint,
        entityVisual: resolved.entityVisualFingerprints,
        sceneDirection: resolved.sceneDirectionFingerprint,
        resolvedPrompt: resolved.resolvedPromptFingerprint,
        settings: { provider: pName, model, quality, aspectRatio, size, outputFormat },
        providerVersion: context.provider.version,
      }),
    };
  }
  async artworkWithReview(slug: string, id: string, raw: unknown, progress?: SummaryVisualProgress, stopped?: () => boolean) {
    const options = summaryVisualInputSchema.parse(raw);
    const generated = new Set<string>();
    const result = await withUsageScope({ story: slug, stage: "artwork" }, () => this.artwork(slug, id, options, event => {
      if (event.type === "summary.artwork.completed" && event.scene) generated.add(event.scene);
      progress?.(event);
    }, stopped, undefined, Boolean(this.artworkQa && !options.repair)));
    if (options.dryRun || options.repair || !this.artworkQa) return { ...result, artworkReview: undefined, warnings: undefined, blocking: undefined };
    const review = await this.reviewGeneratedArtwork(slug, id, options, generated, progress, stopped);
    return { ...await this.get(slug, id), ...review };
  }

  private async reviewGeneratedArtwork(slug: string, id: string, options: z.infer<typeof summaryVisualInputSchema>,
    generated: Set<string>, progress?: SummaryVisualProgress, stopped?: () => boolean) {
    const context = await this.context(slug);
    const paths = this.paths(slug, id);
    const candidates = new Map<string, StyleReference>();
    const artworkReview: Array<{ sceneId: string; outcome: string; score?: number; versionId?: string; blocking?: boolean; error?: string }> = [];
    let summary = await this.media.get(slug, id);
    const frameContinuity = await this.sceneContinuity(slug, id, summary.scenePlan?.scenes ?? [], context);
    for (const scene of summary.scenePlan?.scenes ?? []) {
      if (stopped?.()) break;
      if (scene.disabled || (options.scenes && !options.scenes.includes(scene.id))) continue;
      const version = generated.has(scene.id) ? scene.artwork.versions.at(-1) : pendingArtworkReview(scene);
      if (!version) continue;
      const sceneId = scene.id;
      const protectedArtwork = artworkIsProtected(scene);
      const flag = async () => { if (!protectedArtwork) await this.reviewArtwork(slug, id, sceneId, "needs-regeneration"); };
      try {
        const review = await runArtworkReview({
          sceneId, versionId: version.id, passingScore: AUTOMATIC_ARTWORK_SCORE, maxRepairs: AUTOMATIC_ARTWORK_REPAIRS,
          automatic: true, model: context.story.pipeline.qa, qa: () => this.artworkQa!(context.story.pipeline.qa),
          image: () => context.provider, scope: { story: slug }, stopped,
          update: event => progress?.({ type: "summary.progress", summaryId: id, operation: "artwork",
            phase: String(event.stage), detail: String(event.label), scene: sceneId }),
          load: async versionId => {
            const scenes = summary.scenePlan?.scenes ?? [];
            const current = scenes.find(item => item.id === sceneId)!;
            const selected = current.artwork.versions.find(item => item.id === versionId);
            if (!selected) throw new Error("The artwork version could not be found.");
            const state = frameContinuity.get(sceneId);
            const input = await this.imageInput(slug, id, current, state?.text, undefined, summary.artDirectionOverride,
              Math.min(...summary.chapters), context, options.allowUnprofiledEntityIds, state?.resolved?.endState);
            return buildArtworkReviewInput({
              root: this.root, story: context.story, scene: current, version: selected,
              imagePath: paths.sceneVersionImage(sceneId, selected.versionNumber),
              productionPath: paths.sceneVersionProductionImage(sceneId, selected.versionNumber),
              preview: { ...input.resolved, ...input.reviewIdentities },
            });
          },
          approve: async versionId => {
            const updated = await this.reviewArtworkVersion(slug, id, sceneId, versionId);
            const approved = updated.scenePlan?.scenes.find(item => item.id === sceneId)?.artwork.versions.find(item => item.id === versionId);
            const direction = resolveSummarySceneArtDirection(context.artDirection, summary.artDirectionOverride, scene);
            const preset = direction.preset;
            if ((generated.has(sceneId) || version.automaticReviewPending) && direction.source !== "disabled" && scene.direction?.useStoryArtDirection !== false &&
                preset.autoStyleReference && !preset.styleReference && !candidates.has(preset.id) && approved) {
              const reference = { summaryId: id, sceneId, versionNumber: approved.versionNumber };
              if (await loadApprovedStyleReference(this.root, slug, reference)) candidates.set(preset.id, reference);
            }
          },
          repair: async (repair, provider) => {
            const service = new SummaryVisualService(this.root, this.media, provider, this.renderer, this.alignmentConfig, this.aligner, this.upscaler);
            await withUsageScope({ story: slug, stage: "artwork" }, () => service.artwork(slug, id, {
              scenes: [sceneId], repair, force: true, allowUnprofiledEntityIds: options.allowUnprofiledEntityIds,
            }, undefined, stopped, undefined, true));
            summary = await this.media.get(slug, id);
            const next = summary.scenePlan?.scenes.find(item => item.id === sceneId)?.artwork.versions.at(-1);
            if (!next || next.id === repair.sourceVersionId) throw new Error("The repair finished without saving a new artwork version.");
            return next;
          },
        });
        if (review.outcome === "review_required" || review.outcome === "limit_reached") {
          const saved = await this.readArtworkRecord(slug, id);
          const version = saved.scenePlan?.scenes.find(item => item.id === sceneId)?.artwork.versions.find(item => item.id === review.versionId);
          if (version) {
            version.automaticReviewPending = undefined;
            version.review = "needs-regeneration";
            await this.save(slug, saved);
          }
          await flag();
        }
        artworkReview.push({ sceneId, outcome: review.outcome, blocking: review.outcome !== "passed" && !protectedArtwork,
          score: review.attempts.at(-1)?.score, versionId: review.versionId });
      } catch (error) {
        if (stopped?.()) break;
        await flag();
        artworkReview.push({ sceneId, outcome: "review_failed", blocking: !protectedArtwork, versionId: version.id,
          error: error instanceof Error ? error.message : String(error) });
      }
      summary = await this.media.get(slug, id);
    }
    await seedStyleReferences(this.root, slug, candidates);
    const warnings = artworkReview.filter(item => item.outcome !== "passed").map(item =>
      `${item.sceneId} · ${item.error ?? `Artwork needs review${item.score === undefined ? "" : ` (${item.score}/100)`}`}`);
    return { artworkReview, warnings, blocking: artworkReview.some(item => item.blocking) };
  }
  private videoFingerprint(summary: StorySummary, settings: unknown, motionAssets?: Array<readonly [string, { fingerprint: string; id: string; durationSeconds: number } | undefined]>, renderScenes = summary.scenePlan?.scenes) { return fingerprint({ selectedMotion: motionAssets?.filter(([,asset]) => asset).map(([id, asset]) => ({ scene: id, fingerprint: asset!.fingerprint, id: asset!.id, durationSeconds: asset!.durationSeconds })), version: "summary-video-v2", audio: summary.audio?.outputFingerprint, scenes: renderScenes?.filter((scene) => !scene.disabled).map((scene) => ({ id: scene.id, start: scene.startSeconds, end: scene.endSeconds, image: scene.artwork.imageFingerprint, review: scene.artwork.review, videoTreatment: scene.videoTreatment, motionContext: sceneMotionContext(scene) })), settings, alignment: (settings as { subtitleMode?: string }).subtitleMode === "none" ? undefined : summary.alignment?.inputFingerprint, renderer: this.renderer.version }); }
  private async sceneArtworkFreshness(slug: string, summary: StorySummary) {
    const paths = this.paths(slug, summary.id);
    const context = await this.context(slug);
    const continuity = await this.sceneContinuity(slug, summary.id, summary.scenePlan?.scenes ?? [], context);
    return new Map(await Promise.all((summary.scenePlan?.scenes ?? []).map(async (scene) => {
      const visual = continuity.get(scene.id);
      const input = await this.imageInput(slug, summary.id, scene, visual?.text, visual?.decision, summary.artDirectionOverride, Math.min(...summary.chapters), context, undefined, visual?.resolved?.endState).catch(error => {
        if (error instanceof IdentityRevealError || error instanceof RoleCastError) return undefined;
        throw error;
      });
      const actual = await validPngFingerprint(paths.image(scene.id));
      const hasImage = Boolean(actual && scene.artwork.imageFingerprint === actual);
      const current = Boolean(input) && input?.castFingerprint === backingArtworkVersion(scene)?.provenance?.castFingerprint && hasImage && scene.artwork.status === "complete" && scene.artwork.fingerprint === input?.inputFingerprint && !["rejected", "needs-regeneration"].includes(scene.artwork.review);
      return [scene.id, { input, actual, hasImage, current }] as const;
    })));
  }
  /** Reconcile visual freshness from the exact same generation inputs used by
   * artwork production. This is metadata-only: it never calls a provider. */
  async reconcileSummaryVisualFreshness(slug: string, summary: StorySummary, persist = false) {
    const before = { artwork: summary.artwork?.status, video: summary.video?.status };
    const paths = this.paths(slug, summary.id);
    const freshness = await this.sceneArtworkFreshness(slug, summary);
    const intact = (summary.scenePlan?.scenes.filter((scene) => !scene.disabled) ?? []).every((scene) => freshness.get(scene.id)?.current);
    if ((summary.artwork?.status === "current" || summary.artwork?.status === "stale") && summary.scenePlan) summary.artwork.status = intact ? "current" : "stale";
    const { story } = await this.context(slug);
    const settings = { ...resolveVideoSettings(story.video), ...(summary.video?.subtitleMode ? { subtitleMode: summary.video.subtitleMode } : {}), introDurationSeconds: 0 };
    if (summary.video?.status === "current" || summary.video?.status === "stale") {
      let motionAssets: Array<readonly [string, Awaited<ReturnType<typeof selectedMotionAsset>>]> | undefined;
      let motionIntact = true;
      let renderScenes: Scene[] | undefined;
      let castArtworkFingerprint: string | undefined;
      try {
        const scenes = (summary.scenePlan?.scenes ?? []).filter(scene => !scene.disabled);
        castArtworkFingerprint = await summaryVideoCastArtworkFingerprint(this.root, slug, summary);
        motionAssets = await Promise.all(scenes.map(async scene => [scene.id, await selectedMotionAsset(this.root, slug, { summaryId: summary.id, sceneId: scene.id }, scene)] as const));
        const verifyFrame = await summaryRevealFrame(this.root, slug, summary, await loadIdentityReveals(this.root, slug));
        renderScenes = cutAtIdentityReveals(scenes, scenes.map(scene => verifyFrame({ ...scene, visualPrompt: backingArtworkVersion(scene)?.prompt ?? scene.artwork.prompt ?? scene.visualPrompt })));
      }
      catch { motionIntact = false; }
      const videoCurrent = motionIntact && summary.video.castArtworkFingerprint === castArtworkFingerprint && summary.audio?.status === "current" && summary.scenes?.status === "current" && intact &&
        summary.video.inputFingerprint === this.videoFingerprint(summary, settings, motionAssets, renderScenes) && summary.video.outputFingerprint === await fileFingerprint(paths.video);
      summary.video.status = videoCurrent ? "current" : "stale";
    }
    if (persist && (before.artwork !== summary.artwork?.status || before.video !== summary.video?.status)) await this.save(slug, summary);
    return summary;
  }
  async get(slug: string, id: string) {
    const summary = await this.media.get(slug, id);
    await this.retimePlanToRetainedAudio(slug, summary);
    return this.reconcileSummaryVisualFreshness(slug, summary);
  }
  private async retimePlanToRetainedAudio(slug: string, summary: StorySummary) {
    const plan = summary.scenePlan;
    const audio = summary.audio;
    if (!plan || !audio?.outputFingerprint || !audio.durationSeconds) return;
    const durationChanged = Math.abs(plan.durationSeconds - audio.durationSeconds) > .02;
    const alignedWords = !plan.manuallyEdited && summary.alignment?.mode === "aligned" &&
      summary.alignment.audioFingerprint === audio.outputFingerprint &&
      summary.alignment.narrationFingerprint === summary.narration?.outputFingerprint &&
      summary.narration?.text && summary.scenes?.sourceFingerprint === fingerprint(summary.narration.text)
      ? summary.alignment.words : undefined;
    if ((!durationChanged && (!alignedWords || plan.timingMethod === "aligned")) ||
        await fileFingerprint(this.paths(slug, summary.id).audio) !== audio.outputFingerprint) return;
    const result = plan.manuallyEdited
      ? { scenes: retimeScenesToDuration(plan.scenes.filter(scene => !scene.disabled), audio.durationSeconds), timingMethod: "estimated" as const }
      : timeNarrationScenes(plan.scenes, audio.durationSeconds, alignedWords);
    if (!durationChanged && result.timingMethod !== "aligned") return;
    const byId = new Map(result.scenes.map((scene) => [scene.id, scene]));
    plan.scenes = plan.scenes.map(scene => byId.get(scene.id) ?? scene);
    plan.durationSeconds = audio.durationSeconds;
    plan.timingMethod = result.timingMethod;
    if (summary.scenes) summary.scenes.outputFingerprint = productionSceneFingerprint(summary.scenePlan);
    if (summary.video) summary.video.status = "stale";
    await this.save(slug, summary);
  }
  async align(slug: string, id: string, progress?: SummaryVisualProgress) {
    const summary = await this.media.get(slug, id); const paths = this.paths(slug, id);
    if (!summary.audio?.outputFingerprint || !summary.audio.durationSeconds || !summary.narration?.text ||
      await fileFingerprint(paths.audio) !== summary.audio.outputFingerprint) throw new Error("Intact mastered summary audio is required for alignment");
    const { story } = await this.context(slug);
    const inputFingerprint = fingerprint({ version: "summary-alignment-v1", audio: summary.audio.outputFingerprint, narration: summary.narration.outputFingerprint, config: this.alignmentConfig, engine: this.aligner?.version });
    if (summary.alignment?.inputFingerprint === inputFingerprint) return summary;
    progress?.({ type: "summary.alignment.started" }); const narration = summary.narration.text;
    let quality = reconcileAndValidateAlignment(narration, [], summary.audio.durationSeconds, this.alignmentConfig); let warning = "Alignment engine is disabled or unavailable";
    if (this.aligner) try { const observations = await this.aligner.align({ audioPath: paths.audio, narration, language: story.outputLanguage, model: this.alignmentConfig.model, device: this.alignmentConfig.device }); quality = reconcileAndValidateAlignment(narration, observations, summary.audio.durationSeconds, this.alignmentConfig); warning = quality.warnings.join("; "); } catch (error) { warning = error instanceof Error ? error.message : String(error); }
    summary.alignment = { version: 1, sourceType: "summary", sourceId: id, mode: quality.usable ? "aligned" : "estimated", engine: this.aligner?.name ?? "deterministic", engineVersion: this.aligner?.version ?? "estimated-v1", model: this.alignmentConfig.model, createdAt: new Date().toISOString(), audioFingerprint: summary.audio.outputFingerprint!, narrationFingerprint: summary.narration.outputFingerprint!, inputFingerprint, metrics: quality.metrics, words: quality.usable ? quality.words : [], warning: quality.usable ? undefined : warning };
    return this.save(slug, summary);
  }
  async scenes(slug: string, id: string, raw: unknown = {}, progress?: SummaryVisualProgress) {
    const { timingOnly, ...options } = summaryTimingInputSchema.parse(raw); const before = await this.media.get(slug, id);
    // Retiming is local: do not call the scene model merely because audio duration changed.
    const { story } = await this.context(slug);
    const sameSavedPlan = Boolean(before.scenePlan && before.narration?.text?.trim() &&
      before.scenes?.sourceFingerprint === fingerprint(before.narration.text) &&
      before.scenes.outputFingerprint === productionSceneFingerprint(before.scenePlan));
    const onlyTiming = timingOnly ? sameSavedPlan : this.willReuseScenePlan(before, story, options);
    if (timingOnly && !onlyTiming) throw new Error("The saved scene plan no longer matches the narration; regenerate scenes before updating timing");
    // A reviewed manual timeline is authoritative while its narration and audio remain current.
    const audioDuration = before.audio?.outputFingerprint && (before.audio.durationSeconds ?? 0) > 0 &&
      await fileFingerprint(this.paths(slug, id).audio) === before.audio.outputFingerprint ? before.audio.durationSeconds : undefined;
    if (onlyTiming && before.scenes?.status === "current" && before.scenePlan?.manuallyEdited && audioDuration && before.scenePlan.durationSeconds === audioDuration) return before;
    let summary = onlyTiming ? before : await this.media.scenes(slug, id, options);
    if (before.scenePlan && summary.scenePlan && !onlyTiming) {
      const [oldContinuity, nextContinuity] = await Promise.all([this.sceneContinuity(slug, id, before.scenePlan.scenes), this.sceneContinuity(slug, id, summary.scenePlan.scenes)]);
      for (const scene of summary.scenePlan.scenes) { const previous = before.scenePlan.scenes.find((item) => item.id === scene.id); if (previous) { scene.videoTreatment = previous.videoTreatment; const oldVisual = oldContinuity.get(previous.id), nextVisual = nextContinuity.get(scene.id); const oldInput = await this.imageInput(slug, id, previous, oldVisual?.text, oldVisual?.decision, before.artDirectionOverride, Math.min(...before.chapters), undefined, undefined, oldVisual?.resolved?.endState); const nextInput = await this.imageInput(slug, id, scene, nextVisual?.text, nextVisual?.decision, summary.artDirectionOverride, Math.min(...summary.chapters), undefined, undefined, nextVisual?.resolved?.endState); if (oldInput.inputFingerprint === nextInput.inputFingerprint) scene.artwork = previous.artwork; } }
    }
    if (audioDuration) summary = await this.alignWithPlan(slug, summary, progress);
    if (!summary.scenePlan || !summary.narration?.text) throw new Error("Summary scene plan is missing");
    summary.scenePlan.scenes = bindNarrationSpans(summary.scenePlan.scenes, summary.narration.text);
    const timed = timeNarrationScenes(summary.scenePlan.scenes, audioDuration ?? summary.scenePlan.durationSeconds, summary.alignment?.mode === "aligned" && summary.alignment.audioFingerprint === summary.audio?.outputFingerprint && summary.alignment.narrationFingerprint === summary.narration?.outputFingerprint ? summary.alignment.words : undefined);
    const byId = new Map(timed.scenes.map((scene) => [scene.id, scene])); summary.scenePlan.scenes = summary.scenePlan.scenes.map((scene) => byId.get(scene.id) ?? scene);
    summary.scenePlan.durationSeconds = timed.scenes.at(-1)!.endSeconds; summary.scenePlan.timingMethod = timed.timingMethod;
    summary.scenes = { ...summary.scenes!, status: "current", outputFingerprint: productionSceneFingerprint(summary.scenePlan) };
    if (summary.video && productionSceneFingerprint(before.scenePlan) !== productionSceneFingerprint(summary.scenePlan)) summary.video.status = "stale";
    return this.save(slug, summary);
  }
  private async alignWithPlan(slug: string, summary: StorySummary, progress?: SummaryVisualProgress) { await this.save(slug, summary); return this.align(slug, summary.id, progress); }
  async editScenes(slug: string, id: string, raw: unknown) {
    const input = summarySceneEditSchema.parse(raw); const summary = await this.media.get(slug, id); if (!summary.scenePlan || !summary.narration?.text) throw new Error("Generate scenes before editing them");
    if ("scenes" in input && input.scenes.length === summary.scenePlan.scenes.length && input.scenes.some((scene, index) => fingerprint(scene.videoTreatment ?? null) !== fingerprint(summary.scenePlan!.scenes[index]!.videoTreatment ?? null)) && input.scenes.every((scene, index) => {
      const previous = summary.scenePlan!.scenes[index];
      if (!previous || scene.id !== previous.id) return false;
      const { videoTreatment: _newTreatment, ...newContent } = scene;
      const { videoTreatment: _oldTreatment, ...oldContent } = previous;
      return fingerprint(newContent) === fingerprint(oldContent);
    })) {
      summary.scenePlan.scenes = input.scenes;
      if (summary.video) summary.video.status = "stale";
      return this.save(slug, summary);
    }
    // Editorial policy (not availability): accepting or hand-editing a scene timeline marks it
    // authoritative against reviewed, current narration, so it deliberately requires current narration
    // even though scene *generation* only requires usable narration text.
    if (summary.narration.status !== "current") throw new Error("Review narration before accepting or editing scenes");
    let keepTiming = false;
    let preserveAlignedTiming = false;
    if ("scenes" in input) {
      keepTiming = input.scenes.length === summary.scenePlan.scenes.length && input.scenes.every((scene, index) => scene.id === summary.scenePlan!.scenes[index]!.id && Boolean(scene.disabled) === Boolean(summary.scenePlan!.scenes[index]!.disabled));
      preserveAlignedTiming = keepTiming && input.scenes.every((scene, index) => scene.startSeconds === summary.scenePlan!.scenes[index]!.startSeconds && scene.endSeconds === summary.scenePlan!.scenes[index]!.endSeconds);
      const prior = new Map(summary.scenePlan.scenes.map((scene) => [scene.id, scene])); const ids = new Set<string>();
      for (const scene of input.scenes) {
        if (ids.has(scene.id) || (!prior.has(scene.id) && !(scene.disabled && !scene.summary && !scene.visualPrompt))) throw new Error("New scenes must be empty and disabled; scene IDs must be unique");
        ids.add(scene.id); scene.artwork = prior.get(scene.id)?.artwork ?? scene.artwork;
      }
      if (input.scenes.every((scene) => scene.disabled)) throw new Error("Keep at least one scene enabled");
      if (input.scenes.some((scene) => !scene.disabled && (!scene.summary || !scene.visualPrompt))) throw new Error("Fill in the scene beat and image prompt before enabling a scene");
      const oldActive = summary.scenePlan.scenes.filter((scene) => !scene.disabled);
      const newActive = input.scenes.filter((scene) => !scene.disabled);
      const preserveSlots = oldActive.length === newActive.length && oldActive.every((scene) => scene.narrationStartWord !== undefined && scene.narrationEndWord !== undefined);
      const durationForSlots = summary.audio?.durationSeconds ?? summary.scenePlan.durationSeconds;
      const weightedActive = preserveSlots ? newActive : retimeScenesToDuration(newActive, durationForSlots);
      const active = bindNarrationSpans(weightedActive.map((scene, index) => ({ ...scene,
        narrationStartWord: preserveSlots ? oldActive[index]!.narrationStartWord : undefined,
        narrationEndWord: preserveSlots ? oldActive[index]!.narrationEndWord : undefined,
      })), summary.narration.text);
      const activeById = new Map(active.map((scene) => [scene.id, scene]));
      summary.scenePlan.scenes = input.scenes.map(scene => {
        const bound = activeById.get(scene.id) ?? { ...scene, narrationStartWord: undefined, narrationEndWord: undefined, narrationText: undefined };
        const before = prior.get(scene.id);
        return before ? retainShotChecks(before, bound) : bound;
      });
    }
    const duration = summary.audio?.durationSeconds ?? summary.scenePlan.durationSeconds;
    if (keepTiming) validateSceneCoverage(summary.scenePlan.scenes.filter((scene) => !scene.disabled), duration);
    const timed = keepTiming ? { scenes: summary.scenePlan.scenes.filter((scene) => !scene.disabled), timingMethod: preserveAlignedTiming ? summary.scenePlan.timingMethod ?? "estimated" as const : "estimated" as const } : timeNarrationScenes(summary.scenePlan.scenes, duration, summary.alignment?.mode === "aligned" && summary.alignment.audioFingerprint === summary.audio?.outputFingerprint && summary.alignment.narrationFingerprint === summary.narration?.outputFingerprint ? summary.alignment.words : undefined);
    const byId = new Map(timed.scenes.map((scene) => [scene.id, scene])); summary.scenePlan.scenes = summary.scenePlan.scenes.map((scene) => byId.get(scene.id) ?? scene); summary.scenePlan.durationSeconds = timed.scenes.at(-1)!.endSeconds;
    const formContext = await this.context(slug);
    await prepareCreatureForms(this.root, slug, formContext.bible, summary.scenePlan.scenes, Math.max(...summary.chapters), `summary:${summary.id}`);
    summary.scenePlan.manuallyEdited = true; summary.scenePlan.manualRevision++; summary.scenePlan.timingMethod = timed.timingMethod;
    summary.scenePlan.nextSceneNumber = Math.max(summary.scenePlan.nextSceneNumber ?? 1, ...summary.scenePlan.scenes.map((scene) => Number(scene.id.slice(6)) + 1));
    if (summary.scenePacing?.pacing === "custom" && summary.scenePacing.sceneCount !== undefined)
      summary.scenePacing.sceneCount = timed.scenes.length;
    const { story } = await this.context(slug);
    summary.scenes = { ...summary.scenes!, status: "current", manuallyEdited: true, reviewRequired: false, outputFingerprint: productionSceneFingerprint(summary.scenePlan), sourceFingerprint: fingerprint(summary.narration.text), configurationFingerprint: fingerprint({ config: story.pipeline.scenePlanner, settings: story.scenes }) };
    if (summary.video) summary.video.status = "stale"; return this.save(slug, summary);
  }
  async updateScene(slug: string, id: string, sceneId: string, raw: unknown) {
    const input = summarySingleSceneEditSchema.parse(raw);
    const summary = await this.media.get(slug, id);
    const previous = summary.scenePlan?.scenes.find((scene) => scene.id === sceneId);
    if (!previous || !summary.scenePlan) throw new Error("Scene was not found");
    const replacement = sceneSchema.parse({ ...previous, ...input.scene, videoTreatment: input.scene.videoTreatment, id: previous.id, artwork: previous.artwork,
      narrationText: previous.narrationText, narrationStartWord: previous.narrationStartWord, narrationEndWord: previous.narrationEndWord });
    const editable = (scene: Scene) => ({ summary: scene.summary, visualPrompt: scene.visualPrompt, characters: scene.characters,
      ...(scene.creatureGroups?.length ? { creatureGroups: scene.creatureGroups } : {}),
      entityIds: scene.entityIds, location: scene.location, startSeconds: scene.startSeconds, endSeconds: scene.endSeconds,
      disabled: scene.disabled, importance: scene.importance, direction: scene.direction, overrides: scene.overrides, visualChanges: scene.visualChanges, videoTreatment: scene.videoTreatment });
    if (fingerprint(editable(previous)) === fingerprint(editable(replacement))) return this.get(slug, id);
    const { videoTreatment: _previousTreatment, ...previousContent } = editable(previous);
    const { videoTreatment: _replacementTreatment, ...replacementContent } = editable(replacement);
    if (fingerprint(previousContent) === fingerprint(replacementContent)) {
      summary.scenePlan.scenes = summary.scenePlan.scenes.map((scene) => scene.id === sceneId ? replacement : scene);
      if (summary.video) summary.video.status = "stale";
      return this.save(slug, summary);
    }
    const scenes = summary.scenePlan.scenes.map((scene) => scene.id === sceneId ? replacement : scene);
    return this.editScenes(slug, id, { scenes });
  }
  async applySceneRegeneration(slug: string, id: string, sceneId: string, raw: unknown, loadReviewContext?: LoadSceneImagePromptContext) {
    const proposal = summarySceneRegenerationProposalSchema.parse(raw);
    if (proposal.sceneId !== sceneId) throw new Error("Proposal scene ID does not match the selected scene");
    const summary = await this.media.get(slug, id);
    const scene = summary.scenePlan?.scenes.find((item) => item.id === sceneId);
    if (!scene) throw new Error("Scene was not found");
    const reviewContext = proposal.mode === "review_image_prompt" ? await loadPromptReviewContext(scene, loadReviewContext) : undefined;
    if (summarySceneProposalSourceFingerprint(scene, undefined, reviewContext) !== proposal.sourceFingerprint) throw new SummarySceneProposalConflictError("The scene or its artwork context changed since the proposal was generated. Generate a new proposal before applying it.");
    const proposed = proposal.mode === "full_visual_direction" ? proposal.proposed : { visualPrompt: proposal.proposed.visualPrompt };
    return this.updateScene(slug, id, sceneId, { scene: {
      summary: scene.summary, characters: scene.characters, entityIds: scene.entityIds ?? [], creatureGroups: scene.creatureGroups,
      location: scene.location, startSeconds: scene.startSeconds, endSeconds: scene.endSeconds,
      disabled: scene.disabled, importance: scene.importance, direction: scene.direction, overrides: scene.overrides,
      videoTreatment: scene.videoTreatment,
      ...proposed,
    } });
  }
  async sceneArtworkGrounding(slug: string, id: string) {
    const summary = await this.media.get(slug, id);
    const freshness = await this.sceneArtworkFreshness(slug, summary);
    return Promise.all((summary.scenePlan?.scenes ?? []).map(async (scene) => {
      const state = freshness.get(scene.id)!; const { hasImage, current } = state;
      const backing = backingArtworkVersion(scene);
      const recordedGrounding = backing?.provenance?.visualCanon;
      const recordedArtDirection = backing?.provenance?.artDirection;
      const groundingRecorded = Array.isArray(recordedGrounding);
      const visualGrounding = groundingRecorded ? recordedGrounding as Awaited<ReturnType<SummaryVisualService["imageInput"]>>["grounding"] : [];
      return { sceneId: scene.id, status: !hasImage ? "missing" as const : current ? "current" as const : "stale" as const,
        grounding: visualGrounding, groundingRecorded, legacyGroundingUnknown: Boolean(hasImage && !groundingRecorded),
        artDirection: recordedArtDirection && typeof recordedArtDirection === "object" ? recordedArtDirection as Awaited<ReturnType<SummaryVisualService["imageInput"]>>["artDirectionProvenance"] : undefined,
        approvedHistoricalVersion: Boolean(!current && (scene.artwork.review === "approved" || scene.artwork.versions?.some((version) => version.review === "approved"))) };
    }));
  }
  async sceneIdentities(slug: string, id: string) {
    const [summary, context] = await Promise.all([this.get(slug, id), this.context(slug)]);
    return (summary.scenePlan?.scenes ?? []).map((scene) => ({
      sceneId: scene.id,
      characters: scene.characters.map((name) => resolveSceneVisualEntity(name, context.bible.canonicalEntities, context.visualProfiles)),
    }));
  }
  async artwork(slug: string, id: string, raw: unknown = {}, progress?: SummaryVisualProgress, paused?: () => boolean, upscalerOverride?: ImageUpscaler, automaticReview = false) {
    const options = summaryVisualInputSchema.parse(raw);
    // Candidate planning below verifies the exact inputs and artwork files; avoid
    // doing a second full visual freshness pass before that same work.
    let summary = await this.media.get(slug, id);
    // Availability, not freshness: a valid-but-stale scene plan is consumable for artwork.
    if (!summary.scenePlan || !summaryScenePlanAvailable(summary)) throw new Error("Generate scenes before artwork production");
    const narrationIssue = sceneNarrationIssues(summary.scenePlan.scenes.filter(scene => !scene.disabled))[0];
    if (narrationIssue) throw new Error(`Summary scene plan needs narration review. ${narrationIssue}`);
    if (options.repair && options.scenes?.length !== 1) throw new Error("Targeted repair requires exactly one scene");
    const selected = summary.scenePlan.scenes.filter((scene) => !scene.disabled && (!options.scenes || options.scenes.includes(scene.id)));
    if (options.scenes?.some((sceneId) => !selected.some((scene) => scene.id === sceneId))) throw new Error("Selected scene was not found or is disabled");

    const context = await this.context(slug);
    const { story } = context;
    const paths = this.paths(slug, id);
    const continuity = await this.sceneContinuity(slug, id, summary.scenePlan.scenes, context);
    const upscaler = needsProductionDerivative(story) ? resolveUpscaler(upscalerOverride ?? this.upscaler, story.artwork.upscaler) : undefined;

    let imagesToGenerate = 0;
    let reusable = 0;
    let derivativesToBuild = 0;

    type PlanItem = {
      scene: Scene;
      input: Awaited<ReturnType<SummaryVisualService["imageInput"]>>;
      needsGeneration: boolean;
      backingVersion?: ArtworkVersion;
    };
    const planItems: PlanItem[] = [];
    const needsCastReview = new Map<string, readonly SceneCastRequest[]>();

    for (const scene of selected) {
      const visual = continuity.get(scene.id); const input = await this.imageInput(slug, id, scene, visual?.text, visual?.decision, summary.artDirectionOverride, Math.min(...summary.chapters), context, options.allowUnprofiledEntityIds, visual?.resolved?.endState, options.dryRun).catch(error => {
        if (options.dryRun && error instanceof RoleCastError && error.castRequests.length) {
          needsCastReview.set(scene.id, error.castRequests);
          return undefined;
        }
        throw error;
      });
      if (!input) continue;
      if (options.repair) input.verifyCastPrompt(options.repair.instruction);
      const backing = backingArtworkVersion(scene);
      let intactOriginal = false;
      if (backing) {
        const originalPath = paths.sceneVersionImage(scene.id, backing.versionNumber);
        const actualOrig = await validPngFingerprint(originalPath);
        if (actualOrig && actualOrig === backing.imageFingerprint) {
          intactOriginal = true;
        }
      }
      if (!intactOriginal) {
        const standardActual = await validPngFingerprint(paths.image(scene.id));
        if (standardActual && standardActual === scene.artwork.imageFingerprint) {
          intactOriginal = true;
        }
      }

      const castCurrent = input.castFingerprint === backing?.provenance?.castFingerprint;
      const isCurrent = castCurrent && scene.artwork.status === "complete" && intactOriginal && scene.artwork.fingerprint === input.inputFingerprint && !["rejected", "needs-regeneration"].includes(scene.artwork.review);
      const isProtected = scene.artwork.review === "approved" || scene.artwork.manuallyEdited;
      const pending = scene.artwork.versions.at(-1);
      const pendingReview = automaticReview && !options.repair && pending?.automaticReviewPending && pending.review === "unreviewed";
      const resumeReview = pendingReview && pending.promptFingerprint === input.inputFingerprint &&
        await validPngFingerprint(paths.sceneVersionImage(scene.id, pending.versionNumber)) === pending.imageFingerprint;
      const skipGeneration = resumeReview || (!pendingReview && (
        (!options.force && isCurrent) || (options.missingOnly && castCurrent && intactOriginal && scene.artwork.status === "complete") ||
        (!options.force && isProtected && castCurrent)));

      if (skipGeneration) {
        reusable++;
        if (needsProductionDerivative(story) && backing) {
          const prodPath = paths.sceneVersionProductionImage(scene.id, backing.versionNumber);
          const actualProd = await validPngFingerprint(prodPath);
          if (!actualProd || actualProd !== backing.upscale?.outputFingerprint) {
            derivativesToBuild++;
          }
        }
        planItems.push({ scene, input, needsGeneration: false, backingVersion: backing });
      } else {
        imagesToGenerate++;
        if (needsProductionDerivative(story)) {
          derivativesToBuild++;
        }
        planItems.push({ scene, input, needsGeneration: true });
      }
    }

    const preflight = await inspectArtworkVisualPreflightForScenes({
      root: this.root,
      slug,
      context,
      candidates: [...planItems.filter((item) => item.needsGeneration).map(item => item.scene), ...selected.filter(scene => needsCastReview.has(scene.id))].map((scene) => ({
        summaryId: id,
        castRequests: needsCastReview.get(scene.id),
        id: scene.id,
        scene,
        chapter: Math.min(...summary.chapters),
        frameState: continuity.get(scene.id)?.resolved?.endState,
      })),
      allowUnprofiledEntityIds: options.allowUnprofiledEntityIds,
    });
    if (!preflight.ready && !options.dryRun) {
      throw new Error(artworkPreflightBlockMessage(preflight));
    }

    if (options.dryRun) {
      return {
        summary,
        dryRun: true,
        imagesToGenerate,
        candidateFingerprints: planItems.map(item => ({ sceneId: item.scene.id, inputFingerprint: item.input.inputFingerprint })),
        sceneIds: planItems.filter((item) => item.needsGeneration).map((item) => item.scene.id),
        reusable,
        derivativesToBuild,
        preflight,
      };
    }

    // Migrate legacy assets only for real production. A dry run is strictly read-only.
    for (const scene of selected) {
      if (scene.artwork.status === "complete" && (!scene.artwork.versions || scene.artwork.versions.length === 0)) {
        const actual = await validPngFingerprint(paths.image(scene.id));
        if (actual && actual === scene.artwork.imageFingerprint) {
          const v1Path = paths.sceneVersionImage(scene.id, 1);
          if (!(await exists(v1Path))) await atomicWrite(v1Path, await readFile(paths.image(scene.id)));
          const dims = (await exists(v1Path)) ? imageDimensions(await readFile(v1Path)) : undefined;
          const v1: ArtworkVersion = {
            id: "v1", versionNumber: 1, sceneId: scene.id, imagePath: `${scene.id}-v1.png`, imageFingerprint: scene.artwork.imageFingerprint,
            createdAt: scene.artwork.generatedAt ?? new Date().toISOString(), provider: scene.artwork.provider ?? story.artwork.provider,
            model: scene.artwork.model ?? story.artwork.model, prompt: scene.artwork.prompt ?? scene.visualPrompt,
            promptFingerprint: scene.artwork.fingerprint ?? "", resolvedVisualProfileReferences: [], artDirectionFingerprint: "",
            settings: { quality: story.artwork.quality, size: story.artwork.size, aspectRatio: story.artwork.aspectRatio, outputFormat: story.artwork.outputFormat },
            original: dims ? { width: dims.width, height: dims.height, fingerprint: scene.artwork.imageFingerprint, provider: scene.artwork.provider ?? story.artwork.provider, model: scene.artwork.model ?? story.artwork.model } : undefined,
            review: scene.artwork.review ?? "unreviewed",
          };
          scene.artwork.versions = [v1];
        }
      }
    }

    summary.artwork = { ...summary.artwork, status: "generating", inputFingerprint: "per-scene", manuallyEdited: false, reviewRequired: false };
    await this.save(slug, summary);

    try {
      for (let index = 0; index < planItems.length; index++) {
        if (paused?.()) { summary.artwork.status = "stale"; return this.save(slug, summary); }
        const item = planItems[index]!;
        const scene = item.scene;
        const input = item.input;

        if (!item.needsGeneration) {
          if (item.backingVersion && needsProductionDerivative(story)) {
            const originalPath = paths.sceneVersionImage(scene.id, item.backingVersion.versionNumber);
            const productionPath = paths.sceneVersionProductionImage(scene.id, item.backingVersion.versionNumber);
            const warnings: string[] = [];
            const didChange = await ensureArtworkVersionProductionAssetForPaths({
              story,
              sceneId: scene.id,
              version: item.backingVersion,
              originalPath,
              productionPath,
              upscaler,
              warnings,
            });
            if (didChange) {
              await syncCanonicalSceneImageForPaths({
                story,
                scene,
                originalPath,
                productionPath,
                standardImagePath: paths.image(scene.id),
              });
              if (summary.video) summary.video.status = "stale";
              await this.save(slug, summary);
            }
          }
          continue;
        }

        progress?.({ type: "summary.artwork.started", scene: scene.id, index: index + 1, total: planItems.length });
        await input.provider.validateConfiguration();
        const retainedArtwork = scene.artwork.status === "complete" && (scene.artwork.approvedVersionId || scene.artwork.manuallyEdited || scene.artwork.review === "approved") ? structuredClone(scene.artwork) : undefined;
        scene.artwork = { ...scene.artwork, status: retainedArtwork ? "complete" : "running", error: undefined };
        await this.save(slug, summary);

        try {
          let prompt = input.prompt; let referenceImages = input.references.images;
          if (options.repair) {
            const source = scene.artwork.versions.find(v => v.id === options.repair!.sourceVersionId);
            if (!source) throw new Error("Repair source artwork version was not found");
            requireCurrentArtworkCast(scene, input.castFingerprint, source.provenance?.castFingerprint);
            const repair = await prepareArtworkRepair(input.story, input.provider, paths.sceneVersionImage(scene.id, source.versionNumber), options.repair, referenceImages, input.composePrompt, input.resolved.hasOffscreenCast);
            prompt = repair.prompt; referenceImages = repair.references;
            const verifyFrame = await summaryRevealFrame(this.root, slug, summary, await loadIdentityReveals(this.root, slug));
            verifyFrame({ ...scene, visualPrompt: prompt });
          }
          input.verifyCastPrompt(prompt);
          const result = await withUsageScope({ story: slug, stage: "artwork" }, () => generateSceneImage(input.provider, input.story, prompt, {
            negativePrompt: input.resolved.negativePrompt || undefined,
            referenceImages,
          }));
          const versionNumber = Math.max(0, ...(scene.artwork.versions ?? []).map(version => version.versionNumber)) + 1;
          const versionId = `v${versionNumber}`;
          const originalPath = paths.sceneVersionImage(scene.id, versionNumber);
          const productionPath = paths.sceneVersionProductionImage(scene.id, versionNumber);
          const standardPath = paths.image(scene.id);

          await atomicWrite(originalPath, result.data);
          const dims = imageDimensions(result.data);
          const newVersion: ArtworkVersion = {
            id: versionId,
            versionNumber,
            sceneId: scene.id,
            imagePath: `${scene.id}-v${versionNumber}.png`,
            imageFingerprint: fingerprint(result.data.toString("base64")),
            createdAt: new Date().toISOString(),
            provider: input.provider.name,
            model: input.story.artwork.model,
            prompt: result.submittedPrompt ?? prompt,
            promptFingerprint: input.inputFingerprint,
            resolvedVisualProfileReferences: input.resolved.resolvedEntities.filter((entity) => entity.hasApprovedProfile).map((entity) => ({ entityId: entity.entityId, name: entity.name, role: entity.type })),
            artDirectionFingerprint: input.resolved.artDirectionFingerprint,
            settings: {
              quality: input.story.artwork.quality,
              size: input.story.artwork.size,
              aspectRatio: input.story.artwork.aspectRatio,
              outputFormat: input.story.artwork.outputFormat,
            },
            original: dims ? { width: dims.width, height: dims.height, fingerprint: fingerprint(result.data.toString("base64")), provider: input.provider.name, model: input.story.artwork.model } : undefined,
            automaticReviewPending: automaticReview || undefined,
            provenance: {
              ...(options.repair ? { repair: options.repair } : {}),
              ...(input.castFingerprint ? { castFingerprint: input.castFingerprint } : {}),
              referencesUsed: referenceImages.length ? "images" : input.references.mode,
              referenceImageCount: referenceImages.length,
              availableReferenceCount: input.references.available + Number(Boolean(options.repair)),
              characterReferences: characterReferenceProvenance(referenceImages),
              continuityReference: sentContinuityReference(input.continuityReference, referenceImages),
              artDirection: input.artDirectionProvenance,
              visualCanon: input.grounding.map((entity) => ({
                ...entity,
                source: entity.source === "Story Bible fallback" && options.allowUnprofiledEntityIds.includes(entity.entityId)
                  ? "Story Bible fallback (one-time)"
                  : entity.source,
              })),
            },
            review: "unreviewed",
          };

          const warnings: string[] = [];
          await ensureArtworkVersionProductionAssetForPaths({
            story: input.story,
            sceneId: scene.id,
            version: newVersion,
            originalPath,
            productionPath,
            upscaler,
            warnings,
          });

          scene.artwork.versions = [...(scene.artwork.versions ?? []), newVersion];
          scene.artwork = retainedArtwork ? { ...retainedArtwork, versions: scene.artwork.versions, error: undefined } : {
            ...scene.artwork,
            status: "complete",
            review: "unreviewed",
            fingerprint: input.inputFingerprint,
            imageFingerprint: newVersion.imageFingerprint,
            provider: input.provider.name,
            model: input.story.artwork.model,
            generatedAt: new Date().toISOString(),
            prompt,
            sourceType: "summary",
            sourceId: id,
            entityIds: input.entityIds,
            versions: scene.artwork.versions,
          };

          if (!retainedArtwork) await syncCanonicalSceneImageForPaths({
            story: input.story,
            scene,
            originalPath,
            productionPath,
            standardImagePath: standardPath,
          });
        } catch (error) {
          scene.artwork = { ...(retainedArtwork ?? scene.artwork), status: retainedArtwork?.status ?? "failed", error: error instanceof Error ? error.message : String(error) };
          throw error;
        }

        if (summary.video) summary.video.status = "stale";
        await this.save(slug, summary);
        progress?.({ type: "summary.artwork.completed", scene: scene.id, index: index + 1, total: planItems.length });
      }

      summary.artwork.status = "current";
      await this.save(slug, summary);
      summary = await this.get(slug, id);
      return this.save(slug, summary);
    } catch (error) {
      summary.artwork!.status = "failed";
      summary.artwork!.error = error instanceof Error ? error.message : String(error);
      await this.save(slug, summary);
      throw error;
    }
  }
  async reupscale(slug: string, id: string, raw: unknown = {}, upscalerOverride?: ImageUpscaler, progress?: SummaryVisualProgress) {
    const options = summaryReupscaleInputSchema.parse(raw);
    const summary = await this.get(slug, id);
    if (!summary.scenePlan) throw new Error("Summary has no scene plan");
    const { story } = await this.context(slug);
    const paths = this.paths(slug, id);
    const requestedIds = options.sceneIds ?? (options.sceneId ? [options.sceneId] : undefined);
    const scenes = requestedIds ? summary.scenePlan.scenes.filter((scene) => requestedIds.includes(scene.id)) : summary.scenePlan.scenes;
    if (requestedIds && scenes.length !== new Set(requestedIds).size) throw new Error("One or more selected scenes were not found");
    progress?.({ type: "summary.reupscale.started", total: scenes.length });

    // Migrate any legacy scenes without versions array
    for (const scene of scenes) {
      if (scene.artwork.status === "complete" && (!scene.artwork.versions || scene.artwork.versions.length === 0)) {
        const actual = await validPngFingerprint(paths.image(scene.id));
        if (actual && actual === scene.artwork.imageFingerprint) {
          const v1Path = paths.sceneVersionImage(scene.id, 1);
          if (!(await exists(v1Path))) {
            await atomicWrite(v1Path, await readFile(paths.image(scene.id)));
          }
          const dims = (await exists(v1Path)) ? imageDimensions(await readFile(v1Path)) : undefined;
          const v1: ArtworkVersion = {
            id: "v1",
            versionNumber: 1,
            sceneId: scene.id,
            imagePath: `${scene.id}-v1.png`,
            imageFingerprint: scene.artwork.imageFingerprint,
            createdAt: scene.artwork.generatedAt ?? new Date().toISOString(),
            provider: scene.artwork.provider ?? story.artwork.provider,
            model: scene.artwork.model ?? story.artwork.model,
            prompt: scene.artwork.prompt ?? scene.visualPrompt,
            promptFingerprint: scene.artwork.fingerprint ?? "",
            resolvedVisualProfileReferences: [],
            artDirectionFingerprint: "",
            settings: {
              quality: story.artwork.quality,
              size: story.artwork.size,
              aspectRatio: story.artwork.aspectRatio,
              outputFormat: story.artwork.outputFormat,
            },
            original: dims ? { width: dims.width, height: dims.height, fingerprint: scene.artwork.imageFingerprint, provider: scene.artwork.provider ?? story.artwork.provider, model: scene.artwork.model ?? story.artwork.model } : undefined,
            review: scene.artwork.review ?? "unreviewed",
          };
          scene.artwork.versions = [v1];
        }
      }
    }

    const warnings: string[] = [];
    const upscaler = needsProductionDerivative(story) ? resolveUpscaler(upscalerOverride ?? this.upscaler, story.artwork.upscaler) : undefined;
    const rederived: Array<{ sceneId: string; versionId: string; status: string }> = [];
    let changed = false;

    for (const [index, scene] of scenes.entries()) {
      progress?.({ type: "summary.reupscale.scene.started", scene: scene.id, index: index + 1, total: scenes.length });
      for (const version of scene.artwork.versions ?? []) {
        if (options.versionNumber !== undefined && version.versionNumber !== options.versionNumber) continue;
        const originalPath = paths.sceneVersionImage(scene.id, version.versionNumber);
        const actual = await validPngFingerprint(originalPath);
        if (!actual || actual !== version.imageFingerprint) {
          warnings.push(`Scene ${scene.id} ${version.id}: original image is missing or corrupt, skipping re-upscale.`);
          continue;
        }
        const productionPath = paths.sceneVersionProductionImage(scene.id, version.versionNumber);
        const didChange = await ensureArtworkVersionProductionAssetForPaths({
          story,
          sceneId: scene.id,
          version,
          originalPath,
          productionPath,
          upscaler,
          warnings,
        });
        if (didChange) {
          changed = true;
          rederived.push({ sceneId: scene.id, versionId: version.id, status: version.upscale?.status ?? "unknown" });
        }
      }
      const backing = backingArtworkVersion(scene);
      if (backing) {
        const originalPath = paths.sceneVersionImage(scene.id, backing.versionNumber);
        const productionPath = paths.sceneVersionProductionImage(scene.id, backing.versionNumber);
        const standardImagePath = paths.image(scene.id);
        if (await syncCanonicalSceneImageForPaths({ story, scene, originalPath, productionPath, standardImagePath })) {
          changed = true;
        }
      }
      progress?.({ type: "summary.reupscale.scene.completed", scene: scene.id, index: index + 1, total: scenes.length });
    }

    if (changed) {
      if (summary.video) summary.video.status = "stale";
      await this.save(slug, summary);
    }
    return { id, rederived, warnings };
  }
  async reviewArtwork(slug: string, id: string, sceneId: string, raw: unknown) {
    const review = artworkReviewSchema.parse(raw); const summary = await this.get(slug, id); const scene = summary.scenePlan?.scenes.find((item) => item.id === sceneId); if (!scene) throw new Error("Scene was not found");
    if (review === "approved") { const actual = await validPngFingerprint(this.paths(slug, id).image(sceneId)); if (!actual || scene.artwork.status !== "complete" || actual !== scene.artwork.imageFingerprint) throw new Error("Only intact artwork can be approved"); const continuity = await this.sceneContinuity(slug, id, summary.scenePlan?.scenes ?? []); const visual = continuity.get(scene.id); const input = await this.imageInput(slug, id, scene, visual?.text, visual?.decision, summary.artDirectionOverride, Math.min(...summary.chapters), undefined, undefined, visual?.resolved?.endState); if (scene.artwork.fingerprint !== input.inputFingerprint) { scene.artwork.originalFingerprint ??= scene.artwork.fingerprint; scene.artwork.fingerprint = input.inputFingerprint; scene.artwork.manuallyEdited = true; scene.artwork.acceptedAt = new Date().toISOString(); } }
    scene.artwork.review = review;
    if (review === "approved" && scene.artwork.versions?.length) {
      const target = scene.artwork.versions.find((version) => version.id === scene.artwork.approvedVersionId) ?? scene.artwork.versions.at(-1)!;
      selectApprovedArtworkVersion(scene.artwork.versions, target);
      scene.artwork.approvedVersionId = target.id;
    } else if (review !== "approved") {
      const target = scene.artwork.versions?.find((version) => version.id === scene.artwork.approvedVersionId) ?? scene.artwork.versions?.at(-1);
      if (target) {
        target.review = review;
        target.previouslyApproved = undefined;
      }
      scene.artwork.approvedVersionId = undefined;
    }
    if (summary.video) summary.video.status = "stale"; await this.save(slug, summary); return this.get(slug, id);
  }
  async reviewArtworkVersion(slug: string, id: string, sceneId: string, versionId: string) {
    const summary = await this.get(slug, id);
    const scene = summary.scenePlan?.scenes.find((item) => item.id === sceneId);
    if (!scene) throw new SummaryArtifactNotFoundError("Scene was not found");
    const version = scene.artwork.versions?.find((item) => item.id === versionId);
    if (!version) throw new SummaryArtifactNotFoundError("Artwork version was not found");
    const paths = this.paths(slug, id);
    const originalPath = paths.sceneVersionImage(sceneId, version.versionNumber);
    if (await validPngFingerprint(originalPath) !== version.imageFingerprint) throw new SummaryArtifactNotFoundError("Artwork version is missing or damaged");
    const { story } = await this.context(slug);
    scene.artwork.approvedVersionId = version.id;
    scene.artwork.review = "approved";
    scene.artwork.status = "complete";
    scene.artwork.fingerprint = version.promptFingerprint;
    selectApprovedArtworkVersion(scene.artwork.versions, version);
    await syncCanonicalSceneImageForPaths({ story, scene, originalPath, productionPath: paths.sceneVersionProductionImage(sceneId, version.versionNumber), standardImagePath: paths.image(sceneId) });
    if (summary.video) summary.video.status = "stale";
    await this.save(slug, summary);
    return this.get(slug, id);
  }
  private async readArtworkRecord(slug: string, id: string) {
    const record = await readJsonIfExists(summaryPath(this.root, slug, id));
    if (!record) throw new SummaryArtifactNotFoundError("Summary was not found");
    return summarySchema.parse(record);
  }

  async exportArtworkVersion(slug: string, id: string, sceneId: string, versionId: string) {
    const summary = await this.readArtworkRecord(slug, id);
    const version = summary.scenePlan?.scenes.find((item) => item.id === sceneId)?.artwork.versions?.find((item) => item.id === versionId);
    if (!version) throw new SummaryArtifactNotFoundError("Artwork version was not found");
    const path = this.paths(slug, id).sceneVersionImage(sceneId, version.versionNumber);
    if (await validPngFingerprint(path) !== version.imageFingerprint) throw new SummaryArtifactNotFoundError("Artwork version is missing or damaged");
    return { path, name: `${id}-${sceneId}-${versionId}.png`, contentType: "image/png" };
  }
  async video(slug: string, id: string, raw: unknown = {}, progress?: SummaryVisualProgress) {
    const { force, subtitleMode } = summaryVisualInputSchema.parse(raw); const summary = await this.get(slug, id); const { story } = await this.context(slug);
    const paths = this.paths(slug, id);
    // Availability + integrity, not freshness: stale-but-valid audio/scenes render with a warning upstream in the UI.
    if (!summary.scenePlan || !summaryScenePlanAvailable(summary) || !summary.audio?.outputFingerprint || !summary.audio.durationSeconds || (await fileFingerprint(paths.audio)) !== summary.audio.outputFingerprint) throw new Error("Usable mastered audio and a scene plan are required for summary video");
    const scenes = summary.scenePlan.scenes.filter((scene) => !scene.disabled);
    if (!scenes.length) throw new Error("At least one enabled scene is required for summary video");
    const castArtworkFingerprint = await summaryVideoCastArtworkFingerprint(this.root, slug, summary);
    for (const scene of scenes) {
      const actual = await validPngFingerprint(paths.image(scene.id));
      if (!actual || actual !== scene.artwork.imageFingerprint || ["rejected", "needs-regeneration"].includes(scene.artwork.review)) {
        throw new Error(`${scene.id} has missing, damaged, or rejected artwork; repair or select a usable image before rendering`);
      }
    }
    const verifyFrame = await summaryRevealFrame(this.root, slug, summary, await loadIdentityReveals(this.root, slug));
    const renderScenes = cutAtIdentityReveals(scenes,
      scenes.map(scene => verifyFrame({ ...scene, visualPrompt: backingArtworkVersion(scene)?.prompt ?? scene.artwork.prompt ?? scene.visualPrompt })));
    const settings = { ...resolveVideoSettings(story.video), ...(subtitleMode ? { subtitleMode } : {}), introDurationSeconds: 0 };
    const motionAssets = new Map(await Promise.all(scenes.map(async scene => [scene.id, await selectedMotionAsset(this.root, slug, { summaryId: id, sceneId: scene.id }, scene)] as const)));
    const inputFingerprint = this.videoFingerprint(summary, settings, [...motionAssets], renderScenes);
    if (!force && summary.video?.status === "current" && summary.video.castArtworkFingerprint === castArtworkFingerprint &&
      summary.video.inputFingerprint === inputFingerprint && summary.video.outputFingerprint &&
      summary.video.outputFingerprint === await fileFingerprint(paths.video)) return summary;
    let subtitles: string | undefined;
    if (settings.subtitleMode !== "none") {
      const document = summary.alignment?.mode === "aligned"
        ? generateAlignedSubtitleTiming(summary.alignment.words, summary.audio.durationSeconds, story.subtitles)
        : generateSubtitleTiming(summary.narration!.text!, summary.audio.durationSeconds, story.subtitles);
      await atomicWrite(paths.subtitles, toSrt(document));
      subtitles = paths.subtitles;
    }
    const previousVideo = summary.video ? { ...summary.video } : undefined;
    summary.video = { ...summary.video, status: "generating", inputFingerprint, manuallyEdited: false, reviewRequired: false };
    await this.save(slug, summary);
    const staging = join(paths.directory, `video-${randomUUID()}.mp4`);
    let saved: StorySummary;
    try {
      progress?.({ type: "summary.video.started" });
      const sceneArtwork = await Promise.all(renderScenes.map(async (scene) => {
        const backing = backingArtworkVersion(scene);
        let path = paths.image(scene.id);
        if (backing) {
          const originalPath = paths.sceneVersionImage(scene.id, backing.versionNumber);
          const productionPath = paths.sceneVersionProductionImage(scene.id, backing.versionNumber);
          const asset = await resolveBestProductionAssetForPaths({ story, version: backing, originalPath, productionPath });
          if (await validPngFingerprint(asset.path) === asset.fingerprint) path = asset.path;
        }
        return { path, durationSeconds: scene.endSeconds - scene.startSeconds, videoTreatment: scene.videoTreatment, motionContext: sceneMotionContext(scene), clip: motionAssets.get(scene.id) };
      }));

      const probe = await this.renderer.render({
        audio: paths.audio,
        subtitles,
        storyTitle: story.title,
        chapterLabel: "Summary",
        chapterTitle: summary.title,
        audioDurationSeconds: summary.audio.durationSeconds,
        sceneArtwork,
      }, staging, settings);
      if (Math.abs(probe.durationSeconds - summary.audio.durationSeconds) > Math.max(.25, 2 / settings.fps)) {
        throw new Error("Rendered summary video duration does not match mastered audio");
      }
      const audioSourceFingerprint = summary.audio.outputFingerprint;
      saved = await commitRenderedVideo(staging, paths.video, outputFingerprint => {
        summary.video = {
          status: "current",
          inputFingerprint,
          outputFingerprint,
          durationSeconds: probe.durationSeconds,
          width: probe.width,
          height: probe.height,
          sceneCount: scenes.length,
          subtitleMode: settings.subtitleMode,
          sourceFingerprint: audioSourceFingerprint,
          castArtworkFingerprint,
          generatedAt: new Date().toISOString(),
          manuallyEdited: false,
          reviewRequired: false,
        };
        return this.save(slug, summary);
      });
    } catch (error) {
      summary.video = { ...previousVideo, status: previousVideo?.outputFingerprint ? "stale" : "failed", inputFingerprint: previousVideo?.inputFingerprint ?? inputFingerprint, manuallyEdited: previousVideo?.manuallyEdited ?? false, reviewRequired: previousVideo?.reviewRequired ?? false, error: error instanceof Error ? error.message : String(error) };
      await this.save(slug, summary);
      throw error;
    } finally {
      await rm(staging, { force: true }).catch(() => undefined);
    }
    progress?.({ type: "summary.video.completed" });
    return saved;
  }
  async produce(slug: string, id: string, raw: unknown = {}, progress?: SummaryVisualProgress, paused?: () => boolean) {
    const options = summaryProduceInputSchema.parse(raw);
    if (options.dryRun) return this.planProduce(slug, id, options);
    const initial = await this.media.get(slug, id);
    const { missingOnly, dryRun, allowUnprofiledEntityIds, ...pacing } = options;
    const recorded = initial.scenePacing;
    const sceneOptions = options.pacing === "automatic" && options.sceneCount === undefined && options.secondsPerScene === undefined && recorded
      ? { ...recorded, force: options.force }
      : pacing;
    const parsedSceneOptions = summaryScenesInputSchema.parse(sceneOptions);
    const { story } = await this.context(slug);
    // If Produce can reuse the existing scene plan, its artwork candidates are
    // already knowable. Check the gate before narration/TTS can incur spend.
    const canPreflightBeforeUpstream = summaryScenePlanAvailable(initial) && this.willReuseScenePlan(initial, story, parsedSceneOptions);
    if (canPreflightBeforeUpstream) {
      const report = await this.artwork(slug, id, { missingOnly: options.missingOnly, dryRun: true, allowUnprofiledEntityIds: options.allowUnprofiledEntityIds });
      if ("preflight" in report && !report.preflight.ready) return this.produceBlocked(id, report.preflight, true);
    }
    progress?.({ type: "summary.progress", summaryId: id, operation: "produce", phase: "narration", detail: "Preparing summary narration" });
    // A manual narration is the retained editorial source even when upstream
    // changes have marked it stale. Refreshing inputs must not replace it.
    if (paused?.()) return this.get(slug, id);
    if (!(initial.narration?.manuallyEdited && initial.narration.text?.trim() && !options.force))
      await withUsageScope({ story: slug, stage: "narration" }, () => this.media.narration(slug, id, { force: options.force }));
    if (paused?.()) return this.get(slug, id);
    progress?.({ type: "summary.progress", summaryId: id, operation: "produce", phase: "audio", detail: "Preparing summary audio" });
    await withUsageScope({ story: slug, stage: "tts" }, () => this.media.audio(slug, id, { force: options.force }, (audioEv) => {
      progress?.({
        type: "summary.progress",
        summaryId: id,
        operation: "produce",
        phase: audioEv.phase,
        detail: audioEv.detail,
        completed: audioEv.completed,
        total: audioEv.total,
      });
    }));
    if (paused?.()) return this.get(slug, id);
    progress?.({ type: "summary.progress", summaryId: id, operation: "produce", phase: "scenes", detail: "Planning summary scenes" });
    await withUsageScope({ story: slug, stage: "scenePlanning" }, () => this.scenes(slug, id, sceneOptions, progress));
    if (paused?.()) return this.get(slug, id);
    const artworkPlan = await this.artwork(slug, id, { force: options.force, missingOnly, dryRun: true, allowUnprofiledEntityIds }, progress, paused);
    if ("preflight" in artworkPlan && !artworkPlan.preflight.ready) return this.produceBlocked(id, artworkPlan.preflight, false);
    progress?.({ type: "summary.progress", summaryId: id, operation: "produce", phase: "artwork", detail: "Generating summary artwork" });
    const review = await this.artworkWithReview(slug, id, { force: options.force, missingOnly, allowUnprofiledEntityIds }, progress, paused);
    if (paused?.()) return this.get(slug, id);
    if (review.blocking) return { ...review, status: "needs-review" as const };
    progress?.({ type: "summary.progress", summaryId: id, operation: "produce", phase: "video", detail: "Rendering summary video" });
    const video = await this.video(slug, id, { force: options.force }, progress);
    return review.artworkReview ? { ...video, artworkReview: review.artworkReview, warnings: review.warnings } : video;
  }
  private produceBlocked(id: string, preflight: Awaited<ReturnType<typeof inspectArtworkVisualPreflightForScenes>>, beforeUpstream: boolean) {
    return { id, status: "blocked" as const, reason: "visual-profile-decisions-required" as const, beforeUpstream,
      message: artworkPreflightBlockMessage(preflight), preflight };
  }
  private async planProduce(slug: string, id: string, options: z.infer<typeof summaryProduceInputSchema>) {
    // This path deliberately reads metadata and existing files only. It must never call a
    // provider, master audio, render video, alter freshness, or write an artifact.
    const summary = await this.get(slug, id);
    const narration = summary.narration?.status === "current"
      ? { action: "reuse", status: summary.narration.status }
      : { action: "generate", status: summary.narration?.status ?? "missing" };
    const audio = summary.audio?.status === "current"
      ? { action: "reuse", status: summary.audio.status }
      : { action: "generate", status: summary.audio?.status ?? "missing" };
    const scenes = summary.scenes?.status === "current" && summaryScenePlanAvailable(summary)
      ? { action: "reuse", status: summary.scenes.status }
      : { action: "generate", status: summary.scenes?.status ?? "missing" };
    const artwork = summaryScenePlanAvailable(summary)
      ? await this.artwork(slug, id, { missingOnly: options.missingOnly, dryRun: true, allowUnprofiledEntityIds: options.allowUnprofiledEntityIds })
      : { blocked: true, reason: "A scene plan will be generated before artwork can be planned" };
    const canRenderVideo = summaryAudioAvailable(summary) && summaryNarrationTextAvailable(summary) && summaryScenePlanAvailable(summary);
    const video = summary.video?.status === "current" && canRenderVideo
      ? { action: "reuse", status: summary.video.status }
      : canRenderVideo
        ? { action: "render", status: summary.video?.status ?? "missing" }
        : { action: "blocked", status: summary.video?.status ?? "missing", reason: "Audio and scene plan are required" };
    return { dryRun: true, id, narration, audio, scenes, artwork, video };
  }
  async export(slug: string, id: string, type: "video" | "artwork", sceneId?: string) {
    const summary = type === "artwork" ? await this.readArtworkRecord(slug, id) : await this.get(slug, id); const paths = this.paths(slug, id);
    if (type === "video") { if (!summary.video?.outputFingerprint || summary.video.outputFingerprint !== await fileFingerprint(paths.video)) throw new SummaryArtifactNotFoundError("Summary video is missing or damaged; generate it first"); return { path: paths.video, name: `${id}-video.mp4`, contentType: "video/mp4" }; }
    const scene = summary.scenePlan?.scenes.find((item) => item.id === sceneId); if (!scene || !scene.artwork.imageFingerprint || scene.artwork.imageFingerprint !== await validPngFingerprint(paths.image(scene.id))) throw new SummaryArtifactNotFoundError("Scene artwork is missing or damaged"); return { path: paths.image(scene.id), name: `${id}-${scene.id}.png`, contentType: "image/png" };
  }
}
