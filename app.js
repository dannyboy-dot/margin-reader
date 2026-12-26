'use strict';
/* Margin — offline PDF & EPUB reader. All data lives in IndexedDB on the device. */

const PDFJS = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/';
if (window.pdfjsLib) pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS + 'pdf.worker.min.js';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'style') e.style.cssText = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) e.append(k);
  return e;
}
const icon = id => { const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); s.innerHTML = `<use href="#${id}"/>`; return s; };
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
const fmtDate = t => new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: new Date(t).getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });
const COLORS = ['yellow', 'green', 'blue', 'pink'];
const COVER_TINTS = ['#7a3b22', '#2f4a3a', '#2c3e5c', '#5b2f4f', '#6b5a24', '#3d3d48'];

/* ---------------- storage ---------------- */
let dbp;
function openDB() {
  return dbp ||= new Promise((res, rej) => {
    const r = indexedDB.open('margin', 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('books', { keyPath: 'id' });
      d.createObjectStore('files', { keyPath: 'id' });
      d.createObjectStore('marks', { keyPath: 'id' }).createIndex('bookId', 'bookId');
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function idb(store, mode, op) {
  const d = await openDB();
  return new Promise((res, rej) => {
    const t = d.transaction(store, mode);
    const r = op(t.objectStore(store));
    t.oncomplete = () => res(r && r.result);
    t.onerror = t.onabort = () => rej(t.error);
  });
}
const db = {
  all: s => idb(s, 'readonly', st => st.getAll()),
  get: (s, k) => idb(s, 'readonly', st => st.get(k)),
  put: (s, v) => idb(s, 'readwrite', st => st.put(v)),
  del: (s, k) => idb(s, 'readwrite', st => st.delete(k)),
  byBook: id => idb('marks', 'readonly', st => st.index('bookId').getAll(id)),
};
navigator.storage?.persist?.();

/* ---------------- settings & theme ---------------- */
// Default Lite mode on for devices stuck on iPadOS/iOS 15 or earlier. Container queries arrived in Safari 16;
// the user agent can't be used because Home Screen apps leave the Safari version out of it.
const olderDevice = !window.CSS?.supports?.('container-type', 'inline-size');
const settings = Object.assign({ theme: 'auto', invertPdf: true, fontScale: 100, pdfZoom: 1, lite: olderDevice },
  JSON.parse(localStorage.getItem('margin.settings') || '{}'));
const saveSettings = () => localStorage.setItem('margin.settings', JSON.stringify(settings));
const darkMQ = matchMedia('(prefers-color-scheme: dark)');
const resolvedTheme = () => settings.theme === 'auto' ? (darkMQ.matches ? 'dark' : 'light') : settings.theme;
function applyTheme() {
  const t = resolvedTheme(), root = document.documentElement;
  root.dataset.theme = t;
  root.classList.toggle('invert-pdf', settings.invertPdf);
  root.classList.toggle('lite', settings.lite);
  $('meta[name=theme-color]').content = { light: '#f4f0e6', sepia: '#efe3c8', dark: '#0f0f10' }[t];
  if (R.rendition) R.rendition.themes.select(t);
  if (R.rendition) refreshEpubHighlights();
}
darkMQ.addEventListener?.('change', applyTheme);

/* ---------------- ui helpers ---------------- */
let toastT;
function toast(msg, ms = 2000) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('on');
  clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('on'), ms);
}
function busy(on, text = 'Opening…') { $('#busy').hidden = !on; $('#busyText').textContent = text; }
let openSheetEl = null;
function openSheet(id) {
  closeSheet(true);
  openSheetEl = $('#' + id);
  openSheetEl.classList.add('open'); $('#backdrop').classList.add('on');
}
function closeSheet(instant) {
  if (!openSheetEl) return;
  if (openSheetEl.id === 'transferSheet') cancelTransfer();
  openSheetEl.classList.remove('open'); openSheetEl = null;
  if (!instant) $('#backdrop').classList.remove('on');
  document.activeElement?.blur?.();
}
$('#backdrop').addEventListener('click', () => { closeSheet(); $('#backdrop').classList.remove('on'); });
// swipe a sheet down to close
$$('.sheet').forEach(sh => {
  let y0 = null;
  sh.addEventListener('touchstart', e => { y0 = (e.target.closest('.sheet-scroll,textarea,#hlText') ? null : e.touches[0].clientY); }, { passive: true });
  sh.addEventListener('touchend', e => { if (y0 != null && e.changedTouches[0].clientY - y0 > 70) { closeSheet(); } y0 = null; });
});

/* ---------------- views & history ---------------- */
let view = 'library';
function showView(v) {
  for (const id of ['library', 'reader', 'notebook']) $('#' + id).hidden = id !== v;
  view = v;
}
function go(v, state = {}) { history.pushState({ view: v, ...state }, '', '#' + v); }
window.addEventListener('popstate', async e => {
  const v = e.state?.view || 'library';
  closeSheet(); $('#backdrop').classList.remove('on');
  if (view === 'reader' && v !== 'reader') await closeReader();
  if (v === 'notebook') { showView('notebook'); renderNotebook(); }
  else if (v === 'library') { showView('library'); renderLibrary(); }
  else if (v === 'reader' && view !== 'reader' && e.state?.bookId) openBook(e.state.bookId, null, true);
});
if (location.hash) history.replaceState({ view: 'library' }, '', location.pathname);
else history.replaceState({ view: 'library' }, '', location.href);

/* ================= LIBRARY ================= */
async function renderLibrary() {
  const [books, marks] = await Promise.all([db.all('books'), db.all('marks')]);
  books.sort((a, b) => (b.lastOpened || b.added) - (a.lastOpened || a.added));
  const grid = $('#books'); grid.replaceChildren();
  $('#emptyLib').hidden = books.length > 0;
  const hlCount = marks.filter(m => m.kind === 'hl').length;
  $('#libStats').textContent = books.length
    ? `${books.length} book${books.length > 1 ? 's' : ''} · ${hlCount} highlight${hlCount === 1 ? '' : 's'}` : '';
  books.forEach((b, i) => {
    const tint = COVER_TINTS[[...b.title].reduce((h, c) => h + c.charCodeAt(0), 0) % COVER_TINTS.length];
    const cover = el('div', { class: 'cover' },
      b.cover ? el('img', { src: b.cover, alt: '' })
        : el('div', { class: 'cover-fallback', style: `background:${tint}` }, el('span', {}, b.title), el('small', {}, b.author || b.type)),
      el('span', { class: 'badge' }, b.type.toUpperCase()),
      b.progress > 0 ? el('div', { class: 'card-bar' }, el('i', { style: `width:${Math.round(b.progress * 100)}%` })) : null);
    const pct = b.progress > 0 ? (b.progress >= .995 ? 'Finished' : Math.round(b.progress * 100) + '%') : 'New';
    const card = el('div', { class: 'card', role: 'button', tabindex: 0, onclick: () => openBook(b.id) },
      cover,
      el('div', { class: 'card-title' }, b.title),
      el('div', { class: 'card-meta' }, el('span', {}, pct),
        el('button', { class: 'card-more push', 'aria-label': `Send ${b.title} to another device`, onclick: e => { e.stopPropagation(); openTransfer([b]); } }, icon('i-share')),
        el('button', { class: 'card-more', 'aria-label': 'Remove book', onclick: e => { e.stopPropagation(); deleteBook(b); } }, icon('i-trash'))));
    grid.append(card);
  });
}

async function deleteBook(b) {
  const marks = await db.byBook(b.id);
  const n = marks.filter(m => m.kind === 'hl').length;
  if (!confirm(`Remove “${b.title}” from this device?${n ? `\n\nIts ${n} highlight${n > 1 ? 's' : ''} and bookmarks will be deleted too.` : ''}`)) return;
  await db.del('books', b.id); await db.del('files', b.id);
  for (const m of marks) await db.del('marks', m.id);
  renderLibrary(); toast('Removed');
}

$('#fileInput').addEventListener('change', async e => {
  const files = [...e.target.files]; e.target.value = '';
  if (!files.length) return;
  const sum = { books: 0, marks: 0, matched: 0, missing: [] };
  let failed = '';
  for (const [i, f] of files.entries()) {
    busy(true, files.length > 1 ? `Adding ${i + 1} of ${files.length}…` : 'Adding book…');
    try {
      if (/\.zip$/i.test(f.name)) await importTransfer(f, sum);
      else if (await importFile(f)) sum.books++;
    } catch (err) {
      console.error(err);
      failed = err?.name === 'QuotaExceededError' ? 'Not enough storage space on this device'
        : err?.notMargin ? 'That zip isn’t a complete Margin file' : `Couldn’t read ${f.name}`;
    }
  }
  busy(false); renderLibrary();
  const said = [];
  if (sum.books) said.push(sum.books > 1 ? `Added ${sum.books} books` : 'Book added');
  if (sum.marks) said.push(`${sum.marks} highlight${sum.marks > 1 ? 's or bookmarks' : ' or bookmark'} added or updated`);
  if (sum.missing.length) said.push(`Add “${sum.missing[0]}”${sum.missing.length > 1 ? ` and ${sum.missing.length - 1} more` : ''} here first, then try again`);
  if (failed) said.push(failed);
  if (!said.length && sum.matched) said.push('Already up to date');
  if (said.length) toast(said.join(' · '), said.length > 1 || failed || sum.missing.length ? 5000 : 2000);
});

async function importFile(file) {
  const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
  const isEpub = file.type === 'application/epub+zip' || /\.epub$/i.test(file.name);
  if (!isPdf && !isEpub) { toast('Only PDF and EPUB files are supported'); return false; }
  const buf = await file.arrayBuffer();
  const id = uid();
  let title = file.name.replace(/\.(pdf|epub)$/i, '').replace(/[_]+/g, ' ').trim(), author = '', cover = null, pages = 0;
  if (isPdf) {
    if (!window.pdfjsLib) throw new Error('PDF engine not loaded (are you offline on first launch?)');
    const pdf = await pdfjsLib.getDocument({ data: buf.slice(0) }).promise;
    pages = pdf.numPages;
    const md = await pdf.getMetadata().catch(() => null);
    author = md?.info?.Author || '';
    try { cover = await pdfCover(pdf); } catch {}
    pdf.destroy();
  } else {
    if (!window.ePub) throw new Error('EPUB engine not loaded');
    const bk = ePub(buf.slice(0));
    await bk.ready;
    const m = bk.packaging.metadata || {};
    if (m.title) title = m.title;
    author = m.creator || '';
    try { const u = await bk.coverUrl(); if (u) cover = await thumb(u); } catch {}
    bk.destroy();
  }
  await db.put('files', { id, data: buf });
  await db.put('books', { id, type: isPdf ? 'pdf' : 'epub', title, author, cover, pages, size: file.size, added: Date.now(), progress: 0 });
  return true;
}
/* ---------------- transfer between devices ---------------- */
// A transfer file is a zip: margin.json (book details, highlights, bookmarks, position) plus the original books.
// Books are matched by content hash, so the same file added separately on two devices still lines up.
async function sha256(buf) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', buf))].map(b => b.toString(16).padStart(2, '0')).join('');
}
async function bookHash(b, buf) {
  if (!b.hash) { b.hash = await sha256(buf || (await db.get('files', b.id)).data); await db.put('books', b); }
  return b.hash;
}
const fmtSize = n => n < 1e6 ? Math.max(1, Math.round(n / 1e3)) + ' KB' : (n / 1e6).toFixed(n < 1e7 ? 1 : 0) + ' MB';
const T = { books: [], gen: 0, file: null };
function cancelTransfer() { T.gen++; T.file = null; T.books = []; }

function openTransfer(books) {
  if (!books.length) { toast('Add a book first'); return; }
  openSheet('transferSheet');
  T.books = books;
  $('#trWhat').textContent = books.length === 1 ? books[0].title : `Whole library · ${books.length} books`;
  $('#trFilesLabel').textContent = books.length === 1 ? 'Include the book' : 'Include the books';
  $('#trSize').textContent = `${fmtSize(books.reduce((n, b) => n + (b.size || 0), 0))}. Turn off if the other device already has ${books.length === 1 ? 'it' : 'them'}.`;
  $('#trFiles').checked = true;
  prepareTransfer();
}
// Built before the button is tapped: iOS only opens the share sheet directly from a tap, not after a wait.
async function prepareTransfer() {
  const gen = ++T.gen, btn = $('#trSend'), books = T.books, withFiles = $('#trFiles').checked;
  T.file = null; btn.disabled = true; btn.textContent = 'Preparing…';
  try {
    const zip = Zip.writer(), out = [];
    for (const [i, listed] of books.entries()) {
      if (books.length > 1) btn.textContent = `Preparing ${i + 1} of ${books.length}…`;
      const b = await db.get('books', listed.id); if (!b) continue;
      const data = withFiles || !b.hash ? (await db.get('files', b.id)).data : null;
      const hash = await bookHash(b, data);
      if (gen !== T.gen) return;
      const { id, ...meta } = b, entry = { ...meta, hash, marks: await db.byBook(b.id) };
      if (withFiles) {
        entry.file = `books/${i + 1} ${b.title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').slice(0, 80).trim()}.${b.type}`;
        zip.add(entry.file, data);
      }
      out.push(entry);
    }
    zip.add('margin.json', new TextEncoder().encode(JSON.stringify({ app: 'margin', version: 1, books: out })));
    if (gen !== T.gen) return;
    const base = books.length === 1 ? books[0].title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').slice(0, 60).trim() : 'Library';
    T.file = new File([zip.finish()], `Margin - ${base}.zip`, { type: 'application/zip' });
    btn.disabled = false; btn.textContent = `Send file (${fmtSize(T.file.size)})`;
  } catch (err) {
    console.error(err);
    if (gen === T.gen) { btn.textContent = 'Couldn’t prepare the file'; toast(books.length > 1 ? 'Try sending one book at a time' : 'Couldn’t prepare this book', 4000); }
  }
}
$('#trFiles').addEventListener('change', prepareTransfer);
$('#libTransfer').addEventListener('click', async () => openTransfer(await db.all('books')));
$('#trSend').addEventListener('click', async () => {
  const file = T.file; if (!file) return;
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file] }); closeSheet(); return; }
    catch (e) { if (e.name === 'AbortError') return; console.warn(e); }
  }
  const url = URL.createObjectURL(file);
  const a = el('a', { href: url, download: file.name }); document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  closeSheet(); toast('Saved to Downloads');
});

