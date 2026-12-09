import { PAPERS, PHOTO_PRESETS, DEFAULT_SETTINGS, computeLayout, cellRect, pageCount } from './layout.js';
import { drawPage, cssTransform, defaultTransform, fittedTransform } from './render.js';
import { buildPdf } from './pdf.js';
import * as db from './storage.js';
import * as drive from './gdrive.js';

const PREVIEW_MAX = 1600; // 화면용 미리보기 이미지 최대 변 길이(px)
const MAX_CANVAS_PX = 16_000_000; // iOS 캔버스 한도 안쪽

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const clone = (o) => JSON.parse(JSON.stringify(o));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const round1 = (v) => Math.round(v * 100) / 100;
const fmt = (v) => String(round1(v));

const state = {
  settings: clone(DEFAULT_SETTINGS),
  photos: [], // { id, blob, name, w, h, pw, ph, previewBlob, previewUrl, previewImg, t }
  configured: false,
};

/* ───────────── 공통 UI ───────────── */

function show(view) {
  for (const v of $$('.view')) v.hidden = v.id !== `view-${view}`;
  state.view = view;
  window.scrollTo(0, 0);
  if (view === 'editor') renderEditor();
  if (view === 'home') renderHome();
}

let toastTimer;
function toast(msg, ms = 2800) {
  const el = $('#toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), ms);
}

let loadingCloseTimer;
function loading(text, { sub = '', closableAfter = 0 } = {}) {
  const el = $('#loading');
  clearTimeout(loadingCloseTimer);
  $('#loading-close').hidden = true;
  if (text === false) { el.hidden = true; return; }
  $('#loading-text').textContent = text;
  $('#loading-sub').hidden = !sub;
  $('#loading-sub').textContent = sub;
  if (closableAfter) loadingCloseTimer = setTimeout(() => ($('#loading-close').hidden = false), closableAfter);
  el.hidden = false;
}

function openModal(html, cls = '') {
  const root = $('#modal-root');
  const wrap = document.createElement('div');
  wrap.className = 'modal-backdrop';
  wrap.innerHTML = `<div class="modal ${cls}" role="dialog" aria-modal="true">${html}</div>`;
  root.appendChild(wrap);
  const close = () => { wrap.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (e) => { if (e.key === 'Escape') { wrap.dispatchEvent(new CustomEvent('esc')); } };
  document.addEventListener('keydown', onKey);
  wrap.addEventListener('esc', close);
  wrap.addEventListener('pointerdown', (e) => { if (e.target === wrap) wrap.dataset.downOnBackdrop = '1'; });
  wrap.addEventListener('click', (e) => {
    if (e.target === wrap && wrap.dataset.downOnBackdrop === '1' && !cls.includes('no-dismiss')) close();
    wrap.dataset.downOnBackdrop = '';
  });
  return { el: wrap.firstElementChild, close, wrap };
}

function confirmModal({ title, body = '', ok = '확인', danger = false, image }) {
  return new Promise((resolve) => {
    const m = openModal(`
      ${image ? `<img class="confirm-img" src="${image}" alt="">` : ''}
      <h3>${title}</h3>
      ${body ? `<p class="muted">${body}</p>` : ''}
      <div class="modal-actions">
        <button class="btn ghost" data-a="no">취소</button>
        <button class="btn ${danger ? 'danger' : 'primary'}" data-a="yes">${ok}</button>
      </div>`, 'small');
    m.wrap.addEventListener('esc', () => resolve(false));
    m.el.addEventListener('click', (e) => {
      const a = e.target.closest('[data-a]');
      if (!a) return;
      m.close();
      resolve(a.dataset.a === 'yes');
    });
    m.wrap.addEventListener('click', (e) => { if (e.target === m.wrap) resolve(false); });
  });
}

/* ───────────── 사진 불러오기 ───────────── */

function loadImage(src) {
  return new Promise((res, rej) => {
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => res(img);
    img.onerror = () => rej(new Error('이미지를 열 수 없음'));
    img.src = src;
  });
}

function canvasToBlob(canvas, type, q) {
  return new Promise((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error('toBlob 실패'))), type, q));
}

async function makePreview(blob) {
  const url = URL.createObjectURL(blob);
  try {
    const img = await loadImage(url);
    const w = img.naturalWidth, h = img.naturalHeight;
    if (!w || !h) throw new Error('빈 이미지');
    const k = Math.min(1, PREVIEW_MAX / Math.max(w, h));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * k));
    c.height = Math.max(1, Math.round(h * k));
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(img, 0, 0, c.width, c.height);
    const previewBlob = await canvasToBlob(c, 'image/jpeg', 0.85);
    return { w, h, pw: c.width, ph: c.height, previewBlob };
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function hydrate(rec) {
  const previewUrl = URL.createObjectURL(rec.previewBlob);
  const previewImg = await loadImage(previewUrl);
  return { ...rec, previewUrl, previewImg };
}

function isImageFile(f) {
  return (f.type && f.type.startsWith('image/')) || /\.(jpe?g|png|gif|webp|heic|heif|avif|bmp)$/i.test(f.name || '');
}

