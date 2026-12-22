import { z } from "zod";
import type { ImageProvider, ImageReferenceImage } from "./provider.js";
import { MAX_REFERENCE_IMAGE_BYTES, MAX_REFERENCE_IMAGES, MAX_REFERENCE_TOTAL_BYTES, providerSupportsReferenceImages } from "./providers.js";
import type { Story } from "../domain/story.js";
import { readVisualCheckImage } from "./visual-check.js";
import { fingerprint } from "../utils/hash.js";
export const artworkRepairSchema = z.object({ sourceVersionId: z.string().trim().min(1).max(200), instruction: z.string().trim().min(1).max(2000), allowPromptOnly: z.boolean().optional(), recompose: z.boolean().optional() }).strict();
export type ArtworkRepair = z.infer<typeof artworkRepairSchema>;
const repairContinuityDirection = "Retain the required cast, crowd, signature features, prop visibility, and effect state from the current scene brief. When correcting crowd repetition, vary the indicated extras while preserving the focal cast, crowd presence, and any required uniform elements.";
export async function prepareArtworkRepair(story: Story, provider: ImageProvider, path: string, repair: ArtworkRepair, references: ImageReferenceImage[], composePrompt: (images: ImageReferenceImage[]) => string) {
  const supportsSource = provider.capabilities?.supportsReferenceImages !== false && provider.capabilities?.maxReferenceImages !== 0
    && providerSupportsReferenceImages(provider.name, story.artwork.model);
  if (!supportsSource && !repair.allowPromptOnly && !repair.recompose) throw new Error("This image model cannot consume a source image for targeted repair. Select an image-capable artwork model.");
  const source = await readVisualCheckImage(path);
  if (repair.recompose || (repair.allowPromptOnly && (!supportsSource || source.image.data.length > MAX_REFERENCE_IMAGE_BYTES))) {
    const retainedReferences = supportsSource ? references.slice(0, provider.capabilities?.maxReferenceImages ?? MAX_REFERENCE_IMAGES) : [];
    const approach = repair.recompose
      ? "Build a fresh composition for the same narrated instant. Rebuild the affected staging or visual effect from the scene brief. Preserve the required cast, setting and continuity. Use references for their assigned design details."
      : "Produce the same narrated frame.";
    const prompt = `${composePrompt(retainedReferences)}\n\nREVIEW CORRECTIONS: ${approach} Correct these issues where they agree with the scene brief:\n${repair.instruction}\n${repairContinuityDirection}`;
    return { references: retainedReferences, fingerprint: fingerprint({ source: source.fingerprint, prompt }), prompt };
  }
  if (source.image.data.length > MAX_REFERENCE_IMAGE_BYTES) throw new Error("Repair source exceeds the provider reference image limit. Use a smaller source original.");
  const selected: ImageReferenceImage[] = [{ ...source.image, sourceKind: "continuity", role: "repair-source" }];
  let bytes = source.image.data.length;
  for (const ref of references) if (selected.length < Math.min(MAX_REFERENCE_IMAGES, provider.capabilities?.maxReferenceImages ?? MAX_REFERENCE_IMAGES) && bytes + ref.data.length <= MAX_REFERENCE_TOTAL_BYTES) { selected.push(ref); bytes += ref.data.length; }
  const prompt = `${composePrompt(selected)}\n\nTARGETED REPAIR: Edit reference image 1. The current scene brief governs the result. Apply these corrections where they agree with the brief:\n${repair.instruction}\nPreserve source-frame details that already satisfy the brief and are unaffected by the corrections. ${repairContinuityDirection} Follow the reference assignments for all other images. Output a single repaired still.`;
  return { references: selected, fingerprint: fingerprint({ source: source.fingerprint, prompt }), prompt };
}
