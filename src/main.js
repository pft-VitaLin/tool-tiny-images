import { encode as encodeMozjpeg } from '@jsquash/jpeg';
import { optimise as optimisePng } from '@jsquash/oxipng';
import { ImagequantImage, Imagequant } from 'imagequant';
import JSZip from 'jszip';
import { track } from './analytics.js';

const dropzone = document.getElementById('dropzone');
const fileInput = document.getElementById('fileInput');
const grid = document.getElementById('grid');
const resultsPanel = document.getElementById('resultsPanel');
const undoBar = document.getElementById('undoBar');
const qualitySlider = document.getElementById('qualitySlider');
const qualityLabel = document.getElementById('qualityLabel');
const compressBtn = document.getElementById('compressBtn');
const downloadAllBtn = document.getElementById('downloadAllBtn');
const clearBtn = document.getElementById('clearBtn');
const progressWrap = document.getElementById('progressWrap');
const progressBar = document.getElementById('progressBar');
const summary = document.getElementById('summary');
const statCount = document.getElementById('statCount');
const statOriginal = document.getElementById('statOriginal');
const statCompressed = document.getElementById('statCompressed');
const statSaved = document.getElementById('statSaved');

let items = []; // {id, file, originalUrl, originalSize, status, compressedBlob, compressedSize, cardEl}
let idSeq = 0;
// updateButtons() runs after every finished item, so it has to know a run is
// still going — otherwise it re-enables Compress mid-batch.
let isCompressing = false;

const FORMATS = {
  jpeg: { label: 'JPEG', ext: 'jpg', mime: 'image/jpeg' },
  png:  { label: 'PNG',  ext: 'png', mime: 'image/png' },
  webp: { label: 'WebP', ext: 'webp', mime: 'image/webp' },
  avif: { label: 'AVIF', ext: 'avif', mime: 'image/avif' },
  jxl:  { label: 'JXL',  ext: 'jxl',  mime: 'image/jxl' },
};
const convertToggle = document.getElementById('convertToggle');
const formatsEl = document.getElementById('formats');
const convertHint = document.getElementById('convertHint');
const selectedFormats = new Set();

// What the tool accepts in, and which format each one defaults to on the way
// out. Decoding is the browser's job, so the list is what browsers decode, not
// what there is an encoder for: BMP and GIF have no encoder here and come back
// out as PNG, which is lossless and far smaller than either. TIFF is absent
// because Chromium and Firefox do not decode it at all (only Safari does).
const SOURCE_TYPES = {
  'image/jpeg': 'jpeg',
  'image/png': 'png',
  'image/bmp': 'png',
  'image/gif': 'png',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/jxl': 'jxl',
};
const ACCEPTED_TYPES = Object.keys(SOURCE_TYPES);

// The OS decides what `File.type` says, and for a newer format it often says
// nothing at all — picking a .jxl on macOS hands back an empty string. Falling
// back to the extension is what keeps those files from being rejected as
// "unsupported" when the browser can decode them perfectly well.
const EXT_TYPES = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', bmp: 'image/bmp',
  gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', jxl: 'image/jxl',
};

function typeOf(file) {
  if (SOURCE_TYPES[file.type]) return file.type;
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  return EXT_TYPES[ext] ?? file.type;
}

function sourceFormat(file) {
  return SOURCE_TYPES[typeOf(file)] ?? 'png';
}

// With conversion off the output keeps the source's format, which is what the
// tool did before this existed.
function targetFormats(item) {
  if (!convertToggle.checked || selectedFormats.size === 0) {
    return [sourceFormat(item.file)];
  }
  return Object.keys(FORMATS).filter(f => selectedFormats.has(f));
}

// What a finished item was produced from: redo it when either the quality or
// the set of formats no longer matches.
function workKey(item) {
  return `${parseInt(qualitySlider.value, 10)}|${targetFormats(item).join(',')}`;
}

