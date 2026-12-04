import { normalizeSequence } from "./sequence.js";
import { resolveVisualEntities } from "./identity.js";
import { resolveVisualEntityType } from "../visual-canon/fields.js";
import { StageModelConfig, providerHasCapability } from "../domain/provider.js";
import { StoryBible } from "../domain/story-bible.js";
import { LLMProvider } from "../llm/provider.js";
import { ConfigurationError } from "../pipeline/errors.js";
import { scenePlannerInstructions, SCENE_PLANNER_PROMPT_VERSION } from "./prompts.js";
import { plannedScenesSchema, summaryPlannedScenesSchema, SceneSettings } from "./types.js";
import { tokenizeNarration } from "../alignment/quality.js";
import { withRetry } from "../batch/retry.js";
import { retryConfigSchema } from "../batch/types.js";

export async function planScenes(provider: LLMProvider, config: StageModelConfig, input: { chapter: number; title?: string; narration: string; durationSeconds: number; bible: StoryBible; settings: SceneSettings; subtitles?: string; visualContinuity?: string; visualProfileContext?: string; sceneCanon?: string; requireNarrationSpans?: boolean; targetSceneCount?: number }) {
  const target = input.targetSceneCount ?? Math.max(1, Math.min(input.settings.maximumScenesPerChapter, Math.round(input.durationSeconds / input.settings.targetDurationSeconds)));
  return planVisualScenes(provider, config, {
    ...input, sourceType: "chapter", sourceId: String(input.chapter), targetSceneCount: target,
    sourceLabel: `CHAPTER: ${input.chapter}\nTITLE: ${input.title ?? `Chapter ${input.chapter}`}`,
  });
}

export type VisualPlanningInput = {
  sourceType: "chapter" | "summary"; sourceId: string; sourceLabel: string;
  narration: string; durationSeconds: number; bible: StoryBible;
  settings: SceneSettings; targetSceneCount: number; subtitles?: string;
  visualContinuity?: string;
  visualProfileContext?: string;
  sceneCanon?: string;
  requireNarrationSpans?: boolean;
  canonicalSummary?: string; sourceChapters?: number[];
  namingIdentities?: Array<{ entityId: string; canonicalName: string; originalName?: string; narrationNames: string[] }>;
  visualDirectionContext?: string;
};

