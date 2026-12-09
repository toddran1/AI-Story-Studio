import { splitForTTS } from "../split-text.js";

const quotePairs: Record<string, string> = { '"': '"', "“": "”", "「": "」", "『": "』", "«": "»", "‘": "’" };
const speechVerb = "said|says|asked|asks|answered|replied|whispered|shouted|cried|muttered|called|exclaimed|yelled|hissed|added|continued|responded|murmured|mumbled|breathed|uttered|told|warned|pleaded|went on";
const speechBeforeQuote = new RegExp(
  `\\b(?:${speechVerb})(?:[ \\t]+[\\p{L}]+ly)?(?:[ \\t]+(?:to[ \\t]+)?(?:me|you|him|her|us|them))?(?:[ \\t]+[\\p{L}]+ly)?[, \\t]*$`,
  "iu",
);
const speechAfterQuote = new RegExp(`^[, \\t]+(?:[\\p{L}]+[ \\t]+){0,3}(?:${speechVerb})\\b`, "iu");

const namedListenerBeforeQuote = /\b(?:told|asked|warned|reminded|said[ \t]+to|whispered[ \t]+to)[ \t]+\p{Lu}[\p{L}\p{M}'’-]*(?:[ \t]+\p{Lu}[\p{L}\p{M}'’-]*){0,3}[ \t]*,[ \t]*$/u;

const closingQuotes = new Set(Object.values(quotePairs));

function isWordApostrophe(text: string, index: number): boolean {
  return text[index] === "’" && /[\p{L}\p{M}]/u.test(text[index + 1] ?? "") &&
    (/[\p{L}\p{M}]/u.test(text[index - 1] ?? "") || text.endsWith("<|phoneme_end|>", index));
}

function startsParagraph(text: string, index: number): boolean {
  return /^[ \t]*$/u.test(text.slice(0, index)) ||
    /\n[ \t]*\r?\n[ \t]*$/u.test(text.slice(0, index));
}

/** Remove orphan dialogue marks from the speech copy while preserving words
 * and complete quote pairs, including pairs inside malformed outer quotes. */
export function stripUnmatchedDialogueQuotes(text: string): string {
  const open: { index: number; close: string }[] = [];
  const orphans = new Set<number>();
  for (let index = 0; index < text.length; index++) {
    const mark = text[index]!;
    if ((!closingQuotes.has(mark) && !quotePairs[mark]) || isWordApostrophe(text, index)) continue;
    // Whitespace before a straight quote and a word immediately after it
    // indicate a new opening, even if an earlier opening was left unmatched.
    const opensStraight = mark === '"' && /\s/u.test(text[index - 1] ?? "") &&
      /[\p{L}\p{N}]/u.test(text[index + 1] ?? "");
    const active = open.at(-1);
    if (active && quotePairs[mark] === active.close && startsParagraph(text, index) &&
        startsParagraph(text, active.index) && (mark !== '"' || opensStraight)) {
      // A continuing speech repeats its opener at each paragraph. Leave one
      // outer pair in the speech copy so both direction modes see one turn.
      orphans.add(index);
      continue;
    }
    if (!opensStraight && closingQuotes.has(mark)) {
      let match = open.length - 1;
      while (match >= 0 && open[match]!.close !== mark) match--;
      if (match >= 0) {
        for (const quote of open.slice(match + 1)) orphans.add(quote.index);
        open.length = match;
        continue;
      }
    }
    const close = quotePairs[mark];
    if (close) open.push({ index, close });
    else if (mark !== "’" || !/[\p{L}\p{M}]/u.test(text[index - 1] ?? "")) orphans.add(index);
  }
  for (const quote of open) orphans.add(quote.index);
  if (!orphans.size) return text;
  return text.split("").filter((_, index) => !orphans.has(index)).join("");
}