function syncFormatUi() {
  const on = convertToggle.checked;
  formatsEl.hidden = !on;
  convertHint.hidden = !on;
  formatsEl.querySelectorAll('.chip[data-format]').forEach(chip => {
    chip.setAttribute('aria-pressed', String(selectedFormats.has(chip.dataset.format)));
  });
  const all = Object.keys(FORMATS).every(f => selectedFormats.has(f));
  document.getElementById('selectAllFormats').textContent = all ? 'Clear all' : 'Select all';
  updateButtons();
}

convertToggle.addEventListener('change', syncFormatUi);
formatsEl.addEventListener('click', (e) => {
  const chip = e.target.closest('.chip[data-format]');
  if (chip) {
    const f = chip.dataset.format;
    selectedFormats.has(f) ? selectedFormats.delete(f) : selectedFormats.add(f);
    syncFormatUi();
    return;
  }
  if (e.target.closest('#selectAllFormats')) {
    const all = Object.keys(FORMATS).every(f => selectedFormats.has(f));
    selectedFormats.clear();
    if (!all) Object.keys(FORMATS).forEach(f => selectedFormats.add(f));
    syncFormatUi();
  }
});

function fmtBytes(n) {
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1024 / 1024).toFixed(2) + ' MB';
}

// MozJPEG quality is already 0-100, matches the slider directly.
function jpegQuality(q) {
  return Math.min(95, Math.max(5, q));
}
// libimagequant quality is 0-100 like JPEG; give it a target + a slightly
// lower floor so it can drop a little further when that saves real bytes.
function pngQualityRange(q) {
  const target = Math.min(100, Math.max(1, q));
  const min = Math.max(0, target - 20);
  return [min, target];
}
// Higher slider quality -> lighter (faster) oxipng pass, since a large palette
// already keeps most detail and we don't need to fight as hard for extra bytes.
function oxipngLevel(q) {
  return q >= 95 ? 2 : 4;
}

function updateSliderFill() {
  const min = Number(qualitySlider.min) || 0;
  const max = Number(qualitySlider.max) || 100;
  const pct = ((qualitySlider.value - min) / (max - min)) * 100;
  qualitySlider.style.setProperty('--range-progress', pct + '%');
}

qualitySlider.addEventListener('input', () => {
  qualityLabel.textContent = qualitySlider.value;
  updateSliderFill();
  updateButtons();
});
updateSliderFill();
syncFormatUi();

dropzone.addEventListener('click', () => fileInput.click());
// The dropzone is a div with role="button", so it has to handle activation
// keys itself — a native button would do this for free, but it cannot contain
// the file input. fileInput stays display:none; .click() works regardless.
dropzone.addEventListener('keydown', e => {
  if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
    e.preventDefault();
    fileInput.click();
  }
});
['dragenter', 'dragover'].forEach(ev => dropzone.addEventListener(ev, e => {
  e.preventDefault(); dropzone.classList.add('drag');
}));
['dragleave', 'drop'].forEach(ev => dropzone.addEventListener(ev, e => {
  e.preventDefault(); dropzone.classList.remove('drag');
}));
dropzone.addEventListener('drop', e => {
  handleFiles(e.dataTransfer.files);
});
fileInput.addEventListener('change', () => {
  handleFiles(fileInput.files);
  fileInput.value = '';
});

const skippedEl = document.getElementById('skipped');

// A canvas past the browser's limits does not throw: it is created, hands back
// a context, accepts draw calls and then reads back as empty pixels. Left
// unchecked that produces a blank image reported as "Done". These caps are the
// lowest ceilings among current desktop engines, so an image under them should
// decode anywhere; compressOne() still probes the canvas it actually got, which
// is what catches the tighter limits on phones.
const MAX_SIDE = 32767;
const MAX_PIXELS = 100e6; // also stated in index.html's subtitle — change both

// naturalWidth/Height without touching a canvas.
function probeSize(file) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    const done = (value) => { URL.revokeObjectURL(url); resolve(value); };
    img.onload = () => done({ w: img.naturalWidth, h: img.naturalHeight });
    img.onerror = () => done(null);
    img.src = url;
  });
}

