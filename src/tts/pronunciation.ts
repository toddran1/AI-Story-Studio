import { splitSpokenName } from "./mandarin-tone-check.js";
import { z } from "zod";
import { buildPinyinSpellingMatcher, buildPronunciationDictionary, buildToneMarkedPinyinRules, dictionaryForText, hasExplicitPronunciationGuidance, PRONUNCIATION_DICTIONARY_VERSION, optionalPinyinTonePattern, pinyinSpellingKey, pronunciationMatches, sourceBackedToneMarkedName, sourcePlaceRoot, splitPronunciationTitle, type PronunciationPolicy } from "./pronunciation-dictionary.js";
import { pronunciationSchema, hasActivePronunciation, type CanonicalEntity, type EntityPronunciation } from "../domain/story-bible.js";
import type { LLMProvider } from "../llm/provider.js";
import type { StageModelConfig } from "../domain/provider.js";
import { fingerprint } from "../utils/hash.js";
import { logger } from "../utils/logger.js";
import { isGenericCharacterLabel, normalizeEntityName } from "../story-bible/entity-identity.js";
import type { TTSProvider } from "./provider.js";

export const PRONUNCIATION_VERSION = "pronunciation-v2-preserve-titles";
// OpenAI strict structured outputs represent optional fields as required,
// nullable fields. Accept that wire shape, then restore the canonical record.
const pronunciationSuggestionSchema = z.object({
  ...pronunciationSchema.shape,
  sourceLanguage: pronunciationSchema.shape.sourceLanguage.nullable(),
  originalText: pronunciationSchema.shape.originalText.nullable(),
  romanization: pronunciationSchema.shape.romanization.nullable(),
  ipa: pronunciationSchema.shape.ipa.nullable(),
  phoneticHint: pronunciationSchema.shape.phoneticHint.nullable(),
  customPronunciation: pronunciationSchema.shape.customPronunciation.nullable(),
  locked: pronunciationSchema.shape.locked.nullable(),
  confidence: pronunciationSchema.shape.confidence.nullable(),
  needsReview: pronunciationSchema.shape.needsReview.nullable(),
  evidence: pronunciationSchema.shape.evidence.nullable(),
  source: pronunciationSchema.shape.source.nullable(),
  updatedAt: pronunciationSchema.shape.updatedAt.nullable(),
}).strict();

function canonicalPronunciation(value: z.infer<typeof pronunciationSuggestionSchema> | null): EntityPronunciation | undefined {
  if (value === null) return undefined;
  return pronunciationSchema.parse(Object.fromEntries(Object.entries(value).filter(([, field]) => field !== null)));
}
export type PronunciationSourceEvidence = { chapter: number; sourceText: string; reason: string };
export type PronunciationOccurrence = {
  entityId: string; surfaceText: string; start: number; end: number;
  canonicalName?: string;
  pronunciation: EntityPronunciation;
};
export type PronunciationCapabilities = { ipa?: boolean; dictionary?: boolean; ssml?: boolean; languageTags?: boolean; phoneticText?: boolean };

/** Identity aliases may describe a person without spelling that person's name. */
function pronunciationNames(entity: CanonicalEntity): string[] {
  const primary = [entity.canonicalName, entity.preferredNarrationName,
    entity.localizedNaming?.fullName, entity.localizedNaming?.shortName].filter((name): name is string => Boolean(name));
  const guidance = entity.pronunciation;
  if (guidance?.mode === "custom") return primary.filter(name => entity.type !== "character" || !isGenericCharacterLabel(name));
  const aliases = [entity.originalName, ...entity.aliases].filter(Boolean);
  if (entity.type === "location") {
    aliases.push(entity.canonicalName.replace(/\s+(City|Town|Village|Province)$/i, ""));
  }
  if (entity.type !== "character") return [...primary, ...aliases];
  const canonical = normalizeEntityName(entity.canonicalName);
  const variants = aliases.filter(alias => {
    if (normalizeEntityName(alias) === canonical) return true;
    const title = splitPronunciationTitle(alias);
    return title && guidance?.phoneticHint && titledNameHint(title.name, entity.canonicalName, guidance.phoneticHint) !== undefined;
  });
  return [...primary, ...variants].filter(name => !isGenericCharacterLabel(name));
}

