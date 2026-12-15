// শ্রুতি — মূল অ্যাপ
import { t, num, langName, locale, setUI, ui, UI_LANGS, VIDEO_LANGS, applyStatic } from './i18n.js';
const $ = s => document.querySelector(s);
const NLLB = { ar: 'arb_Arab', bn: 'ben_Beng', en: 'eng_Latn', ur: 'urd_Arab', fa: 'pes_Arab', hi: 'hin_Deva', tr: 'tur_Latn', fr: 'fra_Latn', zh: 'zho_Hans', ja: 'jpn_Jpan' };
const MODELS = [
  ['onnx-community/whisper-tiny', 'm_tiny'], ['onnx-community/whisper-base', 'm_base'],
  ['onnx-community/whisper-small', 'm_small'], ['onnx-community/whisper-large-v3-turbo', 'm_turbo'],
];
const bnNum = num;

// ---------- সংরক্ষণ (IndexedDB) ----------
const DB = (() => {
  let p;
  // সংস্করণ ২: লেখা ('p') আর ভিডিও ('m') আলাদা — ভিডিও একবারই লেখা হয়, লেখা বারবার সংরক্ষণে ফোন ভারী হয় না
  const open = () => p || (p = new Promise((res, rej) => {
    const r = indexedDB.open('shruti', 2);
    r.onupgradeneeded = e => {
      const db = r.result, tx = r.transaction;
      if (!db.objectStoreNames.contains('p')) db.createObjectStore('p', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('m')) db.createObjectStore('m', { keyPath: 'id' });
      if (e.oldVersion >= 1) {                 // আগের সংরক্ষিত কাজ থেকে ভিডিও আলাদা করা
        const ps = tx.objectStore('p'), ms = tx.objectStore('m');
        ps.openCursor().onsuccess = ev => {
          const c = ev.target.result; if (!c) return;
          const v = c.value;
          if (v.media) { ms.put({ id: v.id, blob: v.media }); v.media = null; v.hasMedia = true; c.update(v); }
          c.continue();
        };
      }
    };
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  }));
  const tx = async (store, mode, fn) => {
    const db = await open();
    return new Promise((res, rej) => {
      const t = db.transaction(store, mode), r = fn(t.objectStore(store));
      t.oncomplete = () => res(r?.result); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
    });
  };
  return {
    put: o => tx('p', 'readwrite', s => s.put({ ...o, media: null })),
    del: id => Promise.all([tx('p', 'readwrite', s => s.delete(id)), tx('m', 'readwrite', s => s.delete(id))]),
    all: () => tx('p', 'readonly', s => s.getAll()),
    putMedia: (id, blob) => tx('m', 'readwrite', s => s.put({ id, blob })),
    getMedia: id => tx('m', 'readonly', s => s.get(id)).then(r => r?.blob || null),
  };
})();
const pref = {
  get(k, d) { try { const v = localStorage.getItem('shruti.' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('shruti.' + k, JSON.stringify(v)); } catch {} },
};

// ---------- অবস্থা ----------
let cur = null, busy = '', loopIdx = -1, activeIdx = -1, startedAt = 0, mediaURL = '', trackURL = '';
const dl = new Map();

// ---------- ফর্ম পূরণ ----------
const fill = (sel, arr, val) => { const keep = val ?? sel.value; sel.innerHTML = ''; for (const [v, x] of arr) sel.add(new Option(x, v)); if (keep != null && keep !== '') sel.value = keep; else if (val === '') sel.value = ''; };
const langOpts = (withAuto = true) => VIDEO_LANGS.filter(c => withAuto || c).map(c => [c, langName(c)]);
const modelOpts = () => MODELS.map(([id, k]) => [id, t(k)]);
fill($('#lang'), langOpts(), pref.get('lang', ''));
fill($('#model'), modelOpts(), pref.get('model', 'onnx-community/whisper-small'));
$('#task').value = pref.get('task', 'transcribe');
$('#gpu').checked = pref.get('gpu', true);
const fs = () => document.documentElement.style.setProperty('--fs', pref.get('fs', 18) + 'px'); fs();
for (const id of ['lang', 'model', 'task']) $('#' + id).onchange = e => pref.set(id, e.target.value);
$('#gpu').onchange = e => pref.set('gpu', e.target.checked);
for (const id of ['autoTxt']) { $('#' + id).checked = pref.get(id, true); $('#' + id).onchange = e => pref.set(id, e.target.checked); }
$('#title').oninput = e => { if (!cur) return; cur.title = e.target.value; saveSoon(); };
$('#fsm').onclick = () => { pref.set('fs', Math.max(13, pref.get('fs', 18) - 2)); fs(); };
$('#fsp').onclick = () => { pref.set('fs', Math.min(34, pref.get('fs', 18) + 2)); fs(); };

// ---------- worker ----------
const worker = new Worker('worker.js', { type: 'module' });
worker.onmessage = ({ data: m }) => handlers[m.type]?.(m);
worker.onerror = e => { e.preventDefault?.(); setStatus(t('err_worker')); endBusy(); };

const setStatus = t => { $('#status').textContent = t; };
const setProg = f => { $('#prog').style.width = Math.round(Math.min(1, Math.max(0, f)) * 100) + '%'; };
function beginBusy(kind) {
  busy = kind; dl.clear();
  $('#go').disabled = true; $('#trBtn').disabled = true; $('#stop').hidden = false; setProg(0);
}
function endBusy() {
  busy = '';
  $('#go').disabled = !cur?.media; $('#stop').hidden = true; refreshButtons();
}

let fromCache = false;
const handlers = {
  loading: m => {
    fromCache = !!m.cached;
    setStatus(t(fromCache ? 'st_cache_open' : m.kind === 'mt' ? 'st_mt_prep' : 'st_asr_prep'));
  },
  dl: m => {
    dl.set(m.file, { l: m.loaded || 0, t: m.total || 0 });
    let l = 0, t = 0; for (const v of dl.values()) { l += v.l; t += v.t; }
    if (!t) return;
    setProg(l / t);
    const mb = `${bnNum((l / 1048576).toFixed(0))} / ${bnNum((t / 1048576).toFixed(0))} MB`;
    setStatus(t(fromCache ? 'st_cache_load' : 'st_dl', { mb }));
  },
  device: m => { $('#dev').innerHTML = ''; const b = document.createElement('span'); b.className = 'badge'; b.textContent = t(m.gpu ? 'gpu_on' : 'cpu_on'); $('#dev').append(b); },
  ready: () => { setProg(0); startedAt = performance.now(); setStatus(t(busy === 'tr' ? 'st_tr_run' : 'st_listen')); },
  segments: m => {
    const off = cur.resumeOff || 0;
    cur.segs.push(...m.segs.map(x => ({ ...x, start: x.start + off, end: x.end + off })));
    cur.partial = true; saveSoon();            // প্রতিটি অংশের পরই সংরক্ষণ — মাঝপথে বন্ধ হলেও হারাবে না
    const f = m.done / m.total; setProg(f);
    const el = (performance.now() - startedAt) / 1000, left = f > 0.02 ? el / f - el : 0;
    setStatus(qTag() + t('st_writing', { p: bnNum(Math.round(f * 100)) }) + (left > 5 ? t('st_left', { t: fmtDur(left) }) : ''));
    render(); refreshTrack();
  },
  done: () => {
    cur.partial = false; delete cur.resumeOff;
    markSaved(); setProg(1); save(); endBusy();
    if (queue.length) {               // সারির পরের ফাইল
      const auto = $('#autoTxt').checked && cur.segs.length;
      if (auto) { download(toTXT(true), t('suf_t') + '.txt', 'text/plain'); setTimeout(() => download(toTXT(false), t('suf_p') + '.txt', 'text/plain'), 700); }
      setTimeout(() => { loadFile(queue.shift()); startASR(); }, 1500);
      return;
    }
    const auto = $('#autoTxt').checked && cur.segs.length;
    if (auto) {
      download(toTXT(true), t('suf_t') + '.txt', 'text/plain');
      setTimeout(() => download(toTXT(false), t('suf_p') + '.txt', 'text/plain'), 700);
    }
    setStatus(qTag() + t('st_done', { n: bnNum(cur.segs.length) }) + (auto ? t('st_done_dl') : ''));
    qTotal = 0;
  },
  tr: m => {
    cur.segs[m.i].tr = m.text; setProg((m.i + 1) / m.total);
    setStatus(t('st_tr', { i: bnNum(m.i + 1), n: bnNum(m.total) }));
    const row = document.querySelector(`.seg[data-i="${m.i}"]`); if (row) row.replaceWith(rowFor(m.i));
  },
  trdone: () => { setProg(1); setStatus(t('st_tr_done')); save(); refreshTrack(); endBusy(); },
  cancelled: () => { queue = []; qTotal = 0; setStatus(t('st_cancel')); save(); endBusy(); },
  error: m => { setStatus(t('st_err', { m: m.message })); save(); endBusy(); },
};
$('#stop').onclick = () => { worker.postMessage({ type: 'cancel' }); setStatus(t('st_stopping')); };

// ---------- ফাইল নেওয়া ----------
const drop = $('#drop'), fileIn = $('#file');
drop.onclick = () => fileIn.click();
drop.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileIn.click(); } };
fileIn.onchange = () => { takeFiles([...fileIn.files]); fileIn.value = ''; };
drop.ondragover = e => { e.preventDefault(); drop.classList.add('over'); };
drop.ondragleave = () => drop.classList.remove('over');
drop.ondrop = e => { e.preventDefault(); drop.classList.remove('over'); takeFiles([...e.dataTransfer.files]); };
// একসাথে অনেক ফাইল: প্রথমটি খোলে, বাকিগুলো সারিতে থাকে; একটা শেষ হলে পরেরটা নিজে থেকে শুরু হয়
let queue = [], qTotal = 0;
function takeFiles(fs) {
  fs = fs.filter(f => /^(video|audio)\//.test(f.type) || /\.(mp4|mkv|webm|mov|avi|3gp|mp3|m4a|aac|opus|ogg|wav|flac|wma)$/i.test(f.name));
  if (!fs.length || busy) return;
  loadFile(fs[0]);
  queue = fs.slice(1); qTotal = fs.length;
  if (queue.length) setStatus(t('q_ready', { n: num(qTotal) }));
}
const qTag = () => qTotal > 1 ? t('q_tag', { i: num(qTotal - queue.length), n: num(qTotal) }) : '';

function loadFile(file) {
  if (busy) return;
  cur = { id: Date.now().toString(36), name: file.name || t('rec_name'), created: Date.now(), lang: $('#lang').value, segs: [], media: file, type: file.type };
  showMedia(); render(); refreshButtons();
  $('#go').disabled = false;
  setStatus(t(file.size > 500 * 1048576 ? 'st_big' : 'st_ready'));
}

function showMedia() {
  const v = $('#vid');
  if (mediaURL) URL.revokeObjectURL(mediaURL);
  mediaURL = cur.media ? URL.createObjectURL(cur.media) : '';
  if (mediaURL) v.src = mediaURL; else { v.pause(); v.removeAttribute('src'); v.load(); }
  v.hidden = !mediaURL;
  if (cur.youtube && !mediaURL) showYT(cur.youtube); else hideYT();
  $('#playCtl').hidden = !mediaURL && !cur.youtube;
  v.playbackRate = +$('#rate').value;
  $('#fname').hidden = false; $('#fname').textContent = cur.name;
  $('#titleBox').hidden = false; $('#title').value = titleOf();
  loopIdx = -1; activeIdx = -1;
}

// ---------- ইউটিউব লিংক ----------
const ytId = u => (String(u).match(/(?:youtu\.be\/|[?&]v=|\/shorts\/|\/live\/|\/embed\/)([\w-]{11})/) || [])[1] || '';
// GitHub Pages-এ থাকলে নোটবুকের Colab লিংক নিজে থেকেই তৈরি হয়
function colabURL() {
  const u = location.hostname.match(/^([\w-]+)\.github\.io$/), repo = location.pathname.split('/').filter(Boolean)[0];
  return u && repo ? `https://colab.research.google.com/github/${u[1]}/${repo}/blob/main/shruti_youtube.ipynb` : '';
}
const cURL = colabURL();
$('#colabGo').href = cURL || 'https://colab.research.google.com/';
$('#colabGo').onclick = async () => {
  const link = $('#ytUrl').value.trim();
  if (link) { try { await navigator.clipboard.writeText(link); } catch {} }
  setStatus((link ? t('st_link_copied') : '') + t(cURL ? 'st_colab' : 'st_colab_manual'));
};
$('#ytPreview').onclick = () => {
  if (busy) return;
  const link = $('#ytUrl').value.trim(), id = ytId(link);
  if (!id) { setStatus(t('st_bad_yt')); return; }
  cur = { id: 'yt-' + id + '-' + Date.now().toString(36), name: 'YouTube ' + id, created: Date.now(), lang: '', segs: [], media: null, youtube: id, url: link };
  showMedia(); render(); refreshButtons(); $('#go').disabled = true;
  setStatus(t('st_yt_view'));
};

// .shruti.json (Colab, সার্ভার বা অ্যাপের নিজের) থেকে অ্যাপের কাজ তৈরি
function projectFromData(d, fname = '') {
  if (!d || !Array.isArray(d.segs)) throw new Error('bad');
  const f = { name: fname };
  return {
      id: d.youtube ? 'yt-' + d.youtube : Date.now().toString(36),
      name: String(d.name || d.title || f.name), title: String(d.title || ''),
      lang: NLLB[d.lang] ? d.lang : '', model: d.model ? String(d.model) : '', task: d.task === 'translate' ? 'translate' : 'transcribe',
      youtube: /^[\w-]{11}$/.test(d.youtube || '') ? d.youtube : '', url: String(d.url || ''),
      duration: +d.duration || 0, created: +d.created || Date.now(), media: null,
      segs: d.segs.map(s => ({ start: +s.start || 0, end: +s.end || 0, text: String(s.text || ''), ...(s.tr ? { tr: String(s.tr) } : {}), ...(s.low ? { low: true } : {}), ...(+s.spk > 0 ? { spk: Math.floor(+s.spk) } : {}) })),
      spkNames: d.spkNames && typeof d.spkNames === 'object' ? Object.fromEntries(Object.entries(d.spkNames).map(([k, v]) => [k, String(v)])) : {},
    };
}
// Colab-এর .shruti.json (বা অ্যাপের নিজের) লিপি ফাইল খোলা
$('#impBtn').onclick = () => $('#impFile').click();
$('#impFile').onchange = async e => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f || busy) return;
  try {
    const d = JSON.parse(await f.text());
    cur = projectFromData(d, f.name);
    showMedia(); render(); refreshTrack(); refreshButtons(); $('#go').disabled = true; save();
    setStatus(t('st_opened_n', { n: bnNum(cur.segs.length) }) + (cur.youtube ? t('st_opened_yt') : ''));
  } catch { setStatus(t('st_bad_file')); }
};

