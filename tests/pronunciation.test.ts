import { describe, expect, it } from "vitest";
import { canonicalEntitySchema, hasActivePronunciation, pronunciationSchema } from "../src/domain/story-bible.js";
import { adaptPronunciationText, enrichPronunciation, enrichPronunciationBatch, pronunciationFingerprint, pronunciationProvider, resolvePronunciations } from "../src/tts/pronunciation.js";
import { normalizeSpeechText } from "../src/tts/speech-normalization.js";
import { ProviderError } from "../src/pipeline/errors.js";
import type { LLMProvider } from "../src/llm/provider.js";

const entity = canonicalEntitySchema.parse({ id: "ent_123456789012345678901234", type: "character", canonicalName: "Jiang Yue", originalName: "江月", aliases: ["Mr. Jiang"], firstAppearance: 1, lastKnownAppearance: 2,
  pronunciation: { mode: "automatic", sourceLanguage: "zh-CN", romanization: "Jiāng Yuè", phoneticHint: "Jyang Yweh", confidence: .9 } });

describe("provider-neutral pronunciation foundation", () => {
  it("does not apply a person's pronunciation to shared role labels", () => {
    const nong = canonicalEntitySchema.parse({ ...entity, canonicalName: "Nong Guanghe", aliases: ["Family Head", "Grandpa", "Nong Family Head"], pronunciation: { mode: "custom", customPronunciation: "Nong Gwang-huh", source: "manual" } });
    expect(resolvePronunciations("The Family Head met Grandpa.", [nong])).toEqual([]);
    expect(resolvePronunciations("Nong Family Head spoke.", [nong])).toEqual([]);
  });
  it("keeps commander titles audible when a character has an original-language hint", () => {
    const bai = canonicalEntitySchema.parse({ ...entity, canonicalName: "Bai Le", originalName: "Bai Le",
      aliases: ["Battalion Commander", "Battalion Commander Bai", "Company Commander"],
      pronunciation: { mode: "original_language", phoneticHint: "bye luh", source: "manual" } });
    const text = "The Battalion Commander met the Company Commander. Battalion Commander Bai spoke. Bai Le waved.";
    const occurrences = resolvePronunciations(text, [bai]);
    expect(occurrences.map(item => item.surfaceText)).toEqual(["Battalion Commander Bai", "Bai Le"]);
    expect(adaptPronunciationText(text, occurrences, { phoneticText: true }))
      .toBe("The Battalion Commander met the Company Commander. Battalion Commander bye spoke. bye luh waved.");
  });
  it.each(["automatic", "original_language"] as const)("limits %s hints to written names and their spelling variants", mode => {
    const lei = canonicalEntitySchema.parse({ ...entity, canonicalName: "Lei Ming", originalName: "head of the military",
      aliases: ["Ice Falcon King", "Ice Falcon King Lei Ming", "Leiming", "Ming", "Staff Officer Lei"],
      pronunciation: { mode, phoneticHint: "lay ming", source: "manual" } });
    const text = "The head of the military met the Ice Falcon King. Ice Falcon King Lei Ming thanked Ming, Staff Officer Lei, and Leiming.";
    const occurrences = resolvePronunciations(text, [lei]);
    expect(occurrences.map(item => item.surfaceText)).toEqual(["Lei Ming", "Staff Officer Lei", "Leiming"]);
    expect(adaptPronunciationText(text, occurrences, { phoneticText: true }))
      .toBe("The head of the military met the Ice Falcon King. Ice Falcon King lay ming thanked Ming, Staff Officer lay, and lay ming.");
  });
  it("keeps a separate name alias and uses the address actually present in the narration", () => {
    const gang = canonicalEntitySchema.parse({ ...entity, canonicalName: "Brother Gang", originalName: "Brother Gang",
      aliases: ["Liu Gang", "Old Gang"], pronunciation: { mode: "original_language", phoneticHint: "Brother gahng" } });
    const text = "Liu Gang waved. Old Gang sat down. Brother Gang stood.";
    expect(adaptPronunciationText(text, resolvePronunciations(text, [gang]), { phoneticText: true }))
      .toBe("Liu Gang waved. Old gahng sat down. Brother gahng stood.");
  });
  it("applies a custom pronunciation only to canonical and preferred names in the chapter 967 example", () => {
    const zhou = canonicalEntitySchema.parse({ ...entity, canonicalName: "Zhou Ao", originalName: "周傲",
      preferredNarrationName: "Zhou Al", aliases: ["Vice President", "Vice Guild Master Zhou Ao", "Vice President Zhou", "Vice Guild Master"],
      aliasNarrationRules: [{ alias: "Vice President Zhou", behavior: "custom", replacement: "Deputy Zhou" }],
      pronunciation: { mode: "custom", customPronunciation: "joe owl", source: "manual" } });
    const text = "Vice President Xiè Tianbao met Vice Guild Master Zhou Ao. Vice President Zhou and Deputy Zhou left. Zhou Al waved.";
    const occurrences = resolvePronunciations(text, [zhou]);
    expect(occurrences.map(item => item.surfaceText)).toEqual(["Zhou Ao", "Zhou Al"]);
    expect(adaptPronunciationText(text, occurrences, { phoneticText: true }))
      .toBe("Vice President Xiè Tianbao met Vice Guild Master joe owl. Vice President Zhou and Deputy Zhou left. joe owl waved.");
    expect(resolvePronunciations("周傲", [zhou])).toEqual([]);
  });

  it("leaves a short alias alone inside and outside a full name", () => {
    const tianxiang = canonicalEntitySchema.parse({ ...entity, canonicalName: "Xu Tianxiang", originalName: "徐天祥", aliases: ["Tianxiang"], preferredNarrationName: "Xú  Tianxiang",
      pronunciation: { mode: "custom", customPronunciation: "Xú  Tianxiang", source: "manual" } });
    const text = "Xú Tianxiang arrived. Tianxiang stayed.";
    expect(resolvePronunciations(text, [tianxiang]).map(item => item.surfaceText)).toEqual(["Xú Tianxiang"]);
  });

  it("keeps canonical titles and does not expand an alias on a new line", () => {
    const titled = canonicalEntitySchema.parse({ ...entity, canonicalName: "Doctor Xu Tianxiang", originalName: "徐天祥", aliases: ["Tianxiang"],
      pronunciation: { mode: "custom", customPronunciation: "Doctor Xú Tianxiang", source: "manual" } });
    const text = "Doctor Xu Tianxiang arrived.\nDoctor Xú\nTianxiang left.";
    const occurrences = resolvePronunciations(text, [titled]);
    expect(adaptPronunciationText(text, occurrences, { phoneticText: true })).toBe("Doctor Xú Tianxiang arrived.\nDoctor Xú\nTianxiang left.");
  });

  it("does not let an unguided duplicate suppress a manual full-name pronunciation", () => {
    const guided = canonicalEntitySchema.parse({ ...entity, canonicalName: "Xu Tianxiang", originalName: "徐天祥", aliases: ["Tianxiang"],
      pronunciation: { mode: "custom", customPronunciation: "Xú Tianxiang", source: "manual" } });
    const unguided = canonicalEntitySchema.parse({ ...guided, id: "ent_abcdef0123456789abcdef01", pronunciation: { mode: "automatic", source: "ai" } });
    const text = "Xu Tianxiang arrived.";
    expect(resolvePronunciations(text, [guided, unguided]).map(item => item.surfaceText)).toEqual(["Xu Tianxiang"]);
    expect(adaptPronunciationText(text, resolvePronunciations(text, [guided, unguided]), { phoneticText: true })).toBe("Xú Tianxiang arrived.");
  });

  it("uses a longer full name over another entity's contained surname but keeps equal names ambiguous", () => {
    const li = canonicalEntitySchema.parse({ ...entity, canonicalName: "Li", originalName: "李", aliases: [],
      pronunciation: { mode: "custom", customPronunciation: "Lee", source: "manual" } });
    const liMing = canonicalEntitySchema.parse({ ...entity, id: "ent_abcdef0123456789abcdef01", canonicalName: "Li Ming", originalName: "李明", aliases: [],
      pronunciation: { mode: "custom", customPronunciation: "Lee Ming", source: "manual" } });
    const text = "Li Ming met Li.";
    expect(resolvePronunciations(text, [li, liMing]).map(item => item.surfaceText)).toEqual(["Li Ming", "Li"]);
    expect(adaptPronunciationText(text, resolvePronunciations(text, [li, liMing]), { phoneticText: true })).toBe("Lee Ming met Lee.");
    expect(resolvePronunciations("Li Ming", [liMing, { ...liMing, id: "ent_000000000000000000000000" }])).toEqual([]);
  });

  it.each([
    ["Asher Sterling", "Asher", "Ash-er Sterling", "Friend Ash"],
    ["Kyrie Lamb", "Kyrie", "Kyree Lamb", "Boss Ky"],
  ])("does not expand custom nicknames with %s's full pronunciation", (fullName, shortName, hint, nickname) => {
    const person = canonicalEntitySchema.parse({ ...entity, preferredNarrationName: fullName, localizedNaming: { locale: "en-US", fullName, shortName, usageMode: "ai_contextual" }, aliasNarrationRules: [{ alias: "Friend Su", behavior: "custom", replacement: nickname }], pronunciation: { mode: "custom", customPronunciation: hint } });
    const text = `${nickname} greeted ${shortName}. ${fullName} waved.`;
    expect(adaptPronunciationText(text, resolvePronunciations(text, [person]), { phoneticText: true }))
      .toBe(`${nickname} greeted ${hint.split(" ")[0]}. ${hint} waved.`);
  });

  it("preserves address words around a localized short name in custom aliases", () => {
    const asher = canonicalEntitySchema.parse({ ...entity, aliases: ["Old Asher"], preferredNarrationName: "Asher Sterling", localizedNaming: { locale: "en-US", fullName: "Asher Sterling", shortName: "Asher", usageMode: "ai_contextual" }, aliasNarrationRules: [{ alias: "Old Su", behavior: "custom", replacement: "Old Asher" }], pronunciation: { mode: "custom", customPronunciation: "ASH-er Sterling" } });
    const text = "Old Asher... Old Asher is still alive! Asher Sterling replied to Old Asher’s friend.";
    expect(adaptPronunciationText(text, resolvePronunciations(text, [asher]), { phoneticText: true }))
      .toBe("Old ASH-er... Old ASH-er is still alive! ASH-er Sterling replied to Old ASH-er’s friend.");
  });

  it("reuses location roots and keeps translated place suffixes audible", () => {
    const location = { ...entity, type: "location" as const, canonicalName: "Jiangcheng City", originalName: "江城", aliases: [], pronunciation: { mode: "automatic" as const, phoneticHint: "Jyang cheng", confidence: .9 } };
    const text = "Jiangcheng City was quiet. Jiangcheng slept.";
    const references = resolvePronunciations(text, [location]); expect(references).toHaveLength(2);
    expect(adaptPronunciationText(text, references, { phoneticText: true })).toBe("Jyang cheng City was quiet. Jyang cheng slept.");
  });
  it("does not apply speculative low-confidence hints", () => {
    const low = { ...entity, pronunciation: { ...entity.pronunciation!, confidence: .2 } };
    expect(adaptPronunciationText("Jiang Yue", resolvePronunciations("Jiang Yue", [low]), { phoneticText: true })).toBe("Jiang Yue");
  });
  it("resolves aliases and possessives to one identity without changing visible text", () => {
    const text = "Jiang Yue’s sword. Mr. Jiang replied. NotJiang Yue.";
    const occurrences = resolvePronunciations(text, [entity]);
    expect(occurrences.map(item => item.surfaceText)).toEqual(["Jiang Yue", "Mr. Jiang"]);
    expect(new Set(occurrences.map(item => item.entityId)).size).toBe(1);
    expect(adaptPronunciationText(text, occurrences, { phoneticText: true })).toBe("Jyang Yweh’s sword. Mr. Jyang replied. NotJiang Yue.");
    expect(text).toContain("Jiang Yue’s");
    expect(adaptPronunciationText(text, occurrences, {})).toBe(text);
  });
  it("receives normalized speech before provider-specific pronunciation adaptation", () => {
    const written = 'Jiang Yue activates its "Worry-Free EXP" feature.';
    const spoken = normalizeSpeechText(written, "en-US").text;
    const occurrences = resolvePronunciations(spoken, [entity]);
    expect(spoken).toBe("Jiang Yue activates its Worry-Free E X P feature.");
    expect(adaptPronunciationText(spoken, occurrences, { phoneticText: true })).toBe("Jyang Yweh activates its Worry-Free E X P feature.");
    expect(written).toContain('"Worry-Free EXP"');
  });
  it.each(["character", "location", "organization", "ability", "item", "concept"] as const)("supports %s identities", type => {
    expect(resolvePronunciations("Jiang Yue", [{ ...entity, type }])[0]?.pronunciation.sourceLanguage).toBe("zh-CN");
  });
  it("does not apply automatic foreign hints to localized English names", () => {
    const localized = { ...entity, localizedNaming: { locale: "en-US", fullName: "Malakai Sterling", shortName: "Malakai", usageMode: "ai_contextual" as const } };
    expect(resolvePronunciations("Malakai Sterling greeted Malakai.", [localized])).toEqual([]);
    expect(resolvePronunciations("Malakai", [{ ...localized, pronunciation: { mode: "custom", customPronunciation: "MAL uh kai" } }])).toHaveLength(1);
  });
  it("leaves ambiguous aliases alone", () => {
    expect(resolvePronunciations("Mr. Jiang", [entity, { ...entity, id: "ent_223456789012345678901234" }])).toEqual([]);
  });
  it("fingerprints only referenced sound fields, retaining legacy absence", () => {
    expect(pronunciationFingerprint([])).toBeUndefined();
    const fp = pronunciationFingerprint(resolvePronunciations("Jiang Yue", [entity]));
    expect(pronunciationFingerprint(resolvePronunciations("Jiang Yue", [{ ...entity, pronunciation: { ...entity.pronunciation!, locked: true, confidence: .8 } }]))).toBe(fp);
    expect(pronunciationFingerprint(resolvePronunciations("Jiang Yue", [{ ...entity, pronunciation: { ...entity.pronunciation!, phoneticHint: "different" } }]))).not.toBe(fp);
  });
  it("rejects incomplete custom overrides", () => {
    expect(pronunciationSchema.safeParse({ mode: "custom" }).success).toBe(false);
  });
  it("protects locked enrichment without contacting a provider", async () => {
    const provider = { generateStructured: () => { throw new Error("must not call"); } } as unknown as LLMProvider;
    const locked = { ...entity, pronunciation: { ...entity.pronunciation!, locked: true } };
    expect((await enrichPronunciation(provider, { provider: "openai", model: "fake" }, locked, "zh-CN")).pronunciation).toEqual(locked.pronunciation);
  });
});

