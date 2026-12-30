import { referenceSheetSettingsSchema } from "../../src/artwork/reference-sheet-settings.js";
import { stageModelConfigSchema } from "../../src/domain/provider.js";
import { pronunciationDictionarySchema } from "../../src/domain/pronunciation-dictionary.js";
import { readCurrentOriginal } from "../../src/source/current-original.js";
import { summarySchema } from "../../src/summaries/types.js";
import { summaryMediaPaths } from "../../src/summaries/media.js";
import { listSummaryMusicExports, summaryMusicExportPath } from "../../src/music/summary-export.js";
import { readFile, readdir, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { z } from "zod";
import { Chapter, chapterSchema } from "../../src/domain/chapter.js";
import { isQaIssueActive, QaResult, qaResultSchema, qaStateSchema } from "../../src/domain/qa.js";
import { migrateQaState, openFindings, qaFindingStats } from "../../src/qa/findings.js";
import { QaPrerequisiteError } from "../../src/qa/errors.js";
import { identityRevealPath } from "../../src/story-bible/identity-reveals.js";
import { deriveChapterQaFreshness, loadQaDeterministicDependencies } from "../../src/qa/freshness.js";
import { Story, qaPolicySchema, storySchema } from "../../src/domain/story.js";
import { StoryBible, CanonicalEntity, canonicalEntitySchema, emptyStoryBible, hasActivePronunciation, storyBibleSchema } from "../../src/domain/story-bible.js";
import { SourceManifest, sourceManifestSchema } from "../../src/source/types.js";
import { atomicWriteJson } from "../../src/storage/atomic-write.js";
import { exportPaths, sceneImagePath, sceneVersionImagePath, storyPaths, videoExportPaths } from "../../src/storage/paths.js";
import { exists, readJsonIfExists, readTextIfExists } from "../../src/storage/story-files.js";
import { withStoryLock } from "../../src/storage/story-lock.js";
import { loadStory } from "../../src/config/load-config.js";
import { loadVisualProfiles, getVisualProfile as loadSingleVisualProfile } from "../../src/visual-canon/profiles.js";
import { loadStoryArtDirection } from "../../src/visual-canon/art-direction.js";
import { rebuildStoryBibleBeforeChapter, computeStaleExtractionChapters } from "../../src/story-bible/rebuild.js";
import { resolveEntityVisualEvidence } from "../../src/story-bible/visual-evidence.js";
import { exportManifestSchema } from "../../src/audio/audiobook.js";
import { loadVideoCastContext } from "../../src/video/cast-artwork.js";
import { videoExportManifestSchema } from "../../src/video/video-export.js";
import { chapterMusicExportManifestSchema, chapterMusicExportPath } from "../../src/music/chapter-export.js";
import { SceneManifest, artworkSettingsSchema, sceneManifestSchema, sceneSettingsSchema } from "../../src/scenes/types.js";
import { sceneContentFingerprint, sceneEditFingerprint } from "../../src/scenes/manifest.js";
import { getArtworkOutputReadRevision } from "../../src/artwork/output-index-revision.js";
import { continuityCanonicalEntities, resolveChapterVisualContinuity, ResolvedSceneContinuity } from "../../src/visual-canon/continuity.js";
import { resolveSceneVisualEntity } from "../../src/scenes/identity.js";
import { loadLatestProduction } from "../../src/production/manifest.js";
import { ProductionManifest } from "../../src/production/types.js";
import { applyManualBibleOverlay } from "../../src/studio/workflow.js";
import { invalidateStoryForConfigChange, loadGlobalSettings, readActivity } from "../../src/studio/projects.js";
import { loadEnvironment } from "../../src/config/env.js";
import { resolveModelRouting, resolveAllModelRoutings } from "../../src/config/model-routing.js";
import { defaultImageModel, IMAGE_PROVIDER_CATALOG, imageModelCompatible, imageNativeTiers } from "../../src/artwork/providers.js";
import { estimateNativeDimensions, planResolution, qualityTierIndex, resolveTargetDimensions } from "../../src/artwork/resolution.js";
import { videoResolutionSchema } from "../../src/video/config.js";
import { fingerprint } from "../../src/utils/hash.js";
import { fileFingerprint } from "../../src/utils/file-fingerprint.js";
import { logger } from "../../src/utils/logger.js";
import { alignmentArtifactSchema } from "../../src/alignment/types.js";
import { subtitleDocumentSchema } from "../../src/subtitles/types.js";
import { normalizeSpeechForProvider } from "../../src/tts/speech-normalization.js";
import { continuityInputFingerprint, continuityReviewSchema } from "../../src/story-bible/continuity.js";
import { applyCanonicalOverlay, CanonicalOverlay, canonicalOverlaySchema, findDuplicateSuggestions, loadStoryBibleWithCanonicalOverlay } from "../../src/story-bible/canonical.js";
import { ttsProviderNameSchema } from "../../src/domain/provider.js";
import { analyzeStoryBible } from "../../src/story-bible/granularity.js";
import { areTypesIncompatible } from "../../src/story-bible/duplicate-detection.js";
import { loadPronunciationSuggestions } from "../../src/story-bible/pronunciation.js";
import { entityReadiness, readinessNeedsAttention, type EntityReadinessRow } from "../../src/story-bible/readiness.js";
import { findNamingCollisions } from "../../src/story-bible/naming-collisions.js";
import { readEntityAudit } from "../../src/story-bible/entity-audit.js";
import { normalizeEntitySearch } from "../../src/story-bible/search.js";
import { cachedStoryRead, fileStamp, filesStampFingerprint, invalidateStoryReadCache } from "../../src/story-bible/read-cache.js";
import { bumpStoryBibleReadRevision, getStoryBibleReadRevision } from "../../src/story-bible/read-revision.js";
import { bumpChapterStatusReadRevision, getChapterStatusReadRevision } from "../../src/studio/chapter-status-revision.js";
import { backgroundMusicSettingsSchema } from "../../src/music/types.js";

const slugSchema = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
export const chapterFilterSchema = z.enum(["all", "unprocessed", "warn", "fail", "complete"]);
const storyCardCache = new Map<string, { value: any; expiresAt: number }>();

export function invalidateCatalogCache(root: string, slug: string) { storyCardCache.delete(`${root}\0${slug}`); }

export type ChapterSummary = {
  chapter: number; originalTitle?: string; translation: string; narration: string; storyBible: string; qa?: QaResult["status"];
  qaScore?: number; qaIssues?: QaResult["issues"]; qaStale: boolean; qaNeedsVerification?: number; qaStage?: string; tts: string; audioMastering: string; continuity: string; alignment: string; subtitles: string; subtitlesAvailable: boolean; subtitlesStale: boolean; scenePlanning: string; artwork: string; hasScenePlan: boolean; hasSceneArtwork: boolean; video: string; audioAvailable: boolean; audioStale: boolean; videoAvailable: boolean; videoStale: boolean; durationSeconds?: number;
};

type ChapterStatusProjection = {
  index: ChapterIndex;
  rows: ChapterSummary[];
  byChapter: Map<number, ChapterSummary>;
  aggregates: { total: number; scenePlanningComplete: number; artworkComplete: number };
};

export async function listStories(root: string, warnings: string[] = []) {
  const startedAt = Date.now();
  const storiesRoot = join(root, "stories"); let directories: string[] = [];
  try { directories = (await readdir(storiesRoot, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const cards = await mapLimit(directories.filter((slug) => slugSchema.safeParse(slug).success), 4, async (slug) => {
    const cacheKey = `${root}\0${slug}`; const cached = storyCardCache.get(cacheKey); if (cached && cached.expiresAt > Date.now()) return cached.value;
    try {
      const paths = storyPaths(root, slug, 1); if (!(await exists(paths.storyConfig))) return undefined;
      const story = await loadStory(paths.storyConfig); const manifestRaw = await readJsonIfExists(paths.sourceManifest); const manifest = manifestRaw ? sourceManifestSchema.safeParse(manifestRaw) : undefined;
      const chapters = (await getChapterStatusProjection(root, slug, "overview")).rows; const processed = chapters.filter((item) => item.audioAvailable || item.audioMastering === "complete");
      const activity = await readActivity(root, slug, 1); const cover = (await Promise.all(["cover.jpg", "cover.jpeg", "cover.png"].map(async (name) => await exists(join(paths.story, name)) ? name : undefined))).find(Boolean); let exportNames: string[] = [];
      try { exportNames = await readdir(join(paths.story, "exports")); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      const availableExports = await currentExportBadges(root, slug, exportNames, chapters);
      const card = { slug, title: story.title, author: story.author, sourceType: story.source.type, sourceUrl: story.source.url, sourceLanguage: story.sourceLanguage, outputLanguage: story.outputLanguage,
        importedChapters: manifest?.success ? manifest.data.chapters.length : chapters.length, processedChapters: processed.length, latestProcessedChapter: processed.at(-1)?.chapter,
        qa: countQa(chapters), progress: chapters.length ? Math.round(processed.length / chapters.length * 100) : 0, description: story.description, tags: story.tags,
        coverUrl: cover ? `/api/stories/${slug}/cover` : undefined, updatedAt: activity[0]?.at ?? (await stat(paths.storyConfig)).mtime.toISOString(), recentActivity: activity[0],
        hasAudiobook: availableExports.audio, hasVideo: availableExports.video }; storyCardCache.set(cacheKey, { value: card, expiresAt: Date.now() + 5_000 }); return card;
    } catch (error) { const detail = error instanceof Error ? error.message : String(error); warnings.push(`Project '${slug}' could not be loaded: ${detail}`); logger.warn({ event: "library.story_skipped", slug, error: detail }); return undefined; }
  });
  const result = cards.filter((card): card is NonNullable<typeof card> => Boolean(card)).sort((a, b) => a.title.localeCompare(b.title));
  logger.debug({ event: "story.list", durationMs: Date.now() - startedAt, total: result.length });
  return result;
}

async function storyOverviewFromRows(root: string, slug: string, chapters: ChapterSummary[]) {
  const story = await loadStory(storyPaths(root, slug, 1).storyConfig);
  const env = loadEnvironment();
  const globalDefaults = await loadGlobalSettings(root, env).catch(() => undefined);
  const effectiveRouting = resolveAllModelRoutings(story, globalDefaults, env);
  return { story, effectiveRouting, counts: { chapters: chapters.length, minChapter: chapters[0]?.chapter, maxChapter: chapters.at(-1)?.chapter,
    ...countQa(chapters), complete: chapters.filter((item) => item.audioAvailable || item.audioMastering === "complete").length } };
}

export async function getStoryOverview(root: string, slug: string) {
  slugSchema.parse(slug);
  return storyOverviewFromRows(root, slug, (await getChapterStatusProjection(root, slug, "overview")).rows);
}

export async function getStoryDashboard(root: string, slug: string) {
  const startedAt = Date.now();
  slugSchema.parse(slug);
  const [projection, latest] = await Promise.all([
    getChapterStatusProjection(root, slug, "overview"),
    loadLatestProduction(root, slug),
  ]);
  const chapters = projection.rows;
  const overview = await storyOverviewFromRows(root, slug, chapters);
  const source = projection.index.manifest;
  const completedStages = chapters.reduce((sum, chapter) => sum + [chapter.translation, chapter.narration, chapter.tts, chapter.audioMastering, chapter.continuity, chapter.alignment, chapter.subtitles, chapter.scenePlanning, chapter.artwork, chapter.video].filter((status) => status === "complete").length, 0);
  const current = latest?.story === slug && latest.storyFingerprint === fingerprint(overview.story) ? publicProductionManifest(latest, slug) : undefined;
  logger.debug({ event: "story.dashboard", story: slug, durationMs: Date.now() - startedAt, chapters: chapters.length });
  return { ...overview, source: source ? { type: source.type, origin: "url" in source.origin ? { url: source.origin.url } : { name: source.origin.name }, importedAt: source.importedAt, chapterCount: source.chapters.length } : undefined, progress: { processed: chapters.filter((item) => item.translation === "complete").length, audio: chapters.filter((item) => item.audioAvailable || item.audioMastering === "complete").length, artwork: chapters.filter((item) => item.artwork === "complete").length, video: chapters.filter((item) => item.video === "complete").length }, latestProduction: current, currentProfile: current?.options.profile, estimatedRemainingStages: Math.max(0, chapters.length * 10 - completedStages) };
}

export function normalizeChapterSearch(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().replace(/\s+/g, " ");
}

export async function getSummariesContext(root: string, slug: string) {
  const startedAt = Date.now();
  slugSchema.parse(slug);
  const { numbers } = await loadChapterIndex(root, slug);
  const result = { minChapter: numbers[0], maxChapter: numbers.at(-1) };
  logger.debug({ event: "summaries.context", story: slug, durationMs: Date.now() - startedAt });
  return result;
}

export async function getProductionStatus(root: string, slug: string) {
  const startedAt = Date.now();
  slugSchema.parse(slug);
  const [story, latest] = await Promise.all([loadStory(storyPaths(root, slug, 1).storyConfig), loadLatestProduction(root, slug)]);
  const current = latest?.story === slug && latest.storyFingerprint === fingerprint(story) ? publicProductionManifest(latest, slug) : undefined;
  logger.debug({ event: "production.status", story: slug, durationMs: Date.now() - startedAt });
  return { latest: current };
}

export async function getChapterPage(root: string, slug: string, options: { page: number; pageSize: number; filter: z.infer<typeof chapterFilterSchema>; query?: string }) {
  const startedAt = Date.now();
  slugSchema.parse(slug); const page = Math.max(1, Math.floor(options.page)); const pageSize = Math.min(100, Math.max(1, Math.floor(options.pageSize)));
  const projection = await getChapterStatusProjection(root, slug, "overview");
  let chapters = projection.rows;
  const query = normalizeChapterSearch(options.query ?? "");
  if (query) chapters = chapters.filter((item) => normalizeChapterSearch(`${item.chapter} ${item.originalTitle ?? ""}`).includes(query));
  if (options.filter === "unprocessed") chapters = chapters.filter((item) => item.translation !== "complete");
  else if (options.filter === "warn" || options.filter === "fail") chapters = chapters.filter((item) => item.qa === options.filter);
  else if (options.filter === "complete") chapters = chapters.filter((item) => item.audioAvailable || item.audioMastering === "complete");
  const total = chapters.length; const pages = Math.max(1, Math.ceil(total / pageSize)); const safePage = Math.min(page, pages);
  const visible = chapters.slice((safePage - 1) * pageSize, safePage * pageSize);
  const items = await loadSummaries(root, slug, visible.map((row) => row.chapter), projection.index);
  logger.debug({ event: "chapter.page", story: slug, page: safePage, pageSize, total, durationMs: Date.now() - startedAt });
  return { items, page: safePage, pageSize, total, pages };
}

export async function requireChapterMediaPaths(root: string, slug: string, chapter: number) {
  const manifest = await loadCatalogSourceManifest(root, slug);
  if (manifest && !manifest.manifestByChapter.has(chapter)) throw new Error(`Chapter ${chapter} was not found`);
  return storyPaths(root, slug, chapter);
}

export async function getChapter(root: string, slug: string, chapter: number) {
  slugSchema.parse(slug); if (!Number.isSafeInteger(chapter) || chapter < 1) throw new Error("Chapter must be a positive integer");
  const paths = storyPaths(root, slug, chapter);
  const [story, metadataRaw, index] = await Promise.all([
    loadStory(paths.storyConfig).catch(() => undefined),
    readJsonIfExists<Chapter>(paths.chapterMeta),
    loadChapterIndex(root, slug),
  ]);
  const metadata = metadataRaw ? chapterSchema.parse(metadataRaw) : undefined;
  if (index.manifest && !index.manifestByChapter.has(chapter)) throw new Error(`Chapter ${chapter} was not found`);
  const position = index.numbers.indexOf(chapter);
  const navigation = {
    previous: position > 0 ? chapterLink(index, index.numbers[position - 1]!) : undefined,
    next: position >= 0 && position < index.numbers.length - 1 ? chapterLink(index, index.numbers[position + 1]!) : undefined,
  };
  const fresh = isCurrent(metadata, index.manifestByChapter.get(chapter), Boolean(index.manifest));
  // Retain stale artifacts for display and playback.
  const qa = readCatalogChapterRecord(paths.qa, qaResultSchema, slug, chapter);
  const [qaResult, alignment, subtitleDocument, storyContext, subtitlesText,
    audioFileExists, rawAudioExists, videoAvailable, narration, narrationTts,
    original, translation, qaFreshness] = await Promise.all([
    qa,
    readCatalogChapterRecord(paths.alignment, alignmentArtifactSchema, slug, chapter),
    readCatalogChapterRecord(paths.subtitlesDocument, subtitleDocumentSchema, slug, chapter),
    readCatalogChapterRecord(paths.storyContext, z.unknown(), slug, chapter),
    readTextIfExists(paths.subtitlesVtt),
    exists(paths.audio),
    exists(paths.audioRaw),
    exists(paths.video),
    readTextIfExists(paths.narration),
    readTextIfExists(paths.narrationTts),
    readCurrentOriginal(root, slug, chapter),
    readTextIfExists(paths.english),
    qa.then((value) => story && value ? deriveChapterQaFreshness(root, story, chapter, metadata?.stages.qa).catch((error) => {
      if (!isInvalidCatalogQaInput(error)) throw error;
      logger.warn({ event: "chapter.catalog_qa_dependencies_invalid", story: slug, chapter, error: error.name });
      return { freshness: "needs_recheck" as const, currentFingerprint: undefined };
    }) : undefined),
  ]);
  const audioAvailable = audioFileExists || rawAudioExists;
  const audioStale = audioAvailable && (!fresh || metadata?.stages.audioMastering.status !== "complete" || !audioFileExists);
  const videoStale = videoAvailable && (!fresh || metadata?.stages.video.status !== "complete");
  const ttsScript = narrationTts ?? narration;
  const speech = ttsScript && story ? normalizeSpeechForProvider(ttsScript, story.outputLanguage, story.narrationSettings).normalized : undefined;
  return {
    chapter, navigation, metadata, stale: !fresh || metadata?.stages.ingestion.status !== "complete", original,
    translation, narration, spokenText: speech?.text, speechTransformations: speech?.transformations ?? [],
    qa: qaResult, qaStale: Boolean(qaResult) && (qaFreshness ? qaFreshness.freshness !== "current" : !fresh || metadata?.stages.qa.status !== "complete"), qaFingerprint: qaFreshness?.currentFingerprint, storyContext, storyContextStale: storyContext !== undefined && !fresh, audioAvailable, audioStale,
    alignment, alignmentStale: Boolean(alignment) && (!fresh || metadata?.stages.alignment.status !== "complete"),
    subtitleDocument,
    audioUrl: audioAvailable ? `/api/stories/${slug}/chapters/${chapter}/audio` : undefined,
    subtitles: subtitlesText ?? undefined,
    subtitlesStale: subtitlesText !== undefined && (!fresh || metadata?.stages.subtitles.status !== "complete"),
    subtitlesUrl: subtitlesText !== undefined ? `/api/stories/${slug}/chapters/${chapter}/subtitles.vtt` : undefined,
    videoUrl: videoAvailable ? `/api/stories/${slug}/chapters/${chapter}/video` : undefined, videoStale,
  };
}

function chapterLink(index: ChapterIndex, chapter: number) { return { chapter, title: index.titles.get(chapter) }; }

export const qaStatusFilterSchema = z.enum(["all", "pass", "warn", "fail", "needs-verification"]);
export type QaStatusFilter = z.infer<typeof qaStatusFilterSchema>;

function qaRow(chapter: ChapterSummary) {
  const issues = (chapter.qaIssues ?? []).filter(isQaIssueActive);
  return { chapter: chapter.chapter, title: chapter.originalTitle, status: chapter.qa!, score: chapter.qaScore,
    issues, stale: chapter.qaStale, needsVerification: chapter.qaNeedsVerification ?? 0 };
}

export async function getQaSummary(root: string, slug: string) {
  const startedAt = Date.now();
  const chapters = await getChapterStatusReadModel(root, slug);
  const categories: Record<string, number> = {};
  let needsVerification = 0; let totalEvaluated = 0;
  for (const chapter of chapters) {
    if (!chapter.qa) continue;
    totalEvaluated++; needsVerification += chapter.qaNeedsVerification ?? 0;
    if (!chapter.qaStale) for (const category of new Set((chapter.qaIssues ?? []).filter(isQaIssueActive).map((issue) => issue.category))) categories[category] = (categories[category] ?? 0) + 1;
  }
  const result = { counts: { ...countQa(chapters), needsVerification, totalEvaluated, chapterCount: chapters.length, minChapter: chapters[0]?.chapter, maxChapter: chapters.at(-1)?.chapter }, categories };
  logger.debug({ event: "qa.summary", story: slug, durationMs: Date.now() - startedAt, total: totalEvaluated });
  return result;
}

export async function getQaPage(root: string, slug: string, options: { page: number; pageSize: number; status: QaStatusFilter }) {
  const startedAt = Date.now();
  const page = Math.max(1, Math.floor(options.page)); const pageSize = Math.min(100, Math.max(1, Math.floor(options.pageSize)));
  const needsVerification = options.status === "needs-verification";
  const projection = await getChapterStatusProjection(root, slug, needsVerification ? "full" : "overview");
  let chapters = projection.rows.filter((item) => Boolean(item.qa));
  if (needsVerification) chapters = chapters.filter((item) => item.qaStale || (item.qaNeedsVerification ?? 0) > 0);
  else if (options.status !== "all") chapters = chapters.filter((item) => item.qa === options.status);
  const total = chapters.length; const pages = Math.max(1, Math.ceil(total / pageSize)); const safePage = Math.min(page, pages);
  const visible = chapters.slice((safePage - 1) * pageSize, safePage * pageSize);
  const items = (needsVerification ? visible : await loadSummaries(root, slug, visible.map((row) => row.chapter), projection.index))
    .filter((row) => Boolean(row.qa)).map(qaRow);
  logger.debug({ event: "qa.page", story: slug, page: safePage, pageSize, total, durationMs: Date.now() - startedAt });
  return { items, page: safePage, pageSize, pages, total };
}

/** Compatibility read for internal callers that need the entire QA dashboard. */
export async function getQaDashboard(root: string, slug: string) {
  const [summary, chapters] = await Promise.all([getQaSummary(root, slug), getChapterStatusReadModel(root, slug)]);
  return { counts: { pass: summary.counts.pass, warn: summary.counts.warn, fail: summary.counts.fail, needsVerification: summary.counts.needsVerification }, categories: summary.categories, chapters: chapters.filter((item) => Boolean(item.qa)).map(qaRow) };
}

export async function getStoryBible(root: string, slug: string, options: { includeCanonicalOverlay?: boolean } = {}): Promise<StoryBible> {
  slugSchema.parse(slug);
  return loadStoryBibleWithCanonicalOverlay(root, slug, options);
}

export async function getStoryBibleView(root: string, slug: string) { const bible = await getStoryBible(root, slug); const view = await applyManualBibleOverlay(root, slug, bible); return { ...view, staleExtractionChapters: await getStaleExtractionChapters(root, slug) }; }

export async function getSuppressedCanonicalEntities(root: string, slug: string) {
  slugSchema.parse(slug);
  const raw = await readJsonIfExists(storyPaths(root, slug, 1).bibleCanonicalManual);
  return canonicalOverlaySchema.parse(raw ?? { version: 1 }).suppressions;
}

export const entityReadinessFilterSchema = z.enum(["needs-attention", "narration-incomplete", "localization-incomplete", "pronunciation-review", "visual-incomplete", "continuity-issues", "duplicate-candidates", "type-conflicts"]);
export type EntityReadinessFilter = z.infer<typeof entityReadinessFilterSchema>;

/** Canonical overlay fields that replace extracted state with current editorial state. */
const CANONICAL_OVERRIDE_FIELDS = ["canonicalName", "canonicalNameLocked", "type", "aliases", "notes", "status", "preferredNarrationName", "aliasNarrationRules", "localizedNaming", "pronunciation", "visualProfilePolicy"] as const;

/** Which entity fields carry a manual editorial override (current state, no chapter semantics). */
function manualOverrideFields(overlay: CanonicalOverlay | undefined, id: string): string[] {
  const override = overlay?.overrides[id];
  if (!override) return [];
  return CANONICAL_OVERRIDE_FIELDS.filter((field) => override[field] !== undefined);
}

function readinessFilterPredicate(filter: EntityReadinessFilter): (rows: EntityReadinessRow[]) => boolean {
  const row = (rows: EntityReadinessRow[], key: EntityReadinessRow["key"]) => rows.find((item) => item.key === key);
  switch (filter) {
    case "needs-attention": return readinessNeedsAttention;
    case "narration-incomplete": return (rows) => row(rows, "narration")?.state === "optional";
    case "localization-incomplete": return (rows) => row(rows, "localization")?.state === "optional";
    case "pronunciation-review": return (rows) => row(rows, "pronunciation")?.state === "attention";
    case "visual-incomplete": return (rows) => ["attention", "optional"].includes(row(rows, "visualProfile")?.state ?? "");
    case "continuity-issues": return (rows) => row(rows, "continuity")?.state === "attention";
    case "duplicate-candidates": return (rows) => row(rows, "duplicates")?.state === "attention";
    case "type-conflicts": return (rows) => row(rows, "type")?.state === "attention";
  }
}

/**
 * One pass over the derived Story Bible review inputs (continuity findings,
 * duplicate suggestions, Visual Profiles, pronunciation suggestions) shared by
 * the entities page, entity detail, health, and review-queue endpoints. Read
 * only; nothing here makes provider calls.
 */
async function loadBibleReviewContext(root: string, slug: string) {
  const paths = storyPaths(root, slug, 1);
  const [bible, reviewRaw, visualProfiles, pronunciationSuggestions, overlayRaw] = await Promise.all([
    getStoryBible(root, slug),
    readJsonIfExists(paths.continuityReview),
    loadVisualProfiles(root, slug),
    loadPronunciationSuggestions(root, slug),
    readJsonIfExists(paths.bibleCanonicalManual),
  ]);
  const review = reviewRaw ? continuityReviewSchema.safeParse(reviewRaw) : undefined;
  const entitiesById = new Map(bible.canonicalEntities.map((item) => [item.id, item]));
  const findings = review?.success ? review.data.findings.filter((item) => item.entityIds.some((id) => entitiesById.has(id)) && !(item.type === "identity_alias_ambiguity" && item.entityIds.length === 2 && bible.rejectedMergePairs.some(pair => pair.every(id => item.entityIds.includes(id))))) : [];
  const openCounts = new Map<string, number>();
  for (const finding of findings.filter((item) => item.status === "open")) for (const id of finding.entityIds) openCounts.set(id, (openCounts.get(id) ?? 0) + 1);
  const duplicateSuggestions = findDuplicateSuggestions(bible.canonicalEntities, { bible });
  const duplicateCounts = new Map<string, number>();
  const typeConflicts = new Set<string>();
  for (const suggestion of duplicateSuggestions) {
    for (const id of suggestion.entityIds) duplicateCounts.set(id, (duplicateCounts.get(id) ?? 0) + 1);
    const [first, second] = suggestion.entityIds.map((id) => entitiesById.get(id));
    if (first && second && areTypesIncompatible(first.type, second.type)) { typeConflicts.add(first.id); typeConflicts.add(second.id); }
  }
  // Deterministic exact-name collisions: distinct from fuzzy duplicate
  // suggestions above and never fed into merge automation.
  const namingCollisions = findNamingCollisions(bible.canonicalEntities).filter(item => !(item.entities.length === 2 && bible.rejectedMergePairs.some(pair => pair.every(id => item.entities.some(entity => entity.id === id)))));
  const parsedOverlay = overlayRaw ? canonicalOverlaySchema.safeParse(overlayRaw) : undefined;
  const readinessOf = (entity: CanonicalEntity) => entityReadiness(entity, {
    continuityOpenCount: openCounts.get(entity.id) ?? 0,
    duplicateCandidates: duplicateCounts.get(entity.id) ?? 0,
    duplicateTypeConflict: typeConflicts.has(entity.id),
    visualProfile: visualProfiles[entity.id] ? { status: visualProfiles[entity.id]!.status, needsReviewConflicts: (visualProfiles[entity.id]!.conflicts ?? []).filter((conflict) => conflict.status === "needs_review").length } : undefined,
    pronunciationSuggestionPending: Boolean(pronunciationSuggestions[entity.id]),
  });
  return { bible, findings, openCounts, duplicateSuggestions, namingCollisions, visualProfiles, pronunciationSuggestions, readinessOf, overlay: parsedOverlay?.success ? parsedOverlay.data : undefined };
}

type BibleReviewContext = Awaited<ReturnType<typeof loadBibleReviewContext>>;

const REVIEW_CONTEXT_CACHE = "story-bible-review-context";
const STALE_EXTRACTION_CACHE = "story-bible-stale-extraction";
const HEALTH_CACHE = "story-bible-health";
const REVIEW_DERIVED_CACHE = "story-bible-review-derived";

/** Artifacts whose content determines the derived review context. */
function reviewContextInputFiles(root: string, slug: string) {
  const paths = storyPaths(root, slug, 1);
  return [paths.bible, paths.bibleManual, paths.bibleCanonicalManual, paths.continuityReview, paths.visualProfiles, join(paths.story, "pronunciation-enrichment.json")];
}

function reviewContextFingerprint(root: string, slug: string) {
  return filesStampFingerprint(reviewContextInputFiles(root, slug));
}

/**
 * Cheap O(1) fingerprint for every derived Story Bible read: the review
 * context's root-file stamps plus the app-mutation read revision. A warm
 * health/review request stats a handful of story-root files and reads one
 * tiny revision file — it never walks per-chapter artifacts.
 */
async function derivedReadFingerprint(root: string, slug: string) {
  const paths = storyPaths(root, slug, 1);
  return fingerprint({
    context: await reviewContextFingerprint(root, slug),
    source: await fileStamp(paths.sourceManifest),
    revision: await getStoryBibleReadRevision(root, slug),
  });
}

/**
 * Shared cached access to the review context. Correctness comes from the
 * artifact fingerprint; concurrent callers share a single in-flight build.
 */
export async function getBibleReviewContext(root: string, slug: string): Promise<BibleReviewContext> {
  const startedAt = Date.now();
  const { value, cacheHit } = await cachedStoryRead(REVIEW_CONTEXT_CACHE, root, slug, () => reviewContextFingerprint(root, slug), () => loadBibleReviewContext(root, slug));
  logger.debug({ event: "story_bible.read_context", story: slug, cacheHit, durationMs: Date.now() - startedAt });
  return value;
}

/**
 * Cheap fingerprint for the stale-extraction walk: the read revision (bumped
 * by every app mutation of chapter Story Bible state) plus the source
 * manifest stamp. Per-chapter stats only happen inside the full walk itself.
 */
async function staleExtractionFingerprint(root: string, slug: string) {
  const paths = storyPaths(root, slug, 1);
  return fingerprint({ source: await fileStamp(paths.sourceManifest), revision: await getStoryBibleReadRevision(root, slug) });
}

/** Cached stale-extraction chapter list: O(1) revalidation, full bounded walk on miss. */
async function getStaleExtractionChapters(root: string, slug: string): Promise<number[]> {
  const { value } = await cachedStoryRead(STALE_EXTRACTION_CACHE, root, slug, () => staleExtractionFingerprint(root, slug), () => computeStaleExtractionChapters(root, slug));
  return value;
}

/** Drop all derived Story Bible read caches for a story after a mutation. */
export function invalidateStoryBibleReadCache(root: string, slug: string) {
  invalidateStoryReadCache(root, slug);
}

/**
 * Combined invalidation for Story Bible-derived reads: synchronously drops
 * in-memory caches before writing a new on-disk revision token (so cheap
 * fingerprints change). The memory-first order closes the post-mutation read
 * window while the atomic revision write is pending.
 * Every mutation path that previously called invalidateStoryBibleReadCache
 * must call this instead so no caller can forget half of the protocol.
 */
export async function invalidateStoryBibleDerivedReads(
  root: string,
  slug: string,
  writeRevision: typeof bumpStoryBibleReadRevision = bumpStoryBibleReadRevision,
) {
  invalidateStoryReadCache(root, slug);
  await writeRevision(root, slug);
}

export async function getCanonicalEntitiesPage(root: string, slug: string, options: { page: number; pageSize: number; type?: string; query?: string; sort?: string; readiness?: EntityReadinessFilter }) {
  const startedAt = Date.now();
  const context = await getBibleReviewContext(root, slug);
  const { bible } = context;
  let entities = bible.canonicalEntities;
  const query = options.query ? normalizeEntitySearch(options.query) : "";
  const tokens = query.split(" ").filter(Boolean);
  if (options.type && options.type !== "all") entities = entities.filter((item) => item.type === options.type);
  if (tokens.length) entities = entities.filter((item) => { const searchable = normalizeEntitySearch([item.canonicalName, item.originalName, item.preferredNarrationName ?? "", item.localizedNaming?.fullName ?? "", item.localizedNaming?.shortName ?? "", item.localizedNaming?.notes ?? "", item.description, item.notes, ...item.aliases, ...item.aliasNarrationRules.flatMap((rule) => [rule.alias, rule.replacement ?? ""])].join(" ")); return tokens.every((token) => searchable.includes(token)); });
  const readinessOf = context.readinessOf;
  if (options.readiness) { const predicate = readinessFilterPredicate(options.readiness); entities = entities.filter((item) => predicate(readinessOf(item))); }
  const direction = options.sort === "last" ? (a: typeof entities[number], b: typeof entities[number]) => b.lastKnownAppearance - a.lastKnownAppearance : options.sort === "first" ? (a: typeof entities[number], b: typeof entities[number]) => a.firstAppearance - b.firstAppearance : (a: typeof entities[number], b: typeof entities[number]) => a.canonicalName.localeCompare(b.canonicalName);
  entities = [...entities].sort(direction);
  const pageSize = Math.min(100, Math.max(1, Math.floor(options.pageSize)));
  const pages = Math.max(1, Math.ceil(entities.length / pageSize));
  const page = Math.min(pages, Math.max(1, Math.floor(options.page)));
  logger.debug({ event: "story_bible.entities_page", story: slug, total: entities.length, filtered: tokens.length > 0 || Boolean(options.type && options.type !== "all") || Boolean(options.readiness), durationMs: Date.now() - startedAt });
  return { items: entities.slice((page - 1) * pageSize, page * pageSize).map((item) => ({ ...item, conflictCount: context.openCounts.get(item.id) ?? 0, readiness: readinessOf(item) })), page, pageSize, pages, total: entities.length, counts: Object.fromEntries(["character", "location", "organization", "ability", "item", "concept", "other"].map((type) => [type, bible.canonicalEntities.filter((item) => item.type === type).length])), duplicateSuggestions: context.duplicateSuggestions.slice(0, 50) };
}

export async function getCanonicalEntityDetail(root: string, slug: string, id: string) {
  const startedAt = Date.now();
  const context = await getBibleReviewContext(root, slug);
  const bible = context.bible;
  const entity = bible.canonicalEntities.find((item) => item.id === id);
  if (!entity) throw new Error("Canonical entity was not found");
  const relatedMerges = bible.merges.filter((merge) => merge.targetEntityId === id || merge.sourceEntityIds.includes(id));
  const mergeNames = new Map<string, string>();
  for (const [entityId, override] of Object.entries(context.overlay?.overrides ?? {})) {
    if (override.canonicalName || override.snapshot?.canonicalName) mergeNames.set(entityId, override.canonicalName ?? override.snapshot!.canonicalName);
  }
  for (const current of bible.canonicalEntities) mergeNames.set(current.id, current.canonicalName);
  const missingMergeIds = new Set(relatedMerges.flatMap(merge => [merge.targetEntityId, ...merge.sourceEntityIds]).filter(entityId => !mergeNames.has(entityId)));
  if (missingMergeIds.size) {
    const baseBible = await getStoryBible(root, slug, { includeCanonicalOverlay: false });
    for (const item of baseBible.canonicalEntities) {
      if (missingMergeIds.delete(item.id)) mergeNames.set(item.id, item.canonicalName);
    }
  }
  if (missingMergeIds.size) {
    for (const merge of bible.merges) {
      if (merge.targetName && missingMergeIds.delete(merge.targetEntityId)) mergeNames.set(merge.targetEntityId, merge.targetName);
      merge.sourceEntityIds.forEach((sourceId, index) => {
        const name = merge.sourceNames?.[index];
        if (name && missingMergeIds.delete(sourceId)) mergeNames.set(sourceId, name);
      });
    }
  }
  if (missingMergeIds.size) {
    // Older extraction artifacts may still hold labels removed from the base.
    const { numbers } = await loadChapterIndex(root, slug);
    for (const chapter of [...numbers].reverse()) {
      const raw = await readJsonIfExists<{ canonicalEntities?: unknown[] }>(storyPaths(root, slug, chapter).bibleUpdate);
      for (const candidate of raw?.canonicalEntities ?? []) {
        const parsed = canonicalEntitySchema.safeParse(candidate);
        if (parsed.success && missingMergeIds.has(parsed.data.id)) {
          mergeNames.set(parsed.data.id, parsed.data.canonicalName); missingMergeIds.delete(parsed.data.id);
        }
      }
      if (!missingMergeIds.size) break;
    }
  }
  const related = bible.canonicalRelationships.filter((item) => item.sourceEntityId === id || item.targetEntityId === id);
  const relatedIds = new Set(related.flatMap((item) => [item.sourceEntityId, item.targetEntityId]));
  const names = Object.fromEntries(bible.canonicalEntities.filter((item) => relatedIds.has(item.id)).map((item) => [item.id, item.canonicalName]));
  const relatedReferences = (bible.minorReferences ?? []).filter((ref) => ref.parentEntityId === id);
  const duplicateSuggestions = context.duplicateSuggestions.filter((item) => item.entityIds.includes(id)).slice(0, 20);
  logger.debug({ event: "story_bible.entity_detail", story: slug, entityId: id, durationMs: Date.now() - startedAt });
  const storyConfig = await readJsonIfExists(storyPaths(root, slug, 1).storyConfig);
  return {
    sourceLanguage: storyConfig ? storySchema.parse(storyConfig).sourceLanguage : undefined,
    entity,
    visualEvidenceResolution: resolveEntityVisualEvidence(entity, Number.MAX_SAFE_INTEGER),
    timeline: bible.entityTimeline.filter((item) => item.entityId === id).sort((a, b) => a.chapter - b.chapter),
    relationships: related,
    relatedNames: names,
    relatedReferences,
    issues: context.findings.filter((item) => item.status === "open" && item.entityIds.includes(id)),
    merges: relatedMerges.map(item => ({ ...item, targetName: mergeNames.get(item.targetEntityId) ?? "Name unavailable in saved history", sourceNames: item.sourceEntityIds.map(sourceId => mergeNames.get(sourceId) ?? "Name unavailable in saved history") })),
    duplicateSuggestions,
    namingCollisions: context.namingCollisions.filter((item) => item.entities.some((candidate) => candidate.id === id)),
    visualProfileExists: Boolean(context.visualProfiles[id]),
    readiness: context.readinessOf(entity),
    manualFields: manualOverrideFields(context.overlay, id),
  };
}

/**
 * Read-only "entity as of chapter N" view (Phase D). The historical state is
 * reconstructed solely from chronological per-chapter Story Bible updates via
 * rebuildStoryBibleBeforeChapter with the canonical overlay EXCLUDED, so manual
 * edits never masquerade as historical facts. Manual overlay fields have no
 * chapter semantics: they are reported separately in `currentOverrides` (and
 * merge/suppression caveats in `warnings`) instead of being projected backward.
 * No provider calls, no writes.
 */
export async function getCanonicalEntityHistory(root: string, slug: string, id: string, chapter: number) {
  slugSchema.parse(slug); canonicalEntitySchema.shape.id.parse(id);
  if (!Number.isSafeInteger(chapter) || chapter < 1) throw new Error("Chapter must be a positive integer");
  const context = await getBibleReviewContext(root, slug);
  const current = context.bible.canonicalEntities.find((item) => item.id === id);
  if (!current) throw new Error("Canonical entity was not found");
  const index = await loadChapterIndex(root, slug);
  const maxChapter = index.numbers.at(-1);
  const effective = maxChapter ? Math.min(chapter, maxChapter) : chapter;
  // State before chapter N+1 == state as of chapter N, without the canonical overlay.
  const rebuilt = await rebuildStoryBibleBeforeChapter(root, slug, effective + 1, { includeCanonicalOverlay: false });
  const historical = rebuilt.canonicalEntities.find((item) => item.id === id);
  const provenance = (historical?.provenance ?? []).filter((item) => item.chapter <= effective);
  const relationships = rebuilt.canonicalRelationships
    .filter((item) => (item.sourceEntityId === id || item.targetEntityId === id) && item.startChapter <= effective && (item.endChapter === undefined || item.endChapter >= effective));
  const relatedIds = new Set(relationships.flatMap((item) => [item.sourceEntityId, item.targetEntityId]));
  const warnings: string[] = [];
  const overlay = context.overlay;
  if (overlay) {
    if (overlay.merges.some((merge) => !merge.undoneAt && (merge.targetEntityId === id || merge.sourceEntityIds.includes(id)))) warnings.push("Manual merges carry no chapter information and are applied as current state; this historical view shows the pre-merge extracted records only.");
    if (overlay.suppressions.some((item) => item.entityId === id)) warnings.push("A manual suppression record exists for this entity; suppressions are current editorial state and are not reflected historically.");
    if (overlay.demotions.some((item) => item.entityId === id)) warnings.push("A manual demotion record exists for this entity; demotions are current editorial state and are not reflected historically.");
  }
  return {
    chapter: effective,
    requestedChapter: chapter !== effective ? chapter : undefined,
    exists: Boolean(historical),
    entity: historical ? { ...historical, provenance } : undefined,
    timeline: rebuilt.entityTimeline.filter((item) => item.entityId === id && item.chapter <= effective).sort((a, b) => a.chapter - b.chapter),
    relationships,
    relatedNames: Object.fromEntries(rebuilt.canonicalEntities.filter((item) => relatedIds.has(item.id)).map((item) => [item.id, item.canonicalName])),
    provenance,
    currentOverrides: manualOverrideFields(overlay, id),
    overrideUpdatedAt: overlay?.overrides[id]?.updatedAt,
    warnings,
    firstAppearanceKnown: Boolean(historical) || current.provenance.length > 0,
    earliestKnownChapter: historical ? undefined : current.firstAppearance,
  };
}

// ---------------------------------------------------------------------------
// Entity "where used" aggregation (Phase C)
//
// QA findings and scene manifests only exist as per-chapter artifacts, so a
// per-story index is built lazily and cached in memory. Revalidation stats the
// chapter artifacts (cheap) and re-reads only chapters whose chapter.json /
// qa.json / scenes.json mtimes changed — a 1,600-chapter story pays the full
// parse once, then ~3 stats per chapter per request.
// ---------------------------------------------------------------------------

type ChapterUsageSnapshot = {
  stamp: string;
  translationComplete: boolean;
  narrationComplete: boolean;
  qaFindings: Array<{ id: string; entityIds: string[]; category: string; severity: string; status: string; message: string; evidence?: string }>;
  sceneRefs: Array<{ sceneId: string; entityIds: string[]; summary: string }>;
};

const chapterUsageCache = new Map<string, Map<number, ChapterUsageSnapshot>>();

async function mtimeStamp(path: string) { try { return String((await stat(path)).mtimeMs); } catch { return "-"; } }

async function loadChapterUsageIndex(root: string, slug: string): Promise<Map<number, ChapterUsageSnapshot>> {
  const key = `${root}\0${slug}`;
  const cache = chapterUsageCache.get(key) ?? new Map<number, ChapterUsageSnapshot>();
  const index = await loadChapterIndex(root, slug);
  await mapLimit(index.numbers, 16, async (chapter) => {
    const paths = storyPaths(root, slug, chapter);
    const stamp = `${await mtimeStamp(paths.chapterMeta)}|${await mtimeStamp(paths.qa)}|${await mtimeStamp(paths.scenesManifest)}`;
    if (cache.get(chapter)?.stamp === stamp) return;
    const [metaRaw, qaRaw, scenesRaw] = await Promise.all([readJsonIfExists(paths.chapterMeta), readJsonIfExists(paths.qa), readJsonIfExists(paths.scenesManifest)]);
    const meta = metaRaw ? chapterSchema.safeParse(metaRaw) : undefined;
    const qa = qaRaw ? qaStateSchema.safeParse(qaRaw) : undefined;
    const scenes = scenesRaw ? sceneManifestSchema.safeParse(scenesRaw) : undefined;
    cache.set(chapter, {
      stamp,
      translationComplete: meta?.success === true && meta.data.stages.translation.status === "complete",
      narrationComplete: meta?.success === true && meta.data.stages.narration.status === "complete",
      qaFindings: qa?.success ? qa.data.findings.filter((finding) => finding.provenance?.entityIds?.length).map((finding) => ({ id: finding.id, entityIds: finding.provenance!.entityIds!, category: finding.category, severity: finding.severity, status: finding.status, message: finding.message, evidence: finding.evidence })) : [],
      sceneRefs: scenes?.success ? scenes.data.scenes.filter((scene) => scene.entityIds?.length).map((scene) => ({ sceneId: scene.id, entityIds: scene.entityIds!, summary: scene.summary })) : [],
    });
  });
  for (const chapter of [...cache.keys()]) if (!index.numbers.includes(chapter)) cache.delete(chapter);
  chapterUsageCache.set(key, cache);
  return cache;
}

export type EntityUsageKind = "provenance" | "qa" | "continuity" | "scene" | "visual-profile";

/** Where a canonical entity is used, derived on read from existing artifacts. No provider calls. */
export async function getCanonicalEntityUsage(root: string, slug: string, id: string, options: { page: number; pageSize: number }) {
  slugSchema.parse(slug); canonicalEntitySchema.shape.id.parse(id);
  const context = await getBibleReviewContext(root, slug);
  const entity = context.bible.canonicalEntities.find((item) => item.id === id);
  if (!entity) throw new Error("Canonical entity was not found");
  const chapters = await loadChapterUsageIndex(root, slug);
  const uses: Array<{ kind: EntityUsageKind; chapter?: number; sceneId?: string; label: string; excerpt?: string; href: string }> = [];

  const provenanceChapters = [...new Set(entity.provenance.map((item) => item.chapter))].sort((a, b) => a - b);
  for (const item of entity.provenance) uses.push({
    kind: "provenance", chapter: item.chapter,
    label: `Story Bible ${item.kind} record · Chapter ${item.chapter}`,
    href: `/stories/${slug}/chapters/${item.chapter}`,
  });

  let qaFindings = 0; let scenes = 0;
  for (const [chapter, snapshot] of [...chapters.entries()].sort((a, b) => a[0] - b[0])) {
    for (const finding of snapshot.qaFindings.filter((item) => item.entityIds.includes(id))) {
      qaFindings++;
      uses.push({ kind: "qa", chapter, label: finding.message, excerpt: finding.evidence || undefined, href: `/stories/${slug}/chapters/${chapter}?tab=quality` });
    }
    for (const scene of snapshot.sceneRefs.filter((item) => item.entityIds.includes(id))) {
      scenes++;
      uses.push({ kind: "scene", chapter, sceneId: scene.sceneId, label: `Scene ${scene.sceneId}: ${scene.summary}`, href: `/stories/${slug}/scenes?chapter=${chapter}` });
    }
  }

  const continuityFindings = context.findings.filter((item) => item.entityIds.includes(id));
  for (const finding of continuityFindings) uses.push({
    kind: "continuity", chapter: Math.min(...finding.chapters),
    label: finding.explanation, excerpt: finding.supportingFacts[0]?.summary || undefined,
    href: `/stories/${slug}/continuity?entity=${id}`,
  });

  const visualProfile = context.visualProfiles[id];
  if (visualProfile) uses.push({ kind: "visual-profile", label: `Visual Profile (${visualProfile.status})`, href: `/stories/${slug}/bible?entity=${id}` });

  uses.sort((a, b) => (a.chapter ?? 0) - (b.chapter ?? 0) || a.kind.localeCompare(b.kind));
  const pageSize = Math.min(100, Math.max(1, Math.floor(options.pageSize)));
  const pages = Math.max(1, Math.ceil(uses.length / pageSize));
  const page = Math.min(pages, Math.max(1, Math.floor(options.page)));
  const summary = {
    sourceChapters: [entity.firstAppearance, entity.lastKnownAppearance] as [number, number],
    translationChapters: provenanceChapters.filter((chapter) => chapters.get(chapter)?.translationComplete).length,
    narrationChapters: provenanceChapters.filter((chapter) => chapters.get(chapter)?.narrationComplete).length,
    qaFindings, continuityFindings: continuityFindings.length, scenes,
    visualProfile: Boolean(visualProfile),
  };
  return { summary, uses: uses.slice((page - 1) * pageSize, page * pageSize), total: uses.length, page, pageSize };
}

/**
 * Paginated entity audit entries (newest first) plus the pre-existing
 * historical record (merges, granularity audits, first appearance) so the
 * sheet can render one continuous timeline without fabricating before/after
 * deltas for events that never recorded them.
 */
export async function getCanonicalEntityAudit(root: string, slug: string, id: string, options: { page: number; pageSize: number }) {
  slugSchema.parse(slug); canonicalEntitySchema.shape.id.parse(id);
  const bible = await getStoryBible(root, slug);
  const entity = bible.canonicalEntities.find((item) => item.id === id);
  if (!entity) throw new Error("Canonical entity was not found");
  const entries = await readEntityAudit(root, slug, id);
  const pageSize = Math.min(100, Math.max(1, Math.floor(options.pageSize)));
  const pages = Math.max(1, Math.ceil(entries.length / pageSize));
  const page = Math.min(pages, Math.max(1, Math.floor(options.page)));
  const names = new Map(bible.canonicalEntities.map((item) => [item.id, item.canonicalName]));
  const historical: Array<{ kind: string; label: string; source?: string; timestamp?: string; chapter?: number }> = [];
  const firstRecord = entity.provenance.find((item) => item.chapter === entity.firstAppearance);
  if (firstRecord) historical.push({
    kind: "provenance", chapter: entity.firstAppearance, source: firstRecord.origin,
    label: `${firstRecord.origin === "manual" ? "Manually recorded" : "Automatically extracted"} as ${entity.type} · Ch. ${entity.firstAppearance}`,
  });
  for (const merge of bible.merges.filter((item) => item.targetEntityId === id || item.sourceEntityIds.includes(id))) {
    const direction = merge.targetEntityId === id
      ? `Merged ${merge.sourceEntityIds.map((source) => names.get(source) ?? source).join(", ")} into this entity`
      : `Merged into ${names.get(merge.targetEntityId) ?? merge.targetEntityId}`;
    historical.push({ kind: "merge", label: `${direction}: ${merge.reason}`, source: "manual", timestamp: merge.createdAt });
    if (merge.undoneAt) historical.push({ kind: "merge", label: `Merge undone (${direction})`, source: "manual", timestamp: merge.undoneAt });
  }
  for (const audit of bible.granularityAudits.filter((item) => item.fromEntityId === id || item.toEntityId === id)) {
    historical.push({ kind: "granularity", label: `${audit.action === "kept" ? "Kept" : audit.action === "promoted" ? "Promoted" : audit.action === "demoted" ? "Demoted" : "Merged"} ${audit.name}${audit.reason ? `: ${audit.reason}` : ""}`, source: audit.source, timestamp: audit.timestamp });
  }
  return { entries: entries.slice((page - 1) * pageSize, page * pageSize), historical, total: entries.length, page, pageSize };
}


/**
 * Aggregated Story Bible health summary. Every count is derived on read from
 * existing artifacts (duplicate detection, continuity review, stale extraction
 * walk, pronunciation records, Visual Profile conflicts, deterministic cleanup
 * analysis) — no provider calls, no persistence.
 */
export async function getStoryBibleHealth(root: string, slug: string) {
  const startedAt = Date.now();
  const context = await getBibleReviewContext(root, slug);
  const { value, cacheHit } = await cachedStoryRead(HEALTH_CACHE, root, slug,
    () => derivedReadFingerprint(root, slug),
    async () => {
      const { bible } = context;
      // Shared per-revision derivation: the stale walk and cleanup analysis
      // are computed once and reused by the review endpoints, never scanned
      // twice on a cold health build.
      const staleExtractionChapters = await getStaleExtractionChapters(root, slug);
      const derived = await getBibleReviewDerived(root, slug);
      const cleanupRecommendations = derived.items.filter((item) => item.kind === "cleanup").length;
      const visualProfileIssues = Object.values(context.visualProfiles).filter((profile) => (profile.conflicts ?? []).some((conflict) => conflict.status === "needs_review")).length;
      const pronunciationNeedsReview = bible.canonicalEntities.filter((entity) => hasActivePronunciation(entity.pronunciation) && entity.pronunciation?.needsReview).length;
      const needsAttention = bible.canonicalEntities.filter((entity) => readinessNeedsAttention(context.readinessOf(entity))).length;
      return {
        totals: { canonicalEntities: bible.canonicalEntities.length, minorReferences: (bible.minorReferences ?? []).length, needsAttention },
        issues: {
          duplicateCandidates: context.duplicateSuggestions.length,
          continuityOpen: context.findings.filter((item) => item.status === "open").length,
          visualProfileIssues,
          pronunciationNeedsReview,
          staleExtractionChapters: staleExtractionChapters.length,
          cleanupRecommendations,
          namingCollisions: context.namingCollisions.filter((item) => !item.hasMergeRelationship).length,
        },
      };
    });
  logger.debug({ event: "story_bible.health", story: slug, cacheHit, durationMs: Date.now() - startedAt });
  return value;
}

export const bibleReviewKindSchema = z.enum(["duplicate", "pronunciation", "continuity", "visual-profile", "stale-extraction", "cleanup", "naming"]);
export const bibleReviewStatusSchema = z.enum(["open", "resolved", "all"]);
export type BibleReviewItem = {
  id: string;
  kind: z.infer<typeof bibleReviewKindSchema>;
  entityIds?: string[];
  title: string;
  detail: string;
  severity?: "info" | "warn" | "critical";
  chapters?: number[];
  source: string;
  lifecycle: "derived" | "stateful";
  status: "open" | "resolved";
  action: { label: string; href: string };
};

type BibleReviewDerived = { items: BibleReviewItem[]; openTotal: number; counts: Record<string, number> };

/**
 * Derived review data (all items, openTotal, open counts per kind), built
 * once per read revision and shared by the review list, the review summary
 * badge, and health. Read only; no provider calls.
 */
async function buildBibleReviewDerived(root: string, slug: string): Promise<BibleReviewDerived> {
  const context = await getBibleReviewContext(root, slug);
  const { bible } = context;
  const names = new Map(bible.canonicalEntities.map((entity) => [entity.id, entity.canonicalName]));
  const nameOf = (id: string) => names.get(id) ?? id;
  const items: BibleReviewItem[] = [];
  const entityHref = (id: string) => `/stories/${slug}/bible?entity=${id}`;

  for (const suggestion of context.duplicateSuggestions) items.push({
    id: `duplicate:${suggestion.id}`, kind: "duplicate", entityIds: [...suggestion.entityIds],
    title: `Possible duplicate: ${suggestion.entities[0].name} ↔ ${suggestion.entities[1].name}`,
    detail: `${Math.round(suggestion.confidence * 100)}% confidence · ${suggestion.reason}`,
    severity: suggestion.confidence >= 0.85 ? "warn" : "info",
    chapters: suggestion.supportingChapters, source: "duplicate-detection", lifecycle: "derived", status: "open",
    action: { label: "Review duplicate", href: `${entityHref(suggestion.entityIds[0])}&section=management` },
  });

  for (const collision of context.namingCollisions) items.push({
    id: `naming:${collision.id}`, kind: "naming", entityIds: collision.entities.map((entity) => entity.id),
    title: `Naming collision: ${collision.name}`,
    detail: collision.hasMergeRelationship ? `${collision.reason} The colliding records already share a merge relationship.` : collision.reason,
    severity: collision.hasMergeRelationship ? "info" : "warn",
    chapters: collision.chapters, source: "naming-collision-detection", lifecycle: "derived", status: "open",
    action: { label: "Compare entities", href: entityHref(collision.entities[0]!.id) },
  });

  for (const finding of context.findings) {
    items.push({
      id: `continuity:${finding.id}`, kind: "continuity", entityIds: finding.entityIds,
      title: finding.entityIds.map(nameOf).join(" · "),
      detail: finding.explanation,
      severity: finding.severity === "critical" ? "critical" : finding.severity === "warning" ? "warn" : "info",
      chapters: finding.chapters, source: "continuity", lifecycle: "stateful", status: finding.status === "open" ? "open" : "resolved",
      action: { label: "Review continuity", href: `/stories/${slug}/continuity?entity=${finding.entityIds[0]}` },
    });
  }

  for (const entity of bible.canonicalEntities) {
    if (hasActivePronunciation(entity.pronunciation) && entity.pronunciation?.needsReview) items.push({
      id: `pronunciation:${entity.id}`, kind: "pronunciation", entityIds: [entity.id],
      title: `Pronunciation review: ${entity.canonicalName}`,
      detail: "The active pronunciation configuration is marked for review.",
      severity: "warn", source: "pronunciation", lifecycle: "derived", status: "open",
      action: { label: "Open entity", href: entityHref(entity.id) },
    });
    if (context.pronunciationSuggestions[entity.id]) items.push({
      id: `pronunciation-suggestion:${entity.id}`, kind: "pronunciation", entityIds: [entity.id],
      title: `Pronunciation suggestion: ${entity.canonicalName}`,
      detail: "An AI pronunciation suggestion is awaiting an explicit decision; default provider pronunciation is in effect.",
      severity: "info", source: "pronunciation", lifecycle: "derived", status: "open",
      action: { label: "Review suggestion", href: entityHref(entity.id) },
    });
  }

  for (const [entityId, profile] of Object.entries(context.visualProfiles)) {
    const conflicts = (profile.conflicts ?? []).filter((conflict) => conflict.status === "needs_review");
    if (!conflicts.length) continue;
    items.push({
      id: `visual-profile:${entityId}`, kind: "visual-profile", entityIds: [entityId],
      title: `Visual Profile conflicts: ${nameOf(entityId)}`,
      detail: `${conflicts.length} field conflict${conflicts.length === 1 ? "" : "s"} between canonical text and visual canon need${conflicts.length === 1 ? "s" : ""} review.`,
      severity: "warn", source: "visual-canon", lifecycle: "derived", status: "open",
      action: { label: "Open entity", href: entityHref(entityId) },
    });
  }

  const staleExtractionChapters = await getStaleExtractionChapters(root, slug);
  if (staleExtractionChapters.length) items.push({
    id: "stale-extraction", kind: "stale-extraction",
    title: `${staleExtractionChapters.length} chapter${staleExtractionChapters.length === 1 ? " has" : "s have"} stale Story Bible extraction`,
    detail: "Extraction output no longer matches the current source. Canonical records remain available; regeneration is never started automatically.",
    severity: "warn", chapters: staleExtractionChapters, source: "extraction", lifecycle: "derived", status: "open",
    action: { label: "Open cleanup", href: `/stories/${slug}/bible?tab=cleanup` },
  });

  // No provider is passed: classifyEntityPersistence falls back to its
  // deterministic result, so this analysis is free and reproducible. The
  // review context's duplicate suggestions are reused for this revision.
  const analysis = await analyzeStoryBible(root, slug, { duplicateSuggestions: context.duplicateSuggestions });
  for (const recommendation of analysis.recommendations) {
    if (recommendation.recommendation === "keep_canonical") continue;
    items.push({
      id: `cleanup:${recommendation.id}`, kind: "cleanup", entityIds: [recommendation.entityId],
      title: `${recommendation.recommendation === "minor_reference" ? "Demote candidate" : recommendation.recommendation === "merge" ? "Merge candidate" : "Cleanup review"}: ${recommendation.canonicalName}`,
      detail: `${Math.round(recommendation.confidence * 100)}% confidence · ${recommendation.reason}${recommendation.protected ? ` Protected: ${recommendation.protectedReasons.join("; ")}` : ""}`,
      severity: recommendation.protected ? "info" : "warn",
      chapters: recommendation.supportingChapters, source: "analyzer", lifecycle: "derived", status: "open",
      action: { label: "Open cleanup", href: `/stories/${slug}/bible?tab=cleanup` },
    });
  }

  const openTotal = items.filter((item) => item.status === "open").length;
  const counts: Record<string, number> = {};
  for (const item of items) if (item.status === "open") counts[item.kind] = (counts[item.kind] ?? 0) + 1;
  return { items, openTotal, counts };
}

async function getBibleReviewDerived(root: string, slug: string): Promise<BibleReviewDerived> {
  const { value } = await cachedStoryRead(REVIEW_DERIVED_CACHE, root, slug, () => derivedReadFingerprint(root, slug), () => buildBibleReviewDerived(root, slug));
  return value;
}

/** Lightweight badge data: open review total and per-kind open counts. */
export async function getStoryBibleReviewSummary(root: string, slug: string) {
  slugSchema.parse(slug);
  const derived = await getBibleReviewDerived(root, slug);
  return { openTotal: derived.openTotal, counts: derived.counts };
}

/**
 * Unified derived review queue: aggregates existing issue sources into one
 * paginated list without copying anything into a second store. Only sources
 * with real resolution state (continuity) respond to the status filter.
 */
export async function getStoryBibleReview(root: string, slug: string, options: { kind?: z.infer<typeof bibleReviewKindSchema>; status?: z.infer<typeof bibleReviewStatusSchema>; entityId?: string; page: number; pageSize: number }) {
  const derived = await getBibleReviewDerived(root, slug);
  const items = derived.items;
  const openTotal = derived.openTotal;
  const status = options.status ?? "open";
  const statusItems = status === "all" ? items : items.filter((item) => item.status === status);
  const counts: Record<string, number> = {};
  for (const item of statusItems) counts[item.kind] = (counts[item.kind] ?? 0) + 1;
  let filtered = statusItems;
  if (options.kind) filtered = filtered.filter((item) => item.kind === options.kind);
  if (options.entityId) filtered = filtered.filter((item) => item.entityIds?.includes(options.entityId!));
  const pageSize = Math.min(100, Math.max(1, Math.floor(options.pageSize)));
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const page = Math.min(pages, Math.max(1, Math.floor(options.page)));
  return { items: filtered.slice((page - 1) * pageSize, page * pageSize), total: filtered.length, openTotal, page, pageSize, pages, counts };
}

export async function getMinorReferencesPage(
  root: string,
  slug: string,
  options: { page: number; pageSize: number; parentEntityId?: string; type?: string; query?: string },
) {
  const bible = await getStoryBible(root, slug);
  let refs = bible.minorReferences ?? [];
  if (options.parentEntityId) refs = refs.filter((item) => item.parentEntityId === options.parentEntityId);
  if (options.type && options.type !== "all") refs = refs.filter((item) => item.type === options.type);
  const query = options.query?.trim().toLowerCase();
  if (query) {
    refs = refs.filter((item) =>
      item.name.toLowerCase().includes(query) ||
      (item.originalName && item.originalName.toLowerCase().includes(query)) ||
      item.aliases.some((a) => a.toLowerCase().includes(query)),
    );
  }
  refs = [...refs].sort((a, b) => (b.lastSeenChapter ?? 0) - (a.lastSeenChapter ?? 0) || (b.occurrenceCount ?? 1) - (a.occurrenceCount ?? 1));
  const pageSize = Math.min(100, Math.max(1, Math.floor(options.pageSize)));
  const pages = Math.max(1, Math.ceil(refs.length / pageSize));
  const page = Math.min(pages, Math.max(1, Math.floor(options.page)));
  const parentNames = Object.fromEntries(bible.canonicalEntities.map((e) => [e.id, e.canonicalName]));
  return {
    items: refs.slice((page - 1) * pageSize, page * pageSize).map((r) => ({
      ...r,
      parentEntityName: r.parentEntityId ? parentNames[r.parentEntityId] : undefined,
    })),
    page,
    pageSize,
    pages,
    total: refs.length,
    counts: Object.fromEntries(["location", "item", "character", "organization", "ability", "concept", "other"].map((type) => [type, (bible.minorReferences ?? []).filter((item) => item.type === type).length])),
  };
}

export async function getStoryBibleAnalysis(root: string, slug: string) {
  return analyzeStoryBible(root, slug);
}

async function continuityReadContext(root: string, slug: string) {
  const { value } = await cachedStoryRead("continuity-read", root, slug, async () => {
    const paths = storyPaths(root, slug, 1);
    return `${await getStoryBibleReadRevision(root, slug)}:${await filesStampFingerprint([paths.continuityReview, paths.bible, paths.bibleManual, paths.bibleCanonicalManual])}`;
  }, async () => {
    const raw = await readJsonIfExists(storyPaths(root, slug, 1).continuityReview);
    const parsed = raw ? continuityReviewSchema.parse(raw) : continuityReviewSchema.parse({ version: 1, analyzedThroughChapter: 0, inputFingerprint: "none", updatedAt: new Date(0).toISOString(), findings: [] });
    const bible = await getStoryBible(root, slug);
    const activeIds = new Set(bible.canonicalEntities.map((item) => item.id));
    const findings = parsed.findings.filter((item) => item.entityIds.some((id) => activeIds.has(id)) && !(item.type === "identity_alias_ambiguity" && item.entityIds.length === 2 && bible.rejectedMergePairs.some(pair => pair.every(id => item.entityIds.includes(id)))));
    const names = new Map(bible.canonicalEntities.map((item) => [item.id, item.canonicalName]));
    const needsReanalysis = parsed.inputFingerprint !== continuityInputFingerprint(bible);
    const counts = { open: findings.filter((item) => item.status === "open").length, resolved: findings.filter((item) => item.status !== "open").length, dismissed: findings.filter((item) => item.status === "dismissed").length };
    return { parsed, findings, names, needsReanalysis, counts };
  });
  return value;
}

export async function getContinuitySummary(root: string, slug: string) {
  const startedAt = Date.now(); const context = await continuityReadContext(root, slug);
  logger.debug({ event: "continuity.summary", story: slug, durationMs: Date.now() - startedAt });
  return { counts: context.counts, analyzedThroughChapter: context.parsed.analyzedThroughChapter, needsReanalysis: context.needsReanalysis };
}

export async function getContinuityPage(root: string, slug: string, options: { status?: string; entity?: string; page: number; pageSize: number }) {
  const startedAt = Date.now(); const context = await continuityReadContext(root, slug);
  const filtered = context.findings.filter((item) => (!options.status || options.status === "all" || item.status === options.status) && (!options.entity || item.entityIds.includes(options.entity)));
  const pageSize = Math.min(100, Math.max(1, Math.floor(options.pageSize)));
  const total = filtered.length; const pages = Math.max(1, Math.ceil(total / pageSize)); const page = Math.min(Math.max(1, Math.floor(options.page)), pages);
  const items = filtered.slice((page - 1) * pageSize, page * pageSize);
  const names = Object.fromEntries([...new Set([...items.flatMap((item) => item.entityIds), ...(options.entity ? [options.entity] : [])])].map((id) => [id, context.names.get(id) ?? id]));
  logger.debug({ event: "continuity.page", story: slug, page, pageSize, total, durationMs: Date.now() - startedAt });
  return { items, page, pageSize, pages, total, counts: context.counts, analyzedThroughChapter: context.parsed.analyzedThroughChapter, needsReanalysis: context.needsReanalysis, names };
}

/** Compatibility shape for existing internal callers. */
export async function getContinuityReview(root: string, slug: string, status?: string) {
  const context = await continuityReadContext(root, slug);
  const findings = status && status !== "all" ? context.findings.filter((item) => item.status === status) : context.findings;
  const names = Object.fromEntries(context.names);
  return { ...context.parsed, findings, names, needsReanalysis: context.needsReanalysis, counts: { open: context.counts.open, resolved: context.counts.resolved } };
}

export const outputGroupSchema = z.enum(["chapterAudio", "audiobooks", "chapterVideos", "combinedVideos", "subtitles", "artwork", "summaryMedia"]);
export type OutputGroup = z.infer<typeof outputGroupSchema>;

async function getArtworkOutputIndex(root: string, slug: string) {
  const startedAt = Date.now();
  const result = await cachedStoryRead("artwork-output-index", root, slug, () => getArtworkOutputReadRevision(root, slug), async () => {
    const { numbers } = await loadChapterIndex(root, slug);
    const manifests = await mapLimit(numbers, 8, async (chapter) => {
      const raw = await readJsonIfExists<SceneManifest>(storyPaths(root, slug, chapter).scenesManifest);
      const parsed = raw ? sceneManifestSchema.safeParse(raw) : undefined;
      if (!parsed?.success) return [];
      return parsed.data.scenes.filter((scene) => scene.artwork.status === "complete")
        .map((scene) => ({ chapter, sceneId: scene.id, path: sceneImagePath(root, slug, chapter, scene.id) }));
    });
    const entries = manifests.flat();
    logger.debug({ event: "artwork_output.index_build", story: slug, totalArtwork: entries.length, durationMs: Date.now() - startedAt });
    return entries;
  });
  if (result.cacheHit) logger.debug({ event: "artwork_output.index_cache_hit", story: slug, totalArtwork: result.value.length, durationMs: Date.now() - startedAt });
  return result.value;
}

async function listChapterMusicExports(root: string, slug: string) {
  const directory = join(storyPaths(root, slug, 1).story, "exports");
  const names = await readdir(directory).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return [] as string[]; throw error; });
  return (await mapLimit(names.filter((name) => name.endsWith(".json") && name.includes("-bg-") && /-(audio|video)-bg-[a-f0-9]{12}\.(mp3|mp4)\.json$/.test(name)), 8, async (name) => {
    const raw = await readJsonIfExists(join(directory, name)).catch(() => undefined);
    const parsed = raw ? chapterMusicExportManifestSchema.safeParse(raw) : undefined;
    if (!parsed?.success || parsed.data.story !== slug) return undefined;
    const item = parsed.data; const path = chapterMusicExportPath(root, slug, item.chapter, item.kind, item.edition);
    return await fileFingerprint(path.output) === item.outputFingerprint ? item : undefined;
  })).filter((item): item is NonNullable<typeof item> => Boolean(item));
}

async function summaryOutputEntries(root: string, slug: string) {
  slugSchema.parse(slug);
  const directory = join(root, "stories", slug, "summaries");
  const files = await readdir(directory).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return [] as string[]; throw error; });
  const entries: Array<{ path: string; value: OutputValue }> = [];
  for (const name of files.filter((name) => /^sum_[a-f0-9-]{36}\.json$/.test(name))) {
    const parsed = summarySchema.safeParse(await readJsonIfExists(join(directory, name)).catch(() => undefined));
    if (!parsed.success || parsed.data.storyId !== slug || `${parsed.data.id}.json` !== name) continue;
    const summary = parsed.data, paths = summaryMediaPaths(root, slug, summary.id);
    const base = `/api/stories/${slug}/summaries/${summary.id}`;
    for (const kind of ["audio", "video"] as const) {
      const path = kind === "audio" ? paths.audio : join(paths.directory, "video.mp4");
      if (summary[kind]?.outputFingerprint && await fileFingerprint(path) === summary[kind]?.outputFingerprint) entries.push({ path, value: { id: `${summary.id}-${kind}`, group: "summaryMedia", title: summary.title, format: kind === "audio" ? "mp3" : "mp4", url: `${base}/export/${kind}`, downloadUrl: `${base}/export/${kind}?download=1` } });
    }
    for (const edition of await listSummaryMusicExports(root, slug, summary.id)) entries.push({ path: summaryMusicExportPath(root, slug, summary.id, edition.kind, edition.edition).output, value: { id: `${summary.id}-${edition.kind}-${edition.edition}`, group: "summaryMedia", title: summary.title, format: edition.kind === "audio" ? "mp3" : "mp4", createdAt: edition.createdAt, musicTitle: edition.musicTitle, url: edition.url, downloadUrl: edition.url } });
  }
  return entries;
}

export async function getOutputsSummary(root: string, slug: string) {
  const startedAt = Date.now();
  const [chapters, audio, video, artwork] = await Promise.all([getOverviewChapterRows(root, slug), getAudioSummary(root, slug), listCombinedVideoExports(root, slug), getArtworkOutputIndex(root, slug)]);
  const chapterMusic = await listChapterMusicExports(root, slug);
  const counts = { chapterAudio: chapters.filter((item) => item.audioAvailable).length + chapterMusic.filter((item) => item.kind === "audio").length, audiobooks: audio.exports.length,
    chapterVideos: chapters.filter((item) => item.videoAvailable).length + chapterMusic.filter((item) => item.kind === "video").length, combinedVideos: video.length,
    subtitles: chapters.filter((item) => item.subtitles === "complete").length * 2, artwork: artwork.length, summaryMedia: (await summaryOutputEntries(root, slug)).length };
  logger.debug({ event: "outputs.summary", story: slug, totalArtwork: artwork.length, durationMs: Date.now() - startedAt });
  return { counts };
}

export async function getOutputsPage(root: string, slug: string, group: OutputGroup, page: number, pageSize: number) {
  const startedAt = Date.now(); slugSchema.parse(slug);
  if (group === "summaryMedia") {
    const slice = mediaPage(await summaryOutputEntries(root, slug), page, pageSize);
    return { ...slice, items: await mapLimit(slice.items, 8, (entry) => outputItem(entry.path, entry.value)) };
  }
  if (group === "artwork") {
    const index = await getArtworkOutputIndex(root, slug);
    const slice = mediaPage(index, page, pageSize);
    const items = (await mapLimit(slice.items, 8, ({ chapter, sceneId, path }) => outputItem(path, { id: `artwork-${chapter}-${sceneId}`, group, chapter, format: "png", url: `/api/stories/${slug}/chapters/${chapter}/scenes/${sceneId}.png` }))).filter((item) => !item.missing);
    logger.debug({ event: "outputs.page", story: slug, group, page: slice.page, pageSize: slice.pageSize, total: slice.total, durationMs: Date.now() - startedAt });
    return { ...slice, items };
  }
  const chapters = await getOverviewChapterRows(root, slug);
  const entries: Array<{ path: string; fallbackPath?: string; value: OutputValue }> = [];
  if (group === "chapterAudio") for (const item of chapters) if (item.audioAvailable) {
    const paths = storyPaths(root, slug, item.chapter);
    entries.push({ path: paths.audio, fallbackPath: paths.audioRaw, value: { id: `chapter-audio-${item.chapter}`, group, chapter: item.chapter, format: "mp3", url: `/api/stories/${slug}/chapters/${item.chapter}/audio`, downloadUrl: `/api/stories/${slug}/chapters/${item.chapter}/audio?download=1` } });
  }
  if (group === "chapterVideos") for (const item of chapters) if (item.videoAvailable) entries.push({ path: storyPaths(root, slug, item.chapter).video, value: { id: `chapter-video-${item.chapter}`, group, chapter: item.chapter, format: "mp4", url: `/api/stories/${slug}/chapters/${item.chapter}/video`, downloadUrl: `/api/stories/${slug}/chapters/${item.chapter}/video?download=1` } });
  if (group === "chapterAudio" || group === "chapterVideos") for (const item of await listChapterMusicExports(root, slug)) if ((group === "chapterAudio" ? "audio" : "video") === item.kind) {
    const format = item.kind === "audio" ? "mp3" : "mp4";
    const url = `/api/stories/${slug}/chapters/${item.chapter}/${item.kind}-exports/${item.edition}.${format}`;
    entries.push({ path: chapterMusicExportPath(root, slug, item.chapter, item.kind, item.edition).output, value: { id: `chapter-${item.kind}-${item.fingerprint}`, group, chapter: item.chapter, format, createdAt: item.createdAt, durationSeconds: item.durationSeconds, musicTitle: item.music.title, url, downloadUrl: url } });
  }
  if (group === "subtitles") for (const item of chapters) if (item.subtitles === "complete") for (const format of ["srt", "vtt"] as const) entries.push({ path: format === "srt" ? storyPaths(root, slug, item.chapter).subtitlesSrt : storyPaths(root, slug, item.chapter).subtitlesVtt, value: { id: `subtitle-${format}-${item.chapter}`, group, chapter: item.chapter, format, url: `/api/stories/${slug}/chapters/${item.chapter}/subtitles.${format}`, downloadUrl: `/api/stories/${slug}/chapters/${item.chapter}/subtitles.${format}?download=1` } });
  if (group === "audiobooks") for (const item of (await getAudioSummary(root, slug)).exports) entries.push({ path: exportPaths(root, slug, item.from, item.to, item.format, item.edition).output, value: { id: `audiobook-${item.fingerprint}`, group, from: item.from, to: item.to, format: item.format, createdAt: item.createdAt, durationSeconds: item.durationSeconds, musicTitle: item.music?.title, url: item.downloadUrl, downloadUrl: item.downloadUrl } });
  if (group === "combinedVideos") for (const item of await listCombinedVideoExports(root, slug)) entries.push({ path: videoExportPaths(root, slug, item.from, item.to, item.edition).output, value: { id: `video-${item.fingerprint}`, group, from: item.from, to: item.to, format: "mp4", createdAt: item.createdAt, durationSeconds: item.durationSeconds, musicTitle: item.music?.title, url: item.downloadUrl, downloadUrl: item.downloadUrl } });
  const slice = mediaPage(entries, page, pageSize);
  const items = (await mapLimit(slice.items, 8, async (entry) => { const item = await outputItem(entry.path, entry.value); return item.missing && entry.fallbackPath ? outputItem(entry.fallbackPath, entry.value) : item; })).filter((item) => !item.missing);
  logger.debug({ event: "outputs.page", story: slug, group, page: slice.page, pageSize: slice.pageSize, total: slice.total, durationMs: Date.now() - startedAt });
  return { ...slice, items };
}

/** Compatibility read used by existing callers. The browser uses grouped pages. */
export async function getOutputsLibrary(root: string, slug: string) {
  const groups = outputGroupSchema.options;
  const pages = await mapLimit(groups, 2, async (group) => {
    const first = await getOutputsPage(root, slug, group, 1, 100);
    const rest = await mapLimit(Array.from({ length: first.pages - 1 }, (_, index) => index + 2), 2, (page) => getOutputsPage(root, slug, group, page, 100));
    return [first, ...rest].flatMap((page) => page.items);
  });
  return { items: pages.flat() };
}

type OutputValue = { title?: string; id: string; group: OutputGroup; format: string; url: string; downloadUrl?: string; chapter?: number; from?: number; to?: number; createdAt?: string; durationSeconds?: number; musicTitle?: string };
async function outputItem(path: string, value: OutputValue) { try { const info = await stat(path); return { ...value, bytes: info.size, createdAt: value.createdAt ?? info.mtime.toISOString(), missing: false }; } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ...value, bytes: 0, missing: true }; throw error; } }