async function addFiles(fileList) {
  const files = [...fileList].filter(isImageFile);
  if (!files.length) { toast('이미지 파일을 골라주세요'); return 0; }
  let ok = 0, fail = 0;
  for (let i = 0; i < files.length; i++) {
    loading(`사진 불러오는 중 ${i + 1} / ${files.length}`);
    const f = files[i];
    try {
      const pv = await makePreview(f);
      const rec = { id: uid(), blob: f, name: f.name, ...pv, t: defaultTransform() };
      await db.putPhoto(rec);
      state.photos.push(await hydrate(rec));
      ok++;
    } catch (e) {
      console.warn(e);
      fail++;
    }
  }
  await persistOrder();
  loading(false);
  if (fail) toast(`${fail}장은 열 수 없었어요. (HEIC 등은 JPG로 바꿔서 올려주세요)`, 4000);
  return ok;
}

const persistOrder = () => db.kvSet('order', state.photos.map((p) => p.id));
const persistSettings = () => db.kvSet('settings', { settings: state.settings, configured: state.configured });

async function removePhoto(idx) {
  const [p] = state.photos.splice(idx, 1);
  if (!p) return;
  URL.revokeObjectURL(p.previewUrl);
  await db.deletePhoto(p.id);
  await persistOrder();
}

/* 파일 선택: 어디서 열었는지에 따라 이후 동작이 달라짐 */
let pickTarget = 'home';
let waitingPick = false;
let pickTimeout;
function pickFiles(target) {
  pickTarget = target;
  const input = $('#file-input');
  input.value = '';
  waitingPick = true;
  input.click();
}

// 아이폰에서 iCloud에만 있는 사진을 고르면, 선택 창이 닫힌 뒤 아이폰이 원본을 내려받는 동안
// 웹앱은 아무 파일도 받지 못한다(이 시간은 앱이 줄일 수 없음). 그 사이 멈춘 것처럼 보이지 않도록 안내를 띄운다.
function onPickerReturn() {
  if (!waitingPick) return;
  setTimeout(() => {
    if (!waitingPick) return; // 이미 파일이 도착함
    loading('사진을 가져오는 중…', {
      sub: 'iCloud에 있는 사진은 아이폰이 먼저 원본을 내려받아서 시간이 걸릴 수 있어요. 화면을 끄지 말고 잠시 기다려주세요.',
      closableAfter: 5000,
    });
    clearTimeout(pickTimeout);
    pickTimeout = setTimeout(endPickWait, 180_000);
  }, 400);
}
function endPickWait() {
  if (!waitingPick) return;
  waitingPick = false;
  clearTimeout(pickTimeout);
  loading(false);
}

async function afterAdded(count) {
  if (!count) { if (state.view === 'home') renderHome(); return; }
  if (!state.configured) openSettings('new');
  else { show('editor'); toast(`${count}장을 추가했어요`); }
}

async function importFromDrive() {
  if (!drive.isConfigured()) {
    const m = openModal(`
      <h3>구글 드라이브 연동 준비가 필요해요</h3>
      <p class="muted">구글 드라이브에서 사진을 가져오려면 Google Cloud에서 발급한 키를
      <code>config.js</code>에 넣어야 해요. 방법은 README의 “Google Drive 연동”을 참고하세요.</p>
      <p class="muted">지금은 <b>사진 선택하기</b>를 눌러 휴대폰 앨범이나 PC 폴더에서 바로 고를 수 있어요.
      (휴대폰에서는 사진 선택 창에서 ‘Google Drive’를 고를 수도 있어요.)</p>
      <div class="modal-actions"><button class="btn primary" data-a="ok">알겠어요</button></div>`, 'small');
    m.el.querySelector('[data-a]').onclick = m.close;
    return;
  }
  try {
    const files = await drive.pickFromDrive((i, n) => loading(`드라이브에서 받는 중 ${i + 1} / ${n}`));
    loading(false);
    if (!files.length) return;
    const n = await addFiles(files);
    await afterAdded(n);
  } catch (e) {
    loading(false);
    console.error(e);
    toast('구글 드라이브에 연결하지 못했어요: ' + e.message, 4000);
  }
}

/* ───────────── 시작 화면 ───────────── */

function renderHome() {
  const n = state.photos.length;
  $('#resume-card').hidden = n === 0;
  $('#upload-area').hidden = n > 0;
  if (n) $('#resume-info').textContent = `사진 ${n}장 · ${paperLabel(state.settings)}`;
}

function paperLabel(s) {
  const name = s.paper === 'custom' ? `${fmt(s.customW)}×${fmt(s.customH)}cm` : s.paper;
  return `${name} ${s.orientation === 'landscape' ? '가로' : '세로'}`;
}

/* ───────────── 설정 화면 ───────────── */

let draft = null;
let settingsMode = 'new';
let previewPage = 0;

function openSettings(mode) {
  settingsMode = mode;
  draft = clone(state.settings);
  previewPage = 0;
  $('#settings-apply').textContent = mode === 'new' ? '콜라주 만들기' : '적용하기';
  $('#settings-cancel').textContent = mode === 'new' ? '이전' : '취소';
  show('settings');
  fillForm();
  drawSettingsPreview();
}

