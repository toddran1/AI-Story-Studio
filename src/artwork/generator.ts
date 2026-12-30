import { prepareRoleCastDraft, bindSceneRoles, loadRoleAssignments, requireCurrentArtworkCast, requireVerifiedSceneRoles, scopeRoleContinuity, verifyRoleArtworkPrompt, type SceneCastRequest } from "../scenes/role-cast.js";
import { activeIdentityReveals, loadIdentityReveals, readRevealAlignment, scopeIdentityBible, showsHiddenIdentity, verifyNarrationReveal, verifySceneReveal } from "../story-bible/identity-reveals.js";
import { continuitySnapshot, type ContinuitySnapshot } from "../visual-canon/continuity-state.js";
import { prepareArtworkRepair, type ArtworkRepair } from "./repair.js";
import { rankVisualReferences } from "../visual-canon/reference-selection.js";
import { writeArtworkOutputManifest } from "./output-index-revision.js";
import { join } from "node:path";
import type { StyleReference } from "../domain/art-direction.js";
import { summaryPath } from "../summaries/service.js";
import { summarySchema } from "../summaries/types.js";
import { readFile } from "node:fs/promises";
import { Chapter, chapterSchema } from "../domain/chapter.js";
import { Story } from "../domain/story.js";
import { ArtworkError, ConfigurationError } from "../pipeline/errors.js";
import { atomicWrite, atomicWriteJson } from "../storage/atomic-write.js";
import { sceneImagePath, sceneVersionImagePath, sceneVersionProductionImagePath, storyPaths } from "../storage/paths.js";
import { exists, readJsonIfExists } from "../storage/story-files.js";
import { fingerprint } from "../utils/hash.js";
import { sceneContentFingerprint } from "../scenes/manifest.js";
import { sceneArtworkContentState } from "../scenes/editable-state.js";
import { loadCharacterVisualReferences } from "../scenes/visual-references.js";
import { artworkReviewSchema, ArtworkVersion, Scene, SceneManifest, sceneManifestSchema } from "../scenes/types.js";
import { ImageAspectRatio, ImageProvider, ImageReferenceImage } from "./provider.js";
import { artworkCompositionGuidance, resolveArtworkAspectRatio } from "./composition.js";
import { withRetry } from "../batch/retry.js";
import { retryConfigSchema } from "../batch/types.js";
import { loadVisualProfiles } from "../visual-canon/profiles.js";
import { loadStoryArtDirection, resolveActiveArtDirection } from "../visual-canon/art-direction.js";
import { resolveVisualCanonPrompt, ResolvedSceneVisualPrompt, MATURE_ARTWORK_STYLING, crowdIdentityDirection } from "../visual-canon/resolver.js";
import { renderSceneContinuity, resolveChapterVisualContinuity, VisualContinuityReferenceDecision } from "../visual-canon/continuity.js";
import { loadStoryBibleWithCanonicalOverlay } from "../story-bible/canonical.js";
import { assertImageModelCompatible, imageNativeTiers, MAX_REFERENCE_IMAGES, MAX_REFERENCE_IMAGE_BYTES, MAX_REFERENCE_TOTAL_BYTES, providerSupportsReferenceImages } from "./providers.js";
import { loadReferenceSheetImage } from "../visual-canon/reference-identity.js";
import { VisualReferenceImage } from "../domain/visual-profile.js";
import { stageFreshness, stalePrerequisiteWarning } from "../studio/artifact-state.js";
import { estimateNativeDimensions, imageDimensions, planResolution, qualityTierIndex, resolveTargetDimensions } from "./resolution.js";
import { ImageUpscaler, upscaleFingerprint } from "./upscaler.js";
import { createLocalUpscaler } from "./local-realesrgan.upscaler.js";
import { FfmpegLanczosUpscaler } from "./ffmpeg-lanczos.upscaler.js";
import { loadEnvironment } from "../config/env.js";
import { artworkPreflightBlockMessage, inspectArtworkVisualPreflight } from "../visual-canon/preflight.js";
import { enabledProductionScenes } from "../scenes/production.js";
import { sceneNarrationIssues } from "../scenes/narration-spans.js";

/** Reference images establish recognizable identity only. They must never
 * silently override temporary state described by the current scene. */
export const REFERENCE_USAGE_INSTRUCTION =
  "REFERENCE USAGE: Use each reference for its assigned design evidence. Preserve recognizable characters, established features and relevant geography. For each character, the approved primary reference governs facial structure, apparent age, build and signature hair. Apply secondary references only for their assigned role, such as expressions or wardrobe. When those sheets or previous frames differ, use the primary for identity. The selected Art Direction controls the rendering style. Translate stylized proportions, marks, surfaces and materials into the requested medium. Do not inherit a sheet's linework, rendering technique, background styling, palette treatment, lighting, or layout. Do not copy conflicting clothing, props, pose, expression, or temporary state. Follow CURRENT SHOT REQUIREMENTS and CURRENT VISUAL CONTINUITY for what is visible, worn, held or happening.";

// Bump when shared Visual Canon prompt semantics change. This intentionally
// makes old artwork eligible for regeneration without touching story text.
const VISUAL_CANON_ARTWORK_VERSION = "visual-canon-v5-reference-style-priority";

/** Keep the final instruction close to the provider request's end, where a
 * mixed cast and a strong single-person reference otherwise invite cloning. */
export function mixedCastIdentityPrompt(resolved: ResolvedSceneVisualPrompt, images: ImageReferenceImage[]): string {
  const characters = resolved.resolvedEntities.filter((entity) => entity.type === "character");
  const fallback = characters.filter((entity) => entity.groundingMode !== "approved_profile");
  const profiled = characters.filter((entity) => entity.groundingMode === "approved_profile");
  if (characters.length < 2 || !fallback.length || !profiled.length) return "";
  const referenced = profiled.filter((entity) => images.some((image) => image.sourceKind === "visual-profile" && image.entityId === entity.entityId));
  return [
    "FINAL CAST IDENTITY LOCK: Render each named character as a separate person with one distinct face and body. Do not duplicate a reference person as another cast member.",
    ...referenced.map((entity) => `${entity.name}: the supplied reference of ${entity.name} applies to this character only.`),
    ...fallback.map((entity) => `${entity.name}: use this character's Story Bible description and scene role. Give ${entity.name} a visibly different face, facial proportions, hairline, hairstyle, body silhouette, and clothing silhouette from ${profiled.map((item) => item.name).join(" and ")}, except where the scene explicitly establishes a shared trait or uniform. Any unspecified visual choices are scene-local, not persistent canon.`),
  ].join("\n");
}

/** Number references from the exact array sent to the provider. */
export function referenceAssignmentPrompt(resolved: ResolvedSceneVisualPrompt, images: ImageReferenceImage[]): string {
  const characters = resolved.resolvedEntities.filter((entity) => entity.type === "character");
  if (!images.length && characters.length < 2) return "";
  const lines = images.map((image, index) => image.sourceKind === "art-direction"
    ? `Reference image ${index + 1} is the approved style reference. Match its rendering medium, material shading and finish. Follow the selected Art Direction and current shot for lighting and palette. Do not copy its cast, clothing, setting, pose or composition.`
    : image.role === "repair-source"
    ? `Reference image ${index + 1} is the source frame to edit. Retain its relevant content and apply the current requested visual style.`
    : image.sourceKind === "visual-profile" && image.entityId
    ? resolved.resolvedEntities.some(entity => entity.entityId === image.entityId && entity.type !== "character")
      ? `Reference image ${index + 1} supplies design details for ${image.entityName} only. Use the selected Art Direction for its treatment in the current shot.`
      : `Reference image ${index + 1} depicts ${image.entityName} only; apply its identity traits only to ${image.entityName}.` +
        (image.role === "primary_reference"
          ? " Primary identity reference: preserve face, apparent age, build and signature hair in the requested style."
          : ` Supporting reference (${image.role ?? "general"}); defer to the primary for identity.`)
    : `Reference image ${index + 1} is a continuity reference for stable setting and design. Use the current shot for staging, pose, lighting, and effects.`);
  for (const character of characters) {
    const indexes = images.flatMap((image, index) => image.sourceKind === "visual-profile" && image.entityId === character.entityId ? [index + 1] : []);
    lines.push(`${character.name}: ${indexes.length ? `character reference image${indexes.length === 1 ? "" : "s"} ${indexes.join(", ")} only` : "no character reference image; use only their own Story Bible or approved profile description"}.`);
  }
  return `CHARACTER REFERENCE ASSIGNMENT:\n${lines.join("\n")}`;
}

export function composeReferencedScenePrompt(resolved: ResolvedSceneVisualPrompt, images: ImageReferenceImage[]) {
  const medium = resolved.renderingMedium;
  const style = medium && medium !== "Custom" ? `${medium}, as specified in STORY ART DIRECTION`
    : medium ? "the custom STORY ART DIRECTION" : "the style specified for the current shot";
  return [
    resolved.prompt,
    referenceAssignmentPrompt(resolved, images),
    images.some(image => image.role !== "repair-source") && REFERENCE_USAGE_INSTRUCTION,
    mixedCastIdentityPrompt(resolved, images),
    ...images.flatMap((image, index) => image.role === "composition-reference"
      ? [`Use image ${index + 1} only for camera placement, landmarks, and spacing. Follow the current shot for cast, appearance, action, props, and effects.`] : []),
    images.length && `FINAL RENDERING STYLE: Render the entire shot in ${style}. Redraw supplied designs in that visual language. A reference image or a style label in a profile does not select the rendering style.`,
  ].filter(Boolean).join("\n\n");
}

