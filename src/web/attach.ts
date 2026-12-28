/**
 * Attachments for the chat composer and the change-request dialog. Everything is converted here, in the
 * browser: images are downscaled, and Word, Excel and PDF files become plain text (scanned PDF pages
 * become images). The server only ever receives images and text, which it checks again.
 */
import { esc, ICON, toast } from './core';

export interface Pending {
  id: number;
  name: string;
  image?: string;
  text?: string;
  note?: string;
}

const MAX_ITEMS = 5;
const MAX_IMAGE_SIDE = 1600;
const MAX_TEXT = 200_000;
const MAX_FILE_BYTES = 25_000_000;
const XLSX_ROWS = 1000;
const XLSX_COLS = 60;
const TEXT_EXT = /\.(txt|log|csv|tsv|json|xml|md|py|ps1|psm1|bat|cmd|sh|sql|ya?ml|ini|cfg|conf|config|toml|env\.example|html?|css|js|mjs|cjs|ts|tsx|jsx|cs|java|go|rb|php|vb|aspx|cshtml|razor|props|csproj|sln|txt\.\w+|err|out|trace|soql|apex|cls|trigger)$/i;

let seq = 0;

// ---- Images ----

async function imageToDataUrl(file: Blob): Promise<string> {
  const bmp = await createImageBitmap(file);
  const scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(bmp.width, bmp.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bmp.width * scale));
  canvas.height = Math.max(1, Math.round(bmp.height * scale));
  const g = canvas.getContext('2d')!;
  g.fillStyle = '#fff';
  g.fillRect(0, 0, canvas.width, canvas.height);
  g.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  bmp.close();
  // Screenshots stay sharp as PNG while small; photos and large captures go as JPEG.
  const png = canvas.toDataURL('image/png');
  return png.length < 1_200_000 ? png : canvas.toDataURL('image/jpeg', 0.85);
}

// ---- Zip (for .docx and .xlsx), read with the browser's own inflate ----

