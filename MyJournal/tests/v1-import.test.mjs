import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { test } from 'node:test';
import vm from 'node:vm';
import { z } from 'zod';
import { appHarness } from './helpers/app.mjs';

// The v1 → Dear Days mapping is pure, so it runs from source on fixture data with no DOM or storage.
// The fixture has the exact shape legacy/app.js exportBackup() downloads.
const fixtureText = await readFile(new URL('./fixtures/v1-backup.json', import.meta.url), 'utf8');
const fixture = () => JSON.parse(fixtureText);

async function loadModules() {
  const context = vm.createContext({ structuredClone });
  const stub = (exports) => new vm.SyntheticModule(Object.keys(exports), function () { for (const [k, v] of Object.entries(exports)) this.setExport(k, v); }, { context });
  const modules = new Map([['zod', stub({ z })]]);
  async function load(name, root) {
    if (modules.has(name)) return modules.get(name);
    const source = stripTypeScriptTypes(await readFile(new URL(`../${root}/${name}.ts`, import.meta.url), 'utf8'));
    const module = new vm.SourceTextModule(source, { context, identifier: name });
    modules.set(name, module);
    await module.link((specifier) => specifier === 'zod' ? modules.get('zod') : load(new URL(specifier, `https://modules/${name}`).pathname.slice(1), root));
    return module;
  }
  const v1 = await load('import/v1', 'src');
  await v1.evaluate();
  const seed = await load('state/seed', 'src');
  if (seed.status !== 'evaluated') await seed.evaluate();
  const validation = await load('validation', 'api/src');
  await validation.evaluate();
  return { ...v1.namespace, createSeedBook: seed.namespace.createSeedBook, documentSchema: validation.namespace.documentSchema };
}
const m = await loadModules();
// vm-realm objects have other prototypes; compare their JSON shape.
const plain = (v) => JSON.parse(JSON.stringify(v));
const eq = (a, b, message) => assert.deepEqual(plain(a), plain(b), message);
const parse = (data = fixture()) => m.parseV1Backup(JSON.stringify(data));
const photosFor = (data) => new Map(data.photos.map((p) => [p.key, p.dataUrl ? { assetId: m.photoAssetId(p), aspect: 4 / 3 } : null]));

const sectionNamed = (doc, name) => doc.sections.find((s) => s.name === name);
const pagesOf = (doc, name) => doc.pages.filter((p) => p.sectionId === sectionNamed(doc, name).id).sort((a, b) => a.position - b.position);
const elementsOn = (doc, page) => doc.elements.filter((e) => e.pageId === page.id).sort((a, b) => a.y - b.y);
const textOn = (doc, page) => elementsOn(doc, page).map((e) => e.data.text?.content ?? '').join('\n');
function imported() {
  const doc = m.createSeedBook();
  const data = parse();
  const before = structuredClone(doc);
  const summary = m.applyV1Import(doc, data, { photos: photosFor(data), now: 1_790_000_000_000 });
  return { doc, data, summary, before };
}

test('parses a v1 backup into entries, tasks and photos', () => {
  const data = parse();
  assert.equal(data.entries.length, 3);
  assert.equal(data.tasks.length, 5);
  assert.equal(data.photos.length, 3);
  assert.equal(data.titleFont, 'gaegu', 'v1 heading font maps to the bundled v2 font');
  assert.equal(data.bodyFont, 'caveat');
  assert.equal(data.photos[2].dataUrl, null, 'a gallery item without bytes in the backup is kept as missing');
  assert.equal(data.photos[1].caption, 'Beach day ☀️', 'v1 stored the editable polaroid caption in `date`');
});

test('rejects files that are not v1 backups with a message for the user', () => {
  assert.throws(() => m.parseV1Backup('not json'), /valid JSON/);
  assert.throws(() => m.parseV1Backup(JSON.stringify({ format: 'dear-days-device-copy', doc: {} })), /Dear Days file/);
  assert.throws(() => m.parseV1Backup(JSON.stringify({ hello: 1 })), /Export backup/);
  assert.throws(() => m.parseV1Backup(JSON.stringify({ version: 2, tasks: [], journals: [] })), /version 2/);
});

test('accepts old galleries that kept data URLs inline and hand-edited records without IDs', () => {
  const data = parse({ tasks: [{ title: 'No id task' }], journals: [{ title: 'No id', content: 'x' }, { title: 'No id', content: 'x' }], gallery: [{ id: 'old', date: 'Aug 1', src: fixture().photos.mf3g000001 }] });
  assert.equal(data.photos[0].dataUrl, fixture().photos.mf3g000001);
  assert.equal(data.entries.length, 1, 'identical records without IDs are imported once');
  assert.match(data.tasks[0].key, /^content:/);
});

