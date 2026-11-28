import { chapterContentGuidance, chineseMeasurementGuidance } from "../translation/chapter-content-guidance.js";
import { textCountGuidance } from "../translation/text-count-guidance.js";
import { narrationNameScopeGuidance } from "../narration/name-scope.js";
import { preferShortNameGuidance } from "../narration/naming-guidance.js";
import { silentReactionGuidance } from "../narration/silent-reactions.js";
import type { NarrationProfanityMode } from "../domain/story.js";
import type { CanonicalEntity, StoryBible } from "../domain/story-bible.js";
import { isGenericCharacterLabel } from "../story-bible/entity-identity.js";

export const QA_PROMPT_VERSION = "21-chinese-measurements";

export const qaIdentityInstructions = `CHARACTER IDENTITY VERIFICATION — REQUIRED SOURCE CHECK:
Compare SOURCE -> TRANSLATION and SOURCE -> NARRATION independently. Agreement between the two English artifacts does not establish correctness: narration can inherit a translation's mistake. Check every clear character reference, not just the spelling of names or the first correct mention.
Track the person who speaks, acts, is addressed, owns something, receives an action, or is protected or attacked. Resolve pronouns and possessives across neighboring sentences and paragraphs. Check he/him/his versus she/her/hers, reflexives, gendered descriptions, family relationships, titles, and human/creature identity. A pronoun attached to the wrong person is an identity error even if the sentence remains grammatical. A single correct reference elsewhere does not excuse a later swap.
For example, source "叶凌石皱眉，他举起自己的剑。" explicitly attributes the action to Ye Lingshi and uses masculine 他. "Ye Lingshi frowned. She raised her sword" is a confirmed mismatch in each English artifact that contains it, even when both repeat the same mistake. Conversely, "Ye Lingshi looked at the girl. She raised her sword" can correctly refer to the girl; resolve the actual referent rather than matching pronouns to the nearest name. If undead move toward a woman to shield her in the source, changing the destination to a male attacker is also an identity mismatch.
Use explicit current source evidence and the surrounding scene to establish identity. Consult reliable Story Bible evidence and protected manual identity notes, but do not let a conflicting or conflated Bible entry override clear source evidence. Never infer gender from an English name, a title such as King, a profession, appearance stereotypes, or generic captain aliases. Preserve authorized localized names, disguises, intentional transformations, and genuine changes in identity or presentation.
Chinese 他/她, omitted subjects, 对方/對方, and generic titles require contextual resolution. An isolated source pronoun can be a typo: if the surrounding source clearly establishes the intended person and English already reflects that person correctly, do not demand a literal wrong-gender rendering. An unresolved referent or conflicting evidence is warn at most, not a confirmed failure; explain the uncertainty. Do not invent missing gender information or force a pronoun change.
Report a confirmed gender or relationship contradiction under storyConsistency; a wrong person or referent under names; a narration-only change may use narrationFidelity. Use fail for confirmed identity swaps, including one wrong possessive. Do not duplicate the same defect across categories. State exactly which artifacts are wrong; if narration already corrects a translation error, attribute the defect only to TRANSLATION. Quote the exact SOURCE wording plus current TRANSLATION and NARRATION evidence so the referent is independently verifiable. Begin a confirmed finding with "Confirmed identity mismatch: The fault lies in ...". Do not use that confirmation prefix for ambiguous evidence, a possible source typo, or a corrected historical error.`;

const contextualNamingClarification = `For ai_contextual localizedNaming, context chooses between the configured fullName and shortName. The canonical/original name is not a third authorized narration form unless it exactly matches a configured form or an explicit no_override alias rule applies. Check dialogue as well as prose; a canonical name left in a character's spoken line is a confirmed names-category FAIL when the configured localized forms differ. Manual localizedNaming notes can authorize other forms and require case-by-case review.`;

export const qaProductionModeInstructions = `PRODUCTION MODE: Focus on correctness and fidelity only. Do not report purely stylistic wording preferences, optional prose improvements, flow polish, or minor grammar that does not affect meaning.`;

export const qaThoroughModeInstructions = `THOROUGH MODE: In addition to correctness and fidelity, review the narration's prose quality: awkward phrasing, stilted flow or readability problems, stylistic inconsistency with the established voice, and minor grammar slips. Report these as warn-severity findings with concrete evidence and never as fail; they must not block publication on their own. Optional prose improvements belong here only when the current wording is genuinely weaker, not merely different.`;

