{
const $ = id => document.getElementById(id), view = $('view');
const HINT = { edit: 'Click a line to change it. Drag to move it.', add: 'Click where the new text should go.', rect: 'Drag over the area to cover.' };
const CSSF = { sans: 'Helvetica,Arial,"Noto Sans Devanagari",sans-serif', serif: '"Times New Roman",Times,serif', mono: '"Courier New",Courier,monospace' };
let doc = null;          // {name, bytes, js, lib, pages:[...], sample}
let state = { edits: [], pages: {} }, past = [], future = [];
let tool = 'edit', zoom = 1, cur = null, seq = 1, busy = 0;
const inv = m => { const d = m[0]*m[3]-m[1]*m[2]; return [m[3]/d, -m[1]/d, -m[2]/d, m[0]/d, (m[2]*m[5]-m[3]*m[4])/d, (m[1]*m[4]-m[0]*m[5])/d]; };
const mul = Engine.mul, pt = (m, x, y) => [m[0]*x+m[2]*y+m[4], m[1]*x+m[3]*y+m[5]];

let msgT;
function say(t, ms = 5000) { $('msg').textContent = t; $('msg').hidden = !t; clearTimeout(msgT); if (t && ms) msgT = setTimeout(() => $('msg').hidden = true, ms); }

/* ---------- remember the open file in this browser only ---------- */
const idb = () => new Promise((ok, no) => { const r = indexedDB.open('pdf-text-editor', 1); r.onupgradeneeded = () => r.result.createObjectStore('s'); r.onsuccess = () => ok(r.result); r.onerror = no; });
async function keep(k, v) { try { const d = await idb(); d.transaction('s', 'readwrite').objectStore('s').put(v, k); } catch {} }
async function recall(k) { try { const d = await idb(); return await new Promise(r => { const q = d.transaction('s').objectStore('s').get(k); q.onsuccess = () => r(q.result); q.onerror = () => r(null); }); } catch { return null; } }

/* ---------- history ---------- */
function commit(fn, pages) {
  const before = JSON.stringify(state); fn();
  if (JSON.stringify(state) === before) return;
  past.push(before); future = []; after(pages);
}
function after(pages) {
  buttons(); keep('state', JSON.stringify(state));
  doc.pages.forEach(p => { if (!pages || pages.includes(p.i)) { frame(p); refresh(p); } });
}
function step(from, to) { if (!from.length) return; close(false); to.push(JSON.stringify(state)); state = JSON.parse(from.pop()); after(); }
function buttons() { $('undo').disabled = !past.length; $('redo').disabled = !future.length; $('save').disabled = !doc; $('zfit').textContent = Math.round(zoom * 100) + '%'; }
const editsOf = i => state.edits.filter(e => e.page === i);

/* ---------- opening ---------- */
async function open(bytes, name, saved, sample) {
  close(false); say('Opening ' + name + '…', 0);
  let js, lib;
  try { js = await pdfjsLib.getDocument({ data: bytes.slice(), isEvalSupported: false }).promise; }
  catch (e) { say(e.name === 'PasswordException' ? 'This PDF needs a password. Save a copy without the password, then open that.' : 'This file could not be read as a PDF. Try another copy.', 9000); return false; }
  try { lib = await PDFLib.PDFDocument.load(bytes.slice(), { updateMetadata: false }); }
  catch (e) { say(/encrypt/i.test(e.message) ? 'This PDF is locked against changes. Save an unlocked copy, then open that.' : 'This PDF is damaged and cannot be edited.', 9000); return false; }
  if (doc) { io.disconnect(); doc.js.destroy(); }
  for (const k in Engine.fontInfo) delete Engine.fontInfo[k];
  doc = { name, bytes, js, lib, pages: [] }; past = []; future = []; state = saved || { edits: [], pages: {} };
  seq = 1 + Math.max(0, ...state.edits.map(e => +e.id.slice(1) || 0));
  $('name').textContent = name + (sample ? ' (sample file)' : ''); view.replaceChildren();
  const first = await js.getPage(1), fv = first.getViewport({ scale: 1 });
  for (let i = 0; i < js.numPages; i++) {
    const el = document.createElement('section'); el.className = 'pg'; el.dataset.i = i;
    el.innerHTML = `<div class="cap"><span>Page ${i + 1} of ${js.numPages}</span><span class="sp"></span><button data-a="rot" aria-label="Rotate page ${i + 1}">Rotate</button><button data-a="del">Delete page</button></div><div class="note" hidden></div><div class="sheet"><canvas></canvas><div class="lay"></div></div>`;
    view.append(el);
    const p = { i, el, sheet: el.querySelector('.sheet'), lay: el.querySelector('.lay'), base: [fv.width, fv.height], ver: 0 };
    doc.pages.push(p);
  }
  fit(); doc.pages.forEach(p => { frame(p); io.observe(p.el); });
  view.scrollTop = 0; buttons(); say('');
  if (!sample) { keep('file', { name, bytes }); keep('state', JSON.stringify(state)); }
  return true;
}
function fit() { const w = Math.max(...doc.pages.slice(0, 1).map(p => rotOf(p) % 180 ? p.base[1] : p.base[0])); zoom = Math.max(.3, Math.min(1.6, (view.clientWidth - 32) / w)); }
const rotOf = p => (state.pages[p.i]?.rot || 0);
function frame(p) {
  const r = rotOf(p) % 180, [w, h] = r ? [p.base[1], p.base[0]] : p.base, gone = !!state.pages[p.i]?.del;
  p.sheet.style.width = w * zoom + 'px'; p.sheet.style.height = h * zoom + 'px';
  p.el.classList.toggle('gone', gone); p.el.querySelector('[data-a=del]').textContent = gone ? 'Restore page' : 'Delete page'; p.el.querySelector('[data-a=rot]').hidden = gone;
}
const io = new IntersectionObserver(es => es.forEach(x => {
  const p = doc?.pages[x.target.dataset.i]; if (!p || p.el !== x.target) return;
  p.near = x.isIntersecting; if (p.near) refresh(p); else { p.ver++; const c = p.sheet.querySelector('canvas'); c.width = c.height = 0; p.lay.replaceChildren(); if (cur?.p === p) close(true); }
}), { root: view, rootMargin: '900px 0px' });

/* ---------- drawing a page ---------- */
async function prepare(p) {
  p.page ||= await p.d.js.getPage(p.i + 1);
  const v = p.page.getViewport({ scale: 1 });
  if (v.width !== p.base[0] || v.height !== p.base[1]) { p.base = [v.width, v.height]; frame(p); }
  if (!p.data) {
    p.data = await Engine.read(p.page);
    p.exact = Engine.countOps(p.d.lib.getPage(p.i)) === p.data.count;
    const n = p.el.querySelector('.note');
    if (!p.data.lines.length) { n.hidden = false; n.textContent = 'No editable text on this page. It may be a scanned picture. Use Cover to hide old words, then Add text on top.'; }
  }
}
async function buildPage(p) {
  const out = await PDFLib.PDFDocument.create(), [pg] = await out.copyPages(p.d.lib, [p.i]); out.addPage(pg);
  const missing = await Engine.apply(out, pg, editsOf(p.i), await Engine.fontSet(out));
  if (missing.size) say('These characters have no matching font and were left out: ' + [...missing].join(' '), 8000);
  return pdfjsLib.getDocument({ data: await out.save(), isEvalSupported: false }).promise;
}
async function refresh(p) {
  if (!p.near || state.pages[p.i]?.del) return;
  const ver = ++p.ver, d = doc; p.d = d; busy++;
  let tmp = null;
  try {
    await prepare(p); if (ver !== p.ver || d !== doc) return;
    let page = p.page;
    if (editsOf(p.i).length) { tmp = await buildPage(p); page = await tmp.getPage(1); }
    if (ver !== p.ver) return;
    const dpr = Math.min(devicePixelRatio || 1, 2.5), vp = page.getViewport({ scale: zoom * dpr, rotation: (page.rotate + rotOf(p)) % 360 });
    const k = Math.min(1, Math.sqrt(16e6 / (vp.width * vp.height))), v2 = vp.clone({ scale: zoom * dpr * k });
    const c = document.createElement('canvas'); c.width = Math.round(v2.width); c.height = Math.round(v2.height);
    await page.render({ canvasContext: c.getContext('2d', { willReadFrequently: true }), viewport: v2 }).promise;
    if (ver !== p.ver) return;
    p.sheet.querySelector('canvas').replaceWith(c); p.px = c.width / parseFloat(p.sheet.style.width);
    p.vt = p.page.getViewport({ scale: zoom, rotation: (p.page.rotate + rotOf(p)) % 360 }).transform;
    boxes(p);
  } catch (e) { if (ver === p.ver) { console.error(e); say('Page ' + (p.i + 1) + ' could not be drawn: ' + e.message, 8000); } }
  finally { tmp?.destroy(); busy--; }
}
// place an element whose local px space is em units * s, baseline at y=0
function place(el, p, M, s, dy) {
  const m = mul(p.vt, M); el.style.transform = `matrix(${m[0]/s},${m[1]/s},${-m[2]/s},${-m[3]/s},${m[4] - dy * -m[2]},${m[5] - dy * -m[3]})`;
}
const pxSize = (p, M) => { const m = mul(p.vt, M); return Math.hypot(m[2], m[3]); };
function boxes(p) {
  p.lay.replaceChildren(); const mine = editsOf(p.i), used = new Set(mine.map(e => e.line));
  const add = (item, isEdit) => {
    const b = document.createElement('div'); b.className = 't' + (isEdit ? ' ed' : ''); b.tabIndex = 0; b.setAttribute('role', 'button');
    if (item.type === 'rect') {
      const a = pt(p.vt, item.x, item.y), z = pt(p.vt, item.x + item.w, item.y + item.h);
      Object.assign(b.style, { left: Math.min(a[0], z[0]) + 'px', top: Math.min(a[1], z[1]) + 'px', width: Math.abs(a[0]-z[0]) + 'px', height: Math.abs(a[1]-z[1]) + 'px', cursor: 'pointer' });
      b.setAttribute('aria-label', 'Covered area');
    } else {
      const s = pxSize(p, item.M), n = item.text.split('\n').length;
      b.style.width = Math.max(item.w, .4) * s + 'px'; b.style.height = (n * 1.2) * s + 'px'; place(b, p, item.M, s, .95); b.setAttribute('aria-label', 'Edit: ' + item.text.slice(0, 120));
    }
    b._item = item; b._edit = isEdit; p.lay.append(b);
  };
  mine.filter(e => e.type === 'rect').forEach(e => add(e, true));
  p.data.lines.filter(l => !used.has(l.id)).forEach(l => add(l, false));
  mine.filter(e => e.type !== 'rect' && e.text.trim()).forEach(e => add(e, true));
}

/* ---------- editing ---------- */
function paper(p, box) {               // commonest colour around a box: the paper behind the words
  try {
    const c = p.sheet.querySelector('canvas'), r = box.getBoundingClientRect(), s = p.sheet.getBoundingClientRect(), k = p.px, g = c.getContext('2d');
    const x = Math.max(0, Math.floor((r.left - s.left - 2) * k)), y = Math.max(0, Math.floor((r.top - s.top - 1) * k)), w = Math.min(c.width - x, Math.ceil((r.width + 4) * k)), h = Math.min(c.height - y, Math.ceil((r.height + 2) * k));
    const d = g.getImageData(x, y, w, h).data, m = new Map(); let best = '255,255,255', n = 0;
    for (let i = 0; i < d.length; i += 4) { const q = d[i] + ',' + d[i+1] + ',' + d[i+2], v = (m.get(q) || 0) + 1; m.set(q, v); if (v > n) { n = v; best = q; } }
    return '#' + best.split(',').map(v => (+v).toString(16).padStart(2, '0')).join('');
  } catch { return '#ffffff'; }
}
function fromLine(p, l) {
  const f = Engine.fontInfo[l.font] || {};
  return { id: 'E' + seq++, page: p.i, type: 'text', line: l.id, ops: l.ops, main: l.main, M: l.M.slice(), M0: l.M.slice(), w0: l.w, w: l.w, text: l.text, text0: l.text, src: l.font, fam: 'orig', bold: !!f.bold, italic: !!f.italic, color: l.color, cs: l.cs, cover: l.ghost || !p.exact, bg: '#ffffff' };
}
const sizeOf = M => Math.hypot(M[2], M[3]);
function begin(p, item, isEdit, box) {
  if (cur) close(true);
  const e = isEdit ? structuredClone(item) : item.id[0] === 'L' ? fromLine(p, item) : item;
  cur = { p, e, isNew: !isEdit, start: JSON.stringify(e) };
  if (e.type !== 'rect') {
    const bg = box ? paper(p, box) : '#ffffff'; if (box && !isEdit) { e.bg = bg; cur.start = JSON.stringify(e); }
    if (box) box.style.visibility = 'hidden';
    const t = cur.ta = document.createElement('textarea'); t.id = 'line'; t.setAttribute('aria-label', 'Text'); t.spellcheck = false; t.value = e.text; t.wrap = 'off';
    const lum = [1,3,5].map(i => parseInt(e.color.slice(i, i+2), 16)).reduce((a, b) => a + b) / 3;
    t.style.background = box ? bg : lum > 170 ? '#10262e' : '#ffffff';
    p.sheet.append(t); t.oninput = () => { e.text = t.value; layout(); };
    t.onkeydown = ev => { ev.stopPropagation(); if (ev.key === 'Escape') close(false); else if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing && e.ops.length) { ev.preventDefault(); close(true); } };
    layout(); t.focus({ preventScroll: true }); if (box) t.setSelectionRange(t.value.length, t.value.length);
  } else box.style.outline = '2px solid #cf2233';
  $('fmt').hidden = false; for (const i of ['fam', 'size', 'bold', 'ital']) $(i).hidden = e.type === 'rect';
  $('fam').options[0].hidden = !e.ops?.length; $('fam').value = e.fam || 'sans'; $('size').value = e.M ? +sizeOf(e.M).toFixed(1) : 12; $('color').value = e.color; press();
}
function press() { $('bold').setAttribute('aria-pressed', !!cur.e.bold); $('ital').setAttribute('aria-pressed', !!cur.e.italic); }
function layout() {
  const { e, p, ta } = cur; if (!ta) return;
  const s = pxSize(p, e.M), f = Engine.fontInfo[e.src], fam = e.fam === 'orig' ? (f?.mono ? 'mono' : f?.serif ? 'serif' : 'sans') : e.fam;
  Object.assign(ta.style, { fontSize: s + 'px', fontFamily: CSSF[fam], fontWeight: e.bold ? 700 : 400, fontStyle: e.italic ? 'italic' : 'normal', color: e.color, caretColor: '#cf2233', width: '10px', height: '10px' });
  ta.style.width = Math.max(ta.scrollWidth + 4, s * 3, e.ops.length ? e.w0 * s : 0) + 'px'; ta.style.height = e.text.split('\n').length * 1.2 * s + 'px';
  place(ta, p, e.M, s, .95);
}
function close(ok) {
  if (!cur) return; const { p, e, isNew, start, ta } = cur; cur = null; ta?.remove(); $('fmt').hidden = true;
  if (!ok || JSON.stringify(e) === start) { if (p.data && p.vt) boxes(p); return; }
  put(p, e, isNew);
}
function put(p, e, isNew) {
  const plain = e.ops?.length && e.text === e.text0 && e.fam === 'orig' && JSON.stringify(e.M) === JSON.stringify(e.M0) && e.color === (p.data.lines.find(l => l.id === e.line)?.color) && !e.styled;
  if (p.vt) boxes(p);
  commit(() => {
    const i = state.edits.findIndex(x => x.id === e.id);
    if (plain || (e.type === 'text' && !e.ops.length && !e.text.trim())) { if (i >= 0) state.edits.splice(i, 1); }
    else if (i >= 0) state.edits[i] = e; else state.edits.push(e);
  }, [p.i]);
}
function restyle(fn) { if (!cur) return; fn(cur.e); layout(); press(); $('fam').value = cur.e.fam || 'sans'; }
$('fam').onchange = ev => restyle(e => e.fam = ev.target.value);
$('size').oninput = ev => { const v = +ev.target.value; if (v >= 2 && v <= 300) restyle(e => { const k = v / sizeOf(e.M); if (Math.abs(k - 1) > .004) e.M = e.M.map((n, i) => i < 4 ? n * k : n); }); };
$('color').oninput = ev => restyle(e => e.color = ev.target.value);
const toggle = k => restyle(e => { e[k] = !e[k]; e.styled = 1; if (e.fam === 'orig') { const f = Engine.fontInfo[e.src]; e.fam = f?.mono ? 'mono' : f?.serif ? 'serif' : 'sans'; } });
$('bold').onclick = () => toggle('bold'); $('ital').onclick = () => toggle('italic');
$('done').onclick = () => close(true); $('cancel').onclick = () => close(false);
$('del').onclick = () => {
  const { e, p, isNew } = cur;
  if (e.ops?.length) { e.text = ''; close(true); }
  else { cur = null; $('fmt').hidden = true; p.sheet.querySelector('textarea')?.remove(); if (isNew) boxes(p); else commit(() => state.edits = state.edits.filter(x => x.id !== e.id), [p.i]); }
};
document.addEventListener('pointerdown', ev => { if (cur && !ev.target.closest('#fmt,textarea')) close(true); }, true);

