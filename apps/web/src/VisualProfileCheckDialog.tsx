import { useEffect, useState } from "react";
import { put } from "./api.js";
import { VisualProfileModal } from "./VisualProfileModal.js";
import type { ArtworkSceneIssue } from "../../../src/visual-canon/preflight.js";

export type VisualPreflightEntity = { entityId: string; name: string; originalName?: string; type: string; state: "missing_profile" | "draft_profile" | "approved_profile" | "skip_profile"; affectedSceneIds: string[]; missingCreatureForms?: string[] };
export type VisualPreflightReport = { ready: boolean; entities: VisualPreflightEntity[]; requiresDecision: VisualPreflightEntity[]; fingerprint: string; castReviews?: { sceneId: string; chapter?: number; summaryId?: string; title: string; slot: number }[]; sceneIssues?: ArtworkSceneIssue[] };

export function VisualProfileCheckDialog(props: {
  slug: string;
  report: VisualPreflightReport;
  oneTimeEntityIds: string[];
  onOneTimeEntityIds: (ids: string[] | ((current: string[]) => string[])) => void;
  onCancel: () => void;
  onContinue: () => void;
  onRefresh: () => Promise<void>;
  onError: (error: unknown) => void;
}) {
  const [activeProfile, setActiveProfile] = useState<VisualPreflightEntity>();
  const [savingPolicy, setSavingPolicy] = useState<string>();
  const [refreshing, setRefreshing] = useState(false);
  useEffect(() => {
    if (activeProfile) return;
    let active = true;
    const refresh = () => {
      if (document.visibilityState !== "visible") return;
      setRefreshing(true);
      void props.onRefresh().finally(() => { if (active) setRefreshing(false); });
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => { active = false; window.removeEventListener("focus", refresh); document.removeEventListener("visibilitychange", refresh); };
  }, [activeProfile, props.onRefresh]);
  const toggleOneTime = (id: string) => props.onOneTimeEntityIds((current) => current.includes(id) ? current.filter((item) => item !== id) : [...current, id]);
  const persistSkip = async (id: string) => {
    try { setSavingPolicy(id); await put(`/stories/${props.slug}/visual-profiles/${id}/policy`, { mode: "skip" }); props.onRefresh(); }
    catch (error) { props.onError(error); }
    finally { setSavingPolicy(undefined); }
  };
  const castReviews = props.report.castReviews ?? [];
  const sceneIssues = props.report.sceneIssues ?? [];
  return <>
    {!activeProfile && <div className="visual-preflight-backdrop" role="presentation">
      <section className="visual-preflight-modal" role="dialog" aria-modal="true" aria-labelledby="visual-profile-check-title">
        <header><div><span className="eyebrow">Artwork gate · no provider calls yet</span><h3 id="visual-profile-check-title">{sceneIssues.length ? "Artwork preflight" : "Visual Profile Check"}</h3></div><button type="button" className="button" onClick={props.onCancel}>Cancel</button></header>
        <div className="visual-preflight-body">
          {(castReviews.length > 0 || sceneIssues.length > 0) && <div className="visual-preflight-blockers">
            {sceneIssues.length > 0 && <section>
              <h4>Scene edits required</h4>
              <ul>{sceneIssues.map(issue => <li key={`${issue.chapter ?? issue.summaryId}:${issue.sceneId}:${issue.message}`}>
                {issue.chapter ? `Chapter ${issue.chapter}` : "Recap"} · {issue.sceneId} · {issue.message}
              </li>)}</ul>
            </section>}
            {castReviews.length > 0 && <section>
              <h4>Cast verification required</h4>
              <ul>{castReviews.map(review => <li key={`${review.chapter ?? review.summaryId}:${review.sceneId}:${review.slot}`}>
                {review.chapter ? `Chapter ${review.chapter}` : "Recap"} · {review.sceneId} · {review.title} · Cast member {review.slot + 1}
              </li>)}</ul>
            </section>}
            <div className="visual-preflight-review-actions">
              {castReviews.length > 0 && <a className="button" href={`/stories/${props.slug}/continuity?titleReview=1`} target="_blank" rel="noreferrer">Review shared titles</a>}
            <button type="button" className="button" disabled={refreshing} onClick={() => {
              setRefreshing(true);
              void props.onRefresh().catch(props.onError).finally(() => setRefreshing(false));
            }}>{refreshing ? "Refreshing…" : "Refresh preflight"}</button>
            </div>
          </div>}
          {props.report.requiresDecision.length > 0 && <p>Review the Visual Profiles or choose an available fallback.</p>}
          {props.report.requiresDecision.length ? <div className="visual-preflight-list">
            {props.report.requiresDecision.map((entity) => {
              const oneTime = props.oneTimeEntityIds.includes(entity.entityId);
              return <article key={entity.entityId} className="visual-preflight-entity"><div><span className="visual-preflight-type">{entity.type}</span><h4>{entity.name}{entity.originalName ? ` · ${entity.originalName}` : ""}</h4><small>{entity.missingCreatureForms?.length ? "Creature forms need review" : entity.state === "draft_profile" ? "Draft Visual Profile" : "No Visual Profile"} · {entity.affectedSceneIds.length} candidate scene{entity.affectedSceneIds.length === 1 ? "" : "s"}</small>
                {entity.missingCreatureForms?.length ? <details className="visual-preflight-form-details">
                  <summary>See affected creature groups</summary>
                  <ul>{entity.missingCreatureForms.map(form => <li key={form}>{form}</li>)}</ul>
                </details> : null}</div><div className="visual-preflight-actions"><button type="button" className="button" onClick={() => setActiveProfile(entity)}>{entity.state === "missing_profile" ? "Create Visual Profile" : entity.missingCreatureForms?.length ? "Review creature forms" : "Review / approve profile"}</button><button type="button" className={oneTime ? "button active" : "button"} aria-pressed={oneTime} onClick={() => toggleOneTime(entity.entityId)}>{oneTime ? "Will use fallback" : "Generate without profile"}</button><button type="button" className="button subtle-warning" disabled={savingPolicy === entity.entityId} onClick={() => void persistSkip(entity.entityId)}>{savingPolicy === entity.entityId ? "Saving…" : "Always use fallback"}</button></div></article>;
            })}
          </div> : props.report.ready && <p className="visual-preflight-ready">The artwork preflight is ready.</p>}
        </div>
        <footer>{props.report.requiresDecision.length > 0 && <small>“Generate without profile” applies only to this request. “Always use fallback” can be reset in the entity’s Visual Profile.</small>}<button type="button" className="button primary" disabled={refreshing || sceneIssues.length > 0 || castReviews.length > 0 || props.report.requiresDecision.some((entity) => !props.oneTimeEntityIds.includes(entity.entityId))} onClick={props.onContinue}>Continue generation</button></footer>
      </section>
    </div>}
    {activeProfile && <VisualProfileModal slug={props.slug} entityId={activeProfile.entityId} entityName={activeProfile.name} initialTab={activeProfile.state === "draft_profile" && activeProfile.missingCreatureForms?.length ? "forms" : undefined} onClose={() => { setActiveProfile(undefined); void props.onRefresh(); }} onUpdated={props.onRefresh} />}
  </>;
}
