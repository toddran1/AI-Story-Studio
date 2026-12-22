import type { SceneRegenerationProposal } from "../../../src/scenes/regeneration.js";

const comparisonFields = [
  ["Visual beat", "summary"],
  ["Image prompt", "visualPrompt"],
  ["Characters", "characters"],
  ["Location", "location"],
  ["Importance", "importance"],
] as const;

function display(value: string | string[] | undefined) {
  return Array.isArray(value) ? value.join(", ") : value ?? "—";
}

export function SceneProposal({ proposal, busy, canApply, applyLabel, onApply, onCancel }: {
  proposal: SceneRegenerationProposal;
  busy: boolean;
  canApply: boolean;
  applyLabel: string;
  onApply: () => void;
  onCancel: () => void;
}) {
  const review = proposal.mode === "review_image_prompt";
  const revised = proposal.current.visualPrompt !== proposal.proposed.visualPrompt;
  const fields = review ? comparisonFields.filter(([, key]) => key === "visualPrompt") : comparisonFields;
  return <div className="summary-scene-proposal">
    <strong>{review ? "AI image prompt review" : `Regeneration proposal · ${proposal.mode === "image_prompt" ? "Image prompt only" : "Full visual direction"}`}</strong>
    <small>{proposal.provider} · {proposal.model} · Preview only</small>
    {review && (proposal.findings?.length
      ? <ul>{proposal.findings.map(({ issue, recommendation }, index) => <li key={index}><b>{issue}</b> {recommendation}</li>)}</ul>
      : <p>The reviewer found no material issues.</p>)}
    {review && !revised && <p>The reviewer kept the current prompt.</p>}
    {(!review || revised) && fields.map(([label, key]) => <div className="summary-proposal-row" key={key}>
      <b>{label}</b><span><small>Current</small>{display(proposal.current[key])}</span>
      <span><small>Proposed</small>{display(proposal.proposed[key])}</span>
    </div>)}
    <div className="summary-visual-actions">
      {(!review || revised) && <button type="button" className="button primary" disabled={busy || !canApply} onClick={onApply}>
        {review ? "Apply revised prompt" : applyLabel}
      </button>}
      <button type="button" className="button" disabled={busy} onClick={onCancel}>{review && !revised ? "Close" : "Cancel"}</button>
    </div>
  </div>;
}
