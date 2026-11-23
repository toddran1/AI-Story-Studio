import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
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
import { loadRebuildInputs, loadVerifiedCheckpoint, saveCheckpoint } from "./checkpoints.js";

/** Rebuilds canonical context solely from chronological per-chapter updates. */
export async function rebuildStoryBibleBeforeChapter(root: string, slug: string, chapter: number, options: { includeCanonicalOverlay?: boolean; chapterOverride?: { chapter: number; update: StoryBibleUpdate } } = {}): Promise<StoryBible> {
  let bible = emptyStoryBible();
  const paths = storyPaths(root, slug, chapter); const chaptersDir = join(paths.story, "chapters");
  const overlayRaw = await readJsonIfExists(paths.bibleCanonicalManual);
  const parsedOverlay = overlayRaw ? canonicalOverlaySchema.safeParse(overlayRaw) : undefined;
  const overlay = options.includeCanonicalOverlay === false ? undefined : parsedOverlay?.success ? parsedOverlay.data : undefined;
  const manifestRaw = await readJsonIfExists<SourceManifest>(paths.sourceManifest);
  const manifest = manifestRaw ? sourceManifestSchema.safeParse(manifestRaw) : undefined;
  let numbers: number[] = [];
  try {
    numbers = (await readdir(chaptersDir, { withFileTypes: true })).filter((entry) => entry.isDirectory() && /^\d+$/.test(entry.name))
      .map((entry) => Number(entry.name)).filter((number) => Number.isSafeInteger(number) && number > 0 && number < chapter).sort((a, b) => a - b);
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const canonicalOverlayText = await readFile(paths.bibleCanonicalManual, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  const inputs = await loadRebuildInputs(root, slug, numbers, canonicalOverlayText);
  const checkpoint = await loadVerifiedCheckpoint(root, slug, inputs, options.chapterOverride?.chapter);
  if (checkpoint) bible = checkpoint.bible;
  for (const input of inputs) {
    const number = input.number;
    if (checkpoint && number <= checkpoint.throughChapter) continue;
    const backfill = input.backfillText ? z.array(extractedVisualObservationSchema).parse(JSON.parse(input.backfillText)) : [];
    if (number === options.chapterOverride?.chapter) {
      bible = mergeStoryBible(bible, normalizeStoryBibleUpdate({ ...options.chapterOverride.update, visualObservations: [...options.chapterOverride.update.visualObservations, ...backfill] }, number), number, { overlay });
      continue;
    }
    if (input.skip) continue;
    // A source fingerprint mismatch marks the extraction stale, not absent:
    // the completed update is still valid canon and remains part of the rebuild.
    if (input.updateText) {
      const update = storyBibleUpdateSchema.parse(JSON.parse(input.updateText));
      bible = mergeStoryBible(bible, normalizeStoryBibleUpdate({ ...update, visualObservations: [...update.visualObservations, ...backfill] }, number), number, { overlay });
    }
    if (!options.chapterOverride && number % 100 === 0) {
      await saveCheckpoint(root, slug, input, bible).catch((error) => logger.warn({ event: "story_bible.checkpoint_write_failed", story: slug, chapter: number, err: error instanceof Error ? error.message : String(error) }));
    }
  }
  return (await applyManualBibleOverlay(root, slug, bible, { includeCanonical: options.includeCanonicalOverlay !== false })).bible;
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
    if (!metadata || !(await readJsonIfExists(storyPaths(root, slug, number).bibleUpdate))) return undefined;
    const state = metadata.stages?.storyBible;
    if (state?.status === "failed" && !state.outputFingerprint && !state.completedAt) return undefined;
    if (state?.status !== "complete" || state.staleReason || (currentSources && metadata.source?.fingerprint !== currentSources.get(number))) return number;
    return undefined;
  });
  const result = stale.filter((number): number is number => number !== undefined).sort((a, b) => a - b);
  logger.debug({ event: "story_bible.stale_extraction", story: slug, chapters: numbers.length, stale: result.length, durationMs: Date.now() - startedAt });
  return result;
}
