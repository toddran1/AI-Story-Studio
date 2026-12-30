export type ImageAspectRatio = "16:9" | "1:1" | "9:16";
export type ImageQualityIntent = "low" | "medium" | "high";
export const LEGACY_IMAGE_SIZES = ["1536x1024", "1024x1024", "1024x1536"] as const;
export const OPENAI_IMAGE_SIZE_OPTIONS = {
  "16:9": ["1536x1024", "1280x720", "1536x864", "2048x1152", "2560x1440", "3840x2160"],
  "1:1": ["1024x1024", "832x832", "1536x1536", "2048x2048", "2560x2560"],
  "9:16": ["1024x1536", "720x1280", "864x1536", "1152x2048", "1440x2560", "2160x3840"],
} as const;
export const IMAGE_SIZES = [...OPENAI_IMAGE_SIZE_OPTIONS["16:9"], ...OPENAI_IMAGE_SIZE_OPTIONS["1:1"], ...OPENAI_IMAGE_SIZE_OPTIONS["9:16"]] as const;
export type ImageSize = typeof IMAGE_SIZES[number];

export function supportsOpenAIImageSize(provider: string, model: string, size: ImageSize): boolean {
  return LEGACY_IMAGE_SIZES.some(legacy => legacy === size) ||
    (provider === "openai" && /^gpt-image-2\.[56]-(?:flare|sunburst)$/.test(model));
}

export function openAIImageSizeOptions(model: string, ratio: ImageAspectRatio): readonly ImageSize[] {
  return OPENAI_IMAGE_SIZE_OPTIONS[ratio].filter(size => supportsOpenAIImageSize("openai", model, size));
}

export type ImageReferenceImage = { data: Buffer; mimeType: string; role?: string; sourceKind?: "visual-profile" | "continuity" | "art-direction"; entityId?: string; entityName?: string; referenceId?: string };

/** Provider-neutral generation intent. Each provider adapter translates this
 * into its own API parameters (size/quality/resolution/reference parts). */
export type ImageGenerationRequest = {
  model: string;
  prompt: string;
  negativePrompt?: string;
  aspectRatio: ImageAspectRatio;
  quality: ImageQualityIntent;
  size: ImageSize;
  outputFormat: "png";
  referenceImages?: ImageReferenceImage[];
};
export type ImageGenerationResult = { data: Buffer; mimeType: "image/png"; revisedPrompt?: string; submittedPrompt?: string; requestId?: string; width?: number; height?: number; usage?: { inputTokens?: number; outputTokens?: number; inputTextTokens?: number; inputImageTokens?: number; cachedInputTokens?: number; cachedTextTokens?: number; cachedImageTokens?: number; outputImageTokens?: number; reasoningTokens?: number } };

/** A native generation tier a provider model can produce, ordered ascending. */
export type ImageNativeTier = { label: string; width: number; height: number };

export type ImageProviderCapabilities = {
  supportsReferenceImages: boolean;
  maxReferenceImages: number;
  aspectRatios: ImageAspectRatio[];
  models: string[];
  defaultModel: string;
};

export interface ImageProvider {
  readonly name: string;
  readonly version: string;
  readonly capabilities?: ImageProviderCapabilities;
  validateConfiguration(): Promise<void>;
  generate(request: ImageGenerationRequest): Promise<ImageGenerationResult>;
}
