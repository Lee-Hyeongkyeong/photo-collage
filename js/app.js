import { PAPERS, PHOTO_PRESETS, DEFAULT_SETTINGS, computeLayout, cellRect, pageCount } from './layout.js';
import { drawPage, cssTransform, defaultTransform, fittedTransform } from './render.js';
import { buildPdf } from './pdf.js';
import * as db from './storage.js';
import * as drive from './gdrive.js';

// 메모리 절약: 사진마다 '조정 화면용 미리보기'와 '썸네일' 두 가지를 JPEG 파일 상태로만 들고 있고,
// 화면에 그릴 때만 꺼내서 쓴다. (아이폰 사파리는 메모리를 많이 쓰면 페이지를 강제로 새로고침함)
const PREVIEW_MAX = 1200; // 사진 조정 화면용 (한 번에 한 장만 사용)
const THUMB_MAX = 480;    // 편집 화면·미리보기·결과 화면용
const THUMB_CACHE = 60;   // 캔버스에 그릴 때 디코딩해 둘 썸네일 개수 상한
const MAX_CANVAS_PX = 16_000_000; // iOS 캔버스 한도 안쪽

const APP_VERSION = 'v7';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const clone = (o) => JSON.parse(JSON.stringify(o));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const round1 = (v) => Math.round(v * 100) / 100;
const fmt = (v) => String(round1(v));

const state = {
  settings: clone(DEFAULT_SETTINGS),
  photos: [], // { id, blob, name, w, h, pw, ph, previewBlob, previewUrl, tw, th, thumbBlob, thumbUrl, t }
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

/** 이미지를 max 크기 이하로 줄인 캔버스. 다 쓰면 releaseCanvas() 로 꼭 메모리를 돌려줘야 한다 */
function scaledCanvas(src, w, h, max) {
  const k = Math.min(1, max / Math.max(w, h));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w * k));
  c.height = Math.max(1, Math.round(h * k));
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, 0, 0, c.width, c.height);
  return c;
}
// 아이폰은 캔버스 메모리 총량 제한이 있어서, 크기를 0으로 만들어 즉시 반납한다
const releaseCanvas = (c) => { c.width = 0; c.height = 0; };
// 디코딩된 원본 이미지 메모리를 바로 놓아주기
const releaseImage = (img) => { if (img) { img.onload = img.onerror = null; img.src = ''; } };

/*
 * 원본 사진 열기.
 * <img>로 열면 브라우저가 디코딩한 원본(12MP 사진 한 장에 약 48MB)을 캐시에 계속 들고 있어서
 * 사진 180장이면 메모리가 수백 MB까지 올라가고 아이폰에서는 페이지가 강제로 새로고침된다.
 * createImageBitmap 으로 열고 close() 하면 바로 반납된다.
 * 단, 사진의 회전 정보(EXIF)를 적용하지 않는 브라우저도 있어서 처음에 한 번 확인하고,
 * 적용하지 않으면 예전 방식(<img>)으로 연다.
 */
const ORIENT6_JPEG = '/9j/4AAQSkZJRgABAQAAAQABAAD/4QAiRXhpZgAATU0AKgAAAAgAAQESAAMAAAABAAYAAAAAAAD/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/2wBDARESEhgVGC8aGi9jQjhCY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2P/wAARCAABAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDFoooryz7w/9k='; // 2×1 픽셀, '90° 회전' 정보가 든 JPEG
async function createBitmap(blob) {
  try { return await createImageBitmap(blob, { imageOrientation: 'from-image' }); }
  catch (e) { if (e && e.name === 'TypeError') return createImageBitmap(blob); throw e; }
}
let bitmapOkPromise = null;
function bitmapHonorsOrientation() {
  if (!bitmapOkPromise) bitmapOkPromise = (async () => {
    if (!window.createImageBitmap) return false;
    try {
      const bytes = Uint8Array.from(atob(ORIENT6_JPEG), (ch) => ch.charCodeAt(0));
      const bm = await createBitmap(new Blob([bytes], { type: 'image/jpeg' }));
      const ok = bm.width === 1 && bm.height === 2;
      bm.close();
      return ok;
    } catch { return false; }
  })();
  return bitmapOkPromise;
}

