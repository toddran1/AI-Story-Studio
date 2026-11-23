import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { fingerprint } from "../utils/hash.js";
import { ImageGenerationRequest, ImageGenerationResult, ImageProvider } from "../artwork/provider.js";
import { LLMProvider } from "../llm/provider.js";
import { LLMRequest, StructuredLLMRequest } from "../llm/types.js";
import { TTSProvider } from "../tts/provider.js";
import { TTSRequest } from "../tts/types.js";
import { calculateCost, pricingFor } from "./pricing.js";
import { ProviderUsageRecord, UsageScope, UsageSink } from "./types.js";

type Active = { scope: UsageScope; attempts: Map<string, number> };
const storage = new AsyncLocalStorage<Active>();
export function withUsageScope<T>(scope: UsageScope, action: () => Promise<T>): Promise<T> { return storage.run({ scope, attempts: new Map() }, action); }

function next(operation: string, model: string) { const active = storage.getStore(); if (!active) return undefined; const key = `${operation}:${model}`; const attempt = (active.attempts.get(key) ?? 0) + 1; active.attempts.set(key, attempt); return { ...active.scope, attempt }; }
function category(error: unknown) { const value = error as { cause?: { status?: number }; name?: string }; const supplied = (error as { category?: string }).category; if (supplied) return supplied; const status = (error as { status?: number }).status ?? value.cause?.status; return status === 429 ? "rate_limit" : status && status >= 500 ? "transient" : value.name === "ConfigurationError" ? "configuration" : "provider"; }
function base(scope: ReturnType<typeof next>, provider: string, model: string, operation: ProviderUsageRecord["operation"], attemptedAt: string, success: boolean, requestId?: string): Omit<ProviderUsageRecord, "id" | "idempotencyKey" | "completedAt" | "retry" | "costStatus"> {
  if (!scope) throw new Error("Missing usage scope");
  return { version: 1, ...scope, provider, model, operation, attemptedAt, success, requestId };
}
async function persist(sink: UsageSink, data: Omit<ProviderUsageRecord, "id" | "idempotencyKey" | "completedAt" | "retry" | "costStatus">) {
  const pricing = pricingFor(data.provider, data.model, {quality:data.imageQuality,size:data.imageSize}); const discount = data.provider === "openai" ? ({ background_2h: 0.7, background_8h: 0.6, batch: 0.5 } as Record<string, number>)[data.serviceTier ?? ""] : undefined;
  const unsupportedTier = data.serviceTier && discount === undefined && !["default", "standard", "auto"].includes(data.serviceTier);
  const rawCost = data.success || data.inputTokens !== undefined || data.outputTokens !== undefined ? calculateCost(pricing, data) : undefined;
  const costUsd = unsupportedTier || (data.cacheWriteTokens ?? 0) > 0 ? undefined : rawCost === undefined ? undefined : rawCost * (discount ?? 1);
  const costUnavailableReason = costUsd !== undefined ? undefined : unsupportedTier ? "Service-tier pricing is not configured" : (data.cacheWriteTokens ?? 0) > 0 ? "Cache-write rate/retention was not reported" : !pricing ? "Model pricing is not in the catalog" : !data.success && data.inputTokens === undefined ? "Failed request; billable usage was not returned" : "Complete billable usage was not reported"; const completedAt = new Date().toISOString();
  const idempotencyKey = data.requestId ? `${data.provider}:${data.requestId}` : fingerprint({ scope: data.story, chapter: data.chapter, run: data.productionRunId, job: data.queueJobId, stage: data.stage, operation: data.operation, model: data.model, attempt: data.attempt, attemptedAt: data.attemptedAt });
  await sink.record({ ...data, id: randomUUID(), idempotencyKey, completedAt, durationMs: Math.max(0, Date.parse(completedAt) - Date.parse(data.attemptedAt)), retry: data.attempt > 1, pricing, costUnavailableReason, costUsd, costStatus: costUsd === undefined ? "unavailable" : "calculated" });
}

export class TrackedLLMProvider implements LLMProvider {
  readonly name; constructor(private readonly inner: LLMProvider, private readonly sink: UsageSink) { this.name = inner.name; }
  get supportsImageInputs() { return this.inner.supportsImageInputs; }
  validateConfiguration() { return this.inner.validateConfiguration(); }
  generateText(request: LLMRequest) { return this.run("llm_text", request, () => this.inner.generateText(request)); }
  generateStructured<T>(request: StructuredLLMRequest<T>) { return this.run("llm_structured", request, () => this.inner.generateStructured(request)); }
  private async run<T extends { usage?: { inputTokens?: number; outputTokens?: number; cachedTokens?: number; reasoningTokens?: number; cacheWriteTokens?: number; serviceTier?: string; requestId?: string } }>(operation: "llm_text" | "llm_structured", request: LLMRequest, action: () => Promise<T>) {
    const scope = next(operation, request.model); if (!scope) return action(); const attemptedAt = new Date().toISOString();
    try { const result = await action(); await persist(this.sink, { ...base(scope, this.name, request.model, operation, attemptedAt, true, result.usage?.requestId), inputTokens: result.usage?.inputTokens, cachedInputTokens: result.usage?.cachedTokens, outputTokens: result.usage?.outputTokens, reasoningTokens: result.usage?.reasoningTokens, cacheWriteTokens: result.usage?.cacheWriteTokens, effort: request.effort ?? "provider_default", serviceTier: result.usage?.serviceTier, inputCharacters: [...request.input].length, inputUtf8Bytes: Buffer.byteLength(request.input) }); return result; }
    catch (error) { const reported = (error as { usage?: import("../llm/types.js").LLMUsage }).usage; await persist(this.sink, { ...base(scope, this.name, request.model, operation, attemptedAt, false, reported?.requestId ?? (error as { requestId?: string }).requestId), inputTokens: reported?.inputTokens, outputTokens: reported?.outputTokens, cachedInputTokens: reported?.cachedTokens, reasoningTokens: reported?.reasoningTokens, cacheWriteTokens: reported?.cacheWriteTokens, serviceTier: reported?.serviceTier, effort: request.effort ?? "provider_default", inputCharacters: [...request.input].length, inputUtf8Bytes: Buffer.byteLength(request.input), errorCategory: category(error) }); throw error; }
  }
}