export function characterReferenceProvenance(images: ImageReferenceImage[]) {
  return images.flatMap((image, index) => image.sourceKind === "visual-profile" && image.entityId && image.referenceId
    ? [{ imageIndex: index + 1, entityId: image.entityId, entityName: image.entityName, referenceId: image.referenceId, role: image.role }]
    : []);
}

/** Derivative production assets are only derived when a final output
 * resolution is requested and upscaling is enabled. Generation fingerprints
 * never include these settings — originals stay reusable across resolution
 * changes. */
export function needsProductionDerivative(story: Story): boolean {
  return story.artwork.outputResolution !== "native" && story.artwork.upscaling !== "off";
}

export function resolveUpscaler(provided?: ImageUpscaler, engine: "ffmpeg-lanczos" | "local-realesrgan" = "ffmpeg-lanczos"): ImageUpscaler {
  return provided ?? (engine === "ffmpeg-lanczos" ? new FfmpegLanczosUpscaler() : createLocalUpscaler(loadEnvironment()));
}

/** Resolve the same chapter frame for image generation and production review. */
export async function loadChapterArtworkFrames(options: {
  root: string; story: Story; chapter: number; allowUnprofiledEntityIds?: string[]; dryRun?: boolean;
}, manifest: SceneManifest) {
  const paths = storyPaths(options.root, options.story.slug, options.chapter);
  const bible = await loadStoryBibleWithCanonicalOverlay(options.root, options.story.slug);

  const artDirectionConfig = await loadStoryArtDirection(options.root, options.story.slug);
  const visualProfiles = await loadVisualProfiles(options.root, options.story.slug);

  // Recompute-on-read visual continuity: manifest deltas + previous handoff +
  // manual overlay. Textual continuity joins the prompt; approved prior artwork
  // may join the reference images. Never blocks generation.
  const continuity = await resolveChapterVisualContinuity({
    root: options.root,
    slug: options.story.slug,
    chapter: options.chapter,
    manifest,
    contentFingerprints: Object.fromEntries(manifest.scenes.map((scene) => [scene.id, sceneContentFingerprint(scene)])),
  });
  const continuityByScene = new Map(continuity.resolved.perScene.map((entry) => [entry.sceneId, entry]));

  const reveals = await loadIdentityReveals(options.root, options.story.slug);
  const currentReveals = activeIdentityReveals(reveals, options.chapter);
  const revealNarration = reveals.length ? await readFile(paths.narration, "utf8") : "";
  verifyNarrationReveal(revealNarration, currentReveals, options.chapter);
  const revealAlignment = currentReveals.some(link => link.revealChapter === options.chapter)
    ? await readRevealAlignment(options.root, options.story.slug, options.chapter, revealNarration) : undefined;
  const roleAssignments = await loadRoleAssignments(options.root, options.story.slug);
  return (scene: Scene) => {
    const hidden = verifySceneReveal(scene, revealNarration, reveals, options.chapter, revealAlignment);
    const sceneBible = scopeIdentityBible(bible, hidden);
    const sceneProfiles = hidden.length
      ? Object.fromEntries(Object.entries(visualProfiles).filter(([id, profile]) => !showsHiddenIdentity({ id, profile }, hidden)))
      : visualProfiles;
    const castDraft = prepareRoleCastDraft(scene, sceneBible.canonicalEntities);
    const roleCast = bindSceneRoles(scene, sceneBible.canonicalEntities, roleAssignments, options.chapter);
    if (roleCast.unresolved.length) return { roleCast };
    const activePreset = resolveActiveArtDirection(artDirectionConfig, scene.overrides?.artDirectionPresetId);
    const inherited = continuityByScene.get(scene.id);
    const sceneContinuity = hidden.length ? undefined : roleCast.castFingerprint
      ? scopeRoleContinuity(inherited, roleCast.scene, sceneBible.canonicalEntities) : inherited;
    const continuityText = sceneContinuity ? renderSceneContinuity(sceneContinuity) : undefined;
    const resolved = resolveVisualCanonPrompt({
      scene: roleCast.scene,
      story: options.story,
      bible: sceneBible,
      artDirection: activePreset,
      visualProfiles: sceneProfiles,
      visualContinuity: continuityText,
      frameState: sceneContinuity?.endState,
      allowUnprofiledEntityIds: options.allowUnprofiledEntityIds,
      chapter: options.chapter,
      // Preflight reports missing form approvals before generation resolves the final prompt.
      onCreatureFormIssue: options.dryRun ? () => {} : undefined,
    });
    const verifyReveal = (prompt: string) => verifySceneReveal({ ...scene, visualPrompt: prompt }, revealNarration, reveals, options.chapter, revealAlignment);
    const verifyCastPrompt = (prompt: string) => verifyRoleArtworkPrompt(roleCast, sceneBible.canonicalEntities, prompt);
    return { activePreset, resolved, roleCast, castDraft, sceneContinuity, verifyReveal, verifyCastPrompt, sceneBible, hidden };
  };
}