/** 원본을 연다 → { img, w, h, release }. 다 쓰면 release() 를 꼭 부른다 */
async function decodeSource(blob) {
  if (await bitmapHonorsOrientation()) {
    try {
      const bm = await createBitmap(blob);
      return { img: bm, w: bm.width, h: bm.height, release: () => bm.close() };
    } catch (e) { /* 이 형식은 비트맵으로 못 엶 → 아래 방식으로 */ }
  }
  const url = URL.createObjectURL(blob);
  try {
    const img = await loadImage(url);
    return { img, w: img.naturalWidth, h: img.naturalHeight, release: () => { releaseImage(img); URL.revokeObjectURL(url); } };
  } catch (e) {
    URL.revokeObjectURL(url);
    throw e;
  }
}

async function makePreview(blob) {
  let src, pc, tc;
  try {
    src = await decodeSource(blob);
    const { w, h } = src;
    if (!w || !h) throw new Error('빈 이미지');
    pc = scaledCanvas(src.img, w, h, PREVIEW_MAX);
    src.release(); src = null; // 원본(수십 MB)은 여기서 바로 놓아준다
    tc = scaledCanvas(pc, pc.width, pc.height, THUMB_MAX);
    const previewBlob = await canvasToBlob(pc, 'image/jpeg', 0.85);
    const thumbBlob = await canvasToBlob(tc, 'image/jpeg', 0.8);
    return { w, h, pw: pc.width, ph: pc.height, previewBlob, tw: tc.width, th: tc.height, thumbBlob };
  } finally {
    if (src) src.release();
    if (pc) releaseCanvas(pc);
    if (tc) releaseCanvas(tc);
  }
}

/** 저장된 기록 → 화면에서 쓸 객체 (이미지는 디코딩하지 않고 주소만 만든다) */
function hydrate(rec) {
  const thumbBlob = rec.thumbBlob || rec.previewBlob; // 예전 버전에서 저장한 사진은 썸네일이 없음
  return {
    ...rec,
    thumbBlob,
    tw: rec.tw || rec.pw,
    th: rec.th || rec.ph,
    previewUrl: URL.createObjectURL(rec.previewBlob),
    thumbUrl: URL.createObjectURL(thumbBlob),
  };
}

function revokePhotoUrls(p) {
  URL.revokeObjectURL(p.previewUrl);
  URL.revokeObjectURL(p.thumbUrl);
  thumbCache.delete(p.id);
}

// 캔버스(설정 미리보기·결과 화면)에 그릴 썸네일 디코딩 캐시. 오래 안 쓴 것부터 버린다.
const thumbCache = new Map();
function getThumb(p) {
  let e = thumbCache.get(p.id);
  if (e) { thumbCache.delete(p.id); thumbCache.set(p.id, e); return e; }
  e = loadImage(p.thumbUrl);
  e.catch(() => thumbCache.delete(p.id));
  thumbCache.set(p.id, e);
  while (thumbCache.size > THUMB_CACHE) thumbCache.delete(thumbCache.keys().next().value);
  return e;
}
const thumbSource = async (p) => ({ img: await getThumb(p) });

function isImageFile(f) {
  return (f.type && f.type.startsWith('image/')) || /\.(jpe?g|png|gif|webp|heic|heif|avif|bmp)$/i.test(f.name || '');
}