function buildSettingsForm() {
  const sel = $('#s-paper');
  sel.innerHTML = Object.entries(PAPERS).map(([k, v]) => `<option value="${k}">${v.label}</option>`).join('')
    + '<option value="custom">직접 입력</option>';
  $('#photo-presets').innerHTML = PHOTO_PRESETS.map((p, i) => `<button type="button" class="chip" data-i="${i}">${p.label}</button>`).join('');

  const form = $('#settings-form');
  form.addEventListener('input', onFormInput);
  form.addEventListener('change', (e) => { onFormInput(e); fillForm(); }); // 포커스가 빠질 때 값 정리
  $$('.seg', form).forEach((seg) => seg.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-value]');
    if (!b) return;
    draft[seg.dataset.name] = b.dataset.value;
    fillForm(); drawSettingsPreview();
  }));
  $('#photo-presets').addEventListener('click', (e) => {
    const b = e.target.closest('.chip');
    if (!b) return;
    const p = PHOTO_PRESETS[+b.dataset.i];
    draft.photoW = p.w; draft.photoH = p.h;
    fillForm(); drawSettingsPreview();
  });
  $('#swap-photo').addEventListener('click', () => {
    [draft.photoW, draft.photoH] = [draft.photoH, draft.photoW];
    fillForm(); drawSettingsPreview();
  });
  $('#settings-reset').addEventListener('click', () => {
    draft = clone(DEFAULT_SETTINGS);
    fillForm(); drawSettingsPreview();
    toast('기본값으로 되돌렸어요');
  });
  $('#preview-pager').addEventListener('click', (e) => {
    const b = e.target.closest('[data-dir]');
    if (!b) return;
    previewPage += +b.dataset.dir;
    drawSettingsPreview();
  });
  $('#settings-apply').addEventListener('click', applySettings);
  $('#settings-cancel').addEventListener('click', cancelSettings);
  $('#settings-back').addEventListener('click', cancelSettings);
}

function readNum(id, min, max, fallback) {
  const v = parseFloat($(id).value);
  if (!Number.isFinite(v)) return fallback;
  return Math.min(max, Math.max(min, v));
}

function onFormInput(e) {
  const id = e.target.id;
  if (!id) return;
  const d = draft;
  switch (id) {
    case 's-paper': d.paper = e.target.value; break;
    case 's-cw': d.customW = readNum('#s-cw', 3, 100, d.customW); break;
    case 's-ch': d.customH = readNum('#s-ch', 3, 100, d.customH); break;
    case 's-pw': d.photoW = readNum('#s-pw', 0.5, 100, d.photoW); break;
    case 's-ph': d.photoH = readNum('#s-ph', 0.5, 100, d.photoH); break;
    case 's-gap': d.gap = readNum('#s-gap', 0, 20, d.gap); break;
    case 's-align': d.align = e.target.value; break;
    case 's-guides': d.guides = e.target.value; break;
    case 's-mlink':
      d.marginLinked = e.target.checked;
      if (d.marginLinked) { const v = d.margin.top; d.margin = { top: v, bottom: v, left: v, right: v }; fillForm(); }
      break;
    case 'm-top': case 'm-bottom': case 'm-left': case 'm-right': {
      const key = id.slice(2);
      const v = readNum('#' + id, 0, 20, d.margin[key]);
      if (d.marginLinked) {
        d.margin = { top: v, bottom: v, left: v, right: v };
        for (const k of ['top', 'bottom', 'left', 'right']) if (k !== key) $('#m-' + k).value = fmt(v);
      } else d.margin[key] = v;
      break;
    }
    default: return;
  }
  if (id === 's-paper') fillForm();
  if (id === 's-gap' && parseFloat(e.target.value) < 0) e.target.value = '0';
  drawSettingsPreview();
}

function fillForm() {
  const d = draft;
  const setVal = (id, v) => { const el = $(id); if (document.activeElement !== el) el.value = fmt(v); };
  $('#s-paper').value = d.paper;
  $('#custom-paper').hidden = d.paper !== 'custom';
  setVal('#s-cw', d.customW); setVal('#s-ch', d.customH);
  setVal('#s-pw', d.photoW); setVal('#s-ph', d.photoH);
  setVal('#s-gap', d.gap);
  for (const k of ['top', 'bottom', 'left', 'right']) setVal('#m-' + k, d.margin[k]);
  $('#s-mlink').checked = d.marginLinked;
  $('#s-align').value = d.align;
  $('#s-guides').value = d.guides;
  $$('.seg').forEach((seg) => $$('button', seg).forEach((b) => b.classList.toggle('on', draft[seg.dataset.name] === b.dataset.value)));
  $$('#photo-presets .chip').forEach((b) => {
    const p = PHOTO_PRESETS[+b.dataset.i];
    b.classList.toggle('on', p.w === d.photoW && p.h === d.photoH);
  });
}

function drawSettingsPreview() {
  const s = draft;
  const L = computeLayout(s);
  const n = state.photos.length;
  const pages = pageCount(L, n);
  previewPage = Math.max(0, Math.min(previewPage, pages - 1));

  const canvas = $('#settings-preview');
  const box = canvas.parentElement;
  const maxW = box.clientWidth || 300;
  const maxH = Math.max(160, box.clientHeight || 400);
  const u = Math.min(maxW / L.pageW, maxH / L.pageH);
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(L.pageW * u * dpr);
  canvas.height = Math.round(L.pageH * u * dpr);
  canvas.style.width = `${L.pageW * u}px`;
  canvas.style.height = `${L.pageH * u}px`;
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
  drawPage(ctx, {
    settings: s, layout: L, photos: state.photos, pageIndex: previewPage, u,
    getImage: (p) => ({ img: p.previewImg }),
    placeholders: n ? 0 : L.perPage, showMargins: true,
  });

  $('#preview-pager').hidden = pages <= 1;
  $('#preview-page-label').textContent = `${previewPage + 1} / ${pages} 페이지`;

  const warn = $('#layout-warn');
  const info = $('#layout-info');
  if (!L.perPage) {
    warn.hidden = false;
    warn.textContent = L.contentW <= 0 || L.contentH <= 0
      ? '여백이 용지보다 커요. 여백을 줄여주세요.'
      : `사진(${fmt(s.photoW)}×${fmt(s.photoH)}cm)이 인쇄 영역(${fmt(L.contentW)}×${fmt(L.contentH)}cm)보다 커요. 사진 크기나 여백을 줄여주세요.`;
    info.textContent = '';
    $('#settings-apply').disabled = true;
    return;
  }
  warn.hidden = true;
  $('#settings-apply').disabled = false;
  const leftW = L.contentW - L.gridW, leftH = L.contentH - L.gridH;
  info.innerHTML = `
    <b>한 페이지에 ${L.cols} × ${L.rows} = ${L.perPage}장</b>
    ${n ? ` · 사진 ${n}장 → <b>${pages}페이지</b>` : ''}<br>
    <span class="muted">인쇄 영역 ${fmt(L.contentW)} × ${fmt(L.contentH)}cm · 남는 공간 가로 ${fmt(leftW)}cm, 세로 ${fmt(leftH)}cm</span>`;
}

