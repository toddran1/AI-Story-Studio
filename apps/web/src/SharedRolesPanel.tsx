import { useEffect, useState, type FormEvent } from "react";
import { api } from "./api";

type Holder = { id: string; name: string; originalName?: string };
type Verification = { id: string; title: string; entityId: string | null; chapter?: number; summaryId?: string; sceneId: string };
type Request = { title: string; slot: number; excerpt?: string; candidateEntityIds?: string[]; unavailableIdentity?: boolean };
type SceneReview = { ineligibleEntityIds: string[]; sceneId: string; sceneAnchor: string; passage: string; requests: Request[]; chapter?: number; summaryId?: string; summaryTitle?: string; titles: string[]; unresolved: string[]; unsupported: { name: string; title: string }[]; bindings: Record<string, string>; suspectIds: string[]; suspectVersions: string[]; hasArtwork: boolean };
type Review = { assignments: Verification[]; characters: Holder[]; labels: { label: string; holders: (Holder & { hasVisualProfile: boolean })[] }[]; scenes: SceneReview[] };

export function SharedRolesPanel({ slug }: { slug: string }) {
  const path = `/stories/${slug}/continuity/shared-roles`;
  const [open, setOpen] = useState(() => typeof window !== "undefined" && new URLSearchParams(window.location.search).has("titleReview"));
  const [review, setReview] = useState<Review>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [draft, setDraft] = useState<{ scene: SceneReview; request: Request }>();
  const [query, setQuery] = useState("");
  const [visible, setVisible] = useState(25);

  useEffect(() => {
    if (!open) return;
    let active = true;
    void api<Review>(path).then(result => { if (active) setReview(result); })
      .catch(value => { if (active) setError(String(value)); });
    return () => { active = false; };
  }, [path, open, revision]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft) return;
    const { scene, request } = draft;
    const form = new FormData(event.currentTarget);
    const choice = String(form.get("entityId") ?? "");
    setBusy(true);
    setError("");
    try {
      await api(path, { method: "POST", body: JSON.stringify({
        title: request.title, slot: request.slot, entityId: choice === "unnamed" ? null : choice,
        sceneId: scene.sceneId, sceneAnchor: scene.sceneAnchor, chapter: scene.chapter, summaryId: scene.summaryId,
      }) });
      setDraft(undefined);
      setRevision(value => value + 1);
    } catch (value) { setError(String(value)); }
    finally { setBusy(false); }
  }

  async function remove(assignment: Verification) {
    setBusy(true);
    setError("");
    try {
      await api(`${path}/${assignment.id}`, { method: "DELETE" });
      setRevision(value => value + 1);
    } catch (value) { setError(String(value)); }
    finally { setBusy(false); }
  }

  const lookup = new Map(review?.characters.map(holder => [holder.id, holder.name]));
  const search = query.trim().toLowerCase();
  const scenes = (review?.scenes ?? []).filter(scene => [scene.chapter, scene.summaryTitle, scene.sceneId, ...scene.titles].some(value => String(value ?? "").toLowerCase().includes(search)));
  const labels = (review?.labels ?? []).filter(row => row.label.toLowerCase().includes(search) || row.holders.some(holder => holder.name.toLowerCase().includes(search)));

  return <details open={open} className="naming-notice" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>Shared titles{review ? ` · ${review.scenes.reduce((sum, scene) => sum + scene.requests.length, 0)} cast checks pending` : ""}</summary>
    {error && <p role="alert">{error}</p>}
    {open && !review && !error && <p role="status">Checking saved cast and artwork…</p>}
    {review && <>
      <p>Verify the person referred to in each scene. If the passage gives no identity, choose Unnamed character.</p>
      {draft && <form key={JSON.stringify(draft)} onSubmit={event => void submit(event)}>
        <p><strong>Who is “{draft.request.title}”?</strong> · {draft.scene.chapter ? `Chapter ${draft.scene.chapter}` : draft.scene.summaryTitle} · {draft.scene.sceneId} · Cast member {draft.request.slot + 1}</p>
        {draft.request.unavailableIdentity && <p>The linked character is unavailable. Restore the character or verify a replacement.</p>}
        <blockquote>{draft.request.excerpt ?? draft.scene.passage}</blockquote>
        <label>Character <select name="entityId" defaultValue="" autoFocus required>
          <option value="" disabled>Choose a character</option>
          {!draft.request.candidateEntityIds && !draft.request.unavailableIdentity && <option value="unnamed">Unnamed character</option>}
          {review.characters.filter(holder => !draft.scene.ineligibleEntityIds.includes(holder.id) &&
            (!draft.request.candidateEntityIds || draft.request.candidateEntityIds.includes(holder.id))).map(holder =>
            <option key={holder.id} value={holder.id}>{holder.name}{draft.request.candidateEntityIds && holder.originalName ? ` · ${holder.originalName}` : ""}</option>)}
        </select></label>
        <button className="button" disabled={busy}>Verify cast</button>
        <button type="button" className="button" disabled={busy} onClick={() => setDraft(undefined)}>Cancel</button>
      </form>}
      {review.assignments.length > 0 && <details><summary>Saved scene verifications · {review.assignments.length}</summary>
        <ul>{review.assignments.map(item => <li key={item.id}>
          <strong>{item.title}</strong> · {item.entityId ? lookup.get(item.entityId) ?? item.entityId : "Unnamed character"} · {item.chapter ? `Chapter ${item.chapter}` : "Recap"} · {item.sceneId}{" "}
          <button type="button" className="button" disabled={busy} onClick={() => void remove(item)}>Clear verification</button>
        </li>)}</ul>
      </details>}
      <label>Filter audit <input value={query} onChange={event => { setQuery(event.target.value); setVisible(25); }} /></label>
      <details><summary>Story Bible title usage · {labels.length}</summary>
        <ul>{labels.map(row => <li key={row.label}><strong>{row.label}</strong> · {row.holders.map(holder => `${holder.name}${holder.hasVisualProfile ? " (visual profile)" : ""}`).join(", ")}</li>)}</ul>
      </details>
      <details open={open && typeof window !== "undefined" && new URLSearchParams(window.location.search).has("titleReview") ? true : undefined}><summary>Scenes and artwork to review · {scenes.length}</summary>
        <ul>{scenes.slice(0, visible).map(scene => <li key={`${scene.chapter ?? scene.summaryId}:${scene.sceneId}`}>
          <a href={scene.chapter ? `/stories/${slug}/chapters/${scene.chapter}?tab=scenes` : `/stories/${slug}/summaries`}>{scene.chapter ? `Chapter ${scene.chapter}` : scene.summaryTitle} · {scene.sceneId}</a>
          <span> · {scene.titles.join(", ")}{scene.unresolved.length ? ` · Unresolved: ${scene.unresolved.join(", ")}` : ""}{scene.hasArtwork ? " · Saved artwork" : ""}{scene.suspectVersions.length ? ` · Check versions ${scene.suspectVersions.join(", ")}` : ""}</span>
          {scene.unsupported.map(item => <span key={item.name}> · Previous cast guess: {item.name} as {item.title}</span>)}
          {Object.entries(scene.bindings).map(([slot, id]) => <span key={slot}> · Cast member {Number(slot) + 1} → {id ? lookup.get(id) ?? id : "Unnamed character"}</span>)}
          {scene.requests.map(request => <button key={request.slot} type="button" className="button" disabled={busy} onClick={() => setDraft({ scene, request })}>Verify {request.title} · Cast member {request.slot + 1}</button>)}
        </li>)}</ul>
        {visible < scenes.length && <button type="button" className="button" onClick={() => setVisible(value => value + 25)}>Show more scenes</button>}
      </details>
    </>}
  </details>;
}