// Transfer files come from outside the app, so keep only known fields with the expected types.
function cleanMark(m) {
  const num = v => Number.isFinite(v) ? v : undefined, str = (v, n = 1000) => typeof v === 'string' ? v.slice(0, n) : '';
  if (!m || typeof m.id !== 'string' || !['hl', 'bm'].includes(m.kind) || !m.loc) return null;
  const loc = typeof m.loc.cfi === 'string' ? { cfi: m.loc.cfi } : num(m.loc.page) ? { page: m.loc.page } : null;
  if (!loc) return null;
  const out = { id: m.id, kind: m.kind, loc, label: str(m.label), created: num(m.created) || Date.now(), updated: num(m.updated), order: num(m.order), pct: num(m.pct) };
  if (m.kind === 'bm') return { ...out, excerpt: str(m.excerpt) };
  if (loc.page) loc.rects = (Array.isArray(m.loc.rects) ? m.loc.rects : []).filter(r => r && ['x', 'y', 'w', 'h'].every(k => Number.isFinite(r[k]))).map(({ x, y, w, h }) => ({ x, y, w, h }));
  return { ...out, color: COLORS.includes(m.color) ? m.color : 'yellow', text: str(m.text, 1e6), note: str(m.note, 1e6) };
}
const markTime = m => m.updated || m.created || 0;

