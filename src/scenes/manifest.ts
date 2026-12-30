import { retainShotChecks } from "./shot-checks.js";
import { alignmentAudioFingerprint, alignStoredChapter } from "../alignment/chapter-alignment.js";
import type { AlignmentConfig, AlignmentEngine } from "../alignment/types.js";
import { loadSceneChapterContext } from "./chapter-context.js";
import { sceneArtDirectionContext } from "../domain/art-direction.js";
import { bindSceneRoles, loadRoleAssignments, prepareRoleCastDraft } from "./role-cast.js";
import { activeIdentityReveals, loadIdentityReveals, scopeIdentityBible, showsHiddenIdentity, verifyNarrationReveal, verifySceneReveal, visualRevealWord } from "../story-bible/identity-reveals.js";
import { alignmentArtifactSchema } from "../alignment/types.js";
import { groupVisualSequences, normalizeSequence } from "./sequence.js";
import { bindNarrationSpans, neighboringNarration, sceneNarrationIssues, timeChapterNarrationScenes } from "./narration-spans.js";
import { NARRATIVE_APPEARANCE_POLICY, visualPlanningContext } from "../visual-canon/appearance-policy.js";
import { loadVisualProfiles } from "../visual-canon/profiles.js";
import { prepareCreatureForms } from "../visual-canon/creature-forms.js";
import { writeArtworkOutputManifest } from "../artwork/output-index-revision.js";
import { readFile } from "node:fs/promises";
import { resolveMasteredAudio } from "../audio/chapter-audio.js";
import { Chapter, chapterSchema } from "../domain/chapter.js";
import { Story } from "../domain/story.js";
import { StoryBible } from "../domain/story-bible.js";
import { LLMProvider } from "../llm/provider.js";
import { SceneError } from "../pipeline/errors.js";
import { atomicWriteJson } from "../storage/atomic-write.js";
import { storyPaths } from "../storage/paths.js";
import { readJsonIfExists, readTextIfExists } from "../storage/story-files.js";
import { inspectStageArtifact, stalePrerequisiteWarning } from "../studio/artifact-state.js";
import { fileFingerprint as streamedFileFingerprint } from "../utils/file-fingerprint.js";
import { rebuildStoryBibleBeforeChapter } from "../story-bible/rebuild.js";
import { retrieveRelevantContext } from "../story-bible/retrieval.js";
import { fingerprint } from "../utils/hash.js";
import { z } from "zod";
import { resolveVisualEntities } from "./identity.js";
import { sceneArtworkContentState, sceneEditableState, sceneEditState } from "./editable-state.js";
import { planScenes, SCENE_PLANNER_PROMPT_VERSION } from "./planner.js";
import { normalizeSceneTiming, pacingForSceneCount, validateSceneCoverage } from "./timing.js";
import { retimeScenesToDuration } from "./production.js";
import { planVisualScenes } from "./planner.js";
import { loadPromptReviewContext, reviewSceneImagePrompt, sceneRegenerationModeSchema, sceneRegenerationProposalSchema, sceneProposalSourceFingerprint, sceneVisualSnapshot, sceneVisualSnapshotSchema, type LoadSceneImagePromptContext } from "./regeneration.js";
import { SCENE_STILL_DIRECTION } from "./prompts.js";
import { loadStoryArtDirection, resolveActiveArtDirection } from "../visual-canon/art-direction.js";
import { Scene, SceneManifest, sceneManifestSchema, sceneSchema } from "./types.js";
import { loadVisualContinuityOverlay, normalizeVisualContinuityChange, persistChapterVisualContinuity, renderContinuityForPlanner, resolvePreviousVisualContinuity, visualContinuityOverlayFingerprint } from "../visual-canon/continuity.js";
import { buildSceneCanonPacket } from "./canon-packet.js";

