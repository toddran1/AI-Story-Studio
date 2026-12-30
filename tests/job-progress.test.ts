import { describe, expect, it } from "vitest";
import { jobProgressDetail } from "../apps/web/src/job-progress.js";
import type { Job } from "../apps/web/src/api.js";

const job: Job = { id: "test", story: "demo-story", type: "videoExport", status: "running" };

describe("Activity progress detail", () => {
  it("distinguishes chapter rendering from assembly and finalization", () => {
    expect(jobProgressDetail({ ...job, progress: { type: "video.chapter.started", chapter: 4, index: 2, total: 3 } }))
      .toBe("Chapter 4 · Rendering video · 2 of 3");
    expect(jobProgressDetail({ ...job, progress: { type: "videoExport.started", total: 3 } })).toBe("Assembling the combined video");
    expect(jobProgressDetail({ ...job, progress: { type: "videoExport.finalizing" } })).toBe("Verifying and saving the combined MP4");
  });

  it("shows nested stage and chunk information for non-video jobs", () => {
    expect(jobProgressDetail({ ...job, type: "stageExecution", progress: { chapter: 8, event: { stage: "tts", currentChunk: 2, totalChunks: 4 } } }))
      .toBe("Chapter 8 · Synthesizing speech · Part 2 of 4");
  });

  it("distinguishes queued work from a started job with no progress updates", () => {
    expect(jobProgressDetail({ ...job, status: "queued", progress: { type: "videoExport.started" } })).toBe("Waiting to start");
    expect(jobProgressDetail(job)).toBe("Waiting for the first progress update");
  });
});
