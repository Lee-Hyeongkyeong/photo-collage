// 외부 라이브러리 없이 JPEG 페이지 이미지들을 PDF로 묶는다.
// pages: [{ bytes: Uint8Array (JPEG), w: px, h: px }], 페이지 크기는 cm

export function buildPdf(pages, pageWcm, pageHcm) {
  const enc = new TextEncoder();
  const chunks = [];
  let len = 0;
  const offsets = [];
  const push = (d) => {
    const b = typeof d === 'string' ? enc.encode(d) : d;
    chunks.push(b);
    len += b.length;
  };
  const W = (pageWcm / 2.54 * 72).toFixed(3);
  const H = (pageHcm / 2.54 * 72).toFixed(3);

  push('%PDF-1.4\n');
  push(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

  const n = pages.length;
  const pageObj = (i) => 3 + i * 3;
  const begin = (num) => { offsets[num] = len; push(`${num} 0 obj\n`); };
  const end = () => push('\nendobj\n');

  begin(1); push('<< /Type /Catalog /Pages 2 0 R >>'); end();
  begin(2);
  push(`<< /Type /Pages /Count ${n} /Kids [${pages.map((_, i) => `${pageObj(i)} 0 R`).join(' ')}] >>`);
  end();

  pages.forEach((pg, i) => {
    const po = pageObj(i), co = po + 1, io = po + 2;
    begin(po);
    push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /XObject << /Im0 ${io} 0 R >> >> /Contents ${co} 0 R >>`);
    end();
    const content = `q ${W} 0 0 ${H} 0 0 cm /Im0 Do Q`;
    begin(co);
    push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
    end();
    begin(io);
    push(`<< /Type /XObject /Subtype /Image /Width ${pg.w} /Height ${pg.h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${pg.bytes.length} >>\nstream\n`);
    push(pg.bytes);
    push('\nendstream');
    end();
  });

  const total = 3 + n * 3;
  const xref = len;
  let x = `xref\n0 ${total}\n0000000000 65535 f \n`;
  for (let i = 1; i < total; i++) x += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  push(x);
  push(`trailer\n<< /Size ${total} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return new Blob(chunks, { type: 'application/pdf' });
}
