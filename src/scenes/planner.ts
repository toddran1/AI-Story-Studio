import { hasDepictedIdentityMention } from "./presence-mentions.js";
import { normalizeEntityName, allIdentityRenderings } from "../story-bible/entity-identity.js";
import { checkPlannedShots } from "./shot-checks.js";
import type { loadSceneChapterContext } from "./chapter-context.js";
import { z } from "zod";
import { bindNarrationSpans, recoverNarrationSpans, sceneNarrationIssues, timeNarrationScenes } from "./narration-spans.js";
import { normalizeProductionSceneTiming, normalizeSceneTiming, sceneCountBounds } from "./timing.js";
import { missingSeparationAnchors, normalizeSequence } from "./sequence.js";
import { resolveVisualEntities } from "./identity.js";
import { resolveVisualEntityType } from "../visual-canon/fields.js";
import { StageModelConfig, providerHasCapability } from "../domain/provider.js";
import { StoryBible } from "../domain/story-bible.js";
import { LLMProvider } from "../llm/provider.js";
import { ConfigurationError, ProviderError } from "../pipeline/errors.js";
import { sceneDraftReviewInstructions, scenePlannerInstructions, SCENE_PLANNER_PROMPT_VERSION, SCENE_STILL_DIRECTION } from "./prompts.js";
import { plannedScenesSchema, summaryPlannedScenesSchema, SceneSettings } from "./types.js";
import { tokenizeNarration } from "../alignment/quality.js";
import { withRetry } from "../batch/retry.js";
import { retryConfigSchema } from "../batch/types.js";

export async function planScenes(provider: LLMProvider, config: StageModelConfig, input: { chapter: number; title?: string; chapterContext?: VisualPlanningInput["chapterContext"]; narration: string; durationSeconds: number; bible: StoryBible; settings: SceneSettings; subtitles?: string; visualContinuity?: string; visualProfileContext?: string; sceneCanon?: string; visualDirectionContext?: string; requireNarrationSpans?: boolean; targetSceneCount?: number; onPhase?: VisualPlanningInput["onPhase"] }) {
  const bounds = sceneCountBounds(input.durationSeconds, input.settings);
  if (input.targetSceneCount === undefined && bounds.minimum > bounds.maximum) {
    throw new Error(`Automatic pacing cannot fit this chapter. Its duration requires at least ${bounds.minimum} scenes, but the settings allow at most ${bounds.maximum}. Adjust the pacing or enter a scene count.`);
  }
  const target = input.targetSceneCount ?? Math.min(bounds.maximum, Math.max(bounds.minimum, Math.round(input.durationSeconds / input.settings.targetDurationSeconds)));
  return planVisualScenes(provider, config, {
    ...input, reviewDraft: true, sceneCountRange: input.targetSceneCount === undefined ? bounds : undefined, exactSceneCount: input.targetSceneCount !== undefined, sourceType: "chapter", sourceId: String(input.chapter), targetSceneCount: target,
    sourceLabel: `CHAPTER: ${input.chapter}\nTITLE: ${input.title ?? `Chapter ${input.chapter}`}`,
  });
}

