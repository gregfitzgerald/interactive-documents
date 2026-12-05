// Page layout: finds two-column pages and puts anchored questions in reading
// order, so a question in the left column comes before everything in the
// right column, as it does for the reader.

const path = require('path');
const { uploadDir } = require('./config');
const { getPages } = require('./pdftext');

const BINS = 200;
const HALVES = { split: 0.5, top: 0, bottom: 1 }; // forced two columns where none are detected
const detected = new WeakMap(); // pages array -> Map(page number -> layout)

const round = n => Math.round(n * 10000) / 10000;

/**
 * Looks for a two-column layout in a page from pdftext.getPages().
 * Returns { split, top, bottom } in page fractions -- the columns divide at
 * x = split and run from y = top to y = bottom, with anything above or below
 * (a title, an abstract, a footer) spanning the full width -- or null for a
 * single-column page.
 */
function detectColumns(page) {
  const lines = textLines(page);
  if (lines.length < 12) return null;

  // How much text sits over each vertical strip of the page.
  const cover = new Array(BINS).fill(0);
  for (const l of lines) {
    const from = Math.max(0, Math.floor(l.x * BINS));
    const to = Math.min(BINS - 1, Math.ceil((l.x + l.w) * BINS) - 1);
    for (let i = from; i <= to; i++) cover[i] += l.h;
  }

  // The gutter is the emptiest run of strips near the middle. Full-width lines
  // above the columns cross it, so "empty" is relative.
  const limit = 0.35 * Math.max(...cover);
  let best = null;
  for (let i = Math.floor(BINS * 0.3); i < BINS * 0.7; i++) {
    if (cover[i] > limit) continue;
    let end = i;
    while (end + 1 < BINS * 0.7 && cover[end + 1] <= limit) end++;
    if (!best || end - i > best.end - best.start) best = { start: i, end };
    i = end;
  }
  if (!best || best.end - best.start < 1) return null;
  const split = (best.start + best.end + 1) / 2 / BINS;

  // The columns occupy the tallest stretch of the page that no line crosses.
  const crossing = lines
    .filter(l => l.x < split - 0.01 && l.x + l.w > split + 0.01)
    .sort((a, b) => a.y - b.y);
  let top = 0;
  let bottom = 1;
  let tallest = -1;
  let from = 0;
  for (const edge of [...crossing, { y: 1, h: 0 }]) {
    if (edge.y - from > tallest) {
      tallest = edge.y - from;
      top = from;
      bottom = edge.y;
    }
    from = Math.max(from, edge.y + edge.h);
  }

  const inBand = l => l.y >= top - 0.002 && l.y + l.h <= bottom + 0.002;
  const left = lines.filter(l => inBand(l) && l.x + l.w <= split + 0.01).length;
  const right = lines.filter(l => inBand(l) && l.x >= split - 0.01).length;
  if (bottom - top < 0.25 || left < 5 || right < 5) return null;

  return { split: round(split), top: round(top), bottom: round(bottom) };
}

/**
 * Joins a page's text runs into lines. Words on one baseline are merged unless
 * the space between them is wide enough to be a column gutter.
 */
function textLines(page) {
  const items = page.items
    .filter(i => i.str.trim() && i.w > 0 && i.h > 0)
    .sort((a, b) => a.y - b.y || a.x - b.x);

  const rows = []; // items sharing a baseline
  for (const item of items) {
    const mid = item.y + item.h / 2;
    const row = rows.find(r => Math.abs(r.mid - mid) < 0.4 * item.h);
    if (row) row.items.push(item);
    else rows.push({ mid, items: [item] });
  }

  const lines = [];
  for (const row of rows) {
    row.items.sort((a, b) => a.x - b.x);
    let line = null;
    for (const item of row.items) {
      // Heights are fractions of the page height; compare in width fractions.
      const maxGap = 1.2 * (item.h / page.aspect);
      if (line && item.x - (line.x + line.w) < maxGap) {
        line.w = Math.max(line.w, item.x + item.w - line.x);
        line.h = Math.max(line.h, item.h);
      } else {
        line = { x: item.x, y: item.y, w: item.w, h: item.h };
        lines.push(line);
      }
    }
  }
  return lines;
}

/**
 * Where an anchor falls in the reading order of its page.
 * zone: 'full' (single-column page, or a spot outside or across the columns),
 * 'left', or 'right'. order: sortable position in reading order.
 */
function placement(anchor, layout) {
  const top = Math.min(...anchor.rects.map(r => r.y));
  const bottom = Math.max(...anchor.rects.map(r => r.y + r.h));
  if (!layout) return { zone: 'full', order: [0, bottom, top] };

  if (bottom <= layout.top + 0.005) return { zone: 'full', order: [0, bottom, top] };  // above the columns
  if (top >= layout.bottom - 0.005) return { zone: 'full', order: [3, bottom, top] };  // below them

  const left = Math.min(...anchor.rects.map(r => r.x));
  const right = Math.max(...anchor.rects.map(r => r.x + r.w));
  if (right <= layout.split + 0.01) return { zone: 'left', order: [1, bottom, top] };
  if (left >= layout.split - 0.01) return { zone: 'right', order: [2, bottom, top] };
  // Across both columns, such as a wide figure: read with the left column.
  return { zone: 'full', order: [1, bottom, top] };
}

/**
 * Sorts question rows into reading order and labels each anchored one with
 * its zone. By page; on a page, anchored questions in reading order, then
 * whole-page questions by position.
 * @param layouts Map of page number -> layout (pages without one are single-column)
 */
function inReadingOrder(questions, layouts) {
  const placed = questions.map(q => {
    const anchor = q.anchor ? JSON.parse(q.anchor) : null;
    const place = anchor && placement(anchor, layouts.get(q.page_number));
    return { q: place ? { ...q, zone: place.zone } : q, order: place ? place.order : null };
  });

  placed.sort((a, b) => {
    if (a.q.page_number !== b.q.page_number) return a.q.page_number - b.q.page_number;
    if (Boolean(a.order) !== Boolean(b.order)) return a.order ? -1 : 1;
    if (a.order) {
      for (let i = 0; i < 3; i++) {
        if (a.order[i] !== b.order[i]) return a.order[i] - b.order[i];
      }
    }
    return a.q.position - b.q.position || a.q.id - b.q.id;
  });
  return placed.map(p => p.q);
}

/**
 * The two-column pages of a document row, as Map(page number -> layout),
 * honoring its `columns` setting. Empty when the setting is 'one' or the
 * PDF's text cannot be read.
 */
async function layoutsFor(doc) {
  if (doc.columns === 'one') return new Map();
  let pages;
  try {
    pages = await getPages(path.join(uploadDir, doc.filename));
  } catch {
    return new Map();
  }

  if (!detected.has(pages)) {
    detected.set(pages, new Map(pages.map(p => [p.page_number, detectColumns(p)]).filter(([, l]) => l)));
  }
  const auto = detected.get(pages);
  if (doc.columns !== 'two') return auto;
  return new Map(pages.map(p => [p.page_number, auto.get(p.page_number) || HALVES]));
}

module.exports = { detectColumns, placement, inReadingOrder, layoutsFor };
