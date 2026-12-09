import { LLMProvider } from "../llm/provider.js";
import { StageModelConfig } from "../domain/provider.js";
import { TranslationError } from "../pipeline/errors.js";
import { sharedTranslationTerms } from "./shared-terms.js";
import { translationInput, translationInstructions } from "./prompts.js";
import { z } from "zod";

const glossaryContext = z.object({
  translationTerms: z.array(z.object({
    original: z.string().trim().min(1), canonicalEnglish: z.string().trim().min(1), locked: z.boolean().optional(),
  })).default([]),
});

function containsTerm(text: string, term: string, caseInsensitive = false) {
  if (/^[\p{Script=Han}]+$/u.test(term)) return text.includes(term);
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, caseInsensitive ? "iu" : "u").test(text);
}

export async function translate(provider: LLMProvider, config: StageModelConfig, source: string, context: unknown, sourceLanguage: string, outputLanguage: string) {
  const shared = sharedTranslationTerms(source, sourceLanguage, outputLanguage);
  const glossary = glossaryContext.safeParse(context);
  const required = new Map(shared.map(term => [term.original, term.canonicalEnglish]));
  const normalizedSource = source.normalize("NFKC");
  for (const term of glossary.data?.translationTerms ?? []) {
    if (term.locked && !shared.some(rule => rule.source.test(term.original)) && containsTerm(normalizedSource, term.original.normalize("NFKC"), true)) {
      required.set(term.original, term.canonicalEnglish);
    }
  }

  const instructions = [
    translationInstructions(sourceLanguage, outputLanguage),
    ...shared.map(term => term.guidance),
    ...[...required].map(([original, expected]) => `Required terminology: ${JSON.stringify(original)} → ${JSON.stringify(expected)}.`),
  ].join("\n\n");
  const input = translationInput(source, context, sourceLanguage);
  const normalize = (text: string) => shared.reduce((output, term) => output.replace(term.alternate, term.canonicalEnglish), text);
  const missing = (text: string) => [...required].filter(([, expected]) => !containsTerm(text.normalize("NFKC"), expected.normalize("NFKC")));

  const first = await provider.generateText({ model: config.model, instructions, input });
  assertUsableTranslation(first.text);
  let result = { ...first, text: normalize(first.text) };
  let unresolved = missing(result.text);
  if (unresolved.length) {
    const retry = await provider.generateText({
      model: config.model,
      instructions: `${instructions}\n\nCorrect these missing mappings in the corresponding passages and return the whole translation: ${JSON.stringify(unresolved)}. Preserve the rest of the draft.`,
      input: `${input}\n\nTRANSLATION DRAFT:\n${result.text}`,
    }).catch((error: unknown) => {
      if (error instanceof Error && error.name === "AbortError") throw error;
      return undefined;
    });
    if (retry) {
      const text = normalize(retry.text);
      try {
        assertUsableTranslation(text);
        const remaining = missing(text);
        if (remaining.length < unresolved.length) {
          result.text = text;
          unresolved = remaining;
        }
      } catch (error) {
        if (!(error instanceof TranslationError)) throw error;
      }
      if (first.usage || retry.usage) result.usage = {
        inputTokens: (first.usage?.inputTokens ?? 0) + (retry.usage?.inputTokens ?? 0),
        outputTokens: (first.usage?.outputTokens ?? 0) + (retry.usage?.outputTokens ?? 0),
        cachedTokens: (first.usage?.cachedTokens ?? 0) + (retry.usage?.cachedTokens ?? 0),
      };
    }
  }
  return { ...result, terminologyWarnings: unresolved.map(([sourceTerm, expected]) => ({ sourceTerm, expected })) };
}

/**
 * Providers occasionally return a policy refusal followed by a synopsis.  That
 * is not a chapter translation, and allowing it into the next stages wastes
 * narration/QA calls while hiding the real provider response.  Keep this
 * intentionally narrow: ordinary dialogue which happens to contain one of
 * these phrases must not be rejected.
 */
export function assertUsableTranslation(text: string) {
  if (!text.trim()) throw new TranslationError("The translation provider returned an empty chapter. The existing translation was preserved.");
  const normalized = text.trim().replace(/\s+/g, " ").toLowerCase();
  const refusal = /^(?:i(?:'m| am) (?:unable|not able) to (?:provide|translate)|i(?:'m| am) sorry[,;:]? (?:but )?i (?:can(?:not|'t)|am unable|am not able) (?:to )?(?:provide|translate)|i can(?:not|'t) (?:provide|translate)[^.]{0,60}?(?:translation|chapter)|i (?:can|could) (?:instead )?offer (?:a )?(?:concise |brief |general )?(?:summary|overview|synopsis))/.test(normalized);
  const summarySubstitution = /\b(?:can|could) offer (?:a |only )?(?:concise |brief |general )?(?:summary|overview|synopsis)\b|\bwould you like (?:a |me to provide )?(?:general )?summary\b/.test(normalized);
  if (refusal || (normalized.length < 600 && summarySubstitution && /\b(?:unable|cannot|can't|sorry)\b/.test(normalized))) {
    const snippet = text.trim().replace(/\s+/g, " ").slice(0, 240);
    throw new TranslationError(`The translation provider refused the chapter and returned a summary instead. Choose a translation model/provider that permits the source material, or paste a manual translation before retrying. No narration or QA work was started. Provider response began: "${snippet}${text.trim().length > 240 ? "…" : ""}"`);
  }
}
