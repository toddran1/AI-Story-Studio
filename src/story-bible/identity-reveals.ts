import type { Scene } from "../scenes/types.js";
import { alignmentArtifactSchema, type AlignedWord } from "../alignment/types.js";
import { alignmentAudioFingerprint } from "../alignment/chapter-alignment.js";
import { fileFingerprint } from "../utils/file-fingerprint.js";
import { fingerprint } from "../utils/hash.js";
import { join } from "node:path";
import { z } from "zod";
import { canonicalEntitySchema, type StoryBible } from "../domain/story-bible.js";
import { storyPaths } from "../storage/paths.js";
import { readJsonIfExists, readTextIfExists } from "../storage/story-files.js";
import { tokenizeNarration } from "../alignment/quality.js";

const entityId = z.string().regex(/^ent_[a-f0-9]{24}$/);
const label = z.string().trim().min(1).max(300);
export const identityRevealSchema = z.object({
  personaId: entityId,
  identityId: entityId,
  personaName: label,
  identityNames: z.array(label).min(1),
  sharedLabels: z.array(label).default([]),
  hiddenNarrationDetails: z.array(label).default([]),
  hiddenVisualDetails: z.array(label).default([]),
  firstChapter: z.number().int().positive(),
  revealChapter: z.number().int().positive(),
  sourceTransformation: label,
  sourceConfirmation: label,
  narrationTransformation: label,
  narrationConfirmation: label,
}).strict().refine(link => link.personaId !== link.identityId && link.firstChapter <= link.revealChapter);
export type IdentityReveal = z.infer<typeof identityRevealSchema>;

export function identityRevealPath(root: string, slug: string) {
  return join(storyPaths(root, slug, 1).story, "identity-reveals.json");
}

export async function loadIdentityReveals(root: string, slug: string): Promise<IdentityReveal[]> {
  return identityRevealSchema.array().parse(await readJsonIfExists(identityRevealPath(root, slug)) ?? []);
}

export function identityRevealCandidates(bible: StoryBible, links: readonly IdentityReveal[]) {
  const characters = bible.canonicalEntities.filter(entity => entity.type === "character");
  const byId = new Map(characters.map(entity => [entity.id, entity]));
  return bible.entityTimeline.flatMap(event => {
    const persona = byId.get(event.entityId);
    if (event.type !== "revelation" || !persona || links.some(link => link.personaId === persona.id)) return [];
    const referenced = event.relatedEntityId ? byId.get(event.relatedEntityId) : undefined;
    const matches = referenced ? [referenced] : characters.filter(entity => hasLabel(event.summary, entity.canonicalName));
    return matches.filter(entity => entity.id !== persona.id).map(identity => ({
      id: `${event.id}:${identity.id}`, personaId: persona.id, personaName: persona.canonicalName,
      identityId: identity.id, identityName: identity.canonicalName, firstChapter: persona.firstAppearance,
      revealChapter: event.chapter, summary: event.summary,
    }));
  });
}

export function activeIdentityReveals(links: readonly IdentityReveal[], chapter: number) {
  return links.filter(link => link.firstChapter <= chapter && chapter <= link.revealChapter);
}

function hasLabel(text: string, label: string) {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return /\p{Script=Han}/u.test(label) ? text.includes(label)
    : new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "iu").test(text);
}

/** Remove both future facts and any legacy alias that can resolve the disguise
 * to the underlying identity. The active passage supplies the missing facts. */
