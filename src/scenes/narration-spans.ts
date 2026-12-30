import type { Scene } from "./types.js";
import type { AlignedWord } from "../alignment/types.js";
import { tokenizeNarration } from "../alignment/quality.js";
import { boundedDurations, validateSceneCoverage } from "./timing.js";

type NarrationSpan = {
  id?: string; startSeconds: number; endSeconds: number;
  narrationStartWord?: number | null; narrationEndWord?: number | null;
  narrationText?: string; narrationAnchor?: string | null;
};

const comparisonWords = (text: string) => tokenizeNarration(text).map(word =>
  word.toLowerCase().replace(/’/g, "'").replace(/[^\p{L}\p{N}]+$/u, ""));

export function neighboringNarration(scenes: readonly (NarrationSpan & { disabled?: boolean })[], sceneId: string) {
  const enabled = scenes.filter(scene => !scene.disabled || scene.id === sceneId);
  const index = enabled.findIndex(scene => scene.id === sceneId);
  if (index < 0) return undefined;
  return {
    before: enabled[index - 1]?.narrationText?.slice(-1200),
    selectedAnchor: enabled[index]?.narrationAnchor,
    after: enabled[index + 1]?.narrationText?.slice(0, 1200),
  };
}

/** Use only the lead-in and the selected instant. Ambiguous or legacy anchors
 * leave the saved shot direction as the sole description of the beat. */
export function artworkNarrationExcerpt(scene: NarrationSpan): string | undefined {
  if (!scene.narrationText || !scene.narrationAnchor) return undefined;
  const words = tokenizeNarration(scene.narrationText);
  const normalized = comparisonWords(scene.narrationText);
  const anchor = comparisonWords(scene.narrationAnchor);
  if (!anchor.length) return undefined;
  const matches = normalized.flatMap((word, index) =>
    word === anchor[0] && anchor.every((part, offset) => normalized[index + offset] === part) ? [index] : []);
  if (matches.length !== 1) return undefined;

  const anchorStart = matches[0]!;
  const earliest = Math.max(0, anchorStart - 60);
  let start = anchorStart;
  let sentenceEnds = 0;
  while (start > earliest) {
    if (/[.!?…。！？]$/u.test(words[start - 1]!) && ++sentenceEnds === 3) break;
    start--;
  }
  return words.slice(start, anchorStart + anchor.length).join(" ");
}

export function sceneNarrationIssues(scenes: readonly NarrationSpan[], narrationWords?: number, requireAnchors = false) {
  const assigned = scenes.map(scene => (scene.narrationEndWord ?? 0) - (scene.narrationStartWord ?? 0));
  const total = narrationWords ?? assigned.reduce((sum, count) => sum + Math.max(0, count), 0);
  const typicalSpan = total / scenes.length;
  const duration = scenes.at(-1)?.endSeconds ?? 0;
  const expectedWordsPerSecond = duration ? total / duration : 0;
  return scenes.flatMap((scene, index) => {
    const label = scene.id ?? `Scene ${index + 1}`;
    const count = assigned[index]!;
    // Permit genuinely brief cues. Reject multiple seconds assigned to a
    // couple of words when the narration and neighboring shots establish a
    // much denser speech rate.
    if (count > 0 && count <= Math.max(2, Math.floor(typicalSpan * 0.12)) &&
        typicalSpan >= 12 && (scene.endSeconds - scene.startSeconds) * expectedWordsPerSecond >= count * 5) {
      return [`${label} assigns ${count} narration words to ${(scene.endSeconds - scene.startSeconds).toFixed(1)} seconds. Reassign the surrounding beats before generating artwork.`];
    }
    if (!scene.narrationAnchor && (!requireAnchors || count < 6)) return [];
    const excerpt = comparisonWords(scene.narrationAnchor ?? "").join(" ");
    const assignedText = ` ${comparisonWords(scene.narrationText ?? "").join(" ")} `;
    return excerpt && (!requireAnchors || excerpt.split(" ").length >= 3) && assignedText.includes(` ${excerpt} `)
      ? [] : [`${label} needs an exact narration excerpt for the depicted action within its assigned words.`];
  });
}

/** Rebind unique, chronological exact excerpts without changing the depicted beats. */
export function recoverNarrationSpans<T extends { narrationAnchor?: string | null; narrationEndWord?: number | null }>(
  scenes: T[], words: string[],
) {
  const normalized = comparisonWords(words.join(" "));
  if (normalized.length !== words.length) return undefined;
  const anchors: Array<{ start: number; end: number }> = [];
  for (const scene of scenes) {
    const anchor = comparisonWords(scene.narrationAnchor ?? "");
    if (anchor.length < 3) return undefined;
    const matches = normalized.flatMap((word, index) =>
      word === anchor[0] && anchor.every((part, offset) => normalized[index + offset] === part) ? [index] : []);
    if (matches.length !== 1 || matches[0]! < (anchors.at(-1)?.end ?? 0)) return undefined;
    anchors.push({ start: matches[0]!, end: matches[0]! + anchor.length });
  }
  const cuts = anchors.slice(1).map((next, index) => {
    const earliest = anchors[index]!.end;
    const latest = next.start;
    const proposed = Math.max(earliest, Math.min(latest, scenes[index]!.narrationEndWord ?? latest));
    const sentenceCuts = words.slice(earliest - 1, latest).flatMap((word, offset) =>
      /[.!?…。！？]$/u.test(word) ? [earliest + offset] : []);
    return sentenceCuts.sort((a, b) => Math.abs(a - proposed) - Math.abs(b - proposed))[0] ?? proposed;
  });
  return scenes.map((scene, index) => ({ ...scene, narrationStartWord: cuts[index - 1] ?? 0, narrationEndWord: cuts[index] ?? words.length }));
}

