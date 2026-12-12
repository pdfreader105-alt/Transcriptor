// শ্রুতি — মূল অ্যাপ
const $ = s => document.querySelector(s);

const LANGS = [
  ['', 'স্বয়ংক্রিয় শনাক্ত'], ['ar', 'আরবি'], ['bn', 'বাংলা'], ['en', 'ইংরেজি'], ['ur', 'উর্দু'],
  ['fa', 'ফার্সি'], ['hi', 'হিন্দি'], ['tr', 'তুর্কি'], ['fr', 'ফরাসি'], ['zh', 'চাইনিজ'], ['ja', 'জাপানি'],
];
const NLLB = { ar: 'arb_Arab', bn: 'ben_Beng', en: 'eng_Latn', ur: 'urd_Arab', fa: 'pes_Arab', hi: 'hin_Deva', tr: 'tur_Latn', fr: 'fra_Latn', zh: 'zho_Hans', ja: 'jpn_Jpan' };
const MODELS = [
  ['onnx-community/whisper-tiny', 'Tiny — সবচেয়ে দ্রুত, কম নির্ভুল'],
  ['onnx-community/whisper-base', 'Base — দ্রুত'],
  ['onnx-community/whisper-small', 'Small — ভারসাম্যপূর্ণ (প্রস্তাবিত)'],
  ['onnx-community/whisper-large-v3-turbo', 'Large v3 Turbo — সবচেয়ে নির্ভুল (GPU দরকার)'],
];
const langName = c => (LANGS.find(l => l[0] === c) || [, 'স্বয়ংক্রিয়'])[1];
const bnNum = s => String(s).replace(/\d/g, d => '০১২৩৪৫৬৭৮৯'[d]);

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
const fill = (sel, arr, val) => { sel.innerHTML = ''; for (const [v, t] of arr) sel.add(new Option(t, v)); if (val != null) sel.value = val; };
fill($('#lang'), LANGS, pref.get('lang', ''));
fill($('#model'), MODELS, pref.get('model', 'onnx-community/whisper-small'));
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
worker.onerror = e => { e.preventDefault?.(); setStatus('মডেল-লাইব্রেরি লোড হয়নি। প্রথমবার ইন্টারনেট লাগবে, আর পাতাটি https (যেমন GitHub Pages) বা localhost থেকে খুলতে হবে।'); endBusy(); };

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
    setStatus(fromCache ? 'সংরক্ষিত মডেল খোলা হচ্ছে — ইন্টারনেট খরচ হচ্ছে না…' : (m.kind === 'mt' ? 'অনুবাদ মডেল প্রস্তুত হচ্ছে…' : 'লিপি-মডেল প্রস্তুত হচ্ছে…'));
  },
  dl: m => {
    dl.set(m.file, { l: m.loaded || 0, t: m.total || 0 });
    let l = 0, t = 0; for (const v of dl.values()) { l += v.l; t += v.t; }
    if (!t) return;
    setProg(l / t);
    const mb = `${bnNum((l / 1048576).toFixed(0))} / ${bnNum((t / 1048576).toFixed(0))} MB`;
    setStatus(fromCache ? `সংরক্ষিত মডেল মেমরিতে তোলা হচ্ছে… ${mb} (ডাউনলোড নয়)` : `মডেল ডাউনলোড হচ্ছে… ${mb} — একবারই লাগবে`);
  },
  device: m => { $('#dev').innerHTML = ''; const b = document.createElement('span'); b.className = 'badge'; b.textContent = m.gpu ? 'GPU চলছে' : 'CPU চলছে (ধীর)'; $('#dev').append(b); },
  ready: () => { setProg(0); startedAt = performance.now(); setStatus(busy === 'tr' ? 'অনুবাদ চলছে…' : 'শোনা হচ্ছে ও লেখা হচ্ছে…'); },
  segments: m => {
    cur.segs.push(...m.segs);
    const f = m.done / m.total; setProg(f);
    const el = (performance.now() - startedAt) / 1000, left = f > 0.02 ? el / f - el : 0;
    setStatus(`লেখা হচ্ছে… ${bnNum(Math.round(f * 100))}%` + (left > 5 ? ` — আনুমানিক আর ${bnNum(fmtDur(left))} বাকি` : ''));
    render(); refreshTrack();
  },
  done: () => {
    markSaved(); setProg(1); save(); endBusy();
    const auto = $('#autoTxt').checked && cur.segs.length;
    if (auto) {
      download(toTXT(true), ' - সময়সহ.txt', 'text/plain');
      setTimeout(() => download(toTXT(false), ' - সময় ছাড়া.txt', 'text/plain'), 700);
    }
    setStatus(`শেষ! মোট ${bnNum(cur.segs.length)}টি লাইন। লেখা সংরক্ষিত হয়েছে।` + (auto ? ' সময়সহ ও সময় ছাড়া দুটো TXT ডাউনলোড হয়েছে।' : ''));
  },
  tr: m => {
    cur.segs[m.i].tr = m.text; setProg((m.i + 1) / m.total);
    setStatus(`অনুবাদ চলছে… ${bnNum(m.i + 1)} / ${bnNum(m.total)}`);
    const row = document.querySelector(`.seg[data-i="${m.i}"]`); if (row) row.replaceWith(rowFor(m.i));
  },
  trdone: () => { setProg(1); setStatus('অনুবাদ শেষ ও সংরক্ষিত।'); save(); refreshTrack(); endBusy(); },
  cancelled: () => { setStatus('থামানো হয়েছে। যতটুকু হয়েছে, তা সংরক্ষিত।'); save(); endBusy(); },
  error: m => { setStatus('সমস্যা: ' + m.message); save(); endBusy(); },
};
$('#stop').onclick = () => { worker.postMessage({ type: 'cancel' }); setStatus('থামানো হচ্ছে… (চলমান অংশটি শেষ হলে থামবে)'); };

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
  cur = { id: Date.now().toString(36), name: file.name || 'রেকর্ডিং', created: Date.now(), lang: $('#lang').value, segs: [], media: file, type: file.type };
  showMedia(); render(); refreshButtons();
  $('#go').disabled = false;
  setStatus(file.size > 500 * 1048576 ? 'ফাইলটি অনেক বড় — ফোনে মেমরি ফুরিয়ে যেতে পারে। পারলে ছোট অংশে ভাগ করে দিন।' : 'প্রস্তুত। ভাষা ও মডেল বেছে "লিপি তৈরি শুরু" চাপুন।');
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
  setStatus((link ? 'লিংক কপি হয়েছে। ' : '') + (cURL
    ? 'Colab-এ YOUTUBE_LINKS ঘরে লিংক পেস্ট করে ▶ চাপুন। শেষ হলে .shruti.json ফাইলটি এখানে "লিপি ফাইল খুলুন" দিয়ে খুলুন।'
    : 'Colab খুলছে। File → Upload notebook দিয়ে shruti_youtube.ipynb ফাইলটি দিন, তারপর লিংক বসিয়ে ▶ চাপুন।'));
};
$('#ytPreview').onclick = () => {
  if (busy) return;
  const link = $('#ytUrl').value.trim(), id = ytId(link);
  if (!id) { setStatus('এটি সঠিক ইউটিউব ভিডিও লিংক মনে হচ্ছে না।'); return; }
  cur = { id: 'yt-' + id + '-' + Date.now().toString(36), name: 'YouTube ' + id, created: Date.now(), lang: '', segs: [], media: null, youtube: id, url: link };
  showMedia(); render(); refreshButtons(); $('#go').disabled = true;
  setStatus('ভিডিও দেখানো হচ্ছে। লিপির জন্য "Colab-এ লিপি তৈরি করুন" চাপুন।');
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
    setStatus(`খোলা হয়েছে: ${bnNum(cur.segs.length)}টি লাইন` + (cur.youtube ? ' — ইউটিউব ভিডিওর সাথে মিলিয়ে চলবে।' : '।'));
  } catch { setStatus('এই ফাইলটি শ্রুতির লিপি ফাইল নয়।'); }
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
      $('#recBtn').textContent = 'মাইক্রোফোনে রেকর্ড'; $('#recTime').hidden = true;
      const f = new File(parts, 'রেকর্ডিং ' + new Date().toLocaleString('bn-BD') + '.webm', { type });
      loadFile(f);
    };
    rec.start(1000);
    $('#recBtn').textContent = 'রেকর্ড থামাও'; $('#recTime').hidden = false;
    recTimer = setInterval(() => { $('#recTime').textContent = bnNum(fmt((Date.now() - t0) / 1000)); }, 500);
  } catch (e) { setStatus('মাইক্রোফোন পাওয়া যায়নি: ' + (e.message || e)); }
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
  if (cur.segs.length && !(await ask('আগের লেখা মুছে নতুন করে তৈরি করবেন?'))) return;
  beginBusy('asr');
  cur.segs = []; cur.lang = $('#lang').value; cur.model = $('#model').value; cur.task = $('#task').value;
  render(); refreshTrack();
  setStatus('ফাইল থেকে অডিও বের করা হচ্ছে…');
  let audio;
  try { audio = await decode(cur.media); }
  catch (e) { setStatus('এই ফাইলের অডিও পড়া গেল না। অন্য ফরম্যাট (mp4/mp3/wav) চেষ্টা করুন।'); endBusy(); return; }
  if (cur.model.includes('large') && !$('#gpu').checked) setStatus('সতর্কতা: বড় মডেল CPU-তে খুব ধীরে চলবে।');
  worker.postMessage({ type: 'transcribe', audio, model: cur.model, language: cur.lang || null, task: cur.task, gpu: $('#gpu').checked }, [audio.buffer]);
};

