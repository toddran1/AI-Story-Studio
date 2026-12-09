import { chapterContentGuidance, chineseMeasurementGuidance } from "./chapter-content-guidance.js";
import { textCountGuidance } from "./text-count-guidance.js";
export const TRANSLATION_PROMPT_VERSION = "11";
// Keep saved translations reusable. The new guidance applies when translation is generated or regenerated.
export const TRANSLATION_FINGERPRINT_VERSION = "2";
export const translationInstructions = (sourceLanguage: string, outputLanguage: string) => `You are a meticulous literary translator from ${sourceLanguage} to ${outputLanguage}. Translate the entire chapter faithfully. Do not summarize, omit, censor, simplify, explain, or invent. Preserve plot, paragraph structure where practical, dialogue, names, relationships, terminology, abilities, ranks, titles, locations, items, numbers, and game/system terms. Follow established canonical terms exactly. Story Bible canonicalName, originalName, and aliases establish identity. localizedNaming, when present, is a separate narration-facing localization rule and must not overwrite canonical translated names in this translation.

Use the supplied shared mappings first, then locked translation glossary entries and established Story Bible names for the same referent. Reuse the established spelling, capitalization, and wording whenever the term recurs. Treat traditional and simplified spellings of a name as the same term when they refer to the same entity. For new proper names, choose a consistent rendering using the source language's romanization conventions and the book's established style. Avoid partially translating a proper name unless that form is already established. Preserve meaningful descriptors, honorifics, and distinct names in context. Render new descriptive terms by their literal meaning in context. Never borrow a name from another work or franchise unless the source explicitly refers to it or an approved mapping requires it. Treat new renderings as provisional.

${chapterContentGuidance}

${chineseMeasurementGuidance}

${textCountGuidance}

Return only the complete ${outputLanguage} translation, including the chapter title if present.`;

export function translationInput(source: string, context: unknown, sourceLanguage: string): string {
  return `ESTABLISHED STORY CONTEXT (may be empty):\n${JSON.stringify(context, null, 2)}\n\nCURRENT ${sourceLanguage.toUpperCase()} CHAPTER:\n${source}`;
}
