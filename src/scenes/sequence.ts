import { z } from "zod";
import type { Scene } from "./types.js";

export const sceneSequenceSchema = z.object({
  id: z.string().trim().min(1).max(100),
  beat: z.enum(["establishing", "interaction", "reaction", "detail", "action", "transition"]),
  axis: z.string().trim().max(500).optional(),
  geography: z.string().trim().min(1).max(500).optional(),
  positions: z.array(z.object({ name: z.string().trim().min(1).max(200), position: z.enum(["left", "center", "right", "background", "foreground"]), facing: z.enum(["left", "right", "camera", "away", "unspecified"]), movement: z.string().trim().max(200).optional(), landmarkPosition: z.string().trim().min(1).max(240).optional() })).max(20).default([]),
  rationale: z.string().trim().max(500).optional(),
});
export const sceneSequenceInputSchema = sceneSequenceSchema.extend({
  geography: z.string().trim().min(1).max(500).nullish(),
  axis: z.string().trim().max(500).nullish(), rationale: z.string().trim().max(500).nullish(),
  positions: z.array(sceneSequenceSchema.shape.positions.unwrap().element.extend({ movement: z.string().trim().max(200).nullish(), landmarkPosition: z.string().trim().min(1).max(240).nullish() })).max(20).nullish(),
});
export function normalizeSequence(raw: unknown) {
  if (!raw) return undefined;
  const clean = (value: unknown): unknown => Array.isArray(value) ? value.map(clean) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).filter(([,v]) => v != null).map(([k,v]) => [k,clean(v)])) : value;
  return sceneSequenceSchema.parse(clean(raw));
}

export function missingSeparationAnchors(scene: Pick<Scene, "characters" | "visualPrompt" | "sequence">): boolean {
  const describesSeparation = /\b(?:from (?:a|the) distance|at a distance|across (?:the |a )?(?:(?:cleared|open|scorched) )?(?:clearing|ground|room|hall|passage|dungeon floor)|(?:ground|space|distance) between (?:them|the (?:two|groups))|(?:far|opposite) (?:side|edge))\b/iu;
  if (new Set(scene.characters).size < 2 || !describesSeparation.test(scene.visualPrompt)) return false;
  const anchors = scene.sequence?.positions.filter(position => position.landmarkPosition).map(position => position.name);
  return new Set(anchors).size < 2;
}

/** Fill sequence metadata for legacy/planner-omitted beats, never infer a
 * character position or mutate an editorial choice. */
export function groupVisualSequences(scenes: Scene[]): Scene[] {
  let number = 0; let step = 0; let previousSequence: Scene["sequence"];
  let previousTime: string | undefined;
  const used = new Set(scenes.flatMap(scene => scene.sequence ? [scene.sequence.id] : []));
  return scenes.map((scene, index) => {
    const previous = scenes[index - 1];
    const explicitTime = scene.visualChanges?.environment?.set?.timeOfDay;
    const timeChanged = explicitTime && previousTime && explicitTime.trim().toLowerCase() !== previousTime.trim().toLowerCase();
    const newSequence = !previous || scene.location !== previous.location || (scene.visualChanges?.transition && scene.visualChanges.transition !== "continuous") || Boolean(timeChanged);
    if (newSequence || scene.visualChanges?.environment?.clear?.includes("timeOfDay")) previousTime = undefined;
    previousTime = explicitTime ?? previousTime;
    if (newSequence) { number++; step = 0; }
    const beats = ["establishing", "interaction", "reaction", "detail"] as const;
    let fallbackId = !newSequence && previousSequence ? previousSequence.id : `sequence-${number}`;
    while (newSequence && used.has(fallbackId)) fallbackId = `sequence-${++number}`;
    const planned = scene.sequence ?? { id: fallbackId, beat: beats[Math.min(step, 3)]!, positions: [], rationale: "Grouped by continuous location and narrative time; positions remain unspecified." };
    const geography = planned.geography ?? (!newSequence && previousSequence?.id === planned.id ? previousSequence?.geography : undefined);
    const sequence = geography ? { ...planned, geography } : planned;
    used.add(sequence.id); previousSequence = sequence;
    step++;
    return { ...scene, sequence };
  });
}
export function sequencePrompt(scene: Scene): string {
  if (!scene.sequence) return "";
  const sequence = scene.sequence;
  return [
    `VISUAL SEQUENCE ${sequence.id}: ${sequence.beat} frame.`,
    sequence.geography && `PHYSICAL LAYOUT: ${sequence.geography}. Landmarks outside the crop remain in their established places.`,
    sequence.axis && `Camera axis for this shot: ${sequence.axis}.`,
    ...sequence.positions.map(p => `${p.name}: ${p.position}, facing ${p.facing}${p.landmarkPosition ? `, physically ${p.landmarkPosition}` : ""}${p.movement ? `, movement ${p.movement}` : ""}`),
    "Keep physical geography and eyelines consistent. Screen positions can change with the camera angle. Render one still frame.",
  ].filter(Boolean).join("\n");
}
