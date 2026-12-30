import type { Job } from "./api.js";

const steps: Record<string, string> = {
  "scenes.chapter.started": "Preparing the scene plan",
  "scenes.chapter.draft": "Drafting scenes and image prompts",
  "scenes.chapter.review": "Reviewing scenes and image prompts",
  "scenes.chapter.completed": "Scene plan ready",
  "artwork.scene.started": "Generating artwork",
  "artwork.scene.completed": "Artwork saved",
  "video.chapter.started": "Rendering video",
  "video.chapter.completed": "Video ready",
  "video.chapter.alignment": "Aligning narration",
  "video.chapter.subtitles": "Preparing subtitles",
  "videoExport.preparing": "Checking the chapter range, recap clips, and music settings",
  "videoExport.checkingInputs": "Verifying the saved clips for the combined video",
  "videoExport.started": "Assembling the combined video",
  "videoExport.finalizing": "Verifying and saving the combined MP4",
  "videoExport.mixingMusic": "Mixing the background music into the video",
  "videoExport.completed": "Combined video saved",
  "audio.chapter.started": "Mastering chapter audio",
  "audio.chapter.completed": "Mastered audio ready",
  "alignment.chapter.started": "Aligning narration to audio",
  "subtitles.chapter.started": "Generating subtitle timing",
  "subtitles.chapter.completed": "Subtitles saved",
  "qa.recheck.started": "Checking the saved chapter text",
  "qa.repair.started": "Repairing selected QA findings",
  "qa.safefix.started": "Applying safe QA fixes",
};

const stages: Record<string, string> = {
  ingestion: "Loading source text",
  translation: "Translating chapter text",
  narration: "Preparing narration",
  qa: "Checking chapter quality",
  storyBible: "Updating the Story Bible",
  continuity: "Checking continuity",
  tts: "Synthesizing speech",
  audioMastering: "Mastering audio",
  alignment: "Aligning narration",
  subtitles: "Generating subtitles",
  scenePlanning: "Planning scenes",
  artwork: "Generating artwork",
  video: "Rendering video",
  videoExport: "Building combined video",
  audiobook: "Building audiobook",
};

const humanize = (value: string) => value
  .replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[._-]+/g, " ").replace(/^./, (first) => first.toUpperCase());

export function jobStageLabel(stage: string): string {
  return stages[stage] ?? humanize(stage);
}

const count = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

export function jobProgressDetail(job: Job): string {
  if (job.status === "queued") return "Waiting to start";
  if (job.status !== "running") return humanize(job.status);
  const progress = job.progress;
  const event = progress?.event;
  const type = typeof event?.type === "string" ? event.type : typeof progress?.type === "string" ? progress.type : "";
  const stage = event?.stage ?? progress?.stage ?? job.payload?.stage;
  const detail = [event?.detail, progress?.detail].find((value): value is string => typeof value === "string" && Boolean(value.trim()));
  const label = [
    progress?.label,
    steps[type],
    typeof stage === "string" && stage ? jobStageLabel(stage) : undefined,
    typeof progress?.phase === "string" ? humanize(progress.phase) : undefined,
    type ? humanize(type) : undefined,
  ].find((value): value is string => typeof value === "string" && Boolean(value.trim()));
  const chapter = count(progress?.chapter ?? event?.chapter ?? job.payload?.chapter ??
    (job.payload?.from === job.payload?.to ? job.payload?.from : undefined));
  const scene = progress?.scene ?? event?.scene;
  const total = count(event?.total ?? progress?.total ?? progress?.chapterTotal);
  const index = count(event?.index ?? progress?.index);
  const completed = count(event?.completed ?? progress?.completed);
  const position = total && completed !== undefined && completed <= total
    ? `${completed} of ${total} complete`
    : total && index && index <= total ? `${index} of ${total}` : undefined;
  const chunk = count(event?.currentChunk ?? progress?.currentChunk);
  const chunks = count(event?.totalChunks ?? progress?.totalChunks);
  const chunkPosition = chunks && chunk && chunk <= chunks ? `Part ${chunk} of ${chunks}` : undefined;
  return [chapter ? `Chapter ${chapter}` : undefined, typeof scene === "string" ? humanize(scene) : undefined,
    label, detail && detail !== label ? detail : undefined, position, chunkPosition,
    !label && !detail ? "Waiting for the first progress update" : undefined,
  ].filter(Boolean).join(" · ");
}