export async function planStoredScenes(options: { root: string; story: Story; chapter: number; provider: LLMProvider; force?: boolean; targetSceneCount?: number; automaticPacing?: boolean; alignmentConfig?: AlignmentConfig; alignmentEngine?: AlignmentEngine; onPhase?: import("./planner.js").VisualPlanningInput["onPhase"]; replayCheckpointPath?: string }) {
  const paths = storyPaths(options.root, options.story.slug, options.chapter); const rawChapter = await readJsonIfExists<Chapter>(paths.chapterMeta); if (!rawChapter) throw new SceneError(`Chapter ${options.chapter} has no pipeline metadata`); const chapter = chapterSchema.parse(rawChapter);
  const narrationArtifact = await inspectStageArtifact(options.root, options.story.slug, options.chapter, "narration");
  if (narrationArtifact.availability === "missing") throw new SceneError(`Chapter ${options.chapter} narration is missing`);
  if (narrationArtifact.availability === "invalid") throw new SceneError(`Chapter ${options.chapter} narration exists but is invalid`);
  const resolved = await resolveMasteredAudio(options.root, options.story.slug, options.chapter, chapter).catch((error) => {
    throw new SceneError(error instanceof Error ? error.message : String(error), { cause: error });
  });
  chapter.audio = resolved.audio;
  const audioArtifact = await inspectStageArtifact(options.root, options.story.slug, options.chapter, "audioMastering");
  if (audioArtifact.availability !== "available" || !chapter.audio) throw new SceneError(`Chapter ${options.chapter} audio is not mastered`);
  const warnings: string[] = [];
  if (narrationArtifact.freshness === "stale") warnings.push(stalePrerequisiteWarning("narration"));
  if (audioArtifact.freshness === "stale") warnings.push(stalePrerequisiteWarning("audioMastering"));
  const audioDurationSeconds = chapter.audio.durationSeconds;
  const cachedRaw = await readJsonIfExists<SceneManifest>(paths.scenesManifest); const cached = cachedRaw ? sceneManifestSchema.safeParse(cachedRaw) : undefined;
  const savedSceneCount = cached?.success ? cached.data.scenes.filter(scene => !scene.disabled).length : 0;
  const targetSceneCount = options.targetSceneCount ?? (options.automaticPacing ? undefined : savedSceneCount || undefined);
  if (targetSceneCount !== undefined && (!Number.isInteger(targetSceneCount) || targetSceneCount < 1 || targetSceneCount > 100)) {
    throw new SceneError(`Chapter ${options.chapter}: enter a whole scene count between 1 and 100.`);
  }
  const pacing = pacingForSceneCount(options.story.scenes, audioDurationSeconds, targetSceneCount);

  const narration = (await readTextIfExists(paths.narration))!; const audioFileFingerprint = await streamedFileFingerprint(paths.audio);
  const allReveals = await loadIdentityReveals(options.root, options.story.slug);
  const reveals = activeIdentityReveals(allReveals, options.chapter);
  verifyNarrationReveal(narration, reveals, options.chapter);
  const fullBible = await rebuildStoryBibleBeforeChapter(options.root, options.story.slug, options.chapter + 1, { replayCheckpointPath: options.replayCheckpointPath });
  const planningBible = scopeIdentityBible(fullBible, reveals);
  const bible = retrieveRelevantContext(planningBible, narration, options.chapter + 1, { recentSummaryCount: options.story.context.recentChapterSummaries });
  const config = options.story.pipeline.scenePlanner;
  const boundaries = reveals.map(link => {
    const word = visualRevealWord(narration, link, options.chapter);
    return Number.isFinite(word)
      ? `Preserve ${link.personaName}'s opening appearance. The transformation begins at zero-based narration word ${word}. Start a separate scene at or after that word for the changed appearance.`
      : `Depict ${link.personaName} only as visibly described in this chapter. Preserve any mystery about the character.`;
  });
  const sceneCanon = [buildSceneCanonPacket(bible, narration, options.chapter), ...boundaries].filter(Boolean).join("\n") || undefined;
  const profiles = await loadVisualProfiles(options.root, options.story.slug);
  const lookOwners = planningBible.canonicalEntities.filter(entity => profiles[entity.id]?.appearanceEras?.some(era => era.sceneAliases?.length && era.startChapter <= options.chapter));
  const visualProfileContext = visualPlanningContext(profiles, { ...bible, canonicalEntities: [...lookOwners, ...bible.canonicalEntities.filter(entity => !lookOwners.some(owner => owner.id === entity.id))] }, options.chapter);
  const previousContinuity = await resolvePreviousVisualContinuity(options.root, options.story.slug, options.chapter); const continuityOverlay = await loadVisualContinuityOverlay(options.root, options.story.slug, options.chapter);
  const continuityInput = previousContinuity || continuityOverlay.entries.length ? fingerprint({ handoff: previousContinuity?.stateFingerprint ?? "none", overlay: visualContinuityOverlayFingerprint(continuityOverlay) }) : "none";
  const alignment = alignmentArtifactSchema.safeParse(await readJsonIfExists(paths.alignment));
  const currentAlignment = alignment.success && alignment.data.chapter === options.chapter && alignment.data.mode === "aligned" &&
    alignment.data.narrationFingerprint === fingerprint(narration) &&
    (alignment.data.audioFingerprint === audioFileFingerprint ||
      alignment.data.audioFingerprint === await alignmentAudioFingerprint(paths.audio)) ? alignment.data : undefined;
  let aligned = currentAlignment;
  if (!aligned && options.alignmentEngine && options.alignmentConfig) {
    const refreshed = await alignStoredChapter({ root: options.root, storySlug: options.story.slug, chapter: options.chapter,
      language: options.story.outputLanguage, config: options.alignmentConfig, engine: options.alignmentEngine });
    chapter.alignment = refreshed.chapter.alignment;
    chapter.stages.alignment = refreshed.chapter.stages.alignment;
    if (refreshed.artifact.mode === "aligned") aligned = refreshed.artifact;
    else if (refreshed.artifact.warning) warnings.push(refreshed.artifact.warning);
  }
  if (!aligned) warnings.push("Scene timing is estimated because current word alignment is unavailable.");
  const spokenTiming = aligned?.words.slice(0, 10000).map((word, index) => `${index}: ${word.start.toFixed(2)}-${word.end.toFixed(2)} ${word.text}`).join("\n");
  const roleAssignments = await loadRoleAssignments(options.root, options.story.slug);
  const visualDirectionContext = sceneArtDirectionContext(resolveActiveArtDirection(await loadStoryArtDirection(options.root, options.story.slug)));
  const chapterContext = await loadSceneChapterContext(options.root, options.story.slug, options.chapter);
  const inputFingerprint = scenePlanningFingerprint(fingerprint(narration), fingerprint({ ...(options.automaticPacing && options.targetSceneCount === undefined ? { automaticPacing: true } : {}), chapterContext, bible, visualProfileContext, visualDirectionContext, spokenTiming, alignmentTiming: aligned ? fingerprint(aligned.words) : undefined, sceneCanon, ...(allReveals.length ? { identityReveals: allReveals } : {}) }), audioFileFingerprint, options.story.scenes, config.provider, config.model, continuityInput, options.targetSceneCount);
  if (!options.force && cached?.success && cached.data.planningFingerprint === inputFingerprint && (options.targetSceneCount === undefined || cached.data.scenes.filter(scene => !scene.disabled).length === options.targetSceneCount) && chapter.stages.scenePlanning.status === "complete") {
    for (const scene of cached.data.scenes.filter(item => !item.disabled)) {
      const hidden = verifySceneReveal(scene, narration, allReveals, options.chapter, undefined, undefined, true, true);
      const entities = scopeIdentityBible(fullBible, hidden).canonicalEntities;
      const { unresolved } = bindSceneRoles(scene, entities, roleAssignments, options.chapter);
      if (unresolved.length) warnings.push(`${scene.id}: verify ${unresolved.join(", ")} in Continuity Review → Shared titles.`);
    }
    await persistChapterVisualContinuity({ root: options.root, slug: options.story.slug, chapter: options.chapter, manifest: cached.data });
    return { manifest: cached.data, reused: true, warnings };
  }
  const started = Date.now(); chapter.stages.scenePlanning = { status: "running", provider: config.provider, model: config.model, promptVersion: SCENE_PLANNER_PROMPT_VERSION, fingerprint: inputFingerprint, startedAt: new Date().toISOString() }; await persistChapter(paths.chapterMeta, chapter);
  try {
    const chapterTitle = chapter.translatedTitle ?? chapter.originalTitle;
    const sceneTitle = showsHiddenIdentity(chapterTitle ?? "", reveals) ? undefined : chapterTitle;
    const result = await planScenes(options.provider, config, { chapter: options.chapter, title: sceneTitle, narration, durationSeconds: audioDurationSeconds, bible, settings: pacing, targetSceneCount, chapterContext, onPhase: options.onPhase, subtitles: spokenTiming, visualProfileContext, visualDirectionContext, sceneCanon, requireNarrationSpans: Boolean(allReveals.length), visualContinuity: previousContinuity && !reveals.length ? renderContinuityForPlanner(previousContinuity.state) : undefined });
    warnings.push(...result.warnings);
    const timed = timeChapterNarrationScenes(bindNarrationSpans(normalizeSceneTiming(result.value.scenes.map((scene) => ({
      ...scene,
      sequence: normalizeSequence(scene.sequence),
      overrides: scene.appearanceChapter ? { appearanceChapter: scene.appearanceChapter, wardrobeOverrides: {} } : undefined,
      narrationStartWord: scene.narrationStartWord ?? undefined, narrationEndWord: scene.narrationEndWord ?? undefined,
      location: scene.location ?? undefined,
      creatureGroups: scene.creatureGroups ?? undefined,
      visualChanges: normalizeVisualContinuityChange(scene.visualChanges),
      entityIds: resolveVisualEntities(scene.characters, fullBible.canonicalEntities).map((e) => e.id),
    })), audioDurationSeconds, pacing), narration), audioDurationSeconds, pacing, aligned?.words, result.value.scenes.every(scene => scene.narrationStartWord != null && scene.narrationEndWord != null));
    const scenes = groupVisualSequences(timed.scenes);
    if (aligned && timed.timingMethod === "estimated") warnings.push("Scene timing is estimated because alignment does not cover the scene word spans.");
    if (allReveals.length) for (const scene of scenes) {
      const { entityIds: _unscopedIds, ...depiction } = scene;
      const hidden = verifySceneReveal(depiction, narration, allReveals, options.chapter, undefined, undefined, true);
      const castBible = scopeIdentityBible(fullBible, hidden);
      scene.entityIds = resolveVisualEntities(scene.characters, castBible.canonicalEntities).map(entity => entity.id);
    }
    for (const [index, scene] of scenes.entries()) {
      const hidden = verifySceneReveal(scene, narration, allReveals, options.chapter, undefined, undefined, true);
      const entities = scopeIdentityBible(fullBible, hidden).canonicalEntities;
      const draft = prepareRoleCastDraft(scene, entities);
      const roles = bindSceneRoles(scene, entities, roleAssignments, options.chapter);
      scenes[index] = { ...draft, entityIds: roles.scene.entityIds };
      if (roles.unresolved.length) warnings.push(`${scene.id}: verify ${roles.unresolved.join(", ")} in Continuity Review → Shared titles.`);
    }
    const previousById = new Map(cached?.success ? cached.data.scenes.map((scene) => [scene.id, scene]) : []);
    for (const scene of scenes) {
      const previous = previousById.get(scene.id);
      if (!previous) continue;
      scene.videoTreatment = previous.videoTreatment;
      if (fingerprint(sceneArtworkContentState(previous)) === fingerprint(sceneArtworkContentState(scene)) &&
          previous.narrationText === scene.narrationText) {
        scene.artwork = previous.artwork;
      } else {
        // A new beat needs new artwork, but its previous originals remain
        // versioned. Keep their numbers reserved for subsequent generation.
        scene.artwork.versions = previous.artwork.versions;
      }
    }
    validateSceneCoverage(scenes, audioDurationSeconds, timed.timingMethod === "aligned" ? undefined : pacing);
    await prepareCreatureForms(options.root, options.story.slug, fullBible, scenes, options.chapter); const now = new Date().toISOString(); const manifest = sceneManifestSchema.parse({ version: 1, chapter: options.chapter, durationSeconds: audioDurationSeconds, timingMethod: timed.timingMethod, planningWarnings: warnings.length ? warnings : undefined, planningFingerprint: inputFingerprint, planner: { provider: config.provider, model: config.model, promptVersion: SCENE_PLANNER_PROMPT_VERSION }, manualRevision: 0, manuallyEdited: false, createdAt: cached?.success ? cached.data.createdAt : now, updatedAt: now, scenes });
    await writeArtworkOutputManifest(options.root, options.story.slug, options.chapter, manifest); const outputFingerprint = await fileFingerprint(paths.scenesManifest); chapter.stages.scenePlanning = { ...chapter.stages.scenePlanning, status: "complete", outputFingerprint, completedAt: now, durationMs: Date.now() - started, usage: result.usage }; chapter.scenes = { total: scenes.length, generated: scenes.filter((scene) => scene.artwork.status === "complete").length, approved: scenes.filter((scene) => scene.artwork.review === "approved").length }; chapter.stages.artwork = { status: "pending" }; chapter.stages.video = { status: "pending" }; chapter.video = undefined; await persistChapter(paths.chapterMeta, chapter); await persistChapterVisualContinuity({ root: options.root, slug: options.story.slug, chapter: options.chapter, manifest }); return { manifest, reused: false, warnings };
  } catch (error) {
    const errMessage = error instanceof Error ? error.message : String(error);
    chapter.stages.scenePlanning = {
      ...chapter.stages.scenePlanning,
      status: "failed",
      durationMs: Date.now() - started,
      error: {
        message: errMessage,
        cause: (error as any)?.code ? `code=${(error as any).code}` : undefined,
      },
    };
    await persistChapter(paths.chapterMeta, chapter);
    throw new SceneError(`Chapter ${options.chapter} scene planning failed: ${errMessage}`, { cause: error });
  }
}