/** Shared provider boundary. Callers supply bounded canonical context, not an entire novel. */
export async function planVisualScenes(provider: LLMProvider, config: StageModelConfig, input: VisualPlanningInput) {
  if (!Number.isFinite(input.durationSeconds) || input.durationSeconds <= 0) throw new Error("Scene planning requires a positive audio duration");
  if (!Number.isInteger(input.targetSceneCount) || input.targetSceneCount < 1 || input.targetSceneCount > 100) throw new Error("Scene count must be between 1 and 100");
  if (!providerHasCapability(config.provider, "structured_output")) {
    throw new ConfigurationError(`Provider '${config.provider}' does not support required capability 'structured_output'`);
  }
  await provider.validateConfiguration();
  const summary = input.sourceType === "summary";
  // Only resolved evidence belongs in visual prompts. The profile context
  // provides dated lasting state without exposing pending alternatives.
  const promptBible = {
    ...input.bible,
    canonicalEntities: input.bible.canonicalEntities.map(({ visualEvidence, visualEvidenceDecisions, ...entity }) => entity),
  };
  const profileContext = input.visualProfileContext ? `\n\nVISUAL IDENTITY, LASTING CHANGES AND CONDITIONAL RULES (use lasting changes from their listed chapter, at the narrated moment they happen; follow the current scene for temporary state):\n${input.visualProfileContext}` : "";
  const context = summary ? `\n\nSUMMARY ID: ${input.sourceId}\nSOURCE CHAPTERS: ${JSON.stringify(input.sourceChapters ?? [])}\nSUPPORTING CANONICAL SUMMARY:\n${input.canonicalSummary ?? "Unavailable"}\nCANONICAL / LOCALIZED IDENTITY MAP:\n${JSON.stringify(input.namingIdentities ?? [])}` : "";
  const generate = () => provider.generateStructured({ model: config.model,
    instructions: scenePlannerInstructions + "\nShared titles such as Captain, Family Head, and Vice Guild Master describe a role. Use a specific person's name in the cast only when the narrated beat establishes who holds that role. Preserve the title when the holder is unclear. If two participants use the same title, keep a separate cast entry for each participant. Split into distinct scenes when the title changes holders between beats. A character's name or profile elsewhere in the Story Bible does not identify this scene's officeholder." + (summary ? "\nPlan only the events in the final recap narration, not every event in its source chapters. Use semantic visual beats first; the target scene count is pacing guidance, not permission to omit the ending. Localized full/short names refer to the same canonical entity in the identity map. Use that entity's supported visual traits. Supporting canonical context must never expand or rewrite the narration. For each summary scene set appearanceChapter to the actual source chapter of the depicted beat when supported; otherwise leave it null. Respect approved appearance-era boundaries; never use a later transformation or costume for an earlier beat. Emit a flashback transition when moving backward in time. For each summary scene provide zero-based narrationStartWord (inclusive) and narrationEndWord (exclusive) using the supplied narration word array. Cover every word exactly once in chronological order." : "") +
      (!summary && input.requireNarrationSpans ? "\nFor each scene, supply the inclusive start and exclusive end word indices from NARRATION WORDS. Cover every word exactly once. Set appearanceChapter to the depicted chapter for a flashback when the source establishes it, and set the visual transition to flashback." : "") + (input.visualDirectionContext ? "\nRespect the supplied saved visual-direction settings and manual overrides as editorial constraints. Do not contradict or erase them; generated visual beats and prompts should work within them." : ""),
    input: `${input.sourceLabel}\nAUDIO DURATION: ${input.durationSeconds.toFixed(3)} seconds\nTARGET SCENE COUNT: approximately ${input.targetSceneCount}\nSCENE DURATION GUIDANCE: ${input.settings.minimumDurationSeconds}-${input.settings.maximumDurationSeconds} seconds\n\nCANONICAL STORY BIBLE:\n${JSON.stringify(promptBible, null, 2)}${input.sceneCanon ? `\n\nNARRATION-BEAT CANON (dated reference; narration controls what is visible):\n${input.sceneCanon}` : ""}${context}${profileContext}${input.visualDirectionContext ? `\n\nSAVED VISUAL DIRECTION (editorial constraints):\n${input.visualDirectionContext}` : ""}${input.visualContinuity ? `\n\nPREVIOUS VISUAL CONTINUITY (inherited temporary state — current narration is authoritative):\n${input.visualContinuity}` : ""}${summary || input.requireNarrationSpans ? `\nNARRATION WORDS (zero-indexed):\n${JSON.stringify(tokenizeNarration(input.narration))}` : ""}\n\nOPTIONAL SUBTITLE TIMING:\n${input.subtitles ?? "Unavailable"}\n\nFINAL NARRATION:\n${input.narration}`,
    schemaName: summary ? "summary_scene_plan" : "chapter_scene_plan", schema: summary ? summaryPlannedScenesSchema : plannedScenesSchema });
  const result = await (summary ? withRetry(generate, retryConfigSchema.parse({})) : generate());
  const normalizedNarration = input.narration.replace(/\s+/g, " ").toLocaleLowerCase();
  for (const scene of result.value.scenes) {
    scene.sequence = normalizeSequence(scene.sequence);
    if (scene.appearanceChapter && summary && !input.sourceChapters?.includes(scene.appearanceChapter)) throw new Error("Summary scene appearanceChapter must belong to its source chapters");
    if (!scene.creatureGroups) continue;
    const ids = new Set<string>();
    scene.creatureGroups = scene.creatureGroups.filter(group => {
      const entity = resolveVisualEntities([group.entity], input.bible.canonicalEntities)[0];
      if (!entity || resolveVisualEntityType(entity) !== "creature" || !group.excerpt.trim() || !normalizedNarration.includes(group.excerpt.replace(/\s+/g, " ").toLocaleLowerCase()) || ids.has(group.id)) return false;
      ids.add(group.id); return true;
    });
  }
  return result;
}
export { SCENE_PLANNER_PROMPT_VERSION };
