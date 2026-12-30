import { selectChapterRange } from "../../src/batch/range.js";
import { loadImportedChapters } from "../../src/source/importer.js";
import { queueActivity } from "./activity-jobs.js";
import { usageCsv } from "../../src/cost/export.js";
import { subscriptionProcessing } from "../../src/cost/subscription-processing.js";
import { getChapterStatusReadRevision } from "../../src/studio/chapter-status-revision.js";
import { listSummaryVideos } from "../../src/video/video-export.js";
import { visualRoleSchema } from "../../src/domain/visual-profile.js";
import { streamSourceInspection } from "./source-inspection-stream.js";
import { randomUUID } from "node:crypto";
import { getStoryBible } from "./catalog.js";
import { loadStory } from "../../src/config/load-config.js";
import { createReadStream } from "node:fs";
import { mkdir, open, rm, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { deleteMusicTrack, getMusicTrack, importMusicTrack, listMusicTracks, musicTrackPath, updateMusicTrack } from "../../src/music/library.js";
import { backgroundMusicSettingsSchema } from "../../src/music/types.js";
import { chapterMusicExportPath, chapterMusicExportManifestSchema } from "../../src/music/chapter-export.js";
import { atomicWriteJson } from "../../src/storage/atomic-write.js";
import { withStoryLock, StoryLockConflictError } from "../../src/storage/story-lock.js";
import { getAudioDashboard, getAudioSummary, getAudioChapterPage, getCanonicalEntitiesPage, getCanonicalEntityAudit, getCanonicalEntityDetail, getCanonicalEntityHistory, getCanonicalEntityUsage, getChapter, getChapterPage, requireChapterMediaPaths, getContinuityReview, getContinuityPage, getContinuitySummary, getMinorReferencesPage, getOutputsLibrary, getOutputsSummary, getOutputsPage, outputGroupSchema, getQaDashboard, getQaPage, getQaSummary, qaStatusFilterSchema, getScenesDashboard, getScenesIndex, getScenesIndexRow, getScenesChapter, getStoryBibleView, getStoryDashboard, getProductionStatus, getStoryOverview, getSummariesContext, getStoryBibleHealth, getStoryBibleReview, getStoryBibleReviewSummary, getSuppressedCanonicalEntities, getVideoDashboard, getVideoSummary, getVideoChapterPage, listStories, updateStorySettings, chapterFilterSchema, entityReadinessFilterSchema, bibleReviewKindSchema, bibleReviewStatusSchema } from "./catalog.js";
import { isActivityUpdate, JobConflictError } from "./job-manager.js";
import { listJobErrors } from "./job-error-history.js";
import { StudioOperations } from "./operations.js";
import { exportPaths, mediaDownloadName, padChapterNumber, previewPaths, rangeMediaDownloadName, sanitizeFilenamePart, sceneImagePath, sceneVersionImagePath, storyPaths, videoExportPaths, visualProfileRefPath, voicePreviewPaths } from "../../src/storage/paths.js";
import { SceneManifest, sceneManifestSchema } from "../../src/scenes/types.js";
import { sceneRegenerationModeSchema } from "../../src/scenes/regeneration.js";
import { bestProductionAsset, validPngFingerprint } from "../../src/artwork/generator.js";
import { readJsonIfExists, readTextIfExists } from "../../src/storage/story-files.js";
import { BatchValidationError, ConfigurationError, ProviderError, SceneError, StorageError } from "../../src/pipeline/errors.js";
import { SummaryArtifactNotFoundError } from "../../src/summaries/visuals.js";
import { SummarySceneProposalConflictError } from "../../src/summaries/media.js";
import { WebHttpError } from "../../src/source/web/http-client.js";
import { SourceOperationError } from "../../src/source/errors.js";
import { logger } from "../../src/utils/logger.js";
import { backupPath } from "../../src/studio/projects.js";
import { exists } from "../../src/storage/story-files.js";
import { durableJobStatusSchema } from "../../src/queue/types.js";
import { QueueConflictError, QueueNotFoundError } from "../../src/queue/repository.js";
import { productionForceSchema } from "../../src/production/types.js";
import { createErrorDiagnostic } from "../../src/errors/diagnostic.js";
import { QaFindingLifecycleConflictError } from "../../src/qa/review.js";
import { findVisualReferenceFile, mimeForVisualReferenceExtension } from "../../src/visual-canon/assets.js";
import { artDirectionPresetEditSchema, createArtDirectionPresetSchema } from "../../src/domain/art-direction.js";
import { musicProviderCatalog, musicProviderRegistry } from "../../src/music/providers/registry.js";
import { discardMusicCandidate, listMusicGenerations, musicCandidatePath, readMusicGeneration, saveMusicCandidate, startMusicGeneration } from "../../src/music/generation.js";
import { deleteMusicBed, listMusicBeds, saveMusicBed } from "../../src/music/music-bed.js";
import { buildStoryMusicContext, rankMusicTracks, suggestMusicConcepts } from "../../src/music/recommendations.js";
import { fileFingerprint } from "../../src/utils/file-fingerprint.js";
import { listSummaryMusicExports, summaryMusicExportPath, summaryMusicExportManifestSchema } from "../../src/music/summary-export.js";
import { buildMusicMixPreview, buildMusicMixPreviewFromSource } from "../../src/music/preview.js";
import { exportMusicSelectionSchema, musicOverridesSchema } from "../../src/music/types.js";

const MAX_BODY_BYTES = 50_000_000;
const MAX_JSON_BYTES = 1_000_000;
class HttpError extends Error { constructor(message: string, readonly status: number) { super(message); } }
const sourceInspectJsonSchema = z.object({
  url: z.url(), type: z.enum(["web", "fanqie"]).optional(), from: z.number().int().positive().optional(),
  to: z.number().int().positive().optional(), chapter: z.number().int().positive().optional(),
  splitChapters: z.boolean().optional(), allowGaps: z.boolean().optional(),
  acquisition: z.enum(["html", "bulk-download"]).optional(),
}).strict();
const directoryInspectSchema = z.object({ files: z.array(z.object({ name: z.string().min(1).max(255), text: z.string() }).strict()).min(1).max(2_000), allowGaps: z.boolean().optional() }).strict();

export function createApiHandler(operations: StudioOperations) {
  return async function handle(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
    const url = new URL(request.url ?? "/", "http://localhost"); if (!url.pathname.startsWith("/api/")) return false;
    try {
      validateLocalRequest(request);
      if (request.method === "GET" && url.pathname === "/api/health") return send(response, 200, { status: "ready", binding: "localhost", credentials: { openai: "server-only", gemini: "server-only", kimi: "server-only", fish: "server-only" } });
      if (url.pathname === "/api/music/providers" && request.method === "GET") return send(response, 200, { providers: musicProviderCatalog() });
      const conceptsMatch = /^\/api\/stories\/([a-z0-9-]+)\/music-concepts$/.exec(url.pathname);
      if (conceptsMatch && request.method === "GET") { const story = await loadStory(storyPaths(operations.root, conceptsMatch[1]!, 1).storyConfig); return send(response, 200, { context: buildStoryMusicContext(story), concepts: suggestMusicConcepts(story), recommendedTracks: rankMusicTracks(story, await listMusicTracks(operations.root)).slice(0, 5) }); }
      const mixPreviewMatch = /^\/api\/stories\/([a-z0-9-]+)\/music-preview$/.exec(url.pathname);
      if (mixPreviewMatch && request.method === "POST") { const input = z.object({ chapter: z.number().int().positive(), music: exportMusicSelectionSchema, overrides: musicOverridesSchema.optional(), position: z.enum(["beginning", "middle"]).default("middle") }).strict().parse(await jsonBody(request)); const story = await loadStory(storyPaths(operations.root, mixPreviewMatch[1]!, 1).storyConfig); const path = await buildMusicMixPreview(operations.root, story, input.chapter, input.music, input.overrides, input.position); return sendFile(request, response, path, "audio/mpeg"); }
      if (url.pathname === "/api/music/beds" && request.method === "GET") return send(response, 200, { beds: await listMusicBeds(operations.root) });
      if (url.pathname === "/api/music/beds" && request.method === "POST") return send(response, 201, await saveMusicBed(operations.root, await jsonBody(request)));
      const bedMatch = /^\/api\/music\/beds\/(bed_[a-f0-9]{24})$/.exec(url.pathname);
      if (bedMatch && request.method === "PUT") return send(response, 200, await saveMusicBed(operations.root, await jsonBody(request), bedMatch[1]));
      if (bedMatch && request.method === "DELETE") { await deleteMusicBed(operations.root, bedMatch[1]!); return send(response, 200, { deleted: bedMatch[1] }); }
      if (url.pathname === "/api/music/generations" && request.method === "GET") { const jobs = await listMusicGenerations(operations.root); return send(response, 200, { jobs, usage: { category: "music_generation", completedCount: jobs.filter((job) => ["complete", "saved"].includes(job.status)).length, requestedDurationSeconds: jobs.filter((job) => ["complete", "saved"].includes(job.status)).reduce((sum, job) => sum + (job.request.durationSeconds ?? 0), 0), estimatedCostUsd: null } }); }
      if (url.pathname === "/api/music/generations" && request.method === "POST") {
        const input = z.object({ provider: z.string(), request: z.unknown() }).strict().parse(await jsonBody(request));
        const provider = musicProviderRegistry().find((item) => item.id === input.provider);
        if (!provider) throw new HttpError("Music provider is unavailable or not configured", 400);
        const job = startMusicGeneration(operations.root, input.request, provider); await job.ready; void job.run.catch((error) => logger.error({ err: error, generationId: job.id }, "Music generation persistence failed"));
        return send(response, 202, { id: job.id });
      }
      const generationMatch = /^\/api\/music\/generations\/([a-f0-9-]{36})$/.exec(url.pathname);
      if (generationMatch && request.method === "GET") { const job = await readMusicGeneration(operations.root, generationMatch[1]!); return job ? send(response, 200, job) : send(response, 404, { error: "Music generation not found" }); }
      if (generationMatch && request.method === "DELETE") { await discardMusicCandidate(operations.root, generationMatch[1]!); return send(response, 200, { discarded: generationMatch[1] }); }
      const generationAudioMatch = /^\/api\/music\/generations\/([a-f0-9-]{36})\/audio$/.exec(url.pathname);
      if (generationAudioMatch && request.method === "GET") { const path = await musicCandidatePath(operations.root, generationAudioMatch[1]!); return path ? sendFile(request, response, path, "audio/mpeg") : send(response, 404, { error: "Music candidate not found" }); }
      const generationSaveMatch = /^\/api\/music\/generations\/([a-f0-9-]{36})\/save$/.exec(url.pathname);
      if (generationSaveMatch && request.method === "POST") { const input = z.object({ title: z.string().trim().min(1).max(200).optional() }).strict().parse(await jsonBody(request)); return send(response, 201, await saveMusicCandidate(operations.root, generationSaveMatch[1]!, input.title)); }
      if (request.method === "GET" && url.pathname === "/api/stories") { const warnings: string[] = []; const stories = await listStories(operations.root, warnings); return send(response, 200, { stories, warnings }); }
      if (request.method === "GET" && url.pathname === "/api/novel/providers") return send(response, 200, { providers: operations.novelProviders() });
      if (request.method === "POST" && url.pathname === "/api/novel/search") return send(response, 200, await operations.searchNovelSources(await jsonBody(request)));
      const providerHealthMatch = /^\/api\/novel\/providers\/([a-z0-9-]+)\/health$/.exec(url.pathname);
      if (providerHealthMatch && request.method === "POST") return send(response, 200, await operations.diagnoseNovelProvider(providerHealthMatch[1]!));
      const providerStatusMatch = /^\/api\/novel\/providers\/([a-z0-9-]+)\/status$/.exec(url.pathname);
      if (providerStatusMatch && request.method === "PUT") return send(response, 200, operations.setNovelProviderEnabled(providerStatusMatch[1]!, await jsonBody(request)));
      if (request.method === "GET" && url.pathname === "/api/costs") return send(response, 200, await operations.appCostAnalytics(costFilters(url)));
      if (request.method === "POST" && url.pathname === "/api/stories") return send(response, 201, { story: await operations.createStory(await jsonBody(request)) });
      if (request.method === "POST" && url.pathname === "/api/stories/from-inspection") { const input = z.object({ inspectionId: z.string().uuid(), story: z.unknown() }).strict().parse(await jsonBody(request)); return send(response, 201, { story: await operations.createStoryWithInspection(input.story, input.inspectionId) }); }
      if (request.method === "GET" && url.pathname === "/api/settings") return send(response, 200, { settings: await operations.getGlobalSettings(), system: await operations.getSystemStatus() });
      if (request.method === "PUT" && url.pathname === "/api/settings") return send(response, 200, { settings: await operations.updateGlobalSettings(await jsonBody(request)) });
      if (request.method === "POST" && url.pathname === "/api/backups/restore") { const upload = await receiveUpload(request, operations.root, 4 * 1024 * 1024 * 1024); try { return send(response, 201, await operations.restoreBackup(upload)); } finally { await rm(upload, { force: true }); } }
      const backupDownload = /^\/api\/backups\/([a-f0-9-]{36})\.zip$/.exec(url.pathname);
      if (backupDownload && request.method === "GET") return sendFile(request, response, backupPath(operations.root, backupDownload[1]!), "application/zip");
      if (request.method === "GET" && url.pathname === "/api/jobs") {
        const activitySince = z.coerce.number().int().nonnegative().optional().parse(url.searchParams.get("activitySince") ?? undefined);
        const jobs = operations.jobs.list(activitySince); const warnings: string[] = [];
        if (operations.queue) { try {
          const repository = operations.queue.repository;
          const pages = await Promise.all([undefined, "queued", "running", "paused"].map(async status => {
            const first = await repository.listJobs({ page: 1, pageSize: 100, status: status as "queued" | "running" | "paused" | undefined });
            const items = [...first.items];
            if (status) for (let page = 2; page <= first.pages; page++) items.push(...(await repository.listJobs({ page, pageSize: 100, status: status as "queued" | "running" | "paused" })).items);
            return items;
          }));
          const queueJobs = [...new Map(pages.flat().map(job => [job.id, job])).values()].map(queueActivity);
          jobs.push(...(activitySince === undefined ? queueJobs : queueJobs.filter(job => isActivityUpdate(job, activitySince))));
        } catch (error) {
          logger.warn({ error }, "Production queue activity could not be loaded");
          warnings.push("Production queue activity is temporarily unavailable. Direct jobs are still updating.");
        } }
        return send(response, 200, { jobs: jobs.map(job => publicJob(job, operations.root)), ...(warnings.length ? { warnings } : {}) });
      }
      const errorHistoryMatch = /^\/api\/stories\/([a-z0-9]+(?:-[a-z0-9]+)*)\/job-errors$/.exec(url.pathname);
      if (errorHistoryMatch && request.method === "GET") {
        const limit = z.coerce.number().int().min(1).max(500).parse(url.searchParams.get("limit") ?? "100");
        const query = (url.searchParams.get("query") ?? "").slice(0, 100);
        return send(response, 200, { errors: publicJob(await listJobErrors(operations.root, errorHistoryMatch[1]!, query, limit), operations.root) });
      }
      if (request.method === "GET" && url.pathname === "/api/queue/summary") return send(response, 200, await requireQueue(operations).repository.summary());
      if (request.method === "GET" && url.pathname === "/api/queue/jobs") return send(response, 200, await requireQueue(operations).repository.listJobs({ page: integerParam(url.searchParams.get("page"),1), pageSize: boundedPageSize(url.searchParams.get("pageSize")), status: url.searchParams.has("status") ? durableJobStatusSchema.parse(url.searchParams.get("status")) : undefined, story: optionalString(url.searchParams.get("story")) }));
      if (request.method === "GET" && url.pathname === "/api/queue/review") return send(response, 200, await requireQueue(operations).repository.listNeedsReview({ page: integerParam(url.searchParams.get("page"),1), pageSize: boundedPageSize(url.searchParams.get("pageSize")) }));
      const queueJobMatch = /^\/api\/queue\/jobs\/([a-f0-9-]+)$/.exec(url.pathname);
      if (queueJobMatch && request.method === "GET") { const repository=requireQueue(operations).repository;const job=await repository.getJob(queueJobMatch[1]!);if(!job)return send(response,404,{error:"Queue job not found"});const page=integerParam(url.searchParams.get("page"),1);const pageSize=boundedPageSize(url.searchParams.get("pageSize"));return send(response,200,{job,workItems:await repository.listWorkItems(job.id,{page,pageSize}),events:await repository.listRecentEvents(job.id,100)}); }
      const queueControlMatch = /^\/api\/queue\/jobs\/([a-f0-9-]+)\/(pause|resume|cancel)$/.exec(url.pathname);
      if(queueControlMatch&&request.method==="POST"){const repository=requireQueue(operations).repository;const action=queueControlMatch[2];const job=action==="pause"?await repository.requestPause(queueControlMatch[1]!):action==="resume"?await repository.resume(queueControlMatch[1]!):await repository.requestCancel(queueControlMatch[1]!);return send(response,202,{job});}
      const queueItemMatch=/^\/api\/queue\/items\/(\d+)\/(retry|resolve|skip)$/.exec(url.pathname);
      if(queueItemMatch&&request.method==="POST"){const repository=requireQueue(operations).repository;const action=queueItemMatch[2];const input=action==="retry"?z.object({stage:productionForceSchema.optional()}).strict().parse(await jsonBody(request)):{};if(action==="retry")await repository.retryItem(queueItemMatch[1]!,input.stage);else await repository.resolveItem(queueItemMatch[1]!,action==="skip");return send(response,202,{status:action});}
      const queueEventMatch=/^\/api\/queue\/jobs\/([a-f0-9-]+)\/events$/.exec(url.pathname);
      if(queueEventMatch&&request.method==="GET"){const repository=requireQueue(operations).repository;const initial=await repository.getJob(queueEventMatch[1]!);if(!initial)return send(response,404,{error:"Queue job not found"});response.writeHead(200,{"content-type":"text/event-stream","cache-control":"no-cache",connection:"keep-alive","x-accel-buffering":"no"});let closed=false;let last=Number(request.headers["last-event-id"]??0);const push=async()=>{if(closed||response.destroyed)return;for(const item of await repository.listEvents(initial.id,last,100)){last=Number(item.id);response.write(`id: ${item.id}\nevent: queue\ndata: ${JSON.stringify(item)}\n\n`);}const job=await repository.getJob(initial.id);if(job)response.write(`event: job\ndata: ${JSON.stringify(job)}\n\n`);};await push();const timer=setInterval(()=>void push().catch(()=>undefined),1000);timer.unref();const cleanup=()=>{if(closed)return;closed=true;clearInterval(timer);};response.on("close",cleanup);return true;}

      const jobMatch = /^\/api\/jobs\/([a-f0-9-]+)$/.exec(url.pathname);
      if (jobMatch && request.method === "GET") { const job = operations.jobs.get(jobMatch[1]!); if (!job) return send(response, 404, { error: "Job not found" }); return send(response, 200, publicJob(job, operations.root)); }
      const artworkResumeMatch = /^\/api\/jobs\/([a-f0-9-]+)\/resume-artwork$/.exec(url.pathname);
      if (artworkResumeMatch && request.method === "POST") return send(response, 202, publicJob(await operations.resumeBatchArtwork(artworkResumeMatch[1]!, await jsonBody(request)), operations.root));
      const retryMatch = /^\/api\/jobs\/([a-f0-9-]+)\/retry$/.exec(url.pathname);
      if (retryMatch && request.method === "POST") return send(response, 202, publicJob(await operations.retryJob(retryMatch[1]!), operations.root));
      const cancelMatch = /^\/api\/jobs\/([a-f0-9-]+)\/cancel$/.exec(url.pathname);
      if (cancelMatch && request.method === "POST") return operations.jobs.cancel(cancelMatch[1]!) ? send(response, 202, { status: "cancel_requested" }) : send(response, 409, { error: "Job is no longer active" });
      const pauseMatch = /^\/api\/jobs\/([a-f0-9-]+)\/pause$/.exec(url.pathname);
      if (pauseMatch && request.method === "POST") return operations.jobs.pause(pauseMatch[1]!) ? send(response, 202, { status: "pause_requested" }) : send(response, 409, { error: "Job is not running or cannot be paused" });
      const eventMatch = /^\/api\/jobs\/([a-f0-9-]+)\/events$/.exec(url.pathname);
      if (eventMatch && request.method === "GET") {
        if (!operations.jobs.get(eventMatch[1]!)) return send(response, 404, { error: "Job not found" });
        response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive", "x-accel-buffering": "no" });
        let closed = false; let unsubscribe: () => void = () => undefined;
        const heartbeat = setInterval(() => { if (!closed) response.write(": heartbeat\n\n"); }, 15_000); heartbeat.unref();
        const cleanup = () => { if (closed) return; closed = true; clearInterval(heartbeat); unsubscribe(); };
        unsubscribe = operations.jobs.subscribe(eventMatch[1]!, (job) => {
          if (closed || response.destroyed) return; response.write(`event: job\ndata: ${JSON.stringify(publicJob(job, operations.root))}\n\n`);
          if (["completed", "failed", "paused", "cancelled"].includes(job.status)) { cleanup(); response.end(); }
        }) ?? (() => undefined);
        response.on("close", cleanup); return true;
      }

      const storyMatch = /^\/api\/stories\/([a-z0-9-]+)$/.exec(url.pathname);
      if (url.pathname === "/api/music/tracks" && request.method === "GET") return send(response, 200, { tracks: await listMusicTracks(operations.root) });
      if (url.pathname === "/api/music/tracks" && request.method === "POST") {
        const filename = request.headers["x-file-name"];
        if (typeof filename !== "string" || filename.length > 500) throw new HttpError("Music upload requires X-File-Name", 400);
        const metadataHeader = request.headers["x-music-metadata"];
        const metadata = typeof metadataHeader === "string" ? JSON.parse(decodeURIComponent(metadataHeader)) : {};
        const temporary = join(operations.root, "music-library", `.incoming-${randomUUID()}`);
        await mkdir(join(operations.root, "music-library"), { recursive: true });
        try { await writeFile(temporary, await body(request, 100 * 1024 * 1024)); return send(response, 201, await importMusicTrack(operations.root, temporary, decodeURIComponent(filename), metadata)); }
        finally { await rm(temporary, { force: true }); }
      }
      const musicTrackMatch = /^\/api\/music\/tracks\/(mus_[a-f0-9]{24})$/.exec(url.pathname);
      if (musicTrackMatch && request.method === "PATCH") return send(response, 200, await updateMusicTrack(operations.root, musicTrackMatch[1]!, await jsonBody(request)));
      if (musicTrackMatch && request.method === "DELETE") return send(response, 200, await deleteMusicTrack(operations.root, musicTrackMatch[1]!));
      const musicPreviewMatch = /^\/api\/music\/tracks\/(mus_[a-f0-9]{24})\/audio$/.exec(url.pathname);
      if (musicPreviewMatch && request.method === "GET") { const track = await getMusicTrack(operations.root, musicPreviewMatch[1]!); if (!track) return send(response, 404, { error: "Music track not found" }); return sendFile(request, response, musicTrackPath(operations.root, track), track.filename.endsWith(".mp3") ? "audio/mpeg" : track.filename.endsWith(".wav") ? "audio/wav" : track.filename.endsWith(".m4a") ? "audio/mp4" : track.filename.endsWith(".flac") ? "audio/flac" : "audio/ogg"); }
      const musicSettingsMatch = /^\/api\/stories\/([a-z0-9-]+)\/background-music$/.exec(url.pathname);
      if (musicSettingsMatch && request.method === "GET") { const story = await loadStory(storyPaths(operations.root, musicSettingsMatch[1]!, 1).storyConfig); return send(response, 200, story.backgroundMusic); }
      if (musicSettingsMatch && request.method === "PUT") { const slug = musicSettingsMatch[1]!; const settings = backgroundMusicSettingsSchema.parse(await jsonBody(request)); return send(response, 200, await withStoryLock(operations.root, slug, "background music settings update", async () => { const path = storyPaths(operations.root, slug, 1).storyConfig; const story = await loadStory(path); await atomicWriteJson(path, { ...story, backgroundMusic: settings }); return settings; })); }
      if (storyMatch && request.method === "GET") return send(response, 200, await getStoryOverview(operations.root, storyMatch[1]!));
      if (storyMatch && request.method === "DELETE") return send(response, 200, await operations.deleteProject(storyMatch[1]!, await jsonBody(request)));
      const metadataMatch = /^\/api\/stories\/([a-z0-9-]+)\/metadata$/.exec(url.pathname);
      if (metadataMatch && request.method === "PUT") return send(response, 200, { story: await operations.updateMetadata(metadataMatch[1]!, await jsonBody(request)) });
      const coverMatch = /^\/api\/stories\/([a-z0-9-]+)\/cover$/.exec(url.pathname);
      if (coverMatch && request.method === "GET") { const root = storyPaths(operations.root, coverMatch[1]!, 1).story; for (const [name, type] of [["cover.jpg", "image/jpeg"], ["cover.jpeg", "image/jpeg"], ["cover.png", "image/png"]] as const) if (await exists(join(root, name))) return sendFile(request, response, join(root, name), type); return send(response, 404, { error: "Story cover was not found" }); }
      if (coverMatch && request.method === "PUT") { const filename = request.headers["x-file-name"]; if (typeof filename !== "string") throw new HttpError("Cover upload requires X-File-Name", 400); return send(response, 200, await operations.updateCover(coverMatch[1]!, decodeURIComponent(filename), await body(request, 15 * 1024 * 1024))); }
      const duplicateMatch = /^\/api\/stories\/([a-z0-9-]+)\/duplicate$/.exec(url.pathname);
      if (duplicateMatch && request.method === "POST") return send(response, 201, await operations.duplicateProject(duplicateMatch[1]!, await jsonBody(request)));
      const storyBackupMatch = /^\/api\/stories\/([a-z0-9-]+)\/backup$/.exec(url.pathname);
      if (storyBackupMatch && request.method === "POST") return send(response, 201, await operations.createBackup(storyBackupMatch[1]!, await jsonBody(request)));
      const storageMatch = /^\/api\/stories\/([a-z0-9-]+)\/storage$/.exec(url.pathname);
      if (storageMatch && request.method === "GET") return send(response, 200, { usage: await operations.storageUsage(storageMatch[1]!) });
      const cleanupMatch = /^\/api\/stories\/([a-z0-9-]+)\/storage\/cleanup$/.exec(url.pathname);
      if (cleanupMatch && request.method === "POST") return send(response, 200, await operations.cleanup(cleanupMatch[1]!, await jsonBody(request)));
      const activityMatch = /^\/api\/stories\/([a-z0-9-]+)\/activity$/.exec(url.pathname);
      if (activityMatch && request.method === "GET") return send(response, 200, { activity: await operations.recentActivity(activityMatch[1]!, optionalInteger(url.searchParams.get("limit"))) });
      const summariesMatch = /^\/api\/stories\/([a-z0-9-]+)\/summaries$/.exec(url.pathname);
      const summariesContextMatch = /^\/api\/stories\/([a-z0-9-]+)\/summaries\/context$/.exec(url.pathname);
      if (summariesContextMatch && request.method === "GET") return send(response, 200, await getSummariesContext(operations.root, summariesContextMatch[1]!));
      if (summariesMatch && request.method === "GET") return send(response, 200, await operations.listSummaryPage(summariesMatch[1]!, { query: optionalString(url.searchParams.get("q")), type: optionalString(url.searchParams.get("type")), status: optionalString(url.searchParams.get("status")), sort: z.enum(["coverage", "created", "updated"]).default("updated").parse(url.searchParams.get("sort") ?? undefined), page: integerParam(url.searchParams.get("page"), 1), pageSize: integerParam(url.searchParams.get("pageSize"), 25) }));
      if (summariesMatch && request.method === "POST") return send(response, 202, operations.startSummary(summariesMatch[1]!, await jsonBody(request)));
      const summaryMatch = /^\/api\/stories\/([a-z0-9-]+)\/summaries\/(sum_[a-f0-9-]{36})$/.exec(url.pathname);
      if (summaryMatch && request.method === "GET") { const startedAt = Date.now(); const summary = url.searchParams.get("view") === "text" ? await operations.getStoredSummary(summaryMatch[1]!, summaryMatch[2]!) : await operations.getSummary(summaryMatch[1]!, summaryMatch[2]!); logger.debug({ event: "summary.detail", story: summaryMatch[1], summaryId: summaryMatch[2], durationMs: Date.now() - startedAt }); return send(response, 200, { summary }); }
      if (summaryMatch && request.method === "PUT") return send(response, 200, { summary: await operations.updateSummary(summaryMatch[1]!, summaryMatch[2]!, await jsonBody(request)) });
      if (summaryMatch && request.method === "DELETE") { await jsonBody(request); return send(response, 200, await operations.deleteSummary(summaryMatch[1]!, summaryMatch[2]!)); }
      const summarySpeechMatch = /^\/api\/stories\/([a-z0-9-]+)\/summaries\/(sum_[a-f0-9-]{36})\/spoken-text$/.exec(url.pathname);
      if (summarySpeechMatch && request.method === "GET") return send(response, 200, await operations.summarySpeech(summarySpeechMatch[1]!, summarySpeechMatch[2]!));
      const summaryRegenerateMatch = /^\/api\/stories\/([a-z0-9-]+)\/summaries\/(sum_[a-f0-9-]{36})\/regenerate$/.exec(url.pathname);
      if (summaryRegenerateMatch && request.method === "POST") return send(response, 202, operations.regenerateSummary(summaryRegenerateMatch[1]!, summaryRegenerateMatch[2]!, await jsonBody(request)));
      const summaryMediaMatch = /^\/api\/stories\/([a-z0-9-]+)\/summaries\/(sum_[a-f0-9-]{36})\/(narration|audio|scenes|artwork|video|produce)$/.exec(url.pathname);
      if (summaryMediaMatch && request.method === "POST") return send(response, 202, await operations.startSummaryMedia(summaryMediaMatch[1]!, summaryMediaMatch[2]!, summaryMediaMatch[3]! as Parameters<StudioOperations["startSummaryMedia"]>[2], await jsonBody(request)));
      const summaryReupscaleMatch = /^\/api\/stories\/([a-z0-9-]+)\/summaries\/(sum_[a-f0-9-]{36})\/reupscale$/.exec(url.pathname);
      if (summaryReupscaleMatch && request.method === "POST") return send(response, 202, await operations.reupscaleSummaryArtwork(summaryReupscaleMatch[1]!, summaryReupscaleMatch[2]!, await jsonBody(request)));
      if (summaryMediaMatch && summaryMediaMatch[3] === "narration" && request.method === "PUT") return send(response, 200, { summary: await operations.editSummaryNarration(summaryMediaMatch[1]!, summaryMediaMatch[2]!, await jsonBody(request)) });
      if (summaryMediaMatch && summaryMediaMatch[3] === "scenes" && request.method === "PUT") return send(response, 200, { summary: await operations.editSummaryScenes(summaryMediaMatch[1]!, summaryMediaMatch[2]!, await jsonBody(request)) });
      const summarySceneGroundingMatch = /^\/api\/stories\/([a-z0-9-]+)\/summaries\/(sum_[a-f0-9-]{36})\/scenes\/grounding$/.exec(url.pathname);
      if (summarySceneGroundingMatch && request.method === "GET") return send(response, 200, { scenes: await operations.summarySceneArtworkGrounding(summarySceneGroundingMatch[1]!, summarySceneGroundingMatch[2]!) });
      const summarySceneIdentitiesMatch = /^\/api\/stories\/([a-z0-9-]+)\/summaries\/(sum_[a-f0-9-]{36})\/scenes\/identities$/.exec(url.pathname);
      if (summarySceneIdentitiesMatch && request.method === "GET") return send(response, 200, { scenes: await operations.summaryVisuals().sceneIdentities(summarySceneIdentitiesMatch[1]!, summarySceneIdentitiesMatch[2]!) });
      const summarySceneContinuityMatch = /^\/api\/stories\/([a-z0-9-]+)\/summaries\/(sum_[a-f0-9-]{36})\/scenes\/continuity$/.exec(url.pathname);
      if (summarySceneContinuityMatch && request.method === "GET") return send(response, 200, { scenes: await operations.summarySceneContinuity(summarySceneContinuityMatch[1]!, summarySceneContinuityMatch[2]!) });
      const summarySingleContinuityMatch = /^\/api\/stories\/([a-z0-9-]+)\/summaries\/(sum_[a-f0-9-]{36})\/scenes\/(scene-\d{3})\/continuity$/.exec(url.pathname);
      if (summarySingleContinuityMatch && request.method === "PUT") return send(response, 200, { scenes: await operations.updateSummarySceneContinuity(summarySingleContinuityMatch[1]!, summarySingleContinuityMatch[2]!, summarySingleContinuityMatch[3]!, await jsonBody(request)) });
      if (summarySingleContinuityMatch && request.method === "DELETE") return send(response, 200, { scenes: await operations.resetSummarySceneContinuity(summarySingleContinuityMatch[1]!, summarySingleContinuityMatch[2]!, summarySingleContinuityMatch[3]!) });
      const summarySingleSceneMatch = /^\/api\/stories\/([a-z0-9-]+)\/summaries\/(sum_[a-f0-9-]{36})\/scenes\/(scene-\d{3})$/.exec(url.pathname);
      if (summarySingleSceneMatch && request.method === "PUT") return send(response, 200, { summary: await operations.updateSummaryScene(summarySingleSceneMatch[1]!, summarySingleSceneMatch[2]!, summarySingleSceneMatch[3]!, await jsonBody(request)) });
      const summarySceneProposalMatch = /^\/api\/stories\/([a-z0-9-]+)\/summaries\/(sum_[a-f0-9-]{36})\/scenes\/(scene-\d{3})\/(regenerate-preview|apply-regeneration)$/.exec(url.pathname);
      if (summarySceneProposalMatch && request.method === "POST" && summarySceneProposalMatch[4] === "regenerate-preview") return send(response, 200, { proposal: await operations.previewSummarySceneRegeneration(summarySceneProposalMatch[1]!, summarySceneProposalMatch[2]!, summarySceneProposalMatch[3]!, await jsonBody(request)) });
      if (summarySceneProposalMatch && request.method === "PUT" && summarySceneProposalMatch[4] === "apply-regeneration") return send(response, 200, { summary: await operations.applySummarySceneRegeneration(summarySceneProposalMatch[1]!, summarySceneProposalMatch[2]!, summarySceneProposalMatch[3]!, await jsonBody(request)) });
      const summaryArtworkPreflightMatch = /^\/api\/stories\/([a-z0-9-]+)\/summaries\/(sum_[a-f0-9-]{36})\/artwork\/visual-preflight$/.exec(url.pathname);
      if (summaryArtworkPreflightMatch && request.method === "POST") return send(response, 200, await operations.inspectSummaryArtworkVisualPreflight(summaryArtworkPreflightMatch[1]!, summaryArtworkPreflightMatch[2]!, await jsonBody(request)));
      const summaryArtworkEstimateMatch = /^\/api\/stories\/([a-z0-9-]+)\/summaries\/(sum_[a-f0-9-]{36})\/artwork\/estimate$/.exec(url.pathname);
      if (summaryArtworkEstimateMatch && request.method === "POST") return send(response, 200, await operations.estimateSummaryArtwork(summaryArtworkEstimateMatch[1]!, summaryArtworkEstimateMatch[2]!, await jsonBody(request)));
      const summaryImageMatch = /^\/api\/stories\/([a-z0-9-]+)\/summaries\/(sum_[a-f0-9-]{36})\/artwork\/(scene-\d{3})$/.exec(url.pathname);
      if (summaryImageMatch && request.method === "PUT") { const input = z.object({ review: z.enum(["unreviewed", "approved", "rejected", "needs-regeneration"]) }).strict().parse(await jsonBody(request)); return send(response, 200, { summary: await operations.reviewSummaryArtwork(summaryImageMatch[1]!, summaryImageMatch[2]!, summaryImageMatch[3]!, input.review) }); }
      if (summaryImageMatch && request.method === "GET") { const artifact = await operations.summaryVisuals().export(summaryImageMatch[1]!, summaryImageMatch[2]!, "artwork", summaryImageMatch[3]!); const downloadName = url.searchParams.get("download") === "1" ? artifact.name : undefined; return sendFile(request, response, artifact.path, artifact.contentType, { downloadName }); }
      const summaryArtworkVersionMatch = /^\/api\/stories\/([a-z0-9-]+)\/summaries\/(sum_[a-f0-9-]{36})\/artwork\/(scene-\d{3})\/versions\/(v\d+)$/.exec(url.pathname);
      if (summaryArtworkVersionMatch && request.method === "GET") {
        const artifact = await operations.summaryVisuals().exportArtworkVersion(summaryArtworkVersionMatch[1]!, summaryArtworkVersionMatch[2]!, summaryArtworkVersionMatch[3]!, summaryArtworkVersionMatch[4]!);
        return sendFile(request, response, artifact.path, artifact.contentType, { downloadName: url.searchParams.get("download") === "1" ? artifact.name : undefined });
      }
      if (summaryArtworkVersionMatch && request.method === "PUT") return send(response, 200, { summary: await operations.reviewSummaryArtworkVersion(summaryArtworkVersionMatch[1]!, summaryArtworkVersionMatch[2]!, summaryArtworkVersionMatch[3]!, summaryArtworkVersionMatch[4]!) });
      const summaryMusicList = /^\/api\/stories\/([a-z0-9-]+)\/summaries\/(sum_[a-f0-9-]{36})\/music-exports$/.exec(url.pathname);
      if (summaryMusicList && request.method === "GET") return send(response, 200, { editions: await listSummaryMusicExports(operations.root, summaryMusicList[1]!, summaryMusicList[2]!) });
      const summaryMusicMatch = /^\/api\/stories\/([a-z0-9-]+)\/summaries\/(sum_[a-f0-9-]{36})\/(music-export|music-preview)$/.exec(url.pathname);
      if (summaryMusicMatch && request.method === "POST") {
        const [, slug, id, action] = summaryMusicMatch;
        if (action === "music-export") return send(response, 202, operations.startSummaryMusicExport(slug!, id!, await jsonBody(request)));
        const input = z.object({ music: exportMusicSelectionSchema, overrides: musicOverridesSchema.optional(), position: z.enum(["beginning", "middle"]).default("middle") }).strict().parse(await jsonBody(request));
        const story = await loadStory(storyPaths(operations.root, slug!, 1).storyConfig);
        const artifact = await operations.summaryMedia().export(slug!, id!, "audio");
        return sendFile(request, response, await buildMusicMixPreviewFromSource(operations.root, story, artifact.path, input.music, input.overrides, input.position), "audio/mpeg");
      }
      const summaryMusicDownload = /^\/api\/stories\/([a-z0-9-]+)\/summaries\/(sum_[a-f0-9-]{36})\/(audio|video)-exports\/(bg-[a-f0-9]{12})\.(mp3|mp4)$/.exec(url.pathname);
      if (summaryMusicDownload && request.method === "GET") {
        const [, slug, id, kind, edition, extension] = summaryMusicDownload;
        if (extension !== (kind === "audio" ? "mp3" : "mp4")) throw new HttpError("Invalid summary export format", 400);
        const paths = summaryMusicExportPath(operations.root, slug!, id!, kind as "audio" | "video", edition!);
        const parsed = summaryMusicExportManifestSchema.safeParse(await readJsonIfExists(paths.manifest));
        if (!parsed.success || parsed.data.story !== slug || parsed.data.summaryId !== id || parsed.data.kind !== kind || parsed.data.edition !== edition || await fileFingerprint(paths.output) !== parsed.data.outputFingerprint) return send(response, 404, { error: "Summary music export is missing or damaged" });
        return sendFile(request, response, paths.output, kind === "audio" ? "audio/mpeg" : "video/mp4", { downloadName: `${id}-${kind}-${edition}.${extension}` });
      }
      const summaryExportMatch = /^\/api\/stories\/([a-z0-9-]+)\/summaries\/(sum_[a-f0-9-]{36})\/export\/(summary|narration|audio|video)$/.exec(url.pathname);
      if (summaryExportMatch && request.method === "GET") {
        const artifact = summaryExportMatch[3] === "video" ? await operations.summaryVisuals().export(summaryExportMatch[1]!, summaryExportMatch[2]!, "video") : await operations.summaryMedia().export(summaryExportMatch[1]!, summaryExportMatch[2]!, summaryExportMatch[3]!);
        const downloadName = url.searchParams.get("download") === "1" ? artifact.name : undefined;
        return sendFile(request, response, artifact.path, artifact.contentType, { downloadName });
      }
      const dashboardMatch = /^\/api\/stories\/([a-z0-9-]+)\/dashboard$/.exec(url.pathname);
      if (dashboardMatch && request.method === "GET") return send(response, 200, await getStoryDashboard(operations.root, dashboardMatch[1]!));
      const outputsSummaryMatch = /^\/api\/stories\/([a-z0-9-]+)\/outputs\/summary$/.exec(url.pathname);
      if (outputsSummaryMatch && request.method === "GET") return send(response, 200, await getOutputsSummary(operations.root, outputsSummaryMatch[1]!));
      const outputsPageMatch = /^\/api\/stories\/([a-z0-9-]+)\/outputs\/page$/.exec(url.pathname);
      if (outputsPageMatch && request.method === "GET") return send(response, 200, await getOutputsPage(operations.root, outputsPageMatch[1]!, outputGroupSchema.parse(url.searchParams.get("group")), integerParam(url.searchParams.get("page"), 1), integerParam(url.searchParams.get("pageSize"), 50)));
      const outputsMatch = /^\/api\/stories\/([a-z0-9-]+)\/outputs$/.exec(url.pathname);
      if (outputsMatch && request.method === "GET") return send(response, 200, await getOutputsLibrary(operations.root, outputsMatch[1]!));
      const chapterList = /^\/api\/stories\/([a-z0-9-]+)\/chapters$/.exec(url.pathname);
      if (chapterList && request.method === "GET") return send(response, 200, await getChapterPage(operations.root, chapterList[1]!, {
        page: integerParam(url.searchParams.get("page"), 1), pageSize: integerParam(url.searchParams.get("pageSize"), 50),
        filter: chapterFilterSchema.parse(url.searchParams.get("filter") ?? "all"), query: url.searchParams.get("q") ?? undefined,
      }));
      const markCurrentPreviewMatch = /^\/api\/stories\/([a-z0-9-]+)\/stages\/mark-current\/preview$/.exec(url.pathname);
      if (markCurrentPreviewMatch && request.method === "POST") return send(response, 200, await operations.previewMarkStagesCurrent(markCurrentPreviewMatch[1]!, await jsonBody(request)));
      const markCurrentMatch = /^\/api\/stories\/([a-z0-9-]+)\/stages\/mark-current$/.exec(url.pathname);
      if (markCurrentMatch && request.method === "POST") return send(response, 200, await operations.markStagesCurrent(markCurrentMatch[1]!, await jsonBody(request)));
      const stagePlanMatch = /^\/api\/stories\/([a-z0-9-]+)\/stages\/plan$/.exec(url.pathname);
      if (stagePlanMatch && request.method === "POST") return send(response, 200, await operations.planStageExecution(stagePlanMatch[1]!, await jsonBody(request)));
      const batchArtworkPreflightMatch = /^\/api\/stories\/([a-z0-9-]+)\/stages\/artwork-preflight$/.exec(url.pathname);
      if (batchArtworkPreflightMatch && request.method === "POST") return send(response, 200, await operations.inspectBatchArtworkPreflight(batchArtworkPreflightMatch[1]!, await jsonBody(request)));
      const stageRunMatch = /^\/api\/stories\/([a-z0-9-]+)\/stages\/run$/.exec(url.pathname);
      if (stageRunMatch && request.method === "POST") {
        const result = await operations.startStageExecution(stageRunMatch[1]!, await jsonBody(request));
        return send(response, "id" in result ? 202 : 200, result);
      }
      const chapterMatch = /^\/api\/stories\/([a-z0-9-]+)\/chapters\/(\d+)$/.exec(url.pathname);
      if (chapterMatch && request.method === "GET") return send(response, 200, await getChapter(operations.root, chapterMatch[1]!, chapterParam(chapterMatch[2]!)));
      const chapterTextMatch = /^\/api\/stories\/([a-z0-9-]+)\/chapters\/(\d+)\/text$/.exec(url.pathname);
      if (chapterTextMatch && request.method === "PUT") return send(response, 200, await operations.editChapterText(chapterTextMatch[1]!, chapterParam(chapterTextMatch[2]!), await jsonBody(request)));
      const chapterQaRepairMatch = /^\/api\/stories\/([a-z0-9-]+)\/chapters\/(\d+)\/qa\/repair$/.exec(url.pathname);
      if (chapterQaRepairMatch && request.method === "POST") return send(response, 202, await operations.startQaRepair(chapterQaRepairMatch[1]!, chapterParam(chapterQaRepairMatch[2]!), await jsonBody(request)));
      const chapterQaDismissMatch = /^\/api\/stories\/([a-z0-9-]+)\/chapters\/(\d+)\/qa\/dismiss$/.exec(url.pathname);
      if (chapterQaDismissMatch && request.method === "PUT") return send(response, 200, await operations.dismissQaFindings(chapterQaDismissMatch[1]!, chapterParam(chapterQaDismissMatch[2]!), await jsonBody(request)));
      const chapterQaResetMatch = /^\/api\/stories\/([a-z0-9-]+)\/chapters\/(\d+)\/qa\/reset$/.exec(url.pathname);
      if (chapterQaResetMatch && request.method === "POST") {
        const chapter = chapterParam(chapterQaResetMatch[2]!);
        const input = z.object({ scope: z.object({ type: z.literal("chapter"), chapterNumber: z.number().int().positive() }).strict() }).strict().parse(await jsonBody(request));
        if (input.scope.chapterNumber !== chapter) throw new HttpError("Reset scope must match the chapter route", 400);
        return send(response, 200, await operations.resetQaBatch(chapterQaResetMatch[1]!, input.scope));
      }
      const chapterQaStateMatch = /^\/api\/stories\/([a-z0-9-]+)\/chapters\/(\d+)\/qa$/.exec(url.pathname);
      if (chapterQaStateMatch && request.method === "GET") return send(response, 200, await operations.getChapterQa(chapterQaStateMatch[1]!, chapterParam(chapterQaStateMatch[2]!)));
      const qaSafeFixesMatch = /^\/api\/stories\/([a-z0-9-]+)\/chapters\/(\d+)\/qa\/safe-fixes$/.exec(url.pathname);
      if (qaSafeFixesMatch && request.method === "POST") return send(response, 202, operations.startQaSafeFixes(qaSafeFixesMatch[1]!, chapterParam(qaSafeFixesMatch[2]!)));
      const qaFindingMatch = /^\/api\/stories\/([a-z0-9-]+)\/chapters\/(\d+)\/qa\/findings\/(qaf_[a-f0-9]{24})\/(fix-ai|resolve-manual|dismiss|reopen)$/.exec(url.pathname);
      if (qaFindingMatch && request.method === "POST") {
        const slug = qaFindingMatch[1]!; const chapter = chapterParam(qaFindingMatch[2]!); const id = qaFindingMatch[3]!;
        const action = qaFindingMatch[4]!;
        if (action === "fix-ai") return send(response, 202, await operations.startQaFindingFix(slug, chapter, id, await jsonBody(request)));
        if (action === "resolve-manual") return send(response, 200, await operations.resolveQaFindingManually(slug, chapter, id, await jsonBody(request)));
        if (action === "dismiss") return send(response, 200, await operations.dismissQaFinding(slug, chapter, id, await jsonBody(request)));
        return send(response, 200, await operations.reopenQaFinding(slug, chapter, id));
      }
      const audioMatch = /^\/api\/stories\/([a-z0-9-]+)\/chapters\/(\d+)\/audio$/.exec(url.pathname);
      const chapterMusicDownloadMatch = /^\/api\/stories\/([a-z0-9-]+)\/chapters\/(\d+)\/(audio|video)-exports\/(bg-[a-f0-9]{12})\.(mp3|mp4)$/.exec(url.pathname);
      if (chapterMusicDownloadMatch && request.method === "GET") {
        const [_, slug, rawChapter, kind, edition, format] = chapterMusicDownloadMatch;
        if ((kind === "audio" ? "mp3" : "mp4") !== format) throw new HttpError("Invalid music export format", 400);
        const chapter = chapterParam(rawChapter!); const paths = chapterMusicExportPath(operations.root, slug!, chapter, kind as "audio" | "video", edition!);
        const raw = await readJsonIfExists(paths.manifest); const manifest = raw ? chapterMusicExportManifestSchema.safeParse(raw) : undefined;
        if (!manifest?.success || manifest.data.story !== slug || manifest.data.chapter !== chapter || manifest.data.kind !== kind) return send(response, 404, { error: "Chapter music export was not found" });
        return sendFile(request, response, paths.output, kind === "audio" ? "audio/mpeg" : "video/mp4", { downloadName: `${slug}-${chapter}-${kind}-${edition}.${format}` });
      }
      if (audioMatch && request.method === "GET") {
        const chapterNumber = chapterParam(audioMatch[2]!);
        const paths = await requireChapterMediaPaths(operations.root, audioMatch[1]!, chapterNumber);
        const audioFile = (await exists(paths.audio)) ? paths.audio : paths.audioRaw;
        if (audioFile === paths.audioRaw && !(await exists(audioFile))) return send(response, 404, { error: "Chapter audio was not found" });
        const downloadName = url.searchParams.get("download") === "1" ? mediaDownloadName(audioMatch[1]!, chapterNumber, "mp3") : undefined;
        return sendFile(request, response, audioFile, "audio/mpeg", { downloadName });
      }
      const ttsQualityMatch = /^\/api\/stories\/([a-z0-9-]+)\/chapters\/(\d+)\/tts-quality$/.exec(url.pathname);
      if (ttsQualityMatch && request.method === "GET") return send(response, 200, await operations.getChapterTtsQuality(ttsQualityMatch[1]!, chapterParam(ttsQualityMatch[2]!)));
      const ttsQualityVerifyMatch = /^\/api\/stories\/([a-z0-9-]+)\/chapters\/(\d+)\/tts-quality\/verify$/.exec(url.pathname);
      if (ttsQualityVerifyMatch && request.method === "POST") return send(response, 202, operations.startVerifyChapterTts(ttsQualityVerifyMatch[1]!, { chapter: chapterParam(ttsQualityVerifyMatch[2]!) }));
      const segmentActionMatch = /^\/api\/stories\/([a-z0-9-]+)\/chapters\/(\d+)\/audio-segments\/(\d{1,4})\/(regenerate|accept)$/.exec(url.pathname);
      if (segmentActionMatch && request.method === "POST") {
        const [_, slug, chapter, segment, action] = segmentActionMatch;
        if (action === "regenerate") return send(response, 202, operations.startRegenerateChapterTtsSegment(slug!, chapterParam(chapter!), Number(segment)));
        return send(response, 200, await operations.acceptChapterTtsSegment(slug!, chapterParam(chapter!), Number(segment), await jsonBody(request)));
      }
      const segmentAudioMatch = /^\/api\/stories\/([a-z0-9-]+)\/chapters\/(\d+)\/audio-segments\/(\d{1,4})\.mp3$/.exec(url.pathname);
      if (segmentAudioMatch && request.method === "GET") {
        const chapterNumber = chapterParam(segmentAudioMatch[2]!);
        const segmentNumber = Number(segmentAudioMatch[3]!);
        const file = join(storyPaths(operations.root, segmentAudioMatch[1]!, chapterNumber).segments, `${segmentAudioMatch[3]!.padStart(4, "0")}.mp3`);
        if (!(await exists(file))) return send(response, 404, { error: "Chapter audio segment was not found" });
        const downloadName = url.searchParams.get("download") === "1" ? `${sanitizeFilenamePart(segmentAudioMatch[1]!)}-${padChapterNumber(chapterNumber, 4)}-seg-${padChapterNumber(segmentNumber, 4)}.mp3` : undefined;
        return sendFile(request, response, file, "audio/mpeg", { downloadName });
      }
      const subtitleFileMatch = /^\/api\/stories\/([a-z0-9-]+)\/chapters\/(\d+)\/subtitles\.(srt|vtt)$/.exec(url.pathname);
      if (subtitleFileMatch && request.method === "GET") {
        const chapterNumber = chapterParam(subtitleFileMatch[2]!);
        const paths = await requireChapterMediaPaths(operations.root, subtitleFileMatch[1]!, chapterNumber);
        if (!(await readTextIfExists(paths.subtitlesVtt))) return send(response, 404, { error: "Chapter subtitles were not found" });
        const ext = subtitleFileMatch[3] as "srt" | "vtt";
        const downloadName = url.searchParams.get("download") === "1" ? mediaDownloadName(subtitleFileMatch[1]!, chapterNumber, ext) : undefined;
        return sendFile(request, response, ext === "srt" ? paths.subtitlesSrt : paths.subtitlesVtt, ext === "srt" ? "application/x-subrip" : "text/vtt; charset=utf-8", { downloadName });
      }
      const subtitleEditMatch = /^\/api\/stories\/([a-z0-9-]+)\/chapters\/(\d+)\/subtitles$/.exec(url.pathname);
      if (subtitleEditMatch && request.method === "PUT") return send(response, 200, await operations.editSubtitles(subtitleEditMatch[1]!, chapterParam(subtitleEditMatch[2]!), await jsonBody(request)));
      const subtitleResetMatch = /^\/api\/stories\/([a-z0-9-]+)\/chapters\/(\d+)\/subtitles\/reset$/.exec(url.pathname);
      if (subtitleResetMatch && request.method === "POST") return send(response, 200, await operations.resetSubtitles(subtitleResetMatch[1]!, chapterParam(subtitleResetMatch[2]!)));
      const chapterVideoMatch = /^\/api\/stories\/([a-z0-9-]+)\/chapters\/(\d+)\/video$/.exec(url.pathname);
      if (chapterVideoMatch && request.method === "GET") {
        const chapterNumber = chapterParam(chapterVideoMatch[2]!);
        const paths = await requireChapterMediaPaths(operations.root, chapterVideoMatch[1]!, chapterNumber);
        if (!(await exists(paths.video))) return send(response, 404, { error: "Chapter video was not found" });
        const downloadName = url.searchParams.get("download") === "1" ? mediaDownloadName(chapterVideoMatch[1]!, chapterNumber, "mp4") : undefined;
        return sendFile(request, response, paths.video, "video/mp4", { downloadName });
      }
      const sceneImageMatch = /^\/api\/stories\/([a-z0-9-]+)\/chapters\/(\d+)\/scenes\/(scene-\d{3})\.png$/.exec(url.pathname);
      if (sceneImageMatch && request.method === "GET") { const chapterNumber = chapterParam(sceneImageMatch[2]!); const raw = await readJsonIfExists<SceneManifest>(storyPaths(operations.root, sceneImageMatch[1]!, chapterNumber).scenesManifest); const manifest = raw ? sceneManifestSchema.safeParse(raw) : undefined; const scene = manifest?.success ? manifest.data.scenes.find((item) => item.id === sceneImageMatch[3]) : undefined; if (!scene || scene.artwork.status !== "complete") return send(response, 404, { error: "Scene artwork was not found" }); return sendFile(request, response, sceneImagePath(operations.root, sceneImageMatch[1]!, chapterNumber, sceneImageMatch[3]!), "image/png"); }
      const sceneVersionImageMatch = /^\/api\/stories\/([a-z0-9-]+)\/chapters\/(\d+)\/scenes\/(scene-\d{3})\/versions\/(v\d+)\.png$/.exec(url.pathname);
      if (sceneVersionImageMatch && request.method === "GET") {
        const chapterNumber = chapterParam(sceneVersionImageMatch[2]!);
        const raw = await readJsonIfExists<SceneManifest>(storyPaths(operations.root, sceneVersionImageMatch[1]!, chapterNumber).scenesManifest);
        const manifest = raw ? sceneManifestSchema.safeParse(raw) : undefined;
        const scene = manifest?.success ? manifest.data.scenes.find((item) => item.id === sceneVersionImageMatch[3]) : undefined;
        const version = scene?.artwork.versions?.find((v) => v.id === sceneVersionImageMatch[4]);
        if (!scene || !version) return send(response, 404, { error: "Artwork version was not found" });
        const vPath = sceneVersionImagePath(operations.root, sceneVersionImageMatch[1]!, chapterNumber, scene.id, version.versionNumber);
        if (url.searchParams.get("variant") !== "original") {
          const story = await loadStory(storyPaths(operations.root, sceneVersionImageMatch[1]!, chapterNumber).storyConfig);
          const asset = await bestProductionAsset(operations.root, story, chapterNumber, scene.id, version);
          if (asset.upscaled || url.searchParams.get("variant") === "production") return sendFile(request, response, asset.path, "image/png");
        }
        if (await exists(vPath)) {
          return sendFile(request, response, vPath, "image/png");
        }
        return sendFile(request, response, sceneImagePath(operations.root, sceneVersionImageMatch[1]!, chapterNumber, scene.id), "image/png");
      }
      const visualProfileRefImageMatch = /^\/api\/stories\/([a-z0-9-]+)\/visual-profiles\/(ent_[a-f0-9]{24})\/references\/([a-zA-Z0-9_-]+)(?:\.(png|jpg|jpeg|webp))?$/.exec(url.pathname);
      if (visualProfileRefImageMatch && request.method === "GET") {
        const storySlug = visualProfileRefImageMatch[1]!;
        const entityId = visualProfileRefImageMatch[2]!;
        const refId = visualProfileRefImageMatch[3]!;
        const requestedExt = visualProfileRefImageMatch[4];

        const match = await findVisualReferenceFile(
          operations.root,
          storySlug,
          entityId,
          refId,
          requestedExt,
        );

        if (!match) {
          return send(response, 404, { error: "Reference image not found" });
        }
        if (url.searchParams.get("download") === "1") {
          const [bible, profile] = await Promise.all([
            getStoryBible(operations.root, storySlug),
            operations.getVisualProfile(storySlug, entityId),
          ]);
          const entityName = bible.canonicalEntities.find((entity) => entity.id === entityId)?.canonicalName ?? entityId;
          const reference = profile?.references.find((item) => item.id === refId);
          const descriptor = reference?.source === "style_sheet" ? "style-sheet" : `${reference?.role?.replaceAll("_", "-") ?? "reference"}-reference`;
          const downloadName = `${sanitizeFilenamePart(entityName).toLowerCase().replace(/\s+/g, "-")}-${sanitizeFilenamePart(descriptor).toLowerCase().replace(/\s+/g, "-")}.${match.ext}`;
          return sendFile(request, response, match.path, mimeForVisualReferenceExtension(match.ext), { downloadName });
        }
        return sendFile(request, response, match.path, mimeForVisualReferenceExtension(match.ext));
      }
      const qaResetMatch = /^\/api\/stories\/([a-z0-9-]+)\/qa\/reset$/.exec(url.pathname);
      if (qaResetMatch && request.method === "POST") return send(response, 200, await operations.resetQaBatch(qaResetMatch[1]!, await jsonBody(request)));
      const qaMatch = /^\/api\/stories\/([a-z0-9-]+)\/qa$/.exec(url.pathname);
      const qaSummaryMatch = /^\/api\/stories\/([a-z0-9-]+)\/qa\/summary$/.exec(url.pathname);
      if (qaSummaryMatch && request.method === "GET") return send(response, 200, await getQaSummary(operations.root, qaSummaryMatch[1]!));
      if (qaMatch && request.method === "GET") return send(response, 200, await getQaPage(operations.root, qaMatch[1]!, { page: integerParam(url.searchParams.get("page"), 1), pageSize: integerParam(url.searchParams.get("pageSize"), 50), status: qaStatusFilterSchema.parse(url.searchParams.get("status") ?? "all") }));
      const qaExceptionsMatch = /^\/api\/stories\/([a-z0-9-]+)\/qa-exceptions$/.exec(url.pathname);
      if (qaExceptionsMatch && request.method === "GET") return send(response, 200, await operations.listQaExceptions(qaExceptionsMatch[1]!));
      if (qaExceptionsMatch && request.method === "POST") return send(response, 201, await operations.addQaException(qaExceptionsMatch[1]!, await jsonBody(request)));
      const qaExceptionMatch = /^\/api\/stories\/([a-z0-9-]+)\/qa-exceptions\/(qax_[a-f0-9]{24})$/.exec(url.pathname);
      if (qaExceptionMatch && request.method === "DELETE") return send(response, 200, await operations.removeQaException(qaExceptionMatch[1]!, qaExceptionMatch[2]!));
      const audioSummaryMatch = /^\/api\/stories\/([a-z0-9-]+)\/audio\/summary$/.exec(url.pathname);
      if (audioSummaryMatch && request.method === "GET") return send(response, 200, await getAudioSummary(operations.root, audioSummaryMatch[1]!));
      const audioPageMatch = /^\/api\/stories\/([a-z0-9-]+)\/audio\/chapters$/.exec(url.pathname);
      if (audioPageMatch && request.method === "GET") return send(response, 200, await getAudioChapterPage(operations.root, audioPageMatch[1]!, integerParam(url.searchParams.get("page"), 1), integerParam(url.searchParams.get("pageSize"), 25)));
      const audioDashboardMatch = /^\/api\/stories\/([a-z0-9-]+)\/audio$/.exec(url.pathname);
      if (audioDashboardMatch && request.method === "GET") return send(response, 200, await getAudioDashboard(operations.root, audioDashboardMatch[1]!));
      const videoSummaryMatch = /^\/api\/stories\/([a-z0-9-]+)\/video\/summary$/.exec(url.pathname);
      if (videoSummaryMatch && request.method === "GET") return send(response, 200, await getVideoSummary(operations.root, videoSummaryMatch[1]!));
      const videoPageMatch = /^\/api\/stories\/([a-z0-9-]+)\/video\/chapters$/.exec(url.pathname);
      if (videoPageMatch && request.method === "GET") return send(response, 200, await getVideoChapterPage(operations.root, videoPageMatch[1]!, integerParam(url.searchParams.get("page"), 1), integerParam(url.searchParams.get("pageSize"), 25)));
      const videoDashboardMatch = /^\/api\/stories\/([a-z0-9-]+)\/video$/.exec(url.pathname);
      if (videoDashboardMatch && request.method === "GET") return send(response, 200, await getVideoDashboard(operations.root, videoDashboardMatch[1]!));
      const scenesIndexMatch = /^\/api\/stories\/([a-z0-9-]+)\/scenes\/index$/.exec(url.pathname);
      if (scenesIndexMatch && request.method === "GET") return send(response, 200, await getScenesIndex(operations.root, scenesIndexMatch[1]!));
      const videoArtworkApproveMatch = /^\/api\/stories\/([a-z0-9-]+)\/video\/artwork-review\/approve$/.exec(url.pathname);
      if (videoArtworkApproveMatch && request.method === "POST") {
        try {
          return send(response, 200, await operations.approveVideoArtwork(videoArtworkApproveMatch[1]!, await jsonBody(request)));
        } catch (error) {
          if (statusFor(error) !== 409) throw error;
          return send(response, 409, { code: "ARTWORK_APPROVAL_BUSY", error: "Another job is using the selected chapters. Wait for it to finish, then retry approval." });
        }
      }
      const videoArtworkReviewMatch = /^\/api\/stories\/([a-z0-9-]+)\/video\/artwork-review$/.exec(url.pathname);
      if (videoArtworkReviewMatch && request.method === "POST") {
        const chapterNumber = z.number().int().positive().safe();
        const selection = z.union([
          z.object({ chapters: z.array(chapterNumber).min(1).max(2_000) }).strict(),
          z.object({ from: chapterNumber.optional(), to: chapterNumber.optional() }).strict(),
        ]).parse(await jsonBody(request));
        const slug = videoArtworkReviewMatch[1]!;
        const chapters = "chapters" in selection ? selection.chapters : selectChapterRange(
          (await loadImportedChapters(operations.root, slug)).chapters, selection.from, selection.to,
        ).map(item => item.chapter);
        const result = [];
        for (const chapter of [...new Set(chapters)].sort((a, b) => a - b)) {
          const raw = await readJsonIfExists(storyPaths(operations.root, slug, chapter).scenesManifest);
          const manifest = sceneManifestSchema.safeParse(raw);
          if (!manifest.success) continue;
          const scenes = [];
          for (const scene of manifest.data.scenes) {
            const { artwork } = scene;
            if (scene.disabled || artwork.review === "approved") continue;
            const latest = artwork.versions.reduce<(typeof artwork.versions)[number] | undefined>(
              (newest, version) => !newest || version.versionNumber > newest.versionNumber ? version : newest, undefined,
            );
            if (!latest && artwork.review === "unreviewed" && !artwork.imageFingerprint) continue;
            const canonical = sceneImagePath(operations.root, slug, chapter, scene.id);
            const expected = latest?.imageFingerprint ?? artwork.imageFingerprint;
            const original = latest ? sceneVersionImagePath(operations.root, slug, chapter, scene.id, latest.versionNumber) : canonical;
            const originalFingerprint = expected ? await validPngFingerprint(original) : undefined;
            const candidateMatches = Boolean(expected && (originalFingerprint === expected ||
              (!originalFingerprint && latest && !await exists(original) && await validPngFingerprint(canonical) === expected)));
            const canApprove = candidateMatches && (Boolean(latest) || artwork.status === "complete");
            scenes.push({ id: scene.id, review: artwork.review, versionId: latest?.id, canApprove });
          }
          if (scenes.length) result.push({ chapter, scenes });
        }
        return send(response, 200, result);
      }
      const scenesIndexRowMatch = /^\/api\/stories\/([a-z0-9-]+)\/scenes\/index\/(\d+)$/.exec(url.pathname);
      if (scenesIndexRowMatch && request.method === "GET") return send(response, 200, await getScenesIndexRow(operations.root, scenesIndexRowMatch[1]!, chapterParam(scenesIndexRowMatch[2]!)));
      const scenesChapterMatch = /^\/api\/stories\/([a-z0-9-]+)\/scenes\/(\d+)$/.exec(url.pathname);
      if (scenesChapterMatch && request.method === "GET") return send(response, 200, await getScenesChapter(operations.root, scenesChapterMatch[1]!, chapterParam(scenesChapterMatch[2]!)));
      const scenesDashboardMatch = /^\/api\/stories\/([a-z0-9-]+)\/scenes$/.exec(url.pathname);
      if (scenesDashboardMatch && request.method === "GET") return send(response, 200, await getScenesDashboard(operations.root, scenesDashboardMatch[1]!, optionalInteger(url.searchParams.get("chapter"))));
      const imageWorkbenchMatch = /^\/api\/stories\/([a-z0-9-]+)\/visual-workflow\/images\/(storyboard|plan|start|continue|repair|report|approve-reference|approve-references|reject-reference|reject-references)$/.exec(url.pathname);
      if (imageWorkbenchMatch) {
        const slug = imageWorkbenchMatch[1]!; const action = imageWorkbenchMatch[2]!;
        if (action === "report" && request.method === "GET") return send(response, 200, await operations.imageDraftReport(slug));
        if (request.method === "POST") { const body = await jsonBody(request); return send(response, ["start", "continue", "repair"].includes(action) ? 202 : 200, await (action === "continue" ? operations.continueImageAutomation(slug, body) : action === "reject-references" ? operations.rejectImageDraftReferences(slug, body) : action === "approve-references" ? operations.approveImageDraftReferences(slug, body) : action === "reject-reference" ? operations.rejectImageDraftReference(slug, body) : action === "approve-reference" ? operations.approveImageDraftReference(slug, body) : action === "storyboard" ? operations.imageStoryboard(slug, body) : action === "plan" ? operations.planImageAutomation(slug, body) : action === "start" ? operations.startImageAutomation(slug, body) : operations.startImageRepair(slug, body))); }
      }
      const regenerationPlanMatch = /^\/api\/stories\/([a-z0-9-]+)\/visual-workflow\/regeneration\/(plan|start)$/.exec(url.pathname);
      if (regenerationPlanMatch && request.method === "POST") return send(response, regenerationPlanMatch[2] === "start" ? 202 : 200, await (regenerationPlanMatch[2] === "start" ? operations.startVisualRegeneration(regenerationPlanMatch[1]!, await jsonBody(request)) : operations.planVisualRegeneration(regenerationPlanMatch[1]!, await jsonBody(request))));
      const visualCheckMatch = /^\/api\/stories\/([a-z0-9-]+)\/visual-workflow\/check\/(inspect|start|repair)$/.exec(url.pathname);
      if (visualCheckMatch?.[2] === "repair" && request.method === "POST") {
        return send(response, 202, await operations.startArtworkReviewAndRepair(visualCheckMatch[1]!, await jsonBody(request)));
      }
      if (visualCheckMatch && request.method === "POST") return send(response, visualCheckMatch[2] === "start" ? 202 : 200, await (visualCheckMatch[2] === "start" ? operations.startArtworkVisualCheck(visualCheckMatch[1]!, await jsonBody(request)) : operations.getArtworkVisualCheck(visualCheckMatch[1]!, await jsonBody(request))));
      const referencePlanMatch = /^\/api\/stories\/([a-z0-9-]+)\/visual-workflow\/references\/(plan|start)$/.exec(url.pathname);
      if (referencePlanMatch && request.method === "POST") return send(response, referencePlanMatch[2] === "start" ? 202 : 200, await (referencePlanMatch[2] === "start" ? operations.startVisualReferences(referencePlanMatch[1]!, await jsonBody(request)) : operations.planVisualReferences(referencePlanMatch[1]!, await jsonBody(request))));
      const motionMatch = /^\/api\/stories\/([a-z0-9-]+)\/video-workflow\/motion\/(list|import|parallax|plan|generate|check|select|file)$/.exec(url.pathname);
      if (motionMatch) {
        const slug = motionMatch[1]!, action = motionMatch[2]!;
        if (action === "file" && request.method === "GET") {
          const target = { sceneId: url.searchParams.get("sceneId"), ...(url.searchParams.has("chapter") ? { chapter: Number(url.searchParams.get("chapter")) } : { summaryId: url.searchParams.get("summaryId") }) };
          return sendFile(request, response, await operations.sceneMotionFile(slug, target, url.searchParams.get("id") ?? ""), "video/mp4");
        }
        if (action === "import" && request.method === "POST") {
          const header = request.headers["x-motion-target"]; if (typeof header !== "string" || header.length > 1000) throw new HttpError("Motion upload requires X-Motion-Target", 400);
          return send(response, 202, await operations.importSceneMotion(slug, JSON.parse(decodeURIComponent(header)), await body(request, 100 * 1024 * 1024)));
        }
        if (request.method === "POST" && !["import", "file"].includes(action)) {
          const input = await jsonBody(request, action === "parallax" ? 43 * 1024 * 1024 : undefined);
          return send(response, ["parallax", "generate", "check"].includes(action) ? 202 : 200, await (action === "list" ? operations.listSceneMotion(slug, input) : action === "parallax" ? operations.createSceneParallax(slug, input) : action === "plan" ? operations.planSceneMotion(slug, input) : action === "generate" ? operations.generateSceneMotion(slug, input) : action === "check" ? operations.checkSceneMotion(slug, input) : operations.selectSceneMotion(slug, input)));
        }
      }
      const workflowMatch = /^\/api\/stories\/([a-z0-9-]+)\/visual-workflow$/.exec(url.pathname);
      if (workflowMatch && request.method === "GET") return send(response, 200, await operations.visualWorkflow(workflowMatch[1]!));
      const visualPreviewMatch = /^\/api\/stories\/([a-z0-9-]+)\/visual-workflow\/preview$/.exec(url.pathname);
      if (visualPreviewMatch && request.method === "POST") return send(response, 200, await operations.previewSceneVisuals(visualPreviewMatch[1]!, await jsonBody(request)));
      const correctionImpactMatch = /^\/api\/stories\/([a-z0-9-]+)\/visual-profiles\/(ent_[a-f0-9]{24})\/correction-impact$/.exec(url.pathname);
      if (correctionImpactMatch && request.method === "GET") return send(response, 200, await operations.imageCorrectionImpact(correctionImpactMatch[1]!, correctionImpactMatch[2]!));
      const visualImpactMatch = /^\/api\/stories\/([a-z0-9-]+)\/visual-profiles\/(ent_[a-f0-9]{24})\/impact$/.exec(url.pathname);
      if (visualImpactMatch && request.method === "GET") return send(response, 200, await operations.visualImpact(visualImpactMatch[1]!, visualImpactMatch[2]!));
      const visualProfilesMatch = /^\/api\/stories\/([a-z0-9-]+)\/visual-profiles$/.exec(url.pathname);
      if (visualProfilesMatch && request.method === "GET") {
        return send(response, 200, await operations.getVisualProfiles(visualProfilesMatch[1]!));
      }
      const visualProfileMatch = /^\/api\/stories\/([a-z0-9-]+)\/visual-profiles\/(ent_[a-f0-9]{24})$/.exec(url.pathname);
      if (visualProfileMatch && request.method === "GET") {
        const profile = await operations.getVisualProfile(visualProfileMatch[1]!, visualProfileMatch[2]!);
        if (!profile) return send(response, 404, { error: "Visual profile not found" });
        return send(response, 200, profile);
      }
      if (visualProfileMatch && request.method === "PUT") {
        return send(response, 200, await operations.updateVisualProfile(visualProfileMatch[1]!, visualProfileMatch[2]!, await jsonBody(request)));
      }
      if (visualProfileMatch && request.method === "DELETE") {
        return send(response, 200, await operations.deleteVisualProfile(visualProfileMatch[1]!, visualProfileMatch[2]!));
      }
      const visualProfileRefsMatch = /^\/api\/stories\/([a-z0-9-]+)\/visual-profiles\/(ent_[a-f0-9]{24})\/references$/.exec(url.pathname);
      if (visualProfileRefsMatch && request.method === "POST") {
        const contentType = request.headers["content-type"] ?? "";
        if (contentType.includes("application/json")) {
          // Base64 adds roughly one third to the binary upload size.
          const bodyData = z.object({ base64: z.string().optional(), dataBase64: z.string().optional(), ext: z.string().optional(), viewType: z.string().optional(), role: z.string().optional(), notes: z.string().optional() }).passthrough().parse(await jsonBody(request, 21 * 1024 * 1024));
          const encoded = bodyData.base64 ?? bodyData.dataBase64;
          if (!encoded) throw new HttpError("Reference image data is required", 400);
          const buffer = Buffer.from(encoded, "base64");
          if (buffer.length > 26 * 1024 * 1024) throw new HttpError("Reference image exceeds 15 MB. Choose a smaller image.", 413);
          const ext = bodyData.ext || "png";
          return send(response, 201, await operations.addVisualReferenceImage(visualProfileRefsMatch[1]!, visualProfileRefsMatch[2]!, buffer, ext, bodyData.viewType ?? bodyData.role ?? "general_reference", bodyData.notes));
        } else {
          const filename = decodeURIComponent((request.headers["x-file-name"] as string) || "reference.png");
          const viewType = (request.headers["x-view-type"] as string) || "character_face";
          const notes = request.headers["x-notes"] ? decodeURIComponent(request.headers["x-notes"] as string) : undefined;
          const ext = filename.split(".").pop() || "png";
          const data = await body(request, 15 * 1024 * 1024);
          return send(response, 201, await operations.addVisualReferenceImage(visualProfileRefsMatch[1]!, visualProfileRefsMatch[2]!, Buffer.from(data), ext, viewType, notes));
        }
      }
      const visualProfileSingleRefMatch = /^\/api\/stories\/([a-z0-9-]+)\/visual-profiles\/(ent_[a-f0-9]{24})\/references\/([a-zA-Z0-9_-]+)$/.exec(url.pathname);
      if (visualProfileSingleRefMatch && request.method === "DELETE") {
        return send(response, 200, await operations.deleteVisualReferenceImage(visualProfileSingleRefMatch[1]!, visualProfileSingleRefMatch[2]!, visualProfileSingleRefMatch[3]!));
      }
      const visualProfileReferenceApproveMatch = /^\/api\/stories\/([a-z0-9-]+)\/visual-profiles\/(ent_[a-f0-9]{24})\/references\/([a-zA-Z0-9_-]+)\/approve$/.exec(url.pathname);
      if (visualProfileReferenceApproveMatch && request.method === "POST") {
        return send(response, 200, await operations.approveVisualReference(visualProfileReferenceApproveMatch[1]!, visualProfileReferenceApproveMatch[2]!, visualProfileReferenceApproveMatch[3]!, await jsonBody(request).catch(() => ({}))));
      }
      const visualProfileConflictMatch = /^\/api\/stories\/([a-z0-9-]+)\/visual-profiles\/(ent_[a-f0-9]{24})\/conflicts\/(vconf_[a-z0-9]+)\/resolve$/.exec(url.pathname);
      if (visualProfileConflictMatch && request.method === "POST") {
        return send(response, 200, await operations.resolveVisualProfileConflict(visualProfileConflictMatch[1]!, visualProfileConflictMatch[2]!, visualProfileConflictMatch[3]!, await jsonBody(request)));
      }
      const visualProfileInspectMatch = /^\/api\/stories\/([a-z0-9-]+)\/visual-profiles\/(ent_[a-f0-9]{24})\/inspect$/.exec(url.pathname);
      if (visualProfileInspectMatch && request.method === "GET") {
        return send(response, 200, await operations.inspectVisualProfile(visualProfileInspectMatch[1]!, visualProfileInspectMatch[2]!));
      }
      const creatureFormProposalMatch = /^\/api\/stories\/([a-z0-9-]+)\/visual-profiles\/(ent_[a-f0-9]{24})\/form-proposal$/.exec(url.pathname);
      if (creatureFormProposalMatch && request.method === "POST") {
        return send(response, 200, await operations.proposeCreatureForm(creatureFormProposalMatch[1]!, creatureFormProposalMatch[2]!, await jsonBody(request)));
      }
      const visualProfileProposalMatch = /^\/api\/stories\/([a-z0-9-]+)\/visual-profiles\/(ent_[a-f0-9]{24})\/proposal$/.exec(url.pathname);
      if (visualProfileProposalMatch && request.method === "POST") {
        return send(response, 200, await operations.proposeVisualProfile(visualProfileProposalMatch[1]!, visualProfileProposalMatch[2]!, await jsonBody(request)));
      }
      if (visualProfileProposalMatch && request.method === "PUT") {
        return send(response, 200, await operations.applyVisualProfileProposal(visualProfileProposalMatch[1]!, visualProfileProposalMatch[2]!, await jsonBody(request)));
      }
      const visualProfileStyleSheetMatch = /^\/api\/stories\/([a-z0-9-]+)\/visual-profiles\/(ent_[a-f0-9]{24})\/style-sheet$/.exec(url.pathname);
      if (visualProfileStyleSheetMatch && request.method === "POST") {
        const bodyData = z.object({ promptOverride: z.string().max(10000).optional(), role: visualRoleSchema.optional(), presetId: z.string().min(1).max(200).optional(), appearanceEraId: z.string().min(1).max(200).optional(), creatureFormId: z.string().min(1).max(200).optional() }).parse(await jsonBody(request));
        return send(response, 200, await operations.generateStyleSheet(visualProfileStyleSheetMatch[1]!, visualProfileStyleSheetMatch[2]!, bodyData));
      }
      const artDirectionMatch = /^\/api\/stories\/([a-z0-9-]+)\/art-direction$/.exec(url.pathname);
      if (artDirectionMatch && request.method === "GET") {
        return send(response, 200, await operations.getArtDirection(artDirectionMatch[1]!));
      }
      if (artDirectionMatch && request.method === "PUT") {
        return send(response, 200, await operations.updateArtDirection(artDirectionMatch[1]!, await jsonBody(request)));
      }
      const artDirectionPresetsMatch = /^\/api\/stories\/([a-z0-9-]+)\/art-direction\/presets$/.exec(url.pathname);
      if (artDirectionPresetsMatch && request.method === "POST") {
        const { preset } = z.object({ preset: createArtDirectionPresetSchema }).strict().parse(await jsonBody(request));
        return send(response, 201, await operations.createArtDirectionPreset(artDirectionPresetsMatch[1]!, preset));
      }
      const artDirectionPresetDuplicateMatch = /^\/api\/stories\/([a-z0-9-]+)\/art-direction\/presets\/(preset_[A-Za-z0-9_-]+)\/duplicate$/.exec(url.pathname);
      if (artDirectionPresetDuplicateMatch && request.method === "POST") {
        const { name } = z.object({ name: z.string().trim().min(1).max(200).optional() }).strict().parse(await jsonBody(request));
        return send(response, 200, await operations.duplicateArtDirectionPreset(artDirectionPresetDuplicateMatch[1]!, artDirectionPresetDuplicateMatch[2]!, name));
      }
      const artDirectionPresetDefaultMatch = /^\/api\/stories\/([a-z0-9-]+)\/art-direction\/presets\/(preset_[A-Za-z0-9_-]+)\/default$/.exec(url.pathname);
      if (artDirectionPresetDefaultMatch && request.method === "POST") {
        return send(response, 200, await operations.setDefaultArtDirectionPreset(artDirectionPresetDefaultMatch[1]!, artDirectionPresetDefaultMatch[2]!));
      }
      const artDirectionPresetMatch = /^\/api\/stories\/([a-z0-9-]+)\/art-direction\/presets\/(preset_[A-Za-z0-9_-]+)$/.exec(url.pathname);
      if (artDirectionPresetMatch && request.method === "PUT") {
        const { preset } = z.object({ preset: artDirectionPresetEditSchema }).strict().parse(await jsonBody(request));
        return send(response, 200, await operations.updateArtDirectionPreset(artDirectionPresetMatch[1]!, artDirectionPresetMatch[2]!, preset));
      }
      if (artDirectionPresetMatch && request.method === "DELETE") {
        return send(response, 200, await operations.deleteArtDirectionPreset(artDirectionPresetMatch[1]!, artDirectionPresetMatch[2]!));
      }
      const productionMatch = /^\/api\/stories\/([a-z0-9-]+)\/production$/.exec(url.pathname);
      const productionResumeMatch = /^\/api\/stories\/([a-z0-9-]+)\/production\/resume$/.exec(url.pathname);
      if (productionResumeMatch && request.method === "POST") return send(response, 202, publicJob(await operations.resumeProduction(productionResumeMatch[1]!, await jsonBody(request)), operations.root));
      const productionStatusMatch = /^\/api\/stories\/([a-z0-9-]+)\/production\/status$/.exec(url.pathname);
      if (productionStatusMatch && request.method === "GET") return send(response, 200, await getProductionStatus(operations.root, productionStatusMatch[1]!));
      if (productionMatch && request.method === "GET") return send(response, 200, await getProductionStatus(operations.root, productionMatch[1]!));
      const subscriptionCostsMatch = /^\/api\/stories\/([a-z0-9-]+)\/costs\/subscription$/.exec(url.pathname);
      if (subscriptionCostsMatch && request.method === "GET") return send(response, 200, { items: await subscriptionProcessing(operations.root, subscriptionCostsMatch[1]!, costFilters(url)) });
      const costsMatch = /^\/api\/stories\/([a-z0-9-]+)\/costs$/.exec(url.pathname);
      if (costsMatch && request.method === "GET") return send(response, 200, await operations.costAnalytics(costsMatch[1]!, costFilters(url)));
      const costRecordsMatch = /^\/api\/stories\/([a-z0-9-]+)\/costs\/records$/.exec(url.pathname);
      if (costRecordsMatch && request.method === "GET") return send(response, 200, await operations.costRecords(costRecordsMatch[1]!, { ...costFilters(url), page: integerParam(url.searchParams.get("page"), 1), pageSize: boundedPageSize(url.searchParams.get("pageSize")) }));
      const costExportMatch = /^\/api\/stories\/([a-z0-9-]+)\/costs\/export$/.exec(url.pathname);
      if (costExportMatch && request.method === "GET") { const format=z.enum(["json","csv"]).parse(url.searchParams.get("format")??"json");const items:unknown[]=[];let page=1,pages=1;do{const result=await operations.costRecords(costExportMatch[1]!,{...costFilters(url),page,pageSize:200});items.push(...result.items);pages=result.pages;page++;}while(page<=pages);if(format==="json")return send(response,200,{records:items});const csv=usageCsv(items as import("../../src/cost/types.js").ProviderUsageRecord[]);response.writeHead(200,{"content-type":"text/csv; charset=utf-8","content-disposition":`attachment; filename="${costExportMatch[1]}-provider-costs.csv"`});response.end(csv);return true; }
      const productionPlanMatch = /^\/api\/stories\/([a-z0-9-]+)\/production\/plan$/.exec(url.pathname);
      if (productionPlanMatch && request.method === "POST") return send(response, 200, await operations.productionPlan(productionPlanMatch[1]!, await jsonBody(request)));
      const scenesEditMatch = /^\/api\/stories\/([a-z0-9-]+)\/chapters\/(\d+)\/scenes$/.exec(url.pathname);
      if (scenesEditMatch && request.method === "PUT") { const input = z.object({ scenes: z.array(z.unknown()) }).strict().parse(await jsonBody(request)); return send(response, 200, { manifest: await operations.updateScenes(scenesEditMatch[1]!, chapterParam(scenesEditMatch[2]!), input.scenes) }); }
      const singleChapterSceneMatch = /^\/api\/stories\/([a-z0-9-]+)\/chapters\/(\d+)\/scenes\/(scene-\d{3})$/.exec(url.pathname);
      if (singleChapterSceneMatch && request.method === "PUT") {
        const input = z.object({ scene: z.unknown(), expectedFingerprint: z.string().min(1) }).strict().parse(await jsonBody(request));
        return send(response, 200, { manifest: await operations.updateScene(singleChapterSceneMatch[1]!, chapterParam(singleChapterSceneMatch[2]!), singleChapterSceneMatch[3]!, input.scene, input.expectedFingerprint) });
      }
      const chapterSceneProposalMatch = /^\/api\/stories\/([a-z0-9-]+)\/chapters\/(\d+)\/scenes\/(scene-\d{3})\/(regenerate-preview|apply-regeneration)$/.exec(url.pathname);
      if (chapterSceneProposalMatch && request.method === "POST" && chapterSceneProposalMatch[4] === "regenerate-preview") {
        const input = z.object({ mode: sceneRegenerationModeSchema }).strict().parse(await jsonBody(request));
        return send(response, 200, { proposal: await operations.previewChapterSceneRegeneration(chapterSceneProposalMatch[1]!, chapterParam(chapterSceneProposalMatch[2]!), chapterSceneProposalMatch[3]!, input.mode) });
      }
      if (chapterSceneProposalMatch && request.method === "PUT" && chapterSceneProposalMatch[4] === "apply-regeneration") return send(response, 200, { manifest: await operations.applyChapterSceneRegeneration(chapterSceneProposalMatch[1]!, chapterParam(chapterSceneProposalMatch[2]!), chapterSceneProposalMatch[3]!, await jsonBody(request)) });
      const sceneContinuityMatch = /^\/api\/stories\/([a-z0-9-]+)\/chapters\/(\d+)\/scenes\/(scene-\d{3})\/continuity$/.exec(url.pathname);
      if (sceneContinuityMatch && request.method === "PUT") return send(response, 200, { overlay: await operations.updateSceneContinuity(sceneContinuityMatch[1]!, chapterParam(sceneContinuityMatch[2]!), sceneContinuityMatch[3]!, await jsonBody(request)) });
      if (sceneContinuityMatch && request.method === "DELETE") return send(response, 200, { overlay: await operations.deleteSceneContinuity(sceneContinuityMatch[1]!, chapterParam(sceneContinuityMatch[2]!), sceneContinuityMatch[3]!) });
      const artworkReviewMatch = /^\/api\/stories\/([a-z0-9-]+)\/chapters\/(\d+)\/scenes\/(scene-\d{3})\/review$/.exec(url.pathname);
      if (artworkReviewMatch && request.method === "POST") { const input = z.object({ review: z.enum(["unreviewed", "approved", "rejected", "needs-regeneration"]) }).strict().parse(await jsonBody(request)); return send(response, 200, { manifest: await operations.reviewArtwork(artworkReviewMatch[1]!, chapterParam(artworkReviewMatch[2]!), artworkReviewMatch[3]!, input.review) }); }
      const artworkVersionReviewMatch = /^\/api\/stories\/([a-z0-9-]+)\/chapters\/(\d+)\/scenes\/(scene-\d{3})\/versions\/(v\d+)\/review$/.exec(url.pathname);
      if (artworkVersionReviewMatch && request.method === "POST") {
        const bodyData = (await jsonBody(request).catch(() => ({}))) as any;
        const review = bodyData?.review ?? "approved";
        return send(response, 200, {
          manifest: await operations.reviewArtworkVersion(
            artworkVersionReviewMatch[1]!,
            chapterParam(artworkVersionReviewMatch[2]!),
            artworkVersionReviewMatch[3]!,
            artworkVersionReviewMatch[4]!,
            review
          ),
        });
      }
      const artworkReupscaleMatch = /^\/api\/stories\/([a-z0-9-]+)\/chapters\/(\d+)\/artwork\/reupscale$/.exec(url.pathname);
      if (artworkReupscaleMatch && request.method === "POST") {
        const body = await jsonBody(request).catch(() => ({}));
        return send(response, 200, await operations.reupscaleArtwork(artworkReupscaleMatch[1]!, chapterParam(artworkReupscaleMatch[2]!), body));
      }
      const exportMatch = /^\/api\/stories\/([a-z0-9-]+)\/exports\/(\d+)-(\d+)(?:-(bg-[a-f0-9]{12}))?\.(mp3|m4b)$/.exec(url.pathname);
      if (exportMatch && request.method === "GET") {
        const from = chapterParam(exportMatch[2]!); const to = chapterParam(exportMatch[3]!); const edition = exportMatch[4]; const format = exportMatch[5] as "mp3" | "m4b";
        if (to < from) throw new HttpError("Invalid export range", 400);
        const downloadName = rangeMediaDownloadName(exportMatch[1]!, from, to, format);
        return sendFile(request, response, exportPaths(operations.root, exportMatch[1]!, from, to, format, edition).output, format === "m4b" ? "audio/mp4" : "audio/mpeg", { downloadName: edition ? downloadName.replace(`.${format}`, `-${edition}.${format}`) : downloadName });
      }
      const summaryVideoOptionsMatch = /^\/api\/stories\/([a-z0-9-]+)\/video\/summaries$/.exec(url.pathname);
      if (summaryVideoOptionsMatch && request.method === "GET") return send(response, 200, await listSummaryVideos(operations.root, summaryVideoOptionsMatch[1]!));
      const videoExportMatch = /^\/api\/stories\/([a-z0-9-]+)\/video-exports\/(\d+)-(\d+)(?:-((?:bg|sum)-[a-f0-9]{12}))?\.mp4$/.exec(url.pathname);
      if (videoExportMatch && request.method === "GET") {
        const from = chapterParam(videoExportMatch[2]!); const to = chapterParam(videoExportMatch[3]!);
        if (to < from) throw new HttpError("Invalid video export range", 400);
        const downloadName = rangeMediaDownloadName(videoExportMatch[1]!, from, to, "mp4");
        const edition = videoExportMatch[4]; return sendFile(request, response, videoExportPaths(operations.root, videoExportMatch[1]!, from, to, edition).output, "video/mp4", { downloadName: edition ? downloadName.replace(".mp4", `-${edition}.mp4`) : downloadName });
      }
      const bibleMatch = /^\/api\/stories\/([a-z0-9-]+)\/story-bible$/.exec(url.pathname);
      if (bibleMatch && request.method === "GET") return send(response, 200, await getStoryBibleView(operations.root, bibleMatch[1]!));
      if (bibleMatch && request.method === "POST") return send(response, 201, await operations.addBibleEntry(bibleMatch[1]!, await jsonBody(request)));
      const bibleEntitiesMatch = /^\/api\/stories\/([a-z0-9-]+)\/story-bible\/entities$/.exec(url.pathname);
      if (bibleEntitiesMatch && request.method === "GET") return send(response, 200, await getCanonicalEntitiesPage(operations.root, bibleEntitiesMatch[1]!, { page: integerParam(url.searchParams.get("page"), 1), pageSize: boundedPageSize(url.searchParams.get("pageSize")), type: entityTypeFilter(url.searchParams.get("type")), query: optionalString(url.searchParams.get("q")), sort: entitySortFilter(url.searchParams.get("sort")), readiness: entityReadinessFilter(url.searchParams.get("readiness")) }));
      const bibleHealthMatch = /^\/api\/stories\/([a-z0-9-]+)\/story-bible\/health$/.exec(url.pathname);
      if (bibleHealthMatch && request.method === "GET") return send(response, 200, await getStoryBibleHealth(operations.root, bibleHealthMatch[1]!));
      const bibleReviewSummaryMatch = /^\/api\/stories\/([a-z0-9-]+)\/story-bible\/review\/summary$/.exec(url.pathname);
      if (bibleReviewSummaryMatch && request.method === "GET") return send(response, 200, await getStoryBibleReviewSummary(operations.root, bibleReviewSummaryMatch[1]!));
      const bibleReviewMatch = /^\/api\/stories\/([a-z0-9-]+)\/story-bible\/review$/.exec(url.pathname);
      if (bibleReviewMatch && request.method === "GET") return send(response, 200, await getStoryBibleReview(operations.root, bibleReviewMatch[1]!, { kind: bibleReviewKindFilter(url.searchParams.get("type")), status: bibleReviewStatusFilter(url.searchParams.get("status")), entityId: optionalString(url.searchParams.get("entityId")), page: integerParam(url.searchParams.get("page"), 1), pageSize: boundedPageSize(url.searchParams.get("pageSize")) }));
      const bibleSuppressionsMatch = /^\/api\/stories\/([a-z0-9-]+)\/story-bible\/suppressions$/.exec(url.pathname);
      if (bibleSuppressionsMatch && request.method === "GET") return send(response, 200, await getSuppressedCanonicalEntities(operations.root, bibleSuppressionsMatch[1]!));
      const bibleEntityMatch = /^\/api\/stories\/([a-z0-9-]+)\/story-bible\/entities\/(ent_[a-f0-9]{24})$/.exec(url.pathname);
      if (bibleEntityMatch && request.method === "GET") return send(response, 200, await getCanonicalEntityDetail(operations.root, bibleEntityMatch[1]!, bibleEntityMatch[2]!));
      if (bibleEntityMatch && request.method === "PUT") return send(response, 200, await operations.updateCanonicalEntity(bibleEntityMatch[1]!, bibleEntityMatch[2]!, await jsonBody(request)));
      const bibleVisualEvidenceMatch = /^\/api\/stories\/([a-z0-9-]+)\/story-bible\/entities\/(ent_[a-f0-9]{24})\/visual-evidence\/decisions$/.exec(url.pathname);
      if (bibleVisualEvidenceMatch && request.method === "POST") return send(response, 200, await operations.decideStoryBibleVisualEvidence(bibleVisualEvidenceMatch[1]!, bibleVisualEvidenceMatch[2]!, await jsonBody(request)));
      const bibleEntityImpactMatch = /^\/api\/stories\/([a-z0-9-]+)\/story-bible\/entities\/(ent_[a-f0-9]{24})\/impact$/.exec(url.pathname);
      if (bibleEntityImpactMatch && request.method === "POST") return send(response, 200, await operations.inspectCanonicalEntityImpact(bibleEntityImpactMatch[1]!, bibleEntityImpactMatch[2]!, await jsonBody(request)));
      const bibleEntityUsageMatch = /^\/api\/stories\/([a-z0-9-]+)\/story-bible\/entities\/(ent_[a-f0-9]{24})\/usage$/.exec(url.pathname);
      if (bibleEntityUsageMatch && request.method === "GET") return send(response, 200, await getCanonicalEntityUsage(operations.root, bibleEntityUsageMatch[1]!, bibleEntityUsageMatch[2]!, { page: integerParam(url.searchParams.get("page"), 1), pageSize: boundedPageSize(url.searchParams.get("pageSize")) }));
      const bibleEntityAuditMatch = /^\/api\/stories\/([a-z0-9-]+)\/story-bible\/entities\/(ent_[a-f0-9]{24})\/audit$/.exec(url.pathname);
      if (bibleEntityAuditMatch && request.method === "GET") return send(response, 200, await getCanonicalEntityAudit(operations.root, bibleEntityAuditMatch[1]!, bibleEntityAuditMatch[2]!, { page: integerParam(url.searchParams.get("page"), 1), pageSize: boundedPageSize(url.searchParams.get("pageSize")) }));
      const bibleEntityHistoryMatch = /^\/api\/stories\/([a-z0-9-]+)\/story-bible\/entities\/(ent_[a-f0-9]{24})\/history$/.exec(url.pathname);
      if (bibleEntityHistoryMatch && request.method === "GET") {
        const rawChapter = url.searchParams.get("chapter");
        if (!rawChapter || !/^\d+$/.test(rawChapter)) throw new HttpError("A positive integer chapter query parameter is required", 400);
        return send(response, 200, await getCanonicalEntityHistory(operations.root, bibleEntityHistoryMatch[1]!, bibleEntityHistoryMatch[2]!, Number(rawChapter)));
      }
      const bibleEntitiesBulkMatch = /^\/api\/stories\/([a-z0-9-]+)\/story-bible\/entities\/bulk$/.exec(url.pathname);
      if (bibleEntitiesBulkMatch && request.method === "POST") return send(response, 200, await operations.bulkUpdateCanonicalEntities(bibleEntitiesBulkMatch[1]!, await jsonBody(request)));
      const bibleSuppressMatch = /^\/api\/stories\/([a-z0-9-]+)\/story-bible\/entities\/(ent_[a-f0-9]{24})\/suppress$/.exec(url.pathname);
      if (bibleSuppressMatch && request.method === "POST") return send(response, 200, await operations.suppressCanonicalEntity(bibleSuppressMatch[1]!, bibleSuppressMatch[2]!, await jsonBody(request)));
      const bibleRestoreMatch = /^\/api\/stories\/([a-z0-9-]+)\/story-bible\/entities\/(ent_[a-f0-9]{24})\/restore$/.exec(url.pathname);
      if (bibleRestoreMatch && request.method === "POST") return send(response, 200, await operations.restoreCanonicalEntity(bibleRestoreMatch[1]!, bibleRestoreMatch[2]!));
      const sourceNamePreviewMatch = /^\/api\/stories\/([a-z0-9-]+)\/source-names\/preview$/.exec(url.pathname);
      if (sourceNamePreviewMatch && request.method === "POST") return send(response, 200, await operations.previewSourceNameScan(sourceNamePreviewMatch[1]!, await jsonBody(request)));
      const sourceNameMatch = /^\/api\/stories\/([a-z0-9-]+)\/source-names(?:\/([a-f0-9]{24}))?$/.exec(url.pathname);
      if (sourceNameMatch) {
        const [, slug, entity] = sourceNameMatch;
        if (!entity && request.method === "GET") return send(response, 200, await operations.getSourceNameIndex(slug!));
        if (!entity && request.method === "POST") return send(response, 202, operations.startSourceNameScan(slug!, await jsonBody(request)));
        if (entity && request.method === "PUT") return send(response, 200, publicJob(await operations.saveSourceNameRule(slug!, entity, await jsonBody(request)), operations.root));
      }
      const localizationSuggestionsMatch = /^\/api\/stories\/([a-z0-9-]+)\/story-bible\/entities\/(ent_[a-f0-9]{24})\/localization-suggestions$/.exec(url.pathname);
      const pronunciationMatch = /^\/api\/stories\/([a-z0-9-]+)\/pronunciation(?:\/(ent_[a-f0-9]{24})(?:\/(test|enrich|accept-suggestion|dismiss-suggestion))?)?$/.exec(url.pathname);
      if (pronunciationMatch) {
        const slug = pronunciationMatch[1]!, id = pronunciationMatch[2], action = pronunciationMatch[3];
        if (request.method === "GET") {
          if (id) {
            const entities = (await getStoryBible(operations.root, slug)).canonicalEntities;
            const entity = entities.find(item => item.id === id);
            if (!entity) return send(response, 404, { error: "Canonical entity was not found" });
            return send(response, 200, entity);
          }
          return send(response, 200, await operations.listPronunciationDesk(slug));
        }
        if (request.method === "PUT" && id) return send(response, 200, await operations.updateCanonicalEntity(slug, id, { pronunciation: await jsonBody(request) }));
        if (request.method === "POST" && action === "accept-suggestion" && id) return send(response, 200, await operations.acceptPronunciationSuggestion(slug, id));
        if (request.method === "POST" && action === "dismiss-suggestion" && id) return send(response, 200, await operations.dismissPronunciationSuggestion(slug, id));
        if (request.method === "POST") return send(response, 202, action === "test" && id ? operations.startPronunciationTest(slug, id) : operations.startPronunciationEnrichment(slug, id ? { entityId: id } : await jsonBody(request)));
      }
      if (localizationSuggestionsMatch && request.method === "POST") return send(response, 202, operations.startLocalizationSuggestions(localizationSuggestionsMatch[1]!, localizationSuggestionsMatch[2]!, await jsonBody(request)));
      const bibleAnalysisMatch = /^\/api\/stories\/([a-z0-9-]+)\/story-bible\/analysis$/.exec(url.pathname);
      if (bibleAnalysisMatch && request.method === "GET") return send(response, 200, await operations.analyzeStoryBible(bibleAnalysisMatch[1]!));
      const bibleCleanupMatch = /^\/api\/stories\/([a-z0-9-]+)\/story-bible\/cleanup\/apply$/.exec(url.pathname);
      if (bibleCleanupMatch && request.method === "POST") return send(response, 200, await operations.applyCleanupRecommendations(bibleCleanupMatch[1]!, await jsonBody(request)));
      const bibleDemoteMatch = /^\/api\/stories\/([a-z0-9-]+)\/story-bible\/entities\/(ent_[a-f0-9]{24})\/demote$/.exec(url.pathname);
      if (bibleDemoteMatch && request.method === "POST") return send(response, 200, await operations.demoteCanonicalEntity(bibleDemoteMatch[1]!, bibleDemoteMatch[2]!, await jsonBody(request)));
      const bibleRefsMatch = /^\/api\/stories\/([a-z0-9-]+)\/story-bible\/references$/.exec(url.pathname);
      if (bibleRefsMatch && request.method === "GET") return send(response, 200, await getMinorReferencesPage(operations.root, bibleRefsMatch[1]!, { page: integerParam(url.searchParams.get("page"), 1), pageSize: boundedPageSize(url.searchParams.get("pageSize")), parentEntityId: optionalString(url.searchParams.get("parent")), type: optionalString(url.searchParams.get("type")), query: optionalString(url.searchParams.get("q")) }));
      const bibleRefPromoteMatch = /^\/api\/stories\/([a-z0-9-]+)\/story-bible\/references\/([a-z0-9-_]+)\/promote$/.exec(url.pathname);
      if (bibleRefPromoteMatch && request.method === "POST") return send(response, 200, await operations.promoteMinorReference(bibleRefPromoteMatch[1]!, bibleRefPromoteMatch[2]!, await jsonBody(request)));
      const bibleRefMatch = /^\/api\/stories\/([a-z0-9-]+)\/story-bible\/references\/([a-z0-9-_]+)$/.exec(url.pathname);
      if (bibleRefMatch && request.method === "PUT") return send(response, 200, await operations.updateMinorReference(bibleRefMatch[1]!, bibleRefMatch[2]!, await jsonBody(request)));
      const rejectMergeMatch = /^\/api\/stories\/([a-z0-9-]+)\/story-bible\/merges\/reject$/.exec(url.pathname);
      if (rejectMergeMatch && request.method === "POST") return send(response, 200, await operations.rejectCanonicalMerge(rejectMergeMatch[1]!, await jsonBody(request)));
      const bibleMergeMatch = /^\/api\/stories\/([a-z0-9-]+)\/story-bible\/merges$/.exec(url.pathname);
      if (bibleMergeMatch && request.method === "POST") return send(response, 201, await operations.mergeCanonicalEntities(bibleMergeMatch[1]!, await jsonBody(request)));
      const bibleMergeUndoMatch = /^\/api\/stories\/([a-z0-9-]+)\/story-bible\/merges\/([a-f0-9-]{36})\/undo$/.exec(url.pathname);
      if (bibleMergeUndoMatch && request.method === "POST") return send(response, 200, await operations.undoCanonicalMerge(bibleMergeUndoMatch[1]!, bibleMergeUndoMatch[2]!));
      const sharedRoles = /^\/api\/stories\/([a-z0-9-]+)\/continuity\/shared-roles(?:\/([a-f0-9]{64}))?$/.exec(url.pathname);
      if (sharedRoles && !sharedRoles[2] && request.method === "GET") return send(response, 200, await operations.getRoleCastReview(sharedRoles[1]!));
      if (sharedRoles && !sharedRoles[2] && request.method === "POST") return send(response, 201, await operations.saveRoleAssignment(sharedRoles[1]!, await jsonBody(request)));
      if (sharedRoles?.[2] && request.method === "DELETE") return send(response, 200, await operations.removeRoleAssignment(sharedRoles[1]!, sharedRoles[2]));
      const identityReveals = /^\/api\/stories\/([a-z0-9-]+)\/continuity\/identity-reveals$/.exec(url.pathname);
      if (identityReveals && request.method === "GET") return send(response, 200, await operations.getIdentityReveals(identityReveals[1]!));
      if (identityReveals && request.method === "POST") return send(response, 201, await operations.approveIdentityReveal(identityReveals[1]!, await jsonBody(request)));
      const continuityMatch = /^\/api\/stories\/([a-z0-9-]+)\/continuity$/.exec(url.pathname);
      const continuitySummaryMatch = /^\/api\/stories\/([a-z0-9-]+)\/continuity\/summary$/.exec(url.pathname);
      if (continuitySummaryMatch && request.method === "GET") return send(response, 200, await getContinuitySummary(operations.root, continuitySummaryMatch[1]!));
      if (continuityMatch && request.method === "GET") return send(response, 200, await getContinuityPage(operations.root, continuityMatch[1]!, { status: continuityStatusFilter(url.searchParams.get("status")), entity: optionalString(url.searchParams.get("entity")), page: integerParam(url.searchParams.get("page"), 1), pageSize: integerParam(url.searchParams.get("pageSize"), 25) }));
      const continuityFindingMatch = /^\/api\/stories\/([a-z0-9-]+)\/continuity\/(ctf_[a-f0-9]{24})$/.exec(url.pathname);
      if (continuityFindingMatch && request.method === "PUT") return send(response, 200, await operations.resolveContinuity(continuityFindingMatch[1]!, continuityFindingMatch[2]!, await jsonBody(request)));
      const bibleEntryMatch = /^\/api\/stories\/([a-z0-9-]+)\/story-bible\/([a-f0-9-]+|auto-[a-f0-9]+)$/.exec(url.pathname);
      if (bibleEntryMatch && request.method === "PUT") return send(response, 200, await operations.updateBibleEntry(bibleEntryMatch[1]!, bibleEntryMatch[2]!, await jsonBody(request)));
      if (bibleEntryMatch && request.method === "DELETE") return send(response, 200, await operations.deleteBibleEntry(bibleEntryMatch[1]!, bibleEntryMatch[2]!));
      const settingsMatch = /^\/api\/stories\/([a-z0-9-]+)\/settings$/.exec(url.pathname);
      if (settingsMatch && request.method === "PUT") {
        await updateStorySettings(operations.root, settingsMatch[1]!, await jsonBody(request));
        const overview = await getStoryOverview(operations.root, settingsMatch[1]!);
        return send(response, 200, { story: overview.story, effectiveRouting: overview.effectiveRouting });
      }
      const novelSourcesMatch = /^\/api\/stories\/([a-z0-9-]+)\/sources$/.exec(url.pathname);
      if (novelSourcesMatch && request.method === "POST") return send(response, 200, { story: await operations.attachNovelSource(novelSourcesMatch[1]!, await jsonBody(request)) });
      if (novelSourcesMatch && request.method === "PUT") return send(response, 200, { story: await operations.updateNovelSourcePriorities(novelSourcesMatch[1]!, await jsonBody(request)) });
      const metadataTranslationJobMatch = /^\/api\/stories\/([a-z0-9-]+)\/jobs\/metadata-translation$/.exec(url.pathname);
      if (metadataTranslationJobMatch && request.method === "POST") return send(response, 202, operations.startMetadataTranslation(metadataTranslationJobMatch[1]!));

      if (url.pathname === "/api/source-verification/open" && request.method === "POST") return send(response, 200, await operations.openSourceVerification(await jsonBody(request)));
      if (url.pathname === "/api/source-verification/complete" && request.method === "POST") return send(response, 200, await operations.completeSourceVerification());
      if (url.pathname === "/api/source-verification/cancel" && request.method === "POST") return send(response, 200, await operations.cancelSourceVerification());
      const inspectMatch = /^\/api\/stories\/([a-z0-9-]+)\/source\/inspect$/.exec(url.pathname);
      if (inspectMatch && request.method === "POST") {
        const updateContext = inspectMatch[1] === "new" ? undefined : { story: inspectMatch[1]!, additive: true };
        const contentType = request.headers["content-type"] ?? "";
        let input: Parameters<StudioOperations["inspectSource"]>[0];
        if (contentType.includes("application/json")) {
          const raw = await jsonBody(request, 50_000_000); const parsedDirectory = directoryInspectSchema.safeParse(raw);
          input = parsedDirectory.success ? parsedDirectory.data : sourceInspectJsonSchema.parse(raw);
        } else {
          const file = await body(request); const filename = request.headers["x-file-name"];
          input = { file, filename: typeof filename === "string" ? decodeURIComponent(filename) : undefined,
            type: optionalString(url.searchParams.get("type")) as never, chapter: optionalInteger(url.searchParams.get("chapter")), splitChapters: url.searchParams.get("split") === "true", allowGaps: url.searchParams.get("allowGaps") === "true" };
        }
        if (String(request.headers.accept ?? "").includes("text/event-stream")) {
          return streamSourceInspection(response, (options) => operations.inspectSource(input, updateContext, options), (error) => ({
            error: error instanceof Error ? error.message : "Source inspection failed", status: statusFor(error),
            ...(error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string" ? { code: (error as { code: string }).code } : {}),
            diagnostic: publicJob(createErrorDiagnostic(error), operations.root), validation: validationIssues(error),
          }));
        }
        return send(response, 200, await operations.inspectSource(input, updateContext));
      }
      const importMatch = /^\/api\/stories\/([a-z0-9-]+)\/source\/import$/.exec(url.pathname);
      if (importMatch && request.method === "POST") { const input = z.object({ inspectionId: z.string().uuid(), allowGaps: z.boolean().default(false), overwriteExisting: z.boolean().default(true) }).parse(await jsonBody(request)); return send(response, 200, await operations.importInspection(importMatch[1]!, input.inspectionId, input.allowGaps, input.overwriteExisting)); }
      const readRevisionMatch = /^\/api\/stories\/([a-z0-9-]+)\/read-revision$/.exec(url.pathname);
      if (readRevisionMatch && request.method === "GET") return send(response, 200, { revision: await getChapterStatusReadRevision(operations.root, readRevisionMatch[1]!) });
      const activeJobMatch = /^\/api\/stories\/([a-z0-9-]+)\/jobs\/active$/.exec(url.pathname);
      if (activeJobMatch && request.method === "GET") {
        const job = operations.getActiveStoryJob(activeJobMatch[1]!);
        return send(response, 200, { job: job ? publicJob(job, operations.root) : null });
      }
      const batchMatch = /^\/api\/stories\/([a-z0-9-]+)\/jobs\/batch$/.exec(url.pathname);
      if (batchMatch && request.method === "POST") return send(response, 202, operations.startBatch(batchMatch[1]!, await jsonBody(request)));
      const qaRecheckMatch = /^\/api\/stories\/([a-z0-9-]+)\/chapters\/(\d+)\/qa\/recheck$/.exec(url.pathname);
      if (qaRecheckMatch && request.method === "POST") return send(response, 202, operations.startQaRecheck(qaRecheckMatch[1]!, chapterParam(qaRecheckMatch[2]!), await jsonBody(request)));
      const previewMatch = /^\/api\/stories\/([a-z0-9-]+)\/jobs\/preview$/.exec(url.pathname);
      if (previewMatch && request.method === "POST") return send(response, 202, operations.startPreview(previewMatch[1]!, await jsonBody(request)));
      const audioRegenerationMatch = /^\/api\/stories\/([a-z0-9-]+)\/jobs\/audio-regeneration$/.exec(url.pathname);
      if (audioRegenerationMatch && request.method === "POST") return send(response, 202, operations.startAudioRegeneration(audioRegenerationMatch[1]!, await jsonBody(request)));
      const audioJobMatch = /^\/api\/stories\/([a-z0-9-]+)\/jobs\/audio$/.exec(url.pathname);
      if (audioJobMatch && request.method === "POST") return send(response, 202, operations.startAudio(audioJobMatch[1]!, await jsonBody(request)));
      const audiobookJobMatch = /^\/api\/stories\/([a-z0-9-]+)\/jobs\/audiobook$/.exec(url.pathname);
      if (audiobookJobMatch && request.method === "POST") return send(response, 202, operations.startAudiobook(audiobookJobMatch[1]!, await jsonBody(request)));
      const chapterMusicJobMatch = /^\/api\/stories\/([a-z0-9-]+)\/jobs\/chapter-music-export$/.exec(url.pathname);
      if (chapterMusicJobMatch && request.method === "POST") return send(response, 202, operations.startChapterMusicExport(chapterMusicJobMatch[1]!, await jsonBody(request)));
      const subtitleJobMatch = /^\/api\/stories\/([a-z0-9-]+)\/jobs\/subtitles$/.exec(url.pathname);
      if (subtitleJobMatch && request.method === "POST") return send(response, 202, operations.startSubtitles(subtitleJobMatch[1]!, await jsonBody(request)));
      const alignmentJobMatch = /^\/api\/stories\/([a-z0-9-]+)\/jobs\/alignment$/.exec(url.pathname);
      if (alignmentJobMatch && request.method === "POST") return send(response, 202, operations.startAlignment(alignmentJobMatch[1]!, await jsonBody(request)));
      const videoJobMatch = /^\/api\/stories\/([a-z0-9-]+)\/jobs\/video$/.exec(url.pathname);
      if (videoJobMatch && request.method === "POST") return send(response, 202, operations.startVideo(videoJobMatch[1]!, await jsonBody(request)));
      const videoExportJobMatch = /^\/api\/stories\/([a-z0-9-]+)\/jobs\/video-export$/.exec(url.pathname);
      if (videoExportJobMatch && request.method === "POST") return send(response, 202, operations.startVideoExport(videoExportJobMatch[1]!, await jsonBody(request)));
      const scenesJobMatch = /^\/api\/stories\/([a-z0-9-]+)\/jobs\/scenes$/.exec(url.pathname);
      if (scenesJobMatch && request.method === "POST") return send(response, 202, operations.startScenes(scenesJobMatch[1]!, await jsonBody(request)));
      const artworkJobMatch = /^\/api\/stories\/([a-z0-9-]+)\/jobs\/artwork$/.exec(url.pathname);
      if (artworkJobMatch && request.method === "POST") return send(response, 202, operations.startArtwork(artworkJobMatch[1]!, await jsonBody(request)));
      const profileAutoApprovalMatch = /^\/api\/stories\/([a-z0-9-]+)\/jobs\/visual-profile-auto-approval$/.exec(url.pathname);
      if (profileAutoApprovalMatch && request.method === "POST") return send(response, 202, await operations.startVisualProfileAutoApproval(profileAutoApprovalMatch[1]!, await jsonBody(request)));
      const sceneReferenceTasksMatch = /^\/api\/stories\/([a-z0-9-]+)\/artwork\/reference-tasks$/.exec(url.pathname);
      if (sceneReferenceTasksMatch && request.method === "POST") return send(response, 200, await operations.inspectSceneReferenceTasks(sceneReferenceTasksMatch[1]!, await jsonBody(request)));
      const artworkPreflightMatch = /^\/api\/stories\/([a-z0-9-]+)\/artwork\/visual-preflight$/.exec(url.pathname);
      if (artworkPreflightMatch && request.method === "POST") return send(response, 200, await operations.inspectArtworkVisualPreflight(artworkPreflightMatch[1]!, await jsonBody(request)));
      const visualProfilePolicyMatch = /^\/api\/stories\/([a-z0-9-]+)\/visual-profiles\/(ent_[a-f0-9]{24})\/policy$/.exec(url.pathname);
      if (visualProfilePolicyMatch && request.method === "GET") return send(response, 200, await operations.getEntityVisualProfilePolicy(visualProfilePolicyMatch[1]!, visualProfilePolicyMatch[2]!));
      if (visualProfilePolicyMatch && request.method === "PUT") return send(response, 200, await operations.updateEntityVisualProfilePolicy(visualProfilePolicyMatch[1]!, visualProfilePolicyMatch[2]!, await jsonBody(request)));
      const productionJobMatch = /^\/api\/stories\/([a-z0-9-]+)\/jobs\/production$/.exec(url.pathname);
      if (productionJobMatch && request.method === "POST") return send(response, 202, await operations.submitProduction(productionJobMatch[1]!, await jsonBody(request)));
      const voicePreviewJobMatch = /^\/api\/stories\/([a-z0-9-]+)\/jobs\/voice-preview$/.exec(url.pathname);
      if (voicePreviewJobMatch && request.method === "POST") return send(response, 202, operations.startVoicePreview(voicePreviewJobMatch[1]!, await jsonBody(request)));
      const voicePreviewMatch = /^\/api\/stories\/([a-z0-9-]+)\/voice-previews\/([a-f0-9-]{36})\.mp3$/.exec(url.pathname);
      if (voicePreviewMatch && request.method === "GET") {
        const paths = voicePreviewPaths(operations.root, voicePreviewMatch[1]!, voicePreviewMatch[2]!);
        if (!(await readJsonIfExists(paths.manifest))) return send(response, 404, { error: "Voice preview was not found" });
        const downloadName = url.searchParams.get("download") === "1" ? `${sanitizeFilenamePart(voicePreviewMatch[1]!)}-voice-preview-${voicePreviewMatch[2]!.slice(0, 8)}.mp3` : undefined;
        return sendFile(request, response, paths.audio, "audio/mpeg", { downloadName });
      }
      const previewResult = /^\/api\/stories\/([a-z0-9-]+)\/previews\/([A-Za-z0-9T_-]+)$/.exec(url.pathname);
      if (previewResult && request.method === "GET") return send(response, 200, await operations.getPreview(previewResult[1]!, previewResult[2]!));
      const previewAudio = /^\/api\/stories\/([a-z0-9-]+)\/previews\/([A-Za-z0-9T_-]+)\/audio-([ab])$/.exec(url.pathname);
      if (previewAudio && request.method === "GET") { const paths = previewPaths(operations.root, previewAudio[1]!, previewAudio[2]!); return sendFile(request, response, previewAudio[3] === "a" ? paths.audioA : paths.audioB, "audio/mpeg"); }
      const profileMatch = /^\/api\/stories\/([a-z0-9-]+)\/profile$/.exec(url.pathname);
      if (profileMatch && request.method === "POST") { const input = z.object({ previewId: z.string(), choice: z.enum(["a", "b"]) }).parse(await jsonBody(request)); return send(response, 200, { story: await operations.selectPreview(profileMatch[1]!, input.previewId, input.choice) }); }
      const refreshMatch = /^\/api\/stories\/([a-z0-9-]+)\/source\/refresh$/.exec(url.pathname);
      if (refreshMatch && request.method === "POST") { const input = z.object({ importNew: z.boolean().default(false) }).parse(await jsonBody(request)); return send(response, 200, await operations.refreshRemote(refreshMatch[1]!, input.importNew)); }
      return send(response, 404, { error: "API route not found" });
    } catch (error) {
      const status = statusFor(error);
      const displayError = error instanceof z.ZodError ? new Error(z.prettifyError(error), { cause: error }) : error;
      const diagnostic = createErrorDiagnostic(displayError);
      if (status >= 500) logger.error({ event: "web.api.failed", diagnosticId: diagnostic.id, category: diagnostic.category, method: request.method, path: url.pathname, status, error: error instanceof Error ? error.message : String(error) });
      const coded = error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string" ? error as { code: string; possibleTargets?: unknown } : undefined;
      return send(response, status, { error: error instanceof Error ? error.message : diagnostic.summary, diagnostic: publicJob(diagnostic, operations.root), validation: validationIssues(error), ...(error instanceof QaFindingLifecycleConflictError ? { code: error.code } : coded ? { code: coded.code, ...(coded.possibleTargets ? { possibleTargets: coded.possibleTargets } : {}) } : {}) });
    }
  };
}

export function validateLocalRequest(request: Pick<IncomingMessage, "method" | "headers">) {
  const rawHost = request.headers.host; const host = Array.isArray(rawHost) ? rawHost[0] : rawHost;
  if (host) {
    let hostname: string; try { hostname = new URL(`http://${host}`).hostname.toLowerCase(); } catch { throw new HttpError("Invalid Host header", 403); }
    if (!["localhost", "127.0.0.1", "[::1]"].includes(hostname)) throw new HttpError("Story Studio only accepts localhost requests", 403);
  }
  const fetchSite = request.headers["sec-fetch-site"]; if (fetchSite === "cross-site") throw new HttpError("Cross-site requests are not allowed", 403);
  const rawOrigin = request.headers.origin; const origin = Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin;
  if (origin) {
    let originHost: string; try { originHost = new URL(origin).host.toLowerCase(); } catch { throw new HttpError("Invalid Origin header", 403); }
    if (!host || originHost !== host.toLowerCase()) throw new HttpError("Cross-origin requests are not allowed", 403);
  }
  if (["POST", "PUT", "PATCH", "DELETE"].includes(request.method ?? "")) {
    const rawType = request.headers["content-type"]; const type = (Array.isArray(rawType) ? rawType[0] : rawType)?.split(";", 1)[0]?.trim().toLowerCase();
    if (type !== "application/json" && type !== "application/octet-stream") throw new HttpError("Mutation requests require application/json or application/octet-stream", 415);
  }
}

function send(response: ServerResponse, status: number, value: unknown): true { const output = JSON.stringify(value); response.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(output), "cache-control": "no-store", "x-content-type-options": "nosniff" }); response.end(output); return true; }
async function sendFile(request: IncomingMessage, response: ServerResponse, path: string, contentType: string, options?: { downloadName?: string }): Promise<true> {
  let info; try { info = await stat(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return send(response, 404, { error: "File not found" }); throw error; }
  const range = parseRange(request.headers.range, info.size); const status = range ? 206 : 200; const start = range?.start ?? 0; const end = range?.end ?? info.size - 1;
  const headers: Record<string, string | number> = {
    "content-type": contentType, "content-length": Math.max(0, end - start + 1), "cache-control": "no-store", "accept-ranges": "bytes",
    "x-content-type-options": "nosniff", ...(range ? { "content-range": `bytes ${start}-${end}/${info.size}` } : {}),
  };
  if (options?.downloadName) headers["content-disposition"] = `attachment; filename="${options.downloadName}"`;
  response.writeHead(status, headers);
  const stream = createReadStream(path, { start, end }); stream.on("error", (error) => response.destroy(error)); stream.pipe(response); return true;
}
async function body(request: IncomingMessage, limit = MAX_BODY_BYTES): Promise<Buffer> { const parts: Buffer[] = []; let size = 0; for await (const chunk of request) { const part = Buffer.from(chunk); size += part.length; if (size > limit) throw new HttpError(`Request body exceeds ${Math.floor(limit / 1_000_000)} MB`, 413); parts.push(part); } return Buffer.concat(parts); }
async function jsonBody(request: IncomingMessage, limit = MAX_JSON_BYTES): Promise<unknown> { const raw = await body(request, limit); if (!raw.length) return {}; try { return JSON.parse(raw.toString("utf8")); } catch { throw new HttpError("Request body must be valid JSON", 400); } }
export function integerParam(value: string | null, fallback: number) { if (value === null) return fallback; const number = Number(value); if (!Number.isInteger(number) || number < 1) throw new HttpError("Pagination values must be positive integers", 400); return number; }
export function chapterParam(value: string) { const chapter = Number(value); if (!Number.isSafeInteger(chapter) || chapter < 1) throw new HttpError("Chapter must be a positive integer", 400); return chapter; }
function optionalInteger(value: string | null) { if (value === null) return undefined; return integerParam(value, 1); }
export function entityTypeFilter(value: string | null) { return value === null ? undefined : z.enum(["all", "character", "location", "organization", "ability", "item", "concept", "other"]).parse(value); }
export function entitySortFilter(value: string | null) { return value === null ? undefined : z.enum(["last", "first", "name"]).parse(value); }
export function entityReadinessFilter(value: string | null) { return value === null ? undefined : entityReadinessFilterSchema.parse(value); }
export function bibleReviewKindFilter(value: string | null) { return value === null ? undefined : bibleReviewKindSchema.parse(value); }
export function bibleReviewStatusFilter(value: string | null) { return value === null ? undefined : bibleReviewStatusSchema.parse(value); }
export function continuityStatusFilter(value: string | null) { return value === null ? undefined : z.enum(["all", "open", "accepted_new", "kept_existing", "intentional", "corrected", "merged", "dismissed"]).parse(value); }
function csvCell(value:unknown){const text=value===undefined||value===null?"":String(value);return /[",\n]/.test(text)?`"${text.replaceAll('"','""')}"`:text;}
function costFilters(url: URL) { return { chapterFrom: optionalInteger(url.searchParams.get("chapterFrom")), chapterTo: optionalInteger(url.searchParams.get("chapterTo")), productionRunId: optionalString(url.searchParams.get("run")), queueJobId: optionalString(url.searchParams.get("job")), stage: optionalString(url.searchParams.get("stage")), provider: optionalString(url.searchParams.get("provider")), model: optionalString(url.searchParams.get("model")), effort: optionalString(url.searchParams.get("effort")), fromDate: optionalString(url.searchParams.get("fromDate")), toDate: optionalString(url.searchParams.get("toDate")) }; }
function optionalString(value: string | null) { return value?.trim() || undefined; }
function boundedPageSize(value:string|null){const size=integerParam(value,50);if(size>200)throw new HttpError("Page size cannot exceed 200",400);return size;}
function requireQueue(operations:StudioOperations){if(!operations.queue)throw new HttpError("Durable production queue is not configured. Set DATABASE_URL, run `npm run db:migrate`, and restart the studio.",503);return operations.queue;}

function parseRange(header: string | undefined, size: number): { start: number; end: number } | undefined {
  if (!header) return undefined; const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (!match[1] && !match[2])) throw new HttpError("Invalid byte range", 416);
  const suffix = !match[1] ? Number(match[2]) : undefined; const start = suffix !== undefined ? Math.max(0, size - suffix) : Number(match[1]);
  const end = match[2] && match[1] ? Number(match[2]) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= size || end < start) throw new HttpError("Requested byte range is not satisfiable", 416);
  return { start, end: Math.min(end, size - 1) };
}

export function statusFor(error: unknown): number {
  if (error && typeof error === "object" && "code" in error && ["QA_CONTEXT_INVALID", "QA_CONTINUITY_INVALID", "QA_EXCEPTION_TOO_BROAD", "QA_REPAIR_TARGET_AMBIGUOUS", "QA_ARTIFACT_UNAVAILABLE"].includes(String((error as { code: unknown }).code))) return 422;
  if (error instanceof HttpError) return error.status;
  if (error instanceof SourceOperationError) return error.status;
  if (error instanceof z.ZodError) return 400;
  if (error instanceof JobConflictError || error instanceof StoryLockConflictError || /locked by PID|already has active job/.test(String(error))) return 409;
  if (error instanceof QaFindingLifecycleConflictError) return 409;
  if (error && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === "QA_FINDING_STALE_SELECTION") return 409;
  if (error instanceof SummarySceneProposalConflictError) return 409;
  if (error instanceof QueueConflictError) return 409;
  if (error instanceof QueueNotFoundError) return 404;
  if (error instanceof SummaryArtifactNotFoundError) return 404;
  if (error instanceof SceneError) return 400;
  if (/already exists/.test(String(error))) return 409;
  if (/Confirmation|Unsafe backup|invalid ZIP|Backup must|Cover must|Select between|Select a |Chapter folder|Only HTTPS|exceeds the .* limit|Duplicate chapter|Entity merge|Merge must|requires a manual Story Bible correction|does not contain a canonical status|Story context maxCharacters/.test(String(error))) return 400;
  if (/not found|does not exist/.test(String(error)) || errorCodeInChain(error, "ENOENT")) return 404;
  if (error instanceof ConfigurationError || error instanceof BatchValidationError) return 422;
  if (error instanceof WebHttpError) return isTimeout(error) ? 504 : 502;
  if (error instanceof ProviderError) return isTimeout(error) ? 504 : 502;
  if (error instanceof StorageError) return 500;
  return 500;
}

function errorCodeInChain(error: unknown, code: string) { let current: unknown = error; const seen = new Set<unknown>(); while (current && typeof current === "object" && !seen.has(current)) { seen.add(current); if ((current as { code?: unknown }).code === code) return true; current = (current as { cause?: unknown }).cause; } return false; }

/** A deliberately small, value-free validation contract for every editable API route. */
export function validationIssues(error: unknown): Array<{ path: string; message: string; code: string }> | undefined {
  const validation = findZodError(error);
  if (!validation) return undefined;
  return validation.issues.slice(0, 25).map((issue) => ({
    path: issue.path.map(String).join(".") || "form",
    message: issue.message.replace(/[\r\n]+/g, " ").slice(0, 300),
    code: issue.code,
  }));
}

function findZodError(error: unknown): z.ZodError | undefined {
  let current = error;
  for (let depth = 0; current && depth < 8; depth++) {
    if (current instanceof z.ZodError) return current;
    current = typeof current === "object" ? (current as { cause?: unknown }).cause : undefined;
  }
  return undefined;
}
function isTimeout(error: unknown) { for (let value: unknown = error, depth = 0; value && depth < 8; depth++, value = typeof value === "object" ? (value as { cause?: unknown }).cause : undefined) if (value instanceof Error && /timeout|timed out/i.test(`${value.name} ${value.message}`)) return true; return false; }

async function receiveUpload(request: IncomingMessage, root: string, limit: number) {
  const directory = join(root, ".ai-story-studio", "restore-uploads"); const path = join(directory, `${randomUUID()}.zip`); await mkdir(directory, { recursive: true }); const file = await open(path, "wx"); let size = 0; let complete = false;
  try { for await (const chunk of request) { const data = Buffer.from(chunk); size += data.length; if (size > limit) throw new HttpError("Backup upload exceeds the 4 GB limit", 413); await file.write(data); } if (!size) throw new HttpError("Backup upload is empty", 400); complete = true; return path; }
  finally { await file.close(); if (!complete) await rm(path, { force: true }); }
}

export function publicJob<T>(job: T, root: string): T { return redactLocalPaths(job, root) as T; }
function redactLocalPaths(value: unknown, root: string): unknown {
  if (typeof value === "string") { if (value.startsWith("/api/")) return value; if (isAbsolute(value)) return undefined; return value.includes(root) ? value.replaceAll(root, "[project]") : value; }
  if (Array.isArray(value)) return value.map((item) => redactLocalPaths(item, root)).filter((item) => item !== undefined);
  if (value && typeof value === "object") { const result: Record<string, unknown> = {}; for (const [key, item] of Object.entries(value)) { const safe = redactLocalPaths(item, root); if (safe !== undefined) result[key] = safe; } return result; }
  return value;
}