export async function updateStoredSceneManifest(options: {
  root: string; story: Story; chapter: number; scenes: unknown;
  narrationCorrection?: { expectedManifestFingerprint: string };
}) {
  const paths = storyPaths(options.root, options.story.slug, options.chapter); const raw = await readJsonIfExists<SceneManifest>(paths.scenesManifest); if (!raw) throw new SceneError(`Chapter ${options.chapter} has no scene plan`); const manifest = sceneManifestSchema.parse(raw);
  const previous = new Map(manifest.scenes.map((scene) => [scene.id, scene]));
  const incoming = z.array(z.looseObject({ id: z.string() })).min(1).max(100).parse(options.scenes)
    .map(scene => sceneSchema.parse({ ...scene, artwork: previous.get(scene.id)?.artwork }));
  const ids = new Set<string>();
  if (incoming.every((scene) => scene.disabled)) throw new SceneError("At least one scene must remain enabled");
  if (options.narrationCorrection) {
    if (fingerprint(raw) !== options.narrationCorrection.expectedManifestFingerprint) throw new SceneError("The scene plan changed before the narration correction could be saved.");
    if (incoming.length !== manifest.scenes.length || incoming.some((scene, index) =>
      scene.id !== manifest.scenes[index]?.id || Boolean(scene.disabled) !== Boolean(manifest.scenes[index].disabled))) {
      throw new SceneError("A narration correction must keep the existing scene slots and order.");
    }
    const narration = await readTextIfExists(paths.narration);
    if (!narration?.trim()) throw new SceneError("Current narration is required to correct scene boundaries.");
    const active = incoming.filter(scene => !scene.disabled);
    const bound = bindNarrationSpans(active, narration);
    if (bound.some((scene, index) => scene.narrationStartWord !== active[index]!.narrationStartWord ||
      scene.narrationEndWord !== active[index]!.narrationEndWord || scene.narrationText !== active[index]!.narrationText)) {
      throw new SceneError("The corrected word spans must cover the current narration exactly once.");
    }
    const issue = sceneNarrationIssues(bound, undefined, true)[0];
    if (issue) throw new SceneError(issue);
    validateSceneCoverage(active, manifest.durationSeconds);
  }
  const changedCharacters = incoming.some((scene) => { const before = previous.get(scene.id); return before && JSON.stringify(before.characters) !== JSON.stringify(scene.characters); });
  const canonicalEntities = changedCharacters
    ? (await rebuildStoryBibleBeforeChapter(options.root, options.story.slug, options.chapter + 1)).canonicalEntities
    : undefined;
  const scenes = incoming.map((incomingScene) => {
    const prior = previous.get(incomingScene.id);
    const scene = prior ? retainShotChecks(prior, incomingScene) : incomingScene;
    if (ids.has(scene.id) || (!previous.has(scene.id) && !(scene.disabled && !scene.summary && !scene.visualPrompt))) throw new SceneError("New scenes must be empty and disabled; scene IDs must be unique");
    ids.add(scene.id);
    const before = previous.get(scene.id) ?? scene;
    const entityIds = JSON.stringify(before.characters) !== JSON.stringify(scene.characters)
      ? resolveVisualEntities(scene.characters, canonicalEntities ?? []).map((entity) => entity.id)
      : before.entityIds ?? [];
    const sameShot = fingerprint(sceneArtworkContentState(before)) === fingerprint(sceneArtworkContentState({
      ...scene, entityIds,
      ...(options.narrationCorrection ? { startSeconds: before.startSeconds, endSeconds: before.endSeconds } : {}),
    }));
    const artwork = sameShot ? before.artwork : options.narrationCorrection
      ? { status: "pending" as const, review: "unreviewed" as const, versions: before.artwork.versions }
      : { ...before.artwork, status: "pending" as const, review: "unreviewed" as const };
    const next = { ...scene, entityIds, artwork };
    return next;
  });
  const active = scenes.filter((scene) => !scene.disabled);
  const presentationOnly = scenes.length === manifest.scenes.length && scenes.every((scene, index) => {
    const prior = manifest.scenes[index];
    if (!prior || prior.id !== scene.id) return false;
    const { videoTreatment: _oldTreatment, ...oldScene } = prior;
    const { videoTreatment: _newTreatment, ...newScene } = scene;
    return fingerprint(oldScene) === fingerprint(newScene);
  });
  if (presentationOnly) {
    const treatmentChanged = scenes.some((scene, index) => sceneEditFingerprint(scene) !== sceneEditFingerprint(manifest.scenes[index]!));
    const updated = sceneManifestSchema.parse({ ...manifest, scenes });
    await atomicWriteJson(paths.scenesManifest, updated);
    const rawChapter = await readJsonIfExists<Chapter>(paths.chapterMeta);
    if (rawChapter) {
      const chapter = chapterSchema.parse(rawChapter);
      if (chapter.stages.scenePlanning.status === "complete") chapter.stages.scenePlanning.outputFingerprint = await streamedFileFingerprint(paths.scenesManifest);
      if (treatmentChanged && chapter.stages.video.status === "complete") chapter.stages.video = { ...chapter.stages.video, status: "pending", staleReason: "Scene video treatment changed; render the video again." };
      await persistChapter(paths.chapterMeta, chapter);
    }
    return updated;
  }
  if (active.some((scene) => !scene.summary || !scene.visualPrompt)) throw new SceneError("Fill in the scene beat and image prompt before enabling a scene");
  const previousActive = manifest.scenes.filter(scene => !scene.disabled);
  const preserveTiming = active.length === previousActive.length && active.every((scene, index) => {
    const prior = previousActive[index]!;
    return scene.id === prior.id && scene.startSeconds === prior.startSeconds && scene.endSeconds === prior.endSeconds &&
      scene.narrationStartWord === prior.narrationStartWord && scene.narrationEndWord === prior.narrationEndWord;
  });
  const retimed = options.narrationCorrection || preserveTiming ? active : retimeScenesToDuration(active, manifest.durationSeconds, pacingForSceneCount(options.story.scenes, manifest.durationSeconds, active.length));
  await prepareCreatureForms(options.root, options.story.slug, await rebuildStoryBibleBeforeChapter(options.root, options.story.slug, options.chapter+1), scenes, options.chapter);

  const byId = new Map(retimed.map((scene) => [scene.id, scene]));
  const nextSceneNumber = Math.max(manifest.nextSceneNumber ?? 1, ...incoming.map((scene) => Number(scene.id.slice(6)) + 1));
  const updated = sceneManifestSchema.parse({ ...manifest, timingMethod: preserveTiming ? manifest.timingMethod : "estimated", manualTiming: !preserveTiming || (manifest.manualTiming ?? manifest.manuallyEdited), scenes: scenes.map((scene) => byId.get(scene.id) ?? scene), nextSceneNumber, manuallyEdited: true, manualRevision: manifest.manualRevision + 1, updatedAt: new Date().toISOString() }); await writeArtworkOutputManifest(options.root, options.story.slug, options.chapter, updated); await invalidateAfterSceneEdit(options.root, options.story.slug, options.chapter, paths.chapterMeta, updated, Boolean(options.narrationCorrection)); await persistChapterVisualContinuity({ root: options.root, slug: options.story.slug, chapter: options.chapter, manifest: updated }); return updated;
}