async function addFiles(fileList) {
  const files = [...fileList].filter(isImageFile);
  if (!files.length) { toast('이미지 파일을 골라주세요'); return 0; }
  let ok = 0, fail = 0;
  const sub = files.length >= 40 ? '사진이 많으면 시간이 조금 걸려요. 화면을 끄지 말고 기다려주세요.' : '';
  for (let i = 0; i < files.length; i++) {
    loading(`사진 불러오는 중 ${i + 1} / ${files.length}`, { sub });
    const f = files[i];
    try {
      const pv = await makePreview(f);
      const rec = { id: uid(), blob: f, name: f.name, ...pv, t: defaultTransform() };
      await db.putPhoto(rec);
      state.photos.push(hydrate(rec));
      ok++;
    } catch (e) {
      console.warn(e);
      diag(`  ${i + 1}번째 사진 실패: ${f.type || '형식 모름'} · ${e && e.message}`);
      fail++;
    }
    if (i % 5 === 4 || i === files.length - 1) diag(`  불러오는 중 ${i + 1} / ${files.length}`);
    // 중간에 앱이 꺼져도 그때까지 불러온 사진은 순서대로 남도록
    if (i % 10 === 9) await persistOrder();
  }
  await persistOrder();
  loading(false);
  diag(`불러오기 끝: 성공 ${ok}장, 실패 ${fail}장`);
  if (fail) toast(`${fail}장은 열 수 없었어요. (HEIC 등은 JPG로 바꿔서 올려주세요)`, 4000);
  return ok;
}

const persistOrder = () => db.kvSet('order', state.photos.map((p) => p.id));
const persistSettings = () => db.kvSet('settings', { settings: state.settings, configured: state.configured });

async function removePhoto(idx) {
  const [p] = state.photos.splice(idx, 1);
  if (!p) return;
  revokePhotoUrls(p);
  await db.deletePhoto(p.id);
  await persistOrder();
}

/* ───── 진단 기록 ─────
 * 아이폰에서만 생기는 문제를 확인하려고, 사진 선택 과정에서 일어난 일을 기기에 남긴다.
 * (앱이 강제로 다시 시작돼도 남도록 localStorage에 저장, 최근 150줄만 보관. 외부로 보내지 않음)
 */
const DIAG_KEY = 'collage-diag';
function diag(msg) {
  try {
    const d = new Date();
    const ts = `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')} ${d.toTimeString().slice(0, 8)}`;
    const a = JSON.parse(localStorage.getItem(DIAG_KEY) || '[]');
    a.push(`${ts} ${msg}`);
    localStorage.setItem(DIAG_KEY, JSON.stringify(a.slice(-150)));
  } catch {}
}
function describeFiles(list) {
  const files = [...list];
  const types = {};
  let bytes = 0;
  for (const f of files) { types[f.type || '형식 모름'] = (types[f.type || '형식 모름'] || 0) + 1; bytes += f.size || 0; }
  return `${files.length}장, ${(bytes / 1048576).toFixed(1)}MB, ${Object.entries(types).map(([k, v]) => `${k} ${v}장`).join(', ')}`;
}
function openDiag() {
  let lines = [];
  try { lines = JSON.parse(localStorage.getItem(DIAG_KEY) || '[]'); } catch {}
  const mem = navigator.deviceMemory ? `, 메모리 ${navigator.deviceMemory}GB` : '';
  const head = `버전 ${APP_VERSION} · 한도 ${MAX_PER_PICK}장${HEIC_MODE ? ' · HEIC 원본 모드' : ''}${mem}\n${navigator.userAgent}`;
  const text = `${head}\n\n${lines.join('\n') || '(기록 없음)'}`;
  const m = openModal(`
    <h3>진단 기록</h3>
    <p class="muted">사진이 안 올라갈 때 이 내용을 복사해서 보내주시면 원인을 찾는 데 도움이 돼요. 사진 내용은 기록되지 않아요.</p>
    <pre class="diag-log"></pre>
    <div class="modal-actions">
      <button class="btn ghost" data-a="clear">지우기</button>
      <button class="btn ghost" data-a="close">닫기</button>
      <button class="btn primary" data-a="copy">복사</button>
    </div>`, 'small');
  m.el.querySelector('.diag-log').textContent = text;
  m.el.addEventListener('click', async (e) => {
    const a = e.target.closest('[data-a]')?.dataset.a;
    if (a === 'close') m.close();
    if (a === 'clear') { try { localStorage.removeItem(DIAG_KEY); } catch {} m.el.querySelector('.diag-log').textContent = head + '\n\n(기록 없음)'; }
    if (a === 'copy') {
      try { await navigator.clipboard.writeText(text); toast('복사했어요'); }
      catch { const r = document.createRange(); r.selectNodeContents(m.el.querySelector('.diag-log')); getSelection().removeAllRanges(); getSelection().addRange(r); toast('길게 눌러 복사해주세요'); }
    }
  });
}

