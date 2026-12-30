import { queuedOpenAiModes, type QueuedOpenAiMode } from "../llm/openai/queued-processing.js";
import { z } from "zod";
import { StageName, stageNameSchema } from "../domain/chapter.js";
import { canonicalEntitySchema } from "../domain/story-bible.js";
import type { Story } from "../domain/story.js";
import { inspectStageArtifacts } from "./artifact-state.js";
import type { PipelineOptions } from "../pipeline/chapter-pipeline.js";
import { alignStoredChapter } from "../alignment/chapter-alignment.js";
import type { AlignmentConfig, AlignmentEngine } from "../alignment/types.js";
import { generateStoredSubtitles } from "../subtitles/chapter-subtitles.js";
import { planStoredScenes } from "../scenes/manifest.js";
import { generateReviewedChapterArtwork } from "../artwork/chapter-review.js";
import { renderStoredChapterVideo } from "../video/chapter-video.js";
import type { LLMProvider } from "../llm/provider.js";
import type { ImageProviderSource } from "../artwork/providers.js";
import { resolveImageProvider } from "../artwork/providers.js";
import type { VideoProcessor } from "../video/renderer.js";
import { fingerprint } from "../utils/hash.js";
import { BatchStage, batchStageSchema } from "./stage-selection.js";
import { qaResultSchema } from "../domain/qa.js";
import { readJsonIfExists } from "../storage/story-files.js";
import { storyPaths } from "../storage/paths.js";
import { mapLimit } from "../utils/map-limit.js";

/** `context` is a local, derived artifact. It is deliberately visible in plans
 * even though it is not a user-selectable Chapter stage. */
export const stageExecutionNodeSchema = z.union([stageNameSchema, z.literal("context")]);
export type StageExecutionNode = z.infer<typeof stageExecutionNodeSchema>;
export const stageExecutionModeSchema = z.preprocess((value) => value === "through" ? "prerequisites" : value, z.enum(["selected", "prerequisites"]));
export type StageExecutionMode = z.infer<typeof stageExecutionModeSchema>;
const canonicalStageExecutionInputSchema = z.object({
  chapters: z.array(z.number().int().positive()).min(1).max(2_000),
  stages: z.array(batchStageSchema).min(1).max(batchStageSchema.options.length),
  mode: stageExecutionModeSchema.default("selected"),
  force: z.boolean().default(false),
  executionPolicy: z.enum(["standard", "chapter-stage"]).default("standard"),
  continueOnError: z.boolean().default(false),
  openAiProcessing: z.enum(queuedOpenAiModes).optional(),
  processingRunId: z.uuid().optional(),
  expectedPlanFingerprint: z.string().length(64).optional(),
  allowUnprofiledEntityIds: z.array(canonicalEntitySchema.shape.id).max(10_000).optional(),
  dryRun: z.boolean().default(false),
}).strict().transform((input) => ({ ...input, chapters: [...new Set(input.chapters)].sort((left, right) => left - right), stages: orderedBatchStages(input.stages) }));
export const stageExecutionInputSchema = z.preprocess((value) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const input = value as Record<string, unknown>;
  const { stage, selectedStage, ...rest } = input;
  const legacyStage = stage ?? selectedStage;
  return { ...rest, ...(rest.stages === undefined && legacyStage !== undefined ? { stages: [legacyStage] } : {}) };
}, canonicalStageExecutionInputSchema);

export type { ArtifactAvailability, ArtifactFreshness, StageArtifactState } from "./artifact-state.js";
import type { ArtifactAvailability, ArtifactFreshness, StageArtifactState } from "./artifact-state.js";
export type StageExecutionPlan = {
  executionPolicy: StageExecutionPolicy;
  selectedStages: BatchStage[];
  sourceOnlyStoryBible?: boolean;
  mode: StageExecutionMode;
  force: boolean;
  prerequisitesComplete: boolean;
  runStages: StageExecutionNode[];
  reusedStages: Array<{ stage: StageExecutionNode; state: ArtifactFreshness }>;
  missingStages: StageExecutionNode[];
  blockedStages: StageExecutionNode[];
  entries: StageExecutionEntry[];
  artifacts: StageArtifactState[];
  reason: string;
};
export type StageExecutionPolicy = "standard" | "chapter-stage";
export type StageExecutionAction = "selected-run" | "prerequisite-run" | "reuse" | "blocked";
export type StageExecutionEntry = { stage: StageExecutionNode; action: StageExecutionAction; reason: string; availability: ArtifactAvailability; freshness?: ArtifactFreshness; requiredBy: BatchStage[] };
export type StageExecutionBatchPlan = {
  chapters: Array<{ chapter: number } & StageExecutionPlan>;
  summary: {
    chapterCount: number; selectedStages: BatchStage[]; mode: StageExecutionMode; force: boolean;
    operationCount: number; reusedCount: number; blockedOperations: number; blockedChapters: number;
    plannedByStage: Partial<Record<StageExecutionNode, number>>; reusedByStage: Partial<Record<StageExecutionNode, number>>; blockedByStage: Partial<Record<StageExecutionNode, number>>;
    addedPrerequisites: StageExecutionNode[]; providerOperations: { llm: number; tts: number; images: number };
  };
  fingerprint: string;
};

