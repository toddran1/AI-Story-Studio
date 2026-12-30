import { bindNarrationSpans, timeNarrationScenes } from "../scenes/narration-spans.js";
import { readTextIfExists } from "../storage/story-files.js";
import { chapterVideoCastArtworkFingerprint, loadVideoCastContext } from "./cast-artwork.js";
import { activeIdentityReveals, cutAtIdentityReveals, loadIdentityReveals, readRevealAlignment, verifyNarrationReveal, verifySceneReveal } from "../story-bible/identity-reveals.js";
import { commitRenderedVideo } from "./commit.js";
import { selectedMotionAsset } from "./motion-assets.js";
import { sceneMotionContext, type SceneMotionContext } from "./scene-motion.js";
import { readFile, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { resolveMasteredAudio } from "../audio/chapter-audio.js";
import { Chapter, StageState, chapterSchema } from "../domain/chapter.js";
import { Story } from "../domain/story.js";
import { VideoError } from "../pipeline/errors.js";
import { atomicWriteJson } from "../storage/atomic-write.js";
import { sceneImagePath, storyPaths } from "../storage/paths.js";
import { exists, readJsonIfExists } from "../storage/story-files.js";
import { fileIsNonEmpty, inspectSceneArtwork, inspectStageArtifact, stalePrerequisiteWarning } from "../studio/artifact-state.js";
import { fingerprint } from "../utils/hash.js";
import { fileFingerprint } from "../utils/file-fingerprint.js";
import { ChapterVideoInput, VideoProcessor } from "./renderer.js";
import { SceneManifest, sceneManifestSchema } from "../scenes/types.js";
import { resolveVideoSettings, VideoSettings } from "./config.js";
import { imageDimensions } from "../artwork/resolution.js";
import { enabledProductionScenes, retimeScenesToDuration } from "../scenes/production.js";
import { backingArtworkVersion, bestProductionAsset, validPngFingerprint } from "../artwork/generator.js";
import { VIDEO_PROCESSOR_VERSION } from "./ffmpeg-video.js";
import type { SceneVideoTreatment } from "../scenes/types.js";

export type VideoEvent = { status: "started" | "completed" | "reused"; chapter: number; state: StageState };
export async function renderStoredChapterVideo(options: { root: string; story: Story; chapter: number; processor: VideoProcessor; force?: boolean; allowMissingSubtitles?: boolean; onEvent?: (event: VideoEvent) => void }) {
  const paths = storyPaths(options.root, options.story.slug, options.chapter); const raw = await readJsonIfExists<Chapter>(paths.chapterMeta); if (!raw) throw new VideoError(`Chapter ${options.chapter} has no pipeline metadata`); const chapter = chapterSchema.parse(raw);
  const resolved = await resolveMasteredAudio(options.root, options.story.slug, options.chapter, chapter).catch((error) => {
    throw new VideoError(error instanceof Error ? error.message : String(error), { cause: error });
  });
  chapter.audio = resolved.audio;
  const audioArtifact = await inspectStageArtifact(options.root, options.story.slug, options.chapter, "audioMastering");
  if (audioArtifact.availability !== "available" || !chapter.audio) throw new VideoError(`Chapter ${options.chapter} audio is not mastered`);
  const reveals = activeIdentityReveals(await loadIdentityReveals(options.root, options.story.slug), options.chapter);
  if (reveals.length) verifyNarrationReveal(await readFile(paths.narration, "utf8"), reveals, options.chapter);
  const configuredSubtitles = options.story.video.subtitleMode !== "none";
  const subtitleArtifact = configuredSubtitles ? await inspectStageArtifact(options.root, options.story.slug, options.chapter, "subtitles") : undefined;
  const subtitleReady = subtitleArtifact?.availability === "available" && await fileIsNonEmpty(paths.subtitlesSrt);
  if (configuredSubtitles && !subtitleReady && !options.allowMissingSubtitles) throw new VideoError(`Chapter ${options.chapter} subtitles are not ready`);
  const needsSubtitles = configuredSubtitles && subtitleReady;
  const videoSettings = resolveVideoSettings(needsSubtitles ? options.story.video : { ...options.story.video, subtitleMode: "none" });
  const warnings: string[] = [];
  if (audioArtifact.freshness === "stale") warnings.push(stalePrerequisiteWarning("audioMastering"));
  if (needsSubtitles && subtitleArtifact?.freshness === "stale") warnings.push(stalePrerequisiteWarning("subtitles"));
  if (configuredSubtitles && !needsSubtitles) warnings.push("Subtitles are unavailable; rendering this Chapter without subtitles.");
  const artwork = await approvedSceneArtwork(options.root, options.story, options.chapter, chapter.audio.durationSeconds);
  const { scenes: sceneArtwork, castArtworkFingerprint } = artwork ?? {};
  if (artwork?.estimatedTiming) warnings.push("Scene cuts use saved timing because current audio alignment could not be applied.");
  const availableCover = await findCover(options.root, options.story.slug); const cover = sceneArtwork ? undefined : options.story.video.backgroundMode === "gradient" ? undefined : availableCover; const backgroundFingerprint = sceneArtwork ? fingerprint(sceneArtwork.map((item) => ({ id: item.id, durationSeconds: item.durationSeconds, fingerprint: item.fingerprint, videoTreatment: item.videoTreatment, motionContext: item.motionContext, clip: item.clip }))) : cover ? await fileFingerprint(cover) : "generated-fallback-v1"; const audioFingerprint = await fileFingerprint(paths.audio); const subtitleFileFingerprint = needsSubtitles ? await fileFingerprint(paths.subtitlesSrt) : undefined; const inputFingerprint = videoFingerprint(audioFingerprint, subtitleFileFingerprint, backgroundFingerprint, videoSettings, options.story.title);
  const belowTarget = sceneArtwork ? await artworkBelowCanvas(sceneArtwork, videoSettings) : false; if (belowTarget) warnings.push(`Chapter ${options.chapter} visual sources are below the ${videoSettings.width}x${videoSettings.height} canvas; FFmpeg will scale it up.`);
  const currentOutput = await fileFingerprint(paths.video); if (!options.force && chapter.stages.video.status === "complete" && !chapter.stages.video.staleReason && chapter.video?.castArtworkFingerprint === castArtworkFingerprint && chapter.stages.video.fingerprint === inputFingerprint && currentOutput === chapter.stages.video.outputFingerprint && chapter.video) { options.onEvent?.({ status: "reused", chapter: options.chapter, state: chapter.stages.video }); return { chapter, reused: true, cover: Boolean(cover), scenes: sceneArtwork?.length ?? 0, warnings, belowTargetResolution: belowTarget }; }
  const started = Date.now(); const previousVideo = chapter.video; const previousStage = chapter.stages.video; chapter.stages.video = { status: "running", provider: "ffmpeg", model: options.processor.version, fingerprint: inputFingerprint, startedAt: new Date().toISOString() }; await persist(paths.chapterMeta, chapter); const staged = `${paths.video}.stage-${randomUUID()}.mp4`;
  try { options.onEvent?.({ status: "started", chapter: options.chapter, state: chapter.stages.video }); const input: ChapterVideoInput = { audio: paths.audio, subtitles: needsSubtitles ? paths.subtitlesSrt : undefined, cover, sceneArtwork: sceneArtwork?.map(({ path, durationSeconds, videoTreatment, motionContext, clip }) => ({ path, durationSeconds, videoTreatment, motionContext, clip })), storyTitle: options.story.title, audioDurationSeconds: chapter.audio.durationSeconds }; const probe = await options.processor.render(input, staged, videoSettings); await commitRenderedVideo(staged, paths.video, async outputFingerprint => { chapter.video = { castArtworkFingerprint, durationSeconds: probe.durationSeconds, codec: probe.videoCodec, width: probe.width, height: probe.height }; chapter.stages.video = { ...chapter.stages.video, status: "complete", outputFingerprint, completedAt: new Date().toISOString(), durationMs: Date.now() - started }; await persist(paths.chapterMeta, chapter); });
  } catch (error) { await rm(staged, { force: true }); chapter.video = previousVideo; const failureMessage = error instanceof Error ? error.message : String(error); chapter.stages.video = previousVideo && previousStage.status === "complete" ? previousStage : { ...previousStage, status: "failed", durationMs: Date.now() - started, error: { message: failureMessage } }; await persist(paths.chapterMeta, chapter); throw new VideoError(`Chapter ${options.chapter} video rendering failed: ${failureMessage}`, { cause: error }); }
  options.onEvent?.({ status: "completed", chapter: options.chapter, state: chapter.stages.video });
  return { chapter, reused: false, cover: Boolean(cover), scenes: sceneArtwork?.length ?? 0, warnings, belowTargetResolution: belowTarget };
}
export function videoFingerprint(audio: string | undefined, subtitles: string | undefined, background: string | undefined, settings: Story["video"], storyTitle?: string) { return fingerprint({ audio, subtitles, background, settings, ...(settings.introDurationSeconds > 0 ? { storyTitle, introText: "story-title-only" } : {}), version: VIDEO_PROCESSOR_VERSION }); }
async function findCover(root: string, slug: string) { for (const name of ["cover.jpg", "cover.jpeg", "cover.png"]) { const path = join(storyPaths(root, slug, 1).story, name); if (await exists(path)) return path; } return undefined; }
async function artworkBelowCanvas(sceneArtwork: Array<{ path: string; clip?: { width: number; height: number } }>, settings: VideoSettings) {
  for (const item of sceneArtwork) {
    const dimensions = item.clip ?? imageDimensions(await readFile(item.path));
    if (dimensions && (dimensions.width < settings.width || dimensions.height < settings.height)) return true;
  }
  return false;
}
async function approvedSceneArtwork(root: string, story: Story, chapter: number, durationSeconds: number) {
  const slug = story.slug;
  const raw = await readJsonIfExists<SceneManifest>(storyPaths(root, slug, chapter).scenesManifest);
  const parsed = raw ? sceneManifestSchema.safeParse(raw) : undefined;
  if (!parsed?.success || !parsed.data.scenes.length) return undefined;
  const enabled = enabledProductionScenes(parsed.data.scenes);
  if (!enabled.length) return undefined;
  const blockedArtwork = enabled.filter((scene) => ["rejected", "needs-regeneration"].includes(scene.artwork.review));
  if (blockedArtwork.length) {
    const scenes = blockedArtwork.map((scene) => `${scene.id} (${scene.artwork.review.replaceAll("-", " ")})`).join(", ");
    throw new VideoError(`Chapter ${chapter} is blocked by artwork for ${scenes}. In Scenes / Artwork, select a usable version or regenerate the affected images, then retry.`);
  }
  let timeline = retimeScenesToDuration(enabled, durationSeconds);
  let estimatedTiming = true;
  const manualTiming = parsed.data.manualTiming ?? parsed.data.manuallyEdited;
  const context = await loadVideoCastContext(root, slug);
  const reveals = context.reveals;
  const castArtworkFingerprint = await chapterVideoCastArtworkFingerprint(root, slug, chapter, enabled, context);
  const narration = await readTextIfExists(storyPaths(root, slug, chapter).narration) ?? "";
  const aligned = narration ? await readRevealAlignment(root, slug, chapter, narration) : undefined;
  if (aligned && !manualTiming && enabled.every(scene => scene.narrationText && scene.narrationStartWord != null && scene.narrationEndWord != null)) {
    // Old plans can be rendered against fresh alignment without regenerating art,
    // provided their saved excerpts still describe these exact word ranges.
    const bound = bindNarrationSpansForVideo(parsed.data.scenes, narration);
    if (bound && bound.filter(scene => !scene.disabled).every((scene, index) => scene.narrationText === enabled[index]!.narrationText &&
      scene.narrationEndWord === enabled[index]!.narrationEndWord && scene.narrationStartWord === enabled[index]!.narrationStartWord)) {
      const timed = timeNarrationScenes(bound, durationSeconds, aligned);
      if (timed.timingMethod === "aligned") { timeline = timed.scenes; estimatedTiming = false; }
    }
  }
  const hidden = timeline.map(scene => {
    const artworkPrompt = backingArtworkVersion(scene)?.prompt ?? scene.artwork.prompt ?? scene.visualPrompt;
    return verifySceneReveal({ ...scene, visualPrompt: artworkPrompt }, narration, reveals, chapter, aligned);
  });
  const originalScenes = new Map(enabled.map(scene => [scene.id, scene]));
  const result: Array<{ id: string; path: string; durationSeconds: number; fingerprint: string; videoTreatment?: SceneVideoTreatment; motionContext: SceneMotionContext; clip?: { path: string; durationSeconds: number; fingerprint: string; width: number; height: number } }> = [];
  for (const scene of cutAtIdentityReveals(timeline, hidden)) {
    if (!scene.artwork.imageFingerprint) {
      throw new VideoError(`Approved artwork for Scene ${scene.id} is missing recorded fingerprint.`);
    }
    const inspected = await inspectSceneArtwork(root, slug, chapter, scene.id, scene.artwork.imageFingerprint);
    if (inspected.availability === "missing") {
      throw new VideoError(`Approved artwork for Scene ${scene.id} is missing.`);
    }
    if (inspected.availability === "invalid") {
      if (inspected.corrupt) {
        throw new VideoError(`Approved artwork for Scene ${scene.id} is corrupt.`);
      }
      if (!inspected.matchesRecordedFingerprint) {
        throw new VideoError(`Approved artwork for Scene ${scene.id} does not match its recorded fingerprint.`);
      }
      throw new VideoError(`Approved artwork for Scene ${scene.id} is corrupt.`);
    }
    const backing = backingArtworkVersion(scene);
    const asset = backing ? await bestProductionAsset(root, story, chapter, scene.id, backing) : undefined;
    const usableAsset = asset && await validPngFingerprint(asset.path) === asset.fingerprint ? asset : undefined;
    result.push({ id: scene.id, path: usableAsset?.path ?? inspected.imagePath, durationSeconds: scene.endSeconds - scene.startSeconds, fingerprint: usableAsset?.fingerprint ?? scene.artwork.imageFingerprint, videoTreatment: scene.videoTreatment, motionContext: sceneMotionContext(scene), clip: await selectedMotionAsset(root, slug, { chapter, sceneId: scene.id }, originalScenes.get(scene.id)!) });
  }
  if (Math.abs(result.reduce((sum, item) => sum + item.durationSeconds, 0) - durationSeconds) > 0.02) throw new VideoError("Enabled scene artwork timing does not cover the mastered Chapter duration");
  return { scenes: result, castArtworkFingerprint, estimatedTiming: estimatedTiming && !manualTiming };
}
function bindNarrationSpansForVideo(scenes: SceneManifest["scenes"], narration: string) {
  try { return bindNarrationSpans(scenes, narration); } catch { return undefined; }
}
async function persist(path: string, chapter: Chapter) { chapter.updatedAt = new Date().toISOString(); await atomicWriteJson(path, chapterSchema.parse(chapter)); }
