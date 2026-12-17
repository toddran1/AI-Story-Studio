import { fingerprint } from "../utils/hash.js";
import { scanVocalizations, type VocalizationRenderStrategy } from "./vocalizations.js";
import type { TTSProvider } from "./provider.js";

export const SPEECH_NORMALIZATION_VERSION = "speech-normalization-v16-large-integers";
export type SpeechNormalizationMode = "automatic" | "enabled" | "disabled";
export type TimeSpeechMode = "natural_12h" | "natural_24h" | "preserve";
export type VocalizationMode = "automatic" | "preserve" | "disabled";
export type VocalizationFallback = "safe_normalize" | "omit_unsupported" | "preserve";
export type VocalizationSettings = { mode?: VocalizationMode; fallback?: VocalizationFallback };
export type SpeechNormalizationSettings = { mode?: SpeechNormalizationMode; timeSpeechMode?: TimeSpeechMode; speechAbbreviations?: Record<string, string>; vocalizations?: VocalizationSettings };
export type SpeechTransformation = { kind: "time" | "percentage" | "currency" | "measurement" | "number" | "chapter" | "quoted-label" | "abbreviation" | "vocalization" | "structured-block" | "range"; written: string; spoken: string; start: number; end: number };
export type SpeechNormalizationResult = { text: string; transformations: SpeechTransformation[]; warnings: string[] };

const small = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const tens = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
const defaultAbbreviations: Record<string, string> = { EXP: "E X P", XP: "X P", HP: "H P", MP: "M P", NPC: "N P C" };
const labelNouns = "feature|skill|ability|class|talent|dungeon|item|system(?:\u0020term)?|title|rank|job|profession|technique|artifact|weapon|spell";

/** A conservative, provider-neutral spoken form. It intentionally leaves ambiguous IDs,
 * years, dates, ratios, and bare numbers untouched. */