export const settingsUpdateSchema = z.object({
  title: z.string().trim().min(1), author: z.string().trim().optional(), description: z.string().max(10_000).default(""), tags: z.array(z.string()).max(30).default([]), notes: z.string().max(20_000).default(""), sourceLanguage: z.string().trim().min(2), outputLanguage: z.string().trim().min(2),
  recentChapterSummaries: z.number().int().min(0).max(100),
  qaMode: z.enum(["production", "thorough"]).optional(),
  qaPolicy: qaPolicySchema.unwrap().optional(),
  narrationSettings: z.object({ profanityMode: z.enum(["preserve", "soften-strong"]), bleepStrongProfanity: z.boolean().default(false), includeChapterTitle: z.boolean().optional(), speechNormalization: z.enum(["automatic", "enabled", "disabled"]).default("automatic"), timeSpeechMode: z.enum(["natural_12h", "natural_24h", "preserve"]).default("natural_12h"), speechAbbreviations: z.record(z.string().trim().regex(/^[A-Za-z][A-Za-z0-9-]{0,29}$/), z.string().trim().min(1).max(120)).default({}), speechVocalizations: z.object({ mode: z.enum(["automatic", "preserve", "disabled"]).default("automatic"), fallback: z.enum(["safe_normalize", "omit_unsupported", "preserve"]).default("safe_normalize") }).default({ mode: "automatic", fallback: "safe_normalize" }) }).optional(),
  translation: stageModelConfigSchema,
  narration: stageModelConfigSchema,
  qa: stageModelConfigSchema,
  storyBible: stageModelConfigSchema.optional(),
  scenePlanner: stageModelConfigSchema.optional(),
  pipelineOverrides: z.record(z.string(), z.boolean()).optional(),
  tts: z.object({ provider: ttsProviderNameSchema.optional(), model: z.string().trim().min(1).optional(), referenceId: z.string().trim().optional(), secondaryReferenceId: z.string().trim().optional(),
    voiceMode: z.enum(["narrator-only", "same-voice-dialogue", "narrator-dialogue"]).optional(), deliveryIntensity: z.enum(["none", "restrained", "expressive"]).optional(), qualityGuard: z.boolean().optional(), qualityMode: z.enum(["off", "verify", "auto_repair"]).optional(), providerQualityGuard: z.boolean().optional(), speed: z.number().min(0.5).max(2),
    pronunciationDictionary: pronunciationDictionarySchema.optional(), sourceLanguagePronunciation: z.boolean().optional(),
    maxCharsPerRequest: z.number().int().min(500).max(20_000).optional(), maxQualityRetries: z.number().int().min(0).max(5).optional(), normalize: z.boolean().optional() }),
  audio: z.object({ loudnessTarget: z.number().min(-24).max(-12), truePeak: z.number().min(-6).max(-0.1), segmentGapSeconds: z.number().min(0).max(5),
    chapterGapSeconds: z.number().min(0).max(10), bitrate: z.enum(["64k", "96k", "128k", "160k", "192k", "256k", "320k"]), sampleRate: z.union([z.literal(32000), z.literal(44100), z.literal(48000)]) }).optional(),
  backgroundMusic: backgroundMusicSettingsSchema.optional(),
  subtitles: z.object({ maxCharactersPerLine: z.number().int().min(20).max(80), maxLines: z.number().int().min(1).max(3), minimumDurationSeconds: z.number().min(.4).max(5), maximumDurationSeconds: z.number().min(2).max(12) }).optional(),
  video: z.object({ width: z.number().int().min(640).max(3840), height: z.number().int().min(360).max(2160), fps: z.union([z.literal(24), z.literal(25), z.literal(30), z.literal(60)]), codec: z.literal("libx264"), quality: z.number().int().min(0).max(40), subtitleMode: z.enum(["none", "burn", "soft", "both"]), subtitleStyle: z.enum(["default", "large", "minimal"]), backgroundMode: z.enum(["cover", "gradient", "kenBurns"]), introDurationSeconds: z.number().min(0).max(10), resolution: videoResolutionSchema.optional() }).optional(),
  scenes: sceneSettingsSchema.refine(({ minimumDurationSeconds, maximumDurationSeconds }) => minimumDurationSeconds < maximumDurationSeconds, {
    message: "Minimum seconds per scene must be less than the maximum.",
    path: ["minimumDurationSeconds"],
  }).optional(), artwork: artworkSettingsSchema.optional(), referenceSheets: referenceSheetSettingsSchema.optional(),
}).strict();