/* 파일 선택: 어디서 열었는지에 따라 이후 동작이 달라짐 */
let pickTarget = 'home';
let waitingPick = false;

/*
 * 한 번에 고를 수 있는 사진 수.
 * 아이폰은 사진을 너무 많이 고르면(약 180장 이상에서 확인) 사진을 앱에 넘겨주기 전에 실패하거나
 * 페이지를 새로고침해 버리고, 이 단계는 앱이 알 수도 막을 수도 없다. 그래서 넉넉하게 50장으로 제한한다.
 */
// 아이폰에서 23장은 됐고 48장은 실패 → 일단 20장. 정확한 한도는 진단 기록으로 확인 중.
// 테스트용으로 주소 뒤에 ?max=30 처럼 붙이면 그 기기에서만 한도가 바뀐다 (다시 ?max=0 이면 기본값).
const DEFAULT_MAX_PER_PICK = 20;
const MAX_PER_PICK = (() => {
  try {
    const q = new URLSearchParams(location.search).get('max');
    if (q !== null) {
      if (+q > 0) localStorage.setItem('collage-max-override', String(Math.floor(+q)));
      else localStorage.removeItem('collage-max-override');
    }
    return +localStorage.getItem('collage-max-override') || DEFAULT_MAX_PER_PICK;
  } catch { return DEFAULT_MAX_PER_PICK; }
})();
// 테스트용: ?heic=1 이면 사진 선택 창에 HEIC 형식도 받는다고 알린다.
// (아이폰이 JPG로 변환하지 않고 원본 그대로 넘겨주는지, 그래서 실패가 줄어드는지 확인용. ?heic=0 이면 끔)
const HEIC_MODE = (() => {
  try {
    const q = new URLSearchParams(location.search).get('heic');
    if (q === '1') localStorage.setItem('collage-heic', '1');
    if (q === '0') localStorage.removeItem('collage-heic');
    return localStorage.getItem('collage-heic') === '1';
  } catch { return false; }
})();
// 사진 선택 중 페이지가 새로고침됐는지 알아내기 위한 표시.
// 홈 화면 앱에서는 새로고침 때 sessionStorage가 지워질 수 있어서 localStorage에 둔다.
const PICK_FLAG = 'collage-pick-started';

function tooManyModal(count) {
  const m = openModal(`
    <h3>한 번에 ${MAX_PER_PICK}장까지 올릴 수 있어요</h3>
    <p class="muted">${count ? `<b>${count}장</b>을 고르셨어요. ` : ''}사진이 너무 많으면 휴대폰이 사진을 넘겨주다가 멈출 수 있어서,
    한 번에 <b>${MAX_PER_PICK}장 이하</b>로 나눠서 골라주세요.</p>
    <p class="muted">먼저 올린 뒤 편집 화면 마지막 칸의 <b>＋</b>를 눌러 계속 추가하면 돼요. 전체 장수에는 제한이 없어요.</p>
    <div class="modal-actions"><button class="btn primary" data-a="ok">알겠어요</button></div>`, 'small');
  m.el.querySelector('[data-a]').onclick = m.close;
}