// ---------- লেখা দেখানো ----------
const pad = (n, w = 2) => String(n).padStart(w, '0');
function fmt(t) { t = Math.max(0, t); const h = Math.floor(t / 3600), m = Math.floor(t % 3600 / 60), s = Math.floor(t % 60); return (h ? h + ':' + pad(m) : m) + ':' + pad(s); }
function fmtDur(t) { return t > 90 ? Math.round(t / 60) + ' মিনিট' : Math.round(t) + ' সেকেন্ড'; }

function rowFor(i) {
  const s = cur.segs[i], row = document.createElement('div');
  row.className = 'seg' + (i === activeIdx ? ' on' : '') + (s.low ? ' low' : ''); row.dataset.i = i;
  const tb = document.createElement('button'); tb.className = 't'; tb.textContent = fmt(s.start);
  tb.title = 'এখান থেকে বাজাও'; tb.onclick = () => seek(i);
  const body = document.createElement('div');
  const tx = document.createElement('div'); tx.className = 'tx'; tx.contentEditable = 'true'; tx.spellcheck = false;
  tx.dir = 'auto'; if (cur.task !== 'translate' && cur.lang) tx.lang = cur.lang;
  tx.textContent = s.text;
  tx.oninput = () => { s.text = tx.textContent; if (s.low) { delete s.low; row.classList.remove('low'); lowCount(); } saveSoon(); };
  body.append(tx);
  if (s.tr) { const tr = document.createElement('div'); tr.className = 'tr'; tr.dir = 'auto'; if (cur.trLang) tr.lang = cur.trLang; tr.textContent = s.tr; body.append(tr); }
  const lp = document.createElement('button'); lp.className = 'lp' + (i === loopIdx ? ' act' : ''); lp.textContent = '⟲';
  lp.title = 'এই লাইন বারবার বাজাও'; lp.setAttribute('aria-label', lp.title);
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
    e.innerHTML = busy ? '<b>শোনা হচ্ছে…</b>প্রথম লাইনগুলো কয়েক মুহূর্তে চলে আসবে।' : '<b>এখনো কোনো লেখা নেই</b>ফাইল দিয়ে "লিপি তৈরি শুরু" চাপুন।';
    box.append(e); return;
  }
  const frag = document.createDocumentFragment(); let n = 0;
  cur.segs.forEach((s, i) => {
    if (q && !(s.text + ' ' + (s.tr || '')).toLowerCase().includes(q)) return;
    if (onlyLow && !s.low) return;
    frag.append(rowFor(i)); n++;
  });
  if (!n) { const e = document.createElement('div'); e.className = 'empty'; e.textContent = 'খোঁজার সাথে মেলে এমন কিছু নেই।'; frag.append(e); }
  box.append(frag);
}
$('#q').oninput = render;
let onlyLow = false;
function lowCount() {
  const n = cur?.segs.filter(s => s.low).length || 0, b = $('#lowBtn');
  b.hidden = !n && !onlyLow;
  b.textContent = onlyLow ? 'সব লাইন দেখাও' : `🟡 সন্দেহজনক লাইন (${bnNum(n)})`;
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
    s.onerror = () => rej(new Error('ইউটিউব প্লেয়ার লোড হয়নি — ইন্টারনেট সংযোগ দেখুন।'));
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
  const tr = document.createElement('track'); tr.kind = 'subtitles'; tr.label = 'লেখা'; tr.srclang = cur.lang || 'und'; tr.src = trackURL; tr.default = true;
  vid.append(tr);
  tr.addEventListener('load', () => { tr.track.mode = 'showing'; });
}
$('#cc').onchange = refreshTrack;

