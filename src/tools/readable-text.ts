// HTML → readable text for orbloop:webfetch.
//
// The old inline stripper replaced every tag with a space and then collapsed
// all whitespace (`\s+` → " "), so a fetched page arrived as ONE very long
// line: paragraph structure, list items and result titles were gone, while
// nav/footer/script residue survived. On a search-result page that produced a
// 30,000-char wall of site chrome and almost no readable body (2026-12-30
// turn-budget post-mortem: "✓ OUT" printed the whole page as a single line).
// This extractor keeps block structure as lines, drops non-content elements
// and repeats, and decodes the common entities.

/** Elements whose whole subtree is not page text. */
const DROPPED_ELEMENTS = ["script", "style", "noscript", "svg", "iframe", "template", "canvas", "object", "embed"];

/** Tags that start/end a text block: they become line breaks instead of spaces. */
const BLOCK_TAGS = [
  "p", "div", "br", "hr", "li", "ul", "ol", "dl", "dt", "dd", "tr", "td", "th", "table", "tbody", "thead",
  "h1", "h2", "h3", "h4", "h5", "h6", "section", "article", "header", "footer", "nav", "aside", "main",
  "pre", "blockquote", "figure", "figcaption", "form", "label", "fieldset", "details", "summary", "address",
];

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", middot: "·", hellip: "…",
  mdash: "—", ndash: "–", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", copy: "©",
  reg: "®", trade: "™", times: "×", divide: "÷", deg: "°", euro: "€", pound: "£", yen: "¥",
};

/** Decode the entity forms that actually appear in page text; unknown named
 *  entities are dropped (they were invisible noise once the tag was removed). */
export function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]{1,31});/g, (whole, body: string) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return "";
      try { return String.fromCodePoint(code); } catch { return ""; }
    }
    const mapped = NAMED_ENTITIES[body.toLowerCase()];
    return mapped === undefined ? "" : mapped;
  });
}

/** Extract the document title (used as a leading line so the page is identifiable). */
function documentTitle(html: string): string {
  const m = /<title[^>]*>([\s\S]{0,300}?)<\/title>/i.exec(html);
  return m ? collapseSpaces(decodeHtmlEntities(m[1])).trim() : "";
}

function collapseSpaces(s: string): string {
  return s.replace(/[\t\f\v\u00a0\u2000-\u200a\u202f\u205f\u3000]+/g, " ").replace(/ {2,}/g, " ");
}

/** True when a line carries no visible text (separators, bullets, stray punctuation). */
function isNoiseLine(line: string): boolean {
  return !/[\p{L}\p{N}]/u.test(line);
}

export interface ReadableTextOptions {
  /** Keep at most this many chars (0/undefined = unbounded). */
  maxChars?: number;
}

/**
 * Convert an HTML document into readable text: one block per line, no scripts,
 * styles, tags, entity debris, or consecutive duplicate lines (nav/footer
 * repeats). Deterministic and allocation-bounded — safe on multi-MB pages.
 */
export function htmlToReadableText(html: string, opts: ReadableTextOptions = {}): string {
  if (!html) return "";
  let text = html.replace(/<!--[\s\S]*?-->/g, " ");
  for (const tag of DROPPED_ELEMENTS) {
    text = text.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, "gi"), " ");
  }
  const title = documentTitle(html);
  // Remaining markup: block boundaries become newlines, inline tags vanish.
  const blockRe = new RegExp(`<\\/?(?:${BLOCK_TAGS.join("|")})\\b[^>]*>`, "gi");
  text = text.replace(blockRe, "\n");
  text = text.replace(/<[^>]+>/g, " ");
  text = decodeHtmlEntities(text);

  const lines: string[] = [];
  if (title) lines.push(title);
  let previous = "";
  for (const raw of text.split("\n")) {
    const line = collapseSpaces(raw).trim();
    if (line.length < 2 || isNoiseLine(line)) continue;
    if (line === previous) continue; // repeated nav/footer entry
    lines.push(line);
    previous = line;
  }

  const readable = lines.join("\n");
  const max = opts.maxChars ?? 0;
  return max > 0 && readable.length > max ? readable.slice(0, max) : readable;
}
