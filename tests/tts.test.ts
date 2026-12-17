import { describe, expect, it, vi } from "vitest";
import { FishAudioProvider, normalizeFishReferenceId, normalizeFishSpeechText } from "../src/tts/fish/fish-audio.provider.js";
import { castQuotedDialogue, prepareFishMultiSpeakerChunks } from "../src/tts/fish/dialogue-casting.js";
import { splitForTTS, splitOpeningSentenceForTTSRepair } from "../src/tts/split-text.js";
import { normalizeSpeechText } from "../src/tts/speech-normalization.js";
import { TTSRequest } from "../src/tts/types.js";
import { attachInlineLaughter } from "../src/tts/fish/speech-normalizer.js";

describe("Fish TTS", () => {
  it("expands numbered leaderboard labels before spelling out the rank", () => {
    const text = "【No. 100: Onikiri Ryu, 3565 points】\n\nNo. I disagree. See No.99.";
    for (const spoken of [normalizeSpeechText(text, "en-US").text, normalizeFishSpeechText(text, "s2.1-pro-free")]) {
      expect(spoken).toContain("Number one hundred: Onikiri Ryu");
      expect(spoken).toContain("No. I disagree. See Number 99.");
    }
  });

  it.each([false, true])("joins prose paragraphs only in Fish transport (exact chunk: %s)", async exactChunk => {
    const fetcher = vi.fn(async (_url: unknown, _init?: RequestInit) => new Response(new Uint8Array([1, 2, 3]), { status: 200 }));
    const provider = new FishAudioProvider("test-key", fetcher as typeof fetch);
    const text = "Their side had the upper hand for now, so they still had a chance to escape!\n\nAs for the Mo family group, no matter how you looked at it, they were doomed!";
    const result = await provider.synthesize({ text, exactChunk, singleAttempt: true, model: "s2.1-pro-free", speed: 1, format: "mp3", sampleRate: 44100, bitrate: 128, normalize: true, maxCharsPerRequest: 1750 });
    const body = JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body));
    expect(body.text).toBe(text.replace("\n\n", " "));
    expect(result.segmentTexts?.[0]).toBe(text);
  });

  it.each([
    '“[laughing]”, [calm] unable to contain his excitement,',
    '"[laughing]!"... [calm] unable to contain his excitement,',
    '‘ [laughing]… ’ — [calm] unable to contain his excitement,',
    '「[laughing]！」；[calm] unable to contain his excitement,',
    '『[laughing]』： unable to contain his excitement,',
    '«[laughing]»; [calm] unable to contain his excitement,',
    '[soft] “[laughing]...”?! [calm] unable to contain his excitement,',
    '[laughing], [calm] unable to contain his excitement,',
  ])("cleans laughter punctuation: %s", input => {
    const expected = "[laughing] unable to contain his excitement,";
    expect(attachInlineLaughter(input)).toBe(expected);
    expect(attachInlineLaughter(expected)).toBe(expected);
  });

  it.each(['“[laughing] Big talk!” [calm] He turned.', '“[laughing]”\n\n[calm] He turned.', '“[laughing]” [angry] Big talk!', '“[laughing]”'])('preserves meaningful dialogue and separate reactions: %s', input => {
    expect(attachInlineLaughter(input)).toBe(input);
  });

  it.each([false, true])("attaches inline laughter without a calm reset (exact chunk: %s)", async exactChunk => {
    const fetcher = vi.fn(async (_url: unknown, _init?: RequestInit) => new Response(new Uint8Array([1, 2, 3]), { status: 200 }));
    const provider = new FishAudioProvider("test-key", fetcher as typeof fetch);
    await provider.synthesize({ text: '“[laughing]”, [calm] unable to contain his excitement, Asher laughed out loud.\n\n“[laughing]”\n\nA separate paragraph.', exactChunk, singleAttempt: true, model: "s2.1-pro-free", voiceMode: "same-voice-dialogue", deliveryIntensity: "restrained", speed: 1, format: "mp3", sampleRate: 44100, bitrate: 128, normalize: true, maxCharsPerRequest: 1750 });
    const body = JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body));
    expect(body.text).toContain("[laughing] unable to contain his excitement, Asher laughed out loud.");
    expect(body.text).toContain('“[laughing]”\n');
    expect(body.text).toContain("A separate paragraph.");
  });

  it.each([[false, "[laughing]"], [true, "[laughing]"], [false, "[chuckle]"], [true, "[chuckle]"], [false, "Heh, heh, heh…"] ] as const)("preserves the reaction type when attaching it to calm narration (exact chunk: %s, reaction: %s)", async (exactChunk, reaction) => {
    const fetcher = vi.fn(async (_url: unknown, _init?: RequestInit) => new Response(new Uint8Array([1, 2, 3]), { status: 200 }));
    const provider = new FishAudioProvider("test-key", fetcher as typeof fetch);
    const text = '[soft] “Boss, shouldn’t you pay half up front?”\n\n[calm] Asher tossed him the equipment.\n\n“' + reaction + '”\n\n[calm] The moment Brother Ye got his hands on it, his face lit up.\n\n[calm] The others watched.';
    await provider.synthesize({ text, exactChunk, singleAttempt: true, model: "s2.1-pro-free", voiceMode: "same-voice-dialogue", deliveryIntensity: "restrained", speed: 1, format: "mp3", sampleRate: 44100, bitrate: 128, normalize: true, maxCharsPerRequest: 1750 });
    const body = JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body));
    const cue = reaction === "[laughing]" ? "[laughing]" : "[chuckle]";
    expect(body.text).toContain(`${cue} The moment Brother Ye got his hands on it, his face lit up.`);
    expect(body.text).toContain("[calm] The others watched.");
    expect(body.text).not.toContain(`“${cue}”`);
  });

  it("speaks unknown panel values without interpreting question marks", () => {
    const text = "Name: ???】\n\n【Quality: ???】\n\n【Description: ???】";
    for (const spoken of [normalizeSpeechText(text, "en-US").text, normalizeFishSpeechText(text, "s2.1-pro-free")]) {
      expect(spoken).toContain("Name: unknown");
      expect(spoken).toContain("Quality: unknown");
      expect(spoken).toContain("Description: unknown");
      expect(spoken).not.toContain("???");
    }
    expect(normalizeFishSpeechText("【Quality：？？？】", "s2.1-pro-free")).toContain("unknown");
    expect(normalizeFishSpeechText('“What??” he asked. Why???', "s2.1-pro-free")).toContain("What??");
  });

  it.each([false, true])("removes empty censored dialogue from Fish input (exact chunk: %s)", async exactChunk => {
    const fetcher = vi.fn(async (_url: unknown, _init?: RequestInit) => new Response(new Uint8Array([1, 2, 3]), { status: 200 }));
    const provider = new FishAudioProvider("test-key", fetcher as typeof fetch);
    const text = `${exactChunk ? '[soft] ' : ''}“”\n\n[calm] Kyree sucked in a sharp breath.\n\n“[laughing]”\n\n“Hello.”`;
    await provider.synthesize({ text, exactChunk, singleAttempt: true, model: "s2.1-pro-free", voiceMode: "same-voice-dialogue", deliveryIntensity: "restrained", speed: 1, format: "mp3", sampleRate: 44100, bitrate: 128, normalize: true, maxCharsPerRequest: 1750 });
    const body = JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body));
    expect(body.text).not.toContain('“”');
    expect(body.text).toContain("Kyree sucked in a sharp breath.");
    expect(body.text).toContain("[laughing]");
    expect(body.text).toContain("Hello.");
    expect(text).toContain('“”'); // Stored boundaries are not rewritten.
  });

  it.each([
    ["41.5%", "forty-one point five percent"],
    ["42.3%", "forty-two point three percent"],
    ["0.05%", "zero point zero five percent"],
    ["100.00%", "one hundred point zero zero percent"],
    ["-2.5%", "minus two point five percent"],
    ["1,234.50%", "one thousand two hundred thirty-four point five zero percent"],
  ])("speaks decimal percentage %s explicitly through both preparation paths", (number, expected) => {
    for (const text of [number, `[${number}…]`, `【${number}…】`]) {
      const generic = normalizeSpeechText(text, "en-US").text;
      expect(generic).toContain(expected);
      expect(normalizeFishSpeechText(text, "s2.1-pro-free")).toContain(expected);
      expect(normalizeFishSpeechText(generic, "s2.1-pro-free")).toContain(expected);
    }
  });

  it("does not expand decimal fragments inside identifiers or malformed percentages", () => {
    const text = "ID42.3% 1.42.3%";
    expect(normalizeSpeechText(text, "en-US").text).not.toContain("point");
  });
  it.each(["Hahaha", "Heh", "Hehe", "Wait"])("uses the same delivery text for both ellipses after %s", (reaction) => {
    const unicode = normalizeFishSpeechText(`“${reaction}… Big talk!”`, "s2.1-pro-free");
    expect(unicode).toBe(normalizeFishSpeechText(`“${reaction}... Big talk!”`, "s2.1-pro-free"));
    expect(unicode).not.toContain("…");
  });

  it("normalizes both ellipses before system-panel punctuation spacing", () => {
    const unicode = normalizeFishSpeechText("【Wait… more enemies are coming!】", "s2.1-pro-free");
    expect(unicode).toContain("Wait, more enemies");
    expect(unicode).toBe(normalizeFishSpeechText("【Wait... more enemies are coming!】", "s2.1-pro-free"));
  });

  it.each([['“', '”'], ['"', '"']])("attaches a cue-only laugh to following dialogue with %s quotes", (open, close) => {
    const text = `${open}Hahaha…${close}\n\n${open}Big talk!${close}`;
    const spoken = normalizeFishSpeechText(text, "s2.1-pro-free");
    expect(spoken).toBe(`${open}[laughing] Big talk!${close}`);
    expect(normalizeFishSpeechText(spoken, "s2.1-pro-free")).toBe(spoken);
  });

  it("does not attach a laugh across narration or invent speech for a final reaction", () => {
    const text = '“Hahaha…”\n\nLeo looked away.\n\n“Big talk!”';
    expect(normalizeFishSpeechText(text, "s2.1-pro-free")).toBe('“[laughing]”\n\nLeo looked away.\n\n“Big talk!”');
    expect(normalizeFishSpeechText('“Hahaha…”', "s2.1-pro-free")).toBe('“[laughing]”');
  });

  it("keeps an attached laugh with following speech at a request boundary", () => {
    const provider = new FishAudioProvider();
    const chunks = provider.prepareSegments({ text: 'Earlier narration ends here.\n\n“Hahaha…”\n\n“Big talk!”', model: "s2.1-pro-free", speed: 1, format: "mp3", sampleRate: 44100, bitrate: 128, normalize: true, maxCharsPerRequest: 30 });
    expect(chunks).toEqual(['Earlier narration ends here.', '“[laughing] Big talk!”']);
  });
  it("describes standalone stretched physical effects without inventing control tags", () => {
    const text = "The jeers had barely begun when—\n\nWHUM—!\n\nA soft white light spread across the altar.\n\nRIIIIP—!\n\nHis T-shirt split.\n\nAAH!";
    const spoken = normalizeFishSpeechText(text, "s2.1-pro");
    expect(spoken).toContain("A low whoosh sounded.");
    expect(spoken).toContain("A ripping sound rang out.");
    expect(spoken).not.toMatch(/WHUM|RIIIIP|\[whoosh\]|\[rip\]/u);
    expect(spoken).toContain("AAH!");
    expect(normalizeFishSpeechText(spoken, "s2.1-pro")).toBe(spoken);
    expect(normalizeFishSpeechText('“RIP!” he shouted. RIP was written on the stone.', "s2.1-pro"))
      .toBe('“RIP!” he shouted. RIP was written on the stone.');
  });
  it.each(["network", "rate_limit"])("manual single-attempt synthesis does not retry %s failures", async (failure) => {
    const fetcher = vi.fn(async () => {
      if (failure === "network") throw Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
      return new Response("rate limited", { status: 429 });
    });
    const provider = new FishAudioProvider("test-key", fetcher as typeof fetch);
    await expect(provider.synthesize({ text: "A single manual attempt.", exactChunk: true, singleAttempt: true, model: "s2-pro", speed: 1, format: "mp3", sampleRate: 44100, bitrate: 128, normalize: true, maxCharsPerRequest: 500 })).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["5,000 EXP", "five thousand E X P"],
    ["5000 EXP", "five thousand E X P"],
    ["100 gold", "one hundred gold"],
    ["100°F", "one hundred degrees Fahrenheit"],
    ["200 coins", "two hundred coins"],
    ["10,000 points", "ten thousand points"],
    ["1,005 points", "one thousand five points"],
    ["1,000,000 points", "one million points"],
    ["500.25, 12:000, ID5000, 00123X, 1,000,00", "500.25, 12:000, ID5000, 00123X, 1,000,00"],
  ])("speaks whole quantities without misreading zeroes: %s", (input, expected) => {
    expect(normalizeFishSpeechText(input, "s2.1-pro")).toBe(expected);
  });

  it.each(["5,000", "5000", "10,000", "100", "1,005"])("keeps panel quantity %s intact through both normalization paths", (number) => {
    const expected = normalizeFishSpeechText(`${number} EXP`, "s2.1-pro");
    const panel = `【Congratulations! You gained ${number} EXP.】`;
    expect(normalizeFishSpeechText(panel, "s2.1-pro")).toContain(`gained ${expected}.`);
    const prepared = normalizeSpeechText(panel, "en-US").text;
    expect(normalizeFishSpeechText(prepared, "s2.1-pro")).toContain(`gained ${expected}.`);
  });

  it("normalizes the reported Dark Knight reward", () => {
    expect(normalizeFishSpeechText("Congratulations! You have successfully killed a Level 10 Dark Knight and gained 5,000 EXP.】", "s2.1-pro"))
      .toContain("gained five thousand E X P.");
  });

  it.each([
    ["“Clang! Clang! Clang...”", "“Clang! Clang! Clang,”"],
    ['"Clang! Clang! Clang…"', '"Clang! Clang! Clang,"'],
    ["‘Wait... I hear something…’", "‘Wait, I hear something,’"],
    ["“Wait... are you sure?” He paused... then nodded.", "“Wait, are you sure?” He paused, then nodded."],
    ["“Hahaha...”", "“[laughing]”"],
  ])("closes quoted trailing ellipses while preserving interior pauses: %s", (input, expected) => {
    expect(normalizeFishSpeechText(input, "s2-pro")).toBe(expected);
  });

  it("sends the quoted Clang line to Fish with a definite ending", async () => {
    const posted: string[] = [];
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      posted.push(JSON.parse(String(init?.body)).text);
      return new Response(new Uint8Array([1]), { headers: { "content-type": "audio/mpeg" } });
    });
    await new FishAudioProvider("test-key", fetcher as typeof fetch).synthesize({ text: "“Clang! Clang! Clang...”", model: "s2-pro", speed: 1, format: "mp3", sampleRate: 44100, bitrate: 128, normalize: true, maxCharsPerRequest: 500 });
    expect(posted).toEqual(["“Clang! Clang! Clang,”"]);
  });

  it.each(["same-voice-dialogue", "narrator-dialogue"] as const)("keeps the reported laughter inline in %s mode", async (voiceMode) => {
    const posted: string[] = [];
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      posted.push(JSON.parse(String(init?.body)).text);
      return new Response(new Uint8Array([1]), { headers: { "content-type": "audio/mpeg" } });
    });
    const text = "Yixue’s eyes went wide at the sight. They were practically human chain bombs.\n\n“Hahahaha...” Asher was very pleased with the effect of [Undead Bomb]. He couldn’t contain his joy and burst out laughing.";
    await new FishAudioProvider("test-key", fetcher as typeof fetch).synthesize({ text, model: "s2-pro", referenceId: "narrator", secondaryReferenceId: "dialogue", voiceMode, deliveryIntensity: "restrained", speed: 1, format: "mp3", sampleRate: 44100, bitrate: 128, normalize: true, maxCharsPerRequest: 500 });
    expect(posted.join(" ")).toContain("[laughing] Asher was very pleased");
    expect(posted.join(" ")).not.toMatch(/Hahaha|\[soft\]|\[calm\]|<\|speaker:1\|>/u);
  });

  it("closes chapter 137's numeric paragraph ending before After all", async () => {
    const posted: string[] = [];
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      posted.push(JSON.parse(String(init?.body)).text);
      return new Response(new Uint8Array([1]), { headers: { "content-type": "audio/mpeg" } });
    });
    const text = "Without any increase in difficulty, perhaps the level of this [Land of Bones] should have been 20, not 30!\n\nAfter all, the [Ancient Battlefield] he opened with a Bronze Key last time was only Level 20. Since both keys were Bronze, their levels should have been the same.\n\nAsher strode forward and gathered all the loot that had dropped.";
    await new FishAudioProvider("test-key", fetcher as typeof fetch).synthesize({ text, model: "s2.1-pro-free", speed: 1, format: "mp3", sampleRate: 44100, bitrate: 192, normalize: true, maxCharsPerRequest: 3000 });
    expect(posted).toHaveLength(1);
    expect(posted[0]).toContain("20, not thirty. After all,");
    expect(posted[0]).not.toContain("30!");
    expect(normalizeFishSpeechText('“Level 30!”\n\nAfter all, he shouted.', "s2-pro")).toContain('“Level 30!”');
    expect(normalizeFishSpeechText("He won!\n\nAfter all, he trained.", "s2-pro")).toContain("He won!");
  });

  it("splits on natural boundaries", () => {
    const chunks = splitForTTS(`${"First sentence. ".repeat(40)}\n\n${"Second paragraph. ".repeat(40)}`, 500);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk) => chunk.length <= 500)).toBe(true);
  });

  it("keeps closing dialogue quotes attached at a Fish segment boundary", () => {
    const chunks = splitForTTS('"That is true!" She stepped back. "They have grown up." He nodded.', 30);
    expect(chunks.every((chunk) => !/^[”’)]|^["'](?:[.!?]|$)/u.test(chunk))).toBe(true);
    expect(chunks.join(" ")).toContain('"That is true!"');
  });

  it("never splits a speaker or expression tag or a Latin word", () => {
    const chunks = splitForTTS(`${"Long spoken sentence with natural pauses. ".repeat(3)}[soft emotion] <|speaker:1|>Another clear sentence follows.`, 80);
    expect(chunks.every((chunk) => !chunk.includes("[soft") || chunk.includes("[soft emotion]"))).toBe(true);
    expect(chunks.every((chunk) => !chunk.includes("<|speaker:") || chunk.includes("<|speaker:1|>"))).toBe(true);
    expect(() => splitForTTS("A".repeat(100), 30)).toThrow(/longer than the configured chunk limit/);
  });

  it("avoids sentence repair when speaker state would be lost", () => {
    expect(splitOpeningSentenceForTTSRepair("<|speaker:1|>Hello there. He answered at length.")).toBeUndefined();
  });

  it("uses mocked Fish responses and combines segments", async () => {
    const fetcher = vi.fn(async () => new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "x-request-id": "req", "content-type": "audio/mpeg" } }));
    const provider = new FishAudioProvider("test-key", fetcher as typeof fetch);
    const result = await provider.synthesize({ text: `${"Sentence. ".repeat(150)}`, model: "s2-pro", speed: 1, format: "mp3", sampleRate: 44100, bitrate: 128, normalize: true, maxCharsPerRequest: 500 });
    expect(fetcher).toHaveBeenCalled();
    expect(result.segments.length).toBeGreaterThan(1);
    expect(result.audio.length).toBe(result.segments.reduce((sum, value) => sum + value.length, 0));
  });

  it("uses the configured environment voice when a story has no voice override", async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "audio/mpeg" } }));
    const provider = new FishAudioProvider("test-key", fetcher as typeof fetch, 120_000, "environment-voice");
    await provider.synthesize({ text: "Hello", model: "s2-pro", speed: 1.2, format: "mp3", sampleRate: 44100, bitrate: 128, normalize: true, maxCharsPerRequest: 500 });
    const request = fetcher.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(String(request.body)).reference_id).toBe("environment-voice");
  });

  it("accepts public Fish model URLs anywhere a reference ID is accepted", () => {
    expect(normalizeFishReferenceId("https://fish.audio/app/m/f6c4a7319c314423839db215b5b29ec3")).toBe("f6c4a7319c314423839db215b5b29ec3");
    expect(normalizeFishReferenceId("65f323abd1b643e8b4270b9c50d20877")).toBe("65f323abd1b643e8b4270b9c50d20877");
  });

  it("uses Fish's documented S2.1 production controls for the paid and free S2.1 models", async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "audio/mpeg" } }));
    const provider = new FishAudioProvider("test-key", fetcher as typeof fetch);
    await provider.synthesize({ text: "Hello", model: "s2.1-pro-free", speed: 1, format: "mp3", sampleRate: 44100, bitrate: 128, normalize: true, maxCharsPerRequest: 500 });
    const body = JSON.parse(String((fetcher.mock.calls[0]?.[1] as RequestInit).body));
    expect(body).toMatchObject({ temperature: .5, top_p: .55, chunk_length: 300, repetition_penalty: 1.2, condition_on_previous_chunks: true, features: ["quality-guard"] });
  });

  it("does not send Markdown emphasis asterisks to Fish as spoken text", async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "audio/mpeg" } }));
    const provider = new FishAudioProvider("test-key", fetcher as typeof fetch);
    await provider.synthesize({ text: "**Important:** *whisper this.* [sad] 2 * 2", model: "s2.1-pro", speed: 1, format: "mp3", sampleRate: 44100, bitrate: 128, normalize: true, maxCharsPerRequest: 500 });
    const body = JSON.parse(String((fetcher.mock.calls[0]?.[1] as RequestInit).body));
    expect(body.text).toBe("Important: whisper this. [sad] 2 * 2");
    expect(provider.inputNormalizationVersion).toBe("fish-speech-normalization-v59-large-integers");
  });

  it("does not turn profanity into the literal word bleep inside Fish", async () => {
    const narration = "Fuck that bitch. This is damn hard as hell and hurts my ass.";
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(new Uint8Array([1]), { headers: { "content-type": "audio/mpeg" } }));
    const provider = new FishAudioProvider("test-key", fetcher as typeof fetch);
    await provider.synthesize({ text: narration, model: "s2.1-pro", bleepStrongProfanity: true, speed: 1, format: "mp3", sampleRate: 44100, bitrate: 128, normalize: true, maxCharsPerRequest: 500 });
    const body = JSON.parse(String((fetcher.mock.calls[0]?.[1] as RequestInit).body));
    expect(body.text).toBe(narration);
    expect(narration).toBe("Fuck that bitch. This is damn hard as hell and hurts my ass.");
  });

  it("casts every quoted line to one configured dialogue voice", async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(new Uint8Array([1]), { headers: { "content-type": "audio/mpeg" } }));
    const provider = new FishAudioProvider("test-key", fetcher as typeof fetch);
    await provider.synthesize({ text: "The guard nodded. \"Stop there,\" he said. \"Now go.\"", model: "s2.1-pro-free", referenceId: "narrator", secondaryReferenceId: "dialogue", voiceMode: "narrator-dialogue", deliveryIntensity: "restrained", qualityGuard: true, speed: 1, format: "mp3", sampleRate: 44100, bitrate: 128, normalize: true, maxCharsPerRequest: 500 });
    const body = JSON.parse(String((fetcher.mock.calls[0]?.[1] as RequestInit).body));
    expect(body.reference_id).toEqual(["narrator", "dialogue"]);
    expect(body.text).toBe("<|speaker:0|>The guard nodded. <|speaker:1|>\"Stop there,\"<|speaker:0|> he said. <|speaker:1|>\"Now go.\"<|speaker:0|>");
  });

  it("falls back to the narrator when dialogue mode has no secondary voice", async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(new Uint8Array([1]), { headers: { "content-type": "audio/mpeg" } }));
    const provider = new FishAudioProvider("test-key", fetcher as typeof fetch);
    await provider.synthesize({ text: "She said, \"Hello.\"", model: "s2.1-pro-free", referenceId: "narrator", voiceMode: "narrator-dialogue", speed: 1, format: "mp3", sampleRate: 44100, bitrate: 128, normalize: true, maxCharsPerRequest: 500 });
    const body = JSON.parse(String((fetcher.mock.calls[0]?.[1] as RequestInit).body));
    expect(body.reference_id).toBe("narrator");
    expect(body.text).not.toContain("<|speaker:");
  });

  it("directs dialogue subtly without changing the reference voice", async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(new Uint8Array([1]), { headers: { "content-type": "audio/mpeg" } }));
    const provider = new FishAudioProvider("test-key", fetcher as typeof fetch);
    await provider.synthesize({ text: "The guard said, \"Stop.\" Then he left.", model: "s2.1-pro-free", referenceId: "narrator", voiceMode: "same-voice-dialogue", deliveryIntensity: "restrained", speed: 1, format: "mp3", sampleRate: 44100, bitrate: 128, normalize: true, maxCharsPerRequest: 500 });
    const body = JSON.parse(String((fetcher.mock.calls[0]?.[1] as RequestInit).body));
    expect(body.reference_id).toBe("narrator");
    expect(body.text).toBe('The guard said, [soft] "Stop." [calm] Then he left.');
    expect(body.text).not.toContain("<|speaker:");
  });

  it("does not add dialogue direction when delivery intensity is none", async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(new Uint8Array([1]), { headers: { "content-type": "audio/mpeg" } }));
    const provider = new FishAudioProvider("test-key", fetcher as typeof fetch);
    await provider.synthesize({ text: "She said, \"Hello.\"", model: "s2.1-pro", referenceId: "narrator", voiceMode: "same-voice-dialogue", deliveryIntensity: "none", speed: 1, format: "mp3", sampleRate: 44100, bitrate: 128, normalize: true, maxCharsPerRequest: 500 });
    const body = JSON.parse(String((fetcher.mock.calls[0]?.[1] as RequestInit).body));
    expect(body.text).toBe("She said, \"Hello.\"");
  });

  it("supports expressive sampling and disabling provider quality guard", async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(new Uint8Array([1]), { headers: { "content-type": "audio/mpeg" } }));
    const provider = new FishAudioProvider("test-key", fetcher as typeof fetch);
    await provider.synthesize({ text: "Hello", model: "s2.1-pro", deliveryIntensity: "expressive", providerQualityGuard: false, speed: 1, format: "mp3", sampleRate: 44100, bitrate: 128, normalize: true, maxCharsPerRequest: 500 });
    const body = JSON.parse(String((fetcher.mock.calls[0]?.[1] as RequestInit).body));
    expect(body).toMatchObject({ temperature: .7, top_p: .7 });
    expect(body).not.toHaveProperty("features");
  });

  it("uses only providerQualityGuard for Fish features and ignores qualityGuard", async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(new Uint8Array([1]), { headers: { "content-type": "audio/mpeg" } }));
    const provider = new FishAudioProvider("test-key", fetcher as typeof fetch);

    // 1. qualityGuard: false alone does NOT remove features: ["quality-guard"]
    await provider.synthesize({ text: "Hello", model: "s2.1-pro", qualityGuard: false, speed: 1, format: "mp3", sampleRate: 44100, bitrate: 128, normalize: true, maxCharsPerRequest: 500 });
    let body = JSON.parse(String((fetcher.mock.calls[0]?.[1] as RequestInit).body));
    expect(body.features).toEqual(["quality-guard"]);

    // 2. providerQualityGuard: false with qualityGuard: true DOES remove features
    await provider.synthesize({ text: "Hello", model: "s2.1-pro", qualityGuard: true, providerQualityGuard: false, speed: 1, format: "mp3", sampleRate: 44100, bitrate: 128, normalize: true, maxCharsPerRequest: 500 });
    body = JSON.parse(String((fetcher.mock.calls[1]?.[1] as RequestInit).body));
    expect(body).not.toHaveProperty("features");

    // 3. Both false removes features
    await provider.synthesize({ text: "Hello", model: "s2.1-pro", qualityGuard: false, providerQualityGuard: false, speed: 1, format: "mp3", sampleRate: 44100, bitrate: 128, normalize: true, maxCharsPerRequest: 500 });
    body = JSON.parse(String((fetcher.mock.calls[2]?.[1] as RequestInit).body));
    expect(body).not.toHaveProperty("features");

    // 4. Both true includes features
    await provider.synthesize({ text: "Hello", model: "s2.1-pro", qualityGuard: true, providerQualityGuard: true, speed: 1, format: "mp3", sampleRate: 44100, bitrate: 128, normalize: true, maxCharsPerRequest: 500 });
    body = JSON.parse(String((fetcher.mock.calls[3]?.[1] as RequestInit).body));
    expect(body.features).toEqual(["quality-guard"]);
  });

  it("speaks bracketed item rarity and stats as sentences without altering prose parentheses", () => {
    const text = "[Qilin Bow (Common): Agility +10, Special Effect: Can shoot flame-infused arrows with immense power]";
    expect(normalizeFishSpeechText(text, "s2.1-pro")).toBe("Qilin Bow. Common. Agility plus ten. Special Effect. Can shoot flame-infused arrows with immense power.");
    expect(normalizeFishSpeechText("He held the bow (a common weapon).", "s2.1-pro")).toBe("He held the bow (a common weapon).");
  });

  it("sends native cues for standalone and dialogue laughter in the reported passage", async () => {
    const posted: string[] = [];
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      posted.push(JSON.parse(String(init?.body)).text);
      return new Response(new Uint8Array([1]), { headers: { "content-type": "audio/mpeg" } });
    });
    const text = "While the whole area remained silent, a soul-stirring ringtone suddenly rang out.\n\n“Hahaha...”\n\n“Hahaha! Whose phone is that?!”";
    await new FishAudioProvider("test-key", fetcher as typeof fetch).synthesize({ text, model: "s2.1-pro", speed: 1, format: "mp3", sampleRate: 44100, bitrate: 128, normalize: true, maxCharsPerRequest: 500 });
    expect(posted.join(" ")).toContain("“[laughing]”");
    expect(posted.join(" ")).toContain("“[laughing] Whose phone is that?!”");
    expect(posted.join(" ")).not.toMatch(/\[cough\]/);
  });

  it("sends inventory multiplication symbols as the word times", async () => {
    const input = "[Upgrade Stone × 5]\n[Quality Stone × 4]\n[Explosive Stone × 6]\n[Enhancement Stone × 3]\n[Flash Stone × 1]\n[God Fragment × 2]\n[Barrier Stone × 1]";
    const expected = "Upgrade Stone times 5\nQuality Stone times 4\nExplosive Stone times 6\nEnhancement Stone times 3\nFlash Stone times 1\nGod Fragment times 2\nBarrier Stone times 1";
    const posted: string[] = [];
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => { posted.push(JSON.parse(String(init?.body)).text); return new Response(new Uint8Array([1]), { headers: { "content-type": "audio/mpeg" } }); });
    await new FishAudioProvider("test-key", fetcher as typeof fetch).synthesize({ text: input, model: "s2.1-pro", speed: 1, format: "mp3", sampleRate: 44100, bitrate: 128, normalize: true, maxCharsPerRequest: 500 });
    expect(posted.join("\n")).toBe(expected);
    expect(normalizeFishSpeechText("2×3", "s2-pro")).toBe("2 times 3");
    expect(normalizeFishSpeechText("Max owns six stones.", "s2-pro")).toBe("Max owns six stones.");
  });

  it("keeps approved S2 cues but makes bracketed story notifications ordinary speech", async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(new Uint8Array([1]), { headers: { "content-type": "audio/mpeg" } }));
    const provider = new FishAudioProvider("test-key", fetcher as typeof fetch);
    await provider.synthesize({ text: "[sad] [Goblin Undead Information Extraction Complete] [pause]", model: "s2.1-pro-free", speed: 1, format: "mp3", sampleRate: 44100, bitrate: 128, normalize: true, maxCharsPerRequest: 500 });
    const body = JSON.parse(String((fetcher.mock.calls[0]?.[1] as RequestInit).body));
    expect(body.text).toBe("[sad] Goblin Undead Information Extraction Complete [pause]");
  });

  it("posts the opt-in tsk direction only when explicitly enabled", async () => {
    const posted: string[] = [];
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      posted.push(JSON.parse(String(init?.body)).text);
      return new Response(new Uint8Array([1]), { headers: { "content-type": "audio/mpeg" } });
    });
    const request: TTSRequest = { text: "Tsk, tsk, tsk. You lose your temper.", model: "s2-pro", speed: 1, format: "mp3", sampleRate: 44100, bitrate: 128, normalize: true, maxCharsPerRequest: 500 };
    await new FishAudioProvider("test-key", fetcher as typeof fetch).synthesize(request);
    await new FishAudioProvider("test-key", fetcher as typeof fetch, 120_000, undefined, { tskRendering: "direction" }).synthesize(request);
    expect(posted[0]).toContain("Tsk, tsk, tsk.");
    expect(posted[1]).toContain("[clicks tongue disapprovingly] You lose");
  });

  it("sends structured panels as safe speech while keeping approved S2 cues", async () => {
    const posted: string[] = [];
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      posted.push(JSON.parse(String(init?.body)).text);
      return new Response(new Uint8Array([1]), { headers: { "content-type": "audio/mpeg" } });
    });
    const provider = new FishAudioProvider("test-key", fetcher as typeof fetch);
    const result = await provider.synthesize({ text: "[sad] 【Level: Level 50 (EXP/)】 [Level 50] [pause]", model: "s2-pro", speed: 1, format: "mp3", sampleRate: 44100, bitrate: 128, normalize: true, maxCharsPerRequest: 500 });
    expect(posted[0]).toBe("[sad] Level: Level fifty. E X P. Level 50 [pause]");
    expect(result.segmentTexts!.map(text => text.replace(/\n\n/g, " "))).toEqual(posted);
  });

  it("posts stable leading dialogue punctuation and performed vocalization cues", async () => {
    const posted: string[] = [];
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      posted.push(JSON.parse(String(init?.body)).text);
      return new Response(new Uint8Array([1]), { headers: { "content-type": "audio/mpeg" } });
    });
    const narration = "“Actually… it’s not impossible.” “Hehe, I guessed it!” “Ahem, ahem, ahem… You’re right.”";
    await new FishAudioProvider("test-key", fetcher as typeof fetch).synthesize({ text: narration, model: "s2-pro", speed: 1, format: "mp3", sampleRate: 44100, bitrate: 128, normalize: true, maxCharsPerRequest: 500 });
    expect(posted.join(" ")).toContain("Actually, it’s not impossible");
    expect(posted.join(" ")).toContain("I guessed it");
    expect(posted.join(" ")).not.toMatch(/hehe|\[laughing\]/i);
    expect(posted.join(" ")).toContain("[clears throat] You’re right");
    expect(narration).toContain("Ahem, ahem, ahem…");
  });

  it("omits standalone ellipsis lines while preserving sentence pauses and cues", () => {
    const narration = "Before.\n\n......\n\nAfter... still speaking.\n…\n“……”\n. . .\n[laughing] Hello.";
    expect(normalizeFishSpeechText(narration, "s2-pro")).toBe("Before.\n\nAfter, still speaking.\n\n[laughing] Hello.");
    expect(narration).toContain("......");
    expect(normalizeFishSpeechText("......", "s2-pro")).toBe("");
  });

  it("omits punctuation-only question reactions from Fish input", () => {
    const narration = "Then he turned off the phone.\n\n“???”\n\nHu Zhenbang was left with a head full of question marks.";
    expect(normalizeFishSpeechText(narration, "s2-pro")).toBe("Then he turned off the phone.\n\nHu Zhenbang was left with a head full of question marks.");
    expect(normalizeFishSpeechText("“What??” she asked.", "s2-pro")).toBe("“What??” she asked.");
  });

  it("omits Markdown scene dividers without leaving punctuation for Fish", () => {
    expect(normalizeFishSpeechText("Before.\n\n***\n\nAfter.", "s2-pro")).toBe("Before.\n\nAfter.");
    expect(normalizeFishSpeechText("Before.\n\n* * *\n\nAfter.", "s2-pro")).toBe("Before.\n\nAfter.");
  });

  it("speaks lyric text without sending music notation or an open-ended trailing ellipsis", async () => {
    const source = "[soft] “♪: As poetic as a verse, as picturesque as a painting, a lingering concern I can’t let go of...”[calm]";
    const posted: string[] = [];
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      posted.push(JSON.parse(String(init?.body)).text);
      return new Response(new Uint8Array([1]), { headers: { "content-type": "audio/mpeg" } });
    });
    await new FishAudioProvider("test-key", fetcher as typeof fetch).synthesize({ text: source, model: "s2-pro", speed: 1, format: "mp3", sampleRate: 44100, bitrate: 128, normalize: true, maxCharsPerRequest: 500 });
    expect(posted.join(" ")).toContain("As poetic as a verse, as picturesque as a painting, a lingering concern I can’t let go of.");
    expect(posted.join(" ")).not.toMatch(/[♪♫♬♩🎵🎶]|\.\.\./u);
    expect(source).toContain("♪:");
    expect(normalizeFishSpeechText("She typed the symbol ♪ into the note.", "s2-pro")).toBe("She typed the symbol ♪ into the note.");
    expect(normalizeFishSpeechText("“♪ My love can only let you be the one to possess it alone... ♪”", "s2-pro")).toBe("“My love can only let you be the one to possess it alone.”");
    expect(normalizeFishSpeechText("“♪ The smoke of war rises, seeking love like waves sifting sand~... ♪”", "s2-pro")).toBe("“The smoke of war rises, seeking love like waves sifting sand.”");
    expect(normalizeFishSpeechText("“♫ How many years have passed in this world…”", "s2-pro")).toBe("“How many years have passed in this world.”");
  });

  it("omits Chapter 555's quoted silent response from the Fish request", async () => {
    const posted: string[] = [];
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      posted.push(JSON.parse(String(init?.body)).text);
      return new Response(new Uint8Array([1]), { headers: { "content-type": "audio/mpeg" } });
    });
    const provider = new FishAudioProvider("test-key", fetcher as typeof fetch);
    for (const silent of ["“...”", "“……”", '"......"']) {
      const narration = `Passive skill triggered: [Damage Transfer]!\n\n${silent}\n\nAsher was beaten until he was dizzy and dazed.`;
      await provider.synthesize({ text: narration, model: "s2.1-pro-free", speed: 1, format: "mp3", sampleRate: 44100, bitrate: 128, normalize: true, maxCharsPerRequest: 500 });
      expect(narration).toContain(silent);
    }
    expect(posted).toHaveLength(3);
    for (const text of posted) {
      expect(text).toContain("Passive skill triggered");
      expect(text).toContain("Asher was beaten until he was dizzy and dazed.");
      expect(text).not.toMatch(/[…“”"]|\.{3}/u);
    }
  });

  it("posts one chuckle for repeated hehs and keeps one explicit full laugh", async () => {
    const posted: string[] = [];
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => { posted.push(JSON.parse(String(init?.body)).text); return new Response(new Uint8Array([1]), { headers: { "content-type": "audio/mpeg" } }); });
    const provider = new FishAudioProvider("test-key", fetcher as typeof fetch);
    const phrase = "This move again? If I remember correctly, you can’t maintain it for very long, can you?";
    for (const text of [`“Heh heh... ${phrase}”`, `[soft] “ [laughing] [laughing] ${phrase}”[calm]`]) {
      await provider.synthesize({ text, model: "s2.1-pro-free", speed: 1, format: "mp3", sampleRate: 44100, bitrate: 128, normalize: true, maxCharsPerRequest: 500 });
    }
    expect(posted.map(text => text.match(/\[(?:laughing|chuckle)\]/g))).toEqual([["[chuckle]"], ["[laughing]"]]);
    for (const text of posted) { expect(text).toContain(phrase); expect(text).not.toMatch(/heh|cough/iu); }
    expect(normalizeFishSpeechText("[laughing] Hello. [laughing] Goodbye.", "s2-pro")).toBe("[laughing] Hello. [laughing] Goodbye.");
  });

  it("normalizes fiction abbreviations, titles, values, and units for speech", () => {
    const script = normalizeFishSpeechText("**Dr. Lin** reached Lv. 12 with 80% HP at 8:00 PM. The NPC gained 5 EXP in 30°C heat.");
    expect(script).toBe("Doctor Lin reached Level 12 with 80 percent H P at 8 o'clock P.M. The N P C gained 5 E X P in 30 degrees Celsius heat.");
    expect(normalizeFishSpeechText("EXP/ EXP / EXP/100 EXP / 100")).toBe("E X P E X P E X P: one hundred E X P: one hundred");
  });

  it("removes speech-hostile markup, links, and emoji while preserving Fish cues and ambiguous names", () => {
    const script = normalizeFishSpeechText("## Scene\n[sad] Prof. Vale met St. John. [Source](https://example.com) ✨ 2 * 2.");
    expect(script).toBe("Scene\n[sad] Professor Vale met St. John. Source 2 * 2.");
  });

  it("sends normalized hidden text to Fish without changing the caller's narration", async () => {
    const narration = "Capt. Rao has 50% HP.";
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(new Uint8Array([1]), { headers: { "content-type": "audio/mpeg" } }));
    const provider = new FishAudioProvider("test-key", fetcher as typeof fetch);
    await provider.synthesize({ text: narration, model: "s2.1-pro", speed: 1, format: "mp3", sampleRate: 44100, bitrate: 128, normalize: true, maxCharsPerRequest: 500 });
    expect(JSON.parse(String((fetcher.mock.calls[0]?.[1] as RequestInit).body)).text).toBe("Captain Rao has 50 percent H P.");
    expect(narration).toBe("Capt. Rao has 50% HP.");
  });

  it("rejects input that contains no speakable text after normalization", async () => {
    const provider = new FishAudioProvider("test-key", vi.fn() as typeof fetch);
    const request: TTSRequest = { text: "![cover](https://example.com/cover.png)", model: "s2-pro", speed: 1, format: "mp3", sampleRate: 44100, bitrate: 128, normalize: true, maxCharsPerRequest: 500 };
    await expect(provider.synthesize(request)).rejects.toThrow(/empty after speech normalization/);
  });

  it("rejects empty and non-audio success responses", async () => {
    const request: TTSRequest = { text: "Hello", model: "s2-pro", speed: 1, format: "mp3", sampleRate: 44100, bitrate: 128, normalize: true, maxCharsPerRequest: 500 };
    const empty = new FishAudioProvider("test-key", vi.fn(async () => new Response(new Uint8Array(), { status: 200, headers: { "content-type": "audio/mpeg" } })) as typeof fetch);
    await expect(empty.synthesize(request)).rejects.toThrow(/empty audio/);
    const json = new FishAudioProvider("test-key", vi.fn(async () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch);
    await expect(json.synthesize(request)).rejects.toThrow(/unexpected content type/);
  });

  it("preserves prepared segment boundaries while posting flowing prose", async () => {
    const posted: string[] = [];
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => { posted.push(JSON.parse(String(init?.body)).text); return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "audio/mpeg" } }); });
    const provider = new FishAudioProvider("test-key", fetcher as typeof fetch);
    const result = await provider.synthesize({ text: "Sentence one. ".repeat(120), model: "s2-pro", speed: 1, format: "mp3", sampleRate: 44100, bitrate: 128, normalize: true, maxCharsPerRequest: 500 });
    expect(result.segments.length).toBeGreaterThan(1);
    expect(result.segmentTexts!.map(text => text.replace(/\n\n/g, " "))).toEqual(posted);
    expect(result.segmentTexts).toHaveLength(result.segments.length);
  });

  it.each([false, true])("sends large quantities as words to Fish (saved exact segment: %s)", async (exactChunk) => {
    const posted: string[] = [];
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      posted.push(JSON.parse(String(init?.body)).text);
      return new Response(new Uint8Array([1]), { headers: { "content-type": "audio/mpeg" } });
    });
    const provider = new FishAudioProvider("test-key", fetcher as typeof fetch);
    await provider.synthesize({
      text: "Consumes 100,000,000,000 experience points and 12,450 gold. The total was 100000000000.",
      exactChunk, model: "s2-pro", speed: 1, format: "mp3", sampleRate: 44100, bitrate: 128,
      normalize: true, maxCharsPerRequest: 500,
    });
    expect(posted).toEqual([
      "Consumes one hundred billion experience points and twelve thousand four hundred fifty gold. The total was one hundred billion.",
    ]);
  });

  it("removes orphan marks from Fish requests while retaining stored segment text", async () => {
    const posted: string[] = [];
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      posted.push(JSON.parse(String(init?.body)).text);
      return new Response(new Uint8Array([1]), { headers: { "content-type": "audio/mpeg" } });
    });
    const provider = new FishAudioProvider("test-key", fetcher as typeof fetch);
    const request: Omit<TTSRequest, "text"> = { model: "s2-pro", speed: 1, format: "mp3", sampleRate: 44100, bitrate: 128, normalize: true, maxCharsPerRequest: 100 };
    const narration = `“${"Keep walking. ".repeat(20).trim()}”`;
    const result = await provider.synthesize({ ...request, text: narration, voiceMode: "same-voice-dialogue" });
    expect(posted.length).toBeGreaterThan(1);
    expect(posted.join(" ")).not.toMatch(/[“”]/u);
    expect(posted.join(" ").match(/Keep walking\./g)).toHaveLength(20);
    expect(result.segmentTexts?.join(" ")).toMatch(/“.*”/su);

    await provider.synthesize({ ...request, text: "Keep walking.”", exactChunk: true });
    expect(posted.at(-1)).toBe("Keep walking.");
  });

  it.each([
    ["same-voice-dialogue", "[soft]", "[calm]"],
    ["narrator-dialogue", "<|speaker:1|>", "<|speaker:0|>"],
  ] as const)("preserves %s direction across paragraphs and Fish requests", async (voiceMode, speechCue, narratorCue) => {
    const posted: string[] = [];
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      posted.push(JSON.parse(String(init?.body)).text);
      return new Response(new Uint8Array([1]), { headers: { "content-type": "audio/mpeg" } });
    });
    const provider = new FishAudioProvider("test-key", fetcher as typeof fetch);
    const result = await provider.synthesize({
      text: `“${"Keep walking. ".repeat(8).trim()}\n\n“${"Keep listening. ".repeat(8).trim()}” The door closed.`,
      voiceMode, referenceId: "narrator", secondaryReferenceId: "dialogue", model: "s2-pro", speed: 1, format: "mp3",
      sampleRate: 44100, bitrate: 128, normalize: true, maxCharsPerRequest: 90,
    });
    const dialogue = posted.filter(chunk => /Keep (walking|listening)/u.test(chunk));
    expect(dialogue.length).toBeGreaterThan(2);
    expect(dialogue.every(chunk => chunk.startsWith(speechCue))).toBe(true);
    expect(posted.join(" ").match(/Keep walking\./g)).toHaveLength(8);
    expect(posted.join(" ").match(/Keep listening\./g)).toHaveLength(8);
    expect(posted.find(chunk => chunk.includes("The door closed."))).toContain(narratorCue);
    expect(result.segmentTexts?.every(chunk => chunk.length <= 90)).toBe(true);
  });

  it("rejects a two-voice request with only an orphan quote before calling Fish", async () => {
    const fetcher = vi.fn();
    const provider = new FishAudioProvider("test-key", fetcher as typeof fetch);
    await expect(provider.synthesize({
      text: "“", voiceMode: "narrator-dialogue", referenceId: "narrator", secondaryReferenceId: "dialogue", model: "s2-pro",
      speed: 1, format: "mp3", sampleRate: 44100, bitrate: 128, normalize: true, maxCharsPerRequest: 90,
    })).rejects.toThrow("no text after quote cleanup");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("uses the configured S2.1-Pro chunk limit and reports initial requests in order", async () => {
    const posted: string[] = [];
    const progress: string[] = [];
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      posted.push(JSON.parse(String(init?.body)).text);
      return new Response(new Uint8Array([1]), { headers: { "content-type": "audio/mpeg" } });
    });
    const provider = new FishAudioProvider("test-key", fetcher as typeof fetch);
    const input = Array.from({ length: 5 }, (_, index) => `Paragraph ${index + 1}. ${"A coherent sentence with several words. ".repeat(25)}`).join("\n\n");
    const result = await provider.synthesize({ text: input, model: "s2.1-pro", speed: 1, format: "mp3", sampleRate: 44100, bitrate: 128, normalize: true, maxCharsPerRequest: 1750, onChunkProgress: ({ currentChunk, totalChunks, status }) => progress.push(`${currentChunk}/${totalChunks}:${status}`) });
    expect(posted.length).toBeGreaterThan(1);
    expect(posted.length).toBeLessThan(splitForTTS(input, 900).length);
    expect(posted.every((chunk) => chunk.length <= 1750)).toBe(true);
    expect(posted.some((chunk) => chunk.length > 900)).toBe(true);
    expect(posted.some((chunk) => chunk.includes("Paragraph 2."))).toBe(true);
    expect(result.providerRequests).toBe(posted.length);
    expect(progress).toEqual(posted.flatMap((_, index) => [`${index + 1}/${posted.length}:started`, `${index + 1}/${posted.length}:completed`]));
  });

  describe("prepareFishMultiSpeakerChunks", () => {
    it("guarantees every chunk starts with a speaker tag and never exceeds the character limit", () => {
      const dialogueText = Array.from({ length: 10 }, (_, i) =>
        `Paragraph ${i + 1}. The narrator described the landscape in detail. "We must proceed immediately," said the commander. "Do not fall behind." He turned and continued walking.`
      ).join("\n\n");
      const cast = castQuotedDialogue(dialogueText);
      const chunks = prepareFishMultiSpeakerChunks(cast, 500);

      expect(chunks.length).toBeGreaterThan(1);
      for (const chunk of chunks) {
        expect(chunk.length).toBeLessThanOrEqual(500);
        expect(chunk).toMatch(/^<\|speaker:[01]\|>/);
      }
    });

    it("strictly preserves speaker continuity when dialogue crosses a chunk boundary", () => {
      const dialogueText = `Narration introductory part that is fairly long. ${"A long sentence setting the scene. ".repeat(10)}"This is a very long dialogue utterance by the second speaker that extends across multiple sentences and should trigger a split. Are you following along? We still have more to say." Then the narrator resumed explaining the situation.`;
      const cast = castQuotedDialogue(dialogueText);
      const chunks = prepareFishMultiSpeakerChunks(cast, 300);

      expect(chunks.length).toBeGreaterThan(1);
      expect(chunks.every((c) => c.length <= 300)).toBe(true);
      expect(chunks.every((c) => c.startsWith("<|speaker:0|>") || c.startsWith("<|speaker:1|>"))).toBe(true);

      // Verify that after speaker 1 started speaking in one chunk, the next chunk starts with <|speaker:1|> if speech continues
      let speaker = 0;
      for (const chunk of chunks) {
        const expectedSpeaker = speaker;
        expect(chunk.startsWith(`<|speaker:${expectedSpeaker}|>`)).toBe(true);
        for (const match of chunk.matchAll(/<\|speaker:([01])\|>/g)) {
          speaker = match[1] === "1" ? 1 : 0;
        }
      }
    });

    it("handles multi-speaker synthesis near chunk limit without throwing limit errors", async () => {
      const posted: string[] = [];
      const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        posted.push(JSON.parse(String(init?.body)).text);
        return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "audio/mpeg" } });
      });
      const provider = new FishAudioProvider("test-key", fetcher as typeof fetch);
      const text = Array.from({ length: 6 }, (_, i) =>
        `Chapter section ${i + 1}. The guide looked around carefully. "Stop right here," she whispered. "There is danger ahead in the shadows." The soldiers halted and drew their weapons.`
      ).join("\n\n");

      const result = await provider.synthesize({
        text,
        model: "s2.1-pro",
        referenceId: "narrator-ref",
        secondaryReferenceId: "dialogue-ref",
        voiceMode: "narrator-dialogue",
        speed: 1,
        format: "mp3",
        sampleRate: 44100,
        bitrate: 128,
        normalize: true,
        maxCharsPerRequest: 500,
      });

      expect(result.segments.length).toBeGreaterThan(1);
      expect(posted.every((chunk) => chunk.length <= 500)).toBe(true);
      expect(posted.every((chunk) => chunk.startsWith("<|speaker:0|>") || chunk.startsWith("<|speaker:1|>"))).toBe(true);
    });
  });
});
