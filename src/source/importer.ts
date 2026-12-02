import { mkdir, readFile, readdir, rename, rm, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { atomicWrite, atomicWriteJson } from "../storage/atomic-write.js";
import { storyPaths } from "../storage/paths.js";
import { exists, readJsonIfExists } from "../storage/story-files.js";
import { fingerprint } from "../utils/hash.js";
import { ChapterReference, chapterReferenceSchema, SourceInspection, SourceManifest, sourceManifestSchema } from "./types.js";
import { chapterWarnings } from "./inspection.js";
import { Chapter, chapterSchema, StageName } from "../domain/chapter.js";
import { SourceConflictError, SourceValidationError } from "./errors.js";
import { selectChapterNumbers } from "../batch/range.js";

export const SOURCE_ADAPTER_VERSION = "milestone-3-v1";
export type ImportResult = {
  status: "unchanged" | "imported" | "updated";
  manifest: SourceManifest;
  added: number[];
  modified: number[];
  removed: number[];
};

export async function importSource(root: string, story: string, inspection: SourceInspection, finalize?: () => Promise<void>, options: { overwriteExisting?: boolean } = {}): Promise<ImportResult> {
  if (!inspection.chapters.length) throw new SourceValidationError("Source import contains no materialized chapters");
  const blockingWarnings = inspection.warnings.filter((warning) => ["duplicate_chapter_number", "empty_section", "invalid_filename", "unavailable_chapter"].includes(warning.code));
  if (blockingWarnings.length) throw new SourceValidationError(blockingWarnings.map((warning) => warning.message).join("; "));
  for (const chapter of inspection.chapters) {
    if (!chapter.text.trim()) throw new SourceValidationError(`Chapter ${chapter.ref.chapter} is empty`);
  }
  const paths = storyPaths(root, story, inspection.chapters[0]?.ref.chapter ?? 1);
  await recoverInterruptedImport(paths.story, paths.source);
  let previous: SourceManifest | undefined;
  try { previous = await readJsonIfExists<SourceManifest>(paths.sourceManifest); }
  catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  const parsedPrevious = previous ? sourceManifestSchema.safeParse(previous) : undefined;
  const previousFilesValid = parsedPrevious?.success ? await manifestFilesExist(paths.source, parsedPrevious.data) : false;
  const additive = inspection.additive === true;
  if (additive && previous && !parsedPrevious?.success) throw new SourceConflictError(`Cannot safely add to the invalid existing source manifest for '${story}'`);
  if (additive && parsedPrevious?.success) assertCompatibleAdditiveSource(parsedPrevious.data, inspection);
  if (parsedPrevious?.success && parsedPrevious.data.fingerprint === inspection.fingerprint && !additive && previousFilesValid) {
    await finalize?.();
    return { status: "unchanged", manifest: parsedPrevious.data, added: [], modified: [], removed: [] };
  }

  const duplicateWarnings = chapterWarnings(inspection.chapters, true).filter((warning) => warning.code === "duplicate_chapter_number");
  if (duplicateWarnings.length) throw new SourceValidationError(duplicateWarnings.map((warning) => warning.message).join("; "));
  const unavailable = inspection.warnings.filter((warning) => warning.code === "unavailable_chapter");
  if (unavailable.length) throw new SourceValidationError(unavailable.map((warning) => warning.message).join("; "));
  const stage = `${paths.source}.stage-${randomUUID()}`; const backup = `${paths.source}.backup-${randomUUID()}`;
  const chapters = [...inspection.chapters].sort((a, b) => a.ref.chapter - b.ref.chapter);
  const manifestChapters: SourceManifest["chapters"] = [];
  let productionSnapshot: Array<{ path: string; data: Buffer }> | undefined;
  try {
    await mkdir(join(stage, "chapters"), { recursive: true });
    const incomingNumbers = new Set(chapters.map((chapter) => chapter.ref.chapter));
    const currentDirectory = new Map(inspection.directory?.map((ref) => [ref.chapter, ref]) ?? []);
    if (additive && parsedPrevious?.success) {
      if (!previousFilesValid) throw new SourceConflictError(`Cannot safely add to '${story}' because its existing materialized source is missing or modified`);
      for (const item of parsedPrevious.data.chapters) {
        if (incomingNumbers.has(item.chapter)) continue;
        const text = await readFile(resolve(paths.source, item.file)); await atomicWrite(join(stage, item.file), text);
        const directoryRef = currentDirectory.get(item.chapter);
        const ref = directoryRef && sameReferenceSource(item.ref, directoryRef)
          ? { ...directoryRef, metadata: { ...item.ref.metadata, ...directoryRef.metadata } }
          : item.ref;
        const value = text.toString("utf8");
        manifestChapters.push({ ...item, ref, fingerprint: importedChapterFingerprint(ref, value), contentFingerprint: importedChapterContentFingerprint(value) });
      }
    }
    for (const chapter of chapters) {
      if (!chapter.text.trim()) throw new SourceValidationError(`Chapter ${chapter.ref.chapter} is empty`);
      const file = join("chapters", `${String(chapter.ref.chapter).padStart(4, "0")}.txt`);
      const materializedText = chapter.text.endsWith("\n") ? chapter.text : `${chapter.text}\n`;
      const ref = chapterReferenceSchema.parse(JSON.parse(JSON.stringify(chapter.ref)));
      const chapterFingerprint = importedChapterFingerprint(ref, materializedText);
      await atomicWrite(join(stage, file), materializedText);
      manifestChapters.push({ chapter: ref.chapter, file, fingerprint: chapterFingerprint, contentFingerprint: importedChapterContentFingerprint(materializedText), ref });
    }
    manifestChapters.sort((a, b) => a.chapter - b.chapter);
    const manifest = sourceManifestSchema.parse({
      version: 1, adapterVersion: inspection.adapterVersion ?? SOURCE_ADAPTER_VERSION, type: inspection.sourceType,
      origin: inspection.origin ?? { path: inspection.sourcePath, name: basename(inspection.sourcePath) },
      fingerprint: additive ? fingerprint({ type: inspection.sourceType, chapters: manifestChapters.map((item) => ({ chapter: item.chapter, fingerprint: item.fingerprint })) }) : inspection.fingerprint,
      importedAt: new Date().toISOString(), title: inspection.title, author: inspection.author, language: inspection.language,
      metadata: inspection.metadata,
      remote: inspection.remote ? { ...inspection.remote, directory: mergedRemoteDirectory(additive && parsedPrevious?.success ? parsedPrevious.data.remote?.directory : undefined, inspection.directory ?? []) } : undefined,
      warnings: inspection.warnings, unnumberedSections: inspection.unnumberedSections, chapters: manifestChapters,
    });
    await atomicWriteJson(join(stage, "source.json"), manifest);
    const changes = await compareChapters(paths.source, parsedPrevious?.success ? parsedPrevious.data : undefined, manifest);
    // Callers can explicitly prohibit replacement; validated imports replace by default.
    if (changes.modified.length && options.overwriteExisting === false) {
      throw new SourceConflictError(`Incoming source would replace existing Chapter${changes.modified.length === 1 ? "" : "s"} ${changes.modified.join(", ")}. Review the update and explicitly confirm replacement before importing.`);
    }
    productionSnapshot = await snapshotChangedProduction(root, story, changes);
    await invalidateChangedProduction(root, story, changes);
    const hadPrevious = await exists(paths.source);
    if (hadPrevious) await rename(paths.source, backup);
    try { await rename(stage, paths.source); }
    catch (error) { if (hadPrevious && await exists(backup)) await rename(backup, paths.source); throw error; }
    try { await finalize?.(); }
    catch (error) {
      await rm(paths.source, { recursive: true, force: true });
      if (hadPrevious && await exists(backup)) await rename(backup, paths.source);
      throw error;
    }
    if (hadPrevious) { try { await rm(backup, { recursive: true, force: true }); } catch { /* The installed source is valid; a stale backup is recoverable. */ } }
    const unchanged = parsedPrevious?.success && previousFilesValid
      && !changes.added.length && !changes.modified.length && !changes.removed.length;
    return { status: unchanged ? "unchanged" : parsedPrevious?.success ? "updated" : "imported", manifest, ...changes };
  } catch (error) {
    await rm(stage, { recursive: true, force: true });
    if (productionSnapshot) {
      try { await Promise.all(productionSnapshot.map((item) => atomicWrite(item.path, item.data))); }
      catch (rollbackError) { throw new Error("Source import failed and production metadata rollback also failed", { cause: new AggregateError([error, rollbackError]) }); }
    }
    throw error;
  }
}

async function invalidateChangedProduction(root: string, story: string, changes: { added: number[]; modified: number[]; removed: number[] }) {
  const changed = [...changes.added, ...changes.modified, ...changes.removed]; if (!changed.length) return;
  const firstChanged = Math.min(...changed); const exact = new Set(changed);
  const chaptersRoot = join(storyPaths(root, story, firstChanged).story, "chapters"); let numbers: number[] = [];
  try { numbers = (await readdir(chaptersRoot, { withFileTypes: true })).filter((entry) => entry.isDirectory() && /^\d+$/.test(entry.name)).map((entry) => Number(entry.name)).filter((number) => number >= firstChanged); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const allStages: StageName[] = ["ingestion", "translation", "narration", "qa", "storyBible", "continuity", "tts", "audioMastering", "alignment", "subtitles", "scenePlanning", "artwork", "video"];
  for (const number of numbers) {
    const path = storyPaths(root, story, number).chapterMeta; const raw = await readJsonIfExists<Chapter>(path); const parsed = raw ? chapterSchema.safeParse(raw) : undefined;
    if (!parsed?.success) continue; const chapter = parsed.data; const stages = exact.has(number) ? allStages : allStages.slice(1);
    for (const stage of stages) chapter.stages[stage] = { status: "pending" };
    chapter.quality = undefined; chapter.updatedAt = new Date().toISOString(); await atomicWriteJson(path, chapter);
  }
}

async function snapshotChangedProduction(root: string, story: string, changes: { added: number[]; modified: number[]; removed: number[] }) {
  const changed = [...changes.added, ...changes.modified, ...changes.removed]; if (!changed.length) return [];
  const chaptersRoot = join(storyPaths(root, story, Math.min(...changed)).story, "chapters"); let numbers: number[] = [];
  try { numbers = (await readdir(chaptersRoot, { withFileTypes: true })).filter((entry) => entry.isDirectory() && /^\d+$/.test(entry.name)).map((entry) => Number(entry.name)).filter((number) => number >= Math.min(...changed)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const snapshots: Array<{ path: string; data: Buffer }> = [];
  for (const number of numbers) { const path = storyPaths(root, story, number).chapterMeta; try { snapshots.push({ path, data: await readFile(path) }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; } }
  return snapshots;
}

function assertCompatibleAdditiveSource(previous: SourceManifest, inspection: SourceInspection) {
  const bothRemote = (previous.type === "fanqie" || previous.type === "web") && (inspection.sourceType === "fanqie" || inspection.sourceType === "web");
  if (previous.type !== inspection.sourceType && !bothRemote) throw new SourceConflictError(`Existing source type '${previous.type}' does not match '${inspection.sourceType}'`);
  if (!("url" in previous.origin) && !inspection.origin) return;
  if (!("url" in previous.origin) || !inspection.origin) throw new SourceConflictError("Cannot combine a remote source with a local source import");
  const incomingOrigin = inspection.origin; const previousProvider = providerFromManifest(previous); const incomingProvider = providerFromInspection(inspection);
  const sameProvider = previousProvider !== undefined && previousProvider === incomingProvider;
  if (sameProvider && previous.origin.bookId && incomingOrigin.bookId && previous.origin.bookId !== incomingOrigin.bookId) throw new SourceConflictError(`Refusing to combine different ${incomingProvider} books`);
  if (sameProvider && !previous.origin.bookId && previous.origin.url !== incomingOrigin.url) throw new SourceConflictError(`Refusing to combine different ${incomingProvider} URLs`);
  if (sameProvider && previous.remote && inspection.directory) {
    const current = new Map(inspection.directory.map((ref) => [ref.chapter, ref]));
    for (const item of previous.chapters) {
      if (referenceProvider(item.ref) !== incomingProvider) continue;
      const ref = current.get(item.chapter);
      if (!ref || ref.sourceId !== item.ref.sourceId) throw new SourceConflictError(`Refusing additive import because remote Chapter ${item.chapter} was removed or reordered`);
    }
  }
}

function referenceProvider(ref: SourceManifest["chapters"][number]["ref"]) {
  return typeof ref.metadata.provider === "string" ? ref.metadata.provider : ref.sourceType;
}

function providerFromManifest(manifest: SourceManifest) {
  const direct = manifest.metadata?.provider; if (typeof direct === "string") return direct;
  if (manifest.type === "fanqie") return "fanqie";
  return undefined;
}
function providerFromInspection(inspection: SourceInspection) {
  const direct = inspection.metadata?.provider; if (typeof direct === "string") return direct;
  if (inspection.sourceType === "fanqie") return "fanqie";
  return undefined;
}
function mergedRemoteDirectory(previous: ChapterReference[] | undefined, incoming: ChapterReference[]) {
  const merged = new Map<number, ChapterReference>(); for (const item of previous ?? []) merged.set(item.chapter, item); for (const item of incoming) merged.set(item.chapter, item);
  return [...merged.values()].sort((a, b) => a.chapter - b.chapter);
}
function sameReferenceSource(left: ChapterReference, right: ChapterReference) {
  const leftProvider = typeof left.metadata.provider === "string" ? left.metadata.provider : left.sourceType;
  const rightProvider = typeof right.metadata.provider === "string" ? right.metadata.provider : right.sourceType;
  const leftBook = left.metadata.sourceBookId ?? left.metadata.bookId;
  const rightBook = right.metadata.sourceBookId ?? right.metadata.bookId;
  return leftProvider === rightProvider && (leftBook === undefined || rightBook === undefined || leftBook === rightBook);
}

async function recoverInterruptedImport(storyRoot: string, sourceRoot: string) {
  let entries: string[] = [];
  try { entries = await readdir(storyRoot); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const backups = entries.filter((name) => name.startsWith("source.backup-"));
  const stages = entries.filter((name) => name.startsWith("source.stage-"));
  if (!(await exists(sourceRoot)) && backups.length) {
    const dated = await Promise.all(backups.map(async (name) => ({ name, modified: (await stat(join(storyRoot, name))).mtimeMs })));
    dated.sort((a, b) => a.modified - b.modified);
    await rename(join(storyRoot, dated.at(-1)!.name), sourceRoot);
  }
  for (const name of [...backups, ...stages]) {
    const path = join(storyRoot, name); if (path !== sourceRoot && await exists(path)) await rm(path, { recursive: true, force: true });
  }
}

export async function loadImportedChapters(root: string, story: string, selection?: { chapters: readonly number[]; storyTitle?: string }) {
  const paths = storyPaths(root, story, 1); const raw = await readJsonIfExists<SourceManifest>(paths.sourceManifest);
  if (!raw) throw new Error(`No imported source exists for story '${story}'. Pass --input or run story:import first.`);
  const manifest = sourceManifestSchema.parse(raw);
  const chapters = manifest.chapters.map((item) => ({
    chapter: item.chapter, filename: basename(item.file), path: resolve(paths.source, item.file),
    source: { type: item.ref.sourceType, sourceId: item.ref.sourceId, originalTitle: item.ref.originalTitle, fingerprint: item.contentFingerprint ?? item.fingerprint, metadata: item.ref.metadata },
  }));
  const selected = selection ? selectChapterNumbers(chapters, selection.chapters, selection.storyTitle) : chapters;
  const requested = selection ? new Set(selected.map(item => item.chapter)) : undefined;
  if (!(await manifestFilesExist(paths.source, manifest, requested))) throw new Error(`Imported source manifest for '${story}' references missing chapter files`);
  return { manifest, directory: paths.sourceChapters, chapters: selected };
}

async function manifestFilesExist(sourceRoot: string, manifest: SourceManifest, requested?: ReadonlySet<number>) {
  for (const chapter of manifest.chapters) {
    if (requested && !requested.has(chapter.chapter)) continue;
    const path = resolve(sourceRoot, chapter.file); if (!(await exists(path))) return false;
    const text = await readFile(path, "utf8");
    if (importedChapterFingerprint(chapter.ref, text) !== chapter.fingerprint) return false;
  }
  return true;
}

export function importedChapterFingerprint(ref: ChapterReference, text: string) {
  const metadata = { ...ref.metadata }; delete metadata.retrievedAt;
  return fingerprint({ ref: { ...ref, metadata }, text });
}
export function importedChapterContentFingerprint(text: string) { return fingerprint(text); }
async function compareChapters(sourceRoot: string, previous: SourceManifest | undefined, next: SourceManifest) {
  const before = new Map<number, string>();
  for (const item of previous?.chapters ?? []) {
    const content = item.contentFingerprint ?? importedChapterContentFingerprint(await readFile(resolve(sourceRoot, item.file), "utf8"));
    before.set(item.chapter, content);
  }
  const after = new Map(next.chapters.map((item) => [item.chapter, item.contentFingerprint ?? item.fingerprint]));
  return {
    added: [...after.keys()].filter((chapter) => !before.has(chapter)),
    modified: [...after].filter(([chapter, value]) => before.has(chapter) && before.get(chapter) !== value).map(([chapter]) => chapter),
    removed: [...before.keys()].filter((chapter) => !after.has(chapter)),
  };
}