async function applySettings() {
  const L = computeLayout(draft);
  if (!L.perPage) return;
  state.settings = draft;
  state.configured = true;
  await persistSettings();
  show('editor');
}

function cancelSettings() {
  if (settingsMode === 'new') show('home');
  else show('editor');
}

/* ───────────── 편집 화면 ───────────── */

function renderEditor() {
  const s = state.settings;
  const L = computeLayout(s);
  const n = state.photos.length;
  const container = $('#pages');
  container.innerHTML = '';
  if (!L.perPage) { container.innerHTML = '<p class="warn">설정을 다시 확인해주세요.</p>'; return; }

  const pages = Math.max(1, Math.ceil((n + 1) / L.perPage)); // 마지막 + 칸 포함
  const avail = Math.min(container.clientWidth || window.innerWidth, 900) - 8;
  const u = avail / L.pageW;
  $('#editor-title').textContent = `사진 ${n}장 · ${pageCount(L, n)}페이지`;

  const pageEls = [];
  for (let p = 0; p < pages; p++) {
    const wrap = document.createElement('div');
    wrap.className = 'page-wrap';
    const label = p === pages - 1 && p * L.perPage >= n && n > 0 ? '새 페이지' : `${p + 1} / ${pageCount(L, n)}`;
    wrap.innerHTML = `<div class="page-label">${label}</div>`;
    const page = document.createElement('div');
    page.className = 'page';
    page.style.width = `${L.pageW * u}px`;
    page.style.height = `${L.pageH * u}px`;
    const area = document.createElement('div');
    area.className = 'content-area';
    Object.assign(area.style, {
      left: `${s.margin.left * u}px`, top: `${s.margin.top * u}px`,
      width: `${L.contentW * u}px`, height: `${L.contentH * u}px`,
    });
    page.appendChild(area);
    wrap.appendChild(page);
    container.appendChild(wrap);
    pageEls.push(page);
  }

  const place = (el, r) => Object.assign(el.style, {
    left: `${r.x * u}px`, top: `${r.y * u}px`, width: `${r.w * u}px`, height: `${r.h * u}px`,
  });

  state.photos.forEach((ph, i) => {
    const r = cellRect(L, s, i);
    const cell = document.createElement('div');
    cell.className = 'cell' + (s.guides !== 'none' ? ' guide' : '');
    cell.dataset.idx = i;
    place(cell, r);
    const img = document.createElement('img');
    img.src = ph.previewUrl;
    img.alt = ph.name || '';
    img.draggable = false;
    img.style.width = `${ph.pw}px`;
    img.style.height = `${ph.ph}px`;
    img.style.transform = cssTransform(ph, r.w, r.h, s.fit, u);
    cell.appendChild(img);
    attachPress(cell, {
      onTap: () => openAdjust(i),
      onLong: () => askDelete(i),
    });
    pageEls[r.page].appendChild(cell);
  });

  const r = cellRect(L, s, n);
  const add = document.createElement('button');
  add.className = 'cell add';
  add.setAttribute('aria-label', '사진 추가');
  add.innerHTML = '<span>＋</span><small>사진 추가</small>';
  place(add, r);
  add.addEventListener('click', openAddSource);
  pageEls[r.page].appendChild(add);
}

function attachPress(el, { onTap, onLong }) {
  let timer = 0, sx = 0, sy = 0, active = false;
  const cancel = () => { clearTimeout(timer); active = false; };
  el.addEventListener('pointerdown', (e) => {
    if (e.button > 0) return;
    active = true; sx = e.clientX; sy = e.clientY;
    el.classList.add('pressing');
    timer = setTimeout(() => {
      active = false;
      el.classList.remove('pressing');
      if (navigator.vibrate) navigator.vibrate(25);
      onLong();
    }, 550);
  });
  el.addEventListener('pointermove', (e) => {
    if (active && Math.hypot(e.clientX - sx, e.clientY - sy) > 10) { cancel(); el.classList.remove('pressing'); }
  });
  el.addEventListener('pointerup', () => {
    el.classList.remove('pressing');
    if (active) { cancel(); onTap(); }
  });
  el.addEventListener('pointercancel', () => { cancel(); el.classList.remove('pressing'); });
  el.addEventListener('pointerleave', () => { cancel(); el.classList.remove('pressing'); });
  el.addEventListener('contextmenu', (e) => { e.preventDefault(); cancel(); onLong(); });
}

