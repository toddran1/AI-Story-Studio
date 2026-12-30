import type { UsageScope } from "../cost/types.js";
import type { LLMProvider } from "../llm/provider.js";
import type { StageModelConfig } from "../domain/provider.js";
import type { ArtworkVersion, Scene } from "../scenes/types.js";
import { artworkIsProtected } from "../visual-canon/regeneration-selection.js";
import type { ImageProvider } from "./provider.js";
import { artworkRepairDirection, artworkRepairSchema, requiresStyleRecomposition, type ArtworkRepair } from "./repair.js";
import { readCachedVisualCheck, reviewArtworkEvidence, scoreArtworkReview, type ArtworkReviewInput, type VisualCheck } from "./visual-check.js";

export function pendingArtworkReview(scene: Scene) {
  const latest = scene.artwork.versions.at(-1);
  if (!scene.disabled && latest?.automaticReviewPending && latest.review === "unreviewed") return latest;
  return !scene.disabled && scene.artwork.status === "complete" && !artworkIsProtected(scene) && latest?.review === "unreviewed" && scene.artwork.review === "unreviewed" ? latest : undefined;
}

export async function runArtworkReview(options: {
  sceneId: string; versionId: string; sourceFingerprint?: string; passingScore: number; maxRepairs: number;
  automatic?: boolean; model: StageModelConfig; qa: () => LLMProvider; image: () => ImageProvider;
  scope: Omit<UsageScope, "stage">;
  load: (versionId: string) => Promise<ArtworkReviewInput & { scene: Scene }>;
  repair: (repair: ArtworkRepair, provider: ImageProvider) => Promise<ArtworkVersion>;
  approve?: (versionId: string) => Promise<unknown>;
  beforeCheck?: () => Promise<boolean>; stopped?: () => boolean;
  update?: (event: Record<string, unknown>) => void;
  canRepair?: boolean;
}) {
  const { scope, passingScore, maxRepairs } = options;
  const attempts: Array<{ versionId: string; versionNumber: number; score: number; check: VisualCheck }> = [];
  const history: VisualCheck[] = [];
  let versionId = options.versionId;
  let repairs = 0;
  let imageRequests = 0;
  let context = await options.load(versionId);
  if (options.sourceFingerprint && context.imageFingerprint !== options.sourceFingerprint) throw new Error("This artwork changed after you opened the review. Refresh and try again.");
  if (context.scene.disabled) throw new Error("Enable the scene before reviewing and repairing it.");
  const findVersion = (id: string) => context.scene.artwork.versions.find(item => item.id === id);
  const stopped = () => options.stopped?.() ?? false;
  const status = (outcome: "passed" | "review_required" | "limit_reached" | "paused") => ({
    status: outcome === "paused" ? "paused" : "completed", outcome, passingScore, maxRepairs, repairs, imageRequests, versionId, attempts,
  });
  const emit = (stage: string, label: string) => options.update?.({ stage, chapter: scope.chapter, label, repairs, attempts: [...attempts] });

  // A saved repair counts even after a pause or process restart.
  if (options.automatic) {
    let version = findVersion(versionId);
    while (version && repairs < maxRepairs) {
      const provenance = artworkRepairSchema.safeParse(version.provenance?.repair);
      if (!provenance.success || !provenance.data.automatic) break;
      const source = findVersion(provenance.data.sourceVersionId);
      if (!source || source.versionNumber >= version.versionNumber) break;
      repairs++;
      version = source;
      const earlierContext = await options.load(source.id);
      const cached = await readCachedVisualCheck(earlierContext.checkPath);
      if (cached?.imageFingerprint === earlierContext.imageFingerprint && cached.targetFingerprint === context.targetFingerprint) history.unshift(cached);
    }
    imageRequests = repairs;
  }
  for (;;) {
    if (stopped()) return status("paused");
    const version = findVersion(versionId);
    if (!version) throw new Error("The artwork version could not be found.");
    emit("visual-check", `Reviewing ${options.sceneId} · v${version.versionNumber}`);
    const check = await reviewArtworkEvidence(context, options.qa, options.model, scope,
      async () => !stopped() && (await options.beforeCheck?.() ?? true),
      () => emit("visual-check", `Rechecking ${options.sceneId} · v${version.versionNumber}`));
    if (!check || stopped()) return status("paused");
    const review = scoreArtworkReview(check, passingScore);
    attempts.push({ versionId, versionNumber: version.versionNumber, score: review.score, check });
    if (review.passed) {
      await options.approve?.(versionId);
      return status("passed");
    }
    if (!review.mismatches.length || options.canRepair === false) return status("review_required");
    if (imageRequests >= maxRepairs) return status("limit_reached");
    const direction = artworkRepairDirection(check, review.mismatches, history);
    history.push(check);
    const provider = options.image();
    const image: ImageProvider = {
      name: provider.name, version: provider.version, capabilities: provider.capabilities,
      validateConfiguration: () => provider.validateConfiguration(),
      generate: async request => {
        if (stopped() || imageRequests >= maxRepairs) throw new Error("Artwork repair stopped or reached its image request limit.");
        imageRequests++;
        return provider.generate(request);
      },
    };
    const recompose = direction.recompose && (options.automatic || review.mismatches.some(requiresStyleRecomposition));
    emit("artwork-repair", `${recompose ? "Recomposing" : "Repairing"} ${options.sceneId} · ${review.score}/100`);
    try {
      const next = await options.repair({
        sourceVersionId: versionId, instruction: direction.instruction,
        ...(direction.preserve.length ? { preserve: direction.preserve } : {}),
        ...(options.automatic ? { automatic: true, allowPromptOnly: true } : {}),
        ...(recompose ? { recompose: true } : {}),
      }, image);
      versionId = next.id;
      repairs++;
    } catch (error) {
      if (stopped()) return status("paused");
      throw error;
    }
    if (stopped()) return status("paused");
    context = await options.load(versionId);
  }
}
