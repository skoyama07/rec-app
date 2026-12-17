'use strict';

// ---------- 小さな道具 ----------
const $ = (id) => document.getElementById(id);
const pad = (n) => String(n).padStart(2, '0');

function defaultName(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`;
}
function cleanName(s) {
  const t = (s || '').replace(/[\\/:*?"<>|\n\r\t]/g, '_').replace(/\.(m4a|mp4|webm)$/i, '').trim();
  return t || defaultName();
}
function fmtTime(sec) {
  sec = Math.floor(sec);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}
function fmtSize(b) {
  return b > 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB';
}
function extFor(mime) { return /webm/.test(mime) ? 'webm' : /ogg/.test(mime) ? 'ogg' : 'm4a'; }
function fileType(mime) { return (mime || 'audio/mp4').split(';')[0]; }
function setMsg(t) { $('msg').textContent = t || ''; }

// ---------- 保存（IndexedDB） ----------
let dbp = null;
function db() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const r = indexedDB.open('rec-app', 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('chunks', { keyPath: ['sid', 'idx'] });
      d.createObjectStore('sessions', { keyPath: 'sid' });
      d.createObjectStore('recs', { keyPath: 'id' });
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  return dbp;
}
async function tx(stores, mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction(stores, mode);
    let out;
    Promise.resolve(fn(t)).then((v) => { out = v; });
    t.oncomplete = () => resolve(out);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}
const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

const putChunk = (sid, idx, blob) => tx(['chunks'], 'readwrite', (t) => { t.objectStore('chunks').put({ sid, idx, blob }); });
const putSession = (s) => tx(['sessions'], 'readwrite', (t) => { t.objectStore('sessions').put(s); });
const allRecs = () => tx(['recs'], 'readonly', (t) => req(t.objectStore('recs').getAll()));
const delRec = (id) => tx(['recs'], 'readwrite', (t) => { t.objectStore('recs').delete(id); });

async function chunksOf(sid) {
  const range = IDBKeyRange.bound([sid, 0], [sid, Number.MAX_SAFE_INTEGER]);
  return tx(['chunks'], 'readonly', (t) => req(t.objectStore('chunks').getAll(range)));
}
// 予備保存したかけらを1つの録音にまとめ、かけらを消す
async function finalize(sid, nameSuffix = '') {
  const s = await tx(['sessions'], 'readonly', (t) => req(t.objectStore('sessions').get(sid)));
  if (!s) return null;
  const parts = (await chunksOf(sid)).sort((a, b) => a.idx - b.idx).map((c) => c.blob);
  let rec = null;
  if (parts.length) {
    const blob = new Blob(parts, { type: fileType(s.mime) });
    const names = new Set((await allRecs()).map((r) => r.name));
    let name = s.name + nameSuffix, n = 2;
    while (names.has(name)) name = `${s.name}${nameSuffix}_${n++}`;
    rec = { id: sid, name, mime: s.mime, blob, size: blob.size, createdAt: s.startedAt, duration: s.duration || 0 };
  }
  const range = IDBKeyRange.bound([sid, 0], [sid, Number.MAX_SAFE_INTEGER]);
  await tx(['chunks', 'sessions', 'recs'], 'readwrite', (t) => {
    if (rec) t.objectStore('recs').put(rec);
    t.objectStore('chunks').delete(range);
    t.objectStore('sessions').delete(sid);
  });
  return rec;
}
async function recoverUnfinished() {
  const ss = await tx(['sessions'], 'readonly', (t) => req(t.objectStore('sessions').getAll()));
  let n = 0;
  for (const s of ss) {
    if (state.sid === s.sid) continue;
    if (await finalize(s.sid, '_復元')) n++;
  }
  if (n) setMsg(`前回途中で止まった録音を ${n} 件取り戻しました（名前の末尾に「_復元」）。`);
}

// ---------- 録音 ----------
const state = { recording: false, sid: null, idx: 0, rec: null, stream: null, ctx: null,
  gain: null, limiter: null, analyser: null, dest: null, startAt: 0, timer: null, raf: 0, wake: null, pending: Promise.resolve() };

function dbToGain(db) { return Math.pow(10, db / 20); }

function pickMime() {
  const c = ['audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/webm;codecs=opus', 'audio/webm'];
  if (window.MediaRecorder && MediaRecorder.isTypeSupported) {
    for (const m of c) if (MediaRecorder.isTypeSupported(m)) return m;
  }
  return '';
}

function wireLimiter() {
  if (!state.gain) return;
  state.gain.disconnect();
  if (state.limiter) state.limiter.disconnect();
  if ($('limiter').checked) {
    state.gain.connect(state.limiter);
    state.limiter.connect(state.analyser);
  } else {
    state.gain.connect(state.analyser);
  }
}

async function getMic() {
  const raw = $('raw').checked;
  const off = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
  const stream = await navigator.mediaDevices.getUserMedia({ audio: raw ? { ...off, channelCount: 1 } : true, video: false });
  if (raw) {
    // Safari では最初の指定が効かないことがあるので、もう一度かける
    const tr = stream.getAudioTracks()[0];
    try { await tr.applyConstraints(off); } catch (e) { /* 効かなくても録音は続ける */ }
  }
  return stream;
}

async function start() {
  setMsg('');
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    setMsg('このブラウザではマイクが使えません。iPhoneのSafariで https のページを開いてください。');
    return;
  }
  if (!window.MediaRecorder) {
    setMsg('このブラウザは録音（MediaRecorder）に対応していません。iOSを新しくしてください。');
    return;
  }
  // iPhoneでは音の処理はタップの中で始める必要がある
  const AC = window.AudioContext || window.webkitAudioContext;
  state.ctx = new AC();
  state.ctx.resume();

  try {
    state.stream = await getMic();
  } catch (e) {
    state.ctx.close();
    state.ctx = null;
    setMsg('マイクが使えませんでした。設定 > Safari > マイク で「許可」か「確認」にしてから、もう一度試してください。\n(' + (e.name || e) + ')');
    return;
  }

  const ctx = state.ctx;
  const src = ctx.createMediaStreamSource(state.stream);
  state.gain = ctx.createGain();
  state.gain.gain.value = dbToGain(+$('gain').value);
  state.limiter = ctx.createDynamicsCompressor();
  state.limiter.threshold.value = -3;
  state.limiter.knee.value = 0;
  state.limiter.ratio.value = 20;
  state.limiter.attack.value = 0.003;
  state.limiter.release.value = 0.15;
  state.analyser = ctx.createAnalyser();
  state.analyser.fftSize = 2048;
  state.dest = ctx.createMediaStreamDestination();
  src.connect(state.gain);
  wireLimiter();
  state.analyser.connect(state.dest);

  const mime = pickMime();
  try {
    state.rec = mime ? new MediaRecorder(state.dest.stream, { mimeType: mime, audioBitsPerSecond: 128000 })
                     : new MediaRecorder(state.dest.stream);
  } catch (e) {
    state.rec = new MediaRecorder(state.dest.stream);
  }
  const usedMime = state.rec.mimeType || mime || 'audio/mp4';

  state.sid = 'r' + Date.now();
  state.idx = 0;
  const name = cleanName($('name').value);
  $('name').value = name;
  await putSession({ sid: state.sid, name, mime: usedMime, startedAt: Date.now(), duration: 0 });

  state.rec.ondataavailable = (ev) => {
    if (!ev.data || !ev.data.size) return;
    const idx = state.idx++;
    const sid = state.sid;
    state.pending = state.pending.then(() => putChunk(sid, idx, ev.data)).catch((e) => {
      setMsg('予備保存に失敗しました。iPhoneの空き容量を確かめてください。(' + e + ')');
    });
  };
  state.rec.onstop = onStopped;

  const track = state.stream.getAudioTracks()[0];
  track.onended = () => { if (state.recording) { setMsg('マイクが止められたので、ここまでを保存しました。'); stop(); } };
  ctx.onstatechange = () => {
    if (state.recording && ctx.state !== 'running') setMsg('電話などで録音が中断されています。アプリに戻ると続きます。');
  };

  state.rec.start(1000);
  state.recording = true;
  state.startAt = performance.now();
  $('rec').classList.add('on');
  $('hint').textContent = '録音中… タップで停止';
  $('name').disabled = true;
  $('raw').disabled = true;
  state.timer = setInterval(tick, 250);
  meterLoop();
  keepAwake();
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
}

function tick() {
  const sec = (performance.now() - state.startAt) / 1000;
  $('timer').textContent = fmtTime(sec);
}

function meterLoop() {
  const buf = new Float32Array(state.analyser.fftSize);
  let hold = 0, holdT = 0;
  const step = () => {
    if (!state.recording) return;
    state.analyser.getFloatTimeDomainData(buf);
    let peak = 0;
    for (let i = 0; i < buf.length; i++) { const v = Math.abs(buf[i]); if (v > peak) peak = v; }
    const db = peak > 0 ? 20 * Math.log10(peak) : -Infinity;
    const pct = Math.max(0, Math.min(100, ((db + 60) / 60) * 100));
    $('meter').firstElementChild.style.width = pct + '%';
    const now = performance.now();
    if (db > hold || now - holdT > 1000) { hold = db; holdT = now; }
    $('peak').textContent = isFinite(hold) ? hold.toFixed(0) + ' dB' : '-∞ dB';
    $('meter').classList.toggle('clip', peak >= 0.99);
    state.raf = requestAnimationFrame(step);
  };
  step();
}

async function keepAwake() {
  try {
    if ('wakeLock' in navigator) state.wake = await navigator.wakeLock.request('screen');
  } catch (e) { /* 対応していない iOS では画面の自動ロックを切ってください */ }
}

function stop() {
  if (!state.recording) return;
  state.recording = false;
  const s = (performance.now() - state.startAt) / 1000;
  state.duration = s;
  try { state.rec.stop(); } catch (e) { onStopped(); }
}

async function onStopped() {
  clearInterval(state.timer);
  cancelAnimationFrame(state.raf);
  if (state.stream) state.stream.getTracks().forEach((t) => t.stop());
  if (state.ctx) state.ctx.close().catch(() => {});
  if (state.wake) { state.wake.release().catch(() => {}); state.wake = null; }
  $('rec').classList.remove('on');
  $('hint').textContent = '保存しています…';
  $('meter').firstElementChild.style.width = '0%';

  const sid = state.sid;
  await state.pending;
  const s = await tx(['sessions'], 'readonly', (t) => req(t.objectStore('sessions').get(sid)));
  if (s) { s.duration = state.duration || 0; await putSession(s); }
  const rec = await finalize(sid);
  state.sid = null;
  state.stream = state.ctx = state.rec = state.gain = state.limiter = state.analyser = state.dest = null;

  $('hint').textContent = 'タップで録音開始';
  $('name').disabled = false;
  $('raw').disabled = false;
  $('name').value = defaultName();
  $('timer').textContent = '00:00';
  if (!rec) setMsg('録音できた音がありませんでした。');
  render();
}

// ---------- 一覧・共有 ----------
let urls = [];
async function render() {
  urls.forEach((u) => URL.revokeObjectURL(u));
  urls = [];
  const list = $('list');
  list.textContent = '';
  const recs = (await allRecs()).sort((a, b) => b.createdAt - a.createdAt);
  if (!recs.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'まだありません';
    list.appendChild(li);
    return;
  }
  for (const r of recs) {
    const li = document.createElement('li');
    const fname = `${r.name}.${extFor(r.mime)}`;
    const nm = document.createElement('div'); nm.className = 'name'; nm.textContent = fname;
    const meta = document.createElement('div'); meta.className = 'meta';
    meta.textContent = `${new Date(r.createdAt).toLocaleString('ja-JP')} ・ ${fmtTime(r.duration || 0)} ・ ${fmtSize(r.size)}`;
    const url = URL.createObjectURL(r.blob); urls.push(url);
    const au = document.createElement('audio'); au.controls = true; au.preload = 'none'; au.src = url;
    const act = document.createElement('div'); act.className = 'actions';
    const share = document.createElement('button'); share.className = 'small primary'; share.textContent = '共有・保存';
    share.onclick = () => shareRec(r, fname, url);
    const del = document.createElement('button'); del.className = 'small danger'; del.textContent = '削除';
    del.onclick = async () => {
      if (!confirm(`「${fname}」をこのiPhoneから消しますか？`)) return;
      await delRec(r.id); render();
    };
    act.append(share, del);
    li.append(nm, meta, au, act);
    list.appendChild(li);
  }
}

async function shareRec(r, fname, url) {
  const file = new File([r.blob], fname, { type: fileType(r.mime) });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file] }); return; }
    catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = url; a.download = fname;
  document.body.appendChild(a); a.click(); a.remove();
}

// ---------- 画面 ----------
function showGain() { $('gainval').textContent = '+' + $('gain').value + ' dB'; }
$('gain').addEventListener('input', () => {
  showGain();
  localStorage.setItem('gain', $('gain').value);
  if (state.gain) state.gain.gain.setTargetAtTime(dbToGain(+$('gain').value), state.ctx.currentTime, 0.02);
});
$('limiter').addEventListener('change', () => { localStorage.setItem('limiter', $('limiter').checked ? '1' : '0'); wireLimiter(); });
$('raw').addEventListener('change', () => localStorage.setItem('raw', $('raw').checked ? '1' : '0'));
$('rec').addEventListener('click', () => (state.recording ? stop() : start()));
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.recording) {
    keepAwake();
    if (state.ctx && state.ctx.state !== 'running') state.ctx.resume().catch(() => {});
  }
});
window.addEventListener('pagehide', () => { if (state.recording) try { state.rec.requestData(); } catch (e) {} });

(function init() {
  if (localStorage.getItem('gain') !== null) $('gain').value = localStorage.getItem('gain');
  if (localStorage.getItem('limiter') !== null) $('limiter').checked = localStorage.getItem('limiter') === '1';
  if (localStorage.getItem('raw') !== null) $('raw').checked = localStorage.getItem('raw') === '1';
  showGain();
  $('name').value = defaultName();
  recoverUnfinished().then(render).catch((e) => setMsg('保存場所を開けませんでした: ' + e));
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
})();
