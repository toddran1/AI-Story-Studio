import { z } from "zod";
import { OPENAI_IMAGE_SIZE_OPTIONS, openAIImageSizeOptions, type ImageGenerationRequest } from "./provider.js";

export const referenceSheetSettingsSchema = z.object({
  openai: z.object({
    size: z.enum(OPENAI_IMAGE_SIZE_OPTIONS["16:9"]),
    quality: z.enum(["low", "medium", "high"]),
  }).strict(),
  gemini: z.object({ resolution: z.enum(["1K", "2K", "4K"]) }).strict(),
}).strict();

export type ReferenceSheetSettings = z.infer<typeof referenceSheetSettingsSchema>;

export const defaultReferenceSheetSettings: ReferenceSheetSettings = {
  openai: { size: "1536x1024", quality: "medium" },
  gemini: { resolution: "1K" },
};

export function referenceSheetGenerationSettings(provider: "openai" | "gemini", model: string, settings = defaultReferenceSheetSettings): Pick<ImageGenerationRequest, "aspectRatio" | "quality" | "size"> {
  if (provider === "gemini") {
    const quality = { "1K": "low", "2K": "medium", "4K": "high" } as const;
    return { aspectRatio: "16:9", size: "1536x1024", quality: quality[settings.gemini.resolution] };
  }
  const sizes = openAIImageSizeOptions(model, "16:9");
  const size = sizes.includes(settings.openai.size) ? settings.openai.size : sizes[0]!;
  return { aspectRatio: "16:9", size, quality: settings.openai.quality };
}