export async function updateStorySettings(root: string, slug: string, input: unknown): Promise<Story> {
  slugSchema.parse(slug); const update = settingsUpdateSchema.parse(input); const paths = storyPaths(root, slug, 1);
  return withStoryLock(root, slug, "web settings update", async () => {
    const current = await loadStory(paths.storyConfig);
    // Resetting a category copies the complete studio routing, including effort.
    if (update.pipelineOverrides) {
      const defaults = await loadGlobalSettings(root, loadEnvironment());
      for (const key of ["translation", "narration", "qa", "storyBible", "scenePlanner"] as const) {
        if (update.pipelineOverrides[key] === false) update[key] = defaults[key];
      }
    }
    const artwork = { ...current.artwork, ...update.artwork };
    if (!imageModelCompatible(artwork.provider, artwork.model)) artwork.model = defaultImageModel(artwork.provider);
    const story = storySchema.parse({ ...current, title: update.title, author: update.author || undefined, description: update.description, tags: update.tags, notes: update.notes, sourceLanguage: update.sourceLanguage, outputLanguage: update.outputLanguage,
      context: { ...current.context, recentChapterSummaries: update.recentChapterSummaries },
      qaMode: update.qaMode ?? current.qaMode,
      qaPolicy: update.qaPolicy ?? current.qaPolicy,
      narrationSettings: update.narrationSettings ?? current.narrationSettings,
      audio: { ...current.audio, ...update.audio }, backgroundMusic: update.backgroundMusic ?? current.backgroundMusic, subtitles: { ...current.subtitles, ...update.subtitles }, video: { ...current.video, ...update.video }, scenes: { ...current.scenes, ...update.scenes }, artwork, referenceSheets: update.referenceSheets ?? current.referenceSheets,
      pipeline: {
        ...current.pipeline,
        translation: update.translation,
        narration: update.narration,
        qa: update.qa,
        storyBible: update.storyBible ?? current.pipeline.storyBible,
        scenePlanner: update.scenePlanner ?? current.pipeline.scenePlanner,
        tts: {
          ...current.pipeline.tts,
          provider: update.tts.provider ?? current.pipeline.tts.provider,
          model: update.tts.model ?? current.pipeline.tts.model,
          referenceId: update.tts.referenceId || undefined,
          secondaryReferenceId: update.tts.secondaryReferenceId || undefined,
          voiceMode: update.tts.voiceMode ?? current.pipeline.tts.voiceMode,
          deliveryIntensity: update.tts.deliveryIntensity ?? current.pipeline.tts.deliveryIntensity,
          qualityGuard: update.tts.qualityGuard ?? current.pipeline.tts.qualityGuard,
          qualityMode: update.tts.qualityMode ?? current.pipeline.tts.qualityMode,
          providerQualityGuard: update.tts.providerQualityGuard ?? current.pipeline.tts.providerQualityGuard,
          speed: update.tts.speed,
          pronunciationDictionary: update.tts.pronunciationDictionary ?? current.pipeline.tts.pronunciationDictionary,
          sourceLanguagePronunciation: update.tts.sourceLanguagePronunciation ?? current.pipeline.tts.sourceLanguagePronunciation,
          maxCharsPerRequest: update.tts.maxCharsPerRequest ?? current.pipeline.tts.maxCharsPerRequest,
          maxQualityRetries: update.tts.maxQualityRetries ?? current.pipeline.tts.maxQualityRetries,
          normalize: update.tts.normalize ?? current.pipeline.tts.normalize,
        },
      },
      pipelineOverrides: { ...(current.pipelineOverrides ?? {}), ...(update.pipelineOverrides ?? {}) },
    });
    await invalidateStoryForConfigChange(root, slug, current, story); await atomicWriteJson(paths.storyConfig, story); await atomicWriteJson(paths.pipelineConfig, story.pipeline); await invalidateChapterStatusDerivedReads(root, slug); return story;
  });
}