export async function generateStoredArtwork(options: {
  root: string;
  story: Story;
  chapter: number;
  provider: ImageProvider;
  sceneId?: string;
  sceneIds?: string[];
  force?: boolean;
  repair?: ArtworkRepair;
  automaticReview?: boolean;
  /** Subscription runs retain intact approved frames unless explicitly forced. */
  reuseApprovedArtwork?: boolean;
  /** Explicit same-chapter frames for composition, keyed by target scene. */
  compositionReferences?: ReadonlyMap<string, { sceneId: string; versionNumber: number }>;
  dryRun?: boolean;
  /** Explicit, one-request fallback; never persisted by generation itself. */
  allowUnprofiledEntityIds?: string[];
  upscaler?: ImageUpscaler;
  onProgress?: (event: { type: string; chapter: number; scene?: string; index?: number; total?: number; warnings?: string[] }) => void;
}) {
  const paths = storyPaths(options.root, options.story.slug, options.chapter);
  const raw = await readJsonIfExists<SceneManifest>(paths.scenesManifest);
  if (!raw) throw new ArtworkError(`Chapter ${options.chapter} has no scene plan`);
  const manifest = sceneManifestSchema.parse(raw);
  const enabledScenes = enabledProductionScenes(manifest.scenes);
  if (!enabledScenes.length) throw new ArtworkError(`Chapter ${options.chapter} has no enabled scenes for artwork production`);
  const narrationIssue = sceneNarrationIssues(enabledScenes)[0];
  if (narrationIssue) throw new ArtworkError(`Chapter ${options.chapter} scene plan needs narration review. ${narrationIssue}`);

  if (options.provider.name !== options.story.artwork.provider) {
    throw new ArtworkError(
      `Artwork provider mismatch: story '${options.story.slug}' is configured for '${options.story.artwork.provider}' but the resolved provider is '${options.provider.name}'`
    );
  }
  assertImageModelCompatible(options.story.artwork.provider, options.story.artwork.model);

  const rawChapter = await readJsonIfExists<Chapter>(paths.chapterMeta);
  if (!rawChapter) throw new ArtworkError(`Chapter ${options.chapter} has no pipeline metadata`);
  const chapter = chapterSchema.parse(rawChapter);

  const warnings: string[] = [];
  if (stageFreshness(chapter, "scenePlanning") === "stale") warnings.push(stalePrerequisiteWarning("scenePlanning"));
  if (warnings.length) options.onProgress?.({ type: "artwork.prerequisites", chapter: options.chapter, warnings });

  // Migrate any legacy scenes without versions array
  const legacyMigrations = new Set<string>();
  for (const scene of enabledScenes) {
    if (scene.artwork.status === "complete" && (!scene.artwork.versions || scene.artwork.versions.length === 0)) {
      const v1: ArtworkVersion = {
        id: "v1",
        versionNumber: 1,
        sceneId: scene.id,
        imagePath: `${scene.id}-v1.png`,
        imageFingerprint: scene.artwork.imageFingerprint ?? "",
        createdAt: scene.artwork.generatedAt ?? new Date().toISOString(),
        provider: scene.artwork.provider ?? options.story.artwork.provider,
        model: scene.artwork.model ?? options.story.artwork.model,
        prompt: scene.artwork.prompt ?? scene.visualPrompt,
        promptFingerprint: scene.artwork.fingerprint ?? "",
        resolvedVisualProfileReferences: [],
        artDirectionFingerprint: "",
        settings: {
          quality: options.story.artwork.quality,
          size: options.story.artwork.size,
          aspectRatio: options.story.artwork.aspectRatio,
          outputFormat: options.story.artwork.outputFormat,
        },
        review: scene.artwork.review ?? "unreviewed",
      };
      scene.artwork.versions = [v1];
      legacyMigrations.add(scene.id);
      if (scene.artwork.review === "approved") {
        scene.artwork.approvedVersionId = "v1";
      }
    }
  }

  if (options.sceneId && options.sceneIds) throw new ArtworkError("Choose either one scene or a scene selection");
  const requested = options.sceneIds ? new Set(options.sceneIds) : undefined;
  const requestedScenes = options.sceneId ? manifest.scenes.filter((scene) => scene.id === options.sceneId) : requested ? manifest.scenes.filter((scene) => requested.has(scene.id)) : manifest.scenes;
  if (options.sceneId && !requestedScenes.length) throw new ArtworkError(`Scene '${options.sceneId}' was not found`);
  if (requested && requestedScenes.length !== requested.size) throw new ArtworkError("One or more selected scenes were not found");
  const skippedDisabledSceneIds = requestedScenes.filter((scene) => scene.disabled).map((scene) => scene.id);
  const selected = enabledProductionScenes(requestedScenes);
  const resolveFrame = await loadChapterArtworkFrames(options, manifest);
  if (skippedDisabledSceneIds.length) warnings.push(`Skipped disabled scene${skippedDisabledSceneIds.length === 1 ? "" : "s"}: ${skippedDisabledSceneIds.join(", ")}`);

  if (options.repair && (!options.sceneId || options.sceneIds)) throw new ArtworkError("Targeted repair requires exactly one scene");
  const candidates: Array<{
    scene: Scene;
    resolved: ResolvedSceneVisualPrompt;
    refs: Awaited<ReturnType<typeof loadCharacterVisualReferences>>;
    continuityReference?: VisualContinuityReferenceDecision;
    continuitySnapshot?: ContinuitySnapshot;
    loadedReferences: SceneReferencePayload;
    inputFingerprint: string;
    castFingerprint?: string;
    verifyCastPrompt: (prompt: string) => void;
    verifyReveal: (prompt: string) => void;
  }> = [];

  const needsCastReview = new Map<string, readonly SceneCastRequest[]>();
  for (const scene of selected) {
    const frame = resolveFrame(scene);
    if (!frame.resolved) {
      if (!options.dryRun) requireVerifiedSceneRoles(scene, frame.roleCast.unresolved, options.chapter, frame.roleCast.requests);
      needsCastReview.set(scene.id, frame.roleCast.requests);
      continue;
    }
    const actualImageFingerprint = await validPngFingerprint(
      sceneImagePath(options.root, options.story.slug, options.chapter, scene.id)
    );
    const validFile = Boolean(actualImageFingerprint && actualImageFingerprint === scene.artwork.imageFingerprint);
    const pending = scene.artwork.versions.at(-1);
    const pendingReview = options.automaticReview && !options.repair && pending?.automaticReviewPending && pending.review === "unreviewed";
    if (options.reuseApprovedArtwork && !options.force && !pendingReview && validFile &&
        scene.artwork.status === "complete" && scene.artwork.review === "approved" &&
        backingArtworkVersion(scene)?.review === "approved" &&
        frame.roleCast.castFingerprint === backingArtworkVersion(scene)?.provenance?.castFingerprint) continue;
    const { resolved, roleCast, castDraft, sceneContinuity, verifyCastPrompt, verifyReveal } = frame;
    const continuityReference = sceneContinuity?.referenceDecision?.used ? sceneContinuity.referenceDecision : undefined;
    const refs = await loadCharacterVisualReferences(options.root, options.story.slug, castDraft.characters);
    verifyReveal(resolved.prompt);
    const composition = options.compositionReferences?.get(scene.id);
    const loadedReferences = await loadSceneReferenceImages(options.root, options.story, resolved,
      composition ? undefined : sceneContinuity?.referenceDecision, options.chapter);
    if (composition && !resolved.hasOffscreenCast) {
      const version = manifest.scenes.find(source => source.id === composition.sceneId)?.artwork.versions
        .find(source => source.versionNumber === composition.versionNumber);
      if (!version || !providerSupportsReferenceImages(options.story.artwork.provider, options.story.artwork.model)) {
        throw new ArtworkError(`Composition reference unavailable for ${scene.id}`);
      }
      const data = await readFile(sceneVersionImagePath(options.root, options.story.slug, options.chapter, composition.sceneId, composition.versionNumber));
      validatePng(data);
      if (data.length > MAX_REFERENCE_IMAGE_BYTES || fingerprint(data.toString("base64")) !== version.imageFingerprint) {
        throw new ArtworkError(`Composition reference is oversized or changed for ${scene.id}`);
      }
      const images = loadedReferences.images;
      const dropPriority = (image: ImageReferenceImage) => image.sourceKind !== "visual-profile";
      while (images.length >= MAX_REFERENCE_IMAGES || images.reduce((bytes, image) => bytes + image.data.length, data.length) > MAX_REFERENCE_TOTAL_BYTES) {
        const index = images.findIndex(dropPriority);
        images.splice(index < 0 ? images.length - 1 : index, 1);
      }
      images.push({ data, mimeType: "image/png", role: "composition-reference", sourceKind: "continuity",
        referenceId: `${composition.sceneId}-v${composition.versionNumber}` });
      loadedReferences.available += 1;
      loadedReferences.mode = "images";
    }

    const inputFingerprint = artworkFingerprint(
      scene,
      [...refs.map((ref) => ref.fingerprint), ...(continuityReference?.imageFingerprint ? [continuityReference.imageFingerprint] : [])],
      options.story,
      options.provider.version,
      {
        artDirectionFingerprint: resolved.artDirectionFingerprint,
        entityVisualFingerprints: resolved.entityVisualFingerprints,
        sceneDirectionFingerprint: resolved.sceneDirectionFingerprint,
        resolvedPromptFingerprint: resolved.resolvedPromptFingerprint,
        visualContinuityFingerprint: resolved.visualContinuityFingerprint,
        referenceInputs: loadedReferences.images.map((image) => ({ sourceKind: image.sourceKind, entityId: image.entityId, entityName: image.entityName, referenceId: image.referenceId, role: image.role, bytes: fingerprint(image.data.toString("base64")) })),
      }
    );

    if (pendingReview && pending.promptFingerprint === inputFingerprint && await validPngFingerprint(
          sceneVersionImagePath(options.root, options.story.slug, options.chapter, scene.id, pending.versionNumber)
        ) === pending.imageFingerprint) continue;
    const needs =
      pendingReview || options.force ||
      scene.artwork.status !== "complete" ||
      !validFile ||
      scene.artwork.fingerprint !== inputFingerprint ||
      roleCast.castFingerprint !== backingArtworkVersion(scene)?.provenance?.castFingerprint ||
      ["needs-regeneration", "rejected"].includes(scene.artwork.review);

    if (needs) {
      verifyCastPrompt(resolved.prompt);
      if (options.repair) verifyCastPrompt(options.repair.instruction);
      candidates.push({ scene, resolved, refs, continuityReference: sceneContinuity?.referenceDecision, continuitySnapshot: sceneContinuity && continuitySnapshot(sceneContinuity), loadedReferences, inputFingerprint, castFingerprint: roleCast.castFingerprint, verifyCastPrompt, verifyReveal });
    }
  }

  // Revalidate at the spend boundary, but only for scenes that will actually
  // call an image provider. Reused artwork never needs a new profile decision.
  const preflight = await inspectArtworkVisualPreflight({
    root: options.root,
    slug: options.story.slug,
    chapters: [options.chapter],
    sceneIds: [...candidates.map((candidate) => candidate.scene.id), ...needsCastReview.keys()],
    castRequests: needsCastReview,
    allowUnprofiledEntityIds: options.allowUnprofiledEntityIds,
  });
  if (!preflight.ready && !options.dryRun) {
    throw new ArtworkError(artworkPreflightBlockMessage(preflight));
  }

  if (options.dryRun) {
    return {
      dryRun: true,
      chapter: options.chapter,
      provider: options.story.artwork.provider,
      model: options.story.artwork.model,
      planned: manifest.scenes.length,
      enabled: enabledScenes.length,
      selected: selected.length,
      imagesToGenerate: candidates.length,
      candidateFingerprints: candidates.map(item => ({ sceneId: item.scene.id, inputFingerprint: item.inputFingerprint })),
      sceneIds: candidates.map((item) => item.scene.id),
      skippedDisabledSceneIds,
      warnings,
      preflight,
    };
  }

  // Preserve legacy originals before any candidate can replace the canonical
  // image. Dry runs above remain read-only.
  for (const scene of enabledScenes.filter(scene => legacyMigrations.has(scene.id))) {
    const path = sceneVersionImagePath(options.root,options.story.slug,options.chapter,scene.id,1);
    const source = sceneImagePath(options.root,options.story.slug,options.chapter,scene.id);
    const actual = await validPngFingerprint(source);
    if (actual && actual === scene.artwork.imageFingerprint) {
      if (!(await exists(path))) await atomicWrite(path,await readFile(source));
      else if (await validPngFingerprint(path) !== actual) throw new ArtworkError(`Legacy original conflicts with saved version 1 for ${scene.id}; retain both files and review before generating.`);
    }
  }

  // Derivative freshness is per-version: scenes whose ORIGINALS are reused
  // still get stale/missing production derivatives rebuilt from those
  // originals (no provider calls).
  const candidateSceneIds = new Set(candidates.map((item) => item.scene.id));
  const upscaler = needsProductionDerivative(options.story) ? resolveUpscaler(options.upscaler, options.story.artwork.upscaler) : undefined;
  let derivativesChanged = false;
  for (const scene of selected) {
    if (candidateSceneIds.has(scene.id) || scene.artwork.status !== "complete") continue;
    const version = backingArtworkVersion(scene);
    if (!version) continue;
    const changed = await ensureVersionProductionAsset({
      root: options.root, story: options.story, chapter: options.chapter,
      sceneId: scene.id, version, upscaler, warnings,
    });
    const synced = await syncCanonicalSceneImage(options.root, options.story, options.chapter, scene);
    derivativesChanged = derivativesChanged || changed || synced;
  }
  if (derivativesChanged) {
    manifest.updatedAt = new Date().toISOString();
    await writeArtworkOutputManifest(options.root, options.story.slug, options.chapter, manifest);
    chapter.stages.video = { status: "pending" };
    chapter.video = undefined;
    await persistChapter(paths.chapterMeta, chapter);
  }

  if (!candidates.length) {
    const remaining = options.sceneId || options.sceneIds ? await generateStoredArtwork({ ...options, sceneId: undefined, sceneIds: undefined, force: false, repair: undefined, dryRun: true, onProgress: undefined }) : undefined;
    const allGenerated = enabledScenes.every((scene) => scene.artwork.status === "complete");
    if (options.dryRun) return { dryRun: true as const, chapter: options.chapter, provider: options.story.artwork.provider, model: options.story.artwork.model, planned: manifest.scenes.length, enabled: enabledScenes.length, selected: selected.length, imagesToGenerate: 0, sceneIds: [], skippedDisabledSceneIds, warnings, preflight };
    chapter.stages.artwork = {
      ...chapter.stages.artwork,
      status: allGenerated && (!remaining || remaining.imagesToGenerate === 0 && remaining.preflight?.ready) ? "complete" : "pending",
      error: artworkCompletionIssue(allGenerated, remaining),
      outputFingerprint: fingerprint(enabledScenes.map((scene) => ({ id: scene.id, fingerprint: scene.artwork.fingerprint, imageFingerprint: scene.artwork.imageFingerprint, review: scene.artwork.review, approvedVersionId: scene.artwork.approvedVersionId }))),
      completedAt: new Date().toISOString(),
    };
    chapter.scenes = { total: manifest.scenes.length, generated: manifest.scenes.filter((scene) => scene.artwork.status === "complete").length, approved: manifest.scenes.filter((scene) => scene.artwork.review === "approved").length };
    await persistChapter(paths.chapterMeta, chapter);
    return { dryRun: false as const, chapter: options.chapter, planned: manifest.scenes.length, enabled: enabledScenes.length, selected: selected.length, imagesToGenerate: 0, generated: 0, reused: selected.length, skippedDisabledSceneIds, warnings };
  }

  await options.provider.validateConfiguration();
  const started = Date.now();
  chapter.stages.artwork = {
    status: "running",
    provider: options.story.artwork.provider,
    model: options.story.artwork.model,
    fingerprint: fingerprint({
      manifest: manifest.planningFingerprint,
      manualRevision: manifest.manualRevision,
      settings: options.story.artwork,
    }),
    startedAt: new Date().toISOString(),
  };
  await persistChapter(paths.chapterMeta, chapter);

  let generated = 0;
  let reused = selected.length - candidates.length;

  for (let index = 0; index < candidates.length; index++) {
    const item = candidates[index]!;
    const retainedArtwork = item.scene.artwork.status === "complete" && (item.scene.artwork.approvedVersionId || item.scene.artwork.manuallyEdited || item.scene.artwork.review === "approved") ? structuredClone(item.scene.artwork) : undefined;
    item.scene.artwork = retainedArtwork ? { ...item.scene.artwork, error: undefined } : {
      ...item.scene.artwork,
      status: "running",
      provider: options.provider.name,
      model: options.story.artwork.model,
      fingerprint: item.inputFingerprint,
      error: undefined,
    };
    manifest.updatedAt = new Date().toISOString();
    await writeArtworkOutputManifest(options.root, options.story.slug, options.chapter, manifest);

    options.onProgress?.({
      type: "artwork.scene.started",
      chapter: options.chapter,
      scene: item.scene.id,
      index: index + 1,
      total: candidates.length,
    });

    try {
      const references = item.loadedReferences;
      const composePrompt = (images: ImageReferenceImage[]) => composeReferencedScenePrompt(item.resolved, images);
      let referenceImages = references.images;
      let providerPrompt: string;
      if (options.repair) {
        const version = item.scene.artwork.versions.find(v => v.id === options.repair!.sourceVersionId);
        if (!version) throw new ArtworkError("Repair source artwork version was not found");
        requireCurrentArtworkCast(item.scene, item.castFingerprint, version.provenance?.castFingerprint);
        const repair = await prepareArtworkRepair(options.story, options.provider, sceneVersionImagePath(options.root, options.story.slug, options.chapter, item.scene.id, version.versionNumber), options.repair, referenceImages, composePrompt, item.resolved.hasOffscreenCast);
        providerPrompt = repair.prompt; referenceImages = repair.references;
      } else providerPrompt = composePrompt(referenceImages);
      item.verifyCastPrompt(providerPrompt);
      item.verifyReveal(providerPrompt);
      const result = await generateSceneImage(options.provider, options.story, providerPrompt, {
        negativePrompt: item.resolved.negativePrompt || undefined,
        referenceImages,
      });
      const imageFingerprint = fingerprint(result.data.toString("base64"));
      const returnedDimensions = result.width && result.height ? { width: result.width, height: result.height } : imageDimensions(result.data);

      // Determine next version number
      const existingVersions = item.scene.artwork.versions ?? [];
      const nextVersionNumber =
        existingVersions.length > 0 ? Math.max(...existingVersions.map((v) => v.versionNumber), 0) + 1 : 1;
      const versionId = `v${nextVersionNumber}`;

      // Write version-specific file (the immutable ORIGINAL provider image)
      const versionImagePath = sceneVersionImagePath(
        options.root,
        options.story.slug,
        options.chapter,
        item.scene.id,
        nextVersionNumber
      );
      await atomicWrite(versionImagePath, result.data);

      // Create new artwork version record
      const newVersion: ArtworkVersion = {
        id: versionId,
        versionNumber: nextVersionNumber,
        sceneId: item.scene.id,
        imagePath: `${item.scene.id}-v${nextVersionNumber}.png`,
        imageFingerprint,
        createdAt: new Date().toISOString(),
        provider: options.provider.name,
        model: options.story.artwork.model,
        prompt: result.submittedPrompt ?? providerPrompt,
        promptFingerprint: item.inputFingerprint,
        resolvedVisualProfileReferences: item.resolved.resolvedEntities.filter((e) => e.hasApprovedProfile).map((e) => ({
          entityId: e.entityId,
          name: e.name,
          role: e.type,
        })),
        artDirectionFingerprint: item.resolved.artDirectionFingerprint,
        settings: {
          quality: options.story.artwork.quality,
          size: options.story.artwork.size,
          aspectRatio: options.story.artwork.aspectRatio,
          outputFormat: options.story.artwork.outputFormat,
        },
        ...(returnedDimensions
          ? { original: { ...returnedDimensions, fingerprint: imageFingerprint, provider: options.provider.name, model: options.story.artwork.model } }
          : {}),
        provenance: {
          ...(options.repair ? { repair: options.repair } : {}),
          ...(item.castFingerprint ? { castFingerprint: item.castFingerprint } : {}),
          referencesUsed: referenceImages.length ? "images" : references.mode,
          referenceImageCount: referenceImages.length,
          availableReferenceCount: references.available + Number(Boolean(options.repair)),
          continuityReference: sentContinuityReference(references.continuityReference, referenceImages),
          continuitySnapshot: item.continuitySnapshot,
          characterReferences: characterReferenceProvenance(referenceImages),
          visualGrounding: item.resolved.resolvedEntities.map((entity) => ({ entityId: entity.entityId, name: entity.name, mode: entity.groundingMode, appearanceEra: entity.appearanceEra })),
        },
        review: "unreviewed",
        automaticReviewPending: options.automaticReview || undefined,
      };

      // Derive the production asset (upscaled/normalized derivative) from the
      // preserved original. Never fails generation: an unavailable or failed
      // upscaler leaves the original as the production asset with a warning.
      await ensureVersionProductionAsset({
        root: options.root, story: options.story, chapter: options.chapter,
        sceneId: item.scene.id, version: newVersion, upscaler, warnings,
      });

      item.scene.artwork.versions = [...existingVersions, newVersion];
      item.scene.artwork.status = "complete";

      // Accepted manual or approved production artwork stays selected.
      if (!retainedArtwork) {
        const asset = await bestProductionAsset(options.root, options.story, options.chapter, item.scene.id, newVersion);
        const standardImagePath = sceneImagePath(options.root, options.story.slug, options.chapter, item.scene.id);
        await atomicWrite(standardImagePath, await readFile(asset.path));
        item.scene.artwork.review = "unreviewed";
        item.scene.artwork.provider = options.provider.name;
        item.scene.artwork.model = options.story.artwork.model;
        item.scene.artwork.fingerprint = item.inputFingerprint;
        item.scene.artwork.imageFingerprint = asset.fingerprint;
        item.scene.artwork.generatedAt = new Date().toISOString();
      }

      generated++;
      options.onProgress?.({
        type: "artwork.scene.completed",
        chapter: options.chapter,
        scene: item.scene.id,
        index: index + 1,
        total: candidates.length,
      });
    } catch (error) {
      item.scene.artwork = {
        ...(retainedArtwork ?? item.scene.artwork),
        status: retainedArtwork?.status ?? "failed",
        review: retainedArtwork?.review ?? "needs-regeneration",
        error: error instanceof Error ? error.message : String(error),
      };
      await writeArtworkOutputManifest(options.root, options.story.slug, options.chapter, manifest);
      chapter.stages.artwork = {
        ...chapter.stages.artwork,
        status: "failed",
        durationMs: Date.now() - started,
        error: { message: `${item.scene.id}: ${item.scene.artwork.error}` },
      };
      await persistChapter(paths.chapterMeta, chapter);
      throw new ArtworkError(`Artwork generation failed for ${item.scene.id}: ${item.scene.artwork.error}`, {
        cause: error,
      });
    }
    await writeArtworkOutputManifest(options.root, options.story.slug, options.chapter, manifest);
  }

  const outputFingerprint = fingerprint(
    enabledScenes.map((scene) => ({
      id: scene.id,
      fingerprint: scene.artwork.fingerprint,
      imageFingerprint: scene.artwork.imageFingerprint,
      review: scene.artwork.review,
      approvedVersionId: scene.artwork.approvedVersionId,
    }))
  );
  const allGenerated = enabledScenes.every((scene) => scene.artwork.status === "complete");
  // A selected-scene job must not mark the whole chapter current while other
  // scenes still have changed inputs. Reuse the same provider-free candidate
  // calculation used by Estimate Images, after the selected images are saved.
  const remaining = options.sceneId || options.sceneIds ? await generateStoredArtwork({ ...options, sceneId: undefined, sceneIds: undefined, force: false, repair: undefined, dryRun: true, onProgress: undefined }) : undefined;
  chapter.stages.artwork = {
    ...chapter.stages.artwork,
    status: allGenerated && (!remaining || remaining.imagesToGenerate === 0 && remaining.preflight?.ready) ? "complete" : "pending",
    error: artworkCompletionIssue(allGenerated, remaining),
    outputFingerprint,
    completedAt: new Date().toISOString(),
    durationMs: Date.now() - started,
    usage: { requests: generated },
  };
  chapter.scenes = {
    total: manifest.scenes.length,
    generated: manifest.scenes.filter((scene) => scene.artwork.status === "complete").length,
    approved: manifest.scenes.filter((scene) => scene.artwork.review === "approved").length,
  };
  if (generated) {
    chapter.stages.video = { status: "pending" };
    chapter.video = undefined;
  }
  await persistChapter(paths.chapterMeta, chapter);
  return {
    dryRun: false,
    chapter: options.chapter,
    planned: manifest.scenes.length,
    enabled: enabledScenes.length,
    selected: selected.length,
    imagesToGenerate: candidates.length,
    generated,
    reused,
    skippedDisabledSceneIds,
    warnings,
  };
}