export function scopeIdentityBible(bible: StoryBible, links: readonly IdentityReveal[]): StoryBible {
  if (!links.length) return bible;
  const hidden = new Set(links.map(link => link.identityId));
  const personas = new Map(links.map(link => [link.personaId, link]));
  const safe = (value: unknown) => !showsHiddenIdentity(value, links);
  return {
    ...bible,
    canonicalEntities: bible.canonicalEntities.flatMap(entity => {
      if (hidden.has(entity.id)) return [];
      const link = personas.get(entity.id);
      if (link) return [canonicalEntitySchema.parse({ id: entity.id, type: entity.type, canonicalName: link.personaName, originalName: entity.originalName,
        aliases: link.sharedLabels, firstAppearance: link.firstChapter, lastKnownAppearance: link.revealChapter })];
      return safe(entity) ? [entity] : [];
    }),
    canonicalRelationships: bible.canonicalRelationships.filter(item => !hidden.has(item.sourceEntityId) && !hidden.has(item.targetEntityId) && !personas.has(item.sourceEntityId) && !personas.has(item.targetEntityId) && safe(item)),
    entityTimeline: bible.entityTimeline.filter(item => !hidden.has(item.entityId) && !personas.has(item.entityId) && safe(item)),
    chapterSummaries: Object.fromEntries(Object.entries(bible.chapterSummaries).filter(([, summary]) => safe(summary))),
    chapterState: bible.chapterState?.filter(item => !hidden.has(item.entityId) && !personas.has(item.entityId) && safe(item)),
    historicalRecall: bible.historicalRecall?.filter(safe),
    minorReferences: bible.minorReferences.filter(safe),
    characters: bible.characters.filter(safe),
    locations: bible.locations.filter(safe),
    factions: bible.factions.filter(safe),
    abilities: bible.abilities.filter(safe),
    classes: bible.classes.filter(safe),
    ranks: bible.ranks.filter(safe),
    items: bible.items.filter(safe),
    systemTerms: bible.systemTerms.filter(safe),
    creatures: bible.creatures.filter(safe),
    relationships: bible.relationships.filter(safe),
    translationTerms: bible.translationTerms.filter(safe),
  };
}

export function identityRevealGuidance(links: readonly IdentityReveal[], chapter: number): string | undefined {
  if (!links.length) return undefined;
  return [
    "Preserve the timing of identity disclosures in the current passage. Use the names, pronouns and appearance established at each moment. Keep suspicions and claims provisional.",
    ...links.map(link => chapter < link.revealChapter
      ? `Use ${link.personaName} as presented in this chapter. Preserve the reader's uncertainty about this character.`
      : `Keep ${link.personaName}'s presented identity through the opening. The transformation starts at “${link.sourceTransformation}”. Name the true identity only at “${link.sourceConfirmation}” or later. Preserve the source's clues in order and use a spoiler-safe spoken heading. In English, retain the anchor phrases “${link.narrationTransformation}” and “${link.narrationConfirmation}” at those exact points.`),
  ].join("\n");
}

export function verifyIdentitySource(source: string, links: readonly IdentityReveal[], chapter: number) {
  for (const link of links.filter(link => link.revealChapter === chapter)) {
    const transformation = source.indexOf(link.sourceTransformation);
    if (transformation < 0 || source.indexOf(link.sourceConfirmation) <= transformation) {
      throw new Error(`Chapter ${chapter}: the approved identity reveal passages no longer match the source. Review the reveal link.`);
    }
  }
}

export function verifyNarrationReveal(text: string, links: readonly IdentityReveal[], chapter: number) {
  for (const link of links) {
    if (chapter > link.revealChapter) {
      const flashback = text.split(/\n\s*\n/u).some(paragraph => /\b(?:flashback|years? earlier|before the reveal)\b/iu.test(paragraph) &&
        hasLabel(paragraph, link.personaName) &&
        (link.identityNames.some(name => hasLabel(paragraph, name)) || link.hiddenNarrationDetails.some(detail => hasLabel(paragraph, detail))));
      if (flashback) throw new IdentityRevealError(`Chapter ${chapter}: a flashback discloses the hidden identity in the earlier scene.`);
      continue;
    }
    const revealsHere = chapter === link.revealChapter;
    const cutoff = revealsHere ? text.toLowerCase().indexOf(link.narrationTransformation.toLowerCase()) : -1;
    const confirmation = revealsHere ? text.toLowerCase().indexOf(link.narrationConfirmation.toLowerCase()) : -1;
    const opening = text.slice(0, confirmation < 0 ? text.length : confirmation);
    const beforeTransformation = cutoff < 0 ? opening : text.slice(0, cutoff);
    const description = link.hiddenNarrationDetails.some(detail => hasLabel(opening, detail));
    const paraphrase = opening.split(/\n\s*\n/u).some(paragraph => hasLabel(paragraph, link.personaName) &&
      /\b(?:was|is|turned out to be|had been)\s+(?:actually |secretly |really |the |an? )*(?:undead ruler|true boss|ultimate boss)\b/iu.test(paragraph));
    if ((revealsHere && (cutoff < 0 || confirmation <= cutoff)) ||
        link.identityNames.some(name => hasLabel(opening, name)) || description || paraphrase ||
        link.hiddenVisualDetails.some(detail => hasLabel(beforeTransformation, detail) && hasLabel(beforeTransformation, link.personaName))) {
      throw new IdentityRevealError(`Chapter ${chapter}: narration introduces a hidden identity before its approved reveal, or omits an approved reveal beat.`);
    }
  }
}

