import { GoogleGenAI, HarmBlockThreshold, HarmCategory } from "@google/genai";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCommand } from "../audio/ffmpeg.js";
import { ConfigurationError, ArtworkError, ProviderError } from "../pipeline/errors.js";
import { ImageGenerationRequest, ImageGenerationResult, ImageProvider, ImageProviderCapabilities } from "./provider.js";
import { IMAGE_PROVIDER_CATALOG, imageNativeTiers, MAX_REFERENCE_IMAGES } from "./providers.js";
import { estimateNativeDimensions, imageDimensions, qualityTierIndex } from "./resolution.js";

const SAFETY_SETTINGS = [
  HarmCategory.HARM_CATEGORY_HARASSMENT,
  HarmCategory.HARM_CATEGORY_HATE_SPEECH,
  HarmCategory.HARM_CATEGORY_SEXUALLY_EXPLICIT,
  HarmCategory.HARM_CATEGORY_DANGEROUS_CONTENT,
].map((category) => ({ category, threshold: HarmBlockThreshold.BLOCK_NONE }));

export class GeminiImageProvider implements ImageProvider {
  readonly name = "gemini"; readonly version = "gemini-images-v1";
  readonly capabilities: ImageProviderCapabilities = {
    supportsReferenceImages: true,
    maxReferenceImages: MAX_REFERENCE_IMAGES,
    aspectRatios: ["16:9", "1:1", "9:16"],
    models: IMAGE_PROVIDER_CATALOG.gemini.models,
    defaultModel: IMAGE_PROVIDER_CATALOG.gemini.defaultModel,
  };
  private readonly client: GoogleGenAI;
  constructor(private readonly apiKey?: string, timeoutMs = 180_000, client?: GoogleGenAI) {
    this.client = client ?? new GoogleGenAI({ apiKey: apiKey ?? "missing", httpOptions: { timeout: timeoutMs } });
  }
  async validateConfiguration() { if (!this.apiKey) throw new ConfigurationError("Missing required gemini credential (GEMINI_API_KEY). Add it to .env."); }
  async generate(request: ImageGenerationRequest): Promise<ImageGenerationResult> {
    await this.validateConfiguration();
    const text = request.negativePrompt ? `${request.prompt}\n\nAVOID: ${request.negativePrompt}` : request.prompt;
    const parts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> = [{ text }];
    for (const reference of (request.referenceImages ?? []).slice(0, this.capabilities.maxReferenceImages)) {
      parts.push({ inlineData: { mimeType: reference.mimeType, data: reference.data.toString("base64") } });
    }
    const tiers = imageNativeTiers(this.name, request.aspectRatio, request.model);
    const imageSize = estimateNativeDimensions(tiers, qualityTierIndex(request.quality))?.label ?? "1K";
    try {
      const response = await this.client.models.generateContent({
        model: request.model,
        contents: [{ role: "user", parts }],
        config: {
          responseModalities: ["IMAGE"],
          imageConfig: { aspectRatio: request.aspectRatio, imageSize },
          safetySettings: SAFETY_SETTINGS,
        },
      });
      return await decodeGeminiImageResponse(response);
    } catch (error) {
      if (error instanceof ConfigurationError || error instanceof ArtworkError) throw error;
      throw toGeminiImageProviderError(error, request.model);
    }
  }
}

