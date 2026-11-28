/* v1 ("My Little World") backup → Dear Days pages. Pure: no DOM, storage or store access, so the
   whole mapping is unit-tested on fixture data (tests/v1-import.test.mjs).

   The v1 backup is what v1's Settings → Your Data → Export backup downloads
   (legacy/app.js exportBackup):
     { version: 1, exportedAt, tasks[], journals[], prefs, gallery[{id,date,name}], photos{id: dataURL} }
   Journal entries become Journal pages, tasks become Schedule pages grouped by date, and gallery
   photos become Memories pages as polaroids. Titles are imported exactly as v1 saved them (v1 may
   already have translated them to Korean); whether v2 offers that translation is an open decision.

   Idempotency: every element made from a v1 record has a deterministic ID derived from the book ID
   and the record's v1 ID. A record whose elements are already in the book is skipped, so running the
   import twice (on any device, since IDs sync with the book) creates nothing new. */
import { uid, type BookDoc, type Page, type PageElement, type Section } from '../state/schema';
import { DEFAULT_SECTIONS } from '../state/seed';

export interface V1Entry { key: string; title: string; content: string; mood: string; date: string }
export interface V1Task { key: string; title: string; date: string; time: string; cat: string; pri: string; notes: string; completed: boolean; order: number }
export interface V1Photo { key: string; caption: string; name: string; dataUrl: string | null }
export interface V1Data { entries: V1Entry[]; tasks: V1Task[]; photos: V1Photo[]; titleFont?: string; bodyFont?: string; exportedAt?: string }

/** Decoded photo ready to place; null when it could not be read. */
export type PhotoResult = { assetId: string; aspect: number } | null;

export interface ImportSummary {
  entries: number; journalPages: number;
  tasks: number; schedulePages: number;
  photos: number; memoriesPages: number;
  already: { entries: number; tasks: number; photos: number };
  /** photos that are new but not in the file, or could not be read */
  skippedPhotos: number;
  createdSections: string[];
  /** true when nothing new would be added */
  empty: boolean;
}

export class V1FormatError extends Error {
  constructor(message: string) { super(message); this.name = 'V1FormatError'; }
}

// Server limits (api/src/validation.ts) — an import must never produce a journal that cannot sync.
const MAX_PAGES = 2000;
const MAX_ELEMENTS = 10_000;
const MAX_SECTIONS = 100;
const MAX_TEXT = 100_000;
const MAX_CAPTION = 10_000;

// v1 font families → v2 font IDs (src/fonts/fonts.ts). Unknown families use the default font.
const V1_FONTS: Record<string, string> = { Gaegu: 'gaegu', Caveat: 'caveat', Nunito: 'nunito', Lora: 'lora', 'Playfair Display': 'playfair' };
// v1 task categories (legacy/app.js CAT).
const V1_CATEGORIES: Record<string, string> = {
  personal: '🌸 Personal', work: '💼 Work', health: '🌿 Health', creative: '🎨 Creative', study: '📚 Study', social: '💬 Social', other: '✦ Other',
};
const PHOTO_MIME = /^data:(image\/(?:jpeg|png|webp|gif));base64,/i;

const str = (value: unknown): string => typeof value === 'string' ? value : typeof value === 'number' && Number.isFinite(value) ? String(value) : '';
const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** Two independent 32-bit FNV-1a hashes → 16 hex chars. Only used to make stable, ID-safe keys. */
export function hashKey(text: string): string {
  let a = 0x811c9dc5, b = 0x01000193 ^ 0x5bd1e995;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x5bd1e995) ^ (b >>> 15);
  }
  return (a >>> 0).toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0');
}

/** A v1 record's identity: its v1 ID, or (for hand-edited records without one) its content. */
function recordKey(raw: Record<string, unknown>): string {
  const id = str(raw.id).trim();
  return id ? `id:${id}` : `content:${hashKey(JSON.stringify(raw))}`;
}

function unique<T extends { key: string }>(items: T[]): T[] {
  const seen = new Set<string>();
  return items.filter((item) => !seen.has(item.key) && !!seen.add(item.key));
}

