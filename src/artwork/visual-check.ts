import type { UsageScope } from "../cost/types.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCommand } from "../audio/ffmpeg.js";
import { imageDimensions } from "./resolution.js";
import { readJsonIfExists } from "../storage/story-files.js";
import { atomicWriteJson } from "../storage/atomic-write.js";
import { withUsageScope } from "../cost/context.js";
import { visualSceneSelectionSchema } from "../visual-canon/regeneration-selection.js";
import { z } from "zod";
import { readFile, stat, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import type { LLMProvider } from "../llm/provider.js";
import type { LLMImageInput } from "../llm/types.js";
import type { StageModelConfig } from "../domain/provider.js";
import { fingerprint } from "../utils/hash.js";
import { VISUAL_CHECK_INSTRUCTIONS, VISUAL_CHECK_PROMPT_VERSION } from "./visual-check-prompts.js";

export const artworkVisualCheckTargetSchema = visualSceneSelectionSchema.safeExtend({ versionId: z.string().min(1).max(200).optional() });
const finding = z.object({
  status: z.enum(["match", "mismatch", "uncertain", "not_applicable"]),
  observation: z.string().min(1).max(1200),
  requirement: z.string().min(1).max(300).nullish(),
  defectKey: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(100).nullish(),
  impact: z.enum(["blocking", "advisory"]).nullish(),
});
const signatureRegion = z.object({
  x: z.number().min(0).max(1), y: z.number().min(0).max(1),
  width: z.number().positive().max(1), height: z.number().positive().max(1),
});
const signatureFinding = finding.extend({ region: signatureRegion.nullish() });

export const VISUAL_CHECK_CATEGORIES = ["identity", "crowdDiversity", "creatureForm", "count", "signatureFeatures", "composition", "wardrobe", "eyesAndAbilities", "equipment", "injuries", "setting", "spatialContinuity", "anatomy", "actionOwnership"] as const;
const unknownFinding = () => ({ status: "uncertain" as const, observation: "This category was not checked by the older review. Run a current check." });
const legacyUnchecked = () => ({ status: "not_applicable" as const, observation: "Not evaluated in this review." });
export const visualCheckResponseSchema = z.object({ summary: z.string().min(1).max(2000), identity: finding, crowdDiversity: finding, creatureForm: finding, count: finding, signatureFeatures: signatureFinding, composition: finding,
  wardrobe: finding.default(unknownFinding), eyesAndAbilities: finding.default(unknownFinding), equipment: finding.default(unknownFinding), injuries: finding.default(unknownFinding), setting: finding.default(unknownFinding), spatialContinuity: finding.default(unknownFinding),
  anatomy: finding.default(legacyUnchecked), actionOwnership: finding.default(legacyUnchecked),
});
export function visualCheckFindings(check: z.infer<typeof visualCheckResponseSchema>) { return VISUAL_CHECK_CATEGORIES.map(category => ({ category, ...check[category] })); }
function isAdvisoryFinding(finding: ReturnType<typeof visualCheckFindings>[number]) {
  return finding.impact === "advisory";
}
export function visualCheckOutcome(check: VisualCheck) {
  const findings = visualCheckFindings(check).filter(finding => !isAdvisoryFinding(finding));
  return findings.some(f => f.status === "mismatch") ? "mismatch" as const : findings.some(f => f.status === "uncertain") ? "uncertain" as const : findings.some(f => f.status === "match") ? "ready" as const : "uncertain" as const;
}
export function scoreArtworkReview(check: VisualCheck, passingScore: number) {
  const defects = new Set<string>();
  const applicable = visualCheckFindings(check).filter(finding => {
    if (finding.status === "not_applicable" || (finding.status !== "match" && isAdvisoryFinding(finding))) return false;
    if (finding.status !== "mismatch" || !finding.defectKey) return true;
    if (defects.has(finding.defectKey)) return false;
    defects.add(finding.defectKey);
    return true;
  });
  const matches = applicable.filter(finding => finding.status === "match").length;
  const score = applicable.length ? Math.floor(100 * matches / applicable.length) : 0;
  const mismatches = applicable.filter(finding => finding.status === "mismatch");
  const identityUncertain = applicable.some(finding =>
    (finding.category === "identity" || finding.category === "count") && finding.status === "uncertain");
  return { score, mismatches, passed: matches > 0 && score >= passingScore && !mismatches.length && !identityUncertain };
}

const verdictSchema = visualCheckResponseSchema.extend({
  checkedAt: z.string().datetime(), requestId: z.string().optional(),
});
export const visualCheckSchema = verdictSchema.extend({
  crowdDiversity: finding.default({ status: "not_applicable", observation: "Crowd diversity was not recorded for this review." }),
  imageFingerprint: z.string(), targetFingerprint: z.string(), promptVersion: z.string(), provider: z.string(), model: z.string(),
  focusedReview: z.boolean().optional(),
  recheck: z.object({
    initial: verdictSchema,
    focused: verdictSchema,
    categories: z.array(z.enum(VISUAL_CHECK_CATEGORIES)),
    usedSignatureCrop: z.boolean(),
  }).optional(),
});
export type VisualCheck = z.infer<typeof visualCheckSchema>;
export const AUTOMATIC_ARTWORK_SCORE = 70;
export const AUTOMATIC_ARTWORK_REPAIRS = 2;

export function focusedArtworkFindings(check: VisualCheck) {
  return visualCheckFindings(check).filter(finding => !isAdvisoryFinding(finding) &&
    (finding.status === "uncertain" || (finding.category === "signatureFeatures" && finding.status === "mismatch")));
}

export function mergeArtworkRecheck(check: VisualCheck, focused: VisualCheck, categories: Array<typeof VISUAL_CHECK_CATEGORIES[number]>, usedSignatureCrop: boolean): VisualCheck {
  const merged = { ...check, ...Object.fromEntries(categories.map(category => {
    const next = focused[category];
    if (category === "count" && next.status === "uncertain") {
      return [category, { ...next, impact: "advisory" }];
    }
    // A focused recheck cannot turn limited evidence into a paid repair
    // without identifying the material requirement and concrete contradiction.
    const requiredEvidence = category !== "identity" && category !== "creatureForm";
    if (requiredEvidence && check[category].status === "uncertain" && next.status === "mismatch" &&
        next.impact !== "advisory" && (next.impact !== "blocking" || !next.requirement || !next.defectKey)) {
      return [category, { ...next, status: "uncertain", impact: "advisory" }];
    }
    return [category, next];
  })) };
  if (categories.includes("signatureFeatures") && !usedSignatureCrop && merged.signatureFeatures.status === "mismatch") {
    merged.signatureFeatures = {
      status: "uncertain",
      observation: "The signature feature could not be verified with a usable crop. " + focused.signatureFeatures.observation.slice(0, 1050),
    };
  }
  const outstanding = visualCheckFindings(merged).filter(finding => !isAdvisoryFinding(finding) &&
    (finding.status === "mismatch" || finding.status === "uncertain"));
  return {
    ...merged, focusedReview: true, summary: outstanding.length
      ? outstanding.map(finding => `${finding.category}: ${finding.observation}`).join("\n").slice(0, 2000)
      : "The focused review found no remaining blocker. Advisory observations are listed with the findings.",
    recheck: { initial: verdictSchema.parse(check), focused: verdictSchema.parse(focused), categories, usedSignatureCrop },
  };
}

export type ArtworkReviewInput = {
  imagePath: string; checkPath: string; imageFingerprint: string; targetFingerprint: string;
  expected: string; images: LLMImageInput[]; versionMatchesFile?: boolean;
};

export function assertArtworkReviewSource(context: ArtworkReviewInput) {
  if (context.versionMatchesFile === false) {
    throw new Error("The artwork file no longer matches the saved version. Restore or regenerate it before running visual QA.");
  }
}

export async function reviewArtworkEvidence(
  context: ArtworkReviewInput, provider: () => LLMProvider, model: StageModelConfig,
  scope: Omit<UsageScope, "stage">,
  beforeRequest: () => Promise<boolean>,
  onRecheck?: () => void,
): Promise<VisualCheck | undefined> {
  assertArtworkReviewSource(context);
  const cached = await readCachedVisualCheck(context.checkPath);
  const request = {
    model, expected: context.expected, images: context.images,
    imageFingerprint: context.imageFingerprint, targetFingerprint: context.targetFingerprint,
  };
  const analyze = (extra?: Pick<Parameters<typeof analyzeArtworkVisuals>[0], "focus" | "signatureCrop">) =>
    withUsageScope({ ...scope, stage: "visual-check" }, () => analyzeArtworkVisuals({ ...request, provider: provider(), ...extra }));
  let check = cached?.imageFingerprint === context.imageFingerprint && cached.targetFingerprint === context.targetFingerprint ? cached : undefined;
  if (!check) {
    if (!await beforeRequest()) return;
    check = await analyze();
    await atomicWriteJson(context.checkPath, check);
  }
  const focus = focusedArtworkFindings(check);
  if (check.focusedReview || !focus.length) return check;
  onRecheck?.();
  const crop = focus.some(finding => finding.category === "signatureFeatures")
    ? await cropArtworkSignature(context.images[0]!, check.signatureFeatures.region)
    : undefined;
  const signatureCrop = crop && context.images.reduce((bytes, image) => bytes + image.data.length, crop.data.length) <= 24 * 1024 * 1024
    ? crop : undefined;
  if (!await beforeRequest()) return;
  const focused = await analyze({ focus, signatureCrop });
  const updated = mergeArtworkRecheck(check, focused, focus.map(finding => finding.category), Boolean(signatureCrop));
  await atomicWriteJson(context.checkPath, updated);
  return updated;
}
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
/** Crop the disputed region from the same artwork bytes used for the full review. */
export async function cropArtworkSignature(image: LLMImageInput, region: VisualCheck["signatureFeatures"]["region"]): Promise<LLMImageInput | undefined> {
  const dimensions = imageDimensions(image.data);
  if (!dimensions || !region || region.x + region.width > 1.001 || region.y + region.height > 1.001) return;
  const { width, height } = dimensions;
  const left = Math.max(0, Math.floor((region.x - region.width * .2) * width));
  const top = Math.max(0, Math.floor((region.y - region.height * .2) * height));
  const right = Math.min(width, Math.ceil((region.x + region.width * 1.2) * width));
  const bottom = Math.min(height, Math.ceil((region.y + region.height * 1.2) * height));
  if (right - left < 8 || bottom - top < 8) return;
  const directory = await mkdtemp(join(tmpdir(), "artwork-signature-"));
  try {
    const path = join(directory, "reviewed.png");
    const output = join(directory, "detail.png");
    await writeFile(path, image.data);
    await runCommand(process.env.FFMPEG_PATH || "ffmpeg", ["-v", "error", "-nostdin", "-i", path,
      "-vf", `crop=${right - left}:${bottom - top}:${left}:${top}:exact=1,scale=768:768:force_original_aspect_ratio=decrease:flags=lanczos`,
      "-frames:v", "1", output], 15_000);
    return (await readVisualCheckImage(output)).image;
  } catch {
    return undefined;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export function visualCheckTargetFingerprint(expected: string, referenceFingerprints: string[], model: StageModelConfig) {
  return fingerprint({ expected, referenceFingerprints, model, promptVersion: VISUAL_CHECK_PROMPT_VERSION });
}
export async function analyzeArtworkVisuals(options: { provider: LLMProvider; model: StageModelConfig; expected: string; images: LLMImageInput[]; imageFingerprint: string; targetFingerprint: string; focus?: ReturnType<typeof visualCheckFindings>; signatureCrop?: LLMImageInput }): Promise<VisualCheck> {
  if (!options.provider.supportsImageInputs) throw new Error("The configured QA provider does not support image checks. Select an image-capable QA provider in book settings.");
  if (options.provider.name !== options.model.provider) throw new Error("Visual-check provider does not match the selected QA configuration.");
  if (!options.images.length || options.images.length > 5 || options.images.reduce((sum, image) => sum + image.data.length, 0) > 24 * 1024 * 1024) throw new Error("Visual-check image budget exceeded.");
  const crop = options.signatureCrop;
  const images = crop ? [...options.images, crop] : options.images;
  if (images.length > 5 || images.reduce((sum, image) => sum + image.data.length, 0) > 24 * 1024 * 1024) throw new Error("Visual-check image budget exceeded.");
  const focus = options.focus?.length ? JSON.stringify(options.focus.map(({ category, status, observation }) => ({
    category, status, observation: observation.slice(0, 140),
  }))) : "";
  const response = await options.provider.generateStructured({
    ...options.model,
    instructions: VISUAL_CHECK_INSTRUCTIONS + (focus ? "\nRecheck only the listed findings against this same image and its references. Earlier findings are questions, not evidence. Confirm a mismatch only when you can identify visible evidence that contradicts the selected frame. Keep an unresolved requirement uncertain. Return the full schema; unrelated categories will be ignored." : "") +
      (crop ? `\nImage ${images.length} is a magnified crop of IMAGE 1 at the disputed signature feature. Use the full frame to identify the subject, then inspect the crop for visible evidence. This crop is neither a reference nor a different frame. If it misses the relevant subject or is inconclusive, leave the signature finding uncertain.` : ""),
    input: focus ? `FINDINGS TO RECHECK (data):\n${focus}\n\n${options.expected}` : options.expected,
    images, schemaName: focus ? "artwork_focused_recheck" : "artwork_visual_check", schema: visualCheckResponseSchema,
  });
  const verdict = visualCheckResponseSchema.parse(response.value);
  for (const category of VISUAL_CHECK_CATEGORIES) {
    const finding = verdict[category];
    if (finding.status === "mismatch" && finding.impact !== "advisory" &&
        (finding.impact !== "blocking" || !finding.requirement?.trim() || !finding.defectKey?.trim())) {
      // An unsubstantiated mismatch can be reconsidered by the existing recheck.
      verdict[category] = { ...finding, status: "uncertain", impact: null, defectKey: null };
    }
  }
  return visualCheckSchema.parse({ ...verdict, checkedAt: new Date().toISOString(), imageFingerprint: options.imageFingerprint, targetFingerprint: options.targetFingerprint, promptVersion: VISUAL_CHECK_PROMPT_VERSION, provider: options.provider.name, model: options.model.model, requestId: response.usage?.requestId });
}