async function decodeGeminiImageResponse(response: {
  responseId?: string;
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number; cachedContentTokenCount?: number; candidatesTokensDetails?: Array<{ modality?: unknown; tokenCount?: number }> };
  promptFeedback?: { blockReason?: unknown; blockReasonMessage?: string };
  candidates?: Array<{ finishReason?: unknown; content?: { parts?: Array<{ thought?: boolean; inlineData?: { mimeType?: string; data?: string } }> } }>;
}): Promise<ImageGenerationResult> {
  const requestId = typeof response.responseId === "string" ? response.responseId : undefined;
  const blocked = response.promptFeedback?.blockReason;
  if (blocked) {
    throw new ArtworkError(
      `Gemini blocked the image request (${String(blocked)}${response.promptFeedback?.blockReasonMessage ? `: ${response.promptFeedback.blockReasonMessage}` : ""})`
    );
  }
  const candidate = response.candidates?.[0];
  if (candidate?.finishReason && !["STOP", "MAX_TOKENS"].includes(String(candidate.finishReason))) {
    throw new ArtworkError(`Gemini image generation finished abnormally (${String(candidate.finishReason)})`);
  }
  const part = candidate?.content?.parts?.find((item) => !item.thought && item.inlineData?.data);
  const raw = part?.inlineData?.data;
  if (!raw) throw new ArtworkError("Gemini returned no image data");
  const data = await normalizeGeminiImage(Buffer.from(raw, "base64"));
  const usage = response.usageMetadata;
  const imageDetails = usage?.candidatesTokensDetails?.filter(item => item.modality === "IMAGE");
  return { data, mimeType: "image/png", requestId, ...(usage ? { usage: { inputTokens: usage.promptTokenCount, inputTextTokens: usage.promptTokenCount, inputImageTokens: 0, cachedInputTokens: usage.cachedContentTokenCount, reasoningTokens: usage.thoughtsTokenCount, outputTokens: usage.candidatesTokenCount === undefined ? undefined : usage.candidatesTokenCount + (usage.thoughtsTokenCount ?? 0), outputImageTokens: imageDetails?.length ? imageDetails.reduce((sum, item) => sum + (item.tokenCount ?? 0), 0) : undefined } } : {}) };
}

async function normalizeGeminiImage(data: Buffer): Promise<Buffer> {
  if (!imageDimensions(data)) throw new ArtworkError("Gemini returned invalid image data. Studio supports PNG and JPEG responses.");
  if (data.readUInt16BE(0) !== 0xffd8) return data;

  const directory = await mkdtemp(join(tmpdir(), "story-gemini-image-"));
  try {
    const source = join(directory, "source.jpg");
    const output = join(directory, "image.png");
    await writeFile(source, data);
    await runCommand(process.env.FFMPEG_PATH || "ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-nostdin", "-xerror", "-i", source, "-frames:v", "1", "-c:v", "png", output,
    ], 30_000);
    return await readFile(output);
  } catch (error) {
    throw new ArtworkError("Could not convert Gemini’s JPEG response to PNG. Check that FFmpeg is installed and FFMPEG_PATH points to it.", { cause: error });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function toGeminiImageProviderError(error: unknown, model: string): ProviderError {
  const err = (error ?? {}) as Record<string, unknown>;
  const status = typeof err.status === "number" ? err.status : typeof err.statusCode === "number" ? err.statusCode : undefined;
  const message = typeof err.message === "string" ? err.message : String(error);
  const cause = err.cause as { code?: string } | undefined;
  const code = typeof err.code === "string" ? err.code : cause?.code;
  let category = "unknown_provider_error";
  let retryable = false;
  let summary = `Gemini image generation request failed: ${message}`;
  if (status === 401 || status === 403 || /api key|permission|unauthorized/i.test(message)) {
    category = "authentication_error";
    summary = `Gemini authentication failed: ${message}`;
  } else if (status === 429 || /quota|rate limit|resource exhausted/i.test(message)) {
    category = "rate_limited";
    retryable = true;
    summary = `Gemini rate limit or quota exceeded: ${message}`;
  } else if (status === 404) {
    category = "model_unavailable";
    summary = `Gemini could not find or access '${model}'. Check the image model selected in Artwork settings.`;
  } else if (status === 408 || err.name === "TimeoutError" || err.name === "AbortError" || /^(?:ETIMEDOUT|UND_ERR_.*TIMEOUT)$/.test(code ?? "")) {
    category = "provider_timeout";
    retryable = true;
    summary = "Gemini image generation timed out.";
  } else if (/^(?:ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|UND_ERR_SOCKET)$/.test(code ?? "")) {
    category = "network_error";
    retryable = true;
    summary = "Could not connect to Gemini for image generation.";
  } else if (/safety|blocked/i.test(message)) {
    category = "content_blocked";
    summary = `Gemini image generation was blocked: ${message}`;
  } else if (status && status >= 500) {
    category = "provider_unavailable";
    retryable = true;
    summary = `Gemini service unavailable (${status}): ${message}`;
  }
  return new ProviderError(summary, { cause: error, status, code, category, provider: "gemini", model, retryable });
}
