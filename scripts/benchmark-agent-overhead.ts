/** Synthetic local-only benchmark. Each bridge operation runs in a fresh process
 * to model CLI replay rather than benefiting from process-local prefix caches. */
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { atomicWrite, atomicWriteJson } from "../src/storage/atomic-write.js";
import { storyPaths } from "../src/storage/paths.js";
import { storyBibleUpdateSchema, canonicalEntitySchema, emptyStoryBible } from "../src/domain/story-bible.js";
import { rebuildStoryBibleBeforeChapter } from "../src/story-bible/rebuild.js";
import { retrieveRelevantContext } from "../src/story-bible/retrieval.js";
import { prepareAgentRun, confirmAgentRun, nextAgentRequest, submitAgentResponse } from "../src/agent-processing/service.js";
import { testStory } from "../tests/helpers.js";

let networkAttempts = 0;
globalThis.fetch = (() => { networkAttempts++; throw new Error("Network forbidden in local benchmark"); }) as typeof fetch;
const [phase, fixtureRoot, countArg] = process.argv.slice(2);
const chapters = Number(countArg ?? 1600);
if (!Number.isSafeInteger(chapters) || chapters < 1) throw new Error("Invalid chapter count");
if (!phase) {
  const root = await mkdtemp(join(tmpdir(), "story-agent-benchmark-"));
  try {
    const results: Record<string, unknown> = {};
    for (const step of ["setup", "capture", "pending", "respond", "context"]) {
      const started = performance.now();
      const child = spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(import.meta.url), step, root, String(chapters)], {
        encoding: "utf8", env: { ...process.env, LOG_LEVEL: "silent" }, maxBuffer: 1024 * 1024,
      });
      if (child.status !== 0) throw new Error(`${step}: ${child.stderr || child.stdout}`);
      results[step] = { ...JSON.parse(child.stdout), wallMs: Math.round(performance.now() - started) };
    }
    process.stdout.write(`${JSON.stringify({ chapters, synthetic: true, results }, null, 2)}\n`);
  } finally { await rm(root, { recursive: true, force: true }); }
} else {
  if (!fixtureRoot) throw new Error("Missing fixture root");
  const root = fixtureRoot;
  const started = performance.now();
  let detail: Record<string, unknown> = {};
  if (phase === "setup") {
    await atomicWriteJson(storyPaths(root, "demo-story", 1).storyConfig, testStory());
    for (let chapter = 1; chapter <= chapters; chapter++) {
      await atomicWriteJson(storyPaths(root, "demo-story", chapter).bibleUpdate, storyBibleUpdateSchema.parse({
        chapterSummary: `The travelers search the northern city in chapter ${chapter}.`,
        characters: [{ originalName: "林遥", canonicalEnglishName: "Lin Yao", description: "A traveler carrying a lamp.", firstSeenChapter: 1, lastSeenChapter: chapter }],
      }));
    }
    await atomicWrite(storyPaths(root, "demo-story", chapters + 1).original, "林遥提灯走进北城。他说：“我们到了。”");
    await rebuildStoryBibleBeforeChapter(root, "demo-story", chapters + 1); // existing app checkpoints
  } else if (phase === "capture") {
    const plan = await prepareAgentRun(root, { story: "demo-story", chapters: [chapters + 1], stages: ["translation"], agent: "codex", model: "local-benchmark", force: true });
    await confirmAgentRun(root, "demo-story", plan.id, plan.planFingerprint);
    const run = await nextAgentRequest(root, "demo-story", plan.id);
    if (!run.request) throw new Error(`Expected request: ${JSON.stringify(run.steps)}`);
    await writeFile(join(root, "request.json"), JSON.stringify({ run: run.id, request: run.request.id }));
    detail = { promptCharacters: (run.request.input?.length ?? 0) + (run.request.instructions?.length ?? 0) };
  } else if (phase === "pending" || phase === "respond") {
    const saved = JSON.parse(await readFile(join(root, "request.json"), "utf8"));
    if (phase === "pending") {
      const run = await nextAgentRequest(root, "demo-story", saved.run);
      if (run.request?.id !== saved.request) throw new Error("Request changed");
    } else {
      const response = join(root, "response.txt");
      await writeFile(response, 'Lin Yao carried his lamp into the northern city. He said, "We have arrived."');
      const run = await submitAgentResponse(root, "demo-story", saved.run, saved.request, response);
      if (run.status !== "complete" || run.steps.some(step => step.status !== "complete")) throw new Error(JSON.stringify(run.steps));
      detail = { status: run.status };
    }
  } else if (phase === "context") {
    const bible = emptyStoryBible();
    for (let index = 1; index <= 60; index++) bible.canonicalEntities.push(canonicalEntitySchema.parse({
      id: `ent_${String(index).padStart(24, "0")}`, type: "character", canonicalName: `Person ${index}`, originalName: `角色${index}号`, firstAppearance: 1, lastKnownAppearance: 8,
    }));
    bible.rejectedMergePairs = Array.from({ length: 300 }, () => [bible.canonicalEntities[0]!.id, bible.canonicalEntities[1]!.id]);
    const context = retrieveRelevantContext(bible, "角色60号", 10);
    detail = { characters: JSON.stringify(context).length, retainedEntities: context.canonicalEntities.length, reviewPairs: context.rejectedMergePairs.length };
  } else throw new Error("Unknown phase");
  if (networkAttempts) throw new Error("Unexpected network attempt");
  process.stdout.write(JSON.stringify({ durationMs: Math.round(performance.now() - started), networkAttempts, ...detail }));
}