function artworkCompletionIssue(allGenerated: boolean, remaining?: {
  sceneIds?: string[];
  preflight?: Awaited<ReturnType<typeof inspectArtworkVisualPreflight>>;
}) {
  const issues: string[] = [];
  if (!allGenerated) issues.push("Some enabled scenes are missing completed artwork.");
  if (remaining?.sceneIds?.length) issues.push(`Scenes with outstanding generation: ${remaining.sceneIds.join(", ")}.`);
  if (remaining?.preflight && !remaining.preflight.ready) issues.push(artworkPreflightBlockMessage(remaining.preflight));
  return issues.length ? { message: issues.join(" ") } : undefined;
}

export async function reviewStoredArtworkVersion(options: {
  root: string;
  story: Story;
  chapter: number;
  sceneId: string;
  versionId: string;
  review?: "approved" | "unreviewed" | "rejected" | "needs-regeneration";
}) {
  const reviewAction = options.review ?? "approved";
  const paths = storyPaths(options.root, options.story.slug, options.chapter);
  const raw = await readJsonIfExists<SceneManifest>(paths.scenesManifest);
  if (!raw) throw new ArtworkError(`Chapter ${options.chapter} has no scene plan`);
  const manifest = sceneManifestSchema.parse(raw);
  const scene = manifest.scenes.find((item) => item.id === options.sceneId);
  if (!scene) throw new ArtworkError(`Scene '${options.sceneId}' was not found`);

  const version = scene.artwork.versions.find((v) => v.id === options.versionId);
  if (!version) throw new ArtworkError(`Artwork version '${options.versionId}' was not found for scene '${options.sceneId}'`);

  if (reviewAction === "approved") {
    // Locate the version image file
    let versionPath = sceneVersionImagePath(options.root, options.story.slug, options.chapter, scene.id, version.versionNumber);
    let versionFileExists = await exists(versionPath);
    if (!versionFileExists) {
      // Check if legacy imagePath can be found
      const fallbackPath = sceneImagePath(options.root, options.story.slug, options.chapter, scene.id);
      if (await exists(fallbackPath)) {
        versionPath = fallbackPath;
        versionFileExists = true;
      }
    }
    if (!versionFileExists) {
      throw new ArtworkError("Version image file does not exist on disk");
    }

    const actualFingerprint = await validPngFingerprint(versionPath);
    if (!actualFingerprint || (version.imageFingerprint && actualFingerprint !== version.imageFingerprint)) {
      throw new ArtworkError("Only intact, successfully generated artwork can be approved");
    }

    selectApprovedArtworkVersion(scene.artwork.versions, version);
    scene.artwork.approvedVersionId = options.versionId;
    scene.artwork.review = "approved";
    scene.artwork.status = "complete";
    scene.artwork.error = undefined;
    // Sync the approved version's best production asset to sceneImagePath
    // (${sceneId}.png) for downstream video.
    await syncCanonicalSceneImageForPaths({
      story: options.story,
      scene,
      originalPath: versionPath,
      productionPath: sceneVersionProductionImagePath(options.root, options.story.slug, options.chapter, scene.id, version.versionNumber),
      standardImagePath: sceneImagePath(options.root, options.story.slug, options.chapter, scene.id),
    });
    scene.artwork.fingerprint = version.promptFingerprint;
    scene.artwork.provider = version.provider;
    scene.artwork.model = version.model;
    scene.artwork.generatedAt = version.createdAt;
  } else {
    // Unapproving or marking needs-regeneration
    version.automaticReviewPending = undefined;
    version.review = reviewAction;
    version.previouslyApproved = undefined;
    if (scene.artwork.approvedVersionId === options.versionId) {
      scene.artwork.approvedVersionId = undefined;
      scene.artwork.review = reviewAction;
    }
  }

  manifest.updatedAt = new Date().toISOString();
  await writeArtworkOutputManifest(options.root, options.story.slug, options.chapter, manifest);

  const chapterRaw = await readJsonIfExists<Chapter>(paths.chapterMeta);
  if (chapterRaw) {
    const chapter = chapterSchema.parse(chapterRaw);
    chapter.scenes = {
      total: manifest.scenes.length,
      generated: manifest.scenes.filter((item) => item.artwork.status === "complete").length,
      approved: manifest.scenes.filter((item) => item.artwork.review === "approved").length,
    };
    chapter.stages.video = { status: "pending" };
    chapter.video = undefined;
    await persistChapter(paths.chapterMeta, chapter);
  }

  return manifest;
}

