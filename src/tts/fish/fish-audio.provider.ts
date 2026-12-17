import { assembleFixedVocalizations, planFixedVocalizations } from "./fixed-vocalizations.js";
import { renderFishPronunciationDictionary } from "./pronunciation-dictionary.js";
import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { ConfigurationError, ProviderError } from "../../pipeline/errors.js";
import { TTSProvider } from "../provider.js";
import { TTSRequest, safeProgress } from "../types.js";
import { splitForTTS } from "../split-text.js";
import { normalizeFishSpeechText, attachInlineLaughter } from "./speech-normalizer.js";
import { castQuotedDialogue, directQuotedDialogue, prepareFishDirectedChunks, prepareFishMultiSpeakerChunks, stripUnmatchedDialogueQuotes } from "./dialogue-casting.js";
import { isFishS2Model } from "./control-cues.js";
import { normalizeNumberLabels, normalizeNumericRanges, normalizeSpokenIntegers, normalizeUnknownFieldValues } from "../speech-normalization.js";
import { adaptPronunciationText } from "../pronunciation.js";
import type { VocalizationCapabilities, VocalizationRenderStrategy } from "../vocalizations.js";
import { logger } from "../../utils/logger.js";
import { atomicWrite, atomicWriteJson } from "../../storage/atomic-write.js";
import { readJsonIfExists, readTextIfExists } from "../../storage/story-files.js";
import { fingerprint } from "../../utils/hash.js";
import { findRetryAfterMs, isTransientError } from "../../batch/retry.js";
import { safeProviderDetail, sanitizeFishProviderDetail } from "../../errors/diagnostic.js";

export const fishChunkCheckpointSchema = z.object({
  version: z.literal(1),
  chunk: z.number().int().positive(),
  totalChunks: z.number().int().positive(),
  text: z.string().optional(),
  textFingerprint: z.string().optional(),
  fingerprint: z.string().min(1),
  createdAt: z.string(),
  requestId: z.string().optional(),
  characters: z.number().int().nonnegative(),
  utf8Bytes: z.number().int().nonnegative(),
});
export type FishChunkCheckpointMeta = z.infer<typeof fishChunkCheckpointSchema>;

export class FishAudioProvider implements TTSProvider {
  readonly name = "fish" as const;
  readonly pronunciationCapabilities = { phoneticText: true } as const;
  // Fish docs (docs.fish.audio TTS): S2 models support natural-language expression
  // control. Tags are limited to the verified FISH_S2_CONTROL_CUES allowlist subset
  // that maps to vocalization types; disambiguateFishS2Brackets strips anything else.
  readonly vocalizationCapabilities: VocalizationCapabilities = { expressiveTags: true, supportedTypes: ["laugh", "chuckle", "throat_clear", "sigh", "gasp", "scream"], separateSegments: false };
  // Included in the TTS fingerprint so audio made before normalization or
  // deterministic dialogue casting changes is never silently reused.
  readonly inputNormalizationVersion: string;
  constructor(
    private readonly apiKey?: string,
    private readonly fetcher: typeof fetch = fetch,
    private readonly timeoutMs = 120_000,
    private readonly defaultReferenceId?: string,
    private readonly speechOptions: {
      vocalizationRoot?: string;
      tskRendering?: "preserve" | "direction";
      retryDelayMs?: number;
      sleep?: (ms: number) => Promise<void>;
    } = {},
  ) {
    this.inputNormalizationVersion = speechOptions.tskRendering === "direction"
      ? "fish-speech-normalization-v59-large-integers-tsk-direction"
      : "fish-speech-normalization-v59-large-integers";
  }

  resolveReferenceId(referenceId?: string): string | undefined {
    return normalizeFishReferenceId(referenceId) ?? normalizeFishReferenceId(this.defaultReferenceId);
  }

  /** Capability fallback: S2 models render the verified cue subset natively; s1 and
   * unknown models fall back to canonical short spoken forms. No guessed tags. */
  vocalizationStrategy(model?: string): VocalizationRenderStrategy {
    if (!isFishS2Model(model)) return { kind: "safe_normalize" };
    return { kind: "native_tags", tags: { laugh: "[laughing]", chuckle: "[chuckle]", throat_clear: "[clears throat]", sigh: "[sigh]", gasp: "[gasp]", scream: "[shouting] Ah!" } };
  }

