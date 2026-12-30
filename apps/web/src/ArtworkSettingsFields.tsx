import type { ReactNode } from "react";
import { defaultReferenceSheetSettings, referenceSheetGenerationSettings, type ReferenceSheetSettings } from "../../../src/artwork/reference-sheet-settings.js";
import { openAIImageSizeOptions, supportsOpenAIImageSize } from "../../../src/artwork/provider.js";
import { imageNativeTiers } from "../../../src/artwork/providers.js";
import { estimateNativeDimensions, planResolution, qualityTierIndex } from "../../../src/artwork/resolution.js";
import { ARTWORK_PROVIDERS, type ArtworkSettings } from "./api.js";

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="field"><span>{label}</span>{children}</label>;
}

export function artworkModelOptionsFor(provider: string, currentModel: string): string[] {
  const entry = ARTWORK_PROVIDERS.find((item) => item.name === provider);
  if (!entry) return currentModel ? [currentModel] : [];
  return entry.models.includes(currentModel) ? entry.models : [...entry.models, currentModel];
}

export function ArtworkSettingsFields({ artwork, onChange }: { artwork: ArtworkSettings; onChange: (value: ArtworkSettings) => void }) {
  const artworkModelOptions = artworkModelOptionsFor(artwork.provider, artwork.model);
  const geminiArtwork = artwork.provider === "gemini";
  const generationTiers = geminiArtwork ? imageNativeTiers(artwork.provider, artwork.aspectRatio, artwork.model) : undefined;
  const openAISizes = openAIImageSizeOptions(artwork.model, artwork.aspectRatio ?? "16:9");
  const openAISize = artwork.size ?? openAISizes[0]!;
  const generationSize = estimateNativeDimensions(
    geminiArtwork ? generationTiers : imageNativeTiers(artwork.provider, artwork.aspectRatio, artwork.model, openAISize),
    qualityTierIndex(artwork.quality),
  );
  const outputPlan = generationSize && planResolution({
    requested: artwork.outputResolution ?? "native",
    aspectRatio: artwork.aspectRatio ?? "16:9",
    upscaling: artwork.upscaling,
    nativeEstimate: generationSize,
  });
  const outputSize = outputPlan?.action === "none" ? generationSize : outputPlan?.target;
  const formatDimensions = ({ width, height }: { width: number; height: number }) => `${width} × ${height}`;
  return <>
        <section className="settings-subsection"><h4>Image Generation</h4>
          <Field label="Image provider">
            <select
              value={artwork.provider}
              onChange={(event) => {
                const provider = event.target.value as ArtworkSettings["provider"];
                const entry = ARTWORK_PROVIDERS.find((item) => item.name === provider);
                const model = entry?.defaultModel ?? artwork.model;
                const size = supportsOpenAIImageSize(provider, model, artwork.size) ? artwork.size : openAIImageSizeOptions(model, artwork.aspectRatio)[0]!;
                onChange({ ...artwork, provider, model, size });
              }}
            >
              {ARTWORK_PROVIDERS.map((item) => <option key={item.name} value={item.name}>{item.name === "openai" ? "OpenAI" : "Gemini"}</option>)}
            </select>
          </Field>
          <Field label="Image model">
            <select
              value={artwork.model}
              onChange={(event) => {
                const model = event.target.value;
                const size = supportsOpenAIImageSize(artwork.provider, model, artwork.size) ? artwork.size : openAIImageSizeOptions(model, artwork.aspectRatio)[0]!;
                onChange({ ...artwork, model, size });
              }}
            >
              {artworkModelOptions.map((value) => <option key={value} value={value}>{
                value === "gemini-nano-banana-3" ? "Nano Banana 3"
                : value === "gemini-3.1-flash-image" ? "Nano Banana 2 · Gemini 3.1 Flash Image"
                : value
              }</option>)}
            </select>
            <small className="field-note">{geminiArtwork ? artwork.model : "Switching the provider selects its default model."}</small>
          </Field>
          <Field label={geminiArtwork ? "Generation size" : "Generation quality"}>
            <select
              value={artwork.quality}
              disabled={generationTiers?.length === 1}
              onChange={(event) => onChange({ ...artwork, quality: event.target.value as ArtworkSettings["quality"] })}
            >
              {(["low", "medium", "high"] as const).map((quality) => {
                const tier = estimateNativeDimensions(generationTiers, qualityTierIndex(quality));
                return <option key={quality} value={quality}>{tier ? `${tier.label} · ${formatDimensions(tier)}` : quality[0]!.toUpperCase() + quality.slice(1)}</option>;
              })}
            </select>
            <small className="field-note">{generationTiers?.length === 1
              ? "This model generates at 1K. Set a larger final resolution below to upscale locally."
              : geminiArtwork
                ? "Larger sizes cost more per image. Start with 1K for drafts or 2K for 1080p chapter video."
                : "Generation effort and cost per image. Set the final size under Output Quality."}</small>
          </Field>
          <Field label="Aspect ratio">
            <select
              value={artwork.aspectRatio}
              onChange={(event) => {
                const aspectRatio = event.target.value as ArtworkSettings["aspectRatio"];
                const size = geminiArtwork ? artwork.size : openAIImageSizeOptions(artwork.model, aspectRatio)[0]!;
                onChange({ ...artwork, aspectRatio, size });
              }}
            >
              <option value="16:9">16:9 · landscape</option>
              <option value="1:1">1:1 · square</option>
              <option value="9:16">9:16 · portrait</option>
            </select>
            {geminiArtwork && <small className="field-note">Gemini generates at the requested ratio. An individual scene can use a different ratio.</small>}
          </Field>
          {!geminiArtwork && <Field label="Generation size">
            <select value={openAISize} onChange={event => onChange({ ...artwork, size: event.target.value as ArtworkSettings["size"] })}>
              {(openAISizes.includes(openAISize) ? openAISizes : [openAISize, ...openAISizes]).map(size =>
                <option key={size} value={size}>{size.replace("x", " × ")}</option>)}
            </select>
            <small className="field-note">Dimensions sent to OpenAI. Set the local production size under Output Quality.</small>
          </Field>}
          <label className={`narration-policy ${artwork.adultContent ? "active" : ""}`}>
            <div><span>IMAGE PROMPTS</span><b>Mature (21+) artwork style</b><small>Tasteful, more seductive styling for female characters. No explicit content.</small></div>
            <input type="checkbox" checked={artwork.adultContent} onChange={(event) => onChange({ ...artwork, adultContent: event.target.checked })} />
            <i aria-hidden="true" />
          </label>
        </section>
        <section className="settings-subsection"><h4>Output Quality</h4>
          <Field label="Final resolution">
            <select
              value={artwork.outputResolution}
              onChange={(event) => onChange({ ...artwork, outputResolution: event.target.value as ArtworkSettings["outputResolution"] })}
            >
              <option value="native">Keep generated size</option>
              <option value="720p">720p</option>
              <option value="1080p">1080p</option>
              <option value="1440p">1440p</option>
              <option value="2160p">4K (2160p)</option>
            </select>
            <small className="field-note">{outputSize
              ? `Expected artwork size at the book’s aspect ratio is ${formatDimensions(outputSize)}. ${
                outputPlan?.action === "upscale" ? "Studio upscales locally."
                : outputPlan?.action === "normalize" ? "Studio resizes locally to the selected dimensions."
                : artwork.outputResolution !== "native" && artwork.upscaling === "off" ? "With upscaling off, Studio keeps the generated image."
                : "Studio keeps the generated dimensions."
              }`
              : "Sets the production artwork size. Set the video resolution separately under Video."}</small>
          </Field>
          <Field label="Upscaling">
            <select
              value={artwork.upscaling}
              disabled={artwork.outputResolution === "native"}
              onChange={(event) => onChange({ ...artwork, upscaling: event.target.value as ArtworkSettings["upscaling"] })}
            >
              <option value="off">Off · use the provider's image as-is</option>
              <option value="automatic">Automatic · resize to final resolution</option>
              <option value="always">Always</option>
            </select>
          </Field>
          <Field label="Upscaler">
            <select value={artwork.upscaler} disabled={artwork.outputResolution === "native" || artwork.upscaling === "off"} onChange={(event) => onChange({ ...artwork, upscaler: event.target.value as ArtworkSettings["upscaler"] })}>
              <option value="ffmpeg-lanczos">Clean resize · Lanczos</option>
              <option value="local-realesrgan">Local AI · Real-ESRGAN</option>
            </select>
            <small className="field-note">Both options run locally. Choose a fixed final resolution and enable upscaling to use this setting.</small>
          </Field>
        </section>
  </>;
}

