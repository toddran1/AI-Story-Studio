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

export function requiresStyleRecomposition(finding: ReturnType<typeof visualCheckFindings>[number]) {
  return finding.category === "composition" && finding.status === "mismatch" &&
    finding.impact === "blocking" && finding.defectKey === "art-direction-medium";
}

export function artworkRepairDirection(
  check: VisualCheck, mismatches: ReturnType<typeof visualCheckFindings>, history: VisualCheck[],
) {
  const prior = history.at(-1);
  const recompose = mismatches.some(finding => {
    if (requiresStyleRecomposition(finding)) return true;
    if (!prior || !["composition", "crowdDiversity", "setting", "spatialContinuity", "equipment"].includes(finding.category)) return false;
    const earlier = prior[finding.category];
    if (earlier.status !== "mismatch" || earlier.impact === "advisory") return false;
    if (finding.defectKey && earlier.defectKey && finding.defectKey === earlier.defectKey) return true;
    if (finding.category === "equipment") return false;
    return finding.requirement && earlier.requirement
      ? finding.requirement.trim().toLowerCase() === earlier.requirement.trim().toLowerCase()
      : finding.observation.trim().toLowerCase() === earlier.observation.trim().toLowerCase();
  });
  const verified = visualCheckFindings(check).filter(finding => finding.status === "match");
  const corrected = verified.filter(finding => history.some(earlier => earlier[finding.category].status === "mismatch"));
  const visibleContinuity = verified.filter(finding => finding.requirement &&
    ["spatialContinuity", "injuries", "equipment", "wardrobe", "signatureFeatures", "setting"].includes(finding.category));
  const verifiedStaging = verified.filter(finding => finding.requirement &&
    ["identity", "composition", "spatialContinuity"].includes(finding.category));
  const preserve = [...new Set([...corrected, ...verifiedStaging, ...visibleContinuity]
    .map(({ requirement, observation }) => (requirement ?? observation).slice(0, 300)))].slice(0, 6);
  // Share the available space so one long observation cannot drop subsequent fixes.
  const perFinding = Math.floor(2000 / mismatches.length) - 1;
  const instruction = mismatches.map(finding => `${finding.category}: ${finding.requirement ? `Deliver ${finding.requirement}. ` : ""}${finding.observation}`.slice(0, perFinding)).join("\n");
  return { instruction, preserve, recompose };
}
const repairContinuityDirection = "Restore and preserve the pose and gaze supported at the selected narration anchor, including any attention change at that instant. Remove partial appearances of explicitly excluded participants. Ordinary crowd figures may extend beyond the crop. Preserve the subject’s route toward the specified destination, including which side of an obstacle or pursuer they pass. A head turn can look away while their hips and stride still lead toward the destination. Restore injuries only when the current shot establishes them as visible. Preserve the primary contact and its actor, recipient, and point of contact. Correct fused, duplicated, or ambiguous limbs and props by separating the overlapping grips and silhouettes or adjusting depth where the shot permits. Keep each visible limb connected to its owner and each held prop continuous from grip to tip. Preserve independently readable contacts that the beat requires. Preserve the shot’s physical layout and each subject’s position relative to fixed landmarks through targeted edits and fresh renders. A new viewpoint may change screen positions while keeping the same door, furniture, and paths. Maintain the described gap between subjects or groups. Preserve readable intervening ground and relative scale in wide shots, or the established off-frame eyeline in a tight crop. Restore the supported separation if the source crowds the subjects together. Let the current beat control any movement or change of setting. Carry the shot’s explicit pose, action owner, and gaze target through both targeted edits and fresh compositions. When removing an incorrect limb or action, restore the specified stance and re-establish the head turn in the same frame. Change only the staging needed to fix the defect. Rebuild the specified eyeline even in a fresh composition: keep the gazing subject, the gaze target and their relative positions together. For an off-frame target, preserve the gaze toward the indicated edge or landmark and keep that target entirely outside the crop, including shoulders and reflections. Keep each action with its assigned actor. Show an unseen cause only through its visible effect or the correct witness's reaction. Use one coherent camera viewpoint. Preserve one physical depiction per named subject and keep required landmark geometry visible in the crop. If repairing a hidden face, change the viewpoint or supported head turn without adding another depiction. If repairing a missing landmark, show the physical feature and its spatial relation to the cast. Preserve each subject’s gaze target, relative depth, shared path and side of the landmark wherever they already match the shot. When correcting one relationship, keep the others and do not inherit contradictory staging from the source frame. Retain the required cast, injuries, signature features, crowd, prop visibility, and effect state from the current shot. Keep empty hands and bare wrists bare wherever specified. Preserve established wardrobe and expressions unless a listed correction affects them. For a crowd correction, redesign the readable repeated extras while preserving the focal cast, crowd presence, and any required uniform elements. A crop or staging correction must change the camera or subject placement enough to make the requested action, objects and body parts visible. Apply the current requested style throughout a repair, including when the source frame or a reference uses a different medium.";
export async function prepareArtworkRepair(story: Story, provider: ImageProvider, path: string, repair: ArtworkRepair, references: ImageReferenceImage[], composePrompt: (images: ImageReferenceImage[]) => string, hasOffscreenCast = false) {
  if (hasOffscreenCast) repair = { ...repair, recompose: true };
  const supportsSource = provider.capabilities?.supportsReferenceImages !== false && provider.capabilities?.maxReferenceImages !== 0
    && providerSupportsReferenceImages(provider.name, story.artwork.model);
  if (!supportsSource && !repair.allowPromptOnly && !repair.recompose) throw new Error("This image model cannot consume a source image for targeted repair. Select an image-capable artwork model.");
  const source = await readVisualCheckImage(path);
  const preserve = repair.preserve?.length
    ? `\nVERIFIED DETAILS TO PRESERVE WHERE THE CURRENT SHOT REQUIRES THEM:\n${repair.preserve.join("\n")}`
    : "";
  if (repair.recompose || (repair.allowPromptOnly && (!supportsSource || source.image.data.length > MAX_REFERENCE_IMAGE_BYTES))) {
    const usableReferences = repair.recompose
      ? references.filter(ref => ref.sourceKind !== "continuity") : references;
    const retainedReferences = supportsSource ? usableReferences.slice(0, provider.capabilities?.maxReferenceImages ?? MAX_REFERENCE_IMAGES) : [];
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