/** A titled alias may pronounce only the name tokens it actually contains. */
function titledNameHint(name: string, canonical: string, spoken: string): string | undefined {
  const canonicalName = splitPronunciationTitle(canonical)?.name ?? canonical;
  const spokenName = splitPronunciationTitle(spoken)?.name ?? spoken;
  const roots = canonicalName.trim().split(/\s+/u);
  const hints = spokenName.trim().split(/\s+/u);
  const nameKey = normalizeEntityName(name);
  // A source hint that also pronounces an honorific (e.g. "yeh guh")
  // cannot safely replace a single name token in "Brother Ye".
  if (roots.length !== hints.length) return undefined;
  if (nameKey === normalizeEntityName(canonicalName)) return spokenName;
  const count = name.trim().split(/\s+/u).length;
  const starts = roots.flatMap((_, start) =>
    normalizeEntityName(roots.slice(start, start + count).join(" ")) === nameKey ? [start] : []);
  return starts.length === 1 ? hints.slice(starts[0]!, starts[0]! + count).join(" ") : undefined;
}

/** Resolve again for each actual request, so censor splitting cannot corrupt offsets. */
export function pronunciationProvider(provider: TTSProvider, entities: readonly CanonicalEntity[], policy: PronunciationPolicy = {}): TTSProvider {
  const conflicts: Record<string, string[]> = Object.create(null);
  const dictionary = buildPronunciationDictionary(entities, policy, conflicts);
  const matchPinyinSpellings = provider.name === "fish" ? buildPinyinSpellingMatcher(entities, dictionary, policy) : undefined;
  const pinyinRules = provider.name === "fish" ? buildToneMarkedPinyinRules(entities, policy) : [];
  const rulesForText = (text: string, exactChunk = false, occurrences?: PronunciationOccurrence[]) => {
    const spoken = exactChunk ? text : adaptPronunciationText(text, occurrences ?? resolvePronunciations(text, entities), provider.pronunciationCapabilities ?? {});
    // A manual spoken form can introduce a dictionary key (Kyrie -> Kyree).
    // Select against both forms; final bounded replacement still happens only
    // after provider preparation, with protected manual names left intact.
    const input = `${text}\n${spoken}`;
    const exactRules = dictionaryForText(input, dictionary);
    return matchPinyinSpellings?.(input, exactRules) ?? exactRules;
  };
  const pinyinForText = (text: string, exactChunk = false, occurrences?: PronunciationOccurrence[]) => {
    const spoken = exactChunk ? text : adaptPronunciationText(text, occurrences ?? resolvePronunciations(text, entities), provider.pronunciationCapabilities ?? {});
    return dictionaryForText(`${text}\n${spoken}`, pinyinRules);
  };
  const protectedTerms = entities.flatMap(entity => {
    const placeRoot = sourcePlaceRoot(entity);
    const pronunciation = entity.pronunciation;
    const nativePlaceReading = pronunciation?.mode === "original_language" && !pronunciation.locked &&
      !pronunciation.phoneticHint && !pronunciation.customPronunciation &&
      dictionary.some(rule => rule.text === placeRoot && rule.alphabet === "pinyin");
    const configured = hasExplicitPronunciationGuidance(entity) && !sourceBackedToneMarkedName(entity, policy) && !nativePlaceReading;
    return [
      ...(configured ? [...pronunciationNames(entity), pronunciation?.customPronunciation, pronunciation?.phoneticHint] : []),
    ].filter((name): name is string => Boolean(name) && (entity.type !== "character" || !isGenericCharacterLabel(name)));
  });
  const knownNames = provider.name !== "fish" ? [] : [...new Set(entities.filter(entity => entity.type === "character" || entity.type === "location")
    .flatMap(entity => [entity.canonicalName, entity.preferredNarrationName, entity.localizedNaming?.fullName])
    .filter((name): name is string => Boolean(name && /\p{L}\s+\p{L}/u.test(name) && !isGenericCharacterLabel(name))))];
  if (!dictionary.length && !pinyinRules.length && !knownNames.length && !entities.some(entity => hasActivePronunciation(entity.pronunciation))) return provider;
  return {
    name: provider.name, inputNormalizationVersion: provider.inputNormalizationVersion,
    pronunciationCapabilities: provider.pronunciationCapabilities,
    vocalizationCapabilities: provider.vocalizationCapabilities,
    vocalizationStrategy: provider.vocalizationStrategy?.bind(provider),
    resolveReferenceId: provider.resolveReferenceId?.bind(provider),
    validateConfiguration: () => provider.validateConfiguration(),
    spokenNames: provider.name === "fish" ? text => {
      const matched = new Map(knownNames.filter(name => pronunciationMatches(text, name).length)
        .map(name => [name.toLowerCase(), splitSpokenName(name)]));
      for (const rule of rulesForText(text, true)) if (rule.alphabet === "pinyin") {
        matched.set(rule.text.toLowerCase(), splitSpokenName(rule.text, rule.phonemes));
      }
      return [...matched.values()];
    } : undefined,
    mandarinRules: provider.name === "fish" ? text => rulesForText(text, true).filter(rule => rule.alphabet === "pinyin") : undefined,
    pronunciationFingerprint: text => { const rules = rulesForText(text); const pinyin = pinyinForText(text); return rules.length || pinyin.length ? fingerprint({ version: PRONUNCIATION_DICTIONARY_VERSION, rules, conflicts: rules.map(rule => conflicts[rule.text.toLowerCase()] ?? []), ...(pinyin.length ? { pinyin } : {}) }) : undefined; },
    prepareSegments: provider.prepareSegments ? request => provider.prepareSegments!({ ...request, pronunciation: request.exactChunk ? [] : (request.pronunciation ?? resolvePronunciations(request.text, entities)) }) : undefined,
    synthesize: request => provider.synthesize({
      ...request,
      pronunciationDictionary: request.pronunciationDictionary ?? rulesForText(request.text, request.exactChunk, request.pronunciation),
      pronunciationPinyinRules: request.pronunciationPinyinRules ?? pinyinForText(request.text, request.exactChunk, request.pronunciation),
      pronunciationProtectedTerms: request.pronunciationProtectedTerms ?? protectedTerms,
      pronunciationIdentityConflicts: request.pronunciationIdentityConflicts ?? conflicts,
      pronunciation: request.exactChunk ? [] : (request.pronunciation ?? resolvePronunciations(request.text, entities)),
    }),
  };
}