  async validateConfiguration(): Promise<void> { if (!this.apiKey) throw new ConfigurationError("Missing required fish credential (FISH_AUDIO_API_KEY). Add it to .env."); }
  prepareSegments(request: TTSRequest): string[] {
    const referenceId = this.resolveReferenceId(request.referenceId);
    const secondaryReferenceId = normalizeFishReferenceId(request.secondaryReferenceId);
    const multiSpeaker = request.voiceMode === "narrator-dialogue" && Boolean(referenceId) && Boolean(secondaryReferenceId) && isFishS2Model(request.model);
    const directedSingleVoice = request.voiceMode === "same-voice-dialogue" && request.deliveryIntensity !== "none" && isFishS2Model(request.model);
    return request.exactChunk
      ? [request.text]
      : (() => {
          const speechText = normalizeFishSpeechText(adaptPronunciationText(request.text, request.pronunciation ?? [], this.pronunciationCapabilities), request.model, this.speechOptions);
          if (!speechText) throw new ProviderError("Fish Audio narration is empty after speech normalization");
          const meaningfulText = attachInlineLaughter(stripEmptyDialogueLines(speechText), isFishS2Model(request.model) && !multiSpeaker);
          if (!meaningfulText) throw new ProviderError("Fish Audio narration is empty after removing empty dialogue");
          const castText = multiSpeaker ? castQuotedDialogue(meaningfulText) : directedSingleVoice ? directQuotedDialogue(meaningfulText) : meaningfulText;
          const prepared = multiSpeaker
            ? prepareFishMultiSpeakerChunks(castText, request.maxCharsPerRequest)
            : directedSingleVoice
              ? prepareFishDirectedChunks(castText, request.maxCharsPerRequest)
              : splitForTTS(castText, request.maxCharsPerRequest);
          if (prepared.some((chunk) => chunk.length > request.maxCharsPerRequest)) throw new ProviderError("Fish Audio chunk exceeds the configured character limit after speaker formatting");
          return prepared;
        })();
  }

  async synthesize(request: TTSRequest): Promise<import("../types.js").TTSResult> {
    return this.synthesizeChunks(request);
  }