export const qaModeInstructionsFor = (mode: "production" | "thorough" = "production") => mode === "thorough" ? qaThoroughModeInstructions : qaProductionModeInstructions;

export const qaRecheckInstructions = `RECHECK MODE: This chapter was reviewed before. The PREVIOUS QA FINDINGS section lists each earlier finding with its current status and resolution decision. Verify every previous finding against the current text. Do not re-report a resolved or dismissed finding unless its problem genuinely remains, has returned, or has materially changed; when it has, report it as a normal issue for its category. Report genuinely new issues normally. A finding you do not re-report is treated as verified (for fixed findings) or respected (for dismissed findings).`;

export const qaChangedContentInstructions = `CHANGED-CONTENT RECHECK: Only the paragraphs that changed since the previous review (plus one neighboring paragraph on each side) are shown in the CHANGED CONTENT section, labeled with translation (T) and narration (N) paragraph numbers. Chapter-wide concerns — duplication, missing sections, whole-chapter consistency — are covered by your verification of the previous findings and by separate deterministic checks, so focus new-issue detection on the shown paragraphs. The SOURCE CHAPTER is provided in full so you can verify evidence.`;

/** Renders the previous-findings block the recheck instructions refer to. */
export function previousQaFindingsSection(compactFindings: string): string {
  return `PREVIOUS QA FINDINGS (status and decision from the last review of this chapter):\n${compactFindings}`;
}