const CHAPTER_STATUS_CACHE = "chapter_status";
const CHAPTER_OVERVIEW_CACHE = "chapter_status_overview";
const chapterSummaryCache = new Map<string, { stamp: string; row: ChapterSummary }>();
export async function invalidateChapterStatusDerivedReads(root: string, slug: string) {
  const startedAt = Date.now();
  invalidateCatalogCache(root, slug);
  invalidateStoryReadCache(root, slug, CHAPTER_STATUS_CACHE);
  invalidateStoryReadCache(root, slug, CHAPTER_OVERVIEW_CACHE);
  await bumpChapterStatusReadRevision(root, slug);
  logger.debug({ event: "chapter_status.revision_invalidation", story: slug, durationMs: Date.now() - startedAt });
}

async function getChapterStatusProjection(root: string, slug: string, mode: "overview" | "full" = "full"): Promise<ChapterStatusProjection> {
  slugSchema.parse(slug);
  const startedAt = Date.now();
  const { value, cacheHit } = await cachedStoryRead(mode === "full" ? CHAPTER_STATUS_CACHE : CHAPTER_OVERVIEW_CACHE, root, slug,
    async () => {
      const [revision, sourceStamp] = await Promise.all([
        getChapterStatusReadRevision(root, slug),
        fileStamp(storyPaths(root, slug, 1).sourceManifest),
      ]);
      return `${revision}:${sourceStamp}`;
    }, async () => {
      const buildStartedAt = Date.now();
      const index = await loadChapterIndex(root, slug);
      const rows = await loadSummaries(root, slug, index.numbers, index, mode);
      logger.debug({ event: "chapter_status.full_build", story: slug, durationMs: Date.now() - buildStartedAt, chapters: rows.length, mode });
      const aggregates = { total: rows.length, scenePlanningComplete: 0, artworkComplete: 0 };
      const byChapter = new Map<number, ChapterSummary>();
      for (const row of rows) {
        byChapter.set(row.chapter, row);
        if (row.scenePlanning === "complete") aggregates.scenePlanningComplete++;
        if (row.artwork === "complete") aggregates.artworkComplete++;
      }
      return { index, rows, byChapter, aggregates };
    });
  logger.debug({ event: "chapter_status.read_model", story: slug, cacheHit, durationMs: Date.now() - startedAt, chapters: value.rows.length });
  return value;
}