// ---------- মাইক্রোফোনে রেকর্ড ----------
let rec = null, recTimer = 0;
$('#recBtn').onclick = async () => {
  if (rec) { rec.stop(); return; }
  if (busy) return;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const parts = [], t0 = Date.now();
    rec = new MediaRecorder(stream);
    rec.ondataavailable = e => e.data.size && parts.push(e.data);
    rec.onstop = () => {
      stream.getTracks().forEach(t => t.stop()); clearInterval(recTimer);
      const type = rec.mimeType || 'audio/webm'; rec = null;
      $('#recBtn').dataset.i = 'rec'; $('#recBtn').textContent = t('rec'); $('#recTime').hidden = true;
      const f = new File(parts, t('rec_name') + ' ' + new Date().toLocaleString(locale()).replace(/[\/:,]/g, '-') + '.webm', { type });
      loadFile(f);
    };
    rec.start(1000);
    $('#recBtn').dataset.i = 'rec_stop'; $('#recBtn').textContent = t('rec_stop'); $('#recTime').hidden = false;
    recTimer = setInterval(() => { $('#recTime').textContent = bnNum(fmt((Date.now() - t0) / 1000)); }, 500);
  } catch (e) { setStatus(t('mic_err', { m: e.message || e })); }
};

// ---------- অডিও বের করা (১৬kHz mono) ----------
// ফাইলের দৈর্ঘ্য (পুরো ফাইল মেমরিতে না তুলে)
function mediaDuration(file) {
  return new Promise(res => {
    const el = document.createElement('video'), u = URL.createObjectURL(file);
    const done = d => { URL.revokeObjectURL(u); res(isFinite(d) && d > 0 ? d : 0); };
    el.preload = 'metadata'; el.onloadedmetadata = () => done(el.duration); el.onerror = () => done(0);
    setTimeout(() => done(0), 8000); el.src = u;
  });
}
// ফোনের মেমরি অনুযায়ী অ্যাপের ভেতরে সর্বোচ্চ কত মিনিট নিরাপদ
const maxMinutes = () => { const gb = navigator.deviceMemory || 4; return gb <= 2 ? 15 : gb <= 4 ? 30 : 60; };
// অডিও বের করা — সরাসরি ১৬kHz-এ, যাতে মেমরি কম লাগে
async function decode(blob) {
  let buf = await blob.arrayBuffer();
  const AC = window.AudioContext || window.webkitAudioContext;
  let ctx; try { ctx = new AC({ sampleRate: 16000 }); } catch { ctx = new AC(); }
  let ab;
  try { ab = await ctx.decodeAudioData(buf); } finally { buf = null; ctx.close?.(); }
  let d;
  if (ab.sampleRate === 16000 && !$('#denoise').checked) {
    d = new Float32Array(ab.length);
    const n = ab.numberOfChannels, tmp = n > 1 ? new Float32Array(ab.length) : null;
    if (n === 1) ab.copyFromChannel(d, 0);
    else for (let c = 0; c < n; c++) { ab.copyFromChannel(tmp, c); for (let i = 0; i < d.length; i++) d[i] += tmp[i] / n; }
  } else {
    const off = new OfflineAudioContext(1, Math.ceil(ab.duration * 16000), 16000);
    const src = off.createBufferSource(); src.buffer = ab;
    if ($('#denoise').checked) {
      // আওয়াজ কমানো: খুব নিচু গুমগুম ও খুব উঁচু শোঁ শোঁ কাটা, তারপর আওয়াজের মাত্রা সমান করা
      const hp = off.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 80;
      const lp = off.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 7600;
      const cp = off.createDynamicsCompressor(); cp.threshold.value = -30; cp.ratio.value = 4;
      src.connect(hp); hp.connect(lp); lp.connect(cp); cp.connect(off.destination);
    } else src.connect(off.destination);
    src.start();
    d = new Float32Array((await off.startRendering()).getChannelData(0));
  }
  ab = null;
  let pk = 0; for (let i = 0; i < d.length; i += 8) pk = Math.max(pk, Math.abs(d[i]));
  if (pk > 0.01 && pk < 0.7) { const g = 0.9 / pk; for (let i = 0; i < d.length; i++) d[i] *= g; }
  return d;
}

