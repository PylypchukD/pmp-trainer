'use strict';
/* Тренажер PMP. Усе зберігається лише на цьому пристрої (IndexedDB). */

const EXAM_N = 180, EXAM_MIN = 240, LOCK_AFTER = 5 * 60 * 1000, L = 'ABCDEFGH';
const $ = (s) => document.querySelector(s);
const app = $('#app'), sheet = $('#sheet');
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const plural = (n, a, b, c) => { const d = n % 10, h = n % 100; return d === 1 && h !== 11 ? a : d >= 2 && d <= 4 && (h < 12 || h > 14) ? b : c; };
const nQ = (n) => n + ' ' + plural(n, 'питання', 'питання', 'питань');
const uid = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');

/* ---------- сховище ---------- */
let idb;
const openDb = () => new Promise((ok, no) => {
  const r = indexedDB.open('pmp-trainer', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('kv');
  r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error);
});
const tx = (mode, fn) => new Promise((ok, no) => {
  const t = idb.transaction('kv', mode), r = fn(t.objectStore('kv'));
  t.oncomplete = () => ok(r && r.result); t.onerror = t.onabort = () => no(t.error);
});
const get = (k) => tx('readonly', (s) => s.get(k));
const put = (k, v) => tx('readwrite', (s) => s.put(v, k));
const del = (k) => tx('readwrite', (s) => s.delete(k));

/* ---------- криптографія ---------- */
const b64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const toB64 = (u) => btoa(String.fromCharCode(...u));
const pbk = (pass) => crypto.subtle.importKey('raw', new TextEncoder().encode(pass), 'PBKDF2', false, ['deriveBits', 'deriveKey']);
async function pinHash(pin, salt) {
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: b64(salt), iterations: 250000 }, await pbk(pin), 256);
  return toB64(new Uint8Array(bits));
}
async function openQuestions(env, code) {
  const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt: b64(env.salt), iterations: env.iter }, await pbk(code), { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  const zip = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64(env.iv) }, key, b64(env.data));
  return JSON.parse(await new Response(new Blob([zip]).stream().pipeThrough(new DecompressionStream('gzip'))).text());
}

/* ---------- стан ---------- */
let profiles = [], me = null, D = null, base = null, Q = {}, screen = 'home', view = null, draft = null, ansTab = 0, ansTopic = '', ansMax = 40, testsMax = 5, fails = 0, blockedTill = 0;
const fresh = () => ({ set: { lang: 'uk', now: true, mix: false }, pool: 'all', size: 20, topics: [], q: {}, days: {}, tests: [], cur: null, saved: {}, backup: 0 });
function tidy(d) { // приводить дані (зокрема з копії) до очікуваної форми
  const f = fresh(), o = (x) => x && typeof x === 'object' && !Array.isArray(x) ? x : {};
  const r = Object.assign(f, o(d)); r.set = Object.assign(fresh().set, o(r.set));
  for (const k of ['q', 'days', 'saved']) r[k] = o(r[k]);
  r.topics = Array.isArray(r.topics) ? r.topics.filter((t) => typeof t === 'string') : [];
  const okTest = (t) => t && Array.isArray(t.ids) && t.ids.length && t.ans && typeof t.ans === 'object';
  r.tests = Array.isArray(r.tests) ? r.tests.filter(okTest) : [];
  if (!okTest(r.cur)) r.cur = null;
  if (!['uk', 'en', 'both'].includes(r.set.lang)) r.set.lang = 'uk';
  if (!['all', 'wrong', 'new'].includes(r.pool)) r.pool = 'all';
  if (![10, 20, 50, 100].includes(r.size)) r.size = 20;
  return r;
}
let chain = Promise.resolve();
function save() {
  if (!me) return chain;
  const k = 'p:' + me.id, v = JSON.parse(JSON.stringify(D));
  chain = chain.then(() => put(k, v)).catch(() => toast('Не вдалося зберегти. Перевірте вільну памʼять телефону.'));
  return chain;
}
function useBase(b) {
  base = b; Q = {}; if (!b) return;
  for (const q of b.questions) Q[q.id] = q;
}
function dropUnknown() { // якщо базу оновили й частини питань уже немає
  const c = D.cur; if (!c) return;
  c.ids = c.ids.filter((i) => Q[i]); c.idx = Math.min(c.idx || 0, c.ids.length - 1);
  if (!c.ids.length) D.cur = null;
}

