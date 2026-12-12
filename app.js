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
  const open = () => p || (p = new Promise((res, rej) => {
    const r = indexedDB.open('shruti', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('p', { keyPath: 'id' });
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  }));
  const tx = async (mode, fn) => {
    const db = await open();
    return new Promise((res, rej) => {
      const t = db.transaction('p', mode), r = fn(t.objectStore('p'));
      t.oncomplete = () => res(r?.result); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
    });
  };
  return {
    put: o => tx('readwrite', s => s.put(o)),
    del: id => tx('readwrite', s => s.delete(id)),
    all: () => tx('readonly', s => s.getAll()),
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
    cur.segs.push(...m.segs);
    const f = m.done / m.total; setProg(f);
    const el = (performance.now() - startedAt) / 1000, left = f > 0.02 ? el / f - el : 0;
    setStatus(t('st_writing', { p: bnNum(Math.round(f * 100)) }) + (left > 5 ? t('st_left', { t: fmtDur(left) }) : ''));
    render(); refreshTrack();
  },
  done: () => {
    markSaved(); setProg(1); save(); endBusy();
    const auto = $('#autoTxt').checked && cur.segs.length;
    if (auto) {
      download(toTXT(true), t('suf_t') + '.txt', 'text/plain');
      setTimeout(() => download(toTXT(false), t('suf_p') + '.txt', 'text/plain'), 700);
    }
    setStatus(t('st_done', { n: bnNum(cur.segs.length) }) + (auto ? t('st_done_dl') : ''));
  },
  tr: m => {
    cur.segs[m.i].tr = m.text; setProg((m.i + 1) / m.total);
    setStatus(t('st_tr', { i: bnNum(m.i + 1), n: bnNum(m.total) }));
    const row = document.querySelector(`.seg[data-i="${m.i}"]`); if (row) row.replaceWith(rowFor(m.i));
  },
  trdone: () => { setProg(1); setStatus(t('st_tr_done')); save(); refreshTrack(); endBusy(); },
  cancelled: () => { setStatus(t('st_cancel')); save(); endBusy(); },
  error: m => { setStatus(t('st_err', { m: m.message })); save(); endBusy(); },
};
$('#stop').onclick = () => { worker.postMessage({ type: 'cancel' }); setStatus(t('st_stopping')); };

// ---------- ফাইল নেওয়া ----------
const drop = $('#drop'), fileIn = $('#file');
drop.onclick = () => fileIn.click();
drop.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileIn.click(); } };
fileIn.onchange = () => fileIn.files[0] && loadFile(fileIn.files[0]);
drop.ondragover = e => { e.preventDefault(); drop.classList.add('over'); };
drop.ondragleave = () => drop.classList.remove('over');
drop.ondrop = e => { e.preventDefault(); drop.classList.remove('over'); const f = e.dataTransfer.files[0]; if (f) loadFile(f); };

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