/** A recap that skips the reveal chapter must preserve the disguise throughout
 * if it also depicts earlier material. Later-only recaps can use the true name. */
export function recapRevealChapters(links: readonly IdentityReveal[], chapters: readonly number[]) {
  return links.flatMap(link => {
    if (chapters.includes(link.revealChapter)) return [{ link, chapter: link.revealChapter }];
    if (chapters.some(chapter => chapter >= link.firstChapter && chapter < link.revealChapter)) return [{ link, chapter: link.revealChapter - 1 }];
    return [];
  });
}

export function recapRevealGuidance(links: readonly IdentityReveal[], chapters: readonly number[]) {
  return recapRevealChapters(links, chapters).map(({ link, chapter }) => identityRevealGuidance([link], chapter)).join("\n");
}

export function verifyRecapReveal(text: string, links: readonly IdentityReveal[], chapters: readonly number[]) {
  for (const { link, chapter } of recapRevealChapters(links, chapters)) verifyNarrationReveal(text, [link], chapter);
}

export async function readRevealAlignment(root: string, slug: string, chapter: number, narration: string) {
  const paths = storyPaths(root, slug, chapter);
  const parsed = alignmentArtifactSchema.safeParse(await readJsonIfExists(paths.alignment));
  if (!parsed.success || parsed.data.mode !== "aligned" || parsed.data.chapter !== chapter ||
      parsed.data.narrationFingerprint !== fingerprint(narration)) return undefined;
  const legacyFingerprint = await fileFingerprint(paths.audio);
  if (!legacyFingerprint || (parsed.data.audioFingerprint !== legacyFingerprint &&
      parsed.data.audioFingerprint !== await alignmentAudioFingerprint(paths.audio))) return undefined;
  return parsed.data.words;
}

export function visualRevealWord(narration: string, link: IdentityReveal, chapter: number): number {
  if (chapter !== link.revealChapter) return Infinity;
  const index = narration.toLowerCase().indexOf(link.narrationTransformation.toLowerCase());
  return index < 0 ? Infinity : tokenizeNarration(narration.slice(0, index)).length;
}

export function showsHiddenIdentity(value: unknown, links: readonly IdentityReveal[]) {
  if (!links.length) return false;
  const text = JSON.stringify(value) ?? "";
  return links.some(link => text.includes(link.identityId) ||
    [...link.identityNames, ...link.hiddenNarrationDetails].some(name => hasLabel(text, name)));
}

export class IdentityRevealError extends Error {}

type RevealScene = {
  id: string;
  startSeconds?: number;
  narrationStartWord?: number;
  narrationEndWord?: number;
  narrationText?: string;
  characters: string[];
  entityIds?: string[];
  summary: string;
  visualPrompt: string;
  overrides?: { appearanceChapter?: number };
  visualChanges?: { transition?: string };
};

export function depictsRevealPersona(scene: RevealScene, link: IdentityReveal) {
  const names = [link.personaName, ...link.sharedLabels].map(name => name.toLowerCase());
  return scene.entityIds?.includes(link.personaId) || scene.characters.some(name => names.includes(name.toLowerCase()));
}

function showsWithheldVisualDetail(scene: RevealScene, link: IdentityReveal) {
  if (!depictsRevealPersona(scene, link)) return false;
  const personaNames = [link.personaName, ...link.sharedLabels];
  const otherNames = scene.characters.filter(name => !personaNames.some(persona => hasLabel(name, persona)));
  return `${scene.summary}\n${scene.visualPrompt}`.split(/[.!?;\n]+/u).some(clause =>
    link.hiddenVisualDetails.some(detail => hasLabel(clause, detail)) &&
    !otherNames.some(name => hasLabel(clause, name)) &&
    (!otherNames.length || personaNames.some(name => hasLabel(clause, name))));
}

