/* Minimal offline PDF writer (A4, Helvetica, JPEG images, lines/rects). No dependencies. */
(function (root) {
  'use strict';
  const W = 595.28, H = 841.89;
  const enc = (s) => { // WinAnsi-ish: replace characters outside Latin-1
    const map = { '–': '-', '—': '-', '’': "'", '‘': "'", '“': '"', '”': '"', '≥': '>=', '≤': '<=', '±': '+/-', 'Σ': 'sum', '×': 'x', '·': '.', '→': '->', '²': '2', '³': '3', 'µ': 'u', '…': '...', '≈': '~', '∼': '~', '−': '-', '°': ' deg', '∝': 'prop. to', '‑': '-' };
    return String(s).replace(/[^\x20-\x7e\xa0-\xff]/g, (c) => (c in map ? map[c] : /[\u2600-\u27bf\ud800-\udfff\ufe0f\u200d]/.test(c) ? '' : '?')).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  };
  // Helvetica character widths (units/1000) for 32..126
  const HW = [278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584];
  const HB = [278,333,474,556,556,889,722,238,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,333,333,584,584,584,611,975,722,722,722,722,667,611,778,722,278,556,722,611,833,722,778,667,778,722,667,611,722,667,944,667,667,611,333,278,333,584,556,333,556,611,556,611,556,333,611,611,278,278,556,278,889,611,611,611,611,389,556,333,611,556,778,556,556,500,389,280,389,584];
  function textWidth(s, size, bold) { const t = bold ? HB : HW; let w = 0; for (const ch of String(s)) { const c = ch.charCodeAt(0); w += (c >= 32 && c <= 126 ? t[c - 32] : 556); } return (w * size) / 1000; }
  function wrap(s, size, maxW, bold) {
    const out = []; for (const para of String(s).split('\n')) { let line = ''; for (const wd of para.split(' ')) { const t = line ? line + ' ' + wd : wd; if (textWidth(t, size, bold) > maxW && line) { out.push(line); line = wd; } else line = t; } out.push(line); } return out;
  }
  function dataUrlToBytes(u) { const b = atob(u.split(',')[1]), a = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) a[i] = b.charCodeAt(i); return a; }
  class Pdf {
    constructor() { this.pages = []; this.images = []; this.cur = null; this.addPage(); }
    addPage() { this.cur = { ops: [], imgs: [] }; this.pages.push(this.cur); return this; }
    _c(c) { return (c || [0, 0, 0]).map((v) => (v / 255).toFixed(3)).join(' '); }
    text(s, x, y, o = {}) { // y measured from the TOP of the page
      const size = o.size || 10, bold = !!o.bold; let tx = x; const w = textWidth(s, size, bold);
      if (o.align === 'center') tx = x - w / 2; else if (o.align === 'right') tx = x - w;
      this.cur.ops.push(`BT /${bold ? 'F2' : 'F1'} ${size} Tf ${this._c(o.color)} rg ${tx.toFixed(2)} ${(H - y).toFixed(2)} Td (${enc(s)}) Tj ET`); return this;
    }
    para(s, x, y, maxW, o = {}) { const size = o.size || 10, lh = o.lh || size * 1.35; for (const l of wrap(s, size, maxW, o.bold)) { this.text(l, x, y, o); y += lh; } return y; }
    line(x1, y1, x2, y2, o = {}) { this.cur.ops.push(`${(o.width || 0.5)} w ${this._c(o.color).replace(/ /g, ' ')} RG ${x1.toFixed(2)} ${(H - y1).toFixed(2)} m ${x2.toFixed(2)} ${(H - y2).toFixed(2)} l S`); return this; }
    rect(x, y, w, h, o = {}) {
      const p = `${x.toFixed(2)} ${(H - y - h).toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re`;
      if (o.fill) this.cur.ops.push(`${this._c(o.fill)} rg ${p} f`); if (o.stroke) this.cur.ops.push(`${o.width || 0.5} w ${this._c(o.stroke)} RG ${p} S`); return this;
    }
    /** jpegDataUrl: 'data:image/jpeg;base64,...' ; pw, ph its pixel size */
    image(jpegDataUrl, pw, ph, x, y, w, h) {
      const id = this.images.length; this.images.push({ bytes: dataUrlToBytes(jpegDataUrl), w: pw, h: ph }); const n = 'Im' + id; this.cur.imgs.push([n, id]);
      this.cur.ops.push(`q ${w.toFixed(2)} 0 0 ${h.toFixed(2)} ${x.toFixed(2)} ${(H - y - h).toFixed(2)} cm /${n} Do Q`); return this;
    }
    build() {
      const objs = []; const add = (b) => { objs.push(b); return objs.length; };
      const cat = add(null), pages = add(null), f1 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'), f2 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
      const imgIds = this.images.map((im) => add({ dict: `<< /Type /XObject /Subtype /Image /Width ${im.w} /Height ${im.h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${im.bytes.length} >>`, bytes: im.bytes }));
      const kids = [];
      for (const pg of this.pages) {
        const cs = pg.ops.join('\n'), content = Uint8Array.from(cs, (ch) => ch.charCodeAt(0) & 255), cid = add({ dict: `<< /Length ${content.length} >>`, bytes: content });
        const xo = pg.imgs.map(([n, id]) => `/${n} ${imgIds[id]} 0 R`).join(' ');
        kids.push(add(`<< /Type /Page /Parent ${pages} 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 ${f1} 0 R /F2 ${f2} 0 R >> /XObject << ${xo} >> >> /Contents ${cid} 0 R >>`));
      }
      objs[cat - 1] = `<< /Type /Catalog /Pages ${pages} 0 R >>`; objs[pages - 1] = `<< /Type /Pages /Kids [${kids.map((k) => k + ' 0 R').join(' ')}] /Count ${kids.length} >>`;
      const parts = [], offs = []; let len = 0; const push = (u8) => { parts.push(u8); len += u8.length; }; const te = new TextEncoder();
      push(te.encode('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n'));
      objs.forEach((o, i) => {
        offs.push(len); push(te.encode(`${i + 1} 0 obj\n`));
        if (typeof o === 'string') push(te.encode(o)); else { push(te.encode(o.dict + '\nstream\n')); push(o.bytes); push(te.encode('\nendstream')); }
        push(te.encode('\nendobj\n'));
      });
      const xr = len; let x = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`; offs.forEach((o) => { x += String(o).padStart(10, '0') + ' 00000 n \n'; });
      x += `trailer\n<< /Size ${objs.length + 1} /Root ${cat} 0 R >>\nstartxref\n${xr}\n%%EOF`; push(te.encode(x));
      const out = new Uint8Array(len); let p = 0; for (const a of parts) { out.set(a, p); p += a.length; } return out;
    }
  }
  const api = { Pdf, textWidth, wrap, W, H };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.BEHaVEPdf = api;
})(typeof window !== 'undefined' ? window : globalThis);