/** Resolve exact, bounded identity references; ambiguous aliases are deliberately left alone. */
export function resolvePronunciations(text: string, entities: readonly CanonicalEntity[]): PronunciationOccurrence[] {
  const candidates: PronunciationOccurrence[] = [];
  for (const entity of entities) {
    // A record without usable guidance cannot change speech and must not veto
    // a manual pronunciation for a duplicate or overlapping name.
    const guidance = entity.pronunciation;
    if (!guidance || !hasRenderablePronunciation(guidance)) continue;
    for (const name of new Set(pronunciationNames(entity))) {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      // A plain-pinyin override for the same source-backed display name also
      // applies when a chapter uses only some of that name's written tones.
      const plainPinyinOverride = guidance.mode === "custom" && /^(?:zh|cmn)(?:-|$)/i.test(guidance.sourceLanguage ?? "")
        && /^\p{Script=Han}{2,12}$/u.test(entity.originalName)
        && name === entity.preferredNarrationName && /[\u0300\u0301\u0304\u030C]/u.test(name.normalize("NFD"))
        && pinyinSpellingKey(name) === pinyinSpellingKey(entity.canonicalName)
        && pinyinSpellingKey(name) === guidance.customPronunciation?.toLowerCase();
      const form = plainPinyinOverride ? optionalPinyinTonePattern(name)
        : guidance.mode === "custom" ? escaped.replace(/[ \t]+/gu, "[ \\t]+") : escaped;
      const pattern = new RegExp(`(?<![\\p{L}\\p{M}\\p{N}_])${form}(?![\\p{L}\\p{M}\\p{N}_])`, "giu");
      const localized = [entity.localizedNaming?.fullName, entity.localizedNaming?.shortName].some(value => value?.toLocaleLowerCase() === name.toLocaleLowerCase());
      const preferred = entity.preferredNarrationName?.toLocaleLowerCase() === name.toLocaleLowerCase() && name.toLocaleLowerCase() !== entity.canonicalName.toLocaleLowerCase();
      if (guidance.mode === "automatic" && (localized || preferred || entity.aliasNarrationRules.some(rule => rule.behavior === "custom" && rule.replacement?.toLocaleLowerCase() === name.toLocaleLowerCase()))) continue;
      for (const match of text.matchAll(pattern)) {
        const start = match.index!, end = start + match[0].length;
        let pronunciation = guidance;
        const shortName = entity.localizedNaming?.shortName;
        if (pronunciation.mode === "custom" && shortName?.toLocaleLowerCase() === name.toLocaleLowerCase()) {
          const fullName = entity.localizedNaming?.fullName ?? entity.preferredNarrationName;
          const roots = fullName?.trim().split(/\s+/) ?? [];
          const hints = pronunciation.customPronunciation?.trim().split(/\s+/) ?? [];
          const short = shortName.trim().split(/\s+/);
          if (roots.length > short.length) {
            const positions = roots.flatMap((_, index) => roots.slice(index, index + short.length).map(value => value.toLocaleLowerCase()).join(" ") === short.map(value => value.toLocaleLowerCase()).join(" ") ? [index] : []);
            // Only split an explicitly configured short name with a unique,
            // one-to-one name/hint token mapping. Ambiguous hints stay unforced.
            if (positions.length !== 1) continue;
            if (roots.length === hints.length) {
              pronunciation = { ...pronunciation, customPronunciation: hints.slice(positions[0], positions[0]! + short.length).join(" ") };
            } else if (hints.at(-1)?.toLocaleLowerCase() === roots.at(-1)?.toLocaleLowerCase()) {
              continue;
            }
          }
        }
        candidates.push({ entityId: entity.id, surfaceText: match[0], start, end, pronunciation, canonicalName: entity.canonicalName });
      }
    }
  }
  candidates.sort((a, b) => a.start - b.start || b.end - a.end);
  const result: PronunciationOccurrence[] = [];
  for (const candidate of candidates) {
    if (candidates.some(other => other.entityId !== candidate.entityId && other.start < candidate.end && other.end > candidate.start &&
      // Equal spans and partial overlaps are ambiguous. A longer full name
      // unambiguously owns its contained surname or short alias.
      !(candidate.start <= other.start && candidate.end >= other.end && (candidate.start < other.start || candidate.end > other.end)))) continue;
    if (result.some(other => other.start < candidate.end && other.end > candidate.start)) continue;
    result.push(candidate);
  }
  return result;
}

