import type { QueuedOpenAiMode } from "../../../src/llm/openai/queued-processing.js";
import { useEffect, useRef, useState } from "react";
import { formatChapterSelection, parseChapterSelection } from "../../../src/batch/range.js";
import { BATCH_STAGES, STAGE_SELECTION_PRESETS, type BatchStage } from "../../../src/studio/stage-selection.js";
import type { StageExecutionBatchPlan, StageExecutionMode } from "../../../src/studio/stage-execution.js";
import { api, post, type Job } from "./api.js";
import { useVideoArtworkReview } from "./VideoArtworkReview.js";
import { VisualProfileCheckDialog, type VisualPreflightReport } from "./VisualProfileCheckDialog.js";
import { pretty } from "./format.js";

type WatchJob = (id: string, onUpdate: (job: Job) => void | Promise<void>, onError: (error: unknown) => void) => () => void;
type Props = {
  slug: string;
  selectedChapters: number[];
  onSelectionChange: (chapters: number[]) => void;
  onSelectVisible: () => void;
  onSelectMatching: () => void;
  onSelectAll: () => void;
  onJob: (job: Job) => void;
  watchJob: WatchJob;
};

const stageGroups: Array<{ label: string; stages: BatchStage[] }> = [
  { label: "Text", stages: ["translation", "narration", "qa", "storyBible", "continuity"] },
  { label: "Audio", stages: ["tts", "audioMastering", "alignment", "subtitles"] },
  { label: "Visual", stages: ["scenePlanning", "artwork", "video"] },
];
const presetLabels: Record<keyof typeof STAGE_SELECTION_PRESETS, string> = { coreText: "Context", narrationQa: "Narration + QA", audio: "Audio", visuals: "Visuals" };

export function toggleStageSelection(current: readonly BatchStage[], stage: BatchStage): BatchStage[] {
  return current.includes(stage) ? current.filter((item) => item !== stage) : BATCH_STAGES.filter((item) => item === stage || current.includes(item));
}
export function applyStagePreset(key: keyof typeof STAGE_SELECTION_PRESETS): BatchStage[] { return [...STAGE_SELECTION_PRESETS[key]]; }