export function verifySceneReveal(
  scene: RevealScene,
  narration: string,
  links: readonly IdentityReveal[],
  chapter: number,
  alignedWords?: readonly AlignedWord[],
  recapChapters?: readonly number[],
  allowUnalignedDraft = false,
  scopeOnly = false,
) {
  const depictedChapter = scene.overrides?.appearanceChapter;
  const undatedFlashback = depictedChapter === undefined && scene.visualChanges?.transition === "flashback";
  if (undatedFlashback && !scopeOnly &&
      links.some(link => depictsRevealPersona(scene, link) || showsHiddenIdentity({ characters: scene.characters, entityIds: scene.entityIds, summary: scene.summary, visualPrompt: scene.visualPrompt }, [link]))) {
    throw new IdentityRevealError(`Scene ${scene.id}: set the appearance chapter for this flashback so the identity reveal can be checked.`);
  }
  if (undatedFlashback) return [...links];
  const scopes = recapChapters ? recapRevealChapters(links, depictedChapter === undefined ? recapChapters
    : [...recapChapters, ...(links.some(link => depictedChapter < link.revealChapter) ? [depictedChapter] : [])])
    : links.filter(link => activeIdentityReveals([link], chapter).length ||
      (depictedChapter !== undefined && activeIdentityReveals([link], depictedChapter).length)).map(link => ({ link, chapter }));
  const hidden: IdentityReveal[] = [];
  const { id, characters, entityIds, summary, visualPrompt } = scene;
  for (const scope of scopes) {
    const { link } = scope;
    const depiction = { characters, entityIds, summary, visualPrompt };
    const showsIdentity = showsHiddenIdentity(depiction, [link]) ||
      showsWithheldVisualDetail(scene, link);
    const cutoff = depictedChapter !== undefined && depictedChapter < link.revealChapter
      ? Infinity : visualRevealWord(narration, link, scope.chapter);
    const start = scene.narrationStartWord ?? -1;
    const alignedWord = alignedWords?.[cutoff];
    const alignedStart = alignedWord?.matched ? alignedWord.start : undefined;
    const words = Number.isFinite(cutoff) && start >= cutoff ? tokenizeNarration(narration) : [];
    const end = scene.narrationEndWord ?? -1;
    const bound = end > start && end <= words.length && scene.narrationText !== undefined &&
      words.slice(start, end).join(" ") === tokenizeNarration(scene.narrationText).join(" ");
    const unlocked = bound && (allowUnalignedDraft ||
      (alignedWords?.length === words.length && alignedStart !== undefined &&
        scene.startSeconds !== undefined && scene.startSeconds + 0.000001 >= alignedStart));
    if (unlocked) continue;
    if (showsIdentity && !scopeOnly) {
      throw new IdentityRevealError(`Chapter ${chapter}, ${id}: the scene exposes a hidden identity before the transformation or lacks verified timing. Bind the scene to narration and align it after the transformation.`);
    }
    hidden.push(link);
  }
  return hidden;
}

export async function chapterRevealFrame(root: string, slug: string, chapter: number, links: readonly IdentityReveal[], scopeOnly = false) {
  if (!links.length) return (_scene: RevealScene) => [];
  const narration = await readTextIfExists(storyPaths(root, slug, chapter).narration) ?? "";
  const words = links.some(link => link.revealChapter === chapter) ? await readRevealAlignment(root, slug, chapter, narration) : undefined;
  return (scene: RevealScene) => verifySceneReveal(scene, narration, links, chapter, words, undefined, false, scopeOnly);
}

/** Dissolves begin ahead of the nominal boundary. Use a cut when the next
 * frame can show an identity the preceding frame was required to withhold. */
export function cutAtIdentityReveals(scenes: readonly Scene[], hiddenByScene: readonly (readonly IdentityReveal[])[]) {
  return scenes.map((scene, index) => {
    const next = hiddenByScene[index + 1];
    if (!next || !hiddenByScene[index]?.some(link => !next.includes(link))) return scene;
    return { ...scene, videoTreatment: { ...scene.videoTreatment, transitionOut: { mode: "cut" as const } } };
  });
}
