import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { chapterSchema } from "../src/domain/chapter.js";
import { emptyStoryBible, storyBibleUpdateSchema } from "../src/domain/story-bible.js";
import { narrationInstructions } from "../src/narration/prompts.js";
import { polishNarration } from "../src/narration/narration-editor.js";
import { LLMProvider } from "../src/llm/provider.js";
import { atomicWriteJson } from "../src/storage/atomic-write.js";
import { storyPaths } from "../src/storage/paths.js";
import { applyCanonicalOverlay, updateCanonicalEntity } from "../src/story-bible/canonical.js";
import { inspectNarrationNamingImpact, invalidateNarrationNamingChange, loadNarrationNamingEntities, narrationNamingChanged, selectNarrationNamingEntities } from "../src/story-bible/narration-names.js";
import { retrieveRelevantContext } from "../src/story-bible/retrieval.js";
import { mergeStoryBible } from "../src/story-bible/updater.js";
import { qaInstructions } from "../src/qa/prompts.js";
import { storyBibleInstructions } from "../src/story-bible/prompts.js";
import { applyNarrationNamingPreferences } from "../src/narration/naming-preferences.js";
import { TRANSLATION_FINGERPRINT_VERSION, TRANSLATION_PROMPT_VERSION, translationInstructions } from "../src/translation/prompts.js";

const update = (chapter = 1) => storyBibleUpdateSchema.parse({ chapterSummary: "Michael enters.", characters: [{ canonicalEnglishName: "Michael Johnson", originalName: "米高", description: "A coach", aliases: ["Michael", "Mike", "Mikey", "Coach Johnson"], firstSeenChapter: chapter, lastSeenChapter: chapter }] });

