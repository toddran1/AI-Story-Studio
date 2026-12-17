import { checkMandarinTones, checkNameParts } from "./mandarin-tone-check.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AlignmentObservation } from "../alignment/types.js";
import { FfmpegTools } from "../audio/ffmpeg.js";
import { atomicWrite } from "../storage/atomic-write.js";
import { fingerprint } from "../utils/hash.js";
import { logger } from "../utils/logger.js";
import { FISH_S2_CONTROL_CUES, isFishS2Model } from "./fish/control-cues.js";
import type { TTSProvider } from "./provider.js";
import { type TTSRequest, type TTSResult, type TtsQualityProgress, safeProgress } from "./types.js";
import { scanVocalizations } from "./vocalizations.js";
import { splitOpeningSentenceForTTSRepair } from "./split-text.js";
import { normalizeNumericRanges, normalizeSpokenIntegers } from "./speech-normalization.js";

export const TTS_QUALITY_GUARD_VERSION = "tts-quality-guard-v3";

export type { TtsQualityProgress };
export * from "./quality-schema.js";
import type { TtsQualityMetrics, TtsQualityIssue, TtsSegmentQuality, TtsQualitySummaryStatus, TtsQualityAttempt } from "./quality-schema.js";

/** Verifies generated speech by transcribing it. Implementations must reject on
 * unreadable input rather than returning an empty transcription. */
export interface SpeechTranscriber {
  readonly name: string;
  validateConfiguration(): Promise<void>;
  transcribe(request: { audioPath: string; language: string }): Promise<AlignmentObservation[]>;
}

export type QualityThresholds = {
  passScore: number;
  missingRatio: number;
  unexpectedRatio: number;
  unexpectedAbsoluteTokens: number;
  unexpectedRunTokens: number;
  segmentStartExpectedTokens: number;
  segmentStartMinimumMatches: number;
  /** Small absolute ASR slips at or below this token count are always tolerated. */
  toleratedTokenMistakes: number;
  repetitionRatio: number;
  truncationSuffixRatio: number;
  expectedWordsPerSecond: number;
  durationRatioLow: number;
  durationRatioHigh: number;
  silenceGapSeconds: number;
  gibberishConfidence: number;
  gibberishRatio: number;
};

export const defaultQualityThresholds: QualityThresholds = {
  passScore: 0.9, missingRatio: 0.1, unexpectedRatio: 0.05, unexpectedAbsoluteTokens: 2, unexpectedRunTokens: 3,
  segmentStartExpectedTokens: 6, segmentStartMinimumMatches: 4, toleratedTokenMistakes: 1,
  repetitionRatio: 0.05, truncationSuffixRatio: 0.2, expectedWordsPerSecond: 3,
  durationRatioLow: 0.4, durationRatioHigh: 2.5, silenceGapSeconds: 6,
  gibberishConfidence: 0.5, gibberishRatio: 0.2,
};

export type CompareOptions = {
  thresholds?: Partial<QualityThresholds>;
  /** True when the expected speech intentionally contains rendered vocalizations. */
  expectedVocalizations?: boolean;
  authorizedVocalizations?: ReadonlySet<string>;
  /** Active pronunciation custom/phonetic renderings: either form may be transcribed. */
  toleratedTerms?: Array<{ surface: string; spoken: string }>;
  durationSeconds?: number;
};

export type SpokenComparison = { score: number; metrics: TtsQualityMetrics; issues: TtsQualityIssue[];
  diagnostics: { firstExpectedTokens: string[]; firstTranscribedTokens: string[]; segmentStartMatchRatio: number; unexpectedCount: number; unexpectedRun: number; unexpectedVocalization?: string } };

/** Retry sampling policy: the neutral control is delivery intensity; the Fish
 * adapter alone maps intensity to sampling parameters. Attempt 1 keeps the
 * configured delivery, attempt 2 steps one level more conservative, attempt 3+
 * synthesizes with no delivery direction. */
export function deliveryIntensityForAttempt(configured: TTSRequest["deliveryIntensity"], attempt: number): NonNullable<TTSRequest["deliveryIntensity"]> {
  const base = configured ?? "restrained";
  if (attempt <= 1) return base;
  if (attempt === 2) return base === "expressive" ? "restrained" : "none";
  return "none";
}

