/** Normalize common legacy exclusions that were saved as negative sentences. */
export function checkedStateDetail(visibility: "required" | "forbidden", detail: string): string {
  if (visibility !== "forbidden") return detail;
  const absent = /^(?:no\s+(.+?)\s+(?:(?:are|is|remains?)\s+)?(embedded\b[^.;]*|remain(?:s)?(?:\s+visible)?|(?:is|are)\s+visible)|.+?\s+(?:is|are|remains?)\s+(?:clear|free)\s+of\s+([^.;]+))[.;]?/iu.exec(detail);
  if (absent?.[3]) return absent[3].trim();
  if (absent?.[1]) return [absent[1], /^embedded\b/i.test(absent[2]!) ? absent[2] : ""].filter(Boolean).join(" ");
  return detail;
}

/** Render already-negative legacy instructions directly rather than negating them. */
export function renderCheckedState(visibility: "required" | "forbidden", detail: string): string {
  const normalized = checkedStateDetail(visibility, detail);
  if (visibility === "required") return `Show: ${normalized}`;
  if (normalized === detail && /\b(?:no|not|never|without|absent|off-screen|concealed|hidden)\b/iu.test(detail)) return detail;
  return `Keep out: ${normalized}`;
}