/* ---------- логіка питань ---------- */
const right = (q) => q.type === 'match' ? q.answer : Array.isArray(q.answer) ? q.answer : [q.answer];
function isRight(q, s) {
  if (!q || !Array.isArray(s)) return false;
  const a = right(q);
  if (q.type === 'match') return a.every((v, i) => s[i] === v);
  return s.length === a.length && a.every((v) => s.includes(v));
}
const need = (q) => right(q).length;
const shuffle = (a) => { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const status = (id) => { const s = D.q[id]; return s ? (s.l ? 1 : 0) : -1; };
function pool(kind = D.pool, topics = D.topics) {
  return base.questions.filter((q) => (!topics.length || q.topics.some((t) => topics.includes(t))) &&
    (kind === 'all' || (kind === 'wrong' ? status(q.id) === 0 : status(q.id) === -1)));
}
const day = (t = Date.now()) => { const d = new Date(t); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
function record(id, sel) {
  const ok = isRight(Q[id], sel), s = D.q[id] || (D.q[id] = { r: 0, w: 0 });
  ok ? s.r++ : s.w++; s.l = ok ? 1 : 0; s.s = sel; s.t = Date.now();
  D.days[day()] = (D.days[day()] || 0) + 1;
}
function start(ids, label, exam) {
  const go = () => {
    const ord = {};
    if (D.set.mix) for (const id of ids) { const q = Q[id]; if (!q.fixed && q.type !== 'match') ord[id] = shuffle(q.en.o.map((_, i) => i)); }
    D.cur = { id: uid(), ts: Date.now(), label, ids, ans: {}, ord, idx: 0, now: exam ? false : D.set.now, exam: !!exam, el: 0 };
    save(); openCur();
  };
  if (D.cur && Object.keys(D.cur.ans).length) ask('Почати новий тест?', 'Незавершений тест буде закрито без результату.' + (D.cur.now ? ' Уже дані відповіді залишаться у статистиці.' : ''), 'Почати новий', go); else go();
}
function startRandom() {
  const p = shuffle(pool().map((q) => q.id)).slice(0, D.size);
  if (p.length) start(p, { all: '', wrong: 'помилки', new: 'нові' }[D.pool], false);
}
function openCur() { view = { t: D.cur, review: false, lang: D.set.lang }; draft = null; go('quiz'); }
function finish() {
  const t = D.cur; if (!t) return;
  if (!t.now) for (const id of t.ids) if (t.ans[id]) record(id, t.ans[id]);
  D.cur = null; t.idx = 0; t.done = Date.now();
  D.tests.unshift(t); D.tests = D.tests.slice(0, 200);
  save(); closeSheet(); view = { t }; go('result');
}
const score = (t) => t.ids.filter((i) => isRight(Q[i], t.ans[i])).length;
const pc = (a, b) => b ? Math.round(a / b * 100) : 0;

/* ---------- іконки ---------- */
const svg = (p, o = '') => `<svg aria-hidden="true" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" ${o}>${p}</svg>`;
const I = {
  next: svg('<path d="M9 5l7 7-7 7"/>', 'style="flex:none;opacity:.75"'), back: svg('<path d="M15 5l-7 7 7 7"/>'), x: svg('<path d="M6 6l12 12M18 6L6 18"/>'),
  ok: svg('<path d="M5 13l5 5L20 7"/>', 'stroke-width="3" style="flex:none;color:#0F7A52"'), no: svg('<path d="M6 6l12 12M18 6L6 18"/>', 'stroke-width="3" style="flex:none;color:#B5441A"'),
  set: svg('<path d="M4 7h9M19 7h1M4 17h1M11 17h9"/><circle cx="16" cy="7" r="2.6"/><circle cx="8" cy="17" r="2.6"/>'), clock: svg('<circle cx="12" cy="13" r="8"/><path d="M12 9v4l2.5 2M9.5 2.5h5"/>', 'style="flex:none"'),
  grid: svg('<path d="M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z"/>'), mark: svg('<path d="M6 4h12v16l-6-4.5L6 20z"/>'), marked: svg('<path d="M6 4h12v16l-6-4.5L6 20z"/>', 'style="fill:#FFC531"'),
  play: svg('<path d="M7 4l13 8-13 8z"/>'), list: svg('<path d="M3 7l2 2 4-4M4 16l4 4M8 16l-4 4M13 7h8M13 18h8"/>'), bars: svg('<path d="M5 20v-7M12 20V5M19 20v-10"/>'),
  tick: '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#14211F" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 13l5 5L20 7"/></svg>'
};

/* ---------- каркас ---------- */
const A = {}; // дії
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-a]'); if (!b || b.disabled) return;
  const f = A[b.dataset.a]; if (f) f(b.dataset.v, b);
});
function toast(t) { const el = $('#toast'); el.textContent = t; el.classList.add('on'); clearTimeout(toast.t); toast.t = setTimeout(() => el.classList.remove('on'), 2600); }
let sheetFrom = null, sheetOk = null;
function openSheet(html, label) { sheetFrom = document.activeElement; sheet.innerHTML = `<div class="panel" role="dialog" aria-modal="true" aria-label="${esc(label)}" tabindex="-1">${html}</div>`; sheet.hidden = false; app.inert = true; sheet.firstChild.focus(); }
function closeSheet() { sheet.hidden = true; sheet.innerHTML = ''; app.inert = false; if (sheetFrom && sheetFrom.isConnected) sheetFrom.focus({ preventScroll: true }); }
sheet.addEventListener('click', (e) => { if (e.target === sheet) closeSheet(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !sheet.hidden) closeSheet(); });
function ask(title, text, yes, fn, danger) {
  openSheet(`<h1>${esc(title)}</h1><p>${esc(text)}</p><button class="btn ${danger ? 'd' : 'p'}" data-a="yes">${esc(yes)}</button><button class="btn" data-a="close">Скасувати</button>`, title);
  sheetOk = fn;
}
A.close = closeSheet;
A.yes = () => { const f = sheetOk; closeSheet(); if (f) f(); };

const TABS = [['home', 'Тест', 'play'], ['topics', 'Теми', 'grid'], ['answers', 'Відповіді', 'list'], ['stats', 'Статистика', 'bars']];
const tabs = () => `<nav class="tabs" aria-label="Розділи">${TABS.map((t) => `<button data-a="go" data-v="${t[0]}" ${screen === t[0] ? 'aria-current="page"' : ''}>${I[t[2]]}${t[1]}</button>`).join('')}</nav>`;
const page = (body, foot = '') => { app.innerHTML = `<main class="scroll">${body}</main>${foot}`; };
function go(s) { $('#toast').classList.remove('on'); screen = s; render(); const sc = $('.scroll'); if (sc) sc.scrollTop = 0; }
function render() { const sc = $('.scroll'), y = sc ? sc.scrollTop : 0; R[screen](); const n = $('.scroll'); if (n) n.scrollTop = y; }
A.go = (v) => { if (v === 'answers') { ansMax = 40; } if (v === 'stats') testsMax = 5; go(v); };
const head = (t, back = 'home') => `<div class="row" style="gap:4px"><button class="ic l" data-a="go" data-v="${back}" aria-label="Назад">${I.back}</button><h1>${t}</h1></div>`;
const seg = (a, items, cur, cls = '', label = '') => `<div class="seg ${cls}" role="group" aria-label="${label}">${items.map((i) => `<button data-a="${a}" data-v="${i[0]}" aria-pressed="${String(i[0]) === String(cur)}">${i[1]}</button>`).join('')}</div>`;
const LANGS = [['uk', 'UA'], ['en', 'EN'], ['both', 'UA+EN']];
const R = {};