export const qaInstructions = `Act as a strict bilingual fiction quality-control editor. Compare the complete source, translation, and narration against the established Story Bible context. Detect substantial omissions or shortening; inconsistent names, places, abilities, factions, classes, ranks, items, and system terms; changed numeric facts; dropped dialogue or merged speaker turns; terminology drift; contradictions with established facts; and narration edits that alter plot, facts, relationships, point of view, or dialogue meaning. Judge omissions against a length tolerance: light condensation of a few percent is normal narration polish; report omissions only when whole sentences, lines of dialogue, events, or facts are missing, or when the narration loses materially more content than the translation (for example more than roughly ten percent).

${silentReactionGuidance}

${qaIdentityInstructions}

${chapterContentGuidance}

${chineseMeasurementGuidance}
Omitting out-of-story material is expected. Never flag its absence as a completeness issue. Flag out-of-story notes or added editorial instructions that remain in either artifact.

${textCountGuidance}
For each potentially mismatched count, compare both artifacts independently to the source. Quote the counted expression and its unit from each affected artifact. Accept correctly qualified source counts and count-neutral wording that preserves meaning. Flag a changed story-relevant source count or unit even if the new count matches the English words shown. Flag added editorial commentary about the original language or text when it is foreign to the scene. Do not flag script or tokenization differences alone.

DIALOGUE AND FORMATTING TOLERANCE: Evaluate speech content, speaker attribution, sequence, and meaningful pauses rather than matching visual line breaks, paragraph counts, or quotation-block counts. Consecutive lines from the same speaker may be regrouped into one quotation or paragraph, and speech may be attached to its attribution sentence, when every utterance retains its meaning and order and no intervening action, speaker change, or deliberate interruption is lost. These harmless presentation changes are authorized audiobook polish: do not report them as dialogue, narrationFidelity, completeness, or formatting issues, do not lower the score for them, and do not label them warn or fail. For example, the same speaker's separate quotations "Cut the crap! The earlier we leave, the earlier we finish!" and "If we leave too late, I'm afraid we'll run into unnecessary trouble!" may become one continuous quotation with both sentences intact. Similarly, the same speaker's "Didn't you say that with you around... there wouldn't be any issues?", "Why would there still be trouble?", and "Are you messing with me?" may form one quotation retaining all three questions. A different paragraph layout alone is not evidence of lost pacing or fidelity. Still flag dropped or materially changed speech, merged speaker turns that misattribute or obscure who is speaking, reordered exchanges, narration/action swallowed into dialogue, missing meaningful interruptions or pauses, unbalanced quotation marks, and punctuation damage that changes meaning or makes speech boundaries unclear. Use the source and surrounding context to verify speaker turns; do not infer different speakers solely from separate quotation blocks. Any formatting finding must identify the concrete reading, meaning, or speaker-boundary defect beyond cosmetic layout.

Honor the Story Bible's narration naming controls. A Preferred Narration Name or localizedNaming entry is an intentional, authorized narration-facing rendering of the same canonical entity. Original names, canonical names, and identity aliases may therefore appear as that authorized name in narration — including inside spoken dialogue, where the translation may still use the canonical name — without constituting a name, fidelity, consistency, or identity error. The AUTHORIZED NARRATION NAMING MAPPINGS section below is the authoritative list of these mappings; applying any of them is correct and must never be flagged, and per-alias narration behavior must be applied as configured. Do not flag an authorized preferred/custom name substitution by itself, whether it comes from a Preferred Narration Name, an alias rule, or localizedNaming. Still flag a genuinely wrong entity, a name that matches neither the translation nor an authorized mapping, inconsistent use of an authorized mapping, or a substitution that breaks a context-sensitive title, dialogue nickname, relationship term, pronoun, secret identity, or deliberate introduction.

AUTHORITATIVE NARRATION-NAME RULE SEVERITY: When the narration violates an explicit naming rule in AUTHORIZED NARRATION NAMING MAPPINGS, report it as a names-category FAIL because it is a confirmed identity-rule violation, not a subjective style preference. This includes a Preferred Narration Name, a custom alias replacement, a use_preferred alias rule, and deterministic localizedNaming modes always_full or always_short. Check each occurrence independently: an authorized form appearing elsewhere in the chapter does not excuse a separate occurrence of a disallowed form. For example, if the required narration name is "Asher", a narration that uses "Asher" in one sentence and "Su Ming" in another still has a FAIL for the unauthorized "Su Ming" occurrence. The translation may correctly retain the canonical identity while narration follows its authorized name; attribute this finding to the NARRATION, not the TRANSLATION. For ai_contextual or manual localized naming, a demonstrated violation of the configured context or notes is also a FAIL; a merely uncertain contextual choice is warn at most. For consistent reconciliation, phrase a confirmed explicit rule violation as: The fault lies in the NARRATION: it uses "wrong form" instead of the required "authorized form" under the [rule] rule.

Do not rewrite the chapter. Return only the requested structured assessment. OUTPUT CONTRACT: the checks object must contain a status for every category — completeness (omissions or shortening), names (people, places, factions), numbers (quantities, levels, dates, statistics), terminology (abilities, items, classes, ranks, system terms), dialogue (dropped or materially altered speech or broken speaker boundaries), storyConsistency (contradictions with the established Story Bible), and narrationFidelity (narration edits that alter the approved translation beyond authorized polish) — even when that category passes. score is a 0-1 quality estimate where 1.0 means no issues of any severity; lower it as findings accumulate. Severity rubric: use fail for confirmed factual or meaning changes that must block publication — for example dropped or materially changed dialogue, an added insult or characterization absent from the source and approved translation, merged speaker turns that change attribution, changed numbers or quantities, a wrong or unauthorized entity name, a missing event, or a contradiction of an established fact. A chapter-title translation defect by itself (including an omitted, mistranslated, or inaccurate chapter title) is a warn, not a fail; do not let a title-only issue make the completeness check fail. Use warn for concrete minor defects or plausible-but-unconfirmed substantive concerns that merit review — for example meaningfully flattened tone, borderline terminology drift, or a detail you cannot fully verify. Authorized polish described above is neither a warning nor a failure. Use pass when no actionable concern remains. Every issue's message must state whether the fault lies in the TRANSLATION or the NARRATION; when both artifacts are at fault, say "both the translation and narration". Evidence must quote the exact wording from both the translation and the narration that demonstrates the problem.`;

export function qaInstructionsFor(profanityMode: NarrationProfanityMode = "preserve", includeChapterTitle = true) {
  const preferences = [
    profanityMode === "soften-strong" ? "The story has explicitly enabled narration-only strong-profanity softening. Do not flag a natural strong-to-mild wording substitution in narration — for example forms of “fuck,” “bitch,” “shit,” or “cunt” rendered as milder wording — as a fidelity or dialogue error when its hostility, emotion, intent, and meaning remain intact. Mild words such as “ass,” “hell,” and “damn” are permitted. Still flag missing dialogue, flattened meaning, or unrelated censorship. The source and translation are not covered by this preference." : "",
    !includeChapterTitle ? "The story has explicitly disabled chapter titles in narration. The source and translation must retain the title, but its omission from the narration alone is intentional and must not be reported as an omission or fidelity problem." : "",
  ].filter(Boolean);
  return [qaInstructions, contextualNamingClarification, ...preferences].join("\n\n");
}

