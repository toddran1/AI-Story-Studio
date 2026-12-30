import { useEffect, useId, useRef, useState } from "react";

type ChapterOption = { chapter: number; title?: string | null };
const labelFor = ({ chapter, title }: ChapterOption) => `${String(chapter).padStart(4, "0")} · ${title || "Untitled"}`;

export function SceneChapterPicker({ chapters, selected, onSelect }: {
  chapters: ChapterOption[];
  selected?: number;
  onSelect: (chapter: number) => void;
}) {
  const id = useId();
  const menu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const current = chapters.find(item => item.chapter === selected);
  const term = query.trim().toLocaleLowerCase();
  const digits = /^\d+$/.test(term) ? String(Number(term)) : undefined;
  const matches = chapters.filter(item => !term || (digits !== undefined
    ? String(item.chapter).startsWith(digits)
    : labelFor(item).toLocaleLowerCase().includes(term)));
  const position = Math.min(active, matches.length - 1);
  const optionId = (index: number) => `${id}-option-${index}`;
  useEffect(() => {
    if (!open || position < 0 || !menu.current) return;
    const row = document.getElementById(`${id}-option-${position}`);
    if (!row) return;
    const bounds = menu.current.getBoundingClientRect();
    const option = row.getBoundingClientRect();
    if (option.top < bounds.top) menu.current.scrollTop -= bounds.top - option.top;
    else if (option.bottom > bounds.bottom) menu.current.scrollTop += option.bottom - bounds.bottom;
  }, [id, open, position]);
  const show = () => {
    setQuery("");
    setActive(Math.max(0, chapters.findIndex(item => item.chapter === selected)));
    setOpen(true);
  };
  const choose = (index: number) => {
    const item = matches[index];
    if (!item) return;
    setOpen(false);
    if (item.chapter !== selected) onSelect(item.chapter);
  };

  return <div className="scene-chapter-picker" onBlur={event => {
    if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
  }}>
    <label htmlFor={id}>Chapter</label>
    <div className="scene-chapter-input">
      <input id={id} role="combobox" aria-autocomplete="list" aria-expanded={open}
        aria-controls={open ? `${id}-list` : undefined}
        aria-activedescendant={open && position >= 0 ? optionId(position) : undefined}
        placeholder="Type a chapter number or title"
        value={open ? query : current ? labelFor(current) : ""}
        onFocus={show} onClick={() => { if (!open) show(); }}
        onChange={event => {
          const value = event.target.value;
          const number = /^\d+$/.test(value.trim()) ? Number(value) : undefined;
          const numericMatches = number === undefined ? [] : chapters.filter(item => String(item.chapter).startsWith(String(number)));
          setQuery(value);
          setActive(Math.max(0, numericMatches.findIndex(item => item.chapter === number)));
          setOpen(true);
        }}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Escape" && open) { event.preventDefault(); setOpen(false); }
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            if (!open) show();
            else setActive(Math.max(0, Math.min(matches.length - 1, position + (event.key === "ArrowDown" ? 1 : -1))));
          }
          if (event.key === "Enter" && open) { event.preventDefault(); choose(position); }
        }} />
      <button type="button" aria-label={open ? "Close chapter list" : "Open chapter list"} aria-expanded={open}
        onMouseDown={event => event.preventDefault()} onClick={() => {
          if (open) setOpen(false);
          else { document.getElementById(id)?.focus(); show(); }
        }}>▾</button>
    </div>
    {open && <div ref={menu} className="scene-entity-menu">
      <ul id={`${id}-list`} role="listbox" aria-label="Chapters">
        {matches.map((item, index) => <li key={item.chapter} id={optionId(index)} role="option"
          aria-selected={position === index} onMouseDown={event => event.preventDefault()} onClick={() => choose(index)}>
          {labelFor(item)}
        </li>)}
      </ul>
      {!matches.length && <small role="status">No matching chapters</small>}
    </div>}
  </div>;
}