function fmtPixels(w, h) {
  return `${w}\u00d7${h}, ${(w * h / 1e6).toFixed(0)} MP`;
}

function clearSkipped() {
  if (!skippedEl) return;
  skippedEl.classList.remove('show');
  skippedEl.textContent = '';
}

function reportSkipped({ wrongType, tooBig, unreadable, animated }) {
  if (!skippedEl) return;
  const lines = [];
  // A GIF decodes to a single still here, so an animation silently loses every
  // frame but the first. Say so rather than letting the user find out later.
  if (animated.length) {
    lines.push(`${animated.length} GIF${animated.length === 1 ? '' : 's'} added — only the first frame is kept; animation is not preserved.` +
      `<br><span class="files">${escapeHtml(animated.map(f => f.name).join(', '))}</span>`);
  }
  if (wrongType.length) {
    lines.push(`${wrongType.length} file${wrongType.length === 1 ? '' : 's'} skipped — only JPG, PNG, BMP, GIF, WebP, AVIF and JXL are supported.` +
      `<br><span class="files">${escapeHtml(wrongType.map(f => f.name).join(', '))}</span>`);
  }
  if (tooBig.length) {
    lines.push(`${tooBig.length} image${tooBig.length === 1 ? '' : 's'} skipped — too large to decode in the browser` +
      ` (limit ${MAX_SIDE} px per side, ${MAX_PIXELS / 1e6} MP total).` +
      `<br><span class="files">${escapeHtml(tooBig.map(t => `${t.file.name} (${fmtPixels(t.w, t.h)})`).join(', '))}</span>`);
  }
  if (unreadable.length) {
    lines.push(`${unreadable.length} file${unreadable.length === 1 ? '' : 's'} skipped — could not be read as an image.` +
      `<br><span class="files">${escapeHtml(unreadable.map(f => f.name).join(', '))}</span>`);
  }
  if (!lines.length) {
    clearSkipped();
    return;
  }
  skippedEl.innerHTML = lines.join('<br><br>');
  skippedEl.classList.add('show');
}

async function handleFiles(fileList) {
  const all = Array.from(fileList);
  const wrongType = all.filter(f => !ACCEPTED_TYPES.includes(typeOf(f)));
  const candidates = all.filter(f => ACCEPTED_TYPES.includes(typeOf(f)));

  const sizes = await Promise.all(candidates.map(probeSize));
  const tooBig = [];
  const unreadable = [];
  const accepted = [];
  candidates.forEach((file, i) => {
    const size = sizes[i];
    if (!size || !size.w || !size.h) { unreadable.push(file); return; }
    if (size.w > MAX_SIDE || size.h > MAX_SIDE || size.w * size.h > MAX_PIXELS) {
      tooBig.push({ file, ...size });
      return;
    }
    accepted.push(file);
  });

  // Silently dropping files left users counting thumbnails to work out what
  // happened, so say which ones were ignored and why.
  reportSkipped({ wrongType, tooBig, unreadable, animated: accepted.filter(f => typeOf(f) === 'image/gif') });
  if (!accepted.length) return;
  accepted.forEach(addItem);
  updateButtons();
  updateEmptyState();
}

// `restore` carries a snapshot taken before a removal, so undo brings the card
// back finished rather than making the user compress it again.
function addItem(file, restore) {
  const id = 'img_' + (idSeq++);
  const url = URL.createObjectURL(file);
  const item = {
    id, file, originalUrl: url, originalSize: file.size,
    status: 'pending',
    // format -> { blob, size }. Empty until compressed.
    outputs: new Map(),
    // The quality + format set these outputs came from; null until compressed.
    producedKey: null,
    ...(restore || {})
  };
  item.id = id;
  item.originalUrl = url;
  items.push(item);

  const card = document.createElement('div');
  card.className = 'card';
  card.id = id;
  card.innerHTML = `
    <img class="thumb checker" src="${url}" alt="">
    <div class="info">
      <div class="name">${escapeHtml(file.name)}</div>
      <div class="meta">
        <span>Original ${fmtBytes(file.size)}</span>
        <span class="result"></span>
      </div>
      <ul class="outputs"></ul>
    </div>
    <span class="status">Pending</span>
    <div class="row-actions">
      <button class="icon-btn rm" title="Remove">✕</button>
    </div>
  `;
  grid.appendChild(card);
  item.cardEl = card;

  card.querySelector('.rm').addEventListener('click', () => removeItem(id));

  if (item.status === 'done') renderResult(item);
  return item;
}

