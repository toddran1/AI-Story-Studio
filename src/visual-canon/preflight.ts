import { z } from "zod";
import { loadReferenceSheetImage } from "./reference-identity.js";
import { chapterRevealFrame, loadIdentityReveals, scopeIdentityBible, showsHiddenIdentity, type IdentityReveal } from "../story-bible/identity-reveals.js";
import { summaryRevealFrame } from "../summaries/reveal-frame.js";
import { summaryPath } from "../summaries/service.js";
import { summarySchema } from "../summaries/types.js";
import { bindSceneRoles, loadRoleAssignments, scopeRoleFrameState, type SceneCastRequest } from "../scenes/role-cast.js";
import { resolveChapterVisualContinuity } from "./continuity.js";
import type { VisualContinuityState } from "./continuity-state.js";
import { explicitCreatureFormId, matchingIndividualCreatureEra } from "./creature-look.js";
import { readJsonIfExists } from "../storage/story-files.js";
import { storyPaths } from "../storage/paths.js";
import { loadStoryBibleWithCanonicalOverlay } from "../story-bible/canonical.js";
import { loadVisualProfiles } from "./profiles.js";
import { hasWornLookItems, resolveVisuallyRelevantCanonicalEntities, sceneAppearanceLook, sceneFrameConflicts, shouldUseVisualProfileForEntity, wornSceneItems, type SceneFrameConflict } from "./resolver.js";
import { sceneManifestSchema } from "../scenes/types.js";
import type { Scene } from "../scenes/types.js";
import { resolveVisualEntities } from "../scenes/identity.js";
import { fingerprint } from "../utils/hash.js";
import { enabledProductionScenes } from "../scenes/production.js";

export type ArtworkVisualProfileState = "approved_profile" | "draft_profile" | "missing_profile" | "skip_profile";

export const profileApprovalScopeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("profile") }).strict(),
  z.object({ kind: z.literal("era"), id: z.string().min(1).max(200) }).strict(),
  z.object({ kind: z.literal("form"), id: z.string().min(1).max(200).optional(),
    state: z.enum(["living", "dead", "zombie", "skeleton", "undead", "other"]),
    excerpt: z.string().max(500).optional() }).strict(),
]);
export type ProfileApprovalScope = z.infer<typeof profileApprovalScopeSchema>;

export function uniqueProfileApprovalScopes(scopes: readonly ProfileApprovalScope[]): ProfileApprovalScope[] {
  return [...new Map(scopes.map(scope => [
    scope.kind === "form" ? JSON.stringify([scope.kind, scope.state, scope.id]) :
      scope.kind === "era" ? JSON.stringify([scope.kind, scope.id]) : scope.kind,
    scope,
  ])).values()];
}

export type ArtworkVisualPreflightEntity = {
  entityId: string;
  name: string;
  originalName?: string;
  type: string;
  state: ArtworkVisualProfileState;
  affectedSceneIds: string[];
  approvalSceneIds?: string[];
  profileId?: string;
  profileRevision?: number;
  policy: "prompt" | "skip";
  missingCreatureForms?: string[];
  approvalScopes?: ProfileApprovalScope[];
};

export type CastReview = { sceneId: string; chapter?: number; summaryId?: string; title: string; slot: number; unavailableIdentity?: boolean };
export type ArtworkSceneIssue = SceneFrameConflict & Pick<CastReview, "sceneId" | "chapter" | "summaryId">;

export type SceneReferenceTask = {
  key: string; entityId: string; name: string; label: string;
  action: "Create profile" | "Create form" | "Generate sheet" | "Review and approve" | "Review evidence";
  detail?: string;
  tab?: "forms" | "eras" | "references";
};

export type ArtworkVisualPreflight = {
  referenceTasks?: SceneReferenceTask[];
  castReviews: CastReview[];
  sceneIssues: ArtworkSceneIssue[];
  ready: boolean;
  entities: ArtworkVisualPreflightEntity[];
  requiresDecision: ArtworkVisualPreflightEntity[];
  fingerprint: string;
};

export function artworkPreflightBlockMessage(preflight: ArtworkVisualPreflight): string {
  if (preflight.sceneIssues.length) {
    return `Fix scene conflicts before generating artwork. ${preflight.sceneIssues.map(issue =>
      `${issue.chapter ? `Chapter ${issue.chapter} · ` : ""}${issue.sceneId} — ${issue.message}`).join(" ")}`;
  }
  if (preflight.castReviews.length) return "Verify the scene cast in Continuity Review → Shared titles.";
  return `Visual Profile Check required before generating artwork: ${preflight.requiresDecision.map(entity => entity.name).join(", ")}`;
}

/** Run the shared Visual Profile gate against an already-selected set of
 * scenes. Summary artwork and chapter artwork use this same classification
 * and the same visually-relevant entity rules. */