async function importTransfer(file, sum) {
  let zip, info;
  try {
    zip = await Zip.open(file);
    info = JSON.parse(new TextDecoder().decode(await zip.read('margin.json')));
    if (info.app !== 'margin' || !Array.isArray(info.books)) throw new Error('Not a Margin file');
  } catch (err) { err.notMargin = true; throw err; }
  for (const [i, inc] of info.books.entries()) {
    if (info.books.length > 1) busy(true, `Adding ${i + 1} of ${info.books.length}…`);
    if (!['pdf', 'epub'].includes(inc.type) || typeof inc.hash !== 'string') continue;
    const title = String(inc.title || 'Untitled').slice(0, 500);
    let book = null;
    for (const b of await db.all('books')) {
      if (b.type === inc.type && b.size === inc.size && await bookHash(b) === inc.hash) { book = b; break; }
    }
    const pos = typeof inc.pos?.cfi === 'string' ? { cfi: inc.pos.cfi } : Number.isFinite(inc.pos?.page) ? { page: inc.pos.page, off: +inc.pos.off || 0 } : undefined;
    const progress = Math.min(1, Math.max(0, +inc.progress || 0)), lastOpened = +inc.lastOpened || 0;
    if (book) {
      sum.matched++;
      if (pos && lastOpened > (book.lastOpened || 0)) { Object.assign(book, { pos, progress, lastOpened }); await db.put('books', book); }
    } else {
      if (!inc.file || !zip.has(inc.file)) { sum.missing.push(title); continue; }
      const data = await zip.read(inc.file);
      if (await sha256(data) !== inc.hash) throw new Error('Book does not match its fingerprint');
      book = {
        id: uid(), type: inc.type, title, author: String(inc.author || ''), hash: inc.hash, size: data.byteLength, pages: +inc.pages || 0,
        cover: /^data:image\/(jpeg|png);base64,/.test(inc.cover) ? inc.cover : null, added: Date.now(), pos, progress,
        lastOpened: lastOpened || undefined, locations: typeof inc.locations === 'string' ? inc.locations : undefined,
      };
      await db.put('files', { id: book.id, data }); await db.put('books', book); sum.books++;
    }
    // Merge: new marks are added, and when both devices have one the most recent edit wins.
    const all = await db.all('marks'), here = all.filter(m => m.bookId === book.id);
    for (const raw of Array.isArray(inc.marks) ? inc.marks : []) {
      const m = cleanMark(raw); if (!m) continue;
      const mine = here.find(x => x.id === m.id);
      if (mine ? markTime(mine) >= markTime(m) : m.kind === 'bm' && here.some(x => isBm(x) && JSON.stringify(x.loc) === JSON.stringify(m.loc))) continue;
      if (!mine && all.some(x => x.id === m.id)) m.id = uid();
      await db.put('marks', { ...m, bookId: book.id }); sum.marks++;
    }
  }
}

async function pdfCover(pdf) {
  const page = await pdf.getPage(1);
  const v1 = page.getViewport({ scale: 1 }); const vp = page.getViewport({ scale: 300 / v1.width });
  const c = document.createElement('canvas'); c.width = vp.width; c.height = vp.height;
  const ctx = c.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  await page.render({ canvasContext: ctx, viewport: vp }).promise;
  return c.toDataURL('image/jpeg', .78);
}
function thumb(src) {
  return new Promise(res => {
    const i = new Image();
    i.onload = () => { const w = 300, h = Math.round(i.height * w / i.width); const c = document.createElement('canvas'); c.width = w; c.height = h; c.getContext('2d').drawImage(i, 0, 0, w, h); res(c.toDataURL('image/jpeg', .8)); };
    i.onerror = () => res(null); i.src = src;
  });
}

$('#openNotebook').addEventListener('click', () => { go('notebook'); showView('notebook'); renderNotebook(); });
$('#libSettings').addEventListener('click', () => openSettings());

/* ================= READER (shared) ================= */
const R = { book: null, type: null, marks: [], sel: null, token: 0 };
const stage = $('#stage');
const isHl = m => m.kind === 'hl', isBm = m => m.kind === 'bm';

async function openBook(id, target, fromPop) {
  const meta = await db.get('books', id);
  if (!meta) { toast('Book not found'); return; }
  busy(true);
  try {
    const file = await db.get('files', id);
    R.book = meta; R.marks = await db.byBook(id); R.token++;
    meta.lastOpened = Date.now(); db.put('books', meta);
    $('#rTitle').textContent = meta.title;
    $('#reader').classList.remove('immersive');
    if (!fromPop) go('reader', { bookId: id });
    showView('reader');
    if (meta.type === 'pdf') await openPdf(file.data, target);
    else await openEpub(file.data, target);
  } catch (err) {
    console.error(err); toast('Could not open this book');
    history.back();
  } finally { busy(false); }
}

async function closeReader() {
  hideSelBar();
  await savePos();
  R.token++;
  if (R.io) { R.io.disconnect(); R.io = null; }
  if (R.pdf) { $$('.page canvas').forEach(c => { c.width = c.height = 0; }); R.pdf.destroy(); R.pdf = null; }
  $('#pdfPages').replaceChildren(); R.pageEls = [];
  if (R.rendition) { try { R.rendition.destroy(); } catch {} R.rendition = null; }
  if (R.epub) { try { R.epub.destroy(); } catch {} R.epub = null; }
  $('#epubView').replaceChildren();
  R.book = null; R.type = null; R.marks = []; R.loc = null; R.toc = null; R.curPage = 0;
}

async function savePos() { if (R.book) { await db.put('books', R.book); } }
const savePosSoon = debounce(savePos, 600);
document.addEventListener('visibilitychange', () => { if (document.hidden) savePos(); });

function toggleChrome(force) { $('#reader').classList.toggle('immersive', force); }