// ---------- এক্সপোর্ট ----------
const ts = (t, sep) => { const ms = Math.round(t * 1000); return `${pad(Math.floor(ms / 3600000))}:${pad(Math.floor(ms / 60000) % 60)}:${pad(Math.floor(ms / 1000) % 60)}${sep}${pad(ms % 1000, 3)}`; };
const line = s => s.text + (s.tr ? '\n' + s.tr : '');
const toSRT = () => cur.segs.map((s, i) => `${i + 1}\n${ts(s.start, ',')} --> ${ts(s.end, ',')}\n${line(s)}\n`).join('\n');
const toVTT = () => 'WEBVTT\n\n' + cur.segs.map(s => `${ts(s.start, '.')} --> ${ts(s.end, '.')}\n${line(s)}\n`).join('\n');
const titleOf = () => (cur.title || (cur.name || 'শিরোনামহীন').replace(/\.[^.]+$/, '')).trim();
const modelName = id => { const m = MODELS.find(x => x[0] === id); return m ? m[1].split(' — ')[0] : id; };
function toTXT(withTime = true) {
  const hr = '════════════════════════════════════════';
  const dur = cur.duration || P.dur() || (cur.segs.at(-1)?.end ?? 0);
  const head = [
    hr,
    'শিরোনাম: ' + titleOf(),
    hr,
    'ভাষা: ' + (cur.task === 'translate' ? 'ইংরেজি অনুবাদ' : langName(cur.lang)) + (cur.trLang ? ` (সাথে ${langName(cur.trLang)} অনুবাদ)` : ''),
    'সময়কাল: ' + bnNum(fmt(dur)),
    'মোট লাইন: ' + bnNum(cur.segs.length),
    'তারিখ: ' + new Date(cur.updated || Date.now()).toLocaleDateString('bn-BD', { day: 'numeric', month: 'long', year: 'numeric' }),
    ...(cur.model ? ['মডেল: ' + modelName(cur.model)] : []),
    cur.youtube ? 'ইউটিউব: ' + (cur.url || 'https://www.youtube.com/watch?v=' + cur.youtube) : 'মূল ফাইল: ' + (cur.name || ''),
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
  return head.join('\n') + body + '\n\n' + hr + '\nশেষ\n';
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
$('#txt').onclick = () => download(toTXT(true), ' - সময়সহ.txt', 'text/plain');
$('#txtP').onclick = () => download(toTXT(false), ' - সময় ছাড়া.txt', 'text/plain');
$('#copy').onclick = async () => {
  try { await navigator.clipboard.writeText(toTXT()); setStatus('পুরো লেখা কপি হয়েছে।'); }
  catch { setStatus('কপি করা গেল না — .txt ডাউনলোড করে নিন।'); }
};

// ---------- অনুবাদ ----------
const trDlg = $('#trDlg');
fill($('#trSrc'), LANGS.slice(1));
fill($('#trTgt'), LANGS.slice(1), 'bn');
$('#trBtn').onclick = () => {
  $('#trSrc').value = cur.task === 'translate' ? 'en' : (cur.lang || pref.get('trSrc', 'ar'));
  $('#trTgt').value = pref.get('trTgt', 'bn');
  trDlg.showModal();
};
$('#trX').onclick = () => trDlg.close();
$('#trClear').onclick = () => { cur.segs.forEach(s => delete s.tr); cur.trLang = ''; trDlg.close(); render(); refreshTrack(); save(); };
$('#trGo').onclick = () => {
  const src = $('#trSrc').value, tgt = $('#trTgt').value;
  if (src === tgt) { setStatus('মূল ভাষা আর অনুবাদের ভাষা এক হতে পারে না।'); return; }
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
  catch { try { await DB.put({ ...cur, media: null }); setStatus('জায়গা কম — শুধু লেখা সংরক্ষিত হয়েছে, ভিডিও নয়।'); } catch {} }
}

const histDlg = $('#histDlg');
$('#histBtn').onclick = async () => { await Promise.all([drawHist(), drawStore()]); histDlg.showModal(); };
$('#histX').onclick = () => histDlg.close();
async function drawHist() {
  const box = $('#hist'); box.innerHTML = '';
  let all = [];
  try { all = (await DB.all()).sort((a, b) => (b.updated || b.created) - (a.updated || a.created)); } catch {}
  if (!all.length) { box.innerHTML = '<p class="note">এখনো কিছু সংরক্ষিত নেই।</p>'; return; }
  for (const p of all) {
    const r = document.createElement('div'); r.className = 'hi';
    const o = document.createElement('button'); o.className = 'o';
    o.textContent = p.name;
    const sm = document.createElement('small');
    sm.textContent = `${langName(p.lang)} · ${bnNum(p.segs.length)} লাইন · ${new Date(p.updated || p.created).toLocaleDateString('bn-BD')}` + (p.media ? '' : p.youtube ? ' · ইউটিউব' : ' · ভিডিও ছাড়া');
    o.append(sm);
    o.onclick = () => { if (busy) return; cur = p; showMedia(); render(); refreshTrack(); refreshButtons(); $('#go').disabled = !cur.media; histDlg.close(); setStatus('খোলা হয়েছে: ' + p.name); };
    const d = document.createElement('button'); d.textContent = 'মুছুন';
    d.onclick = async () => { if (!(await ask(`"${p.name}" মুছে ফেলবেন?`, histDlg))) return; await DB.del(p.id); drawHist(); };
    r.append(o, d); box.append(r);
  }
}

// নিজস্ব নিশ্চিতকরণ বাক্স
function ask(msg, over) {
  return new Promise(res => {
    const d = document.createElement('dialog');
    const p = document.createElement('p'); p.textContent = msg;
    const row = document.createElement('div'); row.className = 'row';
    const y = document.createElement('button'); y.className = 'pri'; y.textContent = 'হ্যাঁ';
    const n = document.createElement('button'); n.textContent = 'না';
    row.append(y, n); d.append(p, row); (over || document.body).append(d);
    const done = v => { d.close(); d.remove(); res(v); };
    y.onclick = () => done(true); n.onclick = () => done(false); d.oncancel = () => done(false);
    d.showModal();
  });
}

// ---------- মডেল ও জায়গা ----------
const MT_ID = 'Xenova/nllb-200-distilled-600M';
const ALL_MODELS = [...MODELS, [MT_ID, 'অনুবাদ মডেল (NLLB)']];
async function cachedIds() {
  try {
    const keys = await (await caches.open('transformers-cache')).keys();
    return new Set(ALL_MODELS.map(m => m[0]).filter(id => keys.some(r => r.url.includes('/' + id + '/'))));
  } catch { return new Set(); }
}
// মডেলের তালিকায় "✓ সংরক্ষিত" চিহ্ন
async function markSaved() {
  const have = await cachedIds(), sel = $('#model');
  [...sel.options].forEach(o => { const m = MODELS.find(x => x[0] === o.value); o.textContent = m[1] + (have.has(o.value) ? ' ✓ সংরক্ষিত' : ''); });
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
  p.textContent = (est ? `ব্যবহৃত জায়গা: ${bnNum((est.usage / 1048576).toFixed(0))} MB। ` : '') +
    (kept ? 'স্থায়ী সংরক্ষণ চালু — ব্রাউজার নিজে থেকে মডেল মুছবে না।' : 'স্থায়ী সংরক্ষণ পাওয়া যায়নি — অ্যাপটি "Add to Home screen" করে ইনস্টল করলে সাধারণত চালু হয়।');
  box.append(p);
  if (!have.size) { const n = document.createElement('p'); n.className = 'note'; n.textContent = 'এখনো কোনো মডেল সংরক্ষিত নেই।'; box.append(n); return; }
  for (const [id, label] of ALL_MODELS) {
    if (!have.has(id)) continue;
    const r = document.createElement('div'); r.className = 'hi';
    const t = document.createElement('span'); t.textContent = '✓ ' + label;
    const d = document.createElement('button'); d.textContent = 'মুছুন';
    d.onclick = async () => {
      if (!(await ask(`"${label}" মুছে ফেললে পরেরবার আবার ডাউনলোড লাগবে। মুছবেন?`, histDlg))) return;
      try { const c = await caches.open('transformers-cache'); for (const k of await c.keys()) if (k.url.includes('/' + id + '/')) await c.delete(k); } catch {}
      drawStore(); markSaved();
    };
    r.append(t, d); box.append(r);
  }
}
askPersist(); markSaved();

// ---------- অফলাইন (PWA) ----------
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
refreshButtons();
