import type { StyleReference } from "../domain/art-direction.js";
import { seedStyleReferences } from "../visual-canon/art-direction.js";
import type { LLMProvider } from "../llm/provider.js";
import { sceneManifestSchema } from "../scenes/types.js";
import { readJsonIfExists } from "../storage/story-files.js";
import { sceneVersionImagePath, sceneVersionProductionImagePath, storyPaths } from "../storage/paths.js";
import { artworkIsProtected } from "../visual-canon/regeneration-selection.js";
import { generateStoredArtwork, loadApprovedStyleReference, loadChapterArtworkFrames, reviewStoredArtwork, reviewStoredArtworkVersion } from "./generator.js";
import { artworkReviewIdentities, buildArtworkReviewInput } from "./review-input.js";
import { pendingArtworkReview, runArtworkReview } from "./review.js";
import { AUTOMATIC_ARTWORK_REPAIRS, AUTOMATIC_ARTWORK_SCORE } from "./visual-check.js";
import { withUsageScope } from "../cost/context.js";

export async function generateReviewedChapterArtwork(options: Parameters<typeof generateStoredArtwork>[0] & {
  qa: () => LLMProvider; stopped?: () => boolean; onReviewProgress?: (event: Record<string, unknown>) => void;
  productionRunId?: string; queueJobId?: string;
  onReviewError?: (error: unknown) => void;
}) {
  const { root, story, chapter, provider } = options;
  const candidates = new Map<string, StyleReference>();
  const generatedScenes = new Set<string>();
  const scope = { story: story.slug, chapter, productionRunId: options.productionRunId, queueJobId: options.queueJobId };
  const generate = (input: Parameters<typeof generateStoredArtwork>[0]) =>
    withUsageScope({ ...scope, stage: "artwork" }, () => generateStoredArtwork({ ...input, automaticReview: true }));
  const result = await generate({
    ...options,
    onProgress: event => {
      if (event.type === "artwork.scene.completed" && event.scene) generatedScenes.add(event.scene);
      options.onProgress?.(event);
    },
  });
  const artworkReview: Array<{ sceneId: string; outcome: string; blocking?: boolean; score?: number; versionId?: string; error?: string }> = [];
  if (options.dryRun) return { ...result, artworkReview };
  const loadManifest = async () => sceneManifestSchema.parse(await readJsonIfExists(storyPaths(root, story.slug, chapter).scenesManifest));
  let manifest = await loadManifest();
  // Artwork version changes do not change the scene's resolved textual state.
  const resolveFrame = await loadChapterArtworkFrames(options, manifest);
  for (const scene of manifest.scenes) {
    if (options.stopped?.()) break;
    if (scene.disabled || (options.sceneId && scene.id !== options.sceneId) || (options.sceneIds && !options.sceneIds.includes(scene.id))) continue;
    const version = generatedScenes.has(scene.id) ? scene.artwork.versions.at(-1) : pendingArtworkReview(scene);
    if (!version) continue;
    const sceneId = scene.id;
    const base = { root, story, chapter, sceneId };
    const flagForReview = async () => {
      if (!artworkIsProtected(scene)) await reviewStoredArtwork({ ...base, review: "needs-regeneration" });
    };
    try {
      const review = await runArtworkReview({
        sceneId, versionId: version.id, passingScore: AUTOMATIC_ARTWORK_SCORE, maxRepairs: AUTOMATIC_ARTWORK_REPAIRS,
        automatic: true, model: story.pipeline.qa, qa: options.qa, image: () => provider, scope,
        stopped: options.stopped, update: options.onReviewProgress,
        load: async versionId => {
          const current = manifest.scenes.find(item => item.id === sceneId)!;
          const selected = current.artwork.versions.find(item => item.id === versionId);
          if (!selected) throw new Error("The artwork version could not be found.");
          const frame = resolveFrame(current);
          if (!frame.resolved) throw new Error(`Verify shared titles for ${sceneId} before reviewing artwork.`);
          return buildArtworkReviewInput({
            root, story, scene: current, version: selected,
            imagePath: sceneVersionImagePath(root, story.slug, chapter, sceneId, selected.versionNumber),
            productionPath: sceneVersionProductionImagePath(root, story.slug, chapter, sceneId, selected.versionNumber),
            preview: { ...frame.resolved, ...artworkReviewIdentities(current, frame.sceneBible, frame.resolved, frame.hidden) },
          });
        },
        approve: async versionId => {
          manifest = await reviewStoredArtworkVersion({ ...base, versionId });
          const { activePreset, resolved } = resolveFrame(scene);
          const approved = manifest.scenes.find(item => item.id === sceneId)?.artwork.versions.find(item => item.id === versionId);
          if ((generatedScenes.has(sceneId) || version.automaticReviewPending) && activePreset?.autoStyleReference && !activePreset.styleReference &&
              !candidates.has(activePreset.id) && approved && resolved?.renderingMedium) {
            const reference = { chapter, sceneId, versionNumber: approved.versionNumber };
            if (await loadApprovedStyleReference(root, story.slug, reference)) candidates.set(activePreset.id, reference);
          }
        },
        repair: async (repair, image) => {
          await generate({ ...base, provider: image, force: true, repair, compositionReferences: options.compositionReferences, reuseApprovedArtwork: options.reuseApprovedArtwork, allowUnprofiledEntityIds: options.allowUnprofiledEntityIds });
          manifest = await loadManifest();
          const next = manifest.scenes.find(item => item.id === sceneId)?.artwork.versions.at(-1);
          if (!next || next.id === repair.sourceVersionId) throw new Error("The repair finished without saving a new artwork version.");
          return next;
        },
      });
      if (review.outcome === "review_required" || review.outcome === "limit_reached") {
        await reviewStoredArtworkVersion({ ...base, versionId: review.versionId, review: "needs-regeneration" });
        await flagForReview();
      }
      artworkReview.push({ sceneId, outcome: review.outcome, blocking: review.outcome !== "passed" && !artworkIsProtected(scene), score: review.attempts.at(-1)?.score, versionId: review.versionId });
    } catch (error) {
      if (options.stopped?.()) break;
      options.onReviewError?.(error);
      await flagForReview();
      artworkReview.push({ sceneId, outcome: "review_failed", blocking: !artworkIsProtected(scene), versionId: version.id, error: error instanceof Error ? error.message : String(error) });
    }
    manifest = await loadManifest();
  }
  await seedStyleReferences(root, story.slug, candidates);
  return { ...result, artworkReview };
}