/** Persist one visual beat without accepting unrelated drafts or structural edits. */
export async function updateStoredScene(options: { root: string; story: Story; chapter: number; sceneId: string; scene: unknown; expectedFingerprint: string }) {
  const paths = storyPaths(options.root, options.story.slug, options.chapter);
  const raw = await readJsonIfExists<SceneManifest>(paths.scenesManifest);
  if (!raw) throw new SceneError(`Chapter ${options.chapter} has no scene plan`);
  const manifest = sceneManifestSchema.parse(raw);
  const index = manifest.scenes.findIndex((item) => item.id === options.sceneId);
  if (index < 0) throw new SceneError(`Scene ${options.sceneId} was not found`);
  const previous = manifest.scenes[index]!;
  if (sceneEditFingerprint(previous) !== options.expectedFingerprint) throw new SceneError("Scene changed since it was opened. Refresh before saving this scene.");
  // Dashboard drafts carry display-only artwork metadata. Preserve the complete
  // authored versions from storage and validate only the submitted scene edits.
  const draft = z.looseObject({ id: z.string() }).parse(options.scene);
  const input = sceneSchema.parse({ ...draft, artwork: previous.artwork });
  if (input.id !== options.sceneId) throw new SceneError("Scene ID cannot change during a single-scene edit");
  const replacement = sceneSchema.parse({
    ...previous,
    summary: input.summary, startSeconds: input.startSeconds, endSeconds: input.endSeconds,
    characters: input.characters, entityIds: previous.entityIds ?? [], location: input.location, locationEntityId: input.locationEntityId, visualPrompt: input.visualPrompt,
    importance: input.importance, disabled: input.disabled, direction: input.direction,
    overrides: input.overrides, visualChanges: input.visualChanges, creatureGroups: input.creatureGroups,
    videoTreatment: input.videoTreatment,
  });
  const scenes = manifest.scenes.map((item, position) => position === index ? replacement : item);
  return updateStoredSceneManifest({ ...options, scenes });
}