test('journal entries become text pages in Journal, one entry per page, with v1 title/date/mood', () => {
  const { doc, summary, before } = imported();
  assert.equal(summary.entries, 3);
  const pages = pagesOf(doc, 'Journal');
  assert.equal(pages.length % 2, 0, 'pages are added in whole sheets');
  const added = pages.filter((p) => elementsOn(doc, p).some((e) => e.id.startsWith('v1-')));
  assert.equal(added[0].id, pagesOf(before, 'Journal')[1].id, 'the blank seed page after the welcome note is used first');
  assert.ok(elementsOn(doc, pagesOf(doc, 'Journal')[0]).every((e) => !e.id.startsWith('v1-')), 'pages with writing are never written over');
  assert.ok(summary.journalPages >= 4, 'the long entry continues onto more pages');
  const first = elementsOn(doc, added[0]).map((e) => e.data.text.content);
  eq(first.slice(0, 2), ['Friday, August 28, 2026  😊', 'First day of autumn']);
  assert.equal(first[2], 'The air finally smells like leaves.\nMade tea and read for an hour.');
  const title = elementsOn(doc, added[0])[1];
  assert.equal(title.data.text.font, 'gaegu');
  assert.ok(title.data.text.size > 1, 'the title is larger than the body');
  for (const el of doc.elements.filter((e) => e.id.startsWith('v1-') && e.type === 'text')) {
    assert.equal(el.w, 1, 'text boxes are one page wide');
    assert.equal(el.x, 0);
    assert.ok(el.y >= 0 && el.y < 0.94, `text starts on the page (${el.y})`);
  }
});

test('Korean titles are imported exactly as v1 saved them (no translation)', () => {
  const { doc } = imported();
  assert.ok(doc.elements.some((e) => e.data.text?.content === '한강 산책'));
  assert.ok(doc.elements.some((e) => e.data.text?.content === 'Walked by the river with friends. 정말 좋은 하루였어요.'));
});

test('a long entry continues on the next page without losing a word', () => {
  const { doc, data } = imported();
  const long = data.entries[2];
  const parts = doc.elements.filter((e) => /^v1-j-[0-9a-f]{16}-body\d*$/.test(e.id) && e.data.text.font === 'caveat')
    .filter((e) => doc.elements.some((t) => t.id === e.id.replace(/body\d*$/, 'title') && t.data.text.content === long.title));
  assert.ok(parts.length >= 2);
  const squash = (s) => s.replace(/\s+/g, '');
  assert.equal(squash(parts.map((p) => p.data.text.content).join('')), squash(long.content));
  const continued = doc.elements.filter((e) => e.data.text?.content === 'A very long day (continued)');
  assert.equal(continued.length, parts.length - 1, 'each continuation page is labelled');
  for (const page of new Set(parts.map((p) => p.pageId))) {
    const bottom = elementsOn(doc, { id: page }).reduce((y, e) => Math.max(y, e.y + m.estimateLines(e.data.text.content, e.data.text.size) * m.LINE * e.data.text.size), 0);
    assert.ok(bottom <= 0.95, `estimated text fits the page (${bottom.toFixed(3)})`);
  }
});

test('tasks become Schedule pages grouped by date, timed first, undated last', () => {
  const { doc, summary } = imported();
  assert.equal(summary.tasks, 5);
  const added = pagesOf(doc, 'Schedule').filter((p) => elementsOn(doc, p).length);
  const text = added.map((p) => textOn(doc, p)).join('\n');
  const order = ['Friday, August 28, 2026', '☐ 7:15 AM · Morning run', '☑ 9:00 AM · Send the project report', 'Wednesday, September 2, 2026',
    '☐ 2:30 PM · Dentist appointment', '☐ Call grandma', 'No date', '☐ Buy watercolor paper'];
  let at = -1;
  for (const piece of order) { const next = text.indexOf(piece, at + 1); assert.ok(next > at, `${piece} appears in order`); at = next; }
  assert.match(text, /🌿 Health · high priority\n {4}Bring the insurance card/);
  assert.match(text, /🎨 Creative · low priority\n {4}A5, cold press\n {4}Check the art shop first/);
  assert.doesNotMatch(text, /medium priority/);
});