  private async synthesizeChunks(request: TTSRequest, preparedWire = false): Promise<import("../types.js").TTSResult> {
    await this.validateConfiguration();
    const referenceId = this.resolveReferenceId(request.referenceId);
    const secondaryReferenceId = normalizeFishReferenceId(request.secondaryReferenceId);
    const multiSpeaker = request.voiceMode === "narrator-dialogue" && Boolean(referenceId) && Boolean(secondaryReferenceId) && isFishS2Model(request.model);
    const directedSingleVoice = request.voiceMode === "same-voice-dialogue" && request.deliveryIntensity !== "none" && isFishS2Model(request.model);
    const segments: Uint8Array[] = [];
    const requestIds: string[] = [];
    const reusedRequestIds: string[] = [];
    let reusedChunks = 0;
    const chunks = this.prepareSegments(request);
    if (request.singleProviderRequest && chunks.length !== 1) throw new ProviderError("A single-request repair requires one speech chunk");

    let newBilledRequests = 0;
    let newBilledCharacters = 0;
    let newBilledBytes = 0;
    let newAudioBytes = 0;
    if (request.checkpointDir) {
      await mkdir(request.checkpointDir, { recursive: true });
    }

    const sleep = this.speechOptions.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));

    for (const [index, text] of chunks.entries()) {
      // Saved exact chunks can contain empty dialogue left after profanity was
      // replaced by a tone. Clean only the wire input so their stored boundaries
      // remain usable for segment regeneration and censor reassembly.
      // Fresh text was handled before casting. On retries, handle saved chunks
      // here without re-splitting them or treating newly injected cues as input.
      const meaningfulText = preparedWire ? text : attachInlineLaughter(normalizeNumericRanges(normalizeNumberLabels(normalizeUnknownFieldValues(stripEmptyDialogueLines(text)))), request.exactChunk === true && isFishS2Model(request.model) && !multiSpeaker);
      if (!meaningfulText) throw new ProviderError("Fish Audio segment contains only empty dialogue");
      // Blank lines between prose can provoke an invented vocal reaction in
      // Fish. Change only the transport text, after segmentation, so saved
      // segment indices and censor reassembly remain stable. Quoted dialogue
      // and explicit cue/speaker boundaries are left intact.
      const flowingProse = meaningfulText.replace(/(?<=[\p{L}\p{N}.!?…。！？,;:])[ \t]*\r?\n(?:[ \t]*\r?\n)+[ \t]*(?=\p{L})/gu, " ");
      const dictionaryText = renderFishPronunciationDictionary(normalizeSpokenIntegers(flowingProse), request.pronunciationDictionary, request.model, request.pronunciationProtectedTerms, request.pronunciationIdentityConflicts, request.separateMandarinSyllables);
      const directedText = preparedWire ? text : renderFishPronunciationDictionary(dictionaryText, request.pronunciationPinyinRules, request.model);
      const wireText = stripUnmatchedDialogueQuotes(directedText);
      if (!wireText.replace(/<\|speaker:[01]\|>/g, "").trim()) throw new ProviderError("Fish Audio segment contains no text after quote cleanup");
      const fixedParts = !request.singleProviderRequest && !preparedWire && this.speechOptions.vocalizationRoot
        ? await planFixedVocalizations(this.speechOptions.vocalizationRoot, wireText, multiSpeaker ? [referenceId, secondaryReferenceId] : [referenceId])
        : undefined;
      const currentChunk = index + 1;
      const totalChunks = chunks.length;
      const chunkStem = String(currentChunk).padStart(4, "0");
      const metaPath = request.checkpointDir ? join(request.checkpointDir, `${chunkStem}.json`) : undefined;
      const audioPath = request.checkpointDir ? join(request.checkpointDir, `${chunkStem}.mp3`) : undefined;
      const chunkFp = fingerprint({
        text: wireText,
        ...(fixedParts && { fixedParts: fixedParts.map(part => "clip" in part ? fingerprint(part.clip.toString("base64")) : part.text) }),
        model: request.model,
        referenceId,
        secondaryReferenceId,
        voiceMode: request.voiceMode,
        deliveryIntensity: request.deliveryIntensity,
        providerQualityGuard: request.providerQualityGuard,
        speed: request.speed,
        format: request.format,
        sampleRate: request.sampleRate,
        bitrate: request.bitrate,
        normalize: request.normalize,
        inputNormalizationVersion: this.inputNormalizationVersion,
      });

      if (metaPath && audioPath) {
        let existingMeta: FishChunkCheckpointMeta | undefined;
        let isCorrupt = false;
        try {
          const rawText = await readTextIfExists(metaPath);
          if (rawText) {
            const parsedJson = JSON.parse(rawText);
            const validated = fishChunkCheckpointSchema.safeParse(parsedJson);
            if (
              !validated.success ||
              validated.data.chunk !== currentChunk ||
              validated.data.totalChunks !== totalChunks
            ) {
              isCorrupt = true;
            } else {
              existingMeta = validated.data;
            }
          }
        } catch {
          isCorrupt = true;
        }

        if (isCorrupt) {
          logger.warn({
            event: "tts.fish.checkpoint_corrupt",
            chunk: currentChunk,
            totalChunks,
            metaPath,
          });
          await rm(metaPath, { force: true }).catch(() => {});
          await rm(audioPath, { force: true }).catch(() => {});
        } else if (existingMeta && existingMeta.fingerprint === chunkFp) {
          try {
            const existingAudio = await readFile(audioPath);
            if (existingAudio.byteLength > 0) {
              logger.info({ event: "tts.fish.chunk_reused", chunk: currentChunk, totalChunks });
              safeProgress(request.onChunkProgress, { currentChunk, totalChunks, status: "reused" });
              segments.push(existingAudio);
              reusedChunks++;
              if (existingMeta.requestId) reusedRequestIds.push(existingMeta.requestId);
              continue;
            }
          } catch {
            // Missing or unreadable audio, regenerate below
          }
        } else if (existingMeta) {
          logger.info({ event: "tts.fish.checkpoint_invalidated", chunk: currentChunk, totalChunks, reason: "fingerprint_mismatch" });
          await rm(metaPath, { force: true }).catch(() => {});
          await rm(audioPath, { force: true }).catch(() => {});
        }
      }

      safeProgress(request.onChunkProgress, { currentChunk, totalChunks, status: "started" });
      logger.debug({ event: "tts.fish.segment_input", segment: currentChunk, characters: text.length });

      if (fixedParts) {
        const parts: Uint8Array[] = [];
        for (const part of fixedParts) {
          if ("clip" in part) {
            parts.push(part.clip);
            continue;
          }
          const speech = await this.synthesizeChunks({
            ...request, text: part.text, exactChunk: true, checkpointDir: undefined, onChunkProgress: undefined,
          }, true);
          parts.push(speech.audio);
          newBilledRequests += speech.providerRequests ?? 0;
          newBilledCharacters += speech.generatedCharacters ?? 0;
          newBilledBytes += speech.generatedUtf8Bytes ?? 0;
          newAudioBytes += speech.audio.byteLength;
          requestIds.push(...(speech.requestIds ?? []));
        }
        const combined = await assembleFixedVocalizations(parts, request);
        if (metaPath && audioPath) {
          await atomicWrite(audioPath, combined);
          await atomicWriteJson(metaPath, {
            version: 1, chunk: currentChunk, totalChunks, textFingerprint: fingerprint(text),
            fingerprint: chunkFp, createdAt: new Date().toISOString(),
            characters: [...wireText].length, utf8Bytes: Buffer.byteLength(wireText),
          });
        }
        segments.push(combined);
        safeProgress(request.onChunkProgress, { currentChunk, totalChunks, status: "completed" });
        continue;
      }

      for (let attempt = 1; attempt <= (request.singleAttempt || request.singleProviderRequest ? 1 : 3); attempt++) {
        let response: Response | undefined;
        let fetchError: unknown;
        try {
          response = await this.fetcher("https://api.fish.audio/v1/tts", {
            method: "POST",
            signal: AbortSignal.timeout(this.timeoutMs),
            headers: { Authorization: `Bearer ${this.apiKey}`, "Content-Type": "application/json", model: request.model },
            body: JSON.stringify({
              text: wireText,
              reference_id: multiSpeaker ? [referenceId!, secondaryReferenceId!] : referenceId,
              format: request.format,
              sample_rate: request.sampleRate,
              mp3_bitrate: request.bitrate,
              normalize: request.normalize,
              prosody: { speed: request.speed, volume: 0, normalize_loudness: true },
              ...(request.providerQualityGuard === false ? {} : { features: ["quality-guard"] }),
              ...fishS2Defaults(request.model, request.deliveryIntensity),
            }),
          });
        } catch (error) {
          fetchError = error;
        }

        if (fetchError !== undefined) {
          const isTransient = isTransientError(fetchError);
          if (isTransient && !request.singleAttempt && !request.singleProviderRequest && attempt < 3) {
            const retryAfterMs = findRetryAfterMs(fetchError);
            const delay = this.speechOptions.retryDelayMs !== undefined
              ? this.speechOptions.retryDelayMs
              : retryAfterMs !== undefined
                ? Math.min(15 * 60_000, Math.max(0, retryAfterMs))
                : Math.min(10_000, 500 * (2 ** (attempt - 1)));
            logger.warn({
              event: "tts.fish.transient_retry",
              chunk: currentChunk,
              totalChunks,
              attempt,
              model: request.model,
              error: sanitizeFishProviderDetail(fetchError instanceof Error ? fetchError.message : String(fetchError), text, 300) ?? "Network error",
              retryAfterMs,
              delayMs: delay,
            });
            await sleep(delay);
            continue;
          }
          throw this.chunkFailure({
            message: "Network request failed",
            currentChunk,
            totalChunks,
            text,
            model: request.model,
            errorCategory: "transient",
            causeError: fetchError,
            newBilledRequests,
            newBilledCharacters,
            newBilledBytes,
            requestIds,
            newAudioBytes,
            onChunkProgress: request.onChunkProgress,
          });
        }

        const resp = response!;
        const requestId = resp.headers.get("x-request-id") ?? resp.headers.get("trace-id") ?? undefined;
        if (!resp.ok) {
          const rawDetail = (await resp.text()).slice(0, 1000);
          const status = resp.status;
          const isTransient = isTransientError({ status, headers: resp.headers, message: rawDetail });
          if (isTransient && !request.singleAttempt && !request.singleProviderRequest && attempt < 3) {
            const retryAfterMs = findRetryAfterMs({ headers: resp.headers, message: rawDetail });
            const delay = this.speechOptions.retryDelayMs !== undefined
              ? this.speechOptions.retryDelayMs
              : retryAfterMs !== undefined
                ? Math.min(15 * 60_000, Math.max(0, retryAfterMs))
                : Math.min(10_000, 1000 * (2 ** (attempt - 1)));
            logger.warn({
              event: "tts.fish.transient_retry",
              chunk: currentChunk,
              totalChunks,
              attempt,
              model: request.model,
              status,
              requestId,
              retryAfterMs,
              delayMs: delay,
            });
            await sleep(delay);
            continue;
          }
          const errorCategory = status === 429 ? "rate_limit" : status >= 500 ? "transient" : "provider";
          const userFacingSummary = status === 429 ? "HTTP 429 rate limit" : `HTTP ${status}`;
          const sanitizedDetail = sanitizeFishProviderDetail(rawDetail, text, 300);
          throw this.chunkFailure({
            message: userFacingSummary,
            currentChunk,
            totalChunks,
            text,
            model: request.model,
            status,
            headers: resp.headers,
            requestId,
            errorCategory,
            providerDetail: sanitizedDetail,
            causeError: new Error(userFacingSummary),
            newBilledRequests,
            newBilledCharacters,
            newBilledBytes,
            requestIds,
            newAudioBytes,
            onChunkProgress: request.onChunkProgress,
          });
        }

        const contentType = resp.headers.get("content-type")?.toLowerCase();
        if (contentType && !contentType.startsWith("audio/") && contentType !== "application/octet-stream") {
          throw this.chunkFailure({
            message: `Fish Audio returned unexpected content type: ${contentType}`,
            currentChunk,
            totalChunks,
            text,
            model: request.model,
            status: resp.status,
            headers: resp.headers,
            requestId,
            errorCategory: "provider",
            providerDetail: safeProviderDetail(`Fish Audio returned unexpected content type: ${contentType}`, 300),
            causeError: new Error(`Fish Audio returned unexpected content type: ${contentType}`),
            newBilledRequests,
            newBilledCharacters,
            newBilledBytes,
            requestIds,
            newAudioBytes,
            onChunkProgress: request.onChunkProgress,
          });
        }
        const audio = new Uint8Array(await resp.arrayBuffer());
        if (!audio.length) {
          throw this.chunkFailure({
            message: "Fish Audio returned an empty audio response",
            currentChunk,
            totalChunks,
            text,
            model: request.model,
            status: resp.status,
            headers: resp.headers,
            requestId,
            errorCategory: "provider",
            providerDetail: "Fish Audio returned an empty audio response",
            causeError: new Error("Fish Audio returned an empty audio response"),
            newBilledRequests,
            newBilledCharacters,
            newBilledBytes,
            requestIds,
            newAudioBytes,
            onChunkProgress: request.onChunkProgress,
          });
        }

        if (requestId) requestIds.push(requestId);
        if (metaPath && audioPath) {
          await atomicWrite(audioPath, audio);
          await atomicWriteJson(metaPath, {
            version: 1,
            chunk: currentChunk,
            totalChunks,
            textFingerprint: fingerprint(text),
            fingerprint: chunkFp,
            createdAt: new Date().toISOString(),
            requestId,
            characters: [...wireText].length,
            utf8Bytes: Buffer.byteLength(wireText),
          });
        }
        segments.push(audio);
        newBilledRequests++;
        newBilledCharacters += [...wireText].length;
        newBilledBytes += Buffer.byteLength(wireText);
        newAudioBytes += audio.byteLength;
        safeProgress(request.onChunkProgress, { currentChunk, totalChunks, status: "completed" });
        break;
      }
    }
    const length = segments.reduce((sum, segment) => sum + segment.length, 0);
    const audio = new Uint8Array(length); let offset = 0;
    for (const segment of segments) { audio.set(segment, offset); offset += segment.length; }
    return {
      audio,
      segments,
      requestIds: requestIds.length ? requestIds : undefined,
      reusedRequestIds: reusedRequestIds.length ? reusedRequestIds : undefined,
      providerRequests: newBilledRequests,
      reusedChunks: reusedChunks > 0 ? reusedChunks : undefined,
      generatedCharacters: newBilledCharacters,
      generatedUtf8Bytes: newBilledBytes,
      segmentTexts: chunks,
    };
  }

  private chunkFailure(options: {
    message: string;
    currentChunk: number;
    totalChunks: number;
    text: string;
    model: string;
    errorCategory: "transient" | "rate_limit" | "provider";
    causeError?: unknown;
    status?: number;
    headers?: Headers;
    requestId?: string;
    providerDetail?: string;
    newBilledRequests: number;
    newBilledCharacters: number;
    newBilledBytes: number;
    requestIds: string[];
    newAudioBytes: number;
    onChunkProgress?: TTSRequest["onChunkProgress"];
  }): ProviderError {
    safeProgress(options.onChunkProgress, {
      currentChunk: options.currentChunk,
      totalChunks: options.totalChunks,
      status: "failed",
      errorCategory: options.errorCategory,
    });
    logger.warn({
      event: "tts.fish.chunk_failure",
      chunk: options.currentChunk,
      totalChunks: options.totalChunks,
      model: options.model,
      status: options.status,
      requestId: options.requestId,
      errorCategory: options.errorCategory,
      error: options.providerDetail ?? options.message,
    });
    const cause = Object.assign(
      options.causeError instanceof Error
        ? options.causeError
        : new Error(options.message),
      {
        status: options.status,
        headers: options.headers,
        requestId: options.requestId,
        chunk: options.currentChunk,
        totalChunks: options.totalChunks,
        chars: [...options.text].length,
        model: options.model,
        errorCategory: options.errorCategory,
        providerDetail: options.providerDetail,
      },
    );
    const err = new ProviderError(
      `Fish ${options.model} failed for chunk ${options.currentChunk} of ${options.totalChunks} (${[...options.text].length} chars): ${options.message}`,
      { cause },
    );
    Object.assign(err, {
      partialUsage: {
        successfulRequests: {
          providerRequests: options.newBilledRequests,
          generatedCharacters: options.newBilledCharacters,
          generatedUtf8Bytes: options.newBilledBytes,
          requestIds: [...options.requestIds],
          outputBytes: options.newAudioBytes,
        },
        failedRequest: {
          inputCharacters: [...options.text].length,
          inputUtf8Bytes: Buffer.byteLength(options.text),
          requestId: options.requestId,
          errorCategory: options.errorCategory,
        },
      },
    });
    return err;
  }
}

