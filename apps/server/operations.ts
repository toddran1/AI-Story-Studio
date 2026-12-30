import { generateReviewedChapterArtwork } from "../../src/artwork/chapter-review.js";
import { artworkReviewIdentities, buildArtworkReviewInput } from "../../src/artwork/review-input.js";
import { runArtworkReview } from "../../src/artwork/review.js";
import { prepareRoleCastDraft, auditSceneRoles, auditSharedRoleLabels, bindSceneRoles, hasRoleCast, loadRoleAssignments, roleAssignmentsPath, roleVerificationInputSchema, roleSceneAnchor, replaceRoleVerification, scopeRoleContinuity, verifyRoleArtworkPrompt } from "../../src/scenes/role-cast.js";
import { hasUnverifiedSharedTitle, isSharedCharacterTitle } from "../../src/story-bible/entity-identity.js";
import { chapterRevealFrame, readRevealAlignment, type IdentityReveal, scopeIdentityBible, showsHiddenIdentity, verifySceneReveal, identityRevealCandidates, identityRevealPath, identityRevealSchema, loadIdentityReveals, verifyIdentitySource } from "../../src/story-bible/identity-reveals.js";
import { withQueuedOpenAi } from "../../src/llm/openai/queued-processing.js";
import { TomatoMtlSource } from "../../src/source/tomatomtl/tomatomtl-source.js";
import { loadReferenceSheetImage } from "../../src/visual-canon/reference-identity.js";
import { continuityDifferences, continuitySnapshot, loadVisualContinuityHandoff } from "../../src/visual-canon/continuity.js";
import { jobOperationScope } from "../../src/storage/operation-scope.js";
import { MotionAssetService } from "../../src/video/motion-service.js";
import { FfmpegMotionTools } from "../../src/video/motion-tools.js";
import { loadMotionAssets } from "../../src/video/motion-assets.js";
import type { MotionClipProvider } from "../../src/video/motion-assets.js";
import { rankVisualReferences } from "../../src/visual-canon/reference-selection.js";
import { imageStoryboardInputSchema, imageScopeSchema, imageAutomationSchema, ImageRunBudget, ImageBudgetExceeded, explainAppearance, storyboardFlags, continuityPreflight, type ImageDraftOutcome } from "../../src/scenes/image-workbench.js";
import { artworkRepairSchema } from "../../src/artwork/repair.js";
import { assertArtworkReviewSource, readCachedVisualCheck, visualCheckOutcome, AUTOMATIC_ARTWORK_REPAIRS, AUTOMATIC_ARTWORK_SCORE } from "../../src/artwork/visual-check.js";
import { loadVisualContinuityOverlay, resolvePreviousVisualContinuity, resolveChapterVisualContinuity, renderSceneContinuity } from "../../src/visual-canon/continuity.js";
import { storyPronunciationPolicy } from "../../src/tts/pronunciation-dictionary.js";
import { audioRegenerationInputSchema } from "../../src/tts/regeneration-selection.js";
import { requireCurrentOriginal } from "../../src/source/current-original.js";
import { artworkIsProtected, visualRegenerationInputSchema, visualSceneSelectionSchema, visualSceneKey } from "../../src/visual-canon/regeneration-selection.js";
import { pricingFor, calculateCost } from "../../src/cost/pricing.js";
import { analyzeArtworkVisuals, artworkVisualCheckTargetSchema, visualCheckSchema } from "../../src/artwork/visual-check.js";
import { summaryMediaPaths } from "../../src/summaries/media.js";
import { sceneVersionImagePath, sceneVersionProductionImagePath, sceneImagePath } from "../../src/storage/paths.js";
import { planReferenceBatch, runReferenceBatch, referenceBatchInputSchema } from "../../src/visual-canon/reference-batch.js";
import { resolveSummarySceneArtDirection } from "../../src/summaries/art-direction.js";
import { backingArtworkVersion, loadApprovedStyleReference, loadApprovedVisualProfileReferences } from "../../src/artwork/generator.js";
import { visualWorkflowCatalog, visualSceneImpact } from "../../src/visual-canon/workflow.js";
import { resolveVisualCanonPrompt, resolveVisuallyRelevantCanonicalEntities, sceneFrameConflicts, shouldUseVisualProfileForEntity, wornSceneItems } from "../../src/visual-canon/resolver.js";
import { artworkPreflightBlockMessage, inspectArtworkVisualPreflight, profileApprovalScopeSchema, uniqueProfileApprovalScopes, type ArtworkVisualPreflightEntity } from "../../src/visual-canon/preflight.js";
import type { SceneImagePromptContext } from "../../src/scenes/regeneration.js";
import { syncAppearanceChanges } from "../../src/visual-canon/appearance-changes.js";
import { loadPronunciationEntities, enrichStoryPronunciations, clearPronunciationAttempt, dismissPronunciationSuggestion, inspectPronunciationImpact, invalidatePronunciationChange, loadPronunciationSuggestions } from "../../src/story-bible/pronunciation.js";
import { pronunciationProvider, pronunciationFingerprint, resolvePronunciations } from "../../src/tts/pronunciation.js";
import { randomUUID } from "node:crypto";
import { censorToneConfig } from "../../src/tts/censor-audio.js";
import { normalizeSpeechForProvider } from "../../src/tts/speech-normalization.js";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { z } from "zod";
import { BatchRunner, ChapterProcessor, ProgressEvent } from "../../src/batch/batch-runner.js";
import { createBatchState } from "../../src/batch/batch-state.js";
import { retryConfigSchema, batchStateSchema } from "../../src/batch/types.js";
import { selectChapterNumbers, selectChapterRange } from "../../src/batch/range.js";
import { Environment } from "../../src/config/env.js";
import { loadStory } from "../../src/config/load-config.js";
import { Story, storySchema } from "../../src/domain/story.js";
import { createPipelineRuntime } from "../../src/pipeline/create-pipeline.js";
import { ConfigurationError, ReconciliationError, RollbackFailure } from "../../src/pipeline/errors.js";
import { createErrorDiagnostic, type ErrorDiagnostic } from "../../src/errors/diagnostic.js";
import { applyPreviewProfile } from "../../src/preview/profile.js";
import { PreviewRunner } from "../../src/preview/preview-runner.js";
import { previewPresetSchema } from "../../src/preview/types.js";
import { importedChapterContentFingerprint, importSource, loadImportedChapters } from "../../src/source/importer.js";
import { validateImportable } from "../../src/source/inspection.js";
import { compareRemoteDirectory } from "../../src/source/refresh.js";
import { SourceProviderRegistry } from "../../src/source/registry.js";
import { applySourceMetadata } from "../../src/source/story-metadata.js";
import { translateStoryMetadata } from "../../src/translation/story-metadata.js";
import { SourceInspection, SourceManifest, SourceType, StorySourceProvider, sourceManifestSchema, sourceTypeSchema } from "../../src/source/types.js";
import { createWebHttpClient } from "../../src/source/web/create-client.js";
import { WebHttpClient } from "../../src/source/web/http-client.js";
import { BrowserVerificationFactory, BrowserVerificationSession, createPlaywrightBrowserVerification } from "../../src/source/web/browser-verification.js";
import { SourceConflictError, SourceInputError, SourceOperationError, SourceUpstreamError, SourceValidationError } from "../../src/source/errors.js";
import { atomicWrite, atomicWriteJson } from "../../src/storage/atomic-write.js";
import { previewPaths, storyPaths } from "../../src/storage/paths.js";
import { exists, readJsonIfExists, readTextIfExists } from "../../src/storage/story-files.js";
import { withStoryLock, withOperationScope, withChapterLock, withSummaryLock, withScopedStoryLock } from "../../src/storage/story-lock.js";
import { ShutdownController } from "../../src/batch/shutdown.js";
import { JobConflictError, JobManager, type Job } from "./job-manager.js";
import { logger } from "../../src/utils/logger.js";
import { inspectStageArtifact, stalePrerequisiteWarning } from "../../src/studio/artifact-state.js";
import { AudioMasteringProcessor, FfmpegMasteringProcessor } from "../../src/audio/mastering.js";
import { masterStoredChapter } from "../../src/audio/chapter-audio.js";
import { AudiobookFormat, AudiobookProcessor, FfmpegAudiobookProcessor, assembleAudiobook } from "../../src/audio/audiobook.js";
import { generateStoredSubtitles } from "../../src/subtitles/chapter-subtitles.js";
import { FfmpegVideoProcessor, VideoProcessor } from "../../src/video/renderer.js";
import { renderStoredChapterVideo } from "../../src/video/chapter-video.js";
import { videoSummarySelectionSchema, selectSummaryVideo, assembleVideoExport, FfmpegVideoExportProcessor, VideoExportProcessor } from "../../src/video/video-export.js";
import { exportMusicSelectionSchema, musicOverridesSchema } from "../../src/music/types.js";
import { summaryIdSchema } from "../../src/summaries/types.js";
import { exportSummaryWithMusic } from "../../src/music/summary-export.js";
import { exportChapterWithMusic } from "../../src/music/chapter-export.js";
import { resolveExportMusic } from "../../src/music/resolver.js";
import { LLMProvider } from "../../src/llm/provider.js";
import { applyStoredSceneRegeneration, planStoredScenes, previewStoredSceneRegeneration, updateStoredScene, updateStoredSceneManifest } from "../../src/scenes/manifest.js";
import { Scene, SceneManifest, sceneManifestSchema, sceneSchema } from "../../src/scenes/types.js";
import { persistChapterVisualContinuity, removeVisualContinuityOverride, upsertVisualContinuityOverride, visualContinuityOverrideEntrySchema } from "../../src/visual-canon/continuity.js";
import { generateStoredArtwork, reviewStoredArtwork, reviewStoredArtworkVersion, reupscaleStoredArtwork } from "../../src/artwork/generator.js";
import { invalidateArtworkOutputIndex } from "../../src/artwork/output-index-revision.js";
import { invalidateStoryReadCache } from "../../src/story-bible/read-cache.js";
import { ImageProvider } from "../../src/artwork/provider.js";
import { ImageProviderSource, resolveImageProvider } from "../../src/artwork/providers.js";
import {
  loadVisualProfiles,
  canApproveVisualProfile,
  saveVisualProfiles,
  getVisualProfile as loadVisualProfileEntity,
  updateVisualProfile,
  deleteVisualProfile,
  deleteVisualReferenceImage,
  addVisualReferenceImage,
  generateStyleSheet,
  approveVisualReference,
  handleEntityMerge,
  handleEntityDemote,
  prepareVisualCanonMerge,
  commitVisualCanonMerge,
  finalizeVisualCanonMerge,
  rollbackPreparedVisualCanonMerge,
  prepareVisualCanonDemote,
  commitVisualCanonDemote,
  rollbackPreparedVisualCanonDemote,
} from "../../src/visual-canon/profiles.js";
import { profileEvidenceRangeSchema } from "../../src/visual-canon/profile-source-evidence.js";
import { applyVisualProfileProposal, MAX_VISUAL_PROFILE_FIELD_COUNT, proposeCreatureFormDetails, proposeMissingVisualDetails, resolveVisualProfileConflict, synchronizeVisualProfileConflicts, visualProfileProposalSchema } from "../../src/visual-canon/completion.js";
import { loadStoryArtDirection, resolveActiveArtDirection, saveStoryArtDirection, createPreset, updatePreset, deletePreset, duplicatePreset, setDefaultPreset } from "../../src/visual-canon/art-direction.js";
import { creatureFormSchema, isSceneAppearanceLook, visualProfileSchema } from "../../src/domain/visual-profile.js";
import { storyArtDirectionSchema, artDirectionPresetEditSchema, createArtDirectionPresetSchema } from "../../src/domain/art-direction.js";
import { artworkReviewSchema } from "../../src/scenes/types.js";
import { loadLatestProduction } from "../../src/production/manifest.js";
import { planProduction, runProduction } from "../../src/production/orchestrator.js";
import { productionForceSchema, productionManifestSchema, productionOutputSchema } from "../../src/production/types.js";
import { refreshProductionRange } from "../../src/production/refresh.js";
import { TTSProvider } from "../../src/tts/provider.js";
import { ttsQualityMode } from "../../src/domain/provider.js";
import { TTSProviderRouter } from "../../src/tts/router.js";
import { CensorAudioService, FfmpegCensorAudioService } from "../../src/tts/censor-audio.js";
import { addManualBibleEntry, bibleCategorySchema, chapterTextEditSchema, deleteBibleEntry, saveChapterTextEdit, saveVoicePreview, updateManualBibleEntry, voicePreviewSchema } from "../../src/studio/workflow.js";
import { getContinuityReview, getStoryBible, invalidateCatalogCache, invalidateChapterStatusDerivedReads, invalidateStoryBibleDerivedReads, loadChapterSummaries, mapLimit } from "./catalog.js";
import { buildStoryBackup, cleanupKindSchema, cleanupStory, createBlankStory, deleteStory, duplicateStory, getStorageUsage, invalidateStoryForConfigChange, loadGlobalSettings, newStoryWithDefaults, readActivity, recordActivity, restoreStoryBackupFile, saveCover, saveGlobalSettings, systemStatus, updateStoryMetadata } from "../../src/studio/projects.js";
import { ProductionQueueService } from "../../src/queue/production-service.js";
import { alignmentConfig, createAlignmentEngine } from "../../src/alignment/config.js";
import { AlignmentEngine } from "../../src/alignment/types.js";
import { alignStoredChapter } from "../../src/alignment/chapter-alignment.js";
import { discardManualSubtitles, saveManualSubtitles } from "../../src/subtitles/chapter-subtitles.js";
import { canonicalOverlaySchema, backfillCanonicalSnapshots, decideVisualEvidence, mergeCanonicalEntities, namingMappingConflict, previewCanonicalEntityUpdate, restoreCanonicalEntity, suppressCanonicalEntity, undoCanonicalMerge, updateCanonicalEntity } from "../../src/story-bible/canonical.js";
import { analyzeStoryBible, applyCleanupRecommendations, demoteCanonicalEntity, promoteMinorReference, restorePreDemoteStoryBible, snapshotPreDemoteStoryBible, updateMinorReference } from "../../src/story-bible/granularity.js";
import { continuityFindingSchema, resolveContinuityFinding } from "../../src/story-bible/continuity.js";
import { appendEntityAudit, type EntityAuditInput } from "../../src/story-bible/entity-audit.js";
import { PostgresUsageRepository } from "../../src/cost/repository.js";
import { estimatePlanCost } from "../../src/cost/estimate.js";
import { withUsageScope } from "../../src/cost/context.js";
import { findNewlyHeldSourceRules, publishSourceNameScanWithHolds } from "../../src/naming/source-name-holds.js";
import { loadSourceNameBridge } from "../../src/naming/translation-bridge.js";
import { openSourceNameScanBudget, loadAmbiguousSourceNames, loadSourceNameIndex, loadSourceNameRules, saveSourceNameRules, scanSourceNames, publishSourceNameScan, previewSourceNameScan, sourceNameScanSchema, sourceNameScanStartSchema, sourceNameRevision } from "../../src/naming/source-index.js";
import { inspectEntityReferenceChapters, inspectNarrationNamingImpact, invalidateCanonicalIdentityChange, invalidateNarrationNamingChange, narrationNamingChanged, relevantNarrationNamingEntities } from "../../src/story-bible/narration-names.js";
import { findChapterGaps } from "../../src/batch/gaps.js";
import { Chapter, chapterSchema, SOURCE_NAME_HOLD_REASON, StageName } from "../../src/domain/chapter.js";
import { fingerprint } from "../../src/utils/hash.js";
import { fileFingerprint } from "../../src/utils/file-fingerprint.js";
import { NovelProviderId, novelProviderIdSchema, storyNovelSourceSchema } from "../../src/source/novel-provider.js";
import { activeQaIssues, qaExceptionSchema, qaResultSchema, type QaFinding } from "../../src/domain/qa.js";
import { migrateQaState, openFindings, qaCounts, qaFindingStats } from "../../src/qa/findings.js";
import { deriveChapterQaFreshness } from "../../src/qa/freshness.js";
import { resolveQaFindingsByIndex, recheckChapterQa, transitionQaFinding, type QaFindingTransition } from "../../src/qa/review.js";
import { addQaException, listQaExceptions, prepareQaException, removeQaException } from "../../src/qa/exceptions.js";
import { resetChapterQa, resetChapterQaBatch, qaResetScopeSchema } from "../../src/qa/reset.js";
import { applyNarrationNamingPreferences } from "../../src/narration/naming-preferences.js";
import { loadNarrationNamingEntities } from "../../src/story-bible/narration-names.js";
import { extractChapterVisualObservations } from "../../src/story-bible/extractor.js";
import { captureQaRepairFindingSnapshotsFromIssues, captureQaRepairTextSnapshot, inferQaRepairTargets, repairQaText, targetOverridesByFindingId, validateQaRepairFindingSnapshots, validateQaRepairTextSnapshot, type QaRepairFindingSnapshot, type QaRepairTarget } from "../../src/qa/repair.js";
import { QaArtifactUnavailableError, QaFindingStaleSelectionError, QaPrerequisiteError, QaRepairTargetAmbiguousError } from "../../src/qa/errors.js";
import { resolveStoredQaContext } from "../../src/qa/freshness.js";
import { persistQaStateWithMetadata } from "../../src/qa/persistence.js";
import { LLMRouter } from "../../src/llm/router.js";
import { validateChapterQuality } from "../../src/qa/validator.js";
import { canonicalEntitySchema, emptyStoryBible, entityTypeSchema, storyBibleSchema, visualEvidenceDecisionSchema, type CanonicalEntity } from "../../src/domain/story-bible.js";
import { SummaryService } from "../../src/summaries/service.js";
import { SummaryMediaService, summaryMediaInputSchema, summaryNarrationEditSchema } from "../../src/summaries/media.js";
import { summaryRevealFrame } from "../../src/summaries/reveal-frame.js";
import { SummaryVisualService, summaryVisualInputSchema, summaryProduceInputSchema, summaryReupscaleInputSchema, summaryTimingInputSchema } from "../../src/summaries/visuals.js";
import type { SummaryArtDirectionOverride } from "../../src/summaries/types.js";
import { generateLocalizedNameSuggestions, localizationSuggestionRequestSchema } from "../../src/story-bible/localization.js";
import { inspectStagesForCurrent, markCurrentInputSchema, markStagesCurrent } from "../../src/studio/stage-acceptance.js";
import { executeStagePlan, planStageExecution, planStageExecutionBatch, stageExecutionInputSchema, stageExecutionModeSchema, type StageExecutionBatchPlan } from "../../src/studio/stage-execution.js";
import { batchStageSchema } from "../../src/studio/stage-selection.js";
import { WhisperCppSpeechTranscriber } from "../../src/alignment/transcription.js";
import { QualityGuardTTSProvider, SpeechTranscriber, type TtsQualityProgress } from "../../src/tts/quality-guard.js";
import { createEffectiveTtsProvider } from "../../src/tts/effective-provider.js";
import { acceptStoredChapterTtsSegment, prepareStoredChapterTtsSegment, loadChapterTtsQuality, regenerateStoredChapterTtsSegment, verifyStoredChapterTts } from "../../src/tts/chapter-quality.js";

const chapterParamSchema = z.number().int().positive();
const segmentParamSchema = z.number().int().min(1).max(99_999);

const slugSchema = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
function summaryArtDirectionIdentity(value: SummaryArtDirectionOverride | undefined) {
  return value?.mode === "preset" ? { mode: value.mode, presetId: value.presetId } : value?.mode === "disabled" ? { mode: value.mode } : { mode: "story-default" };
}
type StageBatchResult = {
  chapter: number;
  status: "completed" | "reused" | "blocked" | "failed";
  plan: StageExecutionBatchPlan["chapters"][number];
  error?: string;
  diagnostic?: ErrorDiagnostic;
};
type BatchArtworkCheckpoint = { plan: StageExecutionBatchPlan; results: StageBatchResult[]; preparation?: boolean };

const batchInputSchema = z.object({ chapters: z.array(z.number().int().positive()).min(1).max(2000).optional(), from: z.number().int().positive().optional(), to: z.number().int().positive().optional(), force: z.enum(["translation", "narration", "qa", "story-bible", "continuity", "tts", "audio", "all"]).optional(), stage: batchStageSchema.optional(), mode: stageExecutionModeSchema.default("selected"), continueOnError: z.boolean().default(false) }).strict().refine((value) => !(value.stage && value.force), { message: "Choose either a manual stage or the legacy force stage, not both" });
const qaRepairInputSchema = z.object({
  issueIndexes: z.array(z.number().int().nonnegative()).min(1).max(100).optional(),
  findingIds: z.array(z.string().regex(/^qaf_[a-f0-9]{24}$/)).min(1).max(100).optional(),
  targetOverrides: z.record(z.string(), z.enum(["translation", "narration", "both"])).optional(),
  targetOverridesByFindingId: z.record(z.string().regex(/^qaf_[a-f0-9]{24}$/), z.enum(["translation", "narration", "both"])).optional(),
}).strict()
  .refine((value) => Boolean(value.issueIndexes) !== Boolean(value.findingIds), { message: "Provide exactly one of issueIndexes or findingIds" })
  .refine((value) => !value.findingIds || !value.targetOverrides, { message: "Use targetOverridesByFindingId when selecting by finding ID" });
const qaDismissInputSchema = z.object({ issueIndexes: z.array(z.number().int().nonnegative()).min(1).max(100), disposition: z.enum(["dismissed", "manually_fixed"]).default("dismissed") }).strict();
const qaFindingIdSchema = z.string().regex(/^qaf_[a-f0-9]{24}$/);
const qaExceptionIdSchema = z.string().regex(/^qax_[a-f0-9]{24}$/);
const qaRecheckInputSchema = z.object({ mode: z.enum(["changed", "full"]).default("full") }).strict();
const qaResolveManualInputSchema = z.object({ finalText: z.string().max(500_000).optional() }).strict();
const qaFindingDismissInputSchema = z.object({
  reason: z.string().max(1_000).optional(),
  remember: z.object({ matchKind: qaExceptionSchema.shape.matchKind, value: z.string().trim().min(1).max(300) }).strict().optional(),
}).strict();

function qaRepairTargetsFor(finding: QaFinding, texts: { translation: string; narration: string }, override?: "translation" | "narration" | "both"): QaRepairTarget[] {
  if (override === "both") return ["translation", "narration"];
  if (override) return [override];
  const inference = inferQaRepairTargets(finding, texts);
  if (inference.confidence === "ambiguous") throw new QaRepairTargetAmbiguousError(["translation", "narration", "both"]);
  return inference.targets;
}

function assertQaRepairArtifacts(chapter: number, targets: QaRepairTarget[], artifacts: { translation?: string; narration?: string }): void {
  for (const target of targets) if (artifacts[target] === undefined || !artifacts[target]!.trim()) throw new QaArtifactUnavailableError(target, chapter);
}
const qaFindingFixInputSchema = z.object({ target: z.enum(["translation", "narration", "both"]).optional() }).strict();
const qaExceptionInputSchema = z.object({
  category: qaExceptionSchema.shape.category, matchKind: qaExceptionSchema.shape.matchKind,
  value: z.string().trim().min(1).max(300), reason: z.string().max(1_000).optional(),
}).strict();

async function recordQaActivityBestEffort(root: string, slug: string, type: string, summary: string): Promise<void> {
  try { await recordActivity(root, slug, type, summary); }
  catch (error) { logger.warn({ event: "qa.activity_log_failed", story: slug, type, error: error instanceof Error ? error.message : String(error) }); }
}
const previewInputSchema = z.object({ chapter: z.number().int().positive(), audioPreview: z.boolean().default(false), presets: z.object({ a: previewPresetSchema, b: previewPresetSchema }) }).strict();
const audioInputSchema = z.object({ from: z.number().int().positive().optional(), to: z.number().int().positive().optional(), force: z.boolean().default(false) }).strict();
const audiobookInputSchema = z.object({ from: z.number().int().positive(), to: z.number().int().positive(), format: z.enum(["mp3", "m4b"]), force: z.boolean().default(false), music: exportMusicSelectionSchema.default({ mode: "none" }), musicOverrides: musicOverridesSchema.optional() }).strict();
const rangeJobSchema = z.object({ from: z.number().int().positive().optional(), to: z.number().int().positive().optional(), force: z.boolean().default(false), forceEstimated: z.boolean().default(false) }).strict();
const videoExportInputSchema = rangeJobSchema.extend({ summaries: videoSummarySelectionSchema.optional(), music: exportMusicSelectionSchema.default({ mode: "none" }), musicOverrides: musicOverridesSchema.optional(), subtitleMode: z.enum(["none", "burn", "soft", "both"]).optional() }).strict();
const chapterMusicInputSchema = z.object({ chapter: z.number().int().positive(), kind: z.enum(["audio", "video"]), music: exportMusicSelectionSchema, musicOverrides: musicOverridesSchema.optional(), force: z.boolean().default(false) }).strict();
const alignmentJobSchema = z.object({ chapter: z.number().int().positive(), force: z.boolean().default(false), forceEstimated: z.boolean().default(false), requireAligned: z.boolean().default(false) }).strict();
const videoJobSchema = rangeJobSchema.extend({ subtitleMode: z.enum(["none", "burn", "soft", "both"]).optional() }).strict();
const explicitRangeJobSchema = z.object({ from: z.number().int().positive(), to: z.number().int().positive(), force: z.boolean().default(false) }).strict().refine((value) => value.to >= value.from, { message: "Range end must be at or after range start" });
const artworkJobSchema = z.object({ from: z.number().int().positive(), to: z.number().int().positive(), force: z.boolean().default(false), scene: z.string().regex(/^scene-\d{3}$/).optional(), scenes: z.array(z.string().regex(/^scene-\d{3}$/)).min(1).max(100).refine((ids) => new Set(ids).size === ids.length, "Selected scene IDs must be unique").optional(), dryRun: z.boolean().default(false), allowUnprofiledEntityIds: z.array(canonicalEntitySchema.shape.id).max(100).default([]) }).strict().refine((value) => value.to >= value.from, { message: "Range end must be at or after range start" }).refine((value) => !value.scenes || !value.scene, { message: "Choose either one scene or a scene selection" }).refine((value) => !(value.scene || value.scenes) || value.from === value.to, { message: "Selected scenes must belong to one chapter" });
const productionInputSchema = z.object({ from: z.number().int().positive(), to: z.number().int().positive(), profile: z.string().optional(), outputs: z.array(productionOutputSchema).min(1).optional(), artwork: z.boolean().optional(), repairQa: z.boolean().optional(), alignment: z.boolean().optional(), refresh: z.boolean().default(false), dryRun: z.boolean().default(false), force: productionForceSchema.optional(), audiobookFormat: z.enum(["mp3", "m4b"]).optional(), maxProviderBudgetUsd: z.number().positive().max(1_000_000).optional() }).strict().refine((value) => value.to >= value.from, { message: "Range end must be at or after range start" });

type InspectionRecord = { inspection: SourceInspection; temporaryDirectory?: string; createdAt: number; bytes: number };
export type OperationsDependencies = { motionClipProvider?: MotionClipProvider; motionTools?: FfmpegMotionTools; pipeline?: ChapterProcessor; preview?: PreviewRunner; registry?: SourceProviderRegistry; webHttp?: WebHttpClient; browserVerification?: BrowserVerificationFactory; llm?: LLMRouter; audio?: AudioMasteringProcessor; audiobook?: AudiobookProcessor; video?: VideoProcessor; videoExport?: VideoExportProcessor; scenePlanner?: LLMProvider; image?: ImageProviderSource; tts?: TTSProvider | TTSProviderRouter; censor?: CensorAudioService; alignment?: AlignmentEngine; speechTranscriber?: SpeechTranscriber; queue?: ProductionQueueService; usage?: PostgresUsageRepository };

async function attemptRollback(
  phase: string,
  operation: () => Promise<unknown>,
  failures: RollbackFailure[],
): Promise<void> {
  try {
    await operation();
  } catch (error) {
    failures.push({ phase, error });
  }
}

/** Fields tracked by the entity audit trail; only changed fields are recorded. */
const ENTITY_AUDIT_FIELDS = ["canonicalName", "type", "aliases", "canonicalNameLocked", "notes", "status", "preferredNarrationName", "aliasNarrationRules", "localizedNaming", "pronunciation", "visualProfilePolicy"] as const;

function entityPatchAuditEntries(before: CanonicalEntity, after: CanonicalEntity): EntityAuditInput[] {
  const deltaBefore: Record<string, unknown> = {};
  const deltaAfter: Record<string, unknown> = {};
  for (const field of ENTITY_AUDIT_FIELDS) {
    const previous = before[field] ?? null;
    const next = after[field] ?? null;
    if (JSON.stringify(previous) !== JSON.stringify(next)) { deltaBefore[field] = previous; deltaAfter[field] = next; }
  }
  const keys = Object.keys(deltaAfter);
  if (!keys.length) return [];
  let action: EntityAuditInput["action"] = "updated";
  if (keys.includes("canonicalName")) action = "renamed";
  else if (keys.includes("type")) action = "type_changed";
  else if (keys.some((key) => key === "preferredNarrationName" || key === "aliasNarrationRules")) action = "narration_mapping_changed";
  else if (keys.includes("localizedNaming")) action = "localized_naming_changed";
  else if (keys.includes("visualProfilePolicy")) action = "visual_profile_policy_changed";
  else if (keys.length === 1 && keys[0] === "canonicalNameLocked") action = after.canonicalNameLocked ? "locked" : "unlocked";
  return [{ entityId: after.id, action, before: deltaBefore, after: deltaAfter, source: "manual" }];
}

export class StudioOperations {
  private static readonly maxInspections = 10;
  private static readonly maxInspectionBytes = 100 * 1024 * 1024;
  private readonly inspections = new Map<string, InspectionRecord>();
  private readonly pipeline: ChapterProcessor; private readonly preview: PreviewRunner; private readonly registry: SourceProviderRegistry;
  private readonly audio: AudioMasteringProcessor; private readonly audiobook: AudiobookProcessor;
  private readonly video: VideoProcessor; private readonly videoExport: VideoExportProcessor;
  private readonly llm: LLMRouter;
  private readonly scenePlanner?: LLMProvider; private readonly image: ImageProviderSource; private readonly tts: TTSProviderRouter; private readonly censor: CensorAudioService; private readonly runtime: ReturnType<typeof createPipelineRuntime>;
  private readonly alignConfig; private readonly aligner?: AlignmentEngine; private readonly transcriber?: SpeechTranscriber;
  private readonly summaryImages: ReturnType<typeof createPipelineRuntime>["images"] | ImageProvider;
  private readonly inspectionTimer: NodeJS.Timeout; private inspectionBytes = 0;
  readonly queue?: ProductionQueueService; readonly usage?: PostgresUsageRepository;
  private readonly webHttp: WebHttpClient; private readonly browserVerification: BrowserVerificationFactory;
  private verificationSession?: BrowserVerificationSession; private verificationUrl?: string; private tomatoSession?: BrowserVerificationSession;
  private readonly motionClipProvider?: MotionClipProvider;
  private readonly motionTools?: FfmpegMotionTools;
  constructor(public readonly root: string, private readonly env: Environment, public readonly jobs = new JobManager(), dependencies: OperationsDependencies = {}) {
    this.motionClipProvider = dependencies.motionClipProvider; this.motionTools = dependencies.motionTools;
    this.jobs.configureErrorHistory(root);
    this.usage = dependencies.usage; const runtime = createPipelineRuntime(env, this.usage); this.runtime = runtime; this.llm = dependencies.llm ?? runtime.router; this.pipeline = dependencies.pipeline ?? runtime.pipeline; this.censor = dependencies.censor ?? runtime.censor ?? new FfmpegCensorAudioService(); this.preview = dependencies.preview ?? new PreviewRunner(this.llm, runtime.tts, this.censor);
    this.webHttp = dependencies.webHttp ?? createWebHttpClient(root, env);
    this.registry = dependencies.registry ?? new SourceProviderRegistry(undefined, this.webHttp);
    this.browserVerification = dependencies.browserVerification ?? createPlaywrightBrowserVerification;
    this.audio = dependencies.audio ?? runtime.audio ?? new FfmpegMasteringProcessor(); this.audiobook = dependencies.audiobook ?? new FfmpegAudiobookProcessor();
    this.video = dependencies.video ?? new FfmpegVideoProcessor(); this.videoExport = dependencies.videoExport ?? new FfmpegVideoExportProcessor();
    this.scenePlanner = dependencies.scenePlanner; this.image = dependencies.image ?? runtime.images; this.summaryImages = dependencies.image && typeof dependencies.image !== "function" ? dependencies.image : runtime.images; this.tts = dependencies.tts instanceof TTSProviderRouter ? dependencies.tts : dependencies.tts ? new TTSProviderRouter(dependencies.tts) : runtime.tts;
    this.queue = dependencies.queue; this.transcriber = dependencies.speechTranscriber; this.alignConfig = alignmentConfig(env, root); this.aligner = dependencies.alignment ?? createAlignmentEngine(this.alignConfig);
    this.inspectionTimer = setInterval(() => this.expireInspections(), 60_000); this.inspectionTimer.unref();
  }
  async openSourceVerification(raw: unknown) {
    const input = z.object({ url: z.url().refine((value) => { try { const parsed = new URL(value); return parsed.protocol === "https:" && !parsed.username && !parsed.password; } catch { return false; } }, "Verification requires a plain HTTPS URL") }).strict().parse(raw);
    if (this.verificationSession) throw new SourceConflictError("A verification window is already open. Complete or cancel it before starting another.");
    const session = this.browserVerification();
    try { await session.open(input.url); }
    catch (error) { throw new SourceUpstreamError(error instanceof Error ? error.message : "The verification window could not be opened.", { cause: error }); }
    this.verificationSession = session; this.verificationUrl = input.url;
    return { status: "open" as const };
  }
  async completeSourceVerification() {
    const session = this.verificationSession; const url = this.verificationUrl;
    if (!session || !url) throw new SourceInputError("No verification window is open.");
    const host = new URL(url).hostname.toLowerCase();
    if (host === "tomatomtl.com" && session.readTomatoChapter) {
      const provider = this.registry.getNovelProvider("tomatomtl");
      if (provider instanceof TomatoMtlSource) {
        await this.tomatoSession?.cancel();
        this.tomatoSession = session;
        provider.setChapterReader(session.readTomatoChapter.bind(session));
        this.verificationSession = undefined; this.verificationUrl = undefined;
        return { status: "verified" as const, host };
      }
    }
    this.verificationSession = undefined; this.verificationUrl = undefined;
    let harvest: { userAgent: string; cookies: Record<string, string> };
    try { harvest = await session.complete(); }
    catch (error) { throw new SourceUpstreamError(error instanceof Error ? error.message : "Browser verification could not be completed.", { cause: error }); }
    this.webHttp.setUserAgent(harvest.userAgent);
    await this.webHttp.seedCookies(host, harvest.cookies);
    return { status: "verified" as const, host };
  }
  async cancelSourceVerification() {
    const session = this.verificationSession; this.verificationSession = undefined; this.verificationUrl = undefined;
    if (session) await session.cancel();
    return { status: "cancelled" as const };
  }
  async previewMarkStagesCurrent(slug: string, raw: unknown) {
    const input = z.object({ chapters: z.array(z.number().int().positive()).min(1).max(2_000) }).strict().parse(raw);
    return inspectStagesForCurrent(this.root, slug, input.chapters);
  }
  async markStagesCurrent(slug: string, raw: unknown) {
    const result = await markStagesCurrent(this.root, slug, markCurrentInputSchema.parse(raw));
    invalidateCatalogCache(this.root, slug); await invalidateChapterStatusDerivedReads(this.root, slug); await invalidateStoryBibleDerivedReads(this.root, slug);
    return result;
  }
  async planStageExecution(slug: string, raw: unknown) {
    slugSchema.parse(slug); const input = stageExecutionInputSchema.parse(raw);
    if (input.executionPolicy === "chapter-stage" && (input.chapters.length !== 1 || input.stages.length !== 1)) throw new ConfigurationError("Chapter-stage execution requires one chapter and one stage.");
    const story = await loadStory(storyPaths(this.root, slug, 1).storyConfig);
    const { chapters: selected } = await loadImportedChapters(this.root, slug, { chapters: input.chapters, storyTitle: story.title });
    return planStageExecutionBatch({ root: this.root, story: slug, chapters: selected.map((chapter) => chapter.chapter), selectedStages: input.stages, mode: input.mode, force: input.force, executionPolicy: input.executionPolicy, storyConfig: story, openAiProcessing: input.openAiProcessing });
  }
  async inspectBatchArtworkPreflight(slug: string, raw: unknown) {
    slugSchema.parse(slug);
    const chapters = z.array(z.number().int().positive()).min(1).max(2_000);
    const input = z.object({ chapters, replannedChapters: chapters.optional() }).strict().parse(raw);
    return inspectArtworkVisualPreflight({
      root: this.root, slug, chapters: [...new Set(input.chapters)],
      replannedChapters: new Set(input.replannedChapters),
    });
  }

  async resumeBatchArtwork(id: string, raw: unknown) {
    const { allowUnprofiledEntityIds } = z.object({
      allowUnprofiledEntityIds: z.array(canonicalEntitySchema.shape.id).max(10_000).default([]),
    }).strict().parse(raw);
    return this.jobs.retry(id, job => {
      const checkpoint = (job.result as { artworkCheckpoint?: BatchArtworkCheckpoint } | undefined)?.artworkCheckpoint;
      if (job.type !== "stageExecution" || job.status !== "paused" || !checkpoint) throw new ConfigurationError("This batch is not waiting for artwork approval.");
      const { batchArtworkContinuation: _continuation, ...payload } = job.payload as Record<string, unknown>;
      const input = stageExecutionInputSchema.parse(payload);
      return this.startStageExecution(job.story, { ...input, expectedPlanFingerprint: undefined, allowUnprofiledEntityIds }, input.processingRunId, checkpoint) as Promise<Job>;
    });
  }

  startStageExecution(slug: string, raw: unknown, resumeProcessingRunId?: string, continuation?: BatchArtworkCheckpoint) {
    slugSchema.parse(slug); const input = stageExecutionInputSchema.parse(raw);
    if (input.executionPolicy === "chapter-stage" && (input.chapters.length !== 1 || input.stages.length !== 1)) throw new ConfigurationError("Chapter-stage execution requires one chapter and one stage.");
    if (input.dryRun) return this.planStageExecution(slug, input);
    const scope = jobOperationScope("stageExecution", { ...input, mode: "selected" });
    const mode = input.openAiProcessing ?? "standard";
    const processingRunId = mode === "standard" ? undefined : resumeProcessingRunId ?? randomUUID();
    const runner = async (control: import("./job-manager.js").JobControl) => {
      const shutdown = new ShutdownController();
      control.setPause(() => shutdown.request());
      control.update({ type: "stage-execution.preparing", detail: "Checking selected chapters and prerequisites", completed: 0, total: input.chapters.length });
      const makePlan = (story: Story) => planStageExecutionBatch({ root: this.root, story: slug, chapters: input.chapters, selectedStages: input.stages, mode: input.mode, force: input.force, executionPolicy: input.executionPolicy, storyConfig: story, openAiProcessing: input.openAiProcessing });
      const initialStory = await loadStory(storyPaths(this.root, slug, 1).storyConfig);
      await loadImportedChapters(this.root, slug, { chapters: input.chapters, storyTitle: initialStory.title });
      const initialPlan = continuation?.plan ?? await makePlan(initialStory);
      const reservedScope = jobOperationScope("stageExecution", { ...input, mode: "selected", stages: [...new Set(initialPlan.chapters.flatMap(chapter => chapter.runStages))] });
      await control.reserve?.(reservedScope);
      if (shutdown.isRequested && !continuation) return { status: "paused", results: [] };
      return withStoryLock(this.root, slug, "manual stage processing", async () => {
      // Settings and source imports may change while a job waits in memory.
      // Re-read them only after the filesystem lease has been acquired.
      const story = await loadStory(storyPaths(this.root, slug, 1).storyConfig);
      const { chapters: selected } = await loadImportedChapters(this.root, slug, { chapters: input.chapters, storyTitle: story.title });
      const batchPlan = continuation?.plan ?? await makePlan(story);
      const currentScope = jobOperationScope("stageExecution", { ...input, mode: "selected", stages: [...new Set(batchPlan.chapters.flatMap(chapter => chapter.runStages))] });
      if (currentScope.resources?.some(resource => !reservedScope.resources?.includes(resource))) throw new ConfigurationError("The execution plan changed while waiting and needs additional shared resources. Preview and retry the current plan.");
      if (input.expectedPlanFingerprint && input.expectedPlanFingerprint !== batchPlan.fingerprint) throw new ConfigurationError("The execution plan changed after preview. Preview the current plan before running it.");
      if (batchPlan.summary.operationCount === 0 && batchPlan.summary.blockedOperations === 0) throw new ConfigurationError("The execution plan contains no stages to run. Select stages that need work or enable regeneration, then preview again.");
      if (batchPlan.summary.blockedOperations) {
        if (input.executionPolicy === "chapter-stage") {
          const plan = batchPlan.chapters[0]!;
          const problem = plan.entries.find((entry) => entry.action === "blocked" && entry.stage !== input.stages[0]);
          const labels: Record<string, string> = { storyBible: "Context", audioMastering: "Audio", scenePlanning: "Scenes", artwork: "Artwork", video: "Video", subtitles: "Subtitles" };
          const label = labels[input.stages[0]!] ?? input.stages[0]!;
          const prerequisite = labels[problem?.stage ?? ""] ?? problem?.stage ?? "required";
          throw new ConfigurationError(`${label} cannot run because ${problem?.stage === "qa" && problem.reason.startsWith("QA status") ? problem.reason : `${prerequisite} data is ${problem?.availability ?? "unavailable"}.`}`);
        }
        throw new ConfigurationError(`${batchPlan.summary.blockedOperations} stage operation${batchPlan.summary.blockedOperations === 1 ? " is" : "s are"} blocked by unavailable prerequisites. Select prerequisite mode and preview again.`);
      }
      const artwork = batchPlan.chapters.filter(chapter => chapter.runStages.includes("artwork"));
      const preparingArtwork = (!continuation || continuation.preparation) && artwork.length > 0 &&
        batchPlan.chapters.some(chapter => chapter.runStages.includes("scenePlanning"));
      const deferred = (stage: string) => stage === "artwork" || stage === "video";
      const preparedChapters = new Set(continuation?.preparation ? continuation.results.map(item => item.chapter) : []);
      const plans = preparingArtwork ? batchPlan.chapters.filter(plan => !preparedChapters.has(plan.chapter)).map(plan => ({
        ...plan, runStages: plan.runStages.filter(stage => !deferred(stage)),
      })) : batchPlan.chapters;
      const checkArtwork = async (chapters: number[]) => inspectArtworkVisualPreflight({
        root: this.root, slug, chapters,
      });
      if (input.executionPolicy === "standard" && artwork.length && !preparingArtwork) {
        if (continuation) {
          for (const { chapter } of artwork) {
            const scenePlan = await inspectStageArtifact(this.root, slug, chapter, "scenePlanning");
            if (scenePlan.availability !== "available") throw new ConfigurationError(`Chapter ${chapter} needs a saved scene plan before artwork can resume.`);
          }
        }
        const report = await inspectArtworkVisualPreflight({
          root: this.root, slug, chapters: artwork.map(plan => plan.chapter),
          allowUnprofiledEntityIds: input.allowUnprofiledEntityIds,
        });
        if (!report.ready) {
          if (continuation) {
            const chapters = artwork.map(plan => plan.chapter);
            return { status: "paused", artworkCheckpoint: continuation, artworkApproval: { chapters, report: await checkArtwork(chapters) } };
          }
          throw new ConfigurationError(artworkPreflightBlockMessage(report));
        }
      }
      const sources = new Map(selected.map(item => [item.chapter, item]));
      const results: StageBatchResult[] = preparingArtwork ? [...continuation?.results ?? []] : [];
      for (const plan of plans) {
        // Pause only between chapters: executeStagePlan must finish all of
        // this chapter's selected stages before honoring a pause request.
        if (shutdown.isRequested) break;
        const chapter = plan.chapter; const source = sources.get(chapter)!;
        control.update({ type: "stage-execution.chapter.planned", stage: "preparing", chapter, plan, detail: "Preparing selected stages", completed: results.length, index: results.length + 1, total: batchPlan.chapters.length });
        if (plan.blockedStages.length) { results.push({ chapter, status: "blocked", plan }); continue; }
        if (!plan.runStages.length) { results.push({ chapter, status: "reused", plan }); continue; }
        try {
          const execute = () => executeStagePlan({ root: this.root, story, chapter, inputPath: source.path, source: source.source, plan, allowUnprofiledEntityIds: input.allowUnprofiledEntityIds,
            runtime: { pipeline: this.pipeline, alignment: { config: this.alignConfig, engine: this.aligner }, scenePlanner: this.scenePlanner ?? this.runtime.router.forStage(story.pipeline.scenePlanner), artworkQa: () => this.llm.forStage(story.pipeline.qa), image: this.image, video: this.video },
            onStageEvent: (event) => control.update({ type: "stage", chapter, event, completed: results.length, index: results.length + 1, total: batchPlan.chapters.length }) });
          if (processingRunId) {
            await withQueuedOpenAi(mode, join(this.stageJobsDirectory(), processingRunId, String(chapter), ...(continuation && !preparingArtwork ? ["artwork-phase"] : [])), execute);
          } else {
            await execute();
          }
          results.push({ chapter, status: "completed", plan });
        } catch (error) {
          if (!input.continueOnError) throw error;
          const diagnostic = createErrorDiagnostic(error, { chapter });
          results.push({ chapter, status: "failed", plan, error: diagnostic.summary, diagnostic });
          control.update({ type: "stage-execution.chapter.failed", chapter, error: diagnostic.summary, diagnostic });
        }
      }
      invalidateCatalogCache(this.root, slug); await invalidateChapterStatusDerivedReads(this.root, slug); await invalidateStoryBibleDerivedReads(this.root, slug);
      if (preparingArtwork) {
        if (shutdown.isRequested && results.length < batchPlan.chapters.length) {
          return { status: "paused", preparationCheckpoint: { plan: batchPlan, results, preparation: true } };
        }
        const failed = new Set(results.filter(item => item.status === "failed").map(item => item.chapter));
        const deferredPlans = batchPlan.chapters.flatMap(plan => {
          if (failed.has(plan.chapter)) return [];
          const prepared = results.some(item => item.chapter === plan.chapter);
          const runStages = prepared ? plan.runStages.filter(deferred) : plan.runStages;
          return runStages.length ? [{ ...plan, runStages }] : [];
        });
        const artworkChapters = deferredPlans.filter(plan => plan.runStages.includes("artwork")).map(plan => plan.chapter);
        if (deferredPlans.length) {
          const checkpoint = { plan: { ...batchPlan, chapters: deferredPlans }, results };
          const report = await checkArtwork(artworkChapters);
          return { status: "paused", artworkCheckpoint: checkpoint, artworkApproval: { chapters: artworkChapters, report } };
        }
      }
      const phaseResults = results.slice();
      if (continuation && !preparingArtwork) {
        const completed = new Set(results.map(item => item.chapter));
        results.push(...continuation.results.filter(item => !completed.has(item.chapter)));
        for (const item of phaseResults) {
          const prior = continuation.results.find(result => result.chapter === item.chapter);
          if (prior?.status === "completed") item.plan = { ...item.plan, runStages: [...prior.plan.runStages, ...item.plan.runStages] };
        }
        if (shutdown.isRequested && phaseResults.length < plans.length) {
          const remaining = plans.filter(plan => !completed.has(plan.chapter));
          const artworkChapters = remaining.filter(plan => plan.runStages.includes("artwork")).map(plan => plan.chapter);
          const report = await checkArtwork(artworkChapters);
          return { status: "paused", artworkCheckpoint: { plan: { ...batchPlan, chapters: remaining }, results }, artworkApproval: { chapters: artworkChapters, report } };
        }
      }
      const failedChapters = results.filter((item) => item.status === "failed").length;
      const paused = shutdown.isRequested && results.length < batchPlan.chapters.length;
      return { status: paused ? "paused" : failedChapters ? "completed_with_errors" : "completed", stopReason: failedChapters ? `${failedChapters} of ${results.length} chapters failed. See the chapter errors below.` : undefined, fingerprint: batchPlan.fingerprint, results, summary: { ...batchPlan.summary, completedOperations: results.filter((item) => item.status === "completed").reduce((count, item) => count + item.plan.runStages.length, 0), completedChapters: results.filter((item) => item.status === "completed").length, reusedChapters: results.filter((item) => item.status === "reused").length, blockedChapters: results.filter((item) => item.status === "blocked").length, failedChapters } };
      });
    };
    const payload = { ...input, processingRunId, ...(continuation ? { batchArtworkContinuation: continuation } : {}) };
    const durable = processingRunId || continuation || (input.executionPolicy === "standard" &&
      (input.stages.includes("artwork") || input.stages.includes("video")) &&
      (input.stages.includes("scenePlanning") || input.mode === "prerequisites"));
    return durable
      ? this.jobs.createDurable(this.stageJobsDirectory(), slug, runner, payload, "stageExecution", scope)
      : this.jobs.create("stageExecution", slug, runner, payload, scope);

  }

  novelProviders() { return this.registry.listNovelProviders(); }
  diagnoseNovelProvider(id: string) { return this.registry.diagnoseNovelProvider(novelProviderIdSchema.parse(id)); }
  setNovelProviderEnabled(id: string, raw: unknown) { const provider = novelProviderIdSchema.parse(id); const input = z.object({ enabled: z.boolean() }).strict().parse(raw); input.enabled ? this.registry.enableNovelProvider(provider) : this.registry.disableNovelProvider(provider); return this.registry.listNovelProviders().find((item) => item.id === provider)!; }
  async searchNovelSources(raw: unknown) {
    const input = z.object({ query: z.string().trim().min(1).max(200), providers: z.array(novelProviderIdSchema).max(20).optional(), limit: z.number().int().min(1).max(100).default(50) }).strict().parse(raw);
    return this.registry.searchNovels(input.query, input.providers, input.limit);
  }

  async attachNovelSource(slug: string, raw: unknown) {
    slugSchema.parse(slug);
    const input = z.object({ url: z.url() }).strict().parse(raw);
    const providerId = this.registry.novelProviderIdForUrl(input.url);
    if (!providerId) throw new SourceInputError("No novel provider recognizes this URL");
    const provider = this.registry.getNovelProvider(providerId);
    // Association changes configuration only; chapter replacement remains an import action.
    const book = await provider.getBook(input.url);
    return withStoryLock(this.root, slug, "attach novel source", async () => {
      const paths = storyPaths(this.root, slug, 1); const current = await loadStory(paths.storyConfig);
      if (current.sources.some((source) => source.provider === providerId && source.bookId === book.bookId)) return current;
      const source = storyNovelSourceSchema.parse({ provider: providerId, bookId: book.bookId, url: book.url, title: book.title, author: book.author, addedAt: new Date().toISOString(), priority: provider.descriptor?.priority ?? 100, enabled: true });
      const story = storySchema.parse({ ...current, sources: [...current.sources, source] });
      await atomicWriteJson(paths.storyConfig, story); invalidateCatalogCache(this.root, slug);
      await recordActivity(this.root, slug, "source.attached", `Attached ${provider.displayName}: ${book.title}`);
      return story;
    });
  }

  async updateNovelSourcePriorities(slug: string, raw: unknown) {
    slugSchema.parse(slug);
    const input = z.object({ sources: z.array(z.object({ provider: novelProviderIdSchema, bookId: z.string().min(1), priority: z.number().int().min(0).max(10_000), enabled: z.boolean() }).strict()).max(100) }).strict().parse(raw);
    const keys = new Set(input.sources.map((source) => `${source.provider}\0${source.bookId}`));
    if (keys.size !== input.sources.length) throw new ConfigurationError("Each configured novel source may appear only once");
    return withStoryLock(this.root, slug, "novel source priority update", async () => {
      const paths = storyPaths(this.root, slug, 1); const current = await loadStory(paths.storyConfig);
      const currentKeys = new Set(current.sources.map((source) => `${source.provider}\0${source.bookId}`));
      for (const key of keys) if (!currentKeys.has(key)) throw new ConfigurationError("Source priority updates may only reference sources already attached to this story");
      const changes = new Map(input.sources.map((source) => [`${source.provider}\0${source.bookId}`, source]));
      const sources = current.sources.map((source) => storyNovelSourceSchema.parse({ ...source, ...(changes.get(`${source.provider}\0${source.bookId}`) ?? {}) }));
      const story = storySchema.parse({ ...current, sources }); await atomicWriteJson(paths.storyConfig, story);
      await recordActivity(this.root, slug, "source.priority", "Updated novel source priority and availability"); invalidateCatalogCache(this.root, slug); return story;
    });
  }

  async inspectSource(input: { url?: string; file?: Uint8Array; filename?: string; files?: Array<{ name: string; text: string }>; type?: SourceType; from?: number; to?: number; chapter?: number; splitChapters?: boolean; allowGaps?: boolean; acquisition?: "html" | "bulk-download" }, context?: { story: string; additive: boolean }, progressOptions: Pick<import("../../src/source/types.js").SourceInspectOptions, "onProgress" | "signal"> = {}) {
    progressOptions.signal?.throwIfAborted();
    progressOptions.onProgress?.({ phase: "preparing" });
    this.expireInspections(); let source: string; let temporaryDirectory: string | undefined;
    const type = input.type === undefined ? undefined : sourceTypeSchema.parse(input.type);
    try {
      if (input.url) { let url: URL; try { url = new URL(input.url); } catch (error) { throw new SourceInputError("Source URL is invalid", { cause: error }); } if (url.protocol !== "https:") throw new SourceInputError("Only HTTPS source URLs are allowed"); source = url.toString(); }
      else if (input.files) {
        if (!input.files.length || input.files.length > 2_000) throw new Error("Select between 1 and 2,000 TXT chapter files");
        temporaryDirectory = join(this.root, ".ai-story-studio", "tmp", `source-${randomUUID()}`); await mkdir(temporaryDirectory, { recursive: true }); let total = 0; const names = new Set<string>();
        for (const file of input.files) { const safeName = basename(file.name); if (safeName !== file.name || !safeName.toLowerCase().endsWith(".txt")) throw new Error("Chapter folders may contain only top-level TXT files"); if (names.has(safeName.toLowerCase())) throw new Error(`Duplicate chapter filename: ${safeName}`); names.add(safeName.toLowerCase()); total += Buffer.byteLength(file.text); if (total > 50 * 1024 * 1024) throw new Error("Chapter folder exceeds the 50 MB inspection limit"); await writeFile(join(temporaryDirectory, safeName), file.text, "utf8"); }
        source = temporaryDirectory;
      } else {
        if (!input.file?.length || !input.filename) throw new Error("Select a TXT, EPUB, or DOCX file");
        const safeName = basename(input.filename); if (safeName !== input.filename || !/\.(txt|epub|docx)$/i.test(safeName)) throw new Error("Only top-level TXT, EPUB, and DOCX files are supported");
        temporaryDirectory = join(this.root, ".ai-story-studio", "tmp", `source-${randomUUID()}`); await mkdir(temporaryDirectory, { recursive: true }); source = join(temporaryDirectory, safeName); await writeFile(source, input.file);
      }
      const { provider, semanticType } = await this.registry.resolve(source, type); const remote = semanticType === "fanqie" || semanticType === "web";
      if (remote && ((input.from === undefined) !== (input.to === undefined))) throw new SourceInputError("Remote chapter ranges require both from and to");
      if (input.acquisition === "bulk-download" && (!remote || !supportsBulk(provider))) throw new SourceValidationError("The selected source does not support full-manuscript downloads");
      let inspection = await this.registry.inspect(provider, source, { ...progressOptions, semanticType, from: input.from, to: input.to, chapter: input.chapter, splitChapters: input.splitChapters, allowGaps: input.allowGaps, acquisition: input.acquisition });
      if (remote && context?.story && inspection.warnings.some((warning) => warning.code === "unavailable_chapter")) inspection = await this.applyConfiguredFallbacks(context.story, inspection, input.from, input.to, progressOptions);
      progressOptions.signal?.throwIfAborted();
      progressOptions.onProgress?.({ phase: "preview" });
      const previousRaw = context ? await readJsonIfExists<SourceManifest>(storyPaths(this.root, context.story, 1).sourceManifest) : undefined;
      const previous = previousRaw ? sourceManifestSchema.safeParse(previousRaw) : undefined;
      if (context?.additive && previousRaw && !previous?.success) throw new SourceConflictError(`Cannot safely update '${context.story}' because its source manifest is invalid`);
      const storedInspection = { ...inspection, additive: Boolean(context?.additive && previous?.success) };
      const bytes = storedInspection.chapters.reduce((sum, item) => sum + Buffer.byteLength(item.text), 0);
      if (this.inspections.size >= StudioOperations.maxInspections || this.inspectionBytes + bytes > StudioOperations.maxInspectionBytes) {
        throw new SourceConflictError("Too many pending source inspections; import an existing inspection or wait for it to expire");
      }
      const id = randomUUID(); this.inspections.set(id, { inspection: storedInspection, temporaryDirectory, createdAt: Date.now(), bytes }); this.inspectionBytes += bytes;
      const selected = storedInspection.chapters.map((item) => item.ref); const available = storedInspection.directory?.length ?? selected.length;
      const update = previous?.success ? await sourceUpdatePreview(storyPaths(this.root, context!.story, 1).source, previous.data, storedInspection) : undefined;
      return { id, type: storedInspection.sourceType, title: storedInspection.title, author: storedInspection.author, language: storedInspection.language,
        chapterCount: selected.length, availableChapterCount: available, chapters: selected.slice(0, 200), truncated: selected.length > 200,
        warnings: storedInspection.warnings, metadata: storedInspection.metadata, update };
    } catch (error) { if (temporaryDirectory) await rm(temporaryDirectory, { recursive: true, force: true }); throw error; }
  }

  async importInspection(slug: string, inspectionId: string, allowGaps = false, overwriteExisting = true) {
    slugSchema.parse(slug); const record = this.inspections.get(inspectionId); if (!record) throw new Error("Inspection expired or was not found");
    try { validateImportable(record.inspection.chapters, record.inspection.warnings, allowGaps); }
    catch (error) { if (error instanceof SourceOperationError) throw error; throw new SourceValidationError(error instanceof Error ? error.message : String(error), { cause: error }); }
    const result = await withStoryLock(this.root, slug, "web source import", async () => {
        const paths = storyPaths(this.root, slug, record.inspection.chapters[0]?.ref.chapter ?? 1); const existed = await exists(paths.storyConfig);
        let story = existed ? await loadStory(paths.storyConfig) : await newStoryWithDefaults(this.root, slug, this.env); story = applySourceMetadata(story, record.inspection, !existed);
        const result = await importSource(this.root, slug, record.inspection, async () => { await atomicWriteJson(paths.storyConfig, story); await atomicWriteJson(paths.pipelineConfig, story.pipeline); }, { overwriteExisting });
        return { status: result.status, story, added: result.added, modified: result.modified, removed: result.removed, chapters: result.manifest.chapters.length };
      });
    try { await this.discardInspection(inspectionId); }
    catch (error) { logger.warn({ event: "web.inspection.cleanup_failed", inspectionId, error: error instanceof Error ? error.message : String(error) }); }
    await recordActivity(this.root, slug, "source.imported", `Imported ${result.added.length} new and updated ${result.modified.length} chapters`); invalidateCatalogCache(this.root, slug); await invalidateChapterStatusDerivedReads(this.root, slug); await invalidateStoryBibleDerivedReads(this.root, slug); return result;
  }

  private async applyConfiguredFallbacks(slug: string, primary: SourceInspection, from?: number, to?: number, progressOptions: Pick<import("../../src/source/types.js").SourceInspectOptions, "onProgress" | "signal"> = {}): Promise<SourceInspection> {
    const story = await loadStory(storyPaths(this.root, slug, 1).storyConfig);
    const inferred = story.source.url ? this.registry.novelProviderIdForUrl(story.source.url) : undefined;
    const configured: Array<{ provider: NovelProviderId; bookId: string; url: string }> = story.sources.length
      ? [...story.sources].filter((item) => item.enabled).sort((left, right) => left.priority - right.priority)
      : inferred && story.source.url ? [{ provider: inferred, bookId: story.source.externalId ?? "unknown", url: story.source.url }] : [];
    const candidates = configured.filter((item) => item.url !== primary.origin?.url);
    if (!candidates.length) return primary;
    const requested = new Set<number>(); const start = from ?? primary.directory?.[0]?.chapter; const end = to ?? primary.directory?.at(-1)?.chapter;
    if (start !== undefined && end !== undefined) for (let chapter = start; chapter <= end; chapter++) requested.add(chapter);
    for (const item of primary.chapters) requested.delete(item.ref.chapter);
    const attempts: Array<{ provider: string; chapter: number; status: string; reason: string; extractedCharacters?: number; expectedCharacters?: number }> = [];
    for (const warning of primary.warnings.filter((item) => item.code === "unavailable_chapter")) {
      const chapter = primary.directory?.find((item) => item.sourceId === warning.sourceId)?.chapter ?? numberFromMessage(warning.message);
      if (chapter) attempts.push({ provider: String(primary.metadata?.provider ?? primary.sourceType), chapter, status: validationStatusFromMessage(warning.message), reason: warning.message });
    }
    const previousRaw = await readJsonIfExists<SourceManifest>(storyPaths(this.root, slug, 1).sourceManifest); const previous = previousRaw ? sourceManifestSchema.safeParse(previousRaw) : undefined;
    if (previous?.success) for (const item of previous.data.chapters) requested.delete(item.chapter);
    const chapters = [...primary.chapters]; const directory = new Map((primary.directory ?? []).map((item) => [item.chapter, item]));
    for (const candidate of candidates) {
      if (!requested.size) break;
      progressOptions.signal?.throwIfAborted();
      progressOptions.onProgress?.({ phase: "fallback", provider: candidate.provider });
      try {
        const { provider } = await this.registry.resolve(candidate.url); const catalog = await this.registry.inspect(provider, candidate.url, progressOptions);
        const available = (catalog.directory ?? []).filter((item) => requested.has(item.chapter)).map((item) => item.chapter);
        if (!available.length) { for (const chapter of requested) attempts.push({ provider: candidate.provider, chapter, status: "INVALID", reason: "Chapter is absent from this provider's catalog" }); continue; }
        const fallback = await this.registry.inspect(provider, candidate.url, { ...progressOptions, chapters: available });
        for (const warning of fallback.warnings.filter((item) => item.code === "unavailable_chapter")) {
          const chapter = fallback.directory?.find((item) => item.sourceId === warning.sourceId)?.chapter;
          if (chapter) attempts.push({ provider: candidate.provider, chapter, status: validationStatusFromMessage(warning.message), reason: warning.message });
        }
        for (const item of fallback.chapters) {
          if (!requested.has(item.ref.chapter)) continue;
          chapters.push(item); directory.set(item.ref.chapter, item.ref); requested.delete(item.ref.chapter);
          const validation = item.ref.metadata.validation as { status?: string; evidence?: { extractedCharacters?: number; expectedCharacters?: number } } | undefined;
          attempts.push({ provider: candidate.provider, chapter: item.ref.chapter, status: validation?.status ?? "COMPLETE", reason: "Accepted as the first complete configured fallback", extractedCharacters: validation?.evidence?.extractedCharacters, expectedCharacters: validation?.evidence?.expectedCharacters });
        }
      } catch (error) {
        progressOptions.signal?.throwIfAborted();
        for (const chapter of requested) attempts.push({ provider: candidate.provider, chapter, status: /challenge|captcha|interstitial|browser-verification/i.test(String(error)) ? "CHALLENGE_REQUIRED" : /blocked|access denied/i.test(String(error)) ? "BLOCKED" : "INVALID", reason: error instanceof Error ? error.message : String(error) });
      }
    }
    const unresolved = primary.warnings.filter((warning) => warning.code !== "unavailable_chapter");
    for (const chapter of requested) unresolved.push({ code: "unavailable_chapter", message: `Chapter ${chapter} is unavailable from every configured source`, sourceId: String(chapter) });
    chapters.sort((a, b) => a.ref.chapter - b.ref.chapter);
    return { ...primary, sourceType: chapters.some((item) => item.ref.sourceType === "web") ? "web" : primary.sourceType, chapters,
      directory: [...directory.values()].sort((a, b) => a.chapter - b.chapter), warnings: unresolved,
      fingerprint: fingerprint({ primary: primary.fingerprint, fallbackChapters: chapters.map((item) => ({ chapter: item.ref.chapter, provider: item.ref.metadata.provider, sourceId: item.ref.sourceId })) }),
      metadata: { ...primary.metadata, fallbackAttempts: attempts } };
  }

  getGlobalSettings() { return loadGlobalSettings(this.root, this.env); }
  updateGlobalSettings(raw: unknown) { return saveGlobalSettings(this.root, raw); }
  getSystemStatus() { return systemStatus(this.env, this.root); }
  async createStory(raw: unknown) { const story = await createBlankStory(this.root, this.env, raw); invalidateCatalogCache(this.root, story.slug); return story; }
  async createStoryWithInspection(raw: unknown, inspectionId: string) {
    const created = await createBlankStory(this.root, this.env, raw);
    try { const story = (await this.importInspection(created.slug, inspectionId)).story; invalidateCatalogCache(this.root, created.slug); return story; }
    catch (error) { await rm(storyPaths(this.root, created.slug, 1).story, { recursive: true, force: true }); invalidateCatalogCache(this.root, created.slug); throw error; }
  }
  async updateMetadata(slug: string, raw: unknown) { const story = await updateStoryMetadata(this.root, slug, raw); invalidateCatalogCache(this.root, slug); return story; }

  startMetadataTranslation(slug: string) {
    slugSchema.parse(slug);
    return this.jobs.create("metadataTranslation", slug, async (control) => withStoryLock(this.root, slug, "story metadata translation", async () => {
      control.update({ type: "job.preparing", label: "Checking the original title, description, and language" });
      const paths = storyPaths(this.root, slug, 1); const current = await loadStory(paths.storyConfig);
      const source = current.metadataTranslationSource;
      if (sameLanguage(source?.language ?? current.sourceLanguage, current.outputLanguage)) {
        if (!source) return { story: current, reused: true };
        const story = storySchema.parse({ ...current, title: source.title, author: source.author, description: source.description, tags: source.tags,
          originalTitle: current.originalTitle ?? source.title, metadataTranslatedAt: undefined });
        const reused = story.title === current.title && story.author === current.author && story.description === current.description
          && JSON.stringify(story.tags) === JSON.stringify(current.tags) && current.metadataTranslatedAt === undefined;
        if (!reused) {
          await invalidateStoryForConfigChange(this.root, slug, current, story); await atomicWriteJson(paths.storyConfig, story);
          await recordActivity(this.root, slug, "story.metadata_restored", `Restored original story metadata for ${story.outputLanguage}`); invalidateCatalogCache(this.root, slug);
        }
        return { story, reused, restored: true };
      }
      const provider = this.runtime.router.forStage(current.pipeline.translation);
      control.update({ type: "job.processing", label: "Translating the reader metadata" });
      const result = await withUsageScope({ story: slug, stage: "metadataTranslation" }, () => translateStoryMetadata(provider, current.pipeline.translation, current));
      const story = storySchema.parse({ ...current, title: result.translated.title, author: result.translated.author ?? result.source.author, description: result.translated.description, tags: result.translated.tags,
        originalTitle: current.originalTitle ?? result.source.title, metadataTranslationSource: result.source, metadataTranslatedAt: new Date().toISOString() });
      await invalidateStoryForConfigChange(this.root, slug, current, story); await atomicWriteJson(paths.storyConfig, story);
      await recordActivity(this.root, slug, "story.metadata_translated", `Translated story metadata to ${story.outputLanguage}`); invalidateCatalogCache(this.root, slug);
      return { story, reused: false };
    }));
  }
  async updateCover(slug: string, filename: string, bytes: Uint8Array) { const result = await saveCover(this.root, slug, filename, bytes); invalidateCatalogCache(this.root, slug); return result; }
  async duplicateProject(slug: string, raw: unknown) { const input = z.object({ slug: slugSchema, mode: z.enum(["settings", "full"]) }).strict().parse(raw); const result = await duplicateStory(this.root, slug, input.slug, input.mode); invalidateCatalogCache(this.root, result.slug); return result; }
  async deleteProject(slug: string, raw: unknown) { const input = z.object({ confirmation: z.string() }).strict().parse(raw); const result = await deleteStory(this.root, slug, input.confirmation); invalidateCatalogCache(this.root, slug); invalidateStoryReadCache(this.root, slug, "artwork-output-index"); return result; }
  createBackup(slug: string, raw: unknown) { const input = z.object({ includeMedia: z.boolean().default(false) }).strict().parse(raw); return buildStoryBackup(this.root, slug, input.includeMedia); }
  async restoreBackup(path: string) { const result = await restoreStoryBackupFile(this.root, path); await invalidateArtworkOutputIndex(this.root, result.slug); return result; }
  storageUsage(slug: string) { return getStorageUsage(this.root, slug); }
  recentActivity(slug: string, limit?: number) { return readActivity(this.root, slug, limit); }
  async cleanup(slug: string, raw: unknown) { const input = z.object({ kind: cleanupKindSchema }).strict().parse(raw); const result = await cleanupStory(this.root, slug, input.kind); invalidateCatalogCache(this.root, slug); return result; }

  startBatch(slug: string, raw: unknown) {
    slugSchema.parse(slug); const input = batchInputSchema.parse(raw);
    return this.jobs.create("batch", slug, async (control) => withStoryLock(this.root, slug, "web batch", async () => {
      const story = await loadStory(storyPaths(this.root, slug, 1).storyConfig); const imported = await loadImportedChapters(this.root, slug);
      const selected = input.chapters ? selectChapterNumbers(imported.chapters, input.chapters) : selectChapterRange(imported.chapters, input.from, input.to); const state = createBatchState({ root: this.root, story: slug, inputDirectory: imported.directory, chapters: selected, allowGaps: true, continueOnError: input.continueOnError, delayMs: 0, force: input.force, stopAfter: batchStopAfter(input.force), stage: input.stage, mode: input.mode });
      const shutdown = new ShutdownController(); control.setPause(() => shutdown.request());
      const processor: ChapterProcessor = input.stage ? { run: async (request) => {
        // Legacy /batch callers selected one stage as an explicit rerun action. Preserve that
        // long-standing force behavior here; the new /stages/plan + /stages/run dispatcher
        // passes its own `force` flag unchanged and never inherits this legacy default.
        const plan = await planStageExecution({ root: this.root, story: slug, chapter: request.chapter, selectedStages: [input.stage!], mode: input.mode, force: true });
        await executeStagePlan({ root: this.root, story, chapter: request.chapter, inputPath: request.inputPath, source: request.source, plan,
          runtime: { pipeline: this.pipeline, alignment: { config: this.alignConfig, engine: this.aligner }, scenePlanner: this.scenePlanner ?? this.runtime.router.forStage(story.pipeline.scenePlanner), artworkQa: () => this.llm.forStage(story.pipeline.qa), image: this.image, video: this.video }, onStageEvent: request.onStageEvent });
      } } : this.pipeline;
      return new BatchRunner(processor).run({ root: this.root, story, chapters: selected, state, shutdown, retry: retryConfigSchema.parse({}),
        onProgress: (event: ProgressEvent) => control.update(event) }).then(async (result) => { await invalidateChapterStatusDerivedReads(this.root, slug); await invalidateStoryBibleDerivedReads(this.root, slug); return result; });
    }), input);
  }

  async productionPlan(slug: string, raw: unknown) { slugSchema.parse(slug); const input = productionInputSchema.parse(raw); const story = await loadStory(storyPaths(this.root, slug, 1).storyConfig); const plan=(await planProduction({ root: this.root, story, ...input, dryRun: true }, { loadChapters: async () => (await loadImportedChapters(this.root, slug)).chapters })).plan;const analytics=this.usage?await this.usage.summary({story:slug}):{dimensions:[]};return{...plan,costEstimate:estimatePlanCost(plan,analytics as any,story)}; }
  async costAnalytics(slug: string, filters: Parameters<PostgresUsageRepository["summary"]>[0]) { slugSchema.parse(slug); if (!this.usage) throw new Error("Cost analytics requires DATABASE_URL"); return this.usage.summary({ ...filters, story: slug }); }
  async costRecords(slug: string, filters: Parameters<PostgresUsageRepository["list"]>[0]) { slugSchema.parse(slug); if (!this.usage) throw new Error("Cost analytics requires DATABASE_URL"); return this.usage.list({ ...filters, story: slug }); }
  async appCostAnalytics(filters: Parameters<PostgresUsageRepository["summary"]>[0]) { if (!this.usage) throw new Error("Cost analytics requires DATABASE_URL"); return this.usage.summary(filters); }

  listSummaries(slug: string, options?: Parameters<SummaryService["list"]>[1]) { slugSchema.parse(slug); return new SummaryService(this.root, this.llm).list(slug, options); }
  listSummaryPage(slug: string, options: Parameters<SummaryService["page"]>[1]) { slugSchema.parse(slug); return new SummaryService(this.root, this.llm).page(slug, options); }
  summaryMedia() { return new SummaryMediaService(this.root, this.llm, this.tts, this.censor, this.audio, () => this.optionalSpeechTranscriber()); }
  stageJobsDirectory() { return join(this.root, ".data", "stage-jobs"); }
  summaryJobsDirectory() { return join(this.root, ".data", "summary-jobs"); }
  summaryVisuals(images = this.summaryImages) { return new SummaryVisualService(this.root, this.summaryMedia(), images, this.video, this.alignConfig, this.aligner, undefined, model => this.llm.forStage(model)); }
  getStoredSummary(slug: string, id: string) { slugSchema.parse(slug); return new SummaryService(this.root, this.llm).get(slug, id); }
  getSummary(slug: string, id: string) { slugSchema.parse(slug); return this.summaryVisuals().get(slug, id); }
  summarySpeech(slug: string, id: string) { slugSchema.parse(slug); return this.summaryMedia().speech(slug, id); }
  startSummaryMedia(slug: string, id: string, stage: "narration" | "audio" | "scenes" | "artwork" | "video" | "produce", raw: unknown) {
    slugSchema.parse(slug); const input = stage === "produce" ? summaryProduceInputSchema.parse(raw) : stage === "scenes" ? summaryTimingInputSchema.parse(raw) : ["artwork", "video"].includes(stage) ? summaryVisualInputSchema.parse(raw) : summaryMediaInputSchema.parse(raw);
    const initialDetail = stage === "produce"
      ? "Preparing summary production"
      : stage === "narration"
        ? "Preparing summary narration"
        : stage === "audio"
          ? "Preparing summary audio"
          : stage === "scenes"
            ? "Preparing summary scenes"
            : stage === "artwork"
              ? "Preparing summary artwork"
              : "Preparing summary video";
    return this.jobs.createDurable(this.summaryJobsDirectory(), slug, async (control) => withStoryLock(this.root, slug, `summary ${stage}`, async () => {
      control.update({
        type: "summary.progress",
        summaryId: id,
        operation: stage,
        phase: "preparing",
        detail: initialDetail,
      });
      const shutdown = new ShutdownController(); control.setPause(() => shutdown.request());
      const progress = (event: unknown) => {
        if (typeof event === "object" && event !== null) {
          const ev = event as Record<string, unknown>;
          const type = typeof ev.type === "string" ? ev.type : "";
          if (type.startsWith("summary.artwork.") || type.startsWith("summary.reupscale.")) {
            control.update({ summaryId: id, operation: stage, ...ev });
            return;
          }
          if (type === "summary.progress") {
            control.update({ summaryId: id, operation: stage, ...ev });
            return;
          }
          control.update({
            type: "summary.progress",
            summaryId: id,
            operation: stage,
            ...ev,
          });
          return;
        }
        control.update(event);
      };
      const result: unknown = await withUsageScope<unknown>({ story: slug, stage: stage === "audio" ? "tts" : stage === "scenes" ? "scenePlanning" : stage === "artwork" ? "artwork" : stage === "video" ? "video" : "narration" }, () => stage === "narration" ? this.summaryMedia().narration(slug, id, input) : stage === "audio" ? this.summaryMedia().audio(slug, id, input, progress) : stage === "produce" ? this.summaryVisuals().produce(slug, id, input, progress, () => shutdown.isRequested) : stage === "artwork" ? this.summaryVisuals().artworkWithReview(slug, id, input, progress, () => shutdown.isRequested) : this.summaryVisuals()[stage](slug, id, input, progress));
      return shutdown.isRequested ? { status: "paused", summary: result } : result;
    }), { summaryId: id, operation: stage });
  }
  editSummaryScenes(slug: string, id: string, raw: unknown) { slugSchema.parse(slug); return withSummaryLock(this.root, slug, id, "summary scene edits", () => this.summaryVisuals().editScenes(slug, id, raw)); }
  updateSummaryScene(slug: string, id: string, scene: string, raw: unknown) { slugSchema.parse(slug); z.string().regex(/^scene-\d{3}$/).parse(scene); return withSummaryLock(this.root, slug, id, "summary single scene edit", () => this.summaryVisuals().updateScene(slug, id, scene, raw)); }
  previewSummarySceneRegeneration(slug: string, id: string, scene: string, raw: unknown) {
    slugSchema.parse(slug); z.string().regex(/^scene-\d{3}$/).parse(scene);
    return withUsageScope({ story: slug, stage: "scenePlanning" }, () =>
      this.summaryMedia().previewSceneRegeneration(slug, id, scene, raw, saved => this.sceneImagePromptContext(slug, saved, { summaryId: id })));
  }
  applySummarySceneRegeneration(slug: string, id: string, scene: string, raw: unknown) {
    slugSchema.parse(slug); z.string().regex(/^scene-\d{3}$/).parse(scene);
    return withSummaryLock(this.root, slug, id, "summary scene regeneration apply", () =>
      this.summaryVisuals().applySceneRegeneration(slug, id, scene, raw, saved => this.sceneImagePromptContext(slug, saved, { summaryId: id })));
  }
  summarySceneArtworkGrounding(slug: string, id: string) { slugSchema.parse(slug); return this.summaryVisuals().sceneArtworkGrounding(slug, id); }
  summarySceneContinuity(slug: string, id: string) { slugSchema.parse(slug); return this.summaryVisuals().sceneContinuityDetail(slug, id); }
  updateSummarySceneContinuity(slug: string, id: string, scene: string, raw: unknown) { slugSchema.parse(slug); return withSummaryLock(this.root, slug, id, "summary visual continuity override", () => this.summaryVisuals().updateSceneContinuity(slug, id, scene, raw)); }
  resetSummarySceneContinuity(slug: string, id: string, scene: string) { slugSchema.parse(slug); return withSummaryLock(this.root, slug, id, "summary visual continuity reset", () => this.summaryVisuals().resetSceneContinuity(slug, id, scene)); }
  async inspectSummaryArtworkVisualPreflight(slug: string, id: string, raw: unknown) {
    slugSchema.parse(slug);
    const input = summaryVisualInputSchema.parse(raw);
    const report = await this.summaryVisuals().artwork(slug, id, { ...input, dryRun: true });
    if (!("preflight" in report)) throw new Error("Summary artwork inspection did not produce a Visual Profile report");
    return { ...report.preflight, imageCountEstimate: report.imagesToGenerate, sceneIds: report.sceneIds };
  }
  reviewSummaryArtwork(slug: string, id: string, scene: string, review: unknown) { slugSchema.parse(slug); return withSummaryLock(this.root, slug, id, "summary artwork review", () => this.summaryVisuals().reviewArtwork(slug, id, scene, review)); }
  reviewSummaryArtworkVersion(slug: string, id: string, scene: string, version: string) { slugSchema.parse(slug); return withSummaryLock(this.root, slug, id, "summary artwork version review", () => this.summaryVisuals().reviewArtworkVersion(slug, id, scene, version)); }
  async estimateSummaryArtwork(slug: string, id: string, raw: unknown) {
    slugSchema.parse(slug);
    const input = summaryVisualInputSchema.parse(raw);
    const result = await this.summaryVisuals().artwork(slug, id, { ...input, dryRun: true });
    if (!("dryRun" in result)) throw new Error("Artwork estimate did not return a dry-run plan");
    const story = await loadStory(storyPaths(this.root, slug, 1).storyConfig);
    const grounding = await this.summaryVisuals().sceneArtworkGrounding(slug, id);
    const selected = new Set(result.sceneIds);
    return { imagesToGenerate: result.imagesToGenerate, reusable: result.reusable, derivativesToBuild: result.derivativesToBuild, sceneIds: result.sceneIds,
      missing: grounding.filter((scene) => selected.has(scene.sceneId) && scene.status === "missing").length,
      stale: grounding.filter((scene) => selected.has(scene.sceneId) && scene.status === "stale").length,
      blockedByVisualProfiles: result.preflight.requiresDecision.length, provider: story.artwork.provider, model: story.artwork.model };
  }
  reupscaleSummaryArtwork(slug: string, id: string, raw: unknown) {
    slugSchema.parse(slug);
    const input = summaryReupscaleInputSchema.parse(raw);
    return this.jobs.createDurable(this.summaryJobsDirectory(), slug, (control) => withStoryLock(this.root, slug, "summary artwork re-upscale", () => {
      control.update({
        type: "summary.progress",
        summaryId: id,
        operation: "reupscale",
        phase: "preparing",
        detail: "Preparing summary artwork re-upscale",
      });
      return this.summaryVisuals().reupscale(slug, id, input, undefined, (event) => control.update({ summaryId: id, operation: "reupscale", ...event }));
    }), { summaryId: id, operation: "reupscale" });
  }
  editSummaryNarration(slug: string, id: string, raw: unknown) {
    slugSchema.parse(slug); summaryNarrationEditSchema.parse(raw);
    return withSummaryLock(this.root, slug, id, "summary narration edit", () => this.summaryMedia().editNarration(slug, id, raw));
  }
  startSummary(slug: string, raw: unknown) {
    slugSchema.parse(slug);
    const summaryId = `sum_${randomUUID()}`;
    return this.jobs.create("summary", slug, async (control) => withStoryLock(this.root, slug, "summary generation", async () => {
      control.update({
        type: "summary.progress",
        summaryId,
        operation: "generate",
        phase: "preparing",
        detail: "Preparing chapters",
      });
      const result = await withUsageScope({ story: slug, stage: "summary" }, () => new SummaryService(this.root, this.llm).generate(slug, raw, (event) => {
        control.update({
          ...event,
          type: "summary.progress",
          summaryId,
          operation: "generate",
          detail: event.phase === "summarizing"
            ? `Summarizing batches · ${event.completed} of ${event.total}`
            : event.phase === "combining"
              ? `Combining summaries · ${event.completed} of ${event.total}`
              : event.phase === "finalizing"
                ? `Finalizing recap · ${event.completed} of ${event.total}`
                : event.phase === "complete"
                  ? "Summary complete"
                  : "Preparing chapters",
        });
      }, summaryId));
      await recordActivity(this.root, slug, "summary.generated", `Generated summary '${result.title}' for ${result.chapters.length} chapter(s)`); return result;
    }), { summaryId, operation: "generate" });
  }
  updateSummary(slug: string, id: string, raw: unknown) { slugSchema.parse(slug); return withSummaryLock(this.root, slug, id, "summary edit", async () => {
    const service = new SummaryService(this.root, this.llm);
    const before = await service.get(slug, id);
    let result = await service.update(slug, id, raw);
    if (fingerprint(summaryArtDirectionIdentity(before.artDirectionOverride)) !== fingerprint(summaryArtDirectionIdentity(result.artDirectionOverride))) {
      result = await this.summaryVisuals().reconcileSummaryVisualFreshness(slug, result, true);
    }
    await recordActivity(this.root, slug, "summary.edited", `Edited summary '${result.title}'`);
    return result;
  }); }
  regenerateSummary(slug: string, id: string, raw: unknown) {
    slugSchema.parse(slug);
    return this.jobs.create("summary", slug, async (control) => withStoryLock(this.root, slug, "summary regeneration", async () => {
      control.update({
        type: "summary.progress",
        summaryId: id,
        operation: "regenerate",
        phase: "preparing",
        detail: "Preparing summary regeneration",
      });
      const result = await withUsageScope({ story: slug, stage: "summary" }, () => new SummaryService(this.root, this.llm).regenerate(slug, id, raw, (event) => {
        control.update({
          ...event,
          type: "summary.progress",
          summaryId: id,
          operation: "regenerate",
          detail: event.phase === "summarizing"
            ? `Summarizing batches · ${event.completed} of ${event.total}`
            : event.phase === "combining"
              ? `Combining summaries · ${event.completed} of ${event.total}`
              : event.phase === "finalizing"
                ? `Finalizing recap · ${event.completed} of ${event.total}`
                : event.phase === "complete"
                  ? "Summary complete"
                  : "Preparing summary regeneration",
        });
      }));
      await recordActivity(this.root, slug, "summary.regenerated", `Regenerated summary '${result.title}'`); return result;
    }), { summaryId: id, operation: "regenerate" });
  }
  deleteSummary(slug: string, id: string) { slugSchema.parse(slug); return withSummaryLock(this.root, slug, id, "summary deletion", async () => { const result = await new SummaryService(this.root, this.llm).delete(slug, id); await recordActivity(this.root, slug, "summary.deleted", `Deleted summary ${id}`); return result; }); }

  async editChapterText(slug: string, chapter: number, raw: unknown) { slugSchema.parse(slug); const input = chapterTextEditSchema.parse(raw); return withChapterLock(this.root, slug, chapter, "manual chapter text edit", async () => { const result = await saveChapterTextEdit(this.root, slug, chapter, input); await invalidateChapterStatusDerivedReads(this.root, slug); await invalidateStoryBibleDerivedReads(this.root, slug); await recordActivity(this.root, slug, "chapter.edited", `Edited Chapter ${chapter} ${input.field}`); return result; }); }
  async dismissQaFindings(slug: string, chapter: number, raw: unknown) {
    slugSchema.parse(slug); if (!Number.isSafeInteger(chapter) || chapter < 1) throw new ConfigurationError("Chapter must be a positive integer");
    const input = qaDismissInputSchema.parse(raw);
    return withChapterLock(this.root, slug, chapter, "QA finding dismissal", async () => {
      const paths = storyPaths(this.root, slug, chapter);
      const [qaRaw, chapterRaw] = await Promise.all([readJsonIfExists(paths.qa), readJsonIfExists<Chapter>(paths.chapterMeta)]);
      if (!qaRaw || !chapterRaw) throw new Error(`Chapter ${chapter} does not have a QA result`);
      const metadata = chapterSchema.parse(chapterRaw);
      const uniqueIndexes = [...new Set(input.issueIndexes)];
      const qa = resolveQaFindingsByIndex(qaRaw, uniqueIndexes, input.disposition, undefined, chapter);
      const activeIssues = activeQaIssues(qa);
      await persistQaStateWithMetadata(paths, qa, metadata, (outputFingerprint, prior) => ({
        ...prior,
        quality: { status: qa.status, score: qa.score, issueCategories: [...new Set(activeIssues.map((issue) => issue.category))] },
        stages: { ...prior.stages, qa: { ...prior.stages.qa, outputFingerprint } },
        updatedAt: new Date().toISOString(),
      }));
      invalidateCatalogCache(this.root, slug); await invalidateChapterStatusDerivedReads(this.root, slug);
      const action = input.disposition === "manually_fixed" ? "Marked manually fixed" : "Dismissed";
      await recordQaActivityBestEffort(this.root, slug, input.disposition === "manually_fixed" ? "chapter.qa_manually_fixed" : "chapter.qa_dismissed", `${action} ${uniqueIndexes.length} QA finding(s) for Chapter ${chapter}`);
      return { chapter, resolved: uniqueIndexes.length, disposition: input.disposition, qa };
    });
  }
  async startQaRepair(slug: string, chapter: number, raw: unknown) {
    slugSchema.parse(slug); const input = qaRepairInputSchema.parse(raw);
    const preflightPaths = storyPaths(this.root, slug, chapter);
    const [preflightQaRaw, preflightTranslation, preflightNarration] = await Promise.all([
      readJsonIfExists(preflightPaths.qa), readTextIfExists(preflightPaths.english), readTextIfExists(preflightPaths.narration),
    ]);
    if (!preflightQaRaw) throw new Error(`Chapter ${chapter} does not have a QA result`);
    const preflightPublicQa = qaResultSchema.parse(preflightQaRaw);
    const preflightState = migrateQaState(preflightQaRaw, { chapter });
    let snapshots: QaRepairFindingSnapshot[];
    if (input.issueIndexes) snapshots = captureQaRepairFindingSnapshotsFromIssues(preflightPublicQa.issues, preflightState.findings, input.issueIndexes);
    else {
      const ids = [...new Set(input.findingIds!)];
      snapshots = ids.map((id) => {
        const finding = preflightState.findings.find((candidate) => candidate.id === id);
        if (!finding || finding.status !== "open") throw new QaFindingStaleSelectionError("One or more selected QA findings are no longer open. Reload QA and select the current findings again.");
        return { id: finding.id, fingerprint: finding.fingerprint, ...captureQaRepairTextSnapshot(preflightTranslation, preflightNarration) };
      });
    }
    if (input.issueIndexes) {
      const textSnapshot = captureQaRepairTextSnapshot(preflightTranslation, preflightNarration);
      snapshots = snapshots.map((snapshot) => ({ ...snapshot, ...textSnapshot }));
    }
    const overridesByFindingId = { ...(input.issueIndexes ? targetOverridesByFindingId(input.issueIndexes, snapshots, input.targetOverrides) : {}), ...input.targetOverridesByFindingId };
    const selectedIds = new Set(snapshots.map(({ id }) => id));
    if (Object.keys(overridesByFindingId).some((findingId) => !selectedIds.has(findingId))) throw new QaFindingStaleSelectionError("A repair target override refers to a finding that is not selected. Reload QA and select the current findings again.");
    for (const snapshot of snapshots) {
      const finding = preflightState.findings.find((candidate) => candidate.id === snapshot.id)!;
      const targets = qaRepairTargetsFor(finding, { translation: preflightTranslation ?? "", narration: preflightNarration ?? "" }, overridesByFindingId[snapshot.id]);
      assertQaRepairArtifacts(chapter, targets, { translation: preflightTranslation, narration: preflightNarration });
    }
    return this.jobs.create("qaRepair", slug, async (control) => withChapterLock(this.root, slug, chapter, "selected QA repair", async () => {
      const story = await loadStory(storyPaths(this.root, slug, chapter).storyConfig); const paths = storyPaths(this.root, slug, chapter);
      const qaRaw = await readJsonIfExists(paths.qa);
      if (!qaRaw) throw new QaFindingStaleSelectionError();
      const state = migrateQaState(qaRaw, { chapter });
      const findings = validateQaRepairFindingSnapshots(state, snapshots);
      const [source, translationArtifact, narrationArtifact, context] = await Promise.all([
        requireCurrentOriginal(this.root, slug, chapter), readTextIfExists(paths.english), readTextIfExists(paths.narration), resolveStoredQaContext({ storyContext: paths.storyContext, chapter, root: this.root, slug }),
      ]);
      validateQaRepairTextSnapshot(snapshots[0]!, translationArtifact, narrationArtifact);
      const texts = { translation: translationArtifact ?? "", narration: narrationArtifact ?? "" };
      const planned = findings.map((finding) => ({ finding, targets: qaRepairTargetsFor(finding, texts, overridesByFindingId[finding.id]) }));
      for (const item of planned) assertQaRepairArtifacts(chapter, item.targets, { translation: translationArtifact, narration: narrationArtifact });
      const targets = [...new Set(planned.flatMap((item) => item.targets))].sort((a, b) => a === "translation" ? -1 : b === "translation" ? 1 : 0); const repaired: string[] = []; let currentTranslation = texts.translation; let currentNarration = texts.narration;
      for (const target of targets) {
        control.update({ type: "qa.repair.started", chapter, target, selectedFindingIds: findings.map((finding) => finding.id) });
        const config = story.pipeline[target]; const provider = this.llm.forStage(config);
        const targetIssues = planned.filter((item) => item.targets.includes(target)).map(({ finding }) => ({ category: finding.category, severity: finding.severity, message: finding.message, evidence: finding.evidence }));
        const result = await withUsageScope({ story: slug, chapter, stage: `qaRepair.${target}` }, async () => repairQaText(provider, config, { target, chapter, sourceLanguage: story.sourceLanguage, outputLanguage: story.outputLanguage, source, translation: currentTranslation, narration: currentNarration, issues: targetIssues, context: context.parsed, authorizedNarrationEntities: await this.loadQaRepairNames(slug, chapter, source, currentTranslation, currentNarration), profanityMode: story.narrationSettings.profanityMode, includeChapterTitle: story.narrationSettings.includeChapterTitle !== false }));
        await saveChapterTextEdit(this.root, slug, chapter, { field: target, text: result.text });
        if (target === "translation") currentTranslation = result.text; else currentNarration = result.text; repaired.push(target);
        control.update({ type: "qa.repair.completed", chapter, target, completed: repaired.length, total: targets.length });
      }
      invalidateCatalogCache(this.root, slug); await invalidateChapterStatusDerivedReads(this.root, slug); await recordQaActivityBestEffort(this.root, slug, "chapter.qa_repaired", `AI repaired Chapter ${chapter} ${repaired.join(" and ")} for ${findings.length} selected QA finding(s)`);
      return { chapter, repaired, findingIds: findings.map((finding) => finding.id), requiresQaRecheck: true };
    }), { chapter, findingSelections: snapshots, targetOverridesByFindingId: overridesByFindingId });
  }
  startQaRecheck(slug: string, chapter: number, raw?: unknown) {
    slugSchema.parse(slug); if (!Number.isSafeInteger(chapter) || chapter < 1) throw new ConfigurationError("Chapter must be a positive integer");
    const input = qaRecheckInputSchema.parse(raw ?? {});
    return this.jobs.create("qaRecheck", slug, async (control) => withChapterLock(this.root, slug, chapter, "QA-only recheck", async () => {
      const paths = storyPaths(this.root, slug, chapter); const story = await loadStory(paths.storyConfig);
      control.update({ type: "qa.recheck.started", chapter, stage: "qa", mode: input.mode });
      const result = await withUsageScope({ story: slug, chapter, stage: "qa" }, () => recheckChapterQa({ root: this.root, story, chapter, provider: this.llm.forStage(story.pipeline.qa), mode: input.mode }));
      control.update({ type: "qa.recheck.completed", chapter, stage: "qa", status: result.state.status });
      invalidateCatalogCache(this.root, slug); await invalidateChapterStatusDerivedReads(this.root, slug); await recordQaActivityBestEffort(this.root, slug, "chapter.qa_rechecked", `Rechecked Chapter ${chapter} using its retained translation and narration`);
      return { chapter, qa: result.state.status, qaOnly: true, summary: result.summary };
    }), { ...input, chapter });
  }

  async getChapterQa(slug: string, chapter: number) {
    slugSchema.parse(slug); if (!Number.isSafeInteger(chapter) || chapter < 1) throw new ConfigurationError("Chapter must be a positive integer");
    const paths = storyPaths(this.root, slug, chapter);
    const [qaRaw, chapterRaw, story] = await Promise.all([readJsonIfExists(paths.qa), readJsonIfExists<Chapter>(paths.chapterMeta), loadStory(paths.storyConfig)]);
    if (!qaRaw) throw new Error(`Chapter ${chapter} does not have a QA result`);
    const state = migrateQaState(qaRaw, { chapter });
    const metadata = chapterRaw ? chapterSchema.parse(chapterRaw) : undefined;
    const [translation, narration] = await Promise.all([readTextIfExists(paths.english), readTextIfExists(paths.narration)]);
    let storyContextValid = true; let storyContextError: string | undefined;
    try { await resolveStoredQaContext({ storyContext: paths.storyContext, chapter, root: this.root, slug }); }
    catch (error) {
      if (!(error instanceof QaPrerequisiteError) || error.code !== "QA_CONTEXT_INVALID") throw error;
      storyContextValid = false; storyContextError = error.message;
    }
    const counts = qaCounts(state);
    counts.safeFixesAvailable = storyContextValid ? openFindings(state).filter((finding) => {
      if (finding.safeToFix !== true) return false;
      const inference = inferQaRepairTargets(finding, { translation: translation ?? "", narration: narration ?? "" });
      return inference.confidence === "high" && inference.targets.length > 0 && inference.targets.every((target) => Boolean((target === "translation" ? translation : narration)?.trim()));
    }).length : 0;
    // Authoritative freshness: compares the recorded dependency fingerprint
    // against the current effective one, not just the stage status.
    const qaFreshness = await deriveChapterQaFreshness(this.root, story, chapter, metadata?.stages.qa);
    return {
      chapter, state, counts, artifacts: { translationAvailable: translation !== undefined, narrationAvailable: narration !== undefined }, repairPrerequisites: { storyContextValid, storyContextError }, stats: qaFindingStats(state, qaFreshness.currentFingerprint),
      freshness: qaFreshness.freshness, qaStale: qaFreshness.freshness !== "current", currentFingerprint: qaFreshness.currentFingerprint,
    };
  }

  async resetChapterQa(slug: string, chapter: number) {
    slugSchema.parse(slug);
    if (!Number.isSafeInteger(chapter) || chapter < 1) throw new ConfigurationError("Chapter must be a positive integer");
    const result = await resetChapterQa(this.root, slug, chapter);
    if (result.reset) {
      invalidateCatalogCache(this.root, slug); await invalidateChapterStatusDerivedReads(this.root, slug);
      await recordQaActivityBestEffort(this.root, slug, "chapter.qa_reset", `Reset QA evaluation data for Chapter ${chapter}`);
    }
    return result;
  }

  async resetQaBatch(slug: string, raw: unknown) {
    slugSchema.parse(slug);
    const scope = qaResetScopeSchema.parse(raw);
    const result = await resetChapterQaBatch(this.root, slug, scope);
    if (result.reset > 0) {
      invalidateCatalogCache(this.root, slug); await invalidateChapterStatusDerivedReads(this.root, slug);
      await recordQaActivityBestEffort(this.root, slug, "qa.batch_reset", `Reset QA evaluation data for ${result.reset} chapter(s)`);
    }
    return result;
  }

  /** Persist a single-finding transition and only the QA artifacts it affects. Caller holds the story lock. */
  private async mutateQaFindingState(slug: string, chapter: number, id: string, action: QaFindingTransition, options: { reason?: string; finalTextFingerprint?: string; qaStage?: Chapter["stages"]["qa"] } = {}) {
    const paths = storyPaths(this.root, slug, chapter);
    const [qaRaw, chapterRaw] = await Promise.all([readJsonIfExists(paths.qa), readJsonIfExists<Chapter>(paths.chapterMeta)]);
    if (!qaRaw || !chapterRaw) throw new Error(`Chapter ${chapter} does not have a QA result`);
    const metadata = chapterSchema.parse(chapterRaw);
      const state = transitionQaFinding(migrateQaState(qaRaw, { chapter }), id, action, options);
      // QA-state-only mutation: input fingerprints and downstream stages stay untouched.
      await persistQaStateWithMetadata(paths, state, metadata, (outputFingerprint, prior) => ({
        ...prior,
        quality: { status: state.status, score: state.score, issueCategories: [...new Set(openFindings(state).map((finding) => finding.category))] },
        // After an AI text edit, retain the prior completed QA input fingerprint
        // so the saved review remains explicitly stale until a successful recheck.
        stages: { ...prior.stages, qa: { ...prior.stages.qa, ...(options.qaStage ? { ...options.qaStage, status: "complete" as const } : {}), outputFingerprint } },
      updatedAt: new Date().toISOString(),
    }));
    invalidateCatalogCache(this.root, slug); await invalidateChapterStatusDerivedReads(this.root, slug);
    return { state, finding: state.findings.find((finding) => finding.id === id)! };
  }

  async resolveQaFindingManually(slug: string, chapter: number, id: string, raw: unknown) {
    slugSchema.parse(slug); if (!Number.isSafeInteger(chapter) || chapter < 1) throw new ConfigurationError("Chapter must be a positive integer");
    qaFindingIdSchema.parse(id); const input = qaResolveManualInputSchema.parse(raw);
    return withChapterLock(this.root, slug, chapter, "QA finding manual resolution", async () => {
      const finalTextFingerprint = input.finalText?.trim() ? fingerprint(input.finalText) : undefined;
      const { finding, state } = await this.mutateQaFindingState(slug, chapter, id, "manual_fix", { finalTextFingerprint });
      await recordQaActivityBestEffort(this.root, slug, "chapter.qa_manually_fixed", `Marked QA finding ${id} for Chapter ${chapter} manually fixed`);
      return { chapter, finding, qa: state, presentation: await this.getChapterQa(slug, chapter) };
    });
  }

  async dismissQaFinding(slug: string, chapter: number, id: string, raw: unknown) {
    slugSchema.parse(slug); if (!Number.isSafeInteger(chapter) || chapter < 1) throw new ConfigurationError("Chapter must be a positive integer");
    qaFindingIdSchema.parse(id); const input = qaFindingDismissInputSchema.parse(raw);
    return withChapterLock(this.root, slug, chapter, "QA finding dismissal", async () => {
      const paths = storyPaths(this.root, slug, chapter);
      const [qaRaw, chapterRaw] = await Promise.all([readJsonIfExists(paths.qa), readJsonIfExists<Chapter>(paths.chapterMeta)]);
      if (!qaRaw || !chapterRaw) throw new Error(`Chapter ${chapter} does not have a QA result`);
      const metadata = chapterSchema.parse(chapterRaw);
      const state = transitionQaFinding(migrateQaState(qaRaw, { chapter }), id, "dismiss", { reason: input.reason });
      const finding = state.findings.find((candidate) => candidate.id === id)!;
      let exception: Awaited<ReturnType<typeof prepareQaException>>["exception"] | undefined;
      let oldExceptionFile: Buffer | undefined;
      if (input.remember) {
        const exceptionPath = storyPaths(this.root, slug, 1).qaExceptions;
        oldExceptionFile = await readFile(exceptionPath).catch((error: NodeJS.ErrnoException) => error.code === "ENOENT" ? undefined : Promise.reject(error));
        const existing = await listQaExceptions(this.root, slug);
        const prepared = prepareQaException(existing, { category: finding.category, matchKind: input.remember.matchKind, value: input.remember.value, reason: input.reason });
        exception = prepared.exception;
        if (prepared.created) await atomicWriteJson(exceptionPath, { version: 1, exceptions: prepared.exceptions });
      }
      try {
        await persistQaStateWithMetadata(paths, state, metadata, (outputFingerprint, prior) => ({
          ...prior,
          quality: { status: state.status, score: state.score, issueCategories: [...new Set(openFindings(state).map((item) => item.category))] },
          stages: { ...prior.stages, qa: { ...prior.stages.qa, outputFingerprint } }, updatedAt: new Date().toISOString(),
        }));
      } catch (error) {
        if (input.remember && exception) {
          const exceptionPath = storyPaths(this.root, slug, 1).qaExceptions;
          try { if (oldExceptionFile) await atomicWrite(exceptionPath, oldExceptionFile); else await rm(exceptionPath, { force: true }); }
          catch (rollbackError) { throw new AggregateError([error, rollbackError], "QA dismissal failed and the remembered exception could not be rolled back"); }
        }
        throw error;
      }
      if (input.remember) invalidateCatalogCache(this.root, slug); await invalidateChapterStatusDerivedReads(this.root, slug);
      await recordQaActivityBestEffort(this.root, slug, "chapter.qa_dismissed", `Dismissed QA finding ${id} for Chapter ${chapter}${exception ? " and remembered the decision" : ""}`);
      return { chapter, finding, qa: state, exception, presentation: await this.getChapterQa(slug, chapter) };
    });
  }

  async reopenQaFinding(slug: string, chapter: number, id: string) {
    slugSchema.parse(slug); if (!Number.isSafeInteger(chapter) || chapter < 1) throw new ConfigurationError("Chapter must be a positive integer");
    qaFindingIdSchema.parse(id);
    return withChapterLock(this.root, slug, chapter, "QA finding reopen", async () => {
      const { finding, state } = await this.mutateQaFindingState(slug, chapter, id, "reopen");
      await recordQaActivityBestEffort(this.root, slug, "chapter.qa_reopened", `Reopened QA finding ${id} for Chapter ${chapter}`);
      return { chapter, finding, qa: state, presentation: await this.getChapterQa(slug, chapter) };
    });
  }

  private async loadQaRepairNames(slug: string, chapter: number, source: string, translation: string, narration: string) {
    const entities = await loadNarrationNamingEntities(this.root, slug);
    const relevant = relevantNarrationNamingEntities(entities, `${source}\n${translation}\n${narration}`, chapter, source);
    return loadSourceNameBridge({ root: this.root, slug, chapter }, source, translation, relevant);
  }

  /** Repair one finding's target text(s). Caller holds the story lock. Returns the repaired targets. */
  private async repairFindingTargets(slug: string, story: Story, chapter: number, finding: QaFinding, texts: { source: string; translation: string; narration: string; context: unknown }, control?: { update: (event: unknown) => void }, targetOverride?: "translation" | "narration" | "both") {
    const issue = { category: finding.category, severity: finding.severity, message: finding.message, evidence: finding.evidence };
    const repaired: string[] = [];
    let currentTranslation = texts.translation; let currentNarration = texts.narration;
    const inference = inferQaRepairTargets(finding, { translation: texts.translation, narration: texts.narration });
    if (inference.confidence === "ambiguous" && !targetOverride) throw new QaRepairTargetAmbiguousError(["translation", "narration", "both"]);
    const targets = targetOverride === "both" ? ["translation", "narration"] as QaRepairTarget[] : targetOverride ? [targetOverride] : inference.targets;
    for (const target of targets) {
      control?.update({ type: "qa.repair.started", chapter, target, findingId: finding.id });
      const config = story.pipeline[target]; const provider = this.llm.forStage(config);
      const result = await withUsageScope({ story: slug, chapter, stage: `qaRepair.${target}` }, async () => repairQaText(provider, config, {
        target, chapter, sourceLanguage: story.sourceLanguage, outputLanguage: story.outputLanguage, source: texts.source,
        translation: currentTranslation, narration: currentNarration, issues: [issue], context: texts.context, authorizedNarrationEntities: await this.loadQaRepairNames(slug, chapter, texts.source, currentTranslation, currentNarration),
        profanityMode: story.narrationSettings.profanityMode, includeChapterTitle: story.narrationSettings.includeChapterTitle !== false,
      }));
      await saveChapterTextEdit(this.root, slug, chapter, { field: target, text: result.text });
      if (target === "translation") currentTranslation = result.text; else currentNarration = result.text;
      repaired.push(target);
      control?.update({ type: "qa.repair.completed", chapter, target, findingId: finding.id });
    }
    return { repaired, translation: currentTranslation, narration: currentNarration };
  }

  async startQaFindingFix(slug: string, chapter: number, id: string, raw?: unknown) {
    slugSchema.parse(slug); if (!Number.isSafeInteger(chapter) || chapter < 1) throw new ConfigurationError("Chapter must be a positive integer");
    qaFindingIdSchema.parse(id);
    const input = qaFindingFixInputSchema.parse(raw ?? {});
    const preflightPaths = storyPaths(this.root, slug, chapter);
    const [preflightQa, preflightTranslation, preflightNarration] = await Promise.all([
      readJsonIfExists(preflightPaths.qa), readTextIfExists(preflightPaths.english), readTextIfExists(preflightPaths.narration),
    ]);
    if (!preflightQa) throw new Error(`Chapter ${chapter} does not have a QA result`);
    const preflightState = migrateQaState(preflightQa, { chapter });
    const preflightFinding = preflightState.findings.find((candidate) => candidate.id === id);
    if (!preflightFinding || preflightFinding.status !== "open") throw new QaFindingStaleSelectionError("This QA finding is no longer open. Reload QA and select a current finding before retrying.");
    const selection: QaRepairFindingSnapshot = { id: preflightFinding.id, fingerprint: preflightFinding.fingerprint, ...captureQaRepairTextSnapshot(preflightTranslation, preflightNarration) };
    const preflightTargets = qaRepairTargetsFor(preflightFinding, { translation: preflightTranslation ?? "", narration: preflightNarration ?? "" }, input.target);
    assertQaRepairArtifacts(chapter, preflightTargets, { translation: preflightTranslation, narration: preflightNarration });
    return this.jobs.create("qaRepair", slug, async (control) => withChapterLock(this.root, slug, chapter, "QA finding AI fix", async () => {
      const paths = storyPaths(this.root, slug, chapter); const story = await loadStory(paths.storyConfig);
      const qaRaw = await readJsonIfExists(paths.qa);
      if (!qaRaw) throw new Error(`Chapter ${chapter} does not have a QA result`);
      const state = migrateQaState(qaRaw, { chapter });
      const finding = validateQaRepairFindingSnapshots(state, [selection])[0]!;
      const [source, translation, narration, context] = await Promise.all([
        requireCurrentOriginal(this.root, slug, chapter), readTextIfExists(paths.english), readTextIfExists(paths.narration), resolveStoredQaContext({ storyContext: paths.storyContext, chapter, root: this.root, slug }),
      ]);
      validateQaRepairTextSnapshot(selection, translation, narration);
      const chapterBeforeRepair = chapterSchema.parse(await readJsonIfExists<Chapter>(paths.chapterMeta));
      const artifacts = { translation, narration };
      const targets = qaRepairTargetsFor(finding, { translation: translation ?? "", narration: narration ?? "" }, input.target);
      assertQaRepairArtifacts(chapter, targets, artifacts);
      const { repaired, translation: repairedTranslation, narration: repairedNarration } = await this.repairFindingTargets(slug, story, chapter, finding, { source, translation: translation ?? "", narration: narration ?? "", context: context.parsed }, control, input.target);
      // Mark fixed before the verification recheck: reconciliation reopens the
      // finding (history preserved) only if the problem genuinely persists.
      await this.mutateQaFindingState(slug, chapter, id, "ai_fix", { finalTextFingerprint: fingerprint({ translation: repairedTranslation, narration: repairedNarration }), qaStage: chapterBeforeRepair.stages.qa });
      let recheck: Awaited<ReturnType<typeof recheckChapterQa>>;
      try {
        recheck = await withUsageScope({ story: slug, chapter, stage: "qa" }, () => recheckChapterQa({ root: this.root, story, chapter, provider: this.llm.forStage(story.pipeline.qa), mode: "full" }));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // A saved text edit is not a verified fix. Keep the finding open until
        // QA can actually confirm that its described defect is gone.
        await this.mutateQaFindingState(slug, chapter, id, "reopen", { qaStage: chapterBeforeRepair.stages.qa });
        invalidateCatalogCache(this.root, slug); await invalidateChapterStatusDerivedReads(this.root, slug);
        await recordQaActivityBestEffort(this.root, slug, "chapter.qa_repaired", `AI repair saved for Chapter ${chapter} QA finding ${id}; final QA verification failed and is still required`);
        return { chapter, findingId: id, repaired, fixed: false, status: "repair_applied_recheck_failed" as const,
          recheck: { attempted: true as const, success: false as const, error: message }, requiresQaRecheck: true as const };
      }
      const finalFinding = recheck.state.findings.find((candidate) => candidate.id === id);
      invalidateCatalogCache(this.root, slug); await invalidateChapterStatusDerivedReads(this.root, slug); await recordQaActivityBestEffort(this.root, slug, "chapter.qa_repaired", `AI repaired Chapter ${chapter} ${repaired.join(" and ")} for QA finding ${id}`);
      return { chapter, findingId: id, repaired, fixed: finalFinding?.status === "fixed_ai", finding: finalFinding, summary: recheck.summary, presentation: await this.getChapterQa(slug, chapter) };
    }), { chapter, findingSelections: [selection], targetOverridesByFindingId: input.target ? { [id]: input.target } : {} });
  }

  /** Core of the safe-fixes flow, shared by the web job and the CLI. Caller holds the story lock. */
  async applyQaSafeFixes(slug: string, chapter: number, control?: { update: (event: unknown) => void }) {
    slugSchema.parse(slug); if (!Number.isSafeInteger(chapter) || chapter < 1) throw new ConfigurationError("Chapter must be a positive integer");
    const paths = storyPaths(this.root, slug, chapter); const story = await loadStory(paths.storyConfig);
    const [qaRaw, source, translationArtifact, narrationArtifact, context] = await Promise.all([
      readJsonIfExists(paths.qa), requireCurrentOriginal(this.root, slug, chapter), readTextIfExists(paths.english), readTextIfExists(paths.narration), resolveStoredQaContext({ storyContext: paths.storyContext, chapter, root: this.root, slug }),
    ]);
    if (!qaRaw) throw new Error(`Chapter ${chapter} does not have a QA result`);
    const state = migrateQaState(qaRaw, { chapter });
    // The backend alone decides what is safe: open + explicitly marked safeToFix.
    const translation = translationArtifact ?? ""; const narration = narrationArtifact ?? "";
    const safe = state.findings.filter((finding) => {
      if (finding.status !== "open" || finding.safeToFix !== true) return false;
      const inference = inferQaRepairTargets(finding, { translation, narration });
      return inference.confidence === "high" && inference.targets.length > 0 && inference.targets.every((target) => Boolean((target === "translation" ? translationArtifact : narrationArtifact)?.trim()));
    });
    const fixed: string[] = []; const failed: { id: string; message: string }[] = [];
    let summary;
    if (safe.length) {
      const namingEntities = await loadNarrationNamingEntities(this.root, slug);
      let currentTranslation = translation; let currentNarration = narration;
      for (const finding of safe) {
        try {
          control?.update({ type: "qa.safefix.started", chapter, findingId: finding.id });
          const namingEntity = finding.origin === "deterministic" && finding.category === "names"
            ? namingEntities.find((entity) => finding.provenance?.entityIds?.includes(entity.id) && entity.preferredNarrationName)
            : undefined;
          if (namingEntity) {
            const rewritten = applyNarrationNamingPreferences(currentNarration, { canonicalEntities: [namingEntity] });
            if (rewritten === currentNarration) throw new Error("Mechanical name substitution produced no change");
            await saveChapterTextEdit(this.root, slug, chapter, { field: "narration", text: rewritten });
            currentNarration = rewritten;
          } else {
            const repaired = await this.repairFindingTargets(slug, story, chapter, finding, { source, translation: currentTranslation, narration: currentNarration, context: context.parsed }, control);
            currentTranslation = repaired.translation; currentNarration = repaired.narration;
          }
          await this.mutateQaFindingState(slug, chapter, finding.id, "ai_fix", {});
          fixed.push(finding.id);
        } catch (error) {
          failed.push({ id: finding.id, message: error instanceof Error ? error.message : String(error) });
        }
      }
      if (fixed.length) {
        try {
          const recheck = await withUsageScope({ story: slug, chapter, stage: "qa" }, () => recheckChapterQa({ root: this.root, story, chapter, provider: this.llm.forStage(story.pipeline.qa), mode: "full" }));
          summary = recheck.summary;
        } catch (error) {
          invalidateCatalogCache(this.root, slug); await invalidateChapterStatusDerivedReads(this.root, slug);
          await recordQaActivityBestEffort(this.root, slug, "chapter.qa_repaired", `Saved ${fixed.length} safe QA fix(es) for Chapter ${chapter}; final QA verification failed`);
          return { chapter, status: "repairs_applied_recheck_failed" as const, code: "QA_SAFE_FIX_RECHECK_FAILED" as const, fixed, failed, summary: undefined,
            recheck: { attempted: true as const, success: false as const, error: error instanceof Error ? error.message : String(error) }, requiresQaRecheck: true as const };
        }
      }
    }
    if (fixed.length) {
      invalidateCatalogCache(this.root, slug); await invalidateChapterStatusDerivedReads(this.root, slug);
      await recordQaActivityBestEffort(this.root, slug, "chapter.qa_repaired", `Applied ${fixed.length} safe QA fix(es) for Chapter ${chapter}${failed.length ? `; ${failed.length} failed` : ""}`);
    }
    return { chapter, status: "completed" as const, fixed, failed, summary, recheck: { attempted: fixed.length > 0, success: fixed.length > 0 }, requiresQaRecheck: false };
  }

  startQaSafeFixes(slug: string, chapter: number) {
    slugSchema.parse(slug); if (!Number.isSafeInteger(chapter) || chapter < 1) throw new ConfigurationError("Chapter must be a positive integer");
    return this.jobs.create("qaRepair", slug, async (control) => withChapterLock(this.root, slug, chapter, "QA safe fixes", () => this.applyQaSafeFixes(slug, chapter, control)), { chapter });
  }

  async listQaExceptions(slug: string) { slugSchema.parse(slug); return { exceptions: await listQaExceptions(this.root, slug) }; }
  async addQaException(slug: string, raw: unknown) {
    slugSchema.parse(slug); const input = qaExceptionInputSchema.parse(raw);
    return withStoryLock(this.root, slug, "QA exception add", async () => {
      const result = await addQaException(this.root, slug, input);
      invalidateCatalogCache(this.root, slug); await invalidateChapterStatusDerivedReads(this.root, slug); await recordQaActivityBestEffort(this.root, slug, "chapter.qa_dismissed", `${result.created ? "Added" : "Kept"} QA exception "${input.value}"`);
      return result;
    });
  }
  async removeQaException(slug: string, id: string) {
    slugSchema.parse(slug); qaExceptionIdSchema.parse(id);
    return withStoryLock(this.root, slug, "QA exception remove", async () => {
      const result = await removeQaException(this.root, slug, id);
      if (!result.removed) throw new Error("QA exception was not found");
      invalidateCatalogCache(this.root, slug); await invalidateChapterStatusDerivedReads(this.root, slug); await recordQaActivityBestEffort(this.root, slug, "chapter.qa_dismissed", `Removed QA exception ${id}`);
      return result;
    });
  }
  async addBibleEntry(slug: string, raw: unknown) { slugSchema.parse(slug); const input = z.object({ category: bibleCategorySchema, value: z.record(z.string(), z.unknown()), replacementKey: z.string().optional() }).strict().parse(raw); return withStoryLock(this.root, slug, "manual Story Bible add", async () => { const base = await getStoryBible(this.root, slug); const id = await addManualBibleEntry(this.root, slug, base, input.category, input.value, input.replacementKey); await invalidateStoryBibleDerivedReads(this.root, slug); await recordActivity(this.root, slug, "bible.edited", `Added or corrected ${input.category} entry`); return { id }; }); }
  async updateBibleEntry(slug: string, id: string, raw: unknown) { slugSchema.parse(slug); const input = z.object({ value: z.record(z.string(), z.unknown()) }).strict().parse(raw); return withStoryLock(this.root, slug, "manual Story Bible edit", async () => { const base = await getStoryBible(this.root, slug); await updateManualBibleEntry(this.root, slug, base, id, input.value); await invalidateStoryBibleDerivedReads(this.root, slug); await recordActivity(this.root, slug, "bible.edited", "Updated a Story Bible entry"); return { status: "updated" }; }); }
  async deleteBibleEntry(slug: string, id: string) { slugSchema.parse(slug); return withStoryLock(this.root, slug, "manual Story Bible delete", async () => { const base = await getStoryBible(this.root, slug); await deleteBibleEntry(this.root, slug, base, id); await invalidateStoryBibleDerivedReads(this.root, slug); await recordActivity(this.root, slug, "bible.edited", "Deleted a manual Story Bible entry"); return { status: "deleted" }; }); }
  async updateCanonicalEntity(slug: string, id: string, raw: unknown) { slugSchema.parse(slug); return withStoryLock(this.root, slug, "canonical entity edit", () => this.applyCanonicalEntityPatch(slug, id, raw)); }

  /** Core of a canonical entity edit: overlay update plus invalidations. Caller holds the story lock. */
  private async applyCanonicalEntityPatch(slug: string, id: string, raw: unknown) {
    const startedAt = Date.now();
    const current = await getStoryBible(this.root, slug); const before = current.canonicalEntities.find((item) => item.id === id); if (!before) throw new Error("Canonical entity was not found");
    await backfillCanonicalSnapshots(this.root, slug, current);
    const base = await getStoryBible(this.root, slug, { includeCanonicalOverlay: false }); const overlayPath = storyPaths(this.root, slug, 1).bibleCanonicalManual;
    const priorOverlay = await readFile(overlayPath).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return undefined; throw error; });
    const result = await updateCanonicalEntity(this.root, slug, base, id, raw); let entity; let invalidation; let visualProfileReviewRequired = false;
    try {
      entity = result.bible.canonicalEntities.find((item) => item.id === id); if (!entity) throw new Error("Canonical entity was not found after update");
      // Field-change-aware invalidation: downstream scans only run for the
      // change classes that can actually affect them. Notes/metadata-only
      // edits pay no chapter-wide scan at all.
      const namingChanged = narrationNamingChanged(before, entity);
      const pronunciationChanged = JSON.stringify(before.pronunciation ?? null) !== JSON.stringify(entity.pronunciation ?? null);
      const typeChanged = before.type !== entity.type;
      visualProfileReviewRequired = typeChanged && Boolean((await loadVisualProfiles(this.root, slug))[id]);
      invalidation = namingChanged
        ? await invalidateNarrationNamingChange(this.root, slug, before, entity)
        : { affectedChapters: [] as number[], manualNarrationChapters: [] as number[], exportCleanupWarnings: [] as string[] };
      const soundAffected = pronunciationChanged ? await invalidatePronunciationChange(this.root, slug, before, entity) : [];
      invalidation.affectedChapters = [...new Set([...invalidation.affectedChapters, ...soundAffected])];
      if ((raw as { pronunciation?: unknown }).pronunciation === null) await clearPronunciationAttempt(this.root, slug, id);
      if (typeChanged) await invalidateCanonicalIdentityChange(this.root, slug, [before, entity], `Canonical entity type changed for ${entity.canonicalName}`, Boolean(entity.preferredNarrationName || entity.localizedNaming || entity.aliasNarrationRules.length));
      if (visualProfileReviewRequired) await updateVisualProfile(this.root, slug, id, { status: "draft" });
    }
    catch (error) {
      try { if (priorOverlay) await atomicWrite(overlayPath, priorOverlay); else await rm(overlayPath, { force: true }); }
      catch (rollbackError) { throw new AggregateError([error, rollbackError], "Canonical entity update failed and its overlay could not be restored"); }
      throw error;
    }
    if (invalidation.exportCleanupWarnings.length) logger.warn({ event: "bible.entity.export_cleanup_incomplete", story: slug, entityId: id, manifests: invalidation.exportCleanupWarnings });
    await appendEntityAudit(this.root, slug, entityPatchAuditEntries(before, entity));
    const changedFields = ENTITY_AUDIT_FIELDS.filter((field) => JSON.stringify(before[field] ?? null) !== JSON.stringify(entity![field] ?? null));
    logger.debug({ event: "story_bible.entity_update", story: slug, entityId: id, changedFields, affectedChapters: invalidation.affectedChapters.length, durationMs: Date.now() - startedAt });
    invalidateCatalogCache(this.root, slug); await invalidateChapterStatusDerivedReads(this.root, slug); await invalidateStoryBibleDerivedReads(this.root, slug); await recordActivity(this.root, slug, "bible.entity.edited", invalidation.affectedChapters.length ? `Updated canonical entity ${id}; marked ${invalidation.affectedChapters.length} chapter(s) affected by narration naming` : `Updated canonical entity ${id}`); return { entity, invalidation, visualProfileReviewRequired };
  }

  /**
   * Dry-run impact preview for entity actions. Read-only and provider-free: it
   * reuses the same scan/detection helpers the real invalidations consume, so
   * the estimate matches apply semantics wherever the architecture can know it.
   */
  async inspectCanonicalEntityImpact(slug: string, id: string, raw: unknown) {
    slugSchema.parse(slug);
    const input = z.object({
      action: z.enum(["update", "merge", "suppress", "demote", "promote"]),
      patch: z.unknown().optional(),
      targetEntityId: z.string().regex(/^ent_[a-f0-9]{24}$/).optional(),
    }).strict().parse(raw ?? {});
    const bible = await getStoryBible(this.root, slug);
    const entity = bible.canonicalEntities.find((item) => item.id === id);
    if (!entity) throw new Error("Canonical entity was not found");
    const summaries = await loadChapterSummaries(this.root, slug);
    const byChapter = new Map(summaries.map((item) => [item.chapter, item]));
    const profiles = await loadVisualProfiles(this.root, slug);
    const openFindings = (await getContinuityReview(this.root, slug)).findings.filter((finding) => finding.status === "open");
    const continuityFor = (ids: string[]) => openFindings.filter((finding) => finding.entityIds.some((entityId) => ids.includes(entityId))).length;
    const complete = (chapter: number, key: "tts" | "scenePlanning" | "artwork" | "video") => byChapter.get(chapter)?.[key] === "complete";
    const qaComplete = (chapter: number) => byChapter.get(chapter)?.qaStage === "complete";
    const audioComplete = (chapter: number) => byChapter.get(chapter)?.audioMastering === "complete";
    const manualNarrationAmong = async (chapters: number[]) => (await mapLimit(chapters, 16, async (chapter) => {
      const rawMeta = await readJsonIfExists<Chapter>(storyPaths(this.root, slug, chapter).chapterMeta);
      const parsed = rawMeta ? chapterSchema.safeParse(rawMeta) : undefined;
      return parsed?.success && parsed.data.stages.narration.provider === "manual" && parsed.data.stages.narration.status === "complete" ? chapter : undefined;
    })).filter((chapter): chapter is number => chapter !== undefined).sort((a, b) => a - b);
    const identityCounts = (chapters: number[], into: { qa: Set<number>; scene: Set<number>; artwork: Set<number>; video: Set<number> }, includeQa = true) => {
      for (const chapter of chapters) {
        if (includeQa && qaComplete(chapter)) into.qa.add(chapter);
        if (complete(chapter, "scenePlanning")) into.scene.add(chapter);
        if (complete(chapter, "artwork")) into.artwork.add(chapter);
        if (complete(chapter, "video")) into.video.add(chapter);
      }
    };
    const touched = new Set<number>();
    const sets = { qa: new Set<number>(), tts: new Set<number>(), audio: new Set<number>(), scene: new Set<number>(), artwork: new Set<number>(), video: new Set<number>() };
    let narrationAffected = 0;
    let manualNarrationChapters: number[] = [];
    let visualProfileAffected = false;
    let continuityIds = [id];
    const warnings: string[] = [];

    if (input.action === "update") {
      const after = previewCanonicalEntityUpdate(entity, input.patch ?? {});
      if (narrationNamingChanged(entity, after)) {
        const naming = await inspectNarrationNamingImpact(this.root, slug, entity, after);
        for (const chapter of naming.affectedChapters) touched.add(chapter);
        manualNarrationChapters = await manualNarrationAmong(naming.affectedChapters);
        const manual = new Set(manualNarrationChapters);
        narrationAffected = naming.affectedChapters.filter((chapter) => {
          const summary = byChapter.get(chapter);
          return (summary?.narration === "complete" || summary?.narration === "stale") && !manual.has(chapter);
        }).length;
        for (const chapter of naming.affectedChapters) {
          const summary = byChapter.get(chapter);
          if (summary && (summary.qa || summary.qaStale)) sets.qa.add(chapter);
          if (complete(chapter, "tts")) sets.tts.add(chapter);
          if (audioComplete(chapter)) sets.audio.add(chapter);
        }
        identityCounts(naming.affectedChapters, sets, false);
        if (manualNarrationChapters.length) warnings.push(`${manualNarrationChapters.length} manual narration chapter${manualNarrationChapters.length === 1 ? "" : "s"} will be preserved for review`);
      }
      if (JSON.stringify(entity.pronunciation ?? null) !== JSON.stringify(after.pronunciation ?? null)) {
        const sound = await inspectPronunciationImpact(this.root, slug, entity, after);
        for (const chapter of sound) {
          touched.add(chapter);
          if (complete(chapter, "tts")) sets.tts.add(chapter);
          if (audioComplete(chapter)) sets.audio.add(chapter);
          if (complete(chapter, "video")) sets.video.add(chapter);
        }
      }
      if (entity.type !== after.type) {
        const chapters = await inspectEntityReferenceChapters(this.root, slug, [entity, after]);
        for (const chapter of chapters) touched.add(chapter);
        identityCounts(chapters, sets, Boolean(after.preferredNarrationName || after.localizedNaming || after.aliasNarrationRules.length));
        visualProfileAffected = Boolean(profiles[id]);
        if (visualProfileAffected) warnings.push("The existing Visual Profile will be moved to draft and must be reviewed before regenerating visual canon");
      } else if (entity.canonicalName !== after.canonicalName) {
        const chapters = await inspectEntityReferenceChapters(this.root, slug, [entity, after]);
        for (const chapter of chapters) touched.add(chapter);
        warnings.push("Renaming steers future extraction and narration; existing chapter artifacts are not automatically marked stale");
      }
    } else if (input.action === "merge") {
      const target = bible.canonicalEntities.find((item) => item.id === input.targetEntityId);
      if (!target) throw new Error("Target canonical entity was not found");
      continuityIds = [...new Set([id, target.id])];
      const chapters = await inspectEntityReferenceChapters(this.root, slug, [entity, target]);
      for (const chapter of chapters) touched.add(chapter);
      identityCounts(chapters, sets);
      visualProfileAffected = Boolean(profiles[id] || profiles[target.id]);
      if (namingMappingConflict(target, entity)) warnings.push("Naming conflict: resolve the preferred/localized naming of one entity before merging; the server will reject an unresolved conflict");
      if (entity.canonicalNameLocked || target.canonicalNameLocked) warnings.push("One of the entities has a locked canonical name");
    } else if (input.action === "suppress") {
      const chapters = await inspectEntityReferenceChapters(this.root, slug, [entity]);
      for (const chapter of chapters) touched.add(chapter);
      identityCounts(chapters, sets);
      visualProfileAffected = Boolean(profiles[id]);
      if (bible.merges.some((merge) => !merge.undoneAt && merge.targetEntityId === id)) warnings.push("This entity is the target of an active merge; undo the merge before suppressing it");
    } else {
      // demote / promote change granularity only: chapter artifacts are kept as-is.
      const chapters = await inspectEntityReferenceChapters(this.root, slug, [entity]);
      for (const chapter of chapters) touched.add(chapter);
      visualProfileAffected = input.action === "demote" && Boolean(profiles[id]);
      warnings.push(input.action === "demote" ? "The entity becomes a minor reference; chapter artifacts are kept and are not marked stale" : "Promotion changes granularity only; no chapter artifacts are regenerated");
      if (input.action === "demote" && entity.canonicalNameLocked) warnings.push("Locked entities cannot be demoted without force");
    }

    return {
      affectedChapters: [...touched].sort((a, b) => a - b),
      narrationAffected,
      qaAffected: sets.qa.size,
      ttsAffected: sets.tts.size,
      audioAffected: sets.audio.size,
      scenePlanningAffected: sets.scene.size,
      artworkAffected: sets.artwork.size,
      videoAffected: sets.video.size,
      manualNarrationChapters,
      visualProfileAffected,
      continuityAffected: continuityFor(continuityIds),
      warnings,
    };
  }

  /**
   * Bounded bulk edits that need no per-entity review. Eligibility and the
   * estimated impact are computed with the same patch semantics as the single
   * edit; `dryRun: true` returns that preview without writing anything.
   */
  async bulkUpdateCanonicalEntities(slug: string, raw: unknown) {
    slugSchema.parse(slug);
    const input = z.object({
      action: z.enum(["lock", "unlock", "set-type", "set-visual-policy"]),
      entityIds: z.array(z.string().regex(/^ent_[a-f0-9]{24}$/)).min(1).max(200),
      value: z.string().optional(),
      dryRun: z.boolean().default(false),
    }).strict().parse(raw);
    let patch: { canonicalNameLocked?: boolean; type?: z.infer<typeof entityTypeSchema>; visualProfilePolicy?: { mode: "prompt" | "skip" } };
    if (input.action === "lock") patch = { canonicalNameLocked: true };
    else if (input.action === "unlock") patch = { canonicalNameLocked: false };
    else if (input.action === "set-type") patch = { type: entityTypeSchema.parse(input.value) };
    else patch = { visualProfilePolicy: { mode: z.enum(["prompt", "skip"]).parse(input.value) } };
    const bible = await getStoryBible(this.root, slug);
    const eligible: string[] = [];
    const skipped: Array<{ id: string; reason: string }> = [];
    for (const id of [...new Set(input.entityIds)]) {
      const entity = bible.canonicalEntities.find((item) => item.id === id);
      if (!entity) { skipped.push({ id, reason: "Canonical entity was not found" }); continue; }
      if (input.action === "lock" && entity.canonicalNameLocked) { skipped.push({ id, reason: "Canonical name is already locked" }); continue; }
      if (input.action === "unlock" && !entity.canonicalNameLocked) { skipped.push({ id, reason: "Canonical name is already unlocked" }); continue; }
      if (input.action === "set-type" && entity.type === input.value) { skipped.push({ id, reason: `Entity is already a ${input.value}` }); continue; }
      if (input.action === "set-visual-policy" && entity.visualProfilePolicy?.mode === input.value) { skipped.push({ id, reason: `Visual Profile policy is already ${input.value}` }); continue; }
      try { previewCanonicalEntityUpdate(entity, patch); eligible.push(id); }
      catch (error) { skipped.push({ id, reason: error instanceof Error ? error.message : String(error) }); }
    }
    if (input.dryRun) {
      // Only a type change touches production freshness; lock/unlock/policy are inert overlays.
      const affectedChapters = input.action === "set-type" && eligible.length
        ? (await inspectEntityReferenceChapters(this.root, slug, bible.canonicalEntities.filter((entity) => eligible.includes(entity.id)))).length
        : 0;
      return { dryRun: true as const, applied: [] as string[], eligible, skipped, invalidationSummary: { affectedChapters, manualNarrationChapters: 0, visualProfileReviews: 0 } };
    }
    return withStoryLock(this.root, slug, "canonical entity bulk edit", async () => {
      const applied: string[] = [];
      const affected = new Set<number>();
      let manualNarrationChapters = 0;
      let visualProfileReviews = 0;
      for (const id of eligible) {
        try {
          const result = await this.applyCanonicalEntityPatch(slug, id, patch);
          applied.push(id);
          for (const chapter of result.invalidation.affectedChapters) affected.add(chapter);
          manualNarrationChapters += result.invalidation.manualNarrationChapters.length;
          if (result.visualProfileReviewRequired) visualProfileReviews++;
        } catch (error) {
          skipped.push({ id, reason: error instanceof Error ? error.message : String(error) });
        }
      }
      if (applied.length) await recordActivity(this.root, slug, "bible.entity.bulk_edited", `Bulk ${input.action} applied to ${applied.length} canonical entit${applied.length === 1 ? "y" : "ies"}`);
      return { dryRun: false as const, applied, eligible, skipped, invalidationSummary: { affectedChapters: affected.size, manualNarrationChapters, visualProfileReviews } };
    });
  }
  async listPronunciationDesk(slug: string) {
    slugSchema.parse(slug);
    const [bible, suggestions, story] = await Promise.all([getStoryBible(this.root, slug), loadPronunciationSuggestions(this.root, slug), loadStory(storyPaths(this.root, slug, 1).storyConfig)]);
    return { entities: bible.canonicalEntities, suggestions, sourceLanguage: story.sourceLanguage };
  }
  /** Accepting a suggestion is the explicit user action that activates pronunciation. */
  async acceptPronunciationSuggestion(slug: string, id: string) {
    slugSchema.parse(slug); z.string().regex(/^ent_[a-f0-9]{24}$/).parse(id);
    const suggestions = await loadPronunciationSuggestions(this.root, slug);
    const suggestion = suggestions[id];
    if (!suggestion) throw new Error("No pronunciation suggestion exists for this entity");
    return this.updateCanonicalEntity(slug, id, { pronunciation: { ...suggestion, source: "manual", locked: false, needsReview: false, updatedAt: new Date().toISOString() } });
  }
  async dismissPronunciationSuggestion(slug: string, id: string) {
    slugSchema.parse(slug); z.string().regex(/^ent_[a-f0-9]{24}$/).parse(id);
    return withStoryLock(this.root, slug, "pronunciation suggestion dismiss", async () => {
      await dismissPronunciationSuggestion(this.root, slug, id);
      invalidateCatalogCache(this.root, slug); await invalidateChapterStatusDerivedReads(this.root, slug); await invalidateStoryBibleDerivedReads(this.root, slug);
      return { status: "dismissed" };
    });
  }
  startPronunciationEnrichment(slug: string, raw: unknown) {
    slugSchema.parse(slug);
    const input = z.object({ entityId: z.string().regex(/^ent_[a-f0-9]{24}$/).optional(), force: z.boolean().default(false), dryRun: z.boolean().default(false) }).strict().parse(raw);
    return this.jobs.create("pronunciation", slug, async (control) => withStoryLock(this.root, slug, "pronunciation enrichment", async () => {
      control.update({ type: "job.preparing", label: "Loading canonical names and pronunciation settings" });
      const story = await loadStory(storyPaths(this.root, slug, 1).storyConfig);
      const base = await getStoryBible(this.root, slug);
      if (input.entityId && !base.canonicalEntities.some(entity => entity.id === input.entityId)) throw new Error("Canonical entity was not found");
      control.update({ type: "job.processing", label: "Checking names for pronunciation suggestions" });
      const result = await withUsageScope({ story: slug, stage: "pronunciation" }, () => enrichStoryPronunciations(this.root, slug, base, this.llm.forStage(story.pipeline.storyBible), story.pipeline.storyBible, story.sourceLanguage, input.entityId ? [input.entityId] : undefined, input.force || Boolean(input.entityId), input.dryRun));
      invalidateCatalogCache(this.root, slug); await invalidateChapterStatusDerivedReads(this.root, slug); await invalidateStoryBibleDerivedReads(this.root, slug);
      return result;
    }), input);
  }
  startPronunciationTest(slug: string, id: string) {
    slugSchema.parse(slug); z.string().regex(/^ent_[a-f0-9]{24}$/).parse(id);
    return this.jobs.create("pronunciation", slug, async (control) => {
      control.update({ type: "job.preparing", label: "Loading pronunciation and voice settings" });
      const story = await loadStory(storyPaths(this.root, slug, 1).storyConfig);
      const entities = await loadPronunciationEntities(this.root, slug);
      const entity = entities.find(item => item.id === id); if (!entity) throw new Error("Canonical entity was not found");
      const name = entity.localizedNaming?.fullName ?? entity.preferredNarrationName ?? entity.canonicalName;
      const text = entity.type === "location" ? `They finally arrived in ${name}.` : `${name} followed them through the gate.`;
      const config = story.pipeline.tts; const provider = pronunciationProvider(this.tts.forName(config.provider), entities, storyPronunciationPolicy(story)); const speech = normalizeSpeechForProvider(text, story.outputLanguage, story.narrationSettings, provider, config.model);
      const key = fingerprint({ text, speech: speech.fingerprint, config, reference: provider.resolveReferenceId?.(config.referenceId), pronunciation: { entity: pronunciationFingerprint(resolvePronunciations(speech.normalized.text, entities)), dictionary: provider.pronunciationFingerprint?.(speech.normalized.text) }, normalization: provider.inputNormalizationVersion, censor: { version: this.censor.version, config: censorToneConfig }, bleep: story.narrationSettings.bleepStrongProfanity });
      const cachePath = join(storyPaths(this.root, slug, 1).story, "pronunciation-previews", `${key}.json`);
      const cachedRaw = await readJsonIfExists(cachePath);
      const cacheResult = z.object({ id: z.string().uuid(), audioUrl: z.string(), bytes: z.number().positive() }).safeParse(cachedRaw);
      const cached = cacheResult.success ? cacheResult.data : undefined;
      if (cached && (await readFile(join(storyPaths(this.root, slug, 1).story, "voice-previews", `${cached.id}.mp3`)).catch(() => undefined))) return { ...cached, cached: true };
      control.update({ type: "job.processing", label: "Synthesizing the pronunciation preview" });
      const result = await withUsageScope({ story: slug, stage: "pronunciationPreview" }, () => this.censor.synthesize(provider, { ...config, text: speech.normalized.text, bleepStrongProfanity: story.narrationSettings.bleepStrongProfanity }));
      const saved = await saveVoicePreview(this.root, slug, result.audio, { text });
      await atomicWriteJson(cachePath, saved); return saved;
    });
  }
  async getSourceNameIndex(slug: string) {
    slugSchema.parse(slug);
    const paths = storyPaths(this.root, slug, 1);
    const [raw, index, rules, ambiguousNames] = await Promise.all([
      readJsonIfExists(paths.sourceManifest), loadSourceNameIndex(this.root, slug), loadSourceNameRules(this.root, slug), loadAmbiguousSourceNames(this.root, slug),
    ]);
    const chapters = raw ? sourceManifestSchema.parse(raw).chapters : [];
    const scanned = new Set(index?.chapters);
    const revision = sourceNameRevision(chapters.filter(item => scanned.has(item.chapter)).map(item => ({
      chapter: item.chapter, source: { fingerprint: item.contentFingerprint ?? item.fingerprint },
    })));
    const bible = index?.entries.length ? await getStoryBible(this.root, slug) : undefined;
    const canonicalBySource = new Map<string, z.infer<typeof canonicalEntitySchema>[]>();
    for (const entity of bible?.canonicalEntities ?? []) {
      if (!entity.originalName) continue;
      const key = entity.originalName.normalize("NFKC").toLowerCase();
      const matches = canonicalBySource.get(key) ?? [];
      matches.push(entity);
      canonicalBySource.set(key, matches);
    }
    const indexedIds = new Set(index?.entries.map(entry => entry.id));
    const ambiguousSpellings = new Set(ambiguousNames);
    const canonicalMatches = (entry: NonNullable<typeof index>["entries"][number]) =>
      canonicalBySource.get(entry.sourceName.normalize("NFKC").toLowerCase()) ?? [];
    return {
      ambiguous: (index?.entries ?? []).filter(entry => entry.ambiguous || ambiguousSpellings.has(entry.sourceName.normalize("NFKC").toLowerCase()) || canonicalMatches(entry).some(entity => entity.type !== entry.type) || canonicalMatches(entry).length > 1).map(entry => entry.id),
      imported: { count: chapters.length, from: chapters[0]?.chapter, to: chapters.at(-1)?.chapter },
      index, stale: Boolean(index && (index.identityVersion !== 2 || index.sourceRevision !== revision)),
      saved: Object.fromEntries(Object.entries(rules).map(([id, rule]) => [id, rule.localizedNaming?.fullName])),
      savedOutsideScan: Object.entries(rules).filter(([id]) => !indexedIds.has(id)).map(([id, rule]) => ({
        id, sourceName: rule.originalName, name: rule.localizedNaming?.fullName,
      })),
      canonical: Object.fromEntries((index?.entries ?? []).flatMap(entry => {
        const matches = canonicalMatches(entry);
        return matches.length === 1 ? [[entry.id, { id: matches[0]!.id, displayName: matches[0]!.canonicalName, name: matches[0]!.localizedNaming?.fullName ?? matches[0]!.preferredNarrationName }]] : [];
      })),
    };
  }

  async previewSourceNameScan(slug: string, raw: unknown) {
    slugSchema.parse(slug);
    const input = sourceNameScanSchema.parse(raw);
    const story = await loadStory(storyPaths(this.root, slug, 1).storyConfig);
    const { chapters } = await loadImportedChapters(this.root, slug);
    return previewSourceNameScan({ root: this.root, slug, chapters: selectChapterRange(chapters, input.from, input.to),
      config: story.pipeline.storyBible, outputLanguage: story.outputLanguage });
  }

  startSourceNameScan(slug: string, raw: unknown, approvalId: string = randomUUID()) {
    slugSchema.parse(slug);
    const input = sourceNameScanStartSchema.parse(raw);
    return this.jobs.create("sourceNameScan", slug, async control => {
      const shutdown = new ShutdownController();
      control.setPause(() => shutdown.request());
      const result = await withStoryLock(this.root, slug, "scan source names", async () => {
        const story = await loadStory(storyPaths(this.root, slug, 1).storyConfig);
        const imported = await loadImportedChapters(this.root, slug);
        const chapters = selectChapterRange(imported.chapters, input.from, input.to);
        const config = story.pipeline.storyBible;
        const preview = await previewSourceNameScan({ root: this.root, slug, chapters, config, outputLanguage: story.outputLanguage, stopped: () => shutdown.isRequested });
        if (shutdown.isRequested) return { status: "paused" as const };
        const budget = await openSourceNameScanBudget(this.root, slug, approvalId, input.approvedRequests);
        if (preview.fingerprint !== input.fingerprint || preview.requests > budget.remaining) {
          throw new ConfigurationError("The scan changed or exceeds its approved request cap. Preview the scan again.");
        }
        const scan = await withUsageScope({ story: slug, stage: "sourceNameScan" }, () => scanSourceNames({
          root: this.root, slug, chapters, config, reserveRequest: budget.reserve, provider: this.llm.forStage(config), outputLanguage: story.outputLanguage,
          stopped: () => shutdown.isRequested,
          progress: (chapter, index, total) => control.update({ type: "source-name-scan.chapter", chapter, index, total, completed: index - 1 }),
        }));
        if (scan.status === "paused" || shutdown.isRequested) return { status: "paused" as const };
        if ((await findNewlyHeldSourceRules(this.root, slug, scan.ambiguous)).length) return scan;
        return publishSourceNameScan(this.root, slug, scan.report, scan.ambiguous);
      });
      if (result.status !== "ready") return result;
      if (shutdown.isRequested) return { status: "paused" };
      // Publishing a hold writes chapter metadata. Acquire exclusive access only
      // for that step, after releasing the read-only scan's scoped lease.
      return withOperationScope(slug, { all: true }, () => withStoryLock(this.root, slug, "publish source name holds", async () => {
        if (shutdown.isRequested) return { status: "paused" };
        const { chapters } = await loadImportedChapters(this.root, slug);
        if (sourceNameRevision(selectChapterRange(chapters, input.from, input.to)) !== result.report.sourceRevision) {
          throw new ConfigurationError("The source changed before the scan could be published. Preview the scan again.");
        }
        const published = await publishSourceNameScanWithHolds(this.root, slug, result.report, result.ambiguous);
        await invalidateChapterStatusDerivedReads(this.root, slug);
        invalidateCatalogCache(this.root, slug);
        return published;
      }));
    }, { ...input, approvalId }, { resources: ["source-name-index"] });
  }

  async saveSourceNameRule(slug: string, id: string, raw: unknown) {
    slugSchema.parse(slug);
    const input = z.object({ name: z.string().trim().max(160), scannedAt: z.string().datetime().optional() }).strict().parse(raw);
    return withStoryLock(this.root, slug, "save source narration name", async () => {
      const view = await this.getSourceNameIndex(slug);
      const entry = view.index?.entries.find(item => item.id === id);
      const rules = await loadSourceNameRules(this.root, slug);
      const previous = rules[id];
      if (!input.name && !previous) throw new JobConflictError("This source name rule has already been removed.");
      if (input.name && (!entry || view.stale || view.index?.scannedAt !== input.scannedAt)) {
        throw new JobConflictError("The source index changed. Refresh it before saving a name.");
      }
      if (input.name && view.ambiguous.includes(id)) throw new JobConflictError("More than one identity shares this spelling. Choose the intended entity in Names / Localization.");
      const story = await loadStory(storyPaths(this.root, slug, 1).storyConfig);
      const localizedNaming = { locale: defaultLocale(story.outputLanguage), fullName: input.name, usageMode: "always_full" as const };
      const canonical = view.canonical[id];
      if (input.name && canonical?.name) throw new JobConflictError("This entity already has a narration name. Edit it in Names / Localization.");
      const base = entry ? canonicalEntitySchema.parse({
        id: `ent_${id}`, type: entry.type, canonicalName: entry.displayName, originalName: entry.sourceName,
        aliases: entry.aliases, description: entry.description, firstAppearance: 1, lastKnownAppearance: entry.chapters.at(-1)!.chapter,
      }) : { ...previous!, localizedNaming: undefined };
      const rule = input.name ? canonicalEntitySchema.parse({ ...base, localizedNaming }) : base;
      const nextRules = { ...rules };
      if (input.name) nextRules[id] = rule;
      else delete nextRules[id];
      await saveSourceNameRules(this.root, slug, nextRules);
      let invalidation;
      try {
        invalidation = await invalidateNarrationNamingChange(this.root, slug, previous ?? base, rule);
      } catch (error) {
        try { await saveSourceNameRules(this.root, slug, rules); }
        catch (rollbackError) { throw new AggregateError([error, rollbackError], "The name rule could not be restored."); }
        throw error;
      }
      invalidateCatalogCache(this.root, slug);
      await invalidateChapterStatusDerivedReads(this.root, slug);
      return { invalidation };
    });
  }

  startLocalizationSuggestions(slug: string, id: string, raw: unknown) {
    slugSchema.parse(slug); const input = localizationSuggestionRequestSchema.parse(raw);
    return this.jobs.create("entityLocalizationSuggestions", slug, async (control) => {
      control.update({ type: "job.preparing", label: "Loading character names and relationships" });
      const story = await loadStory(storyPaths(this.root, slug, 1).storyConfig);
      const bible = await getStoryBible(this.root, slug); const entity = bible.canonicalEntities.find((item) => item.id === id);
      if (!entity) throw new Error("Canonical entity was not found");
      const names = new Map(bible.canonicalEntities.map((item) => [item.id, item.canonicalName]));
      const relationships = bible.canonicalRelationships.filter((item) => item.sourceEntityId === id || item.targetEntityId === id).slice(0, 30).map((item) => ({
        relation: item.type,
        otherEntity: names.get(item.sourceEntityId === id ? item.targetEntityId : item.sourceEntityId) ?? "Unknown entity",
      }));
      const config = story.pipeline.narration;
      control.update({ type: "job.processing", label: "Generating localized name suggestions" });
      const result = await withUsageScope({ story: slug, stage: "entityLocalization" }, () => generateLocalizedNameSuggestions(this.llm.forStage(config), config, {
        entity, sourceLanguage: story.sourceLanguage, targetLanguage: story.outputLanguage, locale: input.locale ?? defaultLocale(story.outputLanguage), count: input.count, relationships,
      }));
      await recordActivity(this.root, slug, "bible.localization.suggested", `Generated localized name suggestions for ${entity.canonicalName}`);
      return { entityId: id, locale: input.locale ?? defaultLocale(story.outputLanguage), model: config, suggestions: result.suggestions };
    }, input);
  }
  private async executeCanonicalEntityMerge(
    slug: string,
    targetEntityId: string,
    sourceEntityIds: string[],
    reason: string,
    kind: "standard" | "narration_rendering_duplicate" = "standard",
  ) {
    const before = await getStoryBible(this.root, slug);
    const mergingIds = new Set([targetEntityId, ...sourceEntityIds]);
    if ((await loadIdentityReveals(this.root, slug)).some(link => mergingIds.has(link.personaId) || mergingIds.has(link.identityId))) {
      throw new Error("This character is part of a protected identity reveal.");
    }
    const changedEntities = before.canonicalEntities.filter((entity) => entity.id === targetEntityId || sourceEntityIds.includes(entity.id));
    const target = changedEntities.find(entity => entity.id === targetEntityId);
    if (target && changedEntities.some(entity => entity.id !== target.id && hasUnverifiedSharedTitle(target, entity))) {
      throw new Error("A shared title cannot identify a merge. Use a scoped role assignment or establish a specific identity first.");
    }
    const prepared = await prepareVisualCanonMerge(this.root, slug, targetEntityId, sourceEntityIds);
    const base = await getStoryBible(this.root, slug, { includeCanonicalOverlay: false });
    const result = await mergeCanonicalEntities(this.root, slug, base, targetEntityId, sourceEntityIds, reason, { kind });
    const mergeId = result.merge.id;

    try {
      await commitVisualCanonMerge(this.root, slug, prepared);
    } catch (commitErr) {
      const rollbackFailures: RollbackFailure[] = [];

      await attemptRollback(
        "visual_canon_prepared_assets",
        () => rollbackPreparedVisualCanonMerge(prepared),
        rollbackFailures,
      );

      await attemptRollback(
        "story_bible_merge",
        () => undoCanonicalMerge(this.root, slug, base, mergeId),
        rollbackFailures,
      );

      if (rollbackFailures.length > 0) {
        throw new ReconciliationError(
          `Entity merge failed and automatic rollback could not fully restore the previous state. The story requires reconciliation before retrying this merge.`,
          {
            cause: commitErr,
            rollbackFailures,
            storySlug: slug,
            targetEntityId,
            sourceEntityIds,
            mergeId,
            failedPhase: "visual_canon_commit_rollback",
          },
        );
      }

      throw commitErr;
    }

    const cleanup = await finalizeVisualCanonMerge(prepared);
    try { await invalidateCanonicalIdentityChange(this.root, slug, changedEntities, "Canonical entities were merged"); }
    catch (error) { cleanup.errors.push(`Could not mark affected chapter reviews stale after merge: ${error instanceof Error ? error.message : String(error)}`); }
    await invalidateStoryBibleDerivedReads(this.root, slug);
    await appendEntityAudit(this.root, slug, [
      { entityId: targetEntityId, action: "merged", after: { mergeId, mergedSourceIds: sourceEntityIds, reason }, reason, source: "manual" },
      ...sourceEntityIds.map((sourceEntityId): EntityAuditInput => ({ entityId: sourceEntityId, action: "merged", after: { mergeId, mergedInto: targetEntityId, reason }, reason, source: "manual" })),
    ]);
    return {
      ...result,
      cleanupWarnings: cleanup.errors.length > 0 ? cleanup.errors : undefined,
    };
  }

  async mergeCanonicalEntities(slug: string, raw: unknown) {
    slugSchema.parse(slug);
    const input = z.object({
      targetEntityId: z.string(),
      sourceEntityIds: z.array(z.string()).min(1).max(50),
      reason: z.string().trim().min(1).max(1000),
      kind: z.enum(["standard", "narration_rendering_duplicate"]).optional(),
    }).strict().parse(raw);
    return withStoryLock(this.root, slug, "canonical entity merge", async () => {
      const result = await this.executeCanonicalEntityMerge(slug, input.targetEntityId, input.sourceEntityIds, input.reason, input.kind);
      await recordActivity(this.root, slug, "bible.entities.merged", `Merged ${input.sourceEntityIds.length} duplicate entity record(s)`);
      return {
        merge: result.merge,
        entity: result.bible.canonicalEntities.find((item) => item.id === input.targetEntityId),
        ...(result.cleanupWarnings ? { cleanupWarnings: result.cleanupWarnings } : {}),
      };
    });
  }
  async undoCanonicalMerge(slug: string, mergeId: string) { slugSchema.parse(slug); return withStoryLock(this.root, slug, "undo canonical entity merge", async () => { const base = await getStoryBible(this.root, slug, { includeCanonicalOverlay: false }); const result = await undoCanonicalMerge(this.root, slug, base, mergeId); const merge = result.overlay.merges.find((item) => item.id === mergeId); if (merge) { const entries: EntityAuditInput[] = [{ entityId: merge.targetEntityId, action: "merge_undone", after: { mergeId, mergedSourceIds: merge.sourceEntityIds }, source: "manual" }, ...merge.sourceEntityIds.map((id): EntityAuditInput => ({ entityId: id, action: "merge_undone", after: { mergeId, unmergedFrom: merge.targetEntityId }, source: "manual" }))]; await appendEntityAudit(this.root, slug, entries.filter((entry) => canonicalEntitySchema.shape.id.safeParse(entry.entityId).success)); } await invalidateStoryBibleDerivedReads(this.root, slug); await recordActivity(this.root, slug, "bible.merge.undone", "Undid a canonical entity merge"); return { status: "undone" }; }); }
  async suppressCanonicalEntity(slug: string, entityId: string, raw: unknown) {
    slugSchema.parse(slug);
    const { reason } = z.object({ reason: z.string().trim().min(1).max(1000) }).strict().parse(raw);
    return withStoryLock(this.root, slug, "canonical entity suppression", async () => {
      const base = await getStoryBible(this.root, slug, { includeCanonicalOverlay: false });
      const before = (await getStoryBible(this.root, slug)).canonicalEntities.find((item) => item.id === entityId);
      if (!before) throw new Error("Canonical entity was not found");
      if ((await loadIdentityReveals(this.root, slug)).some(link => link.personaId === entityId || link.identityId === entityId)) {
        throw new Error("Resolve the protected identity reveal before suppressing this character.");
      }
      const overlayPath = storyPaths(this.root, slug, 1).bibleCanonicalManual;
      const priorOverlay = await readFile(overlayPath).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return undefined; throw error; });
      const result = await suppressCanonicalEntity(this.root, slug, base, entityId, reason);
      try { await invalidateCanonicalIdentityChange(this.root, slug, [before], `Canonical entity ${before.canonicalName} was suppressed`); }
      catch (error) { if (priorOverlay) await atomicWrite(overlayPath, priorOverlay); else await rm(overlayPath, { force: true }); throw error; }
      invalidateCatalogCache(this.root, slug); await invalidateChapterStatusDerivedReads(this.root, slug); await invalidateStoryBibleDerivedReads(this.root, slug);
      await appendEntityAudit(this.root, slug, [{ entityId, action: "suppressed", before: { canonicalName: before.canonicalName, type: before.type }, reason, source: "manual" }]);
      await recordActivity(this.root, slug, "bible.entity.suppressed", `Suppressed canonical entity ${entityId}: ${reason}`);
      return { status: "suppressed", suppression: result.overlay.suppressions.find((item) => item.entityId === entityId) };
    });
  }
  async restoreCanonicalEntity(slug: string, entityId: string) {
    slugSchema.parse(slug);
    return withStoryLock(this.root, slug, "canonical entity restoration", async () => {
      const base = await getStoryBible(this.root, slug, { includeCanonicalOverlay: false });
      const overlayPath = storyPaths(this.root, slug, 1).bibleCanonicalManual;
      const priorOverlay = await readFile(overlayPath);
      const result = await restoreCanonicalEntity(this.root, slug, base, entityId);
      const entity = result.bible.canonicalEntities.find((item) => item.id === entityId);
      try { if (entity) await invalidateCanonicalIdentityChange(this.root, slug, [entity], `Canonical entity ${entity.canonicalName} was restored`); }
      catch (error) { await atomicWrite(overlayPath, priorOverlay); throw error; }
      invalidateCatalogCache(this.root, slug); await invalidateChapterStatusDerivedReads(this.root, slug); await invalidateStoryBibleDerivedReads(this.root, slug);
      await appendEntityAudit(this.root, slug, [{ entityId, action: "restored", after: entity ? { canonicalName: entity.canonicalName, type: entity.type } : undefined, source: "manual" }]);
      await recordActivity(this.root, slug, "bible.entity.restored", `Restored canonical entity ${entityId}`);
      return { status: "restored", entity: result.bible.canonicalEntities.find((item) => item.id === entityId) };
    });
  }
  async rejectCanonicalMerge(slug: string, raw: unknown) {
    slugSchema.parse(slug);
    const { entityIds } = z.object({ entityIds: z.array(canonicalEntitySchema.shape.id).length(2) }).strict().parse(raw);
    if (entityIds[0] === entityIds[1]) throw new Error("Choose two distinct entities");
    return withStoryLock(this.root, slug, "keep entities separate", async () => {
      const bible = await getStoryBible(this.root, slug);
      if (entityIds.some(id => !bible.canonicalEntities.some(entity => entity.id === id))) throw new Error("Both entities must still exist");
      const path = storyPaths(this.root, slug, 1).bibleCanonicalManual;
      const overlay = canonicalOverlaySchema.parse((await readJsonIfExists(path)) ?? { version: 1 });
      if (!overlay.rejectedMergePairs.some(pair => pair.every(id => entityIds.includes(id)))) overlay.rejectedMergePairs.push([...entityIds].sort());
      await atomicWriteJson(path, overlay);
      invalidateCatalogCache(this.root, slug); await invalidateStoryBibleDerivedReads(this.root, slug);
      return { keptSeparate: true };
    });
  }

  async getRoleCastReview(slug: string) {
    slugSchema.parse(slug);
    const [bible, assignments, profiles, reveals] = await Promise.all([
      getStoryBible(this.root, slug), loadRoleAssignments(this.root, slug), loadVisualProfiles(this.root, slug), loadIdentityReveals(this.root, slug),
    ]);
    const entities = bible.canonicalEntities;
    const reviewScene = (scene: Scene, hidden: readonly IdentityReveal[], chapter?: number, summaryId?: string) => {
      const scoped = scopeIdentityBible(bible, hidden).canonicalEntities;
      const row = auditSceneRoles(scene, scoped, assignments, chapter, summaryId);
      if (!row) return undefined;
      const eligibleIds = new Set(scoped.map(entity => entity.id));
      return { ...row, ineligibleEntityIds: hidden.length ? entities.filter(entity => entity.type === "character" && !eligibleIds.has(entity.id)).map(entity => entity.id) : [] };
    };
    const list = (await readdir(join(storyPaths(this.root, slug, 1).story, "chapters")).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    })).filter(name => /^\d+$/.test(name)).map(Number).sort((a, b) => a - b);
    const chapterRows = (await mapLimit(list, 12, async chapter => {
      const plan = sceneManifestSchema.safeParse(await readJsonIfExists(storyPaths(this.root, slug, chapter).scenesManifest));
      if (!plan.success) return [];
      const scope = await chapterRevealFrame(this.root, slug, chapter, reveals, true);
      return plan.data.scenes.flatMap(scene => {
        const row = reviewScene(scene, scope(scene), chapter);
        return row ? [{ ...row, chapter }] : [];
      });
    })).flat();
    const summaries = await this.listSummaries(slug);
    const summaryRows = (await mapLimit(summaries, 12, async summary => {
      if (!summary.scenePlan) return [];
      const scope = await summaryRevealFrame(this.root, slug, summary, reveals, true);
      return summary.scenePlan.scenes.flatMap(scene => {
        const row = reviewScene(scene, scope(scene), undefined, summary.id);
        return row ? [{ ...row, summaryId: summary.id, summaryTitle: summary.title }] : [];
      });
    })).flat();
    return {
      assignments: assignments.map(assignment => ({ ...assignment, id: fingerprint(assignment) })),
      characters: entities.filter(entity => entity.type === "character" && !isSharedCharacterTitle(entity.canonicalName)).map(entity => ({ id: entity.id, name: entity.canonicalName, originalName: entity.originalName })),
      labels: auditSharedRoleLabels(entities).map(row => ({ ...row, holders: row.holders.map(holder => ({
        ...holder, hasVisualProfile: Boolean(profiles[holder.id]),
      })) })),
      scenes: [...chapterRows, ...summaryRows],
    };
  }

  async saveRoleAssignment(slug: string, raw: unknown) {
    slugSchema.parse(slug);
    const verification = roleVerificationInputSchema.parse(raw);
    return withStoryLock(this.root, slug, "verify scene cast", async () => {
      const [bible, reveals, assignments] = await Promise.all([
        getStoryBible(this.root, slug), loadIdentityReveals(this.root, slug), loadRoleAssignments(this.root, slug),
      ]);
      const summary = verification.summaryId ? await new SummaryService(this.root, this.llm).get(slug, verification.summaryId) : undefined;
      const plan = summary ? summary.scenePlan
        : sceneManifestSchema.parse(await readJsonIfExists(storyPaths(this.root, slug, verification.chapter!).scenesManifest));
      const savedScene = plan?.scenes.find(item => item.id === verification.sceneId && !item.disabled);
      if (!savedScene) throw new Error("This scene changed. Refresh the cast review and verify the current passage.");
      const scope = summary ? await summaryRevealFrame(this.root, slug, summary, reveals, true)
        : await chapterRevealFrame(this.root, slug, verification.chapter!, reveals, true);
      const entities = scopeIdentityBible(bible, scope(savedScene)).canonicalEntities;
      const scene = prepareRoleCastDraft(savedScene, entities);
      if (roleSceneAnchor(savedScene, scene.characters) !== verification.sceneAnchor || scene.characters[verification.slot] !== verification.title) {
        throw new Error("This scene changed. Refresh the cast review and verify the current passage.");
      }
      const request = bindSceneRoles(savedScene, entities, assignments, verification.chapter, verification.summaryId).requests
        .find(item => item.slot === verification.slot);
      if (!request || (request.candidateEntityIds && (!verification.entityId || !request.candidateEntityIds.includes(verification.entityId))) ||
          (request.unavailableIdentity && !isSharedCharacterTitle(verification.title) && !verification.entityId)) {
        throw new Error("Choose a matching identity for this cast entry.");
      }
      if (verification.entityId !== null && !entities.some(entity =>
        entity.id === verification.entityId && entity.type === "character" && !isSharedCharacterTitle(entity.canonicalName))) {
        throw new Error("Choose a character whose identity is available in this scene, or mark the role as unnamed.");
      }
      await atomicWriteJson(roleAssignmentsPath(this.root, slug), replaceRoleVerification(assignments, verification));
      return { id: fingerprint(verification) };
    });
  }

  async removeRoleAssignment(slug: string, id: string) {
    slugSchema.parse(slug);
    return withStoryLock(this.root, slug, "remove character role", async () => {
      const assignments = await loadRoleAssignments(this.root, slug);
      await atomicWriteJson(roleAssignmentsPath(this.root, slug), assignments.filter(item => fingerprint(item) !== id));
      return { id };
    });
  }

  async getIdentityReveals(slug: string) {
    slugSchema.parse(slug);
    const [bible, links] = await Promise.all([getStoryBible(this.root, slug), loadIdentityReveals(this.root, slug)]);
    const directory = join(storyPaths(this.root, slug, 1).story, "chapters");
    const numbers = (await readdir(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    })).filter(name => /^\d+$/.test(name)).map(Number).sort((a, b) => a - b);
    const withImpact = await mapLimit(links, 4, async link => ({
      ...link,
      affected: await mapLimit(numbers.filter(chapter => chapter >= link.firstChapter && chapter <= link.revealChapter), 8, async chapter => {
        const paths = storyPaths(this.root, slug, chapter);
        const [plan, narration, audio, video] = await Promise.all([
          readJsonIfExists(paths.scenesManifest), exists(paths.narration), exists(paths.audio), exists(paths.video),
        ]);
        const manifest = sceneManifestSchema.safeParse(plan);
        const scenes = manifest.success ? manifest.data.scenes : [];
        return { chapter, narration, audio, video, scenes: scenes.map(scene => scene.id),
          acceptedArtwork: scenes.filter(scene => scene.artwork.review === "approved" || scene.artwork.manuallyEdited).map(scene => scene.id) };
      }),
    }));
    return { links: withImpact, candidates: identityRevealCandidates(bible, links) };
  }

  async approveIdentityReveal(slug: string, raw: unknown) {
    slugSchema.parse(slug);
    const link = identityRevealSchema.parse(raw);
    return withStoryLock(this.root, slug, "approve identity reveal", async () => {
      const links = await loadIdentityReveals(this.root, slug);
      if (links.some(current => current.personaId === link.personaId)) throw new Error("This persona already has an approved reveal.");
      const bible = await getStoryBible(this.root, slug);
      const persona = bible.canonicalEntities.find(entity => entity.id === link.personaId && entity.type === "character");
      const identity = bible.canonicalEntities.find(entity => entity.id === link.identityId && entity.type === "character");
      if (!persona || !identity || persona.canonicalName !== link.personaName || !link.identityNames.includes(identity.canonicalName)) {
        throw new Error("Select two current character records and use their canonical names.");
      }
      const source = await requireCurrentOriginal(this.root, slug, link.revealChapter);
      verifyIdentitySource(source, [link], link.revealChapter);
      await atomicWriteJson(identityRevealPath(this.root, slug), [...links, link]);
      return { link };
    });
  }

  async resolveContinuity(slug: string, id: string, raw: unknown) {
    slugSchema.parse(slug); const input = z.object({ resolution: z.enum(["accepted_new", "kept_existing", "intentional", "corrected", "merged", "dismissed"]), note: z.string().trim().max(2000).optional() }).strict().parse(raw);
    return withStoryLock(this.root, slug, "continuity resolution", async () => {
      const reviewRaw = await readJsonIfExists(storyPaths(this.root, slug, 1).continuityReview); const review = z.object({ findings: z.array(continuityFindingSchema) }).passthrough().parse(reviewRaw); const current = review.findings.find((item) => item.id === id);
      if (!current) throw new Error("Continuity finding was not found");
      const base = await getStoryBible(this.root, slug, { includeCanonicalOverlay: false });
      if (input.resolution === "merged") {
        if (current.type !== "identity_alias_ambiguity" || current.entityIds.length < 2) throw new Error("Only identity or alias findings can be resolved by merging entities");
        await this.executeCanonicalEntityMerge(slug, current.entityIds[0]!, current.entityIds.slice(1), input.note || `Resolved continuity finding ${id}`);
      } else if (input.resolution === "accepted_new") {
        if (current.type !== "status_conflict" || current.entityIds.length !== 1) throw new Error("This finding requires a manual Story Bible correction before it can be accepted");
        const chapter = Math.max(...current.chapters); const latest = base.entityTimeline.filter((event) => event.entityId === current.entityIds[0] && event.chapter === chapter).at(-1); const status = latest?.status ?? (latest?.type === "appearance" ? "alive" : undefined);
        if (!status) throw new Error("The newest finding does not contain a canonical status; edit the Story Bible instead");
        await updateCanonicalEntity(this.root, slug, base, current.entityIds[0]!, { status });
        if (canonicalEntitySchema.shape.id.safeParse(current.entityIds[0]!).success) await appendEntityAudit(this.root, slug, [{ entityId: current.entityIds[0]!, action: "updated", after: { status }, reason: input.note || `Resolved continuity finding ${id}`, source: "manual" }]);
      }
      const finding = await resolveContinuityFinding(this.root, slug, id, input.resolution, input.note); invalidateCatalogCache(this.root, slug); await invalidateChapterStatusDerivedReads(this.root, slug); await invalidateStoryBibleDerivedReads(this.root, slug); await recordActivity(this.root, slug, "continuity.resolved", `Resolved ${finding.type} finding`); return { finding };
    });
  }

  async analyzeStoryBible(slug: string) {
    slugSchema.parse(slug);
    return analyzeStoryBible(this.root, slug);
  }

  async applyCleanupRecommendations(slug: string, raw: unknown) {
    slugSchema.parse(slug);
    const input = z.object({
      recommendationIds: z.array(z.string()).default([]),
      highConfidenceOnly: z.boolean().default(false),
    }).passthrough().parse(raw ?? {});
    const result = await applyCleanupRecommendations(this.root, slug, input.recommendationIds, {
      highConfidenceOnly: input.highConfidenceOnly,
    });
    invalidateCatalogCache(this.root, slug); await invalidateChapterStatusDerivedReads(this.root, slug); await invalidateStoryBibleDerivedReads(this.root, slug);
    await appendEntityAudit(this.root, slug, result.auditTrail.filter((entry) => canonicalEntitySchema.shape.id.safeParse(entry.entityId).success));
    await recordActivity(this.root, slug, "bible.cleanup.applied", `Applied Story Bible cleanup: demoted ${result.appliedDemotionsCount}, merged ${result.appliedMergesCount}`);
    return result;
  }

  async demoteCanonicalEntity(slug: string, id: string, raw: unknown) {
    slugSchema.parse(slug);
    canonicalEntitySchema.shape.id.parse(id);
    const input = z.object({
      parentEntityId: z.string().optional(),
      reason: z.string().optional(),
      force: z.boolean().optional(),
    }).passthrough().parse(raw ?? {});

    const preparedVisual = await prepareVisualCanonDemote(this.root, slug, id);
    const snapshot = await snapshotPreDemoteStoryBible(this.root, slug);

    const result = await demoteCanonicalEntity(this.root, slug, id, input);

    try {
      await commitVisualCanonDemote(this.root, slug, preparedVisual);
    } catch (visualErr) {
      const rollbackFailures: RollbackFailure[] = [];

      await attemptRollback(
        "story_bible_demote",
        async () => {
          await restorePreDemoteStoryBible(this.root, slug, snapshot);
          invalidateCatalogCache(this.root, slug);
        },
        rollbackFailures,
      );

      await attemptRollback(
        "visual_canon_demote",
        () => rollbackPreparedVisualCanonDemote(this.root, slug, preparedVisual),
        rollbackFailures,
      );

      if (rollbackFailures.length > 0) {
        throw new ReconciliationError(
          `Canonical entity demotion failed and automatic rollback could not fully restore the previous Story Bible state. The story requires reconciliation before retrying.`,
          {
            cause: visualErr,
            rollbackFailures,
            storySlug: slug,
            targetEntityId: id,
            failedPhase: "visual_canon_demote_rollback",
          },
        );
      }

      throw visualErr;
    }

    invalidateCatalogCache(this.root, slug); await invalidateChapterStatusDerivedReads(this.root, slug);
    await invalidateStoryBibleDerivedReads(this.root, slug);
    if (result.status === "demoted") await appendEntityAudit(this.root, slug, [{ entityId: id, action: "demoted", after: { referenceId: result.referenceId, parentEntityId: input.parentEntityId ?? null }, reason: input.reason, source: "manual" }]);
    await recordActivity(this.root, slug, "bible.entity.demoted", `Demoted canonical entity ${id} to minor reference`);
    return result;
  }

  async promoteMinorReference(slug: string, id: string, raw: unknown) {
    slugSchema.parse(slug);
    const input = z.object({
      reason: z.string().optional(),
    }).passthrough().parse(raw ?? {});
    const result = await promoteMinorReference(this.root, slug, id, input);
    invalidateCatalogCache(this.root, slug); await invalidateChapterStatusDerivedReads(this.root, slug); await invalidateStoryBibleDerivedReads(this.root, slug);
    if (result.status === "promoted") await appendEntityAudit(this.root, slug, [{ entityId: result.entity.id, action: "promoted", after: { referenceId: id, canonicalName: result.entity.canonicalName }, reason: input.reason, source: "manual" }]);
    await recordActivity(this.root, slug, "bible.reference.promoted", `Promoted minor reference ${id} to canonical entity`);
    return result;
  }

  async updateMinorReference(slug: string, id: string, raw: unknown) {
    slugSchema.parse(slug);
    const input = z.object({
      name: z.string().optional(),
      parentEntityId: z.string().nullable().optional(),
      status: z.enum(["minor", "promotion_candidate"]).optional(),
      aliases: z.array(z.string()).optional(),
      contextNotes: z.string().nullable().optional(),
    }).passthrough().parse(raw ?? {});
    const result = await updateMinorReference(this.root, slug, id, input);
    invalidateCatalogCache(this.root, slug); await invalidateChapterStatusDerivedReads(this.root, slug); await invalidateStoryBibleDerivedReads(this.root, slug);
    return result;
  }

  startVoicePreview(slug: string, raw: unknown) {
    slugSchema.parse(slug);
    const input = voicePreviewSchema.parse(raw);
    return this.jobs.create("voicePreview", slug, async (control) => {
      const story = await loadStory(storyPaths(this.root, slug, 1).storyConfig);
      const config = story.pipeline.tts;
      const request = {
        ...input,
        provider: input.provider ?? config.provider,
        model: input.model ?? config.model,
        referenceId: input.referenceId ?? config.referenceId,
        speed: input.speed ?? config.speed,
      };
      const entities = await loadPronunciationEntities(this.root, slug);
      const onQualityProgress = (progress: TtsQualityProgress) => {
        if (ttsQualityMode(config) === "off") return;
        control.update({
          type: "voicePreview.quality",
          ...progress,
          detail: progress.phase === "retry"
            ? `Retrying audio · Chunk ${progress.currentChunk} of ${progress.totalChunks} · Attempt ${progress.attempt ?? 2}`
            : `Checking audio quality · Chunk ${progress.currentChunk} of ${progress.totalChunks}`,
        });
      };
      const { provider } = createEffectiveTtsProvider({
        baseProvider: this.tts.forName(request.provider),
        pronunciationEntities: entities,
        pronunciationPolicy: storyPronunciationPolicy(story),
        qualityMode: ttsQualityMode(config),
        maxQualityRetries: config.maxQualityRetries,
        language: story.outputLanguage,
        transcriber: this.optionalSpeechTranscriber(),
        onQualityProgress,
      });
      const speech = normalizeSpeechForProvider(request.text, story.outputLanguage, story.narrationSettings, provider, request.model);
      const result = await withUsageScope({ story: slug, stage: "voicePreview" }, async () =>
        this.censor.synthesize(provider, {
          text: speech.normalized.text,
          model: request.model,
          referenceId: request.referenceId,
          secondaryReferenceId: config.secondaryReferenceId,
          voiceMode: config.voiceMode,
          deliveryIntensity: config.deliveryIntensity,
          qualityGuard: ttsQualityMode(config) !== "off",
          providerQualityGuard: config.providerQualityGuard,
          bleepStrongProfanity: story.narrationSettings.bleepStrongProfanity,
          speed: request.speed,
          format: config.format,
          sampleRate: config.sampleRate,
          bitrate: config.bitrate,
          normalize: config.normalize,
          maxCharsPerRequest: config.maxCharsPerRequest,
          onChunkProgress: ({ currentChunk, totalChunks, status }) => {
            control.update({
              type: "voicePreview.chunk",
              currentChunk,
              totalChunks,
              status,
              detail: `Generating audio · Chunk ${currentChunk} of ${totalChunks}`,
            });
          },
          onQualityProgress,
        })
      );
      const saved = await saveVoicePreview(this.root, slug, result.audio, request, result.quality);
      await recordActivity(this.root, slug, "voice.preview", "Generated a voice preview");
      return saved;
    }, input);
  }

  startProduction(slug: string, raw: unknown, resumeManifestId?: string) { slugSchema.parse(slug); const input = productionInputSchema.parse(raw); return this.jobs.create("production", slug, async (control) => withStoryLock(this.root, slug, "end-to-end production", async () => { const story = await loadStory(storyPaths(this.root, slug, 1).storyConfig); const shutdown = new ShutdownController(); control.setPause(() => shutdown.request()); await recordActivity(this.root, slug, "production.started", `Started production for Chapters ${input.from}–${input.to}`); const manifest = (await runProduction({ root: this.root, story, ...input, resumeManifestId, pause: shutdown, recordedCost: this.usage ? () => this.usage!.recordedCost({ story: slug }) : undefined, onProgress: (event) => control.update(event) }, { pipeline: this.pipeline, loadChapters: async () => (await loadImportedChapters(this.root, slug)).chapters, refresh: (from, to) => refreshProductionRange({ root: this.root, story, from, to, registry: this.registry }), scenePlanner: this.scenePlanner ?? this.runtime.router.forStage(story.pipeline.scenePlanner), artworkQa: () => this.llm.forStage(story.pipeline.qa), image: this.image, video: this.video, videoExport: this.videoExport, audiobook: this.audiobook, alignmentConfig: this.alignConfig, alignmentEngine: this.aligner })).manifest; await invalidateChapterStatusDerivedReads(this.root, slug); await invalidateStoryBibleDerivedReads(this.root, slug); await recordActivity(this.root, slug, `production.${manifest.status}`, `${manifest.status === "completed" ? "Completed" : "Stopped"} production for Chapters ${input.from}–${input.to}`); return manifest; }), { ...input, resumeManifestId }); }
  async resumeProduction(slug: string, raw: unknown) {
    slugSchema.parse(slug);
    const { runId } = z.object({ runId: z.string() }).strict().parse(raw);
    const manifest = await loadLatestProduction(this.root, slug);
    if (!manifest || manifest.id !== runId || manifest.status !== "paused") {
      throw new JobConflictError("This production run is no longer paused.");
    }
    const paused = this.jobs.list().find(job => job.story === slug && job.type === "production" && job.status === "paused"
      && ((job.result as { id?: string } | undefined)?.id === runId
        || (job.payload as { resumeManifestId?: string } | undefined)?.resumeManifestId === runId));
    if (paused) return this.retryJob(paused.id);
    return this.startProduction(slug, { ...manifest.selection, ...manifest.options, dryRun: false }, runId);
  }

  async submitProduction(slug:string,raw:unknown){if(this.queue)return this.queue.submit(slug,raw);return this.startProduction(slug,raw);}

  startPreview(slug: string, raw: unknown) {
    slugSchema.parse(slug); const input = previewInputSchema.parse(raw);
    return this.jobs.create("preview", slug, async (control) => withStoryLock(this.root, slug, "web preview", async () => {
      control.update({ type: "job.preparing", label: "Loading chapter text and comparison presets", chapter: input.chapter });
      const story = await loadStory(storyPaths(this.root, slug, input.chapter).storyConfig); const imported = await loadImportedChapters(this.root, slug);
      const chapter = imported.chapters.find((item) => item.chapter === input.chapter); if (!chapter) throw new Error(`Imported source does not contain Chapter ${input.chapter}`);
      control.update({ type: "job.processing", label: "Rendering the comparison previews", chapter: input.chapter });
      return withUsageScope({story:slug,chapter:input.chapter,stage:"preview"},()=>this.preview.run({ root: this.root, story, chapter: input.chapter, inputPath: chapter.path, presets: input.presets, audioPreview: input.audioPreview }));
    }), input);
  }

  startAudio(slug: string, raw: unknown) {
    slugSchema.parse(slug); const input = audioInputSchema.parse(raw);
    return this.jobs.create("audio", slug, async (control) => withStoryLock(this.root, slug, "web audio mastering", async () => {
      const story = await loadStory(storyPaths(this.root, slug, 1).storyConfig); const imported = await loadImportedChapters(this.root, slug);
      const selected = selectChapterRange(imported.chapters, input.from, input.to); const shutdown = new ShutdownController(); control.setPause(() => shutdown.request()); let mastered = 0; let reused = 0; const warnings: string[] = [];
      for (let index = 0; index < selected.length; index++) {
        if (shutdown.isRequested) return { status: "paused", remainingRange: { from: selected[index]!.chapter, to: selected.at(-1)!.chapter }, mastered, reused, total: selected.length, warnings: [...new Set(warnings)] };
        const chapter = selected[index]!.chapter; control.update({ type: "audio.chapter.started", chapter, index: index + 1, total: selected.length });
        const paths = storyPaths(this.root, slug, chapter);
        const metadata = await readJsonIfExists<Chapter>(paths.chapterMeta);
        const retainedAudio = metadata?.stages.audioMastering.staleReason !== SOURCE_NAME_HOLD_REASON && await exists(paths.audio);
        if (!input.force && retainedAudio) {
          reused++;
          const audioArtifact = await inspectStageArtifact(this.root, slug, chapter, "audioMastering");
          const chapterWarnings: string[] = [];
          if (audioArtifact.freshness === "stale") chapterWarnings.push(stalePrerequisiteWarning("audioMastering"));
          warnings.push(...chapterWarnings);
          await invalidateChapterStatusDerivedReads(this.root, slug); control.update({ type: "audio.chapter.completed", chapter, index: index + 1, total: selected.length, reused: true, retained: true, warnings: chapterWarnings });
          continue;
        }
        const result = await masterStoredChapter({ root: this.root, story, chapter, processor: this.audio, force: input.force }); result.reused ? reused++ : mastered++;
        warnings.push(...(result.warnings ?? []));
        await invalidateChapterStatusDerivedReads(this.root, slug); control.update({ type: "audio.chapter.completed", chapter, index: index + 1, total: selected.length, reused: result.reused, durationSeconds: result.probe.durationSeconds, warnings: result.warnings });
      }
      await invalidateChapterStatusDerivedReads(this.root, slug);
      return { status: "completed", mastered, reused, total: selected.length, warnings: [...new Set(warnings)] };
    }), input);
  }

  private speechTranscriber() {
    if (this.transcriber) return this.transcriber;
    if (this.alignConfig.engine === "disabled") throw new ConfigurationError("TTS quality verification requires whisper.cpp (ALIGNMENT_ENGINE is disabled)");
    return new WhisperCppSpeechTranscriber(this.alignConfig.executable, this.alignConfig.model, this.alignConfig.timeoutMs, undefined, this.alignConfig.device);
  }

  private optionalSpeechTranscriber(): SpeechTranscriber | undefined {
    if (this.transcriber) return this.transcriber;
    if (this.alignConfig.engine === "disabled") return undefined;
    return new WhisperCppSpeechTranscriber(this.alignConfig.executable, this.alignConfig.model, this.alignConfig.timeoutMs, undefined, this.alignConfig.device);
  }

  async getChapterTtsQuality(slug: string, chapter: number) {
    slugSchema.parse(slug); chapterParamSchema.parse(chapter);
    return { quality: (await loadChapterTtsQuality(this.root, slug, chapter)) ?? null };
  }

  startVerifyChapterTts(slug: string, raw: unknown) {
    slugSchema.parse(slug); const input = z.object({ chapter: z.number().int().positive() }).strict().parse(raw);
    return this.jobs.create("ttsQualityVerify", slug, async (control) => withStoryLock(this.root, slug, "TTS quality re-verification", async () => {
      control.update({ type: "job.preparing", label: "Loading saved speech and the expected script", chapter: input.chapter });
      const story = await loadStory(storyPaths(this.root, slug, input.chapter).storyConfig);
      control.update({ type: "job.processing", label: "Comparing the stored speech against the chapter script", chapter: input.chapter });
      const quality = await verifyStoredChapterTts({ root: this.root, story, chapter: input.chapter, transcriber: this.speechTranscriber() });
      await recordActivity(this.root, slug, "tts.quality.verified", `Re-verified TTS quality for Chapter ${input.chapter}`);
      return { quality };
    }), input);
  }

  startRegenerateChapterTtsSegment(slug: string, chapter: number, segment: number) {
    slugSchema.parse(slug); chapterParamSchema.parse(chapter); segmentParamSchema.parse(segment);
    return this.jobs.create("ttsSegmentRegenerate", slug, async (control) => withChapterLock(this.root, slug, chapter, "TTS segment regeneration", async () => {
      control.update({ type: "job.preparing", label: "Preparing the selected speech segment", chapter });
      control.update({ type: "job.processing", label: "Regenerating and verifying the selected segment", chapter });
      const quality = await this.regenerateSingleAudioSegment(slug, chapter, segment);
      await recordActivity(this.root, slug, "tts.quality.segment_regenerated", `Regenerated TTS segment ${segment} for Chapter ${chapter}`);
      return { quality };
    }), { chapter });
  }

  private async regenerateSingleAudioSegment(slug: string, chapter: number, segment: number, selectedSegments?: number[]) {
      const story = await loadStory(storyPaths(this.root, slug, chapter).storyConfig);
      const metadata = await readJsonIfExists<Chapter>(storyPaths(this.root, slug, chapter).chapterMeta);
      if (metadata?.stages.tts.staleReason === SOURCE_NAME_HOLD_REASON) throw new ConfigurationError(SOURCE_NAME_HOLD_REASON);
      const config = story.pipeline.tts;
      const entities = await loadPronunciationEntities(this.root, slug);
      const { provider } = createEffectiveTtsProvider({
        baseProvider: this.tts.forName(config.provider),
        pronunciationEntities: entities,
        pronunciationPolicy: storyPronunciationPolicy(story),
        qualityMode: "verify",
        repairNamesOnSingleAttempt: true,
        language: story.outputLanguage,
        transcriber: this.speechTranscriber(),
      });
      const quality = await withUsageScope({ story: slug, chapter, stage: "tts" }, () => regenerateStoredChapterTtsSegment({ root: this.root, story, chapter, segment: segment - 1, provider, maxRetries: 0, censor: this.censor, allowedChangedSegments: selectedSegments?.map(value => value - 1) }));
      return quality;
  }

  startAudioRegeneration(slug: string, raw: unknown) {
    slugSchema.parse(slug); const input = audioRegenerationInputSchema.parse(raw);
    return this.jobs.create("audioRegeneration", slug, async (control) => withStoryLock(this.root, slug, "bulk audio regeneration", async () => {
      const story = await loadStory(storyPaths(this.root, slug, 1).storyConfig);
      const fullChapters = input.selections.filter(row => !row.segments).map(row => row.chapter);
      const sources = new Map(fullChapters.length ? selectChapterNumbers((await loadImportedChapters(this.root, slug)).chapters, fullChapters).map(row => [row.chapter, row]) : []);
      const total = input.selections.reduce((sum, row) => sum + (row.segments?.length ?? 1), 0);
      const plans = new Map<number, Awaited<ReturnType<typeof planStageExecution>>>();
      const preflightEntities = input.selections.some(row => row.segments) ? await loadPronunciationEntities(this.root, slug) : [];
      const preflightProvider = createEffectiveTtsProvider({ baseProvider: this.tts.forName(story.pipeline.tts.provider), pronunciationEntities: preflightEntities, pronunciationPolicy: storyPronunciationPolicy(story), qualityMode: "off" }).provider;
      // Validate the entire selection before issuing any paid request.
      for (const row of input.selections) {
        control.update({ chapter: row.chapter, completed: 0, total, phase: "checking selection" });
        if (row.segments) {
          const quality = await loadChapterTtsQuality(this.root, slug, row.chapter);
          for (const segment of row.segments) {
            if (!quality?.segments.some(item => item.index === segment - 1) || !await exists(join(storyPaths(this.root, slug, row.chapter).segments, `${String(segment).padStart(4, "0")}.mp3`))) throw new ConfigurationError(`Chapter ${row.chapter}, segment ${segment} is unavailable. Refresh the selection.`);
            await prepareStoredChapterTtsSegment({ root: this.root, story, chapter: row.chapter, segment: segment - 1, provider: preflightProvider, allowedChangedSegments: row.segments.map(value => value - 1), artifact: quality ?? undefined });
          }
        } else {
          const plan = await planStageExecution({ root: this.root, story: slug, chapter: row.chapter, selectedStages: ["tts"], mode: "selected", force: true, executionPolicy: "chapter-stage", storyConfig: story });
          if (plan.blockedStages.length) throw new ConfigurationError(`Chapter ${row.chapter} cannot regenerate TTS: ${plan.entries.filter(entry => entry.action === "blocked").map(entry => entry.reason).join("; ")}`);
          plans.set(row.chapter, plan);
        }
      }
      const shutdown = new ShutdownController(); control.setPause(() => shutdown.request());
      const results: Array<{ chapter: number; segment?: number; status: "completed" | "failed"; error?: string; diagnostic?: ErrorDiagnostic }> = [];
      let completed = 0;
      for (const row of input.selections) {
        if (shutdown.isRequested) break;
        let changed = false;
        for (const segment of row.segments ?? [undefined]) {
          if (shutdown.isRequested) break;
          control.update({ chapter: row.chapter, segment, completed, total, phase: "generating" });
          try {
            if (segment !== undefined) await this.regenerateSingleAudioSegment(slug, row.chapter, segment, row.segments);
            else {
              const source = sources.get(row.chapter)!;
              await executeStagePlan({ root: this.root, story, chapter: row.chapter, inputPath: source.path, source: source.source, plan: plans.get(row.chapter)!, runtime: { pipeline: this.pipeline, alignment: { config: this.alignConfig, engine: this.aligner }, scenePlanner: this.scenePlanner ?? this.runtime.router.forStage(story.pipeline.scenePlanner), artworkQa: () => this.llm.forStage(story.pipeline.qa), image: this.image, video: this.video } });
            }
            changed = true; results.push({ chapter: row.chapter, segment, status: "completed" });
          } catch (error) {
            const diagnostic = createErrorDiagnostic(error, { chapter: row.chapter });
            if (segment !== undefined) diagnostic.summary = `Segment ${segment}: ${diagnostic.summary}`;
            results.push({ chapter: row.chapter, segment, status: "failed", error: diagnostic.summary, diagnostic });
          }
          completed++; control.update({ chapter: row.chapter, segment, completed, total, phase: "generated", results });
        }
        if (changed && input.rebuildMasters) {
          control.update({ chapter: row.chapter, completed, total, phase: "mastering", results });
          try { await masterStoredChapter({ root: this.root, story, chapter: row.chapter, processor: this.audio, force: true }); }
          catch (error) {
            const diagnostic = createErrorDiagnostic(error, { chapter: row.chapter });
            diagnostic.summary = `Master rebuild: ${diagnostic.summary}`;
            results.push({ chapter: row.chapter, status: "failed", error: diagnostic.summary, diagnostic });
          }
        }
        await invalidateChapterStatusDerivedReads(this.root, slug);
      }
      invalidateCatalogCache(this.root, slug);
      return { status: shutdown.isRequested ? "paused" : "completed", results, completed, total };
    }), input);
  }

  async acceptChapterTtsSegment(slug: string, chapter: number, segment: number, raw: unknown) {
    slugSchema.parse(slug); chapterParamSchema.parse(chapter); segmentParamSchema.parse(segment);
    const input = z.object({ reason: z.string().max(500).optional() }).strict().parse(raw);
    return withChapterLock(this.root, slug, chapter, "TTS segment acceptance", async () => {
      const quality = await acceptStoredChapterTtsSegment({ root: this.root, slug, chapter, segment: segment - 1, reason: input.reason });
      await recordActivity(this.root, slug, "tts.quality.segment_accepted", `Manually accepted TTS segment ${segment} for Chapter ${chapter}`);
      return { quality };
    });
  }

  startAudiobook(slug: string, raw: unknown, resumeFrom?: number) {
    slugSchema.parse(slug); const input = audiobookInputSchema.parse(raw);
    return this.jobs.create("audiobook", slug, async (control) => withStoryLock(this.root, slug, "web audiobook assembly", async () => {
      const story = await loadStory(storyPaths(this.root, slug, 1).storyConfig); await resolveExportMusic(this.root, story, input.music, input.musicOverrides); const imported = await loadImportedChapters(this.root, slug);
      const selected = selectChapterRange(imported.chapters, input.from, input.to); const shutdown = new ShutdownController(); control.setPause(() => shutdown.request());
      const warnings: string[] = [];
      for (let index = selected.filter(item => item.chapter < (resumeFrom ?? 1)).length; index < selected.length; index++) {
        if (shutdown.isRequested) return { status: "paused", resumeFrom: selected[index]!.chapter, total: selected.length, warnings: [...new Set(warnings)] };
        const chapter = selected[index]!.chapter; control.update({ type: "audio.chapter.started", chapter, index: index + 1, total: selected.length });
        const paths = storyPaths(this.root, slug, chapter);
        const metadata = await readJsonIfExists<Chapter>(paths.chapterMeta);
        const retainedAudio = metadata?.stages.audioMastering.staleReason !== SOURCE_NAME_HOLD_REASON && await exists(paths.audio);
        if (retainedAudio) {
          const audioArtifact = await inspectStageArtifact(this.root, slug, chapter, "audioMastering");
          const chapterWarnings: string[] = [];
          if (audioArtifact.freshness === "stale") chapterWarnings.push(stalePrerequisiteWarning("audioMastering"));
          warnings.push(...chapterWarnings);
          await invalidateChapterStatusDerivedReads(this.root, slug); control.update({ type: "audio.chapter.completed", chapter, index: index + 1, total: selected.length, reused: true, retained: true, warnings: chapterWarnings });
          continue;
        }
        const result = await masterStoredChapter({ root: this.root, story, chapter, processor: this.audio });
        warnings.push(...(result.warnings ?? []));
        await invalidateChapterStatusDerivedReads(this.root, slug); control.update({ type: "audio.chapter.completed", chapter, index: index + 1, total: selected.length, reused: result.reused, warnings: result.warnings });
      }
      const assembled = await assembleAudiobook({ root: this.root, story, from: selected[0]!.chapter, to: selected.at(-1)!.chapter, format: input.format as AudiobookFormat,
        processor: this.audiobook, force: input.force, music: input.music, musicOverrides: input.musicOverrides, onProgress: (event) => control.update(event) });
      await invalidateChapterStatusDerivedReads(this.root, slug); return { ...assembled, warnings: [...new Set(warnings)] };
    }), { ...input, resumeFrom });
  }

  startAlignment(slug: string, raw: unknown) { slugSchema.parse(slug); const input = alignmentJobSchema.parse(raw); return this.jobs.create("alignment", slug, async (control) => withStoryLock(this.root, slug, "web chapter alignment", async () => { const story = await loadStory(storyPaths(this.root, slug, input.chapter).storyConfig); control.update({ type: "alignment.chapter.started", chapter: input.chapter }); const result = await alignStoredChapter({ root: this.root, storySlug: slug, chapter: input.chapter, language: story.outputLanguage, config: this.alignConfig, engine: this.aligner, force: input.force, forceEstimated: input.forceEstimated, requireAligned: input.requireAligned, onEvent: (event) => control.update({ type: `alignment.${event.status}`, chapter: input.chapter, mode: event.mode }) }); await invalidateChapterStatusDerivedReads(this.root, slug); return result; }), input); }

  startSubtitles(slug: string, raw: unknown) { slugSchema.parse(slug); const input = rangeJobSchema.parse(raw); return this.jobs.create("subtitles", slug, async (control) => withStoryLock(this.root, slug, "web subtitle generation", async () => { const story = await loadStory(storyPaths(this.root, slug, 1).storyConfig); const selected = selectChapterRange((await loadImportedChapters(this.root, slug)).chapters, input.from, input.to); const shutdown = new ShutdownController(); control.setPause(() => shutdown.request()); let generated = 0; let reused = 0; const warnings: string[] = []; for (let index = 0; index < selected.length; index++) { if (shutdown.isRequested) return { status: "paused", remainingRange: { from: selected[index]!.chapter, to: selected.at(-1)!.chapter }, generated, reused, warnings: [...new Set(warnings)] }; const chapter = selected[index]!.chapter; control.update({ type: "subtitles.chapter.started", chapter, index: index + 1, total: selected.length }); if (!input.forceEstimated) { const alignment = await alignStoredChapter({ root: this.root, storySlug: slug, chapter, language: story.outputLanguage, config: this.alignConfig, engine: this.aligner }); warnings.push(...(alignment.warnings ?? [])); } const result = await generateStoredSubtitles({ root: this.root, story, chapter, force: input.force, forceEstimated: input.forceEstimated }); result.reused ? reused++ : generated++; warnings.push(...(result.warnings ?? [])); await invalidateChapterStatusDerivedReads(this.root, slug); control.update({ type: "subtitles.chapter.completed", chapter, index: index + 1, total: selected.length, reused: result.reused, warnings: result.warnings }); } await invalidateChapterStatusDerivedReads(this.root, slug); return { generated, reused, total: selected.length, warnings: [...new Set(warnings)] }; }), input); }

  async editSubtitles(slug: string, chapter: number, raw: unknown) { slugSchema.parse(slug); const input = z.object({ cues: z.array(z.unknown()).min(1).max(10_000) }).strict().parse(raw); return withChapterLock(this.root, slug, chapter, "manual subtitle edit", () => saveManualSubtitles(this.root, slug, chapter, input.cues)); }
  async resetSubtitles(slug: string, chapter: number) { slugSchema.parse(slug); return withChapterLock(this.root, slug, chapter, "discard manual subtitles", async () => { await discardManualSubtitles(this.root, slug, chapter); const story = await loadStory(storyPaths(this.root, slug, chapter).storyConfig); return generateStoredSubtitles({ root: this.root, story, chapter, force: true }); }); }

  startVideo(slug: string, raw: unknown) { slugSchema.parse(slug); const input = videoJobSchema.parse(raw); return this.jobs.create("video", slug, async (control) => withStoryLock(this.root, slug, "web chapter video rendering", async () => { let story = await loadStory(storyPaths(this.root, slug, 1).storyConfig); if (input.subtitleMode) story = { ...story, video: { ...story.video, subtitleMode: input.subtitleMode } }; const selected = selectChapterRange((await loadImportedChapters(this.root, slug)).chapters, input.from, input.to); const shutdown = new ShutdownController(); control.setPause(() => shutdown.request()); let rendered = 0; let reused = 0; const warnings: string[] = []; for (let index = 0; index < selected.length; index++) { if (shutdown.isRequested) return { status: "paused", remainingRange: { from: selected[index]!.chapter, to: selected.at(-1)!.chapter }, rendered, reused, warnings: [...new Set(warnings)] }; const chapter = selected[index]!.chapter; if (story.video.subtitleMode !== "none") { control.update({ type: "video.chapter.alignment", chapter, index: index + 1, total: selected.length }); const alignment = await alignStoredChapter({ root: this.root, storySlug: slug, chapter, language: story.outputLanguage, config: this.alignConfig, engine: this.aligner }); control.update({ type: "video.chapter.subtitles", chapter, index: index + 1, total: selected.length }); const subtitles = await generateStoredSubtitles({ root: this.root, story, chapter }); warnings.push(...(alignment.warnings ?? []), ...(subtitles.warnings ?? [])); } control.update({ type: "video.chapter.started", chapter, index: index + 1, total: selected.length }); const result = await renderStoredChapterVideo({ root: this.root, story, chapter, processor: this.video, force: input.force }); result.reused ? reused++ : rendered++; warnings.push(...(result.warnings ?? [])); await invalidateChapterStatusDerivedReads(this.root, slug); control.update({ type: "video.chapter.completed", chapter, index: index + 1, total: selected.length, reused: result.reused, warnings: result.warnings }); } await invalidateChapterStatusDerivedReads(this.root, slug); return { rendered, reused, total: selected.length, warnings: [...new Set(warnings)] }; }), input); }

  startVideoExport(slug: string, raw: unknown) { slugSchema.parse(slug); const input = videoExportInputSchema.parse(raw); return this.jobs.create("videoExport", slug, async (control) => withStoryLock(this.root, slug, "web combined video export", async () => { control.update({ type: "videoExport.preparing" }); let story = await loadStory(storyPaths(this.root, slug, 1).storyConfig); if (input.subtitleMode) story = { ...story, video: { ...story.video, subtitleMode: input.subtitleMode } }; for (const id of [...(input.summaries?.beginning ?? []), ...(input.summaries?.ending ?? [])]) await selectSummaryVideo(this.root, slug, id); await resolveExportMusic(this.root, story, input.music, input.musicOverrides); const selected = selectChapterRange((await loadImportedChapters(this.root, slug)).chapters, input.from, input.to); const warnings: string[] = []; for (let index = 0; index < selected.length; index++) { const chapter = selected[index]!.chapter; if (input.music.mode !== "none" && !input.subtitleMode) { if (!await exists(storyPaths(this.root, slug, chapter).video)) throw new Error(`Chapter ${chapter} has no retained clean video to export`); control.update({ type: "video.chapter.completed", chapter, index: index + 1, total: selected.length, reused: true, retained: true }); continue; } if (story.video.subtitleMode !== "none") { control.update({ type: "video.chapter.alignment", chapter, index: index + 1, total: selected.length }); const alignment = await alignStoredChapter({ root: this.root, storySlug: slug, chapter, language: story.outputLanguage, config: this.alignConfig, engine: this.aligner }); control.update({ type: "video.chapter.subtitles", chapter, index: index + 1, total: selected.length }); const subtitles = await generateStoredSubtitles({ root: this.root, story, chapter }); warnings.push(...(alignment.warnings ?? []), ...(subtitles.warnings ?? [])); } control.update({ type: "video.chapter.started", chapter, index: index + 1, total: selected.length }); const rendered = await renderStoredChapterVideo({ root: this.root, story, chapter, processor: this.video }); warnings.push(...(rendered.warnings ?? [])); await invalidateChapterStatusDerivedReads(this.root, slug); control.update({ type: "video.chapter.completed", chapter, index: index + 1, total: selected.length, reused: rendered.reused, warnings: rendered.warnings }); } const assembled = await assembleVideoExport({ root: this.root, story, from: selected[0]!.chapter, to: selected.at(-1)!.chapter, processor: this.videoExport, summaries: input.summaries, force: input.force, music: input.music, musicOverrides: input.musicOverrides, onProgress: (event) => control.update(event) }); await invalidateChapterStatusDerivedReads(this.root, slug); return { ...assembled, warnings: [...new Set(warnings)] }; }), input); }

  startSummaryMusicExport(slug: string, id: string, raw: unknown) {
    slugSchema.parse(slug);
    summaryIdSchema.parse(id);
    const input = chapterMusicInputSchema.omit({ chapter: true }).parse(raw);
    return this.jobs.create("summaryMusicExport", slug, async (control) => withStoryLock(this.root, slug, "summary music export", async () => {
      control.update({
        type: "summary.progress",
        summaryId: id,
        operation: "music_export",
        phase: "preparing",
        detail: "Exporting summary with background music",
      });
      const story = await loadStory(storyPaths(this.root, slug, 1).storyConfig);
      const result = await exportSummaryWithMusic({ root: this.root, story, summaryId: id, ...input });
      control.update({
        type: "summary.progress",
        summaryId: id,
        operation: "music_export",
        phase: "complete",
        completed: 1,
        total: 1,
        detail: "Background music export complete",
      });
      return result;
    }), { summaryId: id, operation: "music_export" });
  }

  startChapterMusicExport(slug: string, raw: unknown) { slugSchema.parse(slug); const input = chapterMusicInputSchema.parse(raw); return this.jobs.create("chapterMusicExport", slug, async (control) => withStoryLock(this.root, slug, "web chapter music export", async () => {
    control.update({ type: "job.preparing", label: "Loading export and music settings", chapter: input.chapter });
    const story = await loadStory(storyPaths(this.root, slug, 1).storyConfig);
    control.update({ type: "job.processing", label: "Preparing the chapter and mixing background music", chapter: input.chapter });
    return exportChapterWithMusic({ root: this.root, story, ...input });
  }), input); }

  startScenes(slug: string, raw: unknown) { slugSchema.parse(slug); const input = explicitRangeJobSchema.safeExtend({ targetSceneCount: z.number().int().min(1).max(100).optional(), automaticPacing: z.boolean().optional() }).parse(raw); return this.jobs.create("scenes", slug, async (control) => withStoryLock(this.root, slug, "web scene planning", async () => { const story = await loadStory(storyPaths(this.root, slug, 1).storyConfig); const selected = selectChapterRange((await loadImportedChapters(this.root, slug)).chapters, input.from, input.to); const shutdown = new ShutdownController(); control.setPause(() => shutdown.request()); let planned = 0; let reused = 0; const warnings: string[] = []; for (let index = 0; index < selected.length; index++) { if (shutdown.isRequested) return { status: "paused", remainingRange: { from: selected[index]!.chapter, to: selected.at(-1)!.chapter }, planned, reused, warnings: [...new Set(warnings)] }; const chapter = selected[index]!.chapter; control.update({ type: "scenes.chapter.started", chapter, index: index + 1, total: selected.length }); const provider = this.scenePlanner ?? this.runtime.router.forStage(story.pipeline.scenePlanner); const result = await withUsageScope({story:slug,chapter,stage:"scenePlanning"},()=>planStoredScenes({ root: this.root, story, chapter, alignmentConfig: this.alignConfig, alignmentEngine: this.aligner, provider, force: input.force, targetSceneCount: input.targetSceneCount, automaticPacing: input.automaticPacing, onPhase: phase => control.update({ type: `scenes.chapter.${phase}`, chapter, index: index + 1, total: selected.length }) })); result.reused ? reused++ : planned++; warnings.push(...(result.warnings ?? [])); await invalidateChapterStatusDerivedReads(this.root, slug); control.update({ type: "scenes.chapter.completed", chapter, index: index + 1, total: selected.length, scenes: result.manifest.scenes.length, reused: result.reused, warnings: result.warnings }); } await invalidateChapterStatusDerivedReads(this.root, slug); return { planned, reused, total: selected.length, warnings: [...new Set(warnings)] }; }), raw); }

  startVisualProfileAutoApproval(slug: string, raw: unknown) {
    slugSchema.parse(slug);
    const selection = z.array(z.object({
      entityId: canonicalEntitySchema.shape.id,
      scopes: z.array(profileApprovalScopeSchema).min(1).max(150),
    }).strict()).min(1).max(100).parse(raw);
    return this.jobs.createDurable(this.visualJobsDirectory(), slug, control =>
      withStoryLock(this.root, slug, "generate and approve visual profiles", async () => {
        const story = await loadStory(storyPaths(this.root, slug, 1).storyConfig);
        const bible = await getStoryBible(this.root, slug);
        const image = resolveImageProvider(this.image, story);
        const config = story.pipeline.storyBible;
        const outcomes: Array<{ label: string; error?: string }> = [];
        let paused = false;
        control.setPause(() => { paused = true; });
        const requested = new Map(selection.flatMap(item => item.scopes.map(scope => [
          JSON.stringify([item.entityId, scope.kind, scope.kind === "form" ? scope.id ?? scope.state : scope.kind === "era" ? scope.id : null]),
          { entityId: item.entityId, scope },
        ] as const)));
        // Item sheets must be available before generating linked wardrobe looks.
        const ordered = [...requested.values()].sort((a, b) => Number(a.scope.kind === "era") - Number(b.scope.kind === "era"));
        for (const { entityId, scope } of ordered) {
          if (paused) break;
          const entity = bible.canonicalEntities.find(item => item.id === entityId);
          const label = [entity?.canonicalName ?? entityId, scope.kind === "form" ? scope.state : scope.kind === "era" ? "appearance era" : ""].filter(Boolean).join(" · ");
          control.update({ stage: "visual-reference", index: outcomes.length + 1, total: requested.size, label });
          try {
            if (!entity || entity.visualProfilePolicy?.mode === "skip") throw new Error("This entity is unavailable for automatic approval.");
            let profile = await loadVisualProfileEntity(this.root, slug, entityId);
            if (profile?.conflicts?.some(conflict => conflict.status === "needs_review")) throw new Error("Resolve Visual Profile conflicts first.");
            if (!profile || !canApproveVisualProfile(profile)) {
              const proposal = await withUsageScope({ story: slug, stage: "visual-profile" }, () =>
                proposeMissingVisualDetails(this.root, slug, bible, entityId, this.llm.forStage(config), config));
              const fields = Object.keys(proposal.values);
              if (!fields.length) throw new Error("No source-grounded profile details could be drafted.");
              profile = await applyVisualProfileProposal(this.root, slug, bible, proposal, fields);
            }
            let formId: string | undefined;
            let eraId: string | undefined;
            let referenceIds: readonly string[];
            if (scope.kind === "form") {
              if (profile.visualType !== "creature") throw new Error("This profile needs a creature identity before forms can be created.");
              const matches = (profile.creatureForms ?? []).filter(form => form.state === scope.state && (!scope.id || form.id === scope.id));
              const approved = matches.filter(form => form.status === "approved");
              if (matches.length > 1 && approved.length !== 1) throw new Error("Several forms match. Select the correct form in the scene editor.");
              if (scope.id && !matches.length && profile.creatureForms?.some(form => form.id === scope.id)) throw new Error("The scene’s selected form has a different state.");
              let form = approved[0] ?? matches[0] ?? creatureFormSchema.parse({
                id: scope.id ?? randomUUID(), name: `${entity.canonicalName} · ${scope.state}`, state: scope.state,
                sourceExcerpts: scope.excerpt ? [scope.excerpt] : [], status: "draft",
              });
              if (form.detectedSource?.needsReview) throw new Error("Review the changed source evidence before approving this form.");
              if (!form.appearance && !form.visualPrompt) {
                const details = await withUsageScope({ story: slug, stage: "visual-profile" }, () =>
                  proposeCreatureFormDetails(this.root, slug, bible, entityId, form, this.llm.forStage(config), config));
                form = { ...form, ...details };
                profile = await updateVisualProfile(this.root, slug, entityId, {
                  creatureForms: [...(profile.creatureForms ?? []).filter(item => item.id !== form.id), form],
                });
              }
              formId = form.id;
              referenceIds = form.referenceIds;
            } else if (scope.kind === "era") {
              const era = profile.appearanceEras?.find(item => item.id === scope.id);
              if (!era || era.detectedChange?.needsReview) throw new Error("Review the appearance era and its source evidence first.");
              eraId = era.id;
              referenceIds = era.referenceIds;
            } else {
              referenceIds = profile.references.filter(ref => !ref.provenance?.creatureFormId && !ref.provenance?.appearanceEraId).map(ref => ref.id);
            }
            let reference;
            for (const candidate of [...profile.references].sort((a, b) => Number(b.approved) - Number(a.approved))) {
              if (referenceIds.includes(candidate.id) && !candidate.provenance?.rejectedAt && await loadReferenceSheetImage(this.root, slug, entityId, candidate)) {
                reference = candidate;
                break;
              }
            }
            if (!reference) {
              const generated = await withUsageScope({ story: slug, stage: "visual-reference" }, () =>
                generateStyleSheet(this.root, slug, entityId, image, story, { creatureFormId: formId, appearanceEraId: eraId }));
              reference = generated.reference;
            }
            await approveVisualReference(this.root, slug, entityId, reference.id, true, formId, eraId);
            if (!formId && !eraId && profile.status !== "approved") await updateVisualProfile(this.root, slug, entityId, { status: "approved" });
            outcomes.push({ label });
          } catch (error) {
            outcomes.push({ label, error: error instanceof Error ? error.message : String(error) });
          }
        }
        await invalidateStoryBibleDerivedReads(this.root, slug);
        await invalidateChapterStatusDerivedReads(this.root, slug);
        return { status: paused ? "paused" : "completed", outcomes };
      }), { operation: "profile-auto-approval" }, "visualWorkflow");
  }

  async inspectSceneReferenceTasks(slug: string, raw: unknown) {
    slugSchema.parse(slug);
    const { from, to } = explicitRangeJobSchema.parse(raw);
    const selected = selectChapterRange((await loadImportedChapters(this.root, slug)).chapters, from, to);
    const report = await inspectArtworkVisualPreflight({
      root: this.root, slug, chapters: selected.map(item => item.chapter), includeReferenceTasks: true,
    });
    return { tasks: report.referenceTasks ?? [], castReviews: report.castReviews, sceneIssues: report.sceneIssues, requiresDecision: report.requiresDecision, ready: report.ready };
  }

  async inspectArtworkVisualPreflight(slug: string, raw: unknown) {
    slugSchema.parse(slug);
    const input = artworkJobSchema.parse(raw);
    const selected = selectChapterRange((await loadImportedChapters(this.root, slug)).chapters, input.from, input.to);
    const story = await loadStory(storyPaths(this.root, slug, 1).storyConfig);
    // Reuse the exact candidate calculation and authoritative preflight from
    // generation. dryRun never validates or calls the provider.
    const reports = await Promise.all(selected.map((chapter) => generateStoredArtwork({
      root: this.root,
      story,
      chapter: chapter.chapter,
      provider: resolveImageProvider(this.image, story),
      sceneId: input.scene,
      sceneIds: input.scenes,
      force: input.force,
      dryRun: true,
      allowUnprofiledEntityIds: input.allowUnprofiledEntityIds,
    })));
    const preflights = reports.map((report) => {
      if (!report.preflight) throw new Error("Artwork dry-run did not return a Visual Profile preflight");
      return report.preflight;
    });
    const entities = new Map<string, ArtworkVisualPreflightEntity>();
    for (const preflight of preflights) for (const entity of preflight.entities) {
      const current = entities.get(entity.entityId);
      if (current) {
        current.affectedSceneIds = [...new Set([...current.affectedSceneIds, ...entity.affectedSceneIds])];
        current.approvalSceneIds = [...new Set([...(current.approvalSceneIds ?? []), ...(entity.approvalSceneIds ?? [])])];
        if (entity.state === "draft_profile") current.state = entity.state;
        current.missingCreatureForms = [...new Set([...(current.missingCreatureForms ?? []), ...(entity.missingCreatureForms ?? [])])];
        current.approvalScopes = uniqueProfileApprovalScopes([...(current.approvalScopes ?? []), ...(entity.approvalScopes ?? [])]);
      }
      else entities.set(entity.entityId, { ...entity, affectedSceneIds: [...entity.affectedSceneIds] });
    }
    const all = [...entities.values()];
    const requiresDecision = all.filter((entity) => (entity.state === "missing_profile" || entity.state === "draft_profile") && !input.allowUnprofiledEntityIds.includes(entity.entityId));
    const castReviews = preflights.flatMap(preflight => preflight.castReviews);
    const sceneIssues = preflights.flatMap(preflight => preflight.sceneIssues);
    return { ready: requiresDecision.length === 0 && castReviews.length === 0 && sceneIssues.length === 0, entities: all, requiresDecision, castReviews, sceneIssues, fingerprint: fingerprint({ reports: preflights.map((preflight) => preflight.fingerprint) }), imageCountEstimate: reports.reduce((total, report) => total + report.imagesToGenerate, 0) };
  }

  async updateEntityVisualProfilePolicy(slug: string, entityId: string, raw: unknown) {
    slugSchema.parse(slug);
    canonicalEntitySchema.shape.id.parse(entityId);
    const input = z.object({ mode: z.enum(["prompt", "skip"]) }).strict().parse(raw);
    return this.updateCanonicalEntity(slug, entityId, { visualProfilePolicy: input });
  }

  async getEntityVisualProfilePolicy(slug: string, entityId: string) {
    slugSchema.parse(slug);
    canonicalEntitySchema.shape.id.parse(entityId);
    const entity = (await getStoryBible(this.root, slug)).canonicalEntities.find((item) => item.id === entityId);
    if (!entity) throw new Error("Canonical entity was not found");
    return { mode: entity.visualProfilePolicy?.mode ?? "prompt" };
  }

  startArtwork(slug: string, raw: unknown, resumeReviewChapter?: number) {
    slugSchema.parse(slug);
    const input = artworkJobSchema.parse(raw);
    return this.jobs.create("artwork", slug, async control => withStoryLock(this.root, slug, "web artwork generation", async () => {
      const story = await loadStory(storyPaths(this.root, slug, 1).storyConfig);
      const selected = selectChapterRange((await loadImportedChapters(this.root, slug)).chapters, input.from, input.to);
      const shutdown = new ShutdownController();
      control.setPause(() => shutdown.request());
      let generated = 0;
      let estimate = 0;
      const warnings: string[] = [];
      const artworkReview: unknown[] = [];
      for (const [index, { chapter }] of selected.entries()) {
        if (shutdown.isRequested) return { status: "paused", remainingRange: { from: chapter, to: selected.at(-1)!.chapter }, generated, estimate, artworkReview, warnings: [...new Set(warnings)] };
        const result = await generateReviewedChapterArtwork({
          root: this.root, story, chapter, provider: resolveImageProvider(this.image, story), qa: () => this.llm.forStage(story.pipeline.qa),
          sceneId: input.scene, sceneIds: input.scenes, force: input.force && chapter !== resumeReviewChapter,
          dryRun: input.dryRun, allowUnprofiledEntityIds: input.allowUnprofiledEntityIds,
          stopped: () => shutdown.isRequested,
          onProgress: event => control.update({ ...event, chapterIndex: index + 1, chapterTotal: selected.length }),
          onReviewProgress: event => control.update({ ...event, chapterIndex: index + 1, chapterTotal: selected.length }),
        });
        generated += "generated" in result ? result.generated ?? 0 : 0;
        artworkReview.push(...result.artworkReview.map(outcome => ({ chapter, ...outcome })));
        warnings.push(...(result.warnings ?? []), ...this.artworkReviewWarnings(result.artworkReview).map(warning => `Chapter ${chapter} · ${warning}`));
        estimate += result.imagesToGenerate;
        if (!input.dryRun) await invalidateChapterStatusDerivedReads(this.root, slug);
        if (shutdown.isRequested) return { status: "paused", remainingRange: { from: chapter, to: selected.at(-1)!.chapter }, resumeReviewChapter: chapter, generated, estimate, artworkReview, warnings: [...new Set(warnings)] };
      }
      return { dryRun: input.dryRun, generated, imageCountEstimate: estimate, chapters: selected.length, provider: story.artwork.provider, model: story.artwork.model, artworkReview, warnings: [...new Set(warnings)] };
    }), raw);
  }

  getActiveStoryJob(slug: string) {
    slugSchema.parse(slug);
    return this.jobs.getActiveForStory(slug);
  }

  async retryJob(id: string) {
    return this.jobs.retry(id, job => this.restartJob(job));
  }

  private remainingRangeInput(job: Job) {
    if (job.status !== "paused" || job.result === undefined) return job.payload ?? {};
    const checkpoint = z.object({
      remainingRange: z.object({ from: z.number().int().positive(), to: z.number().int().positive() }),
    }).safeParse(job.result);
    if (!checkpoint.success) throw new ConfigurationError("The remaining chapter range could not be recovered. Select the remaining chapters explicitly.");
    return { ...(job.payload as object), ...checkpoint.data.remainingRange };
  }

  private restartJob(job: Job) {
    switch (job.type) {
      case "stageExecution": {
        const { batchArtworkContinuation, ...payload } = (job.payload ?? {}) as Record<string, unknown>;
        const checkpointResult = job.result as { artworkCheckpoint?: BatchArtworkCheckpoint; preparationCheckpoint?: BatchArtworkCheckpoint } | undefined;
        if (checkpointResult?.artworkCheckpoint) {
          throw new ConfigurationError("Open Review artwork references in Activity to continue this batch.");
        }
        const input = stageExecutionInputSchema.parse(payload);
        const { expectedPlanFingerprint: _previousFingerprint, processingRunId, ...retryInput } = input;
        const checkpoint = checkpointResult?.preparationCheckpoint ?? batchArtworkContinuation as BatchArtworkCheckpoint | undefined;
        if (checkpoint) return this.startStageExecution(job.story, retryInput, processingRunId, checkpoint) as Promise<Job>;
        const restart = (options: typeof retryInput) => processingRunId
          ? this.startStageExecution(job.story, options, processingRunId) as Promise<Job>
          : this.startStageExecution(job.story, options) as Job;
        if (job.status === "paused" && job.result && typeof job.result === "object") {
          const completed = new Set(
            (Array.isArray((job.result as { results?: unknown }).results) ? (job.result as { results: unknown[] }).results : [])
              .flatMap((item) => item && typeof item === "object" && typeof (item as { chapter?: unknown }).chapter === "number"
                && ["completed", "reused"].includes(String((item as { status?: unknown }).status))
                ? [(item as { chapter: number }).chapter] : []),
          );
          return restart({ ...retryInput, chapters: retryInput.chapters.filter((chapter) => !completed.has(chapter)), dryRun: false });
        }
        return restart({ ...retryInput, dryRun: false });
      }
      case "sourceNameScan": {
        const { approvalId, ...input } = (job.payload ?? {}) as { approvalId?: string };
        if (!approvalId) throw new ConfigurationError("Preview a new scan to approve its request cap.");
        return this.startSourceNameScan(job.story, input, approvalId);
      }
      case "scenes": return this.startScenes(job.story, this.remainingRangeInput(job));
      case "artwork": {
        const reviewCheckpoint = z.object({ resumeReviewChapter: z.number().int().positive().optional() }).safeParse(job.result);
        return this.startArtwork(job.story, this.remainingRangeInput(job),
          job.status === "paused" && reviewCheckpoint.success ? reviewCheckpoint.data.resumeReviewChapter : undefined);
      }
      case "batch": {
        const input = batchInputSchema.parse(job.payload ?? {});
        if (job.status === "paused" && job.result && typeof job.result === "object") {
          const checkpoint = batchStateSchema.safeParse(job.result);
          if (!checkpoint.success) throw new ConfigurationError("This batch's saved progress cannot be read safely. Select the remaining chapters explicitly.");
          const chapters = Object.entries(checkpoint.data.chapters).filter(([, value]) => !["complete", "skipped"].includes(value.status)).map(([chapter]) => Number(chapter)).sort((a, b) => a - b);
          if (!chapters.length) throw new ConfigurationError("This batch has no remaining chapters to resume.");
          return this.startBatch(job.story, { ...input, chapters });
        }
        return this.startBatch(job.story, input);
      }
      case "audio": return this.startAudio(job.story, this.remainingRangeInput(job));
      case "audiobook": {
        const { resumeFrom, ...input } = (job.payload ?? {}) as { resumeFrom?: number };
        const checkpoint = z.object({ resumeFrom: z.number().int().positive() }).safeParse(job.result);
        return this.startAudiobook(job.story, input, checkpoint.success ? checkpoint.data.resumeFrom : resumeFrom);
      }
      case "subtitles": return this.startSubtitles(job.story, this.remainingRangeInput(job));
      case "alignment": return this.startAlignment(job.story, job.payload ?? {});
      case "video": return this.startVideo(job.story, this.remainingRangeInput(job));
      case "videoExport": return this.startVideoExport(job.story, job.payload ?? {});
      case "production": {
        const { resumeManifestId, ...input } = (job.payload ?? {}) as { resumeManifestId?: string };
        const checkpoint = productionManifestSchema.safeParse(job.result);
        return this.startProduction(job.story, input, job.status === "paused" && checkpoint.success ? checkpoint.data.id : resumeManifestId);
      }
      default: throw new Error(`Retry is not supported for job type '${job.type}'`);
    }
  }

  async updateScenes(slug: string, chapter: number, scenes: unknown) { slugSchema.parse(slug); return withChapterLock(this.root, slug, chapter, "manual scene edit", async () => { const story = await loadStory(storyPaths(this.root, slug, chapter).storyConfig); const result = await updateStoredSceneManifest({ root: this.root, story, chapter, scenes }); await invalidateChapterStatusDerivedReads(this.root, slug); return result; }); }
  async updateScene(slug: string, chapter: number, sceneId: string, scene: unknown, expectedFingerprint: string) {
    slugSchema.parse(slug);
    return withChapterLock(this.root, slug, chapter, "manual single scene edit", async () => {
      const story = await loadStory(storyPaths(this.root, slug, chapter).storyConfig);
      const result = await updateStoredScene({ root: this.root, story, chapter, sceneId, scene, expectedFingerprint });
      await invalidateChapterStatusDerivedReads(this.root, slug);
      return result;
    });
  }
  async previewChapterSceneRegeneration(slug: string, chapter: number, sceneId: string, mode: unknown) {
    slugSchema.parse(slug);
    const story = await loadStory(storyPaths(this.root, slug, chapter).storyConfig);
    const provider = this.scenePlanner ?? this.runtime.router.forStage(story.pipeline.scenePlanner);
    return withUsageScope({ story: slug, chapter, stage: "scenePlanning" }, () => previewStoredSceneRegeneration({
      root: this.root, story, chapter, sceneId, mode, provider,
      loadReviewContext: scene => this.sceneImagePromptContext(slug, scene, { chapter }),
    }));
  }
  async applyChapterSceneRegeneration(slug: string, chapter: number, sceneId: string, proposal: unknown) {
    slugSchema.parse(slug);
    return withChapterLock(this.root, slug, chapter, "chapter scene regeneration apply", async () => {
      const story = await loadStory(storyPaths(this.root, slug, chapter).storyConfig);
      const result = await applyStoredSceneRegeneration({ root: this.root, story, chapter, sceneId, proposal,
        loadReviewContext: scene => this.sceneImagePromptContext(slug, scene, { chapter }),
      });
      await invalidateChapterStatusDerivedReads(this.root, slug);
      return result;
    });
  }

  private async sceneImagePromptContext(slug: string, scene: Scene, source: { chapter: number } | { summaryId: string }): Promise<SceneImagePromptContext> {
    const preview = await this.previewSceneVisuals(slug, { scene, ...source }, undefined, true);
    return {
      artworkBrief: preview.prompt,
      negativePrompt: preview.negativePrompt,
      sceneIssues: preview.continuityIssues,
      references: preview.references.loadedReferences,
    };
  }
  async updateSceneContinuity(slug: string, chapter: number, sceneId: string, raw: unknown) {
    slugSchema.parse(slug);
    const input = visualContinuityOverrideEntrySchema.omit({ revision: true, updatedAt: true }).parse({ ...(typeof raw === "object" && raw !== null ? raw : {}), sceneId });
    return withChapterLock(this.root, slug, chapter, "manual visual continuity override", async () => {
      const overlay = await upsertVisualContinuityOverride({ root: this.root, slug, chapter, entry: visualContinuityOverrideEntrySchema.parse({ ...input, revision: 1, updatedAt: new Date().toISOString() }) });
      await this.afterContinuityOverride(slug, chapter);
      return overlay;
    });
  }
  async deleteSceneContinuity(slug: string, chapter: number, sceneId: string) {
    slugSchema.parse(slug);
    return withChapterLock(this.root, slug, chapter, "manual visual continuity override reset", async () => {
      const overlay = await removeVisualContinuityOverride({ root: this.root, slug, chapter, sceneId });
      await this.afterContinuityOverride(slug, chapter);
      return overlay;
    });
  }
  private async afterContinuityOverride(slug: string, chapter: number) {
    const paths = storyPaths(this.root, slug, chapter);
    // Targeted invalidation: the overlay fingerprint feeds the scene-planning
    // input fingerprint, so mark this chapter's scene plan stale (not missing).
    const rawChapter = await readJsonIfExists<Chapter>(paths.chapterMeta);
    if (rawChapter) {
      const metadata = chapterSchema.parse(rawChapter);
      if (metadata.stages.scenePlanning.status === "complete") {
        metadata.stages.scenePlanning = { ...metadata.stages.scenePlanning, staleReason: "Manual visual continuity override changed" };
        metadata.updatedAt = new Date().toISOString();
        await atomicWriteJson(paths.chapterMeta, metadata);
      }
    }
    const rawManifest = await readJsonIfExists<SceneManifest>(paths.scenesManifest);
    const manifest = rawManifest ? sceneManifestSchema.safeParse(rawManifest) : undefined;
    if (manifest?.success) await persistChapterVisualContinuity({ root: this.root, slug, chapter, manifest: manifest.data, origin: "manual" });
  }
  async approveVideoArtwork(slug: string, raw: unknown) {
    slugSchema.parse(slug);
    const { scenes } = z.object({
      scenes: z.array(z.object({
        chapter: z.number().int().positive().safe(),
        id: z.string().regex(/^scene-\d{3}$/),
        versionId: z.string().regex(/^v\d+$/).optional(),
      }).strict()).min(1),
    }).strict().parse(raw);
    const chapters = [...new Set(scenes.map(scene => scene.chapter))];
    return withScopedStoryLock(this.root, slug, { chapters }, "video artwork approval", async () => {
      const story = await loadStory(storyPaths(this.root, slug, chapters[0]!).storyConfig);
      const approved: typeof scenes = [];
      const failures: string[] = [];
      for (const scene of scenes) {
        const options = { root: this.root, story, chapter: scene.chapter, sceneId: scene.id, review: "approved" as const };
        try {
          if (scene.versionId) await reviewStoredArtworkVersion({ ...options, versionId: scene.versionId });
          else await reviewStoredArtwork(options);
          approved.push(scene);
        } catch (error) {
          failures.push(`Chapter ${scene.chapter}, ${scene.id}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      return { approved, failures };
    });
  }

  async reviewArtwork(slug: string, chapter: number, sceneId: string, review: unknown) { slugSchema.parse(slug); return withChapterLock(this.root, slug, chapter, "artwork review", async () => { const story = await loadStory(storyPaths(this.root, slug, chapter).storyConfig); return reviewStoredArtwork({ root: this.root, story, chapter, sceneId, review }); }); }
  async reviewArtworkVersion(slug: string, chapter: number, sceneId: string, versionId: string, review?: unknown) {
    slugSchema.parse(slug);
    return withChapterLock(this.root, slug, chapter, "artwork version review", async () => {
      const story = await loadStory(storyPaths(this.root, slug, chapter).storyConfig);
      const parsedReview = review !== undefined ? artworkReviewSchema.parse(review) : "approved";
      return reviewStoredArtworkVersion({
        root: this.root,
        story,
        chapter,
        sceneId,
        versionId,
        review: parsedReview,
      });
    });
  }

  async reupscaleArtwork(slug: string, chapter: number, raw: unknown) {
    slugSchema.parse(slug);
    const input = z.object({ sceneId: z.string().regex(/^scene-\d{3}$/).optional(), versionNumber: z.number().int().positive().optional() }).strict().parse(raw ?? {});
    return withChapterLock(this.root, slug, chapter, "artwork re-upscale", async () => {
      const story = await loadStory(storyPaths(this.root, slug, chapter).storyConfig);
      return reupscaleStoredArtwork({ root: this.root, story, chapter, sceneId: input.sceneId, versionNumber: input.versionNumber });
    });
  }

  async planVisualRegeneration(slug: string, raw: unknown) {
    slugSchema.parse(slug); const input = visualRegenerationInputSchema.parse(raw);
    const available = await this.visualImpact(slug, input.entityId); const seen = new Set<string>();
    const entries = input.selection.flatMap(item => {
      const key = visualSceneKey(item); if (seen.has(key)) return []; seen.add(key);
      const found = available.find(row => row && visualSceneKey(row) === key);
      if (!found) throw new Error(`Selected scene ${item.sceneId} no longer uses this entity. Inspect affected scenes again.`);
      return [{ ...item, key, label: `${found.source} · ${found.sceneId}`, blockedReason: found.disabled ? "Scene is disabled." : found.protected && !input.includeProtected ? "Approved or manually edited artwork is protected." : undefined, protected: found.protected }];
    }).sort((a,b) => (a.chapter ?? Infinity) - (b.chapter ?? Infinity));
    const [story, profiles, bible] = await Promise.all([loadStory(storyPaths(this.root, slug, 1).storyConfig), loadVisualProfiles(this.root, slug), getStoryBible(this.root, slug)]);
    const sceneFingerprints: string[] = [];
    for (const entry of entries) {
      if (entry.chapter) { const manifest = sceneManifestSchema.parse(await readJsonIfExists(storyPaths(this.root, slug, entry.chapter).scenesManifest)); sceneFingerprints.push(fingerprint(manifest.scenes.find(scene => scene.id === entry.sceneId))); }
      else { const summary = await new SummaryService(this.root, this.llm).get(slug, entry.summaryId!); sceneFingerprints.push(fingerprint({ scene: summary.scenePlan?.scenes.find(scene => scene.id === entry.sceneId), direction: summary.artDirectionOverride })); }
    }
    const direction = await loadStoryArtDirection(this.root, slug);
    const imageCount = entries.filter(entry => !entry.blockedReason).length;
    return { entries, imageCount, estimatedCostUsd: calculateCost(pricingFor(story.artwork.provider, story.artwork.model, story.artwork), { imageCount }), costNote: "Output image estimate; reference input, provider retries and optional checks may add cost.", fingerprint: fingerprint({ input, entries, profiles, bible, artwork: story.artwork, sceneFingerprints, direction }), provider: story.artwork.provider, model: story.artwork.model };
  }
  async startVisualRegeneration(slug: string, raw: unknown) {
    slugSchema.parse(slug); const input = visualRegenerationInputSchema.extend({ planFingerprint: z.string().min(1) }).parse(raw);
    return this.jobs.createDurable(this.visualJobsDirectory(), slug, control => withStoryLock(this.root, slug, "selective visual regeneration", async () => {
      const plan = await this.planVisualRegeneration(slug, { entityId: input.entityId, selection: input.selection, includeProtected: input.includeProtected });
      if (plan.fingerprint !== input.planFingerprint) throw new Error("Visual inputs changed after preview. Inspect the regeneration plan again.");
      const story = await loadStory(storyPaths(this.root, slug, 1).storyConfig); let stopped = false; control.setPause(() => { stopped = true; });
      const outcomes: Array<{ key: string; status: "generated" | "failed"; error?: string }> = [];
      for (let index = 0; index < plan.entries.length; index++) {
        if (stopped) { await invalidateChapterStatusDerivedReads(this.root, slug); return { status: "paused", outcomes }; }
        const entry = plan.entries[index]!;
        control.update({ stage: "artwork", index: index + 1, total: plan.entries.length, label: entry.label, outcomes: [...outcomes] });
        if (entry.blockedReason) { outcomes.push({ key: entry.key, status: "failed", error: entry.blockedReason }); continue; }
        try {
          await withUsageScope<unknown>({ story: slug, chapter: entry.chapter, stage: "artwork" }, () => entry.chapter
            ? generateStoredArtwork({ root: this.root, story, chapter: entry.chapter, provider: resolveImageProvider(this.image, story), sceneId: entry.sceneId, force: true })
            : this.summaryVisuals().artwork(slug, entry.summaryId!, { scenes: [entry.sceneId], force: true }));
          outcomes.push({ key: entry.key, status: "generated" });
        } catch (error) { outcomes.push({ key: entry.key, status: "failed", error: error instanceof Error ? error.message : String(error) }); }
        control.update({ stage: "artwork", index: index + 1, total: plan.entries.length, label: entry.label, outcomes: [...outcomes] });
      }
      await invalidateChapterStatusDerivedReads(this.root, slug);
      return { status: outcomes.some(outcome => outcome.status === "failed") ? "completed_with_errors" : "completed", outcomes };
    }), { ...input, operation: "regeneration" }, "visualWorkflow");
  }

  private async imageScopeSources(slug: string, raw: unknown): Promise<Array<{ chapter?: number; summaryId?: string; label: string; scenes: Scene[]; manifest?: { scenes: Scene[] }; fingerprint: string }>> {
    const scope = imageScopeSchema.parse(raw);
    if (scope.summaryId) {
      const summary = await this.summaryMedia().get(slug, scope.summaryId);
      return [{ summaryId: summary.id, label: summary.title, scenes: summary.scenePlan?.scenes ?? [], manifest: summary.scenePlan, fingerprint: fingerprint({ scenes: summary.scenePlan, narration: summary.narration, audio: summary.audio, direction: summary.artDirectionOverride, continuity: await readJsonIfExists(join(summaryMediaPaths(this.root,slug,summary.id).directory,"visual-continuity-manual.json")) }) }];
    }
    const sources = [];
    for (const chapter of [...new Set(scope.chapters)].sort((a,b) => a-b)) {
      const paths = storyPaths(this.root, slug, chapter);
      const meta = await readJsonIfExists(paths.chapterMeta); if (!meta) throw new Error(`Chapter ${chapter} was not found`);
      const raw = await readJsonIfExists(paths.scenesManifest); const manifest = raw ? sceneManifestSchema.parse(raw) : undefined;
      sources.push({ chapter, label: `Chapter ${chapter}`, scenes: manifest?.scenes ?? [], manifest, fingerprint: fingerprint({ manifest, meta, continuity: await loadVisualContinuityOverlay(this.root,slug,chapter), previous: await resolvePreviousVisualContinuity(this.root,slug,chapter) }) });
    }
    return sources;
  }
  async imageStoryboard(slug: string, raw: unknown) {
    slugSchema.parse(slug);
    const { offset: requestedOffset, limit, ...scope } = imageStoryboardInputSchema.parse(raw);
    const sources = await this.imageScopeSources(slug, scope);
    const totalRows = sources.reduce((sum, source) => sum + source.scenes.length, 0);
    const offset = Math.min(requestedOffset, Math.max(0, Math.ceil(totalRows / limit) - 1) * limit);
    let rowIndex = 0;
    const rows = [];
    const lineage = new Map<string, { key: string; passage: string; value: unknown }>();
    let priorChapter: number | undefined;
    for (const source of sources) {
      if (rowIndex >= offset + limit) break;
      if (rowIndex + source.scenes.length <= offset) { rowIndex += source.scenes.length; continue; }
      if (priorChapter && source.chapter && source.chapter !== priorChapter + 1) lineage.clear();
      priorChapter = source.chapter;
      if (source.chapter && !lineage.size) {
        const previous = await resolvePreviousVisualContinuity(this.root, slug, source.chapter);
        for (const fact of Object.values(previous?.sourceFacts ?? {})) lineage.set(JSON.stringify([fact.subject, fact.field]), { key: `chapter:${fact.chapter}:${fact.sceneId}`, passage: fact.passage, value: { recordedFingerprint: fact.valueFingerprint } });
      }
      const continuity = source.summaryId ? (await this.summarySceneContinuity(slug, source.summaryId)).map(r => r.continuity).filter((r): r is NonNullable<typeof r> => !!r)
        : source.manifest && source.chapter ? (await resolveChapterVisualContinuity({ root: this.root, slug, chapter: source.chapter, manifest: source.manifest })).resolved.perScene : [];
      for (const [index, scene] of source.scenes.entries()) {
        if (rowIndex >= offset + limit) break;
        const target = { chapter: source.chapter, summaryId: source.summaryId, sceneId: scene.id };
        const state = continuity.find(r => r.sceneId === scene.id);
        if (scene.visualChanges?.transition === "flashback") lineage.clear();
        const facts = explainAppearance(scene, state).map(f => {
          const factKey = JSON.stringify([f.subject === scene.location ? ["Environment", state?.endState.activeLocationKey ?? scene.location] : f.subject,f.field]); const previous = lineage.get(factKey);
          const origin = previous && f.source.startsWith("Inherited") && ((previous.value && typeof previous.value === "object" && "recordedFingerprint" in previous.value ? previous.value.recordedFingerprint : fingerprint(previous.value)) === fingerprint(f.value)) && !f.passage ? previous : undefined;
          if (f.passage) lineage.set(factKey, { key: visualSceneKey(target), passage: f.passage, value: f.value });
          return { ...f, inheritedFrom: origin?.key, passage: f.passage ?? origin?.passage };
        });
        if (rowIndex++ < offset) continue;
        let resolved: Awaited<ReturnType<StudioOperations["previewSceneVisuals"]>> | undefined;
        let groundingError: string | undefined;
        try { resolved = await this.previewSceneVisuals(slug, { chapter: target.chapter, summaryId: target.summaryId, scene }, state ?? null); } catch (error) { groundingError = error instanceof Error ? error.message : String(error); }
        for (const entity of resolved?.resolvedEntities ?? []) {
          if (entity.wardrobe && !facts.some(f => f.subject === entity.name && f.field === "wardrobe")) facts.push({ subject: entity.name, field: "wardrobe", value: entity.wardrobe, source: "Profile default; current narrative takes precedence", inheritedFrom: undefined, passage: undefined });
        }
        const version = backingArtworkVersion(scene);
        let check: Awaited<ReturnType<StudioOperations["getArtworkVisualCheck"]>> | undefined;
        let imageError: string | undefined = groundingError;
        if (version || scene.artwork.imageFingerprint) try { check = await this.getArtworkVisualCheck(slug, { ...target, versionId: version?.id }, resolved); } catch (error) { imageError = error instanceof Error ? error.message : String(error); }
        const base = source.chapter ? `/api/stories/${slug}/chapters/${source.chapter}/scenes/${scene.id}` : `/api/stories/${slug}/summaries/${source.summaryId}/artwork/${scene.id}`;
        const imageUrl = version ? `${base}/versions/${version.id}${source.chapter ? ".png" : ""}?v=${version.imageFingerprint}` : scene.artwork.imageFingerprint ? `${base}${source.chapter ? ".png" : ""}?v=${scene.artwork.imageFingerprint}` : undefined;
        const flags = storyboardFlags(scene, source.scenes.slice(0,index).reverse().find(previous => !previous.disabled));
        for (const message of resolved?.continuityIssues ?? []) flags.push({ kind: "continuity", message });
        const review = resolved?.continuityReview;
        if (review?.sceneChanges.length) flags.push({ kind: "continuity", message: "Scene continuity changed. Open the generation preview to compare details." });
        if (review?.artworkChanges.length) flags.push({ kind: "continuity", message: "Artwork uses earlier continuity. Review the changes before reusing this frame." });
        const latestCandidate = scene.artwork.versions.at(-1);
        const candidate = latestCandidate && version && latestCandidate.id !== version.id ? { ...latestCandidate, imageUrl: `${base}/versions/${latestCandidate.id}${source.chapter ? ".png" : ""}?v=${latestCandidate.imageFingerprint}` } : undefined;
        const status = scene.disabled ? "disabled" : groundingError ? "needs_profile" : imageError ? "image_invalid" : !version && !scene.artwork.imageFingerprint ? "missing" : check?.stale || !check?.check ? "unchecked" : visualCheckOutcome(check.check);
        rows.push({ key: visualSceneKey(target), target, label: source.label, scene, imageUrl, versionId: version?.id, candidate, protected: artworkIsProtected(scene), continuity: state, facts, flags, references: resolved?.references ?? { decisions: [], mode: "blocked", available: 0, loadedReferenceIds: [], loadedReferences: [] }, check, imageError, status, needsAttention: !scene.disabled && (!["ready", "disabled"].includes(status) || flags.length > 0 || Boolean(candidate)) });
      }
    }
    return { rows, totalRows, offset, limit, hasMore: offset + rows.length < totalRows, missingPlans: sources.filter(s => !s.manifest).map(s => ({ chapter: s.chapter, summaryId: s.summaryId, label: s.label })), fingerprint: fingerprint(sources.map(s => s.fingerprint)) };
  }
  private async imageDraftContinuity(slug: string, source: Awaited<ReturnType<StudioOperations["imageScopeSources"]>>[number]) {
    if (source.chapter && source.manifest) {
      const { resolved } = await resolveChapterVisualContinuity({ root: this.root, slug, chapter: source.chapter, manifest: source.manifest });
      return new Map(resolved.perScene.map(state => [state.sceneId, state]));
    }
    return new Map<string, import("../../src/visual-canon/continuity-state.js").ResolvedSceneContinuity>();
  }

  private async staleImageDraftReferences(slug: string, source: Awaited<ReturnType<StudioOperations["imageScopeSources"]>>[number], continuity: Awaited<ReturnType<StudioOperations["imageDraftContinuity"]>>) {
    const stale = new Set<string>();
    if (!source.chapter) return stale;
    const prior = new Map<number, { scenes: Scene[]; states: typeof continuity }>();
    prior.set(source.chapter, { scenes: source.scenes, states: continuity });
    for (const [sceneId, state] of continuity) {
      const reference = state.referenceDecision;
      if (!reference?.used || !reference.sourceSceneId) continue;
      const chapter = reference.sourceChapter ?? source.chapter;
      let origin = prior.get(chapter);
      if (!origin) {
        const manifest = sceneManifestSchema.safeParse(await readJsonIfExists(storyPaths(this.root, slug, chapter).scenesManifest));
        if (!manifest.success) continue;
        const { resolved } = await resolveChapterVisualContinuity({ root: this.root, slug, chapter, manifest: manifest.data });
        origin = { scenes: manifest.data.scenes, states: new Map(resolved.perScene.map(entry => [entry.sceneId, entry])) };
        prior.set(chapter, origin);
      }
      const frame = origin.scenes.find(scene => scene.id === reference.sourceSceneId);
      const snapshot = frame?.artwork.versions.find(version => version.id === reference.versionId)?.provenance?.continuitySnapshot;
      const current = origin.states.get(reference.sourceSceneId);
      if (current && continuityDifferences(snapshot, continuitySnapshot(current)).length) stale.add(sceneId);
    }
    return stale;
  }

  async planImageAutomation(slug: string, raw: unknown) {
    slugSchema.parse(slug); const input = imageAutomationSchema.parse(raw);
    const [sources, profiles, bible, direction, story] = await Promise.all([this.imageScopeSources(slug, input.scope), loadVisualProfiles(this.root, slug), getStoryBible(this.root, slug), loadStoryArtDirection(this.root, slug), loadStory(storyPaths(this.root, slug, 1).storyConfig)]);
    const missingPlans = sources.filter(s => !s.manifest).map(s => s.label);
    const scenes = sources.flatMap(s => s.scenes.filter(scene => !scene.disabled));
    const protectedCount = scenes.filter(artworkIsProtected).length;
    let minimumImages = 0;
    const generationInputs: unknown[] = [];
    const blocked: Array<{ label: string; reason: string }> = [];
    const provider = resolveImageProvider(this.image, story);
    const profileDrafts = new Map<string, string>();
    for (const source of sources) {
      const continuity = await this.imageDraftContinuity(slug, source);
      const staleReferences = await this.staleImageDraftReferences(slug, source, continuity);
      const sceneIds: string[] = [];
      for (const scene of source.scenes.filter(scene => !scene.disabled)) {
        const issues = continuityPreflight(scene, continuity.get(scene.id), bible);
        if (staleReferences.has(scene.id)) issues.push("The selected continuity reference uses earlier scene details. Review the source frame or disable the previous-frame reference.");
        if (issues.length) {
          blocked.push({ label: `${source.label} · ${scene.id}`, reason: issues.join(" ") });
          continue;
        }
        if (artworkIsProtected(scene)) continue;
        try {
          if (input.draftMissingProfiles) {
            const frame = continuity.get(scene.id)?.endState;
            const worn = new Set(wornSceneItems(scene, bible, profiles, scene.overrides?.appearanceChapter ?? source.chapter, frame).map(({ entity }) => entity.id));
            for (const entity of resolveVisuallyRelevantCanonicalEntities(scene, bible, profiles, source.chapter, frame)) {
              if ((["character", "location"].includes(entity.type) || worn.has(entity.id)) && !profiles[entity.id] && entity.visualProfilePolicy?.mode !== "skip" && shouldUseVisualProfileForEntity(scene, entity)) profileDrafts.set(entity.id, entity.canonicalName);
            }
          }
        } catch (error) {
          blocked.push({ label: `${source.label} · ${scene.id}`, reason: error instanceof Error ? error.message : String(error) });
          continue;
        }
        sceneIds.push(scene.id);
      }
      if (!sceneIds.length) continue;
      try {
        const estimate = source.chapter ? await generateStoredArtwork({ root: this.root, story, chapter: source.chapter, sceneIds, provider, dryRun: true }) : await this.summaryVisuals().artwork(slug, source.summaryId!, { scenes: sceneIds, dryRun: true });
        if ("candidateFingerprints" in estimate) generationInputs.push(estimate.candidateFingerprints);
        if ("imagesToGenerate" in estimate) minimumImages += estimate.imagesToGenerate ?? 0;
        if ("preflight" in estimate && estimate.preflight && !estimate.preflight.ready) blocked.push({ label: source.label, reason: artworkPreflightBlockMessage(estimate.preflight) });
      } catch (error) { blocked.push({ label: source.label, reason: error instanceof Error ? error.message : String(error) }); }
    }
    if (!this.llm.forStage(story.pipeline.qa).supportsImageInputs) blocked.push({ label: "Image continuity review", reason: "Select an image-capable QA provider before running the automatic draft." });
    const estimatedRequests = profileDrafts.size * 2 + missingPlans.length * 2 + minimumImages + scenes.length * 2 + scenes.filter(s => !artworkIsProtected(s)).length * Math.min(input.maxRepairs, AUTOMATIC_ARTWORK_REPAIRS) * 3;
    return { input, blocked, missingPlans, profileDrafts: [...profileDrafts.values()], sceneCount: scenes.length, protectedCount, minimumImages, estimatedRequests, budgetUsd: input.budgetUsd, maxRequests: input.maxRequests, allowanceNote: "Reserved-cost budget, not a provider billing cap. Every actual provider attempt, including retries, consumes its configured allowance before it starts. Unknown scene counts and repairs make the final total variable. Review allowances against your provider pricing.", provider: story.artwork.provider, model: story.artwork.model, qaProvider: story.pipeline.qa.provider, qaModel: story.pipeline.qa.model, fingerprint: fingerprint({ input, blocked, generationInputs, sources: sources.map(s => s.fingerprint), profiles, bible, direction, artwork: story.artwork, providerVersion: provider.version, qa: story.pipeline.qa, planner: story.pipeline.scenePlanner }) };
  }
  private async imageAutomationCheckpoint(slug: string, updatedAt: string) {
    const report = z.object({
      config: imageAutomationSchema, updatedAt: z.string(), status: z.string(),
      requests: z.number().int().nonnegative(), reservedUsd: z.number().nonnegative(),
      outcomes: z.array(z.object({
        key: z.string(), status: z.string(), repairs: z.number(),
        entityId: z.string().optional(), referenceId: z.string().optional(),
        profileRevision: z.number().optional(), feedback: z.string().optional(), error: z.string().optional(),
      })),
    }).parse(await this.imageDraftReport(slug));
    if (report.updatedAt !== updatedAt || report.status === "running") throw new Error("The image run changed. Refresh the review queue.");
    if (report.status === "completed") throw new Error("This image run is already complete.");
    if (report.requests >= report.config.maxRequests || report.reservedUsd >= report.config.budgetUsd) throw new Error("This run has no remaining budget or requests.");
    return report;
  }

  async continueImageAutomation(slug: string, raw: unknown) {
    slugSchema.parse(slug);
    const { reportUpdatedAt } = z.object({ reportUpdatedAt: z.string().datetime() }).strict().parse(raw);
    const report = await this.imageAutomationCheckpoint(slug, reportUpdatedAt);
    const plan = await this.planImageAutomation(slug, report.config);
    return this.startImageAutomation(slug, { ...report.config, planFingerprint: plan.fingerprint }, { resumeUpdatedAt: reportUpdatedAt });
  }

  async startImageAutomation(slug: string, raw: unknown, handoff: { resumeUpdatedAt?: string; approvedReportUpdatedAt?: string } = {}) {
    slugSchema.parse(slug); const input = imageAutomationSchema.extend({ planFingerprint: z.string().min(1) }).parse(raw);
    return this.jobs.createDurable(this.visualJobsDirectory(), slug, control => withStoryLock(this.root, slug, "automatic image draft", async () => {
      const { planFingerprint, ...config } = input;
      const checkpoint = handoff.resumeUpdatedAt ? await this.imageAutomationCheckpoint(slug, handoff.resumeUpdatedAt) : undefined;
      const reportPath = join(storyPaths(this.root, slug, 1).story, "image-draft-latest.json");
      const priorReport = await readJsonIfExists<{ outcomes?: ImageDraftOutcome[]; updatedAt?: string }>(reportPath);
      if (handoff.approvedReportUpdatedAt && priorReport?.updatedAt !== handoff.approvedReportUpdatedAt) {
        throw new Error("The sheets were approved, but the image run changed before continuation. Refresh the review queue.");
      }
      const plan = await this.planImageAutomation(slug, config);
      if (plan.fingerprint !== planFingerprint) throw new Error("Image inputs changed after preview. Preview the draft again.");
      let stopped = false; control.setPause(() => { stopped = true; });
      const previousOutcomes = checkpoint?.outcomes ?? (handoff.approvedReportUpdatedAt ? priorReport?.outcomes : undefined) ?? [];
      const repairsByScene = new Map(previousOutcomes.filter(item => !item.entityId).map(item => [item.key, item.repairs]));
      const outcomes: ImageDraftOutcome[] = previousOutcomes.filter(item => item.entityId || item.status === "ready"
        || (handoff.approvedReportUpdatedAt && /^(chapter|summary):/.test(item.key) && !config.sceneKeys?.includes(item.key)));
      const completedScenes = new Set(outcomes.filter(item => item.status === "ready").map(item => item.key));
      const budget = new ImageRunBudget(config, async state => { await atomicWriteJson(reportPath, { version: 1, config, scope: config.scope, ...state, outcomes, status: "running", updatedAt: new Date().toISOString() }); control.update({ stage: "image-draft", ...state, outcomes: [...outcomes] }); });
      budget.requests = checkpoint?.requests ?? 0;
      budget.reservedUsd = checkpoint?.reservedUsd ?? 0;
      const story = await loadStory(storyPaths(this.root, slug, 1).storyConfig);
      const original = resolveImageProvider(this.image, story);
      const image: ImageProvider = { name: original.name, version: original.version, capabilities: original.capabilities, validateConfiguration: () => original.validateConfiguration(), generate: async request => { if (stopped) throw new ImageBudgetExceeded("Image run paused"); await budget.reserve("image"); return original.generate(request); } };
      const planner = this.scenePlanner ?? this.llm.forStage(story.pipeline.scenePlanner);
      const meterPlanning = (provider: LLMProvider): LLMProvider => ({
        name: provider.name,
        supportsImageInputs: provider.supportsImageInputs,
        validateConfiguration: () => provider.validateConfiguration(),
        generateText: async request => {
          if (stopped) throw new ImageBudgetExceeded("Image run paused");
          await budget.reserve("planning");
          return provider.generateText(request);
        },
        generateStructured: async request => {
          if (stopped) throw new ImageBudgetExceeded("Image run paused");
          await budget.reserve("planning");
          return provider.generateStructured(request);
        },
      });
      const meteredPlanner = meterPlanning(planner);
      const profileAttempts = new Set<string>();
      const bible = await getStoryBible(this.root, slug);
      const profiles = await loadVisualProfiles(this.root, slug);
      if (checkpoint || handoff.approvedReportUpdatedAt) {
        for (let index = outcomes.length - 1; index >= 0; index--) {
          const item = outcomes[index]!;
          if (item.entityId && profiles[item.entityId]?.references.some(ref => ref.id === item.referenceId && ref.approved)) outcomes.splice(index, 1);
        }
      }
      if (config.sceneKeys && !checkpoint && !handoff.approvedReportUpdatedAt) {
        outcomes.push(...(priorReport?.outcomes ?? []).filter(item => ["profile_review", "reference_rejected", "reference_failed", "reference_pending"].includes(item.status) && item.entityId
          && !profiles[item.entityId]?.references.some(ref => ref.id === item.referenceId && ref.approved)));
      }
      const meteredRouter = new LLMRouter(new Map([[planner.name, meteredPlanner]]));
      const summaryImages = new SummaryVisualService(this.root, this.summaryMedia(), image, this.video, this.alignConfig, this.aligner);
      let status = "completed";
      try {
        if (!this.llm.forStage(story.pipeline.qa).supportsImageInputs) throw new Error("Select an image-capable QA provider before generating an automatic image draft.");
        for (const source of await this.imageScopeSources(slug, config.scope)) {
          if (stopped) { status = "paused"; break; }
          if (!source.manifest) {
            if (!config.planMissingScenes) { outcomes.push({ key: source.label, status: "missing_plan", repairs: 0 }); continue; }
            try {
              if (source.chapter) await planStoredScenes({ root: this.root, story, chapter: source.chapter, alignmentConfig: this.alignConfig, alignmentEngine: this.aligner, provider: meteredPlanner });
              else {
                const media = new SummaryMediaService(this.root, meteredRouter, this.tts, this.censor, this.audio);
                await media.scenes(slug, source.summaryId!, {});
              }
            } catch (error) {
              if (error instanceof ImageBudgetExceeded || (error instanceof Error && /Image run reached|Image run paused/.test(error.message))) throw error;
              outcomes.push({ key: source.label, status: "planning_failed", repairs: 0, error: error instanceof Error ? error.message : String(error) });
              continue;
            }
          }
          const fresh = (await this.imageScopeSources(slug, source.chapter ? { chapters: [source.chapter] } : { summaryId: source.summaryId }))[0]!;
          const continuity = await this.imageDraftContinuity(slug, fresh);
          const staleReferences = await this.staleImageDraftReferences(slug, fresh, continuity);
          for (const scene of fresh.scenes.filter(s => !s.disabled && (!config.sceneKeys || config.sceneKeys.includes(visualSceneKey({ chapter: source.chapter, summaryId: source.summaryId, sceneId: s.id }))))) {
            if (stopped) { status = "paused"; break; }
            const target = { chapter: source.chapter, summaryId: source.summaryId, sceneId: scene.id };
            const key = visualSceneKey(target);
            if (completedScenes.has(key)) continue;
            const outcome = { key, status: "running", repairs: repairsByScene.get(key) ?? 0, error: undefined as string | undefined }; outcomes.push(outcome);
            try {
              const state = continuity.get(scene.id);
              const issues = continuityPreflight(scene, state, bible);
              if (staleReferences.has(scene.id)) issues.push("The selected continuity reference uses earlier scene details. Review the source frame or disable the previous-frame reference.");
              if (issues.length) throw new Error(issues.join(" "));
              const artworkBaseline = backingArtworkVersion(scene)?.provenance?.continuitySnapshot;
              if (artworkIsProtected(scene) && state && continuityDifferences(artworkBaseline, continuitySnapshot(state)).length) {
                throw new Error("Protected artwork uses earlier continuity. Compare details in the scene preview.");
              }
              if (!artworkIsProtected(scene)) {
                if (config.draftMissingProfiles) {
                  const worn = new Set(wornSceneItems(scene, bible, profiles, scene.overrides?.appearanceChapter ?? source.chapter, state?.endState).map(({ entity }) => entity.id));
                  for (const entity of resolveVisuallyRelevantCanonicalEntities(scene, bible, profiles, source.chapter, state?.endState)) {
                    if ((!["character", "location"].includes(entity.type) && !worn.has(entity.id)) || entity.visualProfilePolicy?.mode === "skip" || profileAttempts.has(entity.id) || !shouldUseVisualProfileForEntity(scene, entity)) continue;
                    const saved = profiles[entity.id];
                    let review = checkpoint && outcomes.find(item => item.entityId === entity.id && ["reference_failed", "reference_pending"].includes(item.status));
                    if (saved && (!review || saved.status === "approved" || saved.revision !== review.profileRevision)) continue;
                    profileAttempts.add(entity.id);
                    try {
                      if (!saved) {
                        const provider = meterPlanning(this.llm.forStage(story.pipeline.storyBible));
                        const proposal = await withUsageScope({ story: slug, stage: "visual-profile" }, () =>
                          proposeMissingVisualDetails(this.root, slug, bible, entity.id, provider, story.pipeline.storyBible));
                        if (!Object.keys(proposal.values).length) throw new Error("No draft details were available. Review the Story Bible evidence and profile fields.");
                        profiles[entity.id] = await applyVisualProfileProposal(this.root, slug, bible, proposal, Object.keys(proposal.values));
                        await invalidateStoryBibleDerivedReads(this.root, slug);
                        const prior = outcomes.findIndex(item => item.entityId === entity.id && item.status === "profile_failed");
                        if (prior >= 0) outcomes.splice(prior, 1);
                        review = {
                          key: entity.canonicalName, entityId: entity.id, status: "reference_pending", repairs: 0,
                          profileRevision: profiles[entity.id]!.revision, error: "Draft saved. First reference sheet pending.",
                        };
                        outcomes.push(review);
                      }
                      if (!review) continue;
                      try {
                        const result = await withUsageScope({ story: slug, stage: "visual-reference" }, () =>
                          generateStyleSheet(this.root, slug, entity.id, image, story, { feedback: review?.feedback, replacesReferenceId: review?.referenceId }));
                        profiles[entity.id] = result.profile;
                        review.referenceId = result.reference.id;
                        review.profileRevision = result.profile.revision;
                        review.status = "profile_review";
                        review.error = "First reference sheet ready. Review the draft and approve the sheet in Visual Canon.";
                        await invalidateStoryBibleDerivedReads(this.root, slug);
                      } catch (error) {
                        if (error instanceof ImageBudgetExceeded || (error instanceof Error && /Image run reached|Image run paused/.test(error.message))) throw error;
                        review.status = "reference_failed";
                        review.error = `Draft saved. First sheet generation failed: ${error instanceof Error ? error.message : String(error)}`;
                      }
                    } catch (error) {
                      if (error instanceof ImageBudgetExceeded || (error instanceof Error && /Image run reached|Image run paused/.test(error.message))) throw error;
                      outcomes.push({ key: entity.canonicalName, entityId: entity.id, status: "profile_failed", repairs: 0, error: error instanceof Error ? error.message : String(error) });
                    }
                  }
                }
                await this.generateImageDraftScene(slug, target, image, summaryImages);
              }
              const [latest] = await this.imageScopeSources(slug, source.chapter ? { chapters: [source.chapter] } : { summaryId: source.summaryId });
              const current = latest?.scenes.find(item => item.id === scene.id);
              const protectedArtwork = artworkIsProtected(scene);
              const version = current && (protectedArtwork ? backingArtworkVersion(current) : current.artwork.versions.at(-1));
              if (!version) throw new Error("The artwork version could not be found.");
              const result = await this.reviewAndRepairArtwork(slug, {
                target: { ...target, versionId: version.id }, passingScore: AUTOMATIC_ARTWORK_SCORE,
                maxRepairs: Math.min(config.maxRepairs, AUTOMATIC_ARTWORK_REPAIRS),
                automatic: true, canRepair: !protectedArtwork, approve: !protectedArtwork, image,
                beforeCheck: async () => {
                  if (stopped) throw new ImageBudgetExceeded("Image run paused");
                  await budget.reserve("check");
                  return true;
                },
              }, control, () => stopped);
              outcome.repairs = result.repairs;
              if (result.outcome === "paused") throw new ImageBudgetExceeded("Image run paused");
              const check = result.attempts.at(-1)?.check;
              outcome.status = result.outcome === "passed" ? "ready" : check && visualCheckOutcome(check) === "mismatch" ? "mismatch" : "uncertain";
              outcome.error = result.outcome === "passed" ? undefined : check?.summary;
            } catch (error) {
              if (error instanceof ImageBudgetExceeded || (error instanceof Error && /Image run reached|Image run paused/.test(error.message))) throw error;
              outcome.status = "needs_attention"; outcome.error = error instanceof Error ? error.message : String(error);
            }
            await atomicWriteJson(reportPath, { version: 1, config, scope: config.scope, outcomes, requests: budget.requests, reservedUsd: budget.reservedUsd, status: "running", updatedAt: new Date().toISOString() });
            control.update({ stage: "image-draft", label: outcome.key, outcomes: [...outcomes], requests: budget.requests, reservedUsd: budget.reservedUsd });
          }
        }
      } catch (error) {
        if (error instanceof ImageBudgetExceeded || (error instanceof Error && /Image run reached|Image run paused/.test(error.message))) { status = stopped ? "paused" : "budget_reached"; const pending = outcomes.find(outcome => outcome.status === "running"); if (pending?.status === "running") pending.status = "deferred"; }
        else { status = "needs_attention"; outcomes.push({ key: "planning", status: "failed", repairs: 0, error: error instanceof Error ? error.message : String(error) }); }
      }
      if (status === "completed" && outcomes.some(o => o.status !== "ready")) status = "completed_with_exceptions";
      const result = { version: 1, config, scope: config.scope, status, outcomes, requests: budget.requests, reservedUsd: budget.reservedUsd, updatedAt: new Date().toISOString() };
      await atomicWriteJson(reportPath, result); await invalidateChapterStatusDerivedReads(this.root, slug); return result;
    }), { ...input, operation: "image-draft" }, "visualWorkflow");
  }
  async rejectImageDraftReference(slug: string, raw: unknown) {
    slugSchema.parse(slug);
    const input = z.object({
      entityId: canonicalEntitySchema.shape.id, referenceId: z.string().min(1),
      reportUpdatedAt: z.string(), feedback: z.string().trim().max(2000).default(""),
      regenerate: z.boolean().default(true),
    }).strict().parse(raw);
    return this.rejectImageDraftReferences(slug, {
      selection: [{ entityId: input.entityId, referenceId: input.referenceId, feedback: input.feedback }],
      reportUpdatedAt: input.reportUpdatedAt, regenerate: input.regenerate,
    });
  }

  async rejectImageDraftReferences(slug: string, raw: unknown) {
    slugSchema.parse(slug);
    const input = z.object({
      selection: z.array(z.object({
        entityId: canonicalEntitySchema.shape.id, referenceId: z.string().min(1).optional(),
        feedback: z.string().trim().max(2000).default(""),
      }).strict()).min(1).max(500),
      reportUpdatedAt: z.string(), regenerate: z.boolean().default(true), retryFailedOnly: z.boolean().default(false),
    }).strict().parse(raw);
    if (new Set(input.selection.map(item => item.entityId)).size !== input.selection.length) throw new Error("Choose one reference sheet per profile.");
    return this.jobs.createDurable(this.visualJobsDirectory(), slug, control => withStoryLock(this.root, slug, "reject image draft reference", async () => {
      const report = z.object({
        version: z.literal(1), config: imageAutomationSchema, scope: imageScopeSchema,
        status: z.string(), updatedAt: z.string(), requests: z.number().int().nonnegative(),
        reservedUsd: z.number().nonnegative(),
        outcomes: z.array(z.object({
          key: z.string(), status: z.string(), repairs: z.number(),
          entityId: z.string().optional(), referenceId: z.string().optional(),
          profileRevision: z.number().optional(), feedback: z.string().optional(), error: z.string().optional(),
        })),
      }).parse(await this.imageDraftReport(slug));
      if (report.updatedAt !== input.reportUpdatedAt || report.status === "running") throw new Error("The image run changed. Refresh the review queue.");
      const profiles = await loadVisualProfiles(this.root, slug);
      const candidates = input.selection.map(selected => {
        const queued = report.outcomes.find(item => item.entityId === selected.entityId && item.referenceId === selected.referenceId && (input.retryFailedOnly ? ["reference_failed", "reference_pending"] : ["profile_review", "reference_rejected", "reference_failed", "reference_pending"]).includes(item.status));
        if (!queued) throw new Error("A selected sheet is no longer awaiting review.");
        const profile = profiles[selected.entityId];
        const reference = profile?.references.find(item => item.id === selected.referenceId);
        if (!profile || (selected.referenceId ? !reference || reference.approved : !["reference_failed", "reference_pending"].includes(queued.status)) || profile.status === "approved" || queued.profileRevision !== profile.revision) throw new Error("A draft changed. Refresh the queue or review it in Visual Canon.");
        return { selected, queued, profile, reference };
      });
      // Resolve configuration before rejecting anything so a setup error
      // leaves every candidate available for another attempt.
      const regeneration = input.regenerate ? await (async () => {
        const story = await loadStory(storyPaths(this.root, slug, 1).storyConfig);
        return { story, provider: resolveImageProvider(this.image, story) };
      })() : undefined;
      let stopped = false;
      control.setPause(() => { stopped = true; });
      const persist = async (status: string) => {
        report.status = status;
        report.updatedAt = new Date().toISOString();
        await atomicWriteJson(join(storyPaths(this.root, slug, 1).story, "image-draft-latest.json"), report);
        control.update({ stage: "visual-reference", requests: report.requests, reservedUsd: report.reservedUsd });
      };
      const rejectedAt = new Date().toISOString();
      // Publish the validated rejection batch with one atomic profile write.
      for (const { selected, queued, profile, reference } of candidates) {
        profiles[selected.entityId] = visualProfileSchema.parse({
          ...profile, revision: profile.revision + 1, updatedAt: rejectedAt,
          references: profile.references.map(item => item.id !== reference?.id ? item : {
            ...item, approved: false, provenance: { ...item.provenance, rejectedAt, rejectionFeedback: selected.feedback },
          }),
        });
        queued.status = input.regenerate ? "reference_pending" : "reference_rejected";
        queued.profileRevision = profiles[selected.entityId]!.revision;
        queued.feedback = selected.feedback;
        queued.error = "Reference rejected. Generate a replacement before approval.";
      }
      await saveVisualProfiles(this.root, slug, profiles);
      await invalidateStoryBibleDerivedReads(this.root, slug);
      await persist(input.regenerate ? "running" : "completed_with_exceptions");
      if (!regeneration) return { status: "reference_rejected" };
      const budget = new ImageRunBudget(report.config, async state => {
        report.requests = state.requests; report.reservedUsd = state.reservedUsd;
        await persist("running");
      });
      budget.requests = report.requests;
      budget.reservedUsd = report.reservedUsd;
      const { story, provider } = regeneration;
      const metered: ImageProvider = {
        name: provider.name, version: provider.version, capabilities: provider.capabilities,
        validateConfiguration: () => provider.validateConfiguration(),
        generate: async request => {
          if (stopped) throw new ImageBudgetExceeded("Image run paused");
          await budget.reserve("image");
          return provider.generate(request);
        },
      };
      let status = "completed_with_exceptions";
      for (const { selected, queued } of candidates) {
        if (stopped) { status = "paused"; break; }
        control.update({ stage: "visual-reference", label: queued.key });
        try {
          const replacement = await withUsageScope({ story: slug, stage: "visual-reference" }, () =>
            generateStyleSheet(this.root, slug, selected.entityId, metered, story, { feedback: selected.feedback, replacesReferenceId: selected.referenceId }));
          queued.referenceId = replacement.reference.id;
          queued.profileRevision = replacement.profile.revision;
          queued.status = "profile_review";
          queued.error = "Replacement sheet ready. Review before approval.";
          await invalidateStoryBibleDerivedReads(this.root, slug);
          await persist("running");
        } catch (error) {
          queued.status = error instanceof ImageBudgetExceeded ? "reference_pending" : "reference_failed";
          queued.error = `Reference generation needs another attempt: ${error instanceof Error ? error.message : String(error)}`;
          if (error instanceof ImageBudgetExceeded) {
            status = stopped ? "paused" : "budget_reached";
            break;
          }
          await persist("running");
        }
      }
      await persist(status);
      return { status, outcomes: report.outcomes };

    }), { ...input, operation: "reference-rejection" }, "visualWorkflow");
  }

  async approveImageDraftReference(slug: string, raw: unknown) {
    const input = z.object({ entityId: canonicalEntitySchema.shape.id, referenceId: z.string().min(1), reportUpdatedAt: z.string() }).strict().parse(raw);
    return this.approveImageDraftReferences(slug, { selection: [{ entityId: input.entityId, referenceId: input.referenceId }], reportUpdatedAt: input.reportUpdatedAt });
  }

  async approveImageDraftReferences(slug: string, raw: unknown) {
    slugSchema.parse(slug);
    const input = z.object({
      selection: z.array(z.object({ entityId: canonicalEntitySchema.shape.id, referenceId: z.string().min(1) }).strict()).min(1).max(500),
      reportUpdatedAt: z.string(),
    }).strict().parse(raw);
    if (new Set(input.selection.map(item => item.entityId)).size !== input.selection.length) throw new Error("Choose one reference sheet per profile.");
    const continuation = await withStoryLock(this.root, slug, "approve image draft reference", async () => {
      const rawReport = await this.imageDraftReport(slug);
      const report = z.object({
        config: imageAutomationSchema,
        updatedAt: z.string(),
        reservedUsd: z.number().nonnegative(),
        requests: z.number().int().nonnegative(),
        status: z.string(),
        outcomes: z.array(z.object({ key: z.string(), status: z.string(), entityId: z.string().optional(), referenceId: z.string().optional(), profileRevision: z.number().optional() })),
      }).parse(rawReport);
      if (report.updatedAt !== input.reportUpdatedAt || report.status === "running") throw new Error("The image run changed. Refresh the review queue.");
      const bible = await getStoryBible(this.root, slug);
      for (const selected of input.selection) {
        if (!report.outcomes.some(item => item.entityId === selected.entityId && item.referenceId === selected.referenceId && item.status === "profile_review")) throw new Error("A selected sheet is not awaiting approval in this run.");
        await synchronizeVisualProfileConflicts(this.root, slug, bible, selected.entityId);
      }
      const profiles = await loadVisualProfiles(this.root, slug);
      const approvedAt = new Date().toISOString();
      // Validate the entire selection before publishing any approvals.
      for (const selected of input.selection) {
        const profile = profiles[selected.entityId];
        if (!profile) throw new Error("A draft profile was removed.");
        if (profile.conflicts?.some(conflict => conflict.status === "needs_review")) throw new Error("Resolve profile conflicts in Visual Canon before approving.");
        const queued = report.outcomes.find(item => item.entityId === selected.entityId && item.referenceId === selected.referenceId);
        if (queued?.profileRevision !== profile.revision) throw new Error("A draft profile changed. Review and approve it in Visual Canon.");
        const reference = profile.references.find(item => item.id === selected.referenceId);
        if (!reference || reference.approved || reference.provenance?.rejectedAt) throw new Error("A reference changed. Refresh the review queue.");
        if (!await loadReferenceSheetImage(this.root, slug, selected.entityId, reference)) throw new Error("A reference image is missing, changed, empty, or too large. Review it in Visual Canon.");
        profiles[selected.entityId] = visualProfileSchema.parse({
          ...profile, status: "approved", approvedAt, updatedAt: approvedAt, revision: profile.revision + 1,
          references: profile.references.map(item => ({
            ...item,
            approved: item.id === reference.id ? true : item.approved,
            role: item.id === reference.id ? "primary_reference" : item.role === "primary_reference" ? "general_reference" : item.role,
          })),
        });
      }
      const config = report.config;
      const budgetUsd = Math.round((config.budgetUsd - report.reservedUsd) * 1e9) / 1e9;
      const maxRequests = config.maxRequests - report.requests;
      const exhausted = budgetUsd <= 0 || maxRequests <= 0;
      await saveVisualProfiles(this.root, slug, profiles);
      await invalidateStoryBibleDerivedReads(this.root, slug);
      const approvedIds = new Set(input.selection.map(item => item.entityId));
      const updatedAt = new Date(Math.max(Date.now(), (Date.parse(report.updatedAt) || 0) + 1)).toISOString();
      await atomicWriteJson(join(storyPaths(this.root, slug, 1).story, "image-draft-latest.json"), {
        ...rawReport, status: exhausted ? "budget_reached" : report.status, updatedAt,
        outcomes: (rawReport?.outcomes as ImageDraftOutcome[]).filter(item => !item.entityId || !approvedIds.has(item.entityId)),
      });
      const sceneKeys = report.outcomes.filter(item => ["needs_attention", "missing_plan", "deferred"].includes(item.status) && /^(chapter|summary):/.test(item.key)).map(item => item.key);
      return { config: { ...config, budgetUsd, maxRequests, sceneKeys }, exhausted, updatedAt };
    });
    if (continuation.exhausted || !continuation.config.sceneKeys.length) {
      const label = continuation.exhausted ? "Sheets approved. Preview a new budget to continue the waiting scenes." : "Sheets approved. No waiting scenes.";
      return this.jobs.createDurable(this.visualJobsDirectory(), slug, async control => {
        control.update({ stage: "visual-reference", label });
        return { status: continuation.exhausted ? "budget_reached" : "completed", approved: input.selection.length };
      }, { operation: "reference-approval" }, "visualWorkflow");
    }
    try {
      const plan = await this.planImageAutomation(slug, continuation.config);
      return await this.startImageAutomation(slug, { ...continuation.config, planFingerprint: plan.fingerprint }, { approvedReportUpdatedAt: continuation.updatedAt });
    } catch (error) {
      throw new Error(`Sheets were approved. The waiting scenes could not start: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }

  private async generateImageDraftScene(slug: string, target: { chapter?: number; summaryId?: string; sceneId: string }, image: ImageProvider, summaries: SummaryVisualService, repair?: import("../../src/artwork/repair.js").ArtworkRepair, allowUnprofiledEntityIds?: string[]) {
    const story = await loadStory(storyPaths(this.root, slug, 1).storyConfig);
    return withUsageScope<unknown>({ story: slug, chapter: target.chapter, stage: "artwork" }, () => target.chapter ? generateStoredArtwork({ root: this.root, story, chapter: target.chapter, sceneId: target.sceneId, provider: image, force: Boolean(repair), repair, allowUnprofiledEntityIds }) : summaries.artwork(slug, target.summaryId!, { scenes: [target.sceneId], force: Boolean(repair), repair, allowUnprofiledEntityIds }));
  }
  async startImageRepair(slug: string, raw: unknown) {
    slugSchema.parse(slug); const input = z.object({ target: artworkVisualCheckTargetSchema, repair: artworkRepairSchema, sourceFingerprint: z.string().min(1) }).strict().parse(raw);
    return this.jobs.createDurable(this.visualJobsDirectory(), slug, control => withStoryLock(this.root, slug, "targeted visual repair", async () => {
      const context = await this.artworkCheckInputs(slug, { ...input.target, versionId: input.repair.sourceVersionId });
      if (context.imageFingerprint !== input.sourceFingerprint) throw new Error("Repair source changed after preview. Refresh the storyboard.");
      control.update({ stage: "artwork-repair", label: input.target.sceneId });
      const image = resolveImageProvider(this.image, context.story);
      await this.generateImageDraftScene(slug, input.target, image, this.summaryVisuals(), input.repair);
      await invalidateChapterStatusDerivedReads(this.root, slug); return { status: "completed", sourceVersionId: input.repair.sourceVersionId };
    }), { ...input, operation: "image-repair" }, "visualWorkflow");
  }
  async startArtworkReviewAndRepair(slug: string, raw: unknown) {
    slugSchema.parse(slug);
    const input = z.object({
      target: artworkVisualCheckTargetSchema.safeExtend({ versionId: z.string().min(1).max(200) }),
      sourceFingerprint: z.string().min(1),
      passingScore: z.number().int().min(1).max(100).default(AUTOMATIC_ARTWORK_SCORE),
      maxRepairs: z.number().int().min(1).max(3).default(2),
    }).strict().parse(raw);

    return this.jobs.createDurable(this.visualJobsDirectory(), slug, control => withStoryLock(this.root, slug, "review and repair artwork", async () => {
      let stopped = false;
      control.setPause(() => { stopped = true; });
      return this.reviewAndRepairArtwork(slug, input, control, () => stopped);
    }), { ...input, operation: "image-review-repair" }, "visualWorkflow");
  }

  private async reviewAndRepairArtwork(slug: string, input: {
    target: { chapter?: number; summaryId?: string; sceneId: string; versionId: string };
    sourceFingerprint?: string; passingScore: number; maxRepairs: number; automatic?: boolean;
    allowUnprofiledEntityIds?: string[]; image?: ImageProvider; beforeCheck?: () => Promise<boolean>; canRepair?: boolean;
    approve?: boolean;
  }, control: Pick<import("./job-manager.js").JobControl, "update">, isStopped: () => boolean) {
    const { target } = input;
    const story = await loadStory(storyPaths(this.root, slug, 1).storyConfig);
    let attemptedRepair = false;
    try {
      return await runArtworkReview({
        ...input, sceneId: target.sceneId, versionId: target.versionId,
        scope: { story: slug, chapter: target.chapter },
        model: story.pipeline.qa, qa: () => this.llm.forStage(story.pipeline.qa),
        image: () => input.image ?? resolveImageProvider(this.image, story),
        load: versionId => this.artworkCheckInputs(slug, { ...target, versionId }),
        update: event => control.update(event), stopped: isStopped,
        approve: input.automatic && input.approve !== false ? async versionId => {
          if (target.chapter) {
            await reviewStoredArtworkVersion({ root: this.root, story, chapter: target.chapter, sceneId: target.sceneId, versionId });
            await invalidateChapterStatusDerivedReads(this.root, slug);
          } else {
            await this.summaryVisuals().reviewArtworkVersion(slug, target.summaryId!, target.sceneId, versionId);
          }
        } : undefined,
        repair: async (repair, provider) => {
          attemptedRepair = true;
          await this.generateImageDraftScene(slug, target, provider, this.summaryVisuals(provider), repair, input.allowUnprofiledEntityIds);
          const [source] = await this.imageScopeSources(slug, target.chapter ? { chapters: [target.chapter] } : { summaryId: target.summaryId });
          const latest = source?.scenes.find(scene => scene.id === target.sceneId)?.artwork.versions.at(-1);
          if (!latest || latest.id === repair.sourceVersionId) throw new Error("The repair finished without saving a new artwork version.");
          return latest;
        },
      });
    } finally {
      if (attemptedRepair) await invalidateChapterStatusDerivedReads(this.root, slug);
    }
  }

  private artworkReviewWarnings(outcomes: Array<{ sceneId: string; outcome: string; score?: number; error?: string }>) {
    return outcomes.filter(item => item.outcome !== "passed").map(item =>
      `${item.sceneId} · ${item.error ?? (item.outcome === "paused" ? "Artwork review paused." : `Artwork needs review${item.score === undefined ? "" : ` (${item.score}/100)`}.`)}`);
  }
  private motionAssets() {
    return new MotionAssetService(this.root, (slug, target) => this.artworkCheckInputs(slug, target), story => this.llm.forStage(story.pipeline.qa), this.motionTools, this.motionClipProvider);
  }
  async listSceneMotion(slug: string, raw: unknown) { slugSchema.parse(slug); return this.motionAssets().list(slug, visualSceneSelectionSchema.parse(raw)); }
  async importSceneMotion(slug: string, raw: unknown, data: Buffer) {
    slugSchema.parse(slug); const target = visualSceneSelectionSchema.parse(raw);
    return this.jobs.createDurable(this.visualJobsDirectory(), slug, control => withStoryLock(this.root, slug, "import scene motion", async () => {
      let stopped = false; control.setPause(() => { stopped = true; }); if (stopped) return { status: "paused" };
      control.update({ stage: "motion-import", label: target.sceneId });
      const asset = await this.motionAssets().importClip(slug, target, data); return { status: stopped ? "paused" : "completed", asset };
    }), { operation: "motion-import", target }, "visualWorkflow");
  }
  async createSceneParallax(slug: string, raw: unknown) {
    slugSchema.parse(slug); const input = z.object({ target: visualSceneSelectionSchema, background: z.string().min(1).max(21_000_000), foreground: z.string().min(1).max(21_000_000), durationSeconds: z.number().min(1).max(12).default(4) }).strict().parse(raw);
    return this.jobs.createDurable(this.visualJobsDirectory(), slug, control => withStoryLock(this.root, slug, "create scene parallax", async () => {
      let stopped = false; control.setPause(() => { stopped = true; }); if (stopped) return { status: "paused" };
      control.update({ stage: "motion-parallax", label: input.target.sceneId });
      const asset = await this.motionAssets().parallax(slug, input.target, Buffer.from(input.background, "base64"), Buffer.from(input.foreground, "base64"), input.durationSeconds); return { status: stopped ? "paused" : "completed", asset };
    }), { operation: "motion-parallax", target: input.target }, "visualWorkflow");
  }
  async planSceneMotion(slug: string, raw: unknown) {
    slugSchema.parse(slug); const input = z.object({ target: visualSceneSelectionSchema, generation: z.unknown() }).strict().parse(raw);
    return this.motionAssets().planGeneration(slug, input.target, input.generation);
  }
  async generateSceneMotion(slug: string, raw: unknown) {
    slugSchema.parse(slug); const input = z.object({ target: visualSceneSelectionSchema, generation: z.unknown(), planFingerprint: z.string().min(1) }).strict().parse(raw);
    return this.jobs.createDurable(this.visualJobsDirectory(), slug, control => withStoryLock(this.root, slug, "generate scene motion", async () => {
      let stopped = false; control.setPause(() => { stopped = true; });
      control.update({ stage: "motion-generation", label: input.target.sceneId });
      return this.motionAssets().generate(slug, input.target, input.generation, input.planFingerprint, () => stopped);
    }), { operation: "motion-generation", ...input }, "visualWorkflow");
  }
  async checkSceneMotion(slug: string, raw: unknown) {
    slugSchema.parse(slug); const input = z.object({ target: visualSceneSelectionSchema, id: z.string().min(1), force: z.boolean().default(false) }).strict().parse(raw);
    return this.jobs.createDurable(this.visualJobsDirectory(), slug, control => withStoryLock(this.root, slug, "check scene motion", async () => {
      let stopped = false; control.setPause(() => { stopped = true; });
      try { return await this.motionAssets().check(slug, input.target, input.id, () => stopped, value => control.update(value as Record<string, unknown>), input.force); }
      finally { await invalidateChapterStatusDerivedReads(this.root, slug); }
    }), { operation: "motion-check", ...input }, "visualWorkflow");
  }
  async selectSceneMotion(slug: string, raw: unknown) {
    slugSchema.parse(slug); const input = z.object({ target: visualSceneSelectionSchema, id: z.string().min(1).optional() }).strict().parse(raw);
    return withScopedStoryLock(this.root, slug, jobOperationScope("visualWorkflow", input), "select scene motion", async () => { const result = await this.motionAssets().select(slug, input.target, input.id); await invalidateChapterStatusDerivedReads(this.root, slug); return result; });
  }
  async sceneMotionFile(slug: string, raw: unknown, id: string) { slugSchema.parse(slug); return this.motionAssets().file(slug, visualSceneSelectionSchema.parse(raw), id); }

  async imageDraftReport(slug: string) {
    slugSchema.parse(slug);
    const report = await readJsonIfExists<Record<string, unknown>>(join(storyPaths(this.root, slug, 1).story, "image-draft-latest.json"));
    if (!report || report.status !== "running" || typeof report.updatedAt !== "string") return report ?? null;
    const updatedAt = report.updatedAt;
    const active = this.jobs.list().some(job => job.story === slug
      && ["queued", "running"].includes(job.status)
      && job.createdAt <= updatedAt
      && typeof job.payload === "object" && job.payload !== null
      && "operation" in job.payload && ["image-draft", "reference-rejection"].includes(String(job.payload.operation)));
    if (active) return report;
    // An interrupted run must leave its completed candidates available to review.
    return { ...report, status: "paused", outcomes: Array.isArray(report.outcomes) ? report.outcomes.map(outcome =>
      outcome && typeof outcome === "object" && outcome.status === "running"
        ? { ...outcome, status: "deferred" }
        : outcome) : report.outcomes };
  }

  async imageCorrectionImpact(slug: string, entityId: string) {
    const scenes = await this.visualImpact(slug, entityId);
    const profile = (await loadVisualProfiles(this.root, slug))[entityId];
    const references = (profile?.references ?? []).map(ref => ({ id: ref.id, approved: ref.approved, role: ref.role, generatedFromRevision: ref.provenance?.profileRevision, currentRevision: profile?.revision, needsReview: ref.source !== "uploaded" && ref.provenance?.profileRevision !== profile?.revision }));
    const videos = [...new Map(scenes.map(row => [row.chapter ? `chapter:${row.chapter}` : `summary:${row.summaryId}`, { chapter: row.chapter, summaryId: row.summaryId, label: row.source, action: "Re-render after approving replacement artwork" }])).values()];
    const motion = (await mapLimit(scenes, 8, async scene => { const assets = await loadMotionAssets(this.root, slug, { chapter: scene.chapter, summaryId: scene.summaryId, sceneId: scene.sceneId }); return assets.assets.map(asset => ({ sceneId: scene.sceneId, label: scene.source, id: asset.id, kind: asset.kind, selected: assets.selectedId === asset.id })); })).flat();
    return { references, videos, scenes, motion, steps: ["Review affected identity, outfit and location references; retain or replace deliberately.", "Preview regeneration for selected scenes; protected artwork receives candidates only when included.", "Review continuity checks and approve replacement artwork.", "Recheck affected motion clips or create new clips from replacement starting artwork; approve deliberately.", "Re-render affected chapter/summary videos, then rebuild dependent video exports."] };
  }
  private async artworkCheckInputs(slug: string, raw: unknown, resolvedPreview?: Awaited<ReturnType<StudioOperations["previewSceneVisuals"]>>) {
    const input = artworkVisualCheckTargetSchema.parse(raw);
    const summary = input.summaryId ? await new SummaryService(this.root, this.llm).get(slug, input.summaryId) : undefined;
    const rawManifest = input.chapter ? await readJsonIfExists(storyPaths(this.root, slug, input.chapter).scenesManifest) : undefined;
    const manifest = rawManifest ? sceneManifestSchema.parse(rawManifest) : summary?.scenePlan;
    const scene = manifest?.scenes.find(item => item.id === input.sceneId); if (!scene) throw new Error("Artwork scene was not found.");
    const version = input.versionId ? scene.artwork.versions.find(item => item.id === input.versionId) : backingArtworkVersion(scene);
    if (input.versionId && !version) throw new Error("Artwork version was not found.");
    const imagePath = input.chapter ? version ? sceneVersionImagePath(this.root, slug, input.chapter, input.sceneId, version.versionNumber) : sceneImagePath(this.root, slug, input.chapter, input.sceneId)
      : join(summaryMediaPaths(this.root, slug, input.summaryId!).directory, "artwork", `${input.sceneId}${version ? `-v${version.versionNumber}` : ""}.png`);
    const preview = resolvedPreview ?? await this.previewSceneVisuals(slug, { scene, chapter: input.chapter, summaryId: input.summaryId });
    const story = await loadStory(storyPaths(this.root, slug, 1).storyConfig);
    const productionPath = version ? input.chapter
      ? sceneVersionProductionImagePath(this.root, slug, input.chapter, input.sceneId, version.versionNumber)
      : join(summaryMediaPaths(this.root, slug, input.summaryId!).directory, "artwork", `${input.sceneId}-v${version.versionNumber}-production.png`)
      : undefined;
    return { input, story, ...await buildArtworkReviewInput({ root: this.root, story, scene, version, imagePath, productionPath, preview }) };
  }
  async getArtworkVisualCheck(slug: string, raw: unknown, resolvedPreview?: Awaited<ReturnType<StudioOperations["previewSceneVisuals"]>>) {
    slugSchema.parse(slug); const context = await this.artworkCheckInputs(slug, raw, resolvedPreview);
    const stored = await readCachedVisualCheck(context.checkPath);
    if (!stored) return { sourceFingerprint: context.imageFingerprint, check: null, stale: false, provider: context.story.pipeline.qa.provider, model: context.story.pipeline.qa.model };
    const check = visualCheckSchema.parse(stored);
    return { sourceFingerprint: context.imageFingerprint, check, stale: check.imageFingerprint !== context.imageFingerprint || check.targetFingerprint !== context.targetFingerprint, provider: context.story.pipeline.qa.provider, model: context.story.pipeline.qa.model };
  }
  async startArtworkVisualCheck(slug: string, raw: unknown) {
    slugSchema.parse(slug);
    const input = z.object({ target: artworkVisualCheckTargetSchema, force: z.boolean().default(false) }).strict().parse(raw);
    return this.jobs.createDurable(this.visualJobsDirectory(), slug, control => withStoryLock(this.root, slug, "advisory artwork check", async () => {
      let stopped = false; control.setPause(() => { stopped = true; });
      control.update({ stage: "visual-check", index: 1, total: 1, label: "Comparing artwork against scene and approved designs" });
      const context = await this.artworkCheckInputs(slug, input.target);
      assertArtworkReviewSource(context);
      const previous = await readCachedVisualCheck(context.checkPath);
      if (!input.force && previous?.imageFingerprint === context.imageFingerprint && previous.targetFingerprint === context.targetFingerprint) return { check: previous, reused: true };
      if (stopped) return { status: "paused" };
      const check = await withUsageScope({ story: slug, chapter: context.input.chapter, stage: "visual-check" }, () => analyzeArtworkVisuals({ provider: this.llm.forStage(context.story.pipeline.qa), model: context.story.pipeline.qa, expected: context.expected, images: context.images, imageFingerprint: context.imageFingerprint, targetFingerprint: context.targetFingerprint }));
      await atomicWriteJson(context.checkPath, check); return { status: stopped ? "paused" : "completed", check, reused: false };
    }), { ...input, operation: "visual-check" }, "visualWorkflow");
  }

  visualJobsDirectory() { return join(this.root, ".data", "visual-jobs"); }
  async planVisualReferences(slug: string, raw: unknown) {
    slugSchema.parse(slug); const story = await loadStory(storyPaths(this.root, slug, 1).storyConfig);
    return planReferenceBatch(this.root, story, resolveImageProvider(this.image, story), raw);
  }
  async startVisualReferences(slug: string, raw: unknown) {
    slugSchema.parse(slug);
    const input = referenceBatchInputSchema.extend({ planFingerprint: z.string().min(1) }).parse(raw);
    return this.jobs.createDurable(this.visualJobsDirectory(), slug, control => withStoryLock(this.root, slug, "batch visual references", async () => {
      const story = await loadStory(storyPaths(this.root, slug, 1).storyConfig); const provider = resolveImageProvider(this.image, story);
      const plan = await planReferenceBatch(this.root, story, provider, { selection: input.selection, force: input.force });
      if (plan.fingerprint !== input.planFingerprint) throw new Error("Visual designs changed after preview. Inspect the generation plan again.");
      let stopped = false; control.setPause(() => { stopped = true; });
      const result = await runReferenceBatch(this.root, story, provider, plan, control.update, () => stopped);
      await invalidateStoryBibleDerivedReads(this.root, slug); return result;
    }), { ...input, operation: "references" }, "visualWorkflow");
  }

  async visualWorkflow(slug: string) {
    slugSchema.parse(slug);
    const [bible, profiles] = await Promise.all([getStoryBible(this.root, slug), loadVisualProfiles(this.root, slug)]);
    return visualWorkflowCatalog(bible, profiles);
  }

  async previewSceneVisuals(slug: string, raw: unknown, continuityOverride?: import("../../src/visual-canon/continuity-state.js").ResolvedSceneContinuity | null, forPromptReview = false) {
    slugSchema.parse(slug);
    const previewSceneSchema = z.preprocess(value => {
      if (!value || typeof value !== "object" || Array.isArray(value) || !("artwork" in value)) return value;
      // The browser receives a reduced artwork record for display.
      return sceneSchema.shape.artwork.safeParse(value.artwork).success ? value : { ...value, artwork: undefined };
    }, sceneSchema);
    const input = z.object({ scene: previewSceneSchema, chapter: z.number().int().positive().optional(), summaryId: summaryIdSchema.optional() }).strict().parse(raw);
    const [bible, profiles, story, direction] = await Promise.all([getStoryBible(this.root, slug), loadVisualProfiles(this.root, slug), loadStory(storyPaths(this.root, slug, 1).storyConfig), loadStoryArtDirection(this.root, slug)]);
    const summary = input.summaryId ? await new SummaryService(this.root, this.llm).get(slug, input.summaryId) : undefined;
    const chapterManifest = input.chapter && !input.summaryId && continuityOverride === undefined
      ? await readJsonIfExists(storyPaths(this.root, slug, input.chapter).scenesManifest) : undefined;
    const stored = chapterManifest ? sceneManifestSchema.parse(chapterManifest).scenes : [];
    const storedScene = (summary?.scenePlan?.scenes ?? stored).find(candidate => candidate.id === input.scene.id);
    const draft = { ...input.scene, artwork: storedScene?.artwork ?? input.scene.artwork };
    const summaryDirection = summary ? resolveSummarySceneArtDirection(direction, summary.artDirectionOverride, draft) : undefined;
    const scene = summaryDirection?.source === "disabled" ? sceneSchema.parse({ ...draft, direction: { ...draft.direction, useStoryArtDirection: false } }) : draft;
    let continuity = continuityOverride ?? undefined;
    if (continuityOverride === undefined && input.summaryId) {
      continuity = (await this.summaryVisuals().sceneContinuityDetail(slug, input.summaryId, scene)).find(row => row.sceneId === scene.id)?.continuity;
    } else if (continuityOverride === undefined && input.chapter) {
      const scenes = [...stored.filter(candidate => candidate.id !== scene.id), scene].sort((a, b) => a.startSeconds - b.startSeconds);
      const { resolved } = await resolveChapterVisualContinuity({ root: this.root, slug, chapter: input.chapter, manifest: { scenes } });
      continuity = resolved.perScene.find(row => row.sceneId === scene.id);
    }
    const reveals = input.chapter || summary ? await loadIdentityReveals(this.root, slug) : [];
    const narration = input.chapter && reveals.length
      ? await readTextIfExists(storyPaths(this.root, slug, input.chapter).narration) ?? "" : "";
    const revealAlignment = input.chapter && reveals.some(link => link.revealChapter === input.chapter)
      ? await readRevealAlignment(this.root, slug, input.chapter, narration) : undefined;
    const verifyFrame = summary && reveals.length ? await summaryRevealFrame(this.root, slug, summary, reveals)
      : (frame: Scene) => input.chapter ? verifySceneReveal(frame, narration, reveals, input.chapter, revealAlignment) : [];
    const hidden = verifyFrame(scene);
    const scopedBible = scopeIdentityBible(bible, hidden);
    const roleAssignments = await loadRoleAssignments(this.root, slug);
    const roles = bindSceneRoles(scene, scopedBible.canonicalEntities, roleAssignments, input.chapter, summary?.id);
    if (hidden.length) continuity = undefined;
    else if (roles.castFingerprint) continuity = scopeRoleContinuity(continuity, roles.scene, scopedBible.canonicalEntities);
    const scopedProfiles = hidden.length
      ? Object.fromEntries(Object.entries(profiles).filter(([id, profile]) => !showsHiddenIdentity({ id, profile }, hidden))) : profiles;
    const formIssues: string[] = [];
    const resolved = resolveVisualCanonPrompt({
      scene: roles.scene, frameState: continuity?.endState,
      visualContinuity: continuity ? renderSceneContinuity(continuity) : undefined,
      chapter: summary ? Math.min(...summary.chapters) : input.chapter,
      bible: scopedBible, story, visualProfiles: scopedProfiles,
      artDirection: summaryDirection?.preset ?? resolveActiveArtDirection(direction, input.scene.overrides?.artDirectionPresetId),
      onCreatureFormIssue: forPromptReview ? issue => { formIssues.push(issue); } : undefined,
    });
    if (!roles.unresolved.length) verifyRoleArtworkPrompt(roles, scopedBible.canonicalEntities, resolved.prompt);
    verifyFrame({ ...scene, visualPrompt: resolved.prompt });
    const references = await loadApprovedVisualProfileReferences(this.root, story, resolved);
    const unavailable = new Set(references.unavailableReferenceIds);
    const decisions = resolved.resolvedEntities.flatMap(entity => rankVisualReferences(entity.references ?? [], resolved.referenceContextByEntity?.[entity.entityId] ?? resolved.referenceContext).map(row => {
      const missing = unavailable.has(row.reference.id);
      return { entityId: entity.entityId, referenceId: row.reference.id, reason: missing ? "Reference file is missing, changed, empty, or too large" : row.reason, eligible: row.eligible && !missing, selected: references.loadedReferenceIds.includes(row.reference.id) };
    }));
    const handoff = input.chapter && !input.summaryId ? await loadVisualContinuityHandoff(this.root, slug, input.chapter) : undefined;
    const version = backingArtworkVersion(scene);
    const snapshot = continuity && continuitySnapshot(continuity);
    const artworkBaseline = version?.provenance?.continuitySnapshot;
    const continuityReview = snapshot && !input.summaryId ? {
      sceneChanges: continuityDifferences(handoff?.sceneBaselines?.[scene.id]?.snapshot, snapshot),
      artworkChanges: continuityDifferences(artworkBaseline, snapshot),
      artworkBaselineMissing: Boolean(version || scene.artwork.imageFingerprint) && artworkBaseline === undefined,
    } : undefined;
    const sceneLooks = resolved.resolvedEntities.flatMap(entity => (profiles[entity.entityId]?.appearanceEras ?? [])
      .filter(isSceneAppearanceLook)
      .map(era => ({ entityId: entity.entityId, id: era.id, name: era.name, approved: era.status === "approved", aliases: era.sceneAliases ?? [] })));
    const frameConflicts = sceneFrameConflicts(roles.scene, scopedBible, scopedProfiles, scene.overrides?.appearanceChapter ?? (summary ? Math.min(...summary.chapters) : input.chapter), continuity?.endState);
    const { withheldIdentityDetails, identityNamesByEntity } = artworkReviewIdentities(scene, scopedBible, resolved, hidden);
    return { ...resolved, sceneLooks, continuityReview, withheldIdentityDetails, identityNamesByEntity, continuityIssues: [...continuityPreflight(roles.scene, continuity, scopedBible), ...frameConflicts.map(issue => issue.message), ...formIssues,
      ...roles.unresolved.map(label => `Verify who “${label}” refers to in Continuity Review → Shared titles before generating artwork.`)], references: { decisions, mode: references.mode, available: references.available, unavailableCount: unavailable.size, loadedReferenceIds: references.loadedReferenceIds, loadedReferences: references.images.map(image => ({ entityId: image.entityId, referenceId: image.referenceId })) } };
  }

  async visualImpact(slug: string, entityId: string) {
    slugSchema.parse(slug); canonicalEntitySchema.shape.id.parse(entityId);
    const [bible, profiles] = await Promise.all([getStoryBible(this.root, slug), loadVisualProfiles(this.root, slug)]);
    const result: Array<ReturnType<typeof visualSceneImpact> & { chapter?: number; summaryId?: string; source: string }> = [];
    const directory = join(storyPaths(this.root, slug, 1).story, "chapters");
    for (const name of await readdir(directory).catch((error: NodeJS.ErrnoException) => error.code === "ENOENT" ? [] : Promise.reject(error))) {
      if (!/^\d+$/.test(name) || Number(name) < 1) continue;
      const raw = await readJsonIfExists(join(directory, name, "scenes.json"));
      if (!raw) continue;
      const manifest = sceneManifestSchema.parse(raw);
      for (const scene of manifest.scenes) {
        const impact = visualSceneImpact(scene, bible, entityId, profiles, Number(name));
        if (impact) result.push({ ...impact, chapter: Number(name), source: `Chapter ${Number(name)}` });
      }
    }
    for (const summary of await this.listSummaries(slug)) for (const scene of summary.scenePlan?.scenes ?? []) {
      const impact = visualSceneImpact(scene, bible, entityId, profiles, Math.min(...summary.chapters));
      if (impact) result.push({ ...impact, summaryId: summary.id, source: summary.title });
    }
    return result;
  }

  async getVisualProfiles(slug: string) {
    slugSchema.parse(slug);
    return withStoryLock(this.root, slug, "prepare detected appearance eras", async () => {
      await syncAppearanceChanges(this.root, slug, await getStoryBible(this.root, slug));
      return Object.values(await loadVisualProfiles(this.root, slug));
    });
  }

  async getVisualProfile(slug: string, entityId: string) {
    slugSchema.parse(slug);
    canonicalEntitySchema.shape.id.parse(entityId);
    return withStoryLock(this.root, slug, "prepare detected appearance eras", async () => {
      await syncAppearanceChanges(this.root, slug, await getStoryBible(this.root, slug));
      return loadVisualProfileEntity(this.root, slug, entityId);
    });
  }

  async updateVisualProfile(slug: string, entityId: string, input: unknown) {
    slugSchema.parse(slug);
    canonicalEntitySchema.shape.id.parse(entityId);
    return withStoryLock(this.root, slug, "update visual profile", async () => {
      const bible = await getStoryBible(this.root, slug);
      const entity = bible.canonicalEntities.find((e) => e.id === entityId);
      if (!entity) {
        throw new Error(`Cannot update visual profile: entity ${entityId} does not exist in Story Bible`);
      }
      const rawProfile = (typeof input === "object" && input !== null && "profile" in input) ? (input as any).profile : input;
      const parsed = visualProfileSchema.parse({ ...rawProfile, entityId });
      const previous = await loadVisualProfileEntity(this.root, slug, entityId);
      for (const era of parsed.appearanceEras ?? []) {
        const prior = previous?.appearanceEras?.find(item => item.id === era.id);
        if (prior?.detectedChange?.needsReview && era.detectedChange && !era.detectedChange.needsReview) {
          // A human may retain the design even when its source has been removed.
          // Convert that choice to editorial canon rather than continually reflag it.
          delete era.detectedChange;
        }
      }
      for (const form of parsed.creatureForms ?? []) if (previous?.creatureForms?.find(item => item.id === form.id)?.detectedSource?.needsReview && form.detectedSource && !form.detectedSource.needsReview) delete form.detectedSource;
      const updated = await updateVisualProfile(this.root, slug, entityId, parsed);
      await invalidateStoryBibleDerivedReads(this.root, slug);
      // An approved profile supersedes an earlier opt-out. Keep the policy
      // explicit, but never let a stale skip hide newly approved visual canon.
      if (updated.status === "approved" && entity.visualProfilePolicy?.mode === "skip") {
        const base = await getStoryBible(this.root, slug, { includeCanonicalOverlay: false });
        await updateCanonicalEntity(this.root, slug, base, entityId, { visualProfilePolicy: { mode: "prompt" } });
      }
      return updated;
    });
  }

  async deleteVisualProfile(slug: string, entityId: string) {
    slugSchema.parse(slug);
    canonicalEntitySchema.shape.id.parse(entityId);
    return withStoryLock(this.root, slug, "delete visual profile", async () => {
      const result = await deleteVisualProfile(this.root, slug, entityId);
      await invalidateStoryBibleDerivedReads(this.root, slug);
      return result;
    });
  }

  async deleteVisualReferenceImage(slug: string, entityId: string, refId: string) {
    slugSchema.parse(slug);
    canonicalEntitySchema.shape.id.parse(entityId);
    return withStoryLock(this.root, slug, "delete visual reference image", async () => {
      return deleteVisualReferenceImage(this.root, slug, entityId, refId);
    });
  }

  async addVisualReferenceImage(slug: string, entityId: string, imageBuffer: Buffer, ext: string, viewType: string, notes?: string) {
    slugSchema.parse(slug);
    canonicalEntitySchema.shape.id.parse(entityId);
    return withStoryLock(this.root, slug, "add visual reference image", async () => {
      return addVisualReferenceImage(this.root, slug, entityId, {
        data: imageBuffer,
        ext,
        role: viewType as any,
        prompt: notes,
      });
    });
  }

  async extractChapterVisualObservations(slug: string, chapter: number, narration: string, bible: Awaited<ReturnType<typeof getStoryBible>>) {
    slugSchema.parse(slug);
    chapterParamSchema.parse(chapter);
    const story = await loadStory(storyPaths(this.root, slug, 1).storyConfig);
    const config = story.pipeline.storyBible;
    return withUsageScope({ story: slug, chapter, stage: "storyBible" }, () => extractChapterVisualObservations(this.llm.forStage(config), config, chapter, narration, bible));
  }

  async generateStyleSheet(slug: string, entityId: string, options?: { promptOverride?: string; role?: any; presetId?: string; appearanceEraId?: string; creatureFormId?: string }) {
    slugSchema.parse(slug);
    canonicalEntitySchema.shape.id.parse(entityId);
    return withStoryLock(this.root, slug, "generate style sheet", async () => {
      const story = await loadStory(storyPaths(this.root, slug, 1).storyConfig);
      const provider = resolveImageProvider(this.image, story);
      return withUsageScope({ story: slug, stage: "visual-reference" }, () => generateStyleSheet(this.root, slug, entityId, provider, story, options));
    });
  }

  async inspectVisualProfile(slug: string, entityId: string) {
    slugSchema.parse(slug);
    canonicalEntitySchema.shape.id.parse(entityId);
    return withStoryLock(this.root, slug, "inspect visual profile", async () => {
      const result = await synchronizeVisualProfileConflicts(this.root, slug, await getStoryBible(this.root, slug), entityId);
      await invalidateStoryBibleDerivedReads(this.root, slug);
      return result;
    });
  }

  async proposeCreatureForm(slug: string, entityId: string, input: unknown) {
    slugSchema.parse(slug);
    canonicalEntitySchema.shape.id.parse(entityId);
    const form = creatureFormSchema.parse(input);
    const story = await loadStory(storyPaths(this.root, slug, 1).storyConfig);
    return withUsageScope({ story: slug, stage: "visual-profile" }, async () =>
      proposeCreatureFormDetails(this.root, slug, await getStoryBible(this.root, slug), entityId, form,
        this.llm.forStage(story.pipeline.storyBible), story.pipeline.storyBible));
  }

  async proposeVisualProfile(slug: string, entityId: string, input: unknown) {
    slugSchema.parse(slug);
    canonicalEntitySchema.shape.id.parse(entityId);
    const parsed = z.object({ fields: z.array(z.string().min(1)).max(MAX_VISUAL_PROFILE_FIELD_COUNT).optional(), regenerate: z.boolean().optional(), evidenceRange: profileEvidenceRangeSchema.optional(), includeWardrobeLooks: z.boolean().optional() }).strict().parse(input ?? {});
    return withStoryLock(this.root, slug, "propose visual profile details", async () => {
      const story = await loadStory(storyPaths(this.root, slug, 1).storyConfig);
      return withUsageScope({ story: slug, stage: "visual-profile" }, async () => proposeMissingVisualDetails(this.root, slug, await getStoryBible(this.root, slug), entityId, this.llm.forStage(story.pipeline.storyBible), story.pipeline.storyBible, parsed));
    });
  }

  async applyVisualProfileProposal(slug: string, entityId: string, input: unknown) {
    slugSchema.parse(slug);
    canonicalEntitySchema.shape.id.parse(entityId);
    const parsed = z.object({ proposal: visualProfileProposalSchema.extend({ entityId: z.string(), visualType: visualProfileSchema.shape.visualType, eligibleFields: z.array(z.string()), protectedFields: z.array(z.string()), contextFingerprint: z.string(), provider: z.string(), model: z.string() }), selectedFields: z.array(z.string()).max(MAX_VISUAL_PROFILE_FIELD_COUNT), saveWardrobeLooks: z.boolean().optional() }).strict().parse(input);
    if (parsed.proposal.entityId !== entityId) throw new Error("Visual profile proposal belongs to a different entity");
    return withStoryLock(this.root, slug, "apply visual profile proposal", async () => {
      const result = await applyVisualProfileProposal(this.root, slug, await getStoryBible(this.root, slug), parsed.proposal, parsed.selectedFields, parsed.saveWardrobeLooks);
      await invalidateStoryBibleDerivedReads(this.root, slug);
      return result;
    });
  }

  async approveVisualReference(slug: string, entityId: string, refId: string, input: unknown) {
    slugSchema.parse(slug);
    canonicalEntitySchema.shape.id.parse(entityId);
    const parsed = z.object({ primary: z.boolean().optional(), creatureFormId: z.string().min(1).max(200).optional(), appearanceEraId: z.string().min(1).max(200).optional() }).strict().parse(input ?? {});
    return withStoryLock(this.root, slug, "approve visual reference", async () => {
      const result = await approveVisualReference(this.root, slug, entityId, refId, parsed.primary, parsed.creatureFormId, parsed.appearanceEraId);
      await invalidateStoryBibleDerivedReads(this.root, slug);
      return result;
    });
  }

  async resolveVisualProfileConflict(slug: string, entityId: string, conflictId: string, input: unknown) {
    slugSchema.parse(slug);
    canonicalEntitySchema.shape.id.parse(entityId);
    const parsed = z.object({ action: z.enum(["accept_canonical", "retain_manual_override"]) }).strict().parse(input);
    return withStoryLock(this.root, slug, "resolve visual profile conflict", async () => {
      const result = await resolveVisualProfileConflict(this.root, slug, await getStoryBible(this.root, slug), entityId, conflictId, parsed.action);
      await invalidateStoryBibleDerivedReads(this.root, slug);
      return result;
    });
  }

  async decideStoryBibleVisualEvidence(slug: string, entityId: string, input: unknown) {
    slugSchema.parse(slug);
    canonicalEntitySchema.shape.id.parse(entityId);
    const parsed = z.object({ field: visualEvidenceDecisionSchema.shape.field, evidenceId: visualEvidenceDecisionSchema.shape.evidenceId, action: z.enum(["select", "change", "dismiss", "clear", "restore"]) }).strict().parse(input);
    return withStoryLock(this.root, slug, "review Story Bible visual evidence", async () => {
      const decisions = await decideVisualEvidence(this.root, slug, entityId, parsed.field, parsed.evidenceId, parsed.action);
      invalidateCatalogCache(this.root, slug);
      await invalidateStoryBibleDerivedReads(this.root, slug);
      await recordActivity(this.root, slug, "bible.visual_evidence.reviewed", `Reviewed ${parsed.field} evidence`);
      return { decisions };
    });
  }

  async getArtDirection(slug: string) {
    slugSchema.parse(slug);
    return loadStoryArtDirection(this.root, slug);
  }

  async updateArtDirection(slug: string, input: unknown) {
    slugSchema.parse(slug);
    return withStoryLock(this.root, slug, "update art direction", async () => {
      const rawArtDirection = (typeof input === "object" && input !== null && "artDirection" in input) ? (input as any).artDirection : input;
      const parsed = storyArtDirectionSchema.parse(rawArtDirection);
      const current = await loadStoryArtDirection(this.root, slug);
      for (const preset of parsed.presets) {
        const previous = current.presets.find(item => item.id === preset.id);
        if (preset.styleReference && JSON.stringify(preset.styleReference) !== JSON.stringify(previous?.styleReference)) {
          await this.validateArtDirectionReference(slug, preset.styleReference);
        }
      }
      await saveStoryArtDirection(this.root, slug, parsed);
      return parsed;
    });
  }

  private async validateArtDirectionReference(slug: string, reference: import("../../src/domain/art-direction.js").StyleReference | null | undefined) {
    if (reference && !await loadApprovedStyleReference(this.root, slug, reference)) {
      throw new ConfigurationError("Choose an approved artwork version with an intact image that fits the reference size limit.");
    }
  }

  async createArtDirectionPreset(slug: string, input: unknown) {
    slugSchema.parse(slug);
    return withStoryLock(this.root, slug, "create art direction preset", async () => {
      const parsed = createArtDirectionPresetSchema.parse(input);
      await this.validateArtDirectionReference(slug, parsed.styleReference);
      const preset = await createPreset(this.root, slug, parsed);
      return { preset, artDirection: await loadStoryArtDirection(this.root, slug) };
    });
  }

  async updateArtDirectionPreset(slug: string, presetId: string, input: unknown) {
    slugSchema.parse(slug);
    return withStoryLock(this.root, slug, "update art direction preset", async () => {
      const parsed = artDirectionPresetEditSchema.parse(input);
      await this.validateArtDirectionReference(slug, parsed.styleReference);
      await updatePreset(this.root, slug, presetId, parsed);
      return loadStoryArtDirection(this.root, slug);
    });
  }

  async deleteArtDirectionPreset(slug: string, presetId: string) {
    slugSchema.parse(slug);
    return withStoryLock(this.root, slug, "delete art direction preset", async () => {
      await deletePreset(this.root, slug, presetId);
      return loadStoryArtDirection(this.root, slug);
    });
  }

  async duplicateArtDirectionPreset(slug: string, presetId: string, newName?: string) {
    slugSchema.parse(slug);
    return withStoryLock(this.root, slug, "duplicate art direction preset", async () => {
      const preset = await duplicatePreset(this.root, slug, presetId, newName);
      return { preset, artDirection: await loadStoryArtDirection(this.root, slug) };
    });
  }

  async setDefaultArtDirectionPreset(slug: string, presetId: string) {
    slugSchema.parse(slug);
    return withStoryLock(this.root, slug, "set default art direction preset", async () => {
      await setDefaultPreset(this.root, slug, presetId);
      return loadStoryArtDirection(this.root, slug);
    });
  }

  async getPreview(slug: string, id: string) {
    slugSchema.parse(slug); if (!/^[A-Za-z0-9T_-]+$/.test(id)) throw new Error("Invalid preview id"); const paths = previewPaths(this.root, slug, id);
    const manifest = await readJsonIfExists(paths.manifest); if (!manifest) throw new Error(`Preview '${id}' was not found`);
    return { manifest, translationA: await readFileSafe(paths.translationA), translationB: await readFileSafe(paths.translationB), narrationA: await readFileSafe(paths.narrationA), narrationB: await readFileSafe(paths.narrationB), qaA: await readJsonIfExists(paths.qaA), qaB: await readJsonIfExists(paths.qaB), audioA: await exists(paths.audioA), audioB: await exists(paths.audioB) };
  }

  async selectPreview(slug: string, previewId: string, choice: "a" | "b") {
    slugSchema.parse(slug); return withStoryLock(this.root, slug, "web preview selection", async () => {
      const story = await loadStory(storyPaths(this.root, slug, 1).storyConfig); return applyPreviewProfile(this.root, story, previewId, choice);
    });
  }

  async refreshRemote(slug: string, importNew: boolean) {
    slugSchema.parse(slug); return withStoryLock(this.root, slug, "web remote refresh", async () => {
      const paths = storyPaths(this.root, slug, 1); const raw = await readJsonIfExists<SourceManifest>(paths.sourceManifest); if (!raw) throw new Error(`Story '${slug}' has no source manifest`);
      const manifest = sourceManifestSchema.parse(raw); if (!("url" in manifest.origin) || !manifest.remote) throw new Error(`Story '${slug}' does not use a remote source`);
      const { provider } = await this.registry.resolve(manifest.origin.url, manifest.type); const directory = await this.registry.inspect(provider, manifest.origin.url, { refresh: true });
      const activeProvider = this.registry.novelProviderIdForUrl(manifest.origin.url);
      const providerDirectory = activeProvider
        ? manifest.remote.directory.filter((item) => (item.metadata.provider ?? this.registry.novelProviderIdForUrl(String(item.metadata.sourceUrl ?? "")) ?? activeProvider) === activeProvider)
        : manifest.remote.directory;
      const providerManifest = { ...manifest, remote: { ...manifest.remote, chapterCountAtInspection: providerDirectory.length, directory: providerDirectory } };
      const comparison = compareRemoteDirectory(providerManifest, directory);
      let imported: number[] = [];
      if (importNew && comparison.added.length) {
        if (comparison.removed.length || comparison.reordered.length) throw new SourceConflictError("Cannot import automatically because existing chapters were removed or reordered");
        const inspection = await this.registry.inspect(provider, manifest.origin.url, { chapters: comparison.added.map((item) => item.chapter) }); const result = await importSource(this.root, slug, inspection); imported = result.added;
        await invalidateStoryBibleDerivedReads(this.root, slug);
      }
      return { ...comparison, previousImportedCount: manifest.chapters.length, imported };
    });
  }

  async close() {
    clearInterval(this.inspectionTimer);
    await Promise.all([this.cancelSourceVerification(), this.tomatoSession?.cancel()]);
    this.tomatoSession = undefined;
    try {
      await this.jobs.flushDurable();
    } catch (error) {
      logger.error({ event: "operations.close.flush_failed", error: error instanceof Error ? error.message : String(error) }, "Failed to flush durable jobs during close");
    }
    await Promise.all([...this.inspections.keys()].map((id) => this.discardInspection(id)));
  }
  private expireInspections() { const cutoff = Date.now() - 30 * 60_000; for (const [id, record] of this.inspections) if (record.createdAt < cutoff) void this.discardInspection(id).catch((error) => logger.warn({ event: "web.inspection.cleanup_failed", inspectionId: id, error: error instanceof Error ? error.message : String(error) })); }
  private async discardInspection(id: string) {
    const record = this.inspections.get(id); if (!record) return;
    this.inspections.delete(id); this.inspectionBytes = Math.max(0, this.inspectionBytes - record.bytes);
    if (record.temporaryDirectory) await rm(record.temporaryDirectory, { recursive: true, force: true });
  }
}

function supportsBulk(provider: StorySourceProvider) { const capabilities = (provider as unknown as { capabilities?: { acquisition?: string[] } }).capabilities; return capabilities?.acquisition?.includes("bulk-download") === true; }
function sameLanguage(left: string, right: string) { return left.trim().toLowerCase().replaceAll("_", "-") === right.trim().toLowerCase().replaceAll("_", "-"); }
function defaultLocale(language: string) { const value = language.trim(); if (/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(value)) return value; return ({ english: "en-US", chinese: "zh-CN", spanish: "es-ES", french: "fr-FR", german: "de-DE", japanese: "ja-JP", korean: "ko-KR", portuguese: "pt-BR", italian: "it-IT", russian: "ru-RU" } as Record<string, string>)[value.toLocaleLowerCase()] ?? "en-US"; }

function batchStopAfter(force?: z.infer<typeof batchInputSchema>["force"]): StageName | undefined {
  if (!force || force === "all") return undefined;
  return force === "story-bible" ? "storyBible" : force === "audio" ? "audioMastering" : force;
}

async function sourceUpdatePreview(sourceRoot: string, previous: SourceManifest, inspection: SourceInspection) {
  const before = new Map<number, string>();
  for (const item of previous.chapters) {
    const text = await readFile(resolve(sourceRoot, item.file), "utf8");
    before.set(item.chapter, item.contentFingerprint ?? importedChapterContentFingerprint(text));
  }
  const incoming = inspection.chapters.map((item) => {
    const text = item.text.endsWith("\n") ? item.text : `${item.text}\n`;
    return { chapter: item.ref.chapter, fingerprint: importedChapterContentFingerprint(text) };
  });
  const added = incoming.filter((item) => !before.has(item.chapter)).map((item) => item.chapter);
  const replaced = incoming.filter((item) => before.has(item.chapter) && before.get(item.chapter) !== item.fingerprint).map((item) => item.chapter);
  const unchanged = incoming.filter((item) => before.get(item.chapter) === item.fingerprint).map((item) => item.chapter);
  const incomingNumbers = new Set(incoming.map((item) => item.chapter));
  const preserved = previous.chapters.map((item) => item.chapter).filter((chapter) => !incomingNumbers.has(chapter));
  const after = [...new Set([...before.keys(), ...incomingNumbers])].sort((a, b) => a - b);
  const gaps = findChapterGaps(after, 200);
  return {
    existingCount: previous.chapters.length, afterCount: after.length, added, replaced, unchanged,
    preservedCount: preserved.length, missingCount: gaps.total, missingChapters: gaps.missing, missingSummary: gaps.summary,
    minimumChapter: after[0], maximumChapter: after.at(-1),
  };
}

async function readFileSafe(path: string) { try { return await readFile(path, "utf8"); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; } }
function validationStatusFromMessage(message: string) { for (const status of ["TRUNCATED", "LOCKED", "CHALLENGE_REQUIRED", "BLOCKED", "INVALID"] as const) if (message.includes(status)) return status; return "INVALID"; }
function numberFromMessage(message: string) { const match = /Chapter\s+(\d+)/i.exec(message); return match ? Number(match[1]) : undefined; }