// This is the processing graph, not the visual tab order. Keep it here so
// planning and invalidation use the same source of truth.
const dependencies: Record<StageExecutionNode, StageExecutionNode[]> = {
  ingestion: [],
  translation: ["ingestion"],
  narration: ["translation"],
  qa: ["ingestion", "narration"],
  storyBible: ["narration", "qa"],
  context: ["storyBible"],
  continuity: ["context", "storyBible"],
  // The core pipeline loads this chapter's Story Bible update even when
  // context or synthesized audio is retained from an earlier run.
  tts: ["narration", "context", "storyBible"],
  audioMastering: ["tts", "storyBible"],
  alignment: ["audioMastering"],
  subtitles: ["alignment"],
  scenePlanning: ["narration", "context", "audioMastering"],
  artwork: ["scenePlanning"],
  video: ["audioMastering", "subtitles", "artwork"],
};

const allStageOrder = topologicalOrder(Object.keys(dependencies) as StageExecutionNode[]);

export function directStagePrerequisites(stage: StageExecutionNode): readonly StageExecutionNode[] {
  return dependencies[stage];
}

function topologicalOrder(nodes: readonly StageExecutionNode[]): StageExecutionNode[] {
  const result: StageExecutionNode[] = []; const visited = new Set<StageExecutionNode>();
  const visit = (node: StageExecutionNode) => { if (visited.has(node)) return; visited.add(node); for (const dependency of dependencies[node]) visit(dependency); result.push(node); };
  for (const node of nodes) visit(node);
  return result;
}

export function orderedBatchStages(stages: readonly BatchStage[]): BatchStage[] {
  const selected = new Set(stages); return allStageOrder.filter((stage): stage is BatchStage => stage !== "ingestion" && stage !== "context" && selected.has(stage as BatchStage));
}

export function requiredStageNodes(stage: StageExecutionNode): StageExecutionNode[] {
  const result: StageExecutionNode[] = [];
  const visiting = new Set<StageExecutionNode>();
  const visit = (node: StageExecutionNode) => {
    if (visiting.has(node)) return;
    visiting.add(node);
    for (const dependency of dependencies[node]) visit(dependency);
    result.push(node);
  };
  visit(stage);
  return result;
}

export function requiredStageNodesFor(stages: readonly BatchStage[]): StageExecutionNode[] {
  const required = new Set(stages.flatMap((stage) => requiredStageNodes(stage)));
  return allStageOrder.filter((stage) => required.has(stage));
}

/** Processing stages which really depend on `stage`; context is internal. */
export function dependentProcessingStages(stage: StageName): StageName[] {
  const direct = new Map<StageExecutionNode, StageExecutionNode[]>();
  for (const [node, required] of Object.entries(dependencies) as Array<[StageExecutionNode, StageExecutionNode[]]>) {
    for (const dependency of required) direct.set(dependency, [...(direct.get(dependency) ?? []), node]);
  }
  const found = new Set<StageExecutionNode>();
  const visit = (node: StageExecutionNode) => {
    for (const child of direct.get(node) ?? []) if (!found.has(child)) { found.add(child); visit(child); }
  };
  visit(stage);
  return [...found].filter((node): node is StageName => node !== "context");
}

