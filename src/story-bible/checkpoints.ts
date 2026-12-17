import { mapLimit } from "../utils/map-limit.js";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { StoryBible, storyBibleSchema } from "../domain/story-bible.js";
import { atomicWriteJson } from "../storage/atomic-write.js";
import { storyPaths } from "../storage/paths.js";
import { readJsonIfExists } from "../storage/story-files.js";

const checkpointSchema = z.object({ version: z.literal(1), throughChapter: z.number().int().positive(), inputFingerprint: z.string().length(64), bible: storyBibleSchema });
export type RebuildInput = { number: number; updateText?: string; backfillText?: string; skip: boolean; prefixFingerprint: string };

async function readIfExists(path: string): Promise<string | undefined> {
  try { return await readFile(path, "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}

function checkpointPath(root: string, slug: string, number: number): string {
  return join(storyPaths(root, slug, 1).story, "cache", "story-bible-checkpoints", `${String(number).padStart(4, "0")}.json`);
}

/** Hash the actual inputs, including skipped-stage decisions and manual canon.
 * A changed early update invalidates every later checkpoint. */
export async function loadRebuildInputs(root: string, slug: string, numbers: number[], canonicalOverlayText?: string): Promise<RebuildInput[]> {
  const hash = createHash("sha256");
  hash.update("story-bible-checkpoint-v1\0");
  hash.update(canonicalOverlayText ?? "");
  const inputs: RebuildInput[] = [];
  const records = await mapLimit(numbers, 16, async (number) => {
    const paths = storyPaths(root, slug, number);
    const metadata = await readJsonIfExists<{ stages?: { storyBible?: { status?: string; outputFingerprint?: string; completedAt?: string } } }>(paths.chapterMeta);
    const state = metadata?.stages?.storyBible;
    const skip = state?.status === "failed" && !state.outputFingerprint && !state.completedAt;
    const [updateText, backfillText] = await Promise.all([readIfExists(paths.bibleUpdate), readIfExists(paths.visualEvidenceBackfill)]);
    return { number, skip, updateText, backfillText };
  });
  // Hash in chapter order regardless of read completion order.
  for (const { number, skip, updateText, backfillText } of records) {
    hash.update(JSON.stringify([number, skip, updateText ?? null, backfillText ?? null]));
    inputs.push({ number, skip, updateText, backfillText, prefixFingerprint: hash.copy().digest("hex") });
  }
  return inputs;
}

export async function loadVerifiedCheckpoint(root: string, slug: string, inputs: RebuildInput[], beforeChapter?: number): Promise<{ bible: StoryBible; throughChapter: number } | undefined> {
  for (const input of [...inputs].reverse()) {
    if (input.number % 100 !== 0 || (beforeChapter !== undefined && input.number >= beforeChapter)) continue;
    const raw = await readJsonIfExists(checkpointPath(root, slug, input.number)).catch((error) => {
      if (error instanceof SyntaxError) return undefined;
      throw error;
    });
    const parsed = checkpointSchema.safeParse(raw);
    if (parsed.success && parsed.data.throughChapter === input.number && parsed.data.inputFingerprint === input.prefixFingerprint) {
      return { bible: parsed.data.bible, throughChapter: input.number };
    }
  }
  return undefined;
}

export async function saveCheckpoint(root: string, slug: string, input: RebuildInput, bible: StoryBible): Promise<void> {
  if (input.number % 100 !== 0) return;
  await atomicWriteJson(checkpointPath(root, slug, input.number), { version: 1, throughChapter: input.number, inputFingerprint: input.prefixFingerprint, bible });
}

/** A single bounded, durable prefix for bridge replay. Its inputs are verified
 * against actual history on every use, including canonical overlay and skips. */
export async function loadReplayCheckpoint(path: string, inputs: RebuildInput[]): Promise<{ bible: StoryBible; throughChapter: number } | undefined> {
  const raw = await readJsonIfExists(path).catch((error) => {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  });
  const parsed = checkpointSchema.safeParse(raw);
  if (!parsed.success) return undefined;
  const input = inputs.find(item => item.number === parsed.data.throughChapter);
  return input?.prefixFingerprint === parsed.data.inputFingerprint
    ? { bible: parsed.data.bible, throughChapter: input.number } : undefined;
}
export async function saveReplayCheckpoint(path: string, input: RebuildInput, bible: StoryBible): Promise<void> {
  await atomicWriteJson(path, { version: 1, throughChapter: input.number, inputFingerprint: input.prefixFingerprint, bible });
}
