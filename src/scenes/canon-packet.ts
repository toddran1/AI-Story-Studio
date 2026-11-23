import type { StoryBible } from "../domain/story-bible.js";
import { normalizeEntitySearch } from "../story-bible/search.js";
import { resolveEntityVisualEvidence } from "../story-bible/visual-evidence-resolution.js";

/** Candidate narration beats provide a compact, dated reference for scene
 * planning. They are guidance only; the narration remains authoritative. */
export function buildSceneCanonPacket(bible: StoryBible, narration: string, chapter: number): string | undefined {
  const paragraphs = narration.split(/\n\s*\n/g).map((part) => part.trim()).filter(Boolean);
  const beats = paragraphs.length > 1 ? paragraphs : (narration.match(/[^.!?。！？]+[.!?。！？]?/gu) ?? []).reduce<string[]>((parts, sentence) => {
    if (!parts.length || parts[parts.length - 1]!.length + sentence.length > 1_500) parts.push(sentence.trim());
    else parts[parts.length - 1] += sentence;
    return parts;
  }, []);
  const known = new Map(bible.canonicalEntities.map((entity) => [entity.id, entity]));
  const selectedBeats = beats.length <= 12 ? beats.map((beat, index) => ({ beat, index }))
    : Array.from({ length: 12 }, (_, position) => {
      const index = Math.round(position * (beats.length - 1) / 11);
      return { beat: beats[index]!, index };
    });
  const rows = selectedBeats.flatMap(({ beat, index }) => {
    const text = normalizeEntitySearch(beat);
    const matched = bible.canonicalEntities.filter((entity) =>
      [entity.canonicalName, entity.originalName, ...entity.aliases].some((name) => {
        const key = normalizeEntitySearch(name);
        return key.length >= 2 && (/\p{Script=Han}/u.test(key)
          ? text.includes(key)
          : ` ${text} `.includes(` ${key} `));
      }),
    ).slice(0, 8);
    if (!matched.length) return [];
    const ids = new Set(matched.map((entity) => entity.id));
    const entities = matched.map((entity) => {
      const resolved = resolveEntityVisualEvidence(entity, chapter);
      const appearance = Object.entries(resolved.values).slice(0, 8).map(([field, evidence]) => ({ field, value: evidence.value.slice(0, 120), chapter: evidence.chapter }));
      const state = bible.chapterState?.find((item) => item.entityId === entity.id);
      return { id: entity.id, name: entity.canonicalName, type: entity.type, state, appearance };
    });
    const relationships = bible.canonicalRelationships.filter((relation) =>
      relation.startChapter <= chapter && (relation.endChapter === undefined || relation.endChapter >= chapter) &&
      ids.has(relation.sourceEntityId) && ids.has(relation.targetEntityId),
    ).slice(0, 4).map((relation) => ({ from: known.get(relation.sourceEntityId)?.canonicalName, to: known.get(relation.targetEntityId)?.canonicalName, relation: relation.type, chapter: relation.startChapter }));
    return [{ beat: index + 1, entities, relationships }];
  });
  while (rows.length && JSON.stringify(rows).length > 12_000) rows.pop();
  return rows.length ? JSON.stringify(rows) : undefined;
}
