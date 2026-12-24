/* PDF text engine: reads text runs with pdf.js, then removes and rewrites them in the real
   page content with pdf-lib, so an edit replaces text instead of painting over it. */
const Engine = (() => {
  const L = () => window.PDFLib, O = () => window.pdfjsLib.OPS;
  const mul = (m, n) => [m[0]*n[0]+m[2]*n[1], m[1]*n[0]+m[3]*n[1], m[0]*n[2]+m[2]*n[3], m[1]*n[2]+m[3]*n[3],
    m[0]*n[4]+m[2]*n[5]+m[4], m[1]*n[4]+m[3]*n[5]+m[5]];
  const num = n => { const s = (Math.abs(n) < 1e-6 ? 0 : n).toFixed(5); return s.replace(/\.?0+$/, ''); };
  const hex2 = v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
  const bin = s => { const b = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i); return b; };

  /* ---------- content stream rewriting ---------- */
  const WS = new Set([0, 9, 10, 12, 13, 32]), DEL = new Set([40, 41, 60, 62, 91, 93, 123, 125, 47, 37]);
  function* tokens(b) {               // yields {t:'op'|'name'|'val', v, s, e}
    let i = 0; const n = b.length;
    while (i < n) {
      const c = b[i];
      if (WS.has(c)) { i++; continue; }
      if (c === 37) { while (i < n && b[i] !== 10 && b[i] !== 13) i++; continue; }
      const s = i;
      if (c === 40) {
        let d = 0;
        do { if (b[i] === 92) i++; else if (b[i] === 40) d++; else if (b[i] === 41) d--; i++; } while (d > 0 && i < n);
        yield { t: 'val', s, e: i }; continue;
      }
      if (c === 60 && b[i+1] !== 60) { while (i < n && b[i] !== 62) i++; i++; yield { t: 'val', s, e: i }; continue; }
      if ((c === 60 || c === 62) && b[i+1] === c) { i += 2; yield { t: 'val', s, e: i }; continue; }
      if (c === 47) {
        i++; let v = '';
        while (i < n && !WS.has(b[i]) && !DEL.has(b[i])) v += String.fromCharCode(b[i++]);
        yield { t: 'name', v, s, e: i }; continue;
      }
      if (DEL.has(c)) { i++; yield { t: 'val', s, e: i }; continue; }
      let v = '';
      while (i < n && !WS.has(b[i]) && !DEL.has(b[i])) v += String.fromCharCode(b[i++]);
      if (/^[+\-.\d]/.test(v) || v === 'true' || v === 'false' || v === 'null') { yield { t: 'val', v, s, e: i }; continue; }
      if (v === 'ID') {               // inline image: skip to a delimited EI
        i++;
        while (i < n && !(b[i] === 69 && b[i+1] === 73 && WS.has(b[i-1]) && (i + 2 >= n || WS.has(b[i+2])))) i++;
        i += 2; yield { t: 'op', v: 'EI', s, e: i }; continue;
      }
      yield { t: 'op', v, s, e: i };
    }
  }

  const decode = s => s.getUnencodedContents ? s.getUnencodedContents() : L().decodePDFRawStream(s).decode();
  function pageBytes(page) {
    const { PDFArray, PDFStream } = L(), c = page.node.Contents(), parts = [];
    if (c instanceof PDFArray) for (let i = 0; i < c.size(); i++) { const s = c.lookup(i); if (s instanceof PDFStream) parts.push(decode(s)); }
    else if (c) parts.push(decode(c));
    const out = new Uint8Array(parts.reduce((a, p) => a + p.length + 1, 0)); let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; out[o++] = 10; }
    return out;
  }
  const cloneRes = (res, ctx) => {
    const { PDFName, PDFDict } = L(), r = res ? res.clone(ctx) : ctx.obj({});
    for (const k of ['Font', 'XObject']) { const d = r.lookup(PDFName.of(k)); r.set(PDFName.of(k), d instanceof PDFDict ? d.clone(ctx) : ctx.obj({})); }
    return r;
  };

  // st: {k, kill:Map(op index -> TJ number), fonts:{k:fontRef}, want:Set}
  function rewrite(ctx, bytes, res, st, depth = 0) {
    const { PDFName, PDFDict, PDFRawStream } = L(), out = []; let last = 0, args = [], font = null, open = 0, own = null; const fstack = [];
    const put = (s, e, str) => { out.push(bytes.subarray(last, s), bin(str)); last = e; };
    const sub = k => { const d = res && res.lookup(PDFName.of(k)); return d instanceof PDFDict ? d : null; };
    for (const tk of tokens(bytes)) {
      if (tk.t !== 'op') { args.push(tk); continue; }
      const s0 = args.length ? args[0].s : tk.s;
      switch (tk.v) {
        case 'q': fstack.push(font); open++; break;
        case 'Q': if (fstack.length) font = fstack.pop(); if (open) open--; break;
        case 'Tf': { const nm = args.find(a => a.t === 'name'), d = sub('Font'); font = nm && d ? d.get(PDFName.of(nm.v)) || null : null; break; }
        case 'Tj': case 'TJ': case "'": case '"': {
          const k = st.k++;
          if (st.want && st.want.has(k)) st.fonts[k] = font;
          if (st.kill && st.kill.has(k)) {
            let pre = '';
            if (tk.v === "'") pre = 'T* ';
            if (tk.v === '"') pre = `${args[0].v} Tw ${args[1].v} Tc T* `;
            put(s0, tk.e, `${pre}[${num(st.kill.get(k))}] TJ`);
            st.hit = true;
          }
          break;
        }
        case 'Do': {
          const nm = args.find(a => a.t === 'name'), xs = sub('XObject'), x = nm && xs && xs.lookup(PDFName.of(nm.v));
          if (!(x instanceof PDFRawStream) || depth > 10) break;
          const st2 = x.dict.lookup(PDFName.of('Subtype'));
          if (!st2 || st2.toString() !== '/Form') break;
          const fr = x.dict.lookup(PDFName.of('Resources')), was = st.hit; st.hit = false;
          const r = rewrite(ctx, decode(x), fr instanceof PDFDict ? fr : res, st, depth + 1);
          if (st.hit) {                // give this use of the form its own edited copy
            const d = x.dict.clone(ctx); d.delete(PDFName.of('Filter')); d.delete(PDFName.of('DecodeParms'));
            if (r.res) d.set(PDFName.of('Resources'), r.res);
            d.set(PDFName.of('Length'), ctx.obj(r.bytes.length));
            own = own || cloneRes(res, ctx);
            const id = 'EdF' + (st.n = (st.n || 0) + 1);
            own.lookup(PDFName.of('XObject')).set(PDFName.of(id), ctx.register(PDFRawStream.of(d, r.bytes)));
            put(s0, tk.e, `/${id} Do`);
          }
          st.hit = st.hit || was;
        }
      }
      args = [];
    }
    out.push(bytes.subarray(last));
    if (open) out.push(bin('\n' + 'Q '.repeat(open)));
    const total = new Uint8Array(out.reduce((a, p) => a + p.length, 0)); let o = 0;
    for (const p of out) { total.set(p, o); o += p.length; }
    return { bytes: total, res: own || res };
  }
  const countOps = page => { const st = { k: 0 }; try { rewrite(page.doc.context, pageBytes(page), page.node.Resources(), st); return st.k; } catch { return -1; } };

  /* ---------- reading runs and lines ---------- */
  const fontInfo = {};                 // loadedName -> {name, serif, mono, bold, italic, map: char -> {c,w,n}}
  const getObj = (page, id) => new Promise(r => { const t = setTimeout(() => r(null), 4000); try { page.commonObjs.get(id, o => { clearTimeout(t); r(o); }); } catch { r(null); } });
  async function fontOf(page, id) {
    if (fontInfo[id]) return fontInfo[id];
    const o = await getObj(page, id) || {}, name = (o.name || '').replace(/^[A-Z]{6}\+/, '');
    return fontInfo[id] = { name, vertical: !!o.vertical, type3: !!o.isType3Font, fm: o.fontMatrix ? o.fontMatrix[0] : 0.001,
      serif: (o.fallbackName === 'serif' && !/arial|helvet|calibri|sans/i.test(name)) || /times|georgia|garamond|cambria|minion|palatino|baskerville|caslon|roman|book antiqua|cmr|cmb|serif/i.test(name) && !/sans/i.test(name) || (!!o.isSerifFont && !/arial|helvet|calibri|sans/i.test(name)),
      mono: o.fallbackName === 'monospace' || !!o.isMonospace || /courier|mono|consol/i.test(name),
      bold: !!(o.bold || o.black) || /bold|black|heavy|semibd|demi/i.test(name), italic: !!o.italic || /ital|obliq/i.test(name), map: new Map(), bytes: o.composite ? 2 : 1 };
  }

  async function read(page) {
    const ol = await page.getOperatorList({ annotationMode: 0 }), P = O(), runs = [];
    let g = { ctm: [1,0,0,1,0,0], font: null, size: 0, cs: 0, ws: 0, hs: 1, lead: 0, rise: 0, mode: 0, color: '#000000' }, stack = [];
    let tm = [1,0,0,1,0,0], lm = tm, k = 0;
    const move = (x, y) => { lm = mul(lm, [1,0,0,1,x,y]); tm = lm; };
    for (let i = 0; i < ol.fnArray.length; i++) {
      const a = ol.argsArray[i];
      switch (ol.fnArray[i]) {
        case P.save: stack.push({ ...g }); break;
        case P.restore: case P.paintFormXObjectEnd: if (stack.length) g = stack.pop(); break;
        case P.paintFormXObjectBegin: stack.push({ ...g }); if (a[0]) g.ctm = mul(g.ctm, a[0]); break;
        case P.transform: g.ctm = mul(g.ctm, a); break;
        case P.beginText: tm = lm = [1,0,0,1,0,0]; break;
        case P.setFont: g.font = a[0]; g.size = a[1]; break;
        case P.setGState: for (const [n, v] of a[0]) if (n === 'Font') { g.font = v[0]; g.size = v[1]; } break;
        case P.setCharSpacing: g.cs = a[0]; break;
        case P.setWordSpacing: g.ws = a[0]; break;
        case P.setHScale: g.hs = a[0] / 100; break;
        case P.setLeading: g.lead = -a[0]; break;
        case P.setTextRise: g.rise = a[0]; break;
        case P.setTextRenderingMode: g.mode = a[0]; break;
        case P.moveText: move(a[0], a[1]); break;
        case P.setLeadingMoveText: g.lead = a[1]; move(a[0], a[1]); break;
        case P.nextLine: move(0, g.lead); break;
        case P.setTextMatrix: { const m = Array.isArray(a[0]) || ArrayBuffer.isView(a[0]) ? a[0] : a; tm = lm = Array.from(m); break; }
        case P.setFillRGBColor: g.color = '#' + hex2(a[0]) + hex2(a[1]) + hex2(a[2]); break;
        case P.showText: {
          const f = await fontOf(page, g.font); let x = 0, text = '', n = 0;
          for (const gl of a[0]) {
            if (typeof gl === 'number') { x -= gl * g.size / 1000; if (gl < -180 && text && !/\s$/.test(text)) text += ' '; continue; }
            if (!gl) continue;
            const w = gl.width * f.fm, u = gl.unicode || ''; n++;
            if (u && u.length <= 3 && !f.map.has(u)) f.map.set(u, { c: gl.originalCharCode, w });
            text += u; x += w * g.size + g.cs + (gl.isSpace ? g.ws : 0);
          }
          const idx = k++, s = g.size || 1;
          if (g.size) {
            const M = mul(mul(g.ctm, tm), [s * g.hs, 0, 0, s, 0, g.rise]);
            runs.push({ k: idx, M, w: x / s, text: text.replace(/[\u0000-\u001f\u00a0]/g, ' '), font: g.font, color: g.color, cs: g.cs / s, ghost: g.mode === 3 || g.mode === 7, num: -1000 * x / s, bad: f.vertical });
          }
          tm = mul(tm, [1, 0, 0, 1, x * g.hs, 0]);
        }
      }
    }
    return { count: k, runs, lines: group(runs) };
  }

  function group(runs) {
    const items = runs.filter(r => !r.bad && Math.abs(r.M[0]*r.M[3]-r.M[1]*r.M[2]) > 1e-3).map(r => {
      const len = Math.hypot(r.M[0], r.M[1]), h = Math.hypot(r.M[2], r.M[3]), ux = r.M[0]/len, uy = r.M[1]/len;
      return { r, len, h, ang: Math.round(Math.atan2(uy, ux) * 60), u: r.M[4]*ux + r.M[5]*uy, v: -r.M[4]*uy + r.M[5]*ux };
    });
    items.sort((a, b) => a.ang - b.ang || (Math.abs(a.v - b.v) > 0.12 * Math.min(a.h, b.h) ? b.v - a.v : a.u - b.u));
    const lines = []; let cur = null;
    for (const it of items) {
      const r = it.r, gap = cur ? (it.u - cur.end) / it.h : 9;
      if (cur && it.ang === cur.ang && Math.abs(it.v - cur.v) < 0.15 * it.h && gap > -0.6 && gap < 0.9 &&
        (!r.text.trim() || !cur.text.trim() || (r.font === cur.font && r.color === cur.color && Math.abs(it.h - cur.h) < 0.03 * it.h)) && r.ghost === cur.ghost) {
        if (!cur.text.trim() && r.text.trim()) Object.assign(cur, { font: r.font, color: r.color, main: r.k });
        if (gap > 0.14 && !/\s$/.test(cur.text) && !/^\s/.test(r.text)) cur.text += ' ';
        cur.text += r.text; cur.end = Math.max(cur.end, it.u + r.w * it.len); cur.ops.push([r.k, r.num]);
      } else {
        cur = { ang: it.ang, v: it.v, h: it.h, u: it.u, len: it.len, end: it.u + r.w * it.len, M: r.M, text: r.text, font: r.font, color: r.color, cs: r.cs, ghost: r.ghost, main: r.k, ops: [[r.k, r.num]] };
        lines.push(cur);
      }
    }
    return lines.filter(l => l.text.trim()).map(l => ({ id: 'L' + l.ops[0][0], ops: l.ops, main: l.main, M: l.M, w: (l.end - l.u) / l.len, text: l.text.replace(/\s+$/, ''), font: l.font, color: l.color, cs: l.cs, ghost: l.ghost, size: l.h }));
  }

  /* ---------- writing ---------- */
  const STD = { sans: ['Helvetica', 'HelveticaBold', 'HelveticaOblique', 'HelveticaBoldOblique'], serif: ['TimesRoman', 'TimesRomanBold', 'TimesRomanItalic', 'TimesRomanBoldItalic'], mono: ['Courier', 'CourierBold', 'CourierOblique', 'CourierBoldOblique'] };
  const files = {}; let kitLoading;
  const script = src => new Promise((ok, no) => { const s = document.createElement('script'); s.src = 'https://cdn.jsdelivr.net/npm/' + src; s.onload = ok; s.onerror = () => no(new Error('the font tools did not load')); document.head.append(s); });
  // fontkit's Hindi shaping needs regenerator-runtime
  const kit = () => kitLoading ||= script('regenerator-runtime@0.13.11/runtime.js').then(() => script('@pdf-lib/fontkit@1.1.1/dist/fontkit.umd.min.js')).catch(e => { kitLoading = null; throw e; });
  const DEVA = /[\u0900-\u097F\u200c\u200d\uA8E0-\uA8FF\u25CC]/;
  async function fontSet(doc) {
    const cache = {};
    return {
      async std(fam, b, i) { const n = STD[fam][(b ? 1 : 0) + (i ? 2 : 0)]; if (!cache[n]) { const f = await doc.embedFont(L().StandardFonts[n]); cache[n] = { f, set: new Set(f.getCharacterSet()) }; } return cache[n]; },
      async file(n) {
        if (cache[n]) return cache[n];
        await kit(); doc.registerFontkit(window.fontkit);
        files[n] ||= await fetch(`fonts/${n}.ttf`).then(r => { if (!r.ok) throw new Error('font missing'); return r.arrayBuffer(); });
        const f = await doc.embedFont(files[n], { subset: false });
        return cache[n] = { f, fk: window.fontkit.create(new Uint8Array(files[n])) };
      }
    };
  }

  // returns {body, w} for one text edit; res is the page's own resource dictionary
  async function writeText(e, fonts, addFont, origRef, missing) {
    const info = fontInfo[e.src], same = e.fam === 'orig' && info && origRef && !DEVA.test(e.text);
    const fam = e.fam === 'orig' ? (info ? (info.mono ? 'mono' : info.serif ? 'serif' : 'sans') : 'sans') : e.fam;
    let body = '', wide = 0;
    const lines = e.text.split('\n'), letters = [...new Set(e.text.replace(/\s/g, ''))];
    const have = same ? letters.filter(c => info.map.has(c)).length : 0, useOrig = same && have >= letters.length * 0.6;
    const std = await fonts.std(fam, e.bold, e.italic), origName = useOrig ? addFont(origRef) : null;
    for (let li = 0; li < lines.length; li++) {
      const segs = [];
      for (const ch of lines[li]) {
        const kind = DEVA.test(ch) ? 'deva' : useOrig && (info.map.has(ch) || ch === ' ') ? 'orig' : std.set.has(ch.codePointAt(0)) ? 'std' : 'sans';
        const p = segs[segs.length - 1];
        if (p && (p.kind === kind || (ch === ' ' && p.kind !== 'orig'))) p.t += ch; else segs.push({ kind, t: ch });
      }
      let x = 0; const y = -li * 1.2;
      for (const s of segs) {
        const at = (dx, dy, skew) => mul(e.M, [1, 0, skew ? 0.2 : 0, 1, x + dx, y + dy]).map(num).join(' ');
        if (s.kind === 'orig') {
          let part = '', start = 0, px = 0; const flush = () => { if (part) { body += `/${origName} 1 Tf ${at(start, 0)} Tm <${part}> Tj\n`; part = ''; } };
          for (const ch of s.t) {
            const g = info.map.get(ch);
            if (!g) { flush(); px += 0.26 + e.cs; continue; }
            if (!part) start = px;
            part += g.c.toString(16).padStart(info.bytes * 2, '0'); px += g.w + e.cs;
          }
          flush(); x += px;
        } else if (s.kind === 'std') {
          const n = addFont(std.f.ref);
          body += `/${n} 1 Tf ${at(0, 0)} Tm ${std.f.encodeText(s.t).toString()} Tj\n`;
          x += [...s.t].reduce((a, c) => a + std.f.widthOfTextAtSize(c, 1000) / 1000 + e.cs, 0);
        } else {
          const F = await fonts.file(s.kind + (e.bold ? '-bold' : '')), n = addFont(F.f.ref), up = F.fk.unitsPerEm, run = F.fk.layout(s.t);
          body += `/${n} 1 Tf\n`;
          run.glyphs.forEach((g, i) => {
            const p = run.positions[i];
            if (g.id) body += `${at(p.xOffset / up, p.yOffset / up, e.italic)} Tm <${g.id.toString(16).padStart(4, '0')}> Tj\n`;
            else g.codePoints.forEach(c => missing.add(String.fromCodePoint(c)));
            x += p.xAdvance / up + (p.xAdvance ? e.cs : 0);
          });
        }
      }
      wide = Math.max(wide, x);
    }
    const c = [1, 3, 5].map(i => num(parseInt(e.color.slice(i, i + 2), 16) / 255)).join(' ');
    return { w: wide, body: `BT 0 Tr 0 Ts 100 Tz 0 Tw ${num(e.cs)} Tc ${c} rg\n${body}ET\n` };
  }
  const rgb = h => [1, 3, 5].map(i => num(parseInt(h.slice(i, i + 2), 16) / 255)).join(' ');

  // apply edits to a pdf-lib page; edits: text {ops,M,...} and rect {x,y,w,h,color}
  async function apply(doc, page, edits, fonts) {
    const { PDFName, PDFRawStream } = L(), ctx = doc.context, missing = new Set();
    const st = { k: 0, kill: new Map(), want: new Set(), fonts: {} };
    for (const e of edits) for (const [k, n] of e.ops || []) { if (!e.cover) st.kill.set(k, n); st.want.add(k); }
    const r = rewrite(ctx, pageBytes(page), page.node.Resources(), st), res = cloneRes(r.res, ctx), fd = res.lookup(PDFName.of('Font'));
    const names = new Map(); let n = 0;
    const addFont = ref => { if (!names.has(ref)) { let id; do id = 'EdT' + n++; while (fd.has(PDFName.of(id))); fd.set(PDFName.of(id), ref); names.set(ref, id); } return names.get(ref); };
    let body = '';
    for (const e of edits) {
      if (e.type === 'rect') { body += `${rgb(e.color)} rg ${num(e.x)} ${num(e.y)} ${num(e.w)} ${num(e.h)} re f\n`; continue; }
      if (e.cover) {                   // scanned or unusual page: paint the paper colour over the old line
        const q = [[-0.05, -0.27], [e.w0 + 0.05, -0.27], [e.w0 + 0.05, 0.95], [-0.05, 0.95]].map(([x, y]) => { const m = mul(e.M0, [1,0,0,1,x,y]); return num(m[4]) + ' ' + num(m[5]); });
        body += `${rgb(e.bg || '#ffffff')} rg ${q[0]} m ${q[1]} l ${q[2]} l ${q[3]} l h f\n`;
      }
      if (e.text.trim()) { const t = await writeText(e, fonts, addFont, e.ops.length ? st.fonts[(e.main ?? e.ops[0][0])] : null, missing); e.w = t.w; body += t.body; }
    }
    const all = [bin('q\n'), r.bytes, bin(`\nQ\nq\n${body}Q\n`)], buf = new Uint8Array(all.reduce((a, p) => a + p.length, 0)); let o = 0;
    for (const p of all) { buf.set(p, o); o += p.length; }
    page.node.set(PDFName.of('Contents'), ctx.register(ctx.flateStream(buf)));
    page.node.set(PDFName.of('Resources'), res);
    return missing;
  }

  return { read, countOps, apply, fontSet, fontInfo, mul };
})();