export type VisualPlanningInput = {
  sourceType: "chapter" | "summary"; sourceId: string; sourceLabel: string;
  narration: string; durationSeconds: number; bible: StoryBible;
  settings: SceneSettings; targetSceneCount: number; subtitles?: string;
  chapterContext?: Awaited<ReturnType<typeof loadSceneChapterContext>>;
  visualContinuity?: string;
  visualProfileContext?: string;
  sceneCanon?: string;
  requireNarrationSpans?: boolean;
  canonicalSummary?: string; sourceChapters?: number[];
  namingIdentities?: Array<{ entityId: string; canonicalName: string; originalName?: string; narrationNames: string[] }>;
  visualDirectionContext?: string;
  reviewDraft?: boolean;
  onPhase?: (phase: "draft" | "review") => void;
  exactSceneCount?: boolean;
  sceneCountRange?: { minimum: number; maximum: number };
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
  const narrationWords = tokenizeNarration(input.narration);
  const searchableNarration = ` ${narrationWords.join(" ").toLowerCase()} `;
  const isCopiedNarration = (prompt: string) => {
    const words = tokenizeNarration(prompt);
    return words.length >= 12 && searchableNarration.includes(` ${words.join(" ").toLowerCase()} `);
  };
  // Only resolved evidence belongs in visual prompts. The profile context
  // provides dated lasting state without exposing pending alternatives.
  const promptBible = {
    ...input.bible,
    canonicalEntities: input.bible.canonicalEntities.map(({ visualEvidence, visualEvidenceDecisions, ...entity }) => entity),
  };
  const profileContext = input.visualProfileContext ? `\n\nVISUAL IDENTITY, LASTING CHANGES AND CONDITIONAL RULES (use lasting changes from their listed chapter, at the narrated moment they happen; follow the current scene for temporary state):\n${input.visualProfileContext}` : "";
  const context = summary ? `\n\nSUMMARY ID: ${input.sourceId}\nSOURCE CHAPTERS: ${JSON.stringify(input.sourceChapters ?? [])}\nSUPPORTING CANONICAL SUMMARY:\n${input.canonicalSummary ?? "Unavailable"}\nCANONICAL / LOCALIZED IDENTITY MAP:\n${JSON.stringify(input.namingIdentities ?? [])}` : "";
  const baseSchema = summary ? summaryPlannedScenesSchema : plannedScenesSchema;
  const schema = input.exactSceneCount
    ? baseSchema.extend({ scenes: baseSchema.shape.scenes.length(input.targetSceneCount, `Exactly ${input.targetSceneCount} scenes were requested`) })
    : input.sceneCountRange
      ? baseSchema.extend({ scenes: baseSchema.shape.scenes.min(input.sceneCountRange.minimum).max(input.sceneCountRange.maximum) })
      : baseSchema;
  const request = { model: config.model,
    instructions: scenePlannerInstructions + "\n" + SCENE_STILL_DIRECTION + (input.reviewDraft ? "\nFor each scene provide narrationAnchor, an exact short excerpt in its assigned words that supports the depicted action or state. Choose the action first, then find its word indices. Check that the later scenes still have enough assigned narration." : "") + "\nShared titles such as Captain, Family Head, and Vice Guild Master describe a role. Use a specific person's name in the cast only when the narrated beat establishes who holds that role. Preserve the title when the holder is unclear. If two participants use the same title, keep a separate cast entry for each participant. Split into distinct scenes when the title changes holders between beats. A character's name or profile elsewhere in the Story Bible does not identify this scene's officeholder." + (summary ? "\nPlan only the events in the final recap narration, not every event in its source chapters. Use semantic visual beats first; the target scene count is pacing guidance, not permission to omit the ending. Localized full/short names refer to the same canonical entity in the identity map. Use that entity's supported visual traits. Supporting canonical context must never expand or rewrite the narration. For each summary scene set appearanceChapter to the actual source chapter of the depicted beat when supported; otherwise leave it null. Respect approved appearance-era boundaries; never use a later transformation or costume for an earlier beat. Emit a flashback transition when moving backward in time. For each summary scene provide zero-based narrationStartWord (inclusive) and narrationEndWord (exclusive) using the supplied narration word array. Cover every word exactly once in chronological order." : "") +
      (!summary && (input.requireNarrationSpans || input.reviewDraft) ? "\nFor each scene, supply the inclusive start and exclusive end word indices from NARRATION WORDS. Cover every word exactly once." : "") + (!summary && input.requireNarrationSpans ? "\nSet appearanceChapter to the depicted chapter for a flashback when the source establishes it, and set the visual transition to flashback." : "") + (input.visualDirectionContext ? "\nRespect the supplied saved visual-direction settings and manual overrides as editorial constraints. Do not contradict or erase them; generated visual beats and prompts should work within them." : ""),
    input: `${input.sourceLabel}\nAUDIO DURATION: ${input.durationSeconds.toFixed(3)} seconds\nTARGET SCENE COUNT: ${input.exactSceneCount ? `exactly ${input.targetSceneCount}. Return that many scenes, combining related beats within the same shot when needed.` : `approximately ${input.targetSceneCount}`}${input.sceneCountRange ? `\nALLOWED SCENE COUNT: ${input.sceneCountRange.minimum}–${input.sceneCountRange.maximum}. Combine related beats within this range and cover the ending.` : ""}\nSCENE DURATION GUIDANCE: ${input.settings.minimumDurationSeconds}-${input.settings.maximumDurationSeconds} seconds\n\nCANONICAL STORY BIBLE:\n${JSON.stringify(promptBible, null, 2)}${input.sceneCanon ? `\n\nNARRATION-BEAT CANON (dated reference; narration controls what is visible):\n${input.sceneCanon}` : ""}${context}${input.chapterContext?.length ? `\n\nNEIGHBORING CHAPTER PASSAGES (setup and payoff only):\n${JSON.stringify(input.chapterContext)}` : ""}${profileContext}${input.visualDirectionContext ? `\n\nSAVED VISUAL DIRECTION (editorial constraints):\n${input.visualDirectionContext}` : ""}${input.visualContinuity ? `\n\nPREVIOUS VISUAL CONTINUITY (inherited temporary state — current narration is authoritative):\n${input.visualContinuity}` : ""}${summary || input.requireNarrationSpans || input.reviewDraft ? `\nNARRATION WORDS (zero-indexed):\n${JSON.stringify(narrationWords)}` : ""}\n\nOPTIONAL SUBTITLE TIMING:\n${input.subtitles ?? "Unavailable"}\n\nFINAL NARRATION:\n${input.narration}`,
    schemaName: summary ? "summary_scene_plan" : "chapter_scene_plan", schema };
  const warnings: string[] = [];
  const retry = retryConfigSchema.parse({});
  input.onPhase?.("draft");
  const result = await withRetry(() => provider.generateStructured(request), retry);
  if (input.exactSceneCount && result.value.scenes.length !== input.targetSceneCount) {
    throw new Error(`Scene planner returned ${result.value.scenes.length} scenes. Exactly ${input.targetSceneCount} were requested. Retry scene planning to produce the requested count.`);
  }
  const checkPresence = (scenes: typeof result.value.scenes, apply = false) => {
    const issues: string[] = [];
    for (const [index, scene] of scenes.entries()) {
      if (!scene.castPresence?.length) continue;
      if (scene.narrationStartWord == null || scene.narrationEndWord == null) {
        if (apply) scene.castPresence = null;
        continue;
      }
      const start = scene.narrationStartWord;
      const end = scene.narrationEndWord;
      const normalize = (text: string) => tokenizeNarration(text).map(word => word.toLowerCase().replace(/[^\p{L}\p{N}]+$/u, "")).join(" ");
      const nearby = ` ${normalize(narrationWords.slice(Math.max(0, start - 120), end).join(" "))} `;
      const anchor = normalize(scene.narrationAnchor ?? "");
      const assigned = normalize(narrationWords.slice(start, end).join(" "));
      const at = anchor && ` ${assigned} `.indexOf(` ${anchor} `);
      const throughAnchor = typeof at === "number" && at >= 0
        ? ` ${normalize(narrationWords.slice(Math.max(0, start - 120), start).join(" ") + " " + assigned.slice(0, at + anchor.length))} `
        : nearby;
      const castKey = (name: string) => resolveVisualEntities([name], input.bible.canonicalEntities)[0]?.id ?? normalizeEntityName(name);
      const conflicting = new Set(scene.castPresence.flatMap(entry =>
        scene.castPresence!.some(other => castKey(other.character) === castKey(entry.character) && other.status !== entry.status)
          ? [castKey(entry.character)] : []));
      const verified = scene.castPresence.filter(entry => {
        const excerpt = normalize(entry.evidence);
        if (excerpt && (entry.status === "present" ? throughAnchor : nearby).includes(` ${excerpt} `) &&
            !conflicting.has(castKey(entry.character))) return true;
        if (apply) warnings.push(`Scene ${index + 1}: ignored unsupported cast presence evidence for ${entry.character}.`);
        return false;
      });
      if (apply) scene.castPresence = verified;
      for (const entry of verified) {
        if (entry.status === "present") continue;
        const key = castKey(entry.character);
        const entity = input.bible.canonicalEntities.find(candidate => candidate.id === key);
        const removed = scene.characters.filter(name => castKey(name) === key);
        if (hasDepictedIdentityMention(scene.visualPrompt, [entry.character, ...removed, ...(entity ? allIdentityRenderings(entity) : [])])) {
          const message = `Artwork prompt includes ${entry.character}, marked ${entry.status}. Correct the cast or the artwork prompt before generating this scene.`;
          issues.push(`Scene ${index + 1}: ${message}`);
          if (apply) Object.assign(scene, { castPresenceReview: message });
        }
        if (apply) scene.characters = scene.characters.filter(name => castKey(name) !== key);
      }
    }
    return issues;
  };

  if (input.reviewDraft) {
    const draft = result.value.scenes;
    // Use the same boundaries as the persisted plan, including when the
    // planner omitted word indices or returned overlapping spans.
    const timing = draft.map(({ summary, visualPrompt, startSeconds, endSeconds, narrationStartWord, narrationEndWord, narrationAnchor }) => ({
      summary, visualPrompt, startSeconds, endSeconds, narrationAnchor,
      narrationStartWord: narrationStartWord ?? undefined, narrationEndWord: narrationEndWord ?? undefined,
    }));
    const spans = bindNarrationSpans(summary
      ? normalizeProductionSceneTiming(timing, input.durationSeconds)
      : normalizeSceneTiming(timing, input.durationSeconds, input.settings), input.narration);
    input.onPhase?.("review");
    const reviewSchema = baseSchema.extend({ scenes: baseSchema.shape.scenes.length(draft.length) });
    const requestReview = (boundaryCorrection = "", candidate = draft) => withRetry(() => provider.generateStructured({
      ...request,
      schema: reviewSchema,
      instructions: request.instructions + "\n" + sceneDraftReviewInstructions +
        `\nThe draft has exactly ${draft.length} scenes. Return exactly ${draft.length} scenes in the same order. Shift word boundaries between neighboring scenes as needed while keeping every scene slot.` + boundaryCorrection,
      input: request.input +
        "\n\nDRAFT SCENES TO REVIEW:\n" + JSON.stringify(candidate.map((scene, index) => ({
          ...scene,
          startSeconds: spans[index]!.startSeconds, endSeconds: spans[index]!.endSeconds,
          narrationStartWord: spans[index]!.narrationStartWord, narrationEndWord: spans[index]!.narrationEndWord,
          assignedNarration: spans[index]!.narrationText,
          copiedNarrationPrompt: isCopiedNarration(scene.visualPrompt),
          copiedNarrationSummary: isCopiedNarration(scene.summary),
          missingSeparationAnchors: missingSeparationAnchors({ ...scene, sequence: normalizeSequence(scene.sequence) }),
        }))),
    }), retry).catch((error: unknown) => {
      const validation = error instanceof ProviderError ? error.cause : error;
      if (!(validation instanceof z.ZodError) || !validation.issues.some(issue =>
        issue.path.length === 1 && issue.path[0] === "scenes" &&
        (issue.code === "too_small" || issue.code === "too_big") && issue.origin === "array")) throw error;
      return { value: undefined, usage: error instanceof ProviderError ? error.usage : undefined };
    });
    const validSpans = (scenes: typeof draft) => scenes.every((scene, index) =>
      scene.narrationStartWord === (index === 0 ? 0 : scenes[index - 1]!.narrationEndWord) &&
      scene.narrationEndWord != null && scene.narrationStartWord != null &&
      scene.narrationEndWord > scene.narrationStartWord &&
      (index === scenes.length - 1 ? scene.narrationEndWord === narrationWords.length : scene.narrationEndWord < narrationWords.length));
    const proposedSpans = (scenes: typeof draft) => scenes.some(scene => scene.narrationStartWord != null || scene.narrationEndWord != null);
    const requireAnchors = narrationWords.length >= draft.length * 12;
    const groundingIssues = (scenes: typeof draft) => sceneNarrationIssues(
      scenes.map((scene, index) => {
        const original = spans[index]!;
        const start = scene.narrationStartWord ?? original.narrationStartWord;
        const end = scene.narrationEndWord ?? original.narrationEndWord;
        return { ...scene, narrationStartWord: start, narrationEndWord: end, narrationText: narrationWords.slice(start, end).join(" ") };
      }), narrationWords.length, requireAnchors);
    const draftWithSpans = draft.map((scene, index) => ({
      ...scene, startSeconds: spans[index]!.startSeconds, endSeconds: spans[index]!.endSeconds,
      narrationStartWord: spans[index]!.narrationStartWord, narrationEndWord: spans[index]!.narrationEndWord,
    }));
    const draftIssues = groundingIssues(draftWithSpans);
    const normalizeReview = (value?: typeof result.value) => {
      const scenes = value && baseSchema.parse(value).scenes;
      return scenes?.length === draft.length ? scenes : undefined;
    };
    const recordUsage = (usage?: typeof result.usage) => {
      if (!usage) return;
      const initialUsage = result.usage ?? {};
      result.usage = { ...usage };
      for (const field of ["inputTokens", "outputTokens", "cachedTokens", "reasoningTokens", "cacheWriteTokens"] as const) {
        if (initialUsage[field] !== undefined || usage[field] !== undefined) {
          result.usage[field] = (initialUsage[field] ?? 0) + (usage[field] ?? 0);
        }
      }
    };
    const draftChecks = checkPlannedShots(draftWithSpans, narrationWords, false).warnings;
    const review = await requestReview(draftChecks.length ? `\nDRAFT CUT AND STATE CHECKS:\n${draftChecks.slice(0, 20).join("\n")}` : "");
    recordUsage(review.usage);
    let reviewed = normalizeReview(review.value);
    if (!reviewed) warnings.push(`Scene review returned a different scene count. Kept the ${draft.length}-scene draft.`);
    if (reviewed && requireAnchors && (!validSpans(reviewed) || groundingIssues(reviewed).length)) {
      const recovered = recoverNarrationSpans(reviewed, narrationWords);
      if (recovered && !groundingIssues(recovered).length) {
        reviewed = recovered;
        warnings.push("Rebound scene cuts to the reviewed narration anchors.");
      }
    }
    const invalidBoundaries = !!reviewed && proposedSpans(reviewed) && !validSpans(reviewed);
    const presenceIssues = checkPresence(reviewed ?? draftWithSpans);
    const reviewIssues = reviewed ? groundingIssues(reviewed) : draftIssues;
    if (invalidBoundaries || reviewIssues.length || presenceIssues.length) {
      // Lock the original spans only when they were internally valid and
      // grounded. A failed draft cannot become the fallback for another review.
      const lockDraft = invalidBoundaries && !requireAnchors && !draftIssues.length;
      const instruction = lockDraft
        ? "Keep every supplied draft word span exactly as provided. Improve each scene only within its assigned narration."
        : "Locate the quoted action evidence first. Reassign the word boundaries to include those actions, especially in the last scenes. Keep the scene count and return contiguous spans covering the entire narration. Each scene needs its own exact narrationAnchor. Avoid leaving only endings of sentences for later scene slots.";
      const notes = [
        invalidBoundaries || reviewIssues.length ? instruction : "Keep the existing valid narration spans.",
        ...reviewIssues.slice(0, 12), ...presenceIssues.slice(0, 12),
      ];
      const corrected = await requestReview(`\nCorrect the following validation issues in the existing scene slots:\n${notes.join("\n")}`, lockDraft ? draftWithSpans : reviewed ?? draftWithSpans);
      recordUsage(corrected.usage);
      const candidate = normalizeReview(corrected.value);
      const usable = candidate && requireAnchors && (!validSpans(candidate) || groundingIssues(candidate).length)
        ? recoverNarrationSpans(candidate, narrationWords) ?? candidate : candidate;
      const grounded = usable && validSpans(usable) && !groundingIssues(usable).length &&
        (!lockDraft || usable.every((scene, index) => scene.narrationStartWord === spans[index]!.narrationStartWord &&
          scene.narrationEndWord === spans[index]!.narrationEndWord)) ? usable : undefined;
      const initialGrounded = reviewed && validSpans(reviewed) && !reviewIssues.length ? reviewed : undefined;
      reviewed = grounded ?? (presenceIssues.length ? initialGrounded : undefined);
      if (!reviewed && draftIssues.length) {
        throw new Error(`Scene planning could not ground all ${draft.length} shots in the narration. ${(usable && groundingIssues(usable)[0]) || reviewIssues[0] || draftIssues[0]}`);
      }
      warnings.push(presenceIssues.length && reviewed ? (checkPresence(reviewed).length
        ? "Scene planning saved with cast conflicts requiring artwork review." : "Scene review reconciled conflicting cast evidence.") : lockDraft
        ? reviewed
          ? "Scene review returned invalid narration boundaries. Reviewed again using the original scene spans."
          : "Scene review returned invalid narration boundaries and could not preserve the original spans on retry. Kept the draft."
        : reviewed
          ? "Scene review corrected narration grounding and boundaries."
          : "Scene review could not correct its narration grounding. Kept the grounded draft.");
    }
    if (reviewed) {
      const validReviewedSpans = validSpans(reviewed);
      const summaryTiming = summary && validReviewedSpans && reviewed.some((scene, index) =>
        scene.narrationEndWord !== spans[index]!.narrationEndWord)
        ? timeNarrationScenes(spans.map((scene, index) => ({
          ...scene,
          narrationStartWord: reviewed[index]!.narrationStartWord!,
          narrationEndWord: reviewed[index]!.narrationEndWord!,
        })), input.durationSeconds).scenes
        : undefined;
      result.value.scenes = reviewed.map((scene, index) => ({
        ...scene,
        startSeconds: summaryTiming?.[index]?.startSeconds ?? draft[index]!.startSeconds,
        endSeconds: summaryTiming?.[index]?.endSeconds ?? draft[index]!.endSeconds,
        narrationStartWord: validReviewedSpans ? scene.narrationStartWord : draft[index]!.narrationStartWord,
        narrationEndWord: validReviewedSpans ? scene.narrationEndWord : draft[index]!.narrationEndWord,
      }));
    }

  }
  const planned = result.value.scenes;
  if (input.reviewDraft && planned.every((scene, index) => scene.narrationEndWord != null &&
      scene.narrationStartWord === (index ? planned[index - 1]!.narrationEndWord : 0)) &&
      planned.at(-1)?.narrationEndWord === narrationWords.length) {
    const checked = checkPlannedShots(planned, narrationWords, true);
    result.value.scenes = checked.scenes;
    warnings.push(...checked.warnings);
  } else {
    // A legacy or malformed response can still use inferred spans, but its
    // proposed cut cues and frame-state assertions were never verified.
    for (const scene of planned) {
      if (scene.cutCue || scene.checkedState?.length) warnings.push("Ignored unverified shot metadata because the plan did not provide complete narration spans.");
      scene.cutCue = null;
      scene.checkedState = null;
    }
  }
  if (input.reviewDraft) {
    const presenceIssues = checkPresence(result.value.scenes, true);
    warnings.push(...presenceIssues);
  }
  const copiedScene = result.value.scenes.findIndex(scene => isCopiedNarration(scene.visualPrompt));
  if (copiedScene >= 0) throw new Error(`Scene ${copiedScene + 1} still copies the narration into its image prompt. Scene review must replace it with direction for a single still.`);
  const copiedSummary = result.value.scenes.findIndex(scene => isCopiedNarration(scene.summary));
  if (copiedSummary >= 0) throw new Error(`Scene ${copiedSummary + 1} still copies the narration into its summary. Use a short description of the beat.`);
  const normalizedNarration = input.narration.replace(/\s+/g, " ").toLocaleLowerCase();
  for (const [index, scene] of result.value.scenes.entries()) {
    const sequence = normalizeSequence(scene.sequence);
    scene.sequence = sequence;
    if (missingSeparationAnchors({ ...scene, sequence })) warnings.push(`Scene ${index + 1}: anchor both sides of the stated gap to landmarks before artwork.`);
    if (scene.appearanceChapter && summary && !input.sourceChapters?.includes(scene.appearanceChapter)) throw new Error("Summary scene appearanceChapter must belong to its source chapters");
    if (!scene.creatureGroups) continue;
    const ids = new Set<string>();
    scene.creatureGroups = scene.creatureGroups.filter(group => {
      const entity = resolveVisualEntities([group.entity], input.bible.canonicalEntities)[0];
      if (!entity || resolveVisualEntityType(entity) !== "creature" || !group.excerpt.trim() || !normalizedNarration.includes(group.excerpt.replace(/\s+/g, " ").toLocaleLowerCase()) || ids.has(group.id)) return false;
      ids.add(group.id); return true;
    });
  }
  return { ...result, warnings };
}
export { SCENE_PLANNER_PROMPT_VERSION };