async function inflate(bytes: Uint8Array, limit: number): Promise<Uint8Array> {
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate-raw' as CompressionFormat));
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) {
      void reader.cancel();
      throw new Error('a part of the file unpacks to more than the limit');
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

/** The named entries of a zip archive, as text. Entries that are not asked for are never unpacked. */
async function unzip(buf: ArrayBuffer, wanted: (name: string) => boolean): Promise<Map<string, string>> {
  const b = new Uint8Array(buf);
  const v = new DataView(buf);
  let eocd = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 66_000); i--) {
    if (v.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('it is not a valid Office file');
  const count = v.getUint16(eocd + 10, true);
  let p = v.getUint32(eocd + 16, true);
  const out = new Map<string, string>();
  const dec = new TextDecoder();
  let total = 0;
  for (let n = 0; n < count && p + 46 <= b.length; n++) {
    if (v.getUint32(p, true) !== 0x02014b50) break;
    const method = v.getUint16(p + 10, true);
    const csize = v.getUint32(p + 20, true);
    const nameLen = v.getUint16(p + 28, true);
    const extraLen = v.getUint16(p + 30, true);
    const commentLen = v.getUint16(p + 32, true);
    const local = v.getUint32(p + 42, true);
    const name = dec.decode(b.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extraLen + commentLen;
    if (!wanted(name)) continue;
    if (v.getUint32(local, true) !== 0x04034b50) continue;
    const start = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true);
    const data = b.subarray(start, start + csize);
    const raw = method === 0 ? data : method === 8 ? await inflate(data, 60_000_000 - total) : undefined;
    if (!raw) continue;
    total += raw.length;
    out.set(name, dec.decode(raw));
  }
  return out;
}

const xml = (text: string): Document => new DOMParser().parseFromString(text, 'application/xml');

// ---- Word ----

function docxText(documentXml: string): string {
  const out: string[] = [];
  // Inside a table cell, paragraphs are joined with spaces so each table row stays on one line.
  const walk = (node: Element, inCell: boolean) => {
    for (const el of Array.from(node.children)) {
      const tag = el.localName;
      if (tag === 't') out.push(el.textContent ?? '');
      else if (tag === 'tab') out.push(inCell ? ' ' : '\t');
      else if (tag === 'br' || tag === 'cr') out.push(inCell ? ' ' : '\n');
      else walk(el, inCell || tag === 'tc');
      if (tag === 'p') out.push(inCell ? ' ' : '\n');
      else if (tag === 'tc') out.push('\t');
      else if (tag === 'tr') out.push('\n');
    }
  };
  walk(xml(documentXml).documentElement, false);
  return out.join('').replace(/ +\t/g, '\t').replace(/\t\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

// ---- Excel ----

const colIndex = (ref: string): number => {
  let n = 0;
  for (const ch of ref.replace(/\d+/g, '').toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
};

function xlsxText(files: Map<string, string>): string {
  const shared = files.has('xl/sharedStrings.xml') ? Array.from(xml(files.get('xl/sharedStrings.xml')!).getElementsByTagNameNS('*', 'si')).map((si) => Array.from(si.getElementsByTagNameNS('*', 't')).map((t) => t.textContent ?? '').join('')) : [];
  const rels = new Map<string, string>();
  if (files.has('xl/_rels/workbook.xml.rels')) for (const r of Array.from(xml(files.get('xl/_rels/workbook.xml.rels')!).getElementsByTagNameNS('*', 'Relationship'))) rels.set(r.getAttribute('Id') ?? '', `xl/${(r.getAttribute('Target') ?? '').replace(/^\/?xl\//, '').replace(/^\//, '')}`);
  const sheets = files.has('xl/workbook.xml')
    ? Array.from(xml(files.get('xl/workbook.xml')!).getElementsByTagNameNS('*', 'sheet')).map((s) => ({ name: s.getAttribute('name') ?? 'Sheet', file: rels.get(s.getAttribute('r:id') ?? Array.from(s.attributes).find((a) => a.localName === 'id')?.value ?? '') ?? '' }))
    : [];
  const parts: string[] = [];
  for (const s of sheets) {
    const body = files.get(s.file);
    if (!body) continue;
    const rows = Array.from(xml(body).getElementsByTagNameNS('*', 'row'));
    const lines: string[] = [];
    for (const row of rows.slice(0, XLSX_ROWS)) {
      const cells: string[] = [];
      for (const c of Array.from(row.getElementsByTagNameNS('*', 'c'))) {
        const i = colIndex(c.getAttribute('r') ?? '');
        if (i < 0 || i >= XLSX_COLS) continue;
        const t = c.getAttribute('t');
        const v = c.getElementsByTagNameNS('*', 'v')[0]?.textContent ?? '';
        const value = t === 's' ? shared[Number(v)] ?? '' : t === 'inlineStr' ? Array.from(c.getElementsByTagNameNS('*', 't')).map((x) => x.textContent ?? '').join('') : t === 'b' ? (v === '1' ? 'TRUE' : 'FALSE') : v;
        cells[i] = value.replace(/[\t\r\n]+/g, ' ');
      }
      if (cells.some((x) => x)) lines.push(Array.from(cells, (x) => x ?? '').join('\t'));
    }
    parts.push(`--- sheet "${s.name}" (${rows.length} row(s)${rows.length > XLSX_ROWS ? `, first ${XLSX_ROWS} shown` : ''}; dates appear as Excel serial numbers) ---\n${lines.join('\n')}`);
  }
  return parts.join('\n\n');
}

// ---- One file ----

const cap = (t: string) => (t.length > MAX_TEXT ? `${t.slice(0, MAX_TEXT)}\n[cut at ${MAX_TEXT} characters]` : t);

/** Converts one file. Returns the items to attach (a PDF may add page images), or throws with a reason a person can act on. */
export async function convert(file: File): Promise<Pending[]> {
  const name = file.name || 'pasted image.png';
  const lower = name.toLowerCase();
  if (file.size > MAX_FILE_BYTES) throw new Error(`${name} is larger than 25 MB.`);
  if (/^image\/(png|jpeg|gif|webp|bmp)$/.test(file.type) || /\.(png|jpe?g|gif|webp|bmp)$/.test(lower)) return [{ id: ++seq, name, image: await imageToDataUrl(file) }];
  if (lower.endsWith('.docx')) {
    const files = await unzip(await file.arrayBuffer(), (n) => n === 'word/document.xml');
    const body = files.get('word/document.xml');
    if (!body) throw new Error(`${name} has no document text.`);
    return [{ id: ++seq, name, text: cap(docxText(body)) }];
  }
  if (lower.endsWith('.xlsx') || lower.endsWith('.xlsm')) {
    const files = await unzip(await file.arrayBuffer(), (n) => n === 'xl/workbook.xml' || n === 'xl/sharedStrings.xml' || n === 'xl/_rels/workbook.xml.rels' || /^xl\/worksheets\/sheet\d+\.xml$/.test(n));
    const text = xlsxText(files);
    if (!text) throw new Error(`${name} has no readable sheets.`);
    return [{ id: ++seq, name, text: cap(text), note: lower.endsWith('.xlsm') ? 'macros are not read or run' : undefined }];
  }
  if (lower.endsWith('.pdf')) {
    const url = '/pdf.js';
    const mod = await import(url);
    const r = await mod.readPdf(await file.arrayBuffer(), { maxPages: 60, maxImagePages: 3 });
    const items: Pending[] = [];
    if (r.text.trim()) items.push({ id: ++seq, name, text: cap(`${r.text}${r.read < r.pages ? `\n\n[first ${r.read} of ${r.pages} pages]` : ''}`), note: `${r.read} of ${r.pages} page(s)` });
    r.images.forEach((img: string, i: number) => items.push({ id: ++seq, name: `${name} scan ${i + 1}`, image: img }));
    if (!items.length) throw new Error(`No text or page could be read from ${name}.`);
    return items;
  }
  if (/\.(doc|xls|ppt|pptx|msg|zip|7z|rar|exe|dll|msi)$/.test(lower)) throw new Error(`${name}: this type is not supported. Save Word as .docx, Excel as .xlsx, or paste a screenshot.`);
  if (TEXT_EXT.test(lower) || file.type.startsWith('text/') || /json|xml/.test(file.type)) {
    const text = await file.text();
    if (text.slice(0, 4000).includes('\u0000')) throw new Error(`${name} looks like a binary file.`);
    return [{ id: ++seq, name, text: cap(text) }];
  }
  throw new Error(`${name}: unknown type. Attach images, text or log files, .docx, .xlsx or .pdf.`);
}

// ---- The tray under a text box ----

/** A row of attachment chips with an attach button, paste and drop. */
export class Tray {
  items: Pending[] = [];
  private busy = 0;

  constructor(
    private readonly box: HTMLElement,
    private readonly dropZone: HTMLElement,
    private readonly pasteTarget: HTMLElement,
    private readonly onChange: () => void = () => undefined,
  ) {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.hidden = true;
    input.accept = 'image/*,.txt,.log,.csv,.json,.xml,.md,.sql,.ps1,.py,.yaml,.yml,.ini,.config,.html,.docx,.xlsx,.xlsm,.pdf';
    input.onchange = () => {
      void this.add(Array.from(input.files ?? []));
      input.value = '';
    };
    this.box.after(input);
    this.box.dataset.tray = '1';
    this.picker = input;
    pasteTarget.addEventListener('paste', (e) => {
      const files = Array.from((e as ClipboardEvent).clipboardData?.files ?? []);
      if (!files.length) return;
      e.preventDefault();
      void this.add(files);
    });
    dropZone.addEventListener('dragover', (e) => {
      if (!e.dataTransfer?.types.includes('Files')) return;
      e.preventDefault();
      dropZone.classList.add('dropping');
    });
    dropZone.addEventListener('dragleave', () => dropZone.classList.remove('dropping'));
    dropZone.addEventListener('drop', (e) => {
      dropZone.classList.remove('dropping');
      const files = Array.from(e.dataTransfer?.files ?? []);
      if (!files.length) return;
      e.preventDefault();
      void this.add(files);
    });
    this.render();
  }

  private readonly picker: HTMLInputElement;

  open(): void {
    this.picker.click();
  }

  get loading(): boolean {
    return this.busy > 0;
  }

  async add(files: File[]): Promise<void> {
    for (const f of files) {
      if (this.items.length >= MAX_ITEMS * 2) {
        toast('That is enough attachments for one message.', true);
        break;
      }
      this.busy++;
      this.render();
      try {
        this.items.push(...(await convert(f)));
      } catch (e) {
        toast((e as Error).message, true);
      } finally {
        this.busy--;
      }
    }
    const images = this.items.filter((i) => i.image);
    const texts = this.items.filter((i) => i.text);
    if (images.length > MAX_ITEMS || texts.length > MAX_ITEMS) {
      toast(`At most ${MAX_ITEMS} images and ${MAX_ITEMS} files go with one message; the extra ones were dropped.`, true);
      this.items = [...images.slice(0, MAX_ITEMS), ...texts.slice(0, MAX_ITEMS)];
    }
    this.render();
  }

  clear(): void {
    this.items = [];
    this.render();
  }

  /** The request fields: images as data URLs, files as name and text. */
  payload(): { images?: string[]; files?: { name: string; text: string }[] } {
    const images = this.items.filter((i) => i.image).map((i) => i.image!);
    const files = this.items.filter((i) => i.text).map((i) => ({ name: i.name, text: i.text! }));
    return { images: images.length ? images : undefined, files: files.length ? files : undefined };
  }

  private render(): void {
    this.box.hidden = !this.items.length && !this.busy;
    this.box.innerHTML = `${this.items
      .map((i) => `<span class="att" title="${esc(i.name)}">${i.image ? `<img src="${esc(i.image)}" alt="">` : ICON.file}<span class="name">${esc(i.name)}</span>${i.note ? `<span class="faint">${esc(i.note)}</span>` : i.text ? `<span class="faint">${Math.ceil(i.text.length / 1000)}k chars</span>` : ''}<button type="button" class="x" data-rm="${i.id}" title="Remove">×</button></span>`)
      .join('')}${this.busy ? '<span class="att faint">Reading…</span>' : ''}`;
    this.box.querySelectorAll<HTMLElement>('[data-rm]').forEach((b) => (b.onclick = () => {
      this.items = this.items.filter((i) => i.id !== Number(b.dataset.rm));
      this.render();
    }));
    this.onChange();
  }
}

export const trayHtml = (id: string): string => `<div class="atts" id="${id}" hidden></div>`;
export const attachButton = (id: string): string => `<button type="button" class="iconbtn" id="${id}" title="Attach screenshots, logs, Word, Excel or PDF (or paste / drop them)">${ICON.clip}</button>`;