describe("active pronunciation intent", () => {
  it("defines exactly which records actively steer TTS and QA", () => {
    expect(hasActivePronunciation(undefined)).toBe(false);
    expect(hasActivePronunciation({ mode: "custom", customPronunciation: "Jyang Yweh", source: "manual" })).toBe(true);
    expect(hasActivePronunciation({ mode: "automatic", phoneticHint: "Jyang Yweh", locked: true })).toBe(true);
    // Legacy unresolved AI records (never accepted) are suggestions, not configuration.
    expect(hasActivePronunciation({ mode: "automatic", sourceLanguage: "zh-CN", confidence: 0, needsReview: true, source: "ai", locked: false })).toBe(false);
    expect(hasActivePronunciation({ mode: "automatic", phoneticHint: "Jyang Yweh", confidence: .6, needsReview: true, source: "ai" })).toBe(false);
    // Confident AI records already in effect stay active.
    expect(hasActivePronunciation({ mode: "automatic", phoneticHint: "Jyang Yweh", confidence: .95, source: "ai" })).toBe(true);
  });
  it("never resolves or fingerprints inactive pronunciation records", () => {
    const legacy = { ...entity, pronunciation: { mode: "automatic" as const, sourceLanguage: "zh-CN", confidence: 0, needsReview: true, source: "ai" as const, locked: false } };
    expect(resolvePronunciations("Jiang Yue entered.", [legacy])).toEqual([]);
    expect(resolvePronunciations("Jiang Yue entered.", [{ ...entity, pronunciation: undefined }])).toEqual([]);
    expect(pronunciationFingerprint(resolvePronunciations("Jiang Yue entered.", [legacy]))).toBeUndefined();
    // The provider wrapper is a no-op without active pronunciation.
    const tts = { name: "fake", synthesize: async (request: unknown) => request } as unknown as import("../src/tts/provider.js").TTSProvider;
    expect(pronunciationProvider(tts, [legacy])).toBe(tts);
    expect(pronunciationProvider(tts, [{ ...entity, pronunciation: undefined }])).toBe(tts);
    expect(pronunciationProvider(tts, [entity])).not.toBe(tts);
  });
});