const contractions: Array<[RegExp, string]> = [
  [/can't\b/g, "cannot"], [/won't\b/g, "will not"], [/(\w+)n't\b/g, "$1 not"],
  [/'re\b/g, " are"], [/'ve\b/g, " have"], [/'ll\b/g, " will"], [/'m\b/g, " am"], [/'d\b/g, " would"], [/'s\b/g, " is"],
];

const numberWords = new Map([["zero", 0], ["one", 1], ["two", 2], ["three", 3], ["four", 4], ["five", 5], ["six", 6], ["seven", 7], ["eight", 8], ["nine", 9], ["ten", 10],
  ["eleven", 11], ["twelve", 12], ["thirteen", 13], ["fourteen", 14], ["fifteen", 15], ["sixteen", 16], ["seventeen", 17], ["eighteen", 18], ["nineteen", 19], ["twenty", 20],
  ["thirty", 30], ["forty", 40], ["fifty", 50], ["sixty", 60], ["seventy", 70], ["eighty", 80], ["ninety", 90]]);
const wordsToNumber = new Map([...numberWords.entries()].map(([word, value]) => [value, word]));

function numberToWords(value: number): string[] {
  if (value < 0 || value > 99 || !Number.isInteger(value)) return [String(value)];
  if (value <= 20) return [wordsToNumber.get(value)!];
  const tens = Math.floor(value / 10) * 10; const rest = value % 10;
  return rest ? [wordsToNumber.get(tens)!, wordsToNumber.get(rest)!] : [wordsToNumber.get(tens)!];
}

const fishControlCueSet = new Set<string>(FISH_S2_CONTROL_CUES);

export function isKnownFishControlCue(cue: string): boolean {
  return fishControlCueSet.has(cue.trim().toLowerCase());
}

export function hasFishControlCues(text: string): boolean {
  return /\[([^\]]+)\]/.test(text) && Array.from(text.matchAll(/\[([^\]]+)\]/g)).some((m) => isKnownFishControlCue(m[1]!));
}

function authorizedVocalizations(text: string): Set<string> {
  const allowed = new Set<string>();
  for (const match of text.matchAll(/\[([^\]]+)\]/g)) {
    const cue = match[1]!.toLowerCase();
    if (cue === "laugh" || cue === "laughing" || cue === "chuckle") allowed.add("laughter");
    if (cue === "clears throat" || cue === "cough") allowed.add("throat clear");
    if (cue === "gasp") allowed.add("gasp");
    if (cue === "sigh") allowed.add("sigh");
  }
  for (const item of scanVocalizations(text)) {
    if (item.vocalization === "laugh" || item.vocalization === "chuckle") allowed.add("laughter");
    if (item.vocalization === "throat_clear") allowed.add("throat clear");
    if (item.vocalization === "gasp") allowed.add("gasp");
    if (item.vocalization === "sigh") allowed.add("sigh");
    if (item.vocalization === "groan") allowed.add("groan");
  }
  return allowed;
}

/** Normalizes both sides the same way: lowercase, contraction expansion,
 * punctuation stripped, digit tokens expanded to number words.
 * Strips speaker syntax (<|speaker:\d+|>) and known Fish S2 control cues in brackets.
 * Preserves ordinary bracketed words like [REDACTED] and parenthesized phrases like (Variant Two). */
export function tokenizeSpoken(text: string): string[] {
  let normalized = text.replace(/<\|speaker:\d+\|>/g, " ");
  normalized = normalized.replace(/\[([^\]]+)\]/g, (_, cue: string) => {
    return isKnownFishControlCue(cue) ? " " : ` ${cue} `;
  });
  normalized = normalizeSpokenIntegers(normalized).toLocaleLowerCase();
  for (const [pattern, replacement] of contractions) normalized = normalized.replace(pattern, replacement);
  const tokens = normalized.match(/[\p{L}\p{N}]+/gu) ?? [];
  const output: string[] = [];
  for (const token of tokens) {
    const digits = token.replace(/,/g, "");
    if (/^\d+$/.test(digits)) output.push(...numberToWords(Number(digits)));
    else output.push(token);
  }
  return output;
}

const isSoundToken = (token: string) => !/[\p{L}\p{N}]/u.test(token);

function tokensEquivalent(left: string, right: string, tolerated: Map<string, Set<string>>): boolean {
  if (left === right) return true;
  if (tolerated.get(left)?.has(right) || tolerated.get(right)?.has(left)) return true;
  return left.length >= 4 && right.length >= 4 && (left.includes(right) || right.includes(left));
}

function toleratedVariants(terms: Array<{ surface: string; spoken: string }>): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>();
  const add = (from: string, to: string) => { if (from !== to) map.set(from, new Set([...(map.get(from) ?? []), to])); };
  for (const term of terms) for (const surface of tokenizeSpoken(term.surface)) for (const spoken of tokenizeSpoken(term.spoken)) { add(surface, spoken); add(spoken, surface); }
  return map;
}

/** Deterministic token-level comparison of expected spoken text against a
 * transcription. Same inputs always produce the same score, metrics, and issues. */
