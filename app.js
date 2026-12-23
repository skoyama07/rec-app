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
const VERSION = '2026-12-23';
const CHUNK_MS = 5000;      // 予備保存の間隔
const READ_AT_ONCE = 200;   // かけらを一度に読む数
const SLOW_MS = 30000;      // これだけ進まなければ案内を出す

let dbp = null;
function db() {
  if (dbp) return dbp;
  const p = new Promise((resolve, reject) => {
    const r = indexedDB.open('rec-app', 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('chunks', { keyPath: ['sid', 'idx'] });
      d.createObjectStore('sessions', { keyPath: 'sid' });
      d.createObjectStore('recs', { keyPath: 'id' });
    };
    r.onsuccess = () => {
      const d = r.result;
      // 接続が切れたら、次に使うときに開き直す
      d.onclose = () => { if (dbp === p) dbp = null; };
      d.onversionchange = () => { d.close(); if (dbp === p) dbp = null; };
      resolve(d);
    };
    r.onerror = () => { if (dbp === p) dbp = null; reject(r.error); };
  });
  dbp = p;
  return p;
}
function dropDb() {
  const p = dbp;
  dbp = null;
  if (p) p.then((d) => d.close()).catch(() => {});
}
async function txOnce(stores, mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction(stores, mode);
    let out, err = null;
    t.oncomplete = () => resolve(out);
    t.onabort = () => reject(err || t.error || new Error('保存の処理が取り消されました'));
    let p;
    try { p = Promise.resolve(fn(t)); } catch (e) { p = Promise.reject(e); }
    p.then((v) => { out = v; }, (e) => { err = e; try { t.abort(); } catch (_) { reject(e); } });
  });
}
// 失敗したら、接続を開き直して 1 回だけやり直す（fn は 2 回走っても同じ結果になるように書く）
async function tx(stores, mode, fn) {
  try { return await txOnce(stores, mode, fn); }
  catch (e) { dropDb(); return txOnce(stores, mode, fn); }
}
const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

const putChunk = (sid, idx, blob) => tx(['chunks'], 'readwrite', (t) => { t.objectStore('chunks').put({ sid, idx, blob }); });
const putSession = (s) => tx(['sessions'], 'readwrite', (t) => { t.objectStore('sessions').put(s); });
const allRecs = () => tx(['recs'], 'readonly', (t) => req(t.objectStore('recs').getAll()));
const delRec = (id) => tx(['recs'], 'readwrite', (t) => { t.objectStore('recs').delete(id); });

// かけらを番号順に、少しずつ読む
async function readParts(sid, step = () => {}) {
  const parts = [];
  let last = -1;
  for (;;) {
    const range = IDBKeyRange.bound([sid, last], [sid, Number.MAX_SAFE_INTEGER], true, false);
    const got = await tx(['chunks'], 'readonly', (t) => req(t.objectStore('chunks').getAll(range, READ_AT_ONCE)));
    for (const c of got) parts.push(c.blob);
    step(`かけらの読み出し（${parts.length} 個）`);
    if (got.length < READ_AT_ONCE) return parts;
    last = got[got.length - 1].idx;
  }
}

