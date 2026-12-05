// Question anchors shared by the editor and the viewer.
//
// An anchor is { rects, quote? }: rectangles in page fractions (0..1, origin
// top left) and, when it marks a passage, the quoted text. A question without
// an anchor belongs to its whole page. The server sends questions in reading
// order and labels each anchored one with its `zone` (see server/layout.js).

export const anchorBottom = anchor => Math.max(...anchor.rects.map(r => r.y + r.h));

/**
 * Draws highlights into a stage's `.anchor-layer`.
 * @param {HTMLElement} layer
 * @param {{ id: number, label: string, anchor: object, className?: string }[]} marks
 * @param {(id: number) => void} [onPick] called when a number badge is clicked
 */
export function drawAnchors(layer, marks, onPick) {
  const pct = n => `${(n * 100).toFixed(3)}%`;
  layer.replaceChildren(...marks.flatMap(mark => mark.anchor.rects.map((r, i) => {
    const rect = document.createElement('div');
    rect.className = `anchor-rect ${mark.anchor.quote ? 'is-text' : 'is-box'} ${mark.className || ''}`;
    rect.dataset.questionId = mark.id;
    Object.assign(rect.style, { left: pct(r.x), top: pct(r.y), width: pct(r.w), height: pct(r.h) });
    if (i === 0) {
      const badge = document.createElement('button');
      badge.type = 'button';
      badge.className = 'anchor-badge';
      badge.textContent = mark.label;
      badge.setAttribute('aria-label', `Question ${mark.label}`);
      if (onPick) badge.addEventListener('click', () => onPick(mark.id));
      rect.append(badge);
    }
    return rect;
  })));
}

/** Emphasizes one question's highlights (or none, with id null). */
export function setActiveAnchor(layer, id) {
  for (const rect of layer.children) {
    rect.classList.toggle('is-active', id !== null && rect.dataset.questionId === String(id));
  }
}

/** The current text selection inside a stage as an anchor, or null. */
export function selectionAnchor(stage) {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || !selection.rangeCount) return null;
  const range = selection.getRangeAt(0);
  if (!stage.querySelector('.textLayer').contains(range.commonAncestorContainer)) return null;

  const quote = selection.toString().replace(/\s+/g, ' ').trim();
  if (!quote) return null;

  const box = stage.getBoundingClientRect();
  const rects = [...range.getClientRects()]
    .filter(r => r.width > 1 && r.height > 1)
    .map(r => clampRect({
      x: (r.left - box.left) / box.width,
      y: (r.top - box.top) / box.height,
      w: r.width / box.width,
      h: r.height / box.height,
    }))
    .filter(Boolean);
  if (!rects.length) return null;
  return { rects: mergeLines(rects).slice(0, 50), quote: quote.slice(0, 1000) };
}

/** Clips a rect to the page; null when nothing of it is on the page. */
export function clampRect(r) {
  const x = Math.max(0, r.x);
  const y = Math.max(0, r.y);
  const w = Math.min(1, r.x + r.w) - x;
  const h = Math.min(1, r.y + r.h) - y;
  return w > 0 && h > 0 ? { x, y, w, h } : null;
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

/** Scrolls an element into view and pulses it once. */
export function flash(element) {
  element.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  element.classList.remove('flash');
  void element.offsetWidth; // restart the animation
  element.classList.add('flash');
}

/** Short form of a quote for labels. */
export function excerpt(quote, length = 90) {
  return quote.length > length ? `${quote.slice(0, length - 1).trimEnd()}\u2026` : quote;
}