function hasRenderablePronunciation(pronunciation: EntityPronunciation | undefined): boolean {
  if (!pronunciation || !hasActivePronunciation(pronunciation)) return false;
  if (pronunciation.mode === "custom") return Boolean(pronunciation.customPronunciation);
  return (pronunciation.confidence === undefined || pronunciation.confidence >= .7) && Boolean(pronunciation.phoneticHint || pronunciation.ipa);
}

/** Only sound-relevant fields and referenced identities affect reuse. */
export function pronunciationFingerprint(occurrences: readonly PronunciationOccurrence[], text?: string): string | undefined {
  if (!occurrences.length) return undefined;
  return fingerprint({ version: PRONUNCIATION_VERSION, occurrences: occurrences.map(({ entityId, canonicalName, surfaceText, start, end, pronunciation: p }) => ({
    entityId, canonicalName, surfaceText, start, end, language: p.sourceLanguage, original: p.originalText,
    romanization: p.romanization, ipa: p.ipa, hint: p.phoneticHint, mode: p.mode, custom: p.customPronunciation, hintEnabled: p.confidence === undefined || p.confidence >= .7,
    ...(splitPronunciationTitle(surfaceText) ? { titledRendering: phoneticPronunciation({ entityId, canonicalName, surfaceText, start, end, pronunciation: p }) } : {}),
    ...(text && hasAlreadySpokenPrefix(text, { surfaceText, start }, p.mode === "custom" ? p.customPronunciation : p.phoneticHint) ? { alreadySpokenPrefix: true } : {}),
  })) });
}