async function getOverviewChapterRows(root: string, slug: string): Promise<ChapterSummary[]> {
  return (await getChapterStatusProjection(root, slug, "overview")).rows;
}

export async function getChapterStatusReadModel(root: string, slug: string): Promise<ChapterSummary[]> {
  return (await getChapterStatusProjection(root, slug)).rows;
}

export async function getChapterStatusRow(root: string, slug: string, chapter: number): Promise<ChapterSummary | undefined> {
  return (await getChapterStatusProjection(root, slug)).byChapter.get(chapter);
}

export async function getChapterStatusAggregates(root: string, slug: string): Promise<ChapterStatusProjection["aggregates"]> {
  return (await getChapterStatusProjection(root, slug)).aggregates;
}

export const loadChapterSummaries = getChapterStatusReadModel;

function countQa(chapters: ChapterSummary[]) {
  return { pass: chapters.filter((item) => item.qa === "pass").length, warn: chapters.filter((item) => item.qa === "warn").length, fail: chapters.filter((item) => item.qa === "fail").length };
}

type ChapterIndex = { numbers: number[]; titles: Map<number, string | undefined>; manifest?: SourceManifest; manifestByChapter: Map<number, SourceManifest["chapters"][number]> };

async function loadCatalogSourceManifest(root: string, slug: string): Promise<ChapterIndex | undefined> {
  const paths = storyPaths(root, slug, 1);
  const { value } = await cachedStoryRead("catalog-chapter-manifest", root, slug,
    () => fileStamp(paths.sourceManifest), async () => {
      const raw = await readJsonIfExists(paths.sourceManifest);
      const parsed = raw ? sourceManifestSchema.safeParse(raw) : undefined;
      if (!parsed?.success) return undefined;
      const manifest = parsed.data;
      const manifestByChapter = new Map(manifest.chapters.map((item) => [item.chapter, item]));
      const titles = new Map(manifest.chapters.map((item) => [item.chapter, item.ref.originalTitle]));
      return { numbers: [...manifestByChapter.keys()].sort((a, b) => a - b), titles, manifest, manifestByChapter };
    });
  return value;
}

