import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { FfmpegTools } from "../../src/audio/ffmpeg.js";
import { loadEnvironment, resolveStudioRoot } from "../../src/config/env.js";
import { loadStory } from "../../src/config/load-config.js";
import { atomicWrite } from "../../src/storage/atomic-write.js";
import { storyPaths } from "../../src/storage/paths.js";
import { FishAudioProvider } from "../../src/tts/fish/fish-audio.provider.js";
import { FIXED_VOCALIZATION_CUES, fixedVoiceDirectory } from "../../src/tts/fish/fixed-vocalizations.js";

const { values } = parseArgs({ options: {
  story: { type: "string" }, cue: { type: "string" }, voice: { type: "string", default: "narrator" },
  preview: { type: "string" }, approve: { type: "string" },
} });
const slug = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).parse(values.story);
const cue = z.enum(FIXED_VOCALIZATION_CUES).parse(values.cue);
const voice = z.enum(["narrator", "dialogue"]).parse(values.voice);
if (Boolean(values.preview) === Boolean(values.approve)) throw new Error("Pass either --preview OUTPUT.mp3 or --approve APPROVED.mp3.");

const env = loadEnvironment();
const root = resolveStudioRoot(env);
const { pipeline: { tts } } = await loadStory(storyPaths(root, slug, 1).storyConfig);
// The preview provider deliberately has no approved clip directory.
const provider = new FishAudioProvider(env.FISH_AUDIO_API_KEY, fetch, env.PROVIDER_TIMEOUT_MS, voice === "narrator" ? env.FISH_AUDIO_REFERENCE_ID : undefined);
const referenceId = provider.resolveReferenceId(voice === "dialogue" ? tts.secondaryReferenceId : tts.referenceId);
if (!referenceId) throw new Error(`The selected story has no configured Fish ${voice} voice.`);

if (values.preview) {
  const text = cue === "tsk" ? "[clicks tongue once in disapproval]" : cue === "scream" ? "[shouting] Ah!" : `[${cue}]`;
  const result = await provider.synthesize({
    ...tts, referenceId, text, exactChunk: true, voiceMode: "narrator-only",
    singleAttempt: true,
  });
  await atomicWrite(values.preview, result.audio);
  console.log(`Saved candidate for review at ${values.preview}`);
} else if (values.approve) {
  const audio = await readFile(values.approve);
  const info = await new FfmpegTools().probe(values.approve);
  if (info.codec !== "mp3" || info.durationSeconds > 10) throw new Error("Use an isolated MP3 vocalization clip of at most 10 seconds.");
  const destination = join(fixedVoiceDirectory(root, referenceId), `${cue}.mp3`);
  await mkdir(dirname(destination), { recursive: true });
  await atomicWrite(destination, audio);
  console.log(`Approved [${cue}] for the selected ${voice} voice.`);
}
