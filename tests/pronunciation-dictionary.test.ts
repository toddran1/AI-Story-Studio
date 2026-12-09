import { describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalEntitySchema } from "../src/domain/story-bible.js";
import { pronunciationDictionarySchema } from "../src/domain/pronunciation-dictionary.js";
import { buildPronunciationDictionary, buildToneMarkedPinyinRules } from "../src/tts/pronunciation-dictionary.js";
import { renderFishPronunciationDictionary } from "../src/tts/fish/pronunciation-dictionary.js";
import { FishAudioProvider } from "../src/tts/fish/fish-audio.provider.js";
import { createEffectiveTtsProvider } from "../src/tts/effective-provider.js";
import type { TTSRequest } from "../src/tts/types.js";

const entity = (canonicalName = "Zhang Qitian", originalName = "张启天", extra: Record<string, unknown> = {}) => canonicalEntitySchema.parse({ id: "ent_0123456789abcdef01234567", type: "character", canonicalName, originalName, firstAppearance: 1, lastKnownAppearance: 1, ...extra });
const policy = { sourceLanguage: "zh-CN" };
const base: TTSRequest = { text: "Zhang Qitian arrived.", model: "s2.1-pro-free", speed: 1, format: "mp3", sampleRate: 44100, bitrate: 128, normalize: true, maxCharsPerRequest: 500 };
const phoneme = (text: string) => `<|phoneme_start|>${text}<|phoneme_end|>`;
const mockFish = () => {
  const bodies: any[] = [];
  const fetcher = vi.fn(async (_url: any, init?: RequestInit) => { bodies.push(JSON.parse(String(init?.body))); return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "audio/mpeg" } }); });
  return { bodies, fetcher, provider: new FishAudioProvider("fake-key", fetcher as typeof fetch) };
};

