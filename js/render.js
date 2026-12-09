// 사진 한 장을 칸(frame)에 그리는 공통 수식. 캔버스(미리보기/내보내기)와 CSS(편집 화면)가 같은 수식을 써서
// 화면에서 본 그대로 인쇄된다.
//
// photo.t = { zoom, dx, dy, q, angle }
//   zoom  : 기본 맞춤 대비 배율
//   dx,dy : 칸 크기 대비 이동량 (0.1 = 칸 너비의 10%)
//   q     : 90도 회전 횟수, angle: 미세 회전(도)
//   free  : true 면 빈 공간이 보여도 자유롭게 이동/축소 (기본 false = 항상 칸을 꽉 채움)
import { cellRect } from './layout.js';

const RAD = Math.PI / 180;

export function defaultTransform() {
  return { zoom: 1, dx: 0, dy: 0, q: 0, angle: 0, free: false };
}

function effDims(photo) {
  const q = ((photo.t.q % 4) + 4) % 4;
  return q % 2 ? [photo.h, photo.w] : [photo.w, photo.h];
}

/** 원본 1px 당 칸 단위(cm) 배율. 미세 회전 시에도 빈 모서리가 생기지 않게 계산 */
export function baseScale(photo, fw, fh, fit) {
  const [iw, ih] = effDims(photo);
  const a = Math.abs(photo.t.angle * RAD);
  const c = Math.abs(Math.cos(a)), s = Math.abs(Math.sin(a));
  if (fit === 'contain') return Math.min(fw / (iw * c + ih * s), fh / (iw * s + ih * c));
  return Math.max((fw * c + fh * s) / iw, (fw * s + fh * c) / ih);
}

/**
 * '꽉 채우기'일 때 칸 안에 빈 공간이 생기지 않도록 확대·이동값을 보정한 값을 돌려준다.
 * 사진을 회전된 좌표축으로 보면, 사진 중심이 움직일 수 있는 범위는 축마다
 * ±(사진 반폭 − 칸을 그 축에 투영한 반폭) 이다.
 */
export function fittedTransform(photo, fw, fh, fit) {
  const t = { ...photo.t };
  if (fit !== 'cover' || t.free) return t;
  if (t.zoom < 1) t.zoom = 1;
  const R = (t.q * 90 + t.angle) * RAD;
  const c = Math.cos(R), s = Math.sin(R);
  const sc = baseScale(photo, fw, fh, fit) * t.zoom;
  const m1 = Math.max(0, (sc * photo.w) / 2 - (Math.abs(fw / 2 * c) + Math.abs(fh / 2 * s)));
  const m2 = Math.max(0, (sc * photo.h) / 2 - (Math.abs(fw / 2 * s) + Math.abs(fh / 2 * c)));
  const dx = t.dx * fw, dy = t.dy * fh;
  const p1 = Math.min(m1, Math.max(-m1, dx * c + dy * s));
  const p2 = Math.min(m2, Math.max(-m2, -dx * s + dy * c));
  t.dx = (p1 * c - p2 * s) / fw;
  t.dy = (p1 * s + p2 * c) / fh;
  return t;
}

function params(photo, fw, fh, fit, u) {
  const t = fittedTransform(photo, fw, fh, fit);
  return {
    cx: (fw / 2 + t.dx * fw) * u,
    cy: (fh / 2 + t.dy * fh) * u,
    rot: t.q * 90 + t.angle,
    s: baseScale(photo, fw, fh, fit) * t.zoom * u,
  };
}

export function drawPhoto(ctx, img, photo, rect, fit, u) {
  ctx.save();
  ctx.beginPath();
  ctx.rect(rect.x * u, rect.y * u, rect.w * u, rect.h * u);
  ctx.clip();
  const p = params(photo, rect.w, rect.h, fit, u);
  ctx.translate(rect.x * u + p.cx, rect.y * u + p.cy);
  ctx.rotate(p.rot * RAD);
  ctx.scale(p.s, p.s);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, -photo.w / 2, -photo.h / 2, photo.w, photo.h);
  ctx.restore();
}

