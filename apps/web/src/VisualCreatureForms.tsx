import type { CreatureForm, VisualEntityProfile } from "./api.js";

export function VisualCreatureForms({ profile, onChange, busy, onGenerate, onApprove, referenceUrl, generatingForm, onGenerateDetails }: {
  profile: VisualEntityProfile; onChange: (profile: VisualEntityProfile) => void; busy: boolean;
  generatingForm?: string; onGenerateDetails: (form: CreatureForm) => void;
  onGenerate: (id: string) => void; onApprove: (id: string, reference: string) => void; referenceUrl: (id: string) => string;
}) {
  const forms = profile.creatureForms ?? [];
  const update = (id: string, patch: Partial<CreatureForm>) => onChange({ ...profile, creatureForms: forms.map(form => form.id === id ? { ...form, ...patch } : form) });
  return <div className="appearance-eras creature-form-editor">
    <label>Creature identity<select disabled={busy} value={profile.creatureIdentity ?? ""} onChange={event => onChange({ ...profile, creatureIdentity: event.target.value ? event.target.value as "individual" | "template" : undefined })}><option value="">Unspecified — review identity type</option><option value="individual">One identifiable creature</option><option value="template">Species / interchangeable creatures</option></select></label>
    <p>Templates share a design across individuals. Forms are selected per scene group and can coexist; they never change every member of a species by chapter. Use appearance eras for a lasting change to one identifiable creature.</p>
    {forms.map(form => <fieldset className="appearance-era-card creature-form-card" key={form.id} disabled={busy}><legend>{form.name} <span className={`badge status-${form.status}`}>{form.status}</span></legend>
      <div className="creature-form-fields">
      <div className="creature-form-tools">
        <button type="button" className="btn btn-secondary" onClick={() => onGenerateDetails(form)}>{generatingForm === form.id ? "Drafting from story evidence…" : "Draft form details with AI"}</button>
        <small>Fills appearance, artwork direction, and exclusions for your review.</small>
      </div>
      <label>Name<input value={form.name} onChange={event => update(form.id, { name: event.target.value })} /></label>
      <label>State<select value={form.state} onChange={event => update(form.id, { state: event.target.value as CreatureForm["state"] })}>{["living", "dead", "zombie", "skeleton", "undead", "other"].map(state => <option key={state}>{state}</option>)}</select></label>
      <label>Full appearance<textarea rows={4} value={form.appearance} onChange={event => update(form.id, { appearance: event.target.value })} /><small>Describe the complete form. Incompatible living anatomy and references are not inherited.</small></label>
      <label>Artwork direction<textarea value={form.visualPrompt} onChange={event => update(form.id, { visualPrompt: event.target.value })} /></label>
      <label>Exclude<input value={form.negativePrompt ?? ""} onChange={event => update(form.id, { negativePrompt: event.target.value })} /></label>
      <label>Status<select value={form.status} onChange={event => update(form.id, { status: event.target.value as CreatureForm["status"] })}><option value="draft">Draft — review needed</option><option value="approved">Approved for artwork</option></select></label>
      {form.detectedSource?.needsReview && <p role="alert">The scene evidence that prepared this form changed. <button type="button" className="btn btn-outline" onClick={() => update(form.id, { detectedSource: { ...form.detectedSource!, needsReview: false } })}>I reviewed it; keep as my editorial design</button> Save to record this decision.</p>}
      {form.sourceExcerpts?.map((excerpt,index) => <blockquote key={index}>{excerpt}</blockquote>)}
      </div>
      <div className="creature-form-media">
      <button type="button" className="btn btn-secondary" onClick={() => onGenerate(form.id)}>{busy ? "Working…" : "Save and generate form reference sheet"}</button>
      {profile.references.filter(reference => form.referenceIds.includes(reference.id)).map(reference => <div className="creature-sheet-card" key={reference.id}><a href={referenceUrl(reference.id)} target="_blank" rel="noopener noreferrer"><img src={referenceUrl(reference.id)} alt={`${form.name} reference`} /></a><p>{reference.provenance?.identityMode === "image-conditioned" ? "Generated with an approved identity image" : reference.provenance?.identityReason as string}</p><p>{reference.approved ? "Approved reference" : "Candidate — review before approval"}</p>{(!reference.approved || form.status !== "approved") && <button type="button" className="btn btn-primary" onClick={() => onApprove(form.id,reference.id)}>Save & approve sheet and form</button>}</div>)}
      <fieldset className="profile-reference-picker">
        <legend>Assign approved references</legend>
        {profile.references.filter(reference => reference.approved).map(reference => {
          const scopeId = reference.creatureFormId ?? reference.provenance?.creatureFormId;
          const scopedForm = forms.find(item => item.id === scopeId);
          const linkedForms = forms.filter(item => item.referenceIds.includes(reference.id));
          const name = scopedForm?.name ?? (linkedForms.length === 1 ? linkedForms[0]?.name : undefined) ?? "Base profile";
          const kind = reference.source === "style_sheet" ? "Style sheet" : reference.role.replaceAll("_", " ");
          return <label key={reference.id} title={reference.id}>
            <input type="checkbox" checked={form.referenceIds.includes(reference.id)} onChange={event => update(form.id, {
              referenceIds: event.target.checked ? [...form.referenceIds, reference.id] : form.referenceIds.filter(id => id !== reference.id),
            })} />
            <img className="profile-reference-thumbnail" src={referenceUrl(reference.id)} alt="" loading="lazy" />
            <span><strong>{name}</strong><small>{kind} · {new Date(reference.createdAt).toLocaleString()}</small></span>
          </label>;
        })}
      </fieldset>
      </div>
      <button type="button" className="btn btn-danger creature-form-remove" onClick={() => onChange({ ...profile, creatureForms: forms.filter(item => item.id !== form.id), dismissedAppearanceEraIds: [...(profile.dismissedAppearanceEraIds ?? []),form.id] })}>Remove / dismiss form</button>
    </fieldset>)}
    <button type="button" className="btn btn-secondary creature-form-add" disabled={busy} onClick={() => onChange({ ...profile,creatureForms:[...forms,{ id:crypto.randomUUID(),name:"New creature form",state:"living",status:"draft",appearance:"",visualPrompt:"",referenceIds:[] }] })}>Add form</button>
  </div>;
}