/* ---------- встановлення, вхід, питання ---------- */
const isIos = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const installed = () => navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
R.install = () => page(`<h1>Додайте на початковий екран</h1>
  <p>Так тренажер відкриватиметься окремою іконкою, працюватиме без інтернету, а прогрес не зітреться.</p>
  <div class="card"><ol class="steps b"><li>Відкрийте цю сторінку в Safari.</li><li>Натисніть «Поділитися» (квадрат зі стрілкою вгору). Якщо її не видно, вона в меню «…».</li><li>Виберіть «На початковий екран» і натисніть «Додати».</li><li>Відкрийте тренажер з нової іконки.</li></ol></div>
  <p class="mut sm">Питання завантажуйте вже там: у Safari й в іконки памʼять окрема.</p>
  <button class="btn t" data-a="inBrowser">Продовжити в браузері</button>`);
A.inBrowser = () => afterInstall();
function afterInstall() { go(profiles.length ? 'login' : 'create'); }

const pinInput = (id, label, ac) => `<label class="field">${label}<input class="inp pin" id="${id}" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="8" autocomplete="${ac}"></label>`;
R.create = () => page(`${profiles.length ? head('Новий профіль', 'login') : '<h1>Створіть свій профіль</h1>'}
  <p class="mut">Прогрес зберігається окремо для кожного профілю й лише на цьому телефоні.</p>
  <div class="card"><label class="field">Імʼя<input class="inp" id="nm" type="text" maxlength="30" autocomplete="off"></label>
  ${pinInput('p1', 'PIN-код, 4–8 цифр', 'off')}${pinInput('p2', 'Повторіть PIN-код', 'off')}<div class="err" id="err" role="alert"></div></div>
  <button class="btn p" data-a="mk">Створити</button><p class="mut sm">Запамʼятайте PIN-код: відновити його неможливо.</p>`);
const checkPin = (a, b) => !/^\d{4,8}$/.test(a) ? 'PIN-код має містити від 4 до 8 цифр.' : a !== b ? 'PIN-коди не збігаються.' : '';
const err = (t) => { $('#err').textContent = t; };
A.mk = async (v, b) => {
  const name = $('#nm').value.trim(), pin = $('#p1').value, e = !name ? 'Впишіть імʼя.' : checkPin(pin, $('#p2').value);
  if (e) return err(e);
  b.disabled = true;
  const salt = toB64(crypto.getRandomValues(new Uint8Array(16))), p = { id: uid(), name, salt, hash: await pinHash(pin, salt) };
  profiles.push(p); await put('p:' + p.id, fresh()); await put('profiles', profiles);
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  await enter(p);
};
let pick = null;
R.login = () => {
  const p = profiles.find((x) => x.id === pick) || (profiles.length === 1 ? profiles[0] : null);
  if (!p) return page(`<h1>Хто вчиться?</h1>${profiles.map((x) => `<button class="card link" data-a="who" data-v="${x.id}"><span class="grow">${esc(x.name)}</span>${I.next}</button>`).join('')}<button class="btn t" data-a="go" data-v="create">Додати профіль</button>`);
  pick = p.id;
  page(`<h1 style="margin-top:8vh">${esc(p.name)}</h1><div class="card">${pinInput('pin', 'PIN-код', 'off')}<div class="err" id="err" role="alert"></div></div>
    <button class="btn p" data-a="unlock">Увійти</button>
    <button class="btn t" data-a="${profiles.length > 1 ? 'who' : 'go'}" data-v="${profiles.length > 1 ? '' : 'create'}">${profiles.length > 1 ? 'Інший профіль' : 'Додати профіль'}</button>
    <button class="btn t" data-a="forgot">Забули PIN-код?</button>`);
  $('#pin').addEventListener('keydown', (e) => { if (e.key === 'Enter') A.unlock(); });
  $('#pin').focus();
};
A.who = (v) => { pick = v || null; if (!v && profiles.length > 1) { R.login(); } else go('login'); };
A.unlock = async () => {
  const wait = Math.ceil((blockedTill - Date.now()) / 1000); if (wait > 0) return err(`Забагато спроб. Зачекайте ${wait} с.`);
  const p = profiles.find((x) => x.id === pick), pin = $('#pin').value;
  if (await pinHash(pin, p.salt) === p.hash) { fails = 0; return enter(p); }
  fails++; if (fails >= 5) { blockedTill = Date.now() + 30000; fails = 0; }
  if ($('#pin')) { $('#pin').value = ''; err('Неправильний PIN-код.'); $('#pin').focus(); }
};
A.forgot = () => { const p = profiles.find((x) => x.id === pick); ask('Видалити профіль?', `PIN-код відновити неможливо. Можна видалити профіль «${p.name}» разом із прогресом, створити новий і відновити прогрес зі збереженої копії.`, 'Видалити профіль', () => removeProfile(p), true); };
async function removeProfile(p) { await chain; profiles = profiles.filter((x) => x !== p); await put('profiles', profiles); await del('p:' + p.id); me = D = pick = null; afterInstall(); }
async function enter(p) {
  me = p; pick = p.id; D = tidy(await get('p:' + p.id));
  if (!base) useBase(await get('base'));
  if (!base) return go('import');
  dropUnknown(); go('home');
}
function lock() { if (!me) return; save(); closeSheet(); me = null; D = null; view = null; go('login'); }