function openAddSource() {
  const m = openModal(`
    <h3>사진 추가</h3>
    <div class="source-list">
      <button class="btn primary wide" data-a="device">이 기기에서 선택</button>
      <button class="btn outline wide" data-a="drive">구글 드라이브에서 가져오기</button>
    </div>
    <div class="modal-actions"><button class="btn ghost" data-a="close">닫기</button></div>`, 'small');
  m.el.addEventListener('click', (e) => {
    const a = e.target.closest('[data-a]')?.dataset.a;
    if (!a) return;
    m.close();
    if (a === 'device') pickFiles('editor');
    if (a === 'drive') importFromDrive();
  });
}

async function askDelete(idx) {
  const p = state.photos[idx];
  if (!p) return;
  const yes = await confirmModal({
    title: '이 사진을 삭제할까요?',
    body: '뒤에 있는 사진들이 한 칸씩 앞으로 당겨져요.',
    ok: '삭제', danger: true, image: p.previewUrl,
  });
  if (!yes) return;
  await removePhoto(idx);
  renderEditor();
  toast('삭제했어요');
}

/* ───── 사진 조정 (확대/축소, 이동, 회전) ───── */

function openAdjust(idx) {
  const s = state.settings;
  let photo = state.photos[idx];
  const original = { ...photo.t };
  const t = photo.t; // 직접 수정, 취소 시 되돌림
  const fw = s.photoW, fh = s.photoH;

  const m = openModal(`
    <div class="adj-head">
      <h3>사진 조정</h3>
      <span class="muted" id="adj-count"></span>
    </div>
    <div class="adj-stage" id="adj-stage">
      <div class="adj-frame" id="adj-frame"><img id="adj-img" alt="" draggable="false"></div>
      <div class="adj-hole" id="adj-hole"></div>
    </div>
    <p class="adj-hint muted">드래그로 이동 · 두 손가락(또는 마우스 휠)으로 확대·회전</p>
    <div class="adj-controls">
      <label class="check adj-fill" ${s.fit === 'cover' ? '' : 'hidden'}>
        <input type="checkbox" id="adj-fill"> 빈 공간 없이 꽉 채우기 <span class="muted">(끄면 자유롭게 이동)</span>
      </label>
      <label class="slider"><span>확대</span><input type="range" id="adj-zoom" min="-1.2" max="1.8" step="0.01"><output id="adj-zoom-out"></output></label>
      <label class="slider"><span>기울기</span><input type="range" id="adj-angle" min="-45" max="45" step="0.5"><output id="adj-angle-out"></output></label>
      <div class="adj-buttons">
        <button class="btn small outline" data-a="rotl" title="왼쪽으로 90° 회전">⟲ 90°</button>
        <button class="btn small outline" data-a="rotr" title="오른쪽으로 90° 회전">⟳ 90°</button>
        <button class="btn small outline" data-a="reset">초기화</button>
      </div>
      <div class="adj-buttons order">
        <span class="muted">순서</span>
        <button class="btn small ghost" data-a="prev" title="순서를 앞으로">◀ 앞으로</button>
        <button class="btn small ghost" data-a="next" title="순서를 뒤로">뒤로 ▶</button>
      </div>
    </div>
    <div class="modal-actions">
      <button class="btn ghost" data-a="cancel">취소</button>
      <button class="btn primary" data-a="done">완료</button>
    </div>`, 'adjust no-dismiss');

  const stage = $('#adj-stage', m.el), frame = $('#adj-frame', m.el), hole = $('#adj-hole', m.el);
  const img = $('#adj-img', m.el), zoomEl = $('#adj-zoom', m.el), angleEl = $('#adj-angle', m.el);
  const fillEl = $('#adj-fill', m.el);
  fillEl.checked = !t.free;
  fillEl.addEventListener('change', () => { t.free = !fillEl.checked; update(); });
  img.src = photo.previewUrl;
  img.style.width = `${photo.pw}px`;
  img.style.height = `${photo.ph}px`;

  let u = 1;
  const layoutStage = () => {
    const sw = stage.clientWidth, sh = stage.clientHeight;
    u = Math.min((sw * 0.78) / fw, (sh * 0.78) / fh);
    const w = fw * u, h = fh * u;
    for (const el of [frame, hole]) Object.assign(el.style, {
      width: `${w}px`, height: `${h}px`, left: `${(sw - w) / 2}px`, top: `${(sh - h) / 2}px`,
    });
    update();
  };
  const update = () => {
    t.zoom = Math.min(8, Math.max(0.2, t.zoom));
    t.angle = Math.min(45, Math.max(-45, t.angle));
    // 꽉 채우기: 가장자리 너머로 끌면 그 자리에 멈추도록 보정값을 바로 반영
    Object.assign(t, fittedTransform(photo, fw, fh, s.fit));
    zoomEl.min = s.fit === 'cover' && !t.free ? '0' : '-1.2';
    fillEl.checked = !t.free;
    img.style.transform = cssTransform(photo, fw, fh, s.fit, u);
    zoomEl.value = Math.log(t.zoom);
    angleEl.value = t.angle;
    $('#adj-zoom-out', m.el).textContent = `${Math.round(t.zoom * 100)}%`;
    $('#adj-angle-out', m.el).textContent = `${round1(t.angle)}°`;
    $('#adj-count', m.el).textContent = `${state.photos.indexOf(photo) + 1} / ${state.photos.length}번째`;
  };

  zoomEl.addEventListener('input', () => { t.zoom = Math.exp(+zoomEl.value); update(); });
  angleEl.addEventListener('input', () => { t.angle = +angleEl.value; update(); });

  // 제스처
  const pts = new Map();
  let last = null;
  const snapshot = () => {
    const a = [...pts.values()];
    if (a.length >= 2) {
      const [p, q] = a;
      return { n: 2, x: (p.x + q.x) / 2, y: (p.y + q.y) / 2, d: Math.hypot(q.x - p.x, q.y - p.y), a: Math.atan2(q.y - p.y, q.x - p.x) };
    }
    return a.length ? { n: 1, x: a[0].x, y: a[0].y } : null;
  };
  stage.addEventListener('pointerdown', (e) => {
    stage.setPointerCapture(e.pointerId);
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    last = snapshot();
  });
  stage.addEventListener('pointermove', (e) => {
    if (!pts.has(e.pointerId)) return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const cur = snapshot();
    if (!cur || !last || cur.n !== last.n) { last = cur; return; }
    t.dx += (cur.x - last.x) / (fw * u);
    t.dy += (cur.y - last.y) / (fh * u);
    if (cur.n === 2 && last.d > 0) {
      t.zoom *= cur.d / last.d;
      let da = (cur.a - last.a) * 180 / Math.PI;
      if (da > 180) da -= 360; if (da < -180) da += 360;
      t.angle += da;
    }
    last = cur;
    update();
  });
  const up = (e) => { pts.delete(e.pointerId); last = snapshot(); };
  stage.addEventListener('pointerup', up);
  stage.addEventListener('pointercancel', up);
  stage.addEventListener('wheel', (e) => {
    e.preventDefault();
    if (e.shiftKey) t.angle += e.deltaY > 0 ? 1 : -1;
    else t.zoom *= Math.exp(-e.deltaY * 0.0015);
    update();
  }, { passive: false });

  const finish = (save) => {
    window.removeEventListener('resize', layoutStage);
    m.close();
    if (!save) { for (const k of Object.keys(t)) delete t[k]; Object.assign(t, original); }
    db.updatePhotoTransform(photo.id, { ...t });
    renderEditor();
  };
  m.wrap.addEventListener('esc', () => finish(false));
  m.el.addEventListener('click', async (e) => {
    const a = e.target.closest('[data-a]')?.dataset.a;
    if (!a) return;
    const i = state.photos.indexOf(photo);
    switch (a) {
      case 'rotl': t.q = (t.q + 3) % 4; break;
      case 'rotr': t.q = (t.q + 1) % 4; break;
      case 'reset': Object.assign(t, defaultTransform()); break;
      case 'prev': case 'next': {
        const j = a === 'prev' ? i - 1 : i + 1;
        if (j < 0 || j >= state.photos.length) { toast(a === 'prev' ? '이미 맨 앞이에요' : '이미 맨 뒤예요'); break; }
        [state.photos[i], state.photos[j]] = [state.photos[j], state.photos[i]];
        await persistOrder();
        toast(`${j + 1}번째로 옮겼어요`, 1200);
        break;
      }
      case 'cancel': return finish(false);
      case 'done': return finish(true);
    }
    update();
  });

  window.addEventListener('resize', layoutStage);
  requestAnimationFrame(layoutStage);
}

