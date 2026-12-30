import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { StoryBible, StoryBibleUpdate, emptyStoryBible, storyBibleUpdateSchema } from "../domain/story-bible.js";
import { storyPaths } from "../storage/paths.js";
import { readJsonIfExists } from "../storage/story-files.js";
import { Chapter } from "../domain/chapter.js";
import { canonicalOverlaySchema } from "./canonical.js";
import { mergeStoryBible, normalizeStoryBibleUpdate } from "./updater.js";
import { SourceManifest, sourceManifestSchema } from "../source/types.js";
import { applyManualBibleOverlay } from "../studio/workflow.js";
import { mapLimit } from "../utils/map-limit.js";
import { logger } from "../utils/logger.js";
import { z } from "zod";
import { extractedVisualObservationSchema } from "../domain/story-bible.js";
import { loadRebuildInputs, loadVerifiedCheckpoint, saveCheckpoint, loadReplayCheckpoint, saveReplayCheckpoint } from "./checkpoints.js";

// Keep the latest chronological prefix for a few recently used stories.
// Every reuse still checks the fingerprint of the actual chapter inputs below.
const recentPrefixes = new Map<string, { bible: StoryBible; throughChapter: number; inputFingerprint: string }>();
const maxRecentPrefixes = 3;

/** Rebuilds canonical context solely from chronological per-chapter updates. */
export async function rebuildStoryBibleBeforeChapter(root: string, slug: string, chapter: number, options: { replayCheckpointPath?: string; includeCanonicalOverlay?: boolean; chapterOverride?: { chapter: number; update: StoryBibleUpdate } } = {}): Promise<StoryBible> {
  let bible = emptyStoryBible();
  const paths = storyPaths(root, slug, chapter); const chaptersDir = join(paths.story, "chapters");
  const canonicalOverlayText = await readFile(paths.bibleCanonicalManual, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  const overlayRaw = canonicalOverlayText === undefined ? undefined : JSON.parse(canonicalOverlayText);
  const parsedOverlay = overlayRaw ? canonicalOverlaySchema.safeParse(overlayRaw) : undefined;
  const includeCanonical = options.includeCanonicalOverlay !== false;
  const overlay = includeCanonical && parsedOverlay?.success ? parsedOverlay.data : undefined;
  let numbers: number[] = [];
  try {
    numbers = (await readdir(chaptersDir, { withFileTypes: true })).filter((entry) => entry.isDirectory() && /^\d+$/.test(entry.name))
      .map((entry) => Number(entry.name)).filter((number) => Number.isSafeInteger(number) && number > 0 && number < chapter).sort((a, b) => a - b);
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  // Canonical-free rebuilds cannot use disk checkpoints made with a manual
  // canonical overlay. Keep their verified prefixes separately in memory.
  const useDiskCheckpoints = includeCanonical || !parsedOverlay?.success;
  const inputs = await loadRebuildInputs(root, slug, numbers, includeCanonical ? canonicalOverlayText : undefined);
  const cacheKey = `${paths.story}\0${includeCanonical}`;
  const recent = recentPrefixes.get(cacheKey);
  const overrideChapter = options.chapterOverride?.chapter ?? Infinity;
  const verifiedRecent = recent && recent.throughChapter < overrideChapter && inputs.some(input => input.number === recent.throughChapter && input.prefixFingerprint === recent.inputFingerprint)
    ? recent : undefined;
  const diskCheckpoint = useDiskCheckpoints
    ? await loadVerifiedCheckpoint(root, slug, verifiedRecent ? inputs.filter(input => input.number > verifiedRecent.throughChapter) : inputs, options.chapterOverride?.chapter)
    : undefined;
  const replayCheckpoint = useDiskCheckpoints && !options.chapterOverride && options.replayCheckpointPath
    ? await loadReplayCheckpoint(options.replayCheckpointPath, inputs) : undefined;
  const checkpoint = [diskCheckpoint, verifiedRecent, replayCheckpoint]
    .filter((item): item is NonNullable<typeof item> => !!item)
    .sort((a, b) => b.throughChapter - a.throughChapter)[0];
  if (checkpoint) bible = checkpoint.bible;
  for (const input of inputs) {
    const number = input.number;
    if (checkpoint && number <= checkpoint.throughChapter) continue;
    const backfill = input.backfillText ? z.array(extractedVisualObservationSchema).parse(JSON.parse(input.backfillText)) : [];
    if (number === options.chapterOverride?.chapter) {
      bible = mergeStoryBible(bible, normalizeStoryBibleUpdate({ ...options.chapterOverride.update, visualObservations: [...options.chapterOverride.update.visualObservations, ...backfill] }, number), number, { overlay });
      await yieldToEventLoop();
      continue;
    }
    if (input.skip) continue;
    // A source fingerprint mismatch marks the extraction stale, not absent:
    // the completed update is still valid canon and remains part of the rebuild.
    if (input.updateText) {
      const update = storyBibleUpdateSchema.parse(JSON.parse(input.updateText));
      bible = mergeStoryBible(bible, normalizeStoryBibleUpdate({ ...update, visualObservations: [...update.visualObservations, ...backfill] }, number), number, { overlay });
      await yieldToEventLoop();
    }
    if (useDiskCheckpoints && !options.chapterOverride && number % 100 === 0) {
      await saveCheckpoint(root, slug, input, bible).catch((error) => logger.warn({ event: "story_bible.checkpoint_write_failed", story: slug, chapter: number, err: error instanceof Error ? error.message : String(error) }));
    }
  }
  const last = inputs.at(-1);
  if (last && !options.chapterOverride) {
    if (useDiskCheckpoints && options.replayCheckpointPath && replayCheckpoint?.throughChapter !== last.number) {
      await saveReplayCheckpoint(options.replayCheckpointPath, last, bible).catch((error) => logger.warn({ event: "story_bible.replay_checkpoint_write_failed", err: String(error) }));
    }
    recentPrefixes.delete(cacheKey);
    recentPrefixes.set(cacheKey, { bible, throughChapter: last.number, inputFingerprint: last.prefixFingerprint });
    if (recentPrefixes.size > maxRecentPrefixes) recentPrefixes.delete(recentPrefixes.keys().next().value!);
  }
  return (await applyManualBibleOverlay(root, slug, bible, { includeCanonical, includeReview: false })).bible;
}

/**
 * Chapters whose Story Bible extraction is complete but no longer matches the
 * current source (fingerprint drift or an explicit staleReason). Their updates
 * still contribute canon; callers surface them as stale evidence.
 */
export async function computeStaleExtractionChapters(root: string, slug: string): Promise<number[]> {
  const startedAt = Date.now();
  const paths = storyPaths(root, slug, 1); const chaptersDir = join(paths.story, "chapters");
  const manifestRaw = await readJsonIfExists<SourceManifest>(paths.sourceManifest);
  const manifest = manifestRaw ? sourceManifestSchema.safeParse(manifestRaw) : undefined;
  const currentSources = manifest?.success ? new Map(manifest.data.chapters.map((item) => [item.chapter, item.contentFingerprint ?? item.fingerprint])) : undefined;
  let numbers: number[] = [];
  try {
    numbers = (await readdir(chaptersDir, { withFileTypes: true })).filter((entry) => entry.isDirectory() && /^\d+$/.test(entry.name))
      .map((entry) => Number(entry.name)).filter((number) => Number.isSafeInteger(number) && number > 0);
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const stale = await mapLimit(numbers, 16, async (number) => {
    const metadata = await readJsonIfExists<Chapter>(storyPaths(root, slug, number).chapterMeta);
    if (!metadata) return undefined;
    const state = metadata.stages?.storyBible;
    if (state?.status === "failed" && !state.outputFingerprint && !state.completedAt) return undefined;
    if (state?.status === "complete" && !state.staleReason && (!currentSources || metadata.source?.fingerprint === currentSources.get(number))) return undefined;
    if (await readJsonIfExists(storyPaths(root, slug, number).bibleUpdate)) return number;
    return undefined;
  });
  const result = stale.filter((number): number is number => number !== undefined).sort((a, b) => a - b);
  logger.debug({ event: "story_bible.stale_extraction", story: slug, chapters: numbers.length, stale: result.length, durationMs: Date.now() - startedAt });
  return result;
}
