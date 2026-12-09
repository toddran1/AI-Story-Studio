const sharedTerms = [
  {
    source: /[龍龙]夏/u,
    original: "龍夏 / 龙夏",
    canonicalEnglish: "Longxia",
    alternate: /(?<![\p{L}\p{N}_])(?:dragon[ \t-]*xia|long[ \t-]*xia|[龍龙]夏)(?![\p{L}\p{N}_])/giu,
    guidance: "龍夏 and 龙夏 are spellings of the same place name. Always render its name as Longxia. Preserve surrounding descriptors, titles, and suffixes according to context.",
  },
  {
    source: /[蟲虫]族/u,
    original: "蟲族 / 虫族",
    canonicalEnglish: "Insect Race",
    alternate: /(?<![\p{L}\p{N}_])zerg(?![\p{L}\p{N}_])/giu,
    guidance: "Render 蟲族 and 虫族 as Insect Race. For an individual, use wording such as an Insect Race member. Preserve surrounding descriptors.",
  },
];

export function sharedTranslationTerms(source: string, sourceLanguage: string, outputLanguage: string) {
  if (!/^zh(?:-|$)/i.test(sourceLanguage) || !/^en(?:-|$)/i.test(outputLanguage)) return [];
  return sharedTerms.filter(term => term.source.test(source));
}