$('#go').onclick = async () => {
  if (!cur?.media || busy) return;
  if (cur.partial && cur.segs.length) {      // অসম্পূর্ণ কাজ: যেখানে থেমেছিল সেখান থেকে
    if (await ask(t('ask_resume'))) return startASR(true);
    if (!(await ask(t('ask_redo')))) return;
  } else if (cur.segs.length && !(await ask(t('ask_redo')))) return;
  startASR();
};
async function startASR(resume = false) {
  if (!cur?.media || busy) return;
  beginBusy('asr');
  if (resume) {
    cur.resumeOff = cur.segs.at(-1).end;
  } else {
    cur.segs = []; cur.resumeOff = 0; cur.lang = $('#lang').value; cur.model = $('#model').value; cur.task = $('#task').value;
  }
  render(); refreshTrack();
  const durS = await mediaDuration(cur.media);
  if (durS / 60 > maxMinutes()) {               // ফোনে ক্র্যাশ ঠেকাতে: লম্বা ফাইল Colab-এ
    setStatus(t('st_too_long', { m: num(Math.round(durS / 60)), x: num(maxMinutes()) }));
    queue = []; qTotal = 0; endBusy(); return;
  }
  setStatus(t('st_decode'));
  let audio;
  try { audio = await decode(cur.media); }
  catch (e) { setStatus(t('st_decode_err')); endBusy(); return; }
  if (resume) {
    const from = Math.floor(cur.resumeOff * 16000);
    audio = audio.slice(Math.min(from, audio.length));
    setStatus(t('st_resume', { t: num(fmt(cur.resumeOff)) }));
    if (audio.length < 16000) { handlers.done(); return; }
  }
  if (cur.model.includes('large') && !$('#gpu').checked) setStatus(t('st_large_cpu'));
  worker.postMessage({ type: 'transcribe', audio, model: cur.model || $('#model').value, language: cur.lang || null, task: cur.task || 'transcribe', gpu: $('#gpu').checked }, [audio.buffer]);
}
// কাজ চলার সময় পাতা বন্ধ করতে গেলে সতর্ক করা
window.addEventListener('beforeunload', e => { if (busy) { e.preventDefault(); e.returnValue = ''; } });

// ---------- লেখা দেখানো ----------
const pad = (n, w = 2) => String(n).padStart(w, '0');
function fmt(t) { t = Math.max(0, t); const h = Math.floor(t / 3600), m = Math.floor(t % 3600 / 60), s = Math.floor(t % 60); return (h ? h + ':' + pad(m) : m) + ':' + pad(s); }
function fmtDur(x) { return x > 90 ? t('min', { n: num(Math.round(x / 60)) }) : t('sec', { n: num(Math.round(x)) }); }

