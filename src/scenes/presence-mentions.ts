// An explicit exclusion or an already-completed exit is context for staging.
export function hasDepictedIdentityMention(prompt: string, names: readonly string[]): boolean {
  const spelling = names.map(name => name.normalize("NFC").trim()).filter(Boolean)
    .sort((a, b) => b.length - a.length)
    .map(name => name.split(/\s+/u).map(word => word.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("\\s+"))
    .join("|");
  if (!spelling) return false;
  const text = prompt.normalize("NFC");
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}_])(?:${spelling})(?![\\p{L}\\p{N}_])`, "giu");
  for (const match of text.matchAll(pattern)) {
    const before = text.slice(0, match.index);
    const after = text.slice(match.index + match[0].length);
    if (/^\s+(?:stays?\s+|remains?\s+|is\s+|must\s+stay\s+)?(?:off[-\s]?(?:frame|screen)|out(?:side|\s+of)\s+(?:the\s+)?(?:frame|crop))\b/iu.test(after)) continue;
    if (/\bkeep\s*$/iu.test(before) && /^\s+(?:outside|off)\b/iu.test(after)) continue;
    if (/\b(?:without\s+(?:showing|depicting|including)|(?:do not|never)\s+(?:show|depict|include)|without\b[^.;!?]*\bor\s+(?:showing|depicting|including))\s*$/iu.test(before)) continue;
    if (/\bwhere\s*$/iu.test(before) && /^\s+(?:has|had)\s+(?:already\s+)?(?:disappeared|left|exited)\b/iu.test(after)) continue;
    return true;
  }
  return false;
}