function findQuoteEnd(text: string, start: number, close: string): number {
  const expected = [close];
  for (let index = start + 1; index < text.length; index++) {
    const character = text[index]!;
    if (isWordApostrophe(text, index)) continue;
    if (character === expected.at(-1)) {
      expected.pop();
      if (!expected.length) return index;
    } else if (quotePairs[character]) {
      expected.push(quotePairs[character]);
    }
  }
  return text.indexOf(close, start + 1);
}

function isInlineQuotedLabel(text: string, start: number, end: number) {
  const before = text.slice(Math.max(0, start - 100), start);
  const phrase = text.slice(start + 1, end).trim();
  const after = text.slice(end + 1, end + 101);
  // Be conservative with standalone utterances, punctuation, and explicit cues.
  if (!/[\p{L}\p{N}][ \t,]+$/u.test(before) ||
      !/^\p{L}[\p{L}\p{M}\p{N}'’ -]*\.?$/u.test(phrase) ||
      phrase.split(/\s+/u).length > 5) return false;
  if (speechBeforeQuote.test(before) || namedListenerBeforeQuote.test(before)) return false;
  if (!/^[, \t]+(?:and|but|then|or)\b/iu.test(after) && speechAfterQuote.test(after)) return false;
  // A comma can introduce a short reply even without an explicit speech verb.
  return !/^\p{Lu}/u.test(phrase) || !/,[ \t]*$/u.test(before);
}

/**
 * Assigns all quoted dialogue to one secondary Fish voice. The quote marks stay
 * in the script as punctuation; only Fish sees the speaker tags.
 */
export function castQuotedDialogue(input: string): string {
  const text = stripUnmatchedDialogueQuotes(input);
  let output = "<|speaker:0|>";
  for (let index = 0; index < text.length; index++) {
    const character = text[index]!;
    const close = quotePairs[character];
    if (!close) {
      output += character;
      continue;
    }
    const end = findQuoteEnd(text, index, close);
    if (end < 0) {
      output += text.slice(index);
      break;
    }
    const quoted = text.slice(index, end + 1);
    output += isInlineQuotedLabel(text, index, end) ? quoted : `<|speaker:1|>${quoted}<|speaker:0|>`;
    index = end;
  }

  return output.replace(/<\|speaker:0\|>\s*<\|speaker:1\|>/g, "<|speaker:1|>").trim();
}

/**
 * Keeps Fish on one reference voice while giving quoted speech a small,
 * provider-only delivery shift. These cues are never written to narration.
 */
export function directQuotedDialogue(input: string): string {
  const text = stripUnmatchedDialogueQuotes(input);
  let output = "";
  let returnToNarration = false;

  for (let index = 0; index < text.length;) {
    const close = quotePairs[text[index]!];
    if (!close) {
      if (returnToNarration && /[\p{L}\p{N}]/u.test(text[index]!)) {
        output += "[calm] "; returnToNarration = false;
      } else if (returnToNarration && text[index] === "[") {
        // A deliberate cue already directs the following text.
        returnToNarration = false;
      }
      output += text[index]!;
      index += 1;
      continue;
    }

    const closeIndex = findQuoteEnd(text, index, close);
    if (closeIndex < 0) {
      output += text.slice(index);
      break;
    }

    // Preserve a deliberate emotion cue already placed immediately before a
    // quote. Otherwise use a restrained direction; cue narration only when it resumes.
    const alreadyDirected = /\[[a-z][a-z -]*\]\s*$/i.test(output) || /^\s*\[[a-z][a-z -]*\]/i.test(text.slice(index + 1, closeIndex));
    if (!alreadyDirected && isInlineQuotedLabel(text, index, closeIndex)) {
      if (returnToNarration) output += "[calm] ";
      output += text.slice(index, closeIndex + 1);
      returnToNarration = false;
      index = closeIndex + 1;
      continue;
    }
    if (!alreadyDirected) output += "[soft] ";
    output += text.slice(index, closeIndex + 1);
    returnToNarration = true;
    index = closeIndex + 1;
  }

  return output.trim();
}

/** Preserve the delivery of a quoted turn when Fish starts a new request. */
export function prepareFishDirectedChunks(text: string, maxChars: number): string[] {
  const getDirections = (chunks: string[]) => {
    const joined = chunks.join("\n\n");
    const turns: { start: number; end: number; cue: string }[] = [];
    for (let index = 0; index < joined.length; index++) {
      const close = quotePairs[joined[index]!];
      if (!close) continue;
      const end = findQuoteEnd(joined, index, close);
      if (end < 0) break;
      const cue = /^\s*(\[[a-z][a-z -]*\])/i.exec(joined.slice(index + 1, end))?.[1] ??
        /(\[[a-z][a-z -]*\])\s*$/i.exec(joined.slice(0, index))?.[1];
      if (cue) turns.push({ start: index, end, cue });
      index = end;
    }
    let offset = 0;
    let turnIndex = 0;
    return chunks.map(chunk => {
      while (turns[turnIndex] && turns[turnIndex]!.end <= offset) turnIndex++;
      const turn = turns[turnIndex];
      const prefix = turn && turn.start < offset && !/^\s*\[[a-z][a-z -]*\]/i.test(chunk) &&
        /[\p{L}\p{N}]/u.test(joined.slice(offset, turn.end)) ? `${turn.cue} ` : "";
      offset += chunk.length + 2;
      return prefix + chunk;
    });
  };
  let chunks = splitForTTS(text, maxChars);
  let directed = getDirections(chunks);
  if (directed.some(chunk => chunk.length > maxChars)) {
    const room = Math.max(...directed.map((chunk, index) => chunk.length - chunks[index]!.length));
    chunks = splitForTTS(text, Math.max(1, maxChars - room));
    directed = getDirections(chunks);
  }
  return directed.map(chunk => chunk.replace(/(?:\s*\[calm\]\s*)+$/gi, "").trim()).filter(Boolean);
}

/** Ensures independently submitted chunks retain the speaker active at a split. */
export function ensureChunkSpeakers(chunks: string[]): string[] {
  let speaker: 0 | 1 = 0;
  return chunks.map((chunk) => {
    const text = chunk.startsWith("<|speaker:") ? chunk : `<|speaker:${speaker}|>${chunk}`;
    for (const match of text.matchAll(/<\|speaker:([01])\|>/g)) speaker = match[1] === "1" ? 1 : 0;
    return text;
  });
}

/**
 * Splits cast dialogue text into chunks that each start with the active speaker tag
 * and are guaranteed to never exceed maxChars in length.
 */
export function prepareFishMultiSpeakerChunks(castText: string, maxChars: number): string[] {
  if (!castText) return [];
  const speakerTagLength = 13;
  const initialChunks = splitForTTS(castText, maxChars);
  const result: string[] = [];
  let speaker: 0 | 1 = 0;

  for (const chunk of initialChunks) {
    const trimmed = chunk.trim();
    if (!trimmed) continue;

    const startsWithTag = trimmed.startsWith("<|speaker:");
    if (!startsWithTag && trimmed.length + speakerTagLength > maxChars) {
      const subChunks = splitForTTS(trimmed, Math.max(1, maxChars - speakerTagLength));
      for (const sub of subChunks) {
        const subTrimmed = sub.trim();
        if (!subTrimmed) continue;
        const chunkText: string = subTrimmed.startsWith("<|speaker:") ? subTrimmed : `<|speaker:${speaker}|>${subTrimmed}`;
        result.push(chunkText);
        for (const match of chunkText.matchAll(/<\|speaker:([01])\|>/g)) {
          speaker = match[1] === "1" ? 1 : 0;
        }
      }
    } else {
      const chunkText: string = startsWithTag ? trimmed : `<|speaker:${speaker}|>${trimmed}`;
      result.push(chunkText);
      for (const match of chunkText.matchAll(/<\|speaker:([01])\|>/g)) {
        speaker = match[1] === "1" ? 1 : 0;
      }
    }
  }

  return result;
}