describe("preferred narration names", () => {
  it("persists preferred names and per-alias behavior through protected-overlay rebuilds", async () => {
    const root = await mkdtemp(join(tmpdir(), "narration-names-")); const base = mergeStoryBible(emptyStoryBible(), update(), 1); const entity = base.canonicalEntities[0]!;
    const patch = { preferredNarrationName: "Big Mike", localizedNaming: { locale: "en-GB", fullName: "Michael Johnson", shortName: "Mike", usageMode: "ai_contextual" as const, notes: "Use the full name in formal coaching scenes." }, aliasNarrationRules: [{ alias: "Michael", behavior: "use_preferred" as const }, { alias: "Coach Johnson", behavior: "custom" as const, replacement: "Coach Big Mike" }, { alias: "Mikey", behavior: "no_override" as const }] };
    const saved = await updateCanonicalEntity(root, "demo-story", base, entity.id, patch); expect(saved.bible.canonicalEntities[0]).toMatchObject(patch);
    const rebuilt = mergeStoryBible(emptyStoryBible(), update(), 1); const reapplied = await applyCanonicalOverlay(root, "demo-story", rebuilt); expect(reapplied.bible.canonicalEntities[0]).toMatchObject(patch);
  });

  it("preserves alias rules when localization or unrelated fields are patched, but allows explicit clearing", async () => {
    const root = await mkdtemp(join(tmpdir(), "narration-partial-patch-"));
    const base = mergeStoryBible(emptyStoryBible(), update(), 1);
    const entity = base.canonicalEntities[0]!;
    const rules = [{ alias: "Mike", behavior: "use_preferred" as const }, { alias: "Coach Johnson", behavior: "custom" as const, replacement: "Coach Mike" }];
    entity.aliasNarrationRules = rules;
    await updateCanonicalEntity(root, "demo-story", base, entity.id, { notes: "Protected notes" });
    expect((await applyCanonicalOverlay(root, "demo-story", base)).bible.canonicalEntities[0]?.aliasNarrationRules).toEqual(rules);
    await updateCanonicalEntity(root, "demo-story", base, entity.id, { aliasNarrationRules: rules });
    const localizedNaming = { locale: "en-US", fullName: "Michael Johnson", shortName: "Mike", usageMode: "ai_contextual" as const, preferShortName: true };
    const saved = await updateCanonicalEntity(root, "demo-story", base, entity.id, { localizedNaming });
    expect(saved.bible.canonicalEntities[0]?.aliasNarrationRules).toEqual(rules);
    expect((await applyCanonicalOverlay(root, "demo-story", base)).bible.canonicalEntities[0]).toMatchObject({ localizedNaming, aliasNarrationRules: rules });
    const cleared = await updateCanonicalEntity(root, "demo-story", base, entity.id, { aliasNarrationRules: [] });
    expect(cleared.bible.canonicalEntities[0]?.aliasNarrationRules).toEqual([]);
  });

  it("retrieves bounded current-chapter naming rules without replacing chapter text", async () => {
    const root = await mkdtemp(join(tmpdir(), "narration-context-")); const base = mergeStoryBible(emptyStoryBible(), update(), 1); const entity = base.canonicalEntities[0]!;
    await atomicWriteJson(storyPaths(root, "demo-story", 1).bible, base); await updateCanonicalEntity(root, "demo-story", base, entity.id, { preferredNarrationName: "Big Mike", aliasNarrationRules: [{ alias: "Mike", behavior: "use_preferred" }] });
    const naming = await loadNarrationNamingEntities(root, "demo-story"); const source = `Mike adjusted Coach Johnson's jacket.`; const context = retrieveRelevantContext(emptyStoryBible(), source, 1, { narrationNamingEntities: naming, maxCharacters: 1600 });
    expect(context.canonicalEntities[0]).toMatchObject({ canonicalName: "Michael Johnson", preferredNarrationName: "Big Mike", aliasNarrationRules: [{ alias: "Mike", behavior: "use_preferred" }] });
    expect(source).toBe(`Mike adjusted Coach Johnson's jacket.`); expect(JSON.stringify(context).length).toBeLessThanOrEqual(1600);
  });

  it("finds affected chapters when saved text uses a different apostrophe", async () => {
    const root = await mkdtemp(join(tmpdir(), "narration-apostrophe-"));
    const base = mergeStoryBible(emptyStoryBible(), update(), 1);
    const before = { ...base.canonicalEntities[0]!, aliases: ["Coach's Champion"] };
    const after = { ...before, preferredNarrationName: "Big Mike" };
    const paths = storyPaths(root, "demo-story", 2);
    await mkdir(paths.chapterDir, { recursive: true });
    await writeFile(paths.narration, "Coach’s Champion arrived.");

    expect(selectNarrationNamingEntities([after], "Coach’s Champion arrived.", 2)).toHaveLength(1);
    expect(await inspectNarrationNamingImpact(root, "demo-story", before, after))
      .toEqual({ affectedChapters: [2] });
  });

  it("marks AI narration stale while preserving manual narration and downstream invalidation", async () => {
    const root = await mkdtemp(join(tmpdir(), "narration-invalidation-")); const base = mergeStoryBible(emptyStoryBible(), update(), 1); const before = base.canonicalEntities[0]!; const after = { ...before, preferredNarrationName: "Big Mike" };
    for (const [number, provider] of [[1, "openai"], [2, "manual"]] as const) { const paths = storyPaths(root, "demo-story", number); await mkdir(paths.chapterDir, { recursive: true }); await writeFile(paths.original, number === 1 ? "Michael entered." : "Mike spoke."); await writeFile(paths.narration, "Existing narration"); await atomicWriteJson(paths.chapterMeta, chapterSchema.parse({ chapter: number, sourceLanguage: "zh-CN", outputLanguage: "en-US", counts: { originalCharacters: 10, englishWords: 2, narrationWords: 2 }, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), stages: { ingestion: { status: "complete" }, translation: { status: "complete" }, narration: { status: "complete", provider }, qa: { status: "complete" }, storyBible: { status: "complete" }, tts: { status: "complete" }, audioMastering: { status: "complete" }, alignment: { status: "complete" }, subtitles: { status: "complete" }, scenePlanning: { status: "complete" }, artwork: { status: "complete" }, video: { status: "complete" } } })); }
    const result = await invalidateNarrationNamingChange(root, "demo-story", before, after); expect(result.affectedChapters).toEqual([1, 2]); expect(result.manualNarrationChapters).toEqual([2]);
    const ai = chapterSchema.parse(JSON.parse(await readFile(storyPaths(root, "demo-story", 1).chapterMeta, "utf8"))); const manual = chapterSchema.parse(JSON.parse(await readFile(storyPaths(root, "demo-story", 2).chapterMeta, "utf8")));
    expect(ai.stages.narration).toMatchObject({ status: "pending", staleReason: expect.stringContaining("Michael Johnson") }); expect(ai.stages.translation.status).toBe("complete"); expect(ai.stages.qa.status).toBe("pending");
    expect(manual.stages.narration).toMatchObject({ status: "complete", provider: "manual", manualReviewRequired: true }); expect(await readFile(storyPaths(root, "demo-story", 2).narration, "utf8")).toBe("Existing narration");
  });

  it("does not invalidate an unrelated chapter merely because its saved context contains the entity", async () => {
    const root = await mkdtemp(join(tmpdir(), "narration-context-invalidation-")); const base = mergeStoryBible(emptyStoryBible(), update(), 1); const before = base.canonicalEntities[0]!; const after = { ...before, preferredNarrationName: "Big Mike" };
    for (const number of [1, 2]) { const paths = storyPaths(root, "demo-story", number); await mkdir(paths.chapterDir, { recursive: true }); await writeFile(paths.original, number === 1 ? "米高走进了房间。" : "另一名学生走进了房间。"); await writeFile(paths.english, number === 1 ? "Michael entered the room." : "Another student entered the room."); await writeFile(paths.narration, number === 1 ? "Michael entered the room." : "Another student entered the room."); await writeFile(paths.storyContext, JSON.stringify({ canonicalEntities: [{ id: before.id, canonicalName: before.canonicalName }] })); await atomicWriteJson(paths.chapterMeta, chapterSchema.parse({ chapter: number, sourceLanguage: "zh-CN", outputLanguage: "en-US", counts: { originalCharacters: 10, englishWords: 4, narrationWords: 4 }, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), stages: { ingestion: { status: "complete" }, translation: { status: "complete" }, narration: { status: "complete", provider: "openai" }, qa: { status: "complete" }, storyBible: { status: "complete" }, tts: { status: "complete" }, audioMastering: { status: "complete" } } })); }
    const result = await invalidateNarrationNamingChange(root, "demo-story", before, after);
    expect(result.affectedChapters).toEqual([1]);
    expect(chapterSchema.parse(JSON.parse(await readFile(storyPaths(root, "demo-story", 2).chapterMeta, "utf8"))).stages.audioMastering.status).toBe("complete");
  });

  it("instructs the model to preserve grammar and contextual references instead of blind replacement", () => {
    const prompt = narrationInstructions("English"); expect(prompt).toMatch(/default narration-facing name in place of the canonical\/original name/i); expect(prompt).toMatch(/never perform blind literal replacement/i); expect(prompt).toMatch(/possessives/); expect(prompt).toMatch(/dialogue-specific nicknames and vocatives/); expect(prompt).toMatch(/formal titles/); expect(prompt).toMatch(/pronouns/);
    expect(prompt).toMatch(/canonical identity and localized naming are different/i); expect(prompt).toMatch(/ai_contextual/); expect(prompt).toMatch(/familiar dialogue/i);
  });

  it("teaches QA and Story Bible extraction that preferred names preserve canonical identity", () => {
    expect(qaInstructions).toMatch(/authorized narration-facing rendering/i); expect(qaInstructions).toMatch(/do not flag an authorized preferred\/custom name substitution/i);
    expect(storyBibleInstructions).toMatch(/resolve it back to that existing canonical entity/i); expect(storyBibleInstructions).toMatch(/never create a duplicate entity/i);
  });

  it("treats localization as narration-facing context and as an invalidating naming change", () => {
    const before = mergeStoryBible(emptyStoryBible(), update(), 1).canonicalEntities[0]!; const after = { ...before, localizedNaming: { locale: "en-US", fullName: "Michael Johnson", shortName: "Mike", usageMode: "ai_contextual" as const } };
    expect(narrationNamingChanged(before, after)).toBe(true);
    expect(translationInstructions("zh-CN", "en-US")).toMatch(/localizedNaming.*narration-facing/i);
    expect(translationInstructions("zh-CN", "en-US")).toMatch(/must not overwrite canonical translated names/i);
    expect(TRANSLATION_PROMPT_VERSION).toBe("10"); expect(TRANSLATION_FINGERPRINT_VERSION).toBe("2");
  });

  it("preflights every affected chapter before invalidating any chapter metadata", async () => {
    const root = await mkdtemp(join(tmpdir(), "narration-preflight-")); const base = mergeStoryBible(emptyStoryBible(), update(), 1); const before = base.canonicalEntities[0]!; const after = { ...before, preferredNarrationName: "Big Mike", provenance: [{ chapter: 1, kind: "extraction" as const, origin: "automatic" as const }, { chapter: 2, kind: "extraction" as const, origin: "automatic" as const }] };
    const first = storyPaths(root, "demo-story", 1); const second = storyPaths(root, "demo-story", 2); await mkdir(first.chapterDir, { recursive: true }); await mkdir(second.chapterDir, { recursive: true });
    const original = chapterSchema.parse({ chapter: 1, sourceLanguage: "zh-CN", outputLanguage: "en-US", counts: { originalCharacters: 10, englishWords: 2, narrationWords: 2 }, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), stages: { ingestion: { status: "complete" }, translation: { status: "complete" }, narration: { status: "complete", provider: "openai" }, qa: { status: "complete" }, storyBible: { status: "complete" }, tts: { status: "complete" } } });
    await atomicWriteJson(first.chapterMeta, original); await writeFile(second.chapterMeta, "{broken");
    await expect(invalidateNarrationNamingChange(root, "demo-story", before, after)).rejects.toThrow();
    expect(chapterSchema.parse(JSON.parse(await readFile(first.chapterMeta, "utf8"))).stages.narration.status).toBe("complete");
  });

  it("passes structured naming rules into the narration request", async () => {
    let request: any; const provider: LLMProvider = { name: "openai", validateConfiguration: async () => undefined, generateText: async (value) => { request = value; return { text: "Big Mike entered." }; }, generateStructured: async () => { throw new Error("unused"); } };
    await polishNarration(provider, { provider: "openai", model: "test-model" }, "Michael entered.", "English", { canonicalEntities: [{ canonicalName: "Michael Johnson", preferredNarrationName: "Big Mike", aliasNarrationRules: [{ alias: "Michael", behavior: "use_preferred" }] }] });
    expect(request.input).toContain('"preferredNarrationName": "Big Mike"'); expect(request.input).toContain('"behavior": "use_preferred"'); expect(request.instructions).toMatch(/context requires/);
  });

  it("gives the narration provider contextual Malakai Sterling guidance without deterministic replacement", async () => {
    const outputs = [
      "Malakai Sterling fell into the monster horde...",
      "None of them noticed Malakai seething with fury...",
      "“Hey Malakai, what are you doing over there?”",
      "The official record identified Malakai Sterling as the academy's representative.",
    ];
    const requests: any[] = []; const provider: LLMProvider = { name: "openai", validateConfiguration: async () => undefined, generateText: async (request) => { requests.push(request); return { text: outputs.shift()! }; }, generateStructured: async () => { throw new Error("unused"); } };
    const context = { canonicalEntities: [{ canonicalName: "Su Ming", originalName: "苏铭", aliases: ["Student Su"], preferredNarrationName: undefined, aliasNarrationRules: [], localizedNaming: { locale: "en-US", fullName: "Malakai Sterling", shortName: "Malakai", usageMode: "ai_contextual" } }] };
    const source = ["Su Ming fell into the monster horde...", "None of them noticed Su Ming seething with fury...", "“Hey Su Ming, what are you doing over there?”", "The official record identified Su Ming as the academy's representative."];
    const rendered = [];
    for (const chapter of source) rendered.push((await polishNarration(provider, { provider: "openai", model: "test-model" }, chapter, "English", context)).text);
    expect(rendered).toEqual([
      "Malakai Sterling fell into the monster horde...",
      "None of them noticed Malakai seething with fury...",
      "“Hey Malakai, what are you doing over there?”",
      "The official record identified Malakai Sterling as the academy's representative.",
    ]);
    for (const request of requests) { expect(request.input).toContain('"canonicalName": "Su Ming"'); expect(request.input).toContain('"fullName": "Malakai Sterling"'); expect(request.input).toContain('"shortName": "Malakai"'); }
    expect(requests[0]!.instructions).toMatch(/first introductions/i); expect(requests[0]!.instructions).toMatch(/established narration/i); expect(requests[0]!.instructions).toMatch(/familiar dialogue/i); expect(requests[0]!.instructions).toMatch(/formal\/legal\/official/i);
  });

  it("enforces a preferred canonical name inside quoted dialogue and possessives", () => {
    const narration = `The crowd pointed at Su Ming. “It's Su Ming!” someone shouted. Su Ming's expression darkened.`;
    const result = applyNarrationNamingPreferences(narration, { canonicalEntities: [{ canonicalName: "Su Ming", originalName: "苏铭", aliases: [], preferredNarrationName: "Shi Wang", aliasNarrationRules: [] }] });
    expect(result).toBe(`The crowd pointed at Shi Wang. “It's Shi Wang!” someone shouted. Shi Wang's expression darkened.`);
  });

  it("honors explicit alias exceptions and custom narration replacements", () => {
    const context = { canonicalEntities: [{ canonicalName: "Su Ming", aliases: ["Brother Su", "Young Su"], preferredNarrationName: "Shi Wang", aliasNarrationRules: [{ alias: "Brother Su", behavior: "no_override" }, { alias: "Young Su", behavior: "custom", replacement: "Young Shi" }] }] };
    expect(applyNarrationNamingPreferences(`“Su Ming! Brother Su! Young Su!”`, context)).toBe(`“Shi Wang! Brother Su! Young Shi!”`);
  });

  it("leaves first-class localized naming to contextual generation instead of blind replacement", () => {
    const narration = `Su Ming entered. “Su Ming?” the registrar asked.`;
    const result = applyNarrationNamingPreferences(narration, { canonicalEntities: [{ canonicalName: "Su Ming", originalName: "苏铭", aliases: [], preferredNarrationName: "Legacy Name", aliasNarrationRules: [], localizedNaming: { locale: "en-US", fullName: "Simon Su", shortName: "Simon", usageMode: "ai_contextual" } }] });
    expect(result).toBe(narration);
  });

  it("enforces a strict full name throughout narration without duplicating an already correct name", () => {
    const context = { narrationNamingEntities: [{ canonicalName: "Netherworld King", aliases: ["King", "Dark King"], localizedNaming: { usageMode: "always_full", fullName: "Tarkatan King", shortName: "Tarkatan" }, aliasNarrationRules: [] }] };
    expect(applyNarrationNamingPreferences("Netherworld King spoke. The King answered the Dark King. Tarkatan King waited. [Name: Netherworld King]", context))
      .toBe("Tarkatan King spoke. The King answered the Tarkatan King. Tarkatan King waited. [Name: Netherworld King]");
  });

  it("enforces complete names while deferring one-word aliases to contextual generation", () => {
    const context = { canonicalEntities: [{ canonicalName: "Huo Haitao", aliases: ["Haitao", "Coach Huo", "Huo"], localizedNaming: { usageMode: "always_short", fullName: "Cadien Hao", shortName: "Cadien" }, aliasNarrationRules: [{ alias: "Coach Huo", behavior: "no_override" }, { alias: "Huo", behavior: "custom", replacement: "Coach Cadien" }] }] };
    expect(applyNarrationNamingPreferences("Huo Haitao's rival called Haitao. Coach Huo answered Huo.", context))
      .toBe("Cadien's rival called Haitao. Coach Huo answered Huo.");
  });

  it("does not guess which identity owns a shared alias", () => {
    const context = { canonicalEntities: [
      { canonicalName: "Su Ming", aliases: ["King"], preferredNarrationName: "Simon", aliasNarrationRules: [] },
      { canonicalName: "Zhang Yongxing", aliases: ["King"], preferredNarrationName: "Zane", aliasNarrationRules: [] },
    ] };
    expect(applyNarrationNamingPreferences("King spoke to Su Ming and Zhang Yongxing.", context)).toBe("King spoke to Simon and Zane.");
  });

  it("selects naming rules mentioned in English translation even when absent from Chinese source", () => {
    const entity = mergeStoryBible(emptyStoryBible(), update(), 1).canonicalEntities[0]!;
    const matching = { ...entity, preferredNarrationName: "Big Mike" };
    expect(selectNarrationNamingEntities([matching], "另一人走进来。 Mike greeted them.", 2)).toHaveLength(1);
    expect(selectNarrationNamingEntities([matching], "另一人走进来。 MikeyMouse greeted them.", 2)).toHaveLength(0);
  });
});