/* ───────────── 결과 / 내보내기 ───────────── */

async function showResult() {
  if (!state.photos.length) { toast('사진을 먼저 추가해주세요'); return; }
  show('result');
  const s = state.settings, L = computeLayout(s);
  const pages = pageCount(L, state.photos.length);
  $('#result-title').textContent = `완성! ${pages}페이지`;
  const box = $('#result-pages');
  box.innerHTML = '';
  const cssW = Math.min(box.clientWidth || window.innerWidth, 760) - 8;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const u = (cssW * dpr) / L.pageW;
  for (let p = 0; p < pages; p++) {
    const fig = document.createElement('figure');
    const c = document.createElement('canvas');
    c.width = Math.round(L.pageW * u);
    c.height = Math.round(L.pageH * u);
    c.style.aspectRatio = `${L.pageW} / ${L.pageH}`;
    fig.appendChild(c);
    if (pages > 1) fig.insertAdjacentHTML('beforeend', `<figcaption>${p + 1} / ${pages}</figcaption>`);
    box.appendChild(fig);
    await drawPage(c.getContext('2d'), {
      settings: s, layout: L, photos: state.photos, pageIndex: p, u,
      getImage: (ph) => ({ img: ph.previewImg }),
    });
  }
}

/** 인쇄용 고해상도로 페이지들을 렌더링 */
async function renderForExport(type, quality) {
  const s = state.settings, L = computeLayout(s);
  const pages = pageCount(L, state.photos.length);
  const dpi = +$('#export-dpi').value || 300;
  let u = dpi / 2.54;
  const px = L.pageW * u * L.pageH * u;
  if (px > MAX_CANVAS_PX) u *= Math.sqrt(MAX_CANVAS_PX / px);
  const out = [];
  for (let p = 0; p < pages; p++) {
    loading(`인쇄용 이미지 만드는 중 ${p + 1} / ${pages}`);
    const c = document.createElement('canvas');
    c.width = Math.round(L.pageW * u);
    c.height = Math.round(L.pageH * u);
    await drawPage(c.getContext('2d'), {
      settings: s, layout: L, photos: state.photos, pageIndex: p, u,
      getImage: async (ph) => {
        const url = URL.createObjectURL(ph.blob);
        try {
          const img = await loadImage(url);
          return { img, release: () => URL.revokeObjectURL(url) };
        } catch {
          URL.revokeObjectURL(url);
          return { img: ph.previewImg };
        }
      },
    });
    out.push({ blob: await canvasToBlob(c, type, quality), w: c.width, h: c.height });
    c.width = c.height = 0;
  }
  return { pages: out, L };
}