$('#rBack').addEventListener('click', () => history.back());
$('#rPrev').addEventListener('click', () => R.type === 'pdf' ? pdfStep(-1) : R.rendition?.prev());
$('#rNext').addEventListener('click', () => R.type === 'pdf' ? pdfStep(1) : R.rendition?.next());
$('#rSettings').addEventListener('click', () => openSettings());
$('#rContents').addEventListener('click', () => openContents());
$('#rBookmark').addEventListener('click', toggleBookmark);
const slider = $('#rSlider');
slider.addEventListener('input', () => {
  slider.style.setProperty('--p', (slider.value - slider.min) / (slider.max - slider.min || 1) * 100 + '%');
  if (R.type === 'pdf') $('#rLabelL').textContent = `Page ${slider.value} of ${R.pageCount}`;
  else $('#rLabelR').textContent = Math.round(slider.value / 10) + '%';
});
slider.addEventListener('change', () => {
  if (R.type === 'pdf') pdfScrollTo(+slider.value, 0);
  else if (R.locReady) R.rendition.display(R.epub.locations.cfiFromPercentage(slider.value / 1000));
});
function setSlider(v) { if (document.activeElement === slider) return; slider.value = v; slider.style.setProperty('--p', (v - slider.min) / (slider.max - slider.min || 1) * 100 + '%'); }

document.addEventListener('keydown', e => {
  if (view !== 'reader' || openSheetEl || /input|textarea/i.test(e.target.tagName)) return;
  if (e.key === 'ArrowRight' || e.key === 'ArrowDown' && R.type === 'epub') { e.preventDefault(); $('#rNext').click(); }
  if (e.key === 'ArrowLeft' || e.key === 'ArrowUp' && R.type === 'epub') { e.preventDefault(); $('#rPrev').click(); }
  if (e.key === 'b') toggleBookmark();
});

/* ---------- bookmarks ---------- */
function currentBookmark() {
  if (R.type === 'pdf') return R.marks.find(m => isBm(m) && m.loc.page === R.curPage);
  if (R.type === 'epub' && R.loc) {
    const s = R.loc.start.cfi, e = R.loc.end.cfi;
    return R.marks.find(m => isBm(m) && cfiCmp(s, m.loc.cfi) <= 0 && cfiCmp(m.loc.cfi, e) <= 0);
  }
}
function updateBmBtn() {
  const on = !!currentBookmark();
  const b = $('#rBookmark'); b.classList.toggle('on', on);
  b.querySelector('use').setAttribute('href', on ? '#i-bm-fill' : '#i-bm');
  $('#bmRibbon').classList.toggle('on', on);
}
async function toggleBookmark() {
  if (!R.book) return;
  const cur = currentBookmark();
  if (cur) {
    R.marks = R.marks.filter(m => m !== cur); await db.del('marks', cur.id); toast('Bookmark removed');
  } else {
    const m = { id: uid(), bookId: R.book.id, kind: 'bm', created: Date.now() };
    if (R.type === 'pdf') { m.loc = { page: R.curPage }; m.label = `Page ${R.curPage}`; m.order = R.curPage; m.excerpt = await pdfPageExcerpt(R.curPage); }
    else {
      m.loc = { cfi: R.loc.start.cfi };
      m.label = chapterOf(R.loc.start.href) || 'Bookmark';
      m.pct = R.locReady ? R.epub.locations.percentageFromCfi(m.loc.cfi) : null;
      m.excerpt = await epubExcerpt(R.loc.start.cfi);
    }
    R.marks.push(m); await db.put('marks', m); toast('Page bookmarked');
  }
  updateBmBtn();
}

/* ---------- selection → highlight ---------- */
function showSelBar(info) { R.sel = info; $('#selBar').hidden = false; }
function hideSelBar() { R.sel = null; $('#selBar').hidden = true; }
$$('#selBar button').forEach(b => b.addEventListener('pointerdown', e => {
  e.preventDefault(); e.stopPropagation();
  addHighlight(b.dataset.color, !!b.dataset.note);
}));

async function addHighlight(color, withNote) {
  const s = R.sel; if (!s || !R.book) return;
  const h = { id: uid(), bookId: R.book.id, kind: 'hl', color, text: s.text, note: '', created: Date.now() };
  if (R.type === 'pdf') {
    h.loc = { page: s.page, rects: s.rects }; h.label = `p. ${s.page}`;
    h.order = s.page + (s.rects[0]?.y || 0) * .999;
  } else {
    h.loc = { cfi: s.cfi };
    h.label = chapterOf(R.loc?.start?.href) || '';
    h.pct = R.locReady ? R.epub.locations.percentageFromCfi(s.cfi) : null;
  }
  R.marks.push(h); await db.put('marks', h);
  clearSelection(s); hideSelBar();
  paintMark(h);
  if (withNote) openHlEditor(h.id, { inReader: true, focus: true });
  else toast('Highlighted');
}
function clearSelection(s) {
  try { (s?.contents?.window || window).getSelection().removeAllRanges(); } catch {}
  window.getSelection().removeAllRanges();
}
function paintMark(h, removed) {
  if (!R.book || h.bookId !== R.book.id) return;
  if (R.type === 'pdf') drawHighlights(h.loc.page);
  else {
    try { R.rendition.annotations.remove(h.loc.cfi, 'highlight'); } catch {}
    if (!removed) addEpubHl(h);
  }
}

/* ---------- highlight editor ---------- */
let editing = null;
async function openHlEditor(id, opts = {}) {
  const h = R.marks.find(m => m.id === id) || await db.get('marks', id);
  if (!h) return;
  editing = { h, opts };
  const book = R.book?.id === h.bookId ? R.book : await db.get('books', h.bookId);
  $('#hlMeta').textContent = [book?.title, h.label, h.pct != null ? Math.round(h.pct * 100) + '%' : null, fmtDate(h.created)].filter(Boolean).join(' · ');
  $('#hlText').textContent = h.text;
  $('#hlText').style.setProperty('--c', `var(--hl-${h.color})`);
  $('#hlNote').value = h.note || '';
  $$('#hlColors .swatch').forEach(s => s.classList.toggle('on', s.dataset.color === h.color));
  $('#hlGo').hidden = !!opts.inReader && !opts.showGo;
  openSheet('hlSheet');
  if (opts.focus) setTimeout(() => $('#hlNote').focus(), 320);
}
async function saveMark(h) {
  h.updated = Date.now();
  await db.put('marks', h);
  const i = R.marks.findIndex(m => m.id === h.id); if (i >= 0) R.marks[i] = h;
}
$$('#hlColors .swatch').forEach(s => s.addEventListener('click', async () => {
  if (!editing) return; const { h } = editing;
  h.color = s.dataset.color; await saveMark(h); paintMark(h);
  $$('#hlColors .swatch').forEach(x => x.classList.toggle('on', x === s));
  $('#hlText').style.setProperty('--c', `var(--hl-${h.color})`);
  if (view === 'notebook') renderNotebook();
}));
$('#hlNote').addEventListener('input', debounce(async () => {
  if (!editing) return; const { h } = editing;
  h.note = $('#hlNote').value.trim(); await saveMark(h); paintMark(h);
  if (view === 'notebook') renderNotebook();
}, 350));
$('#hlDel').addEventListener('click', async () => {
  if (!editing) return; const { h } = editing;
  if (!confirm('Delete this highlight?')) return;
  await db.del('marks', h.id); R.marks = R.marks.filter(m => m.id !== h.id);
  paintMark(h, true); closeSheet(); editing = null; toast('Highlight deleted');
  if (view === 'notebook') renderNotebook();
});
$('#hlShare').addEventListener('click', async () => {
  if (!editing) return; const { h } = editing;
  const book = R.book?.id === h.bookId ? R.book : await db.get('books', h.bookId);
  const text = `“${h.text}”\n— ${book?.title || ''}${h.label ? ', ' + h.label : ''}${h.note ? `\n\nNote: ${h.note}` : ''}`;
  shareText(text, book?.title);
});
$('#hlGo').addEventListener('click', async () => {
  if (!editing) return; const { h } = editing;
  closeSheet(); goToMark(h);
});
async function goToMark(m) {
  if (R.book?.id === m.bookId) { navigateTo(m); return; }
  await openBook(m.bookId, m);
}
function navigateTo(m) {
  if (R.type === 'pdf') {
    const y = m.loc.rects?.[0]?.y ?? 0;
    pdfScrollTo(m.loc.page, Math.max(0, y - .08), true);
    if (isHl(m)) setTimeout(() => $$(`.hl[data-id="${m.id}"]`).forEach(x => { x.classList.remove('flash'); void x.offsetWidth; x.classList.add('flash'); }), 350);
  } else R.rendition.display(m.loc.cfi);
}
async function shareText(text, title) {
  if (navigator.share) { try { await navigator.share({ title: title || 'Highlights', text }); return; } catch (e) { if (e.name === 'AbortError') return; } }
  try { await navigator.clipboard.writeText(text); toast('Copied to clipboard'); } catch { toast('Sharing not available'); }
}