/* ---------- pointer work on pages ---------- */
const pageAt = t => { const s = t.closest?.('.pg'); return s && doc.pages[s.dataset.i]; };
view.addEventListener('pointerdown', ev => {
  const p = pageAt(ev.target); if (!p?.vt || ev.button || ev.target.tagName === 'TEXTAREA' || !ev.target.closest('.sheet')) return;
  const r = p.sheet.getBoundingClientRect(), x0 = ev.clientX - r.left, y0 = ev.clientY - r.top, iv = inv(p.vt);
  let mv, up, box = ev.target.closest('.t');
  if (tool === 'add') {
    ev.preventDefault(); const o = pt(iv, x0, y0), s = 14 , ax = pt(iv, x0 + 1, y0), ay = pt(iv, x0, y0 - 1), k = s * zoom;
    const M = [(ax[0]-o[0])*k, (ax[1]-o[1])*k, (ay[0]-o[0])*k, (ay[1]-o[1])*k, o[0], o[1]];
    setTool('edit'); begin(p, { id: 'E' + seq++, page: p.i, type: 'text', line: null, ops: [], M, text: '', fam: 'sans', bold: false, italic: false, color: '#000000', cs: 0, w: 1 }, false, null); return;
  }
  if (tool === 'rect') {
    ev.preventDefault(); const d = document.createElement('div'); d.className = 'draw'; p.sheet.append(d); let x1 = x0, y1 = y0;
    mv = m => { x1 = m.clientX - r.left; y1 = m.clientY - r.top; Object.assign(d.style, { left: Math.min(x0,x1) + 'px', top: Math.min(y0,y1) + 'px', width: Math.abs(x1-x0) + 'px', height: Math.abs(y1-y0) + 'px' }); };
    up = () => { const bg = paper(p, d); d.remove(); if (Math.abs(x1-x0) < 4 || Math.abs(y1-y0) < 4) return; const a = pt(iv, x0, y0), z = pt(iv, x1, y1);
      put(p, { id: 'E' + seq++, page: p.i, type: 'rect', x: Math.min(a[0],z[0]), y: Math.min(a[1],z[1]), w: Math.abs(a[0]-z[0]), h: Math.abs(a[1]-z[1]), color: bg }, true); };
  } else {
    if (!box) return; const base = box.style.transform; let dx = 0, dy = 0, moved = false; const touch = ev.pointerType === 'touch';
    mv = m => { dx = m.clientX - ev.clientX; dy = m.clientY - ev.clientY; if (!touch && !moved && Math.hypot(dx, dy) > 4) moved = true; if (moved) box.style.transform = `translate(${dx}px,${dy}px) ${base}`; };
    up = m => {
      if (m.type === 'pointercancel') { box.style.transform = base; return; }
      if (!moved) { if (!touch || Math.hypot(dx, dy) < 10) begin(p, box._item, box._edit, box); return; }
      const a = pt(iv, 0, 0), z = pt(iv, dx, dy), ex = z[0] - a[0], ey = z[1] - a[1], e = box._edit ? structuredClone(box._item) : fromLine(p, box._item);
      if (!box._edit) { box.style.transform = base; e.bg = paper(p, box); }
      if (e.type === 'rect') { e.x += ex; e.y += ey; } else { e.M[4] += ex; e.M[5] += ey; } put(p, e, !box._edit);
    };
    if (!touch) ev.preventDefault();
  }
  const end = m => { removeEventListener('pointermove', mv); removeEventListener('pointerup', end); removeEventListener('pointercancel', end); up(m); };
  addEventListener('pointermove', mv); addEventListener('pointerup', end); addEventListener('pointercancel', end);
});
view.addEventListener('keydown', ev => { const b = ev.target.closest?.('.t'); if (b && (ev.key === 'Enter' || ev.key === ' ')) { ev.preventDefault(); begin(pageAt(b), b._item, b._edit, b); } });
view.addEventListener('click', ev => {
  const a = ev.target.closest('[data-a]')?.dataset.a, p = a && pageAt(ev.target); if (!p) return;
  if (a === 'del' && !state.pages[p.i]?.del && doc.pages.filter(q => !state.pages[q.i]?.del).length === 1) return say('A PDF needs at least one page.');
  commit(() => { const s = state.pages[p.i] ||= {}; if (a === 'del') s.del = !s.del; else s.rot = ((s.rot || 0) + 90) % 360; }, [p.i]);
});

