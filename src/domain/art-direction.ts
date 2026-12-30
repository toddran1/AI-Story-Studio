import { z } from "zod";

export const artStyleOptionSchema = z.enum([
  "Cinematic anime",
  "Manhwa",
  "Manga",
  "Semi-realistic",
  "Photorealistic",
  "Illustration",
  "Custom",
]);
export type ArtStyleOption = z.infer<typeof artStyleOptionSchema>;

export const artDirectionAspectRatioSchema = z.enum(["16:9", "1:1", "9:16", "4:3", "21:9"]);
export type ArtDirectionAspectRatio = z.infer<typeof artDirectionAspectRatioSchema>;

const styleReferenceFrameSchema = z.object({
  sceneId: z.string().regex(/^scene-\d{3}$/),
  versionNumber: z.number().int().positive(),
});
export const styleReferenceSchema = z.union([
  styleReferenceFrameSchema.extend({ chapter: z.number().int().positive() }).strict(),
  styleReferenceFrameSchema.extend({ summaryId: z.string().regex(/^sum_[a-f0-9-]{36}$/) }).strict(),
]);
export type StyleReference = z.infer<typeof styleReferenceSchema>;

export const artDirectionPresetSchema = z.object({
  id: z.string().min(1),
  name: z.string().trim().min(1).max(200),
  isDefault: z.boolean().default(false),
  artStyle: artStyleOptionSchema.default("Manhwa"),
  customStylePrompt: z.string().trim().max(4000).default(""),
  styleReference: styleReferenceSchema.nullish(),
  autoStyleReference: z.boolean().optional(),
  visualTone: z.string().trim().max(1000).default("Dark fantasy, progression fantasy, supernatural action"),
  colorDirection: z.string().trim().max(1000).default("Rich atmospheric palette, high contrast, muted shadows with vibrant magical accents"),
  lightingDirection: z.string().trim().max(1000).default("Low-key cinematic lighting, deep shadows, controlled highlights"),
  cameraStyle: z.string().trim().max(1000).default("Dynamic cinematic framing, strong depth, dramatic composition"),
  compositionTendencies: z.string().trim().max(1000).default("Action-oriented, clear character focus with expansive background scale"),
  environmentStyle: z.string().trim().max(1000).default("Detailed atmospheric environments, immersive depth"),
  characterRenderingGuidance: z.string().trim().max(1000).default("Crisp line work, consistent anatomical proportions, detailed expression"),
  aspectRatio: artDirectionAspectRatioSchema.default("16:9"),
  characterConsistencyStrength: z.number().min(0).max(1).default(0.8),
  environmentConsistencyStrength: z.number().min(0).max(1).default(0.8),
  globalNegativePrompt: z.string().trim().max(2000).default("text, watermark, signature, logo, malformed anatomy, extra limbs, low resolution, blurry"),
  additionalVisualInstructions: z.string().trim().max(2000).default(""),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type ArtDirectionPreset = z.infer<typeof artDirectionPresetSchema>;

// Preset IDs, default status, and timestamps are assigned by the server.
export const artDirectionPresetEditSchema = artDirectionPresetSchema
  .omit({ id: true, isDefault: true, createdAt: true, updatedAt: true })
  .partial()
  .strict();
export const createArtDirectionPresetSchema = artDirectionPresetEditSchema.required({ name: true });
export type CreateArtDirectionPresetInput = z.infer<typeof createArtDirectionPresetSchema>;
export type UpdateArtDirectionPresetInput = z.infer<typeof artDirectionPresetEditSchema>;

export const CONTEMPORARY_US_URBAN_FANTASY: CreateArtDirectionPresetInput = {
  name: "Contemporary U.S. Urban Fantasy",
  artStyle: "Photorealistic",
  customStylePrompt: "Observational live-action supernatural drama. Use believable people and locations, natural skin and fabric, and ordinary imperfections. Compose a specific story moment with the visual restraint of an American independent film.",
  visualTone: "Contemporary U.S. urban fantasy, character-led and grounded. Ordinary life feels familiar before a supernatural detail interrupts it.",
  colorDirection: "Natural daylight, neutral shadows and lived-in colors. Let the chosen location set the palette. Reserve saturated light for active supernatural effects.",
  lightingDirection: "Use a motivated source for this shot, such as late morning through a window, overhead classroom fluorescents, or parking-lot lights. Preserve natural falloff and contact shadows.",
  cameraStyle: "Eye-level and over-the-shoulder views for conversations. Use a wide shot to establish actual geography and reserve close-ups for meaningful reactions or objects. Vary the viewpoint with the beat.",
  compositionTendencies: "People share space naturally. Favor readable eyelines, varied depth, slight asymmetry and incidental details that establish how a place is used.",
  environmentStyle: "Where the story leaves design open, use contemporary U.S. locations. A school can use brick or concrete buildings, practical school clothes, sidewalks and parking; a home can use painted drywall, familiar fixtures and mismatched furnishings. Choose details suited to the particular place. Honor established landmarks and story-specific architecture.",
  characterRenderingGuidance: "Preserve named characters' established identities, notable traits, and appearances. Where background casting is open, use the range of ages, builds, hairstyles, complexions and everyday clothing found in a contemporary U.S. community.",
  globalNegativePrompt: "airbrushed skin, waxy faces, stiff fashion poses, synchronized extras, copied faces, forced symmetry, heavy bloom, decorative neon, fake legible lettering, logos, watermark",
  additionalVisualInstructions: "Use approved references for the identity and details assigned to them. Follow the current scene for its camera placement, body language, lighting and activity. Use grounded local detail instead of flags, logos or stock national symbols.",
};

export function sceneArtDirectionContext(preset: ArtDirectionPreset) {
  return JSON.stringify({
    medium: preset.artStyle, tone: preset.visualTone, environment: preset.environmentStyle,
    camera: preset.cameraStyle, composition: preset.compositionTendencies,
  });
}

export const storyArtDirectionSchema = z.object({
  activePresetId: z.string().min(1).default("preset_main_style"),
  presets: z.array(artDirectionPresetSchema).min(1).default([
    {
      id: "preset_main_style",
      name: "Main Style",
      isDefault: true,
      artStyle: "Manhwa",
      customStylePrompt: "cinematic digital manhwa art, high quality webtoon illustration",
      visualTone: "Dark fantasy, progression fantasy, supernatural action",
      colorDirection: "Rich atmospheric palette, high contrast, muted shadows with vibrant magical accents",
      lightingDirection: "Low-key cinematic lighting, deep shadows, controlled highlights",
      cameraStyle: "Dynamic cinematic framing, strong depth, dramatic composition",
      compositionTendencies: "Action-oriented, clear character focus with expansive background scale",
      environmentStyle: "Detailed atmospheric environments, immersive depth",
      characterRenderingGuidance: "Crisp line work, consistent anatomical proportions, detailed expression",
      aspectRatio: "16:9",
      characterConsistencyStrength: 0.8,
      environmentConsistencyStrength: 0.8,
      globalNegativePrompt: "text, watermark, signature, logo, malformed anatomy, extra limbs, low resolution, blurry",
      additionalVisualInstructions: "",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
  ]),
  updatedAt: z.string().datetime().default(() => new Date().toISOString()),
});
export type StoryArtDirection = z.infer<typeof storyArtDirectionSchema>;

export function createDefaultArtDirection(customStylePrompt = ""): StoryArtDirection {
  const epoch = "2026-01-01T00:00:00.000Z";
  return {
    activePresetId: "preset_main_style",
    presets: [
      {
        id: "preset_main_style",
        name: "Main Style",
        isDefault: true,
        artStyle: "Manhwa",
        customStylePrompt: customStylePrompt || "cinematic digital manhwa art, high quality webtoon illustration",
        visualTone: "Dark fantasy, progression fantasy, supernatural action",
        colorDirection: "Rich atmospheric palette, high contrast, muted shadows with vibrant magical accents",
        lightingDirection: "Low-key cinematic lighting, deep shadows, controlled highlights",
        cameraStyle: "Dynamic cinematic framing, strong depth, dramatic composition",
        compositionTendencies: "Action-oriented, clear character focus with expansive background scale",
        environmentStyle: "Detailed atmospheric environments, immersive depth",
        characterRenderingGuidance: "Crisp line work, consistent anatomical proportions, detailed expression",
        aspectRatio: "16:9",
        characterConsistencyStrength: 0.8,
        environmentConsistencyStrength: 0.8,
        globalNegativePrompt: "text, watermark, signature, logo, malformed anatomy, extra limbs, low resolution, blurry",
        additionalVisualInstructions: "",
        createdAt: epoch,
        updatedAt: epoch,
      },
    ],
    updatedAt: epoch,
  };
}
