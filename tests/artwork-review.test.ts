import { describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { artworkRepairDirection } from "../src/artwork/repair.js";
import { serializeArtworkReviewInput } from "../src/artwork/review-input.js";
import { runArtworkReview } from "../src/artwork/review.js";
import { sceneSchema } from "../src/scenes/types.js";
import {
  focusedArtworkFindings, mergeArtworkRecheck, scoreArtworkReview, visualCheckSchema, VISUAL_CHECK_CATEGORIES,
  type VisualCheck,
} from "../src/artwork/visual-check.js";

const match = { status: "match", observation: "The visible requirement is met." } as const;
function verdict(requestId: string, findings: Partial<VisualCheck> = {}) {
  return visualCheckSchema.parse({
    ...Object.fromEntries(VISUAL_CHECK_CATEGORIES.map(category => [category, match])),
    summary: requestId, imageFingerprint: "source", targetFingerprint: "shot",
    checkedAt: "2026-12-22T20:00:00Z", requestId, promptVersion: "fixture", provider: "openai", model: "fixture",
    ...findings,
  });
}

describe("artwork QA safeguards", () => {
  it("keeps distant extras and incidental temple strands advisory without ignoring a real wardrobe or framing defect", () => {
    const check = verdict("initial", {
      crowdDiversity: { status: "mismatch", impact: "advisory", observation: "Distant figures share dark coats." },
      signatureFeatures: { status: "mismatch", impact: "advisory", observation: "Subtle gray temple hairs are hard to see." },
      composition: { status: "mismatch", impact: "blocking", observation: "The required full-body view cuts off both shoes." },
    });
    expect(focusedArtworkFindings(check)).toEqual([]);
    expect(scoreArtworkReview(check, 80).mismatches.map(item => item.category)).toEqual(["composition"]);
  });

  it("requires explicit new evidence before escalating a disputed crowd observation into a repair", () => {
    const initial = verdict("initial", { crowdDiversity: { status: "uncertain", observation: "Extras are tiny and indistinct." } });
    const focused = verdict("focused", { crowdDiversity: { status: "mismatch", observation: "The tiny extras look alike." } });
    expect(scoreArtworkReview(mergeArtworkRecheck(initial, focused, ["crowdDiversity"], false), 80).passed).toBe(true);
    const material = verdict("evidence", { crowdDiversity: {
      status: "mismatch", impact: "blocking", defectKey: "repeated-foreground-extra",
      requirement: "Distinct foreground student designs.", observation: "The two readable students beside the gate have identical faces, hair, crest and stance.",
    } });
    expect(scoreArtworkReview(mergeArtworkRecheck(initial, material, ["crowdDiversity"], false), 80).passed).toBe(false);
  });

  it("carries visible existing injuries and empty hands into unrelated second repairs", () => {
    const earlier = verdict("initial", { equipment: { status: "mismatch", defectKey: "unrequested-wristwatch", observation: "Zhang wears a watch." } });
    const current = verdict("repair", {
      equipment: { status: "mismatch", defectKey: "unrequested-wristwatch", observation: "The watch is still on his wrist.", requirement: "Bare wrist and plain cuff" },
      injuries: { ...match, requirement: "Keep the visible red cheek marks on Shen Yao" },
    });
    const plan = artworkRepairDirection(current, scoreArtworkReview(current, 80).mismatches, [earlier]);
    expect(plan.recompose).toBe(true);
    expect(plan.preserve).toContain("Keep the visible red cheek marks on Shen Yao");
    expect(plan.instruction).toContain("Bare wrist and plain cuff");
  });
  it("records the forelock recheck and retains a separately confirmed door defect", () => {
    const initial = verdict("initial", {
      signatureFeatures: { status: "mismatch", observation: "The exposed fringe appears uniformly dark." },
      composition: { status: "mismatch", observation: "The frame gives no visible cue that the door is shuddering." },
    });
    const focused = verdict("focused", { signatureFeatures: { status: "match", observation: "The crop shows the ash-gray forelock." } });
    const disputed = focusedArtworkFindings(initial).map(item => item.category);
    expect(disputed).toEqual(["signatureFeatures"]);
    const merged = visualCheckSchema.parse(mergeArtworkRecheck(initial, focused, disputed, true));
    expect(merged.recheck).toMatchObject({ initial: { requestId: "initial" }, focused: { requestId: "focused" }, usedSignatureCrop: true, categories: disputed });
    expect(scoreArtworkReview(merged, 80)).toMatchObject({ passed: false, mismatches: [expect.objectContaining({ category: "composition" })] });
  });

  it("clears a spoken roster from the count gate when the shot has no exact visible count", () => {
    const initial = verdict("initial", { count: { status: "uncertain", observation: "The overlapping rows do not show whether all forty-eight students are visible." } });
    const focused = verdict("focused", { count: { status: "not_applicable", observation: "Forty-eight is a spoken roster, with no required total in this frame." } });
    expect(scoreArtworkReview(initial, 80).passed).toBe(false);
    expect(scoreArtworkReview(mergeArtworkRecheck(initial, focused, ["count"], false), 80).passed).toBe(true);
  });

  it("preserves verified fixes and requires a repeated visible defect before recomposing", () => {
    const earlier = verdict("before", {
      setting: { status: "mismatch", observation: "The sky remains stormy after the effect ended.", defectKey: "stale-storm-sky" },
      equipment: { status: "mismatch", observation: "Huo has unrequested gloves and shoulder straps." },
    });
    const repaired = verdict("after", {
      setting: { status: "mismatch", observation: "The golden pillar is missing.", defectKey: "missing-pillar" },
      equipment: { ...match, requirement: "Huo has bare hands and an uninterrupted chest on his jumpsuit." },
    });
    const review = scoreArtworkReview(repaired, 80);
    expect(artworkRepairDirection(repaired, review.mismatches, [earlier])).toEqual({
      instruction: "setting: The golden pillar is missing.", preserve: ["Huo has bare hands and an uninterrupted chest on his jumpsuit."], recompose: false,
    });
    expect(artworkRepairDirection(earlier, scoreArtworkReview(earlier, 80).mismatches, [earlier]).recompose).toBe(true);
  });

  it("counts one defect once when facing is flagged under two categories", () => {
    const defect = { status: "mismatch", observation: "Barrett faces away from the doorway.", defectKey: "barrett-door-facing" } as const;
    const review = scoreArtworkReview(verdict("facing", { composition: defect, spatialContinuity: defect }), 80);
    expect(review.mismatches).toHaveLength(1);
    expect(review.passed).toBe(false);
  });

  it("keeps valid JSON, the brief, and the actual reference labels with oversized supporting context", () => {
    const referenceLabels = [{ image: 2, entityId: "asher", entity: "Su Ming", referenceId: "approved-reference" }];
    const shotBrief = "Asher is seen from behind, facing the open door.";
    const payload = serializeArtworkReviewInput({
      shotBrief, productionAspectRatio: null, referenceLabels,
      identityNamesByEntity: [{ entityId: "asher", canonicalName: "Su Ming", equivalentNames: ["Asher Sterling", "Asher"] }],
      resolvedFrame: '長"\n'.repeat(100_000), scene: { summary: "At the door", narration: "長".repeat(50_000) },
      expectedDesign: Array.from({ length: 100 }, (_, index) => ({ entityId: String(index), name: "Entity", description: "長".repeat(5_000) })),
    });
    expect(Buffer.byteLength(payload)).toBeLessThanOrEqual(52_000);
    expect(JSON.parse(payload)).toMatchObject({ referenceLabels, shotBrief, identityNamesByEntity: [{ equivalentNames: ["Asher Sterling", "Asher"] }] });
  });

  it("recovers the two-repair limit from saved versions after interruption", async () => {
    const directory = await mkdtemp(join(tmpdir(), "artwork-repair-resume-"));
    try {
      const sceneId = "scene-001";
      const versions = [1, 2, 3].map(versionNumber => ({
        versionNumber, id: `v${versionNumber}`, sceneId, imagePath: `v${versionNumber}.png`,
        imageFingerprint: `source-${versionNumber}`, prompt: "The doorway shot", promptFingerprint: "shot",
        provider: "openai", model: "fixture", createdAt: "2026-12-22T20:00:00Z",
        ...(versionNumber > 1 ? { provenance: { repair: { sourceVersionId: `v${versionNumber - 1}`, instruction: "Remove the extra straps.", automatic: true } } } : {}),
      }));
      const scene = sceneSchema.parse({
        id: sceneId, startSeconds: 0, endSeconds: 5, summary: "At the door", visualPrompt: "At the door",
        artwork: { status: "complete", review: "unreviewed", versions },
      });
      for (const version of versions) await writeFile(join(directory, `${version.id}.json`), JSON.stringify(verdict(version.id, {
        imageFingerprint: version.imageFingerprint,
        equipment: { status: "mismatch", observation: "The unrequested shoulder straps remain visible." },
      })));
      const result = await runArtworkReview({
        sceneId, versionId: "v3", passingScore: 80, maxRepairs: 2, automatic: true,
        qa: () => { throw new Error("Paid QA must be unnecessary after a saved verdict"); },
        image: () => { throw new Error("The saved repairs already reached the limit"); },
        repair: async () => { throw new Error("The saved repairs already reached the limit"); },
        model: { provider: "openai", model: "fixture" }, scope: { story: "fixture" },
        load: async versionId => ({
          scene, checkPath: join(directory, `${versionId}.json`), imagePath: "unused",
          imageFingerprint: versions.find(version => version.id === versionId)!.imageFingerprint,
          targetFingerprint: "shot", expected: "unused", images: [],
        }),
      });
      expect(result).toMatchObject({ outcome: "limit_reached", repairs: 2, imageRequests: 2, versionId: "v3" });
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});