describe("story-wide pronunciation dictionary", () => {
  it("uses Mandarin phoneme control for explicitly accented names in English narration", async () => {
    const fish = mockFish();
    const xu = entity("Xu Tianxiang", "徐天祥", { aliases: ["Tianxiang"], preferredNarrationName: "Xú  Tianxiang",
      pronunciation: { mode: "custom", customPronunciation: "Xú  Tianxiang", sourceLanguage: "zh-CN", source: "manual" } });
    const family = entity("Xu family", "徐家", { id: "ent_abcdef0123456789abcdef01", preferredNarrationName: "Xú family" });
    const provider = createEffectiveTtsProvider({ baseProvider: fish.provider, pronunciationEntities: [xu, family], pronunciationPolicy: policy }).provider;
    const text = "Xú Tianxiang met the Xú family. Tianxiang left.";
    const result = await provider.synthesize({ ...base, text });
    expect(result.segmentTexts?.join(" ")).toContain("Xú Tianxiang");
    expect(fish.bodies[0].text).toContain(`${phoneme("xu2")}${phoneme("tian1")}${phoneme("xiang2")}`);
    expect(fish.bodies[0].text).toContain(`the ${phoneme("xu2")} family`);
    expect(fish.bodies[0].text).not.toContain("Xú Xú");
    await provider.synthesize({ ...base, text: result.segmentTexts![0]!, exactChunk: true });
    expect(fish.bodies[1].text).toContain(`${phoneme("xu2")}${phoneme("tian1")}${phoneme("xiang2")}`);
    expect(provider.pronunciationFingerprint?.(text)).toBeTruthy();
    expect(provider.pronunciationFingerprint?.("The family left.")).toBeUndefined();
  });

  it("uses the whole source-backed name for mixed tone-mark spellings during generation and regeneration", async () => {
    const fish = mockFish();
    const xu = entity("Xu Tianwang", "徐天王", { preferredNarrationName: "Xú Tiānwáng" });
    const { provider } = createEffectiveTtsProvider({ baseProvider: fish.provider, pronunciationEntities: [xu], pronunciationPolicy: policy });
    const text = "Xú Tianwang arrived. Xu Tiānwang nodded. Xú Tiānwáng left.";
    const spokenName = phoneme("xu2") + phoneme("tian1") + phoneme("wang2");
    const result = await provider.synthesize({ ...base, text });
    expect(fish.bodies[0].text).toBe(`${spokenName} arrived. ${spokenName} nodded. ${spokenName} left.`);
    expect(result.segmentTexts).toEqual([text]);
    await provider.synthesize({ ...base, text: result.segmentTexts![0]!, exactChunk: true });
    expect(fish.bodies[1].text).toBe(fish.bodies[0].text);
    expect(provider.pronunciationFingerprint?.("Xú Tianwang arrived.")).toBeTruthy();
  });

  it("uses consistent source-backed syllables across names and keeps intentional alternate tones", async () => {
    const fish = mockFish();
    const entities = [
      entity("Ye Xiaotian", "叶啸天"),
      entity("Hantian", "撼天", { id: "ent_abcdef0123456789abcdef01" }),
      entity("Xu Tianhao", "徐天豪", { id: "ent_abcdef0123456789abcdef02",
        pronunciation: { mode: "custom", customPronunciation: "Xú Tianhao", source: "manual" } }),
      entity("Xu Tianwang", "徐天王", { id: "ent_abcdef0123456789abcdef03",
        pronunciation: { mode: "custom", customPronunciation: "Xú Tiànwáng", source: "manual" } }),
    ];
    const { provider } = createEffectiveTtsProvider({ baseProvider: fish.provider, pronunciationEntities: entities, pronunciationPolicy: policy });
    const text = "Ye Xiaotian met Hantian. Xu Tianhao and Xu Tianwang followed.";
    const result = await provider.synthesize({ ...base, text });
    const name = (...sounds: string[]) => sounds.map(phoneme).join("");
    const expected = `${name("ye4", "xiao4", "tian1")} met ${name("han4", "tian1")}. ${name("xu2", "tian1", "hao2")} and ${phoneme("xu2")} Tiànwáng followed.`;
    expect(fish.bodies[0].text).toBe(expected);
    await provider.synthesize({ ...base, text: result.segmentTexts![0]!, exactChunk: true });
    expect(fish.bodies[1].text).toBe(expected);
  });

  it("keeps a manual plain pinyin pronunciation across whole-name spelling variants", async () => {
    const fish = mockFish();
    const xu = entity("Xu Tianwang", "徐天王", {
      preferredNarrationName: "Xú Tiānwáng",
      pronunciation: { mode: "custom", source: "manual", sourceLanguage: "zh-CN", customPronunciation: "Xu Tianwang" },
    });
    const family = entity("Xu family", "徐家", { id: "ent_abcdef0123456789abcdef01", preferredNarrationName: "Xú family" });
    const { provider } = createEffectiveTtsProvider({ baseProvider: fish.provider, pronunciationEntities: [xu, family], pronunciationPolicy: policy });
    const result = await provider.synthesize({ ...base, text: "Xú Tianwang arrived. Xú Tiānwáng nodded." });
    expect(fish.bodies[0].text).toBe("Xu Tianwang arrived. Xu Tianwang nodded.");
    await provider.synthesize({ ...base, text: result.segmentTexts![0]!, exactChunk: true });
    expect(fish.bodies[1].text).toBe(fish.bodies[0].text);
  });

  it("sends the whole source-backed name when a manual form uses Mandarin tone marks", async () => {
    const fish = mockFish();
    const sun = entity("Sun Xiyue", "孙希玥", {
      preferredNarrationName: "Sūn Xīyuè",
      pronunciation: { mode: "custom", source: "manual", sourceLanguage: "zh-CN", customPronunciation: "Sūn Xīyuè" },
    });
    const xu = entity("Xu Tianqing", "徐天慶", { id: "ent_abcdef0123456789abcdef01" });
    const zhang = entity("Zhang Qitian", "张启天", { id: "ent_abcdef0123456789abcdef02", preferredNarrationName: "Zhāng Qǐtiān" });
    const { provider } = createEffectiveTtsProvider({ baseProvider: fish.provider, pronunciationEntities: [sun, xu, zhang], pronunciationPolicy: policy });
    const spokenSun = ["sun1", "xi1", "yue4"].map(phoneme).join("");
    const spokenXu = ["xu2", "tian1", "qing4"].map(phoneme).join("");
    const spokenZhang = ["zhang1", "qi3", "tian1"].map(phoneme).join("");
    const text = "Sun Xiyue met Xú Tianqing and Zhang Qitian. Sūn Xiyue nodded. Sūn Xīyuè smiled.";
    const expected = `${spokenSun} met ${spokenXu} and ${spokenZhang}. ${spokenSun} nodded. ${spokenSun} smiled.`;
    await provider.synthesize({ ...base, text });
    await provider.synthesize({ ...base, text, exactChunk: true });
    expect(fish.bodies.map(body => body.text)).toEqual([expected, expected]);
  });

  it("only converts marked Mandarin syllables, preserving other accented names and explicit rules", () => {
    const names = [
      entity("Xu family", "徐家", { preferredNarrationName: "Xú family" }),
      entity("Jose", "约瑟", { id: "ent_abcdef0123456789abcdef01", preferredNarrationName: "José" }),
      entity("Yoi", "优伊", { id: "ent_abcdef0123456789abcdef02", preferredNarrationName: "Yōi" }),
    ];
    expect(buildToneMarkedPinyinRules(names, policy)).toEqual([{ text: "xú", alphabet: "pinyin", phonemes: "xu2" }]);
    expect(buildToneMarkedPinyinRules(names, { sourceLanguage: "en-US" })).toEqual([]);
    expect(buildToneMarkedPinyinRules(names, { ...policy, pronunciationDictionary: [{ text: "Xú", alphabet: "pinyin", phonemes: "xu3" }] })).toEqual([]);
    expect(renderFishPronunciationDictionary("Xú family", [{ text: "Xú", alphabet: "pinyin", phonemes: "xu2" }], "s1")).toBe("Xú family");
  });

  it("derives guidance only for the entity's recorded names and keeps titles spoken in English", () => {
    const rules = buildPronunciationDictionary([entity("Zhang Qitian", "张启天", { aliases: ["Master Zhang"] })], policy);
    expect(rules).toContainEqual({ text: "Zhang Qitian", alphabet: "pinyin", phonemes: "zhang1 qi3 tian1" });
    expect(rules.some(rule => rule.text === "Zhang")).toBe(false);
    expect(renderFishPronunciationDictionary("Master Zhang replied.", rules, base.model)).toBe(`Master ${phoneme("zhang1")} replied.`);
  });

  it("scopes titled names and rejects an ambiguous alias even if only one entity can supply phonemes", async () => {
    const fish = mockFish();
    const yeTe = entity("Ye Te", "叶特");
    const brotherYe = entity("Brother Ye", "業哥", { id: "ent_abcdef0123456789abcdef01" });
    const make = (entities: ReturnType<typeof entity>[]) => createEffectiveTtsProvider({ baseProvider: fish.provider, pronunciationEntities: entities, pronunciationPolicy: policy }).provider;
    const text = "Brother Ye’s gaze met Ye Te. Brother Ye nodded. Ye left.";
    await make([yeTe, brotherYe]).synthesize({ ...base, text });
    const expected = `Brother Ye’s gaze met ${phoneme("ye4")}${phoneme("te4")}. Brother Ye nodded. Ye left.`;
    expect(fish.bodies[0].text).toBe(expected);
    await make([{ ...yeTe, aliases: ["Brother Ye"] }, brotherYe]).synthesize({ ...base, text, exactChunk: true });
    expect(fish.bodies[1].text).toBe(expected);
    const other = entity("Master Ye Te", "未知", { id: "ent_abcdef0123456789abcdef02" });
    await make([yeTe, other]).synthesize({ ...base, text: "Master Ye Te met Ye Te.", exactChunk: true });
    expect(fish.bodies[2].text).toBe(`Master Ye Te met ${phoneme("ye4")}${phoneme("te4")}.`);
  });

  it("does not replace a canonical title with the source-language honorific from a hint", async () => {
    const fish = mockFish();
    const make = (phoneticHint: string) => createEffectiveTtsProvider({ baseProvider: fish.provider, pronunciationEntities: [entity("Brother Ye", "業哥", { pronunciation: { mode: "original_language", phoneticHint } })], pronunciationPolicy: policy }).provider;
    await make("yeh guh").synthesize({ ...base, text: "Brother Ye replied." });
    await make("Yeh").synthesize({ ...base, text: "Brother Ye replied." });
    expect(fish.bodies.map(body => body.text)).toEqual(["Brother Ye replied.", "Brother Yeh replied."]);
  });
  it("keeps localized names, translated terms, uncertain spellings and unsupported dialects untouched", () => {
    expect(buildPronunciationDictionary([entity("Asher Sterling", "苏铭", { localizedNaming: { locale: "en-US", fullName: "Asher Sterling", shortName: "Asher", usageMode: "always_full" } })], policy)).toEqual([]);
    expect(buildPronunciationDictionary([entity("Undead Summoning", "亡灵召唤")], policy)).toEqual([]);
    expect(buildPronunciationDictionary([entity("Zhang Qitian", "unknown")], policy)).toEqual([]);
    expect(buildPronunciationDictionary([entity()], { sourceLanguage: "ja" })).toEqual([]);
    expect(buildPronunciationDictionary([entity("Zhang Qitian", "张启天", { pronunciation: { mode: "automatic", sourceLanguage: "yue" } })], policy)).toEqual([]);
    expect(buildPronunciationDictionary([entity()], { ...policy, sourceLanguagePronunciation: false })).toEqual([]);
  });
  it("uses source-backed guidance when an AI hint is unresolved and inactive", () => {
    const rules = buildPronunciationDictionary([entity("Zhang Qitian", "张启天", { pronunciation: { mode: "automatic", source: "ai", phoneticHint: "uncertain", needsReview: true, confidence: .2 } })], policy);
    expect(rules.some(rule => rule.text === "Zhang Qitian")).toBe(true);
  });
  it("does not infer a bare English word from a Chinese surname", () => {
    const rules = buildPronunciationDictionary([entity("He Ming", "何明")], policy);
    expect(rules.some(rule => rule.text === "He")).toBe(false);
    expect(renderFishPronunciationDictionary("He walked home.", rules, base.model)).toBe("He walked home.");
  });
  it("lets an explicit surname rule override longer derived full-name rules", () => {
    const rules = buildPronunciationDictionary([entity()], { ...policy, pronunciationDictionary: [{ text: "Zhang", alphabet: "arpabet", phonemes: "JH AA1 NG" }] });
    expect(renderFishPronunciationDictionary(base.text, rules, base.model)).toBe(`${phoneme("JH AA1 NG")} Qitian arrived.`);
  });
  it("matches whole words, chooses longer phrases and protects existing controls", () => {
    const rules = pronunciationDictionarySchema.parse([{ text: "Li", alphabet: "pinyin", phonemes: "li3" }, { text: "Li Ming", alphabet: "pinyin", phonemes: "li3 ming2" }]);
    const output = renderFishPronunciationDictionary("Little Li met Li Ming. [Li]", rules, base.model);
    expect(output).toBe(`Little ${phoneme("li3")} met ${phoneme("li3")}${phoneme("ming2")}. [Li]`);
    expect(renderFishPronunciationDictionary(phoneme("li3"), rules, base.model)).toBe(phoneme("li3"));
  });
  it("rejects duplicate keys, malformed phonemes and injected provider tags", () => {
    for (const rules of [
      [{ text: "Zhang", alphabet: "pinyin", phonemes: "zhang" }],
      [{ text: "Zhang", alphabet: "arpabet", phonemes: "INVALID" }],
      [{ text: "Zhang", alphabet: "pinyin", phonemes: "[shouting]" }],
      [{ text: "Zhang", alphabet: "pinyin", phonemes: "zhang1" }, { text: "zhang", alphabet: "pinyin", phonemes: "zhang4" }],
    ]) expect(pronunciationDictionarySchema.safeParse(rules).success).toBe(false);
  });
  it("preserves explicitly configured entity pronunciations over dictionary defaults", async () => {
    const fish = mockFish();
    const { provider } = createEffectiveTtsProvider({ baseProvider: fish.provider, pronunciationEntities: [entity("Zhang Qitian", "张启天", { pronunciation: { mode: "custom", source: "manual", customPronunciation: "Zhang Chee Tyan" } })], pronunciationPolicy: { ...policy, pronunciationDictionary: [{ text: "Zhang", alphabet: "pinyin", phonemes: "zhang1" }] } });
    await provider.synthesize(base);
    expect(fish.bodies[0].text).toBe("Zhang Chee Tyan arrived.");
  });
  it("sends the same guidance on each chunk and on exact manual regeneration without modifying review text", async () => {
    const fish = mockFish();
    const { provider } = createEffectiveTtsProvider({ baseProvider: fish.provider, pronunciationEntities: [entity()], pronunciationPolicy: policy });
    const paragraph = "Zhang Qitian arrived. " + "The battle continued. ".repeat(14);
    const text = `${paragraph}\n\n${paragraph}\n\n${paragraph}`;
    const result = await provider.synthesize({ ...base, text });
    expect(fish.bodies).toHaveLength(3);
    for (const body of fish.bodies) expect(body.text).toContain(phoneme("zhang1"));
    expect(result.segmentTexts?.every(text => text.includes("Zhang Qitian") && !text.includes("phoneme_start"))).toBe(true);
    await provider.synthesize({ ...base, text: result.segmentTexts![1]!, exactChunk: true, singleAttempt: true });
    expect(fish.bodies).toHaveLength(4);
    expect(fish.bodies[3].text).toContain(phoneme("qi3"));
  });
  it("retains phoneme guidance through an automatic quality retry", async () => {
    const fish = mockFish();
    const transcriber = { name: "fake", validateConfiguration: async () => {}, transcribe: async () => [{ text: "unrelated incorrect words", start: 0, end: 1, confidence: 1 }] };
    const { provider } = createEffectiveTtsProvider({ baseProvider: fish.provider, pronunciationEntities: [entity()], pronunciationPolicy: policy, qualityMode: "auto_repair", maxQualityRetries: 1, language: "en-US", transcriber });
    await provider.synthesize(base);
    expect(fish.bodies).toHaveLength(2);
    expect(fish.bodies.every(body => body.text.includes(phoneme("zhang1")) && body.text.includes(phoneme("qi3")))).toBe(true);
  });
  it("applies a localized short-name dictionary rule after custom spelling in fresh and exact requests", async () => {
    const fish = mockFish();
    const character = entity("Su Ming", "苏铭", {
      localizedNaming: { locale: "en-US", fullName: "Kyrie Lamb", shortName: "Kyrie", usageMode: "ai_contextual" },
      preferredNarrationName: "Kyrie Lamb",
      pronunciation: { mode: "custom", customPronunciation: "Kyree Lamb", sourceLanguage: "en-US", source: "manual", locked: true },
    });
    const make = (phonemes: string) => createEffectiveTtsProvider({ baseProvider: fish.provider, pronunciationEntities: [character], pronunciationPolicy: { ...policy, pronunciationDictionary: [{ text: "Kyree", alphabet: "arpabet", phonemes }] } }).provider;
    const provider = make("K AY1 R IY0");
    const generated = await provider.synthesize({ ...base, text: "Kyrie arrived. Kyrie’s turn." });
    expect(fish.bodies[0].text).toBe(`${phoneme("K AY1 R IY0")} arrived. ${phoneme("K AY1 R IY0")}’s turn.`);
    await provider.synthesize({ ...base, text: generated.segmentTexts![0]!, exactChunk: true, singleAttempt: true });
    expect(fish.bodies[1].text).toBe(fish.bodies[0].text);
    expect(provider.pronunciationFingerprint?.("Kyrie arrived.")).not.toBe(make("K AY1 R IY1").pronunciationFingerprint?.("Kyrie arrived."));
    // Full-name manual guidance remains protected from partial dictionary rules.
    await provider.synthesize({ ...base, text: "Kyrie Lamb arrived." });
    expect(fish.bodies[2].text).toBe("Kyree Lamb arrived.");
  });
  it("preserves localized names from derived surnames but allows explicit dictionary corrections", async () => {
    const fish = mockFish();
    const localized = entity("Original Name", "原名", { id: "ent_abcdef0123456789abcdef01", localizedNaming: { locale: "en-US", fullName: "Zhang Smith", shortName: "Zhang", usageMode: "always_full" } });
    const rules = buildPronunciationDictionary([entity(), localized], policy);
    expect(renderFishPronunciationDictionary("Zhang Smith arrived.", rules, base.model)).toBe("Zhang Smith arrived.");
    const { provider } = createEffectiveTtsProvider({ baseProvider: fish.provider, pronunciationEntities: [localized], pronunciationPolicy: { ...policy, pronunciationDictionary: [{ text: "Zhang Smith", alphabet: "arpabet", phonemes: "JH AA1 NG S M IH1 TH" }] } });
    await provider.synthesize({ ...base, text: "Zhang Smith arrived." });
    expect(fish.bodies[0].text).toBe(`${phoneme("JH AA1 NG S M IH1 TH")} arrived.`);
  });
  it("invalidates chunk checkpoints when a pronunciation rule changes", async () => {
    const root = await mkdtemp(join(tmpdir(), "dictionary-checkpoint-"));
    try {
      const fish = mockFish();
      const first = [{ text: "Zhang", alphabet: "pinyin" as const, phonemes: "zhang1" }];
      await fish.provider.synthesize({ ...base, text: "Zhang arrived.", checkpointDir: root, pronunciationDictionary: first });
      const reused = await fish.provider.synthesize({ ...base, text: "Zhang arrived.", checkpointDir: root, pronunciationDictionary: first });
      expect(reused.reusedChunks).toBe(1);
      await fish.provider.synthesize({ ...base, text: "Zhang arrived.", checkpointDir: root, pronunciationDictionary: [{ ...first[0]!, phonemes: "zhang4" }] });
      expect(fish.bodies).toHaveLength(2);
      expect(fish.bodies[1].text).toContain(phoneme("zhang4"));
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  it("only fingerprints rules referenced by the narration", () => {
    const fish = mockFish();
    const { provider } = createEffectiveTtsProvider({ baseProvider: fish.provider, pronunciationEntities: [entity()], pronunciationPolicy: policy });
    expect(provider.pronunciationFingerprint?.("The battle continued.")).toBeUndefined();
    expect(provider.pronunciationFingerprint?.(base.text)).toBeTruthy();
  });
});

it("keeps both Mandarin syllables in Shencheng and leaves the translated city suffix audible", async () => {
  const fish = mockFish();
  const city = entity("Shencheng City", "申城市", { type: "location",
    pronunciation: { mode: "original_language", source: "manual", sourceLanguage: "zh-CN" } });
  const { provider } = createEffectiveTtsProvider({ baseProvider: fish.provider, pronunciationEntities: [city], pronunciationPolicy: policy });
  const text = "They entered Shencheng City.";
  await provider.synthesize({ ...base, text, exactChunk: true, separateMandarinSyllables: true });
  expect(fish.bodies[0].text).toBe(`They entered ${phoneme("shen1")} ${phoneme("cheng2")} City.`);
});