/* ---------- contents sheet ---------- */
let cTab = 'toc';
$$('#cTabs button').forEach(b => b.addEventListener('click', () => { cTab = b.dataset.tab; renderContents(); }));
function openContents() { renderContents(); openSheet('contentsSheet'); }
async function renderContents() {
  $$('#cTabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === cTab));
  const list = $('#cList'); list.replaceChildren();
  const close = () => closeSheet();
  if (cTab === 'toc') {
    const toc = R.type === 'pdf' ? await pdfToc() : (R.toc || []);
    if (!toc.length) { list.append(el('div', { class: 'c-empty' }, R.type === 'pdf' ? 'This PDF has no table of contents.\nUse the slider to jump to a page.' : 'No table of contents.')); return; }
    const curHref = R.loc?.start?.href?.split('#')[0];
    for (const t of toc) {
      const cur = R.type === 'pdf' ? false : curHref && hrefMatch(t.href, curHref);
      list.append(el('button', { class: 'c-item' + (cur ? ' cur' : ''), style: `padding-left:${t.depth * 16}px`,
        onclick: () => { close(); R.type === 'pdf' ? (t.page && pdfScrollTo(t.page, 0)) : R.rendition.display(t.href); } },
        el('span', { class: 'grow' }, t.label), t.page ? el('span', { class: 'pg' }, t.page) : null));
    }
    list.querySelector('.cur')?.scrollIntoView({ block: 'center' });
  } else {
    const kind = cTab;
    const items = sortMarks(R.marks.filter(m => m.kind === kind));
    if (!items.length) {
      list.append(el('div', { class: 'c-empty' }, kind === 'bm'
        ? 'No bookmarks yet.\nTap the ribbon icon at the top to bookmark a page.'
        : 'No highlights yet.\nPress and hold on text to select it, then pick a color.'));
      return;
    }
    for (const m of items) {
      const pos = m.pct != null ? Math.round(m.pct * 100) + '%' : (m.loc.page ? 'p. ' + m.loc.page : '');
      if (kind === 'bm') {
        list.append(el('div', { class: 'c-item' },
          el('button', { class: 'grow', style: 'text-align:left', onclick: () => { close(); navigateTo(m); } },
            m.label, el('span', { class: 'sub' }, [m.excerpt ? '“' + m.excerpt + '…”' : null, fmtDate(m.created)].filter(Boolean).join('  ·  '))),
          el('span', { class: 'pg' }, m.pct != null ? pos : ''),
          el('button', { class: 'x', 'aria-label': 'Delete bookmark', onclick: async () => { await db.del('marks', m.id); R.marks = R.marks.filter(x => x !== m); updateBmBtn(); renderContents(); } }, icon('i-trash'))));
      } else {
        list.append(el('div', { class: 'c-item', style: `--c:var(--hl-${m.color})` },
          el('span', { class: 'bar' }),
          el('button', { class: 'grow', style: 'text-align:left', onclick: () => { close(); navigateTo(m); } },
            el('span', { class: 'q' }, m.text),
            el('span', { class: 'sub' }, [m.label, pos !== m.label ? pos : null, m.note ? '✎ ' + m.note : null].filter(Boolean).join('  ·  '))),
          el('button', { class: 'x', 'aria-label': 'Edit', onclick: () => openHlEditor(m.id, { inReader: true, showGo: true }) }, icon('i-more'))));
      }
    }
  }
}
function sortMarks(arr) {
  return arr.slice().sort((a, b) => {
    if (a.loc.cfi && b.loc.cfi) return cfiCmp(a.loc.cfi, b.loc.cfi);
    return (a.order ?? a.loc.page ?? 0) - (b.order ?? b.loc.page ?? 0) || a.created - b.created;
  });
}

/* ---------- settings sheet ---------- */
const ZOOMS = [.75, 1, 1.25, 1.5, 2, 2.5, 3];
function openSettings() {
  const inReader = view === 'reader';
  $('#invertRow').hidden = inReader && R.type !== 'pdf';
  $('#fontRow').hidden = !(inReader && R.type === 'epub');
  $('#zoomRow').hidden = !(inReader && R.type === 'pdf');
  syncSettingsUI(); openSheet('settingsSheet');
}
function syncSettingsUI() {
  $$('#themeSeg button').forEach(b => b.classList.toggle('on', b.dataset.theme === settings.theme));
  $('#invertPdf').checked = settings.invertPdf;
  $('#liteMode').checked = settings.lite;
  $('#fontVal').textContent = settings.fontScale + '%';
  $('#zoomVal').textContent = Math.round(settings.pdfZoom * 100) + '%';
}
$$('#themeSeg button').forEach(b => b.addEventListener('click', () => { settings.theme = b.dataset.theme; saveSettings(); applyTheme(); syncSettingsUI(); }));
$('#invertPdf').addEventListener('change', e => { settings.invertPdf = e.target.checked; saveSettings(); applyTheme(); });
$('#liteMode').addEventListener('change', e => { settings.lite = e.target.checked; saveSettings(); applyTheme(); pdfRelayout(); });
$$('#fontRow button').forEach(b => b.addEventListener('click', () => {
  settings.fontScale = Math.min(200, Math.max(70, settings.fontScale + 10 * b.dataset.step)); saveSettings(); syncSettingsUI();
  R.rendition?.themes.fontSize(settings.fontScale + '%');
}));
$$('#zoomRow button').forEach(b => b.addEventListener('click', () => {
  const i = Math.min(ZOOMS.length - 1, Math.max(0, ZOOMS.indexOf(settings.pdfZoom) + +b.dataset.step));
  if (ZOOMS[i] === settings.pdfZoom) return;
  settings.pdfZoom = ZOOMS[i]; saveSettings(); syncSettingsUI(); pdfRelayout();
}));

/* ================= PDF ================= */
async function openPdf(buf, target) {
  R.type = 'pdf'; stage.className = 'pdf';
  if (!window.pdfjsLib) throw new Error('pdf.js missing');
  const pdf = await pdfjsLib.getDocument({ data: buf }).promise;
  R.pdf = pdf; R.pageCount = pdf.numPages; R.curPage = 0;
  const p1 = await pdf.getPage(1); R.baseVp = p1.getViewport({ scale: 1 });
  slider.min = 1; slider.max = R.pageCount; slider.step = 1;
  slider.disabled = R.pageCount < 2;
  R.tocCache = null;
  buildPdfPages();
  const pos = target ? { page: target.loc.page, off: Math.max(0, (target.loc.rects?.[0]?.y ?? 0) - .08) } : (R.book.pos || { page: 1, off: 0 });
  pdfScrollTo(pos.page, pos.off || 0, true);
  onPdfScroll();
  if (target && isHl(target)) setTimeout(() => navigateTo(target), 400);
}

function pdfWidth() {
  const sw = stage.clientWidth;
  return Math.floor(Math.min(sw - 16, 900) * settings.pdfZoom);
}
function buildPdfPages() {
  const wrap = $('#pdfPages'); wrap.replaceChildren(); R.pageEls = [];
  if (R.io) R.io.disconnect();
  const W = pdfWidth(), H = Math.round(W * R.baseVp.height / R.baseVp.width);
  R.pageW = W;
  for (let i = 1; i <= R.pageCount; i++) {
    const d = el('div', { class: 'page', 'data-page': i, style: `width:${W}px;height:${H}px` }, el('div', { class: 'hl-layer' }));
    d._gen = 0; wrap.append(d); R.pageEls.push(d);
  }
  for (let i = 1; i <= R.pageCount; i++) drawHighlights(i);
  R.io = new IntersectionObserver(entries => {
    for (const e of entries) e.isIntersecting ? renderPage(e.target) : unrenderPage(e.target);
  }, { root: stage, rootMargin: settings.lite ? '40% 0px' : '120% 0px' });
  R.pageEls.forEach(d => R.io.observe(d));
}
function pdfRelayout() {
  if (R.type !== 'pdf' || !R.pdf) return;
  const pos = pdfPos();
  R.token++;
  $$('.page canvas').forEach(c => { c.width = c.height = 0; });
  buildPdfPages();
  pdfScrollTo(pos.page, pos.off, true);
}
async function renderPage(d) {
  if (d._state) return;
  const gen = ++d._gen, token = R.token; d._state = 'loading';
  const n = +d.dataset.page;
  try {
    const page = await R.pdf.getPage(n);
    if (gen !== d._gen || token !== R.token) return;
    const v1 = page.getViewport({ scale: 1 });
    const W = R.pageW, scale = W / v1.width, vp = page.getViewport({ scale });
    const oldH = d.offsetHeight;
    if (Math.abs(oldH - vp.height) > 1) {
      d.style.height = vp.height + 'px';
      if (d.offsetTop + oldH < stage.scrollTop + 1) stage.scrollTop += vp.height - oldH;
    }
    let ratio = Math.min(window.devicePixelRatio || 1, settings.lite ? 1.5 : 2.5);
    const maxPx = settings.lite ? 3e6 : 10e6; if (vp.width * vp.height * ratio * ratio > maxPx) ratio = Math.sqrt(maxPx / (vp.width * vp.height));
    const c = document.createElement('canvas');
    c.width = Math.floor(vp.width * ratio); c.height = Math.floor(vp.height * ratio);
    c.style.width = vp.width + 'px'; c.style.height = vp.height + 'px';
    const task = page.render({ canvasContext: c.getContext('2d', { alpha: false }), viewport: vp, transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : null });
    d._task = task;
    await task.promise;
    if (gen !== d._gen) { c.width = c.height = 0; return; }
    d.prepend(c);
    const tl = el('div', { class: 'textLayer' }); tl.style.setProperty('--scale-factor', scale);
    d.append(tl);
    const tc = await page.getTextContent();
    if (gen !== d._gen) return;
    await pdfjsLib.renderTextLayer({ textContentSource: tc, container: tl, viewport: vp, textDivs: [] }).promise;
    tl.append(el('div', { class: 'endOfContent' }));
    if (gen === d._gen) d._state = 'done';
  } catch (err) {
    if (err?.name !== 'RenderingCancelledException') console.warn('page', n, err);
    if (gen === d._gen) d._state = null;
  }
}
function unrenderPage(d) {
  if (!d._state) return;
  d._gen++; d._state = null;
  try { d._task?.cancel(); } catch {}
  d.querySelectorAll('canvas').forEach(c => { c.width = c.height = 0; c.remove(); });
  d.querySelector('.textLayer')?.remove();
}
function drawHighlights(n) {
  const d = R.pageEls?.[n - 1]; if (!d) return;
  const layer = d.querySelector('.hl-layer'); layer.replaceChildren();
  for (const h of R.marks) {
    if (!isHl(h) || h.loc.page !== n) continue;
    h.loc.rects.forEach((r, i) => layer.append(el('div', {
      class: `hl ${h.color}${h.note && i === 0 ? ' has-note' : ''}`, 'data-id': h.id,
      style: `left:${r.x * 100}%;top:${r.y * 100}%;width:${r.w * 100}%;height:${r.h * 100}%`
    })));
  }
}
function pdfPos() {
  const line = stage.scrollTop + stage.clientHeight * .25;
  const els = R.pageEls; let lo = 0, hi = els.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (els[mid].offsetTop <= line) lo = mid; else hi = mid - 1; }
  const d = els[lo]; if (!d) return { page: 1, off: 0 };
  return { page: lo + 1, off: Math.max(0, Math.min(1, (line - d.offsetTop) / d.offsetHeight)) };
}
function pdfScrollTo(page, off = 0, instant) {
  const d = R.pageEls?.[Math.max(1, Math.min(R.pageCount, page)) - 1]; if (!d) return;
  const top = d.offsetTop + off * d.offsetHeight - stage.clientHeight * .25 + (off === 0 ? stage.clientHeight * .25 - (parseFloat(getComputedStyle($('#pdfPages')).paddingTop) || 0) : 0);
  stage.scrollTo({ top: Math.max(0, top), behavior: instant || settings.lite ? 'instant' : 'smooth' });
}
function pdfStep(dir) {
  const { page } = pdfPos();
  pdfScrollTo(Math.max(1, Math.min(R.pageCount, page + dir)), 0);
}
let scrollRAF = 0;
stage.addEventListener('scroll', () => { if (R.type === 'pdf' && !scrollRAF) scrollRAF = requestAnimationFrame(() => { scrollRAF = 0; onPdfScroll(); }); }, { passive: true });
function onPdfScroll() {
  if (!R.pageEls?.length || !R.book) return;
  const pos = pdfPos();
  R.book.pos = pos;
  const atEnd = stage.scrollTop + stage.clientHeight >= stage.scrollHeight - 4;
  R.book.progress = atEnd ? 1 : (pos.page - 1 + pos.off) / R.pageCount;
  if (pos.page !== R.curPage) { R.curPage = pos.page; updateBmBtn(); }
  $('#rLabelL').textContent = `Page ${pos.page} of ${R.pageCount}`;
  $('#rLabelR').textContent = Math.round(R.book.progress * 100) + '%';
  setSlider(pos.page);
  savePosSoon();
}
// tap: open highlight, or toggle the toolbars
stage.addEventListener('click', e => {
  if (R.type !== 'pdf') return;
  const sel = getSelection(); if (sel && !sel.isCollapsed) return;
  const d = e.target.closest('.page');
  if (d) {
    const r = d.getBoundingClientRect(), nx = (e.clientX - r.left) / r.width, ny = (e.clientY - r.top) / r.height, n = +d.dataset.page;
    const hit = R.marks.find(h => isHl(h) && h.loc.page === n && h.loc.rects.some(q => nx >= q.x - .005 && nx <= q.x + q.w + .005 && ny >= q.y - .004 && ny <= q.y + q.h + .004));
    if (hit) { openHlEditor(hit.id, { inReader: true }); return; }
  }
  toggleChrome();
});
document.addEventListener('selectionchange', debounce(() => {
  if (R.type !== 'pdf' || view !== 'reader') return;
  const info = pdfSelection();
  info ? showSelBar(info) : (R.sel && !R.sel.cfi && hideSelBar());
}, 150));
function pdfSelection() {
  const sel = getSelection(); if (!sel.rangeCount || sel.isCollapsed) return null;
  const range = sel.getRangeAt(0);
  const node = range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement;
  const pageEl = node?.closest?.('.page'); if (!pageEl) return null;
  const text = sel.toString().replace(/\s+/g, ' ').trim(); if (!text) return null;
  const pr = pageEl.getBoundingClientRect();
  let rects = [...range.getClientRects()]
    .filter(r => r.width > 1 && r.height > 1)
    .map(r => { const l = Math.max(r.left, pr.left), rt = Math.min(r.right, pr.right); return { x: (l - pr.left) / pr.width, y: (r.top - pr.top) / pr.height, w: (rt - l) / pr.width, h: r.height / pr.height }; })
    .filter(r => r.w > 0 && r.h < .09 && r.y > -.01 && r.y < 1);
  rects = mergeRects(rects);
  if (!rects.length) return null;
  return { page: +pageEl.dataset.page, rects, text };
}
function mergeRects(rs) {
  rs.sort((a, b) => (a.y + a.h / 2) - (b.y + b.h / 2) || a.x - b.x);
  const lines = [];
  for (const r of rs) {
    const cy = r.y + r.h / 2;
    const line = lines.find(L => Math.abs(L.cy - cy) < Math.min(L.h, r.h) * .5);
    if (line) line.items.push(r); else lines.push({ cy, h: r.h, items: [r] });
  }
  const out = [];
  for (const L of lines) {
    L.items.sort((a, b) => a.x - b.x);
    let cur = null;
    for (const r of L.items) {
      if (cur && r.x <= cur.x + cur.w + .02) {
        const x2 = Math.max(cur.x + cur.w, r.x + r.w), y1 = Math.min(cur.y, r.y), y2 = Math.max(cur.y + cur.h, r.y + r.h);
        cur.w = x2 - cur.x; cur.y = y1; cur.h = y2 - y1;
      } else { cur && out.push(cur); cur = { ...r }; }
    }
    cur && out.push(cur);
  }
  return out.map(r => ({ x: +r.x.toFixed(4), y: +r.y.toFixed(4), w: +r.w.toFixed(4), h: +r.h.toFixed(4) }));
}
async function pdfToc() {
  if (R.tocCache) return R.tocCache;
  const ol = await R.pdf.getOutline().catch(() => null);
  const out = [];
  async function walk(items, depth) {
    for (const it of items || []) {
      let page = null;
      try {
        let dest = it.dest; if (typeof dest === 'string') dest = await R.pdf.getDestination(dest);
        if (Array.isArray(dest)) page = typeof dest[0] === 'number' ? dest[0] + 1 : (await R.pdf.getPageIndex(dest[0])) + 1;
      } catch {}
      out.push({ label: it.title, page, depth });
      if (it.items?.length) await walk(it.items, depth + 1);
    }
  }
  await walk(ol, 0);
  return R.tocCache = out;
}
async function pdfPageExcerpt(n) {
  try {
    const tc = await (await R.pdf.getPage(n)).getTextContent();
    const s = tc.items.map(i => i.str).join(' ').replace(/\s+/g, ' ').trim();
    return s.slice(0, 80);
  } catch { return ''; }
}
let lastW = innerWidth;
window.addEventListener('resize', debounce(() => {
  if (innerWidth === lastW) return; lastW = innerWidth;
  if (R.type === 'pdf') pdfRelayout();
}, 250));

