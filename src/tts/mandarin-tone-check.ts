import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { AlignmentObservation } from "../alignment/types.js";
import type { PronunciationRule } from "../domain/pronunciation-dictionary.js";

const sampleRate = 8000;
const fold = (text: string) => text.normalize("NFD").replace(/[\u0300\u0301\u0304\u030C]/gu, "").normalize("NFC").toLowerCase();
const words = (text: string) => fold(text).match(/[a-zü]+/gu) ?? [];

export function mandarinToneTargets(rules: readonly PronunciationRule[], observations: readonly AlignmentObservation[]) {
  const aligned = observations.map(word => {
    const tokens = words(word.text);
    return { ...word, token: tokens.length === 1 ? tokens[0] : undefined };
  });
  return rules.flatMap(rule => {
    if (rule.alphabet !== "pinyin") return [];
    const spelling = words(rule.text);
    const syllables = rule.phonemes.split(/\s+/u);
    if (!spelling.length || spelling.join("") !== syllables.map(part => fold(part.slice(0, -1))).join("")) return [];
    return aligned.flatMap((_, index) => {
      const match = aligned.slice(index, index + spelling.length);
      if (!spelling.every((token, i) => token === match[i]?.token)) return [];
      let next = 0;
      return match.flatMap(word => {
        const startIndex = next;
        let length = 0;
        while (next < syllables.length && length < word.token!.length) length += fold(syllables[next++]!.slice(0, -1)).length;
        if (length !== word.token!.length || (word.confidence ?? 1) < .65) return [];
        const count = next - startIndex;
        const duration = (word.end - word.start) / count;
        if (duration < .14 || duration > .65) return [];
        return syllables.slice(startIndex, next).flatMap((syllable, i) => {
          const tone = Number(syllable.at(-1));
          // Third-tone sandhi and neutral tones need more context than word timestamps supply.
          if (![1, 2, 4].includes(tone)) return [];
          return [{ name: rule.text, syllable, tone, start: word.start + i * duration, duration }];
        });
      });
    });
  });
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
export async function checkMandarinTones(audioPath: string, rules: readonly PronunciationRule[], observations: readonly AlignmentObservation[]) {
  const targets = mandarinToneTargets(rules, observations);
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