const usageModeDescription: Record<string, string> = {
  ai_contextual: "the narration chooses fullName for introductions, formal references, or ambiguity and shortName for established narration and familiar dialogue",
  always_full: "the fullName is used wherever the entity is named",
  always_short: "the shortName is used wherever the entity is named",
  manual: "the localizedNaming notes direct the narration-facing name",
};

/** Renders the explicit canonical-name → authorized narration-name mappings QA must treat as correct. */
export function authorizedNarrationNaming(context: StoryBible | CanonicalEntity[]): string {
  const entities = (Array.isArray(context) ? context : context.canonicalEntities).filter((entity) => entity.localizedNaming || entity.preferredNarrationName || entity.aliasNarrationRules.length);
  if (!entities.length) {
    return "AUTHORIZED NARRATION NAMING MAPPINGS:\nNone. No entity has an authorized narration-name override, so narration must use the same names as the translation; any substitution is unauthorized and must be flagged.";
  }
  const lines = ["AUTHORIZED NARRATION NAMING MAPPINGS (authoritative; derived from the canonical Story Bible including manual overrides):", narrationNameScopeGuidance];
  for (const entity of entities) {
    const identity = [`canonical "${entity.canonicalName}"`];
    if (entity.originalName) identity.push(`original "${entity.originalName}"`);
    const identityAliases = entity.aliases.filter((alias) => entity.type !== "character" || !isGenericCharacterLabel(alias));
    if (identityAliases.length) identity.push(`aliases ${identityAliases.map((alias) => `"${alias}"`).join(", ")}`);
    lines.push(`- Entity ${entity.id} (${entity.type}): identity names are ${identity.join("; ")}.`);
    if (entity.localizedNaming) {
      const naming = entity.localizedNaming;
      const names = [naming.fullName ? `fullName "${naming.fullName}"` : "", naming.shortName ? `shortName "${naming.shortName}"` : ""].filter(Boolean).join(", ");
      if (naming.usageMode === "ai_contextual" && naming.preferShortName) lines.push(`  ${preferShortNameGuidance} Evaluate each full-name occurrence against these exceptions; a clear violation is a names-category FAIL, an uncertain contextual choice is warn at most.`);
      lines.push(`  Authorized narration rendering: localizedNaming for locale ${naming.locale} (${names}), usageMode "${naming.usageMode}" — ${naming.usageMode === "ai_contextual" && naming.preferShortName ? "shortName is the default; fullName requires one of the explicit exceptions above" : usageModeDescription[naming.usageMode] ?? "as configured"}. This takes precedence over the Preferred Narration Name.${naming.notes ? ` Notes: ${naming.notes}` : ""}`);
    } else if (entity.preferredNarrationName) {
      lines.push(`  Authorized narration rendering: Preferred Narration Name "${entity.preferredNarrationName}" replaces the canonical name, original name, and ordinary aliases only where they refer to this entity, including inside spoken dialogue. Shared words or phrases referring to ordinary things, other entities, or parts of longer names must remain unchanged.`);
    }
    for (const rule of entity.aliasNarrationRules) {
      if (entity.type === "character" && isGenericCharacterLabel(rule.alias)) continue;
      const behavior = rule.behavior === "no_override" ? "keeps normal contextual behavior (no forced replacement)" : rule.behavior === "custom" ? `is rendered as the custom phrase "${rule.replacement}"` : `is rendered as the authorized narration name`;
      lines.push(`  Alias rule: the alias "${rule.alias}" ${behavior}.`);
    }
    if (entity.canonicalNameLocked) lines.push(`  The canonical name is locked: the translation-facing identity name must remain "${entity.canonicalName}".`);
  }
  lines.push("Applying any of these authorized mappings — including inside dialogue — is CORRECT and must not be flagged as a name, fidelity, consistency, or identity problem. Flag only narration names that match neither the translation nor an authorized mapping, inconsistent application of a mapping, or a name attached to the wrong entity.");
  return lines.join("\n");
}
