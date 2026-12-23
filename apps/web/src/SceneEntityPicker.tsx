import { useEffect, useId, useState } from "react";
import { api } from "./api.js";

type Choice = { id: string; canonicalName: string; originalName?: string; aliases: string[] };

function rankMatches(items: Choice[], query: string) {
  const term = query.normalize("NFKC").toLowerCase();
  const score = (item: Choice) => {
    const names = [item.canonicalName, item.originalName ?? "", ...item.aliases]
      .map(name => name.normalize("NFKC").toLowerCase());
    if (names.includes(term)) return 0;
    if (names.some(name => name.startsWith(term))) return 1;
    return names.some(name => name.includes(term)) ? 2 : 3;
  };
  return [...items].sort((left, right) => score(left) - score(right)).slice(0, 8);
}

export function SceneEntityPicker({ slug, type, onPick, onCustom, disabled }: {
  slug: string;
  type: "character" | "location";
  onPick: (choice: Choice) => void;
  onCustom: (name: string) => void;
  disabled?: boolean;
}) {
  const id = useId();
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [result, setResult] = useState<{ term: string; items: Choice[]; error?: boolean }>();
  const term = query.trim();
  useEffect(() => {
    if (!open || !term || disabled) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      const params = new URLSearchParams({ type, q: term, pageSize: "100" });
      void api<{ items: Choice[] }>(`/stories/${slug}/story-bible/entities?${params}`, { signal: controller.signal })
        .then(({ items }) => { if (!controller.signal.aborted) { setActive(-1); setResult({ term, items: rankMatches(items, term) }); } })
        .catch(() => { if (!controller.signal.aborted) setResult({ term, items: [], error: true }); });
    }, 200);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [slug, type, term, open, disabled]);

  const matches = result?.term === term ? result.items : [];
  const visible = open && Boolean(term) && !disabled;
  const choose = (index: number) => {
    const item = matches[index];
    if (item) onPick(item);
    else onCustom(term);
    setQuery("");
    setOpen(false);
    setActive(-1);
  };

  return <div className="scene-entity-picker">
    <input role="combobox" aria-label={`Search ${type === "character" ? "characters" : "locations"}`}
      aria-autocomplete="list" aria-expanded={visible} aria-controls={visible ? id : undefined}
      aria-activedescendant={visible && active >= 0 ? `${id}-${active}` : undefined}
      placeholder={type === "character" ? "Search or add a character" : "Search or set a location"}
      value={query} maxLength={300} disabled={disabled}
      onFocus={() => setOpen(true)} onBlur={() => { setOpen(false); setActive(-1); }}
      onChange={(event) => { setQuery(event.target.value); setOpen(true); setActive(-1); }}
      onKeyDown={(event) => {
        if (!term || event.nativeEvent.isComposing) return;
        if (event.key === "Escape") { setOpen(false); setActive(-1); }
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          setOpen(true);
          setActive(index => index < 0 ? (event.key === "ArrowDown" ? 0 : matches.length) :
            (index + (event.key === "ArrowDown" ? 1 : matches.length)) % (matches.length + 1));
        }
        if (visible && event.key === "Enter" && active >= 0) { event.preventDefault(); choose(active); }
      }} />
    {visible && <div className="scene-entity-menu">
      {result?.term !== term && <small role="status">Searching Story Bible…</small>}
      {result?.term === term && result.error && <small role="status">Story Bible search is unavailable.</small>}
      <ul id={id} role="listbox" aria-label="Matching entities">
        {[...matches.map(item => ({ key: item.id, name: item.canonicalName, detail: [item.originalName, ...item.aliases.slice(0, 3)].filter(Boolean).join(" · ") })),
          { key: "custom", name: `Use “${term}” as plain text`, detail: "" }].map((item, index) => (
          <li id={`${id}-${index}`} key={item.key} role="option" aria-selected={active === index}
            onMouseDown={(event) => event.preventDefault()} onClick={() => choose(index)}>
            <strong>{item.name}</strong>{item.detail && <small>{item.detail}</small>}
          </li>
        ))}
      </ul>
    </div>}
  </div>;
}