// Colab-এর .shruti.json (বা অ্যাপের নিজের) লিপি ফাইল খোলা
$('#impBtn').onclick = () => $('#impFile').click();
$('#impFile').onchange = async e => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f || busy) return;
  try {
    const d = JSON.parse(await f.text());
    if (!Array.isArray(d.segs)) throw new Error();
    cur = {
      id: d.youtube ? 'yt-' + d.youtube : Date.now().toString(36),
      name: String(d.name || d.title || f.name), title: String(d.title || ''),
      lang: NLLB[d.lang] ? d.lang : '', model: d.model ? String(d.model) : '', task: d.task === 'translate' ? 'translate' : 'transcribe',
      youtube: /^[\w-]{11}$/.test(d.youtube || '') ? d.youtube : '', url: String(d.url || ''),
      duration: +d.duration || 0, created: +d.created || Date.now(), media: null,
      segs: d.segs.map(s => ({ start: +s.start || 0, end: +s.end || 0, text: String(s.text || ''), ...(s.tr ? { tr: String(s.tr) } : {}), ...(s.low ? { low: true } : {}) })),
    };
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
async function decode(blob) {
  const buf = await blob.arrayBuffer();
  const AC = window.AudioContext || window.webkitAudioContext;
  const ctx = new AC();
  let ab;
  try { ab = await ctx.decodeAudioData(buf); } finally { ctx.close?.(); }
  const len = Math.ceil(ab.duration * 16000);
  const off = new OfflineAudioContext(1, len, 16000);
  const src = off.createBufferSource(); src.buffer = ab; src.connect(off.destination); src.start();
  const out = await off.startRendering();
  return out.getChannelData(0);
}

$('#go').onclick = async () => {
  if (!cur?.media || busy) return;
  if (cur.segs.length && !(await ask(t('ask_redo')))) return;
  beginBusy('asr');
  cur.segs = []; cur.lang = $('#lang').value; cur.model = $('#model').value; cur.task = $('#task').value;
  render(); refreshTrack();
  setStatus(t('st_decode'));
  let audio;
  try { audio = await decode(cur.media); }
  catch (e) { setStatus(t('st_decode_err')); endBusy(); return; }
  if (cur.model.includes('large') && !$('#gpu').checked) setStatus(t('st_large_cpu'));
  worker.postMessage({ type: 'transcribe', audio, model: cur.model, language: cur.lang || null, task: cur.task, gpu: $('#gpu').checked }, [audio.buffer]);
};

// ---------- লেখা দেখানো ----------
const pad = (n, w = 2) => String(n).padStart(w, '0');
function fmt(t) { t = Math.max(0, t); const h = Math.floor(t / 3600), m = Math.floor(t % 3600 / 60), s = Math.floor(t % 60); return (h ? h + ':' + pad(m) : m) + ':' + pad(s); }
function fmtDur(x) { return x > 90 ? t('min', { n: num(Math.round(x / 60)) }) : t('sec', { n: num(Math.round(x)) }); }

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
  for (const id of ['srt', 'vtt', 'txt', 'txtP', 'copy', 'trBtn']) $('#' + id).disabled = !has;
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
const line = s => s.text + (s.tr ? '\n' + s.tr : '');
const toSRT = () => cur.segs.map((s, i) => `${i + 1}\n${ts(s.start, ',')} --> ${ts(s.end, ',')}\n${line(s)}\n`).join('\n');
const toVTT = () => 'WEBVTT\n\n' + cur.segs.map(s => `${ts(s.start, '.')} --> ${ts(s.end, '.')}\n${line(s)}\n`).join('\n');
const titleOf = () => (cur.title || (cur.name || t('untitled')).replace(/\.[^.]+$/, '')).trim();
const modelName = id => { const m = MODELS.find(x => x[0] === id); return m ? t(m[1]).split(' — ')[0] : id; };
function toTXT(withTime = true) {
  const hr = '════════════════════════════════════════';
  const dur = cur.duration || P.dur() || (cur.segs.at(-1)?.end ?? 0);
  const head = [
    hr,
    t('h_title') + ': ' + titleOf(),
    hr,
    t('h_lang') + ': ' + (cur.task === 'translate' ? t('h_en_tr') : cur.lang ? langName(cur.lang) : t('h_auto')) + (cur.trLang ? t('h_with', { l: langName(cur.trLang) }) : ''),
    t('h_dur') + ': ' + bnNum(fmt(dur)),
    t('h_lines') + ': ' + bnNum(cur.segs.length),
    t('h_date') + ': ' + new Date(cur.updated || Date.now()).toLocaleDateString(locale(), { day: 'numeric', month: 'long', year: 'numeric' }),
    ...(cur.model ? [t('h_model') + ': ' + modelName(cur.model)] : []),
    cur.youtube ? t('h_yt') + ': ' + (cur.url || 'https://www.youtube.com/watch?v=' + cur.youtube) : t('h_file') + ': ' + (cur.name || ''),
    hr, '', '',
  ];
  let body;
  if (withTime || cur.trLang) {
    // সময়সহ (অনুবাদ থাকলে সময় ছাড়া সংস্করণেও লাইন ধরে রাখা হয়, যাতে মূল ও অনুবাদ পাশাপাশি থাকে)
    body = cur.segs.map(s => (withTime ? `[${fmt(s.start)}] ` : '') + s.text + (s.tr ? `\n${withTime ? '        ' : '    '}→ ${s.tr}` : '')).join(withTime ? '\n' : '\n\n');
  } else {
    // সময় ছাড়া: পুরো লিপি টানা অনুচ্ছেদে
    const sep = ['zh', 'ja'].includes(cur.lang) ? '' : ' ', paras = [];
    let buf = [], prevEnd = 0, len = 0;
    for (const s of cur.segs) {
      if (buf.length && (s.start - prevEnd > 2.5 || len > 700)) { paras.push(buf.join(sep)); buf = []; len = 0; }
      buf.push(s.text.trim()); len += s.text.length; prevEnd = s.end;
    }
    if (buf.length) paras.push(buf.join(sep));
    body = paras.join('\n\n');
  }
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
fill($('#trSrc'), langOpts(false));
fill($('#trTgt'), langOpts(false), 'bn');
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
  try { await DB.put(cur); }
  catch { try { await DB.put({ ...cur, media: null }); setStatus(t('st_space')); } catch {} }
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
    sm.textContent = `${p.lang ? langName(p.lang) : t('h_auto')} · ${t('lines', { n: bnNum(p.segs.length) })} · ${new Date(p.updated || p.created).toLocaleDateString(locale())}` + (p.media ? '' : t(p.youtube ? 'yt_tag' : 'novid_tag'));
    o.append(sm);
    o.onclick = () => { if (busy) return; cur = p; showMedia(); render(); refreshTrack(); refreshButtons(); $('#go').disabled = !cur.media; histDlg.close(); setStatus(t('st_opened', { n: p.name })); };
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

// ---------- ইন্টারফেসের ভাষা ----------
function rateLabels() { for (const o of $('#rate').options) o.textContent = num(o.value) + '×'; }
function applyLang(l) {
  setUI(l); pref.set('ui', ui); applyStatic();
  for (const b of $('#uil').children) b.setAttribute('aria-pressed', String(b.dataset.l === ui));
  fill($('#lang'), langOpts()); fill($('#model'), modelOpts()); markSaved();
  fill($('#trSrc'), langOpts(false)); fill($('#trTgt'), langOpts(false));
  rateLabels(); render(); refreshTrack();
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

// ---------- অফলাইন (PWA) ----------
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
refreshButtons();