test('gallery photos become polaroids in Memories, two per page, with v1 captions', () => {
  const { doc, data, summary } = imported();
  assert.equal(summary.photos, 2);
  assert.equal(summary.skippedPhotos, 1, 'the photo missing from the backup is reported');
  const photos = doc.elements.filter((e) => e.type === 'photo');
  assert.equal(photos.length, 2);
  assert.equal(new Set(photos.map((p) => p.pageId)).size, 1);
  eq(photos.map((p) => p.data.photo.frame), ['polaroid', 'polaroid']);
  eq(photos.map((p) => p.data.photo.caption), ['Aug 27, 2026', 'Beach day ☀️']);
  assert.equal(photos[0].data.photo.assetId, m.photoAssetId(data.photos[0]));
  assert.equal(photos[0].data.photo.aspect, 4 / 3);
  assert.ok(pagesOf(doc, 'Memories').length % 2 === 0);
  assert.equal(photos[0].pageId, pagesOf(doc, 'Memories')[0].id, 'a blank section starts on its first page');
});

test('a second import of the same backup creates nothing', () => {
  const { doc, data } = imported();
  const once = structuredClone(doc);
  const again = m.applyV1Import(doc, data, { photos: photosFor(data) });
  assert.equal(again.empty, true);
  eq(again.already, { entries: 3, tasks: 5, photos: 2 });
  eq(doc, once, 'the book is unchanged');
  assert.equal(m.photosToStore(doc, data).length, 0, 'no photo is decoded or stored again');
});

test('re-importing a newer backup adds only the new records', () => {
  const { doc } = imported();
  const newer = fixture();
  newer.journals.push({ id: 'mf2j000004', title: 'Back home', content: 'Unpacked.', mood: '', date: 'Sunday, August 31, 2026' });
  newer.tasks.push({ id: 'mf1a2b3c4i', completed: false, title: 'Water plants', date: '2026-09-03', time: '', cat: 'personal', pri: 'medium', notes: '' });
  const data = parse(newer);
  const summary = m.applyV1Import(doc, data, { photos: photosFor(data) });
  assert.equal(summary.entries, 1);
  assert.equal(summary.tasks, 1);
  assert.equal(summary.photos, 0);
  assert.equal(doc.elements.filter((e) => e.data.text?.content === 'Back home').length, 1);
});

test('IDs are stable per record and per journal, so other journals can import the same backup', () => {
  const a = imported().doc;
  const b = imported().doc;
  const ids = (doc) => doc.elements.filter((e) => e.id.startsWith('v1-')).map((e) => e.id).sort();
  assert.notDeepEqual(plain(ids(a)), plain(ids(b)), 'different journals get different element IDs');
  const doc = m.createSeedBook();
  doc.book.id = a.book.id;
  m.applyV1Import(doc, parse(), { photos: photosFor(parse()), now: 1 });
  eq(ids(doc), ids(a), 'the same journal always derives the same IDs');
});

test('renamed sections are matched and missing ones are created', () => {
  const doc = m.createSeedBook();
  doc.sections.find((s) => s.name === 'Journal').name = 'Diary';
  doc.sections = doc.sections.filter((s) => s.name !== 'Memories');
  doc.pages = doc.pages.filter((p) => doc.sections.some((s) => s.id === p.sectionId));
  const data = parse();
  const summary = m.applyV1Import(doc, data, { photos: photosFor(data) });
  eq(summary.createdSections, ['Memories']);
  assert.ok(pagesOf(doc, 'Diary').length > 2, 'entries went into the renamed Journal section');
  assert.equal(doc.sections.filter((s) => s.name === 'Journal').length, 0);
  assert.equal(new Set(doc.sections.map((s) => s.position)).size, doc.sections.length);
});

test('an imported journal passes the server document schema, so it can sync', () => {
  const { doc } = imported();
  const result = m.documentSchema.safeParse(doc);
  assert.ok(result.success, JSON.stringify(result.error?.issues?.slice(0, 3)));
});

test('the preview (no photos decoded yet) reports the same pages the import creates', () => {
  const data = parse();
  const preview = m.applyV1Import(m.createSeedBook(), data, { photos: null });
  const { summary } = imported();
  eq({ ...preview }, { ...summary });
});

test('photos that fail to decode are skipped without stopping the import', () => {
  const doc = m.createSeedBook();
  const data = parse();
  const photos = photosFor(data); photos.set(data.photos[0].key, null);
  const summary = m.applyV1Import(doc, data, { photos });
  assert.equal(summary.photos, 1);
  assert.equal(summary.skippedPhotos, 2);
  assert.equal(summary.entries, 3);
});