/* ================= EPUB ================= */
const cfiCmp = (a, b) => { try { return new ePub.CFI().compare(a, b); } catch { return 0; } };
const hrefMatch = (a, b) => { a = (a || '').split('#')[0]; b = (b || '').split('#')[0]; return !!a && !!b && (a === b || a.endsWith('/' + b) || b.endsWith('/' + a) || a.endsWith(b) || b.endsWith(a)); };
function chapterOf(href) {
  if (!href || !R.toc) return '';
  let best = null;
  for (const t of R.toc) if (hrefMatch(t.href, href)) { best = t; break; }
  return best?.label || '';
}
const EPUB_THEMES = {
  light: { bg: '#fffdf7', fg: '#1e1b16', link: '#b0532a' },
  sepia: { bg: '#f8eed7', fg: '#3a2c1a', link: '#9b4a1f' },
  dark: { bg: '#1b1b1d', fg: '#e4e0d8', link: '#ec9361' },
};
async function openEpub(buf, target) {
  R.type = 'epub'; stage.className = 'epub';
  R.locReady = false;
  slider.min = 0; slider.max = 1000; slider.step = 1; slider.disabled = true;
  $('#rLabelL').textContent = ''; $('#rLabelR').textContent = '';
  const book = ePub(buf); R.epub = book;
  const rendition = book.renderTo($('#epubView'), {
    width: '100%', height: '100%', flow: 'paginated', spread: 'none', allowScriptedContent: false,
  });
  R.rendition = rendition;
  for (const [name, c] of Object.entries(EPUB_THEMES)) {
    rendition.themes.register(name, {
      'html, body': { background: `${c.bg} !important`, color: `${c.fg} !important` },
      'body': { 'line-height': '1.6 !important', 'padding': '0 4px !important', '-webkit-text-size-adjust': 'none' },
      'p, li, div, span, h1, h2, h3, h4, h5, h6, blockquote, td, th, em, strong, i, b, small, sup, sub, cite, dd, dt, figcaption': { color: 'inherit !important', background: 'transparent !important' },
      'a, a *': { color: `${c.link} !important` },
      'img, svg': { 'max-width': '100% !important', 'height': 'auto' },
      '::selection': { background: 'rgba(176,83,42,.32)' },
    });
  }
  rendition.themes.select(resolvedTheme());
  rendition.themes.fontSize(settings.fontScale + '%');

  rendition.hooks.content.register(contents => {
    const doc = contents.document;
    doc.addEventListener('selectionchange', debounce(() => {
      const s = contents.window.getSelection();
      if ((!s || s.isCollapsed) && R.sel?.cfi) hideSelBar();
    }, 200));
  });
  rendition.on('selected', async (cfi, contents) => {
    let text = '';
    try { text = (await book.getRange(cfi))?.toString() || ''; } catch {}
    if (!text) text = contents.window.getSelection().toString();
    text = text.replace(/\s+/g, ' ').trim();
    if (text) showSelBar({ cfi, text, contents });
  });
  rendition.on('relocated', loc => {
    R.loc = loc;
    R.book.pos = { cfi: loc.start.cfi };
    if (R.locReady) R.book.progress = loc.atEnd ? 1 : book.locations.percentageFromCfi(loc.start.cfi);
    updateEpubFooter(); updateBmBtn(); savePosSoon();
  });

  // gestures: swipe to turn, tap edges to turn, tap middle to show/hide bars
  let ts = null;
  rendition.on('touchstart', e => { const t = e.changedTouches[0]; ts = { x: t.screenX, y: t.screenY, t: Date.now() }; });
  rendition.on('touchend', e => {
    if (!ts) return; const t = e.changedTouches[0]; const dx = t.screenX - ts.x, dy = t.screenY - ts.y, dt = Date.now() - ts.t; ts = null;
    const s = e.view?.getSelection?.(); if (s && !s.isCollapsed) return;
    if (Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy) * 1.4 && dt < 700) { R.swiped = Date.now(); dx < 0 ? rendition.next() : rendition.prev(); }
  });
  rendition.on('click', e => {
    if (Date.now() - (R.swiped || 0) < 450 || Date.now() - (R.hlClicked || 0) < 450) return;
    const s = e.view?.getSelection?.(); if (s && !s.isCollapsed) return;
    if (e.target?.closest?.('a[href]')) return;
    let x = e.clientX;
    try { x = e.view.frameElement.getBoundingClientRect().left + e.clientX; } catch {}
    const w = innerWidth;
    if (x < w * .28) rendition.prev(); else if (x > w * .72) rendition.next(); else toggleChrome();
  });
  rendition.on('keyup', e => { if (e.key === 'ArrowRight') rendition.next(); if (e.key === 'ArrowLeft') rendition.prev(); });

  await book.ready;
  const flat = [];
  (function walk(items, depth) { for (const it of items || []) { flat.push({ label: (it.label || '').trim(), href: it.href, depth }); walk(it.subitems, depth + 1); } })(book.navigation?.toc, 0);
  R.toc = flat;

  R.marks.filter(isHl).forEach(addEpubHl);
  const start = target?.loc?.cfi || R.book.pos?.cfi;
  try { await rendition.display(start || undefined); } catch { await rendition.display(); }

  const token = R.token;
  const ready = () => { if (token !== R.token) return; R.locReady = true; slider.disabled = false; if (R.loc) { R.book.progress = R.loc.atEnd ? 1 : book.locations.percentageFromCfi(R.loc.start.cfi); updateEpubFooter(); } backfillPct(); };
  if (R.book.locations) { try { book.locations.load(R.book.locations); ready(); } catch { R.book.locations = null; } }
  if (!R.book.locations) {
    $('#rLabelR').textContent = 'indexing…';
    book.locations.generate(1200).then(() => { if (token !== R.token) return; R.book.locations = book.locations.save(); savePos(); ready(); }).catch(console.warn);
  }
}
function backfillPct() {
  for (const m of R.marks) if (m.loc.cfi && m.pct == null) { try { m.pct = R.epub.locations.percentageFromCfi(m.loc.cfi); db.put('marks', m); } catch {} }
}
function updateEpubFooter() {
  const loc = R.loc; if (!loc) return;
  const ch = chapterOf(loc.start.href);
  const d = loc.start.displayed;
  const left = d && d.total > 1 ? `${d.total - d.page} pg${d.total - d.page === 1 ? '' : 's'} left in chapter` : '';
  $('#rLabelL').textContent = [ch, left].filter(Boolean).join(' · ');
  if (R.locReady) { const p = R.book.progress || 0; $('#rLabelR').textContent = Math.round(p * 100) + '%'; setSlider(Math.round(p * 1000)); }
}
function addEpubHl(h) {
  const dark = resolvedTheme() === 'dark';
  const fill = getComputedStyle(document.documentElement).getPropertyValue('--hl-' + h.color).trim() || '#ffd23f';
  try {
    R.rendition.annotations.highlight(h.loc.cfi, { id: h.id }, () => { R.hlClicked = Date.now(); openHlEditor(h.id, { inReader: true }); },
      'm-hl', { fill, 'fill-opacity': dark ? '0.32' : '0.42', 'mix-blend-mode': dark ? 'screen' : 'multiply' });
  } catch (e) { console.warn('highlight', e); }
}
function refreshEpubHighlights() {
  for (const h of R.marks.filter(isHl)) { try { R.rendition.annotations.remove(h.loc.cfi, 'highlight'); } catch {} addEpubHl(h); }
}
async function epubExcerpt(cfi) {
  try {
    const r = await R.epub.getRange(cfi);
    const node = r.startContainer; const text = (node.textContent || '').slice(r.startOffset).replace(/\s+/g, ' ').trim();
    return text.slice(0, 80);
  } catch { return ''; }
}