function baseName() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `travel-note_${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
}

function download(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

async function makePdf() {
  const { pages, L } = await renderForExport('image/jpeg', 0.93);
  loading('PDF 만드는 중…');
  const parts = await Promise.all(pages.map(async (pg) => ({ bytes: new Uint8Array(await pg.blob.arrayBuffer()), w: pg.w, h: pg.h })));
  return new File([buildPdf(parts, L.pageW, L.pageH)], `${baseName()}.pdf`, { type: 'application/pdf' });
}

async function makeImages(kind) {
  const type = kind === 'png' ? 'image/png' : 'image/jpeg';
  const { pages } = await renderForExport(type, 0.93);
  const base = baseName();
  return pages.map((pg, i) => new File([pg.blob], `${base}${pages.length > 1 ? `_${i + 1}` : ''}.${kind}`, { type }));
}

// 휴대폰(특히 아이폰)에서는 <a download> 로 받으면 사파리 미리보기로 열리고,
// 거기서 공유하면 파일과 함께 blob: 주소까지 같이 보내진다.
// 그래서 휴대폰에서는 파일만 담아 공유 시트를 바로 연다. (파일에 저장·인쇄·카톡 모두 여기서 가능)
const isTouchDevice = () => matchMedia('(pointer: coarse)').matches;
const canShareFiles = (files) => !!(navigator.share && navigator.canShare && navigator.canShare({ files }));

async function shareFiles(files) {
  try {
    await navigator.share({ files }); // 제목·텍스트·URL은 넣지 않는다 → 파일만 전달
    return true;
  } catch (err) {
    if (err.name !== 'AbortError') toast('공유하지 못했어요: ' + err.message, 4000);
    return false;
  }
}

/** 공유 시트는 사용자의 탭 직후에만 열 수 있어서, 파일 준비가 끝나면 한 번 더 누르게 한다 */
function readyModal(files, { title, body, button, cls = 'primary' }) {
  const m = openModal(`
    <h3>${title}</h3>
    <p class="muted">${body}</p>
    <div class="modal-actions">
      <button class="btn ghost" data-a="close">닫기</button>
      <button class="btn ${cls}" data-a="go">${button}</button>
    </div>`, 'small');
  m.el.querySelector('[data-a="close"]').onclick = m.close;
  m.el.querySelector('[data-a="go"]').onclick = async () => { if (await shareFiles(files)) m.close(); };
  return m;
}

async function doExport(kind) {
  try {
    if (kind === 'share') return openShare();
    const files = kind === 'pdf' ? [await makePdf()] : await makeImages(kind);
    loading(false);
    if (isTouchDevice() && canShareFiles(files)) {
      readyModal(files, {
        title: `${kind.toUpperCase()} 준비 완료!`,
        body: kind === 'pdf'
          ? '아래 버튼을 누른 뒤 <b>“파일에 저장”</b>하거나, <b>프린트</b>를 눌러 바로 인쇄하세요. 인쇄할 때는 크기를 <b>100%</b>로 두세요.'
          : `${files.length}장 · 아래 버튼을 누른 뒤 <b>“이미지 저장”</b>을 고르면 사진 앱에 저장돼요.`,
        button: kind === 'pdf' ? '저장 / 인쇄하기' : '저장하기',
      });
      return;
    }
    if (kind === 'pdf') {
      download(files[0], files[0].name);
      toast('PDF를 저장했어요. 인쇄할 때 “실제 크기(100%)”로 출력하세요!', 4500);
    } else {
      for (let i = 0; i < files.length; i++) {
        download(files[i], files[i].name);
        if (i < files.length - 1) await new Promise((r) => setTimeout(r, 400));
      }
      toast(`${kind.toUpperCase()} ${files.length}장을 저장했어요`);
    }
  } catch (e) {
    loading(false);
    console.error(e);
    toast('내보내기에 실패했어요: ' + e.message, 4000);
  }
}

function openShare() {
  if (!navigator.share) {
    const m = openModal(`
      <h3>이 브라우저에서는 바로 공유할 수 없어요</h3>
      <p class="muted">휴대폰(크롬·사파리)에서 열면 카카오톡으로 바로 보낼 수 있어요.
      PC라면 JPG나 PDF로 저장한 뒤 카카오톡 PC 버전 채팅방에 끌어다 놓아주세요.</p>
      <div class="modal-actions"><button class="btn primary" data-a="ok">알겠어요</button></div>`, 'small');
    m.el.querySelector('[data-a]').onclick = m.close;
    return;
  }
  const m = openModal(`
    <h3>카카오톡으로 공유</h3>
    <p class="muted">어떤 형식으로 보낼까요? 준비가 끝나면 공유 창에서 <b>카카오톡</b>을 고르세요.</p>
    <div class="source-list">
      <button class="btn outline wide" data-a="jpg">사진(JPG)으로 보내기</button>
      <button class="btn outline wide" data-a="pdf">PDF 파일로 보내기</button>
    </div>
    <div class="modal-actions"><button class="btn ghost" data-a="close">닫기</button></div>`, 'small');
  m.el.addEventListener('click', async (e) => {
    const a = e.target.closest('[data-a]')?.dataset.a;
    if (!a) return;
    if (a === 'close') return m.close();
    if (a === 'go') return; // 아래에서 처리
    try {
      const files = a === 'pdf' ? [await makePdf()] : await makeImages('jpg');
      loading(false);
      m.close();
      if (!canShareFiles(files)) {
        toast('이 기기에서는 파일 공유가 안 돼요. 저장 후 카카오톡에서 보내주세요.', 4000);
        return;
      }
      readyModal(files, {
        title: '공유 준비 완료!',
        body: `${files.length}개 파일 · 아래 버튼을 누르고 <b>카카오톡</b>을 선택하세요.`,
        button: '공유하기', cls: 'kakao',
      });
    } catch (err) {
      loading(false);
      toast('준비 중 오류가 났어요: ' + err.message, 4000);
    }
  });
}

/* ───────────── 시작 ───────────── */

async function restore() {
  const saved = await db.kvGet('settings');
  if (saved) {
    state.settings = { ...clone(DEFAULT_SETTINGS), ...saved.settings, margin: { ...DEFAULT_SETTINGS.margin, ...(saved.settings?.margin || {}) } };
    state.configured = !!saved.configured;
  }
  const order = (await db.kvGet('order')) || [];
  const recs = await db.getAllPhotos();
  if (!recs.length) return;
  loading('이전 작업 불러오는 중…');
  const byId = new Map(recs.map((r) => [r.id, r]));
  const ordered = [...order.filter((id) => byId.has(id)).map((id) => byId.get(id)), ...recs.filter((r) => !order.includes(r.id))];
  for (const r of ordered) {
    try { state.photos.push(await hydrate(r)); } catch (e) { console.warn(e); }
  }
  loading(false);
}

function bind() {
  buildSettingsForm();

  window.addEventListener('focus', onPickerReturn);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') onPickerReturn(); });
  $('#file-input').addEventListener('cancel', endPickWait); // 선택 창에서 취소
  $('#loading-close').addEventListener('click', () => { waitingPick = false; clearTimeout(pickTimeout); loading(false); });
  $('#file-input').addEventListener('change', async (e) => {
    waitingPick = false;
    clearTimeout(pickTimeout);
    const n = await addFiles(e.target.files);
    if (pickTarget === 'editor' && state.view === 'editor') { renderEditor(); if (n) toast(`${n}장을 추가했어요`); }
    else await afterAdded(n);
  });
  $('#drop-zone').addEventListener('click', (e) => { e.preventDefault(); pickFiles('home'); });
  $('#drop-zone').addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pickFiles('home'); } });
  $('#drive-btn').addEventListener('click', importFromDrive);

  $('#resume-btn').addEventListener('click', () => (state.configured ? show('editor') : openSettings('new')));
  $('#reset-btn').addEventListener('click', async () => {
    const yes = await confirmModal({ title: '새로 만들까요?', body: '지금 작업 중인 사진과 조정 내용이 모두 지워져요. (설정은 유지돼요)', ok: '새로 만들기', danger: true });
    if (!yes) return;
    state.photos.forEach((p) => URL.revokeObjectURL(p.previewUrl));
    state.photos = [];
    await db.clearAll();
    await persistSettings();
    renderHome();
  });

  // 끌어다 놓기 (PC)
  document.addEventListener('dragover', (e) => { if (['home', 'editor'].includes(state.view)) { e.preventDefault(); document.body.classList.add('dragging'); } });
  document.addEventListener('dragleave', (e) => { if (!e.relatedTarget) document.body.classList.remove('dragging'); });
  document.addEventListener('drop', async (e) => {
    document.body.classList.remove('dragging');
    if (!['home', 'editor'].includes(state.view)) return;
    e.preventDefault();
    const n = await addFiles(e.dataTransfer.files);
    if (state.view === 'editor') { renderEditor(); if (n) toast(`${n}장을 추가했어요`); }
    else await afterAdded(n);
  });

  $('#editor-home').addEventListener('click', () => show('home'));
  $('#editor-settings').addEventListener('click', () => openSettings('edit'));
  $('#save-btn').addEventListener('click', showResult);
  $('#result-back').addEventListener('click', () => show('editor'));
  $$('[data-export]').forEach((b) => b.addEventListener('click', () => doExport(b.dataset.export)));

  let rt;
  window.addEventListener('resize', () => {
    clearTimeout(rt);
    rt = setTimeout(() => {
      if (state.view === 'editor') renderEditor();
      if (state.view === 'settings') drawSettingsPreview();
    }, 150);
  });
}

function setupPwa() {
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('sw.js').catch((e) => console.warn('SW 등록 실패', e));
  }
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  const hint = $('#install-hint');
  if (!standalone && /iphone|ipad|ipod/i.test(navigator.userAgent)) {
    hint.hidden = false;
    hint.textContent = '💡 사파리 공유 버튼 → “홈 화면에 추가”를 누르면 앱처럼 쓸 수 있어요.';
  }
  let deferred;
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferred = e;
    hint.hidden = false;
    hint.innerHTML = '<button class="text-btn" id="install-btn">📲 홈 화면에 앱으로 설치하기</button>';
    $('#install-btn').onclick = async () => { deferred.prompt(); await deferred.userChoice; hint.hidden = true; };
  });
}

(async function init() {
  bind();
  setupPwa();
  drive.preload()?.catch(() => {});
  await restore();
  show('home');
})();