/* ---------- toolbar ---------- */
function setTool(t) { tool = t; view.className = t; document.querySelectorAll('[data-tool]').forEach(b => b.setAttribute('aria-pressed', b.dataset.tool === t)); $('hint').textContent = HINT[t]; }
document.querySelectorAll('[data-tool]').forEach(b => b.onclick = () => setTool(b.dataset.tool));
$('undo').onclick = () => step(past, future); $('redo').onclick = () => step(future, past);
function setZoom(z) { if (!doc) return; const f = view.scrollTop / view.scrollHeight; zoom = Math.max(.3, Math.min(4, z)); buttons(); doc.pages.forEach(p => { frame(p); refresh(p); }); view.scrollTop = f * view.scrollHeight; }
$('zin').onclick = () => setZoom(zoom * 1.25); $('zout').onclick = () => setZoom(zoom / 1.25); $('zfit').onclick = () => { if (doc) { fit(); setZoom(zoom); } };
addEventListener('keydown', ev => {
  if (!(ev.ctrlKey || ev.metaKey) || /INPUT|TEXTAREA|SELECT/.test(ev.target.tagName)) return; const k = ev.key.toLowerCase();
  if (k === 'z') { ev.preventDefault(); ev.shiftKey ? step(future, past) : step(past, future); } else if (k === 'y') { ev.preventDefault(); step(future, past); }
});
async function take(f) {
  if (!f) return; if (f.type !== 'application/pdf' && !/\.pdf$/i.test(f.name)) return say('Choose a PDF file.');
  await open(new Uint8Array(await f.arrayBuffer()), f.name);
}
$('file').onchange = ev => { take(ev.target.files[0]); ev.target.value = ''; };
$('open').onkeydown = ev => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); $('file').click(); } };
addEventListener('dragover', ev => { ev.preventDefault(); document.body.classList.add('drop'); });
addEventListener('dragleave', ev => { if (!ev.relatedTarget) document.body.classList.remove('drop'); });
addEventListener('drop', ev => { ev.preventDefault(); document.body.classList.remove('drop'); take(ev.dataTransfer.files[0]); });

