import type { Scene } from "../scenes/types.js";
import { IdentityRevealError, recapRevealChapters, verifyRecapReveal, verifySceneReveal, type IdentityReveal } from "../story-bible/identity-reveals.js";
import { fileFingerprint } from "../utils/file-fingerprint.js";
import { fingerprint } from "../utils/hash.js";
import { summaryMediaPaths } from "./media.js";
import type { StorySummary } from "./types.js";

export async function summaryRevealFrame(root: string, slug: string, summary: StorySummary, links: readonly IdentityReveal[], scopeOnly = false) {
  if (!links.length) return (_scene: Scene) => [];
  const narration = summary.narration?.text ?? "";
  const chapter = Math.min(...summary.chapters);
  const related = recapRevealChapters(links, summary.chapters);
  let narrationVerified = true;
  if (related.length) {
    try { verifyRecapReveal(narration, links, summary.chapters); }
    catch (error) {
      if (!scopeOnly || !(error instanceof IdentityRevealError)) throw error;
      narrationVerified = false;
    }
  }
  const alignment = summary.alignment;
  const audioFingerprint = summary.audio?.outputFingerprint;
  const words = narrationVerified && related.length && alignment?.mode === "aligned" && audioFingerprint &&
    alignment.audioFingerprint === audioFingerprint && alignment.narrationFingerprint === fingerprint(narration) &&
    await fileFingerprint(summaryMediaPaths(root, slug, summary.id).audio) === audioFingerprint ? alignment.words : undefined;
  return (scene: Scene) => verifySceneReveal(scene, narration, links, chapter, words, summary.chapters, false, scopeOnly);
}