export async function planStageExecution(options: { root: string; story: string; chapter: number; selectedStages: readonly BatchStage[]; mode?: StageExecutionMode; force?: boolean; executionPolicy?: StageExecutionPolicy; storyConfig?: Story }): Promise<StageExecutionPlan> {
  const chapterPolicy = options.executionPolicy === "chapter-stage";
  const mode = chapterPolicy ? "selected" : options.mode ?? "selected"; const force = chapterPolicy || (options.force ?? false); const selectedStages = orderedBatchStages(options.selectedStages);
  if (!selectedStages.length) throw new Error("Select at least one executable stage");
  if (chapterPolicy && selectedStages.length !== 1) throw new Error("Chapter-stage execution requires exactly one target stage.");
  const target = selectedStages[0];
  const sourceOnlyStoryBible = !chapterPolicy && selectedStages.length === 1 && target === "storyBible";
  const selectedNodes: StageExecutionNode[] = chapterPolicy && target === "audioMastering" ? ["tts", "audioMastering"]
    : chapterPolicy && target === "subtitles" ? ["alignment", "subtitles"]
    : chapterPolicy && target === "storyBible" ? ["storyBible", "context"] : selectedStages;
  const stageDependencies = (stage: StageExecutionNode): StageExecutionNode[] => sourceOnlyStoryBible && stage === "storyBible" ? [] : chapterPolicy && stage === "video"
    ? dependencies.video.filter((dependency) => dependency !== "subtitles") : dependencies[stage];
  const requiredFor = (stage: StageExecutionNode): StageExecutionNode[] => {
    const found = new Set<StageExecutionNode>();
    const visit = (node: StageExecutionNode) => { if (found.has(node)) return; found.add(node); stageDependencies(node).forEach(visit); };
    visit(stage); return allStageOrder.filter((node) => found.has(node));
  };
  const required = allStageOrder.filter((stage) => selectedNodes.some((node) => requiredFor(node).includes(stage)));
  const artifacts = await inspectStageArtifacts(options.root, options.story, options.chapter, required);
  const byStage = new Map(artifacts.map((item) => [item.stage, item])); const selected = new Set<StageExecutionNode>(selectedNodes); const entries = new Map<StageExecutionNode, StageExecutionEntry>();
  const requiredBy = (stage: StageExecutionNode) => selectedStages.filter(() => selectedNodes.some((node) => requiredFor(node).includes(stage)));
  const qaNeeded = chapterPolicy && target !== "qa" && required.includes("qa");
  let qaStatus: string | undefined;
  if (qaNeeded && byStage.get("qa")?.availability === "available") {
    try { qaStatus = qaResultSchema.parse(await readJsonIfExists(storyPaths(options.root, options.story, options.chapter).qa)).status; }
    catch { /* The artifact inspector reports invalid QA below. */ }
  }
  const qaProblem = qaNeeded && (byStage.get("qa")?.availability !== "available" || qaStatus !== "pass")
    ? byStage.get("qa")?.availability === "available"
      ? `QA status is ${qaStatus ?? "invalid"}. QA must pass before ${target === "audioMastering" ? "Audio" : target === "storyBible" ? "Context" : target === "scenePlanning" ? "Scenes" : target} can be generated.`
      : `QA data is ${byStage.get("qa")?.availability ?? "missing"}.`
    : undefined;
  const entry = (stage: StageExecutionNode, action: StageExecutionAction, reason: string) => {
    const artifact = byStage.get(stage)!; const value: StageExecutionEntry = { stage, action, reason, availability: artifact.availability, freshness: artifact.freshness, requiredBy: requiredBy(stage) }; entries.set(stage, value); return value;
  };
  const ensurePrerequisite = (stage: StageExecutionNode): StageExecutionEntry => {
    const existing = entries.get(stage); if (existing) return existing;
    const artifact = byStage.get(stage)!;
    if (stage === "qa" && qaProblem) return entry(stage, "blocked", qaProblem);
    if (artifact.availability === "available") return entry(stage, "reuse", `${stage} is available${artifact.freshness === "stale" ? " and stale but usable" : ""}.`);
    if (mode === "selected") return entry(stage, "blocked", `${stage} prerequisite is ${artifact.availability}; selected-only mode will not regenerate it.`);
    const blockedDependency = stageDependencies(stage).map(ensurePrerequisite).find((item) => item.action === "blocked");
    return blockedDependency
      ? entry(stage, "blocked", `${stage} cannot run because ${blockedDependency.stage} is blocked.`)
      : entry(stage, "prerequisite-run", `${stage} is ${artifact.availability} and is required by ${requiredBy(stage).join(", ")}.`);
  };
  if (chapterPolicy) {
    for (const stage of required) {
      if (selected.has(stage)) continue;
      const artifact = byStage.get(stage)!;
      if (stage === "qa" && qaProblem) entry(stage, "blocked", qaProblem);
      else if (artifact.availability !== "available") entry(stage, "blocked", `${stage} prerequisite is ${artifact.availability}.`);
      else entry(stage, "reuse", `${stage} is available${artifact.freshness === "stale" ? " and stale but usable" : ""}.`);
    }
  }
  for (const stage of selectedNodes) {
    const artifact = byStage.get(stage)!;
    if (qaProblem) { entry("qa", "blocked", qaProblem); entry(stage, "blocked", `${stage} cannot run because ${qaProblem}`); continue; }
    if (chapterPolicy) {
      const unavailable = required.filter((node) => !selected.has(node)).map((node) => entries.get(node)!).find((item) => item.action === "blocked");
      if (unavailable) { entry(stage, "blocked", `${stage} cannot run because ${unavailable.stage} is ${unavailable.availability}.`); continue; }
    }
    const scenePlanWillChange = stage === "artwork" && entries.get("scenePlanning")?.action.endsWith("run");
    if (artifact.availability === "available" && !force && !scenePlanWillChange) { entry(stage, "reuse", `${stage} is already available${artifact.freshness === "stale" ? "; stale remains usable" : ""}.`); continue; }
    const blockedDependency = stageDependencies(stage).map((dependency) => selected.has(dependency) ? entries.get(dependency) ?? ensurePrerequisite(dependency) : ensurePrerequisite(dependency)).find((item) => item.action === "blocked");
    if (blockedDependency) entry(stage, "blocked", `${stage} cannot run because ${blockedDependency.stage} is unavailable.`);
    else entry(stage, "selected-run", scenePlanWillChange ? "Artwork must match the new scene plan." : force && artifact.availability === "available" ? "User requested regeneration of the selected stage." : `User selected this ${artifact.availability} stage.`);
  }
  const orderedEntries = allStageOrder.flatMap((stage) => entries.has(stage) ? [entries.get(stage)!] : []);
  const runStages = orderedEntries.filter((item) => item.action === "selected-run" || item.action === "prerequisite-run").map((item) => item.stage);
  const reusedStages = orderedEntries.filter((item) => item.action === "reuse").map((item) => ({ stage: item.stage, state: item.freshness ?? "stale" }));
  const missingStages = artifacts.filter((item) => item.availability !== "available").map((item) => item.stage);
  const blockedStages = orderedEntries.filter((item) => item.action === "blocked").map((item) => item.stage);
  const prerequisitesComplete = blockedStages.length === 0;
  const reason = blockedStages.length ? "One or more selected operations are blocked by unavailable prerequisites." : mode === "selected" ? "Only selected stages will run; usable prerequisites are reused." : "Missing prerequisites are included explicitly; usable prerequisites are reused.";
  return { executionPolicy: options.executionPolicy ?? "standard", selectedStages, ...(sourceOnlyStoryBible ? { sourceOnlyStoryBible: true } : {}), mode, force, prerequisitesComplete, runStages, reusedStages, missingStages, blockedStages, entries: orderedEntries, artifacts, reason };
}