export { normalizeFishSpeechText, stripFishMarkdownEmphasis } from "./speech-normalizer.js";

/** Accept either the API model ID or a public fish.audio model URL. */
export function normalizeFishReferenceId(value?: string): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  try {
    const url = new URL(trimmed);
    if (url.hostname === "fish.audio" || url.hostname.endsWith(".fish.audio")) {
      return /^\/app\/m\/([a-f0-9]{32})\/?$/i.exec(url.pathname)?.[1]?.toLowerCase() ?? trimmed;
    }
  } catch { /* A plain model ID is the normal API form. */ }
  return trimmed;
}

function stripEmptyDialogueLines(text: string): string {
  return text.split(/\r?\n/u).filter(line => !/^\s*(?:\[(?:soft|calm)\]\s*)*(?:“\s*”|"\s*"|‘\s*’|「\s*」|『\s*』|«\s*»)\s*$/iu.test(line)).join("\n").trim();
}

/** Documented S2/S2.1 production defaults. Other/unknown models retain the portable request shape. */
function fishS2Defaults(model: string, intensity: TTSRequest["deliveryIntensity"] = "restrained") {
  if (!new Set(["s2-pro", "s2.1-pro", "s2.1-pro-free"]).has(model.trim().toLowerCase())) return {};
  const sampling = intensity === "expressive" ? { temperature: 0.7, top_p: 0.7 }
    : intensity === "none" ? { temperature: 0.4, top_p: 0.5 }
    : { temperature: 0.5, top_p: 0.55 };
  return { ...sampling, chunk_length: 300, latency: "normal", max_new_tokens: 1024,
    repetition_penalty: 1.2, min_chunk_length: 50, condition_on_previous_chunks: true, early_stop_threshold: 1 };
}
