/* Import a v1 ("My Little World") backup: choose the file, preview what will be added, then import.
   The mapping lives in v1.ts; this file only reads the file, stores photos and commits one undo step. */
import type { Asset } from '../state/schema';
import { flush, getDoc, update } from '../state/store';
import { allAssets, deleteAsset, putAsset } from '../sync/local';
import { compressImage } from '../util/image';
import { toast } from '../ui/toast';
import { icon } from '../ui/icons';
import { applyV1Import, dataUrlToBytes, parseV1Backup, photoAssetId, photosToStore, type ImportSummary, type PhotoResult, type V1Data } from './v1';

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function describe(s: ImportSummary): string[] {
  const lines: string[] = [];
  if (s.entries) lines.push(`${plural(s.entries, 'journal entry', 'journal entries')} → ${plural(s.journalPages, 'page')} in Journal`);
  if (s.tasks) lines.push(`${plural(s.tasks, 'task')} → ${plural(s.schedulePages, 'page')} in Schedule`);
  if (s.photos) lines.push(`${plural(s.photos, 'photo')} → ${plural(s.memoriesPages, 'page')} of polaroids in Memories`);
  return lines;
}

function notes(s: ImportSummary): string[] {
  const out: string[] = [];
  const already = [s.already.entries && plural(s.already.entries, 'entry', 'entries'), s.already.tasks && plural(s.already.tasks, 'task'), s.already.photos && plural(s.already.photos, 'photo')].filter(Boolean);
  if (already.length) out.push(`Already in this journal, so skipped: ${already.join(', ')}.`);
  if (s.skippedPhotos) out.push(`${plural(s.skippedPhotos, 'photo')} ${s.skippedPhotos === 1 ? 'isn’t' : 'aren’t'} saved in this backup and will be skipped.`);
  if (s.createdSections.length) out.push(`A new ${s.createdSections.map((n) => `“${n}”`).join(' and ')} section will be added.`);
  return out;
}

/** Decode, compress and store each new photo. Existing assets with the same content are reused. */
async function storePhotos(data: V1Data, progress: (text: string) => void): Promise<{ photos: Map<string, PhotoResult>; created: string[] }> {
  const pending = photosToStore(getDoc(), data);
  const existing = new Map((await allAssets()).map((a) => [a.id, a]));
  const photos = new Map<string, PhotoResult>();
  const created: string[] = [];
  for (const [i, photo] of pending.entries()) {
    progress(`Preparing photo ${i + 1} of ${pending.length}…`);
    const assetId = photoAssetId(photo);
    const known = existing.get(assetId);
    if (known) { photos.set(photo.key, { assetId, aspect: known.w / known.h }); continue; }
    try {
      const { mime, bytes } = dataUrlToBytes(photo.dataUrl!);
      const { blob, w, h } = await compressImage(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: mime }), 1600, 0.82);
      const meta: Asset = { id: assetId, kind: 'photo', mime: blob.type, w, h, bytes: blob.size, createdAt: Date.now() };
      await putAsset(meta, blob);
      existing.set(assetId, meta);
      created.push(assetId);
      photos.set(photo.key, { assetId, aspect: w / h });
    } catch {
      photos.set(photo.key, null); // unreadable image: reported as skipped, the rest still import
    }
  }
  return { photos, created };
}