let env = null, site = '';
const okEnv = (j) => { if (!j || j.format !== 'pmp-trainer-questions' || !(j.count > 0) || !(j.iter <= 5000000)) throw 0; return { ...j, count: Number(j.count) }; };
// зашифрований файл лежить поруч із застосунком; без коду його не прочитати
async function fromSite() {
  if (env || site === 'wait') return;
  site = 'wait';
  try { const r = await fetch('pmp-questions.json', { cache: 'no-cache' }); if (!r.ok) throw 0; env = okEnv(await r.json()); site = 'ok'; } catch (e) { site = 'no'; }
  if (screen !== 'import') return;
  const c = $('#code').value; render(); $('#code').value = c;
}
R.import = () => {
  page(`${base ? head('Оновити питання', 'settings') : '<h1>Завантажте питання</h1>'}
  <p>${site === 'no' && !env ? 'Не вдалося отримати питання із сайту. Перевірте інтернет або виберіть файл <b>pmp-questions.json</b>.' : 'Введіть код до питань. Це потрібно один раз.'}</p>
  <div class="card"><p class="mut sm b">${env ? 'Готово до завантаження: ' + nQ(env.count) : site === 'no' ? 'Файл не вибрано' : 'Отримую питання…'}</p>
  <label class="field">Код<input class="inp" id="code" type="text" autocapitalize="characters" autocomplete="off" autocorrect="off" spellcheck="false" placeholder="XXXX-XXXX-XXXX"></label><div class="err" id="err" role="alert"></div></div>
  <button class="btn p" data-a="load">Завантажити</button>
  ${site === 'no' && !env ? '<button class="btn" data-a="retry">Спробувати ще раз</button>' : ''}<button class="btn t" data-a="file">Вибрати інший файл</button>`);
  if (!site) fromSite();
};
A.retry = () => { site = ''; render(); };
function chooseFile() { // без accept: iOS інакше може зробити файл недоступним для вибору
  return new Promise((ok) => { const i = document.createElement('input'); i.type = 'file'; i.id = 'filepick'; i.hidden = true; document.body.append(i);
    i.onchange = () => { ok(i.files[0]); i.remove(); }; i.oncancel = () => i.remove(); i.click(); });
}
A.file = async () => {
  const f = await chooseFile(); if (!f) return;
  const code = $('#code').value;
  try { env = okEnv(JSON.parse(await f.text())); } catch (e) { return err('Це не файл із питаннями.'); }
  render(); $('#code').value = code;
};
A.load = async (v, b) => {
  const code = $('#code').value.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!env) return err(site === 'wait' ? 'Зачекайте, питання ще завантажуються.' : 'Спершу виберіть файл.'); if (!code) return err('Введіть код.');
  b.disabled = true; b.textContent = 'Завантажую…'; err('');
  let nb;
  try { nb = await openQuestions(env, code); if (!nb.questions.length || !nb.topics) throw 0; } catch (e) { b.disabled = false; b.textContent = 'Завантажити'; return err('Код не підходить до цього файлу.'); }
  try { await put('base', nb); } catch (e) { b.disabled = false; b.textContent = 'Завантажити'; return err('Не вистачає памʼяті на телефоні.'); }
  useBase(nb); env = null; site = ''; dropUnknown(); save(); go('home'); toast('Завантажено ' + nQ(nb.questions.length));
};

/* ---------- головна ---------- */
function counts() { let r = 0, w = 0; for (const q of base.questions) { const s = status(q.id); if (s === 1) r++; else if (s === 0) w++; } return { r, w, n: base.questions.length - r - w, all: base.questions.length }; }
const bar = (c) => `<div class="bar" aria-hidden="true"><i style="width:${c.r / c.all * 100}%"></i><i style="width:${c.w / c.all * 100}%"></i></div>`;
const testName = (t) => t.exam ? 'Повний екзамен' : nQ(t.ids.length) + (t.label ? ', ' + t.label : '');
R.home = () => {
  const c = counts(), n = pool().length, t = D.cur, k = D.topics.length;
  page(`<div class="row between"><h1>Тренажер PMP</h1><button class="ic r" data-a="go" data-v="settings" aria-label="Налаштування">${I.set}</button></div>
  ${t ? `<button class="card link dark" data-a="resume"><span class="grow">Продовжити тест<small class="mut">${esc(testName(t))}. Відповіли на ${Object.keys(t.ans).length} з ${t.ids.length}</small></span>${I.next}</button>` : ''}
  <div class="card"><h2 style="font-size:20px">Новий тест</h2>
    ${seg('pool', [['all', `Усі<small>${pool('all').length}</small>`], ['wrong', `Помилки<small>${pool('wrong').length}</small>`], ['new', `Нові<small>${pool('new').length}</small>`]], D.pool, '', 'Які питання')}
    <div class="sizes" role="group" aria-label="Кількість питань">${[10, 20, 50, 100].map((s) => `<button data-a="size" data-v="${s}" aria-pressed="${D.size === s}">${s}</button>`).join('')}</div>
    <button class="link" data-a="go" data-v="topics"><span class="grow">Теми</span><span class="mut">${k ? 'обрано ' + k : 'усі ' + Object.keys(base.topics).length}</span>${I.next}</button>
    <button class="btn p" data-a="start" ${n ? '' : 'disabled'}>${n ? 'Почати: ' + nQ(Math.min(n, D.size)) : 'Немає таких питань'}</button></div>
  <button class="card link" data-a="exam"><span class="grow">Повний екзамен<small>${EXAM_N} питань, ${EXAM_MIN} хвилин</small></span>${I.clock}</button>
  <button data-a="go" data-v="stats" aria-label="Статистика: правильно ${c.r}, помилки ${c.w}, нові ${c.n}" style="display:flex;flex-direction:column;gap:8px;padding:2px 4px">${bar(c)}
  <span class="row between xs mut" style="width:100%"><span>Правильно ${c.r}</span><span>Помилки ${c.w}</span><span>Нові ${c.n}</span></span></button>`, tabs());
};
A.resume = openCur;
A.pool = (v) => { D.pool = v; save(); render(); };
A.size = (v) => { D.size = +v; save(); render(); };
A.start = startRandom;
A.exam = () => ask('Повний екзамен', `${EXAM_N} випадкових питань з усіх тем, ${EXAM_MIN} хвилин. Пояснення будуть у кінці. Коли ви виходите з тесту, таймер стає на паузу.`, 'Почати екзамен', () => start(shuffle(base.questions.map((q) => q.id)).slice(0, EXAM_N), 'екзамен', true));

/* ---------- теми ---------- */
function topicStats() {
  return Object.entries(base.topics).map(([id, name]) => { let n = 0, a = 0, r = 0; for (const q of base.questions) if (q.topics.includes(id)) { n++; const s = status(q.id); if (s >= 0) a++; if (s === 1) r++; } return { id, name, n, a, r, p: a ? pc(r, a) : null }; });
}
const col = (p) => p == null ? 'mut' : p < 70 ? 'bad' : 'ok';
R.topics = () => {
  const n = pool().length;
  page(`<div class="row between"><h1>Теми</h1>${D.topics.length ? '<button class="ic" style="width:auto;font-weight:700" data-a="allTopics">Скинути</button>' : ''}</div>
  <div class="card" style="padding:4px 14px;gap:0">${topicStats().map((t) => `<button class="trow" data-a="topic" data-v="${esc(t.id)}" aria-pressed="${D.topics.includes(t.id)}"><span class="box">${I.tick}</span><span class="grow">${esc(t.name)}</span><span class="num">${t.n}</span><span class="pct ${col(t.p)}">${t.p == null ? '—' : t.p + '%'}</span></button>`).join('')}</div>
  <p class="mut xs">Праворуч: кількість питань і частка правильних відповідей. Одне питання може належати до кількох тем.</p>
  <button class="btn p" data-a="start" ${n ? '' : 'disabled'}>${n ? 'Почати: ' + nQ(Math.min(n, D.size)) + ({ wrong: ', помилки', new: ', нові' }[D.pool] || '') : 'Немає таких питань'}</button>`, tabs());
};
A.topic = (v) => { D.topics = D.topics.includes(v) ? D.topics.filter((t) => t !== v) : [...D.topics, v]; save(); render(); };
A.allTopics = () => { D.topics = []; save(); render(); };