export async function planStageExecutionBatch(options: { root: string; story: string; chapters: readonly number[]; selectedStages: readonly BatchStage[]; mode?: StageExecutionMode; force?: boolean; executionPolicy?: StageExecutionPolicy; storyConfig?: Story; openAiProcessing?: QueuedOpenAiMode }): Promise<StageExecutionBatchPlan> {
  const chapters = await mapLimit([...options.chapters], 4, async (chapter) => ({ chapter, ...await planStageExecution({ ...options, chapter }) }));
  const count = (actions: StageExecutionAction[]) => chapters.flatMap((chapter) => chapter.entries).filter((entry) => actions.includes(entry.action));
  const planned = count(["selected-run", "prerequisite-run"]); const reused = count(["reuse"]); const blocked = count(["blocked"]);
  const stageCounts = (entries: StageExecutionEntry[]) => entries.reduce<Partial<Record<StageExecutionNode, number>>>((result, item) => ({ ...result, [item.stage]: (result[item.stage] ?? 0) + 1 }), {});
  const providerOperations = planned.reduce((totals, item) => { const kind = providerKind(item.stage); if (kind) totals[kind]++; return totals; }, { llm: 0, tts: 0, images: 0 });
  const summary: StageExecutionBatchPlan["summary"] = { chapterCount: chapters.length, selectedStages: orderedBatchStages(options.selectedStages), mode: options.executionPolicy === "chapter-stage" ? "selected" : options.mode ?? "selected", force: options.executionPolicy === "chapter-stage" || (options.force ?? false), operationCount: planned.length, reusedCount: reused.length, blockedOperations: blocked.length, blockedChapters: chapters.filter((chapter) => chapter.blockedStages.length > 0).length, plannedByStage: stageCounts(planned), reusedByStage: stageCounts(reused), blockedByStage: stageCounts(blocked), addedPrerequisites: allStageOrder.filter((stage) => planned.some((entry) => entry.stage === stage && entry.action === "prerequisite-run")), providerOperations };
  const planFingerprint = fingerprint({ chapters: chapters.map((chapter) => ({ chapter: chapter.chapter, entries: chapter.entries, sourceOnlyStoryBible: chapter.sourceOnlyStoryBible })), summary, openAiProcessing: options.openAiProcessing === "standard" ? undefined : options.openAiProcessing });
  return { chapters, summary, fingerprint: planFingerprint };
}