export function BatchProcessingPanel(props: Props) {
  const { checkArtwork, artworkDialog } = useVideoArtworkReview(props.slug);
  const [expression, setExpression] = useState(() => formatChapterSelection(props.selectedChapters));
  const [editingExpression, setEditingExpression] = useState(false);
  // Dispatch is deliberately opt-in: no stage is selected until the operator chooses it.
  const [stages, setStages] = useState<BatchStage[]>([]);
  const [openAiProcessing, setOpenAiProcessing] = useState<QueuedOpenAiMode>("standard");
  const [mode, setMode] = useState<StageExecutionMode>("selected");
  const [force, setForce] = useState(false);
  const [continueOnError, setContinueOnError] = useState(false);
  const [preview, setPreview] = useState<StageExecutionBatchPlan>();
  const [error, setError] = useState("");
  const [planning, setPlanning] = useState(false);
  const [running, setRunning] = useState(false);
  const [profileReport, setProfileReport] = useState<VisualPreflightReport>();
  const [oneTimeEntityIds, setOneTimeEntityIds] = useState<string[]>([]);
  const [activeJob, setActiveJob] = useState<Job>();
  const [activeOperationCount, setActiveOperationCount] = useState(0);
  const [result, setResult] = useState<any>();
  const watcher = useRef<(() => void) | undefined>(undefined);
  const selectionKey = JSON.stringify({ slug: props.slug, chapters: props.selectedChapters, stages, mode, force, continueOnError, ...(openAiProcessing === "standard" ? {} : { openAiProcessing }) });
  const currentSelection = useRef(selectionKey); currentSelection.current = selectionKey;
  const previewRequest = useRef(0), latestRun = useRef("");
  const previewAbort = useRef<AbortController>();

  useEffect(() => () => { watcher.current?.(); previewRequest.current++; previewAbort.current?.abort(); }, []);
  useEffect(() => { if (!editingExpression) setExpression(formatChapterSelection(props.selectedChapters)); }, [props.selectedChapters, editingExpression]);
  useEffect(() => { previewRequest.current++; previewAbort.current?.abort(); previewAbort.current = undefined; setPlanning(false); setPreview(undefined); setResult(undefined); setProfileReport(undefined); setOneTimeEntityIds([]); }, [selectionKey]);

  const updateExpression = (value: string) => {
    setExpression(value); setPreview(undefined); setResult(undefined);
    try { const chapters = parseChapterSelection(value); setError(""); props.onSelectionChange(chapters); }
    catch (value) { setError(value instanceof Error ? value.message : String(value)); }
  };
  const chooseChapters = (action: () => void) => { setEditingExpression(false); setError(""); action(); };
  const request = () => ({ chapters: props.selectedChapters, stages, mode, force, continueOnError, ...(openAiProcessing === "standard" ? {} : { openAiProcessing }) });
  const cancelPreview = () => { previewRequest.current++; previewAbort.current?.abort(); previewAbort.current = undefined; setPlanning(false); setPreview(undefined); setError(""); };
  const createPreview = async () => {
    previewAbort.current?.abort();
    const key = selectionKey, ticket = ++previewRequest.current, controller = new AbortController();
    previewAbort.current = controller;
    const current = () => key === currentSelection.current && ticket === previewRequest.current;
    setPlanning(true); setError(""); setResult(undefined);
    try {
      if (stages.includes("video") && !stages.includes("artwork") && mode === "selected") {
        const review = await checkArtwork({ chapters: props.selectedChapters });
        if (!current() || !review.proceed) return;
      }
    } catch (value) {
      if (current()) setError(value instanceof Error ? value.message : String(value));
      return;
    } finally {
      if (current()) setPlanning(false);
    }
    const timeout = setTimeout(() => {
      if (!current()) return;
      previewRequest.current++; controller.abort(); previewAbort.current = undefined;
      setPlanning(false); setPreview(undefined); setError("The execution preview timed out. Running jobs are unaffected. Try Preview execution again.");
    }, 60_000);
    try {
      setPlanning(true); setError(""); setResult(undefined);
      const next = await api<StageExecutionBatchPlan>(`/stories/${props.slug}/stages/plan`, { method: "POST", body: JSON.stringify({ ...request(), dryRun: true }), signal: controller.signal });
      if (current()) setPreview(next);
    } catch (value) { if (current()) { setPreview(undefined); setError(value instanceof Error ? value.message : String(value)); } }
    finally { clearTimeout(timeout); if (current()) { setPlanning(false); previewAbort.current = undefined; } }
  };
  const artworkChapters = preview?.chapters.filter(chapter => chapter.runStages?.includes("artwork")) ?? [];
  const hasArtworkCheckpoint = artworkChapters.length > 0 && Boolean(preview?.chapters.some(chapter => chapter.runStages.includes("scenePlanning")));
  const fetchProfiles = () => post<VisualPreflightReport>(`/stories/${props.slug}/stages/artwork-preflight`, {
    chapters: artworkChapters.map(chapter => chapter.chapter),
  });
  const refreshProfiles = async () => {
    try {
      const report = await fetchProfiles();
      if (currentSelection.current === selectionKey) setProfileReport(current => current ? report : current);
    } catch (value) {
      if (currentSelection.current === selectionKey) setError(value instanceof Error ? value.message : String(value));
    }
  };
  const run = async (acceptedEntityIds?: string[]) => {
    if (!preview) return;
    try {
      setRunning(true); setError(""); setResult(undefined);
      if (artworkChapters.length && !hasArtworkCheckpoint && !acceptedEntityIds) {
        const report = await fetchProfiles();
        if (currentSelection.current === selectionKey) setProfileReport(report);
        setRunning(false);
        return;
      }
      setProfileReport(undefined);
      if (stages.includes("video") && (stages.includes("artwork") || mode === "prerequisites")) {
        const chapters = preview.chapters.filter(chapter => chapter.runStages?.includes("video") && !chapter.runStages.includes("artwork")).map(chapter => chapter.chapter);
        if (chapters.length && !(await checkArtwork({ chapters })).proceed) {
          setRunning(false);
          return;
        }
      }
      if (currentSelection.current !== selectionKey) { setRunning(false); return; }
      const job = await post<Job>(`/stories/${props.slug}/stages/run`, {
        ...request(), expectedPlanFingerprint: preview.fingerprint,
        ...(acceptedEntityIds?.length ? { allowUnprofiledEntityIds: acceptedEntityIds } : {}),
      });
      props.onJob(job); setRunning(false); setActiveJob(job); setActiveOperationCount(preview.summary.operationCount); latestRun.current = job.id; watcher.current?.();
      watcher.current = props.watchJob(job.id, (next) => {
        props.onJob(next); if (latestRun.current !== next.id) return; setActiveJob(next);
        if (["completed", "failed", "paused", "cancelled"].includes(next.status)) {
          setActiveJob(undefined);
          if (currentSelection.current === selectionKey) {
            setResult(next.result); setPreview(undefined);
            if (next.status === "failed") setError(next.error ?? "Stage execution failed");
          }
        }
      }, (value) => { if (latestRun.current === job.id && currentSelection.current === selectionKey) setError(value instanceof Error ? value.message : String(value)); });
    } catch (value) { setRunning(false); if (currentSelection.current === selectionKey) setError(value instanceof Error ? value.message : String(value)); }
  };
  let expressionValid = true; try { parseChapterSelection(expression); } catch { expressionValid = false; }
  const canPreview = props.selectedChapters.length > 0 && stages.length > 0 && expressionValid && !planning && !running;
  const canRun = Boolean(preview && preview.summary.operationCount > 0 && preview.summary.blockedOperations === 0 && !planning && !running && !profileReport);

  return <section className="batch-workspace" aria-labelledby="batch-workspace-title">
    {artworkDialog}
    <header className="batch-workspace-header">
      <div>
        <span className="eyebrow">Batch processing</span>
        <h3 id="batch-workspace-title">Chapter Dispatch</h3>
        <p>Choose exact chapters and the stages to run for them. A preview is required before any provider work begins.</p>
      </div>
      <div className="batch-count"><b>{props.selectedChapters.length}</b><span>chapters selected</span></div>
    </header>
    <div className="batch-steps">
      <section className="batch-step-block" aria-label="Chapters">
        <div className="batch-step"><span>01</span><div><b>Chapters</b><small>Comma-separated numbers and ranges</small></div><span className="batch-step-result">{props.selectedChapters.length} chapter{props.selectedChapters.length === 1 ? "" : "s"} selected</span></div>
        <label className="chapter-expression"><span className="sr-only">Chapter expression</span><input value={expression} placeholder="5, 10, 13, 40-50" onFocus={() => setEditingExpression(true)} onBlur={() => { setEditingExpression(false); if (!error) setExpression(formatChapterSelection(props.selectedChapters)); }} onChange={(event) => updateExpression(event.target.value)} /></label>
        <div className="selection-shortcuts"><button type="button" onClick={() => chooseChapters(props.onSelectVisible)}>Visible page</button><button type="button" onClick={() => chooseChapters(props.onSelectMatching)}>Matching filter</button><button type="button" onClick={() => chooseChapters(props.onSelectAll)}>All chapters</button><button type="button" onClick={() => chooseChapters(() => props.onSelectionChange([]))}>Clear</button></div>
      </section>
      <section className="batch-step-block" aria-label="Stages">
        <div className="batch-step"><span>02</span><div><b>Stages</b><small>Select one or more outputs</small></div><span className="batch-step-result">{stages.length} stage{stages.length === 1 ? "" : "s"} selected</span></div>
        <div className="stage-presets" aria-label="Quick select">
          {(Object.keys(STAGE_SELECTION_PRESETS) as Array<keyof typeof STAGE_SELECTION_PRESETS>).map((key) => <button type="button" key={key} onClick={() => setStages(applyStagePreset(key))}>{presetLabels[key]}</button>)}
          <button type="button" onClick={() => setStages([])}>Clear</button>
        </div>
        {stages.length === 1 && stages[0] === "storyBible" && <p className="quiet-note">Story Bible only reads imported chapter text and skips translation, narration, and QA.</p>}
        <div className="stage-groups">
          {stageGroups.map((group) => <fieldset className="stage-group" key={group.label}>
            <legend>{group.label}</legend>
            <div className="stage-options">
              {group.stages.map((stage) => <label className="stage-option" key={stage}>
                <input type="checkbox" checked={stages.includes(stage)} onChange={() => setStages((current) => toggleStageSelection(current, stage))} />
                <span>{pretty(stage)}</span>
              </label>)}
            </div>
          </fieldset>)}
        </div>
      </section>
      <section className="batch-step-block" aria-label="Execution">
        <div className="batch-step"><span>03</span><div><b>Execution</b><small>Control prerequisite behavior</small></div></div>
        <div className="mode-cards" role="radiogroup" aria-label="Execution mode">
          <label className={mode === "selected" ? "selected" : ""}>
            <input type="radio" name="batch-mode" checked={mode === "selected"} onChange={() => setMode("selected")} />
            <span><b>Selected stages only</b><small>Run only the stages selected above. Existing prerequisites may be reused, including valid stale artifacts. Missing prerequisites will block the affected work.</small></span>
          </label>
          <label className={mode === "prerequisites" ? "selected" : ""}>
            <input type="radio" name="batch-mode" checked={mode === "prerequisites"} onChange={() => setMode("prerequisites")} />
            <span><b>Selected stages + prerequisites</b><small>Run the selected stages and automatically generate any missing prerequisites. Existing usable prerequisites are reused.</small></span>
          </label>
        </div>
        <div className="batch-toggles">
          <label><input type="checkbox" checked={force} onChange={(event) => setForce(event.target.checked)} /><span><b>Regenerate selected stages</b><small>Regenerate selected stages even when a usable artifact already exists.</small></span></label>
          <label><input type="checkbox" checked={continueOnError} onChange={(event) => setContinueOnError(event.target.checked)} /><span><b>Continue past failures</b><small>Continue processing other chapters when one chapter fails.</small></span></label>
        </div>
        <div className="batch-openai-processing">
          <label htmlFor="batch-openai-processing">OpenAI text processing</label>
          <select id="batch-openai-processing" value={openAiProcessing} aria-describedby="batch-openai-help"
            onChange={(event) => setOpenAiProcessing(event.target.value as QueuedOpenAiMode)}>
            <option value="standard">Standard (default)</option>
            <option value="2h">2-hour background · 30% less</option>
            <option value="8h">8-hour background · 40% less</option>
            <option value="24h">24-hour Batch · 50% less</option>
          </select>
          <small id="batch-openai-help">Discounts apply to eligible OpenAI text requests. Windows are per request, so a full chapter job may take longer.</small>
        </div>
        <div className="batch-actions">
          <div className="batch-plan-status"><span className={preview ? "ready" : ""} />{preview ? `Plan ${preview.fingerprint.slice(0, 8)} ready` : "Preview required before running"}</div>
          <button className="button" disabled={!canPreview} onClick={() => void createPreview()}>{planning ? "Planning…" : "Preview execution"}</button>
          {planning && <button type="button" className="button" title="Cancel this preview request; running jobs continue." onClick={cancelPreview}>Cancel preview</button>}
          <button className="button primary" disabled={!canRun} onClick={() => void run()}>{running ? "Running…" : preview ? `Run ${preview.summary.operationCount} operation${preview.summary.operationCount === 1 ? "" : "s"}` : "Run batch"}</button>
        </div>
      </section>
    </div>
    {profileReport && <VisualProfileCheckDialog slug={props.slug} report={profileReport}
      oneTimeEntityIds={oneTimeEntityIds} onOneTimeEntityIds={setOneTimeEntityIds}
      onCancel={() => { setProfileReport(undefined); setOneTimeEntityIds([]); }}
      onContinue={() => void run(oneTimeEntityIds.filter(id => profileReport.requiresDecision.some(entity => entity.entityId === id)))}
      onRefresh={refreshProfiles} onError={value => setError(value instanceof Error ? value.message : String(value))}
      continueLabel="Start batch"
 />}
    {error && <div className="batch-inline-error" role="alert">{error}</div>}
    {hasArtworkCheckpoint && <p role="status">The batch will save scene plans before opening one reference check for the artwork phase.</p>}
    {preview && <ExecutionPreview preview={preview} />}
    {activeJob && <ActiveRun job={activeJob} operationCount={activeOperationCount} />}
    {result && !result.artworkApproval && !result.preparationCheckpoint && <CompletionSummary result={result} />}
  </section>;
}

