import { useEffect, useRef, useState } from "react";
import { inspectVisualCheck, startArtworkReviewAndRepair, startVisualCheck, type ArtworkRepairReview, type VisualCheck, type VisualCheckTarget } from "./visual-workflow.js";
import { VisualWorkflowJob, useVisualWorkflowJob } from "./VisualWorkflowJob.js";

const categories = ["identity", "crowdDiversity", "creatureForm", "count", "signatureFeatures", "composition", "wardrobe", "eyesAndAbilities", "equipment", "injuries", "setting", "spatialContinuity", "anatomy", "actionOwnership"] as const;

function VisualCheckFindings({ check }: { check: VisualCheck }) {
  const evidence = check.recheck;
  return <div><strong>{check.summary}</strong><ul>{categories.map(category => {
    const finding = check[category];
    return finding && <li key={category}><b>{category.replace(/([A-Z])/g, " $1")} · {finding.status.replaceAll("_", " ")}{finding.impact === "advisory" ? " · Advisory" : ""}</b>
      <p>{finding.observation}</p></li>;
  })}</ul><small>{check.provider} / {check.model} · {new Date(check.checkedAt).toLocaleString()}</small>
    {evidence && <details>
      <summary>Initial and focused QA findings</summary>
      {evidence.usedSignatureCrop && <p>The focused review inspected a crop of the disputed signature feature.</p>}
      <ul>{evidence.categories.map(category => <li key={category}>
        <strong>{category.replace(/([A-Z])/g, " $1")}</strong>
        <p>Initial · {evidence.initial[category].status.replaceAll("_", " ")} · {evidence.initial[category].observation}</p>
        <p>Focused · {evidence.focused[category].status.replaceAll("_", " ")} · {evidence.focused[category].observation}</p>
      </li>)}</ul>
    </details>}
  </div>;
}

export function ArtworkVisualCheck({ slug, target, repairDisabled = false, onArtworkChanged, onSelectVersion }: {
  slug: string;
  target: VisualCheckTarget;
  repairDisabled?: boolean;
  onArtworkChanged?: () => void;
  onSelectVersion?: (versionId: string) => void;
}) {
  const [check, setCheck] = useState<VisualCheck | null>(null);
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [config, setConfig] = useState("");
  const [open, setOpen] = useState(false);
  const [sourceFingerprint, setSourceFingerprint] = useState("");
  const [passingScore, setPassingScore] = useState("70");
  const [maxRepairs, setMaxRepairs] = useState(2);
  const sceneKey = `${target.chapter ?? target.summaryId}:${target.sceneId}`;
  const key = `${slug}:${sceneKey}:${target.versionId}`;
  const current = useRef(key);
  current.current = key;

  const inspect = async () => {
    setBusy(true);
    setError("");
    try {
      const result = await inspectVisualCheck(slug, target);
      if (current.current !== key) return;
      setCheck(result.check);
      setStale(result.stale);
      setSourceFingerprint(result.sourceFingerprint);
      setConfig(`${result.provider} / ${result.model}`);
    } catch (error) {
      if (current.current === key) setError(String(error));
    } finally {
      if (current.current === key) setBusy(false);
    }
  };
  const work = useVisualWorkflowJob(slug, `check:${key}`, job => { if (job.result?.check && open) void inspect(); });
  const repair = useVisualWorkflowJob(slug, `review-repair:${sceneKey}`, job => {
    if (job.result?.repairs || job.progress?.repairs || job.progress?.stage === "artwork-repair") onArtworkChanged?.();
    if (job.result?.attempts?.length && open) void inspect();
  });
  const outcome = repair.job?.result as ArtworkRepairReview | undefined;
  useEffect(() => {
    setCheck(null);
    setStale(false);
    setError("");
    setSourceFingerprint("");
    if (open) void inspect();
  }, [key, open]);

  const working = busy || work.active || repair.active;
  const score = Number(passingScore);
  const scoreValid = Number.isInteger(score) && score >= 1 && score <= 100;
  const runCheck = async (force = false) => {
    setBusy(true);
    setError("");
    try { work.track(await startVisualCheck(slug, target, force)); }
    catch (error) { setError(String(error)); }
    finally { setBusy(false); }
  };
  const runRepair = async () => {
    setBusy(true);
    setError("");
    try { repair.track(await startArtworkReviewAndRepair(slug, target, sourceFingerprint, score, maxRepairs)); }
    catch (error) { setError(String(error)); }
    finally { setBusy(false); }
  };

  return <details className="visual-workflow-panel" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>AI visual review and repair</summary>
    <p>Checks cast identity, including crowd duplicates, and compares the image with the saved scene and visual references{config && ` using ${config}`}.</p>
    <button type="button" className="button" disabled={working} onClick={() => void runCheck()}>{work.active ? "Checking…" : check && !stale ? "Reuse current check" : "Run AI visual check"}</button>
    {check && <button type="button" className="button" disabled={working} onClick={() => void runCheck(true)}>Run a fresh paid check</button>}
    {target.versionId && <fieldset disabled={working || repairDisabled}>
      <legend>Review and repair this version</legend>
      <div className="scene-fields two">
        <label className="field"><span>Passing score</span><input type="number" min="1" max="100" step="1" value={passingScore} onChange={event => setPassingScore(event.target.value)} /></label>
        <label className="field"><span>Maximum repair image requests</span><select value={maxRepairs} onChange={event => setMaxRepairs(Number(event.target.value))}>
          <option value={1}>1 repair</option><option value={2}>2 repairs</option><option value={3}>3 repairs</option>
        </select></label>
      </div>
      <p>Uses up to {(maxRepairs + 1) * 2} AI reviews including focused rechecks, and {maxRepairs} repair image requests. An unresolved identity or count requires review.</p>
      {repairDisabled && <p>Save scene edits or enable the scene before running repairs.</p>}
      <button type="button" className="button primary" disabled={!sourceFingerprint || !scoreValid} onClick={() => void runRepair()}>{repair.active ? "Reviewing and repairing…" : "Review and repair artwork"}</button>
    </fieldset>}
    {error && <p role="alert">{error}</p>}
    {stale && <p role="status">This check predates changes to the artwork or review inputs. Run it again to review the current design.</p>}
    {check && <VisualCheckFindings check={check} />}
    {outcome && <section aria-label="Artwork repair results">
      <p role="status">{{
        passed: "AI review passed. Compare the result and approve the version you want to use.",
        review_required: "Needs your review. The score is below the pass criteria and the AI found no confirmed defect to repair.",
        limit_reached: "Repair limit reached. Review the saved attempts and remaining findings.",
        paused: "Review paused. Completed attempts are available below.",
      }[outcome.outcome]}</p>
      {outcome.attempts.map(attempt => <details key={attempt.versionId}>
        <summary>v{attempt.versionNumber} · {attempt.score}/100 · target {outcome.passingScore}</summary>
        {onSelectVersion && <button type="button" className="button" onClick={() => onSelectVersion(attempt.versionId)}>View v{attempt.versionNumber}</button>}
        <VisualCheckFindings check={attempt.check} />
      </details>)}
    </section>}
    <VisualWorkflowJob job={work.job} error={work.error} />
    <VisualWorkflowJob job={repair.job} error={repair.error} />
  </details>;
}