test('data URLs decode to the original bytes; damaged data is rejected', () => {
  const { mime, bytes } = m.dataUrlToBytes(fixture().photos.mf3g000001);
  assert.equal(mime, 'image/png');
  eq([...bytes.slice(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  eq([...bytes], [...Buffer.from(fixture().photos.mf3g000001.split(',')[1], 'base64')]);
  assert.throws(() => m.dataUrlToBytes('data:image/png;base64,@@@@'), /Damaged/);
  assert.throws(() => m.dataUrlToBytes('data:text/html;base64,AAAA'), /Unsupported/);
});

test('splitText keeps every character and respects the line budget', () => {
  const text = 'word '.repeat(200).trim() + '\n' + '가나다라마바사'.repeat(30) + '\nend';
  let rest = text, chunks = [];
  while (rest) { const [head, tail] = m.splitText(rest, 1, 10); assert.ok(head, 'always makes progress'); assert.ok(m.estimateLines(head) <= 10); chunks.push(head); rest = tail; }
  assert.equal(chunks.join('').replace(/\s+/g, ''), text.replace(/\s+/g, ''));
});

// ── the dialog, through the real store and fake IndexedDB ──
test('the import dialog previews, imports once with one undo step, and stores photos', async () => {
  const h = await appHarness();
  const store = h.store;
  const local = await h.get('sync/local');
  (await h.get('book/SectionManager')).openSectionManager();
  h.document.querySelector('[data-act="import-v1"]').click();
  await h.settle();
  const dialog = h.document.querySelector('.v1-import');
  assert.ok(dialog, 'the importer opens from Sections');
  assert.ok(!h.document.querySelector('.sec-list'), 'the sections panel closes');
  const choose = async (text) => {
    const input = dialog.querySelector('[data-v1-file]');
    Object.defineProperty(input, 'files', { configurable: true, value: [new File([text], 'my-little-world-backup-2026-08-30.json', { type: 'application/json' })] });
    h.fire(input, 'change');
    await h.settle();
  };
  const importBtn = dialog.querySelector('[data-act="import"]');
  await choose('{"nope":true}');
  assert.match(dialog.querySelector('.v1-preview').textContent, /isn’t a My Little World backup/);
  assert.equal(importBtn.disabled, true);

  await choose(fixtureText);
  const preview = dialog.querySelector('.v1-preview').textContent;
  assert.match(preview, /3 journal entries → \d+ pages in Journal/);
  assert.match(preview, /5 tasks → 1 page in Schedule/);
  assert.match(preview, /2 photos → 1 page of polaroids in Memories/);
  assert.match(preview, /1 photo isn’t saved in this backup/);
  assert.equal(importBtn.disabled, false);
  const pagesBefore = store.getDoc().pages.length;
  assert.equal(store.canUndo(), false);

  importBtn.click();
  for (let i = 0; i < 200 && h.document.querySelector('.v1-import'); i++) await h.settle();
  // Never pass DOM nodes to assert: printing a linkedom node in a failure message never finishes.
  assert.ok(!h.document.querySelector('.v1-import'), `the dialog closes when done (${dialog.querySelector('.v1-preview').textContent})`);
  assert.match(h.document.querySelector('.toast').textContent, /Imported \d+ pages from My Little World \(1 photo skipped\)/);
  const doc = store.getDoc();
  assert.ok(doc.pages.length > pagesBefore);
  const photos = doc.elements.filter((e) => e.type === 'photo');
  assert.equal(photos.length, 2);
  const assets = await local.listAssets('photo');
  eq(assets.map((a) => a.id).sort(), photos.map((p) => p.data.photo.assetId).sort());
  assert.equal(assets[0].mime, 'image/png');
  const saved = await local.loadBook(doc.book.id);
  assert.equal(saved.elements.length, doc.elements.length, 'the import is saved to IndexedDB');

  // Second run: nothing new.
  (await h.get('import/V1ImportDialog')).openV1Import();
  await h.settle();
  const again = h.document.querySelector('.v1-import');
  const input = again.querySelector('[data-v1-file]');
  Object.defineProperty(input, 'files', { configurable: true, value: [new File([fixtureText], 'backup.json')] });
  h.fire(input, 'change');
  await h.settle();
  assert.match(again.querySelector('.v1-preview').textContent, /Everything in this backup is already in this journal/);
  assert.match(again.querySelector('.v1-preview').textContent, /Already in this journal, so skipped: 3 entries, 5 tasks, 2 photos/);
  assert.equal(again.querySelector('[data-act="import"]').disabled, true);
  again.querySelector('[data-act="cancel"]').click();

  // One undo removes the whole import.
  assert.equal(store.undo(), true);
  assert.equal(store.getDoc().pages.length, pagesBefore);
  assert.equal(store.getDoc().elements.some((e) => e.id.startsWith('v1-')), false);
  assert.equal(store.canUndo(), false);
});