export function compareSpokenText(expected: string, observations: AlignmentObservation[], opts: CompareOptions = {}): SpokenComparison {
  const thresholds = { ...defaultQualityThresholds, ...opts.thresholds };
  const expectedTokens = tokenizeSpoken(normalizeNumericRanges(expected));
  // Each observation contributes normalized tokens; sound-only observations
  // (music notes, breath marks) are tracked separately for vocalization tolerance.
  const words = observations.map((observation) => ({ observation, tokens: tokenizeSpoken(observation.text), sound: isSoundToken(observation.text) }));
  const transcribedTokens = words.flatMap((word) => word.tokens);
  const tolerated = toleratedVariants(opts.toleratedTerms ?? []);
  const issues: TtsQualityIssue[] = [];

  // Greedy forward-window matching (same idea as alignment reconciliation):
  // each expected token claims the first equivalent unmatched transcription token.
  const matchedTranscribed = new Set<number>();
  const matchedExpected = new Set<number>();
  const matchedPositions = new Map<number, number>();
  let cursor = 0;
  for (let index = 0; index < expectedTokens.length; index++) {
    let best = -1;
    for (let candidate = cursor; candidate < Math.min(transcribedTokens.length, cursor + 16); candidate++) {
      if (matchedTranscribed.has(candidate)) continue;
      if (tokensEquivalent(expectedTokens[index]!, transcribedTokens[candidate]!, tolerated)) { best = candidate; break; }
    }
    if (best >= 0) { matchedExpected.add(index); matchedTranscribed.add(best); matchedPositions.set(index, best); cursor = best + 1; }
  }
  if (opts.authorizedVocalizations?.size) {
    let offset = 0;
    for (const word of words) {
      if (opts.authorizedVocalizations.has(vocalizationKind(word.tokens.join(" ")) ?? ""))
        for (let index = 0; index < word.tokens.length; index++) matchedTranscribed.add(offset + index);
      offset += word.tokens.length;
    }
  }

  const expectedCount = Math.max(1, expectedTokens.length);
  const missing = expectedTokens.length - matchedExpected.size;
  const missingRatio = missing / expectedCount;
  // Sound-only observations (music notes, breath marks — anything without
  // letters/numbers) are ignored when the segment intentionally contains
  // vocalizations; otherwise they count as unexplained output. Real unmatched
  // WORD tokens are never excused by vocalization tolerance.
  const soundOnly = words.filter((word) => word.sound && !word.tokens.length).length;
  const unexpected = transcribedTokens.filter((_token, index) => !matchedTranscribed.has(index)).length + (opts.expectedVocalizations ? 0 : soundOnly);
  const unexpectedRatio = unexpected / expectedCount;
  let unexpectedRun = 0; let currentUnexpectedRun = 0;
  for (let index = 0; index < transcribedTokens.length; index++) {
    currentUnexpectedRun = matchedTranscribed.has(index) ? 0 : currentUnexpectedRun + 1;
    unexpectedRun = Math.max(unexpectedRun, currentUnexpectedRun);
  }
  const similarity = matchedExpected.size / expectedCount;
  const openingSize = Math.min(expectedTokens.length, thresholds.segmentStartExpectedTokens);
  const openingMatches = [...Array(openingSize).keys()].filter((index) => matchedExpected.has(index)).length;
  const openingMinimum = Math.min(openingSize, Math.ceil(thresholds.segmentStartMinimumMatches * openingSize / thresholds.segmentStartExpectedTokens));
  const openingPrefix = matchedPositions.get(0);
  const segmentStartMismatch = openingSize >= 3 && (openingMatches < openingMinimum
    || (!matchedExpected.has(0) && !matchedExpected.has(1))
    || (openingPrefix !== undefined && openingPrefix >= 2));
  const segmentStartMatchRatio = openingSize ? openingMatches / openingSize : 1;
  const firstExpectedTokens = expectedTokens.slice(0, openingSize);
  const firstTranscribedTokens = transcribedTokens.slice(0, openingSize);
  const authorized = opts.authorizedVocalizations ?? new Set<string>();
  const unexpectedVocalization = wordSpansForVocalization(words, matchedTranscribed, authorized, opts.expectedVocalizations === true);

  // Consecutive n-gram duplication present in the transcription but not in the
  // expected text (intentional written repetition stays tolerated). Larger
  // phrases are claimed first; short single-word runs are ordinary speech.
  const duplicatedInExpected = (sequence: string[]) => {
    for (let index = 0; index + sequence.length * 2 <= expectedTokens.length; index++) {
      if (expectedTokens.slice(index, index + sequence.length).join(" ") === sequence.join(" ") && expectedTokens.slice(index + sequence.length, index + sequence.length * 2).join(" ") === sequence.join(" ")) return true;
    }
    return false;
  };
  const repeated = new Set<number>();
  for (let size = 8; size >= 1; size--) {
    for (let index = 0; index + size * 2 <= transcribedTokens.length; index++) {
      if ([...Array(size * 2).keys()].some((offset) => repeated.has(index + offset))) continue;
      const run = consecutiveRun(transcribedTokens, index, size);
      if (run < 2 || (size === 1 && run < 4)) continue;
      if (duplicatedInExpected(transcribedTokens.slice(index, index + size))) continue;
      for (let offset = 0; offset < size * run; offset++) repeated.add(index + offset);
    }
  }
  const repetitionRatio = repeated.size / Math.max(1, transcribedTokens.length);

  const lastMatched = matchedExpected.size ? Math.max(...matchedExpected) : -1;
  const suffixMissing = expectedTokens.length - 1 - lastMatched;
  const truncated = suffixMissing / expectedCount >= thresholds.truncationSuffixRatio && missingRatio >= thresholds.missingRatio;

  const durationSeconds = opts.durationSeconds ?? (observations.length ? Math.max(...observations.map((observation) => observation.end)) : undefined);
  const expectedDuration = expectedTokens.length / thresholds.expectedWordsPerSecond;
  const durationRatio = durationSeconds !== undefined && expectedDuration > 0 ? durationSeconds / expectedDuration : undefined;

  let maximumGap = 0;
  const timed = observations.filter((observation) => Number.isFinite(observation.start) && Number.isFinite(observation.end)).sort((a, b) => a.start - b.start);
  for (let index = 1; index < timed.length; index++) maximumGap = Math.max(maximumGap, timed[index]!.start - timed[index - 1]!.end);

  let tokenOffset = 0;
  const wordSpans = words.map((word) => { const span = { word, start: tokenOffset, end: tokenOffset + word.tokens.length }; tokenOffset = span.end; return span; });
  const unmatchedLowConfidence = wordSpans.filter(({ word, start, end }) => !word.sound && end > start && (word.observation.confidence ?? 1) < thresholds.gibberishConfidence
    && [...Array(end - start).keys()].some((offset) => !matchedTranscribed.has(start + offset))).length;
  const gibberishRatio = unmatchedLowConfidence / Math.max(1, wordSpans.filter(({ word, start, end }) => !word.sound && end > start).length);
  let lowConfidenceRun = 0; let currentLowConfidenceRun = 0;
  for (const { word, start, end } of wordSpans) {
    currentLowConfidenceRun = !word.sound && end > start && (word.observation.confidence ?? 1) < thresholds.gibberishConfidence
      && [...Array(end - start).keys()].some((offset) => !matchedTranscribed.has(start + offset)) ? currentLowConfidenceRun + 1 : 0;
    lowConfidenceRun = Math.max(lowConfidenceRun, currentLowConfidenceRun);
  }

  if (!expectedTokens.length) issues.push({ type: "invalid_audio", severity: 1, detail: "Expected spoken text is empty" });
  if (missing > thresholds.toleratedTokenMistakes && missingRatio >= thresholds.missingRatio)
    issues.push({ type: "missing_speech", severity: Math.min(1, missingRatio), detail: `${missing} of ${expectedTokens.length} expected tokens were not transcribed` });
  if (unexpected > thresholds.toleratedTokenMistakes && (unexpected > thresholds.unexpectedAbsoluteTokens || unexpectedRatio > thresholds.unexpectedRatio || unexpectedRun >= thresholds.unexpectedRunTokens))
    issues.push({ type: "unexpected_speech", severity: Math.min(1, Math.max(unexpectedRatio, unexpectedRun / expectedCount)), detail: `${unexpected} transcribed tokens were not in the expected text (longest contiguous run: ${unexpectedRun})` });
  if (segmentStartMismatch) issues.push({ type: "segment_start_mismatch", severity: 0.8,
    detail: `Opening mismatch: expected "${firstExpectedTokens.join(" ")}" but heard "${firstTranscribedTokens.join(" ")}"` });
  if (unexpectedVocalization) issues.push({ type: "unexpected_vocalization", severity: 0.8,
    detail: `Unexpected ${unexpectedVocalization} without a matching narration cue` });
  if (repetitionRatio >= thresholds.repetitionRatio)
    issues.push({ type: "repetition", severity: Math.min(1, repetitionRatio * 4), detail: `${repeated.size} transcribed tokens are consecutive duplicates not present in the expected text` });
  if (truncated) issues.push({ type: "truncated", severity: Math.min(1, suffixMissing / expectedCount), detail: `The final ${suffixMissing} expected tokens were not transcribed` });
  if (durationRatio !== undefined && (durationRatio < thresholds.durationRatioLow || durationRatio > thresholds.durationRatioHigh))
    issues.push({ type: "abnormal_duration", severity: 0.4, detail: `Audio duration is ${durationRatio.toFixed(2)}x the expected reading time` });
  if (timed.length > 2 && maximumGap > thresholds.silenceGapSeconds)
    issues.push({ type: "unexpected_silence", severity: 0.4, detail: `Transcription contains a ${maximumGap.toFixed(1)}s mid-segment silence` });
  if (unmatchedLowConfidence >= 2 && (gibberishRatio >= thresholds.gibberishRatio || lowConfidenceRun >= 2))
    issues.push({ type: "suspected_gibberish", severity: Math.min(1, gibberishRatio), detail: `${unmatchedLowConfidence} unmatched low-confidence tokens suggest gibberish` });

  let score = 1;
  if (issues.some((issue) => issue.type === "missing_speech")) score -= Math.min(0.7, missingRatio * 1.5);
  if (issues.some((issue) => issue.type === "unexpected_speech")) score -= Math.min(0.6, unexpectedRatio);
  if (segmentStartMismatch) score -= 0.35;
  if (unexpectedVocalization) score -= 0.35;
  if (issues.some((issue) => issue.type === "repetition")) score -= 0.25;
  if (issues.some((issue) => issue.type === "truncated")) score -= 0.3;
  if (issues.some((issue) => issue.type === "abnormal_duration")) score -= 0.1;
  if (issues.some((issue) => issue.type === "unexpected_silence")) score -= 0.1;
  if (issues.some((issue) => issue.type === "suspected_gibberish")) score -= 0.25;
  if (issues.some((issue) => issue.type === "invalid_audio")) score = 0;

  return { score: roundScore(score), issues, metrics: { similarity, missingRatio, unexpectedRatio, repetitionRatio, ...(durationRatio === undefined ? {} : { durationRatio }) },
    diagnostics: { firstExpectedTokens, firstTranscribedTokens, segmentStartMatchRatio, unexpectedCount: unexpected, unexpectedRun,
      ...(unexpectedVocalization ? { unexpectedVocalization } : {}) } };
}

