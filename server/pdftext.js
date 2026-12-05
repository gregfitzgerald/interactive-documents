// Server-side text extraction, used to anchor a question to a quoted passage
// and to give scripts and AI agents the text of each page.

const fs = require('fs');
const path = require('path');

const PDFJS_DIR = path.dirname(require.resolve('pdfjs-dist/package.json'));
const MAX_CACHED = 16;

const cache = new Map(); // file path -> Promise<pages>

/**
 * Text of every page: [{ page_number, aspect, text, items }]; aspect is width / height.
 * Each item is a run of text with its box in page fractions (0..1, origin top left).
 * Rejects when the file cannot be parsed as a PDF.
 */
function getPages(filePath) {
  if (cache.has(filePath)) return cache.get(filePath);

  const pages = extract(filePath);
  cache.set(filePath, pages);
  pages.catch(() => cache.delete(filePath));
  if (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value);
  return pages;
}

async function extract(filePath) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const pdf = await pdfjs.getDocument({
    data: new Uint8Array(await fs.promises.readFile(filePath)),
    cMapUrl: path.join(PDFJS_DIR, 'cmaps') + path.sep,
    cMapPacked: true,
    standardFontDataUrl: path.join(PDFJS_DIR, 'standard_fonts') + path.sep,
    isEvalSupported: false,
    verbosity: 0,
  }).promise;

  try {
    const pages = [];
    for (let n = 1; n <= pdf.numPages; n++) {
      const page = await pdf.getPage(n);
      const viewport = page.getViewport({ scale: 1 });
      const content = await page.getTextContent();

      const items = [];
      let text = '';
      for (const item of content.items) {
        if (typeof item.str !== 'string') continue;
        if (item.str) {
          // transform[4], [5] is the baseline start; extend to cover ascenders and descenders.
          const [, , , , x, baseline] = item.transform;
          const [x1, y1, x2, y2] = viewport.convertToViewportRectangle([
            x, baseline - 0.22 * item.height, x + item.width, baseline + 0.82 * item.height,
          ]);
          items.push({
            str: item.str,
            x: Math.min(x1, x2) / viewport.width,
            y: Math.min(y1, y2) / viewport.height,
            w: Math.abs(x2 - x1) / viewport.width,
            h: Math.abs(y2 - y1) / viewport.height,
          });
          text += item.str;
        }
        if (item.hasEOL) text += '\n';
      }

      pages.push({
        page_number: n,
        aspect: viewport.width / viewport.height,
        text: text.replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n').trim(),
        items,
      });
    }
    return pages;
  } finally {
    await pdf.destroy();
  }
}

// ─── Quote search ──────────────────────────────────────────────────────────────

/**
 * Reduces text to what a reader would call "the same words": case, spacing,
 * ligatures, and typographic quotes and dashes are ignored.
 */
function canon(text) {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[‘’‚′]/g, "'")
    .replace(/[“”„″]/g, '"')
    .replace(/[‐-―−]/g, '-')
    .replace(/[\s­]/g, '');
}

/**
 * Finds `quote` in a page from getPages() and returns one rect per line it
 * covers, or null when the page does not contain it. `occurrence` picks among
 * repeated matches (0 = first).
 */
function findQuote(page, quote, occurrence = 0) {
  // Second pass ignores hyphens, so a word broken across lines still matches.
  for (const dropHyphens of [false, true]) {
    const strip = s => (dropHyphens ? s.replace(/-/g, '') : s);
    const needle = strip(canon(quote));
    if (!needle) return null;

    let haystack = '';
    const source = []; // for each haystack character: [item index, character index]
    page.items.forEach((item, i) => {
      [...item.str].forEach((ch, k) => {
        const c = strip(canon(ch));
        haystack += c;
        for (let j = 0; j < c.length; j++) source.push([i, k]);
      });
    });

    let at = -1;
    for (let n = 0; n <= occurrence; n++) {
      at = haystack.indexOf(needle, at + 1);
      if (at === -1) break;
    }
    if (at === -1) continue;

    // Portion of each item the match covers, assuming even character widths.
    const spans = new Map(); // item index -> [first char, last char]
    for (const [i, k] of source.slice(at, at + needle.length)) {
      const span = spans.get(i);
      if (!span) spans.set(i, [k, k]);
      else { span[0] = Math.min(span[0], k); span[1] = Math.max(span[1], k); }
    }
    const rects = [...spans].map(([i, [first, last]]) => {
      const item = page.items[i];
      const length = [...item.str].length;
      return { x: item.x + item.w * (first / length), y: item.y, w: item.w * ((last + 1 - first) / length), h: item.h };
    });
    return mergeLines(rects);
  }
  return null;
}

/** Joins rects that sit on the same line of text into one. */
function mergeLines(rects) {
  const lines = [];
  for (const r of rects) {
    const mid = r.y + r.h / 2;
    const line = lines.find(l => mid > l.y && mid < l.y + l.h);
    if (!line) { lines.push({ ...r }); continue; }
    const right = Math.max(line.x + line.w, r.x + r.w);
    const bottom = Math.max(line.y + line.h, r.y + r.h);
    line.x = Math.min(line.x, r.x);
    line.y = Math.min(line.y, r.y);
    line.w = right - line.x;
    line.h = bottom - line.y;
  }
  return lines.sort((a, b) => a.y - b.y || a.x - b.x);
}

module.exports = { getPages, findQuote };
