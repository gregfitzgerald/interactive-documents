// PDF loading and page rendering shared by the editor and the viewer.
// PDF.js is served by this app from the installed pdfjs-dist package.

import * as pdfjsLib from '/vendor/pdfjs/build/pdf.min.mjs';

pdfjsLib.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/build/pdf.worker.min.mjs';

const MAX_PAGE_WIDTH = 900; // CSS pixels

/**
 * @param {string} url
 * @param {Record<string, string>} [httpHeaders] e.g. an Authorization header
 */
export function loadPdf(url, httpHeaders) {
  return pdfjsLib.getDocument({
    url,
    httpHeaders,
    cMapUrl: '/vendor/pdfjs/cmaps/',
    cMapPacked: true,
    standardFontDataUrl: '/vendor/pdfjs/standard_fonts/',
    isEvalSupported: false,
  }).promise;
}

/**
 * Draws one page into a stage: a `.page-stage` element holding a <canvas> and a
 * `.textLayer`. The canvas is sized to the stage's container and sharp on
 * high-density screens; the text layer puts the page's real text, invisible,
 * over the drawing so it can be selected and read by screen readers.
 *
 * Calling render() again cancels a draw still in flight, so quick page flips
 * never paint over each other. Resolves to false when it was superseded.
 */
export function createPageRenderer(stage) {
  const canvas = stage.querySelector('canvas');
  const textDiv = stage.querySelector('.textLayer');
  let task = null;
  let textLayer = null;
  let latest = 0;

  return async function render(pdf, pageNumber) {
    const request = ++latest;
    if (task) {
      task.cancel();
      task = null;
    }
    if (textLayer) {
      textLayer.cancel();
      textLayer = null;
    }

    const page = await pdf.getPage(pageNumber);
    if (request !== latest) return false; // a newer request arrived while loading
    const available = Math.min(stage.parentElement.clientWidth, MAX_PAGE_WIDTH);
    const scale = available / page.getViewport({ scale: 1 }).width;
    const ratio = window.devicePixelRatio || 1;
    const cssViewport = page.getViewport({ scale });
    const viewport = page.getViewport({ scale: scale * ratio });

    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    stage.style.width = `${Math.floor(cssViewport.width)}px`;
    stage.style.height = `${Math.floor(cssViewport.height)}px`;
    stage.style.setProperty('--scale-factor', String(scale)); // read by the text layer

    textDiv.replaceChildren();
    const currentText = new pdfjsLib.TextLayer({
      textContentSource: page.streamTextContent(),
      container: textDiv,
      viewport: cssViewport,
    });
    textLayer = currentText;
    // A page whose text cannot be laid out is still readable as a picture.
    const text = currentText.render().catch(() => {});

    const current = page.render({ canvasContext: canvas.getContext('2d'), viewport });
    task = current;
    try {
      await current.promise;
    } catch (err) {
      if (err?.name !== 'RenderingCancelledException') throw err;
    } finally {
      if (task === current) task = null;
    }
    await text;
    return request === latest;
  };
}

/** Re-runs `callback` after the window has stopped resizing. */
export function onResizeEnd(callback) {
  let timer;
  let lastWidth = window.innerWidth;
  window.addEventListener('resize', () => {
    // Mobile browsers fire resize when the address bar hides; only width matters.
    if (window.innerWidth === lastWidth) return;
    lastWidth = window.innerWidth;
    clearTimeout(timer);
    timer = setTimeout(callback, 200);
  });
}