export async function inspectArtworkVisualPreflightForScenes(options: {
  root: string;
  slug: string;
  candidates: readonly { id: string; scene: Scene; chapter?: number; summaryId?: string; frameState?: VisualContinuityState; castRequests?: readonly SceneCastRequest[]; replacingPlan?: boolean }[];
  allowUnprofiledEntityIds?: readonly string[];
  includeReferenceTasks?: boolean;
  context?: { bible: Awaited<ReturnType<typeof loadStoryBibleWithCanonicalOverlay>>; visualProfiles: Awaited<ReturnType<typeof loadVisualProfiles>> };
}): Promise<ArtworkVisualPreflight> {
  const [fullBible, fullProfiles] = options.context ? [options.context.bible, options.context.visualProfiles] : await Promise.all([
    loadStoryBibleWithCanonicalOverlay(options.root, options.slug),
    loadVisualProfiles(options.root, options.slug),
  ]);
  const allowed = new Set(options.allowUnprofiledEntityIds ?? []);
  const tasks = new Map<string, SceneReferenceTask>();
  const usable = new Map<string, boolean>();
  const byEntity = new Map<string, ArtworkVisualPreflightEntity>();
  const castReviews: CastReview[] = [];
  const sceneIssues: ArtworkSceneIssue[] = [];
  const [roles, reveals] = await Promise.all([
    loadRoleAssignments(options.root, options.slug), loadIdentityReveals(options.root, options.slug),
  ]);
  const scopes = new Map<string, (scene: Scene) => readonly IdentityReveal[]>();
  async function sceneScope(scene: Scene, chapter?: number, summaryId?: string) {
    if (!reveals.length || (!chapter && !summaryId)) return [];
    const key = summaryId ?? String(chapter);
    let scope = scopes.get(key);
    if (!scope) {
      if (summaryId) {
        const summary = summarySchema.parse(await readJsonIfExists(summaryPath(options.root, options.slug, summaryId)));
        scope = await summaryRevealFrame(options.root, options.slug, summary, reveals, true);
      } else {
        scope = await chapterRevealFrame(options.root, options.slug, chapter!, reveals, true);
      }
      scopes.set(key, scope);
    }
    return scope(scene);
  }
  for (const { id, scene: original, chapter, frameState: inherited, summaryId, castRequests, replacingPlan } of options.candidates) {
    if (original.disabled) continue;
    const hidden = await sceneScope(original, chapter, summaryId);
    const bible = scopeIdentityBible(fullBible, hidden);
    const profiles = hidden.length
      ? Object.fromEntries(Object.entries(fullProfiles).filter(([id, profile]) => !showsHiddenIdentity({ id, profile }, hidden)))
      : fullProfiles;
    const { scene, requests, castFingerprint } = bindSceneRoles(original, bible.canonicalEntities, roles, chapter, summaryId);
    const pending = castRequests ?? requests;
    const frameState = hidden.length ? undefined : castFingerprint ? scopeRoleFrameState(inherited, scene, bible.canonicalEntities) : inherited;
    if (!replacingPlan) sceneIssues.push(...sceneFrameConflicts(scene, bible, profiles, scene.overrides?.appearanceChapter ?? chapter, frameState)
      .map(issue => ({ ...issue, sceneId: original.id, chapter: summaryId ? undefined : chapter, summaryId })));
    if (pending.length && !replacingPlan) {
      castReviews.push(...pending.map(({ title, slot, unavailableIdentity }) => ({ sceneId: original.id, chapter: summaryId ? undefined : chapter, summaryId, title, slot, ...(unavailableIdentity ? { unavailableIdentity } : {}) })));
      if (!options.includeReferenceTasks || pending.some(request => request.unavailableIdentity)) continue;
    }
    const worn = wornSceneItems(scene, bible, profiles, scene.overrides?.appearanceChapter ?? chapter, frameState);
    for (const entity of resolveVisuallyRelevantCanonicalEntities(scene, bible, profiles, chapter, frameState)) {
      if (!shouldUseVisualProfileForEntity(scene, entity)) continue;
      const profile = profiles[entity.id];
      const look = profile && sceneAppearanceLook(scene, profile, scene.overrides?.appearanceChapter ?? chapter);
      const needsLookApproval = look && hasWornLookItems(look, entity.id, worn)
        && (look.status !== "approved" || !profile?.references.some(ref => ref.approved && !ref.provenance?.rejectedAt && look.referenceIds.includes(ref.id)));
      const needsItemSheet = worn.some(item => item.entity.id === entity.id) && profile && !profile.references.some(ref => ref.approved && !ref.provenance?.rejectedAt);
      const policy = entity.visualProfilePolicy?.mode ?? "prompt";
      const groups = (scene.creatureGroups ?? []).filter(group => resolveVisualEntities([group.entity], [entity]).length > 0);
      if (options.includeReferenceTasks && policy !== "skip") {
        const baseReferences = profile?.references.filter(ref => !ref.provenance?.creatureFormId && !ref.provenance?.appearanceEraId).map(ref => ref.id) ?? [];
        const addTask = async (scope: string, label: string, status: string | undefined, ids: readonly string[], tab?: SceneReferenceTask["tab"], evidenceChanged?: boolean) => {
          const key = `${entity.id}:${scope}`;
          if (tasks.has(key)) return;
          let candidate = false;
          let approved = false;
          for (const ref of profile?.references ?? []) {
            if (!ids.includes(ref.id) || ref.provenance?.rejectedAt) continue;
            const refKey = `${entity.id}:${ref.id}`;
            if (!usable.has(refKey)) usable.set(refKey, Boolean(await loadReferenceSheetImage(options.root, options.slug, entity.id, ref)));
            if (!usable.get(refKey)) continue;
            candidate = true;
            approved ||= ref.approved;
          }
          if (approved && status === "approved") {
            if (evidenceChanged) tasks.set(key, { key, entityId: entity.id, name: entity.canonicalName, label,
              action: "Review evidence", detail: "The approved reference remains usable. The source evidence changed.", tab });
            return;
          }
          const action = !profile ? "Create profile" : scope.startsWith("state:") ? "Create form" : candidate ? "Review and approve" : "Generate sheet";
          tasks.set(key, { key, entityId: entity.id, name: entity.canonicalName, label, action, tab });
        };
        if (!profile) await addTask("base", entity.canonicalName, undefined, []);
        else if (groups.length) {
          for (const group of groups) {
            const era = matchingIndividualCreatureEra(profile, entity, group, scene.overrides?.appearanceChapter ?? chapter, scene.overrides?.appearanceEraOverrides?.[entity.id] ?? scene.overrides?.appearanceEraOverrides?.[entity.canonicalName]);
            if (era) {
              await addTask(`era:${era.id}`, era.name, era.status, era.referenceIds, "eras");
              continue;
            }
            const formId = explicitCreatureFormId(group, entity);
            const forms = profile.creatureForms?.filter(form => form.state === group.state && (!formId || form.id === formId)) ?? [];
            const approvedForms = forms.filter(form => form.status === "approved");
            const relevantForms = approvedForms.length ? approvedForms : forms;
            if (relevantForms.length) for (const form of relevantForms) await addTask(`form:${form.id}`, form.name, form.status, form.referenceIds, "forms", form.detectedSource?.needsReview);
            else if (group.state !== "living" || formId) {
              await addTask(`state:${group.state}`, `${entity.canonicalName} · ${group.state}`, undefined, [], "forms");
            } else await addTask("base", entity.canonicalName, profile.status, baseReferences, "references");
          }
        } else if (look) await addTask(`era:${look.id}`, look.name, look.status, look.referenceIds, "eras", look.detectedChange?.needsReview);
        else await addTask("base", entity.canonicalName, profile.status, baseReferences, "references");
      }
      const missingGroups = groups.filter(group => {
        if (matchingIndividualCreatureEra(profile, entity, group, scene.overrides?.appearanceChapter ?? chapter, scene.overrides?.appearanceEraOverrides?.[entity.id] ?? scene.overrides?.appearanceEraOverrides?.[entity.canonicalName])) return false;
        const forms = profile?.creatureForms?.filter(form => form.status === "approved" && form.state === group.state) ?? [];
        const formId = explicitCreatureFormId(group, entity);
        if (formId) return !forms.some(form => form.id === formId);
        return forms.length !== 1 && !(group.state === "living" && forms.length === 0 && !profile?.creatureForms?.some(form => form.state === "living"));
      });
      const location = summaryId ? `Recap · ${original.id} · ` : chapter ? `Chapter ${chapter} · ${original.id} · ` : "";
      const missingForms = missingGroups.map(group => `${location}${group.label} (${group.state})`);
      const approvalScopes: ProfileApprovalScope[] = missingGroups.map(group => ({
        kind: "form", id: explicitCreatureFormId(group, entity), state: group.state, excerpt: group.excerpt || undefined,
      }));
      if (needsLookApproval) approvalScopes.push({ kind: "era", id: look.id });
      if (needsItemSheet || (!approvalScopes.length && profile?.status !== "approved")) approvalScopes.push({ kind: "profile" });
      const state: ArtworkVisualProfileState = profile?.status === "approved" && !missingForms.length && !needsLookApproval && !needsItemSheet
        ? "approved_profile"
        : needsLookApproval ? "draft_profile"
        : policy === "skip"
          ? "skip_profile"
          : profile
            ? "draft_profile"
            : "missing_profile";
      const needsApproval = state === "draft_profile" || state === "missing_profile";
      const previous = byEntity.get(entity.id);
      if (previous) {
        previous.affectedSceneIds.push(id);
        if (needsApproval) previous.approvalSceneIds = [...new Set([...(previous.approvalSceneIds ?? []), id])];
        if (approvalScopes.length) previous.approvalScopes = [...(previous.approvalScopes ?? []), ...approvalScopes];
        if (state === "draft_profile") previous.state = state;
        if (needsLookApproval) previous.name = `${look.name} (approve look and sheet)`;
        if (missingForms.length) previous.missingCreatureForms = [...new Set([...(previous.missingCreatureForms ?? []), ...missingForms])];
      }
      else byEntity.set(entity.id, { entityId: entity.id, name: needsLookApproval ? `${look.name} (approve look and sheet)` : entity.canonicalName, originalName: entity.originalName, type: entity.type, state, affectedSceneIds: [id], ...(needsApproval ? { approvalSceneIds: [id] } : {}), profileId: profile?.id, profileRevision: profile?.revision, policy, ...(approvalScopes.length ? { approvalScopes } : {}), ...(missingForms.length ? { missingCreatureForms: missingForms } : {}) });
    }
  }
  const entities = [...byEntity.values()].map(entity => entity.approvalScopes ? {
    ...entity, approvalScopes: uniqueProfileApprovalScopes(entity.approvalScopes),
  } : entity);
  const requiresDecision = entities.filter((entity) =>
    (entity.state === "missing_profile" || entity.state === "draft_profile") && !allowed.has(entity.entityId),
  );
  return {
    ...(options.includeReferenceTasks ? { referenceTasks: [...tasks.values()] } : {}),
    ready: requiresDecision.length === 0 && castReviews.length === 0 && sceneIssues.length === 0,
    castReviews,
    sceneIssues,
    entities,
    requiresDecision,
    fingerprint: fingerprint({
      candidates: options.candidates.map(({ id }) => id),
      entities: entities.map(({ entityId, state, policy, profileId, profileRevision, affectedSceneIds }) => ({ entityId, state, policy, profileId, profileRevision, affectedSceneIds })),
      allowed: [...allowed].sort(),
      ...(castReviews.length ? { castReviews } : {}),
      ...(sceneIssues.length ? { sceneIssues } : {}),
    }),
  };
}

