# Subscription bridge overhead benchmark

Measured locally on December 9, 2026, with Node 24.18.0. This measures filesystem/orchestration overhead and prompt size, not AI generation time, translation quality, subscription credits, or provider pricing.

## Reproduce

Run `npm run benchmark:agent`. The script creates and removes a temporary synthetic story with 1,600 chronological extraction updates, an existing set of app checkpoints, and one translation request for chapter 1,601. Each capture, repeated `next`, and response submission runs in a fresh Node process. It uses only local replay adapters and a fixed test response, does not load `.env`, and throws on any `fetch` attempt. It never opens or mutates a real story. Fixture construction is reported separately from bridge operations.

For the baseline, the same script was copied into an isolated export of commit `f13aa1f0a12698a64d001ccc7a9dc42fee2d4dfe`, using the same installed dependencies. Three paired runs without the test suite running supplied the medians below. An earlier sample taken alongside tests was excluded. Filesystem and OS caches were not flushed; these are local warm-filesystem measurements.

## Results

| Operation | Before, service time | After, service time | Reduction |
| --- | ---: | ---: | ---: |
| Prepare, confirm, capture request | 4,085 ms | 781 ms | 81% |
| Repeated `next`, same unanswered request | 3,893 ms | 159 ms | 96% |
| Submit response, replay, commit | 4,228 ms | 1,016 ms | 76% |

Including Node startup and imports, median wall times were 4,393 → 1,096 ms for capture, 4,198 → 473 ms for repeated `next`, and 4,538 → 1,334 ms for response submission. Every measured operation reported zero network attempts, and every response submission completed successfully.

The synthetic translation request fell from 47,602 to 34,777 characters (27% smaller), including instructions and source. A separate context stress case with 60 entities and 300 rejected merge pairs fell from 31,916 to 21,705 characters while retaining **60 rather than 32 entities** within the default 32,000-character context budget. It sent zero rejected merge pairs instead of 300. Character counts are not token or credit measurements.

## What changed

- Text snapshots carry existing derived Story Bible checkpoints separately from authoritative content. The normal rebuild still verifies actual chronological inputs before accepting them. Cache files are not published through content transactions or included in content-change fingerprints.
- The bridge saves one private replay prefix outside its disposable snapshot. Each replay verifies history, failed-stage skip decisions, backfills, and canonical overlay bytes before using it. It applies current manual overlays afterward. Invalid, corrupt, or future prefixes cannot supply chapter context.
- Repeated `next` returns the saved unanswered request after checking for story edits, avoiding a duplicate stage execution.
- History reads use bounded concurrency while prefix hashes remain strictly chronological.
- Model context removes rejected-merge bookkeeping and merged ID lists, compacts entity details before dropping useful context, and preserves entity relevance order. Mentioned glossary entries take priority over unrelated locked entries at the selection cap. Translation, narration, and QA serialize context as compact JSON.
- The story-studio skill keeps the same run/cache, uses the request returned by `respond`, and avoids redundant requests and large log/context reads.

Replay continues through the shared pipeline for validation, fingerprints, downstream invalidation, manual overlays, and atomic publication. It still inventories authoritative files, recreates a clean snapshot, and rebuilds other prompt dependencies. This change does not bypass those checks or claim to suspend and resume an in-memory pipeline continuation.

The fixture has one recurring traveler and synthetic summaries; the separate budget fixture exercises dense identity bookkeeping. Real stories with different entity graphs, media, disks, and overlays will have different timings. No content generation or paid smoke test is part of this benchmark.