/* ---------- питання ---------- */
const TXT = {
  uk: { ok: 'Правильно', no: 'Неправильно', skip: 'Без відповіді', why: 'Чому не ', good: 'Чому ', expl: 'Пояснення', others: 'Чому інші варіанти слабші', concl: 'Висновок', pick: (n) => `Оберіть ${n} ${plural(n, 'варіант', 'варіанти', 'варіантів')}`, match: 'Зіставте кожен пункт', confirm: 'Підтвердити', choose: 'Оберіть', right: 'Правильно: ' },
  en: { ok: 'Correct', no: 'Incorrect', skip: 'Not answered', why: 'Why not ', good: 'Why ', expl: 'Explanation', others: 'Why the other options are weaker', concl: 'Conclusion', pick: (n) => `Choose ${n} options`, match: 'Match every item', confirm: 'Confirm', choose: 'Choose', right: 'Correct: ' }
};
const fmt = (s) => { s = Math.max(0, Math.round(s)); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60); return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s % 60).padStart(2, '0'); };
const clock = (t) => t.exam ? fmt(EXAM_MIN * 60 - t.el) : fmt(t.el);
R.quiz = () => {
  const t = view.t, rev = view.review, q = Q[t.ids[t.idx]], id = q.id, both = view.lang === 'both', m = view.lang === 'en' ? 'en' : 'uk', M = q[m], E = q.en, X = TXT[m];
  const sel = t.ans[id], shown = rev || (t.now && !!sel), cur = shown ? sel || [] : draft || sel || [], ans = right(q);
  const ord = (t.ord && t.ord[id]) || (M.o || []).map((_, i) => i), let_ = (i) => L[ord.indexOf(i)];
  const paras = (a, b, c = '') => (a || []).map((p) => `<p class="${c}">${esc(p)}</p>`).join('') + (both ? (b || []).map((p) => `<p class="en2 ${c}" lang="en">${esc(p)}</p>`).join('') : '');
  const two = (a, b) => `<span>${esc(a)}</span>${both ? `<span class="en2" lang="en" style="display:block">${esc(b)}</span>` : ''}`;
  let body = `<div class="stem">${paras(M.s, E.s)}${paras([M.q], [E.q], 'ask')}</div>`;
  if (q.type === 'match') {
    const lab = (j) => { const k = q.choiceOrder[j]; return M.p[k][1] + (both && M.p[k][1] !== E.p[k][1] ? ' / ' + E.p[k][1] : ''); };
    body += `${shown ? '' : `<p class="mut sm b">${X.match}</p>`}<div class="opts">${M.p.map((p, i) => `<div class="mat ${shown ? (cur[i] === ans[i] ? 'ok-o' : 'bad-o') : ''}"><span id="mi${i}">${two(p[0], E.p[i][0])}</span>
      <select data-m="${i}" aria-labelledby="mi${i}" ${shown ? 'disabled' : ''}><option value="">${X.choose}</option>${q.choiceOrder.map((_, j) => `<option value="${j}" ${cur[i] === j ? 'selected' : ''}>${esc(lab(j))}</option>`).join('')}</select>
      ${shown && cur[i] !== ans[i] ? `<span class="b sm">${X.right}${esc(lab(ans[i]))}</span>` : ''}</div>`).join('')}</div>`;
  } else {
    body += `${ans.length > 1 && !shown ? `<p class="mut sm b">${X.pick(ans.length)}</p>` : ''}<div class="opts">${ord.map((i) => {
      const on = cur.includes(i), good = shown && ans.includes(i), bad = shown && on && !good;
      return `<button class="opt ${good ? 'ok-o' : bad ? 'bad-o' : ''}" data-a="opt" data-v="${i}" ${shown ? 'disabled' : `aria-pressed="${on}"`}><span class="let">${let_(i)}</span><span class="grow" ${m === 'en' ? 'lang="en"' : ''}>${two(M.o[i], E.o[i])}</span>${good ? I.ok : bad ? I.no : ''}</button>`;
    }).join('')}</div>`;
  }
  const multi = q.type === 'match' || ans.length > 1;
  if (multi && !shown) { const full = q.type === 'match' ? ans.every((_, i) => cur[i] != null) : cur.length === ans.length; body += `<button class="btn p" data-a="confirm" ${full && draft ? '' : 'disabled'}>${sel && !draft ? '✓' : X.confirm}</button>`; }
  if (shown) {
    const ok = isRight(q, sel), w = M.w || {}, ew = E.w || {}, sec = (h, a, b) => `<section><h3>${h}</h3>${paras(a, b)}</section>`;
    const mine = q.type === 'match' ? [] : cur.filter((i) => !ans.includes(i)), rest = Object.keys(w).map(Number).filter((i) => !mine.includes(i) && !ans.includes(i)).sort((a, b) => ord.indexOf(a) - ord.indexOf(b));
    body += `<div class="card expl" id="verdict"><div class="verdict ${ok ? 'ok' : 'bad'}">${ok ? X.ok : sel ? X.no : X.skip}</div>
      ${mine.filter((i) => w[i]).map((i) => sec(X.why + let_(i), [w[i]], [ew[i]])).join('')}
      ${(M.f || []).length ? sec(q.type === 'match' ? X.expl : X.good + ans.map(let_).sort().join(', '), M.f, E.f) : ''}
      ${rest.map((i) => sec(X.why + let_(i), [w[i]], [ew[i]])).join('')}
      ${(M.y || []).length ? sec(X.others, M.y, E.y) : ''}${(M.c || []).length ? sec(X.concl, M.c, E.c) : ''}</div>
      <p class="mut xs">${esc(q.src)}, № ${esc(q.num)}</p>`;
  }
  const last = t.idx === t.ids.length - 1, active = rev || sel;
  page(`<div class="row"><button class="ic l" data-a="exit" aria-label="Закрити">${I.x}</button>
    <span class="grow" style="display:flex;flex-direction:column;gap:6px"><span class="row between sm b"><span>Питання ${t.idx + 1} з ${t.ids.length}</span>${rev ? '' : `<span id="clock" class="mut" style="font-variant-numeric:tabular-nums">${clock(t)}</span>`}</span><span class="prog"><i style="width:${(t.idx + 1) / t.ids.length * 100}%"></i></span></span>
    <button class="ic" style="margin:0 -8px 0 -4px" data-a="palette" aria-label="Усі питання тесту">${I.grid}</button>
    <button class="ic r" data-a="mark" aria-pressed="${!!D.saved[id]}" aria-label="Зберегти питання">${D.saved[id] ? I.marked : I.mark}</button></div>${body}`,
  `<div class="foot">${seg('lang', LANGS, view.lang, 'lang', 'Мова питання')}<button class="btn ${active ? 'p' : ''}" data-a="next">${last ? (rev ? 'Готово' : 'Завершити') : active ? 'Далі' : 'Пропустити'}</button></div>`);
};
document.addEventListener('change', (e) => {
  if (e.target.matches('[data-m]')) { const t = view.t, q = Q[t.ids[t.idx]]; draft = (draft || t.ans[q.id] || right(q).map(() => null)).slice(); draft[+e.target.dataset.m] = e.target.value === '' ? null : +e.target.value; render(); }
  if (e.target.id === 'ansTopic') { ansTopic = e.target.value; ansMax = 40; render(); }
});
function commit(sel) {
  const t = view.t, id = t.ids[t.idx];
  t.ans[id] = sel; draft = null; if (t.now) record(id, sel); save(); render();
  const v = $('#verdict'), s = $('.scroll');
  if (v) { const d = v.getBoundingClientRect().top - s.getBoundingClientRect().top - s.clientHeight * .62; if (d > 0) s.scrollTop += d; }
}
A.opt = (v) => {
  const t = view.t, q = Q[t.ids[t.idx]], i = +v, n = need(q);
  if (n === 1) return commit([i]);
  draft = (draft || t.ans[q.id] || []).slice(); const k = draft.indexOf(i);
  if (k >= 0) draft.splice(k, 1); else if (draft.length < n) draft.push(i); else return toast(TXT.uk.pick(n));
  render();
};
A.confirm = () => { if (draft) commit(draft); };
A.lang = (v) => { view.lang = v; render(); };
A.mark = () => { const id = view.t.ids[view.t.idx]; if (D.saved[id]) delete D.saved[id]; else D.saved[id] = Date.now(); save(); render(); toast(D.saved[id] ? 'Збережено. Шукайте у «Відповіді»' : 'Прибрано зі збережених'); };
function jump(i) { view.t.idx = i; draft = null; if (!view.review) save(); go('quiz'); }
A.next = () => { const t = view.t; if (t.idx < t.ids.length - 1) return jump(t.idx + 1); view.review ? A.exit() : askFinish(); };
A.exit = () => { if (view.review) { const b = view.back; if (b === 'result') view = { t: view.t }; go(b); } else { save(); go('home'); } };
function askFinish() {
  const t = view.t, left = t.ids.filter((i) => !t.ans[i]).length;
  if (!left) return finish();
  ask('Завершити тест?', `Без відповіді: ${nQ(left)}. У результаті вони рахуються як помилки.`, 'Завершити', finish);
}
A.askFinish = () => { closeSheet(); askFinish(); };
A.palette = () => {
  const t = view.t, res = view.review || t.now;
  openSheet(`<div class="row between"><h1>Питання</h1><button class="ic r" data-a="close" aria-label="Закрити">${I.x}</button></div>
  <div class="pal">${t.ids.map((id, i) => { const s = t.ans[id], ok = isRight(Q[id], s), c = s ? (res ? (ok ? 'r' : 'w') : 'a') : view.review ? 'w' : ''; return `<button class="${c} ${i === t.idx ? 'cur' : ''}" data-a="jump" data-v="${i}" aria-label="Питання ${i + 1}${s ? (res ? (ok ? ', правильно' : ', неправильно') : ', є відповідь') : ', без відповіді'}">${i + 1}</button>`; }).join('')}</div>
  ${view.review ? '' : '<button class="btn" data-a="askFinish">Завершити тест</button>'}`, 'Усі питання тесту');
};
A.jump = (v) => { closeSheet(); jump(+v); };
let tick = Date.now(), beat = 0;
setInterval(() => {
  const now = Date.now(), dt = Math.min(2, (now - tick) / 1000); tick = now;
  if (!me || screen !== 'quiz' || !view || view.review || document.hidden) return;
  const t = view.t; t.el += dt; const c = $('#clock'); if (c) c.textContent = clock(t);
  if (t.exam && t.el >= EXAM_MIN * 60) { finish(); return toast('Час вийшов'); }
  if (++beat % 15 === 0) save();
}, 1000);

