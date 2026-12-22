import type { VisualContinuityChange } from "../../../src/visual-canon/continuity-state.js";

const visibilityFields = [
  ["visibleEquipment", "Visible"],
  ["concealedItems", "Concealed"],
] as const;

export function ScenePropVisibility({ changes, disabled, onChange }: {
  changes?: VisualContinuityChange;
  disabled?: boolean;
  onChange: (changes: VisualContinuityChange) => void;
}) {
  const characters = changes?.characters ?? [];
  const props = characters.flatMap((character, index) => character.op === "exit" ? [] :
    visibilityFields.flatMap(([field, label]) =>
      (character.set?.[field] ?? []).map((name, position) => ({ character, index, field, label, name, position })),
    ),
  );
  if (!props.length) return null;
  return <details className="scene-direction-panel">
    <summary>Prop visibility</summary>
    <div className="scene-direction-content">
      <ul>{props.map(({ character, index, field, label, name, position }) =>
        <li key={`${index}:${field}:${position}`}>
          {character.name} · {label} · {name}{" "}
          <button type="button" className="button small" disabled={disabled}
            aria-label={`Remove ${name} from ${character.name}'s ${label.toLowerCase()} props`}
            onClick={() => onChange({ ...changes, characters: characters.map((entry, entryIndex) => entryIndex !== index ? entry : {
              ...entry, set: { ...entry.set, [field]: entry.set?.[field]?.filter((_, itemIndex) => itemIndex !== position) },
            }) })}>Remove</button>
        </li>,
      )}</ul>
    </div>
  </details>;
}