// Paints a finished item's figures onto its card. compressOne() and undo both
// need this, so it lives in one place.
function renderResult(item) {
  const card = item.cardEl;
  const list = card.querySelector('.outputs');
  list.innerHTML = '';

  // One output is the ordinary case, so it reads like a single result line;
  // several are listed with the format in front of each.
  const many = item.outputs.size > 1;
  card.querySelector('.result').innerHTML = many
    ? `<span class="save">${item.outputs.size} formats</span>`
    : '';

  for (const [format, out] of item.outputs) {
    const savedPct = (1 - out.size / item.originalSize) * 100;
    const li = document.createElement('li');
    li.innerHTML =
      `<span class="fmt">${FORMATS[format].label}</span>` +
      `<span>${fmtBytes(out.size)}</span>` +
      // Rounding a 99.5% saving up to "-100%" claims the file vanished, which a
      // 3 MB BMP down to 14 KB can now trigger. Round savings down instead.
      `<span class="save ${savedPct < 20 ? 'low' : ''}">(${savedPct >= 0 ? '-' : '+'}${savedPct >= 0 ? Math.floor(savedPct) : Math.abs(savedPct).toFixed(0)}%)</span>`;
    const dl = document.createElement('button');
    dl.type = 'button';
    dl.className = 'icon-btn dl';
    dl.title = `Download ${FORMATS[format].label}`;
    dl.textContent = '\u2b07';
    dl.addEventListener('click', () => downloadOutput(item, format));
    li.appendChild(dl);
    list.appendChild(li);
  }

  const statusEl = card.querySelector('.status');
  statusEl.textContent = 'Done';
  statusEl.className = 'status done';
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

let undoTimer = null;

function snapshotOf(item) {
  return {
    file: item.file,
    status: item.status,
    outputs: new Map(item.outputs),
    producedKey: item.producedKey
  };
}

function hideUndo() {
  clearTimeout(undoTimer);
  undoBar.classList.remove('show');
  undoBar.innerHTML = '';
}

// Undo rather than a confirmation dialog: removing is cheap and frequent, and
// a prompt in front of every removal costs more than the mistake it prevents.
function offerUndo(snapshots, label) {
  if (!undoBar || !snapshots.length) return;
  clearTimeout(undoTimer);
  undoBar.innerHTML = `<span>${escapeHtml(label)}</span>`;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'undo-btn';
  btn.textContent = 'Undo';
  btn.addEventListener('click', () => {
    hideUndo();
    snapshots.forEach(sn => addItem(sn.file, {
      status: sn.status,
      outputs: new Map(sn.outputs),
      producedKey: sn.producedKey
    }));
    updateButtons();
    updateEmptyState();
    updateSummary();
  });
  undoBar.appendChild(btn);
  undoBar.classList.add('show');
  undoTimer = setTimeout(hideUndo, 8000);
}

function removeItem(id) {
  const idx = items.findIndex(i => i.id === id);
  if (idx === -1) return;
  const snapshot = snapshotOf(items[idx]);
  const name = items[idx].file.name;
  URL.revokeObjectURL(items[idx].originalUrl);
  items[idx].cardEl.remove();
  items.splice(idx, 1);
  if (items.length === 0) clearSkipped();
  offerUndo([snapshot], `Removed ${name}`);
  updateButtons();
  updateEmptyState();
  updateSummary();
}

clearBtn.addEventListener('click', () => {
  const snapshots = items.map(snapshotOf);
  const count = items.length;
  items.forEach(i => URL.revokeObjectURL(i.originalUrl));
  items = [];
  grid.innerHTML = '';
  // The notice describes the drop that is being cleared away, so it goes too.
  clearSkipped();
  updateButtons();
  updateEmptyState();
  summary.style.display = 'none';
  offerUndo(snapshots, `Cleared ${count} image${count === 1 ? '' : 's'}`);
});

// The dropzone above is already the empty state; a second card saying the list
// is empty added nothing, so the whole results panel goes away instead.
function updateEmptyState() {
  resultsPanel.style.display = items.length === 0 ? 'none' : '';
}

// An item needs work if it was never compressed, or was compressed at a
// quality the slider no longer shows. This is what makes changing the quality
// and pressing the button actually re-run, instead of silently doing nothing.
function itemsNeedingWork() {
  return items.filter(i => i.status !== 'done' || i.producedKey !== workKey(i));
}

function updateButtons() {
  const hasItems = items.length > 0;
  const todo = itemsNeedingWork();
  const allDone = hasItems && todo.length === 0;

  // Never leave the button clickable with nothing to do — pressing it used to
  // produce no feedback whatsoever.
  compressBtn.disabled = isCompressing || !hasItems || allDone;
  if (isCompressing) {
    compressBtn.textContent = 'Compressing…';
  } else if (!hasItems) {
    compressBtn.textContent = 'Compress';
  } else if (allDone) {
    compressBtn.textContent = `Compressed (${items.length})`;
  } else {
    const redo = items.some(i => i.status === 'done');
    compressBtn.textContent = `${redo ? 'Re-compress' : 'Compress'} (${todo.length})`;
  }

  clearBtn.disabled = isCompressing || !hasItems;
  downloadAllBtn.disabled = isCompressing || !items.some(i => i.status === 'done');
}

function updateSummary() {
  const done = items.filter(i => i.status === 'done');
  if (done.length === 0) { summary.style.display = 'none'; return; }
  summary.style.display = 'flex';

  const origTotal = done.reduce((s, i) => s + i.originalSize, 0);
  // Every byte produced, not the best one per image: asking for three formats
  // really does write three files, and the total should say so.
  const outTotal = done.reduce((s, i) => s + [...i.outputs.values()].reduce((a, o) => a + o.size, 0), 0);

  const formatsUsed = new Set(done.flatMap(i => [...i.outputs.keys()]));
  const many = formatsUsed.size > 1;

  // Asking for three formats writes three files, so the total is the honest
  // number for "how many bytes did this produce". But calling that figure
  // "Saved" reads as a failure when it is simply three copies, so with several
  // formats the tiles switch to what was written and what the best format per
  // image would save — the number someone actually acts on.
  const bestTotal = done.reduce((s, i) => s + Math.min(...[...i.outputs.values()].map(o => o.size)), 0);
  const shownTotal = many ? bestTotal : outTotal;
  const savedPct = origTotal > 0 ? ((1 - shownTotal / origTotal) * 100) : 0;

  document.getElementById('labelCompressed').textContent = many ? 'Written' : 'Compressed Size';
  document.getElementById('labelSaved').textContent = many ? 'Best per image' : 'Saved';
  statCount.textContent = done.length;
  statOriginal.textContent = fmtBytes(origTotal);
  statCompressed.textContent = fmtBytes(outTotal);
  statSaved.textContent = savedPct.toFixed(1) + '%';
  statSaved.classList.toggle('good', savedPct >= 0);

  renderBreakdown(done);
}

// With one format the tiles say everything; with several, the totals above are
// a sum across formats, so each one's own total is spelled out underneath.
function renderBreakdown(done) {
  const el = document.getElementById('breakdown');
  const perFormat = new Map();
  for (const item of done) {
    for (const [format, out] of item.outputs) {
      perFormat.set(format, (perFormat.get(format) || 0) + out.size);
    }
  }
  if (perFormat.size <= 1) { el.hidden = true; el.innerHTML = ''; return; }
  el.innerHTML = [...perFormat].map(([f, bytes]) =>
    `${FORMATS[f].label} <b>${fmtBytes(bytes)}</b>`).join(' \u00b7 ');
  el.hidden = false;
}

function loadImage(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = URL.createObjectURL(file);
  });
}