/** 고른 파일 수가 한도를 넘으면 경고하고 false */
function checkPickCount(fileList) {
  const n = [...fileList].filter(isImageFile).length;
  if (n <= MAX_PER_PICK) return true;
  tooManyModal(n);
  return false;
}

function clearPickFlag() {
  try { localStorage.removeItem(PICK_FLAG); } catch {}
}

/** 사진을 고르던 중 페이지가 새로고침됐다면(사진을 너무 많이 고른 경우) 안내한다 */
function checkCrashedPick() {
  let started = 0;
  try { started = +localStorage.getItem(PICK_FLAG) || 0; } catch {}
  clearPickFlag();
  if (started && Date.now() - started < 10 * 60_000) {
    diag('⚠️ 사진 선택 중에 페이지가 다시 시작됨');
    const m = openModal(`
      <h3>사진을 불러오지 못했어요</h3>
      <p class="muted">한 번에 사진을 너무 많이 고르면 휴대폰이 사진을 넘겨주다가 앱이 다시 시작될 수 있어요.</p>
      <p class="muted">한 번에 <b>${MAX_PER_PICK}장 이하</b>로 나눠서 골라주세요. 편집 화면의 <b>＋</b>로 계속 추가할 수 있어요.</p>
      <div class="modal-actions"><button class="btn ghost" data-a="diag">진단 기록</button><button class="btn primary" data-a="ok">알겠어요</button></div>`, 'small');
    m.el.querySelector('[data-a="ok"]').onclick = m.close;
    m.el.querySelector('[data-a="diag"]').onclick = () => { m.close(); openDiag(); };
  }
}
let pickTimeout;
let pickOpenedAt = 0;
function pickFiles(target) {
  pickTarget = target;
  const input = $('#file-input');
  input.value = '';
  input.accept = HEIC_MODE ? 'image/*,image/heic,image/heif' : 'image/*';
  waitingPick = true;
  pickOpenedAt = Date.now();
  try { localStorage.setItem(PICK_FLAG, String(Date.now())); } catch {}
  diag(`사진 선택 창 열기 (${target}, 한도 ${MAX_PER_PICK}장${HEIC_MODE ? ', HEIC 원본 모드' : ''})`);
  input.click();
}