/** srcW×srcH 크기로 축소된 이미지(썸네일·미리보기)를 칸 안에 놓는 CSS transform (칸의 좌상단 기준) */
export function cssTransform(photo, fw, fh, fit, u, srcW, srcH) {
  const p = params(photo, fw, fh, fit, u);
  const s = p.s * (photo.w / srcW);
  return `translate(${p.cx}px, ${p.cy}px) rotate(${p.rot}deg) scale(${s}) translate(${-srcW / 2}px, ${-srcH / 2}px)`;
}

/**
 * 한 페이지를 캔버스에 그린다.
 * getImage(photo) -> Promise<{ img, release? }>
 */
export async function drawPage(ctx, o) {
  const { settings: s, layout: L, photos, pageIndex: p, u, getImage, placeholders = 0, showMargins = false } = o;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, L.pageW * u, L.pageH * u);

  if (showMargins) {
    ctx.save();
    ctx.setLineDash([4, 4]);
    ctx.strokeStyle = 'rgba(47,111,98,.45)';
    ctx.lineWidth = 1;
    ctx.strokeRect(s.margin.left * u + 0.5, s.margin.top * u + 0.5, L.contentW * u, L.contentH * u);
    ctx.restore();
  }
  if (!L.perPage) return;

  const start = p * L.perPage;
  const end = Math.min(photos.length, start + L.perPage);
  for (let i = start; i < end; i++) {
    const ph = photos[i];
    const src = await getImage(ph);
    try { drawPhoto(ctx, src.img, ph, cellRect(L, s, i), s.fit, u); }
    finally { src.release && src.release(); }
  }
  const phCount = Math.min(placeholders, start + L.perPage - end);
  for (let k = 0; k < phCount; k++) {
    const r = cellRect(L, s, end + k);
    ctx.fillStyle = k % 2 ? '#e6e1d8' : '#ede9e1';
    ctx.fillRect(r.x * u, r.y * u, r.w * u, r.h * u);
  }
  drawGuides(ctx, s, L, u, end - start + phCount);
}

function drawGuides(ctx, s, L, u, count) {
  if (s.guides === 'none' || !count) return;
  ctx.save();
  if (s.guides === 'outline') {
    ctx.strokeStyle = '#c4c4c4';
    ctx.lineWidth = Math.max(1, 0.015 * u);
    for (let k = 0; k < count; k++) {
      const r = cellRect(L, s, k);
      ctx.strokeRect(r.x * u, r.y * u, r.w * u, r.h * u);
    }
  } else if (s.guides === 'marks') {
    const colsUsed = Math.min(L.cols, count);
    const rowsUsed = Math.ceil(count / L.cols);
    const xs = new Set(), ys = new Set();
    for (let c = 0; c < colsUsed; c++) {
      const x0 = L.ox + c * (s.photoW + L.gap);
      xs.add(+x0.toFixed(4)); xs.add(+(x0 + s.photoW).toFixed(4));
    }
    for (let r = 0; r < rowsUsed; r++) {
      const y0 = L.oy + r * (s.photoH + L.gap);
      ys.add(+y0.toFixed(4)); ys.add(+(y0 + s.photoH).toFixed(4));
    }
    const top = L.oy, bottom = L.oy + rowsUsed * s.photoH + (rowsUsed - 1) * L.gap;
    const left = L.ox, right = L.ox + colsUsed * s.photoW + (colsUsed - 1) * L.gap;
    const off = 0.15, len = 0.5;
    ctx.strokeStyle = '#555';
    ctx.lineWidth = Math.max(1, 0.02 * u);
    ctx.beginPath();
    for (const x of xs) {
      ctx.moveTo(x * u, Math.max(0, top - off - len) * u); ctx.lineTo(x * u, Math.max(0, top - off) * u);
      ctx.moveTo(x * u, Math.min(L.pageH, bottom + off) * u); ctx.lineTo(x * u, Math.min(L.pageH, bottom + off + len) * u);
    }
    for (const y of ys) {
      ctx.moveTo(Math.max(0, left - off - len) * u, y * u); ctx.lineTo(Math.max(0, left - off) * u, y * u);
      ctx.moveTo(Math.min(L.pageW, right + off) * u, y * u); ctx.lineTo(Math.min(L.pageW, right + off + len) * u, y * u);
    }
    ctx.stroke();
  }
  ctx.restore();
}
