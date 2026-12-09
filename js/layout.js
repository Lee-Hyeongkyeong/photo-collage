// 용지/사진 크기와 배치 계산 (단위: cm)

export const PAPERS = {
  A3: { label: 'A3 (29.7 × 42 cm)', w: 29.7, h: 42 },
  A4: { label: 'A4 (21 × 29.7 cm)', w: 21, h: 29.7 },
  A5: { label: 'A5 (14.8 × 21 cm)', w: 14.8, h: 21 },
  A6: { label: 'A6 (10.5 × 14.8 cm)', w: 10.5, h: 14.8 },
  B5: { label: 'B5 (18.2 × 25.7 cm)', w: 18.2, h: 25.7 },
  Letter: { label: 'Letter (21.6 × 27.9 cm)', w: 21.59, h: 27.94 },
  '4x6': { label: '4×6 인치 사진 용지 (10.2 × 15.2 cm)', w: 10.16, h: 15.24 },
  '5x7': { label: '5×7 인치 사진 용지 (12.7 × 17.8 cm)', w: 12.7, h: 17.78 },
};

export const PHOTO_PRESETS = [
  { label: '6×8', w: 6, h: 8 },
  { label: '정사각 6×6', w: 6, h: 6 },
  { label: '인스탁스 미니 5.4×8.6', w: 5.4, h: 8.6 },
  { label: '증명 3×4', w: 3, h: 4 },
  { label: '여권 3.5×4.5', w: 3.5, h: 4.5 },
  { label: '3R 8.9×12.7', w: 8.9, h: 12.7 },
  { label: '4×6in 10.2×15.2', w: 10.2, h: 15.2 },
];

export const DEFAULT_SETTINGS = {
  paper: 'A4',
  customW: 21,
  customH: 29.7,
  orientation: 'portrait',
  photoW: 6,
  photoH: 8,
  margin: { top: 1.5, bottom: 1.5, left: 1.5, right: 1.5 },
  marginLinked: true,
  gap: 0,
  align: 'top-center', // top-center | center | top-left
  fit: 'cover', // cover(꽉 채우기) | contain(사진 전체 보이기)
  guides: 'none', // none | outline | marks
};

export function pageSize(s) {
  let w, h;
  if (s.paper === 'custom') { w = s.customW; h = s.customH; }
  else { ({ w, h } = PAPERS[s.paper] || PAPERS.A4); }
  const short = Math.min(w, h), long = Math.max(w, h);
  return s.orientation === 'landscape' ? { w: long, h: short } : { w: short, h: long };
}

export function computeLayout(s) {
  const { w: pageW, h: pageH } = pageSize(s);
  const m = s.margin, g = Math.max(0, s.gap);
  const contentW = pageW - m.left - m.right;
  const contentH = pageH - m.top - m.bottom;
  const fitCount = (avail, size) => (avail <= 0 || size <= 0) ? 0 : Math.max(0, Math.floor((avail + g + 1e-6) / (size + g)));
  const cols = fitCount(contentW, s.photoW);
  const rows = fitCount(contentH, s.photoH);
  const perPage = cols * rows;
  const gridW = cols ? cols * s.photoW + (cols - 1) * g : 0;
  const gridH = rows ? rows * s.photoH + (rows - 1) * g : 0;
  let ox = m.left, oy = m.top;
  if (s.align === 'top-center' || s.align === 'center') ox += (contentW - gridW) / 2;
  if (s.align === 'center') oy += (contentH - gridH) / 2;
  return { pageW, pageH, contentW, contentH, cols, rows, perPage, gridW, gridH, ox, oy, gap: g };
}

/** i번째 사진 칸의 위치 (페이지 기준 cm) */
export function cellRect(L, s, i) {
  const page = Math.floor(i / L.perPage);
  const k = i % L.perPage;
  const c = k % L.cols, r = Math.floor(k / L.cols);
  return { page, x: L.ox + c * (s.photoW + L.gap), y: L.oy + r * (s.photoH + L.gap), w: s.photoW, h: s.photoH };
}

export function pageCount(L, n) {
  if (!L.perPage) return 1;
  return Math.max(1, Math.ceil(n / L.perPage));
}