// 아이폰에서 iCloud에만 있는 사진을 고르면, 선택 창이 닫힌 뒤 아이폰이 원본을 내려받는 동안
// 웹앱은 아무 파일도 받지 못한다(이 시간은 앱이 줄일 수 없음). 그 사이 멈춘 것처럼 보이지 않도록 안내를 띄운다.
function onPickerReturn() {
  if (!waitingPick) return;
  diag('선택 창 닫힘 → 앱으로 돌아옴, 사진 기다리는 중');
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
  clearPickFlag();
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
    const files = await drive.pickFromDrive((i, n) => loading(`드라이브에서 받는 중 ${i + 1} / ${n}`), MAX_PER_PICK);
    loading(false);
    if (!files.length) return;
    const n = await addFiles(files);
    await afterAdded(n);
  } catch (e) {
    loading(false);
    if (e.message === 'too-many') return tooManyModal(e.count);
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

let previewToken = 0;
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
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  // 썸네일을 불러오는 동안 입력이 또 바뀔 수 있으니, 화면 밖 캔버스에 다 그린 뒤 가장 최근 것만 옮긴다
  const token = ++previewToken;
  const off = document.createElement('canvas');
  off.width = Math.round(L.pageW * u * dpr);
  off.height = Math.round(L.pageH * u * dpr);
  const octx = off.getContext('2d');
  octx.scale(dpr, dpr);
  drawPage(octx, {
    settings: s, layout: L, photos: state.photos, pageIndex: previewPage, u,
    getImage: thumbSource,
    placeholders: n ? 0 : L.perPage, showMargins: true,
  }).then(() => {
    if (token === previewToken) {
      canvas.width = off.width;
      canvas.height = off.height;
      canvas.style.width = `${L.pageW * u}px`;
      canvas.style.height = `${L.pageH * u}px`;
      canvas.getContext('2d').drawImage(off, 0, 0);
    }
  }).catch((e) => console.warn(e)).finally(() => releaseCanvas(off));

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
    img.loading = 'lazy';   // 화면에 보이는 사진만 불러온다
    img.decoding = 'async';
    img.src = ph.thumbUrl;
    img.alt = ph.name || '';
    img.draggable = false;
    img.style.width = `${ph.tw}px`;
    img.style.height = `${ph.th}px`;
    img.style.transform = cssTransform(ph, r.w, r.h, s.fit, u, ph.tw, ph.th);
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
      <p class="muted">한 번에 최대 <b>${MAX_PER_PICK}장</b>까지 고를 수 있어요.</p>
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
    img.style.transform = cssTransform(photo, fw, fh, s.fit, u, photo.pw, photo.ph);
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

// 결과 화면: 페이지마다 캔버스를 남겨두면 20페이지만 돼도 수백 MB라서,
// 캔버스 하나로 돌아가며 그린 뒤 JPEG 이미지로 바꿔서 보여준다.
let resultToken = 0;
let resultUrls = [];
async function showResult() {
  if (!state.photos.length) { toast('사진을 먼저 추가해주세요'); return; }
  show('result');
  const token = ++resultToken;
  resultUrls.forEach((url) => URL.revokeObjectURL(url));
  resultUrls = [];
  const s = state.settings, L = computeLayout(s);
  const pages = pageCount(L, state.photos.length);
  $('#result-title').textContent = `완성! ${pages}페이지`;
  const box = $('#result-pages');
  box.innerHTML = '';
  const cssW = Math.min(box.clientWidth || window.innerWidth, 760) - 8;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const u = (cssW * dpr) / L.pageW;
  const figs = [];
  for (let p = 0; p < pages; p++) {
    const fig = document.createElement('figure');
    fig.innerHTML = `<div class="result-page" style="aspect-ratio:${L.pageW} / ${L.pageH}"></div>`
      + (pages > 1 ? `<figcaption>${p + 1} / ${pages}</figcaption>` : '');
    box.appendChild(fig);
    figs.push(fig.firstElementChild);
  }
  const c = document.createElement('canvas');
  c.width = Math.round(L.pageW * u);
  c.height = Math.round(L.pageH * u);
  try {
    for (let p = 0; p < pages; p++) {
      if (token !== resultToken) return; // 그리는 도중 화면을 벗어남
      await drawPage(c.getContext('2d'), { settings: s, layout: L, photos: state.photos, pageIndex: p, u, getImage: thumbSource });
      const url = URL.createObjectURL(await canvasToBlob(c, 'image/jpeg', 0.88));
      resultUrls.push(url);
      figs[p].innerHTML = `<img src="${url}" alt="${p + 1}페이지" loading="lazy" decoding="async">`;
    }
  } finally {
    releaseCanvas(c);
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
        // 원본은 한 장씩 열고, 그리고 나면 바로 놓아준다
        try {
          return await decodeSource(ph.blob);
        } catch {
          const img = await loadImage(ph.previewUrl);
          return { img, release: () => releaseImage(img) };
        }
      },
    });
    out.push({ blob: await canvasToBlob(c, type, quality), w: c.width, h: c.height });
    releaseCanvas(c);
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
    try { state.photos.push(hydrate(r)); } catch (e) { console.warn(e); }
  }
  loading(false);
}