// বক্তা: Colab-এর লিপিতে থাকলে দেখায়; নামে চাপ দিলে পুরো লিপিতে নাম বদলায়
const spkLabel = k => (cur.spkNames && cur.spkNames[k]) || t('spk', { n: num(k) });
function rowFor(i) {
  const s = cur.segs[i], row = document.createElement('div');
  row.className = 'seg' + (i === activeIdx ? ' on' : '') + (s.low ? ' low' : ''); row.dataset.i = i;
  const tb = document.createElement('button'); tb.className = 't'; tb.textContent = fmt(s.start);
  tb.title = t('t_play'); tb.onclick = () => seek(i);
  const body = document.createElement('div');
  const tx = document.createElement('div'); tx.className = 'tx'; tx.contentEditable = 'true'; tx.spellcheck = false;
  tx.dir = 'auto'; if (cur.task !== 'translate' && cur.lang) tx.lang = cur.lang;
  tx.textContent = s.text;
  tx.oninput = () => { s.text = tx.textContent; if (s.low) { delete s.low; row.classList.remove('low'); lowCount(); } saveSoon(); };
  if (s.spk) {
    const sb = document.createElement('button'); sb.className = 'spk'; sb.textContent = spkLabel(s.spk);
    sb.title = t('spk_rename'); sb.onclick = () => renameSpk(s.spk);
    body.append(sb);
  }
  body.append(tx);
  if (s.tr) { const tr = document.createElement('div'); tr.className = 'tr'; tr.dir = 'auto'; if (cur.trLang) tr.lang = cur.trLang; tr.textContent = s.tr; body.append(tr); }
  const lp = document.createElement('button'); lp.className = 'lp' + (i === loopIdx ? ' act' : ''); lp.textContent = '⟲';
  lp.title = t('t_loop'); lp.setAttribute('aria-label', lp.title);
  lp.onclick = () => { loopIdx = loopIdx === i ? -1 : i; document.querySelectorAll('.seg .lp').forEach(b => b.classList.toggle('act', +b.parentNode.dataset.i === loopIdx)); if (loopIdx >= 0) seek(i); };
  row.append(tb, body, lp);
  return row;
}

function render() {
  const box = $('#segs'), q = $('#q').value.trim().toLowerCase();
  lowCount();
  box.innerHTML = '';
  if (!cur || !cur.segs.length) {
    const e = document.createElement('div'); e.className = 'empty';
    const b = document.createElement('b'); b.textContent = t(busy ? 'busy_b' : 'empty_b');
    e.append(b, t(busy ? 'busy_t' : 'empty_t'));
    box.append(e); return;
  }
  const frag = document.createDocumentFragment(); let n = 0;
  cur.segs.forEach((s, i) => {
    if (q && !(s.text + ' ' + (s.tr || '')).toLowerCase().includes(q)) return;
    if (onlyLow && !s.low) return;
    frag.append(rowFor(i)); n++;
  });
  if (!n) { const e = document.createElement('div'); e.className = 'empty'; e.textContent = t('nomatch'); frag.append(e); }
  box.append(frag);
}
$('#q').oninput = render;
let onlyLow = false;
function lowCount() {
  const n = cur?.segs.filter(s => s.low).length || 0, b = $('#lowBtn');
  b.hidden = !n && !onlyLow;
  b.textContent = onlyLow ? t('low_all') : t('low_n', { n: bnNum(n) });
}
$('#lowBtn').onclick = () => { onlyLow = !onlyLow; lowCount(); render(); };

function refreshButtons() {
  const has = !!cur?.segs.length && !busy;
  for (const id of ['srt', 'vtt', 'txt', 'txtP', 'csv', 'docx', 'pdf', 'copy', 'trBtn']) $('#' + id).disabled = !has;
}

// ---------- প্লেয়ার (নিজের ভিডিও অথবা ইউটিউব) ----------
const vid = $('#vid');
let yt = null, ytReady = false, ytTimer = 0;
const P = {
  isYT: () => !!(cur?.youtube && !cur.media && yt && ytReady),
  time() { return this.isYT() ? yt.getCurrentTime() : vid.currentTime; },
  set(t) { if (this.isYT()) yt.seekTo(t, true); else vid.currentTime = t; },
  play() { if (this.isYT()) yt.playVideo(); else vid.play().catch(() => {}); },
  rate(r) { if (this.isYT()) yt.setPlaybackRate(r); else vid.playbackRate = r; },
  dur() { const d = this.isYT() ? yt.getDuration() : vid.duration; return isFinite(d) && d > 0 ? d : 0; },
};
function loadYTApi() {
  if (window.YT?.Player) return Promise.resolve();
  return new Promise((res, rej) => {
    const prev = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => { prev?.(); res(); };
    const s = document.createElement('script'); s.src = 'https://www.youtube.com/iframe_api';
    s.onerror = () => rej(new Error(t('yt_load_err')));
    document.head.append(s);
  });
}
async function showYT(id) {
  $('#ytBox').hidden = false;
  try { await loadYTApi(); } catch (e) { setStatus(e.message); return; }
  if (yt && ytReady) { yt.cueVideoById(id); }
  else if (!yt) {
    yt = new YT.Player('ytPlayer', {
      videoId: id, width: '100%', height: '100%',
      playerVars: { playsinline: 1, rel: 0, modestbranding: 1 },
      events: { onReady: () => { ytReady = true; yt.setPlaybackRate(+$('#rate').value); if (cur?.youtube && cur.youtube !== id) yt.cueVideoById(cur.youtube); } },
    });
  }
  clearInterval(ytTimer);
  ytTimer = setInterval(() => { if (P.isYT() && yt.getPlayerState?.() === 1) onTime(yt.getCurrentTime()); }, 250);
}
function hideYT() { $('#ytBox').hidden = true; clearInterval(ytTimer); if (yt && ytReady) yt.pauseVideo(); }

function seek(i) { const s = cur.segs[i]; P.set(s.start + 0.01); P.play(); }
$('#rate').onchange = e => P.rate(+e.target.value);
vid.ontimeupdate = () => { if (!P.isYT()) onTime(vid.currentTime); };
function onTime(t) {
  if (!cur?.segs.length) return;
  if (loopIdx >= 0) { const s = cur.segs[loopIdx]; if (t >= s.end || t < s.start - 0.5) { P.set(s.start); return; } }
  let i = cur.segs.findIndex(s => t >= s.start && t < s.end);
  if (i === activeIdx) return;
  document.querySelector('.seg.on')?.classList.remove('on');
  activeIdx = i;
  const row = i >= 0 && document.querySelector(`.seg[data-i="${i}"]`);
  if (row) {
    row.classList.add('on');
    if ($('#follow').checked && !row.contains(document.activeElement)) row.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  }
};

// ভিডিওর ওপর সাবটাইটেল
function refreshTrack() {
  vid.querySelectorAll('track').forEach(t => t.remove());
  if (trackURL) URL.revokeObjectURL(trackURL), trackURL = '';
  if (!cur?.segs.length || !$('#cc').checked) return;
  trackURL = URL.createObjectURL(new Blob([toVTT()], { type: 'text/vtt' }));
  const tr = document.createElement('track'); tr.kind = 'subtitles'; tr.label = t('track'); tr.srclang = cur.lang || 'und'; tr.src = trackURL; tr.default = true;
  vid.append(tr);
  tr.addEventListener('load', () => { tr.track.mode = 'showing'; });
}
$('#cc').onchange = refreshTrack;