export async function reviewStoredArtwork(options: {
  root: string;
  story: Story;
  chapter: number;
  sceneId: string;
  review: unknown;
}) {
  const review = artworkReviewSchema.parse(options.review);
  const paths = storyPaths(options.root, options.story.slug, options.chapter);
  const raw = await readJsonIfExists<SceneManifest>(paths.scenesManifest);
  if (!raw) throw new ArtworkError(`Chapter ${options.chapter} has no scene plan`);
  const manifest = sceneManifestSchema.parse(raw);
  const scene = manifest.scenes.find((item) => item.id === options.sceneId);
  if (!scene) throw new ArtworkError(`Scene '${options.sceneId}' was not found`);

  if (review === "approved") {
    const actual = await validPngFingerprint(
      sceneImagePath(options.root, options.story.slug, options.chapter, scene.id)
    );
    if (scene.artwork.status !== "complete" || !actual || (scene.artwork.imageFingerprint && actual !== scene.artwork.imageFingerprint)) {
      throw new ArtworkError("Only intact, successfully generated artwork can be approved");
    }

    // If versions exist, approve the approvedVersionId or the latest version
    if (scene.artwork.versions && scene.artwork.versions.length > 0) {
      const targetVersionId = scene.artwork.approvedVersionId ?? scene.artwork.versions[scene.artwork.versions.length - 1]!.id;
      return reviewStoredArtworkVersion({
        root: options.root,
        story: options.story,
        chapter: options.chapter,
        sceneId: options.sceneId,
        versionId: targetVersionId,
        review: "approved",
      });
    }
  }

  scene.artwork.review = review;
  if (review !== "approved") {
    const approved = scene.artwork.versions.find(item => item.id === scene.artwork.approvedVersionId);
    if (approved) {
      approved.review = review;
      approved.previouslyApproved = undefined;
    }
    scene.artwork.approvedVersionId = undefined;
  }
  manifest.updatedAt = new Date().toISOString();
  await writeArtworkOutputManifest(options.root, options.story.slug, options.chapter, manifest);

  const chapterRaw = await readJsonIfExists<Chapter>(paths.chapterMeta);
  if (chapterRaw) {
    const chapter = chapterSchema.parse(chapterRaw);
    chapter.scenes = {
      total: manifest.scenes.length,
      generated: manifest.scenes.filter((item) => item.artwork.status === "complete").length,
      approved: manifest.scenes.filter((item) => item.artwork.review === "approved").length,
    };
    chapter.stages.video = { status: "pending" };
    chapter.video = undefined;
    await persistChapter(paths.chapterMeta, chapter);
  }
  return manifest;
}