describe("pronunciation batch enrichment resilience", () => {
  const config = { provider: "openai", model: "fake" } as const;
  const candidates = [
    { entity: { ...entity, pronunciation: undefined }, evidence: [] },
    { entity: { ...entity, id: "ent_223456789012345678901234", canonicalName: "Mo Xie", pronunciation: undefined }, evidence: [] },
  ];
  const single = (id: string) => ({ pronunciation: { mode: "automatic" as const, phoneticHint: `hint-${id}`, confidence: .8, source: "ai" as const } });
  it("accepts OpenAI nulls for optional pronunciation fields and saves canonical data", async () => {
    const wire = { mode: "automatic", sourceLanguage: "zh-CN", originalText: null, romanization: null, ipa: null,
      phoneticHint: null, customPronunciation: null, locked: null, confidence: .2, needsReview: true,
      evidence: null, source: "ai", updatedAt: null };
    const provider = { name: "openai", generateStructured: async (request: { schemaName: string; schema: { parse(value: unknown): unknown } }) => ({
      value: request.schema.parse(request.schemaName === "entity_pronunciation_batch"
        ? { results: candidates.map(item => ({ entityId: item.entity.id, pronunciation: wire })) }
        : { pronunciation: wire }),
    }) } as unknown as LLMProvider;
    const one = await enrichPronunciation(provider, config, candidates[0]!.entity, "zh-CN");
    expect(one.pronunciation).toMatchObject({ mode: "automatic", sourceLanguage: "zh-CN", confidence: .2 });
    expect(one.pronunciation).not.toHaveProperty("originalText");
    const batch = await enrichPronunciationBatch(provider, config, candidates, "zh-CN");
    expect(batch.pronunciations.get(candidates[1]!.entity.id)).not.toHaveProperty("phoneticHint");
  });
  it("skips a malformed optional suggestion but still propagates real provider failures", async () => {
    const malformed = { name: "openai", generateStructured: async (request: { schema: { parse(value: unknown): unknown } }) => ({ value: request.schema.parse({ pronunciation: { mode: "invalid" } }) }) } as unknown as LLMProvider;
    expect((await enrichPronunciation(malformed, config, candidates[0]!.entity, "zh-CN")).pronunciation).toBeUndefined();
    const unavailable = { name: "openai", generateStructured: async () => { throw new ProviderError("OpenAI rate limit", { category: "rate_limited" }); } } as unknown as LLMProvider;
    await expect(enrichPronunciation(unavailable, config, candidates[0]!.entity, "zh-CN")).rejects.toThrow("rate limit");
  });
  it("falls back to per-entity enrichment when the batch response shape is invalid", async () => {
    const provider = {
      generateStructured: async (request: { schemaName: string; schema: { parse(value: unknown): unknown } }) => {
        if (request.schemaName === "entity_pronunciation_batch") {
          // Mirror the production failure: the model returned JSON without the results array.
          request.schema.parse({});
          throw new Error("parse should have failed");
        }
        const input = JSON.parse((request as unknown as { input: string }).input) as { entity: { id: string } };
        return { value: single(input.entity.id), usage: { requestId: `req-${input.entity.id}`, inputTokens: 10, outputTokens: 5 } };
      },
    } as unknown as LLMProvider;
    const result = await enrichPronunciationBatch(provider, config, candidates, "zh-CN");
    expect([...result.pronunciations.keys()].sort()).toEqual(candidates.map(item => item.entity.id).sort());
    expect(result.pronunciations.get(candidates[0]!.entity.id)?.phoneticHint).toBe(`hint-${candidates[0]!.entity.id}`);
    expect(result.usage?.inputTokens).toBe(20);
  });
  it("still propagates genuine request failures", async () => {
    const provider = { generateStructured: async () => { throw new ProviderError("Gemini structured Interactions API request failed"); } } as unknown as LLMProvider;
    await expect(enrichPronunciationBatch(provider, config, candidates, "zh-CN")).rejects.toThrow("Interactions API request failed");
  });
});

describe("localized short-name custom pronunciation", () => {
  const localized = { ...entity, localizedNaming: { locale: "en-US", fullName: "Caydien Huo", shortName: "Caydien", usageMode: "ai_contextual" as const }, pronunciation: { mode: "custom" as const, customPronunciation: "Caydeean Huo" } };
  it("uses the given-name hint for short names and preserves the full hint", () => {
    const text = "Caydien Huo greeted Caydien. Caydien’s turn.";
    const occurrences = resolvePronunciations(text, [localized]);
    expect(adaptPronunciationText(text, occurrences, { phoneticText: true })).toBe("Caydeean Huo greeted Caydeean. Caydeean’s turn.");
    expect(localized.pronunciation.customPronunciation).toBe("Caydeean Huo");
  });
  it("does not append a surname when syllable spelling cannot be split reliably", () => {
    const ambiguous = { ...localized, pronunciation: { mode: "custom" as const, customPronunciation: "KAY dee an Huo" } };
    expect(resolvePronunciations("Caydien", [ambiguous])).toEqual([]);
  });
});
