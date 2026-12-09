import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { AlignmentObservation } from "../alignment/types.js";
import type { PronunciationRule } from "../domain/pronunciation-dictionary.js";

const sampleRate = 8000;
const fold = (text: string) => text.normalize("NFD").replace(/[\u0300\u0301\u0304\u030C]/gu, "").normalize("NFC").toLowerCase();
const words = (text: string) => fold(text).match(/[a-zü]+/gu) ?? [];

/** Map script positions to transcript words. Names with a spelling error use
 * the audio interval between the matched words immediately around the name. */
function matchScript(script: string[], heard: Array<string | undefined>) {
  const width = heard.length + 1;
  const scores = new Uint16Array((script.length + 1) * width);
  for (let i = script.length - 1; i >= 0; i--) {
    for (let j = heard.length - 1; j >= 0; j--) {
      const index = i * width + j;
      scores[index] = script[i] === heard[j]
        ? 1 + scores[index + width + 1]!
        : Math.max(scores[index + width]!, scores[index + 1]!);
    }
  }
  const matches = new Map<number, number>();
  let i = 0, j = 0;
  while (i < script.length && j < heard.length) {
    const index = i * width + j;
    if (script[i] === heard[j]) { matches.set(i++, j++); }
    else if (scores[index + width]! >= scores[index + 1]!) i++;
    else j++;
  }
  return matches;
}

function locateScript(observations: readonly AlignmentObservation[], expectedText: string) {
  const script = words(expectedText.replace(/\[[^\]\n]+\]/gu, " "));
  const aligned = observations.filter(word => Number.isFinite(word.start) && Number.isFinite(word.end) && word.end > word.start)
    .map(word => {
      const tokens = words(word.text);
      return { ...word, token: tokens.length === 1 ? tokens[0] : undefined };
    });
  if (!script.length || !aligned.length || script.length * aligned.length > 2_000_000) return undefined;
  const matches = matchScript(script, aligned.map(word => word.token));
  return { script, aligned, matches };
}

/** A shortened or repeated prefix is actionable only between the matching script
 * anchors. A different ASR spelling is left to the independent acoustic check. */
export function checkNameParts(names: readonly { name: string; parts: string[] }[], observations: readonly AlignmentObservation[], expectedText: string) {
  const context = locateScript(observations, expectedText);
  if (!context) return [];
  const { script, aligned, matches } = context;
  return names.flatMap(({ name, parts }) => {
    const spelling = words(name);
    const full = spelling.join("");
    if (parts.length < 2 || parts.join("") !== full) return [];
    return script.flatMap((_, occurrence) => {
      if (!spelling.every((part, offset) => part === script[occurrence + offset])) return [];
      const before = matches.get(occurrence - 1) ?? (occurrence === 0 ? -1 : undefined);
      const after = matches.get(occurrence + spelling.length) ?? (occurrence + spelling.length === script.length ? aligned.length : undefined);
      if (before === undefined || after === undefined || before < 0 && after === aligned.length || after <= before) return [];
      if ([aligned[before], aligned[after]].some(anchor => anchor && (anchor.confidence ?? 0) < .7)) return [];
      const window = aligned.slice(before + 1, after);
      if (window.some(word => !word.token || (word.confidence ?? 0) < .7)) return [];
      // An ASR gap long enough to contain speech is inconclusive.
      if (!window.length && (before < 0 || after === aligned.length ||
          aligned[after]!.start - aligned[before]!.end > .14)) return [];
      const heard = window.map(word => word.token).join("");
      const complete = heard === full;
      // Check ordered subsets at syllable boundaries. A respelling such as
      // "Xu Shu" is inconclusive rather than proof that a syllable was dropped.
      let positions = new Set([0]);
      for (const part of parts) {
        positions = new Set([...positions, ...[...positions].flatMap(offset =>
          heard.startsWith(part, offset) ? [offset + part.length] : [])]);
      }
      const shortened = !complete && positions.has(heard.length);
      const repeated = heard !== full && parts.slice(1).some((_, index) =>
        heard === parts.slice(0, index + 1).join("") + parts[index]!.repeat(parts.length - index - 1));
      return complete || shortened || repeated ? [{ name, occurrence, complete }] : [];
    });
  });
}