export function artworkFingerprint(
  scene: Scene,
  visualReferenceFingerprints: string[],
  story: Story,
  providerVersion: string,
  extra?: {
    artDirectionFingerprint?: string;
    entityVisualFingerprints?: Record<string, string>;
    sceneDirectionFingerprint?: string;
    resolvedPromptFingerprint?: string;
    visualContinuityFingerprint?: string;
    referenceInputs?: Array<{ sourceKind?: string; entityId?: string; entityName?: string; referenceId?: string; role?: string; bytes: string }>;
  }
) {
  const artDirectionFingerprint =
    extra?.artDirectionFingerprint ??
    (scene.artwork.versions?.length
      ? scene.artwork.versions[scene.artwork.versions.length - 1]?.artDirectionFingerprint
      : undefined);

  return fingerprint({
    scene: sceneArtworkContentState(scene),
    visualReferenceFingerprints,
    style: story.artwork.stylePrompt,
    adultContent: story.artwork.adultContent,
    aspectRatio: story.artwork.aspectRatio,
    quality: story.artwork.quality,
    size: story.artwork.size,
    outputFormat: story.artwork.outputFormat,
    provider: story.artwork.provider,
    model: story.artwork.model,
    providerVersion,
    visualCanonArtworkVersion: VISUAL_CANON_ARTWORK_VERSION,
    ...(crowdIdentityDirection(scene) ? { crowdIdentity: crowdIdentityDirection(scene) } : {}),
    ...(extra?.referenceInputs?.length ? { referenceInputs: extra.referenceInputs } : {}),
    ...(artDirectionFingerprint ? { artDirectionFingerprint } : {}),
    ...(extra?.entityVisualFingerprints && Object.keys(extra.entityVisualFingerprints).length > 0
      ? { entityVisualFingerprints: extra.entityVisualFingerprints }
      : {}),
    ...(extra?.visualContinuityFingerprint ? { visualContinuityFingerprint: extra.visualContinuityFingerprint } : {}),
    ...(extra?.resolvedPromptFingerprint ? { resolvedPromptFingerprint: extra.resolvedPromptFingerprint } : {}),
  });
}

export function artworkPrompt(
  scene: Scene,
  refs: Array<{ name: string; description: string }>,
  style: string,
  size: string,
  aspectRatio?: ImageAspectRatio,
  adultContent = false
) {
  const resolvedRatio = resolveArtworkAspectRatio({
    artwork: { aspectRatio, size },
  });
  return [
    `STORY-WIDE ART DIRECTION: ${style}`,
    adultContent ? MATURE_ARTWORK_STYLING : "",
    `SCENE: ${scene.visualPrompt}`,
    `SUMMARY: ${scene.summary}`,
    scene.location ? `LOCATION: ${scene.location}` : "",
    scene.characters.length ? `CHARACTERS: ${scene.characters.join(", ")}` : "",
    ...refs.map((ref) => `CANONICAL VISUAL REFERENCE — ${ref.name}: ${ref.description}`),
    artworkCompositionGuidance(resolvedRatio),
    `Create one polished still illustration. No text, captions, speech bubbles, logos, or watermarks.`,
  ]
    .filter(Boolean)
    .join("\n");
}

export async function generateSceneImage(
  provider: ImageProvider,
  story: Story,
  prompt: string,
  extras?: { negativePrompt?: string; referenceImages?: ImageReferenceImage[] }
) {
  const result = await withRetry(
    () =>
      provider.generate({
        model: story.artwork.model,
        prompt,
        negativePrompt: extras?.negativePrompt,
        aspectRatio: story.artwork.aspectRatio,
        quality: story.artwork.quality,
        size: story.artwork.size,
        outputFormat: story.artwork.outputFormat,
        referenceImages: extras?.referenceImages,
      }),
    retryConfigSchema.parse({})
  );
  validatePng(result.data);
  return result;
}

type ContinuityReferenceProvenance = { kind: "previous-scene" | "previous-chapter" | "none"; used: boolean; reason?: string };
export function sentContinuityReference<T extends { used: boolean; reason?: string }>(reference: T, images: ImageReferenceImage[]): T {
  return reference.used && !images.some(image => image.sourceKind === "continuity" && image.role !== "repair-source")
    ? { ...reference, used: false, reason: "Previous-frame reference did not fit the repair image budget." }
    : reference;
}
type SceneReferencePayload = { images: ImageReferenceImage[]; available: number; mode: "images" | "text-only" | "none"; continuityReference: ContinuityReferenceProvenance };

export type VisualProfileReferencePayload = {
  images: ImageReferenceImage[];
  available: number;
  mode: "images" | "text-only" | "none";
  loadedEntityIds: string[];
  loadedReferenceIds: string[];
  referenceFingerprints: string[];
  unavailableReferenceIds?: string[];
};

/** Keep style anchors eligible when the scene switches its production version. */
export function selectApprovedArtworkVersion(versions: ArtworkVersion[], selected: ArtworkVersion) {
  for (const version of versions) {
    if (version.id === selected.id) {
      version.review = "approved";
      version.automaticReviewPending = undefined;
    }
    else if (version.review === "approved") {
      version.previouslyApproved = true;
      version.review = "unreviewed";
    }
  }
}

export async function loadApprovedStyleReference(root: string, slug: string, style: StyleReference) {
  let scenes: Scene[] | undefined;
  let path: string;
  if ("chapter" in style) {
    const manifest = sceneManifestSchema.safeParse(await readJsonIfExists(storyPaths(root, slug, style.chapter).scenesManifest));
    scenes = manifest.success ? manifest.data.scenes : undefined;
    path = sceneVersionImagePath(root, slug, style.chapter, style.sceneId, style.versionNumber);
  } else {
    const record = summaryPath(root, slug, style.summaryId);
    const summary = summarySchema.safeParse(await readJsonIfExists(record));
    scenes = summary.success ? summary.data.scenePlan?.scenes : undefined;
    path = join(record.slice(0, -5), "artwork", `${style.sceneId}-v${style.versionNumber}.png`);
  }
  const version = scenes?.find(scene => scene.id === style.sceneId)?.artwork.versions
    .find(version => version.versionNumber === style.versionNumber &&
      (version.review === "approved" || (version.review === "unreviewed" && version.previouslyApproved)));
  if (!version) return undefined;
  const data = await readFile(path).catch(error => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  });
  if (!data?.length || data.length > MAX_REFERENCE_IMAGE_BYTES || fingerprint(data.toString("base64")) !== version.imageFingerprint) return undefined;
  return { data, imageFingerprint: version.imageFingerprint };
}

/** Shared, approved-only Visual Profile reference loader. Summary artwork uses
 * the same reference eligibility and byte limits as chapter artwork. */
export async function loadApprovedVisualProfileReferences(root: string, story: Story, resolved: ResolvedSceneVisualPrompt, options: { imageInputsSupported?: boolean; maxImages?: number; includeStyle?: boolean } = {}): Promise<VisualProfileReferencePayload> {
  const byEntity: Array<Array<{ reference: VisualReferenceImage; entityName: string }>> = [];
  for (const entity of resolved.resolvedEntities) {
    if (!entity.hasApprovedProfile || !entity.useVisualProfile) continue;
    const refs = rankVisualReferences(entity.references ?? [], resolved.referenceContextByEntity?.[entity.entityId] ?? resolved.referenceContext).filter(row => row.eligible).map(row => row.reference).map((reference) => ({ reference, entityName: entity.name }));
    if (refs.length) byEntity.push(refs);
  }
  // Give each visible entity a chance to contribute its primary reference
  // before spending the shared provider budget on additional references.
  const wanted: Array<{ reference: VisualReferenceImage; entityName: string }> = [];
  const maxRefs = Math.max(0, ...byEntity.map((refs) => refs.length));
  for (let index = 0; index < maxRefs; index++) for (const refs of byEntity) if (refs[index]) wanted.push(refs[index]!);
  const style = options.includeStyle ? resolved.styleReference : undefined;
  const available = wanted.length + (style ? 1 : 0);
  if (!available) return { images: [], available: 0, mode: "none", loadedEntityIds: [], loadedReferenceIds: [], referenceFingerprints: [] };
  if (!(options.imageInputsSupported ?? providerSupportsReferenceImages(story.artwork.provider, story.artwork.model))) return { images: [], available, mode: "text-only", loadedEntityIds: [], loadedReferenceIds: [], referenceFingerprints: [] };
  const images: ImageReferenceImage[] = [];
  const mixedCast = resolved.resolvedEntities.filter((entity) => entity.type === "character").length > 1
    && resolved.resolvedEntities.some((entity) => entity.type === "character" && entity.groundingMode !== "approved_profile")
    && resolved.resolvedEntities.some((entity) => entity.type === "character" && entity.groundingMode === "approved_profile");
  const loadedPerEntity = new Set<string>();
  const loadedEntityIds = new Set<string>();
  const loadedReferenceIds: string[] = [];
  const referenceFingerprints: string[] = [];
  const unavailableReferenceIds: string[] = [];
  let totalBytes = 0;
  if (style && (options.maxImages ?? MAX_REFERENCE_IMAGES) > 0) {
    const frame = await loadApprovedStyleReference(root, story.slug, style);
    if (frame) {
      const source = "chapter" in style ? style.chapter : style.summaryId;
      const referenceId = `style-${source}-${style.sceneId}-v${style.versionNumber}`;
      images.push({ data: frame.data, mimeType: "image/png", role: "style-reference", sourceKind: "art-direction", referenceId });
      totalBytes += frame.data.length;
      loadedReferenceIds.push(referenceId);
      referenceFingerprints.push(frame.imageFingerprint);
    }
  }
  for (const { reference: ref, entityName } of wanted) {
    if (images.length >= Math.min(MAX_REFERENCE_IMAGES, options.maxImages ?? MAX_REFERENCE_IMAGES)) break;
    // Multiple portraits of one profiled character can dominate an image-edit
    // request and be cloned onto an unprofiled cast member. Keep the first
    // successfully loaded approved reference per owner in mixed scenes.
    if (mixedCast && loadedPerEntity.has(ref.entityId)) continue;
    const loaded = await loadReferenceSheetImage(root, story.slug, ref.entityId, ref);
    if (!loaded) { unavailableReferenceIds.push(ref.id); continue; }
    if (totalBytes + loaded.image.data.length > MAX_REFERENCE_TOTAL_BYTES) continue;
    const { data } = loaded.image;
    totalBytes += data.length;
    images.push({ ...loaded.image, entityName });
    loadedEntityIds.add(ref.entityId);
    loadedPerEntity.add(ref.entityId);
    loadedReferenceIds.push(ref.id);
    referenceFingerprints.push(fingerprint(data.toString("base64")));
  }
  return { images, available, mode: images.length ? "images" : "text-only", loadedEntityIds: [...loadedEntityIds], loadedReferenceIds, referenceFingerprints, unavailableReferenceIds };
}

