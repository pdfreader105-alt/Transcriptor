// শ্রুতি — মডেল চালানোর worker (মূল পাতা যেন আটকে না যায়)
import { pipeline, env } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3';

env.allowLocalModels = false;   // মডেল Hugging Face থেকে আসবে, তারপর ব্রাউজারে ক্যাশ থাকবে
env.useBrowserCache = true;

let asr = null, asrKey = '', mt = null, cancel = false;

async function hasWebGPU() {
  try { return !!(navigator.gpu && await navigator.gpu.requestAdapter()); } catch { return false; }
}

// মডেলটি আগে থেকে ব্রাউজারে সংরক্ষিত আছে কিনা
async function isCached(model) {
  try {
    const c = await caches.open('transformers-cache');
    return (await c.keys()).some(r => r.url.includes('/' + model + '/'));
  } catch { return false; }
}

const onProgress = kind => p => {
  if (p.status === 'progress') postMessage({ type: 'dl', kind, file: p.file, loaded: p.loaded, total: p.total });
};

async function getASR(model, wantGPU) {
  const gpu = wantGPU && await hasWebGPU();
  const key = model + '|' + gpu;
  if (asr && asrKey === key) return asr;
  if (asr?.dispose) { try { await asr.dispose(); } catch {} }
  asr = null;
  postMessage({ type: 'loading', kind: 'asr', cached: await isCached(model) });
  const opts = gpu
    ? { device: 'webgpu', dtype: { encoder_model: 'fp32', decoder_model_merged: 'q4' } }
    : { device: 'wasm', dtype: 'q8' };
  asr = await pipeline('automatic-speech-recognition', model, { ...opts, progress_callback: onProgress('asr') });
  asrKey = key;
  postMessage({ type: 'device', gpu });
  return asr;
}

// নীরব জায়গা খুঁজে ~৩০ সেকেন্ডের চেয়ে ছোট টুকরো করা, যাতে শব্দ মাঝখানে না কাটে
function cutPoints(a, sr) {
  const pts = [0], max = 29 * sr, min = 18 * sr, win = Math.floor(sr * 0.1);
  let pos = 0;
  while (a.length - pos > max) {
    let best = pos + max, bestE = Infinity;
    for (let x = pos + min; x + win < pos + max; x += win) {
      let e = 0;
      for (let k = x; k < x + win; k++) e += a[k] * a[k];
      if (e < bestE) { bestE = e; best = x + (win >> 1); }
    }
    pts.push(best); pos = best;
  }
  pts.push(a.length);
  return pts;
}

function rms(a) { let e = 0; for (let i = 0; i < a.length; i += 4) e += a[i] * a[i]; return Math.sqrt(e / (a.length / 4)); }

async function transcribe(m) {
  cancel = false;
  const t = await getASR(m.model, m.gpu);
  postMessage({ type: 'ready' });
  const sr = 16000, a = m.audio, pts = cutPoints(a, sr);
  for (let i = 0; i < pts.length - 1; i++) {
    if (cancel) { postMessage({ type: 'cancelled' }); return; }
    const s = pts[i], e = pts[i + 1], slice = a.subarray(s, e);
    const off = s / sr, dur = (e - s) / sr;
    let segs = [];
    if (rms(slice) > 0.004) {        // একদম নীরব অংশ বাদ — না হলে মডেল আজগুবি লেখা বানায়
      const opts = { task: m.task, return_timestamps: true };
      if (m.language) opts.language = m.language;
      const out = await t(slice, opts);
      const chunks = out.chunks?.length ? out.chunks : [{ timestamp: [0, dur], text: out.text || '' }];
      segs = chunks.map(c => {
        const st = Math.max(0, c.timestamp?.[0] ?? 0);
        const en = Math.min(dur, c.timestamp?.[1] ?? dur);
        return { start: off + st, end: off + Math.max(en, st + 0.3), text: (c.text || '').trim() };
      }).filter(c => c.text);
    }
    postMessage({ type: 'segments', segs, done: e, total: a.length });
  }
  postMessage({ type: 'done' });
}

async function translate(m) {
  cancel = false;
  if (!mt) {
    postMessage({ type: 'loading', kind: 'mt', cached: await isCached('Xenova/nllb-200-distilled-600M') });
    mt = await pipeline('translation', 'Xenova/nllb-200-distilled-600M', { dtype: 'q8', progress_callback: onProgress('mt') });
  }
  postMessage({ type: 'ready' });
  for (let i = 0; i < m.texts.length; i++) {
    if (cancel) { postMessage({ type: 'cancelled' }); return; }
    const src = m.texts[i];
    let text = '';
    if (src.trim()) {
      const o = await mt(src, { src_lang: m.src, tgt_lang: m.tgt, max_length: 400 });
      text = o?.[0]?.translation_text || '';
    }
    postMessage({ type: 'tr', i, text, total: m.texts.length });
  }
  postMessage({ type: 'trdone' });
}

self.onmessage = async ({ data: m }) => {
  if (m.type === 'cancel') { cancel = true; return; }
  try {
    if (m.type === 'transcribe') await transcribe(m);
    else if (m.type === 'translate') await translate(m);
  } catch (err) {
    postMessage({ type: 'error', message: String(err?.message || err) });
  }
};