// ---------- এক্সপোর্ট ----------
const ts = (t, sep) => { const ms = Math.round(t * 1000); return `${pad(Math.floor(ms / 3600000))}:${pad(Math.floor(ms / 60000) % 60)}:${pad(Math.floor(ms / 1000) % 60)}${sep}${pad(ms % 1000, 3)}`; };
const sp = s => s.spk ? spkLabel(s.spk) + ': ' : '';
const line = s => sp(s) + s.text + (s.tr ? '\n' + s.tr : '');
const toSRT = () => cur.segs.map((s, i) => `${i + 1}\n${ts(s.start, ',')} --> ${ts(s.end, ',')}\n${line(s)}\n`).join('\n');
const toVTT = () => 'WEBVTT\n\n' + cur.segs.map(s => `${ts(s.start, '.')} --> ${ts(s.end, '.')}\n${line(s)}\n`).join('\n');
const titleOf = () => (cur.title || (cur.name || t('untitled')).replace(/\.[^.]+$/, '')).trim();
const modelName = id => { const m = MODELS.find(x => x[0] === id); return m ? t(m[1]).split(' — ')[0] : id; };
// সময়সহ লাইন
function timedLines() {
  return cur.segs.map(s => `[${fmt(s.start)}] ` + sp(s) + s.text + (s.tr ? `\n        → ${s.tr}` : ''));
}
// সময় ছাড়া: টানা অনুচ্ছেদ (বক্তা বদলালে, লম্বা বিরতিতে বা ~৭০০ অক্ষরে নতুন অনুচ্ছেদ); অনুবাদ থাকলে লাইন ধরে
function plainParas() {
  if (cur.trLang) return cur.segs.map(s => sp(s) + s.text + (s.tr ? `\n    → ${s.tr}` : ''));
  const sep = ['zh', 'ja'].includes(cur.lang) ? '' : ' ', paras = [];
  let buf = [], prevEnd = 0, len = 0, prevSpk;
  for (const s of cur.segs) {
    if (buf.length && (s.spk !== prevSpk || s.start - prevEnd > 2.5 || len > 700)) { paras.push(buf.join(sep)); buf = []; len = 0; }
    if (!buf.length && s.spk) buf.push(spkLabel(s.spk) + ':');
    buf.push(s.text.trim()); len += s.text.length; prevEnd = s.end; prevSpk = s.spk;
  }
  if (buf.length) paras.push(buf.join(sep));
  return paras;
}
// শিরোনাম-অংশের তথ্যলাইন (TXT, DOCX, PDF সবখানে একই)
function metaLines() {
  const dur = cur.duration || (bulkMode ? 0 : P.dur()) || (cur.segs.at(-1)?.end ?? 0);
  const nspk = new Set(cur.segs.map(s => s.spk).filter(Boolean)).size;
  return [
    t('h_lang') + ': ' + (cur.task === 'translate' ? t('h_en_tr') : cur.lang ? langName(cur.lang) : t('h_auto')) + (cur.trLang ? t('h_with', { l: anyLangName(cur.trLang) }) : ''),
    t('h_dur') + ': ' + bnNum(fmt(dur)),
    t('h_lines') + ': ' + bnNum(cur.segs.length),
    ...(nspk ? [t('h_spk') + ': ' + num(nspk)] : []),
    t('h_date') + ': ' + new Date(cur.updated || Date.now()).toLocaleDateString(locale(), { day: 'numeric', month: 'long', year: 'numeric' }),
    ...(cur.model ? [t('h_model') + ': ' + modelName(cur.model)] : []),
    cur.youtube ? t('h_yt') + ': ' + (cur.url || 'https://www.youtube.com/watch?v=' + cur.youtube) : t('h_file') + ': ' + (cur.name || ''),
  ];
}
let bulkMode = false;
function toTXT(withTime = true) {
  const hr = '════════════════════════════════════════';
  const head = [
    hr,
    t('h_title') + ': ' + titleOf(),
    hr,
    ...metaLines(),
    hr, '', '',
  ];
  const body = withTime ? timedLines().join('\n') : plainParas().join('\n\n');
  return head.join('\n') + body + '\n\n' + hr + '\n' + t('h_end') + '\n';
}
const base = () => (titleOf() || 'shruti').replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|&#']/g, ' ').trim() || 'shruti';
function download(text, ext, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['﻿' + text], { type: type + ';charset=utf-8' }));
  a.download = base() + ext; document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
$('#srt').onclick = () => download(toSRT(), '.srt', 'application/x-subrip');
$('#vtt').onclick = () => download(toVTT().replace(/^﻿/, ''), '.vtt', 'text/vtt');
$('#txt').onclick = () => download(toTXT(true), t('suf_t') + '.txt', 'text/plain');
$('#txtP').onclick = () => download(toTXT(false), t('suf_p') + '.txt', 'text/plain');
$('#copy').onclick = async () => {
  try { await navigator.clipboard.writeText(toTXT()); setStatus(t('st_copied')); }
  catch { setStatus(t('st_copy_err')); }
};

// ---------- অনুবাদ ----------
const trDlg = $('#trDlg');
// অনুবাদের জন্য বাড়তি ভাষা (নিজ নিজ ভাষায় নাম) — NLLB মডেল এগুলো পারে
const EXTRA = [
  ['es', 'spa_Latn', 'Español'], ['de', 'deu_Latn', 'Deutsch'], ['it', 'ita_Latn', 'Italiano'], ['pt', 'por_Latn', 'Português'],
  ['nl', 'nld_Latn', 'Nederlands'], ['pl', 'pol_Latn', 'Polski'], ['ru', 'rus_Cyrl', 'Русский'], ['uk', 'ukr_Cyrl', 'Українська'],
  ['id', 'ind_Latn', 'Bahasa Indonesia'], ['ms', 'zsm_Latn', 'Bahasa Melayu'], ['ps', 'pbt_Arab', 'پښتو'], ['sd', 'snd_Arab', 'سنڌي'],
  ['pa', 'pan_Guru', 'ਪੰਜਾਬੀ'], ['ckb', 'ckb_Arab', 'کوردی'], ['az', 'azj_Latn', 'Azərbaycan'], ['uz', 'uzn_Latn', 'Oʻzbek'],
  ['kk', 'kaz_Cyrl', 'Қазақ'], ['ta', 'tam_Taml', 'தமிழ்'], ['te', 'tel_Telu', 'తెలుగు'], ['ml', 'mal_Mlym', 'മലയാളം'],
  ['gu', 'guj_Gujr', 'ગુજરાતી'], ['mr', 'mar_Deva', 'मराठी'], ['ne', 'npi_Deva', 'नेपाली'], ['si', 'sin_Sinh', 'සිංහල'],
  ['my', 'mya_Mymr', 'မြန်မာ'], ['th', 'tha_Thai', 'ไทย'], ['vi', 'vie_Latn', 'Tiếng Việt'], ['ko', 'kor_Hang', '한국어'],
  ['zh-Hant', 'zho_Hant', '繁體中文'], ['sw', 'swh_Latn', 'Kiswahili'], ['so', 'som_Latn', 'Soomaali'], ['ha', 'hau_Latn', 'Hausa'],
  ['am', 'amh_Ethi', 'አማርኛ'],
];
for (const [c, n] of EXTRA) NLLB[c] = n;
const anyLangName = c => (EXTRA.find(x => x[0] === c) || [])[2] || langName(c);
function fillTrTgt(val) {
  const sel = $('#trTgt'), keep = val ?? sel.value;
  fill(sel, langOpts(false));
  const g = document.createElement('optgroup'); g.label = t('more_langs');
  for (const [c, , n] of EXTRA) g.append(new Option(n, c));
  sel.append(g); if (keep) sel.value = keep;
}
fill($('#trSrc'), langOpts(false));
fillTrTgt('bn');
$('#trBtn').onclick = () => {
  $('#trSrc').value = cur.task === 'translate' ? 'en' : (cur.lang || pref.get('trSrc', 'ar'));
  $('#trTgt').value = pref.get('trTgt', 'bn');
  trDlg.showModal();
};
$('#trX').onclick = () => trDlg.close();
$('#trClear').onclick = () => { cur.segs.forEach(s => delete s.tr); cur.trLang = ''; trDlg.close(); render(); refreshTrack(); save(); };
$('#trGo').onclick = () => {
  const src = $('#trSrc').value, tgt = $('#trTgt').value;
  if (src === tgt) { setStatus(t('st_same')); return; }
  pref.set('trSrc', src); pref.set('trTgt', tgt);
  trDlg.close(); cur.trLang = tgt; beginBusy('tr');
  worker.postMessage({ type: 'translate', texts: cur.segs.map(s => s.text), src: NLLB[src], tgt: NLLB[tgt] });
};

