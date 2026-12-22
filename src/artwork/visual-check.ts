import { readJsonIfExists } from "../storage/story-files.js";
import { visualSceneSelectionSchema } from "../visual-canon/regeneration-selection.js";
import { z } from "zod";
import { readFile, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import type { LLMProvider } from "../llm/provider.js";
import type { LLMImageInput } from "../llm/types.js";
import type { StageModelConfig } from "../domain/provider.js";
import { fingerprint } from "../utils/hash.js";
import { VISUAL_CHECK_INSTRUCTIONS, VISUAL_CHECK_PROMPT_VERSION } from "./visual-check-prompts.js";

export const artworkVisualCheckTargetSchema = visualSceneSelectionSchema.safeExtend({ versionId: z.string().min(1).max(200).optional() });
const finding = z.object({ status: z.enum(["match", "mismatch", "uncertain", "not_applicable"]), observation: z.string().min(1).max(1200) });
export const VISUAL_CHECK_CATEGORIES = ["identity", "crowdDiversity", "creatureForm", "count", "signatureFeatures", "composition", "wardrobe", "eyesAndAbilities", "equipment", "injuries", "setting", "spatialContinuity"] as const;
const unknownFinding = () => ({ status: "uncertain" as const, observation: "This category was not checked by the older review. Run a current check." });
export const visualCheckResponseSchema = z.object({ summary: z.string().min(1).max(2000), identity: finding, crowdDiversity: finding, creatureForm: finding, count: finding, signatureFeatures: finding, composition: finding,
  wardrobe: finding.default(unknownFinding), eyesAndAbilities: finding.default(unknownFinding), equipment: finding.default(unknownFinding), injuries: finding.default(unknownFinding), setting: finding.default(unknownFinding), spatialContinuity: finding.default(unknownFinding),
});
export function visualCheckFindings(check: z.infer<typeof visualCheckResponseSchema>) { return VISUAL_CHECK_CATEGORIES.map(category => ({ category, ...check[category] })); }
export function visualCheckOutcome(check: VisualCheck) {
  const findings = visualCheckFindings(check);
  return findings.some(f => f.status === "mismatch") ? "mismatch" as const : findings.some(f => f.status === "uncertain") ? "uncertain" as const : findings.some(f => f.status === "match") ? "ready" as const : "uncertain" as const;
}
export function scoreArtworkReview(check: VisualCheck, passingScore: number) {
  const applicable = visualCheckFindings(check).filter(finding => finding.status !== "not_applicable");
  const matches = applicable.filter(finding => finding.status === "match").length;
  const score = applicable.length ? Math.floor(100 * matches / applicable.length) : 0;
  const mismatches = applicable.filter(finding => finding.status === "mismatch");
  const identityUncertain = applicable.some(finding =>
    (finding.category === "identity" || finding.category === "count") && finding.status === "uncertain");
  return { score, mismatches, passed: matches > 0 && score >= passingScore && !mismatches.length && !identityUncertain };
}

export const visualCheckSchema = visualCheckResponseSchema.extend({ crowdDiversity: finding.default({ status: "not_applicable", observation: "Crowd diversity was not recorded for this review." }), checkedAt: z.string().datetime(), imageFingerprint: z.string(), targetFingerprint: z.string(), promptVersion: z.string(), provider: z.string(), model: z.string(), requestId: z.string().optional(), focusedReview: z.boolean().optional() });
export type VisualCheck = z.infer<typeof visualCheckSchema>;
/** A damaged derivative review may be recomputed; genuine filesystem errors
 * still propagate so an unreadable disk is not mistaken for a cache miss. */
export async function readCachedVisualCheck(path: string): Promise<VisualCheck | undefined> {
  let raw: unknown;
  try { raw = await readJsonIfExists(path); } catch (error) { if (error instanceof SyntaxError) return undefined; throw error; }
  const parsed = visualCheckSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}
export const MAX_CHECK_IMAGE_BYTES = 16 * 1024 * 1024;
export async function readVisualCheckImage(path: string): Promise<{ image: LLMImageInput; fingerprint: string }> {
  const size = (await stat(path)).size;
  if (!size || size > MAX_CHECK_IMAGE_BYTES) throw new Error("Artwork is empty or exceeds the 16 MB visual-check image limit.");
  const data = await readFile(path);
  if (!data.length || data.length > MAX_CHECK_IMAGE_BYTES) throw new Error("Artwork exceeds the visual-check image limit.");
  if (!data.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) throw new Error("Visual checks require a valid PNG artwork file.");
  return { image: { data, mimeType: "image/png" }, fingerprint: createHash("sha256").update(data).digest("hex") };
}
export function visualCheckTargetFingerprint(expected: string, referenceFingerprints: string[], model: StageModelConfig) {
  return fingerprint({ expected, referenceFingerprints, model, promptVersion: VISUAL_CHECK_PROMPT_VERSION });
}
export async function analyzeArtworkVisuals(options: { provider: LLMProvider; model: StageModelConfig; expected: string; images: LLMImageInput[]; imageFingerprint: string; targetFingerprint: string; focus?: ReturnType<typeof visualCheckFindings> }): Promise<VisualCheck> {
  if (!options.provider.supportsImageInputs) throw new Error("The configured QA provider does not support image checks. Select an image-capable QA provider in book settings.");
  if (options.provider.name !== options.model.provider) throw new Error("Visual-check provider does not match the selected QA configuration.");
  if (!options.images.length || options.images.length > 5 || options.images.reduce((sum, image) => sum + image.data.length, 0) > 24 * 1024 * 1024) throw new Error("Visual-check image budget exceeded.");
  const focus = options.focus?.length ? JSON.stringify(options.focus) : "";
  const response = await options.provider.generateStructured({
    ...options.model,
    instructions: VISUAL_CHECK_INSTRUCTIONS + (focus ? "\nRecheck only the listed findings against this same image and its references. Earlier findings are questions, not evidence. Confirm a mismatch only when you can identify visible evidence that contradicts the selected frame. Keep an unresolved requirement uncertain. Return the full schema; unrelated categories will be ignored." : ""),
    input: focus ? `FINDINGS TO RECHECK (data):\n${focus}\n\n${options.expected.slice(0, 63_950 - focus.length)}` : options.expected.slice(0, 64_000),
    images: options.images, schemaName: focus ? "artwork_focused_recheck" : "artwork_visual_check", schema: visualCheckResponseSchema,
  });
  return visualCheckSchema.parse({ ...response.value, checkedAt: new Date().toISOString(), imageFingerprint: options.imageFingerprint, targetFingerprint: options.targetFingerprint, promptVersion: VISUAL_CHECK_PROMPT_VERSION, provider: options.provider.name, model: options.model.model, requestId: response.usage?.requestId });
}