export function bindNarrationSpans(scenes: Scene[], narration: string) {
  const words = tokenizeNarration(narration);
  if (words.length < scenes.length) throw new Error("Scene count exceeds narration word count");
  const supplied = scenes.every((scene) => scene.narrationStartWord !== undefined && scene.narrationEndWord !== undefined);
  let cursor = 0;
  return scenes.map((scene, index) => {
    const remaining = scenes.length - index - 1;
    // Supplied LLM spans are normalized to a contiguous cover: starts continue
    // where the previous scene ended (absorbing gaps/overlaps), ends are
    // preserved as the beat boundaries but clamped to leave one word per
    // remaining scene.
    const start = cursor;
    const end = supplied
      ? index === scenes.length - 1
        ? words.length
        : Math.max(start + 1, Math.min(scene.narrationEndWord!, words.length - remaining))
      : index === scenes.length - 1 ? words.length :
        Math.max(start + 1, Math.min(words.length - remaining, Math.round(scene.endSeconds / scenes.at(-1)!.endSeconds * words.length)));
    if (start !== cursor || end <= start || end > words.length)
      throw new Error("Scene narration spans must cover all narration words in order without gaps");
    cursor = end;
    return { ...scene, narrationStartWord: start, narrationEndWord: end, narrationText: words.slice(start, end).join(" ") };
  });
}

export function timeNarrationScenes(scenes: Scene[], duration: number, words?: AlignedWord[]) {
  const active = scenes.filter((scene) => !scene.disabled);
  if (!active.length) throw new Error("Keep at least one scene enabled");
  const lastWord = scenes.at(-1)?.narrationEndWord ?? active.at(-1)?.narrationEndWord;
  if (!lastWord) throw new Error("Scene narration spans are missing");
  // The aligner accepts up to 250 ms of tail overhang. Only interior cuts
  // inside the mastered audio are used, and the last frame ends with the audio.
  let previousCut = 0;
  const usable = words?.length === lastWord &&
    words.every((word, index) => word.end > word.start && word.end <= duration + 0.25 && (!index || word.start >= words[index - 1]!.end)) &&
    active.slice(1).every(scene => {
      const cut = words[scene.narrationStartWord!]?.start;
      if (cut === undefined || !(cut > previousCut && cut < duration)) return false;
      previousCut = cut;
      return true;
    });
  // Estimated word timing can leave the final visual beat on screen for a
  // fraction of a second. Keep every scene visible for a useful minimum while
  // still ending exactly with the mastered audio.
  const estimatedDurations = usable ? undefined : boundedDurations(
    active.map((scene, index) => Math.max(1, (active[index + 1]?.narrationStartWord ?? lastWord) - scene.narrationStartWord!)),
    duration, Math.min(2, duration / active.length), duration);
  let cursor = 0;
  const timed = active.map((scene, index) => {
    const next = active[index + 1];
    const end = next ? usable ? words![next.narrationStartWord!]!.start : cursor + estimatedDurations![index]! : duration;
    if (end <= cursor) throw new Error("Scene alignment produced an empty time range; recheck the narration spans");
    const result = { ...scene, startSeconds: cursor, endSeconds: end }; cursor = end; return result;
  });
  validateSceneCoverage(timed, duration);
  return { scenes: timed, timingMethod: usable ? "aligned" as const : "estimated" as const };
}

/** Chapter stills follow spoken beat boundaries when a current alignment is
 * available. Fall back to bounded word-weighted pacing, never stale timings. */
export function timeChapterNarrationScenes(scenes: Scene[], duration: number, settings: import("./types.js").SceneSettings, words?: AlignedWord[], preferWordWeights = true) {
  const timed = timeNarrationScenes(scenes, duration, words);
  if (timed.timingMethod === "aligned") return timed;
  if (!preferWordWeights) return { scenes, timingMethod: "estimated" as const };
  const durations = boundedDurations(scenes.map(s => Math.max(1,(s.narrationEndWord ?? 1)-(s.narrationStartWord ?? 0))),duration,Math.min(duration,settings.minimumDurationSeconds),settings.maximumDurationSeconds);
  let cursor=0;
  const estimated = scenes.map((scene,index) => { const start=cursor; cursor=index===scenes.length-1?duration:cursor+durations[index]!; return { ...scene,startSeconds:Math.round(start * 1000) / 1000,endSeconds:Math.round(cursor * 1000) / 1000 }; });
  return { scenes: estimated, timingMethod: "estimated" as const };
}
