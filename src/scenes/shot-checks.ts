import { checkedStateDetail } from "./checked-state-text.js";
import { fingerprint } from "../utils/hash.js";
import { tokenizeNarration } from "../alignment/quality.js";
import type { Scene } from "./types.js";

type Shot = Pick<Scene, "cutCue" | "checkedState" | "narrationAnchor"> & {
  narrationStartWord?: number | null;
  narrationEndWord?: number | null;
  location?: string | null;
  sequence?: { id: string } | null;
  visualChanges?: { transition?: string | null } | null;
};
const normalize = (word: string) => word.toLowerCase().replace(/’/g, "'").replace(/[^\p{L}\p{N}]+$/u, "");

export function checkPlannedShots<T extends Shot>(scenes: T[], words: string[], apply: boolean) {
  const warnings: string[] = [];
  const normalized = words.map(normalize);
  const find = (excerpt: string | null | undefined, start: number, end: number) => {
    if (!excerpt) return undefined;
    const tokens = tokenizeNarration(excerpt).map(normalize);
    if (!tokens.length) return undefined;
    let match: number | undefined;
    for (let index = start; index + tokens.length <= end; index++) {
      if (!tokens.every((token, offset) => token === normalized[index + offset])) continue;
      if (match !== undefined) return undefined;
      match = index;
    }
    return match === undefined ? undefined : { start: match, end: match + tokens.length };
  };
  const resolved = scenes.map(scene => ({ ...scene }));
  const anchors = scenes.map(scene => find(scene.narrationAnchor, scene.narrationStartWord ?? 0, scene.narrationEndWord ?? words.length));
  const state = new Map<string, NonNullable<Scene["checkedState"]>[number]>();
  for (const [index, shot] of resolved.entries()) {
    const original = scenes[index]!;
    const prior = resolved[index - 1];
    const label = `Scene ${index + 1}`;
    const anchor = anchors[index];
    let boundary = original.narrationStartWord;
    if (prior && anchor && anchors[index - 1] && boundary != null) {
      const lower = Math.max(anchors[index - 1]!.end, (prior.narrationStartWord ?? 0) + 1);
      const cue = find(shot.cutCue, lower, anchor.end);
      const sentence = (at: number) => /[.!?…。！？]$/u.test(words[at - 1] ?? "");
      const clause = (at: number) => sentence(at) || (
        /[,;:，；：]$/u.test(words[at - 1] ?? "") &&
        !/\p{N}[,，:]$/u.test(words[at - 1] ?? "") && !/^\p{N}/u.test(words[at] ?? ""));
      if (cue && cue.start <= anchor.start && clause(cue.start)) {
        boundary = cue.start;
      } else if (shot.cutCue || !sentence(boundary)) {
        // A fallback may delay a frame until a clean break, but must
        // not bring a reveal forward without a verified cue.
        const candidates = Array.from({ length: 12 }, (_, offset) => boundary! + 1 + offset)
          .filter(at => at >= lower && at <= anchor.start && sentence(at));
        if (!sentence(boundary) && candidates.length && apply) {
          boundary = candidates[0]!;
          warnings.push(`${label}: moved an unverified cut to a nearby sentence boundary.`);
        } else warnings.push(`${label}: verify the cut cue and spoken phrase boundary.`);
      }
      if (apply && boundary !== original.narrationStartWord) {
        prior.narrationEndWord = boundary;
        shot.narrationStartWord = boundary;
      }
      if (apply) shot.cutCue = cue?.start === boundary && clause(boundary) ? shot.cutCue
        : boundary !== original.narrationStartWord ? words.slice(boundary, Math.min(anchor.end, boundary + 5)).join(" ") : null;
    } else if (shot.cutCue) {
      if (prior) warnings.push(`${label}: cut cue could not be verified against both neighboring anchors.`);
      if (apply) shot.cutCue = null;
    }
    const sameSequence = shot.sequence?.id ? shot.sequence.id === prior?.sequence?.id
      : !prior?.sequence?.id && Boolean(shot.location && shot.location === prior?.location);
    if (!sameSequence ||
        (shot.visualChanges?.transition && shot.visualChanges.transition !== "continuous")) state.clear();
    const seen = new Set<string>();
    for (const fact of shot.checkedState ?? []) {
      const key = fact.key.toLowerCase();
      const earlier = state.get(key);
      // Changing a carried exclusion requires new evidence in this shot.
      const minEvidence = earlier && earlier.visibility !== fact.visibility ? boundary ?? 0 : 0;
      if (seen.has(key) || !anchor || !find(fact.evidence, minEvidence, anchor.end)) {
        warnings.push(`${label}: unchecked state "${fact.detail}" has duplicate or unsupported evidence.`);
        continue;
      }
      seen.add(key);
      state.set(key, { ...fact, detail: checkedStateDetail(fact.visibility, fact.detail) });
    }
    if (apply) {
      const checked = [...state].filter(([key]) => seen.has(key)).map(([, fact]) => fact);
      const carried = [...state].filter(([key, fact]) => !seen.has(key) && fact.visibility === "forbidden").map(([, fact]) => fact);
      const frameFacts = [...checked, ...carried.slice(0, 8 - checked.length)];
      if (checked.length + carried.length > 8) warnings.push(`${label}: checked state exceeded the frame limit; review remaining exclusions.`);
      shot.checkedState = frameFacts.length ? frameFacts : null;
    }
  }
  return { scenes: resolved, warnings };
}

/** Manual timing and prompt edits can keep checked facts about the same beat.
 * Changes to the prompt or underlying depiction require fresh evidence. */
export function retainShotChecks(previous: Scene, edited: Scene): Scene {
  const sameCut = previous.narrationStartWord === edited.narrationStartWord;
  const sameDepiction = sameCut && previous.narrationEndWord === edited.narrationEndWord &&
    previous.narrationAnchor === edited.narrationAnchor && previous.narrationText === edited.narrationText &&
    previous.summary === edited.summary && previous.visualPrompt === edited.visualPrompt &&
    previous.location === edited.location && fingerprint(previous.direction ?? null) === fingerprint(edited.direction ?? null) &&
    fingerprint([previous.characters, previous.sequence, previous.visualChanges, previous.creatureGroups, previous.overrides]) ===
    fingerprint([edited.characters, edited.sequence, edited.visualChanges, edited.creatureGroups, edited.overrides]);
  return {
    ...edited,
    cutCue: sameCut ? previous.cutCue : undefined,
    checkedState: sameDepiction ? previous.checkedState : undefined,
    castPresence: sameDepiction ? previous.castPresence : undefined,
    castPresenceReview: previous.visualPrompt === edited.visualPrompt &&
      previous.overrides?.customVisualPrompt === edited.overrides?.customVisualPrompt
      ? previous.castPresenceReview : undefined,
    requiredText: sameDepiction ? previous.requiredText : undefined,
  };
}
