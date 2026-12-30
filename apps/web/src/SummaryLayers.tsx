import { useEffect, useId, useState, type ReactNode } from "react";
import { api, post, put, type Job, type StorySummary } from "./api.js";
import { estimateSummaryMinutes, SUMMARY_WORDS_PER_MINUTE } from "../../../src/summaries/types.js";
import { SummaryMusicExports } from "./SummaryMusicExports.js";
import { AudioDeck } from "./AudioDeck.js";
import { VocalizationList } from "./VocalizationList.js";
import { SummaryScenePanel, SummaryArtworkPanel, SummaryVideoPanel } from "./SummaryVisualPanels.js";
import type { VisualPreflightReport } from "./VisualProfileCheckDialog.js";

type Props = { slug: string; summary: StorySummary; busy: boolean; verifyMedia?: boolean; children: ReactNode;
  onChange: (summary: StorySummary) => void; onGenerate: (job: Job) => void; onError: (error: unknown) => void };

export function SummaryLayers({ slug, summary: record, busy, verifyMedia, children, onChange: updateRecord, onGenerate, onError }: Props) {
  const [tab, setTab] = useState<"summary" | "narration" | "audio" | "scenes" | "artwork" | "video">("summary");
  const [verified, setVerified] = useState<{ record: StorySummary; summary: StorySummary }>();
  const [mediaError, setMediaError] = useState("");
  const [mediaRetry, setMediaRetry] = useState(0);
  const summary = verified?.record === record ? verified.summary : record;
  const mediaReady = !verifyMedia || verified?.record === record;
  const base = `/stories/${slug}/summaries/${record.id}`;
  const checkMedia = tab !== "summary" && !mediaReady;
  useEffect(() => {
    if (!checkMedia) return;
    let cancelled = false;
    setMediaError("");
    void api<{ summary: StorySummary }>(base).then(({ summary }) => {
      if (!cancelled) setVerified({ record, summary });
    }).catch(error => { if (!cancelled) setMediaError(error instanceof Error ? error.message : String(error)); });
    return () => { cancelled = true; };
  }, [base, checkMedia, record, mediaRetry]);
  const onChange = (next: StorySummary) => {
    if (verifyMedia) setVerified({ record: next, summary: next });
    updateRecord(next);
  };
  const [focusSceneId, setFocusSceneId] = useState<string>();
  const [text, setText] = useState(summary.narration?.text ?? "");
  const [working, setWorking] = useState(false);
  const [spoken, setSpoken] = useState<{ spokenText: string; transformations?: Array<{ kind: string; written: string; spoken: string }> }>();
  const [produceBlocked, setProduceBlocked] = useState<{ id: string; preflight: VisualPreflightReport }>();
  useEffect(() => { setText(summary.narration?.text ?? ""); }, [summary.id, summary.narration?.text]);
  useEffect(() => {
    setProduceBlocked(undefined);
    const receive = (event: Event) => {
      const result = (event as CustomEvent<{ id?: string; reason?: string; preflight?: VisualPreflightReport }>).detail;
      if (result?.id === summary.id && result.reason === "visual-profile-decisions-required" && result.preflight) {
        setProduceBlocked({ id: result.id, preflight: result.preflight }); setTab("video");
      }
    };
    window.addEventListener("summary-produce-blocked", receive);
    return () => window.removeEventListener("summary-produce-blocked", receive);
  }, [summary.id]);
  useEffect(() => { setSpoken(undefined); if (mediaReady && tab === "narration" && summary.narration?.text) void api<{ spokenText: string; transformations?: Array<{ kind: string; written: string; spoken: string }> }>(`/stories/${slug}/summaries/${summary.id}/spoken-text`).then(setSpoken).catch(onError); }, [slug, summary.id, summary.narration?.text, tab, mediaReady]);
  const spokenText = spoken?.spokenText;
  const download = (type: string) => `/api${base}/export/${type}?download=1`;
  const action = async (stage: "narration" | "audio") => {
    if (stage === "narration" && summary.narration?.manuallyEdited && !confirm("Replace your manual narration with a newly generated version?")) return;
    try { setWorking(true); onGenerate(await post<Job>(`${base}/${stage}`, { force: stage === "narration" ? Boolean(summary.narration) : summary.audio?.status === "current" })); }
    catch (error) { onError(error); } finally { setWorking(false); }
  };
  const save = async (acceptCurrent = false) => {
    try { setWorking(true); const result = await put<{ summary: StorySummary }>(`${base}/narration`, acceptCurrent ? { acceptCurrent: true } : { text }); onChange(result.summary); }
    catch (error) { onError(error); } finally { setWorking(false); }
  };
  const disabled = busy || working;
  return <div className="summary-layers"><nav className="summary-layer-tabs" aria-label="Summary layers">
    {(["summary", "narration", "audio", "scenes", "artwork", "video"] as const).map((value) => <button key={value} aria-pressed={tab === value} className={tab === value ? "active" : ""} onClick={() => { setFocusSceneId(undefined); setTab(value); }}>{value[0]!.toUpperCase() + value.slice(1)}<small>{value === "summary" ? "Canonical text" : summary[value]?.status ?? "Not generated"}</small></button>)}
  </nav>
    {tab === "summary" ? <><div className="summary-layer-note">Canonical recap · naming and voice settings do not change this text.<a className="button" download href={download("summary")}>Download TXT</a></div>{children}</> : !mediaReady ? (mediaError ? <div className="error-box">{mediaError} <button className="button" onClick={() => setMediaRetry(value => value + 1)}>Retry media checks</button></div> : <p role="status">Checking summary media…</p>) : tab === "narration" ? <div className="summary-media-editor summary-narration-editor">
      <header><span className="eyebrow">Text used for audio</span><h3>Narration recap</h3><p>Uses this book’s localization, preferred names, alias rules, and narration preferences.</p></header>
      <div className="summary-meta"><span>{summary.narration?.status ?? "Not generated"}</span>{summary.narration?.manuallyEdited && <span>Manual edit</span>}{text.trim() && <span>About {estimateSummaryMinutes(text).toFixed(1)} minutes · 150 words/min</span>}{summary.narration?.model && <span>{summary.narration.provider} · {summary.narration.model}</span>}</div>
      {summary.narration?.reviewRequired && <div className="summary-media-warning">Naming or narration settings changed. Your manual text is preserved; review and retain it, or regenerate.</div>}
      {summary.narration?.error && <div className="error-box">{summary.narration.error}</div>}
      <textarea className={summary.narration?.text ? undefined : "summary-narration-empty"} aria-label="Edit summary narration" value={text} onChange={(event) => setText(event.target.value)} placeholder="Generate narration from the canonical summary first." />
      {spokenText && spokenText !== text && <details className="spoken-text-preview"><summary>View spoken text</summary><p>This is the provider-neutral representation sent through pronunciation and TTS processing. Your visible narration remains unchanged.</p><pre>{spokenText}</pre><VocalizationList transformations={spoken?.transformations} /></details>}
      <footer><button className="button" disabled={disabled} onClick={() => void action("narration")}>{summary.narration ? "Regenerate narration" : "Generate narration"}</button>{summary.narration?.reviewRequired && <button className="button" disabled={disabled} onClick={() => void save(true)}>Retain / mark current</button>}<button className="button primary" disabled={disabled || !text.trim()} onClick={() => void save()}>Save narration edits</button>{summary.narration?.text && <a className="button" download href={download("narration")}>Download TXT</a>}</footer>
    </div> : tab === "scenes" ? null : tab === "artwork" ? <SummaryArtworkPanel key={summary.id} slug={slug} summary={summary} base={base} disabled={disabled} onChange={onChange} onGenerate={onGenerate} onError={onError} onEditScene={(sceneId) => { setFocusSceneId(sceneId); setTab("scenes"); }} /> : tab === "video" ? <SummaryVideoPanel key={summary.id} slug={slug} summary={summary} base={base} disabled={disabled} onChange={onChange} onGenerate={onGenerate} onError={onError} produceBlocked={produceBlocked} /> : <div className="summary-media-editor">
      <header><span className="eyebrow">Listening copy</span><h3>Summary audio</h3><p>Generated from narration, using this book’s configured voice, delivery, censoring, and mastering.</p></header>
      <div className="summary-meta"><span>{summary.audio?.status ?? "Not generated"}</span>{summary.audio?.durationSeconds !== undefined && <span>{(summary.audio.durationSeconds / 60).toFixed(1)} minutes · MP3</span>}{summary.audio?.model && <span>{summary.audio.provider} · {summary.audio.model}</span>}{summary.audio?.voice && <span>Voice {summary.audio.voice}</span>}</div>
      {summary.audio?.status === "stale" && <div className="summary-media-warning">This audio uses older inputs. Regenerate to apply the current settings.</div>}
      {(summary.audio?.error || summary.tts?.error) && <div className="error-box">{summary.audio?.error ?? summary.tts?.error}</div>}
      {summary.audio?.outputFingerprint ? <AudioDeck key={summary.audio.outputFingerprint} title={summary.title} src={`/api${base}/export/audio?v=${summary.audio.outputFingerprint}`} /> : <p>No audio yet. Generate a listening copy below.</p>}
      <footer><button className="button primary" disabled={disabled || summary.status !== "complete"} onClick={() => void action("audio")}>{summary.audio ? "Generate / update audio" : "Generate audio"}</button>{summary.audio?.outputFingerprint && <a className="button" download href={download("audio")}>Download MP3</a>}</footer>
    </div>}
    {mediaReady && (tab === "audio" || tab === "video") && <SummaryMusicExports key={`${summary.id}:${tab}`} kind={tab} slug={slug} summary={summary} onJob={onGenerate} disabled={disabled} onPrepare={(kind) => kind === "audio" ? void action("audio") : setTab("video")} />}
    {mediaReady && <div hidden={tab !== "scenes"}><SummaryScenePanel key={summary.id} slug={slug} summary={summary} base={base} disabled={disabled} onChange={onChange} onGenerate={onGenerate} onError={onError} focusSceneId={focusSceneId} /></div>}
    {disabled && <p className="summary-media-working" role="status">Working… this may take a few minutes. You can track progress in the job panel.</p>}
  </div>;
}
export function SummaryLength({ words, onChange }: { words: number; onChange: (words: number) => void }) {
  const [mode, setMode] = useState("words");
  const estimateId = useId();
  const inWords = mode === "words";
  return <div className="summary-length">
    <div className="summary-form-row">
      <label>Target length
        <select value={mode} onChange={(event) => setMode(event.target.value)}>
          <option value="words">Words</option>
          <option value="minutes">Audio minutes (estimate)</option>
        </select>
      </label>
      <label>{inWords ? "Words" : "Minutes"}
        <input type="number" min={inWords ? 50 : 0.34} max={inWords ? 20000 : 133.33}
          step={inWords ? 1 : 0.1} value={inWords ? words : Number((words / SUMMARY_WORDS_PER_MINUTE).toFixed(2))}
          aria-describedby={estimateId}
          onChange={(event) => onChange(Math.round(Number(event.target.value) * (inWords ? 1 : SUMMARY_WORDS_PER_MINUTE)))} />
      </label>
    </div>
    <p className="summary-length-estimate" id={estimateId}>
      <strong>About {(words / SUMMARY_WORDS_PER_MINUTE).toFixed(1)} minutes of audio</strong>
      <span>Estimated at {SUMMARY_WORDS_PER_MINUTE} words per minute. Actual duration may vary.</span>
    </p>
  </div>;
}
