import type { ResolvedSceneContinuity, VisualContinuityState } from "../visual-canon/continuity-state.js";
import { join } from "node:path";
import { z } from "zod";
import type { CanonicalEntity } from "../domain/story-bible.js";
import { containsIdentityRendering, isGenericCharacterLabel, isSharedCharacterTitle, normalizeEntityName } from "../story-bible/entity-identity.js";
import { storyPaths } from "../storage/paths.js";
import { readJsonIfExists } from "../storage/story-files.js";
import { fingerprint } from "../utils/hash.js";
import type { Scene } from "./types.js";
import { resolveSceneVisualEntity, resolveVisualEntities } from "./identity.js";

const chapter = z.number().int().positive().safe();
const sceneIdSchema = z.string().regex(/^scene-\d{3}$/);
const roleTitleSchema = z.string().trim().min(1).max(160);
const entityIdSchema = z.string().regex(/^ent_[a-f0-9]{24}$/);
const roleVerificationSchema = z.object({
  title: roleTitleSchema,
  entityId: entityIdSchema.nullable(),
  chapter: chapter.optional(),
  summaryId: z.string().regex(/^sum_[a-f0-9-]{36}$/).optional(),
  sceneId: sceneIdSchema,
  slot: z.number().int().nonnegative().max(19).optional(),
  sceneAnchor: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
const validScope = (value: { chapter?: number; summaryId?: string }) => Boolean(value.chapter) !== Boolean(value.summaryId);
export const roleVerificationInputSchema = roleVerificationSchema.required({ slot: true }).refine(validScope);

const legacyExactSchema = z.object({
  title: roleTitleSchema.refine(isSharedCharacterTitle), entityId: entityIdSchema, fromChapter: chapter, throughChapter: chapter,
  sceneId: sceneIdSchema, sceneAnchor: z.string().regex(/^[a-f0-9]{64}$/),
});

export type RoleAssignment = Omit<z.infer<typeof roleVerificationInputSchema>, "slot"> & { slot?: number };

export function roleAssignmentsPath(root: string, slug: string) {
  return join(storyPaths(root, slug, 1).story, "scene-cast-verifications.json");
}

export async function loadRoleAssignments(root: string, slug: string): Promise<RoleAssignment[]> {
  const saved = await readJsonIfExists(roleAssignmentsPath(root, slug));
  if (saved !== undefined) return roleVerificationSchema.refine(validScope).array().parse(saved);
  const legacyPath = join(storyPaths(root, slug, 1).story, "role-assignments.json");
  const records = z.array(z.unknown()).parse(await readJsonIfExists(legacyPath) ?? []);
  return records.flatMap(record => {
    const legacy = legacyExactSchema.safeParse(record);
    if (!legacy.success || legacy.data.fromChapter !== legacy.data.throughChapter) return [];
    const { fromChapter, throughChapter, ...value } = legacy.data;
    return [{ ...value, chapter: fromChapter }];
  });
}

const roleKey = (value: string) => normalizeEntityName(value.replace(/^the\s+/iu, ""));
const normalizeTitlePunctuation = (value: string) => value.replace(/[‐‑‒–—−]/gu, "-");

export function roleSceneAnchor(scene: Pick<Scene, "narrationText" | "summary" | "characters" | "visualPrompt" | "overrides" | "sequence" | "visualChanges" | "direction" | "location" | "narrationStartWord" | "narrationEndWord">, cast = scene.characters) {
  return fingerprint({ passage: scene.narrationText ?? scene.summary, cast, words: [scene.narrationStartWord, scene.narrationEndWord], summary: scene.summary,
    prompt: scene.visualPrompt, overrides: scene.overrides, sequence: scene.sequence, visualChanges: scene.visualChanges,
    direction: scene.direction, location: scene.location });
}

export function replaceRoleVerification(assignments: readonly RoleAssignment[], verification: z.infer<typeof roleVerificationInputSchema>) {
  return [...assignments.filter(item => {
    if (item.chapter !== verification.chapter || item.summaryId !== verification.summaryId || item.sceneId !== verification.sceneId) return true;
    if (item.slot === undefined) return roleKey(item.title) !== roleKey(verification.title);
    return item.slot !== verification.slot;
  }), verification];
}

function identityNames(entity: CanonicalEntity) {
  return [entity.canonicalName, entity.originalName, entity.preferredNarrationName,
    entity.localizedNaming?.fullName, entity.localizedNaming?.shortName, ...entity.aliases]
    .filter((name): name is string => Boolean(name) && !isGenericCharacterLabel(name));
}

function titleMentions(passage: string) {
  const normalized = normalizeTitlePunctuation(passage);
  const words = [...normalized.matchAll(/[\p{L}\p{N}]+(?:[-‐‑–—][\p{L}\p{N}]+)*/gu)];
  const mentions: { title: string; start: number; end: number }[] = [];
  for (let start = 0; start < words.length; start++) {
    const index = words[start]!.index;
    for (let stop = Math.min(words.length - 1, start + 6); stop >= start; stop--) {
      const end = words[stop]!.index + words[stop]![0].length;
      const title = normalized.slice(index, end);
      if (!/^[\p{L}\p{N}\s-]+$/u.test(title) || !isSharedCharacterTitle(title) || roleKey(title) === "guild") continue;
      mentions.push({ title: passage.slice(index, end), start: index, end });
      start = stop;
      break;
    }
  }
  return mentions;
}

function explicitTitleHolders(passage: string, title: string, entities: CanonicalEntity[], mentions: ReturnType<typeof titleMentions>) {
  const related = mentions.filter(mention => roleKey(mention.title) === roleKey(title));
  if (!related.length) return [];
  const matches = related.map(mention => {
    const following = passage.slice(mention.end).trimStart();
    return entities.filter(entity => entity.type === "character" && identityNames(entity).some(name =>
      following.toLowerCase().startsWith(name.toLowerCase()) && !/[\p{L}\p{N}]/u.test(following.charAt(name.length))));
  });
  // If the passage uses the same title without a name, it may refer to
  // someone else. Only infer when each occurrence explicitly names one holder.
  return matches.every(match => match.length === 1) ? [...new Set(matches.map(match => match[0]!))] : [];
}

export function hasRoleCast(scene: Pick<Scene, "characters">) {
  return scene.characters.some(isSharedCharacterTitle);
}

function isExcludedCast(scene: Pick<Scene, "castPresence">, label: string) {
  return scene.castPresence?.some(entry => roleKey(entry.character) === roleKey(label) &&
    (entry.status === "off_screen" || entry.status === "past"));
}

function ambiguousCastIds(scene: Pick<Scene, "castPresence">, label: string, entities: CanonicalEntity[]) {
  if (isExcludedCast(scene, label)) return undefined;
  const candidates = resolveSceneVisualEntity(label, entities).ambiguousEntityIds;
  const characters = candidates?.filter(id => entities.some(entity => entity.id === id && entity.type === "character"));
  return characters && characters.length > 1 ? characters : undefined;
}

/** Legacy character IDs in a title-bearing scene may have been guessed from
 * the title. Retain independent named cast members and non-character IDs. */
export function safeSceneEntityIds(scene: Pick<Scene, "characters" | "entityIds" | "castPresence">, entities: CanonicalEntity[]) {
  if (!hasRoleCast(scene)) {
    const ambiguous = new Set(scene.characters.flatMap(label => ambiguousCastIds(scene, label, entities) ?? []));
    const named = new Set(resolveVisualEntities(scene.characters, entities).map(entity => entity.id));
    return (scene.entityIds ?? []).filter(id => !ambiguous.has(id) || named.has(id));
  }
  const named = new Set(resolveVisualEntities(scene.characters, entities).map(entity => entity.id));
  return (scene.entityIds ?? []).filter(id => {
    const entity = entities.find(value => value.id === id || value.mergedFromIds?.includes(id));
    return entity && (entity.type !== "character" || named.has(entity.id));
  });
}

/** Bind only the verified cast entry in the exact recorded scene. */
export function bindSceneRoles(source: Scene, entities: CanonicalEntity[], assignments: readonly RoleAssignment[], chapter?: number, summaryId?: string) {
  const scene = prepareRoleCastDraft(source, entities);
  const entityIds = new Set(safeSceneEntityIds(scene, entities));
  const bindings: Record<string, string> = Object.create(null);
  const fingerprintBindings: Record<string, string> = Object.create(null);
  const requests: Array<SceneCastRequest & { excerpt?: string }> = [];
  const occurrences = scene.characters.map(roleKey);
  const anchor = roleSceneAnchor(source, scene.characters);
  const passage = scene.narrationText ?? "";
  const mentions = hasRoleCast(scene) && passage ? titleMentions(passage) : [];
  const characters = scene.characters.map((label, slot) => {
    const sharedTitle = isSharedCharacterTitle(label);
    if (!sharedTitle && isExcludedCast(scene, label)) return label;
    const candidateEntityIds = ambiguousCastIds(scene, label, entities);
    const key = occurrences[slot];
    const matching = assignments.filter(assignment => assignment.chapter === (summaryId ? undefined : chapter) &&
      assignment.summaryId === summaryId && assignment.sceneId === scene.id &&
      assignment.sceneAnchor === anchor &&
      roleKey(assignment.title) === key &&
      (assignment.slot === slot || (assignment.slot === undefined && occurrences.filter(item => item === key).length === 1)));
    const exact = matching.filter(assignment => assignment.slot === slot);
    const ids = new Set((exact.length ? exact : matching).map(assignment => assignment.entityId));
    if (sharedTitle && ids.size === 1 && ids.has(null)) {
      bindings[String(slot)] = "";
      fingerprintBindings[String(slot)] = "";
      return label;
    }
    const duplicateCount = occurrences.filter(item => item === key).length;
    const explicit = sharedTitle && !ids.size && duplicateCount === 1 ? explicitTitleHolders(passage, label, entities, mentions) : [];
    const recordedId = ids.size === 1 ? [...ids][0] : undefined;
    const resolvedId = recordedId ? resolveSceneVisualEntity(recordedId, entities).entityId : undefined;
    const verified = resolvedId ? entities.find(value => value.id === resolvedId && value.type === "character") : undefined;
    const explicitId = entityIdSchema.safeParse(label).success;
    const namedId = !sharedTitle && (recordedId || explicitId)
      ? resolveSceneVisualEntity(label, entities).entityId : undefined;
    const missingExplicitId = explicitId && !namedId;
    const missingVerification = Boolean(recordedId && !verified);
    const matchingName = explicitId || candidateEntityIds?.includes(resolvedId ?? "") || Boolean(resolvedId && resolvedId === namedId);
    if (!sharedTitle && !candidateEntityIds && !missingVerification && !missingExplicitId && !(verified && matchingName)) return label;
    const entity = verified && (sharedTitle || matchingName || missingExplicitId) ? verified
      : explicit.length === 1 ? explicit[0] : undefined;
    if (!entity) {
      const occurrence = occurrences.slice(0, slot).filter(item => item === key).length;
      const mention = mentions.filter(item => roleKey(item.title) === key)[occurrence];
      const excerpt = mention && `${passage.slice(Math.max(0, mention.start - 100), mention.start)}[${mention.title}]${passage.slice(mention.end, mention.end + 160)}`.trim();
      const replacementIds = !sharedTitle ? candidateEntityIds ?? (missingVerification && namedId ? [namedId] : undefined) : undefined;
      requests.push({ slot, title: label, ...(replacementIds ? { candidateEntityIds: replacementIds } : {}),
        ...((missingVerification || missingExplicitId) ? { unavailableIdentity: true } : {}),
        ...(duplicateCount > 1 && excerpt ? { excerpt } : {}) });
      return label;
    }
    bindings[String(slot)] = entity.id;
    // A merge redirects the verified identity without changing the authored cast.
    fingerprintBindings[String(slot)] = recordedId ?? entity.id;
    entityIds.add(entity.id);
    return entity.id;
  });
  return {
    unresolved: requests.map(request => request.title), requests, bindings,
    hasSharedTitle: hasRoleCast(scene),
    scene: { ...scene, entityIds: [...entityIds], characters },
    castFingerprint: hasRoleCast(scene) || requests.length || Object.keys(bindings).length ? fingerprint({ anchor, characters: characters.map((label, slot) => fingerprintBindings[String(slot)] || label), bindings: fingerprintBindings }) : undefined,
  };
}

/** Catch a planner expanding a title into a specific person without evidence
 * in the bound narration or an approved role assignment. */
function unsupportedRoleCast(scene: Scene, entities: CanonicalEntity[]) {
  const passage = scene.narrationText;
  if (!passage) return [];
  const mentions = titleMentions(passage);
  if (!mentions.length) return [];
  const cast = new Map(resolveVisualEntities(scene.characters, entities).map(entity => [entity.id, entity]));
  const prompt = scene.visualPrompt;
  const beatTitles = new Set(titleMentions(scene.summary).map(mention => roleKey(mention.title)));
  for (const entity of entities) {
    if (entity.type !== "character" || isGenericCharacterLabel(entity.canonicalName) || cast.has(entity.id)) continue;
    if (!isSharedCharacterTitle(entity.canonicalName) && containsIdentityRendering(prompt, entity.canonicalName)) cast.set(entity.id, entity);
  }
  return [...cast.values()].flatMap(entity => {
    if (entity.type !== "character" || scene.characters.includes(entity.id) || identityNames(entity).some(name => containsIdentityRendering(passage, name))) return [];
    const titles = [entity.canonicalName, entity.originalName, ...entity.aliases].filter(isSharedCharacterTitle);
    const relevant = mentions.find(mention => titles.some(title => roleKey(title) === roleKey(mention.title)));
    // An unrelated title in dialogue must never stand in for the visible actor.
    const depictedRole = relevant ?? mentions.find(mention => beatTitles.has(roleKey(mention.title)));
    return depictedRole ? [{ entity, name: entity.canonicalName, title: depictedRole.title.replace(/^the\s+/iu, "") }] : [];
  });
}

/** Keep the plan editable when the model guessed a holder. Replace the guess
 * with the narrated title while preserving the written beat and shot. */
export function prepareRoleCastDraft(scene: Scene, entities: CanonicalEntity[]) {
  const guesses = unsupportedRoleCast(scene, entities);
  // The depicted beat can name a title even when the planner omitted it from
  // the cast list. Require both scene wording and the bound passage as evidence.
  const passage = scene.narrationText ?? scene.summary;
  const narrated = titleMentions(passage);
  const depicted = titleMentions(`${scene.visualPrompt}\n${scene.overrides?.customVisualPrompt ?? ""}`);
  const named = new Set(resolveVisualEntities(scene.characters, entities).map(entity => entity.id));
  const selectedTitles = new Set(entities.filter(entity => scene.characters.includes(entity.id))
    .flatMap(entity => [entity.canonicalName, ...entity.aliases]).filter(isSharedCharacterTitle).map(roleKey));
  const missingTitles = narrated.filter(mention => depicted.some(item => roleKey(mention.title) === roleKey(item.title)) &&
    !selectedTitles.has(roleKey(mention.title)) &&
    !scene.characters.some(label => roleKey(label) === roleKey(mention.title)) &&
    !explicitTitleHolders(passage, mention.title, entities, narrated).some(entity => named.has(entity.id)));
  if (!guesses.length && !missingTitles.length) return scene;
  const replace = (label: string) => {
    const entity = resolveVisualEntities([label], entities)[0];
    return guesses.find(guess => guess.name === entity?.canonicalName)?.title ?? label;
  };
  const characters = scene.characters.map(replace);
  for (const { title } of [...guesses, ...missingTitles]) {
    if (!characters.some(label => roleKey(label) === roleKey(title))) characters.push(title.replace(/^the\s+/iu, ""));
  }
  const draft = { ...scene, characters };
  if (guesses.length) {
    const replacements = new Map<string, string>();
    for (const { entity, title } of guesses) {
      for (const name of [entity.id, ...identityNames(entity)]) {
        if (!isSharedCharacterTitle(name)) replacements.set(name.normalize("NFC").toLowerCase(), `the ${title}`);
      }
    }
    const spellings = [...replacements.keys()].sort((a, b) => b.length - a.length)
      .map(name => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/gu, "\\s+"));
    const identity = new RegExp(`(?<![\\p{L}\\p{N}_])(?:${spellings.join("|")})(?![\\p{L}\\p{N}_])`, "giu");
    const replaceNames = (text: string) => text.normalize("NFC").replace(identity, (match, offset: number) => {
      const title = replacements.get(match.toLowerCase().replace(/\s+/gu, " "));
      if (!title) return match;
      if (/\bthe\s+$/iu.test(text.slice(0, offset))) return title.slice(4);
      return offset === 0 ? title[0]!.toUpperCase() + title.slice(1) : title;
    });
    draft.summary = replaceNames(scene.summary);
    draft.visualPrompt = replaceNames(scene.visualPrompt);
    draft.visualChanges = undefined;
    draft.checkedState = scene.checkedState?.filter(fact =>
      replaceNames(fact.key) === fact.key && replaceNames(fact.detail) === fact.detail && replaceNames(fact.evidence) === fact.evidence);
  }
  return { ...draft, entityIds: safeSceneEntityIds(draft, entities) };
}

function safeCastIdentity(scene: Scene, entities: CanonicalEntity[]) {
  const verified = resolveVisualEntities(scene.characters, entities).filter(entity => entity.type === "character");
  const ids = new Set(verified.map(entity => entity.id));
  const known = (name?: string) => Boolean(name && !isSharedCharacterTitle(name) &&
    (ids.has(name) || verified.some(entity => identityNames(entity).some(candidate => roleKey(candidate) === roleKey(name)))));
  const character = ({ entityId, name }: { entityId?: string; name: string }) => verified.some(entity =>
    entity.id === entityId && !isSharedCharacterTitle(name) &&
    (name === entityId || identityNames(entity).some(candidate => roleKey(candidate) === roleKey(name))));
  const object = (value: { possessedBy?: string; wornBy?: string | null }) =>
    (!value.possessedBy || known(value.possessedBy)) && (!value.wornBy || known(value.wornBy));
  return { character, object };
}

export function scopeRoleFrameState(state: VisualContinuityState | undefined, scene: Scene, entities: CanonicalEntity[]) {
  if (!state) return undefined;
  const { character, object } = safeCastIdentity(scene, entities);
  return { ...state, characters: state.characters.filter(character), objects: state.objects.filter(object),
    absentCharacters: undefined, spatial: undefined };
}

export function scopeRoleContinuity(continuity: ResolvedSceneContinuity | undefined, scene: Scene, entities: CanonicalEntity[]) {
  if (!continuity) return undefined;
  const { character, object } = safeCastIdentity(scene, entities);
  const changes = continuity.changes;
  return { ...continuity, startState: scopeRoleFrameState(continuity.startState, scene, entities)!,
    endState: scopeRoleFrameState(continuity.endState, scene, entities)!,
    changes: changes && { ...changes, characters: changes.characters?.filter(character),
      objects: changes.objects?.filter(value => object(value.set ?? {})), note: undefined },
    referenceDecision: undefined, manualOverride: undefined };
}

export type SceneCastRequest = { slot: number; title: string; candidateEntityIds?: string[]; unavailableIdentity?: boolean };

export class RoleCastError extends Error {
  constructor(message: string, readonly castRequests: readonly SceneCastRequest[] = []) { super(message); }
}

export function requireVerifiedSceneRoles(scene: Pick<Scene, "id">, unresolved: readonly string[], chapter?: number, castRequests?: readonly SceneCastRequest[]) {
  if (unresolved.length) throw new RoleCastError(
    `Verify the cast for ${chapter === undefined ? "" : `Chapter ${chapter}, `}${scene.id} (${[...new Set(unresolved)].join(", ")}) in Continuity Review → Shared titles before generating artwork.`,
    castRequests,
  );
}

/** Validate the complete positive request after editorial overrides and
 * repair instructions have been applied. Negative prompts are separate. */
export function verifyRoleArtworkPrompt(cast: ReturnType<typeof bindSceneRoles>, entities: CanonicalEntity[], prompt: string) {
  if (!cast.hasSharedTitle) return;
  const allowed = new Set(resolveVisualEntities(cast.scene.characters, entities).map(entity => entity.id));
  const namesInCast = new Set(entities.filter(entity => allowed.has(entity.id)).flatMap(identityNames).map(roleKey));
  const conflicting = entities.filter(entity => entity.type === "character" && !allowed.has(entity.id) &&
    [entity.id, ...identityNames(entity)].some(name => !namesInCast.has(roleKey(name)) && containsIdentityRendering(prompt, name)));
  if (conflicting.length) {
    throw new RoleCastError(`${cast.scene.id}: the artwork prompt names an unverified cast member (${conflicting.map(entity => entity.canonicalName).join(", ")}). Review the scene prompt, overrides, or repair instructions.`);
  }
}

/** Existing image approval cannot establish which person a shared title
 * depicted. Require the per-cast provenance recorded at generation. */
export function requireCurrentArtworkCast(scene: Pick<Scene, "id">, current: string | undefined, recorded: unknown) {
  if ((current !== undefined || typeof recorded === "string") && current !== recorded) {
    throw new RoleCastError(`${scene.id}: regenerate and select artwork for the verified cast before using this frame.`);
  }
}

export function verifySceneArtworkCast(scene: Scene, entities: CanonicalEntity[], assignments: readonly RoleAssignment[], backing: Scene["artwork"]["versions"][number] | undefined, chapter?: number, summaryId?: string) {
  const cast = bindSceneRoles(scene, entities, assignments, chapter, summaryId);
  requireVerifiedSceneRoles(scene, cast.unresolved, chapter);
  requireCurrentArtworkCast(scene, cast.castFingerprint, backing?.provenance?.castFingerprint);
  if (cast.castFingerprint && (!scene.artwork.imageFingerprint ||
      (scene.artwork.imageFingerprint !== backing?.imageFingerprint &&
      scene.artwork.imageFingerprint !== backing?.upscale?.outputFingerprint))) {
    throw new RoleCastError(`${scene.id}: the selected image does not match the verified artwork version.`);
  }
  return cast.castFingerprint;
}

export function auditSharedRoleLabels(entities: CanonicalEntity[]) {
  const labels = new Map<string, { label: string; holders: Map<string, string> }>();
  for (const entity of entities.filter(entity => entity.type === "character")) {
    for (const label of [entity.canonicalName, entity.originalName, entity.preferredNarrationName, ...entity.aliases]) {
      if (!label || !isSharedCharacterTitle(label)) continue;
      const key = roleKey(label);
      const entry = labels.get(key) ?? { label, holders: new Map<string, string>() };
      entry.holders.set(entity.id, entity.canonicalName);
      labels.set(key, entry);
    }
  }
  return [...labels.values()].map(({ label, holders }) => ({
    label, holders: [...holders].map(([id, name]) => ({ id, name })),
  })).sort((a, b) => b.holders.length - a.holders.length || a.label.localeCompare(b.label));
}

export function auditSceneRoles(scene: Scene, entities: CanonicalEntity[], assignments: readonly RoleAssignment[], chapter?: number, summaryId?: string) {
  if (scene.disabled) return undefined;
  const unsupported = unsupportedRoleCast(scene, entities);
  const draft = prepareRoleCastDraft(scene, entities);
  const roles = bindSceneRoles(scene, entities, assignments, chapter, summaryId);
  if (!roles.castFingerprint && !unsupported.length) return undefined;
  const allowed = new Set([...roles.scene.entityIds, ...resolveVisualEntities(roles.scene.characters, entities).map(entity => entity.id)]);
  const characterIds = new Map(entities.filter(entity => entity.type === "character").flatMap(entity =>
    [entity.id, ...entity.mergedFromIds].map(id => [id, entity.id] as const)));
  const isSuspect = (id: string) => {
    const current = characterIds.get(id);
    return current !== undefined && !allowed.has(current);
  };
  const suspectIds = new Set((scene.entityIds ?? []).filter(isSuspect));
  const suspectVersions = scene.artwork.versions.filter(version =>
    version.resolvedVisualProfileReferences.some(ref => isSuspect(ref.entityId))).map(version => version.id);
  return {
    sceneId: scene.id,
    titles: [...new Set([...draft.characters.filter(label => isSharedCharacterTitle(label) || ambiguousCastIds(draft, label, entities)), ...unsupported.map(row => row.title)])],
    unresolved: roles.unresolved,
    requests: roles.requests,
    sceneAnchor: roleSceneAnchor(scene, draft.characters),
    passage: (scene.narrationText ?? scene.summary).slice(0, 1600),
    unsupported: unsupported.map(({ name, title }) => ({ name, title })),
    bindings: roles.bindings,
    suspectIds: [...suspectIds],
    suspectVersions,
    hasArtwork: scene.artwork.status === "complete" || scene.artwork.versions.length > 0,
  };
}