async function compressJpeg(imageData, quality) {
  const arrayBuffer = await encodeMozjpeg(imageData, { quality: jpegQuality(quality) });
  return new Blob([arrayBuffer], { type: 'image/jpeg' });
}

// These encoders are fetched on first use rather than bundled: WebP's WASM is
// 275 KB, JXL's 1.3 MB and AVIF's 3.3 MB, and the page already costs ~450 KB
// before anyone picks a format.
const encoders = new Map();
async function loadEncoder(format, load) {
  if (!encoders.has(format)) encoders.set(format, load().then(m => m.encode ?? m.default));
  return encoders.get(format);
}

async function compressWebp(imageData, quality) {
  const encode = await loadEncoder('webp', () => import('@jsquash/webp'));
  return new Blob([await encode(imageData, { quality: clampQuality(quality) })], { type: 'image/webp' });
}

async function compressAvif(imageData, quality) {
  const encode = await loadEncoder('avif', () => import('@jsquash/avif'));
  // speed is AVIF's encoder effort, 0 slowest to 10 fastest. Measured on a
  // 1600x1200 photo: speed 8 gave 224 KB in 0.4s, speed 6 gave 184 KB in 1.0s,
  // speed 4 gave 168 KB in 14.4s. 6 is the one worth the wait, and it is the
  // library's default; 8 was costing 18% of the size AVIF is picked for.
  return new Blob([await encode(imageData, { quality: clampQuality(quality), speed: 6 })], { type: 'image/avif' });
}

