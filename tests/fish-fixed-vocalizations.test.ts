import { FishAudioProvider } from "../src/tts/fish/fish-audio.provider.js";

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { fixedVoiceDirectory, planFixedVocalizations } from "../src/tts/fish/fixed-vocalizations.js";
import { normalizeSpeechText } from "../src/tts/speech-normalization.js";

it("inserts only approved clips, preserves speech order, and resumes the active voice", async () => {
  const root = await mkdtemp(join(tmpdir(), "fixed-voice-test-"));
  const laugh = Buffer.from("narrator laugh");
  const chuckle = Buffer.from("dialogue chuckle");
  try {
    for (const [voice, cue, bytes] of [["narrator", "laughing", laugh], ["dialogue", "chuckle", chuckle]] as const) {
      const directory = fixedVoiceDirectory(root, voice);
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, `${cue}.mp3`), bytes);
    }
    const text = "<|speaker:0|>Before. [laughing] After. <|speaker:1|>“[chuckle] Spoken.”";
    expect(await planFixedVocalizations(root, text, ["narrator", "dialogue"])).toEqual([
      { text: "<|speaker:0|>Before." },
      { clip: laugh },
      { text: "<|speaker:0|>After." },
      { clip: chuckle },
      { text: "<|speaker:1|>“Spoken.”" },
    ]);
    expect(await planFixedVocalizations(root, "Before.\n\n[soft] “[laughing] Big talk!”", ["narrator"])).toEqual([
      { text: "Before." },
      { clip: laugh },
      { text: "[soft] “Big talk!”" },
    ]);
    expect(await planFixedVocalizations(root, '“[laughing]”', ["narrator"])).toEqual([{ clip: laugh }]);
    expect(await planFixedVocalizations(root, "[chuckle] Hi.", ["narrator"])).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("uses the approved tongue click for Tsk reactions and preserves repetitions and dialogue", async () => {
  const root = await mkdtemp(join(tmpdir(), "fixed-tsk-test-"));
  const tsk = Buffer.from("voice tongue click");
  try {
    const directory = fixedVoiceDirectory(root, "dialogue");
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "tsk.mp3"), tsk);
    expect(await planFixedVocalizations(root, '“Tsk!”', ["dialogue"])).toEqual([{ clip: tsk }]);
    expect(await planFixedVocalizations(root, '“Tsk!”', ["narrator"])).toBeUndefined();
    expect(await planFixedVocalizations(root, 'The transcript contained “tsk, tsk.”', ["dialogue"])).toBeUndefined();
    expect(await planFixedVocalizations(root, 'She paused to tsk at him.', ["dialogue"])).toBeUndefined();
    const text = '<|speaker:0|>He hesitated.\n<|speaker:1|>[soft] “Tsk, tsk! You missed.”';
    expect(normalizeSpeechText(text, "en-US").text).toBe(text);
    expect(await planFixedVocalizations(root, text, ["narrator", "dialogue"])).toEqual([
      { text: "<|speaker:0|>He hesitated." },
      { clip: tsk },
      { clip: tsk },
      { text: "<|speaker:1|>[soft] “You missed.”" },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("keeps a repair to one provider call even when a fixed clip could split the speech", async () => {
  const root = await mkdtemp(join(tmpdir(), "fixed-voice-repair-"));
  try {
    const directory = fixedVoiceDirectory(root, "narrator");
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "laughing.mp3"), "approved clip");
    const text = "Before. [laughing] After.";
    expect(await planFixedVocalizations(root, text, ["narrator"])).toHaveLength(3);
    const sent: string[] = [];
    const provider = new FishAudioProvider("mock", async (_url, init) => {
      sent.push(JSON.parse(String(init?.body)).text);
      return new Response(new Uint8Array([1, 2, 3]), { headers: { "Content-Type": "audio/mpeg" } });
    }, 1000, "narrator", { vocalizationRoot: root });
    await provider.synthesize({ text, model: "s2.1-pro-free", exactChunk: true, singleProviderRequest: true,
      maxCharsPerRequest: 500, format: "mp3", speed: 1, sampleRate: 44100, bitrate: 128, normalize: true });
    expect(sent).toEqual([text]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("reuses a voice-specific scream for standalone cries and preserves shouted words", async () => {
  const root = await mkdtemp(join(tmpdir(), "fixed-scream-test-"));
  const scream = Buffer.from("dialogue scream");
  try {
    const directory = fixedVoiceDirectory(root, "dialogue");
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "scream.mp3"), scream);
    for (const cry of ["AAAGH!", "[shouting] Ah!"]) {
      const text = `<|speaker:0|>Before.\n\n<|speaker:1|>[soft] "${cry}"<|speaker:0|>\n\n[calm] After.`;
      expect(await planFixedVocalizations(root, text, ["narrator", "dialogue"])).toEqual([
        { text: "<|speaker:0|>Before." },
        { clip: scream },
        { text: "<|speaker:0|>\n\n[calm] After." },
      ]);
    }
    expect(await planFixedVocalizations(root, '“[shouting] Ah! Run!”', ["dialogue"])).toBeUndefined();
    expect(await planFixedVocalizations(root, 'The transcript contained “AAAGH!”', ["dialogue"])).toBeUndefined();
    expect(await planFixedVocalizations(root, '“AAAGH!”', ["narrator"])).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
