import { describe, expect, it } from "vitest";
import { castQuotedDialogue, directQuotedDialogue } from "../src/tts/fish/dialogue-casting.js";

describe("same voice narration cue placement", () => {
  it("puts calm before narration after the paragraph break", () => {
    expect(directQuotedDialogue('“Boom!”\n\nThe creatures burst apart.')).toBe('[soft] “Boom!”\n\n[calm] The creatures burst apart.');
  });
  it("omits the trailing cue when dialogue ends the text", () => {
    expect(directQuotedDialogue('He shouted. “Boom!”\n\n')).toBe('He shouted. [soft] “Boom!”');
  });
  it("does not insert calm between adjacent dialogue lines", () => {
    expect(directQuotedDialogue('“One.” “Two.” After.')).toBe('[soft] “One.” [soft] “Two.” [calm] After.');
  });
  it("preserves an explicit cue on the following narration", () => {
    expect(directQuotedDialogue('“One.” [angry] He stormed off.')).toBe('[soft] “One.” [angry] He stormed off.');
  });
});


describe("inline quoted narration labels", () => {
  it("keeps the Chapter 1515 labels in narration in both voice modes", () => {
    const narration = 'This place held countless “terrifying beings” and “desperadoes.” Even someone as powerful as Bai Xing had been confined.';
    expect(directQuotedDialogue(narration)).toBe(narration);
    expect(castQuotedDialogue(narration)).toBe(`<|speaker:0|>${narration}`);
  });

  it("directs short speech with attribution, standalone speech, and explicit cues", () => {
    const speech = 'He whispered, “yes.” “no,” she replied. He added [angry] “enough.”';
    expect(directQuotedDialogue(speech)).toBe('He whispered, [soft] “yes.” [soft] “no,” [calm] she replied. He added [angry] “enough.”');
    expect(castQuotedDialogue('He whispered, “yes.” The sign read “closed.”')).toBe(
      '<|speaker:0|>He whispered, <|speaker:1|>“yes.”<|speaker:0|> The sign read “closed.”',
    );
  });
});

describe("short replies and capitalized labels in both voice modes", () => {
  it.each([
    ["She murmured, ", "“yes.”"],
    ["He told her, ", "“no.”"],
    ["He said softly to her, ", "“go.”"],
    ["He smiled, ", "“Yes.”"],
    ["", "“No.”"],
  ])("keeps %s%s as dialogue", (before, quote) => {
    expect(directQuotedDialogue(before + quote)).toBe(`${before}[soft] ${quote}`);
    const narrator = before ? `<|speaker:0|>${before}` : "";
    expect(castQuotedDialogue(before + quote)).toBe(`${narrator}<|speaker:1|>${quote}<|speaker:0|>`);
  });

  it.each([
    'He opened “World Map” and studied it.',
    'The sign read “Closed.”',
  ])("keeps %s in narration", (narration) => {
    expect(directQuotedDialogue(narration)).toBe(narration);
    expect(castQuotedDialogue(narration)).toBe(`<|speaker:0|>${narration}`);
  });
});

describe("nested dialogue and attribution", () => {
  it.each([
    ['She told Kai, ', '“no.”'],
    ['She whispered to Ye Xiaotian, ', '“go.”'],
    ['', '“Call it «Hope»,”'],
    ['', '“Call it “Hope”.”'],
  ])("keeps %s%s in the dialogue voice", (before, quotation) => {
    expect(directQuotedDialogue(before + quotation)).toBe(`${before}[soft] ${quotation}`);
    const narrator = before ? `<|speaker:0|>${before}` : "";
    expect(castQuotedDialogue(before + quotation)).toBe(`${narrator}<|speaker:1|>${quotation}<|speaker:0|>`);
  });

  it("keeps a quoted title in narration before a separate speaking action", () => {
    const narration = 'He opened “World Map” and asked where they were.';
    expect(directQuotedDialogue(narration)).toBe(narration);
    expect(castQuotedDialogue(narration)).toBe(`<|speaker:0|>${narration}`);
  });

  it("returns to narration only after the outer quote closes", () => {
    const text = '“Call it «Hope»,” she said.';
    expect(directQuotedDialogue(text)).toBe('[soft] “Call it «Hope»,” [calm] she said.');
    expect(castQuotedDialogue(text)).toBe('<|speaker:1|>“Call it «Hope»,”<|speaker:0|> she said.');
  });
});

describe("unmatched dialogue punctuation", () => {
  it.each([
    ['She said, “go.\n\nThe hallway fell silent.', 'She said, go.\n\nThe hallway fell silent.'],
    ['She left.” The hallway fell silent.', 'She left. The hallway fell silent.'],
    ['He muttered, "unfinished.\n\nThe hallway fell silent.', 'He muttered, unfinished.\n\nThe hallway fell silent.'],
  ])("keeps malformed dialogue on the narrator voice", (input, spoken) => {
    expect(directQuotedDialogue(input)).toBe(spoken);
    expect(castQuotedDialogue(input)).toBe(`<|speaker:0|>${spoken}`);
  });

  it.each([['“', '“Go.”'], ['"', '"Go."']])("still directs the next complete reply after an orphan %s", (orphan, reply) => {
    const input = `An ${orphan}unfinished label.\n\n${reply}`;
    expect(directQuotedDialogue(input)).toBe(`An unfinished label.\n\n[soft] ${reply}`);
    expect(castQuotedDialogue(input)).toBe(`<|speaker:0|>An unfinished label.\n\n<|speaker:1|>${reply}<|speaker:0|>`);
  });

  it("keeps outer dialogue when an inner opening quote is orphaned", () => {
    const input = '“Call it «Hope,” she said.';
    expect(directQuotedDialogue(input)).toBe('[soft] “Call it Hope,” [calm] she said.');
    expect(castQuotedDialogue(input)).toBe('<|speaker:1|>“Call it Hope,”<|speaker:0|> she said.');
  });
});

it("cleans up curly single quotes without treating apostrophes as dialogue", () => {
  const input = "She said, ‘Go. The water wasn’t ready.";
  const cleaned = "She said, Go. The water wasn’t ready.";
  expect(directQuotedDialogue(input)).toBe(cleaned);
  expect(castQuotedDialogue(input)).toBe(`<|speaker:0|>${cleaned}`);
  expect(directQuotedDialogue("The dogs’ water wasn’t ready.")).toBe("The dogs’ water wasn’t ready.");
  expect(directQuotedDialogue("‘Don’t go,’ she said.")).toBe("[soft] ‘Don’t go,’ [calm] she said.");
  expect(castQuotedDialogue("‘Don’t go,’ she said.")).toBe("<|speaker:1|>‘Don’t go,’<|speaker:0|> she said.");
});
