import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FfmpegTools } from "../../audio/ffmpeg.js";
import { fingerprint } from "../../utils/hash.js";
import { scanVocalizations } from "../vocalizations.js";
import { FISH_S2_CONTROL_CUES } from "./control-cues.js";
import type { TTSRequest } from "../types.js";

export const FIXED_VOCALIZATION_CUES = ["laughing", "chuckle", "tsk", "scream"] as const;
export type FixedVocalizationCue = (typeof FIXED_VOCALIZATION_CUES)[number];
const controlCues = new Set<string>(FISH_S2_CONTROL_CUES);
const closingQuotes: Record<string, string> = { "“": "”", '"': '"', "‘": "’", "「": "」", "『": "』", "«": "»" };
type Part = { text: string } | { clip: Buffer };
type FixedVocalizationEvent = { index: number; speaker: number } | { index: number; length: number; cue: FixedVocalizationCue; count: number };
export const fixedVoiceDirectory = (root: string, referenceId: string) =>
  join(root, "fish-vocalizations", fingerprint(referenceId));

function fixedVocalizationEvents(text: string) {
  const events = [...text.matchAll(/<\|speaker:([01])\|>|\[(laughing|chuckle)\]/gi)].map((match): FixedVocalizationEvent => match[1]
    ? { index: match.index, speaker: Number(match[1]) }
    : { index: match.index, length: match[0].length, cue: match[2]!.toLowerCase() === "laughing" ? "laughing" : "chuckle", count: 1 });
  const addScream = (index: number, length: number) => {
    const before = text.slice(0, index).replace(/(?:\[(?:soft|calm)\]|<\|speaker:[01]\|>)[ \t]*/giu, "");
    const after = text.slice(index + length).replace(/<\|speaker:[01]\|>/giu, "");
    const opener = /([“"‘「『«])[ \t]*$/u.exec(before)?.[1];
    if (opener ? !after.trimStart().startsWith(closingQuotes[opener]!) :
      !/(?:^|\n)[ \t]*$/u.test(before) || !/^[ \t]*(?:\r?\n|$)/u.test(after)) return;
    if (/\b(?:word|text|transcript|term|wrote|typed|spelled|literal(?:ly)?)\b[^.!?\n]{0,45}$/iu.test(before.slice(-80))) return;
    events.push({ index, length, cue: "scream", count: 1 });
  };
  for (const match of text.matchAll(/\[shouting\][ \t]+ah!+/giu)) addScream(match.index, match[0].length);
  if (!/\btsk\b|a{3,}|ah{3,}/iu.test(text)) return events.sort((left, right) => left.index - right.index);
  for (const item of scanVocalizations(text)) {
    if (item.vocalization === "scream") {
      addScream(item.start, item.end - item.start);
      continue;
    }
    if (item.vocalization !== "scoff" || !/^tsk\b/iu.test(item.sourceText)) continue;
    const before = text.slice(Math.max(0, item.start - 80), item.start);
    const after = text.slice(item.end);
    // A reaction begins a line, utterance or quoted turn. Leave prose mentions to Fish.
    if (!(item.start === 0 || /[.!?…\n“"‘「『«]\s*$/u.test(before) || /(?:\[[^\]\r\n]+\]|<\|speaker:[01]\|>)[ \t]*$/u.test(before))) continue;
    if (!/[,.!?…]$/u.test(item.sourceText) && !/^[ \t]*(?:[”"’」』»]|\r?\n|$)/u.test(after)) continue;
    if (/\b(?:word|text|transcript|term|wrote|typed|spelled|literal(?:ly)?)\b[^.!?\n]{0,45}$/iu.test(before)) continue;
    events.push({ index: item.start, length: item.end - item.start, cue: "tsk", count: (item.sourceText.match(/\btsk\b/gi) ?? []).length });
  }
  return events.sort((left, right) => left.index - right.index);
}

export async function planFixedVocalizations(
  root: string, text: string, voices: readonly (string | undefined)[],
): Promise<Part[] | undefined> {
  const parts: Part[] = [];
  const clips = new Map<string, Buffer | undefined>();
  let speaker = 0;
  let start = 0;
  let resumeSpeaker: string | undefined;
  let resumeDialogue = "";
  for (const event of fixedVocalizationEvents(text)) {
    if ("speaker" in event) {
      speaker = event.speaker;
      continue;
    }
    const voice = voices[speaker];
    if (!voice) continue;
    const path = join(fixedVoiceDirectory(root, voice), `${event.cue}.mp3`);
    if (!clips.has(path)) {
      const clip = await readFile(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      });
      clips.set(path, clip?.length ? clip : undefined);
    }
    const clip = clips.get(path);
    if (!clip) continue;
    let before = text.slice(start, event.index);
    start = event.index + event.length;
    const opening = /(?:(\[(?:soft|calm)\])[ \t]*)?([“"‘「『«])[ \t]*$/iu.exec(before);
    const after = text.slice(start);
    const closing = closingQuotes[opening?.[2] ?? ""];
    const dialogue = closing ? after.split(/\r?\n/u, 1)[0]! : "";
    const closes = closing ? dialogue.indexOf(closing) : -1;
    const quotedWords = closes >= 0 && /[\p{L}\p{N}]/u.test(dialogue.slice(0, closes));
    if (opening && closes >= 0) before = before.slice(0, opening.index);
    // Keep the opening quote with its dialogue and consume punctuation-only quotes.
    addSpeech(resumeDialogue + before.trimStart(), resumeSpeaker);
    for (let repeat = 0; repeat < event.count; repeat++) parts.push({ clip });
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