async function loadChapterIndex(root: string, slug: string): Promise<ChapterIndex> {
  const index = await loadCatalogSourceManifest(root, slug);
  if (index) return index;
  const paths = storyPaths(root, slug, 1);
  const numbers = new Set<number>();
  try {
    for (const entry of await readdir(join(paths.story, "chapters"), { withFileTypes: true })) {
      if (entry.isDirectory() && /^\d+$/.test(entry.name)) numbers.add(Number(entry.name));
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return { numbers: [...numbers].sort((a, b) => a - b), titles: new Map(), manifestByChapter: new Map() };
}

function isInvalidCatalogQaInput(error: unknown): error is Error {
  return error instanceof QaPrerequisiteError || error instanceof SyntaxError || error instanceof z.ZodError;
}

async function readCatalogChapterRecord<T>(path: string, schema: z.ZodType<T>, slug: string, chapter: number): Promise<T | undefined> {
  try {
    const raw = await readJsonIfExists(path);
    if (raw === undefined) return undefined;
    const parsed = schema.safeParse(raw);
    if (parsed.success) return parsed.data;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  logger.warn({ event: "chapter.catalog_record_invalid", story: slug, chapter, file: basename(path) });
  return undefined;
}

async function loadSummaries(root: string, slug: string, numbers: number[], index: ChapterIndex, mode: "overview" | "full" = "full"): Promise<ChapterSummary[]> {
  if (!numbers.length) return [];
  // Overview consumers use the saved QA result. Detailed rows also verify
  // that result against current text, context, and story-level QA inputs.
  const story = mode === "full" ? await loadStory(storyPaths(root, slug, 1).storyConfig).catch(() => undefined) : undefined;
  const qaDeterministicDeps = story ? await loadQaDeterministicDependencies(root, slug).catch((error) => {
    if (!isInvalidCatalogQaInput(error)) throw error;
    logger.warn({ event: "chapter.catalog_qa_dependencies_invalid", story: slug, error: error.name });
    return null;
  }) : undefined;
  const sharedStamp = mode === "full" ? fingerprint({
    story, qaDeterministicDeps,
    files: await filesStampFingerprint([storyPaths(root, slug, 1).sourceManifest, identityRevealPath(root, slug)]),
  }) : undefined;
  return mapLimit(numbers, 16, async (chapter) => {
    const chapterPaths = storyPaths(root, slug, chapter);
    const cacheKey = `${root}\0${slug}\0${chapter}`;
    const artifactPaths = [chapterPaths.english, chapterPaths.narration, chapterPaths.audio,
      chapterPaths.audioRaw, chapterPaths.video, chapterPaths.subtitlesSrt];
    let stamp: string | undefined;
    let artifacts: boolean[];
    if (mode === "full") {
      const fileStamps = await Promise.all([chapterPaths.chapterMeta, chapterPaths.qa, chapterPaths.original,
        chapterPaths.storyContext, ...artifactPaths].map(fileStamp));
      stamp = fingerprint({ sharedStamp, source: index.manifestByChapter.get(chapter)?.contentFingerprint ?? index.manifestByChapter.get(chapter)?.fingerprint,
        files: fileStamps });
      const cached = chapterSummaryCache.get(cacheKey);
      if (cached?.stamp === stamp) return cached.row;
      artifacts = fileStamps.slice(4).map((value) => value !== "-");
    } else {
      artifacts = await Promise.all(artifactPaths.map(exists));
    }
    const [metadata, savedQa] = await Promise.all([
      readCatalogChapterRecord(chapterPaths.chapterMeta, chapterSchema, slug, chapter),
      readCatalogChapterRecord(chapterPaths.qa, qaStateSchema, slug, chapter),
    ]);
    const fresh = isCurrent(metadata, index.manifestByChapter.get(chapter), Boolean(index.manifest));
    const qa = savedQa ? migrateQaState(savedQa, { chapter }) : undefined;
    // Issue lists are open findings only: resolved (fixed/dismissed) and
    // obsolete findings keep their evidence in qa.json but never count here.
    const qaIssues: QaResult["issues"] | undefined = mode === "full" && qa ? openFindings(qa).map(({ category, severity, message, evidence }) => ({ category, severity, message, evidence })) : undefined;
    // Authoritative QA freshness: the recorded dependency fingerprint must
    // match the current effective one; anything else needs a recheck.
    const qaFreshness = story && qa && qaDeterministicDeps !== null
      ? await deriveChapterQaFreshness(root, story, chapter, metadata?.stages.qa, qaDeterministicDeps) : undefined;
    const qaStats = mode === "full" && qa ? qaFindingStats(qa, qaFreshness?.currentFingerprint) : undefined;
    const qaStage = metadata?.stages.qa.status ?? "pending";
    const tts = fresh ? metadata?.stages.tts.status ?? "pending" : "pending";
    const audioMastering = fresh ? metadata?.stages.audioMastering.status ?? "pending" : "pending"; const continuity = fresh ? metadata?.stages.continuity.status ?? "pending" : "pending"; const alignment = fresh ? metadata?.stages.alignment.status ?? "pending" : "pending"; const subtitles = fresh ? metadata?.stages.subtitles.status ?? "pending" : "pending"; const scenePlanning = fresh ? metadata?.stages.scenePlanning.status ?? "pending" : "pending"; const artwork = fresh ? metadata?.stages.artwork.status ?? "pending" : "pending"; const video = fresh ? metadata?.stages.video.status ?? "pending" : "pending";
    const [translationFileExists, narrationFileExists, audioFileExists, rawAudioFileExists, videoFileExists, subtitleFileExists] = artifacts;
    const audioAvailable = audioFileExists || rawAudioFileExists;
    const audioStale = audioAvailable && (audioMastering !== "complete" || !audioFileExists);
    const videoStale = videoFileExists && video !== "complete";
    const translationStatus = fresh && metadata?.stages.translation.status === "complete" ? "complete" : translationFileExists ? "stale" : "pending";
    const narrationStatus = fresh && metadata?.stages.narration.status === "complete" ? "complete" : narrationFileExists ? "stale" : "pending";
    const audioMasteringStatus = fresh && metadata?.stages.audioMastering.status === "complete" ? "complete" : audioAvailable ? "stale" : metadata?.stages.audioMastering.status ?? "pending";
    const videoStatus = fresh && metadata?.stages.video.status === "complete" ? "complete" : videoFileExists ? "stale" : metadata?.stages.video.status ?? "pending";
    const row: ChapterSummary = { chapter, originalTitle: metadata?.originalTitle ?? index.titles.get(chapter), translation: translationStatus,
      narration: narrationStatus, storyBible: !fresh && metadata?.stages.storyBible.status === "complete" ? "stale" : metadata?.stages.storyBible.status ?? "pending", qa: qa?.status,
      qaScore: qa?.score, qaIssues, qaStale: Boolean(qa) && (qaDeterministicDeps === null || (qaFreshness ? qaFreshness.freshness !== "current" : !fresh || metadata?.stages.qa.status !== "complete")), qaNeedsVerification: qaStats?.needsVerification, qaStage, tts, audioMastering: audioMasteringStatus, continuity, alignment, subtitles, subtitlesAvailable: subtitleFileExists, subtitlesStale: subtitleFileExists && (!fresh || subtitles !== "complete"), scenePlanning, artwork,
      hasScenePlan: Boolean(metadata?.scenes?.total || metadata?.stages.scenePlanning.outputFingerprint),
      hasSceneArtwork: Boolean(metadata?.scenes?.generated || metadata?.stages.artwork.outputFingerprint), video: videoStatus,
      durationSeconds: audioAvailable ? metadata?.audio?.durationSeconds : undefined,
      audioAvailable, audioStale, videoAvailable: videoFileExists, videoStale };
    if (stamp !== undefined) chapterSummaryCache.set(cacheKey, { stamp, row });
    return row;
  });
}

export async function getAudioSummary(root: string, slug: string) {
  const startedAt = Date.now();
  slugSchema.parse(slug); const story = await loadStory(storyPaths(root, slug, 1).storyConfig); const chapters = await getOverviewChapterRows(root, slug);
  const exportsDirectory = join(storyPaths(root, slug, 1).story, "exports"); let names: string[] = [];
  try { names = (await readdir(exportsDirectory)).filter((name) => isVisibleManifest(name, ".json")); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const exports = (await mapLimit(names, 8, async (name) => {
    const path = join(exportsDirectory, name);
    // An interrupted external tool or a manually copied media file can leave a
    // binary/non-JSON file with a manifest extension. One bad export must not
    // prevent the Audio workspace from listing every healthy chapter and export.
    const raw = await readJsonIfExists(path).catch((error) => {
      logger.warn({ event: "audio.export_manifest_ignored", story: slug, manifest: name, error: error instanceof Error ? error.message : String(error) }, "Ignoring unreadable audiobook export manifest");
      return undefined;
    });
    const parsed = raw ? exportManifestSchema.safeParse(raw) : undefined;
    if (!parsed?.success || parsed.data.story !== slug || !(await intactAudioExport(root, slug, parsed.data))) return undefined;
    const { output: _output, ...manifest } = parsed.data;
    return { ...manifest, downloadUrl: `/api/stories/${slug}/exports/${parsed.data.from}-${parsed.data.to}${parsed.data.edition ? `-${parsed.data.edition}` : ""}.${parsed.data.format}` };
  }))
    .filter((item): item is NonNullable<typeof item> => Boolean(item)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const available = chapters.filter((item) => item.audioAvailable);
  const current = available.filter((item) => !item.audioStale);
  const summary = { settings: story.audio, backgroundMusic: story.backgroundMusic, minChapter: chapters[0]?.chapter, maxChapter: chapters.at(-1)?.chapter, counts: { total: chapters.length, mastered: available.length, current: current.length, stale: available.length - current.length },
    totalDurationSeconds: available.reduce((sum, item) => sum + (item.durationSeconds ?? 0), 0) + story.audio.chapterGapSeconds * Math.max(0, available.filter((item) => (item.durationSeconds ?? 0) > 0).length - 1), exports };
  logger.debug({ event: "audio.summary", story: slug, durationMs: Date.now() - startedAt, total: chapters.length });
  return summary;
}

export async function getVideoSummary(root: string, slug: string) {
  const startedAt = Date.now();
  slugSchema.parse(slug); const story = await loadStory(storyPaths(root, slug, 1).storyConfig); const chapters = await getOverviewChapterRows(root, slug); const storyRoot = storyPaths(root, slug, 1).story;
  const [cover, exports] = await Promise.all([
    Promise.all(["cover.jpg", "cover.jpeg", "cover.png"].map(async (name) => await exists(join(storyRoot, name)) ? name : undefined)).then((covers) => covers.find(Boolean)),
    listCombinedVideoExports(root, slug),
  ]);
  const summary = { minChapter: chapters[0]?.chapter, maxChapter: chapters.at(-1)?.chapter, settings: story.video, backgroundMusic: story.backgroundMusic, subtitleSettings: story.subtitles, background: { coverAvailable: Boolean(cover), coverName: cover, effectiveMode: story.video.backgroundMode === "gradient" || !cover ? "fallback" : story.video.backgroundMode }, counts: { total: chapters.length, mastered: chapters.filter((item) => item.audioAvailable || item.audioMastering === "complete").length, subtitles: chapters.filter((item) => item.subtitles === "complete").length, videos: chapters.filter((item) => item.video === "complete").length }, exports };
  logger.debug({ event: "video.summary", story: slug, durationMs: Date.now() - startedAt, total: chapters.length });
  return summary;
}

function mediaPage<T>(rows: T[], pageInput: number, sizeInput: number) {
  const pageSize = Math.min(100, Math.max(1, Math.floor(sizeInput)));
  const total = rows.length; const pages = Math.max(1, Math.ceil(total / pageSize)); const page = Math.min(Math.max(1, Math.floor(pageInput)), pages);
  return { items: rows.slice((page - 1) * pageSize, page * pageSize), page, pageSize, pages, total };
}

export async function getAudioChapterPage(root: string, slug: string, page: number, pageSize: number) {
  const startedAt = Date.now(); const chapters = await getOverviewChapterRows(root, slug);
  const result = mediaPage(chapters, page, pageSize);
  const items = result.items.map(({ chapter, originalTitle, audioMastering, durationSeconds, audioAvailable, audioStale }) => ({ chapter, title: originalTitle, status: audioStale ? "stale" : audioMastering, durationSeconds, audioAvailable, audioStale }));
  logger.debug({ event: "audio.page", story: slug, page: result.page, pageSize: result.pageSize, total: result.total, durationMs: Date.now() - startedAt });
  return { ...result, items };
}

export async function getVideoChapterPage(root: string, slug: string, page: number, pageSize: number) {
  const startedAt = Date.now(); const chapters = await getOverviewChapterRows(root, slug);
  const result = mediaPage(chapters, page, pageSize);
  const items = result.items.map((item) => ({ chapter: item.chapter, title: item.originalTitle, durationSeconds: item.durationSeconds, subtitleStatus: item.subtitles, videoStatus: item.video, videoAvailable: item.videoAvailable, videoStale: item.videoStale }));
  logger.debug({ event: "video.page", story: slug, page: result.page, pageSize: result.pageSize, total: result.total, durationMs: Date.now() - startedAt });
  return { ...result, items };
}

/** Compatibility shape for internal callers; media pages use summary and page endpoints. */
export async function getAudioDashboard(root: string, slug: string) {
  const [summary, page] = await Promise.all([getAudioSummary(root, slug), getOverviewChapterRows(root, slug)]);
  return { ...summary, chapters: page.map(({ chapter, originalTitle, audioMastering, durationSeconds, audioAvailable, audioStale }) => ({ chapter, title: originalTitle, status: audioStale ? "stale" : audioMastering, durationSeconds, audioAvailable, audioStale })) };
}
export async function getVideoDashboard(root: string, slug: string) {
  const [summary, page] = await Promise.all([getVideoSummary(root, slug), getOverviewChapterRows(root, slug)]);
  return { ...summary, chapters: page.map((item) => ({ chapter: item.chapter, title: item.originalTitle, durationSeconds: item.durationSeconds, subtitleStatus: item.subtitles, videoStatus: item.video, videoAvailable: item.videoAvailable, videoStale: item.videoStale })) };
}

export async function getVisualProfiles(root: string, slug: string) {
  slugSchema.parse(slug);
  const profiles = await loadVisualProfiles(root, slug);
  return Object.values(profiles);
}

export async function getVisualProfile(root: string, slug: string, entityId: string) {
  slugSchema.parse(slug);
  return await loadSingleVisualProfile(root, slug, entityId);
}

export async function getArtDirection(root: string, slug: string) {
  slugSchema.parse(slug);
  return await loadStoryArtDirection(root, slug);
}

export async function getScenesIndex(root: string, slug: string) {
  const startedAt = Date.now();
  slugSchema.parse(slug);
  const env = loadEnvironment();
  const [story, chapterStatus, globalDefaults, artDirection, { value: visualProfiles }] = await Promise.all([
    loadStory(storyPaths(root, slug, 1).storyConfig),
    getChapterStatusProjection(root, slug, "overview"),
    loadGlobalSettings(root, env).catch(() => undefined),
    loadStoryArtDirection(root, slug),
    cachedStoryRead("scenes-profiles", root, slug, () => fileStamp(storyPaths(root, slug, 1).visualProfiles), () => loadVisualProfiles(root, slug)),
  ]);
  const chapters = chapterStatus.rows;
  const scenePlannerRouting = resolveModelRouting({
    stage: "scenePlanner",
    story,
    globalSettings: globalDefaults,
    env,
    requiredCapability: "structured_output",
  });
  logger.debug({ event: "scenes.index", story: slug, durationMs: Date.now() - startedAt });
  return {
    settings: story.scenes,
    artwork: story.artwork,
    artworkRouting: {
      provider: story.artwork.provider,
      model: story.artwork.model,
      availableProviders: Object.entries(IMAGE_PROVIDER_CATALOG).map(([name, entry]) => ({
        name,
        models: entry.models,
        defaultModel: entry.defaultModel,
      })),
    },
    resolvedBehavior: resolvedArtworkBehavior(story),
    planner: story.pipeline.scenePlanner,
    scenePlannerRouting,
    selectedChapter: chapters[0]?.chapter,
    videoSubtitleMode: story.video.subtitleMode,
    chapters: chapters.map((item) => ({
      chapter: item.chapter,
      title: item.originalTitle,
      durationSeconds: item.durationSeconds,
      audioMastering: item.audioMastering,
      audioAvailable: item.audioAvailable,
      audioStale: item.audioStale,
      subtitleStatus: item.subtitles,
      subtitlesAvailable: item.subtitlesAvailable,
      subtitlesStale: item.subtitlesStale,
      videoStatus: item.video,
      videoAvailable: item.videoAvailable,
      videoStale: item.videoStale,
      hasScenePlan: item.hasScenePlan, hasSceneArtwork: item.hasSceneArtwork,
      sceneStatus: item.scenePlanning,
      artworkStatus: item.artwork,
    })),
    counts: {
      chapters: chapterStatus.aggregates.total,
      planned: chapterStatus.aggregates.scenePlanningComplete,
      artworkReady: chapterStatus.aggregates.artworkComplete,
    },
    manifest: undefined,
    previousHandoff: undefined,
    artDirection,
    visualProfiles: Object.values(visualProfiles),
  };
}

export async function getScenesChapter(root: string, slug: string, chapter: number) {
  const startedAt = Date.now();
  slugSchema.parse(slug);
  if (!Number.isSafeInteger(chapter) || chapter < 1) throw new Error(`Chapter ${chapter} was not found`);
  const chapterPaths = storyPaths(root, slug, chapter);
  if (!(await exists(chapterPaths.chapterMeta)) && !(await exists(chapterPaths.original)) && !(await exists(chapterPaths.scenesManifest))) throw new Error(`Chapter ${chapter} was not found`);
  const chapterNumber = chapter;
  let manifest:
    | (Omit<SceneManifest, "scenes"> & {
        scenes: Array<
          Omit<SceneManifest["scenes"][number], "artwork"> & {
            imageUrl?: string;
            continuity?: {
              startState: ResolvedSceneContinuity["startState"];
              changes?: ResolvedSceneContinuity["changes"];
              endState: ResolvedSceneContinuity["endState"];
              referenceDecision?: ResolvedSceneContinuity["referenceDecision"];
              manualOverride?: ResolvedSceneContinuity["manualOverride"];
            };
            artwork: Omit<SceneManifest["scenes"][number]["artwork"], "versions"> & {
              versions: Array<
                Omit<SceneManifest["scenes"][number]["artwork"]["versions"][number], "original"> & {
                  imageUrl?: string;
                  original?: { width: number; height: number };
                  production?: { width: number; height: number; upscaled: boolean; engine?: string };
                }
              >;
            };
          }
        >;
      })
    | undefined;

  let previousHandoff:
    | { chapter: number; sceneId: string; stateFingerprint: string; hasApprovedArtwork: boolean; usedAsReference: boolean; origin: string }
    | undefined;

  if (chapterNumber !== undefined) {
    const raw = await readJsonIfExists<SceneManifest>(storyPaths(root, slug, chapterNumber).scenesManifest);
    const parsed = raw ? sceneManifestSchema.safeParse(raw) : undefined;
    if (parsed?.success) {
      const visualProfiles = (await cachedStoryRead("scenes-profiles", root, slug, () => fileStamp(storyPaths(root, slug, 1).visualProfiles), () => loadVisualProfiles(root, slug))).value;
      const bible = await cachedStoryRead("scenes-bible", root, slug, async () => {
        const paths = storyPaths(root, slug, 1);
        return `${await getStoryBibleReadRevision(root, slug)}:${await filesStampFingerprint([paths.bible, paths.bibleManual, paths.bibleCanonicalManual])}`;
      }, () => getStoryBible(root, slug)).then((result) => result.value).catch(() => undefined);
      // Recompute-on-read visual continuity for the loaded chapter (bounded:
      // manifest deltas + previous handoff + manual overlay).
      const continuity = await resolveChapterVisualContinuity({
        root,
        slug,
        chapter: chapterNumber,
        manifest: parsed.data,
        identities: bible ? continuityCanonicalEntities(bible.canonicalEntities, visualProfiles) : undefined,
        contentFingerprints: Object.fromEntries(parsed.data.scenes.map((scene) => [scene.id, sceneContentFingerprint(scene)])),
      });
      const continuityByScene = new Map(continuity.resolved.perScene.map((entry) => [entry.sceneId, entry]));
      const resolvedByName = new Map([...new Set(parsed.data.scenes.flatMap((scene) => scene.characters ?? []))].map((name) => [name, resolveSceneVisualEntity(name, bible?.canonicalEntities ?? [], visualProfiles)]));
      const scenes = await mapLimit(parsed.data.scenes, 8, async (scene) => {
        const hasMain =
          scene.artwork.status === "complete" &&
          (await exists(sceneImagePath(root, slug, chapterNumber, scene.id)));
        const versions = await mapLimit(scene.artwork.versions ?? [], 8, async (v) => {
          const vPath = sceneVersionImagePath(root, slug, chapterNumber, scene.id, v.versionNumber);
          const vExists = await exists(vPath);
          return {
            ...v,
            original: v.original ? { width: v.original.width, height: v.original.height } : undefined,
            production:
              v.upscale?.status === "applied" && v.upscale.finalDimensions
                ? { width: v.upscale.finalDimensions.width, height: v.upscale.finalDimensions.height, upscaled: true, engine: v.upscale.engine }
                : v.original
                  ? { width: v.original.width, height: v.original.height, upscaled: false }
                  : undefined,
            imageUrl:
              vExists || hasMain
                ? `/api/stories/${slug}/chapters/${chapterNumber}/scenes/${scene.id}/versions/${v.id}.png`
                : undefined,
          };
        });
        const resolvedCharacters = (scene.characters ?? []).map((charName) => resolvedByName.get(charName)!);
        const continuityEntry = continuityByScene.get(scene.id);
        return {
          ...scene,
          contentFingerprint: sceneContentFingerprint(scene), editFingerprint: sceneEditFingerprint(scene),
          resolvedCharacters,
          imageUrl: hasMain
            ? `/api/stories/${slug}/chapters/${chapterNumber}/scenes/${scene.id}.png`
            : undefined,
          continuity: continuityEntry
            ? {
                startState: continuityEntry.startState,
                changes: continuityEntry.changes,
                endState: continuityEntry.endState,
                referenceDecision: continuityEntry.referenceDecision,
                manualOverride: continuityEntry.manualOverride,
              }
            : undefined,
          artwork: {
            ...scene.artwork,
            versions,
          },
        };
      });
      if (continuity.previous) {
        const firstDecision = continuity.resolved.perScene[0]?.referenceDecision;
        previousHandoff = {
          chapter: continuity.previous.chapter,
          sceneId: continuity.previous.sceneId,
          stateFingerprint: continuity.previous.stateFingerprint,
          hasApprovedArtwork: Boolean(continuity.previous.referenceArtwork),
          usedAsReference: firstDecision?.kind === "previous-chapter" && firstDecision.used,
          origin: continuity.previous.origin,
        };
      }
      manifest = { ...parsed.data, scenes };
    }
  }

  logger.debug({ event: "scenes.chapter", story: slug, chapter, durationMs: Date.now() - startedAt });
  return { selectedChapter: chapter, manifest, previousHandoff };
}

export async function getScenesIndexRow(root: string, slug: string, chapter: number) {
  slugSchema.parse(slug);
  const chapterStatus = await getChapterStatusProjection(root, slug, "overview");
  const item = chapterStatus.byChapter.get(chapter);
  if (!item) throw new Error(`Chapter ${chapter} was not found`);
  return { row: { chapter: item.chapter, title: item.originalTitle, durationSeconds: item.durationSeconds,
    audioMastering: item.audioMastering, audioAvailable: item.audioAvailable, audioStale: item.audioStale,
    subtitleStatus: item.subtitles, subtitlesAvailable: item.subtitlesAvailable, subtitlesStale: item.subtitlesStale,
    videoStatus: item.video, videoAvailable: item.videoAvailable, videoStale: item.videoStale,
    hasScenePlan: item.hasScenePlan, hasSceneArtwork: item.hasSceneArtwork,
      sceneStatus: item.scenePlanning, artworkStatus: item.artwork },
    counts: { chapters: chapterStatus.aggregates.total, planned: chapterStatus.aggregates.scenePlanningComplete,
      artworkReady: chapterStatus.aggregates.artworkComplete } };
}

/** Compatibility read for older callers. Browser workspace uses separate endpoints. */
export async function getScenesDashboard(root: string, slug: string, selectedChapter?: number) {
  const index = await getScenesIndex(root, slug);
  const chapter = selectedChapter ?? index.selectedChapter;
  if (chapter === undefined) return index;
  if (!index.chapters.some((item) => item.chapter === chapter)) throw new Error(`Chapter ${chapter} was not found`);
  return { ...index, ...await getScenesChapter(root, slug, chapter) };
}

/** Pre-generation resolution behavior estimate, derived only from catalog
 * native tiers for the current provider/model/aspect — never a promise of
 * exact dimensions before generation. */
function resolvedArtworkBehavior(story: Story) {
  const settings = story.artwork;
  const target = resolveTargetDimensions(settings.outputResolution, settings.aspectRatio);
  const estimate = estimateNativeDimensions(
    imageNativeTiers(settings.provider, settings.aspectRatio, settings.model, settings.size),
    qualityTierIndex(settings.quality)
  );
  const nativeEstimate = estimate ? `${estimate.width}x${estimate.height} (${estimate.label})` : undefined;
  if (settings.upscaling === "off") return { nativeEstimate, target, upscaling: "off" as const };
  if (!target || !estimate) return { nativeEstimate, target, upscaling: "unknown" as const };
  const plan = planResolution({
    requested: settings.outputResolution,
    aspectRatio: settings.aspectRatio,
    upscaling: settings.upscaling,
    nativeEstimate: estimate,
  });
  return { nativeEstimate, target, upscaling: plan.upscaleRequired ? ("required" as const) : ("not-required" as const) };
}

export function publicProductionManifest(manifest: ProductionManifest, slug: string): ProductionManifest {
  const exports: Record<string, string> = {};
  if (manifest.summary.exports.audiobook) exports.audiobook = `/api/stories/${slug}/exports/${manifest.selection.from}-${manifest.selection.to}.${manifest.options.audiobookFormat}`;
  if (manifest.summary.exports.video) exports.video = `/api/stories/${slug}/video-exports/${manifest.selection.from}-${manifest.selection.to}.mp4`;
  return { ...manifest, summary: { ...manifest.summary, exports } };
}

async function intactAudioExport(root: string, slug: string, manifest: z.infer<typeof exportManifestSchema>) {
  // An audiobook is a standalone retained artifact. Source chapters becoming
  // stale should invite a rebuild, but must not hide an intact existing export.
  return await fileFingerprint(exportPaths(root, slug, manifest.from, manifest.to, manifest.format, manifest.edition).output) === manifest.outputFingerprint;
}

async function listCombinedVideoExports(root: string, slug: string) {
  slugSchema.parse(slug);
  const directory = join(storyPaths(root, slug, 1).story, "exports");
  const names = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const exports = await mapLimit(names.filter((name) => isVisibleManifest(name, ".mp4.json")), 8, async (name) => {
    const raw = await readJsonIfExists(join(directory, name)).catch((error) => {
      logger.warn({ event: "video.export_manifest_ignored", story: slug, manifest: name, error: String(error) }, "Ignoring unreadable video export manifest");
      return undefined;
    });
    const parsed = videoExportManifestSchema.safeParse(raw);
    if (!parsed.success || parsed.data.story !== slug || parsed.data.to < parsed.data.from) return undefined;
    const { output: _output, ...manifest } = parsed.data;
    const { from, to, edition } = manifest;
    const paths = videoExportPaths(root, slug, from, to, edition);
    if (basename(paths.manifest) !== name || await fileFingerprint(paths.output) !== manifest.outputFingerprint) return undefined;
    const downloadUrl = `/api/stories/${slug}/video-exports/${from}-${to}${edition ? `-${edition}` : ""}.mp4`;
    return { ...manifest, downloadUrl };
  });
  return exports.filter((item): item is NonNullable<typeof item> => item !== undefined).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

async function currentExportBadges(root: string, slug: string, names: string[], chapters: ChapterSummary[]) {
  const byChapter = new Map(chapters.map((chapter) => [chapter.chapter, chapter])); let audio = false; let video = false; const directory = join(storyPaths(root, slug, 1).story, "exports");
  for (const name of names.filter((item) => isVisibleManifest(item, ".json"))) {
    const raw = await readJsonIfExists(join(directory, name)).catch((error) => { logger.warn({ event: "library.export_manifest_ignored", story: slug, manifest: name, error: error instanceof Error ? error.message : String(error) }, "Ignoring unreadable export manifest while building the story card"); return undefined; }); const audioManifest = raw ? exportManifestSchema.safeParse(raw) : undefined;
    if (audioManifest?.success && audioManifest.data.story === slug && await intactAudioExport(root, slug, audioManifest.data)) audio = true;
    const videoManifest = raw ? videoExportManifestSchema.safeParse(raw) : undefined;
    if (videoManifest?.success && videoManifest.data.story === slug && videoManifest.data.chapters.every((item) => byChapter.get(item.chapter)?.video === "complete") && await exists(videoExportPaths(root, slug, videoManifest.data.from, videoManifest.data.to).output)) video = true;
    if (audio && video) break;
  }
  return { audio, video };
}

// macOS writes AppleDouble resource-fork sidecars (._name) on non-Apple
// volumes. They mirror the real filename but contain binary Finder metadata,
// so they must never participate in application manifest discovery.
function isVisibleManifest(name: string, suffix: string) { return !name.startsWith(".") && name.endsWith(suffix); }

function isCurrent(metadata: Chapter | undefined, source: SourceManifest["chapters"][number] | undefined, hasManifest: boolean) {
  // Pipeline metadata records the materialized text fingerprint supplied by
  // loadImportedChapters. The manifest's broader fingerprint also contains
  // mutable source-reference metadata, so comparing against it makes a freshly
  // processed chapter look stale even when its text is exactly current.
  const sourceFingerprint = source?.contentFingerprint ?? source?.fingerprint;
  return !hasManifest || Boolean(metadata?.source?.fingerprint && sourceFingerprint && metadata.source.fingerprint === sourceFingerprint);
}

export async function mapLimit<T, R>(values: T[], concurrency: number, mapper: (value: T) => Promise<R>): Promise<R[]> {
  const result = new Array<R>(values.length); let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, values.length) }, async () => {
    while (next < values.length) { const index = next++; result[index] = await mapper(values[index]!); }
  });
  await Promise.all(workers); return result;
}
