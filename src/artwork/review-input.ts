import { requiredCreatureVisibleCount } from "../visual-canon/creature-look.js";
import { fingerprint } from "../utils/hash.js";
import { checkedStateDetail } from "../scenes/checked-state-text.js";
import { artworkNarrationExcerpt } from "../scenes/narration-spans.js";
import type { Story } from "../domain/story.js";
import type { Scene, ArtworkVersion } from "../scenes/types.js";
import type { ResolvedSceneVisualPrompt } from "../visual-canon/resolver.js";
import { loadApprovedVisualProfileReferences, resolveBestProductionAssetForPaths } from "./generator.js";
import { readVisualCheckImage, visualCheckTargetFingerprint } from "./visual-check.js";
import type { StoryBible } from "../domain/story-bible.js";
import type { loadIdentityReveals } from "../story-bible/identity-reveals.js";
import { identityNames, narrationNameKey } from "../narration/name-scope.js";
import { isGenericCharacterLabel } from "../story-bible/entity-identity.js";

export function artworkReviewIdentities(scene: Scene, bible: StoryBible, resolved: ResolvedSceneVisualPrompt, hidden: Awaited<ReturnType<typeof loadIdentityReveals>>) {
  const resolvedIds = new Set(resolved.resolvedEntities.map(entity => entity.entityId));
  const nameOwners = new Map<string, string | null>();
  for (const entity of bible.canonicalEntities) {
    for (const name of identityNames(entity)) {
      const key = narrationNameKey(name);
      const owner = nameOwners.get(key);
      nameOwners.set(key, owner === undefined || owner === entity.id ? entity.id : null);
    }
  }
  const identityNamesByEntity = bible.canonicalEntities.filter(entity => resolvedIds.has(entity.id)).map(entity => ({
    entityId: entity.id, canonicalName: entity.canonicalName,
    equivalentNames: [...new Set(identityNames(entity).filter(name =>
      !isGenericCharacterLabel(name) && nameOwners.get(narrationNameKey(name)) === entity.id,
    ))],
  }));
  const withheldIdentityDetails = hidden.filter(link => {
    const personaNames = [link.personaName, ...link.sharedLabels].map(name => name.toLowerCase());
    return scene.entityIds?.includes(link.personaId) || scene.characters.some(name => personaNames.includes(name.toLowerCase()));
  }).map(link => ({ depictedPersona: link.personaName, details: link.hiddenVisualDetails })).filter(item => item.details.length);
  return { identityNamesByEntity, withheldIdentityDetails };
}

type ReviewIdentities = ReturnType<typeof artworkReviewIdentities>;

function boundedText(value: string, limit: number) {
  // JSON escaping and UTF-8 can increase the serialized size.
  let length = Math.min(value.length, limit);
  while (length > 0 && Buffer.byteLength(JSON.stringify(value.slice(0, length))) > limit) length = Math.floor(length / 2);
  return value.slice(0, length);
}

function boundedEntries<T>(entries: readonly T[], limit: number) {
  const selected: T[] = [];
  for (const entry of entries) {
    const size = Buffer.byteLength(JSON.stringify(entry)) + 1;
    if (size > limit) continue;
    limit -= size;
    selected.push(entry);
  }
  return selected;
}