function wordSpansForVocalization(words: Array<{ observation: AlignmentObservation; tokens: string[]; sound: boolean }>, matched: Set<number>, authorized: ReadonlySet<string>, allowSoundOnly: boolean): string | undefined {
  let offset = 0;
  for (const word of words) {
    const token = word.tokens.join(" ");
    const kind = vocalizationKind(token) ?? (word.sound && /[♪♫♬]/u.test(word.observation.text) ? "nonverbal sound" : undefined);
    const unmatched = word.tokens.some((_token, index) => !matched.has(offset + index));
    offset += word.tokens.length;
    if (kind && (unmatched || word.sound) && !authorized.has(kind) && !(kind === "nonverbal sound" && allowSoundOnly)) return kind;
  }
  return undefined;
}

function vocalizationKind(token: string): string | undefined {
  return /^(?:ha\s*ha|haha+|hehe+|laugh(?:ter|ing)?|chuckle|chuckling)$/iu.test(token) ? "laughter"
    : /^(?:cough|coughing|ahem|throat clear)$/iu.test(token) ? "throat clear"
    : /^(?:gasp|gasping)$/iu.test(token) ? "gasp"
    : /^(?:sigh|sighing)$/iu.test(token) ? "sigh"
    : /^(?:groan|groaning)$/iu.test(token) ? "groan" : undefined;
}

