import { summaryPath } from "../src/summaries/service.js";
import { summarySchema } from "../src/summaries/types.js";
import { fileFingerprint } from "../src/utils/file-fingerprint.js";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { generateStoredSubtitles, subtitleFingerprint } from "../src/subtitles/chapter-subtitles.js";
import { toSrt } from "../src/subtitles/srt.js";
import { generateSubtitleTiming, segmentNarration } from "../src/subtitles/timing.js";
import { toVtt } from "../src/subtitles/vtt.js";
import { FfmpegVideoTools } from "../src/video/ffmpeg-video.js";
import { renderStoredChapterVideo, videoFingerprint } from "../src/video/chapter-video.js";
import { buildVideoArgs, validateChapterVideo, ChapterVideoInput, VideoProcessor } from "../src/video/renderer.js";
import { assembleVideoExport, buildVideoExportArgs, listSummaryVideos, VideoExportProcessor } from "../src/video/video-export.js";
import { AudioProbe } from "../src/audio/ffmpeg.js";
import { chapterSchema } from "../src/domain/chapter.js";
import { atomicWrite, atomicWriteJson } from "../src/storage/atomic-write.js";
import { storyPaths } from "../src/storage/paths.js";
import { testStory } from "./helpers.js";

class FakeVideo implements VideoProcessor { readonly version = "fake-video-v1"; calls = 0; input?: ChapterVideoInput; async render(input: ChapterVideoInput, output: string, settings: any) { this.input = input; this.calls++; await atomicWrite(output, Buffer.from(`video-${this.calls}`)); return { durationSeconds: 13, videoCodec: "h264", audioCodec: "aac", width: settings.width, height: settings.height, container: "mp4" }; } }
class FakeVideoExport implements VideoExportProcessor { readonly version = "fake-export-v1"; calls = 0; order: number[] = []; async assemble(chapters: any[], output: string) { this.calls++; this.order = chapters.map((item) => item.chapter); await atomicWrite(output, Buffer.from(`export-${this.calls}`)); return { durationSeconds: 26, videoCodec: "h264", audioCodec: "aac", width: 1920, height: 1080, container: "mp4" }; } }

async function fixture(numbers = [1]) { const root = await mkdtemp(join(tmpdir(), "story-video-")); const story = testStory(); const complete = { status: "complete" as const, fingerprint: "in", outputFingerprint: "out" }; for (const chapter of numbers) { const paths = storyPaths(root, story.slug, chapter); const now = new Date().toISOString(); const metadata = chapterSchema.parse({ chapter, originalTitle: `Title ${chapter}`, sourceLanguage: story.sourceLanguage, outputLanguage: story.outputLanguage, counts: { originalCharacters: 10, englishWords: 8, narrationWords: 8 }, createdAt: now, updatedAt: now, stages: { ingestion: complete, translation: complete, narration: { ...complete, outputFingerprint: `narration-${chapter}` }, qa: complete, storyBible: complete, tts: complete, audioMastering: { ...complete, outputFingerprint: `audio-${chapter}` }, subtitles: { status: "pending" }, video: { status: "pending" } }, audio: { durationSeconds: 10, codec: "mp3", container: "mp3" } }); await atomicWriteJson(paths.chapterMeta, metadata); await atomicWrite(paths.narration, "The lantern opened. A long road waited beyond the door, quiet and silver."); await atomicWrite(paths.audio, Buffer.from("mastered-audio")); } return { root, story }; }

describe("deterministic subtitles", () => {
  it("segments sentences and long phrases into readable caption chunks", () => { const chunks = segmentNarration("First sentence. This is a much longer sentence, with a clause that should split into a readable second caption!", 42); expect(chunks.length).toBeGreaterThan(2); expect(chunks.every((chunk) => chunk.length <= 42)).toBe(true); });
  it("allocates ordered timing and makes the final cue end at the mastered duration", () => { const document = generateSubtitleTiming("One short line. A second, somewhat longer spoken sentence. The end.", 12.345, testStory().subtitles); expect(document.cues[0]!.startSeconds).toBe(0); expect(document.cues.at(-1)!.endSeconds).toBe(12.345); for (let index = 1; index < document.cues.length; index++) expect(document.cues[index]!.startSeconds).toBe(document.cues[index - 1]!.endSeconds); });
  it("formats standards-compliant SRT and WebVTT timestamps", () => { const document = generateSubtitleTiming("Opening line. Closing line.", 5.25, testStory().subtitles); expect(toSrt(document)).toMatch(/1\n00:00:00,000 -->/); expect(toSrt(document)).toContain("00:00:05,250"); expect(toVtt(document)).toMatch(/^WEBVTT\n\n00:00:00\.000 -->/); });
  it("reuses subtitle files and invalidates only from relevant settings", async () => { const { root, story } = await fixture(); const first = await generateStoredSubtitles({ root, story, chapter: 1 }); const second = await generateStoredSubtitles({ root, story, chapter: 1 }); expect(first.reused).toBe(false); expect(second.reused).toBe(true); const changed = { ...story, subtitles: { ...story.subtitles, maxCharactersPerLine: 36 } }; expect((await generateStoredSubtitles({ root, story: changed, chapter: 1 })).reused).toBe(false); expect(subtitleFingerprint("n", "a", story.subtitles)).not.toBe(subtitleFingerprint("n", "a", changed.subtitles)); });
});

