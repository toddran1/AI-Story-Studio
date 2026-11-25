import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { fixedVoiceDirectory, planFixedVocalizations } from "../src/tts/fish/fixed-vocalizations.js";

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