/* ---------- download ---------- */
async function build() {
  const out = await PDFLib.PDFDocument.load(doc.bytes.slice(), { updateMetadata: false }), fonts = await Engine.fontSet(out), pages = out.getPages();
  for (const p of doc.pages) {
    const s = state.pages[p.i] || {}, es = editsOf(p.i); if (s.del) continue;
    if (es.length) {
      p.d = doc; await prepare(p); await Engine.apply(out, pages[p.i], es, fonts);
    }
    if (s.rot) pages[p.i].setRotation(PDFLib.degrees((pages[p.i].getRotation().angle + s.rot) % 360));
  }
  for (let i = pages.length - 1; i >= 0; i--) if (state.pages[i]?.del) out.removePage(i);
  return out.save();
}
let dl = window.claude?.use ? window.claude.use('downloads').catch(() => null) : null;
$('save').onclick = async () => {
  close(true); $('save').disabled = true; say('Preparing your PDF…', 0);
  try {
    const data = new Blob([await build()], { type: 'application/pdf' }), filename = doc.name.replace(/\.pdf$/i, '') + '-edited.pdf';
    if (dl) { const d = await dl; if (!d) { say('Downloads are not available in this view. Open the page on claude.ai while signed in.', 9000); return; } await d.save({ filename, data }); }
    else { const a = document.createElement('a'); a.href = URL.createObjectURL(data); a.download = filename; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 60000); }
    say('Saved as ' + filename);
  } catch (e) {
    say(e?.code === 'declined' ? 'Download cancelled. Your edits are still here.' : e?.code === 'rate_limited' ? 'Please wait a moment, then try again.' : e?.code === 'host_unavailable' ? 'This app cannot save files. Open the page in a browser.' : 'The PDF could not be saved: ' + (e?.message || 'unknown error'), 9000);
  } finally { $('save').disabled = false; }
};