/** Collect Visual Canon reference images for a scene, then the resolved visual
 * continuity reference (previous scene / previous chapter approved artwork)
 * after canonical refs within the same budget. Bytes are resolved only through
 * controlled scene/version paths — always the ORIGINAL provider images, never
 * 4K production derivatives, so the reference budget stays bounded. When the
 * effective provider/model cannot consume image input, the textual canon stays
 * in the prompt and provenance records the text-only fallback. A missing or
 * unreadable continuity image is skipped — generation never fails on it. */
export const OFFSCREEN_CONTINUITY_REASON =
  "Previous frame omitted because it may show an off-screen participant; landmark and textual continuity retained.";

async function loadSceneReferenceImages(root: string, story: Story, resolved: ResolvedSceneVisualPrompt, continuityDecision?: VisualContinuityReferenceDecision, chapter?: number): Promise<SceneReferencePayload> {
  if (resolved.hasOffscreenCast && continuityDecision?.used) {
    continuityDecision = { ...continuityDecision, used: false, reason: OFFSCREEN_CONTINUITY_REASON };
  }
  const canonicalReferences = await loadApprovedVisualProfileReferences(root, story, resolved, { includeStyle: true, maxImages: continuityDecision?.used && resolved.resolvedEntities.filter(e => e.references?.some(r => r.approved)).length < MAX_REFERENCE_IMAGES ? MAX_REFERENCE_IMAGES - 1 : MAX_REFERENCE_IMAGES });
  const continuityReference: ContinuityReferenceProvenance = continuityDecision
    ? { kind: continuityDecision.kind, used: false, reason: continuityDecision.reason }
    : { kind: "none", used: false };
  const supportsImages = providerSupportsReferenceImages(story.artwork.provider, story.artwork.model);
  const available = canonicalReferences.available + (continuityDecision?.used ? 1 : 0);
  if (!available) return { images: [], available: 0, mode: "none", continuityReference };
  if (!supportsImages) {
    if (continuityDecision?.used) continuityReference.reason = continuityReference.reason ? `${continuityReference.reason}; provider cannot consume reference images, textual continuity retained` : "provider cannot consume reference images, textual continuity retained";
    return { images: [], available, mode: "text-only", continuityReference };
  }
  const images: ImageReferenceImage[] = [...canonicalReferences.images];
  let totalBytes = images.reduce((sum, image) => sum + image.data.length, 0);
  if (continuityDecision?.used && continuityDecision.sourceSceneId && continuityDecision.versionNumber && chapter !== undefined && images.length < MAX_REFERENCE_IMAGES) {
    const sourceChapter = continuityDecision.kind === "previous-chapter" ? continuityDecision.sourceChapter : chapter;
    try {
      if (sourceChapter === undefined) throw new Error("missing source chapter");
      const path = sceneVersionImagePath(root, story.slug, sourceChapter, continuityDecision.sourceSceneId, continuityDecision.versionNumber);
      const data = await readFile(path);
      if (!data.length || data.length > MAX_REFERENCE_IMAGE_BYTES || totalBytes + data.length > MAX_REFERENCE_TOTAL_BYTES) throw new Error("continuity reference exceeds reference image budget");
      validatePng(data);
      if (continuityDecision.imageFingerprint && fingerprint(data.toString("base64")) !== continuityDecision.imageFingerprint) throw new Error("continuity image fingerprint changed");
      images.push({ data, mimeType: "image/png", role: continuityDecision.kind, sourceKind: "continuity" });
      continuityReference.used = true;
    } catch {
      continuityReference.reason = continuityReference.reason ? `${continuityReference.reason}; continuity image unavailable, textual continuity retained` : "continuity image unavailable, textual continuity retained";
    }
  }
  return { images, available, mode: images.length ? "images" : "text-only", continuityReference };
}

function validatePng(data: Buffer) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (data.length < 45 || !data.subarray(0, 8).equals(signature))
    throw new ArtworkError("Image provider returned invalid PNG data");
  let offset = 8;
  let sawHeader = false;
  let sawEnd = false;
  while (offset + 12 <= data.length) {
    const length = data.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > data.length) throw new ArtworkError("Image provider returned truncated PNG data");
    const type = data.toString("ascii", offset + 4, offset + 8);
    if (!sawHeader) {
      if (
        type !== "IHDR" ||
        length !== 13 ||
        data.readUInt32BE(offset + 8) === 0 ||
        data.readUInt32BE(offset + 12) === 0
      )
        throw new ArtworkError("Image provider returned invalid PNG header data");
      sawHeader = true;
    }
    if (type === "IEND") {
      if (length !== 0 || end !== data.length) throw new ArtworkError("Image provider returned invalid PNG trailer data");
      sawEnd = true;
      break;
    }
    offset = end;
  }
  if (!sawHeader || !sawEnd) throw new ArtworkError("Image provider returned incomplete PNG data");
}