function consecutiveRun(tokens: string[], at: number, size: number) {
  const target = tokens.slice(at, at + size).join("");
  let run = 1;
  while (at + size * (run + 1) <= tokens.length && tokens.slice(at + size * run, at + size * (run + 1)).join("") === target) run++;
  return run;
}

const roundScore = (value: number) => Math.round(Math.max(0, Math.min(1, value)) * 10_000) / 10_000;

const criticalIssue = (issue: TtsQualityIssue) => ["unexpected_speech", "unexpected_vocalization", "segment_start_mismatch", "missing_speech", "repetition", "truncated", "suspected_gibberish", "invalid_audio", "transcription_failed"].includes(issue.type);

export function summarizeQuality(segments: Array<Pick<TtsSegmentQuality, "status" | "attempts">>): { status: TtsQualitySummaryStatus; needsReview: number; retried: number; manuallyAccepted: number } {
  const needsReview = segments.filter((segment) => segment.status === "needs_review").length;
  const manuallyAccepted = segments.filter((segment) => segment.status === "manually_accepted").length;
  const unverified = segments.filter((segment) => segment.status === "unverified").length;
  const retried = segments.filter((segment) => segment.attempts.length > 1).length;
  const status: TtsQualitySummaryStatus = needsReview ? "needs_review"
    : unverified === segments.length ? "unverified"
    : unverified || manuallyAccepted ? "partial"
    : "verified";
  return { status, needsReview, retried, manuallyAccepted };
}

export type QualityGuardOptions = {
  maxRetries: number;
  language: string;
  thresholds?: Partial<QualityThresholds>;
  /** Injectable for tests; defaults to ffprobe on the temporary segment file. */
  durationProbe?: (audioPath: string) => Promise<number | undefined>;
  toneCheck?: typeof checkMandarinTones;
  repairNamesOnSingleAttempt?: boolean;
  toleratedTerms?: (expectedText: string) => Array<{ surface: string; spoken: string }>;
  onQualityProgress?: (progress: TtsQualityProgress) => void;
};

/** Post-generation verification wrapper. Sits outside the pronunciation wrapper so
 * it sees the final spoken text and per-segment audio; retries flow back through
 * the same (tracked) inner provider so every attempt is usage-recorded.
 * Degradation policy: when transcription is unavailable the generated audio is
 * ALWAYS kept and the segment is marked "unverified" — never reported as passed
 * and never allowed to block the chapter. */
export class QualityGuardTTSProvider implements TTSProvider {
  readonly name; readonly inputNormalizationVersion; readonly pronunciationCapabilities; readonly vocalizationCapabilities;
  private availability?: Promise<boolean>;
  readonly pronunciationFingerprint?: (text: string) => string | undefined;
  readonly prepareSegments?: (request: TTSRequest) => string[];
  constructor(
    private readonly inner: TTSProvider,
    private readonly transcriber?: SpeechTranscriber,
    private readonly options: QualityGuardOptions = { maxRetries: 1, language: "en-US" },
  ) {
    this.pronunciationFingerprint = inner.pronunciationFingerprint?.bind(inner); this.prepareSegments = inner.prepareSegments?.bind(inner);
    this.name = inner.name; this.inputNormalizationVersion = inner.inputNormalizationVersion;
    this.pronunciationCapabilities = inner.pronunciationCapabilities; this.vocalizationCapabilities = inner.vocalizationCapabilities;
  }
  vocalizationStrategy(model?: string) { return this.inner.vocalizationStrategy?.(model) ?? { kind: "safe_normalize" as const }; }
  resolveReferenceId(id?: string) { return this.inner.resolveReferenceId?.(id); }
  validateConfiguration() { return this.inner.validateConfiguration(); }

