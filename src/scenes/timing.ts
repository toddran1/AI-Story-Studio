import { SceneError } from "../pipeline/errors.js";
import { Scene, SceneSettings } from "./types.js";

export function pacingForSceneCount(settings: SceneSettings, durationSeconds: number, count?: number): SceneSettings {
  if (count === undefined) return settings;
  const average = durationSeconds / count;
  return {
    ...settings,
    minimumDurationSeconds: Math.min(settings.minimumDurationSeconds, average),
    maximumDurationSeconds: Math.max(settings.maximumDurationSeconds, Math.ceil(average)),
    maximumScenesPerChapter: Math.max(settings.maximumScenesPerChapter, count),
  };
}

export function sceneCountBounds(durationSeconds: number, settings: SceneSettings) {
  return {
    minimum: Math.max(1, Math.ceil(durationSeconds / settings.maximumDurationSeconds)),
    maximum: Math.min(settings.maximumScenesPerChapter, Math.max(1, Math.floor(durationSeconds / settings.minimumDurationSeconds + 1e-9))),
  };
}

export function normalizeSceneTiming(raw: Array<Pick<Scene, "summary" | "startSeconds" | "endSeconds" | "visualPrompt"> & Partial<Omit<Scene, "id" | "artwork">>>, durationSeconds: number, settings: SceneSettings): Scene[] {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) throw new SceneError("Scene timing requires a positive chapter duration");
  if (!raw.length) throw new SceneError("Scene planner returned no scenes");
  const { minimum: minimumRequired, maximum: maximumUseful } = sceneCountBounds(durationSeconds, settings);
  if (minimumRequired > settings.maximumScenesPerChapter) throw new SceneError(`Chapter duration requires at least ${minimumRequired} scenes, above the configured maximum of ${settings.maximumScenesPerChapter}`);
  if (raw.length < minimumRequired) throw new SceneError(`Scene planner returned ${raw.length} scene(s), but at least ${minimumRequired} are required to stay within the ${settings.maximumDurationSeconds}-second maximum`);
  if (raw.length > maximumUseful) throw new SceneError("Scene plan contains too many beats for the configured minimum duration; adjust pacing or combine beats explicitly instead of discarding the ending");
  const selected = raw; const weights = selected.map((scene) => scene.narrationStartWord !== undefined && scene.narrationEndWord !== undefined ? Math.max(1, scene.narrationEndWord - scene.narrationStartWord) : Math.max(.1, scene.endSeconds - scene.startSeconds));
  const durations = boundedDurations(weights, durationSeconds, settings.minimumDurationSeconds, settings.maximumDurationSeconds); let cursor = 0;
  return selected.map((scene, index) => {
    const endSeconds = index === selected.length - 1 ? durationSeconds : Math.min(durationSeconds, cursor + durations[index]!);
    const result: Scene = {
      characters: [],
      importance: "standard",
      entityIds: [],
      ...scene,
      id: `scene-${String(index + 1).padStart(3, "0")}`,
      startSeconds: round(cursor),
      endSeconds: round(endSeconds),
      artwork: { status: "pending", review: "unreviewed", versions: [] },
    };
    cursor = endSeconds; return result;
  });
}

export function validateSceneCoverage(scenes: Scene[], durationSeconds: number, settings?: SceneSettings) {
  if (!scenes.length) throw new SceneError("A scene manifest must contain at least one scene");
  const tolerance = .02; if (Math.abs(scenes[0]!.startSeconds) > tolerance) throw new SceneError("The first scene must start at 0:00");
  for (let index = 0; index < scenes.length; index++) {
    const scene = scenes[index]!; if (scene.endSeconds <= scene.startSeconds) throw new SceneError(`${scene.id} has an invalid time range`);
    const sceneDuration = scene.endSeconds - scene.startSeconds;
    if (settings && scenes.length > 1 && sceneDuration < settings.minimumDurationSeconds - tolerance) throw new SceneError(`${scene.id} is shorter than the ${settings.minimumDurationSeconds}-second minimum`);
    if (settings && sceneDuration > settings.maximumDurationSeconds + tolerance) throw new SceneError(`${scene.id} exceeds the ${settings.maximumDurationSeconds}-second maximum`);
    if (index && Math.abs(scene.startSeconds - scenes[index - 1]!.endSeconds) > tolerance) throw new SceneError(`${scene.id} must begin where the previous scene ends`);
  }
  if (Math.abs(scenes.at(-1)!.endSeconds - durationSeconds) > tolerance) throw new SceneError("The final scene must end at the mastered chapter duration");
}

export function boundedDurations(weights: number[], totalDuration: number, minimum: number, maximum: number): number[] {
  if (weights.length === 1) return [totalDuration];
  if (weights.length * minimum > totalDuration + .001 || weights.length * maximum < totalDuration - .001) throw new SceneError("Scene count cannot satisfy the configured duration bounds");
  const durations = new Array<number>(weights.length).fill(0); const active = new Set(weights.map((_, index) => index)); let remaining = totalDuration;
  while (active.size) {
    const activeWeight = [...active].reduce((sum, index) => sum + weights[index]!, 0); let constrained = false;
    for (const index of active) {
      const proposed = remaining * weights[index]! / activeWeight;
      if (proposed < minimum) { durations[index] = minimum; remaining -= minimum; active.delete(index); constrained = true; break; }
      if (proposed > maximum) { durations[index] = maximum; remaining -= maximum; active.delete(index); constrained = true; break; }
    }
    if (!constrained) { for (const index of active) durations[index] = remaining * weights[index]! / activeWeight; break; }
  }
  return durations;
}
const round = (value: number) => Math.round(value * 1000) / 1000;

/** Recaps retain every semantic beat. Pacing is guidance, never a reason to
 * truncate the story's ending. Provider timings are estimates, not alignment. */
export function normalizeProductionSceneTiming(raw: Array<Pick<Scene, "summary" | "startSeconds" | "endSeconds" | "visualPrompt"> & Partial<Omit<Scene, "id" | "artwork">>>, durationSeconds: number): Scene[] {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0 || raw.length === 0 || raw.length > 100)
    throw new SceneError("Visual production requires a positive duration and 1–100 scenes");
  const weights = raw.map((scene) => Math.max(.1, scene.endSeconds - scene.startSeconds));
  const total = weights.reduce((sum, value) => sum + value, 0);
  let cursor = 0;
  const scenes = raw.map((scene, index) => {
    const end = index === raw.length - 1 ? durationSeconds : cursor + durationSeconds * weights[index]! / total;
    const result: Scene = {
      characters: [],
      importance: "standard",
      entityIds: [],
      ...scene,
      id: `scene-${String(index + 1).padStart(3, "0")}`,
      startSeconds: cursor,
      endSeconds: end,
      artwork: { status: "pending", review: "unreviewed", versions: [] },
    };
    cursor = end; return result;
  });
  validateSceneCoverage(scenes, durationSeconds);
  return scenes;
}