/** Parse and normalize a v1 backup file. Throws V1FormatError with a message for the user. */
export function parseV1Backup(text: string): V1Data {
  let data: unknown;
  try { data = JSON.parse(text); } catch { throw new V1FormatError('This file isn’t a My Little World backup (it isn’t valid JSON).'); }
  const root = record(data);
  if (root.format === 'dear-days-device-copy' || (root.book && root.sections)) throw new V1FormatError('This is a Dear Days file, not a My Little World backup.');
  // v1 itself accepted any file with tasks and journals arrays (legacy/app.js importBackup).
  if (!Array.isArray(root.tasks) || !Array.isArray(root.journals)) throw new V1FormatError('This file isn’t a My Little World backup. In My Little World, open Settings → Your Data → Export backup, then choose that file.');
  if (root.version !== undefined && Number(root.version) > 1) throw new V1FormatError(`This backup is version ${str(root.version)}, which this importer doesn’t know yet.`);
  const prefs = record(root.prefs);
  const photoMap = record(root.photos);
  const entries = unique(root.journals.map(record).map((raw): V1Entry => ({
    key: recordKey(raw), title: str(raw.title).trim() || 'Untitled', content: str(raw.content), mood: str(raw.mood).trim(), date: str(raw.date).trim(),
  })));
  const tasks = unique(root.tasks.map(record).map((raw, order): V1Task => ({
    key: recordKey(raw), title: str(raw.title).trim() || 'Untitled task', date: /^\d{4}-\d{2}-\d{2}$/.test(str(raw.date)) ? str(raw.date) : '',
    time: /^\d{1,2}:\d{2}/.test(str(raw.time)) ? str(raw.time).slice(0, 5) : '', cat: str(raw.cat), pri: str(raw.pri), notes: str(raw.notes).trim(),
    completed: raw.completed === true, order,
  })));
  const gallery = Array.isArray(root.gallery) ? root.gallery.map(record) : [];
  const photos = unique(gallery.map((raw): V1Photo => {
    // Backups store bytes in `photos`; galleries saved before v1's IndexedDB move kept a data URL in `src`.
    const source = str(photoMap[str(raw.id)]) || str(raw.src);
    return { key: recordKey({ id: raw.id, date: raw.date, name: raw.name, src: str(raw.id) ? undefined : source.slice(0, 256) }), caption: str(raw.date).trim(), name: str(raw.name).trim(), dataUrl: PHOTO_MIME.test(source) ? source : null };
  }));
  return { entries, tasks, photos, titleFont: V1_FONTS[str(prefs.hFont)], bodyFont: V1_FONTS[str(prefs.bFont)], exportedAt: str(root.exportedAt) || undefined };
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
/** Decode a base64 data URL (v1 used FileReader.readAsDataURL). No atob/fetch so it runs anywhere. */
export function dataUrlToBytes(dataUrl: string): { mime: string; bytes: Uint8Array } {
  const match = PHOTO_MIME.exec(dataUrl);
  if (!match) throw new Error('Unsupported image');
  const body = dataUrl.slice(match[0].length).replace(/[\s=]+/g, '');
  if (/[^A-Za-z0-9+/]/.test(body) || body.length % 4 === 1) throw new Error('Damaged image data');
  const bytes = new Uint8Array(Math.floor(body.length * 3 / 4));
  let bits = 0, value = 0, out = 0;
  for (const ch of body) {
    value = (value << 6) | B64.indexOf(ch); bits += 6;
    if (bits >= 8) { bits -= 8; bytes[out++] = (value >> bits) & 0xff; }
  }
  return { mime: match[1].toLowerCase(), bytes };
}

/** Assets are content-addressed, so the same v1 photo is stored once even across journals. */
export const photoAssetId = (photo: V1Photo): string => `v1-photo-${hashKey(photo.dataUrl ?? photo.key)}`;

// ── page layout ─────────────────────────────────────────────────────────────
// Page units: a text line at size 1 is 4.4% of the page height (canvas.css --line: 4.4cqh).
// Characters per line: ~52 fit on a desktop spread page and ~40 on the narrowest one-page phone view,
// so 38 keeps every page from overflowing while still filling it.
export const LINE = 0.044;
const TOP = 0.06;
const BOTTOM = 0.94;
const CHARS_PER_LINE = 38;
const GAP = 0.3; // lines between blocks

/** Wide glyphs (Hangul, CJK, emoji) take about two Latin characters of width. */
const width = (text: string): number => {
  let w = 0;
  for (const ch of text) w += /[ᄀ-ᇿ⺀-꓏가-힯豈-﫿＀-￯]|\p{Extended_Pictographic}/u.test(ch) ? 1.8 : 1;
  return w;
};
const perLine = (size: number) => Math.max(8, Math.floor(CHARS_PER_LINE / size));
export const estimateLines = (text: string, size = 1): number =>
  text.split('\n').reduce((n, line) => n + Math.max(1, Math.ceil(width(line) / perLine(size))), 0);

/** Split text so the head fits in maxLines: whole paragraphs first, then words, then characters. */
export function splitText(text: string, size: number, maxLines: number): [string, string] {
  const cap = perLine(size);
  const paragraphs = text.split('\n');
  const head: string[] = [];
  let used = 0;
  for (let p = 0; p < paragraphs.length; p++) {
    const lines = Math.max(1, Math.ceil(width(paragraphs[p]) / cap));
    if (used + lines <= maxLines) { head.push(paragraphs[p]); used += lines; continue; }
    const room = (maxLines - used) * cap;
    let cut = 0, w = 0, lastSpace = -1;
    const chars = [...paragraphs[p]];
    while (cut < chars.length && w + width(chars[cut]) <= room) { w += width(chars[cut]); if (chars[cut] === ' ') lastSpace = cut; cut++; }
    if (cut < chars.length && lastSpace > 0) cut = lastSpace;
    if (cut > 0) head.push(chars.slice(0, cut).join('').trimEnd());
    const rest = [chars.slice(cut).join('').trimStart(), ...paragraphs.slice(p + 1)].join('\n');
    if (!head.length) return ['', rest];
    return [head.join('\n'), rest];
  }
  return [head.join('\n'), ''];
}

interface Block { id: string; text: string; size: number; font?: string; keepWithNext?: boolean; splittable?: boolean; newPage?: boolean; group: string }
interface Placed { id: string; text: string; size: number; font?: string; y: number }

/** Flow blocks down pages. When a group (one entry, one day) breaks onto a new page, that page
    starts with `continuation(group, n)`; split blocks keep their ID prefix with a part number. */
function flow(blocks: Block[], continuation: (group: string, n: number) => Block): Placed[][] {
  const pages: Placed[][] = [];
  let page: Placed[] = [];
  let y = TOP;
  let base = 0; // items on the current page that are only a continuation heading
  const started = new Set<string>();
  const parts = new Map<string, number>();
  const place = (b: Block, text: string, id: string) => {
    page.push({ id, text, size: b.size, font: b.font, y });
    y += (estimateLines(text, b.size) + GAP) * LINE * b.size;
  };
  const newPage = (group?: string) => {
    if (page.length) pages.push(page);
    page = []; y = TOP; base = 0;
    if (group === undefined || !started.has(group)) return;
    const n = (parts.get(group) ?? 1) + 1;
    parts.set(group, n);
    const head = continuation(group, n);
    place(head, head.text, head.id);
    base = 1;
  };
  const room = (size: number) => Math.floor((BOTTOM - y) / (LINE * size) + 1e-9);
  blocks.forEach((b, i) => {
    if (b.newPage) newPage();
    const next = blocks[i + 1];
    const tail = b.keepWithNext && next ? Math.min(2, estimateLines(next.text, next.size)) * LINE * next.size : 0;
    let text = b.text;
    let part = 1;
    for (;;) {
      const id = part === 1 ? b.id : `${b.id}${part}`;
      const fresh = page.length === base;
      if (y + estimateLines(text, b.size) * LINE * b.size + tail <= BOTTOM + 1e-9 || (fresh && !b.splittable)) {
        place(b, text, id); // a heading taller than a whole page is kept whole
        break;
      }
      const [head, rest] = b.splittable && room(b.size) >= 2 ? splitText(text, b.size, room(b.size)) : ['', text];
      if (!head) {
        if (fresh) { place(b, text, id); break; } // cannot happen with room ≥ 2, but never loop forever
        newPage(started.has(b.group) ? b.group : undefined);
        continue;
      }
      place(b, head, id);
      started.add(b.group);
      if (!rest.trim()) break;
      text = rest; part++;
      newPage(b.group);
    }
    started.add(b.group);
  });
  if (page.length) pages.push(page);
  return pages;
}

// ── mapping ─────────────────────────────────────────────────────────────────
const prefix = (kind: 'j' | 't' | 'g', bookId: string, key: string) => `v1-${kind}-${hashKey(`${bookId}\u0000${key}`)}-`;
/** A v1 record counts as imported while any element with its ID prefix ("v1-j-<hash>-") is in the book. */
function importedCheck(doc: BookDoc): (prefix: string) => boolean {
  const present = new Set(doc.elements.filter((e) => e.id.startsWith('v1-')).map((e) => e.id.slice(0, e.id.lastIndexOf('-') + 1)));
  return (p) => present.has(p);
}

function formatDay(date: string): string {
  if (!date) return 'No date';
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
}
function formatTime(time: string): string {
  const [h, m] = time.split(':').map(Number);
  return `${(h % 12) || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}

function entryBlocks(entry: V1Entry, p: string, data: V1Data): Block[] {
  const meta = [entry.date, entry.mood].filter(Boolean).join('  ');
  const blocks: Block[] = [];
  if (meta) blocks.push({ id: `${p}meta`, text: meta, size: 0.8, font: data.bodyFont, keepWithNext: true, newPage: true, group: p });
  blocks.push({ id: `${p}title`, text: entry.title, size: 1.3, font: data.titleFont, keepWithNext: !!entry.content.trim(), newPage: !meta, group: p });
  if (entry.content.trim()) blocks.push({ id: `${p}body`, text: entry.content, size: 1, font: data.bodyFont, splittable: true, group: p });
  return blocks;
}

function taskText(task: V1Task): string {
  const head = `${task.completed ? '☑' : '☐'} ${task.time ? `${formatTime(task.time)} · ` : ''}${task.title}`;
  const tags = [V1_CATEGORIES[task.cat], task.pri === 'high' || task.pri === 'low' ? `${task.pri} priority` : ''].filter(Boolean).join(' · ');
  return [head, tags && `    ${tags}`, ...task.notes.split('\n').filter((l) => l.trim()).map((l) => `    ${l}`)].filter(Boolean).join('\n');
}

const sectionMatchers: Record<'Journal' | 'Schedule' | 'Memories', RegExp> = {
  Journal: /^(journal|diary|entries)$/i, Schedule: /^(schedule|planner|tasks|to-?dos?)$/i, Memories: /^(memories|gallery|photos)$/i,
};

/** Mutates `doc` (a store draft) and returns what was added. Pass `photos` = null for a preview. */
export function applyV1Import(doc: BookDoc, data: V1Data, opts: { photos?: Map<string, PhotoResult> | null; now?: number } = {}): ImportSummary {
  const now = opts.now ?? Date.now();
  const bookId = doc.book.id;
  const imported = importedCheck(doc);
  const entries = data.entries.filter((e) => !imported(prefix('j', bookId, e.key)));
  const tasks = data.tasks.filter((t) => !imported(prefix('t', bookId, t.key)));
  const newPhotos = data.photos.filter((ph) => !imported(prefix('g', bookId, ph.key)));
  const placeable = newPhotos.filter((ph) => ph.dataUrl && (opts.photos ? opts.photos.get(ph.key) : true));

  // Journal: one entry starts each page; long entries continue under a small "(continued)" title.
  const journalPages = flow(entries.flatMap((e) => entryBlocks(e, prefix('j', bookId, e.key), data)), (group, n) => {
    const entry = entries.find((e) => prefix('j', bookId, e.key) === group)!;
    return { id: `${group}cont${n}`, text: `${entry.title} (continued)`, size: 0.8, font: data.bodyFont, group };
  });

  // Schedule: tasks by date (undated last), then time, then their v1 order; each day under a heading.
  const when = (t: V1Task) => `${t.date || '9999-99-99'} ${t.time ? t.time.padStart(5, '0') : '99:99'}`;
  const sorted = [...tasks].sort((a, b) => when(a) < when(b) ? -1 : when(a) > when(b) ? 1 : a.order - b.order);
  const days = new Map<string, V1Task[]>();
  for (const t of sorted) days.set(t.date, [...(days.get(t.date) ?? []), t]);
  const dayGroup = (date: string, first: V1Task) => `v1-d-${hashKey(`${bookId}\u0000${date}\u0000${first.key}`)}-`;
  const taskBlocks: Block[] = [...days].flatMap(([date, list]) => {
    const group = dayGroup(date, list[0]);
    return [
      { id: `${group}head`, text: formatDay(date), size: 1.1, font: data.titleFont, keepWithNext: true, group },
      ...list.map((t): Block => ({ id: `${prefix('t', bookId, t.key)}task`, text: taskText(t), size: 0.9, font: data.bodyFont, splittable: true, group })),
    ];
  });
  const schedulePages = flow(taskBlocks, (group, n) => {
    const date = [...days].find(([d, list]) => dayGroup(d, list[0]) === group)?.[0] ?? '';
    return { id: `${group}head${n}`, text: `${formatDay(date)} (continued)`, size: 1.1, font: data.titleFont, group };
  });

  // Memories: two polaroids per page, staggered with a slight tilt like v1's clothesline.
  const memoriesPages: PageElement[][] = [];
  placeable.forEach((ph, i) => {
    if (i % 2 === 0) memoriesPages.push([]);
    const result = opts.photos?.get(ph.key);
    const top = i % 2 === 0;
    memoriesPages.at(-1)!.push({
      id: `${prefix('g', bookId, ph.key)}photo`, pageId: '', type: 'photo', x: top ? 0.1 : 0.48, y: top ? 0.05 : 0.5, w: 0.42,
      rot: [-3, 2.5, 3.5, -2][i % 4], z: (i % 2) + 1, updatedAt: now,
      data: { photo: { assetId: result?.assetId ?? photoAssetId(ph), aspect: result?.aspect ?? 1, frame: 'polaroid', caption: ph.caption.slice(0, MAX_CAPTION) } },
    });
  });

  const textPage = (placed: Placed[], pageId: string): PageElement[] => placed.map((b, z) => ({
    id: b.id, pageId, type: 'text', x: 0, y: Math.round(b.y * 10_000) / 10_000, w: 1, rot: 0, z: z + 1, updatedAt: now,
    data: { text: { content: b.text.slice(0, MAX_TEXT), size: b.size, ...(b.font ? { font: b.font } : {}) } },
  }));

  const createdSections: string[] = [];
  const sectionFor = (name: keyof typeof sectionMatchers): Section => {
    const found = [...doc.sections].sort((a, b) => a.position - b.position).find((s) => sectionMatchers[name].test(s.name.trim()));
    if (found) return found;
    const def = DEFAULT_SECTIONS.find((s) => s.name === name)!;
    const section: Section = { id: uid(), bookId, name: def.name, color: def.color, icon: def.icon, position: Math.max(-1, ...doc.sections.map((s) => s.position)) + 1 };
    doc.sections.push(section);
    createdSections.push(name);
    return section;
  };
  const addPages = (name: keyof typeof sectionMatchers, contents: PageElement[][]) => {
    if (!contents.length) return;
    const section = sectionFor(name);
    const own = doc.pages.filter((p) => p.sectionId === section.id).sort((a, b) => a.position - b.position);
    // Fill the blank pages at the end of the section first (a new book has two per section).
    const used = new Set(doc.elements.map((e) => e.pageId));
    let free = own.length;
    while (free > 0 && !used.has(own[free - 1].id)) free--;
    const targets = own.slice(free);
    let position = Math.max(-1, ...own.map((p) => p.position));
    // Sections keep whole sheets (pairs of pages) so spreads stay aligned.
    const added = Math.max(0, contents.length - targets.length);
    for (let i = 0; i < added + ((own.length + added) % 2); i++) {
      const page: Page = { id: uid(), sectionId: section.id, position: ++position, updatedAt: now };
      doc.pages.push(page);
      targets.push(page);
    }
    contents.forEach((els, i) => {
      targets[i].updatedAt = now;
      for (const el of els) doc.elements.push({ ...el, pageId: targets[i].id });
    });
  };
  addPages('Journal', journalPages.map((placed) => textPage(placed, '')));
  addPages('Schedule', schedulePages.map((placed) => textPage(placed, '')));
  addPages('Memories', memoriesPages);

  if (doc.sections.length > MAX_SECTIONS || doc.pages.length > MAX_PAGES || doc.elements.length > MAX_ELEMENTS) {
    throw new V1FormatError(`This backup is too large to add to one journal (a journal holds up to ${MAX_PAGES} pages and ${MAX_ELEMENTS} items).`);
  }
  const ids = new Set<string>();
  for (const item of [doc.book, ...doc.sections, ...doc.pages, ...doc.elements]) {
    if (ids.has(item.id)) throw new Error(`Import produced a duplicate ID (${item.id})`);
    ids.add(item.id);
  }
  return {
    entries: entries.length, journalPages: journalPages.length,
    tasks: tasks.length, schedulePages: schedulePages.length,
    photos: placeable.length, memoriesPages: memoriesPages.length,
    already: { entries: data.entries.length - entries.length, tasks: data.tasks.length - tasks.length, photos: data.photos.length - newPhotos.length },
    skippedPhotos: newPhotos.length - placeable.length,
    createdSections,
    empty: !entries.length && !tasks.length && !placeable.length,
  };
}

/** New photos that need decoding and storing before `applyV1Import` can place them. */
export function photosToStore(doc: BookDoc, data: V1Data): V1Photo[] {
  const imported = importedCheck(doc);
  return data.photos.filter((ph) => ph.dataUrl && !imported(prefix('g', doc.book.id, ph.key)));
}
