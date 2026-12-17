import { describe, expect, it } from "vitest";
import { canonicalEntitySchema, emptyStoryBible, storyBibleSchema } from "../src/domain/story-bible.js";
import { retrieveRelevantContext } from "../src/story-bible/retrieval.js";

describe("model context budgeting", () => {
  it("keeps a mentioned glossary rule ahead of unrelated locked rules at the selection cap", () => {
    const bible = storyBibleSchema.parse({ translationTerms: [
      ...Array.from({ length: 120 }, (_, index) => ({ original: `旧词${index}`, canonicalEnglish: `Old Term ${index}`, locked: true, firstSeenChapter: 1, lastSeenChapter: 8 })),
      { original: "星灯", canonicalEnglish: "Star Lamp", firstSeenChapter: 1, lastSeenChapter: 8 },
    ] });
    const context = retrieveRelevantContext(bible, "星灯亮起", 10);
    expect(context.translationTerms[0]?.canonicalEnglish).toBe("Star Lamp");
    expect(context.translationTerms).toHaveLength(120);
  });

  it("drops review bookkeeping and retains mentioned identities ahead of peripheral entities", () => {
    const bible = emptyStoryBible();
    for (let index = 1; index <= 12; index++) bible.canonicalEntities.push(canonicalEntitySchema.parse({
      id: `ent_${String(index).padStart(24, "0")}`, type: "character", originalName: `角色${index}号`, canonicalName: `Person ${index}`,
      firstAppearance: 1, lastKnownAppearance: 8, description: "Detail ".repeat(100),
    }));
    const target = bible.canonicalEntities.at(-1)!;
    bible.rejectedMergePairs = Array.from({ length: 300 }, () => [bible.canonicalEntities[0]!.id, target.id]);
    const before = structuredClone(bible);
    const context = retrieveRelevantContext(bible, target.originalName, 10, { maxCharacters: 2300 });
    expect(JSON.stringify(context).length).toBeLessThanOrEqual(2300);
    expect(context.rejectedMergePairs).toEqual([]);
    expect(context.canonicalEntities[0]?.id).toBe(target.id);
    expect(bible).toEqual(before);
  });
});