async function compressJxl(imageData, quality) {
  const encode = await loadEncoder('jxl', () => import('@jsquash/jxl'));
  return new Blob([await encode(imageData, { quality: clampQuality(quality) })], { type: 'image/jxl' });
}

function clampQuality(q) {
  return Math.min(100, Math.max(1, q));
}

async function compressPng(imageData, canvasWidth, canvasHeight, quality, pngBytes) {
  try {
    const uint8Array = new Uint8Array(imageData.data.buffer);
    const image = new ImagequantImage(uint8Array, canvasWidth, canvasHeight, 0);
    const instance = new Imagequant();
    const [minQ, maxQ] = pngQualityRange(quality);
    instance.set_quality(minQ, maxQ);
    const quantized = instance.process(image);
    // .slice() copies into a right-sized buffer, avoiding any leftover WASM
    // memory-view offset/length quirks before handing bytes to oxipng.
    const optimised = await optimisePng(quantized.slice().buffer, { level: oxipngLevel(quality) });
    return new Blob([optimised], { type: 'image/png' });
  } catch (err) {
    // libimagequant throws on some small/low-color icon PNGs (e.g.
    // "QUALITY_TOO_LOW" or palette-conversion errors) — fall back to a
    // lossless oxipng-only pass on the original bytes instead of failing.
    console.warn('PNG quantization failed, falling back to lossless-only compression:', err);
    // pngBytes comes from the canvas, so this path works whatever the source
    // format was — it is reached when converting a JPEG to PNG too.
    const optimised = await optimisePng(await pngBytes(), { level: oxipngLevel(quality) });
    return new Blob([optimised], { type: 'image/png' });
  }
}