// 予備保存したかけらを1つの録音にまとめ、かけらを消す。同じ録音を同時に 2 回まとめない
const finalizing = new Map();
function finalize(sid, nameSuffix = '', step = () => {}) {
  if (!finalizing.has(sid)) {
    finalizing.set(sid, finalizeOnce(sid, nameSuffix, step).finally(() => finalizing.delete(sid)));
  }
  return finalizing.get(sid);
}
async function finalizeOnce(sid, nameSuffix, step) {
  for (let i = 0; i < 3; i++) {
    step('録音の情報の読み出し');
    const [s, done] = await tx(['sessions', 'recs'], 'readonly', (t) =>
      Promise.all([req(t.objectStore('sessions').get(sid)), req(t.objectStore('recs').get(sid))]));
    if (!s) return done || null;   // もうまとめ終わっている
    const parts = await readParts(sid, step);
    let rec = null;
    if (parts.length) {
      const blob = new Blob(parts, { type: fileType(s.mime) });
      const names = new Set((await allRecs()).map((r) => r.name));
      let name = s.name + nameSuffix, n = 2;
      while (names.has(name)) name = `${s.name}${nameSuffix}_${n++}`;
      rec = { id: sid, name, mime: s.mime, blob, size: blob.size, createdAt: s.startedAt, duration: s.duration || 0 };
    }
    step(`1 本にして書き戻し（${parts.length} 個）`);
    const range = IDBKeyRange.bound([sid, 0], [sid, Number.MAX_SAFE_INTEGER]);
    // 録音の保存とかけらの削除は、両方起きるか、両方起きないか。読んだ後にかけらが増えていたら何もしない
    const r = await tx(['chunks', 'sessions', 'recs'], 'readwrite', async (t) => {
      const [still, count, old] = await Promise.all([
        req(t.objectStore('sessions').get(sid)), req(t.objectStore('chunks').count(range)), req(t.objectStore('recs').get(sid))]);
      if (!still) return { rec: old || null };
      if (count !== parts.length) return { again: true };
      if (rec) t.objectStore('recs').put(rec);
      t.objectStore('chunks').delete(range);
      t.objectStore('sessions').delete(sid);
      return { rec };
    });
    if (!r.again) return r.rec;
  }
  throw new Error('まとめている間に、かけらの数が変わりました');
}

// ---------- 保存の記録（止まった段階を、開き直しても見られるように残す） ----------
function readLog() { try { return JSON.parse(localStorage.getItem('savelog')) || []; } catch (e) { return []; } }
function writeLog(entry) {
  try {
    const log = readLog().filter((x) => x.run !== entry.run);
    log.push(entry);
    localStorage.setItem('savelog', JSON.stringify(log.slice(-10)));
  } catch (e) { /* 記録できなくても保存は続ける */ }
}
function showLog() {
  const line = (x) => `${new Date(x.start).toLocaleString('ja-JP')} ${x.name}: ` +
    (x.ok ? `${((x.at - x.start) / 1000).toFixed(1)} 秒で保存` : `「${x.stage}」で止まった${x.error ? `（${x.error}）` : ''}`);
  $('savelog').textContent = `版 ${VERSION}\n` + readLog().slice().reverse().map(line).join('\n');
}

// ---------- 保存の進み具合・失敗の案内 ----------
function cardFor(sid) {
  let el = document.getElementById('save-' + sid);
  if (!el) {
    el = document.createElement('section');
    el.className = 'panel';
    el.id = 'save-' + sid;
    $('savearea').appendChild(el);
  }
  return {
    set(text, buttons = []) {
      el.textContent = '';
      const m = document.createElement('div');
      m.className = buttons.length ? 'msg' : 'hint';
      m.textContent = text;
      el.appendChild(m);
      if (!buttons.length) return;
      const act = document.createElement('div');
      act.className = 'actions';
      buttons.forEach(([label, fn], i) => {
        const b = document.createElement('button');
        b.className = i ? 'small' : 'small primary';
        b.textContent = label;
        b.onclick = fn;
        act.appendChild(b);
      });
      el.appendChild(act);
    },
    remove() { el.remove(); },
  };
}