/* ---------- результат ---------- */
R.result = () => {
  const t = view.t, ids = t.ids.filter((i) => Q[i]), r = score(t), wrong = ids.filter((i) => !isRight(Q[i], t.ans[i])), by = {};
  for (const i of ids) for (const k of Q[i].topics) { by[k] = by[k] || [0, 0]; by[k][1]++; if (wrong.includes(i)) by[k][0]++; }
  const list = Object.entries(by).filter((x) => x[1][0]).sort((a, b) => b[1][0] - a[1][0]), min = Math.floor(t.el / 60);
  page(`<div class="row between"><h1>Тест завершено</h1><button class="ic r" data-a="go" data-v="${view.from || 'home'}" aria-label="Закрити">${I.x}</button></div>
  <div class="card dark"><div class="row" style="align-items:flex-end;gap:14px"><span class="huge">${pc(r, ids.length)}%</span><span class="mut b sm" style="padding-bottom:5px">${r} з ${ids.length} правильно<br>${min ? min + ' хв ' : ''}${Math.round(t.el % 60)} с</span></div>
  ${ids.length <= 60 ? `<div class="strip" aria-hidden="true">${ids.map((i) => `<i class="${!t.ans[i] ? 'n' : wrong.includes(i) ? 'w' : ''}"></i>`).join('')}</div>` : `<div class="bar" aria-hidden="true" style="background:#5B6A65"><i style="width:${r / ids.length * 100}%;background:#5CC79A"></i><i style="width:${(ids.filter((i) => t.ans[i]).length - r) / ids.length * 100}%"></i></div>`}</div>
  ${list.length ? `<div class="card"><h2>Помилки за темами</h2>${list.map(([k, v]) => `<div class="row between b" style="font-size:15px"><span style="font-weight:600">${esc(base.topics[k])}</span><span class="bad">${v[0]} з ${v[1]}</span></div>`).join('')}</div>` : '<div class="card"><h2>Без жодної помилки</h2></div>'}
  ${wrong.length ? `<button class="btn p" data-a="again">Повторити ${wrong.length} ${plural(wrong.length, 'помилку', 'помилки', 'помилок')}</button>` : ''}<button class="btn" data-a="review">Переглянути всі відповіді</button>`);
};
A.again = () => { const t = view.t; start(shuffle(t.ids.filter((i) => Q[i] && !isRight(Q[i], t.ans[i]))), 'помилки', false); };
A.review = () => { const t = view.t; view = { t: { ...t, ids: t.ids.filter((i) => Q[i]), idx: 0 }, review: true, back: 'result', lang: D.set.lang }; go('quiz'); };