export function ExecutionPreview({ preview }: { preview: StageExecutionBatchPlan }) {
  const counts = preview.summary.providerOperations;
  return <section className="execution-preview" aria-live="polite"><header><div><span className="eyebrow">Execution preview</span><b>{preview.summary.operationCount} planned · {preview.summary.reusedCount} reused · {preview.summary.blockedOperations} blocked</b></div><div className="provider-tally"><span>LLM <b>{counts.llm}</b></span><span>TTS <b>{counts.tts}</b></span><span>Images <b>{counts.images}</b></span></div></header><p className="prerequisite-note">Only stages in Run execute. Reuse reads saved prerequisites, including QA, without rerunning them.</p>{preview.summary.addedPrerequisites.length > 0 && <p className="prerequisite-note">Added prerequisites: {preview.summary.addedPrerequisites.map(pretty).join(", ")}</p>}{preview.summary.operationCount === 0 && preview.summary.blockedOperations === 0 && <p className="blocked-note">No stages are planned to run. Enable regeneration or select stages that need work, then preview again.</p>}{preview.summary.blockedOperations > 0 && <p className="blocked-note">This plan cannot run because required inputs are missing. Choose “Selected stages + prerequisites” to include the missing prerequisite stages automatically.</p>}<div className="execution-ledger"><div className="execution-ledger-head"><span>Chapter</span><span>Run</span><span>Reuse</span><span>Blocked</span></div>{preview.chapters.map((chapter) => <div className="execution-ledger-row" key={chapter.chapter}><strong>Ch. {String(chapter.chapter).padStart(4, "0")}</strong><StageList entries={chapter.entries.filter((item) => item.action.endsWith("run"))} /><StageList entries={chapter.entries.filter((item) => item.action === "reuse")} /><StageList entries={chapter.entries.filter((item) => item.action === "blocked")} blocked /></div>)}</div></section>;
}
function StageList({ entries, blocked = false }: { entries: StageExecutionBatchPlan["chapters"][number]["entries"]; blocked?: boolean }) { return <div className={blocked ? "stage-list blocked" : "stage-list"}>{entries.length ? entries.map((entry) => <span title={entry.reason} key={entry.stage}>{pretty(entry.stage)}</span>) : <i>—</i>}</div>; }
function ActiveRun({ job, operationCount }: { job: Job; operationCount: number }) { const progress = job.progress ?? {}; return <div className="batch-active-run" role="status"><div><span className="batch-run-pulse" /><b>Processing</b><small>{operationCount} planned operations</small></div><span>{progress.chapter ? `Chapter ${progress.chapter}` : "Preparing batch"}{progress.event?.stage ? ` · ${pretty(progress.event.stage)}` : ""}</span><small>Live details are also available in the job console.</small></div>; }
export function CompletionSummary({ result }: { result: any }) { const summary = result.summary ?? {}; const failures = (result.results ?? []).filter((item: { status: string }) => item.status === "failed"); return <div className="batch-completion" role="status"><b>{failures.length ? "Batch finished with errors" : "Batch complete"}</b><span>{summary.completedChapters ?? 0} chapters processed · {summary.completedOperations ?? 0} operations completed · {summary.reusedCount ?? 0} artifacts reused · {summary.blockedChapters ?? 0} blocked · {summary.failedChapters ?? 0} failed</span>{failures.length > 0 && <ul>{failures.map((item: { chapter: number; error?: string }) => <li key={item.chapter}>Chapter {item.chapter}: {item.error ?? "Stage execution failed"}</li>)}</ul>}</div>; }
