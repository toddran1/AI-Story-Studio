# Beast Taming imported-source audit (2026-11-17)

## Scope and provenance

- Local story: `beast-taming-era-infinite-evolution`, 289 chapter `original.txt` files, approximately 2.33 million characters. All 289 imported originals are English, despite `story.json` having `sourceLanguage: "zh-CN"`. The source manifest itself records `language: "en-US"` and an imported English TXT file.
- Publisher edition: Tianxing Erqi's *御兽时代：无限进化* at <https://fanqienovel.com/page/7048976903398493199>. Its directory has 289 chapters, matching the imported chapter count. Chapter 8 is <https://fanqienovel.com/reader/7049132073650487811>.
- The publisher exposed full Chinese text for chapters 1–10. Chapters 11–289 returned locked previews. The later findings below are **internal English contradictions**, not Chinese-verified corrections. No locked chapter was bypassed.
- The 289 local English chapters were screened for debt language, gendered references around recurring names, and close name-spelling variants. The first ten Chinese chapters were checked for paragraph alignment and explicit 他/她 versus English pronoun inversions. This is a targeted audit, not a sentence-by-sentence human translation of all 289 chapters.

## Chinese-verified issue

| Chapter | Imported English | Evidence | Recommended correction |
| --- | --- | --- | --- |
| 8 | “Here, this is the 100,000 you owe, keep it safe!” | The chapter says Xia Yu owes Yang Wu 100,000, gives Yang Wu the money, and Yang Wu pushes it back. The publisher's Chinese line is “呐，这是借你那十万，你收好！” | “Here’s the 100,000 I borrowed from you. Keep it safe!” (or “the 100,000 I owe you”). |

The wrong debt direction is present in chapter 8 `original.txt`, `english.txt`, `narration.txt`, and `narration-tts.txt`; therefore audio made from the current narration can repeat it. No story files or generated artifacts were changed during this audit.

## English-only findings requiring Chinese confirmation

| Entity or term | Chapters | Observed contradiction or drift | Review priority |
| --- | --- | --- | --- |
| Konoha | 29, 88–94 | Chapter 29 refers to Konoha with “her”; chapter 88 says Konoha “waved his hand”; chapter 94 contains both “his” and “her” for Konoha. The same-chapter conflict is especially strong evidence of an import error. | High |
| Kate, First Demon King | 246–258 | Chapters 246–249 repeatedly use male pronouns for Kate, while chapter 250 repeatedly uses female pronouns. Chapter 254 also has both. Most local references are male, but that alone cannot establish the Chinese author's intent. | High |
| Levilia, Storm Demon God | 277–280 | Chapters 277–279 use female pronouns; chapter 280 uses male pronouns for Levilia. | High |
| Phoenix King | 227–289 | Chapter 227 calls Dragon King and Phoenix King husband and wife, while most references to Phoenix King use male pronouns; chapter 285 uses “her.” The intended referent and gender need source confirmation before bulk edits. | High |
| First Demon God's name | 250–289 | The same role appears as `Gigrag` (59 occurrences), `Giggrag` (55), `Giglag` (42), and `Gigrarag` (3). These spellings overlap within individual chapters. Determine the canonical Chinese name before normalizing. | High |
| Levilia/Levia | 277–280 | `Levilia` occurs 21 times and `Levia` once (chapter 279). Likely a spelling slip; verify the Chinese name. | Medium |

Chapter 279 contains a locally unambiguous spelling correction: in the same exchange, the speaker says “Levilia, come back. Hand her over to me,” and the next sentence calls that same person “Levia.” That single `Levia` can be changed to `Levilia` using English context alone. This does not establish the correct Chinese-derived spelling of the name.

These are candidate source defects, not permission to replace all occurrences. Some nearby pronouns refer to other people; each proposed sentence change needs its Chinese sentence and speaker checked.

## Artifact and configuration observations

- In 288 of 289 chapters, `original.txt` and `english.txt` are byte-identical. Chapter 27 differs by one English word: the original has “Grinning! Grinning!” and the English artifact has “Grinding! Grinding!” This shows a local correction in a downstream file does not automatically repair the imported source.
- The source manifest says the imported TXT is English (`en-US`), while the story configuration says the source language is Chinese (`zh-CN`). Review stage behavior before changing this setting because it can affect fingerprints, prompts, and pronunciation.
- Any source correction should be applied through a provenance-preserving source update or manual overlay, then mark dependent artifacts stale. Avoid silently rewriting existing narration, TTS, subtitles, and audio; review which outputs require regeneration.

## Coverage limit and next input

The publisher's full Chinese text for chapters 11–289 was unavailable without authorized access. Follow-up searches on 2026-11-18 used the exact Chinese title, author, protagonist, supporting character, late chapter numbers, and alternate English/Chinese titles. They surfaced the publisher's book/chapter pages, recommendation listings (including DaoSearch's listing for the same Fanqie book ID), a YouTube synopsis, and similarly titled **different** books, but no second accessible full text that could be authenticated against the publisher's chapter 8. Listings and synopses establish a book's identity, not its chapter text. A complete chapter-by-chapter comparison therefore remains unverified.

A complete comparison needs an authorized Chinese TXT/EPUB/DOCX copy or another accessible edition whose author, 289-chapter order, and sample passages match the publisher. With that source, align all 289 chapters, verify these candidates, and issue a reviewed correction list with Chinese evidence and exact English replacements. Do not use a same-title search hit without checking its author and characters: at least one similarly titled result is a different novel.