function bind() {
  $$('.js-max-pick').forEach((el) => (el.textContent = MAX_PER_PICK));
  $('#app-version').textContent = `버전 ${APP_VERSION}${HEIC_MODE ? ' · HEIC 원본 모드' : ''}${MAX_PER_PICK !== DEFAULT_MAX_PER_PICK ? ` · 한도 ${MAX_PER_PICK}장` : ''}`;
  buildSettingsForm();

  window.addEventListener('focus', onPickerReturn);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') onPickerReturn(); });
  // 선택 창에서 취소. 아이폰은 고른 사진 중 한 장이라도 준비에 실패하면(iCloud 내려받기 실패 등)
  // 사진을 하나도 넘기지 않고 '취소'로 알려준다. 사진을 고르는 데 시간을 들였다면 그 경우일 수 있어서 안내한다.
  $('#file-input').addEventListener('cancel', () => {
    const sec = Math.round((Date.now() - pickOpenedAt) / 1000);
    diag(`선택 창에서 취소됨 (cancel, 선택 창 ${sec}초)`);
    endPickWait();
    if (sec >= 4) toast('사진이 안 들어왔나요? 고른 사진 중 iCloud에서 못 받은 사진이 있으면 아이폰이 전체를 취소해요. 조금씩 나눠서 골라보세요.', 8000);
  });
  $('#loading-close').addEventListener('click', () => { waitingPick = false; clearTimeout(pickTimeout); clearPickFlag(); loading(false); });
  $('#file-input').addEventListener('change', async (e) => {
    waitingPick = false;
    clearTimeout(pickTimeout);
    clearPickFlag();
    loading(false);
    diag(`사진 도착: ${describeFiles(e.target.files)}`);
    if (!checkPickCount(e.target.files)) return;
    const n = await addFiles(e.target.files);
    if (pickTarget === 'editor' && state.view === 'editor') { renderEditor(); if (n) toast(`${n}장을 추가했어요`); }
    else await afterAdded(n);
  });
  $('#drop-zone').addEventListener('click', (e) => { e.preventDefault(); pickFiles('home'); });
  $('#drop-zone').addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pickFiles('home'); } });
  $('#drive-btn').addEventListener('click', importFromDrive);
  $('#diag-btn').addEventListener('click', openDiag);

  $('#resume-btn').addEventListener('click', () => (state.configured ? show('editor') : openSettings('new')));
  $('#reset-btn').addEventListener('click', async () => {
    const yes = await confirmModal({ title: '새로 만들까요?', body: '지금 작업 중인 사진과 조정 내용이 모두 지워져요. (설정은 유지돼요)', ok: '새로 만들기', danger: true });
    if (!yes) return;
    state.photos.forEach(revokePhotoUrls);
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
    if (!checkPickCount(e.dataTransfer.files)) return;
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
    const hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' })
      .then((reg) => reg.update())
      .catch((e) => console.warn('SW 등록 실패', e));
    // 새 버전이 설치되면, 작업 중이 아닐 때(시작 화면) 한 번 새로고침해서 바로 적용
    let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || reloaded) return;
      if (state.view === 'home' && $('#loading').hidden && !waitingPick && !$('#modal-root').children.length) {
        reloaded = true;
        diag('새 버전 적용 → 새로고침');
        location.reload();
      }
    });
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
  const nav = performance.getEntriesByType && performance.getEntriesByType('navigation')[0];
  diag(`앱 시작 (${nav ? nav.type : '?'}${matchMedia('(display-mode: standalone)').matches || navigator.standalone ? ', 홈 화면 앱' : ', 브라우저'})`);
  window.addEventListener('error', (e) => diag(`오류: ${e.message}`));
  window.addEventListener('unhandledrejection', (e) => diag(`오류: ${e.reason && (e.reason.message || e.reason)}`));
  window.addEventListener('pagehide', () => diag('페이지 숨김/종료 (pagehide)'));
  document.addEventListener('visibilitychange', () => diag(`화면 ${document.visibilityState === 'visible' ? '보임' : '가려짐'}`));
  bind();
  setupPwa();
  drive.preload()?.catch(() => {});
  await restore();
  checkCrashedPick();
  show('home');
})();
