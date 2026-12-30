import { z } from "zod";
import { fingerprint } from "../utils/hash.js";
import { sceneCreatureGroupSchema, sceneImportanceSchema, type Scene } from "./types.js";
import { sceneEditableState } from "./editable-state.js";
import { sceneImagePromptReviewInstructions } from "./prompts.js";
import type { LLMProvider } from "../llm/provider.js";
import type { StageModelConfig } from "../domain/provider.js";

export const sceneRegenerationModeSchema = z.enum(["image_prompt", "full_visual_direction", "review_image_prompt"]);
const imagePromptFindingsSchema = z.array(z.object({
  issue: z.string().trim().min(1).max(500),
  recommendation: z.string().trim().min(1).max(600),
}).strict()).max(6);
const imagePromptReviewSchema = z.object({
  findings: imagePromptFindingsSchema,
  visualPrompt: z.string().trim().min(1).max(8000).nullable(),
}).strict();
export const sceneVisualSnapshotSchema = z.object({
  summary: z.string().trim().min(1).max(1000),
  visualPrompt: z.string().trim().min(1).max(8000),
  characters: z.array(z.string().trim().min(1)).max(20),
  entityIds: z.array(z.string().trim().min(1)).max(100),
  location: z.string().max(300).optional(),
  importance: sceneImportanceSchema,
  creatureGroups: z.array(sceneCreatureGroupSchema).max(30).optional(),
}).strict();
export const sceneRegenerationProposalSchema = z.object({
  sceneId: z.string().regex(/^scene-\d{3}$/),
  mode: sceneRegenerationModeSchema,
  sourceFingerprint: z.string().min(1),
  current: sceneVisualSnapshotSchema,
  proposed: sceneVisualSnapshotSchema,
  provider: z.string().min(1),
  model: z.string().min(1),
  findings: imagePromptFindingsSchema.optional(),
}).strict();
export type SceneRegenerationProposal = z.infer<typeof sceneRegenerationProposalSchema>;

export function sceneVisualSnapshot(scene: Scene) {
  return sceneVisualSnapshotSchema.parse({
    summary: scene.summary, visualPrompt: scene.visualPrompt, characters: scene.characters,
    ...(scene.creatureGroups?.length ? { creatureGroups: scene.creatureGroups } : {}),
    entityIds: scene.entityIds ?? [], location: scene.location, importance: scene.importance,
  });
}
export function sceneProposalSourceFingerprint(scene: Scene, continuityState?: unknown, reviewContext?: SceneImagePromptContext) {
  return fingerprint({
    scene: sceneEditableState(scene), narrationText: scene.narrationText,
    narrationStartWord: scene.narrationStartWord, narrationEndWord: scene.narrationEndWord,
    narrationAnchor: scene.narrationAnchor, cutCue: scene.cutCue,
    continuityState,
    ...(reviewContext ? { reviewContext } : {}),
  });
}

export type SceneImagePromptContext = {
  artworkBrief: string;
  negativePrompt: string;
  sceneIssues: string[];
  references: { entityId?: string; referenceId?: string }[];
};
export type LoadSceneImagePromptContext = (scene: Scene) => Promise<SceneImagePromptContext>;

export async function loadPromptReviewContext(scene: Scene, load?: LoadSceneImagePromptContext) {
  if (!load) throw new Error("Artwork context is required for an image prompt review.");
  return load(scene);
}

export async function reviewSceneImagePrompt(options: {
  scene: Scene;
  provider: LLMProvider;
  config: StageModelConfig;
  context: SceneImagePromptContext;
  continuityState?: unknown;
}) {
  const { scene, provider, config, context } = options;
  const current = sceneVisualSnapshot(scene);
  await provider.validateConfiguration();
  const result = await provider.generateStructured({
    model: config.model,
    schemaName: "scene_image_prompt_review",
    schema: imagePromptReviewSchema,
    instructions: sceneImagePromptReviewInstructions,
    input: JSON.stringify({ scene: current, narration: scene.narrationText ?? scene.summary, narrationAnchor: scene.narrationAnchor, checkedState: scene.checkedState, ...context }),
  });
  const review = imagePromptReviewSchema.parse(result.value);
  return sceneRegenerationProposalSchema.parse({
    sceneId: scene.id,
    mode: "review_image_prompt",
    sourceFingerprint: sceneProposalSourceFingerprint(scene, options.continuityState, context),
    current,
    proposed: { ...current, visualPrompt: review.visualPrompt ?? current.visualPrompt },
    findings: review.findings,
    provider: config.provider,
    model: config.model,
  });
}