export function mandarinToneTargets(rules: readonly PronunciationRule[], observations: readonly AlignmentObservation[], expectedText: string) {
  const context = locateScript(observations, expectedText);
  if (!context) return [];
  const { script, aligned, matches } = context;
  return rules.flatMap(rule => {
    if (rule.alphabet !== "pinyin") return [];
    const spelling = words(rule.text);
    const syllables = rule.phonemes.split(/\s+/u);
    if (!spelling.length || spelling.join("") !== syllables.map(part => fold(part.slice(0, -1))).join("")) return [];
    const occurrences = script.flatMap((_, index) =>
      spelling.every((token, offset) => token === script[index + offset]) ? [index] : []);
    return occurrences.flatMap(index => {
      if (occurrences.some(other => other !== index && script[other - 1] === script[index - 1] &&
          script[other + spelling.length] === script[index + spelling.length])) return [];
      const first = matches.get(index);
      const exact = first !== undefined && spelling.every((_, offset) => matches.get(index + offset) === first + offset && (aligned[first + offset]?.confidence ?? 1) >= .65);
      const before = aligned[matches.get(index - 1) ?? -1];
      const after = aligned[matches.get(index + spelling.length) ?? -1];
      const anchored = before && after && (before.confidence ?? 1) >= .65 && (after.confidence ?? 1) >= .65;
      const start = exact && occurrences.length === 1 ? aligned[first]!.start : anchored ? before.end : undefined;
      const end = exact && occurrences.length === 1 ? aligned[first + spelling.length - 1]!.end : anchored ? after.start : undefined;
      if (start === undefined || end === undefined) return [];
      const duration = (end - start) / syllables.length;
      if (duration < .13 || duration > .55) return [];
      return syllables.flatMap((syllable, ordinal) => {
        const tone = Number(syllable.at(-1));
        if (![1, 2, 4].includes(tone)) return [];
        return [{ name: rule.text, syllable, tone, occurrence: index, ordinal, start: start + ordinal * duration, duration }];
      });
    });
  });
}

export function splitSpokenName(name: string, phonemes?: string) {
  return { name, parts: phonemes ? phonemes.split(/\s+/u).map(part => fold(part.slice(0, -1))) : words(name) };
}

function pitch(samples: Int16Array, center: number) {
  const size = 320;
  const start = center - size / 2;
  if (start < 0 || start + size >= samples.length) return undefined;
  const window = samples.subarray(start, start + size);
  const mean = window.reduce((sum, sample) => sum + sample, 0) / size;
  const signal = Float64Array.from(window, sample => sample - mean);
  if (signal.reduce((sum, x) => sum + x * x, 0) / size < 1600) return undefined;
  const correlations = Array.from({ length: 115 }, (_, lag) => {
    if (lag < 16) return 0;
    let sum = 0, left = 0, right = 0;
    for (let i = 0; i < size - lag; i++) {
      const a = signal[i]!, b = signal[i + lag]!;
      sum += a * b; left += a * a; right += b * b;
    }
    return sum / Math.sqrt(left * right);
  });
  const threshold = Math.max(.85, Math.max(...correlations) * .95);
  const lag = correlations.findIndex((value, i) => value >= threshold && value > (correlations[i - 1] ?? 0) && value >= (correlations[i + 1] ?? Infinity));
  return lag > 0 ? sampleRate / lag : undefined;
}

export function conflictingTone(tone: number, semitoneChanges: readonly number[]) {
  const rising = semitoneChanges.filter(change => change >= 4).length;
  const falling = semitoneChanges.filter(change => change <= -4).length;
  return tone === 1 ? rising >= 3 || falling >= 3 : tone === 2 ? falling >= 3 : tone === 4 && rising >= 3;
}

/** Conservative pitch check over transcript timestamps. Weak or mixed pitch evidence
 * leaves the original take eligible. This does not infer pronunciation from spelling. */
export async function checkMandarinTones(audioPath: string, rules: readonly PronunciationRule[], observations: readonly AlignmentObservation[], expectedText: string) {
  const targets = mandarinToneTargets(rules, observations, expectedText);
  if (!targets.length) return undefined;
  const { stdout } = await promisify(execFile)(process.env.FFMPEG_PATH || "ffmpeg",
    ["-v", "error", "-i", audioPath, "-ac", "1", "-ar", String(sampleRate), "-f", "s16le", "pipe:1"],
    { encoding: "buffer", maxBuffer: 16 * 1024 * 1024, timeout: 30_000 });
  const samples = new Int16Array(stdout.buffer, stdout.byteOffset, stdout.byteLength / 2);
  return assessMandarinPitch(samples, targets);
}

export function assessMandarinPitch(samples: Int16Array, targets: ReturnType<typeof mandarinToneTargets>) {
  const assessed = targets.flatMap(target => {
    const changes = [.14, .19, .24, .29].flatMap(fraction => {
      const measure = (offset: number) => pitch(samples, Math.round((target.start + target.duration * offset) * sampleRate));
      const early = measure(fraction), late = measure(fraction + .48);
      return early && late ? [12 * Math.log2(late / early)] : [];
    });
    return changes.length >= 3 ? [{ ...target, mismatch: conflictingTone(target.tone, changes) }] : [];
  });
  return assessed.length ? assessed : undefined;
}