export function normalizeSpeechText(text: string, language: string, settings: SpeechNormalizationSettings = {}, vocalizationRendering?: VocalizationRenderStrategy): SpeechNormalizationResult {
  const mode = settings.mode ?? "automatic";
  if (mode === "disabled" || (mode === "automatic" && !isEnglish(language))) return { text, transformations: [], warnings: [] };
  const timeMode = settings.timeSpeechMode ?? "natural_12h";
  const transformations: SpeechTransformation[] = [];
  let output = text;
  const replace = (kind: SpeechTransformation["kind"], expression: RegExp, render: (written: string, offset: number, source: string) => string | undefined) => {
    output = output.replace(expression, (...args: unknown[]) => {
      const written = args[0] as string;
      // Capturing groups precede the offset in String.replace callbacks.
      const source = args.at(-1) as string;
      const offset = args.at(-2) as number;
      const spoken = render(written, offset, source);
      if (!spoken || spoken === written) return written;
      transformations.push({ kind, written, spoken, start: offset, end: offset + written.length });
      return spoken;
    });
  };
  // Quotation marks around a named game/story term can make some TTS engines
  // insert a dialogue-sized pause. Only remove them when the surrounding grammar
  // clearly identifies the quote as a label within an ongoing noun phrase.
  replace("structured-block", /[:：][ \t]*[?？]{2,}(?=[ \t]*(?:[】\]]|$))/gmu, normalizeUnknownFieldValues);
  replace("abbreviation", numberLabelPattern, () => "Number ");
  replace("range", numericRangePattern, speakNumericRange);
  replace("percentage", decimalPercentagePattern, normalizeDecimalPercentages);
  replace("structured-block", /【([^【】\n]{1,500})】/gu, (written, offset, source) => normalizeStructuredSpeechBlock(written, offset, source));
  replace("structured-block", /(?<![\p{L}\p{N}])([A-Z][\p{L}\p{N} -]{1,80})\s+\((Passive|Active)\)\s+\((Level [^()\n]{1,30}|Rank [^()\n]{1,30})\)/gu,
    (written) => normalizeSystemMetadataText(written));
  replace("quoted-label", new RegExp(`\\b((?:the|an?|his|her|its|their)\\s+)"([^"\\n]{1,120})"\\s+(${labelNouns})\\b`, "giu"), written => {
    const match = /^(.*)"([^"\n]+)"\s+(.+)$/u.exec(written);
    return match ? `${match[1]}${match[2]} ${match[3]}` : undefined;
  });
  const configuredAbbreviations = canonicalAbbreviations(settings.speechAbbreviations);
  const abbreviations = { ...defaultAbbreviations, ...configuredAbbreviations };
  // Consume the slash together with the stat label before abbreviation expansion.
  // A bare slash is malformed UI punctuation; a numeric suffix is a value.
  replace("abbreviation", /(?<![\p{L}\p{N}])(EXP|XP|HP|MP)\s*\/\s*(\d{1,6})?(?![\p{L}\p{N}])/giu, (written) => {
    const match = /^(EXP|XP|HP|MP)\s*\/\s*(\d{1,6})?$/iu.exec(written);
    if (!match) return undefined;
    const spoken = abbreviations[match[1]!.toUpperCase()] ?? match[1]!.split("").join(" ");
    return match[2] ? `${spoken}: ${speakInteger(Number(match[2]))}` : spoken;
  });
  for (const [written, spoken] of Object.entries(abbreviations).sort(([left], [right]) => right.length - left.length || left.localeCompare(right))) {
    if (!written || !spoken.trim()) continue;
    replace("abbreviation", new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(written)}(?![\\p{L}\\p{N}])`, "giu"), () => spoken.trim());
  }
  if (timeMode !== "preserve") replace("time", /(?<![\p{L}\p{N}])(?:[01]?\d|2[0-3]):[0-5]\d(?:\s*[AaPp]\.?\s*[Mm]\.)?(?![\p{L}\p{N}])/gu, (written, offset, source) => {
    if (looksLikeReference(source, offset)) return undefined;
    const spoken = speakTime(written, timeMode);
    return spoken && source[offset + written.length] === "." && spoken.endsWith(".") ? spoken.slice(0, -1) : spoken;
  });
  replace("currency", /\$(\d{1,3}(?:,\d{3})*|\d+)(?:\.(\d{2}))?(?![\d.])/g, written => speakCurrency(written));
  replace("percentage", /(?<![\p{L}\p{N}])(\d{1,3}(?:,\d{3})*)%(?![\p{L}\p{N}])/gu, written => `${speakInteger(Number(written.slice(0, -1).replaceAll(",", "")))} percent`);
  replace("measurement", /(?<![\p{L}\p{N}])(\d{1,3}(?:,\d{3})*)\s*(km|kg)(?![\p{L}])/giu, written => {
    const match = /^(.*?)\s*(km|kg)$/iu.exec(written); if (!match) return undefined;
    const amount = Number(match[1]!.replaceAll(",", "")); const unit = match[2]!.toLocaleLowerCase() === "km" ? "kilometer" : "kilogram";
    return `${speakInteger(amount)} ${unit}${amount === 1 ? "" : "s"}`;
  });
  replace("chapter", /\bChapter\s+(\d{1,4})(?![\d:])/giu, written => {
    const value = Number(/\d+/.exec(written)?.[0]); return Number.isSafeInteger(value) ? `chapter ${speakInteger(value)}` : undefined;
  });
  replace("number", groupedIntegerPattern, speakWrittenInteger);
  output = applyVocalizations(output, settings, vocalizationRendering, transformations);
  return { text: output, transformations, warnings: [] };
}

const groupedIntegerPattern = /(?<![\p{L}\p{N}_.,:/-])\d{1,3}(?:,\d{3})+(?![\p{L}\p{N}_]|[.,:/-]\d)/gu;
const spokenIntegerPattern = /(?<![\p{L}\p{N}_.,:/-])(?:\d{1,3}(?:,\d{3})+|\d{3,})(?![\p{L}\p{N}_]|[.,:/-]\d)/gu;

function speakWrittenInteger(written: string): string {
  if (/^0\d/u.test(written)) return written;
  const value = Number(written.replaceAll(",", ""));
  return Number.isSafeInteger(value) ? speakInteger(value) : written;
}

/** Expand prose quantities for speech, leaving decimals and compound identifiers intact. */
export function normalizeSpokenIntegers(text: string): string {
  return text.replace(spokenIntegerPattern, speakWrittenInteger);
}

/** Converts bounded game UI panels into speech without touching prose parentheses. */
export function normalizeStructuredSpeechBlock(written: string, offset?: number, source?: string): string {
  const content = written.slice(1, -1).trim();
  if (!content) return written;
  const spoken = normalizeUnknownFieldValues(content)
    // Resolve an ellipsis before punctuation spacing can turn it into ". . .".
    .replace(/(?<=\p{L})(?:\.{2,}|…+)/gu, ",")
    .replace(/\s*\(([^()]{1,80})\)/gu, (_match, label: string) => `. ${label.trim()}`)
    .replace(/(?<![\p{L}\p{N}])(EXP|XP|HP|MP)\s*\/\s*(\d{1,6})(?![\p{L}\p{N}])/giu,
      (_match, label: string, number: string) => `${label.toUpperCase()}: ${speakInteger(Number(number))}`)
    .replace(/(?<![\p{L}\p{N}])(EXP|XP|HP|MP)\s*\/\s*(?=\.|$)/giu, "$1")
    .replace(/(?<![\p{L}\p{N}_.,])(?:\d{1,3}(?:,\d{3})+|\d{1,9})(?![\p{L}\p{N}_]|[.,]\d)/gu, (number) => {
      const value = Number(number.replaceAll(",", ""));
      return Number.isSafeInteger(value) ? speakInteger(value) : number;
    })
    .replace(/\s*\.\s*/gu, ". ")
    .trim().replace(/[\s.]+$/u, "");
  const following = offset === undefined ? "" : source?.slice(offset + written.length) ?? "";
  // Preserve existing sentence punctuation and punctuation outside the panel.
  return /[!?。！？][”"’']*$/u.test(spoken) || /^[ \t]*[.!?。！？,;:]/u.test(following) ? spoken : `${spoken}.`;
}

/** Unknown UI field values are labels, not punctuation or vocal reactions. */
export function normalizeUnknownFieldValues(text: string): string {
  return text.replace(/([:：])[ \t]*[?？]{2,}(?=[ \t]*(?:[】\]]|$))/gmu, "$1 unknown");
}

const numberLabelPattern = /\bNo\.[ \t]*(?:#[ \t]*)?(?=[0-9])/giu;

/** Expand numbered labels without changing ordinary uses of "No." */
export function normalizeNumberLabels(text: string): string {
  return text.replace(numberLabelPattern, "Number ");
}

// Compact ASCII hyphens can denote dates, identifiers, or subtraction.
// An en dash or a spaced hyphen is a clearer range marker in prose.
const numericRangePattern = /(?<![\p{L}\p{N}_.,:/+\-−–])(\d+(?:,\d{3})*(?:\.\d+)?)(?:[ \t]*–[ \t]*|[ \t]+-[ \t]+)(\d+(?:,\d{3})*(?:\.\d+)?)(?![\p{L}\p{N}_:/+\-−–]|[.,]\d)/gu;

function speakNumericRange(written: string, offset: number, source: string): string | undefined {
  const [low, high] = written.split(/[ \t]*[–-][ \t]*/u);
  const value = (part: string | undefined) => Number(part?.replaceAll(",", ""));
  if (!(value(low) < value(high))) return undefined;
  const before = source.slice(Math.max(0, offset - 35), offset);
  const after = source.slice(offset + written.length);
  if (/[=+*/−][ \t]*$/u.test(before) || /\b(?:subtract|compute|calculate|evaluate|equation)\b[^.!?\n]{0,25}$/iu.test(before) || /^[ \t]*[=+*/−]/u.test(after)) return undefined;
  return `${low} to ${high}`;
}

export function normalizeNumericRanges(text: string): string {
  return text.replace(numericRangePattern, (written: string, _low: string, _high: string, offset: number, source: string) =>
    speakNumericRange(written, offset, source) ?? written);
}

const decimalPercentagePattern = /(?<![\p{L}\p{N}_.,+-])[+-]?(?:\d{1,3}(?:,\d{3})+|\d{1,9})\.\d+[ \t]*[%％](?![\p{L}\p{N}_])/gu;

/** Spell the decimal point and every fractional digit, preserving trailing zeroes. */
export function normalizeDecimalPercentages(text: string): string {
  return text.replace(decimalPercentagePattern, written => {
    const match = /^([+-]?)([\d,]+)\.(\d+)/u.exec(written)!;
    const whole = Number(match[2]!.replaceAll(",", ""));
    if (!Number.isSafeInteger(whole) || whole > 999_999_999) return written;
    const sign = match[1] === "-" ? "minus " : match[1] === "+" ? "plus " : "";
    return `${sign}${speakInteger(whole)} point ${[...match[3]!].map(digit => speakInteger(Number(digit))).join(" ")} percent`;
  });
}

export function normalizeSystemMetadataText(written: string): string {
  return written.replace(/\s*\(([^()]+)\)/gu, (_match, label: string) => `. ${label.trim()}`) + ".";
}

function applyVocalizations(text: string, settings: SpeechNormalizationSettings, rendering: VocalizationRenderStrategy | undefined, transformations: SpeechTransformation[]): string {
  const mode = settings.vocalizations?.mode ?? "automatic";
  if (mode === "disabled") return text;
  const strategy = rendering ?? { kind: "safe_normalize" as const };
  const fallback = settings.vocalizations?.fallback ?? "safe_normalize";
  let omitted = false;
  let output = text;
  for (const item of scanVocalizations(text).reverse()) {
    const record = (spoken: string) => transformations.push({ kind: "vocalization", written: item.sourceText, spoken, start: item.start, end: item.end });
    // Preserve mode and low-confidence detections never alter the written text;
    // they are still recorded for diagnostics.
    if (mode === "preserve" || item.confidence < 0.6) { record(item.sourceText); continue; }
    const tag = strategy.kind === "native_tags" ? strategy.tags[item.vocalization] : undefined;
    if (strategy.kind === "native_tags" && tag) {
      record(tag);
      output = output.slice(0, item.start) + tag + output.slice(item.end);
    } else if (strategy.kind === "omit" || fallback === "omit_unsupported") {
      record("");
      output = output.slice(0, item.start) + output.slice(item.end);
      omitted = true;
    } else if (fallback === "preserve") {
      record(item.sourceText);
    } else {
      record(item.spokenForm);
      output = output.slice(0, item.start) + item.spokenForm + output.slice(item.end);
    }
  }
  return omitted ? cleanupOmittedVocalizations(output) : output;
}

/** Removing a vocalization must leave surrounding dialogue clean: no doubled
 * spaces, no stranded or duplicated punctuation. */
function cleanupOmittedVocalizations(text: string): string {
  return text
    .replace(/[ \t]{2,}/g, " ")
    .replace(/ ([,.!?;:…—])/g, "$1")
    .replace(/,\s*([.!?…—])/g, "$1")
    .replace(/([.!?…—,])\1+/g, "$1")
    .replace(/^[ \t]+/gm, "");
}

export function speechNormalizationFingerprint(text: string, language: string, settings: SpeechNormalizationSettings = {}, vocalizationRendering?: VocalizationRenderStrategy & { provider?: string }) {
  const normalized = normalizeSpeechText(text, language, settings, vocalizationRendering);
  return { normalized, fingerprint: fingerprint({ version: SPEECH_NORMALIZATION_VERSION, language, settings: { mode: settings.mode ?? "automatic", timeSpeechMode: settings.timeSpeechMode ?? "natural_12h", speechAbbreviations: canonicalAbbreviations(settings.speechAbbreviations), vocalizations: { mode: settings.vocalizations?.mode ?? "automatic", fallback: settings.vocalizations?.fallback ?? "safe_normalize" } }, vocalizationStrategy: vocalizationRendering ?? { kind: "safe_normalize" }, text: normalized.text }) };
}

/** Maps story narration settings into speech-normalization settings. Without this the
 * configured `speechNormalization` mode is silently ignored (it is not the `mode` key). */
export function speechNormalizationSettingsFromNarration(narrationSettings: {
  speechNormalization?: SpeechNormalizationMode;
  timeSpeechMode?: TimeSpeechMode;
  speechAbbreviations?: Record<string, string>;
  speechVocalizations?: VocalizationSettings;
}): SpeechNormalizationSettings {
  return { mode: narrationSettings.speechNormalization, timeSpeechMode: narrationSettings.timeSpeechMode, speechAbbreviations: narrationSettings.speechAbbreviations, vocalizations: narrationSettings.speechVocalizations };
}

/** The one shared speech-normalization entry point for every TTS consumer. */
export function stripStandaloneEllipsisLines(text: string): string {
  // Scene-break/silent-response lines have no words to synthesize. Preserve
  // paragraph separation and punctuation inside actual sentences.
  return text.replace(/【[\t ]*(?:(?:[.．][\t ]*){2,}|(?:…[\t ]*)+|(?:[?？][\t ]*){2,})】/gu, "")
    .replace(/^[\t ]*(?:["“”‘’']?[\t ]*)(?:\.[\t ]*){3,}["“”‘’']?[\t ]*\r?$/gm, "")
    .replace(/^[\t ]*["“”‘’']?[\t ]*(?:…[\t ]*)+["“”‘’']?[\t ]*\r?$/gm, "")
    .replace(/^[\t ]*["“”‘’']?[\t ]*(?:[?？][\t ]*){2,}["“”‘’']?[\t ]*\r?$/gm, "")
    .replace(/^[\t ]*["“”‘’']?[\t ]*(?:[!?！？][\t ]*)+["“”‘’']?[\t ]*\r?$/gm, "");
}

/** Omit unstable spelled laughter at the start of a spoken sentence, not literal mentions. */
export function stripFishLeadingHehe(text: string): string {
  return text.replace(/(^|[.!?\n“"‘'])([ \t]*)he(?:he)+(?:[ \t]+he(?:he)+)*[ \t]*(?:[,!…]+|\.{3,})[ \t]*(?=\p{L})/gimu, "$1$2");
}

/** Remove word-attached dangling dashes from Fish delivery text. Keep dashes
 * between words and spaced dialogue interruptions intact. */
export function stripFishDanglingDashes(text: string): string {
  return text.replace(/(?<=\p{L})[-‐‑‒–—]+(?=[!?.,;:…。！？；：]|[ \t]*(?:[”"’']?[ \t]*\r?$))/gmu, "");
}

export function normalizeSpeechForProvider(text: string, language: string, narrationSettings: Parameters<typeof speechNormalizationSettingsFromNarration>[0], provider?: TTSProvider, model?: string) {
  const strategy = provider?.vocalizationStrategy?.(model) ?? { kind: "safe_normalize" as const };
  const input = provider?.name === "fish" ? stripFishDanglingDashes(stripFishLeadingHehe(stripStandaloneEllipsisLines(text))) : text;
  return speechNormalizationFingerprint(input, language, speechNormalizationSettingsFromNarration(narrationSettings), provider ? { ...strategy, provider: provider.name } : strategy);
}

function isEnglish(language: string) { return /^en(?:[-_]|$)/i.test(language.trim()); }
function escapeRegExp(value: string) { return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }
function canonicalAbbreviations(value: Record<string, string> | undefined) {
  return Object.fromEntries(Object.entries(value ?? {}).map(([key, spoken]) => [key.toLocaleUpperCase(), spoken.trim()] as const).sort(([left], [right]) => left.localeCompare(right)));
}
function looksLikeReference(source: string, offset: number) {
  const before = source.slice(Math.max(0, offset - 28), offset);
  return /\b(?:chapter|verse|psalm|genesis|exodus|matthew|mark|luke|john|romans|corinthians)(?:\s+\d+)?\s*$/iu.test(before);
}
function speakTime(value: string, mode: Exclude<TimeSpeechMode, "preserve">) {
  const match = /^(\d{1,2}):(\d{2})(?:\s*([AaPp])\.?\s*[Mm]\.)?$/u.exec(value.trim()); if (!match) return undefined;
  let hour = Number(match[1]), minute = Number(match[2]); const explicit = match[3]?.toLocaleLowerCase();
  if (mode === "natural_24h") return `${hour < 10 ? "zero " : ""}${speakInteger(hour)} ${minute === 0 ? "hundred" : minute < 10 ? `oh ${speakInteger(minute)}` : speakInteger(minute)}`;
  if (minute === 0 && !explicit && hour === 0) return "midnight";
  if (minute === 0 && !explicit && hour === 12) return "noon";
  const period = explicit ?? (hour >= 12 ? "p" : "a");
  if (hour === 0) hour = 12; else if (hour > 12) hour -= 12;
  const minuteWords = minute === 0 ? "" : minute < 10 ? ` oh ${speakInteger(minute)}` : ` ${speakInteger(minute)}`;
  return `${speakInteger(hour)}${minuteWords} ${period}.m.`;
}
function speakCurrency(value: string) {
  const match = /^\$(\d[\d,]*)(?:\.(\d{2}))?$/u.exec(value); if (!match) return undefined;
  const dollars = Number(match[1]!.replaceAll(",", "")); const cents = match[2] ? Number(match[2]) : 0;
  const base = `${speakInteger(dollars)} dollar${dollars === 1 ? "" : "s"}`;
  return cents ? `${base} and ${speakInteger(cents)} cent${cents === 1 ? "" : "s"}` : base;
}
export function speakInteger(value: number): string {
  if (!Number.isSafeInteger(value) || value < 0) return String(value);
  if (value < 20) return small[value]!;
  if (value < 100) return `${tens[Math.floor(value / 10)]}${value % 10 ? `-${small[value % 10]}` : ""}`;
  if (value < 1_000) return `${small[Math.floor(value / 100)]} hundred${value % 100 ? ` ${speakInteger(value % 100)}` : ""}`;
  const scales = [[1e15, "quadrillion"], [1e12, "trillion"], [1e9, "billion"], [1e6, "million"], [1e3, "thousand"]] as const;
  for (const [size, name] of scales) {
    if (value < size) continue;
    const remainder = value % size;
    return `${speakInteger(Math.floor(value / size))} ${name}${remainder ? ` ${speakInteger(remainder)}` : ""}`;
  }
  return String(value);
}