async function compressOne(item, quality, formats, key) {
  const card = item.cardEl;
  const statusEl = card.querySelector('.status');
  statusEl.textContent = 'Processing';
  statusEl.className = 'status';
  // Clear the previous run's figures so a re-compress does not show a stale
  // result while the new one is still being produced.
  card.querySelector('.result').innerHTML = '';
  card.querySelector('.outputs').innerHTML = '';
  item.status = 'pending';
  item.outputs = new Map();

  try {
    const img = await loadImage(item.file);
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Could not get a 2D context for this image');

    // Write one opaque pixel at the far corner and read it back. On a canvas
    // the browser silently refused to back with memory this comes back empty,
    // which is the only reliable signal before we draw the real image: the
    // limits differ per engine and device, and nothing above throws.
    ctx.fillStyle = '#fff';
    ctx.fillRect(canvas.width - 1, canvas.height - 1, 1, 1);
    if (ctx.getImageData(canvas.width - 1, canvas.height - 1, 1, 1).data[3] === 0) {
      throw new Error(`Image too large for this device (${canvas.width}\u00d7${canvas.height})`);
    }
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    ctx.drawImage(img, 0, 0);
    const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);

    // Decoding is the expensive part, so it happens once and every requested
    // format is encoded from the same pixels.
    const pngBytes = () => new Promise((resolve, reject) => {
      canvas.toBlob(b => b ? resolve(b.arrayBuffer()) : reject(new Error('Could not read the image back')), 'image/png');
    });

    for (const [n, format] of formats.entries()) {
      // One image in five formats can run for tens of seconds, and the
      // progress bar only moves between images, so the card says which format
      // is being written rather than sitting on "Processing".
      statusEl.textContent = formats.length > 1
        ? `${FORMATS[format].label} ${n + 1}/${formats.length}`
        : 'Processing';
      let blob;
      if (format === 'jpeg') blob = await compressJpeg(imageData, quality);
      else if (format === 'webp') blob = await compressWebp(imageData, quality);
      else if (format === 'avif') blob = await compressAvif(imageData, quality);
      else if (format === 'jxl') blob = await compressJxl(imageData, quality);
      else blob = await compressPng(imageData, canvas.width, canvas.height, quality, pngBytes);

      // Keeping the original only makes sense when it IS already this format.
      // The default output format is not that test: a BMP defaults to PNG, and swapping it
      // in would hand back a .png file holding BMP bytes. Compare the real type.
      if (FORMATS[format].mime === typeOf(item.file) && blob.size >= item.originalSize) {
        blob = item.file;
      }

      item.outputs.set(format, { blob, size: blob.size });
    }

    item.producedKey = key;
    item.status = 'done';
    renderResult(item);
  } catch (err) {
    console.error(err);
    item.status = 'error';
    statusEl.textContent = 'Failed';
    statusEl.className = 'status err';
    // "Failed" on its own is a dead end; say why, since the reason is often
    // actionable (an image past this device's decoding limits, say).
    const reason = err?.message || String(err);
    card.querySelector('.result').innerHTML = `<span class="save low">${escapeHtml(reason)}</span>`;
    track('compress_fail', { error: reason });
  }
}

compressBtn.addEventListener('click', async () => {
  const quality = parseInt(qualitySlider.value, 10);
  const pending = itemsNeedingWork();
  if (pending.length === 0) return;

  isCompressing = true;
  updateButtons();
  qualitySlider.disabled = true;
  progressWrap.style.display = 'block';
  progressBar.style.width = '0%';

  const concurrency = 3;
  let completed = 0;
  let idx = 0;

  async function worker() {
    while (idx < pending.length) {
      const myIdx = idx++;
      const target = pending[myIdx];
      await compressOne(target, quality, targetFormats(target), workKey(target));
      completed++;
      progressBar.style.width = (completed / pending.length * 100) + '%';
      updateSummary();
      updateButtons();
    }
  }

  const startedAt = Date.now();
  const workers = Array.from({ length: Math.min(concurrency, pending.length) }, worker);
  await Promise.all(workers);

  const done = pending.filter(i => i.status === 'done');
  if (done.length > 0) {
    const formats = {};
    for (const i of done) {
      const fmt = (typeOf(i.file).split('/')[1] || 'other');
      formats[fmt] = (formats[fmt] || 0) + 1;
    }
    track('compress_complete', {
      count: done.length,
      originalBytes: done.reduce((s, i) => s + i.originalSize, 0),
      compressedBytes: done.reduce((s, i) => s + i.compressedSize, 0),
      durationMs: Date.now() - startedAt,
      formats,
      quality,
    });
  }

  isCompressing = false;
  qualitySlider.disabled = false;
  updateButtons();
  setTimeout(() => { progressWrap.style.display = 'none'; }, 500);
});