// ---------- সংরক্ষণ ও ইতিহাস ----------
let saveT = 0;
function saveSoon() { clearTimeout(saveT); saveT = setTimeout(() => { save(); refreshTrack(); }, 800); }
async function save() {
  if (!cur || !cur.segs.length) return;
  cur.updated = Date.now();
  if (cur.media && !cur.hasMedia) {            // ভিডিও শুধু প্রথমবার
    try { await DB.putMedia(cur.id, cur.media); cur.hasMedia = true; } catch { setStatus(t('st_space')); }
  }
  try { await DB.put(cur); } catch {}
}

const histDlg = $('#histDlg');
$('#histBtn').onclick = async () => { await Promise.all([drawHist(), drawStore()]); histDlg.showModal(); };
$('#histX').onclick = () => histDlg.close();
async function drawHist() {
  const box = $('#hist'); box.innerHTML = '';
  let all = [];
  try { all = (await DB.all()).sort((a, b) => (b.updated || b.created) - (a.updated || a.created)); } catch {}
  if (!all.length) { { const e = document.createElement('p'); e.className = 'note'; e.textContent = t('hist_empty'); box.append(e); } return; }
  for (const p of all) {
    const r = document.createElement('div'); r.className = 'hi';
    const o = document.createElement('button'); o.className = 'o';
    o.textContent = p.name;
    const sm = document.createElement('small');
    sm.textContent = `${p.lang ? langName(p.lang) : t('h_auto')} · ${t('lines', { n: bnNum(p.segs.length) })} · ${new Date(p.updated || p.created).toLocaleDateString(locale())}` + (p.hasMedia || p.media ? '' : t(p.youtube ? 'yt_tag' : 'novid_tag')) + (p.partial ? t('partial_tag') : '');
    o.append(sm);
    o.onclick = async () => {
      if (busy) return;
      cur = p;
      if (p.hasMedia && !p.media) { try { cur.media = await DB.getMedia(p.id); } catch {} }
      showMedia(); render(); refreshTrack(); refreshButtons(); $('#go').disabled = !cur.media; histDlg.close();
      setStatus(t('st_opened', { n: p.name }) + (p.partial && cur.media ? ' ' + t('st_partial_hint') : ''));
    };
    const d = document.createElement('button'); d.textContent = t('del');
    d.onclick = async () => { if (!(await ask(t('ask_del', { n: p.name }), histDlg))) return; await DB.del(p.id); drawHist(); };
    r.append(o, d); box.append(r);
  }
}

// নিজস্ব নিশ্চিতকরণ বাক্স
function ask(msg, over) {
  return new Promise(res => {
    const d = document.createElement('dialog');
    const p = document.createElement('p'); p.textContent = msg;
    const row = document.createElement('div'); row.className = 'row';
    const y = document.createElement('button'); y.className = 'pri'; y.textContent = t('yes');
    const n = document.createElement('button'); n.textContent = t('no');
    row.append(y, n); d.append(p, row); (over || document.body).append(d);
    const done = v => { d.close(); d.remove(); res(v); };
    y.onclick = () => done(true); n.onclick = () => done(false); d.oncancel = () => done(false);
    d.showModal();
  });
}

// ---------- মডেল ও জায়গা ----------
const MT_ID = 'Xenova/nllb-200-distilled-600M';
const ALL_MODELS = [...MODELS, [MT_ID, 'mt_model']];
async function cachedIds() {
  try {
    const keys = await (await caches.open('transformers-cache')).keys();
    return new Set(ALL_MODELS.map(m => m[0]).filter(id => keys.some(r => r.url.includes('/' + id + '/'))));
  } catch { return new Set(); }
}
// মডেলের তালিকায় "✓ সংরক্ষিত" চিহ্ন
async function markSaved() {
  const have = await cachedIds(), sel = $('#model');
  [...sel.options].forEach(o => { const m = MODELS.find(x => x[0] === o.value); o.textContent = t(m[1]) + (have.has(o.value) ? t('saved_mark') : ''); });
}
// ব্রাউজার যেন জায়গা কমলে মডেল মুছে না দেয়
async function askPersist() {
  try { return navigator.storage?.persisted && ((await navigator.storage.persisted()) || (await navigator.storage.persist())); } catch { return false; }
}
async function drawStore() {
  const box = $('#store'); box.innerHTML = '';
  const have = await cachedIds(), kept = await askPersist();
  let est = null; try { est = await navigator.storage.estimate(); } catch {}
  const p = document.createElement('p'); p.className = 'note';
  p.textContent = (est ? t('used', { mb: bnNum((est.usage / 1048576).toFixed(0)) }) : '') + t(kept ? 'persist_on' : 'persist_off');
  box.append(p);
  if (!have.size) { const n = document.createElement('p'); n.className = 'note'; n.textContent = t('no_models'); box.append(n); return; }
  for (const [id, key] of ALL_MODELS) {
    const label = t(key);
    if (!have.has(id)) continue;
    const r = document.createElement('div'); r.className = 'hi';
    const t = document.createElement('span'); t.textContent = '✓ ' + label;
    const d = document.createElement('button'); d.textContent = t('del');
    d.onclick = async () => {
      if (!(await ask(t('ask_del_model', { n: label }), histDlg))) return;
      try { const c = await caches.open('transformers-cache'); for (const k of await c.keys()) if (k.url.includes('/' + id + '/')) await c.delete(k); } catch {}
      drawStore(); markSaved();
    };
    r.append(t, d); box.append(r);
  }
}
askPersist(); markSaved();

// ---------- বক্তার নাম বদলানো ----------
function askText(msg, value) {
  return new Promise(res => {
    const d = document.createElement('dialog');
    const f = document.createElement('form'); f.method = 'dialog';
    const p = document.createElement('p'); p.textContent = msg;
    const inp = document.createElement('input'); inp.type = 'text'; inp.value = value; inp.dir = 'auto'; inp.className = 'tin';
    const row = document.createElement('div'); row.className = 'row';
    const y = document.createElement('button'); y.className = 'pri'; y.type = 'submit'; y.textContent = t('ok');
    const n = document.createElement('button'); n.type = 'button'; n.textContent = t('cancel');
    row.append(y, n); f.append(p, inp, row); d.append(f); document.body.append(d);
    const done = v => { d.close(); d.remove(); res(v); };
    f.onsubmit = e => { e.preventDefault(); done(inp.value.trim()); };
    n.onclick = () => done(null); d.oncancel = () => done(null);
    d.showModal(); inp.select();
  });
}
async function renameSpk(k) {
  const v = await askText(t('spk_rename'), spkLabel(k));
  if (v === null) return;
  cur.spkNames = cur.spkNames || {};
  if (v) cur.spkNames[k] = v; else delete cur.spkNames[k];
  render(); refreshTrack(); save();
}

