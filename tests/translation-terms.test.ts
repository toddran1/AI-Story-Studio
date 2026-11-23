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
