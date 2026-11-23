import { useEffect, useState, type FormEvent } from "react";
import { api } from "./api";

type Candidate = {
  id: string;
  personaId: string;
  personaName: string;
  identityId: string;
  identityName: string;
  firstChapter: number;
  revealChapter: number;
  summary: string;
};

type Reveal = Omit<Candidate, "id" | "summary" | "identityName"> & {
  identityNames: string[];
  sourceTransformation: string;
  sourceConfirmation: string;
  affected: Array<{ chapter: number; narration: boolean; audio: boolean; video: boolean; scenes: string[]; acceptedArtwork: string[] }>;
};
type Review = { links: Reveal[]; candidates: Candidate[] };

export function IdentityRevealPanel({ slug }: { slug: string }) {
  const path = `/stories/${slug}/continuity/identity-reveals`;
  const [open, setOpen] = useState(false);
  const [review, setReview] = useState<Review>();
  const [candidate, setCandidate] = useState<Candidate>();
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!open) return;
    let current = true;
    void api<Review>(path).then(value => { if (current) setReview(value); })
      .catch(value => { if (current) setError(String(value)); });
    return () => { current = false; };
  }, [open, path, revision]);

  async function approve(event: FormEvent<HTMLFormElement>, proposal: Candidate) {
    event.preventDefault();
    setSaving(true);
    setError("");
    const form = new FormData(event.currentTarget);
    try {
      await api(path, {
        method: "POST",
        body: JSON.stringify({
          personaId: proposal.personaId,
          identityId: proposal.identityId,
          personaName: proposal.personaName,
          identityNames: [proposal.identityName, ...String(form.get("otherNames") ?? "").split(",").map(name => name.trim()).filter(Boolean)],
          hiddenNarrationDetails: String(form.get("hiddenNarrationDetails") ?? "").split(",").map(text => text.trim()).filter(Boolean),
          hiddenVisualDetails: String(form.get("hiddenVisualDetails") ?? "").split(",").map(text => text.trim()).filter(Boolean),
          sharedLabels: String(form.get("sharedLabels") ?? "").split(",").map(text => text.trim()).filter(Boolean),
          firstChapter: proposal.firstChapter,
          revealChapter: Number(form.get("revealChapter")),
          sourceTransformation: form.get("sourceTransformation"),
          sourceConfirmation: form.get("sourceConfirmation"),
          narrationTransformation: form.get("narrationTransformation"),
          narrationConfirmation: form.get("narrationConfirmation"),
        }),
      });
      setCandidate(undefined);
      setRevision(value => value + 1);
    } catch (value) { setError(String(value)); }
    finally { setSaving(false); }
  }

  return <details className="naming-notice" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>Identity reveals{review ? ` · ${review.links.length} approved · ${review.candidates.length} possible` : ""}</summary>
    {error && <p role="alert">{error}</p>}
    {review?.links.map(link => <details key={link.personaId}>
      <summary>{link.personaName} → {link.identityNames[0]} · Chapter {link.revealChapter}</summary>
      <p>Transformation begins at “{link.sourceTransformation}”. The identity is confirmed at “{link.sourceConfirmation}”.</p>
      <p>Review narration, scenes and artwork for chapters {link.firstChapter}–{link.revealChapter}. Audio and video derived from revised outputs can then be refreshed.</p>
      <ul>{link.affected.map(row => <li key={row.chapter}>
        <a href={`/stories/${slug}/chapters/${row.chapter}?tab=narration`}>Chapter {row.chapter}</a>
        {[` ${row.narration ? "Narration" : "No saved narration"}`, row.scenes.length ? `Scenes ${row.scenes.join(", ")}` : "", row.acceptedArtwork.length ? `Accepted artwork ${row.acceptedArtwork.join(", ")}` : "", row.audio ? "Audio" : "", row.video ? "Video" : ""].filter(Boolean).join(" · ")}
      </li>)}</ul>
    </details>)}
    {review?.candidates.map(proposal => <div key={proposal.id}>
      <p><strong>{proposal.personaName} → {proposal.identityName}</strong> · Chapter {proposal.revealChapter}. {proposal.summary}</p>
      {candidate?.id === proposal.id ? <form onSubmit={event => void approve(event, proposal)}>
        <label>Reveal chapter <input name="revealChapter" type="number" min={proposal.firstChapter} defaultValue={proposal.revealChapter} required /></label>
        <label>Exact source transformation phrase <input name="sourceTransformation" required /></label>
        <label>Exact source identity confirmation <input name="sourceConfirmation" required /></label>
        <label>Exact narration transformation phrase <input name="narrationTransformation" required /></label>
        <label>Exact narration identity confirmation <input name="narrationConfirmation" required /></label>
        <label>Other identity spellings, comma separated <input name="otherNames" /></label>
        <label>Shared persona labels, comma separated <input name="sharedLabels" /></label>
        <label>Narration disclosures to withhold, comma separated <input name="hiddenNarrationDetails" /></label>
        <label>Visual details to withhold, comma separated <input name="hiddenVisualDetails" /></label>
        <button className="button" disabled={saving}>Approve reveal</button>
        <button className="button" type="button" disabled={saving} onClick={() => setCandidate(undefined)}>Cancel</button>
      </form> : <button className="button" disabled={saving} onClick={() => setCandidate(proposal)}>Link as disguise</button>}
    </div>)}
    {review && !review.links.length && !review.candidates.length && <p>No identity reveals found.</p>}
  </details>;
}
