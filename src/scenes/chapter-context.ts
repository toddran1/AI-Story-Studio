import { storyPaths } from "../storage/paths.js";
import { readTextIfExists } from "../storage/story-files.js";

const boundaryLength = 1200;

/** Nearby passages are framing context. The current production's narration owns the timeline. */
export async function loadSceneChapterContext(root: string, slug: string, firstChapter: number, lastChapter = firstChapter) {
  const boundaries = [
    { chapter: firstChapter - 2, position: "before" },
    { chapter: firstChapter - 1, position: "before" },
    { chapter: lastChapter + 1, position: "after" },
    { chapter: lastChapter + 2, position: "after" },
  ] as const;
  const excerpts = await Promise.all(boundaries.filter(({ chapter }) => chapter > 0).map(async ({ chapter, position }) => {
    const paths = storyPaths(root, slug, chapter);
    const narration = (await readTextIfExists(paths.narration))?.trim();
    const passage = narration || (await readTextIfExists(paths.english))?.trim();
    if (!passage) return undefined;
    const excerpt = position === "before" ? passage.slice(-boundaryLength) : passage.slice(0, boundaryLength);
    return { chapter, position, excerpt };
  }));
  return excerpts.flatMap(excerpt => excerpt ? [excerpt] : []);
}
