const longxiaSource = /[龍龙]夏/u;
const longxiaAlternate = /(?<![\p{L}\p{N}_])(?:dragon[ \t-]*xia|long[ \t-]*xia|[龍龙]夏)(?![\p{L}\p{N}_])/giu;

export function sharedTranslationTerm(source: string, sourceLanguage: string, outputLanguage: string) {
  if (!/^zh(?:-|$)/i.test(sourceLanguage) || !/^en(?:-|$)/i.test(outputLanguage) || !longxiaSource.test(source)) return undefined;
  return {
    guidance: "龍夏 and 龙夏 are spellings of the same place name. Always render its name as Longxia. Preserve surrounding descriptors, titles, and suffixes according to context.",
    normalize: (translation: string) => translation.replace(longxiaAlternate, "Longxia"),
  };
}