export async function previewStoredSceneRegeneration(options: { root: string; story: Story; chapter: number; sceneId: string; mode: unknown; provider: LLMProvider; loadReviewContext?: LoadSceneImagePromptContext }) {
  const mode = sceneRegenerationModeSchema.parse(options.mode);
  const paths = storyPaths(options.root, options.story.slug, options.chapter);
  const manifest = sceneManifestSchema.parse(await readJsonIfExists<SceneManifest>(paths.scenesManifest));
  const scene = manifest.scenes.find((item) => item.id === options.sceneId);
  if (!scene) throw new SceneError(`Scene ${options.sceneId} was not found`);
  const narration = await readTextIfExists(paths.narration);
  if (!narration?.trim()) throw new SceneError("Chapter narration is required to regenerate a scene");
  const config = options.story.pipeline.scenePlanner;
  const continuityOverlay = await loadVisualContinuityOverlay(options.root, options.story.slug, options.chapter);
  const continuityState = continuityOverlay.entries.find((entry) => entry.sceneId === scene.id);
  if (mode === "review_image_prompt") {
    const context = await loadPromptReviewContext(scene, options.loadReviewContext);
    return reviewSceneImagePrompt({ scene, provider: options.provider, config, context, continuityState });
  }
  const bible = await rebuildStoryBibleBeforeChapter(options.root, options.story.slug, options.chapter + 1);
  const context = retrieveRelevantContext(bible, narration, options.chapter + 1, { recentSummaryCount: options.story.context.recentChapterSummaries });
  const artDirection = await loadStoryArtDirection(options.root, options.story.slug);
  const current = sceneVisualSnapshot(scene);
  const visualDirectionContext = JSON.stringify({
    storyArtDirection: artDirection,
    visualProfiles: visualPlanningContext(await loadVisualProfiles(options.root, options.story.slug), context, options.chapter),
    direction: scene.direction, overrides: scene.overrides, creatureGroups: scene.creatureGroups, visualChanges: scene.visualChanges, continuityState,
  });
  let proposed: typeof current;
  if (mode === "image_prompt") {
    await options.provider.validateConfiguration();
    const result = await options.provider.generateStructured({ model: config.model,
      schemaName: "chapter_scene_image_prompt_proposal",
      schema: z.object({ visualPrompt: z.string().trim().min(1).max(8000) }).strict(),
      instructions: NARRATIVE_APPEARANCE_POLICY + "\n" + SCENE_STILL_DIRECTION + "\nRewrite only the image prompt for this saved chapter scene. Keep the visual beat, characters, location, importance, narration timing, identities, and saved art direction unchanged. Honor references, wardrobe, negative prompt, and continuity as editorial constraints. Return only visualPrompt.",
      input: JSON.stringify({ scene: current, visualDirectionContext, checkedState: scene.checkedState, sceneNarration: scene.narrationText ?? scene.summary, surroundingNarration: neighboringNarration(manifest.scenes, scene.id), canonicalEntities: context.canonicalEntities.map((entity) => ({ id: entity.id, name: entity.canonicalName, description: entity.description })) }),
    });
    proposed = { ...current, visualPrompt: result.value.visualPrompt };
  } else {
    const planned = await planVisualScenes(options.provider, config, {
      sourceType: "chapter", sourceId: String(options.chapter), sourceLabel: `CHAPTER ${options.chapter}: regenerate ${scene.id} only`,
      narration: scene.narrationText ?? scene.summary, durationSeconds: scene.endSeconds - scene.startSeconds,
      bible: context, settings: options.story.scenes, targetSceneCount: 1, visualDirectionContext,
    });
    if (planned.value.scenes.length !== 1) throw new SceneError("Individual scene regeneration must return exactly one scene");
    const next = planned.value.scenes[0]!;
    proposed = sceneVisualSnapshotSchema.parse({ creatureGroups: current.creatureGroups ?? next.creatureGroups ?? undefined, summary: next.summary, visualPrompt: next.visualPrompt, characters: next.characters,
      entityIds: resolveVisualEntities(next.characters, bible.canonicalEntities).map((entity) => entity.id), location: next.location ?? undefined, importance: next.importance });
  }
  return sceneRegenerationProposalSchema.parse({ sceneId: scene.id, mode, sourceFingerprint: sceneProposalSourceFingerprint(scene, continuityState), current, proposed, provider: config.provider, model: config.model });
}