// Replaces the source file's extension so a converted file is not called .png
// when it holds WebP bytes.
function outputName(item, format) {
  const base = item.file.name.replace(/\.[^.]+$/, '');
  return `${base}.${FORMATS[format].ext}`;
}

function downloadOutput(item, format) {
  const out = item.outputs.get(format);
  if (!out) return;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(out.blob);
  a.download = outputName(item, format);
  document.body.appendChild(a);
  a.click();
  a.remove();
}

downloadAllBtn.addEventListener('click', async () => {
  const done = items.filter(i => i.status === 'done');
  if (done.length === 0) return;
  downloadAllBtn.disabled = true;
  downloadAllBtn.textContent = 'Zipping...';

  const zip = new JSZip();
  const formatsUsed = new Set(done.flatMap(i => [...i.outputs.keys()]));
  // Folders are for tidiness, not for avoiding collisions — the formats carry
  // different extensions, so they never overwrite one another. One image's few
  // files are easier to use loose, so they only appear once there are several
  // images AND several formats.
  const useFolders = formatsUsed.size > 1 && done.length > 1;

  // Two sources CAN collide: a.jpg and a.png both become a.webp. Folders do
  // not help there, since both land in the same one.
  const taken = new Set();
  const uniquePath = (path) => {
    if (!taken.has(path)) { taken.add(path); return path; }
    const dot = path.lastIndexOf('.');
    const [base, ext] = dot === -1 ? [path, ''] : [path.slice(0, dot), path.slice(dot)];
    let n = 2;
    while (taken.has(`${base} (${n})${ext}`)) n++;
    const unique = `${base} (${n})${ext}`;
    taken.add(unique);
    return unique;
  };

  done.forEach(item => {
    for (const [format, out] of item.outputs) {
      const name = outputName(item, format);
      const path = useFolders ? `${FORMATS[format].ext}/${name}` : name;
      zip.file(uniquePath(path), out.blob);
    }
  });
  const content = await zip.generateAsync({ type: 'blob' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(content);
  a.download = 'compressed_images.zip';
  document.body.appendChild(a);
  a.click();
  a.remove();

  downloadAllBtn.disabled = false;
  downloadAllBtn.textContent = 'Download All (ZIP)';
});

const backToTop = document.getElementById('backToTop');
function updateBackToTop() {
  backToTop.classList.toggle('visible', window.scrollY > 400);
}
window.addEventListener('scroll', updateBackToTop, { passive: true });
// --- Theme toggle ---------------------------------------------------------
// The head script has already applied a remembered choice; this only handles
// switching. With nothing remembered the page follows the system, so the first
// press flips away from whatever the system currently shows.
const themeToggle = document.getElementById('themeToggle');
const systemDark = window.matchMedia('(prefers-color-scheme: dark)');

function currentTheme() {
  return document.documentElement.dataset.theme || (systemDark.matches ? 'dark' : 'light');
}

themeToggle.addEventListener('click', () => {
  const next = currentTheme() === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  themeToggle.setAttribute('aria-label', next === 'dark' ? 'Switch to light theme' : 'Switch to dark theme');
  try { localStorage.setItem('theme', next); } catch {}
});

// Follow the system while the viewer has not chosen for themselves.
systemDark.addEventListener('change', () => {
  if (!document.documentElement.dataset.theme) {
    themeToggle.setAttribute('aria-label', systemDark.matches ? 'Switch to light theme' : 'Switch to dark theme');
  }
});

themeToggle.setAttribute('aria-label', currentTheme() === 'dark' ? 'Switch to light theme' : 'Switch to dark theme');

const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
backToTop.addEventListener('click', () => window.scrollTo({
  top: 0,
  behavior: reducedMotion.matches ? 'auto' : 'smooth'
}));
updateBackToTop();
