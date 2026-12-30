import { useEffect, useRef, useState } from "react";

export type SceneTheaterFrame = { id: string; url: string; summary: string; time: string; version?: number };

export function SceneImageDownload({ frame, chapter }: { frame: SceneTheaterFrame; chapter: number }) {
  const filename = `chapter-${chapter}-${frame.id}${frame.version ? `-v${frame.version}` : ""}.png`;
  return <a className="button scene-image-download" href={frame.url} download={filename} aria-label={`Download ${frame.id} image`} title="Download image">
    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4" />
    </svg>
  </a>;
}

export function SceneTheater({ frames, chapter, initialId, onClose }: {
  frames: SceneTheaterFrame[]; chapter: number; initialId: string; onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [index, setIndex] = useState(() => Math.max(0, frames.findIndex(frame => frame.id === initialId)));
  useEffect(() => {
    const element = dialog.current;
    if (element && !element.open) element.showModal();
  }, []);
  const position = Math.min(index, frames.length - 1);
  const frame = frames[position];
  if (!frame) return null;
  const step = (direction: number) => setIndex(Math.max(0, Math.min(frames.length - 1, position + direction)));
  return <dialog ref={dialog} className="scene-theater" aria-label={`Chapter ${chapter} theater view`} onClose={onClose}
    onKeyDown={event => {
      if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        event.preventDefault();
        step(event.key === "ArrowLeft" ? -1 : 1);
      }
    }}>
    <header className="scene-theater-header">
      <div><small>Chapter {chapter}</small><h3>Theater view</h3></div>
      <SceneImageDownload chapter={chapter} frame={frame} />
      <button type="button" className="button" onClick={() => dialog.current?.close()}>Close</button>
    </header>
    <figure className="scene-theater-screen">
      <img key={frame.url} src={frame.url} alt={frame.summary || frame.id} />
      <figcaption><span>{frame.summary}</span><small>{frame.id} · {frame.time}{frame.version ? ` · v${frame.version}` : ""}</small></figcaption>
    </figure>
    <div className="scene-theater-transport">
      <button type="button" className="button" disabled={position === 0} onClick={() => step(-1)}>← Previous</button>
      <span role="status">{position + 1} / {frames.length}</span>
      <button type="button" className="button" disabled={position === frames.length - 1} onClick={() => step(1)}>Next →</button>
    </div>
    <nav className="scene-theater-strip" aria-label="Scene frames">
      {frames.map((item, i) => <button type="button" key={item.id} aria-current={i === position ? "true" : undefined} aria-label={`Show ${item.id}`} onClick={() => setIndex(i)}>
        <img src={item.url} alt="" loading="lazy" /><span>{item.id.replace("scene-", "")}</span>
      </button>)}
    </nav>
  </dialog>;
}