export async function validPngFingerprint(path: string) {
  try {
    const data = await readFile(path);
    validatePng(data);
    return fingerprint(data.toString("base64"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof ArtworkError) return undefined;
    throw error;
  }
}

/** The version currently backing the canonical scene image: the approved
 * version when one exists, otherwise the latest generated version. */
export function backingArtworkVersion(scene: Scene): ArtworkVersion | undefined {
  const versions = scene.artwork.versions ?? [];
  if (!versions.length) return undefined;
  if (scene.artwork.approvedVersionId) {
    // A dangling approval must not silently promote a different candidate.
    return versions.find((version) => version.id === scene.artwork.approvedVersionId);
  }
  if (scene.artwork.manuallyEdited || scene.artwork.review === "approved") {
    return scene.artwork.imageFingerprint ? versions.find(version => version.imageFingerprint === scene.artwork.imageFingerprint || version.upscale?.outputFingerprint === scene.artwork.imageFingerprint) : undefined;
  }
  return versions[versions.length - 1];
}

/** The asset consumers should render: the production derivative when it is
 * current (upscale fingerprint matches today's settings and the derivative
 * file is intact), otherwise the immutable ORIGINAL provider image. */
export async function resolveBestProductionAssetForPaths(options: {
  story: Story;
  version: ArtworkVersion;
  originalPath: string;
  productionPath: string;
}): Promise<{ path: string; fingerprint: string; width?: number; height?: number; upscaled: boolean; engine?: string }> {
  const { story, version, originalPath, productionPath } = options;
  const original = {
    path: originalPath,
    fingerprint: version.imageFingerprint,
    width: version.original?.width,
    height: version.original?.height,
    upscaled: false,
  };
  const upscale = version.upscale;
  if (upscale?.status !== "applied" || !upscale.fingerprint || !upscale.outputFingerprint) return original;
  const expected = upscaleFingerprint({
    originalFingerprint: version.imageFingerprint,
    resolution: story.artwork.outputResolution,
    upscaling: story.artwork.upscaling,
    engine: story.artwork.upscaler,
    model: upscale.model,
    target: resolveTargetDimensions(story.artwork.outputResolution, story.artwork.aspectRatio),
  });
  if (upscale.fingerprint !== expected) return original;
  const actual = await validPngFingerprint(productionPath);
  if (!actual || actual !== upscale.outputFingerprint) return original;
  return {
    path: productionPath,
    fingerprint: upscale.outputFingerprint,
    width: upscale.finalDimensions?.width,
    height: upscale.finalDimensions?.height,
    upscaled: true,
    engine: upscale.engine,
  };
}

/** The asset consumers should render: the production derivative when it is
 * current (upscale fingerprint matches today's settings and the derivative
 * file is intact), otherwise the immutable ORIGINAL provider image. */
export async function bestProductionAsset(
  root: string,
  story: Story,
  chapter: number,
  sceneId: string,
  version: ArtworkVersion
): Promise<{ path: string; fingerprint: string; width?: number; height?: number; upscaled: boolean; engine?: string }> {
  return resolveBestProductionAssetForPaths({
    story,
    version,
    originalPath: sceneVersionImagePath(root, story.slug, chapter, sceneId, version.versionNumber),
    productionPath: sceneVersionProductionImagePath(root, story.slug, chapter, sceneId, version.versionNumber),
  });
}

export async function syncCanonicalSceneImageForPaths(options: {
  story: Story;
  scene: Scene;
  originalPath: string;
  productionPath: string;
  standardImagePath: string;
}): Promise<boolean> {
  const { story, scene, originalPath, productionPath, standardImagePath } = options;
  const version = backingArtworkVersion(scene);
  if (!version || scene.artwork.status !== "complete") return false;
  const asset = await resolveBestProductionAssetForPaths({ story, version, originalPath, productionPath });
  const current = await validPngFingerprint(standardImagePath);
  if (current === asset.fingerprint && scene.artwork.imageFingerprint === asset.fingerprint) return false;
  await atomicWrite(standardImagePath, await readFile(asset.path));
  scene.artwork.imageFingerprint = asset.fingerprint;
  return true;
}

/** Keep the canonical ${sceneId}.png in sync with the backing version's best
 * production asset. Returns true when the canonical image (or its recorded
 * fingerprint) changed. */
async function syncCanonicalSceneImage(root: string, story: Story, chapter: number, scene: Scene): Promise<boolean> {
  const version = backingArtworkVersion(scene);
  if (!version) return false;
  return syncCanonicalSceneImageForPaths({
    story,
    scene,
    originalPath: sceneVersionImagePath(root, story.slug, chapter, scene.id, version.versionNumber),
    productionPath: sceneVersionProductionImagePath(root, story.slug, chapter, scene.id, version.versionNumber),
    standardImagePath: sceneImagePath(root, story.slug, chapter, scene.id),
  });
}

export async function ensureArtworkVersionProductionAssetForPaths(options: {
  story: Story;
  sceneId: string;
  version: ArtworkVersion;
  originalPath: string;
  productionPath: string;
  upscaler?: ImageUpscaler;
  warnings: string[];
}): Promise<boolean> {
  const { story, version, originalPath, productionPath } = options;
  const settings = story.artwork;
  let sourceDimensions = version.original ? { width: version.original.width, height: version.original.height } : undefined;
  if (!sourceDimensions) {
    sourceDimensions = (await exists(originalPath)) ? imageDimensions(await readFile(originalPath)) : undefined;
  }
  const estimate = estimateNativeDimensions(
    imageNativeTiers(settings.provider, settings.aspectRatio, settings.model, settings.size),
    qualityTierIndex(settings.quality)
  );
  const plan = planResolution({
    requested: settings.outputResolution,
    aspectRatio: settings.aspectRatio,
    upscaling: settings.upscaling,
    nativeWidth: sourceDimensions?.width,
    nativeHeight: sourceDimensions?.height,
    nativeEstimate: estimate,
  });
  const expectedFingerprint = upscaleFingerprint({
    originalFingerprint: version.imageFingerprint,
    resolution: settings.outputResolution,
    upscaling: settings.upscaling,
    engine: settings.upscaler,
    model: options.upscaler?.model,
    target: plan.target,
  });
  if (!sourceDimensions) {
    if (plan.action !== "none") options.warnings.push(`Scene ${options.sceneId}: cannot derive production asset, original image dimensions are unknown.`);
    return false;
  }
  const base = {
    engine: settings.upscaler,
    model: options.upscaler?.model,
    sourceFingerprint: version.imageFingerprint,
    sourceDimensions,
    targetDimensions: plan.target ?? sourceDimensions,
    fingerprint: expectedFingerprint,
  };
  const current = version.upscale;
  if (plan.action === "none") {
    if (current?.status === "skipped-not-required" && current.fingerprint === expectedFingerprint) return false;
    version.upscale = { ...base, status: "skipped-not-required" };
    return true;
  }
  if (!options.upscaler) return false;
  if (current?.status === "applied" && current.fingerprint === expectedFingerprint) {
    const actual = await validPngFingerprint(productionPath);
    if (actual && actual === current.outputFingerprint) return false;
  }
  const request = {
    sourcePath: originalPath,
    sourceWidth: sourceDimensions.width,
    sourceHeight: sourceDimensions.height,
    targetWidth: plan.target!.width,
    targetHeight: plan.target!.height,
    outputPath: productionPath,
  };
  try {
    const result = plan.action === "normalize" ? await options.upscaler.normalize(request) : await options.upscaler.upscale(request);
    const outputFingerprint = await validPngFingerprint(result.outputPath);
    if (!outputFingerprint) throw new Error("upscaler produced an invalid image");
    version.upscale = {
      ...base,
      engine: result.engine,
      status: "applied",
      finalDimensions: result.finalDimensions,
      scaleFactor: result.scaleFactor,
      fit: result.fit,
      warning: result.warning,
      outputFingerprint,
    };
    if (result.warning) options.warnings.push(`Scene ${options.sceneId}: ${result.warning}`);
    return true;
  } catch (error) {
    const unavailable = error instanceof ConfigurationError;
    const warning = error instanceof Error ? error.message : String(error);
    version.upscale = { ...base, status: unavailable ? "unavailable" : "failed", warning };
    options.warnings.push(
      unavailable
        ? `Scene ${options.sceneId}: upscaler unavailable (${warning}). The original image remains the production asset.`
        : `Scene ${options.sceneId}: upscaling failed (${warning}). The original image remains the production asset.`
    );
    return true;
  }
}

/** Derive (or record the skip of) the production derivative for ONE artwork
 * version, always consuming the preserved ORIGINAL provider image — never a
 * derivative. Generation is never failed by upscaler problems. */
async function ensureVersionProductionAsset(options: {
  root: string;
  story: Story;
  chapter: number;
  sceneId: string;
  version: ArtworkVersion;
  upscaler?: ImageUpscaler;
  warnings: string[];
}): Promise<boolean> {
  return ensureArtworkVersionProductionAssetForPaths({
    story: options.story,
    sceneId: options.sceneId,
    version: options.version,
    originalPath: sceneVersionImagePath(options.root, options.story.slug, options.chapter, options.sceneId, options.version.versionNumber),
    productionPath: sceneVersionProductionImagePath(options.root, options.story.slug, options.chapter, options.sceneId, options.version.versionNumber),
    upscaler: options.upscaler,
    warnings: options.warnings,
  });
}

/** Re-run ONLY the derivative step from preserved originals (no provider
 * calls) for versions whose upscale fingerprint is stale or missing. Used
 * when outputResolution/upscaling/upscaler settings change. */
export async function reupscaleStoredArtwork(options: {
  root: string;
  story: Story;
  chapter: number;
  sceneId?: string;
  versionNumber?: number;
  upscaler?: ImageUpscaler;
}) {
  const paths = storyPaths(options.root, options.story.slug, options.chapter);
  const raw = await readJsonIfExists<SceneManifest>(paths.scenesManifest);
  if (!raw) throw new ArtworkError(`Chapter ${options.chapter} has no scene plan`);
  const manifest = sceneManifestSchema.parse(raw);
  const requestedScenes = options.sceneId ? manifest.scenes.filter((scene) => scene.id === options.sceneId) : manifest.scenes;
  const scenes = enabledProductionScenes(requestedScenes);
  const warnings: string[] = [];
  if (options.sceneId && !requestedScenes.length) throw new ArtworkError(`Scene '${options.sceneId}' was not found`);
  const skippedDisabledSceneIds = requestedScenes.filter((scene) => scene.disabled).map((scene) => scene.id);
  if (skippedDisabledSceneIds.length) warnings.push(`Skipped disabled scene${skippedDisabledSceneIds.length === 1 ? "" : "s"}: ${skippedDisabledSceneIds.join(", ")}`);
  if (!scenes.length) return { chapter: options.chapter, rederived: [], warnings, skippedDisabledSceneIds };
  const upscaler = needsProductionDerivative(options.story) ? resolveUpscaler(options.upscaler, options.story.artwork.upscaler) : undefined;
  const rederived: Array<{ sceneId: string; versionId: string; status: string }> = [];
  let changed = false;
  for (const scene of scenes) {
    for (const version of scene.artwork.versions ?? []) {
      if (options.versionNumber !== undefined && version.versionNumber !== options.versionNumber) continue;
      const originalPath = sceneVersionImagePath(options.root, options.story.slug, options.chapter, scene.id, version.versionNumber);
      const actual = await validPngFingerprint(originalPath);
      if (!actual || actual !== version.imageFingerprint) {
        warnings.push(`Scene ${scene.id} ${version.id}: original image is missing or corrupt, skipping re-upscale.`);
        continue;
      }
      const didChange = await ensureVersionProductionAsset({
        root: options.root, story: options.story, chapter: options.chapter,
        sceneId: scene.id, version, upscaler, warnings,
      });
      if (didChange) {
        changed = true;
        rederived.push({ sceneId: scene.id, versionId: version.id, status: version.upscale?.status ?? "unknown" });
      }
    }
    if (await syncCanonicalSceneImage(options.root, options.story, options.chapter, scene)) changed = true;
  }

  if (changed) {
    manifest.updatedAt = new Date().toISOString();
    await writeArtworkOutputManifest(options.root, options.story.slug, options.chapter, manifest);
    const chapterRaw = await readJsonIfExists<Chapter>(paths.chapterMeta);
    if (chapterRaw) {
      const chapter = chapterSchema.parse(chapterRaw);
      chapter.stages.video = { status: "pending" };
      chapter.video = undefined;
      await persistChapter(paths.chapterMeta, chapter);
    }
  }
  return { chapter: options.chapter, rederived, warnings, skippedDisabledSceneIds };
}

async function persistChapter(path: string, chapter: Chapter) {
  chapter.updatedAt = new Date().toISOString();
  await atomicWriteJson(path, chapterSchema.parse(chapter));
}