// 録音 1 本をまとめる。できたら録音、音が無ければ null、失敗なら undefined を返す（失敗してもかけらは消えない）
// info = { sid, name, mime }、job は今止めた録音（復元のときは無し）
async function saveSession(info, suffix = '', job = null) {
  const { sid, name } = info;
  const card = cardFor(sid);
  const entry = { run: `${sid}-${Date.now()}`, name, start: Date.now(), at: Date.now(), stage: '', ok: false };
  let moved = performance.now();
  const step = (stage) => {
    moved = performance.now();
    entry.stage = stage; entry.at = Date.now();
    writeLog(entry);
    card.set(`「${name}」を保存しています… ${stage}`);
  };
  const unsaved = () => (job ? job.unsaved.size : 0);
  const reopen = () => {
    if (state.recording) { setMsg('録音を止めてから、開き直してください。'); return; }
    if (unsaved() && !confirm(`まだ書き込めていない音が約 ${unsaved() * CHUNK_MS / 1000} 秒あります。開き直すと、その分は消えます。開き直しますか？`)) return;
    location.reload();
  };
  const retry = async () => { await saveSession(info, suffix, job); render(); };
  let slow = false;
  const watch = setInterval(() => {
    if (performance.now() - moved < SLOW_MS) { slow = false; return; }
    if (slow) return;
    slow = true;
    card.set(`「${name}」の保存に時間がかかっています（${entry.stage}）。\n録音はこの iPhone の中に残っています。しばらく待っても終わらなければ、下のボタンで開き直してください。それでも直らなければ、アプリを終了して開き直してください。`,
      [['開き直して取り戻す', reopen]]);
  }, 1000);
  try {
    if (job) {
      step('最後のかけらの書き込み');
      await job.saving;
      await flush(job);
      step('長さの書き込み');
      await tx(['sessions'], 'readwrite', async (t) => {
        const s = await req(t.objectStore('sessions').get(sid));
        if (s) { s.duration = job.duration || 0; t.objectStore('sessions').put(s); }
      });
    }
    const rec = await finalize(sid, suffix, step);
    entry.ok = true; entry.at = Date.now();
    writeLog(entry);
    card.remove();
    return rec;
  } catch (e) {
    entry.error = String(e && (e.name && e.message ? `${e.name}: ${e.message}` : e));
    writeLog(entry);
    card.set(`「${name}」をまとめられませんでした（${entry.stage}、${entry.error}）。\n録音はこの iPhone の中に残っています。iPhone の空き容量を確かめて、もう一度まとめてください。` +
      (unsaved() ? `\nまだ書き込めていない音が約 ${unsaved() * CHUNK_MS / 1000} 秒あります。終わるまでアプリを閉じないでください。` : ''),
      [['もう一度まとめる', retry], ['まとめずに共有する', () => shareParts(info, job, card, retry)]]);
    return undefined;
  } finally {
    clearInterval(watch);
    showLog();
  }
}

// どうしてもまとめられないときの逃げ道。かけらから直接ファイルを作る（かけらは消さない）
async function shareParts(info, job, card, retry) {
  card.set('共有の準備をしています…');
  try {
    const parts = await readParts(info.sid);
    if (job) for (const k of [...job.unsaved.keys()].sort((a, b) => a - b)) parts.push(job.unsaved.get(k));
    const blob = new Blob(parts, { type: fileType(info.mime) });
    const url = URL.createObjectURL(blob);
    // 準備に時間がかかると共有の画面を出せないので、もう一度押してもらう
    card.set(`準備ができました（${fmtSize(blob.size)}）。`,
      [['共有する', () => shareRec({ blob, mime: info.mime }, `${info.name}.${extFor(info.mime)}`, url)], ['もう一度まとめる', retry]]);
  } catch (e) {
    card.set('準備できませんでした（' + e + '）。録音はこの iPhone の中に残っています。', [['もう一度まとめる', retry]]);
  }
}

async function recoverUnfinished() {
  const ss = await tx(['sessions'], 'readonly', (t) => req(t.objectStore('sessions').getAll()));
  let n = 0;
  for (const s of ss) {
    if (state.job && state.job.sid === s.sid) continue;
    if (await saveSession(s, '_復元')) { n++; await render(); }
  }
  if (n) setMsg(`前回途中で止まった録音を ${n} 件取り戻しました（名前の末尾に「_復元」）。`);
}

// ---------- 録音 ----------
const state = { recording: false, starting: false, saving: false, job: null, rec: null, stream: null, ctx: null,
  gain: null, limiter: null, analyser: null, dest: null, startAt: 0, timer: null, raf: 0, wake: null };

// 手元に残っているかけらを、番号順に書き込む。書けたものから手元を空ける
async function flush(job) {
  for (const idx of [...job.unsaved.keys()].sort((a, b) => a - b)) {
    await putChunk(job.sid, idx, job.unsaved.get(idx));
    job.unsaved.delete(idx);
  }
}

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
  if (state.starting) return;
  if (state.saving) { setMsg('前の録音を保存しています。終わってから始めてください。'); return; }
  state.starting = true;
  try { await startRecording(); }
  catch (e) {
    if (state.stream) state.stream.getTracks().forEach((t) => t.stop());
    if (state.ctx) state.ctx.close().catch(() => {});
    state.stream = state.ctx = null;
    setMsg('録音を始められませんでした。アプリを開き直してください。(' + e + ')');
  } finally { state.starting = false; }
}

