import { z } from "zod";
import type { ImageProvider, ImageReferenceImage } from "./provider.js";
import { MAX_REFERENCE_IMAGE_BYTES, MAX_REFERENCE_IMAGES, MAX_REFERENCE_TOTAL_BYTES, providerSupportsReferenceImages } from "./providers.js";
import type { Story } from "../domain/story.js";
import { readVisualCheckImage, visualCheckFindings, type VisualCheck } from "./visual-check.js";
import { fingerprint } from "../utils/hash.js";
export const artworkRepairSchema = z.object({
  sourceVersionId: z.string().trim().min(1).max(200), instruction: z.string().trim().min(1).max(2000),
  preserve: z.array(z.string().min(1).max(300)).max(6).optional(),
  allowPromptOnly: z.boolean().optional(), recompose: z.boolean().optional(),
  automatic: z.boolean().optional(),
}).strict();
export type ArtworkRepair = z.infer<typeof artworkRepairSchema>;

export function artworkRepairDirection(
  check: VisualCheck, mismatches: ReturnType<typeof visualCheckFindings>, history: VisualCheck[],
) {
  const prior = history.at(-1);
  const recompose = mismatches.some(finding => {
    if (!prior || !["composition", "crowdDiversity", "setting", "spatialContinuity", "equipment"].includes(finding.category)) return false;
    const earlier = prior[finding.category];
    if (earlier.status !== "mismatch") return false;
    if (finding.defectKey && earlier.defectKey && finding.defectKey === earlier.defectKey) return true;
    if (finding.category === "equipment") return false;
    return finding.requirement && earlier.requirement
      ? finding.requirement.trim().toLowerCase() === earlier.requirement.trim().toLowerCase()
      : finding.observation.trim().toLowerCase() === earlier.observation.trim().toLowerCase();
  });
  const verified = visualCheckFindings(check).filter(finding => finding.status === "match");
  const corrected = verified.filter(finding => history.some(earlier => earlier[finding.category].status === "mismatch"));
  const visibleContinuity = verified.filter(finding => finding.requirement &&
    ["injuries", "equipment", "wardrobe", "signatureFeatures", "setting"].includes(finding.category));
  const preserve = [...new Set([...corrected, ...visibleContinuity]
    .map(({ requirement, observation }) => (requirement ?? observation).slice(0, 300)))].slice(0, 6);
  // Share the available space so one long observation cannot drop subsequent fixes.
  const perFinding = Math.floor(2000 / mismatches.length) - 1;
  const instruction = mismatches.map(finding => `${finding.category}: ${finding.requirement ? `Deliver ${finding.requirement}. ` : ""}${finding.observation}`.slice(0, perFinding)).join("\n");
  return { instruction, preserve, recompose };
}
const repairContinuityDirection = "Retain the required cast, injuries, signature features, crowd, prop visibility, and effect state from the current shot. Keep empty hands and bare wrists bare wherever specified. Preserve established wardrobe and expressions unless a listed correction affects them. For a crowd correction, redesign the readable repeated extras while preserving the focal cast, crowd presence, and any required uniform elements. A crop or staging correction must change the camera or subject placement enough to make the requested action, objects and body parts visible. Apply the current requested style throughout a repair, including when the source frame or a reference uses a different medium.";
export async function prepareArtworkRepair(story: Story, provider: ImageProvider, path: string, repair: ArtworkRepair, references: ImageReferenceImage[], composePrompt: (images: ImageReferenceImage[]) => string) {
  const supportsSource = provider.capabilities?.supportsReferenceImages !== false && provider.capabilities?.maxReferenceImages !== 0
    && providerSupportsReferenceImages(provider.name, story.artwork.model);
  if (!supportsSource && !repair.allowPromptOnly && !repair.recompose) throw new Error("This image model cannot consume a source image for targeted repair. Select an image-capable artwork model.");
  const source = await readVisualCheckImage(path);
  const preserve = repair.preserve?.length
    ? `\nVERIFIED DETAILS TO PRESERVE WHERE THE CURRENT SHOT REQUIRES THEM:\n${repair.preserve.join("\n")}`
    : "";
  if (repair.recompose || (repair.allowPromptOnly && (!supportsSource || source.image.data.length > MAX_REFERENCE_IMAGE_BYTES))) {
    const retainedReferences = supportsSource ? references.slice(0, provider.capabilities?.maxReferenceImages ?? MAX_REFERENCE_IMAGES) : [];
    const approach = repair.recompose
      ? "Build a fresh composition for the same narrated instant. Rebuild the affected staging or visual effect from the scene brief. Preserve the required cast, setting and continuity. Use references for their assigned design details."
      : "Produce the same narrated frame.";
    const prompt = `${composePrompt(retainedReferences)}\n\nREVIEW CORRECTIONS: ${approach} Correct these issues where they agree with the scene brief:\n${repair.instruction}${preserve}\n${repairContinuityDirection}`;
    return { references: retainedReferences, fingerprint: fingerprint({ source: source.fingerprint, prompt }), prompt };
  }
  if (source.image.data.length > MAX_REFERENCE_IMAGE_BYTES) throw new Error("Repair source exceeds the provider reference image limit. Use a smaller source original.");
  const selected: ImageReferenceImage[] = [{ ...source.image, sourceKind: "continuity", role: "repair-source" }];
  let bytes = source.image.data.length;
  for (const ref of references) if (selected.length < Math.min(MAX_REFERENCE_IMAGES, provider.capabilities?.maxReferenceImages ?? MAX_REFERENCE_IMAGES) && bytes + ref.data.length <= MAX_REFERENCE_TOTAL_BYTES) { selected.push(ref); bytes += ref.data.length; }
  const prompt = `${composePrompt(selected)}\n\nTARGETED REPAIR: Edit reference image 1. The current scene brief governs the result. Apply these corrections where they agree with the brief:\n${repair.instruction}${preserve}\nPreserve source-frame details that already satisfy the brief and are unaffected by the corrections. ${repairContinuityDirection} Follow the reference assignments for all other images. Output a single repaired still.`;
  return { references: selected, fingerprint: fingerprint({ source: source.fingerprint, prompt }), prompt };
}