export async function applyStoredSceneRegeneration(options: { root: string; story: Story; chapter: number; sceneId: string; proposal: unknown; loadReviewContext?: LoadSceneImagePromptContext }) {
  const proposal = sceneRegenerationProposalSchema.parse(options.proposal);
  if (proposal.sceneId !== options.sceneId) throw new SceneError("Proposal scene ID does not match the selected scene");
  const paths = storyPaths(options.root, options.story.slug, options.chapter);
  const manifest = sceneManifestSchema.parse(await readJsonIfExists<SceneManifest>(paths.scenesManifest));
  const scene = manifest.scenes.find((item) => item.id === options.sceneId);
  if (!scene) throw new SceneError(`Scene ${options.sceneId} was not found`);
  const continuityOverlay = await loadVisualContinuityOverlay(options.root, options.story.slug, options.chapter);
  const continuityState = continuityOverlay.entries.find((entry) => entry.sceneId === scene.id);
  const reviewContext = proposal.mode === "review_image_prompt" ? await loadPromptReviewContext(scene, options.loadReviewContext) : undefined;
  if (sceneProposalSourceFingerprint(scene, continuityState, reviewContext) !== proposal.sourceFingerprint) throw new SceneError("The scene or its artwork context changed since the proposal was generated. Generate a new proposal before applying it.");
  const proposed = proposal.mode === "full_visual_direction" ? proposal.proposed : { visualPrompt: proposal.proposed.visualPrompt };
  const replacement = sceneSchema.parse({ ...scene, ...proposed });
  return updateStoredScene({ ...options, scene: replacement, expectedFingerprint: sceneEditFingerprint(scene) });
}

