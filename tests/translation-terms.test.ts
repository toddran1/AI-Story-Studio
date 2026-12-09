import { expect, it } from "vitest";
import { translate } from "../src/translation/translator.js";
import { MockLLM } from "./helpers.js";

it.each(["龍夏國", "龙夏国"])("uses Longxia on a first translation of %s without story context", async (source) => {
  const provider = new MockLLM("openai", ["Dragon Xia Nation welcomed Dragonxia’s delegation."]);
  const result = await translate(provider, { provider: "openai", model: "test" }, source, {}, "zh-CN", "en-US");
  expect(provider.calls[0]?.instructions).toContain("Always render its name as Longxia");
  expect(result.text).toBe("Longxia Nation welcomed Longxia’s delegation.");
});

it("leaves alternate spellings alone when the source does not contain the mapped term", async () => {
  const provider = new MockLLM("openai", ["Dragon Xia"]);
  const result = await translate(provider, { provider: "openai", model: "test" }, "另一個人", {}, "zh-CN", "en-US");
  expect(result.text).toBe("Dragon Xia");
});

it("corrects Zerg when the source refers to the Insect Race", async () => {
  const provider = new MockLLM("openai", ["The Zerg attacked."]);
  const result = await translate(provider, { provider: "openai", model: "test" }, "蟲族來襲。", {}, "zh-CN", "en-US");
  expect(result.text).toBe("The Insect Race attacked.");
  expect(provider.calls).toHaveLength(1);
});

it.each(["The Mirror Guild arrived.", "The Mirror Order arrived."])("retries a missing locked term once with response %s", async (retry) => {
  const provider = new MockLLM("openai", ["The Mirror Guild arrived.", retry]);
  const context = { translationTerms: [{ original: "鏡門", canonicalEnglish: "Mirror Order", locked: true }] };
  const result = await translate(provider, { provider: "openai", model: "test" }, "鏡門到了。", context, "zh-CN", "en-US");
  expect(provider.calls).toHaveLength(2);
  expect(result.text).toBe(retry);
  expect(result.terminologyWarnings).toEqual(retry.includes("Order") ? [] : [{ sourceTerm: "鏡門", expected: "Mirror Order" }]);
});