/* ---------- відповіді ---------- */
function answerIds() {
  const ids = ansTab === 2 ? Object.keys(D.saved).sort((a, b) => D.saved[b] - D.saved[a]) : Object.keys(D.q).filter((i) => D.q[i].l === (ansTab ? 1 : 0)).sort((a, b) => D.q[b].t - D.q[a].t);
  return ids.filter((i) => Q[i]);
}
R.answers = () => {
  const c = counts(), all = answerIds(), ids = all.filter((i) => !ansTopic || Q[i].topics.includes(ansTopic)), en = D.set.lang === 'en';
  page(`<h1>Відповіді</h1>${seg('ansTab', [[0, `Неправильні<small>${c.w}</small>`], [1, `Правильні<small>${c.r}</small>`], [2, `Збережені<small>${Object.keys(D.saved).filter((i) => Q[i]).length}</small>`]], ansTab, 'on-bg', 'Які відповіді')}
  <select id="ansTopic" aria-label="Тема"><option value="">Усі теми</option>${Object.entries(base.topics).map(([k, n]) => `<option value="${esc(k)}" ${ansTopic === k ? 'selected' : ''}>${esc(n)} (${all.filter((i) => Q[i].topics.includes(k)).length})</option>`).join('')}</select>
  ${ids.length ? `<button class="btn p" data-a="train">${['Тренувати помилки', 'Повторити правильні', 'Пройти збережені'][ansTab]}: ${Math.min(ids.length, D.size)}</button>` : `<p class="mut" style="padding:24px 0;text-align:center">${ansTab === 2 ? 'Позначайте питання закладкою під час тесту, і вони зʼявляться тут.' : 'Тут поки порожньо.'}</p>`}
  <div class="opts">${ids.slice(0, ansMax).map((i, n) => { const s = D.q[i], a = s ? s.r + s.w : 0, k = s ? (s.l ? s.r : s.w) : 0; return `<button class="item" data-a="openAns" data-v="${n}"><b>${esc((en ? Q[i].en : Q[i].uk).q)}</b><span class="row between xs mut" style="width:100%"><span>${esc(base.topics[Q[i].topics[0]])}</span><span class="${s ? (s.l ? 'ok' : 'bad') : ''}">${s ? (s.l ? 'Правильно ' : 'Помилка ') + k + ' з ' + a : 'Нове'}</span></span></button>`; }).join('')}</div>
  ${ids.length > ansMax ? `<button class="btn" data-a="more">Показати ще</button>` : ''}`, tabs());
};
A.ansTab = (v) => { ansTab = +v; ansMax = 40; go('answers'); };
A.more = () => { ansMax += 40; render(); };
const shownIds = () => answerIds().filter((i) => !ansTopic || Q[i].topics.includes(ansTopic));
A.train = () => start(shuffle(shownIds()).slice(0, D.size), ['помилки', 'правильні', 'збережені'][ansTab], false);
A.openAns = (v) => { const ids = shownIds(), ans = {}; for (const i of ids) if (D.q[i]) ans[i] = D.q[i].s; view = { t: { ids, ans, ord: {}, idx: +v, el: 0 }, review: true, back: 'answers', lang: D.set.lang }; go('quiz'); };

