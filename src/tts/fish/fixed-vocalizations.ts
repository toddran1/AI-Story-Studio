import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FfmpegTools } from "../../audio/ffmpeg.js";
import { fingerprint } from "../../utils/hash.js";
import { FISH_S2_CONTROL_CUES } from "./control-cues.js";
import type { TTSRequest } from "../types.js";

export type FixedVocalizationCue = "laughing" | "chuckle";
const controlCues = new Set<string>(FISH_S2_CONTROL_CUES);
const closingQuotes: Record<string, string> = { "“": "”", '"': '"', "‘": "’", "「": "」", "『": "』", "«": "»" };
type Part = { text: string } | { clip: Buffer };
export const fixedVoiceDirectory = (root: string, referenceId: string) =>
  join(root, "fish-vocalizations", fingerprint(referenceId));

export async function planFixedVocalizations(
  root: string, text: string, voices: readonly (string | undefined)[],
): Promise<Part[] | undefined> {
  const parts: Part[] = [];
  const clips = new Map<string, Buffer | undefined>();
  let speaker = 0;
  let start = 0;
  let resumeSpeaker: string | undefined;
  let resumeDialogue = "";
  for (const match of text.matchAll(/<\|speaker:([01])\|>|\[(laughing|chuckle)\]/gi)) {
    if (match[1]) {
      speaker = Number(match[1]);
      continue;
    }
    const voice = voices[speaker];
    if (!voice) continue;
    const path = join(fixedVoiceDirectory(root, voice), match[2]!.toLowerCase() + ".mp3");
    if (!clips.has(path)) {
      const clip = await readFile(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      });
      clips.set(path, clip?.length ? clip : undefined);
    }
    const clip = clips.get(path);
    if (!clip) continue;
    let before = text.slice(start, match.index);
    start = match.index + match[0].length;
    const opening = /(?:(\[(?:soft|calm)\])[ \t]*)?([“"‘「『«])[ \t]*$/iu.exec(before);
    const after = text.slice(start);
    const closing = closingQuotes[opening?.[2] ?? ""];
    const dialogue = closing ? after.split(/\r?\n/u, 1)[0]! : "";
    const closes = closing ? dialogue.indexOf(closing) : -1;
    const quotedWords = closes >= 0 && /[\p{L}\p{N}]/u.test(dialogue.slice(0, closes));
    if (opening && closes >= 0) before = before.slice(0, opening.index);
    // Keep the opening quote with its dialogue and consume punctuation-only quotes.
    addSpeech(resumeDialogue + before.trimStart(), resumeSpeaker);
    parts.push({ clip });
    resumeDialogue = opening && quotedWords ? (opening[1] ? opening[1] + " " : "") + opening[2]! : "";
    if (opening && closes >= 0 && !quotedWords) start += closes + 1;
    resumeSpeaker = voices.length > 1 ? `<|speaker:${speaker}|>` : undefined;
  }
  if (!parts.length) return undefined;
  addSpeech(resumeDialogue + text.slice(start).trimStart(), resumeSpeaker);
  return parts;

  function addSpeech(fragment: string, speakerTag?: string) {
    // Quote marks, directions and separators can remain after taking out a cue.
    const spoken = fragment.replace(/<\|speaker:[01]\|>/gi, "").replace(/\[([^\]\r\n]+)\]/gi, (tag, cue: string) => controlCues.has(cue.toLowerCase()) ? "" : tag);
    if (!/[\p{L}\p{N}]/u.test(spoken) && !/\[(?:laughing|chuckle)\]/i.test(fragment)) return;
    const trimmed = fragment.replace(/(?:<\|speaker:[01]\|>|\[(?:soft|calm)\])(?:[“‘「『"\s]|<\|speaker:[01]\|>|\[(?:soft|calm)\])*$/u, "").trim();
    parts.push({ text: speakerTag && !trimmed.startsWith("<|speaker:") ? speakerTag + trimmed : trimmed });
  }
}

export async function assembleFixedVocalizations(
  parts: Uint8Array[], request: Pick<TTSRequest, "sampleRate" | "bitrate">, tools = new FfmpegTools(),
): Promise<Uint8Array> {
  const directory = await mkdtemp(join(tmpdir(), "studio-vocalizations-"));
  try {
    const files = parts.map((_, index) => join(directory, `${index}.mp3`));
    await Promise.all(files.map((path, index) => writeFile(path, parts[index]!)));
    const output = join(directory, "assembled.mp3");
    const normalize = files.map((_, index) => `[${index}:a]aresample=${request.sampleRate},aformat=channel_layouts=stereo[a${index}]`);
    const inputs = files.map((_, index) => `[a${index}]`).join("");
    await tools.ffmpeg([
      ...files.flatMap(path => ["-i", path]),
      "-filter_complex", [...normalize, `${inputs}concat=n=${files.length}:v=0:a=1[out]`].join(";"),
      "-map", "[out]", "-c:a", "libmp3lame", "-b:a", `${request.bitrate}k`, output,
    ]);
    return await readFile(output);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