/** A short alias can sit inside an already spoken full name. Replacing just the
 * alias with a full-name hint would say the surname twice. */
function hasAlreadySpokenPrefix(text: string, occurrence: Pick<PronunciationOccurrence, "surfaceText" | "start">, spoken: string | undefined): boolean {
  const fold = (value: string) => value.normalize("NFD").replace(/\p{M}/gu, "").replace(/[ \t]+/gu, " ").toLocaleLowerCase();
  const spokenWords = spoken?.trim().split(/[ \t]+/u) ?? [];
  const surfaceWords = occurrence.surfaceText.trim().split(/[ \t]+/u);
  if (spokenWords.length <= surfaceWords.length || fold(spokenWords.slice(-surfaceWords.length).join(" ")) !== fold(occurrence.surfaceText)) return false;
  const before = text.slice(0, occurrence.start);
  if (!/[ \t]$/u.test(before)) return false;
  const line = before.slice(before.lastIndexOf("\n") + 1).trimEnd();
  const prefix = spokenWords.slice(0, -surfaceWords.length);
  return fold(line.split(/[ \t]+/u).slice(-prefix.length).join(" ")) === fold(prefix.join(" "));
}

function phoneticPronunciation({ pronunciation: p, surfaceText, canonicalName }: PronunciationOccurrence): string | undefined {
  // Romanization is metadata, not automatically an English phonetic spelling.
  const spoken = p.mode === "custom" ? p.customPronunciation : (p.confidence !== undefined && p.confidence < .7 ? undefined : p.phoneticHint);
  if (!spoken) return undefined;
  const title = splitPronunciationTitle(surfaceText);
  if (title) {
    const hint = titledNameHint(title.name, canonicalName ?? surfaceText, spoken);
    return hint === undefined ? undefined : title.prefix + hint;
  }
  // A translated place suffix remains audible; hints describe the foreign root.
  const suffix = /\s+(City|Town|Village|Province)$/i.exec(surfaceText)?.[0];
  return suffix && !spoken.toLocaleLowerCase().endsWith(suffix.toLocaleLowerCase()) ? spoken + suffix : spoken;
}

/** Provider fallback works on a separate synthesis string, never the stored manuscript. */
export function adaptPronunciationText(text: string, occurrences: readonly PronunciationOccurrence[], capabilities: PronunciationCapabilities): string {
  if (!capabilities.phoneticText) return text;
  let result = text;
  for (const occurrence of [...occurrences].sort((a, b) => b.start - a.start)) {
    if (text.slice(occurrence.start, occurrence.end) !== occurrence.surfaceText) continue;
    const rendered = phoneticPronunciation(occurrence);
    if (!rendered || hasAlreadySpokenPrefix(text, occurrence, rendered)) continue;
    result = result.slice(0, occurrence.start) + rendered + result.slice(occurrence.end);
  }
  return result;
}

export async function enrichPronunciation(provider: LLMProvider, config: StageModelConfig, entity: CanonicalEntity, sourceLanguage: string, evidence: PronunciationSourceEvidence[] = []) {
  if (entity.pronunciation?.locked || entity.pronunciation?.source === "manual" || (entity.pronunciation && entity.pronunciation.mode !== "automatic")) return { pronunciation: entity.pronunciation };
  try {
    const result = await provider.generateStructured({ model: config.model, schemaName: "entity_pronunciation", schema: z.object({ pronunciation: pronunciationSuggestionSchema.nullable() }),
      instructions: "Enrich one foreign story entity for pronunciation inside English narration. Source evidence is authoritative: identify original-language spelling only when the supplied novel evidence establishes it; never guess characters from a romanized name. Return null for ordinary translated English terms. For uncertain identity, return automatic mode with low confidence, needsReview true, and omit originalText/romanization/phoneticHint rather than inventing data. For Mandarin use tone-marked Hanyu Pinyin. Infer the actual source language from script and evidence; do not assume all names are Mandarin. Provide a practical English-readable phoneticHint only when confident. Use original_language mode for a confident source-language identity, otherwise automatic mode. Keep identity and localized display names unchanged. Use ai source. Never put provider-specific control tags in metadata.",
      input: JSON.stringify({ entity, storySourceLanguage: sourceLanguage, sourceEvidence: evidence }) });
    return { pronunciation: canonicalPronunciation(result.value.pronunciation), usage: result.usage };
  } catch (error) {
    // Pronunciation enrichment creates reviewable suggestions, not a prerequisite
    // for synthesis. A malformed suggestion must not block otherwise valid audio.
    if (!isStructuredShapeError(error)) throw error;
    logger.warn({ event: "tts.pronunciation.invalid_suggestion", provider: provider.name, model: config.model, entityId: entity.id,
      err: error instanceof Error ? error.message : String(error) }, "Skipping invalid optional pronunciation suggestion");
    return { pronunciation: undefined };
  }
}

