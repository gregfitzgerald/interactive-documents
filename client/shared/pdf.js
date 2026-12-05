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
 * Draws one page onto a canvas, sized to the canvas's container and sharp on
 * high-density screens. Calling render() again cancels a draw still in flight,
 * so quick page flips never paint over each other.
 */
export function createPageRenderer(canvas) {
  let task = null;
  let latest = 0;

  return async function render(pdf, pageNumber) {
    const request = ++latest;
    if (task) {
      task.cancel();
      task = null;
    }

    const page = await pdf.getPage(pageNumber);
    if (request !== latest) return; // a newer request arrived while loading
    const available = Math.min(canvas.parentElement.clientWidth, MAX_PAGE_WIDTH);
    const scale = available / page.getViewport({ scale: 1 }).width;
    const ratio = window.devicePixelRatio || 1;
    const viewport = page.getViewport({ scale: scale * ratio });

    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    canvas.style.width = `${Math.floor(viewport.width / ratio)}px`;
    canvas.style.height = `${Math.floor(viewport.height / ratio)}px`;

    const current = page.render({ canvasContext: canvas.getContext('2d'), viewport });
    task = current;
    try {
      await current.promise;
    } catch (err) {
      if (err?.name !== 'RenderingCancelledException') throw err;
    } finally {
      if (task === current) task = null;
    }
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
