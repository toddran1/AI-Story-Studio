import { useEffect, useRef, useState } from "react";
import { isTerminalJob, post, put, type Job } from "./api.js";
import { VisualProfileModal } from "./VisualProfileModal.js";
import { watchJob } from "./job-watch.js";
import type { ArtworkSceneIssue, ProfileApprovalScope } from "../../../src/visual-canon/preflight.js";

export type VisualPreflightEntity = { entityId: string; name: string; originalName?: string; type: string; state: "missing_profile" | "draft_profile" | "approved_profile" | "skip_profile"; affectedSceneIds: string[]; approvalSceneIds?: string[]; missingCreatureForms?: string[]; approvalScopes?: ProfileApprovalScope[] };
export type VisualPreflightReport = { ready: boolean; entities: VisualPreflightEntity[]; requiresDecision: VisualPreflightEntity[]; fingerprint: string; castReviews?: { sceneId: string; chapter?: number; summaryId?: string; title: string; slot: number; unavailableIdentity?: boolean }[]; sceneIssues?: ArtworkSceneIssue[] };

export function VisualProfileCheckDialog(props: {
  slug: string;
  notice?: string;
  continueLabel?: string;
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
  const [selectedEntityIds, setSelectedEntityIds] = useState<string[]>([]);
  const [automatic, setAutomatic] = useState(false);
  const [automaticMessage, setAutomaticMessage] = useState("");
  const [automaticErrors, setAutomaticErrors] = useState<string[]>([]);
  const stopWatching = useRef<() => void>(undefined);
  useEffect(() => () => stopWatching.current?.(), []);
  const selectedEntities = props.report.requiresDecision.filter(entity => selectedEntityIds.includes(entity.entityId));
  const approvalBusy = automatic || refreshing || Boolean(savingPolicy);
  useEffect(() => {
    const pending = new Set(props.report.requiresDecision.map(entity => entity.entityId));
    setSelectedEntityIds(current => current.every(id => pending.has(id)) ? current : current.filter(id => pending.has(id)));
  }, [props.report.requiresDecision]);

  const autoApprove = async (entities: VisualPreflightEntity[]) => {
    if (approvalBusy || !entities.length) return;
    const count = entities.length;
    if (!window.confirm(`Generate missing profiles and sheets and automatically approve them for ${count === 1 ? entities[0]?.name : `${count} entities: ${entities.map(entity => entity.name).join(", ")}`}? This may use paid text and image calls.`)) return;
    setAutomatic(true);
    setAutomaticErrors([]);
    setAutomaticMessage("Preparing visual profiles…");
    try {
      const job = await post<Job>(`/stories/${props.slug}/jobs/visual-profile-auto-approval`, entities.map(entity => ({
        entityId: entity.entityId, scopes: entity.approvalScopes?.length ? entity.approvalScopes : [{ kind: "profile" }],
      })));
      stopWatching.current = watchJob(job.id, async next => {
        if (!isTerminalJob(next)) {
          if (next.progress?.label) setAutomaticMessage(`Preparing ${next.progress.label}…`);
          return;
        }
        const outcomes: Array<{ label: string; error?: string }> = next.result?.outcomes ?? [];
        const errors = outcomes.flatMap(item => item.error ? [`${item.label}: ${item.error}`] : []);
        if (next.status === "failed") errors.push(next.error ?? "Automatic approval failed.");
        setAutomaticErrors(errors);
        const completed = outcomes.filter(item => !item.error).length;
        setAutomaticMessage(`${completed} profile or form ${completed === 1 ? "entry approved" : "entries approved"}.`);
        try { await props.onRefresh(); }
        catch (error) { props.onError(error); }
        finally { setAutomatic(false); }
      }, props.onError);
    } catch (error) {
      setAutomatic(false);
      setAutomaticMessage("");
      props.onError(error);
    }
  };
  useEffect(() => {
    if (activeProfile || automatic) return;
    let active = true;
    const refresh = () => {
      if (document.visibilityState !== "visible") return;
      setRefreshing(true);
      void props.onRefresh().finally(() => { if (active) setRefreshing(false); });
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => { active = false; window.removeEventListener("focus", refresh); document.removeEventListener("visibilitychange", refresh); };
  }, [activeProfile, automatic, props.onRefresh]);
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
        <header><div><span className="eyebrow">Artwork gate · no provider calls yet</span><h3 id="visual-profile-check-title">{sceneIssues.length ? "Artwork preflight" : "Visual Profile Check"}</h3></div><button type="button" className="button" disabled={automatic} onClick={props.onCancel}>Cancel</button></header>
        <div className="visual-preflight-body">
          {props.notice && <p>{props.notice}</p>}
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
                {review.chapter ? `Chapter ${review.chapter}` : "Recap"} · {review.sceneId} · {review.title} · Cast member {review.slot + 1}{review.unavailableIdentity ? " · Linked character unavailable" : ""}
              </li>)}</ul>
            </section>}
            <div className="visual-preflight-review-actions">
              {castReviews.length > 0 && <a className="button" href={`/stories/${props.slug}/continuity?titleReview=1`} target="_blank" rel="noreferrer">Review shared titles</a>}
            <button type="button" className="button" disabled={refreshing || automatic} onClick={() => {
              setRefreshing(true);
              void props.onRefresh().catch(props.onError).finally(() => setRefreshing(false));
            }}>{refreshing ? "Refreshing…" : "Refresh preflight"}</button>
            </div>
          </div>}
          {props.report.requiresDecision.length > 0 && <div className="visual-preflight-auto">
            <p>Select the profiles you want to generate and approve together.</p>
            <div className="visual-preflight-actions">
              <button type="button" className="button primary" disabled={approvalBusy || !selectedEntities.length}
                onClick={() => void autoApprove(selectedEntities)}>Auto-generate & approve selected ({selectedEntities.length})</button>
              <button type="button" className="button" disabled={approvalBusy}
                onClick={() => void autoApprove(props.report.requiresDecision)}>Auto-generate & approve all</button>
            </div>
          </div>}
          {automaticMessage && <p role="status">{automaticMessage}</p>}
          {automaticErrors.length > 0 && <ul className="visual-preflight-blockers" aria-label="Automatic approval issues">
            {automaticErrors.map((error, index) => <li key={index}>{error}</li>)}
          </ul>}
          {props.report.requiresDecision.length ? <div className="visual-preflight-list">
            {props.report.requiresDecision.map((entity) => {
              const pendingCount = entity.approvalSceneIds?.length ?? entity.affectedSceneIds.length;
              const missingStates = [...new Set((entity.approvalScopes ?? []).flatMap(scope => scope.kind === "form" ? [scope.state] : []))];
              const oneTime = props.oneTimeEntityIds.includes(entity.entityId);
              return <article key={entity.entityId} className="visual-preflight-entity"><div><span className="visual-preflight-type">{entity.type}</span><h4><label className="visual-preflight-selection">
                <input type="checkbox" aria-label={`Select ${entity.name} for automatic approval`}
                  checked={selectedEntityIds.includes(entity.entityId)} disabled={approvalBusy}
                  onChange={event => {
                    const checked = event.target.checked;
                    setSelectedEntityIds(current => checked ? [...current, entity.entityId] : current.filter(id => id !== entity.entityId));
                  }} />
                <span>{entity.name}{entity.originalName ? ` · ${entity.originalName}` : ""}</span>
              </label></h4><small>{entity.missingCreatureForms?.length ? missingStates.length ? `Form approval needed for ${missingStates.join(", ")}` : "Creature forms need review" : entity.state === "draft_profile" ? "Draft Visual Profile" : "No Visual Profile"} · {pendingCount} scene{pendingCount === 1 ? "" : "s"} need{pendingCount === 1 ? "s" : ""} approval</small>
                {entity.missingCreatureForms?.length ? <details className="visual-preflight-form-details">
                  <summary>See creature groups awaiting approval</summary>
                  <ul>{entity.missingCreatureForms.map(form => <li key={form}>{form}</li>)}</ul>
                </details> : null}</div><div className="visual-preflight-actions">
                <button type="button" className="button" disabled={automatic || refreshing || Boolean(savingPolicy)} onClick={() => void autoApprove([entity])}>Auto-generate & approve</button>
                <button type="button" className="button" disabled={automatic} onClick={() => setActiveProfile(entity)}>{entity.state === "missing_profile" ? "Create Visual Profile" : entity.missingCreatureForms?.length ? "Review creature forms" : "Review / approve profile"}</button><button type="button" className={oneTime ? "button active" : "button"} disabled={automatic} aria-pressed={oneTime} onClick={() => toggleOneTime(entity.entityId)}>{oneTime ? "Will use fallback" : "Generate without profile"}</button><button type="button" className="button subtle-warning" disabled={automatic || savingPolicy === entity.entityId} onClick={() => void persistSkip(entity.entityId)}>{savingPolicy === entity.entityId ? "Saving…" : "Always use fallback"}</button></div></article>;
            })}
          </div> : props.report.ready && <p className="visual-preflight-ready">The artwork preflight is ready.</p>}
        </div>
        <footer>{props.report.requiresDecision.length > 0 && <small>“Generate without profile” applies only to this request. “Always use fallback” can be reset in the entity’s Visual Profile.</small>}<button type="button" className="button primary" disabled={automatic || refreshing || sceneIssues.length > 0 || castReviews.length > 0 || props.report.requiresDecision.some((entity) => !props.oneTimeEntityIds.includes(entity.entityId))} onClick={props.onContinue}>{props.continueLabel ?? "Continue generation"}</button></footer>
      </section>
    </div>}
    {activeProfile && <VisualProfileModal slug={props.slug} entityId={activeProfile.entityId} entityName={activeProfile.name} initialTab={activeProfile.state === "draft_profile" && activeProfile.missingCreatureForms?.length ? "forms" : undefined} onClose={() => { setActiveProfile(undefined); void props.onRefresh(); }} onUpdated={props.onRefresh} />}
  </>;
}
