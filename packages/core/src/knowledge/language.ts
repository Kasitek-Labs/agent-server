const LANGUAGE_HINTS: Record<string, readonly string[]> = {
  en: ["the", "and", "of", "to", "in", "is", "that", "for", "with", "this"],
  es: ["el", "la", "de", "que", "y", "en", "los", "del", "las", "por"],
  fr: ["le", "la", "de", "et", "les", "des", "du", "en", "un", "une"],
  de: ["der", "die", "und", "das", "ist", "von", "den", "zu", "mit", "ein"],
  pt: ["o", "a", "de", "que", "e", "do", "da", "em", "um", "para"],
  it: ["il", "la", "di", "che", "e", "un", "per", "con", "non", "una"],
  nl: ["de", "het", "een", "van", "en", "in", "is", "dat", "op", "te"],
  af: ["die", "en", "van", "is", "in", "het", "nie", "vir", "op", "met"],
};

export function normalizeKnowledgeText(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/\r\n?/g, "\n")
    // eslint-disable-next-line no-control-regex
    .replace(/\u0000/g, "")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Small deterministic language detector. It is intentionally conservative:
 * documents are indexed with the detected code, and unknown text is `und`.
 */
export function detectLanguage(text: string): string {
  const words = text
    .toLowerCase()
    .replace(/[^a-z\u00c0-\u024f\s]/g, " ")
    .split(/\s+/)
    .filter((word) => word.length >= 2)
    .slice(0, 5000);
  if (words.length < 20) return "und";
  const scores = new Map<string, number>();
  for (const [language, hints] of Object.entries(LANGUAGE_HINTS)) {
    const hintSet = new Set(hints);
    let score = 0;
    for (const word of words) if (hintSet.has(word)) score += 1;
    scores.set(language, score / words.length);
  }
  const ranked = [...scores.entries()].sort((a, b) => b[1] - a[1]);
  const [best, bestScore] = ranked[0]!;
  const runnerUp = ranked[1]?.[1] ?? 0;
  if (bestScore < 0.02 || bestScore - runnerUp < 0.005) return "und";
  return best;
}

/**
 * Remove repeated running headers/footers and bare page numbers from paged
 * documents. A line repeated on more than half the pages is navigation, not
 * content.
 */
export function stripRepeatedPageFurniture(pages: readonly string[]): string[] {
  if (pages.length < 3) {
    return pages.map((page) =>
      page
        .split("\n")
        .filter((line) => !/^\s*(?:page\s*)?\d{1,4}\s*$/i.test(line))
        .join("\n"),
    );
  }
  const counts = new Map<string, number>();
  const pageLines = pages.map((page) =>
    page.split("\n").map((line) => line.trim()).filter(Boolean),
  );
  for (const lines of pageLines) {
    for (const line of new Set(lines)) {
      if (line.length < 4 || line.length > 160) continue;
      counts.set(line, (counts.get(line) ?? 0) + 1);
    }
  }
  const threshold = Math.max(3, Math.ceil(pages.length / 2));
  const repeated = new Set(
    [...counts.entries()].filter(([, count]) => count >= threshold).map(([line]) => line),
  );
  return pageLines.map((lines) =>
    lines
      .filter((line) => !repeated.has(line))
      .filter((line) => !/^\s*(?:page\s*)?\d{1,4}\s*$/i.test(line))
      .join("\n"),
  );
}

export function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+(?=[A-Z0-9"'(])/)
    .map((sentence) => sentence.trim())
    .filter(Boolean);
}
