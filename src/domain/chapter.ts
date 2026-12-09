import { z } from "zod";
import { qaCategorySchema, qaStatusSchema } from "./qa.js";

export const SOURCE_NAME_HOLD_REASON = "A source name used here is held for identity review. Regenerate narration before reusing its audio.";

export const stageNameSchema = z.enum(["ingestion", "translation", "narration", "qa", "storyBible", "continuity", "tts", "audioMastering", "alignment", "subtitles", "scenePlanning", "artwork", "video"]);
export type StageName = z.infer<typeof stageNameSchema>;

const usageSchema = z.object({
  inputTokens: z.number().optional(),
  outputTokens: z.number().optional(),
  cachedTokens: z.number().optional(),
  requestId: z.string().optional(),
  requests: z.number().optional(),
  chunks: z.number().int().nonnegative().optional(),
  reusedChunks: z.number().int().nonnegative().optional(),
  characters: z.number().optional(),
  bytes: z.number().optional(),
  censoredSegments: z.number().int().nonnegative().optional(),
  censorDurationSeconds: z.number().nonnegative().optional(),
  /** Post-generation TTS verification summary (additive; full detail lives in tts-quality.json). */
  quality: z.object({
    status: z.enum(["verified", "needs_review", "unverified", "partial"]),
    segments: z.number().int().nonnegative(),
    needsReview: z.number().int().nonnegative(),
    retried: z.number().int().nonnegative(),
    manuallyAccepted: z.number().int().nonnegative().default(0),
  }).optional(),
}).optional();

export const stageStateSchema = z.object({
  status: z.enum(["pending", "running", "complete", "failed"]),
  fingerprint: z.string().optional(),
  outputFingerprint: z.string().optional(),
  provider: z.string().optional(),
  model: z.string().optional(),
  promptVersion: z.string().optional(),
  startedAt: z.string().optional(),
  completedAt: z.string().optional(),
  durationMs: z.number().optional(),
  usage: usageSchema,
  error: z.object({ message: z.string(), cause: z.string().optional() }).optional(),
  staleReason: z.string().max(500).optional(),
  manualReviewRequired: z.boolean().optional(),
  terminologyCheck: z.object({
    translationFingerprint: z.string(),
    unresolved: z.array(z.object({ sourceTerm: z.string(), expected: z.string() })),
  }).optional(),
  execution: z.object({
    source: z.literal("subscription-agent"),
    agent: z.enum(["codex", "antigravity"]),
    runId: z.string().uuid(),
    modelReported: z.boolean(),
    apiRequests: z.literal(0),
  }).optional(),
  lastAgentAttempt: z.object({
    runId: z.string().uuid(), agent: z.enum(["codex", "antigravity"]), model: z.string(),
    status: z.enum(["failed", "refused"]), message: z.string(), at: z.string(),
  }).optional(),
  /** A deliberate, auditable acceptance of an existing artifact. */
  manualAcceptance: z.object({
    acceptedAt: z.string(),
    acceptedReason: z.string().max(500).optional(),
    previousFingerprint: z.string().optional(),
    acceptedFingerprint: z.string(),
  }).optional(),
});

const rawChapterSchema = z.object({
  chapter: z.number().int().positive(),
  source: z.object({
    type: z.enum(["text", "epub", "docx", "web", "fanqie", "manual", "original"]),
    sourceId: z.string(),
    originalTitle: z.string().optional(),
    fingerprint: z.string(),
    metadata: z.record(z.string(), z.unknown()).default({}),
  }).optional(),
  originalTitle: z.string().optional(),
  translatedTitle: z.string().optional(),
  sourceLanguage: z.string(),
  outputLanguage: z.string(),
  counts: z.object({ originalCharacters: z.number(), englishWords: z.number(), narrationWords: z.number() }),
  createdAt: z.string(),
  updatedAt: z.string(),
  stages: z.record(stageNameSchema, stageStateSchema),
  quality: z.object({ status: qaStatusSchema, score: z.number().min(0).max(1), issueCategories: z.array(qaCategorySchema) }).optional(),
  audio: z.object({ durationSeconds: z.number().positive(), codec: z.string(), container: z.string(), sampleRate: z.number().positive().optional(), bitrate: z.number().positive().optional() }).optional(),
  alignment: z.object({ mode: z.enum(["aligned", "estimated"]), engine: z.string(), matchedWordPercentage: z.number().min(0).max(100), averageConfidence: z.number().min(0).max(1).optional(), unmatchedWordCount: z.number().int().nonnegative(), audioDurationSeconds: z.number().positive(), warning: z.string().optional() }).optional(),
  subtitle: z.object({ cueCount: z.number().int().positive(), durationSeconds: z.number().positive(), timingMode: z.enum(["aligned", "estimated"]).default("estimated"), engine: z.string().optional(), manual: z.boolean().default(false), warning: z.string().optional() }).optional(),
  video: z.object({ castArtworkFingerprint: z.string().optional(), durationSeconds: z.number().positive(), codec: z.string(), width: z.number().int().positive(), height: z.number().int().positive() }).optional(),
  scenes: z.object({ total: z.number().int().positive(), generated: z.number().int().nonnegative(), approved: z.number().int().nonnegative() }).optional(),
});

export const chapterSchema = z.preprocess((value) => {
  if (!value || typeof value !== "object") return value;
  const chapter = value as Record<string, unknown>;
  const stages = chapter.stages;
  if (!stages || typeof stages !== "object") return value;
  const normalized = { ...(stages as Record<string, unknown>) };
  if (!("qa" in normalized)) normalized.qa = { status: "pending" };
  if (!("audioMastering" in normalized)) normalized.audioMastering = { status: "pending" };
  if (!("continuity" in normalized)) normalized.continuity = { status: "pending" };
  if (!("alignment" in normalized)) normalized.alignment = { status: "pending" };
  if (!("subtitles" in normalized)) normalized.subtitles = { status: "pending" };
  if (!("scenePlanning" in normalized)) normalized.scenePlanning = { status: "pending" };
  if (!("artwork" in normalized)) normalized.artwork = { status: "pending" };
  if (!("video" in normalized)) normalized.video = { status: "pending" };
  return { ...chapter, stages: normalized };
}, rawChapterSchema);

export type Chapter = z.infer<typeof chapterSchema>;
export type StageState = z.infer<typeof stageStateSchema>;