export function scenePlanningFingerprint(narration: string, bible: string, audio: string | undefined, settings: Story["scenes"], provider: string, model: string, continuity = "none", targetSceneCount?: number) { return fingerprint({ narration, bible, audio, settings, provider, model, continuity, ...(targetSceneCount === undefined ? {} : { targetSceneCount }), promptVersion: SCENE_PLANNER_PROMPT_VERSION }); }
export function productionSceneFingerprint(plan: { scenes: Scene[]; [key: string]: unknown } | undefined) {
  if (!plan) return fingerprint(undefined);
  return fingerprint({ ...plan, updatedAt: undefined, scenes: plan.scenes.map(({ artwork, videoTreatment, ...scene }) => scene) });
}
export function sceneContentFingerprint(scene: Scene) { return fingerprint(sceneEditableState(scene)); }
export function sceneEditFingerprint(scene: Scene) { return fingerprint(sceneEditState(scene)); }
async function invalidateAfterSceneEdit(root: string, slug: string, chapterNumber: number, path: string, manifest: SceneManifest, narrationCorrected = false) {
  const raw = await readJsonIfExists<Chapter>(path); if (!raw) return;
  const chapter = chapterSchema.parse(raw);
  if (narrationCorrected && chapter.stages.scenePlanning.status === "complete") {
    chapter.stages.scenePlanning.outputFingerprint = await fileFingerprint(storyPaths(root, slug, chapterNumber).scenesManifest);
  }
  chapter.scenes = { total: manifest.scenes.length, generated: manifest.scenes.filter((scene) => scene.artwork.status === "complete").length, approved: manifest.scenes.filter((scene) => scene.artwork.review === "approved").length };
  const artwork = await inspectStageArtifact(root, slug, chapterNumber, "artwork");
  if (artwork.availability === "available") {
    chapter.stages.artwork = { ...chapter.stages.artwork, status: "complete", error: undefined, staleReason: undefined, completedAt: chapter.stages.artwork.completedAt ?? new Date().toISOString() };
  } else chapter.stages.artwork = { status: "pending" };
  chapter.stages.video = { status: "pending" }; chapter.video = undefined; await persistChapter(path, chapter);
}
async function fileFingerprint(path: string) { const data = await readFile(path); return fingerprint(data.toString("base64")); }
async function persistChapter(path: string, chapter: Chapter) { chapter.updatedAt = new Date().toISOString(); await atomicWriteJson(path, chapterSchema.parse(chapter)); }