  private transcriberAvailable(): Promise<boolean> {
    if (!this.transcriber) return Promise.resolve(false);
    return this.availability ??= this.transcriber.validateConfiguration().then(() => true).catch((error) => {
      logger.warn({ event: "tts.quality.transcriber_unavailable", err: error instanceof Error ? error.message : String(error) }, "TTS quality guard transcriber is unavailable; segments will be marked unverified");
      return false;
    });
  }

  async synthesize(request: TTSRequest): Promise<TTSResult> {
    const result = await this.inner.synthesize(request);
    if (request.qualityGuard === false || !result.segmentTexts || result.segmentTexts.length !== result.segments.length) return result;
    const maxAttempts = request.singleAttempt ? 1 : 1 + Math.max(0, Math.min(5, this.options.maxRetries));
    const available = await this.transcriberAvailable();
    const directory = await mkdtemp(join(tmpdir(), "ai-story-tts-quality-"));
    const onQualityProgress = request.onQualityProgress ?? this.options.onQualityProgress;
    try {
      const segments = [...result.segments];
      const quality: TtsSegmentQuality[] = [];
      const usage = { providerRequests: result.providerRequests ?? result.segments.length, requestIds: [...(result.requestIds ?? [])] };
      const totalChunks = result.segmentTexts.length;
      for (const [index, expectedText] of result.segmentTexts.entries()) {
        const currentChunk = index + 1;
        safeProgress(onQualityProgress, {
          phase: "verify",
          currentChunk,
          totalChunks,
          status: "started",
          attempt: 1,
        });
        const segmentQuality = await this.verifySegment({
          request, expectedText, index, segments, directory, available, maxAttempts, usage,
          totalChunks, onQualityProgress,
        });
        quality.push(segmentQuality);
        safeProgress(onQualityProgress, {
          phase: "verify",
          currentChunk,
          totalChunks,
          status: "completed",
          attempt: segmentQuality.finalAttempt,
        });
      }
      const summary = summarizeQuality(quality);
      return { ...result, audio: concat(segments), segments, providerRequests: usage.providerRequests, requestIds: usage.requestIds,
        quality: { version: 1, status: summary.status, segments: quality, retried: summary.retried } };
    } finally { await rm(directory, { recursive: true, force: true }); }
  }

