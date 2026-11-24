import { useState } from "react";

export function AudioDeck({ src, title, download = false, downloadUrl }: { src?: string; title: string; download?: boolean; downloadUrl?: string }) {
  if (!src) return <div className="empty"><span className="empty-glyph">¶</span><h3>No audio master</h3><p>Audio becomes available after TTS completes.</p></div>;
  return <AudioPlayback key={src} src={src} title={title} downloadHref={download ? downloadUrl ?? src : undefined} />;
}

function AudioPlayback({ src, title, downloadHref }: { src: string; title: string; downloadHref?: string }) {
  const [failed, setFailed] = useState(false);

  return <div>
    <div className="audio-deck">
      <div className="audio-deck-header">
        <b>{title}</b>
        {downloadHref && <a className="audio-download" href={downloadHref} download>Download MP3</a>}
      </div>
      <audio controls src={src} preload="metadata" aria-label={title}
        onLoadStart={() => setFailed(false)} onError={() => setFailed(true)} />
    </div>
    {failed && <p className="error-box" role="alert">Audio could not be loaded. Try downloading it or regenerating the audio.</p>}
  </div>;
}