export function ReferenceSheetFields({ provider, model, referenceSheets = defaultReferenceSheetSettings, onChange }: {
  provider: ArtworkSettings["provider"];
  model: string;
  referenceSheets?: ReferenceSheetSettings;
  onChange: (value: ReferenceSheetSettings) => void;
}) {
  return <>
        <h3>Reference sheets</h3>
        <p>Visual Profiles use the story’s artwork provider and model with these separate sheet settings. Sheets are saved at the size returned by the provider.</p>
        <section className="settings-subsection">
          <h4>OpenAI preset</h4>
          <Field label="OpenAI sheet resolution">
            <select value={referenceSheets.openai.size} onChange={event => {
              const settings = referenceSheets;
              onChange({ ...settings, openai: { ...settings.openai, size: event.target.value as typeof settings.openai.size } });
            }}>
              {openAIImageSizeOptions("gpt-image-2.6-flare", "16:9").map(size => <option key={size} value={size}>{size.replace("x", " × ")}</option>)}
            </select>
            {provider === "openai" && <small className="field-note">Current model will request {referenceSheetGenerationSettings("openai", model, referenceSheets).size.replace("x", " × ")}.</small>}
          </Field>
          <Field label="OpenAI sheet quality">
            <select value={referenceSheets.openai.quality} onChange={event => {
              const settings = referenceSheets;
              onChange({ ...settings, openai: { ...settings.openai, quality: event.target.value as ArtworkSettings["quality"] } });
            }}>
              <option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option>
            </select>
          </Field>
        </section>
        <section className="settings-subsection">
          <h4>Gemini preset</h4>
          <Field label="Gemini sheet resolution">
            <select value={referenceSheets.gemini.resolution} onChange={event => {
              const settings = referenceSheets;
              onChange({ ...settings, gemini: { resolution: event.target.value as typeof settings.gemini.resolution } });
            }}>
              <option value="1K">1K</option><option value="2K">2K</option><option value="4K">4K</option>
            </select>
            <small className="field-note">Gemini uses its resolution tier as the quality control. Models limited to 1K generate at 1K.</small>
          </Field>
        </section>
  </>;
}