/* ---------- sample ---------- */
async function sample() {
  const { PDFDocument, StandardFonts, rgb } = PDFLib, d = await PDFDocument.create(), pg = d.addPage([595, 560]);
  const R = await d.embedFont(StandardFonts.Helvetica), B = await d.embedFont(StandardFonts.HelveticaBold), ink = rgb(.1, .15, .2), red = rgb(.81, .13, .2);
  const t = (s, x, y, size = 12, font = R, color = ink) => pg.drawText(s, { x, y, size, font, color });
  pg.drawRectangle({ x: 0, y: 450, width: 595, height: 110, color: red });
  t('Community pottery class', 48, 505, 28, B, rgb(1, 1, 1)); t('Eight Saturday mornings at the clay studio', 48, 478, 14, R, rgb(1, 1, 1));
  t('Click this line and type something new.', 48, 412, 16, B); t('The old words are removed from the PDF, and yours take their place.', 48, 388);
  t('Drag a line to move it. Use Add text for a line that is not there yet.', 48, 370);
  pg.drawRectangle({ x: 48, y: 210, width: 499, height: 126, color: rgb(.9, .96, .98) });
  [['Week', 'What we make', 'Bring'], ['1', 'Pinch pots and thumb cups', 'Apron'], ['2', 'Slab plates with leaf prints', 'Three leaves'], ['3', 'First bowls on the wheel', 'Old towel']].forEach((r, i) => r.forEach((s, j) => t(s, [64, 130, 400][j], 310 - i * 28, 13, i ? R : B)));
  t('Open your own file with the Open PDF button, or drop it on this page.', 48, 160); t('Your file stays in this browser and is not uploaded anywhere.', 48, 142);
  return d.save();
}
/* ---------- start ---------- */
(async () => {
  setTool('edit'); buttons();
  if (!window.pdfjsLib || !window.PDFLib) { $('name').textContent = 'Not ready'; return say('The PDF tools did not load. Check your connection and reload the page.', 0); }
  pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
  const f = await recall('file'); let s = null; try { s = JSON.parse(await recall('state')); } catch {}
  if (doc) return;
  if (!(f?.bytes && await open(f.bytes, f.name, s))) await open(await sample(), 'Pottery class.pdf', null, true);
})();
window.__pdf = { get idle() { return !busy && !!doc; }, build };
}