/** Batch compatible automatic entities to reduce provider calls while retaining per-entity evidence. */
export async function enrichPronunciationBatch(provider: LLMProvider, config: StageModelConfig, entities: Array<{ entity: CanonicalEntity; evidence: PronunciationSourceEvidence[] }>, sourceLanguage: string) {
  const schema = z.object({ results: z.array(z.object({ entityId: z.string(), pronunciation: pronunciationSuggestionSchema.nullable() })).max(entities.length) });
  try {
    const result = await provider.generateStructured({ model: config.model, schemaName: "entity_pronunciation_batch", schema,
      instructions: "Enrich these foreign story entities for English narration. Each entity has evidence from its own source novel. Never infer original script from an English transliteration alone. For each item, use original-language spelling only when its supplied evidence establishes it. Return null for ordinary English terms. For unresolved identity, return automatic mode, low confidence, needsReview true, and no guessed originalText, romanization, or phoneticHint. Mandarin romanization must use tone-marked Hanyu Pinyin. Use original_language mode for a confident source-language identity. Keep each entity ID exactly as supplied; do not return an item for a different ID.",
      input: JSON.stringify({ storySourceLanguage: sourceLanguage, entities }) });
    const allowed = new Set(entities.map(item => item.entity.id));
    // null marks an explicit "ordinary translated term, no guidance needed"
    // answer; only an entity missing from the results is unresolved.
    return { pronunciations: new Map(result.value.results.filter(item => allowed.has(item.entityId)).map(item => [item.entityId, canonicalPronunciation(item.pronunciation) ?? null])), usage: result.usage };
  } catch (error) {
    // A malformed batch response (e.g. the model omitted the results array)
    // must not abort the whole job: retry the same entities one at a time.
    // Genuine request failures (auth, network, quota) still propagate.
    if (!isStructuredShapeError(error)) throw error;
    // Surface the raw-response excerpt (embedded by the provider) so the batch
    // contract can be fixed instead of silently paying for per-entity retries.
    logger.warn({ provider: provider.name, model: config.model, entities: entities.length, err: error instanceof Error ? error.message : String(error) },
      "Pronunciation batch response was malformed; falling back to per-entity enrichment");
    const pronunciations = new Map<string, EntityPronunciation | null>();
    const usages: Array<{ requestId?: string; inputTokens?: number; outputTokens?: number; cachedTokens?: number }> = [];
    for (const item of entities) {
      const result = await enrichPronunciation(provider, config, item.entity, sourceLanguage, item.evidence);
      pronunciations.set(item.entity.id, result.pronunciation ?? null);
      if (result.usage) usages.push(result.usage);
    }
    const sum = (key: "inputTokens" | "outputTokens" | "cachedTokens") => usages.some(usage => usage[key] !== undefined) ? usages.reduce((total, usage) => total + (usage[key] ?? 0), 0) : undefined;
    return { pronunciations, usage: usages.length ? { requestId: usages.map(usage => usage.requestId).filter(Boolean).join(",") || undefined, inputTokens: sum("inputTokens"), outputTokens: sum("outputTokens"), cachedTokens: sum("cachedTokens") } : undefined };
  }
}

function isStructuredShapeError(error: unknown): boolean {
  for (let current: unknown = error; current; current = (current as { cause?: unknown }).cause) {
    if (current instanceof z.ZodError || current instanceof SyntaxError) return true;
  }
  return false;
}