export class TrackedTTSProvider implements TTSProvider {
  readonly name; readonly inputNormalizationVersion; readonly pronunciationCapabilities; readonly vocalizationCapabilities;
  readonly pronunciationFingerprint?: (text: string) => string | undefined;
  readonly prepareSegments?: (request: TTSRequest) => string[];
  constructor(private readonly inner: TTSProvider, private readonly sink: UsageSink) { this.pronunciationFingerprint = inner.pronunciationFingerprint?.bind(inner); this.prepareSegments = inner.prepareSegments?.bind(inner); this.name = inner.name; this.inputNormalizationVersion = inner.inputNormalizationVersion; this.pronunciationCapabilities = inner.pronunciationCapabilities; this.vocalizationCapabilities = inner.vocalizationCapabilities; }
  vocalizationStrategy(model?: string) { return this.inner.vocalizationStrategy?.(model) ?? { kind: "safe_normalize" as const }; }
  resolveReferenceId(id?: string) { return this.inner.resolveReferenceId?.(id); } validateConfiguration() { return this.inner.validateConfiguration(); }
  async synthesize(request: TTSRequest) {
    const scope = next("tts", request.model);
    if (!scope) return this.inner.synthesize(request);
    const attemptedAt = new Date().toISOString();
    try {
      const result = await this.inner.synthesize(request);
      await persist(this.sink, {
        ...base(scope, this.name, request.model, "tts", attemptedAt, true, result.requestIds?.join(",")),
        inputCharacters: result.generatedCharacters ?? [...request.text].length,
        inputUtf8Bytes: result.generatedUtf8Bytes ?? Buffer.byteLength(request.text),
        outputBytes: result.audio.byteLength,
        providerRequests: result.providerRequests ?? result.segments.length,
      });
      return result;
    } catch (error) {
      const partialUsage = (error as {
        partialUsage?: {
          successfulRequests?: {
            providerRequests: number;
            generatedCharacters: number;
            generatedUtf8Bytes: number;
            requestIds: string[];
            outputBytes: number;
          };
          failedRequest?: {
            inputCharacters: number;
            inputUtf8Bytes: number;
            requestId?: string;
            errorCategory?: ProviderUsageRecord["errorCategory"];
          };
        };
      }).partialUsage;
      if (partialUsage?.successfulRequests && partialUsage.successfulRequests.providerRequests > 0) {
        await persist(this.sink, {
          ...base(scope, this.name, request.model, "tts", attemptedAt, true, partialUsage.successfulRequests.requestIds.join(",") || undefined),
          inputCharacters: partialUsage.successfulRequests.generatedCharacters,
          inputUtf8Bytes: partialUsage.successfulRequests.generatedUtf8Bytes,
          outputBytes: partialUsage.successfulRequests.outputBytes,
          providerRequests: partialUsage.successfulRequests.providerRequests,
        });
        const failScope = next("tts", request.model) ?? scope;
        await persist(this.sink, {
          ...base(failScope, this.name, request.model, "tts", attemptedAt, false, partialUsage.failedRequest?.requestId),
          inputCharacters: partialUsage.failedRequest?.inputCharacters ?? [...request.text].length,
          inputUtf8Bytes: partialUsage.failedRequest?.inputUtf8Bytes ?? Buffer.byteLength(request.text),
          errorCategory: partialUsage.failedRequest?.errorCategory ?? category(error),
        });
      } else {
        await persist(this.sink, {
          ...base(scope, this.name, request.model, "tts", attemptedAt, false),
          inputCharacters: [...request.text].length,
          inputUtf8Bytes: Buffer.byteLength(request.text),
          errorCategory: category(error),
        });
      }
      throw error;
    }
  }
}

export class TrackedImageProvider implements ImageProvider {
  readonly name; readonly version; readonly capabilities; constructor(private readonly inner: ImageProvider, private readonly sink: UsageSink) { this.name = inner.name; this.version = inner.version; this.capabilities = inner.capabilities; }
  validateConfiguration() { return this.inner.validateConfiguration(); }
  async generate(request: ImageGenerationRequest): Promise<ImageGenerationResult> { const scope = next("image", request.model); if (!scope) return this.inner.generate(request); const attemptedAt = new Date().toISOString();
    try { const result = await this.inner.generate(request); await persist(this.sink, { ...base(scope, this.name, request.model, "image", attemptedAt, true, result.requestId), inputCharacters: [...request.prompt].length, inputUtf8Bytes: Buffer.byteLength(request.prompt), ...result.usage, outputBytes: result.data.byteLength, imageCount: 1, imageQuality: request.quality, imageSize: request.size }); return result; }
    catch (error) { await persist(this.sink, { ...base(scope, this.name, request.model, "image", attemptedAt, false), inputCharacters: [...request.prompt].length, inputUtf8Bytes: Buffer.byteLength(request.prompt), imageCount: 0, imageQuality: request.quality, imageSize: request.size, errorCategory: category(error) }); throw error; }
  }
}
