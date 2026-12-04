import { summaryRevealFrame } from "../summaries/reveal-frame.js";
import type { StorySummary } from "../summaries/types.js";
import { backingArtworkVersion } from "../artwork/generator.js";
import type { Scene } from "../scenes/types.js";
import { loadRoleAssignments, RoleCastError, verifySceneArtworkCast } from "../scenes/role-cast.js";
import { loadStoryBibleWithCanonicalOverlay } from "../story-bible/canonical.js";
import { chapterRevealFrame, loadIdentityReveals, scopeIdentityBible, type IdentityReveal } from "../story-bible/identity-reveals.js";
import { fingerprint } from "../utils/hash.js";

export async function loadVideoCastContext(root: string, slug: string) {
  const [bible, assignments, reveals] = await Promise.all([
    loadStoryBibleWithCanonicalOverlay(root, slug), loadRoleAssignments(root, slug), loadIdentityReveals(root, slug),
  ]);
  return { bible, assignments, reveals };
}

export type VideoCastContext = Awaited<ReturnType<typeof loadVideoCastContext>>;

function videoCastArtworkFingerprint(
  scenes: readonly Scene[],
  context: VideoCastContext,
  scope: (scene: Scene) => readonly IdentityReveal[],
  target: { chapter: number } | { summaryId: string },
) {
  const frames = scenes.filter(scene => !scene.disabled).flatMap(scene => {
    const backing = backingArtworkVersion(scene);
    const bible = scopeIdentityBible(context.bible, scope(scene));
    const cast = verifySceneArtworkCast(scene, bible.canonicalEntities, context.assignments, backing,
      "chapter" in target ? target.chapter : undefined, "summaryId" in target ? target.summaryId : undefined);
    if (!cast || !backing) return [];
    if (["rejected", "needs-regeneration"].includes(scene.artwork.review)) {
      throw new RoleCastError(`${scene.id}: select usable artwork for the verified cast before using this frame.`);
    }
    scope({ ...scene, visualPrompt: backing.prompt });
    return [{ sceneId: scene.id, cast, version: backing.id, image: scene.artwork.imageFingerprint }];
  });
  return frames.length ? fingerprint(frames) : undefined;
}

export async function chapterVideoCastArtworkFingerprint(root: string, slug: string, chapter: number, scenes: readonly Scene[], context: VideoCastContext) {
  const scope = await chapterRevealFrame(root, slug, chapter, context.reveals);
  return videoCastArtworkFingerprint(scenes, context, scope, { chapter });
}

export async function summaryVideoCastArtworkFingerprint(root: string, slug: string, summary: StorySummary) {
  const scenes = summary.scenePlan?.scenes.filter(scene => !scene.disabled) ?? [];
  if (!scenes.length) return undefined;
  const castContext = await loadVideoCastContext(root, slug);
  const scope = await summaryRevealFrame(root, slug, summary, castContext.reveals);
  return videoCastArtworkFingerprint(scenes, castContext, scope, { summaryId: summary.id });
}
