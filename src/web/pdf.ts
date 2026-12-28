/**
 * Loaded on demand when a PDF is attached: reads the text of each page, and renders pages that have
 * no text (scans) as images. Runs in the browser; the server never parses the PDF.
 */
import * as pdfjs from 'pdfjs-dist';

pdfjs.GlobalWorkerOptions.workerSrc = '/pdf.worker.mjs';

export async function readPdf(data: ArrayBuffer, opts: { maxPages: number; maxImagePages: number }): Promise<{ text: string; pages: number; read: number; images: string[] }> {
  const task = pdfjs.getDocument({ data: new Uint8Array(data), disableFontFace: true, stopAtErrors: false });
  const doc = await task.promise;
  try {
    const read = Math.min(doc.numPages, opts.maxPages);
    const parts: string[] = [];
    const images: string[] = [];
    for (let n = 1; n <= read; n++) {
      const page = await doc.getPage(n);
      const content = await page.getTextContent();
      let line = '';
      const lines: string[] = [];
      for (const item of content.items as any[]) {
        if (typeof item.str !== 'string') continue;
        line += item.str;
        if (item.hasEOL) {
          lines.push(line);
          line = '';
        } else if (item.str && !item.str.endsWith(' ')) line += ' ';
      }
      if (line.trim()) lines.push(line);
      const text = lines.map((l) => l.replace(/\s+$/, '')).join('\n').trim();
      if (text.length > 20) parts.push(`--- page ${n} ---\n${text}`);
      else if (images.length < opts.maxImagePages) {
        const base = page.getViewport({ scale: 1 });
        const viewport = page.getViewport({ scale: Math.min(2, 1400 / base.width) });
        const canvas = document.createElement('canvas');
        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);
        await page.render({ canvas, viewport } as any).promise;
        images.push(canvas.toDataURL('image/jpeg', 0.82));
        parts.push(`--- page ${n} --- (no text; sent as an image)`);
      } else parts.push(`--- page ${n} --- (no text)`);
      page.cleanup();
    }
    return { text: parts.join('\n\n'), pages: doc.numPages, read, images };
  } finally {
    void task.destroy();
  }
}