// ---------- আরও এক্সপোর্ট: CSV, DOCX (Word), PDF ----------
const csvCell = v => '"' + String(v).replace(/"/g, '""') + '"';
const toCSV = () => [[t('c_start'), t('c_end'), t('c_spk'), t('c_text'), t('c_tr')].map(csvCell).join(',')]
  .concat(cur.segs.map(s => [fmt(s.start), fmt(s.end), s.spk ? spkLabel(s.spk) : '', s.text, s.tr || ''].map(csvCell).join(','))).join('\r\n');
$('#csv').onclick = () => download(toCSV(), '.csv', 'text/csv');

// ছোট ZIP লেখক (সংকোচন ছাড়া) — DOCX ও একসাথে অনেক ফাইলের জন্য
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = b => { let c = 0xFFFFFFFF; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; };
function makeZip(files) {
  const enc = new TextEncoder(), parts = [], cent = []; let off = 0;
  const d = new Date(), dt = ((d.getFullYear() - 1980) << 25) | ((d.getMonth() + 1) << 21) | (d.getDate() << 16) | (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  for (const [name, data] of files) {
    const nb = enc.encode(name), body = typeof data === 'string' ? enc.encode(data) : data, crc = crc32(body);
    const h = new DataView(new ArrayBuffer(30));
    h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); h.setUint16(8, 0, true);
    h.setUint32(10, dt, true); h.setUint32(14, crc, true); h.setUint32(18, body.length, true); h.setUint32(22, body.length, true);
    h.setUint16(26, nb.length, true); h.setUint16(28, 0, true);
    parts.push(new Uint8Array(h.buffer), nb, body);
    const c = new DataView(new ArrayBuffer(46));
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true); c.setUint16(10, 0, true);
    c.setUint32(12, dt, true); c.setUint32(16, crc, true); c.setUint32(20, body.length, true); c.setUint32(24, body.length, true);
    c.setUint16(28, nb.length, true); c.setUint32(42, off, true);
    cent.push(new Uint8Array(c.buffer), nb);
    off += 30 + nb.length + body.length;
  }
  const csize = cent.reduce((a, x) => a + x.length, 0), e = new DataView(new ArrayBuffer(22));
  e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true);
  e.setUint32(12, csize, true); e.setUint32(16, off, true);
  return new Blob([...parts, ...cent, new Uint8Array(e.buffer)], { type: 'application/zip' });
}
const xe = v => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
function toDOCX() {
  const rtl = ['ar', 'ur', 'fa'].includes(cur.lang) && cur.task !== 'translate';
  const para = (text, size, bold) => {
    const runs = String(text).split('\n').map((ln, i) => (i ? '<w:r><w:br/></w:r>' : '') +
      `<w:r><w:rPr>${bold ? '<w:b/><w:bCs/>' : ''}${rtl ? '<w:rtl/>' : ''}<w:sz w:val="${size * 2}"/><w:szCs w:val="${size * 2}"/></w:rPr><w:t xml:space="preserve">${xe(ln)}</w:t></w:r>`).join('');
    return `<w:p><w:pPr>${rtl ? '<w:bidi/>' : ''}<w:spacing w:after="160"/></w:pPr>${runs}</w:p>`;
  };
  const body = [para(titleOf(), 18, true), ...metaLines().map(m => para(m, 10)), para('', 10), ...plainParas().map(x => para(x, 13))].join('');
  const doc = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr></w:body></w:document>`;
  return makeZip([
    ['[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'],
    ['_rels/.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'],
    ['word/document.xml', doc],
  ]);
}
function saveBlob(blob, name) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
  document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
$('#docx').onclick = () => saveBlob(toDOCX(), base() + '.docx');
// PDF: ছাপার পাতা তৈরি করে ব্রাউজারের "Save as PDF" — সব ভাষার হরফ ঠিকমতো আসে
$('#pdf').onclick = () => {
  const pa = $('#printArea'); pa.innerHTML = '';
  pa.lang = cur.task === 'translate' ? 'en' : (cur.lang || ''); pa.dir = ['ar', 'ur', 'fa'].includes(pa.lang) ? 'rtl' : 'auto';
  const h = document.createElement('h1'); h.textContent = titleOf(); pa.append(h);
  const m = document.createElement('div'); m.className = 'pmeta'; m.textContent = metaLines().join('  ·  '); pa.append(m);
  for (const x of plainParas()) { const p = document.createElement('p'); p.textContent = x; pa.append(p); }
  setStatus(t('pdf_hint'));
  setTimeout(() => { try { window.print(); } catch { setStatus(t('pdf_err')); } }, 100);
};

// ---------- সংরক্ষিত সব কাজ একসাথে ZIP-এ ----------
$('#zipAll').onclick = async () => {
  let all = []; try { all = await DB.all(); } catch {}
  all = all.filter(p => p.segs?.length);
  if (!all.length) { setStatus(t('hist_empty')); return; }
  const keep = cur, files = [], used = new Set();
  bulkMode = true;
  try {
    for (const p of all) {
      cur = p;
      let b = base(), k = 2; while (used.has(b)) b = base() + ' ' + k++; used.add(b);
      files.push([b + t('suf_t') + '.txt', '\ufeff' + toTXT(true)], [b + t('suf_p') + '.txt', '\ufeff' + toTXT(false)], [b + '.srt', toSRT()]);
    }
  } finally { cur = keep; bulkMode = false; }
  saveBlob(makeZip(files), 'Shruti ' + new Date().toLocaleDateString('en-CA') + '.zip');
  setStatus(t('zip_done', { n: num(all.length) }));
};

// ---------- শ্রুতি সার্ভার (Hugging Face) ----------
const SRV_MODELS = [['turbo', 'srv_m_turbo'], ['large', 'srv_m_large'], ['medium', 'srv_m_medium'], ['small', 'srv_m_small']];
// Hugging Face-এর পাতার ঠিকানা দিলেও আসল সার্ভারের ঠিকানায় বদলে নেয়
function normSrv(u) {
  u = String(u || '').trim();
  const m = u.match(/huggingface\.co\/spaces\/([^/]+)\/([^/?#]+)/i);
  if (m) u = `https://${m[1]}-${m[2]}.hf.space`.toLowerCase().replace(/[_.](?=[^/]*\.hf\.space)/g, '-');
  if (u && !/^https?:\/\//.test(u)) u = 'https://' + u;
  return u.replace(/\/+$/, '');
}
const srv = { url: pref.get('srvUrl', ''), key: pref.get('srvKey', ''), jobs: [], timer: 0 };
$('#srvUrl').value = srv.url; $('#srvKey').value = srv.key;
if (!srv.url) $('#srvSet').open = true;
async function api(path, opt = {}) {
  if (!srv.url) throw new Error(t('srv_need'));
  const r = await fetch(srv.url + path, { ...opt, headers: { 'X-Key': srv.key, ...(opt.headers || {}) } });
  if (r.status === 401) throw new Error(t('srv_badkey'));
  if (!r.ok) { let m = r.status; try { m = (await r.json()).detail || m; } catch {} throw new Error(String(m)); }
  return r.json();
}
function srvSave() {
  srv.url = normSrv($('#srvUrl').value); srv.key = $('#srvKey').value.trim();
  $('#srvUrl').value = srv.url; pref.set('srvUrl', srv.url); pref.set('srvKey', srv.key);
}
$('#srvUrl').onchange = srvSave; $('#srvKey').onchange = srvSave;
$('#srvTest').onclick = async () => {
  srvSave(); const st = $('#srvState'); st.textContent = '…';
  try { const p = await api('/api/ping'); st.textContent = t('srv_ok', { n: num(p.threads || 2) }); setStatus(st.textContent); $('#srvSet').open = false; pollJobs(); }
  catch (e) { st.textContent = t('srv_fail') + ' ' + (e.message || e); }
};
fill($('#srvModel'), SRV_MODELS.map(([v, k]) => [v, t(k)]), pref.get('srvModel', 'turbo'));
fill($('#srvLang'), langOpts(), pref.get('srvLang', ''));
$('#srvModel').onchange = e => pref.set('srvModel', e.target.value);
$('#srvLang').onchange = e => pref.set('srvLang', e.target.value);

// ফাইল পাঠানো (আপলোডের অগ্রগতি দেখাতে XMLHttpRequest)
function upload(fd) {
  return new Promise((res, rej) => {
    const x = new XMLHttpRequest(); x.open('POST', srv.url + '/api/jobs'); x.setRequestHeader('X-Key', srv.key);
    x.upload.onprogress = e => { if (e.lengthComputable) { $('#srvUp').style.width = Math.round(e.loaded / e.total * 100) + '%'; setStatus(t('st_upload', { p: num(Math.round(e.loaded / e.total * 100)) })); } };
    x.onload = () => x.status < 300 ? res(JSON.parse(x.responseText)) : rej(new Error(x.status === 401 ? t('srv_badkey') : String(x.status)));
    x.onerror = () => rej(new Error(t('srv_fail')));
    x.send(fd);
  });
}
function jobForm(extra) {
  const fd = new FormData();
  fd.append('lang', $('#srvLang').value); fd.append('model', $('#srvModel').value);
  fd.append('accuracy', 'best'); fd.append('islamic', '1'); fd.append('restore', $('#denoise').checked ? '1' : '0');
  for (const k in extra) fd.append(k, extra[k]);
  return fd;
}
$('#srvFileBtn').onclick = () => { if (!srv.url) { $('#srvSet').open = true; setStatus(t('srv_need')); return; } $('#srvFile').click(); };
$('#srvFile').onchange = async e => {
  const fs = [...e.target.files]; e.target.value = '';
  if (!fs.length) return;
  $('#srvUpBar').hidden = false;
  try {
    for (const [i, f] of fs.entries()) {
      $('#srvUp').style.width = '0';
      if (fs.length > 1) setStatus(t('q_tag', { i: num(i + 1), n: num(fs.length) }));
      await upload(jobForm({ file: f, title: f.name.replace(/\.[^.]+$/, '') }));
    }
    setStatus(t('st_uploaded'));
  } catch (err) { setStatus(t('srv_fail') + ' ' + (err.message || err)); }
  $('#srvUpBar').hidden = true; pollJobs();
};
$('#srvYtBtn').onclick = async () => {
  const link = $('#ytUrl').value.trim();
  if (!ytId(link)) { setStatus(t('st_bad_yt')); $('#ytUrl').focus(); return; }
  try { await api('/api/jobs', { method: 'POST', body: jobForm({ url: link }) }); setStatus(t('st_uploaded')); pollJobs(); }
  catch (err) { setStatus(t('srv_fail') + ' ' + (err.message || err)); }
};

// সার্ভারের কাজের তালিকা; শেষ হওয়া কাজ নিজে থেকেই অ্যাপের "সংরক্ষিত কাজ"-এ চলে আসে
const imported = new Set(pref.get('srvImported', []));
async function importJob(id, open) {
  const d = await api('/api/jobs/' + encodeURIComponent(id));
  const p = projectFromData(d, d.title); p.id = 'srv-' + id; p.updated = Date.now();
  await DB.put(p).catch(() => {});
  imported.add(id); pref.set('srvImported', [...imported].slice(-500));
  if (open && !busy) { cur = p; showMedia(); render(); refreshTrack(); refreshButtons(); $('#go').disabled = true; setStatus(t('st_opened_n', { n: num(p.segs.length) })); }
  return p;
}
function drawJobs() {
  const box = $('#srvJobs'); box.innerHTML = '';
  if (!srv.jobs.length) { const e = document.createElement('p'); e.className = 'note'; e.textContent = t(srv.url ? 'srv_none' : 'srv_need'); box.append(e); return; }
  for (const j of srv.jobs) {
    const el = document.createElement('div'); el.className = 'job';
    const b = document.createElement('b'); b.textContent = j.title || j.id; b.dir = 'auto';
    const sm = document.createElement('small');
    const pct = num(Math.round((j.progress || 0) * 100));
    sm.textContent = t('s_' + j.status, { p: pct }) + (j.lines ? ' · ' + t('lines', { n: num(j.lines) }) : '') + (j.duration ? ' · ' + num(fmt(j.duration)) : '') + (j.error ? ' · ' + j.error : '');
    el.append(b, sm);
    if (j.status === 'running' || j.status === 'queued') { const bar = document.createElement('div'); bar.className = 'bar'; const i = document.createElement('i'); i.style.width = (j.progress || 0) * 100 + '%'; bar.append(i); el.append(bar); }
    const row = document.createElement('div'); row.className = 'row';
    const btn = (k, fn, pri) => { const x = document.createElement('button'); x.textContent = t(k); if (pri) x.className = 'pri'; x.onclick = async () => { try { await fn(); } catch (e) { setStatus(t('srv_fail') + ' ' + (e.message || e)); } pollJobs(); }; row.append(x); };
    if (j.status === 'done') btn('j_open', () => importJob(j.id, true), true);
    if (j.status === 'running' || j.status === 'queued') btn('j_stop', () => api(`/api/jobs/${j.id}/cancel`, { method: 'POST' }));
    if (j.status === 'error' || j.status === 'cancelled') btn('j_retry', () => api(`/api/jobs/${j.id}/retry`, { method: 'POST' }));
    btn('j_del', async () => { if (await ask(t('ask_del', { n: j.title || j.id }))) await api(`/api/jobs/${j.id}`, { method: 'DELETE' }); });
    el.append(row); box.append(el);
  }
}
async function pollJobs() {
  clearTimeout(srv.timer);
  if (!srv.url) { drawJobs(); return; }
  try {
    srv.jobs = await api('/api/jobs');
    for (const j of srv.jobs) if (j.status === 'done' && !imported.has(j.id)) { try { await importJob(j.id, false); setStatus(t('srv_imported', { n: j.title || j.id })); } catch {} }
  } catch (e) { $('#srvState').textContent = t('srv_fail') + ' ' + (e.message || e); }
  drawJobs();
  const active = srv.jobs.some(j => j.status === 'running' || j.status === 'queued');
  srv.timer = setTimeout(pollJobs, active ? 6000 : 60000);
}
document.addEventListener('visibilitychange', () => { if (!document.hidden && srv.url) pollJobs(); });

// ---------- ইন্টারফেসের ভাষা ----------
function rateLabels() { for (const o of $('#rate').options) o.textContent = num(o.value) + '×'; }
function applyLang(l) {
  setUI(l); pref.set('ui', ui); applyStatic();
  for (const b of $('#uil').children) b.setAttribute('aria-pressed', String(b.dataset.l === ui));
  fill($('#lang'), langOpts()); fill($('#model'), modelOpts()); markSaved();
  fill($('#trSrc'), langOpts(false)); fillTrTgt();
  fill($('#srvModel'), SRV_MODELS.map(([v, k]) => [v, t(k)])); fill($('#srvLang'), langOpts());
  rateLabels(); render(); refreshTrack(); drawJobs();
  if (!busy) setStatus(cur ? (cur.media ? t('st_ready') : '') : t('st_init'));
}
for (const [code, name] of UI_LANGS) {
  const b = document.createElement('button'); b.type = 'button'; b.dataset.l = code; b.lang = code; b.textContent = name;
  b.onclick = () => applyLang(code);
  $('#uil').append(b);
}
{ // প্রথমবার: আগে বেছে নেওয়া ভাষা, না থাকলে ফোনের ভাষা, না মিললে বাংলা
  const saved = pref.get('ui', ''), dev = (navigator.language || '').slice(0, 2);
  applyLang(saved || (UI_LANGS.some(x => x[0] === dev) ? dev : 'bn'));
}

pollJobs();

// ---------- অফলাইন (PWA) ----------
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
refreshButtons();
