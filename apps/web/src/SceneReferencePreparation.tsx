import { useEffect, useRef, useState } from "react";
import { post } from "./api.js";
import { VisualProfileModal } from "./VisualProfileModal.js";
import type { ArtworkVisualPreflight, SceneReferenceTask } from "../../../src/visual-canon/preflight.js";

export type SceneReferenceReport = Pick<ArtworkVisualPreflight, "ready" | "requiresDecision" | "castReviews" | "sceneIssues"> & { tasks: SceneReferenceTask[] };

export function SceneReferencePreparation({ slug, from, to, disabled, onReport }: {
  slug: string; from: number; to: number; disabled: boolean; onReport?: (report: SceneReferenceReport | undefined) => void;
}) {
  const [report, setReport] = useState<SceneReferenceReport>();
  const [target, setTarget] = useState<SceneReferenceTask>();
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState("");
  const request = useRef(0);
  useEffect(() => () => { request.current++; }, []);
  const check = async () => {
    const ticket = ++request.current;
    setChecking(true);
    setError("");
    try {
      const next = await post<SceneReferenceReport>(`/stories/${slug}/artwork/reference-tasks`, { from, to });
      if (ticket === request.current) { setReport(next); onReport?.(next); }
    } catch (cause) {
      if (ticket === request.current) {
        setReport(undefined);
        onReport?.(undefined);
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    } finally { if (ticket === request.current) setChecking(false); }
  };

  useEffect(() => {
    if (!report || disabled || checking || target) return;
    const refresh = () => { void check(); };
    const refreshProfiles = (event: Event) => {
      if ((event as CustomEvent<string>).detail === slug) refresh();
    };
    window.addEventListener("focus", refresh);
    window.addEventListener("visual-profiles:changed", refreshProfiles);
    return () => {
      window.removeEventListener("focus", refresh);
      window.removeEventListener("visual-profiles:changed", refreshProfiles);
    };
  }, [slug, from, to, report, disabled, checking, target]);

  return <section className="scene-reference-prep" aria-label="Reference preparation">
    <header>
      <div><h3>Reference preparation</h3><small>Check saved scenes for missing or unapproved visual references and cast names that need verification.</small></div>
      <button type="button" className="button" disabled={disabled || checking} onClick={() => void check()}>
        {checking ? "Checking…" : report ? "Recheck references" : "Check references"}
      </button>
    </header>
    {error && <p role="alert" className="scene-error">{error}</p>}
    {!checking && report && !report.tasks.length && !report.castReviews.length && !report.sceneIssues?.length && !report.requiresDecision?.length && <p role="status">No reference work found for the saved scenes in this selection.</p>}
    {report && report.castReviews.length > 0 && <p>
      {report.castReviews.length} cast {report.castReviews.length === 1 ? "entry needs" : "entries need"} verification.{" "}
      <a href={`/stories/${slug}/continuity?titleReview=1`}>Review shared titles</a>
    </p>}
    {report?.sceneIssues?.length ? <ul>{report.sceneIssues.map(issue => <li key={`${issue.chapter}:${issue.sceneId}:${issue.message}`}>Chapter {issue.chapter} · {issue.sceneId} · {issue.message}</li>)}</ul> : null}
    {report?.requiresDecision?.length ? <p role="status">Artwork approval needed for {report.requiresDecision.map(entity => entity.name).join(", ")}.</p> : null}
    {report && report.tasks.length > 0 && <ul className="scene-reference-tasks">
      {report.tasks.map(task => <li key={task.key}>
        <div><strong>{task.label}</strong>{task.label !== task.name && <small>{task.name}</small>}{task.detail && <small>{task.detail}</small>}</div>
        <button type="button" className="button" disabled={disabled || checking} onClick={() => setTarget(task)}>{task.action}</button>
      </li>)}
    </ul>}
    {target && <VisualProfileModal slug={slug} entityId={target.entityId} entityName={target.name} initialTab={target.tab}
      onClose={() => { setTarget(undefined); void check(); }} />}
  </section>;
}
