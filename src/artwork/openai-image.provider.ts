import OpenAI, { toFile } from "openai";
import { openAiTransport } from "../llm/openai/transport.js";
import { ConfigurationError, ArtworkError } from "../pipeline/errors.js";
import { toOpenAiProviderError } from "../llm/openai/openai.provider.js";
import { ImageGenerationRequest, ImageGenerationResult, ImageProvider, ImageProviderCapabilities } from "./provider.js";
import { IMAGE_PROVIDER_CATALOG, MAX_REFERENCE_IMAGES } from "./providers.js";

export class OpenAIImageProvider implements ImageProvider {
  // The version contributes to artwork fingerprints. It stays "v1" because the
  // adapter's fingerprint-relevant behavior (prompt + story settings -> PNG) is
  // unchanged; new models invalidate artwork through story.artwork.model instead.
  readonly name = "openai"; readonly version = "openai-images-v1";
  readonly capabilities: ImageProviderCapabilities = {
    supportsReferenceImages: true,
    maxReferenceImages: MAX_REFERENCE_IMAGES,
    aspectRatios: ["16:9", "1:1", "9:16"],
    models: IMAGE_PROVIDER_CATALOG.openai.models,
    defaultModel: IMAGE_PROVIDER_CATALOG.openai.defaultModel,
  };
  private readonly client: OpenAI;
  constructor(private readonly apiKey?: string, timeoutMs = 180_000, client?: OpenAI) {
    this.client = client ?? new OpenAI({ ...openAiTransport, apiKey: apiKey ?? "missing", timeout: timeoutMs, maxRetries: 0 });
  }
  async validateConfiguration() { if (!this.apiKey) throw new ConfigurationError("Missing required OpenAI credential (OPENAI_API_KEY). Add it to .env."); }
  async generate(request: ImageGenerationRequest): Promise<ImageGenerationResult> {
    await this.validateConfiguration();
    const prompt = fitOpenAIImagePrompt(request.prompt, request.negativePrompt);
    const compacted = prompt !== (request.negativePrompt ? `${request.prompt}\n\nAVOID: ${request.negativePrompt}` : request.prompt)
      ? { submittedPrompt: prompt } : {};
    try {
      const references = (request.referenceImages ?? []).slice(0, this.capabilities.maxReferenceImages);
      if (references.length && IMAGE_PROVIDER_CATALOG.openai.supportsReferenceImages(request.model)) {
        const files = await Promise.all(
          references.map((reference, index) => toFile(reference.data, `reference-${index + 1}.png`, { type: reference.mimeType }))
        );
        const response = await this.client.images.edit({
          model: request.model,
          image: files,
          prompt,
          n: 1,
          size: request.size,
          quality: request.quality,
        });
        return { ...decode(response.data?.[0]), ...imageUsage(response), ...compacted };
      }
      const response = await this.client.images.generate({
        model: request.model,
        prompt,
        n: 1,
        size: request.size,
        quality: request.quality,
        output_format: request.outputFormat,
        moderation: "low",
      });
      return { ...decode(response.data?.[0]), ...imageUsage(response), ...compacted };
    } catch (error) {
      if (error instanceof ConfigurationError || error instanceof ArtworkError) throw error;
      throw toOpenAiProviderError(error, "OpenAI image generation request failed", request.model);
    }
  }
}

// Both generation and reference edits send one combined positive/negative prompt.
const MAX_IMAGE_PROMPT_LENGTH = 32_000;
export function fitOpenAIImagePrompt(positive: string, negative?: string) {
  const suffix = negative ? `\n\nAVOID: ${negative}` : "";
  // A JavaScript string length under the endpoint limit can still exceed
  // the gateway budget once curly punctuation or non-ASCII names are encoded.
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  if (Buffer.byteLength(positive, "utf8") + suffixBytes <= MAX_IMAGE_PROMPT_LENGTH) return positive + suffix;
  const limit = MAX_IMAGE_PROMPT_LENGTH - suffixBytes;
  const paragraphs = positive.split(/\n{2,}/u);
  const priority = (text: string, index: number) => {
    if (index === 0 || /^(?:STORY ART DIRECTION:|STYLE PRIORITY:|CHARACTER REFERENCE ASSIGNMENT:|FINAL RENDERING STYLE:|REVIEW CORRECTIONS:|TARGETED REPAIR:|VERIFIED DETAILS TO PRESERVE)/u.test(text)) return 0;
    if (/^(?:CHARACTER IDENTITY (?:BLOCKS:|SEPARATION:|—)|NARRATIVE CONTEXT:|NARRATION THROUGH THE SELECTED MOMENT)/u.test(text)) return 2;
    return 1;
  };
  const ordered = paragraphs.map((value, index) => ({ value, index, rank: priority(value, index) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index);
  const selected: typeof ordered = [];
  let remaining = limit;
  for (const paragraph of ordered) {
    const size = Buffer.byteLength(paragraph.value, "utf8") + (selected.length ? 2 : 0);
    if (size <= remaining) {
      selected.push(paragraph);
      remaining -= size;
    } else if (paragraph.rank === 0) {
      throw new ArtworkError("OpenAI artwork instructions exceed the 32,000-character limit even after removing supporting context. Shorten the shot prompt, overrides, or Art Direction and retry.");
    }
  }
  return selected.sort((a, b) => a.index - b.index).map(part => part.value).join("\n\n") + suffix;
}

function decode(image: { b64_json?: string | null; revised_prompt?: string | null } | undefined): ImageGenerationResult {
  if (!image?.b64_json) throw new ArtworkError("OpenAI returned no image data");
  const data = Buffer.from(image.b64_json, "base64");
  if (!data.length) throw new ArtworkError("OpenAI returned an empty image");
  return { data, mimeType: "image/png", revisedPrompt: image.revised_prompt ?? undefined };
}

/** Retain provider-reported billing data for both generation and reference edits. */
function imageUsage(response: { usage?: { input_tokens?: number; output_tokens?: number; input_tokens_details?: { text_tokens?: number; image_tokens?: number; cached_tokens?: number; cached_tokens_details?: { text_tokens?: number; image_tokens?: number } } }; _request_id?: string | null }) {
  const usage = response.usage, details = usage?.input_tokens_details;
  return { requestId: response._request_id ?? undefined, ...(usage ? { usage: { inputTokens: usage.input_tokens, outputTokens: usage.output_tokens, inputTextTokens: details?.text_tokens, inputImageTokens: details?.image_tokens, cachedInputTokens: details?.cached_tokens, cachedTextTokens: details?.cached_tokens_details?.text_tokens, cachedImageTokens: details?.cached_tokens_details?.image_tokens } } : {}) };
}