/** The shot and exact image labels take priority over expandable supporting context. */
export function serializeArtworkReviewInput(input: {
  shotBrief: string; resolvedFrame: string;
  scene: { narration?: string; summary: string; creatureGroups?: Scene["creatureGroups"]; checkedState?: Scene["checkedState"] };
  productionAspectRatio: unknown; identityNamesByEntity?: ReviewIdentities["identityNamesByEntity"];
  withheldIdentityDetails?: ReviewIdentities["withheldIdentityDetails"];
  expectedDesign: Array<{ entityId: string; name: string; description: string; visualPrompt?: string }>;
  referenceLabels: Array<{ image: number; entityId?: string; entity?: string; referenceId?: string; role?: string }>;
}) {
  const relevantIds = new Set(input.referenceLabels.map(label => label.entityId));
  const identities = input.identityNamesByEntity ?? [];
  const required = {
    productionAspectRatio: input.productionAspectRatio,
    referenceLabels: input.referenceLabels,
    shotBrief: boundedText(input.shotBrief, 28_000),
    identityNamesByEntity: boundedEntries([
      ...identities.filter(item => relevantIds.has(item.entityId)),
      ...identities.filter(item => !relevantIds.has(item.entityId)),
    ], 8500),
    withheldIdentityDetails: boundedEntries(input.withheldIdentityDetails ?? [], 4000),
    scene: {
      summary: boundedText(input.scene.summary, 1000),
      narration: boundedText(input.scene.narration ?? "", 3500),
      creatureGroups: boundedEntries((input.scene.creatureGroups ?? []).map(({ count, visibleCount, ...group }) => ({
        ...group, storyCount: count, requiredVisibleCount: requiredCreatureVisibleCount({ count, visibleCount }) ?? null,
      })), 4000),
      checkedState: (input.scene.checkedState ?? []).map(({ key, visibility, detail }) => ({ key, visibility, detail: checkedStateDetail(visibility, detail) })),
    },
  };
  const remaining = Math.max(0, 52_000 - Buffer.byteLength(JSON.stringify(required)) - 256);
  const expectedDesign = boundedEntries(input.expectedDesign.map(item => ({
    ...item, description: boundedText(item.description, 1000), visualPrompt: boundedText(item.visualPrompt ?? "", 500),
  })), Math.floor(remaining / 2));
  return JSON.stringify({
    ...required, expectedDesign,
    resolvedFrame: boundedText(input.resolvedFrame, Math.max(0, remaining - Buffer.byteLength(JSON.stringify(expectedDesign)))),
  });
}

export async function buildArtworkReviewInput(options: {
  root: string; story: Story; scene: Scene; version?: ArtworkVersion; imagePath: string; productionPath?: string;
  preview: ResolvedSceneVisualPrompt & Partial<ReviewIdentities>;
}) {
  const { root, story, scene, version, imagePath, productionPath, preview } = options;
  const target = await readVisualCheckImage(imagePath);
  const versionMatchesFile = !version?.imageFingerprint || fingerprint(target.image.data.toString("base64")) === version.imageFingerprint;
  const productionAsset = version && productionPath ? await resolveBestProductionAssetForPaths({
    story, version, originalPath: imagePath, productionPath,
  }) : undefined;
  const productionAspectRatio = productionAsset?.upscaled && productionAsset.width && productionAsset.height
    ? { width: productionAsset.width, height: productionAsset.height, expected: story.artwork.aspectRatio }
    : null;
  const references = await loadApprovedVisualProfileReferences(root, story, preview, { imageInputsSupported: true });
  const selected = [];
  let bytes = target.image.data.length;
  for (const image of references.images) {
    if (selected.length >= 3 || bytes + image.data.length > 24 * 1024 * 1024) continue;
    bytes += image.data.length;
    selected.push(image);
  }
  const expected = serializeArtworkReviewInput({
    productionAspectRatio, shotBrief: preview.shotBrief, identityNamesByEntity: preview.identityNamesByEntity,
    withheldIdentityDetails: preview.withheldIdentityDetails, expectedDesign: preview.resolvedEntities.map(entity => ({
      entityId: entity.entityId, name: entity.name, description: entity.description, visualPrompt: entity.visualPrompt,
    })),
    resolvedFrame: preview.prompt,
    scene: { narration: artworkNarrationExcerpt(scene), summary: scene.summary, creatureGroups: scene.creatureGroups, checkedState: scene.checkedState },
    referenceLabels: selected.map((image, index) => ({
      image: index + 2, entityId: image.entityId, entity: image.entityName, referenceId: image.referenceId, role: image.role,
    })),
  });
  const referenceFingerprints = selected.map(image => references.referenceFingerprints[references.images.indexOf(image)]!);
  return {
    scene, versionMatchesFile, imagePath, checkPath: `${imagePath}.visual-check.json`, imageFingerprint: target.fingerprint, expected,
    targetFingerprint: visualCheckTargetFingerprint(expected, referenceFingerprints, story.pipeline.qa),
    images: [target.image, ...selected.map(image => ({ data: image.data, mimeType: image.mimeType as "image/png" | "image/jpeg" | "image/webp" }))],
  };
}