async function startRecording() {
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

  const name = cleanName($('name').value);
  $('name').value = name;
  // この録音だけの入れ物。次の録音と混ざらないように、番号も未保存のかけらもここに持つ
  const job = { sid: 'r' + Date.now(), name, mime: usedMime, idx: 0, unsaved: new Map(), saving: Promise.resolve(), stopped: false, late: false };
  await putSession({ sid: job.sid, name, mime: usedMime, startedAt: Date.now(), duration: 0 });
  state.job = job;

  state.rec.ondataavailable = (ev) => {
    if (!ev.data || !ev.data.size) return;
    job.unsaved.set(job.idx++, ev.data);
    job.saving = job.saving.then(() => flush(job)).catch((e) => {
      setMsg(`予備保存に失敗しました（未保存 ${job.unsaved.size} 個。次の保存でやり直します）。iPhoneの空き容量を確かめてください。(${e})`);
    });
  };
  state.rec.onstop = () => onStopped(job);

  const track = state.stream.getAudioTracks()[0];
  track.onended = () => { if (state.recording) { setMsg('マイクが止められたので、ここまでを保存しました。'); stop(); } };
  ctx.onstatechange = () => {
    if (state.recording && ctx.state !== 'running') setMsg('電話などで録音が中断されています。アプリに戻ると続きます。');
  };

  state.rec.start(CHUNK_MS);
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
  const job = state.job;
  if (job && job.unsaved.size >= 3) {
    job.late = true;
    setMsg(`予備保存が遅れています（未保存 約 ${job.unsaved.size * CHUNK_MS / 1000} 秒）。早めに録音を止めて、保存できるか確かめてください。`);
  } else if (job && job.late && !job.unsaved.size) { job.late = false; setMsg(''); }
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
  const job = state.job;
  job.duration = (performance.now() - state.startAt) / 1000;
  try { state.rec.stop(); } catch (e) { onStopped(job); }
}

async function onStopped(job) {
  if (job.stopped) return;
  job.stopped = true;
  if (job.duration === undefined) job.duration = (performance.now() - state.startAt) / 1000;
  state.recording = false;
  state.saving = true;
  clearInterval(state.timer);
  cancelAnimationFrame(state.raf);
  if (state.stream) state.stream.getTracks().forEach((t) => t.stop());
  if (state.ctx) state.ctx.close().catch(() => {});
  if (state.wake) state.wake.release().catch(() => {});
  state.job = state.stream = state.ctx = state.rec = state.gain = state.limiter = state.analyser = state.dest = state.wake = null;
  $('rec').classList.remove('on');
  $('hint').textContent = '保存しています…';
  $('meter').firstElementChild.style.width = '0%';

  const rec = await saveSession(job, '', job);
  state.saving = false;
  $('hint').textContent = 'タップで録音開始';
  $('name').disabled = false;
  $('raw').disabled = false;
  $('name').value = defaultName();
  $('timer').textContent = '00:00';
  if (rec === null) setMsg('録音できた音がありませんでした。');
  render();
}

// ---------- 一覧・共有 ----------
let urls = [];
async function render() {
  const recs = (await allRecs()).sort((a, b) => b.createdAt - a.createdAt);
  urls.forEach((u) => URL.revokeObjectURL(u));
  urls = [];
  const list = $('list');
  list.textContent = '';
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

// 案内と記録の置き場所は、ここで作る（古い index.html と組み合わさっても動くように）
function makeAreas() {
  const area = document.createElement('div');
  area.id = 'savearea';
  $('list').closest('section').before(area);
  const log = document.createElement('div');
  log.id = 'savelog';
  log.className = 'meta';
  log.style.whiteSpace = 'pre-wrap';
  document.querySelector('main').appendChild(log);
}

(function init() {
  makeAreas();
  showLog();
  if (localStorage.getItem('gain') !== null) $('gain').value = localStorage.getItem('gain');
  if (localStorage.getItem('limiter') !== null) $('limiter').checked = localStorage.getItem('limiter') === '1';
  if (localStorage.getItem('raw') !== null) $('raw').checked = localStorage.getItem('raw') === '1';
  showGain();
  $('name').value = defaultName();
  // 一覧を先に出す。復元が止まっても、ほかの録音は使える
  render().then(recoverUnfinished).catch((e) => setMsg('保存場所を開けませんでした: ' + e));
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
})();