function providerKind(stage: StageExecutionNode): "llm" | "tts" | "images" | undefined {
  if (["translation", "narration", "qa", "storyBible", "continuity", "scenePlanning"].includes(stage)) return "llm";
  if (stage === "tts") return "tts";
  if (stage === "artwork") return "images";
  return undefined;
}

export type StageExecutionProcessor = { run(options: PipelineOptions): Promise<unknown> };
export type StageExecutionRuntime = {
  pipeline: StageExecutionProcessor;
  alignment: { config: AlignmentConfig; engine?: AlignmentEngine };
  scenePlanner?: LLMProvider;
  image?: ImageProviderSource;
  artworkQa?: () => LLMProvider;
  video: VideoProcessor;
};

export function pipelineStopAfterForStages(stages: readonly StageExecutionNode[]): StageName | undefined {
  const core: StageName[] = ["ingestion", "translation", "narration", "qa", "storyBible", "continuity", "tts", "audioMastering"];
  const plannedCore = stages.filter((stage): stage is StageName => core.includes(stage as StageName));
  if (!plannedCore.length) return stages.includes("context") ? "storyBible" : undefined;
  return core[Math.max(...plannedCore.map((stage) => core.indexOf(stage)))]!;
}

/** Execute exactly the stages chosen by `planStageExecution`.  The core
 * pipeline receives the plan, while optional media branches use their existing
 * application services. */
export async function executeStagePlan(options: {
  root: string; story: Story; chapter: number; inputPath: string;
  source?: PipelineOptions["source"]; plan: StageExecutionPlan; runtime: StageExecutionRuntime;
  allowUnprofiledEntityIds?: string[];
  onStageEvent?: PipelineOptions["onStageEvent"];
}): Promise<void> {
  if (options.plan.blockedStages.length) throw new Error(`Cannot execute blocked plan: ${options.plan.blockedStages.join(", ")}`);
  const core: StageName[] = ["ingestion", "translation", "narration", "qa", "storyBible", "continuity", "tts", "audioMastering"];
  const last = pipelineStopAfterForStages(options.plan.runStages);
  if (last) {
    await options.runtime.pipeline.run({ root: options.root, story: options.story, chapter: options.chapter, inputPath: options.inputPath, source: options.source,
      executionStages: options.plan.runStages, sourceOnlyStoryBible: options.plan.sourceOnlyStoryBible, stopAfter: last, onStageEvent: options.onStageEvent });
  }
  for (const stage of options.plan.runStages) {
    if (["context", ...core].includes(stage)) continue;
    if (stage === "alignment") await alignStoredChapter({ root: options.root, storySlug: options.story.slug, chapter: options.chapter, language: options.story.outputLanguage, config: options.runtime.alignment.config, engine: options.runtime.alignment.engine, force: true,
      onEvent: (event) => options.onStageEvent?.({ stage: "alignment", status: event.status, state: event.state }) });
    if (stage === "subtitles") await generateStoredSubtitles({ root: options.root, story: options.story, chapter: options.chapter, force: true,
      onEvent: (event) => options.onStageEvent?.({ stage: "subtitles", status: event.status, state: event.state }) });
    if (stage === "scenePlanning") {
      if (!options.runtime.scenePlanner) throw new Error("Scene planning provider is not configured");
      await planStoredScenes({ root: options.root, story: options.story, chapter: options.chapter, provider: options.runtime.scenePlanner, alignmentConfig: options.runtime.alignment.config, alignmentEngine: options.runtime.alignment.engine, automaticPacing: true, force: true });
    }
    if (stage === "artwork") {
      if (!options.runtime.image || !options.runtime.artworkQa) throw new Error("Artwork generation and visual QA providers are required");
      const result = await generateReviewedChapterArtwork({ root: options.root, story: options.story, chapter: options.chapter,
        provider: resolveImageProvider(options.runtime.image, options.story), qa: options.runtime.artworkQa, allowUnprofiledEntityIds: options.allowUnprofiledEntityIds, force: true });
      const failed = result.artworkReview.filter(item => item.blocking);
      if (failed.length) throw new Error(`Artwork needs review for ${failed.map(item => item.sceneId).join(", ")}`);
    }
    if (stage === "video") await renderStoredChapterVideo({ root: options.root, story: options.story, chapter: options.chapter, processor: options.runtime.video, force: true, allowMissingSubtitles: options.plan.executionPolicy === "chapter-stage" });
  }
}