/* ================= NOTEBOOK (all highlights) ================= */
let nbColor = '';
$('#nbBack').addEventListener('click', () => history.back());
$('#nbSearch').addEventListener('input', debounce(() => renderNotebook(), 150));
$$('#nbChips .chip').forEach(c => c.addEventListener('click', () => {
  nbColor = c.dataset.color; $$('#nbChips .chip').forEach(x => x.classList.toggle('on', x === c)); renderNotebook();
}));
async function notebookData() {
  const [marks, books] = await Promise.all([db.all('marks'), db.all('books')]);
  const bmap = Object.fromEntries(books.map(b => [b.id, b]));
  const q = $('#nbSearch').value.trim().toLowerCase();
  const hls = marks.filter(m => isHl(m) && bmap[m.bookId]
    && (!nbColor || (nbColor === 'note' ? !!m.note : m.color === nbColor))
    && (!q || `${m.text} ${m.note || ''} ${bmap[m.bookId].title}`.toLowerCase().includes(q)));
  const groups = {};
  for (const h of hls) (groups[h.bookId] ||= []).push(h);
  const order = Object.keys(groups).sort((a, b) => Math.max(...groups[b].map(h => h.created)) - Math.max(...groups[a].map(h => h.created)));
  return { order: order.map(id => ({ book: bmap[id], items: sortMarks(groups[id]) })), total: hls.length, all: marks.filter(isHl).length };
}
async function renderNotebook() {
  const list = $('#nbList');
  const { order, total, all } = await notebookData();
  list.replaceChildren();
  if (!all) { list.append(el('div', { class: 'nb-empty' }, el('b', {}, 'No highlights yet'), 'While reading, press and hold on a word, drag to select a passage, then tap a color. Every highlight and note you make is remembered here, across all your books.')); return; }
  if (!total) { list.append(el('div', { class: 'nb-empty' }, el('b', {}, 'Nothing matches'), 'Try a different search or filter.')); return; }
  for (const { book, items } of order) {
    list.append(el('div', { class: 'nb-group' }, el('h2', {}, book.title), el('span', {}, `${items.length}`)));
    for (const h of items) {
      const pos = h.pct != null ? Math.round(h.pct * 100) + '%' : null;
      list.append(el('button', { class: 'hl-item', style: `--c:var(--hl-${h.color})`, onclick: () => openHlEditor(h.id) },
        el('q', {}, h.text),
        h.note ? el('div', { class: 'note' }, h.note) : null,
        el('div', { class: 'meta' }, [h.label, pos, fmtDate(h.created)].filter(Boolean).join(' · '))));
    }
  }
}
$('#nbExport').addEventListener('click', async () => {
  const { order, total } = await notebookData();
  if (!total) { toast('No highlights to export'); return; }
  let md = '';
  for (const { book, items } of order) {
    md += `# ${book.title}${book.author ? ' — ' + book.author : ''}\n\n`;
    for (const h of items) {
      md += `> ${h.text}\n`;
      const where = [h.label, h.pct != null ? Math.round(h.pct * 100) + '%' : null].filter(Boolean).join(', ');
      if (where) md += `> — ${where}\n`;
      if (h.note) md += `\n${h.note}\n`;
      md += '\n';
    }
  }
  shareText(md.trim(), 'Highlights');
});

/* ================= boot ================= */
applyTheme();
renderLibrary();
if (!window.pdfjsLib || !window.ePub) setTimeout(() => toast('Reader engines failed to load — connect once to finish setup'), 800);
if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(() => {});
