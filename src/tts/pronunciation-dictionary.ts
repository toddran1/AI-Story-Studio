import { convert, pinyin } from "pinyin-pro";
import { hasActivePronunciation, type CanonicalEntity } from "../domain/story-bible.js";
import type { Story } from "../domain/story.js";
import type { PronunciationRule } from "../domain/pronunciation-dictionary.js";
import { isGenericCharacterLabel } from "../story-bible/entity-identity.js";

export const PRONUNCIATION_DICTIONARY_VERSION = "story-pronunciation-dictionary-v4-spoken-place-roots";
export type PronunciationPolicy = { sourceLanguage?: string; sourceLanguagePronunciation?: boolean; pronunciationDictionary?: PronunciationRule[] };
export function storyPronunciationPolicy(story: Story): PronunciationPolicy {
  return { sourceLanguage: story.sourceLanguage, sourceLanguagePronunciation: story.pipeline.tts.sourceLanguagePronunciation, pronunciationDictionary: story.pipeline.tts.pronunciationDictionary };
}
export function hasExplicitPronunciationGuidance(entity: CanonicalEntity): boolean {
  const value = entity.pronunciation;
  return Boolean(value && (value.source === "manual" || value.locked || value.customPronunciation || (hasActivePronunciation(value) && value.phoneticHint && (value.confidence === undefined || value.confidence >= .7))));
}
const romanized = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[\s'’\-1-5]/g, "");
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export function pronunciationMatches(text: string, word: string): Array<{ start: number; end: number }> {
  return [...text.matchAll(new RegExp(`(?<![\\p{L}\\p{N}_])${escaped(word)}(?![\\p{L}\\p{N}_])`, "giu"))].map(match => ({ start: match.index!, end: match.index! + match[0].length }));
}

export function splitPronunciationTitle(text: string) {
  const match = /^((?:(?:Senior|Junior|Elder|Younger|Big|Little)\s+(?:Brother|Sister)|(?:Young|Old)\s+Master|(?:Staff\s+Officer|Team\s+Leader)|(?:(?:Platoon|Company|Battalion|Regiment|Brigade|Division|Corps|Army)\s+)?Commander|Mr\.?|Mrs\.?|Ms\.?|Dr\.?|Miss|Brother|Sister|Master|Senior|Junior|Elder|Doctor|Professor|Captain|General|Lord|Lady|Sir|Madam|Teacher|King|Queen|Old|Lao)\s+)(.+)$/iu.exec(text);
  return match ? { prefix: match[1]!, name: match[2]! } : undefined;
}

export function sourcePlaceRoot(entity: CanonicalEntity) {
  if (entity.type !== "location" || !/市$/u.test(entity.originalName)) return undefined;
  return /^(.*) City$/iu.exec(entity.canonicalName)?.[1];
}

function entityNames(entity: CanonicalEntity) {
  return [entity.canonicalName, sourcePlaceRoot(entity), entity.originalName, ...entity.aliases, entity.preferredNarrationName, entity.localizedNaming?.fullName, entity.localizedNaming?.shortName,
    ...entity.aliasNarrationRules.map(rule => rule.replacement)].filter((name): name is string => Boolean(name) && (entity.type !== "character" || !isGenericCharacterLabel(name)));
}
/** A custom form can be an explicit request for the source pronunciation,
 * written with some or all tone marks. Keep deliberate alternate readings. */
export function sourceBackedToneMarkedName(entity: CanonicalEntity, policy: PronunciationPolicy): string | undefined {
  const value = entity.pronunciation;
  const custom = value?.customPronunciation?.normalize("NFC");
  const language = value?.sourceLanguage ?? policy.sourceLanguage ?? "";
  if (policy.sourceLanguagePronunciation === false || value?.mode !== "custom" || !custom
    || !/^(?:zh|cmn)(?:-|$)/i.test(language) || !/^\p{Script=Han}{2,12}$/u.test(entity.originalName)
    || withoutToneMarks(custom) === custom) return undefined;
  const reading = pinyin(entity.originalName, { toneType: "symbol", type: "array",
    surname: entity.type === "character" ? "head" : "off", toneSandhi: false, traditional: true }).join("");
  const compact = (name: string) => name.toLowerCase().replace(/[ \t]+/gu, "");
  const compatibleReading = new RegExp(`^${optionalPinyinTonePattern(compact(reading))}$`, "u");
  return compatibleReading.test(compact(custom)) ? custom : undefined;
}

/** Derived guidance is deliberately limited to source-backed Mandarin transliterations.
 * It never writes inferred pronunciations into protected canonical records. */
export function buildPronunciationDictionary(entities: readonly CanonicalEntity[], policy: PronunciationPolicy, conflicts?: Record<string, string[]>): PronunciationRule[] {
  const explicit = policy.pronunciationDictionary ?? [];
  const candidates = new Map<string, PronunciationRule[]>();
  const markedNames = new Map(entities.map(entity => [entity.id, sourceBackedToneMarkedName(entity, policy)]));
  const owners = new Map<string, Set<string>>();
  for (const entity of entities) for (const name of [...entityNames(entity), markedNames.get(entity.id)]) {
    if (!name) continue;
    const key = name.toLowerCase();
    const ids = owners.get(key) ?? new Set<string>();
    ids.add(entity.id);
    owners.set(key, ids);
  }
  if (policy.sourceLanguage && policy.sourceLanguagePronunciation !== false) for (const entity of entities) {
    const pronunciation = entity.pronunciation;
    const markedName = markedNames.get(entity.id);
    const placeRoot = sourcePlaceRoot(entity);
    const nativePlaceReading = placeRoot && pronunciation?.mode === "original_language" &&
      !pronunciation.locked && !pronunciation.phoneticHint && !pronunciation.customPronunciation;
    if (hasExplicitPronunciationGuidance(entity) && !markedName && !nativePlaceReading) continue;
    const language = pronunciation?.sourceLanguage ?? policy.sourceLanguage ?? "";
    // A Chinese source language is not evidence for Cantonese or another regional dialect.
    if (!/^(?:zh(?:-(?:CN|TW|HK|SG|Hant|Hans))?|cmn(?:-[A-Za-z0-9]+)*)$/i.test(language)) continue;
    const original = entity.originalName;
    if (!/^\p{Script=Han}{2,12}$/u.test(original)) continue;
    const sounds = pinyin(original, { toneType: "num", type: "array", surname: entity.type === "character" ? "head" : "off", toneSandhi: false, traditional: true }).map(syllable => /[1-5]$/.test(syllable) ? syllable : `${syllable}5`);
    if (!sounds.every(syllable => /^[a-züv:]+[1-5]$/u.test(syllable))) continue;
    for (const text of new Set([entity.canonicalName, placeRoot, ...entity.aliases, entity.preferredNarrationName, markedName].filter((name): name is string => Boolean(name) && (entity.type !== "character" || !isGenericCharacterLabel(name))))) {
      if ([entity.localizedNaming?.fullName, entity.localizedNaming?.shortName].some(name => name?.toLowerCase() === text.toLowerCase())) continue;
      const key = text.toLowerCase();
      if (owners.get(key)?.size !== 1) continue;
      const title = splitPronunciationTitle(text);
      const name = romanized(title?.name ?? text);
      const fullName = romanized(sounds.join(""));
      // A partial title alias needs an independently verified full name. A
      // translated source title such as 業哥 does not establish that mapping.
      const matched = fullName === name ? [sounds] : text === placeRoot && romanized(sounds.slice(0, -1).join("")) === name ? [sounds.slice(0, -1)] : title && romanized(entity.canonicalName) === fullName ? sounds.flatMap((_, start) => sounds.slice(start).flatMap((_, offset) => {
        const part = sounds.slice(start, start + offset + 1);
        return romanized(part.join("")) === name ? [part] : [];
      })) : [];
      if (matched.length !== 1) continue;
      const rule: PronunciationRule = { text, alphabet: "pinyin", phonemes: matched[0]!.join(" ") };
      candidates.set(key, [...(candidates.get(key) ?? []), rule]);
    }
  }
  const localizedNames = entities.flatMap(entity => [entity.localizedNaming?.fullName, entity.localizedNaming?.shortName].filter((name): name is string => Boolean(name)));
  const rules = [...candidates.values()].flatMap(items => new Set(items.map(item => item.phonemes)).size === 1 ? [items[0]!] : []);
  // Explicit story rules override derived defaults. A longer entity pronunciation
  // is handled by the existing entity wrapper before provider phoneme rendering.
  const derived = rules.filter(rule => !explicit.some(item => pronunciationMatches(rule.text, item.text).length > 0) && !localizedNames.some(name => pronunciationMatches(name, rule.text).length > 0));
  if (conflicts) for (const rule of derived) {
    const key = rule.text.toLowerCase();
    const owner = [...owners.get(key)!][0]!;
    const blocked = [...owners].filter(([name, ids]) => name.length > key.length && name.includes(key) && [...ids].some(id => id !== owner) && pronunciationMatches(name, key).length > 0).map(([name]) => name);
    if (blocked.length) conflicts[key] = blocked;
  }
  return [...derived, ...explicit].sort((a, b) => a.text.localeCompare(b.text));
}
export function dictionaryForText(text: string, rules: readonly PronunciationRule[]): PronunciationRule[] {
  return rules.filter(rule => pronunciationMatches(text, rule.text).length > 0);
}

const withoutToneMarks = (value: string) =>
  value.normalize("NFD").replace(/[\u0300\u0301\u0304\u030C]/gu, "").normalize("NFC");

export function pinyinSpellingKey(value: string) {
  return withoutToneMarks(value).toLowerCase().replace(/[ \t]+/gu, " ");
}

export function optionalPinyinTonePattern(name: string) {
  return name.split(/[ \t]+/u).map(word => [...word.normalize("NFC")].map(letter => {
    const plain = withoutToneMarks(letter);
    return plain === letter ? escaped(letter) : `(?:${escaped(letter)}|${escaped(plain)})`;
  }).join("")).join("[ \t]+");
}

function sourceToneSpelling(rule: PronunciationRule): string | undefined {
  if (withoutToneMarks(rule.text) !== rule.text) return rule.text;
  if (!/^[a-zü]+(?:[ \t]+[a-zü]+)*$/iu.test(rule.text)) return undefined;
  const tones = rule.phonemes.split(/\s+/u).map(syllable => convert(syllable, { format: "numToSymbol" })).join("");
  if (pinyinSpellingKey(rule.text).replaceAll(" ", "") !== pinyinSpellingKey(tones)) return undefined;
  let offset = 0;
  return rule.text.replace(/\p{L}/gu, letter => {
    const accented = tones[offset++]!;
    return letter === letter.toUpperCase() ? accented.toUpperCase() : accented;
  });
}

/** Match only spellings obtainable by dropping tone marks from an established
 * source-backed name. The observed spelling is still an exact wire rule. */
export function buildPinyinSpellingMatcher(
  entities: readonly CanonicalEntity[], rules: readonly PronunciationRule[], policy: PronunciationPolicy,
) {
  const owners = new Map<string, Set<string>>();
  for (const entity of entities) for (const name of [...entityNames(entity), sourceBackedToneMarkedName(entity, policy)]) {
    if (!name) continue;
    const key = pinyinSpellingKey(name);
    const ids = owners.get(key) ?? new Set<string>();
    ids.add(entity.id);
    owners.set(key, ids);
  }

  const explicit = (policy.pronunciationDictionary ?? []).map(rule => pinyinSpellingKey(rule.text));
  const candidates = rules.flatMap(rule => {
    const key = pinyinSpellingKey(rule.text);
    const nameOwners = owners.get(key);
    if (rule.alphabet !== "pinyin" || nameOwners?.size !== 1
      || explicit.some(name => pronunciationMatches(key, name).length > 0)) return [];
    const spelling = sourceToneSpelling(rule);
    if (!spelling || withoutToneMarks(spelling) === spelling) return [];
    const pattern = optionalPinyinTonePattern(spelling);
    return [{ rule, key, nameOwners, pattern: new RegExp(`(?<![\\p{L}\\p{M}\\p{N}_])${pattern}(?![\\p{L}\\p{M}\\p{N}_])`, "giu") }];
  });

  return (text: string, exactRules: PronunciationRule[]) => {
    if (!candidates.length) return exactRules;
    const foldedText = pinyinSpellingKey(text);
    const selected = new Map(exactRules.map(rule => [rule.text.toLowerCase(), rule]));
    let presentNames: Array<[string, Set<string>]> | undefined;
    for (const { rule, key, nameOwners, pattern } of candidates) for (const match of text.matchAll(pattern)) {
      const spelling = match[0];
      if (selected.has(spelling.toLowerCase())) continue;
      // If a longer known identity is present, let its own rule or the literal
      // text speak for it; don't guess from an overlapping name.
      presentNames ??= [...owners].filter(([name]) => foldedText.includes(name) && pronunciationMatches(foldedText, name).length);
      if (presentNames.some(([name, ids]) => name !== key && pronunciationMatches(name, key).length
        && [...ids].some(id => !nameOwners.has(id)))) continue;
      selected.set(spelling.toLowerCase(), { ...rule, text: spelling });
    }
    return [...selected.values()];
  };
}

const pinyinInitials = ["zh", "ch", "sh", "b", "p", "m", "f", "d", "t", "n", "l", "g", "k", "h", "j", "q", "x", "r", "z", "c", "s", "y", "w", ""];
const pinyinFinals = new Set(["a", "ai", "an", "ang", "ao", "e", "ei", "en", "eng", "er", "i", "ia", "ian", "iang", "iao", "ie", "in", "ing", "iong", "iu", "o", "ong", "ou", "u", "ua", "uai", "uan", "uang", "ue", "ui", "un", "uo", "ü", "üe", "üan", "ün"]);
const zeroInitialFinals = new Set(["a", "ai", "an", "ang", "ao", "e", "ei", "en", "eng", "er", "o", "ou"]);

/** Fish can read accented pinyin as English text (Xú -> "you"). Only names
 * explicitly marked with a tone in a Mandarin story become phoneme controls. */
export function buildToneMarkedPinyinRules(entities: readonly CanonicalEntity[], policy: PronunciationPolicy): PronunciationRule[] {
  if (!/^(?:zh(?:-|$)|cmn(?:-|$))/i.test(policy.sourceLanguage ?? "")) return [];
  const candidates = new Map<string, Set<string>>();
  for (const entity of entities) {
    const pronunciation = entity.pronunciation;
    if (pronunciation?.sourceLanguage && !/^(?:zh(?:-|$)|cmn(?:-|$))/i.test(pronunciation.sourceLanguage)) continue;
    const forms = [entity.localizedNaming ? undefined : entity.preferredNarrationName,
      ...(pronunciation && hasExplicitPronunciationGuidance(entity) ? [pronunciation.customPronunciation] : [])].filter((name): name is string => Boolean(name));
    for (const form of forms) for (const token of form.normalize("NFC").match(/[\p{L}\p{M}]+/gu) ?? []) {
      if (!/[āáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜ]/iu.test(token)) continue;
      const numbered = convert(token, { format: "symbolToNum" }).toLowerCase();
      const match = /^([a-zü]+)([1-4])$/u.exec(numbered);
      if (!match || !pinyinInitials.some(initial => match[1]!.startsWith(initial) && (initial ? pinyinFinals : zeroInitialFinals).has(match[1]!.slice(initial.length)))) continue;
      const key = token.toLocaleLowerCase();
      const readings = candidates.get(key) ?? new Set<string>(); readings.add(numbered); candidates.set(key, readings);
    }
  }
  const explicit = policy.pronunciationDictionary ?? [];
  return [...candidates].filter(([token, readings]) => readings.size === 1 && !explicit.some(rule => pronunciationMatches(rule.text, token).length > 0))
    .map(([text, readings]) => ({ text, alphabet: "pinyin" as const, phonemes: [...readings][0]! }));
}