export function openV1Import(): void {
  if (document.querySelector('.v1-import')) return;
  const dlg = document.createElement('dialog');
  dlg.className = 'panel v1-import';
  dlg.setAttribute('aria-labelledby', 'v1-import-title');
  dlg.innerHTML = `
    <form method="dialog" class="panel-inner">
      <header class="panel-head"><h2 id="v1-import-title">Import from My Little World</h2><button class="icon-btn" value="close" aria-label="Close">${icon('x')}</button></header>
      <p class="panel-intro">Bring entries, tasks and photos from the earlier My Little World app into this journal. They are added as new pages; nothing here is changed or replaced.</p>
      <ol class="v1-steps">
        <li>In My Little World, open <strong>Settings</strong> → <strong>Your Data</strong> and choose <strong>Export backup</strong>.</li>
        <li>Choose the downloaded file (<code>my-little-world-backup-….json</code>) below.</li>
      </ol>
      <button type="button" class="btn-soft v1-pick" data-act="pick">Choose backup file</button><input type="file" accept="application/json,.json" data-v1-file hidden>
      <div class="v1-preview" role="status" aria-live="polite"></div>
      <footer class="v1-actions"><button type="button" class="btn-soft" data-act="cancel">Cancel</button><button type="button" class="btn-primary" data-act="import" disabled>Import</button></footer>
    </form>`;
  document.body.appendChild(dlg);
  const input = dlg.querySelector<HTMLInputElement>('[data-v1-file]')!;
  const preview = dlg.querySelector<HTMLElement>('.v1-preview')!;
  const importBtn = dlg.querySelector<HTMLButtonElement>('[data-act="import"]')!;
  let data: V1Data | null = null;
  let busy = false;
  dlg.querySelector('[data-act="pick"]')!.addEventListener('click', () => { if (!busy) input.click(); });

  const say = (lines: string[], extra: string[] = [], alert = false) => {
    preview.replaceChildren();
    preview.setAttribute('role', alert ? 'alert' : 'status');
    if (lines.length) {
      const list = document.createElement('ul'); list.className = 'v1-counts';
      for (const line of lines) { const li = document.createElement('li'); li.textContent = line; list.appendChild(li); }
      preview.appendChild(list);
    }
    for (const line of extra) { const p = document.createElement('p'); p.className = 'field-help'; p.textContent = line; preview.appendChild(p); }
  };

  const showPreview = () => {
    if (!data) return;
    const s = applyV1Import(structuredClone(getDoc()), data, { photos: null });
    if (s.empty) { say([], ['Everything in this backup is already in this journal.', ...notes(s)]); importBtn.disabled = true; return; }
    say(describe(s), notes(s));
    importBtn.disabled = false;
  };

  input.addEventListener('change', async () => {
    const file = input.files?.[0];
    input.value = '';
    if (!file || busy) return;
    data = null; importBtn.disabled = true;
    say([], ['Reading the backup…']);
    try {
      data = parseV1Backup(await file.text());
      showPreview();
    } catch (error) {
      data = null;
      say([], [error instanceof Error ? error.message : 'This file could not be read.'], true);
    }
  });

  importBtn.addEventListener('click', async () => {
    if (!data || busy) return;
    busy = true; importBtn.disabled = true;
    let created: string[] = [];
    try {
      (document.activeElement as HTMLElement | null)?.blur();
      const stored = await storePhotos(data, (text) => say([], [text]));
      created = stored.created;
      const now = Date.now();
      // Dry run first: a failure must not leave an empty undo step or a half-applied import.
      applyV1Import(structuredClone(getDoc()), data, { photos: stored.photos, now });
      let summary: ImportSummary | undefined;
      update('v1:import', (draft) => { summary = applyV1Import(draft, data!, { photos: stored.photos, now }); });
      created = [];
      await flush();
      const pages = summary!.journalPages + summary!.schedulePages + summary!.memoriesPages;
      toast(summary!.empty ? 'Nothing new to import' : `Imported ${plural(pages, 'page')} from My Little World${summary!.skippedPhotos ? ` (${plural(summary!.skippedPhotos, 'photo')} skipped)` : ''}`);
      dlg.close();
    } catch (error) {
      await Promise.all(created.map((id) => deleteAsset(id).catch(() => {}))); // only this unfinished import owns them
      say([], [error instanceof Error ? error.message : 'The import did not finish. Nothing was added.'], true);
      importBtn.disabled = false;
    } finally { busy = false; }
  });

  const close = () => { if (!busy) dlg.close(); };
  dlg.querySelector('[data-act="cancel"]')!.addEventListener('click', close);
  dlg.addEventListener('cancel', (e) => { if (busy) e.preventDefault(); });
  dlg.querySelector('form')!.addEventListener('submit', (e) => { if (busy) e.preventDefault(); });
  dlg.addEventListener('close', () => dlg.remove());
  dlg.showModal();
}