  private async verifySegment(context: {
    request: TTSRequest; expectedText: string; index: number; segments: Uint8Array[];
    directory: string; available: boolean; maxAttempts: number; usage: { providerRequests: number; requestIds: string[] };
    totalChunks: number; onQualityProgress?: (progress: TtsQualityProgress) => void;
  }): Promise<TtsSegmentQuality> {
    const { request, expectedText, index, segments, directory, maxAttempts, usage, totalChunks, onQualityProgress } = context;
    const configuredIntensity = request.deliveryIntensity ?? "restrained";
    const attempts: TtsQualityAttempt[] = [];
    const toneRules = isFishS2Model(request.model) ? this.inner.mandarinRules?.(expectedText) ?? [] : [];
    const spokenNames = this.inner.spokenNames?.(expectedText) ?? [];
    const nameRepairEligible = toneRules.length > 0 || spokenNames.length > 0;
    let nameSuspects: ReturnType<typeof checkNameParts> = [];
    let toneRetry = false;
    let baselineSpeechPass = false;
    let baselineIncomplete = false;
    const baselineStatus = () => !baselineSpeechPass ? "needs_review" as const
      : baselineIncomplete ? "unverified" as const : "verified" as const;
    let suspectTones: string[] = [];
    const manualNameRepair = request.singleAttempt && this.options.repairNamesOnSingleAttempt && nameRepairEligible;
    const attemptLimit = manualNameRepair ? 2 : nameRepairEligible ? Math.min(2, maxAttempts) : maxAttempts;
    const initialAudio = segments[index]!;
    const audioFingerprint = fingerprint(Buffer.from(initialAudio).toString("base64"));
    if (!initialAudio.byteLength) {
      attempts.push({ attempt: 1, settings: { deliveryIntensity: configuredIntensity }, status: "needs_review", issues: [{ type: "invalid_audio", severity: 1, detail: "Provider returned an empty segment" }] });
      return { index, expectedText, audioFingerprint, status: "needs_review", issues: attempts[0]!.issues, attempts, finalAttempt: 1 };
    }
    if (!context.available) {
      attempts.push({ attempt: 1, settings: { deliveryIntensity: configuredIntensity }, status: "unverified", issues: [{ type: "transcription_failed", severity: 0.5, detail: "Speech transcriber is unavailable" }] });
      return { index, expectedText, audioFingerprint, status: "unverified", issues: attempts[0]!.issues, attempts, finalAttempt: 1 };
    }
    let current = initialAudio;
    let best: { audio: Uint8Array; score: number; transcription?: string; issues: TtsQualityIssue[] } = { audio: current, score: -1, issues: [] };
    for (let attempt = 1; attempt <= attemptLimit; attempt++) {
      const path = join(directory, `segment-${String(index + 1).padStart(4, "0")}-attempt-${attempt}.mp3`);
      await atomicWrite(path, current);
      let observations: AlignmentObservation[];
      try {
        observations = await this.transcriber!.transcribe({ audioPath: path, language: this.options.language });
        if (!observations.length) throw new Error("Transcription produced no speech tokens");
      } catch (error) {
        logger.warn({ event: "tts.quality.transcription_failed", segment: index + 1, attempt, err: error instanceof Error ? error.message : String(error) }, "TTS quality transcription failed; keeping generated audio");
        attempts.push({ attempt, settings: { deliveryIntensity: deliveryIntensityForAttempt(request.deliveryIntensity, attempt) }, status: "unverified", issues: [{ type: "transcription_failed", severity: 0.5, detail: error instanceof Error ? error.message.slice(0, 300) : String(error) }] });
        const finalAudio = best.score >= 0 ? best.audio : current;
        segments[index] = finalAudio;
        return { index, expectedText, audioFingerprint: fingerprint(Buffer.from(finalAudio).toString("base64")), transcription: best.transcription, score: best.score >= 0 ? best.score : undefined, status: toneRetry ? baselineStatus() : "unverified", issues: toneRetry ? best.issues : attempts.at(-1)!.issues, attempts, finalAttempt: attempt };
      }
      const durationSeconds = this.options.durationProbe ? await this.options.durationProbe(path).catch(() => undefined) : undefined;
      const allowedVocalizations = authorizedVocalizations(expectedText);
      const comparison = compareSpokenText(expectedText, observations, {
        thresholds: this.options.thresholds, durationSeconds,
        expectedVocalizations: allowedVocalizations.size > 0, authorizedVocalizations: allowedVocalizations,
        toleratedTerms: this.options.toleratedTerms?.(expectedText),
      });
      const transcription = observations.map((observation) => observation.text).join(" ").trim() || undefined;
      logger.debug({ event: "tts.quality.segment_comparison", segment: index + 1, attempt, expectedText, transcription,
        score: comparison.score, issues: comparison.issues.map((issue) => issue.type), ...comparison.diagnostics,
        deliveryIntensity: deliveryIntensityForAttempt(request.deliveryIntensity, attempt) });
      const assessed = toneRules.length ? await (this.options.toneCheck ?? checkMandarinTones)(path, toneRules, observations, expectedText).catch(() => undefined) : undefined;
      const mismatches = assessed?.filter(item => item.mismatch);
      const speechPass = comparison.score >= (this.options.thresholds?.passScore ?? defaultQualityThresholds.passScore) && !comparison.issues.some(criticalIssue);
      if (mismatches?.length) {
        comparison.issues.push({ type: "mandarin_tone_mismatch", severity: .5,
          detail: [...new Set(mismatches.map(item => `${item.name} (${item.syllable})`))].join(", ").slice(0, 500) });
      }
      const names = checkNameParts(spokenNames, observations, expectedText);
      const incompleteNames = names.filter(item => !item.complete);
      if (incompleteNames.length) comparison.issues.push({
        type: "incomplete_spoken_name", severity: .5,
        detail: [...new Set(incompleteNames.map(item => item.name))].join(", ").slice(0, 500),
      });
      if (attempt === 1) {
        baselineSpeechPass = speechPass;
        baselineIncomplete = incompleteNames.length > 0;
      }
      const toneKey = (item: { name: string; syllable: string; occurrence: number; ordinal: number }) => `${item.name.toLowerCase()}:${item.syllable}:${item.occurrence}:${item.ordinal}`;
      const failedPronunciationRepair = toneRetry && (!speechPass || mismatches?.length ||
        !suspectTones.every(key => assessed?.some(item => toneKey(item) === key)) ||
        nameSuspects.some(suspect => !names.some(item => item.complete && item.name === suspect.name && item.occurrence === suspect.occurrence)));
      if (attempt > 1 && (failedPronunciationRepair || incompleteNames.length)) {
        segments[index] = best.audio;
        attempts.push({ attempt, settings: { deliveryIntensity: toneRetry ? "none" : deliveryIntensityForAttempt(request.deliveryIntensity, attempt) }, status: "unverified", score: comparison.score, issues: comparison.issues });
        return { index, expectedText, audioFingerprint: fingerprint(Buffer.from(best.audio).toString("base64")), transcription: best.transcription, score: best.score, status: baselineStatus(), issues: best.issues, attempts, finalAttempt: attempt };
      }
      if (comparison.score > best.score) best = { audio: current, score: comparison.score, transcription, issues: comparison.issues };
      const settings = { deliveryIntensity: deliveryIntensityForAttempt(request.deliveryIntensity, attempt) };
      toneRetry = attempt === 1 && attempt < attemptLimit &&
        (incompleteNames.length > 0 || speechPass && Boolean(mismatches?.length)) &&
        (request.claimPronunciationRetry?.() ?? true);
      if (toneRetry) {
        suspectTones = mismatches?.map(toneKey) ?? [];
        nameSuspects = incompleteNames;
      }
      if (speechPass && !toneRetry) {
        const complete = incompleteNames.length === 0;
        attempts.push({ attempt, settings, status: complete ? "pass" : "unverified", score: comparison.score, issues: comparison.issues });
        segments[index] = current;
        return { index, expectedText, audioFingerprint: fingerprint(Buffer.from(current).toString("base64")), transcription, score: comparison.score, status: complete ? "verified" : "unverified", issues: comparison.issues, attempts, finalAttempt: attempt };
      }
      if (attempt >= attemptLimit || (manualNameRepair && !toneRetry)) {
        attempts.push({ attempt, settings, status: "needs_review", score: comparison.score, issues: comparison.issues });
        logger.warn({ event: "tts.quality.segment_needs_review", segment: index + 1, attempts: attempt,
          issues: best.issues.map((issue) => issue.type), expectedText, transcription: best.transcription }, "TTS segment could not be verified after bounded retries");
        // Retry exhaustion keeps the best-scoring audio; usable work is never deleted.
        segments[index] = best.audio;
        return { index, expectedText, audioFingerprint: fingerprint(Buffer.from(best.audio).toString("base64")), transcription: best.transcription, score: best.score >= 0 ? best.score : undefined, status: "needs_review", issues: best.issues, attempts, finalAttempt: attempt };
      }
      const repair = !nameRepairEligible && comparison.issues.some((issue) => issue.type === "segment_start_mismatch") && attempt === 1
        ? splitOpeningSentenceForTTSRepair(expectedText) : undefined;
      const retryText = repair ?? [expectedText];
      const retryIntensity = repair || toneRetry ? "none" : deliveryIntensityForAttempt(request.deliveryIntensity, attempt + 1);
      if (repair) logger.debug({ event: "tts.quality.segment_start_repair", segment: index + 1, attempt: attempt + 1,
        originalCharacters: expectedText.length, repairChunks: repair.length, firstChunkText: repair[0] });
      const repairedAudio: Uint8Array[] = [];
      const retryRequestIds: string[] = [];
      safeProgress(onQualityProgress, {
        phase: "retry",
        currentChunk: index + 1,
        totalChunks,
        status: "started",
        attempt: attempt + 1,
      });
      for (const text of retryText) {
        const retried = await this.inner.synthesize({ ...request, text, exactChunk: true,
          deliveryIntensity: retryIntensity, ...(nameRepairEligible ? { singleAttempt: true, singleProviderRequest: true, checkpointDir: undefined } : {}),
          separateMandarinSyllables: nameSuspects.length > 0, maxCharsPerRequest: request.maxCharsPerRequest }).catch(error => {
          if (!toneRetry) throw error;
          return undefined;
        });
        if (!retried) break;
        usage.providerRequests += retried.providerRequests ?? retried.segments.length;
        usage.requestIds.push(...(retried.requestIds ?? []));
        retryRequestIds.push(...(retried.requestIds ?? []));
        repairedAudio.push(retried.segments.length === 1 ? retried.segments[0]! : retried.audio);
      }
      safeProgress(onQualityProgress, {
        phase: "retry",
        currentChunk: index + 1,
        totalChunks,
        status: "completed",
        attempt: attempt + 1,
      });
      const requestId = retryRequestIds.join(",") || undefined;
      logger.debug({ event: "tts.quality.segment_retry", segment: index + 1, attempt: attempt + 1,
        deliveryIntensity: retryIntensity, requestId, expectedText, repairChunks: retryText.length });
      attempts.push({ attempt, settings, status: "retry", score: comparison.score, issues: comparison.issues, ...(requestId ? { requestId } : {}) });
      const replacement = concat(repairedAudio);
      if (!replacement.byteLength && toneRetry) {
        attempts.push({ attempt: attempt + 1, settings: { deliveryIntensity: "none" }, status: "unverified", issues: [] });
        return { index, expectedText, audioFingerprint, transcription: best.transcription, score: best.score, status: baselineStatus(), issues: best.issues, attempts, finalAttempt: attempt + 1 };
      }
      if (!replacement.byteLength) {
        attempts.push({ attempt: attempt + 1, settings: { deliveryIntensity: deliveryIntensityForAttempt(request.deliveryIntensity, attempt + 1) }, status: "needs_review", issues: [{ type: "invalid_audio", severity: 1, detail: "Retry returned empty audio" }] });
        segments[index] = best.audio;
        return { index, expectedText, audioFingerprint: fingerprint(Buffer.from(best.audio).toString("base64")), transcription: best.transcription, score: best.score >= 0 ? best.score : undefined, status: "needs_review", issues: attempts.at(-1)!.issues, attempts, finalAttempt: attempt + 1 };
      }
      current = replacement;
    }
    // Unreachable: the loop returns on pass, exhaustion, or empty retry audio.
    throw new Error("TTS quality verification exhausted attempts unexpectedly");
  }
}

function concat(segments: Uint8Array[]): Uint8Array {
  const length = segments.reduce((sum, segment) => sum + segment.length, 0);
  const audio = new Uint8Array(length); let offset = 0;
  for (const segment of segments) { audio.set(segment, offset); offset += segment.length; }
  return audio;
}

/** Default duration probe: ffprobe against the temporary segment file. */
export async function ffprobeDurationProbe(tools: FfmpegTools, audioPath: string): Promise<number | undefined> {
  try { return (await tools.probe(audioPath)).durationSeconds; } catch { return undefined; }
}