/** Read-only, zero-cost artwork gate. It deliberately derives visibility from the
 * same scene resolver used by Visual Canon, rather than scanning narration. */
export async function inspectArtworkVisualPreflight(options: {
  includeReferenceTasks?: boolean;
  root: string;
  slug: string;
  chapters: number[];
  replannedChapters?: ReadonlySet<number>;
  sceneId?: string;
  sceneIds?: readonly string[];
  castRequests?: ReadonlyMap<string, readonly SceneCastRequest[]>;
  allowUnprofiledEntityIds?: readonly string[];
}): Promise<ArtworkVisualPreflight> {
  const candidates: Array<{ id: string; scene: Scene; chapter: number; frameState?: VisualContinuityState; castRequests?: readonly SceneCastRequest[]; replacingPlan?: boolean }> = [];
  for (const chapter of options.chapters) {
    const raw = await readJsonIfExists(storyPaths(options.root, options.slug, chapter).scenesManifest);
    if (!raw) continue;
    const replacingPlan = options.replannedChapters?.has(chapter);
    const parsed = sceneManifestSchema.safeParse(raw);
    if (replacingPlan && !parsed.success) continue;
    const manifest = parsed.success ? parsed.data : sceneManifestSchema.parse(raw);
    const requestedIds = options.sceneIds ? new Set(options.sceneIds) : undefined;
    const requested = options.sceneId ? manifest.scenes.filter((scene) => scene.id === options.sceneId) : requestedIds ? manifest.scenes.filter((scene) => requestedIds.has(scene.id)) : manifest.scenes;
    if (options.sceneId && !requested.length) throw new Error(`Scene '${options.sceneId}' was not found in chapter ${chapter}`);
    const scenes = enabledProductionScenes(requested);
    if (!scenes.length) continue;
    const { resolved } = await resolveChapterVisualContinuity({ root: options.root, slug: options.slug, chapter, manifest });
    const states = new Map(resolved.perScene.map(entry => [entry.sceneId, entry.endState]));
    for (const scene of scenes) {
      candidates.push({ id: `${chapter}:${scene.id}`, scene, chapter, replacingPlan, castRequests: options.castRequests?.get(scene.id), frameState: states.get(scene.id) });
    }
  }
  return inspectArtworkVisualPreflightForScenes({ root: options.root, slug: options.slug, candidates, allowUnprofiledEntityIds: options.allowUnprofiledEntityIds, includeReferenceTasks: options.includeReferenceTasks });
}
