import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { emptyStoryBible, storyBibleUpdateSchema } from "../src/domain/story-bible.js";
import { storyPaths } from "../src/storage/paths.js";
import { rebuildStoryBibleBeforeChapter, computeStaleExtractionChapters } from "../src/story-bible/rebuild.js";
import { mergeStoryBible } from "../src/story-bible/updater.js";
import { loadRebuildInputs, loadVerifiedCheckpoint, loadReplayCheckpoint } from "../src/story-bible/checkpoints.js";
import { importSource } from "../src/source/importer.js";
import { TxtSource } from "../src/source/txt-source.js";

describe("Story Bible chronological reconstruction", () => {
  it("reuses a durable replay prefix across snapshot roots and rejects edited or corrupt history", async () => {
    const root = await mkdtemp(join(tmpdir(), "bible-replay-"));
    const other = await mkdtemp(join(tmpdir(), "bible-replay-copy-"));
    const checkpoint = join(root, "replay.json");
    const update = JSON.stringify(storyBibleUpdateSchema.parse({ chapterSummary: "Original" }));
    for (const location of [root, other]) {
      const path = storyPaths(location, "story", 1).bibleUpdate;
      await mkdir(dirname(path), { recursive: true }); await writeFile(path, update);
    }
    const expected = await rebuildStoryBibleBeforeChapter(root, "story", 2, { replayCheckpointPath: checkpoint });
    const inputs = await loadRebuildInputs(other, "story", [1]);
    expect((await loadReplayCheckpoint(checkpoint, inputs))?.bible).toEqual(expected);
    expect(await rebuildStoryBibleBeforeChapter(other, "story", 2, { replayCheckpointPath: checkpoint })).toEqual(expected);
    expect(await loadReplayCheckpoint(checkpoint, await loadRebuildInputs(other, "story", [1], "changed overlay"))).toBeUndefined();
    await writeFile(storyPaths(other, "story", 1).chapterMeta, JSON.stringify({ stages: { storyBible: { status: "failed" } } }));
    expect(await loadReplayCheckpoint(checkpoint, await loadRebuildInputs(other, "story", [1]))).toBeUndefined();
    expect(await loadReplayCheckpoint(checkpoint, [])).toBeUndefined(); // earlier rerun cannot see future facts
    await writeFile(storyPaths(other, "story", 1).bibleUpdate, JSON.stringify(storyBibleUpdateSchema.parse({ chapterSummary: "Edited" })));
    expect(await loadReplayCheckpoint(checkpoint, await loadRebuildInputs(other, "story", [1]))).toBeUndefined();
    await writeFile(checkpoint, "corrupt");
    expect(await loadReplayCheckpoint(checkpoint, inputs)).toBeUndefined();
  });

  it("uses verified checkpoints and invalidates them after an earlier chapter edit", async () => {
    const root = await mkdtemp(join(tmpdir(), "bible-checkpoint-")); const slug = "story";
    for (let chapter = 1; chapter <= 100; chapter++) {
      const path = storyPaths(root, slug, chapter).bibleUpdate;
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, JSON.stringify(storyBibleUpdateSchema.parse({ chapterSummary: `Original ${chapter}` })));
    }
    const first = await rebuildStoryBibleBeforeChapter(root, slug, 101);
    expect(first.chapterSummaries["1"]).toBe("Original 1");
    const checkpointPath = join(storyPaths(root, slug, 1).story, "cache", "story-bible-checkpoints", "0100.json");
    await expect(stat(checkpointPath)).resolves.toBeDefined();
    const originalFingerprint = JSON.parse(await readFile(checkpointPath, "utf8")).inputFingerprint;
    const numbers = Array.from({ length: 100 }, (_, index) => index + 1);
    expect((await loadVerifiedCheckpoint(root, slug, await loadRebuildInputs(root, slug, numbers)))?.throughChapter).toBe(100);
    await writeFile(checkpointPath, "not json");
    expect((await rebuildStoryBibleBeforeChapter(root, slug, 101)).chapterSummaries["1"]).toBe("Original 1");
    const one = storyPaths(root, slug, 1).bibleUpdate;
    await writeFile(one, JSON.stringify(storyBibleUpdateSchema.parse({ chapterSummary: "Edited first chapter" })));
    expect(await loadVerifiedCheckpoint(root, slug, await loadRebuildInputs(root, slug, numbers))).toBeUndefined();
    const rebuilt = await rebuildStoryBibleBeforeChapter(root, slug, 101);
    expect(rebuilt.chapterSummaries["1"]).toBe("Edited first chapter");
    const updatedFingerprint = JSON.parse(await readFile(checkpointPath, "utf8")).inputFingerprint;
    expect(updatedFingerprint).not.toBe(originalFingerprint);
  });

  it("removes future facts before an earlier chapter rerun", async () => {
    const root = await mkdtemp(join(tmpdir(), "bible-rebuild-")); const slug = "story";
    const first = storyBibleUpdateSchema.parse({ characters: [{ canonicalEnglishName: "Lin Yao", originalName: "林遥", description: "Carries a lamp", firstSeenChapter: 1, lastSeenChapter: 1 }], chapterSummary: "Found a lamp" });
    const second = storyBibleUpdateSchema.parse({ characters: [{ canonicalEnglishName: "Lin Yao", originalName: "林遥", description: "Learns the villain's identity", firstSeenChapter: 2, lastSeenChapter: 2 }], chapterSummary: "Read a letter" });
    for (const [chapter, update] of [[1, first], [2, second]] as const) {
      const path = storyPaths(root, slug, chapter).bibleUpdate; await mkdir(dirname(path), { recursive: true }); await writeFile(path, JSON.stringify(update));
    }
    const cumulative = mergeStoryBible(mergeStoryBible(emptyStoryBible(), first, 1), second, 2);
    const cumulativePath = storyPaths(root, slug, 2).bible; await mkdir(dirname(cumulativePath), { recursive: true }); await writeFile(cumulativePath, JSON.stringify(cumulative));
    const beforeTwo = await rebuildStoryBibleBeforeChapter(root, slug, 2);
    expect(beforeTwo.characters[0]?.description).toBe("Carries a lamp");
    expect(beforeTwo.chapterSummaries).toEqual({ "1": "Found a lamp" });
  });

  it("retains a saved extraction as stale after its Story Bible stage is invalidated", async () => {
    const root = await mkdtemp(join(tmpdir(), "bible-invalidated-")); const slug = "story";
    const paths = storyPaths(root, slug, 1); const update = storyBibleUpdateSchema.parse({ chapterSummary: "Stale summary" });
    await mkdir(dirname(paths.bibleUpdate), { recursive: true });
    await writeFile(paths.bibleUpdate, JSON.stringify(update));
    await writeFile(paths.chapterMeta, JSON.stringify({ stages: { storyBible: { status: "pending" } } }));
    const rebuilt = await rebuildStoryBibleBeforeChapter(root, slug, 2);
    expect(rebuilt.chapterSummaries).toEqual({ "1": "Stale summary" });
    expect(await computeStaleExtractionChapters(root, slug)).toEqual([1]);
  });

  it("rebuilds visual evidence from a local sidecar without changing completed chapter extraction", async () => {
    const root = await mkdtemp(join(tmpdir(), "bible-visual-backfill-")); const slug = "story";
    const paths = storyPaths(root, slug, 1);
    const update = storyBibleUpdateSchema.parse({ characters: [{ canonicalEnglishName: "Lin Yao", originalName: "林遥", description: "A traveler", firstSeenChapter: 1, lastSeenChapter: 1 }], chapterSummary: "Arrival" });
    await mkdir(dirname(paths.bibleUpdate), { recursive: true });
    await writeFile(paths.bibleUpdate, JSON.stringify(update));
    await writeFile(paths.visualEvidenceBackfill, JSON.stringify([{ entity: "Lin Yao", field: "character.hairColor", value: "black", chapter: 1, confidence: 0.85, persistence: "persistent", excerpt: "Lin Yao had black hair." }]));
    const rebuilt = await rebuildStoryBibleBeforeChapter(root, slug, 2);
    expect(rebuilt.canonicalEntities[0]?.visualEvidence?.[0]).toMatchObject({ field: "character.hairColor", source: "source_text", chapter: 1 });
    expect(JSON.parse(await (await import("node:fs/promises")).readFile(paths.bibleUpdate, "utf8"))).not.toHaveProperty("visualObservations.0");
  });

  it("preserves later completed entities when an earlier chapter supplies a replacement update", async () => {
    const root = await mkdtemp(join(tmpdir(), "bible-rebuild-replacement-")); const slug = "story";
    const updates = ["Early", "Later", "Latest"].map((name) => storyBibleUpdateSchema.parse({ characters: [{ canonicalEnglishName: name, originalName: name, description: name, firstSeenChapter: 1, lastSeenChapter: 1 }], chapterSummary: name }));
    for (const [index, update] of updates.entries()) {
      const paths = storyPaths(root, slug, index + 1); await mkdir(dirname(paths.bibleUpdate), { recursive: true }); await writeFile(paths.bibleUpdate, JSON.stringify(update)); await writeFile(paths.chapterMeta, JSON.stringify({ stages: { storyBible: { status: "complete" } } }));
    }
    const replacement = storyBibleUpdateSchema.parse({ characters: [{ canonicalEnglishName: "Early revised", originalName: "Early", description: "Revised", firstSeenChapter: 1, lastSeenChapter: 1 }], chapterSummary: "Early revised" });
    const prior = await rebuildStoryBibleBeforeChapter(root, slug, 3);
    expect(prior.chapterSummaries).toEqual({ "1": "Early", "2": "Later" });
    const rebuilt = await rebuildStoryBibleBeforeChapter(root, slug, Number.MAX_SAFE_INTEGER, { chapterOverride: { chapter: 1, update: replacement } });
    expect(rebuilt.canonicalEntities.map((entity) => entity.canonicalName)).toEqual(expect.arrayContaining(["Early revised", "Later", "Latest"]));
    expect((await rebuildStoryBibleBeforeChapter(root, slug, 4)).chapterSummaries).toEqual({ "1": "Early", "2": "Later", "3": "Latest" });
    await writeFile(storyPaths(root, slug, 1).bibleUpdate, JSON.stringify(replacement));
    expect((await rebuildStoryBibleBeforeChapter(root, slug, 4)).chapterSummaries).toEqual({ "1": "Early revised", "2": "Later", "3": "Latest" });
  });

  it("keeps Story Bible updates whose imported source fingerprint is stale", async () => {
    const root = await mkdtemp(join(tmpdir(), "bible-source-stale-")); const slug = "story"; const source = join(root, "chapter.txt");
    await writeFile(source, "Original"); const inspection = await new TxtSource().inspect(source, { chapter: 1 }); await importSource(root, slug, inspection);
    const paths = storyPaths(root, slug, 1); const update = storyBibleUpdateSchema.parse({ chapterSummary: "Stale summary" });
    await mkdir(dirname(paths.bibleUpdate), { recursive: true }); await writeFile(paths.bibleUpdate, JSON.stringify(update));
    await writeFile(paths.chapterMeta, JSON.stringify({ source: { fingerprint: "stale" }, stages: { storyBible: { status: "complete" } } }));
    expect((await rebuildStoryBibleBeforeChapter(root, slug, 2)).chapterSummaries).toEqual({ "1": "Stale summary" });
    expect(await computeStaleExtractionChapters(root, slug)).toEqual([1]);
  });
});