/* ---------- статистика ---------- */
R.stats = () => {
  const c = counts(), done = c.r + c.w, weak = topicStats().filter((t) => t.a).sort((a, b) => a.p - b.p).slice(0, 5);
  const wk = Array.from({ length: 7 }, (_, i) => { const d = new Date(); d.setDate(d.getDate() - 6 + i); return [['Нд', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб'][d.getDay()], D.days[day(d)] || 0]; }), mx = Math.max(1, ...wk.map((w) => w[1]));
  page(`<h1>Статистика</h1>
  <div class="row" style="align-items:flex-end"><span class="huge">${done ? pc(c.r, done) + '%' : '—'}</span><span class="mut b sm" style="padding-bottom:5px">правильних<br>з ${done + " " + plural(done, "питання", "питань", "питань")}</span></div>
  ${bar(c)}<div class="row between xs"><button class="xs ok" style="text-decoration:underline;min-height:32px" data-a="toAns" data-v="1">Правильно ${c.r}</button><button class="xs bad" style="text-decoration:underline;min-height:32px" data-a="toAns" data-v="0">Помилки ${c.w}</button><span class="mut">Нові ${c.n}</span></div>
  ${weak.length ? `<div class="card"><h2>Найслабші теми</h2>${weak.map((t) => `<div class="meter"><span>${esc(t.name)}</span><span class="${col(t.p)}"><i style="width:${t.p}%"></i></span><span class="pct ${col(t.p)}">${t.p}%</span></div>`).join('')}<button class="link" style="min-height:36px;font-weight:700" data-a="go" data-v="topics"><span class="grow">Усі теми</span>${I.next}</button></div>` : ''}
  <div class="card"><h2>Відповідей за тиждень</h2><div class="week">${wk.map((w) => `<span><b>${w[1]}</b><i style="height:${Math.max(2, w[1] / mx * 58)}px"></i>${w[0]}</span>`).join('')}</div></div>
  <div class="card"><h2>Тести</h2>${D.tests.length ? `<div>${D.tests.slice(0, testsMax).map((t, i) => `<button class="link" style="font-size:15px" data-a="openTest" data-v="${i}"><span class="mut" style="width:62px;flex:none">${new Date(t.ts).toLocaleDateString('uk-UA', { day: '2-digit', month: '2-digit' })}</span><span class="grow">${esc(testName(t))}</span><span class="b">${pc(score(t), t.ids.length)}%</span></button>`).join('')}</div>${D.tests.length > testsMax ? '<button class="btn t" data-a="moreTests">Показати ще</button>' : ''}` : '<p class="mut">Завершені тести зʼявляться тут.</p>'}</div>`, tabs());
};
A.toAns = (v) => { ansTopic = ''; A.ansTab(v); };
A.moreTests = () => { testsMax += 20; render(); };
A.openTest = (v) => { view = { t: D.tests[+v], from: 'stats' }; go('result'); };

/* ---------- налаштування ---------- */
const sw = (k, t, s) => `<button class="link" role="switch" aria-checked="${!!D.set[k]}" data-a="flip" data-v="${k}"><span class="grow">${t}${s ? `<small>${s}</small>` : ''}</span><span class="sw"><i></i></span></button>`;
R.settings = () => page(`${head('Налаштування')}
  <div class="card"><h2>${esc(me.name)}</h2><button class="link" data-a="newPin"><span class="grow">Змінити PIN-код</span>${I.next}</button><button class="link" data-a="lock"><span class="grow">Заблокувати<small>Вхід за PIN-кодом після кожного запуску й через 5 хвилин у фоні</small></span>${I.next}</button></div>
  <div class="card"><h2>Питання</h2><span style="font-weight:600">Мова на старті</span>${seg('defLang', LANGS, D.set.lang, 'lang', 'Мова на старті')}${sw('now', 'Пояснення одразу після відповіді')}${sw('mix', 'Перемішувати варіанти')}</div>
  <div class="card"><h2>Дані</h2><button class="link" data-a="backup"><span class="grow">Зберегти копію прогресу<small>${D.backup ? 'Остання: ' + new Date(D.backup).toLocaleDateString('uk-UA') : 'Копії ще немає'}</small></span>${I.next}</button>
  <button class="link" data-a="restore"><span class="grow">Відновити з копії</span>${I.next}</button><button class="link" data-a="go" data-v="import"><span class="grow">Оновити питання<small>Зараз ${nQ(base.questions.length)}</small></span>${I.next}</button>
  <button class="link bad" data-a="wipe"><span class="grow">Стерти прогрес</span></button></div>`);
A.flip = (v) => { D.set[v] = !D.set[v]; save(); render(); };
A.defLang = (v) => { D.set.lang = v; save(); render(); };
A.lock = lock;
A.newPin = () => openSheet(`<h1>Новий PIN-код</h1>${pinInput('p1', 'PIN-код, 4–8 цифр', 'off')}${pinInput('p2', 'Повторіть PIN-код', 'off')}<div class="err" id="err" role="alert"></div><button class="btn p" data-a="setPin">Змінити</button><button class="btn" data-a="close">Скасувати</button>`, 'Новий PIN-код');
A.setPin = async () => { const e = checkPin($('#p1').value, $('#p2').value); if (e) return err(e); const salt = toB64(crypto.getRandomValues(new Uint8Array(16))); me.hash = await pinHash($('#p1').value, salt); me.salt = salt; await put('profiles', profiles); closeSheet(); toast('PIN-код змінено'); };
A.backup = async () => {
  const name = `pmp-progress-${day()}.json`, file = new File([JSON.stringify({ format: 'pmp-trainer-progress', v: 1, name: me.name, ts: Date.now(), data: D })], name, { type: 'application/json' });
  try {
    if (isIos && navigator.canShare && navigator.canShare({ files: [file] })) await navigator.share({ files: [file] });
    else { const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000); }
    D.backup = Date.now(); save(); render();
  } catch (e) { if (e.name !== 'AbortError') toast('Не вдалося зберегти копію'); }
};
A.restore = async () => {
  const f = await chooseFile(); if (!f) return; let j;
  try { j = JSON.parse(await f.text()); if (j.format !== 'pmp-trainer-progress' || !j.data) throw 0; } catch (e) { return toast('Це не файл копії прогресу'); }
  ask('Відновити прогрес?', `Копія: ${j.name}, ${new Date(j.ts).toLocaleDateString('uk-UA')}. Поточний прогрес профілю «${me.name}» буде замінено.`, 'Відновити', () => { D = tidy(j.data); dropUnknown(); save(); go('home'); toast('Прогрес відновлено'); });
};
A.wipe = () => ask('Стерти прогрес?', 'Відповіді, статистика й збережені питання зникнуть. Скасувати це неможливо.', 'Стерти', () => { D = Object.assign(fresh(), { set: D.set }); save(); go('home'); toast('Прогрес стерто'); }, true);

/* ---------- запуск ---------- */
let hiddenAt = 0;
document.addEventListener('visibilitychange', () => { if (document.hidden) { hiddenAt = Date.now(); if (me) save(); } else if (me && hiddenAt && Date.now() - hiddenAt > LOCK_AFTER) lock(); });
(async () => {
  try { idb = await openDb(); profiles = (await get('profiles')) || []; } catch (e) { app.innerHTML = '<p class="boot">Сховище недоступне. Вимкніть приватний режим браузера.</p>'; return; }
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  if (isIos && !installed() && !profiles.length) return go('install');
  afterInstall();
})();