describe("chapter video", () => {
  it("generates FFmpeg arguments for fallback, intro, audio, and optional subtitles", () => { const story = testStory(); const args = buildVideoArgs({ audio: "audio.mp3", subtitles: "subtitles.srt", storyTitle: "Book", chapterLabel: "Chapter 1", chapterTitle: "Opening", audioDurationSeconds: 10 }, "video.mp4", { ...story.video, width: 1280, height: 720, subtitleMode: "both" }); const command = args.join(" "); expect(command).toContain("color=c="); expect(command).toContain("drawtext="); expect(command).toContain("subtitles=filename="); expect(command).toContain("mov_text"); expect(command).toContain("libx264"); });
  it("renders the story title without chapter text on chapter intros", async () => {
    const { root, story } = await fixture();
    try {
      const processor = new FakeVideo();
      const videoStory = { ...story, video: { ...story.video, subtitleMode: "none" as const } };
      await renderStoredChapterVideo({ root, story: videoStory, chapter: 1, processor });
      const command = buildVideoArgs(processor.input!, "out.mp4", videoStory.video).join(" ");
      expect(command).toContain(`drawtext=text='${story.title}'`);
      expect(command).not.toContain("Chapter 1");
      expect(command).not.toContain("Title 1");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it("uses compact burned captions and omits subtitles when disabled", () => { const story = testStory(); const input = { audio: "audio.mp3", subtitles: "subtitles.srt", storyTitle: "Book", chapterLabel: "Chapter 1", chapterTitle: "Opening", audioDurationSeconds: 10 }; const burned = buildVideoArgs(input, "video.mp4", { ...story.video, subtitleMode: "burn" }).join(" "); expect(burned).toContain("FontSize=12"); expect(burned).toContain("MarginV=14"); const disabled = buildVideoArgs(input, "video.mp4", { ...story.video, subtitleMode: "none" }).join(" "); expect(disabled).not.toContain("subtitles=filename="); expect(disabled).not.toContain("mov_text"); });
  it("validates ffprobe video streams, codec, resolution, and duration", async () => { const tools = new FfmpegVideoTools("ffmpeg", "ffprobe", async () => ({ stdout: JSON.stringify({ format: { duration: "13", format_name: "mp4" }, streams: [{ codec_type: "video", codec_name: "h264", width: 1920, height: 1080 }, { codec_type: "audio", codec_name: "aac" }] }), stderr: "" })); await expect(tools.probe("video.mp4")).resolves.toMatchObject({ videoCodec: "h264", audioCodec: "aac", width: 1920 }); expect(() => validateChapterVideo({ durationSeconds: 13, videoCodec: "h264", audioCodec: "aac", width: 720, height: 480, container: "mp4" }, testStory().video, 13)).toThrow("Expected 1920x1080"); });
  it("reuses video fingerprints and video settings invalidate no upstream stage", async () => { const { root, story } = await fixture(); await generateStoredSubtitles({ root, story, chapter: 1 }); const processor = new FakeVideo(); const first = await renderStoredChapterVideo({ root, story, chapter: 1, processor }); const second = await renderStoredChapterVideo({ root, story, chapter: 1, processor }); expect(first.reused).toBe(false); expect(second.reused).toBe(true); const changed = { ...story, video: { ...story.video, quality: 24 } }; await renderStoredChapterVideo({ root, story: changed, chapter: 1, processor }); expect(processor.calls).toBe(2); const metadata = chapterSchema.parse(JSON.parse(await readFile(storyPaths(root, story.slug, 1).chapterMeta, "utf8"))); expect(metadata.stages.tts.status).toBe("complete"); expect(metadata.stages.audioMastering.status).toBe("complete"); expect(videoFingerprint("a", "s", "b", story.video, "t")).not.toBe(videoFingerprint("a", "s", "b", changed.video, "t")); });
  it("refreshes an intro title when the book title changes",async()=>{
    const {root,story}=await fixture();try{await generateStoredSubtitles({root,story,chapter:1});const processor=new FakeVideo();await renderStoredChapterVideo({root,story,chapter:1,processor});
      const renamed={...story,title:"A renamed book"};expect((await renderStoredChapterVideo({root,story:renamed,chapter:1,processor})).reused).toBe(false);expect(processor.calls).toBe(2);
      const withoutIntro={...story.video,introDurationSeconds:0};expect(videoFingerprint("a","s","b",withoutIntro,"Old")).toBe(videoFingerprint("a","s","b",withoutIntro,"New"));
    }finally{await rm(root,{recursive:true,force:true});}
  });
  it("keeps committed metadata when a completion observer fails", async () => {
    const {root,story}=await fixture();try {
      await generateStoredSubtitles({root,story,chapter:1}); const processor=new FakeVideo();
      await renderStoredChapterVideo({root,story,chapter:1,processor});
      await expect(renderStoredChapterVideo({root,story,chapter:1,processor,force:true,onEvent(event){if(event.status === "completed") throw new Error("observer failed");}})).rejects.toThrow("observer failed");
      const paths=storyPaths(root,story.slug,1), chapter=chapterSchema.parse(JSON.parse(await readFile(paths.chapterMeta,"utf8")));
      expect(chapter.stages.video.status).toBe("complete");expect(chapter.stages.video.outputFingerprint).toBe(await fileFingerprint(paths.video));
      expect((await renderStoredChapterVideo({root,story,chapter:1,processor})).reused).toBe(true);
    } finally {await rm(root,{recursive:true,force:true});}
  });
  it("restores chapter state when a starting observer fails", async () => {
    const {root,story}=await fixture();try {
      await generateStoredSubtitles({root,story,chapter:1});const processor=new FakeVideo();
      await expect(renderStoredChapterVideo({root,story,chapter:1,processor,onEvent(){throw new Error("observer failed");}})).rejects.toThrow("observer failed");
      expect(processor.calls).toBe(0);const chapter=chapterSchema.parse(JSON.parse(await readFile(storyPaths(root,story.slug,1).chapterMeta,"utf8")));expect(chapter.stages.video.status).toBe("failed");
    } finally {await rm(root,{recursive:true,force:true});}
  });
  it("keeps the previous chapter file and metadata when a replacement renderer returns an empty file",async()=>{
    const {root,story}=await fixture();try{await generateStoredSubtitles({root,story,chapter:1});await renderStoredChapterVideo({root,story,chapter:1,processor:new FakeVideo()});
      const paths=storyPaths(root,story.slug,1),previous=await readFile(paths.video),metadata=chapterSchema.parse(JSON.parse(await readFile(paths.chapterMeta,"utf8")));
      const empty:VideoProcessor={version:"empty",async render(input,output,settings){await atomicWrite(output,Buffer.alloc(0));return {durationSeconds:input.audioDurationSeconds+settings.introDurationSeconds,width:settings.width,height:settings.height,videoCodec:"h264",audioCodec:"aac",container:"mp4"};}};
      await expect(renderStoredChapterVideo({root,story,chapter:1,processor:empty,force:true})).rejects.toThrow("empty");expect(await readFile(paths.video)).toEqual(previous);expect(chapterSchema.parse(JSON.parse(await readFile(paths.chapterMeta,"utf8"))).stages.video.outputFingerprint).toBe(metadata.stages.video.outputFingerprint);
    }finally{await rm(root,{recursive:true,force:true});}
  });
  it("keeps the previous chapter video when a presentation rerender fails", async () => {
    const { root, story } = await fixture();
    await generateStoredSubtitles({ root, story, chapter: 1 });
    await renderStoredChapterVideo({ root, story, chapter: 1, processor: new FakeVideo() });
    const path = storyPaths(root, story.slug, 1);
    const previousBytes = await readFile(path.video);
    const failed: VideoProcessor = { version: "failed", render: async () => { throw new Error("transition failure"); } };
    await expect(renderStoredChapterVideo({ root, story: { ...story, video: { ...story.video, transition: { mode: "slide", durationSeconds: 0.4 } } }, chapter: 1, processor: failed })).rejects.toThrow("transition failure");
    expect(await readFile(path.video)).toEqual(previousBytes);
    const metadata = chapterSchema.parse(JSON.parse(await readFile(path.chapterMeta, "utf8")));
    expect(metadata.video?.durationSeconds).toBe(13);
    expect(metadata.stages.video.status).toBe("complete");
  });
});

describe("combined video export", () => {
  it("preserves numeric chapter ordering and caches unchanged exports", async () => { const { root, story } = await fixture([2, 1]); const renderer = new FakeVideo(); for (const chapter of [2, 1]) { await generateStoredSubtitles({ root, story, chapter }); await renderStoredChapterVideo({ root, story, chapter, processor: renderer }); } const processor = new FakeVideoExport(); const first = await assembleVideoExport({ root, story, from: 1, to: 2, processor }); const second = await assembleVideoExport({ root, story, from: 1, to: 2, processor }); expect(first.reused).toBe(false); expect(second.reused).toBe(true); expect(processor.order).toEqual([1, 2]); expect(processor.calls).toBe(1); const command = buildVideoExportArgs("chapters.ffconcat", "book.mp4", "chapters.ffmeta").join(" "); expect(command).toContain("map_chapters"); expect(command).not.toContain("filter_complex"); });
  it("rejects a combined export with the wrong codecs or container", async () => { const { root, story } = await fixture(); const renderer = new FakeVideo(); await generateStoredSubtitles({ root, story, chapter: 1 }); await renderStoredChapterVideo({ root, story, chapter: 1, processor: renderer }); const invalid: VideoExportProcessor = { version: "invalid-export", assemble: async (_chapters, output) => { await atomicWrite(output, Buffer.from("invalid")); return { durationSeconds: 13, videoCodec: "vp9", audioCodec: "opus", width: 1920, height: 1080, container: "webm" }; } }; await expect(assembleVideoExport({ root, story, from: 1, to: 1, processor: invalid })).rejects.toThrow("H.264/AAC MP4"); });
});


describe("summary video inserts", () => {
  it("orders recap and closing clips, preserves chapter metadata and invalidates changed clips", async () => {
    const { root, story } = await fixture();
    await generateStoredSubtitles({ root, story, chapter: 1 });
    await renderStoredChapterVideo({ root, story, chapter: 1, processor: new FakeVideo() });
    const id = "sum_12345678-1234-1234-1234-123456789abc";
    const path = summaryPath(root, story.slug, id), videoPath = join(path.slice(0, -5), "video.mp4");
    await atomicWrite(videoPath, "summary clip");
    const now = new Date().toISOString();
    const record = summarySchema.parse({ id, storyId: story.slug, title: "Opening recap", chapters: [1], summaryType: "brief", sourceMode: "translated", targetLength: { words: 100 }, text: "Recap", status: "complete", origin: "manual", createdAt: now, updatedAt: now, provenance: { model: { provider: "openai", model: "fake" }, promptVersion: "test", chapterSources: [], levels: [] }, video: { status: "current", inputFingerprint: "input", outputFingerprint: await fileFingerprint(videoPath), durationSeconds: 5 } });
    await atomicWriteJson(path, record);
    expect(await listSummaryVideos(root, story.slug)).toEqual([{ id, title: record.title, durationSeconds: 5 }]);
    let calls = 0; let titles: string[] = [];
    const processor: VideoExportProcessor = { version: "summary-test", assemble: async (clips, output) => { calls++; titles = clips.map((clip) => clip.title); await atomicWrite(output, `edition-${calls}`); return { durationSeconds: clips.reduce((sum, clip) => sum + clip.durationSeconds, 0), width: 1920, height: 1080, videoCodec: "h264", audioCodec: "aac", container: "mp4" }; } };
    const options = { root, story, from: 1, to: 1, processor, summaries: { beginning: [id], ending: [id] } };
    const first = await assembleVideoExport(options);
    expect(titles).toEqual(["Opening recap", "Title 1", "Opening recap"]);
    expect(first.manifest.chapters).toHaveLength(1); expect(first.manifest.summaries.map((clip) => clip.placement)).toEqual(["beginning", "ending"]);
    expect(first.manifest.edition).toMatch(/^sum-/);
    expect((await assembleVideoExport(options)).reused).toBe(true);
    await atomicWrite(videoPath, "changed summary");
    await expect(assembleVideoExport(options)).rejects.toThrow("needs a current video");
    expect(await listSummaryVideos(root, story.slug)).toEqual([]);
    await atomicWriteJson(path, { ...record, video: { ...record.video, outputFingerprint: await fileFingerprint(videoPath) } });
    expect((await assembleVideoExport(options)).reused).toBe(false); expect(calls).toBe(2);
  });
});
