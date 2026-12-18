// v2: счётчики просмотров, избранного и корзины
// Бот FootballFitStore: на /start присылает кнопку «Открыть магазин».
// Cloudflare Worker. Токен бота хранится в секрете BOT_TOKEN (Settings → Variables and Secrets).

const SHOP = 'https://ffsstore.github.io/ffs/';
const MANAGER = 'ffs_mngr';
const MAIN_CHANNEL = 'footballfitstore'; // основной канал: на него нужно подписаться, чтобы попасть в другие каналы

const WELCOME =
  '👋 Привет! Это магазин <b>FootballFitStore</b>\n\n' +
  '⚽️ Джерси клубов, бутсы, сороконожки и мячи\n' +
  '🚚 Бесплатная доставка по СНГ\n\n' +
  '👇 Нажми кнопку, чтобы открыть каталог';

const OTHER =
  'Каталог и заказ — в магазине 👇\n' +
  'Если есть вопрос — напиши менеджеру @' + MANAGER;

const KEYBOARD = {
  inline_keyboard: [
    [{ text: '🛍 Открыть магазин', web_app: { url: SHOP } }],
    [{ text: '💬 Написать менеджеру', url: 'https://t.me/' + MANAGER }],
  ],
};

const token = env => String(env.BOT_TOKEN || '').replace(/\s+/g, '').replace(/^bot/i, '');

async function tg(env, method, body) {
  return fetch('https://api.telegram.org/bot' + token(env) + '/' + method, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

// секрет для вебхука, вычисляется из токена (чтобы чужие не могли слать запросы)
async function hookSecret(env) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token(env)));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 40);
}

// ---------- счётчики товаров (D1, привязка DB) ----------
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET,POST,OPTIONS', 'access-control-allow-headers': 'content-type, x-api-key' };
const json = (o, st = 200, extra = {}) => new Response(JSON.stringify(o), { status: st, headers: { 'content-type': 'application/json', ...CORS, ...extra } });

async function hmac(key, data) {
  const k = await crypto.subtle.importKey('raw', typeof key === 'string' ? new TextEncoder().encode(key) : key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(data)));
}
// проверка, что запрос пришёл из Telegram от настоящего пользователя
async function tgUser(env, initData) {
  if (!initData) return null;
  const p = new URLSearchParams(initData);
  const hash = p.get('hash'); if (!hash) return null;
  p.delete('hash');
  const check = [...p.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => k + '=' + v).join('\n');
  const secret = await hmac('WebAppData', token(env));
  const sig = [...await hmac(secret, check)].map(b => b.toString(16).padStart(2, '0')).join('');
  if (sig !== hash) return null;
  if (Date.now() / 1000 - Number(p.get('auth_date') || 0) > 86400 * 7) return null;
  try { return JSON.parse(p.get('user')).id; } catch { return null; }
}
let ready = false;
async function db(env) {
  if (!ready) {
    for (const q of [
      'CREATE TABLE IF NOT EXISTS ev (pid INTEGER, kind TEXT, uid INTEGER, ts INTEGER, PRIMARY KEY (pid, kind, uid))',
      'CREATE TABLE IF NOT EXISTS rem (pid INTEGER, uid INTEGER, PRIMARY KEY (pid, uid))',
      'CREATE TABLE IF NOT EXISTS sub (uid INTEGER, kind TEXT, key TEXT, ts INTEGER, PRIMARY KEY (uid, kind, key))',
      'CREATE TABLE IF NOT EXISTS seen (pid INTEGER PRIMARY KEY)',
      'CREATE TABLE IF NOT EXISTS optout (uid INTEGER PRIMARY KEY)',
      'CREATE TABLE IF NOT EXISTS draft (uid INTEGER, mid INTEGER, file_id TEXT, PRIMARY KEY (uid, mid))',
      // все, кто писал боту, пользовался магазином или подавал заявку в канал (src: bot / shop / join / old)
      'CREATE TABLE IF NOT EXISTS users (uid INTEGER PRIMARY KEY, first_ts INTEGER, last_ts INTEGER, src TEXT, username TEXT, is_active INTEGER NOT NULL DEFAULT 1)',
      'CREATE TABLE IF NOT EXISTS drop_draft (uid INTEGER PRIMARY KEY, file_id TEXT, bot_text TEXT, channel_text TEXT, count INTEGER, waiting_edit INTEGER DEFAULT 0, sending INTEGER DEFAULT 0, updated_ts INTEGER)',
      'CREATE TABLE IF NOT EXISTS drop_job (id INTEGER PRIMARY KEY, admin_id INTEGER, msg_id INTEGER, file_id TEXT, bot_text TEXT, count INTEGER, channel_report TEXT, total INTEGER, sent INTEGER DEFAULT 0, blocked INTEGER DEFAULT 0, failed INTEGER DEFAULT 0, mode TEXT, status TEXT)',
      'CREATE TABLE IF NOT EXISTS drop_queue (job_id INTEGER, uid INTEGER, PRIMARY KEY (job_id, uid))',
      // старые пользователи — из того, что бот уже знал до появления таблицы users
      "INSERT OR IGNORE INTO users (uid, first_ts, last_ts, src) SELECT uid, MIN(ts), MAX(ts), 'old' FROM ev GROUP BY uid",
      "INSERT OR IGNORE INTO users (uid, first_ts, last_ts, src) SELECT uid, MIN(ts), MAX(ts), 'old' FROM sub GROUP BY uid",
      "INSERT OR IGNORE INTO users (uid, first_ts, last_ts, src) SELECT DISTINCT uid, 0, 0, 'old' FROM rem",
      "INSERT OR IGNORE INTO users (uid, first_ts, last_ts, src) SELECT uid, 0, 0, 'old' FROM optout",
    ]) await env.DB.prepare(q).run();
    // миграция существующей таблицы users (добавляем username и is_active, если их ещё нет)
    for (const q of [
      'ALTER TABLE users ADD COLUMN username TEXT',
      'ALTER TABLE users ADD COLUMN is_active INTEGER NOT NULL DEFAULT 1',
    ]) { try { await env.DB.prepare(q).run(); } catch {} }
    ready = true;
  }
  return env.DB;
}
async function seenUser(env, uid, src, username = null) {
  if (!env.DB || !uid) return;
  try {
    const now = Date.now();
    const uname = username ? String(username) : null;
    await (await db(env)).prepare(
      'INSERT INTO users (uid, first_ts, last_ts, src, username, is_active) VALUES (?, ?, ?, ?, ?, 1) ' +
      'ON CONFLICT(uid) DO UPDATE SET last_ts=excluded.last_ts, is_active=1, username=COALESCE(excluded.username, users.username)'
    ).bind(uid, now, now, src, uname).run();
  } catch (e) { console.error('seenUser', e); }
}
async function usersStats(env) {
  const d = await db(env), day = 86400000, now = Date.now(), tz = 3 * 3600000; // Минск/Москва
  const loc = new Date(now + tz);
  const today = Math.floor((now + tz) / day) * day - tz;
  const month = Date.UTC(loc.getUTCFullYear(), loc.getUTCMonth(), 1) - tz;
  const prev = Date.UTC(loc.getUTCFullYear(), loc.getUTCMonth() - 1, 1) - tz;
  const MON = ['январе', 'феврале', 'марте', 'апреле', 'мае', 'июне', 'июле', 'августе', 'сентябре', 'октябре', 'ноябре', 'декабре'];
  const q = (where, ...b) => d.prepare('SELECT COUNT(*) AS n FROM users' + (where ? ' WHERE ' + where : '')).bind(...b).first('n');
  const NEW = "src<>'old' AND first_ts>=?";
  const [all, m, pm, t, act, old] = await Promise.all([q(''), q(NEW, month), q(NEW + ' AND first_ts<?', prev, month), q(NEW, today),
    q('last_ts>=?', now - 30 * day), q("src='old'")]);
  return '👥 <b>Пользователей за всё время: ' + all + '</b>\n' +
    '🆕 <b>Новых в ' + MON[loc.getUTCMonth()] + ': ' + m + '</b>\n\n' +
    'В ' + MON[(loc.getUTCMonth() + 11) % 12] + ': ' + pm + '\nСегодня: ' + t + '\nАктивных за 30 дней: ' + act + '\n\n' +
    '<i>Учёт новых идёт с 14 ноября 2026. ' + old + ' — старые пользователи, которых бот знал по магазину; ' +
    'те, кто раньше только нажимал /start, посчитаются, когда снова напишут боту или откроют магазин.</i>';
}
async function track(env, body) {
  const kinds = ['view', 'fav', 'cart', 'order', 'unfav', 'uncart'];
  const pid = Number(body.pid), kind = String(body.kind);
  if (!pid || !kinds.includes(kind)) return json({ ok: false }, 400);
  const uid = await tgUser(env, body.initData);
  await seenUser(env, uid, 'shop');
  if (!uid) return json({ ok: false, reason: 'not telegram' });
  const d = await db(env);
  if (kind.startsWith('un')) await d.prepare('DELETE FROM ev WHERE pid=? AND kind=? AND uid=?').bind(pid, kind.slice(2), uid).run();
  else await d.prepare('INSERT OR REPLACE INTO ev (pid, kind, uid, ts) VALUES (?, ?, ?, ?)').bind(pid, kind, uid, Date.now()).run();
  return json({ ok: true });
}
async function stats(env) {
  const d = await db(env);
  const { results } = await d.prepare("SELECT pid, kind, COUNT(*) AS n FROM ev WHERE kind IN ('view','fav','cart') GROUP BY pid, kind").all();
  const out = {};
  for (const r of results) (out[r.pid] ??= {})[r.kind] = r.n;
  return json(out, 200, { 'cache-control': 'public, max-age=60' });
}

// ---------- подписки «сообщить о новинках» ----------
async function subscribe(env, body) {
  const uid = await tgUser(env, body.initData);
  await seenUser(env, uid, 'shop');
  if (!uid) return json({ ok: false, reason: 'not telegram' });
  const kind = String(body.kind), key = String(body.key || '').slice(0, 60);
  if (!['cat', 'club'].includes(kind) || !key) return json({ ok: false }, 400);
  const d = await db(env);
  if (body.on) {
    await d.prepare('INSERT OR REPLACE INTO sub (uid, kind, key, ts) VALUES (?, ?, ?, ?)').bind(uid, kind, key, Date.now()).run();
    await d.prepare('DELETE FROM optout WHERE uid=?').bind(uid).run();
  } else await d.prepare('DELETE FROM sub WHERE uid=? AND kind=? AND key=?').bind(uid, kind, key).run();
  return json({ ok: true });
}
async function mysubs(env, body) {
  const uid = await tgUser(env, body.initData);
  await seenUser(env, uid, 'shop');
  if (!uid) return json({ subs: [] });
  const d = await db(env);
  const { results } = await d.prepare('SELECT kind, key FROM sub WHERE uid=?').bind(uid).all();
  return json({ subs: results });
}

// ---------- рассылки по расписанию (раз в час) ----------
const REMIND_AFTER = 24 * 3600000; // напоминание о корзине через сутки
const esc = s => String(s ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const plur = (n, a, b, c) => { const m = n % 10, h = n % 100; return m === 1 && h !== 11 ? a : m >= 2 && m <= 4 && (h < 12 || h > 14) ? b : c; };
const line = p => '• ' + esc(p.title) + (p.size && !String(p.size).includes('/') ? ', размер ' + esc(p.size) : '') + (p.byn ? ' — ' + p.byn + ' BYN' : '');
const appBtn = (text, q) => ({ inline_keyboard: [[{ text, web_app: { url: SHOP + (q || '') } }]] });

async function cron(env) {
  if (!env.DB) return;
  const d = await db(env);
  const P = await (await fetch(SHOP + 'products.json?t=' + Date.now())).json();
  const byId = new Map(P.map(p => [p.id, p]));

  // 1) новые товары → подписчикам
  const seen = new Set((await d.prepare('SELECT pid FROM seen').all()).results.map(r => r.pid));
  const fresh = P.filter(p => !seen.has(p.id));
  if (fresh.length) {
    if (seen.size) {
      const subs = (await d.prepare('SELECT uid, kind, key FROM sub WHERE uid NOT IN (SELECT uid FROM optout)').all()).results;
      const per = new Map();
      for (const s of subs) for (const p of fresh)
        if ((s.kind === 'cat' && p.cat === s.key) || (s.kind === 'club' && p.club === s.key)) {
          if (!per.has(s.uid)) per.set(s.uid, new Map());
          per.get(s.uid).set(p.id, p);
        }
      for (const [uid, m] of per) {
        const items = [...m.values()];
        await tg(env, 'sendMessage', {
          chat_id: uid, parse_mode: 'HTML',
          text: '🔔 <b>Новинка в FootballFitStore!</b>\n\n' + items.map(line).join('\n') +
            '\n\nТы просил сообщить о новых поступлениях.\n<i>Не присылать уведомления — /stop</i>',
          reply_markup: items.length === 1 ? appBtn('👀 Посмотреть', '?p=' + items[0].id) : appBtn('🛍 Открыть магазин'),
        }).catch(() => {});
      }
    }
    for (const p of fresh) await d.prepare('INSERT OR IGNORE INTO seen (pid) VALUES (?)').bind(p.id).run();
  }

  // 2) напоминание о корзине (только днём: 9:00–21:59 по Минску)
  const h = new Date().getUTCHours();
  if (h < 6 || h > 18) return;
  const now = Date.now();
  const rows = (await d.prepare(
    "SELECT e.pid, e.uid FROM ev e WHERE e.kind='cart' AND e.ts < ? AND e.ts > ? " +
    "AND NOT EXISTS (SELECT 1 FROM rem r WHERE r.pid=e.pid AND r.uid=e.uid) " +
    "AND NOT EXISTS (SELECT 1 FROM ev o WHERE o.kind='order' AND o.pid=e.pid AND o.uid=e.uid) " +
    'AND e.uid NOT IN (SELECT uid FROM optout)').bind(now - REMIND_AFTER, now - 7 * 86400000).all()).results;
  if (!rows.length) return;
  const counts = new Map((await d.prepare("SELECT pid, COUNT(*) AS n FROM ev WHERE kind='cart' GROUP BY pid").all()).results.map(r => [r.pid, r.n]));
  const per = new Map();
  for (const r of rows) { if (!per.has(r.uid)) per.set(r.uid, []); per.get(r.uid).push(r.pid); }
  for (const [uid, pids] of per) {
    const items = pids.map(id => byId.get(id)).filter(p => p && p.stock !== 'Продано');
    if (items.length) {
      const body = items.map(p => {
        const others = (counts.get(p.id) || 1) - 1;
        return line(p) + (others > 0 ? '\n   🔥 в корзине ещё у ' + others + ' ' + plur(others, 'человека', 'человек', 'человек') : '');
      }).join('\n');
      await tg(env, 'sendMessage', {
        chat_id: uid, parse_mode: 'HTML',
        text: '🛒 <b>Ты оставил в корзине:</b>\n\n' + body +
          '\n\nВещи в одном экземпляре — оформи, пока их не забрали 👇\n<i>Не присылать напоминания — /stop</i>',
        reply_markup: appBtn('🛒 Открыть корзину', '?open=cart'),
      }).catch(() => {});
    }
    for (const pid of pids) await d.prepare('INSERT OR IGNORE INTO rem (pid, uid) VALUES (?, ?)').bind(pid, uid).run();
  }
}


// ---------- фото товаров: хранятся в Cloudflare R2 (привязка IMG), сайт берёт их по адресу …workers.dev/img/имя.jpg ----------
// Если фото ещё нет в R2 — один раз берём его из GitHub (коммит 993d0b2, где лежат все старые фото, потом main) и сохраняем в R2.
const IMG_TYPE = n => /\.webp$/i.test(n) ? 'image/webp' : /\.png$/i.test(n) ? 'image/png' : 'image/jpeg';
async function serveImg(env, request, ctx, key) {
  if (!/^img\/[\w.-]+$/.test(key)) return new Response('not found', { status: 404 });
  const cache = caches.default, hit = await cache.match(request);
  if (hit) return hit;
  const head = { 'content-type': IMG_TYPE(key), 'cache-control': 'public, max-age=31536000, immutable', ...CORS };
  let body = null;
  if (env.IMG) { const o = await env.IMG.get(key); if (o) body = await o.arrayBuffer(); }
  if (!body) for (const ref of ['993d0b242c7380b1b8b8447c55fb0445911edbf2', 'main']) {
    const r = await fetch('https://raw.githubusercontent.com/' + REPO + '/' + ref + '/' + key);
    if (!r.ok) continue;
    body = await r.arrayBuffer();
    if (env.IMG) ctx.waitUntil(env.IMG.put(key, body, { httpMetadata: { contentType: IMG_TYPE(key) } }));
    break;
  }
  if (!body) return new Response('not found', { status: 404, headers: CORS });
  const res = new Response(body, { headers: head });
  ctx.waitUntil(cache.put(request, res.clone()));
  return res;
}
// фото — в R2, а в GitHub коммитим только products.json (сайт пересобирается быстро).
// Если привязки IMG ещё нет — по-старому, фото коммитятся в репозиторий.
async function saveWithImgs(env, imgs, P, message) {
  if (!env.IMG) return commitFiles(env, [...imgs, pjson(P)], message);
  for (const f of imgs) await env.IMG.put(f.path, f.bytes, { httpMetadata: { contentType: IMG_TYPE(f.path) } });
  const { sha } = await loadP(env);
  await saveP(env, P, sha, message);
}

// ---------- админ: добавление товаров через бота ----------
// секреты в Cloudflare: GH_TOKEN (GitHub, доступ Contents: write к ffsstore/ffs), ADMIN_ID (твой Telegram ID, узнать — /myid)
const REPO = 'ffsstore/ffs';
const CLUBS = { 'Реал Мадрид': 'Ла Лига', 'Барселона': 'Ла Лига', 'Атлетико Мадрид': 'Ла Лига', 'Атлетико': 'Ла Лига',
  'Манчестер Юнайтед': 'АПЛ', 'Манчестер Сити': 'АПЛ', 'Ливерпуль': 'АПЛ', 'Челси': 'АПЛ', 'Арсенал': 'АПЛ', 'Тоттенхэм': 'АПЛ', 'Ньюкасл': 'АПЛ',
  'Бавария': 'Бундеслига', 'Боруссия Дортмунд': 'Бундеслига', 'Боруссия': 'Бундеслига', 'Байер': 'Бундеслига',
  'Ювентус': 'Серия А', 'Милан': 'Серия А', 'Интер': 'Серия А', 'Наполи': 'Серия А', 'Рома': 'Серия А', 'Лацио': 'Серия А',
  'ПСЖ': 'Лига 1', 'Марсель': 'Лига 1', 'Аякс': 'Эредивизи', 'Бенфика': 'Португалия', 'Порту': 'Португалия',
  'Аргентина': 'Сборные', 'Бразилия': 'Сборные', 'Португалия': 'Сборные', 'Франция': 'Сборные', 'Германия': 'Сборные', 'Испания': 'Сборные', 'Англия': 'Сборные', 'Италия': 'Сборные' };
const admin = (env, id) => env.ADMIN_ID && String(env.ADMIN_ID).split(',').map(s => s.trim()).includes(String(id));
const b64 = bytes => { let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = s => Uint8Array.from(atob(s.replace(/\s/g, '')), c => c.charCodeAt(0));
async function gh(env, path, opt = {}) {
  const r = await fetch('https://api.github.com/repos/' + REPO + '/contents/' + path, {
    ...opt, headers: { authorization: 'Bearer ' + env.GH_TOKEN, accept: 'application/vnd.github+json', 'user-agent': 'ffs-bot', 'content-type': 'application/json' } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok && !(opt.method == null && r.status === 404)) throw new Error('GitHub: ' + (j.message || r.status));
  return r.ok ? j : null;
}
async function ghApi(env, path, method = 'GET', body) {
  const r = await fetch('https://api.github.com/repos/' + REPO + '/' + path, { method, body: body && JSON.stringify(body),
    headers: { authorization: 'Bearer ' + env.GH_TOKEN, accept: 'application/vnd.github+json', 'user-agent': 'ffs-bot', 'content-type': 'application/json' } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('GitHub: ' + (j.message || r.status));
  return j;
}
// все файлы — одним коммитом (одна сборка сайта вместо десяти)
async function commitFiles(env, files, message) {
  const ref = await ghApi(env, 'git/ref/heads/main');
  const base = await ghApi(env, 'git/commits/' + ref.object.sha);
  const tree = [];
  for (const f of files) {
    const blob = await ghApi(env, 'git/blobs', 'POST', { content: b64(f.bytes), encoding: 'base64' });
    tree.push({ path: f.path, mode: '100644', type: 'blob', sha: blob.sha });
  }
  const t = await ghApi(env, 'git/trees', 'POST', { base_tree: base.tree.sha, tree });
  const c = await ghApi(env, 'git/commits', 'POST', { message, tree: t.sha, parents: [ref.object.sha] });
  await ghApi(env, 'git/refs/heads/main', 'PATCH', { sha: c.sha });
}
const pjson = P => ({ path: 'products.json', bytes: new TextEncoder().encode(JSON.stringify(P, null, 1)) });
async function loadP(env) { const f = await gh(env, 'products.json'); return { sha: f.sha, P: JSON.parse(new TextDecoder().decode(unb64(f.content))) }; }
async function saveP(env, P, sha, message) {
  await gh(env, 'products.json', { method: 'PUT', body: JSON.stringify({ message, sha, content: b64(new TextEncoder().encode(JSON.stringify(P, null, 1))) }) });
}
const CAT_NAMES = { jersey: 'Джерси', boots: 'Бутсы', tf: 'Сороконожки', futsal: 'Футзалки', ball: 'Мячи' };
function detectFootwearCat(title, flags) {
  if (/\btf\b|сороконож/i.test(title)) return 'tf';
  if (/\b(?:ic|in)\b|футзал/i.test(title)) return 'futsal';
  if (/\b(?:fg|ag|sg)\b|бутс/i.test(title)) return 'boots';
  if (/\btf\b|сороконож/i.test(flags)) return 'tf';
  if (/\b(?:ic|in)\b|футзал/i.test(flags)) return 'futsal';
  if (/\b(?:fg|ag|sg)\b|бутс/i.test(flags)) return 'boots';
  return 'boots';
}
function detectSurface(title, cat) {
  if (cat === 'tf') return 'TF (искусственный газон)';
  if (cat === 'futsal') return 'IC / IN (зал)';
  if (/\bfg\b.*\bag\b|\bag\b.*\bfg\b/i.test(title)) return 'FG/AG (газон и искусственное поле)';
  if (/\bsg\b/i.test(title)) return 'SG (мягкий натуральный газон)';
  if (/\bag\b/i.test(title)) return 'AG (искусственный газон)';
  if (/\bfg\b/i.test(title)) return 'FG (натуральный газон)';
  return '';
}
function cleanModel(s) {
  return String(s || '')
    .replace(/(^|\s)(?:бутсы|сороконожки|футзалки)(?=\s|$)/gi, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim();
}
function parseAuth(s) {
  const v = String(s || '').toLowerCase().replace(/ё/g, 'е');
  if (/оригинал|\boriginal\b/.test(v)) return 'original';
  if (/реплик|\breplica\b/.test(v)) return 'replica';
  return '';
}
function normalizeCondition(raw) {
  let s = String(raw || '').trim()
    .replace(/^(?:состояние|condition|state)\s*[:=\-]\s*/i, '')
    .trim();
  if (!s) return '';
  const low = s.toLowerCase().replace(/ё/g, 'е');
  const scoreM = s.match(/(?:^|[^\d.,])((?:10|[1-9](?:[.,]\d)?)\s*\/\s*10)(?!\d)/);
  const score = scoreM ? scoreM[1].replace(',', '.').replace(/\s+/g, '') : '';
  const hasUsed = /(?:^|[\s|,;(])(?:б\/у|бу|used)(?=$|[\s|,;):\-])/.test(low);
  const hasNew = /(?:^|[\s|,;(])(?:нов(?:ые|ый|ая|ое)|brand\s+new|new)(?=$|[\s|,;):\-])/.test(low) && !/new\s+balance/.test(low);
  if (hasUsed) return score ? 'Б/У ' + score : 'Б/У';
  if (hasNew) return 'Новые';
  if (score) return 'Б/У ' + score;
  return s;
}
function parseCondition(parts, fullText) {
  const kv = String(fullText || '').match(/(?:состояние|condition|state)\s*[:=\-]\s*([^|\n]+)/i);
  if (kv) {
    const norm = normalizeCondition(kv[1]);
    if (norm) return norm;
  }
  const tail = parts.slice(1);
  for (const seg of tail) {
    const low = seg.toLowerCase().replace(/ё/g, 'е');
    if (/(?:^|[\s,;])(?:б\/у|бу|used)(?=$|[\s,;:\-])/.test(low)) {
      const norm = normalizeCondition(seg);
      if (norm) return norm;
    }
  }
  for (const seg of parts.slice(2)) {
    if (/(?:^|[^\d.,])(?:10|[1-9](?:[.,]\d)?)\s*\/\s*10(?!\d)/.test(seg)) {
      const norm = normalizeCondition(seg);
      if (norm) return norm;
    }
  }
  for (const seg of tail) {
    const low = seg.toLowerCase().replace(/ё/g, 'е').trim();
    if (/^(?:нов(?:ые|ый|ая|ое)|new|brand\s+new)$/.test(low) || /(?:^|[\s,;])нов(?:ые|ый|ая|ое)(?=$|[\s,;])/.test(low)) {
      return 'Новые';
    }
  }
  return '';
}
function parseItem(text, P) {
  const parts = text.replace(/^\/add(@\w+)?\s*/i, '').split('|').map(s => s.trim());
  if (parts.length < 3) return null;
  let [title, size, bynS, rubS, kztS] = parts;
  const flags = parts.join(' ').toLowerCase().replace(/ё/g, 'е');   // метки можно писать где угодно, даже без «|»
  const bynM = String(bynS || '').match(/^\s*(\d[\d\s]*)(?:\s*\/\s*(\d[\d\s]*))?/);
  const byn = bynM ? parseInt(bynM[1].replace(/\s/g, ''), 10) : 0;
  let express_price_byn = bynM && bynM[2] ? parseInt(bynM[2].replace(/\s/g, ''), 10) : 0;
  const rubM = String(rubS || '').match(/^\s*(\d[\d\s]*)(?:\s*\/\s*(\d[\d\s]*))?/);
  const rub = rubM ? parseInt(rubM[1].replace(/\s/g, ''), 10) : 0;
  let express_price_rub = rubM && rubM[2] ? parseInt(rubM[2].replace(/\s/g, ''), 10) : 0;
  const kztClean = String(kztS || '').trim();
  const kzt = !/\d\s*\/\s*10\b/.test(kztClean) && /^\d[\d\s]*(?:\s*(?:₸|kzt|тг))?$/i.test(kztClean)
    ? parseInt(kztClean.replace(/\D/g, ''), 10) || 0
    : 0;
  const expBynKv = flags.match(/express(?:_price)?_byn\s*[:=\s]\s*(\d[\d\s]*)/i);
  const expRubKv = flags.match(/express(?:_price)?_rub\s*[:=\s]\s*(\d[\d\s]*)/i);
  if (expBynKv) express_price_byn = parseInt(expBynKv[1].replace(/\s/g, ''), 10) || express_price_byn;
  if (expRubKv) express_price_rub = parseInt(expRubKv[1].replace(/\s/g, ''), 10) || express_price_rub;
  if (!express_price_byn) {
    const expM = flags.match(/(?:экспресс|express)\s*[:=\-]?\s*(\d[\d\s]*)(?:\s*(?:byn|р|₽|rub)?\s*[/,\s]\s*(\d[\d\s]*))?/i);
    if (expM) {
      express_price_byn = parseInt(expM[1].replace(/\s/g, ''), 10) || 0;
      if (expM[2] && !express_price_rub) express_price_rub = parseInt(expM[2].replace(/\s/g, ''), 10) || 0;
    }
  }
  const SZ = ['XS', 'S', 'M', 'L', 'XL', '2XL', '3XL', '4XL'];
  const rg = String(size).toUpperCase().replace(/XXL/g, '2XL').match(/^(\d?X{0,1}[SML]|\dXL|XL)\s*[-–—]\s*(\d?X{0,1}[SML]|\dXL|XL)$/);
  if (rg && SZ.includes(rg[1]) && SZ.includes(rg[2])) size = SZ.slice(SZ.indexOf(rg[1]), SZ.indexOf(rg[2]) + 1).join(' / ');
  if (!title || !size || !byn) return null;
  const isFootwear = !/джерси/i.test(flags) && /бутс|сороконож|футзал|boots|\b(?:tf|ic|in|fg|ag|sg)\b|nike|adidas|puma|mizuno|joma|asics|kelme|umbro|new\s*balance|predator|mercurial|phantom|tiempo|f50|copa|future|ultra|morelia|top\s*flex|gato|sala/i.test(flags);
  const cat = isFootwear ? detectFootwearCat(title, flags) : 'jersey';
  const auth = parseAuth(flags) || 'replica';
  const state = parseCondition(parts, text);
  const o = { id: Math.max(0, ...P.map(p => p.id)) + 1, cat, auth, title };
  if (!isFootwear) {
    const club = Object.keys(CLUBS).sort((a, b) => b.length - a.length).find(c => title.toLowerCase().startsWith(c.toLowerCase()));
    const same = club && P.find(p => p.club === club);
    const y = (title.match(/\b(\d{2})\/\d{2}\b/) || [])[1];
    Object.assign(o, {
      club: club || title.split(/\s\d/)[0], league: same ? same.league : CLUBS[club] || '',
      era: y ? (+y <= 19 || +y >= 80 ? 'Ретро' : 'Современные') : 'Современные',
      named: /\s\d{1,2}$/.test(title.replace(/·.*$/, '').trim()) ? 'С фамилией' : 'Без фамилии',
      sleeve: /длинн/.test(flags) ? 'Длинный' : 'Короткий', version: /игров/.test(flags) ? 'Игровая' : 'Фанатская' });
  } else {
    const brand = (title.match(/\b(Nike|Adidas|Puma|Mizuno|New Balance|Joma|Asics|Kelme|Umbro)\b/i) || [])[1] || '';
    const model = cleanModel(
      title
        .replace(brand ? new RegExp('(?:^|\\s)' + brand + '(?=\\s|$)', 'i') : /^$/, ' ')
        .split('·')[0]
    );
    Object.assign(o, { brand, model, surface: detectSurface(title, cat) });
  }
  if (state) o.state = state;
  Object.assign(o, { size, byn });
  if (rub) o.rub = rub;
  if (kzt) o.kzt = kzt;
  if (express_price_byn) o.express_price_byn = express_price_byn;
  if (express_price_rub) o.express_price_rub = express_price_rub;
  const warehouse = /(?:доставка\s+)?со\s+склада/.test(flags);
  if (warehouse) {
    o.stock = 'В наличии';
    o.ship = 'warehouse';
  } else if (/под заказ/.test(flags)) {
    o.stock = 'Под заказ';
    o.sup = true;
  } else {
    o.stock = 'В наличии';
    if (isFootwear && !express_price_byn) o.ship = 'warehouse'; // обувь в наличии без двух тарифов: доставка 4–10 дней
  }
  return o;
}
const say = (env, chat, text, extra = {}) => tg(env, 'sendMessage', { chat_id: chat, text, parse_mode: 'HTML', disable_web_page_preview: true, ...extra });
const HELP =
  '🛠 <b>Добавить товар</b>\n' +
  '1. Пришли сюда фото (по одному или альбомом). Первое фото будет главным.\n' +
  '2. Отправь строку:\n<code>/add Название | Размер | BYN | ₽ | ₸ | метки</code>\n\n' +
  'Примеры:\n<code>/add Челси 19/20 третья Ковачич 17 | S | 75 | 2690</code>\n' +
  '<code>/add Арсенал 26/27 домашняя | M | 50 | 1890 | 9500 | игровая</code>\n' +
  '<code>/add Nike Phantom GT2 Elite FG | 42.5 (27 см) | 360 | 11490 | оригинал б/у</code>\n' +
  '<code>/add Nike Mercurial Vapor 15 TF | 42 | 190 | 5900 | экспресс 250 / 7500</code>\n\n' +
  'Метки (необязательно): игровая, оригинал, реплика, новые, б/у 9.5/10, под заказ, доставка со склада, длинный рукав, экспресс BYN / ₽ (или BYN/экспресс_BYN). ₽ и ₸ можно не писать — ₽ посчитается по курсу.\n' +
  'Обувь распределяется автоматически: TF / Сороконожки → Сороконожки, IC / IN / Футзалки → Футзалки, FG / AG / SG / Бутсы → Бутсы.\n\n' +
  '<b>Другое:</b>\n/drop — анонс нового поступления (сначала тест только админу)\n/photos 12 — заменить фото у товара (сначала пришли фото)\n/list — последние товары с номерами\n/sold 45 — убрать проданный товар\n/price 45 70 2490 15000 — новая цена (BYN, ₽, ₸)\n/cancel — сбросить присланные фото / отменить правку\n/users — сколько пользователей у бота';

async function download(env, ph, prefix) {
  const out = [];
  for (let i = 0; i < ph.length; i++) {
    const f = await (await tg(env, 'getFile', { file_id: ph[i].file_id })).json();
    const bytes = new Uint8Array(await (await fetch('https://api.telegram.org/file/bot' + token(env) + '/' + f.result.file_path)).arrayBuffer());
    out.push({ path: prefix + '_' + (i + 1) + '.jpg', bytes });
  }
  return out;
}
async function adminCmd(env, msg) {
  const chat = msg.chat.id, text = (msg.text || msg.caption || '').trim(), d = await db(env);
  if (msg.photo) {
    const f = msg.photo[msg.photo.length - 1];
    await d.prepare('INSERT INTO draft (uid, mid, file_id) VALUES (?, ?, ?)').bind(chat, msg.message_id, f.file_id).run();
    const n = (await d.prepare('SELECT COUNT(*) AS n FROM draft WHERE uid=?').bind(chat).all()).results[0].n;
    if (n === 1) await say(env, chat, '📷 Фото принимаю. Когда пришлёшь все, отправь:\n• новый товар — <code>/add Название | Размер | BYN | ₽</code>\n• или заменить фото у товара — <code>/photos номер</code>\n(подсказка — /help)');
    return true;
  }
  if (/^\/(help|admin)/.test(text)) { await say(env, chat, HELP); return true; }
  if (/^\/users/.test(text)) { await say(env, chat, await usersStats(env)); return true; }
  if (/^\/cancel/.test(text)) {
    await d.prepare('DELETE FROM draft WHERE uid=?').bind(chat).run();
    const dd = await d.prepare('SELECT waiting_edit FROM drop_draft WHERE uid=?').bind(chat).first();
    if (dd && dd.waiting_edit) {
      await d.prepare('UPDATE drop_draft SET waiting_edit=0 WHERE uid=?').bind(chat).run();
      await say(env, chat, '↩️ Редактирование текста анонса отменено.');
    } else {
      await say(env, chat, '🗑 Фото сброшены.');
    }
    return true;
  }
  if (/^\/drop\b/.test(text)) {
    const coverIds = text.replace(/^\/drop(@\w+)?\s*/i, '').split(/[\s,;]+/).map(s => parseInt(s, 10)).filter(n => n > 0);
    await startDropPreview(env, chat, coverIds);
    return true;
  }
  // если админ нажал «✏️ Изменить текст» в предпросмотре /drop и прислал новый текст
  if (text && !text.startsWith('/')) {
    const dd = await d.prepare('SELECT * FROM drop_draft WHERE uid=?').bind(chat).first();
    if (dd && dd.waiting_edit) {
      if (text.length > 1000) {
        await say(env, chat, '❌ Текст слишком длинный (' + text.length + ' симв.). Максимум для подписи к фото — 1000 символов. Пришли короче или /cancel.');
        return true;
      }
      const updated = { ...dd, bot_text: text, channel_text: text, waiting_edit: 0, updated_ts: Date.now() };
      await d.prepare('UPDATE drop_draft SET bot_text=?, channel_text=?, waiting_edit=0, updated_ts=? WHERE uid=?')
        .bind(updated.bot_text, updated.channel_text, updated.updated_ts, chat).run();
      await sendDropPreview(env, chat, updated);
      return true;
    }
  }
  if (!/^\/(add|list|sold|del|price|photos)/.test(text)) return false;
  if (!env.GH_TOKEN) { await say(env, chat, '❌ Не задан секрет GH_TOKEN в Cloudflare.'); return true; }
  try {
    const { sha, P } = await loadP(env);
    if (/^\/list/.test(text)) {
      await say(env, chat, '📋 <b>Товары</b> (номер — название — размер — цена):\n\n' + [...P].sort((a, b) => b.id - a.id).slice(0, 40).map(p => `<b>${p.id}</b> — ${esc(p.title)} — ${esc(p.size)} — ${p.byn || '?'} BYN`).join('\n'));
      return true;
    }
    if (/^\/(sold|del)/.test(text)) {
      const id = parseInt(text.split(/\s+/)[1], 10), p = P.find(x => x.id === id);
      if (!p) { await say(env, chat, '❌ Нет товара с номером ' + (id || '?') + '. Номера — /list'); return true; }
      await saveP(env, P.filter(x => x.id !== id), sha, 'Продано: ' + p.title);
      await say(env, chat, '✅ Убрал с сайта: <b>' + esc(p.title) + '</b>\nНа сайте обновится через 1–2 минуты.');
      return true;
    }
    if (/^\/price/.test(text)) {
      const [, idS, bynS, rubS, kztS] = text.split(/\s+/), p = P.find(x => x.id === parseInt(idS, 10));
      if (!p || !parseInt(bynS, 10)) { await say(env, chat, '❌ Формат: <code>/price 45 70 2490 15000</code> (номер, BYN, ₽, ₸)'); return true; }
      p.byn = parseInt(bynS, 10);
      if (parseInt(rubS, 10)) p.rub = parseInt(rubS, 10); else delete p.rub;
      if (parseInt(kztS, 10)) p.kzt = parseInt(kztS, 10); else delete p.kzt;
      await saveP(env, P, sha, 'Цена: ' + p.title);
      await say(env, chat, '✅ Новая цена у <b>' + esc(p.title) + '</b>: ' + p.byn + ' BYN' + (p.rub ? ' / ' + p.rub + ' ₽' : '') + (p.kzt ? ' / ' + p.kzt + ' ₸' : ''));
      return true;
    }
    if (/^\/photos/.test(text)) {
      const id = parseInt(text.split(/\s+/)[1], 10), p = P.find(x => x.id === id);
      if (!p) { await say(env, chat, '❌ Формат: <code>/photos 12</code> (номер товара из /list). Сначала пришли фото.'); return true; }
      const ph = (await d.prepare('SELECT file_id FROM draft WHERE uid=? ORDER BY mid').bind(chat).all()).results;
      if (!ph.length) { await say(env, chat, '❌ Сначала пришли фото, потом <code>/photos ' + id + '</code>'); return true; }
      await say(env, chat, '⏳ Загружаю ' + ph.length + ' фото…');
      const imgs = await download(env, ph, 'img/p' + id + '_' + Date.now().toString(36));
      const paths = imgs.map(f => f.path);
      const fresh = await loadP(env), q = fresh.P.find(x => x.id === id);
      q.photos = paths;
      await saveWithImgs(env, imgs, fresh.P, 'Новые фото: ' + q.title);
      await d.prepare('DELETE FROM draft WHERE uid=?').bind(chat).run();
      await say(env, chat, '✅ Заменил фото у <b>' + esc(q.title) + '</b>: теперь ' + paths.length + ' шт. Первое — главное.', { reply_markup: appBtn('👀 Посмотреть', '?p=' + id) });
      return true;
    }
    // /add
    const o = parseItem(text, P);
    if (!o) { await say(env, chat, '❌ Не понял строку. Нужно так:\n<code>/add Название | Размер | BYN | ₽</code>\nПодробнее — /help'); return true; }
    const ph = (await d.prepare('SELECT file_id FROM draft WHERE uid=? ORDER BY mid').bind(chat).all()).results;
    if (!ph.length) { await say(env, chat, '❌ Сначала пришли фото товара, потом строку /add.'); return true; }
    await say(env, chat, '⏳ Загружаю ' + ph.length + ' фото…');
    const fresh = await loadP(env);
    o.id = Math.max(o.id, ...fresh.P.map(p => p.id + 1));
    const imgs = await download(env, ph, 'img/p' + o.id + '_' + Date.now().toString(36));
    o.photos = imgs.map(f => f.path);
    await saveWithImgs(env, imgs, [o, ...fresh.P].sort((a, b) => b.id - a.id), 'Добавлен: ' + o.title);
    await d.prepare('DELETE FROM draft WHERE uid=?').bind(chat).run();
    const rows = [['Категория', CAT_NAMES[o.cat] || o.cat], ['Клуб', o.club], ['Лига', o.league], ['Тип', o.era], ['Версия', o.version],
      ['Бренд', o.brand], ['Модель', o.model], ['Покрытие', o.surface],
      ['Размер', o.size], ['Цена', o.byn + ' BYN' + (o.rub ? ' / ' + o.rub + ' ₽' : ' (₽ по курсу)') + (o.kzt ? ' / ' + o.kzt + ' ₸' : '')],
      ['Экспресс (4–10 дн.)', o.express_price_byn ? o.express_price_byn + ' BYN' + (o.express_price_rub ? ' / ' + o.express_price_rub + ' ₽' : '') : ''],
      ['Наличие', o.ship === 'warehouse' ? o.stock + ' (доставка со склада)' : o.stock], ['Качество', o.auth === 'original' ? 'Оригинал' : 'Реплика'],
      ['Состояние', o.state]]
      .filter(r => r[1]).map(r => r[0] + ': ' + esc(r[1])).join('\n');
    await say(env, chat, '✅ <b>Добавлено на сайт</b> (номер ' + o.id + ')\n' + esc(o.title) + '\n\n' + rows + '\n\nПоявится через 1–2 минуты. Ошибся — /sold ' + o.id + ' и добавь заново.',
      { reply_markup: appBtn('👀 Посмотреть', '?p=' + o.id) });
  } catch (e) { await say(env, chat, '❌ Ошибка: ' + esc(e.message)); }
  return true;
}

// ---------- анонс нового поступления (/drop) + листалка 15 новинок ----------
const DROP_LIMIT = 15;
const DEFAULT_COVER_IDS = [129, 138, 143, 141, 132, 133, 134, 135, 131];
const COLLAGE_CELL = 360;
const COLLAGE_GAP = 6;
const COLLAGE_SIZE = COLLAGE_CELL * 3 + COLLAGE_GAP * 4; // 1104x1104 px
const DARK_BG_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFElEQVR4nGMQIhEwjGoY1TB8NQAAt942AcfyGf8AAAAASUVORK5CYII=';

const channelId = env => String(env.CHANNEL_ID || '@' + MAIN_CHANNEL).trim();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const toStream = bytes => new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } });

let cachedBotUsername = null;
async function getBotUsername(env) {
  if (cachedBotUsername) return cachedBotUsername;
  const me = await (await tg(env, 'getMe', {})).json().catch(() => ({}));
  if (me.ok && me.result && me.result.username) cachedBotUsername = me.result.username;
  return cachedBotUsername || '';
}

async function getLatestProducts(env, limit = DROP_LIMIT) {
  let P = null;
  if (env.GH_TOKEN) {
    try { P = (await loadP(env)).P; } catch (e) { console.error('loadP fallback', e); }
  }
  if (!P) {
    const r = await fetch(SHOP + 'products.json?t=' + Date.now());
    if (!r.ok) throw new Error('Не удалось загрузить каталог (HTTP ' + r.status + ')');
    P = await r.json();
  }
  return [...P]
    .filter(p => p && p.stock !== 'Продано')
    .sort((a, b) => (Number(b.id) || 0) - (Number(a.id) || 0))
    .slice(0, limit);
}

async function fetchImgBytes(env, key) {
  if (!key) return null;
  if (/^https?:\/\//i.test(key)) {
    const r = await fetch(key);
    return r.ok ? new Uint8Array(await r.arrayBuffer()) : null;
  }
  if (env.IMG) {
    const o = await env.IMG.get(key);
    if (o) return new Uint8Array(await o.arrayBuffer());
  }
  for (const ref of ['main', '993d0b242c7380b1b8b8447c55fb0445911edbf2']) {
    const r = await fetch('https://raw.githubusercontent.com/' + REPO + '/' + ref + '/' + key);
    if (r.ok) return new Uint8Array(await r.arrayBuffer());
  }
  return null;
}

async function buildDropCollage(env, items) {
  if (!env.IMAGES) throw new Error('Не подключена привязка IMAGES в wrangler.toml');
  const keys = items.map(p => p.photos && p.photos[0]).filter(Boolean).slice(0, 9);
  const fetched = (await Promise.all(keys.map(k => fetchImgBytes(env, k)))).filter(b => b && b.length > 0);
  if (!fetched.length) throw new Error('Не удалось загрузить фото новинок для коллажа');
  const bg = unb64(DARK_BG_PNG_B64);
  // Cloudflare Images ограничивает 10 transforms на один вызов, поэтому собираем 3 строки параллельно (≤7 transforms), затем склеиваем их в 1104×1104 (4 transforms)
  const rowCount = Math.ceil(fetched.length / 3);
  const rows = await Promise.all(Array.from({ length: rowCount }, async (_, r) => {
    let rowImg = env.IMAGES.input(toStream(bg))
      .transform({ width: COLLAGE_SIZE, height: COLLAGE_CELL, fit: 'cover' });
    for (let c = 0; c < 3; c++) {
      const idx = r * 3 + c;
      if (idx >= fetched.length) break;
      const left = COLLAGE_GAP + c * (COLLAGE_CELL + COLLAGE_GAP);
      rowImg = rowImg.draw(
        env.IMAGES.input(toStream(fetched[idx])).transform({ width: COLLAGE_CELL, height: COLLAGE_CELL, fit: 'cover' }),
        { top: 0, left },
      );
    }
    const rowOut = await rowImg.output({ format: 'image/png' });
    return new Uint8Array(await rowOut.response().arrayBuffer());
  }));
  let canvas = env.IMAGES.input(toStream(bg))
    .transform({ width: COLLAGE_SIZE, height: COLLAGE_SIZE, fit: 'cover' });
  for (let r = 0; r < rows.length; r++) {
    const top = COLLAGE_GAP + r * (COLLAGE_CELL + COLLAGE_GAP);
    canvas = canvas.draw(env.IMAGES.input(toStream(rows[r])), { top, left: 0 });
  }
  const out = await canvas.output({ format: 'image/jpeg', quality: 88 });
  return new Uint8Array(await out.response().arrayBuffer());
}

function buildDropTexts(items, botUsername = '') {
  const count = items.length;
  const allJersey = items.every(p => p.cat === 'jersey');
  const countText = allJersey
    ? count + ' ' + plur(count, 'новое джерси', 'новых джерси', 'новых джерси')
    : count + ' ' + plur(count, 'новинка', 'новинки', 'новинок');
  const botMention = botUsername ? '@' + botUsername : 'боте';
  const shopLink = '<a href="https://t.me/' + MAIN_CHANNEL + '">FootballFitStore</a>';
  return {
    botText:
      '🔥 <b>Новое поступление в ' + shopLink + '!</b>\n\n' +
      'Уже доступно ' + countText + ' — смотри весь завоз прямо здесь в ' + botMention + ' 👇',
    channelText:
      '🔥 <b>Новое поступление в ' + shopLink + '!</b>\n\n' +
      countText + ' уже в каталоге — жми кнопку ниже или переходи в ' + botMention + ', чтобы посмотреть весь завоз и оформить заказ 👇',
  };
}

async function tgPhotoBytes(env, chatId, bytes, filename, caption, replyMarkup) {
  const fd = new FormData();
  fd.append('chat_id', String(chatId));
  fd.append('photo', new Blob([bytes], { type: 'image/jpeg' }), filename);
  if (caption) {
    fd.append('caption', caption);
    fd.append('parse_mode', 'HTML');
  }
  if (replyMarkup) fd.append('reply_markup', JSON.stringify(replyMarkup));
  return fetch('https://api.telegram.org/bot' + token(env) + '/sendPhoto', { method: 'POST', body: fd });
}

async function getActiveUserIds(env) {
  const d = await db(env);
  const { results } = await d.prepare(
    'SELECT uid FROM users WHERE COALESCE(is_active, 1) = 1 AND uid NOT IN (SELECT uid FROM optout)'
  ).all();
  return results.map(r => r.uid);
}

const dropBotKb = count => ({
  inline_keyboard: [[{ text: '🔥 Смотреть весь завоз (' + count + ')', callback_data: 'new_arrivals:0' }]],
});
const dropChannelKb = botUsername => ({
  inline_keyboard: [[{ text: '🔥 Смотреть завоз и заказать в боте', url: 'https://t.me/' + botUsername + '?start=new_arrivals' }]],
});
const dropDecisionKb = n => ({
  inline_keyboard: [
    [{ text: '🚀 Отправить в бот (' + n + ' чел.) и в канал', callback_data: 'drop:all' }],
    [{ text: '📩 Только рассылка в боте (' + n + ' чел.)', callback_data: 'drop:bot' }],
    [{ text: '📢 Только пост в канал', callback_data: 'drop:channel' }],
    [{ text: '✏️ Изменить текст', callback_data: 'drop:edit' }],
    [{ text: '❌ Отмена', callback_data: 'drop:cancel' }],
  ],
});

async function sendDropPreview(env, chatId, draft, collageBytes = null) {
  const [botUsername, activeUsers] = await Promise.all([getBotUsername(env), getActiveUserIds(env)]);
  const r1 = collageBytes
    ? await tgPhotoBytes(env, chatId, collageBytes, 'drop_collage.jpg', draft.bot_text, dropBotKb(draft.count))
    : await tg(env, 'sendPhoto', {
        chat_id: chatId, photo: draft.file_id, caption: draft.bot_text,
        parse_mode: 'HTML', reply_markup: dropBotKb(draft.count),
      });
  const j1 = await r1.json().catch(() => ({}));
  if (!j1.ok) throw new Error('Telegram sendPhoto (тест 1): ' + (j1.description || r1.status));
  const fileId = draft.file_id || (j1.result.photo && j1.result.photo[j1.result.photo.length - 1].file_id);

  const r2 = await tg(env, 'sendPhoto', {
    chat_id: chatId, photo: fileId, caption: draft.channel_text,
    parse_mode: 'HTML', reply_markup: dropChannelKb(botUsername),
  });
  const j2 = await r2.json().catch(() => ({}));
  if (!j2.ok) throw new Error('Telegram sendPhoto (тест 2): ' + (j2.description || r2.status));

  await say(env, chatId,
    '🧪 <b>Тестовый предпросмотр анонса</b>\n\n' +
    '1️⃣ Выше — уведомление в боте\n' +
    '2️⃣ Выше — пост в канал <code>' + esc(channelId(env)) + '</code>\n\n' +
    '<i>Пока ничего не разослано и не опубликовано. Выбери действие:</i>',
    { reply_markup: dropDecisionKb(activeUsers.length) },
  );
  return fileId;
}

async function startDropPreview(env, chatId, coverIds = []) {
  try {
    await say(env, chatId, '⏳ Собираю реальный коллаж 3×3 из последних ' + DROP_LIMIT + ' новинок…');
    const items = await getLatestProducts(env, DROP_LIMIT);
    if (!items.length) { await say(env, chatId, '❌ В каталоге нет доступных товаров.'); return; }
    // Выбираем порядок фото на обложку 3×3: либо явно указанные ID (/drop 129 138 ...),
    // либо приоритетные ID текущего завоза (если все они входят в последние 15), иначе первые 9 новинок
    let coverItems = items;
    if (coverIds.length) {
      const allP = await getLatestProducts(env, 500);
      const byId = new Map(allP.map(p => [p.id, p]));
      const picked = coverIds.map(id => byId.get(id)).filter(Boolean);
      const pickedSet = new Set(picked.map(p => p.id));
      coverItems = [...picked, ...items.filter(p => !pickedSet.has(p.id))];
    } else {
      const byId = new Map(items.map(p => [p.id, p]));
      if (DEFAULT_COVER_IDS.every(id => byId.has(id))) {
        const picked = DEFAULT_COVER_IDS.map(id => byId.get(id));
        const pickedSet = new Set(DEFAULT_COVER_IDS);
        coverItems = [...picked, ...items.filter(p => !pickedSet.has(p.id))];
      }
    }
    const [collageBytes, botUsername] = await Promise.all([buildDropCollage(env, coverItems), getBotUsername(env)]);
    const { botText, channelText } = buildDropTexts(coverItems.slice(0, items.length), botUsername);
    const draft = { uid: chatId, file_id: '', bot_text: botText, channel_text: channelText, count: items.length };
    const fileId = await sendDropPreview(env, chatId, draft, collageBytes);
    await (await db(env)).prepare(
      'INSERT OR REPLACE INTO drop_draft (uid, file_id, bot_text, channel_text, count, waiting_edit, sending, updated_ts) VALUES (?, ?, ?, ?, ?, 0, 0, ?)'
    ).bind(chatId, fileId, botText, channelText, items.length, Date.now()).run();
  } catch (e) {
    await say(env, chatId, '❌ Не удалось собрать предпросмотр /drop: ' + esc(e.message));
  }
}

const WORKER_ORIGIN = 'https://ffs-bot.vovapronin87.workers.dev';
const DROP_STEP_SIZE = 40; // 40 sendPhoto + 2 служебных ≤ 50 subrequests на вызов Worker
const DROP_MAX_HOPS = 10;  // 10 шагов = 400 юзеров за серию (ниже лимита рекурсии Cloudflare ~16), дальше подхватывает cron

async function triggerDropStep(env, origin, jobId, hop = 0) {
  const secret = await hookSecret(env);
  const r = await fetch((origin || WORKER_ORIGIN) + '/internal/drop-step', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': secret },
    body: JSON.stringify({ jobId, hop }),
  });
  if (!r.ok) throw new Error('drop-step HTTP ' + r.status);
}

async function resumeRunningDrop(env) {
  if (!env.DB) return;
  const d = await db(env);
  const job = await d.prepare("SELECT id FROM drop_job WHERE status='running' ORDER BY id DESC LIMIT 1").first();
  if (job) await runDropStep(env, job.id, WORKER_ORIGIN, 0);
}

async function finishDropJob(env, d, job) {
  await d.prepare("UPDATE drop_job SET status='done' WHERE id=?").bind(job.id).run();
  if (job.msg_id) {
    await tg(env, 'editMessageText', {
      chat_id: job.admin_id, message_id: job.msg_id, parse_mode: 'HTML',
      text: '✅ <b>Рассылка завершена</b> (' + job.total + ' из ' + job.total + ')',
    }).catch(() => {});
  }
  const botReport = (job.mode === 'all' || job.mode === 'bot')
    ? '📩 <b>Рассылка в боте</b> (всего: ' + job.total + '):\n' +
      '• Доставлено: <b>' + job.sent + '</b>\n' +
      '• Заблокировали бота (is_active = 0): <b>' + job.blocked + '</b>' +
      (job.failed ? '\n• Прочие ошибки: <b>' + job.failed + '</b>' : '')
    : '📩 <b>Рассылка в боте:</b> ⏭ Не запускалась';
  await say(env, job.admin_id,
    '📊 <b>Отчёт по анонсу новинок</b>\n\n' +
    '📢 <b>Пост в канал</b> (<code>' + esc(channelId(env)) + '</code>): ' + job.channel_report + '\n\n' +
    botReport,
  );
}

async function runDropStep(env, jobId, origin, hop = 0) {
  const d = await db(env);
  const job = await d.prepare("SELECT * FROM drop_job WHERE id=? AND status='running'").bind(jobId).first();
  if (!job) return;
  try {
    const batchRows = (await d.prepare('SELECT uid FROM drop_queue WHERE job_id=? ORDER BY uid LIMIT ?').bind(jobId, DROP_STEP_SIZE).all()).results;
    if (!batchRows.length) {
      await finishDropJob(env, d, job);
      return;
    }
    const kb = dropBotKb(job.count);
    let sent = 0, blocked = 0, failed = 0, retryAfter = 0;
    const processed = [], toDeactivate = [];

    const sendOne = async uid => {
      const r = await tg(env, 'sendPhoto', {
        chat_id: uid, photo: job.file_id, caption: job.bot_text,
        parse_mode: 'HTML', reply_markup: kb,
      }).catch(() => null);
      const j = r ? await r.json().catch(() => ({})) : {};
      if (j && j.ok) {
        sent++;
        processed.push(uid);
      } else if (r && r.status === 429) {
        retryAfter = Math.max(retryAfter, (j.parameters && j.parameters.retry_after) || 2);
      } else if (r && (r.status === 403 || /blocked|deactivated|initiate|forbidden|chat not found/i.test(j.description || ''))) {
        blocked++;
        processed.push(uid);
        toDeactivate.push(uid);
      } else {
        failed++;
        processed.push(uid);
      }
    };

    const uids = batchRows.map(r => r.uid);
    for (let i = 0; i < uids.length; i += 20) {
      if (i > 0) await sleep(600);
      await Promise.all(uids.slice(i, i + 20).map(sendOne));
    }

    const stmts = [];
    for (const uid of processed) stmts.push(d.prepare('DELETE FROM drop_queue WHERE job_id=? AND uid=?').bind(jobId, uid));
    for (const uid of toDeactivate) stmts.push(d.prepare('UPDATE users SET is_active=0 WHERE uid=?').bind(uid));
    stmts.push(d.prepare('UPDATE drop_job SET sent=sent+?, blocked=blocked+?, failed=failed+? WHERE id=?').bind(sent, blocked, failed, jobId));
    await d.batch(stmts);

    const updated = await d.prepare('SELECT * FROM drop_job WHERE id=?').bind(jobId).first();
    const left = (await d.prepare('SELECT COUNT(*) AS n FROM drop_queue WHERE job_id=?').bind(jobId).first('n')) || 0;
    if (left === 0) {
      await finishDropJob(env, d, updated);
      return;
    }
    const done = updated.total - left;
    const pausingForCron = hop + 1 >= DROP_MAX_HOPS;
    if (updated.msg_id) {
      await tg(env, 'editMessageText', {
        chat_id: updated.admin_id, message_id: updated.msg_id, parse_mode: 'HTML',
        text: '⏳ <b>Рассылка идёт: ' + done + ' / ' + updated.total + '</b>\n' +
          'Доставлено: ' + updated.sent + ' · Заблокировали: ' + updated.blocked +
          (pausingForCron ? '\n<i>Следующая порция продолжится автоматически через минуту…</i>' : ''),
      }).catch(() => {});
    }
    if (pausingForCron) return; // следующую серию подхватит cron через ≤60 сек с нулевой глубиной рекурсии
    await sleep(retryAfter ? retryAfter * 1000 : 400);
    await triggerDropStep(env, origin, jobId, hop + 1).catch(e => console.error('triggerDropStep deferred to cron', e));
  } catch (e) {
    console.error('runDropStep error (cron will retry)', e);
  }
}

async function executeDrop(env, chatId, messageId, mode, origin) {
  const d = await db(env);
  const draft = await d.prepare('SELECT * FROM drop_draft WHERE uid=?').bind(chatId).first();
  if (!draft || !draft.file_id) {
    await say(env, chatId, '❌ Черновик анонса не найден или уже отправлен. Запусти /drop заново.');
    return;
  }
  if (draft.sending) return;
  await d.prepare('UPDATE drop_draft SET sending=1, waiting_edit=0 WHERE uid=?').bind(chatId).run();
  if (messageId) {
    await tg(env, 'editMessageText', {
      chat_id: chatId, message_id: messageId, parse_mode: 'HTML',
      text: '⏳ <b>Запускаю отправку анонса…</b>',
    }).catch(() => {});
  }

  try {
    const botUsername = await getBotUsername(env);
    let channelReport = '⏭ Не отправлялся';
    if (mode === 'all' || mode === 'channel') {
      const chRes = await tg(env, 'sendPhoto', {
        chat_id: channelId(env), photo: draft.file_id, caption: draft.channel_text,
        parse_mode: 'HTML', reply_markup: dropChannelKb(botUsername),
      });
      const chJson = await chRes.json().catch(() => ({}));
      channelReport = chJson.ok
        ? '✅ Опубликован'
        : '❌ Ошибка: ' + esc(chJson.description || String(chRes.status));
    }

    await d.prepare('DELETE FROM drop_draft WHERE uid=?').bind(chatId).run();

    if (mode === 'channel') {
      await finishDropJob(env, d, {
        id: 0, admin_id: chatId, msg_id: messageId, channel_report: channelReport,
        mode, total: 0, sent: 0, blocked: 0, failed: 0,
      });
      return;
    }

    const uids = await getActiveUserIds(env);
    const jobId = Date.now();
    await d.prepare(
      "INSERT INTO drop_job (id, admin_id, msg_id, file_id, bot_text, count, channel_report, total, sent, blocked, failed, mode, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, 'running')"
    ).bind(jobId, chatId, messageId || 0, draft.file_id, draft.bot_text, draft.count, channelReport, uids.length, mode).run();

    for (let i = 0; i < uids.length; i += 80) {
      const chunk = uids.slice(i, i + 80);
      await d.batch(chunk.map(uid => d.prepare('INSERT OR IGNORE INTO drop_queue (job_id, uid) VALUES (?, ?)').bind(jobId, uid)));
    }

    if (!uids.length) {
      await finishDropJob(env, d, {
        id: jobId, admin_id: chatId, msg_id: messageId, channel_report: channelReport,
        mode, total: 0, sent: 0, blocked: 0, failed: 0,
      });
      return;
    }

    if (messageId) {
      await tg(env, 'editMessageText', {
        chat_id: chatId, message_id: messageId, parse_mode: 'HTML',
        text: '⏳ <b>Рассылка запущена: 0 / ' + uids.length + '</b>\nПрогресс будет обновляться здесь…',
      }).catch(() => {});
    }
    await triggerDropStep(env, origin, jobId);
  } catch (e) {
    await d.prepare('DELETE FROM drop_draft WHERE uid=?').bind(chatId).run();
    await say(env, chatId, '❌ Ошибка запуска рассылки: ' + esc(e.message));
  }
}

async function handleDropCallback(env, cq, origin) {
  const uid = cq.from.id, chatId = cq.message ? cq.message.chat.id : uid;
  if (!admin(env, uid)) {
    await tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, show_alert: true, text: 'Доступно только администратору.' });
    return;
  }
  const action = String(cq.data || '').slice(5);
  const d = await db(env);
  if (action === 'cancel') {
    await d.prepare('DELETE FROM drop_draft WHERE uid=?').bind(chatId).run();
    await tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, text: 'Отменено' });
    if (cq.message) {
      await tg(env, 'editMessageText', {
        chat_id: chatId, message_id: cq.message.message_id, parse_mode: 'HTML',
        text: '❌ Анонс отменён. Ничего не отправлено.',
      }).catch(() => {});
    }
    return;
  }
  if (action === 'edit') {
    const draft = await d.prepare('SELECT uid FROM drop_draft WHERE uid=?').bind(chatId).first();
    if (!draft) {
      await tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, show_alert: true, text: 'Черновик не найден. Запусти /drop заново.' });
      return;
    }
    await d.prepare('UPDATE drop_draft SET waiting_edit=1 WHERE uid=?').bind(chatId).run();
    await tg(env, 'answerCallbackQuery', { callback_query_id: cq.id });
    await say(env, chatId, '✏️ Пришли новый текст для анонса (до 1000 символов, можно HTML: &lt;b&gt;жирный&lt;/b&gt;, &lt;i&gt;курсив&lt;/i&gt;).\n\nОтменить редактирование — /cancel');
    return;
  }
  if (['all', 'bot', 'channel'].includes(action)) {
    await tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, text: 'Запускаю…' });
    await executeDrop(env, chatId, cq.message && cq.message.message_id, action, origin);
  }
}

async function sendNewArrivalCard(env, chatId, idx, origin, editMsgId = null) {
  const items = await getLatestProducts(env, DROP_LIMIT);
  if (!items.length) {
    await say(env, chatId, 'Пока нет доступных новинок. Загляни в каталог 👇', { reply_markup: KEYBOARD });
    return;
  }
  const total = items.length;
  const i = ((Number(idx) || 0) % total + total) % total;
  const p = items[i];
  const prev = (i - 1 + total) % total;
  const next = (i + 1) % total;
  const price = p.express_price_byn
    ? 'от ' + p.byn + ' BYN' + (p.rub ? ' / от ' + p.rub + ' ₽' : '') + ' (⚡ от 4 дней)'
    : [p.byn ? p.byn + ' BYN' : '', p.rub ? p.rub + ' ₽' : '', p.kzt ? p.kzt + ' ₸' : ''].filter(Boolean).join(' / ');
  const caption =
    '🔥 <b>Новинка ' + (i + 1) + ' из ' + total + '</b>\n\n' +
    '<b>' + esc(p.title) + '</b>\n' +
    (price ? '💰 Цена: <b>' + price + '</b>\n' : '') +
    (p.size ? '📏 Размер: ' + esc(p.size) + '\n' : '') +
    (p.stock ? '📦 ' + esc(p.stock) : '');
  const reply_markup = {
    inline_keyboard: [
      [
        { text: '⬅️', callback_data: 'new_arrivals:' + prev },
        { text: (i + 1) + '/' + total, callback_data: 'new_arrivals:noop' },
        { text: '➡️', callback_data: 'new_arrivals:' + next },
      ],
      [
        { text: '🛒 Заказать', web_app: { url: SHOP + '?p=' + p.id } },
        { text: '💬 Менеджер', url: 'https://t.me/' + MANAGER },
      ],
    ],
  };
  const rawPhoto = p.photos && p.photos[0];
  const photoUrl = rawPhoto ? (/^https?:\/\//i.test(rawPhoto) ? rawPhoto : origin + '/' + rawPhoto) : null;
  if (editMsgId && photoUrl) {
    const r = await tg(env, 'editMessageMedia', {
      chat_id: chatId, message_id: editMsgId,
      media: { type: 'photo', media: photoUrl, caption, parse_mode: 'HTML' },
      reply_markup,
    });
    const j = await r.json().catch(() => ({}));
    if (j.ok || /message is not modified/i.test(j.description || '')) return;
  }
  if (photoUrl) {
    const r = await tg(env, 'sendPhoto', { chat_id: chatId, photo: photoUrl, caption, parse_mode: 'HTML', reply_markup });
    const j = await r.json().catch(() => ({}));
    if (j.ok) return;
  }
  await say(env, chatId, caption, { reply_markup });
}

async function handle(env, update, origin = '') {
  const pm = update.message && update.message.chat && update.message.chat.type === 'private' ? update.message.from : null;
  if (update.chat_join_request) await seenUser(env, update.chat_join_request.from.id, 'join', update.chat_join_request.from.username);
  else if (pm || update.callback_query) {
    const u = pm || update.callback_query.from;
    await seenUser(env, u.id, 'bot', u.username);
  }
  // заявка на вступление в канал → приветствие с каталогом, затем одобряем заявку
  const jr = update.chat_join_request;
  // заявка в другой канал (например, «Футбольные вещи из WB & OZON») → сначала подписка на FFS
  if (jr && (jr.chat.username || '').toLowerCase() !== MAIN_CHANNEL) {
    await tg(env, 'sendMessage', {
      chat_id: jr.user_chat_id || jr.from.id, parse_mode: 'HTML',
      text: '👋 Привет! Чтобы мы приняли заявку в <b>' + esc(jr.chat.title) + '</b>, подпишись на наш основной канал ' +
        '<b>FootballFitStore</b> — там джерси клубов и бутсы с доставкой по СНГ 👇',
      reply_markup: { inline_keyboard: [
        [{ text: '📢 Подписаться на FootballFitStore', url: 'https://t.me/' + MAIN_CHANNEL }],
        [{ text: '🛍 Каталог джерси и бутс', web_app: { url: SHOP } }],
      ] },
    }).catch(() => {});
    return;
  }
  if (jr) {
    const name = esc(jr.from && jr.from.first_name || '');
    await tg(env, 'sendMessage', {
      chat_id: jr.user_chat_id || jr.from.id, parse_mode: 'HTML',
      text: '👋 ' + (name ? name + ', с' : 'С') + 'пасибо за подписку на <b>' + esc(jr.chat.title) + '</b>!\n\n' +
        '⚽️ Все джерси, бутсы и мячи с ценами и размерами — в нашем каталоге\n' +
        '🚚 Бесплатная доставка по СНГ\n\n👇 Открой каталог прямо в Telegram',
      reply_markup: KEYBOARD,
    }).catch(() => {});
    await tg(env, 'approveChatJoinRequest', { chat_id: jr.chat.id, user_id: jr.from.id }).catch(() => {});
    return;
  }
  const cq = update.callback_query;
  if (cq && String(cq.data || '').startsWith('drop:')) {
    await handleDropCallback(env, cq, origin);
    return;
  }
  if (cq && String(cq.data || '').startsWith('new_arrivals:')) {
    const val = String(cq.data).slice('new_arrivals:'.length);
    await tg(env, 'answerCallbackQuery', { callback_query_id: cq.id }).catch(() => {});
    if (val === 'noop') return;
    const chatId = cq.message ? cq.message.chat.id : cq.from.id;
    await sendNewArrivalCard(env, chatId, parseInt(val, 10) || 0, origin, cq.message && cq.message.message_id);
    return;
  }
  if (cq && String(cq.data || '').startsWith('chk:')) {
    const chatId = Number(cq.data.slice(4)), uid = cq.from.id;
    const m = await (await tg(env, 'getChatMember', { chat_id: '@' + MAIN_CHANNEL, user_id: uid })).json().catch(() => ({}));
    const st = m.ok && m.result.status;
    const subscribed = ['member', 'administrator', 'creator'].includes(st) || (st === 'restricted' && m.result.is_member);
    if (m.ok && !subscribed) {
      await tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, show_alert: true,
        text: 'Ты ещё не подписан на FootballFitStore 🙂 Подпишись и нажми «✅ Я подписался» ещё раз.' });
      return;
    }
    // подписан (или проверить не удалось — тогда не задерживаем человека)
    await tg(env, 'approveChatJoinRequest', { chat_id: chatId, user_id: uid }).catch(() => {});
    await tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '✅ Заявка принята!' });
    if (cq.message) await tg(env, 'editMessageText', {
      chat_id: cq.message.chat.id, message_id: cq.message.message_id, parse_mode: 'HTML',
      text: '✅ <b>Готово! Заявка принята</b> — добро пожаловать!\n\n🛍 А вот наш каталог джерси и бутс с ценами и размерами 👇',
      reply_markup: KEYBOARD,
    });
    return;
  }
  const msg = update.message;
  if (!msg || !msg.chat || msg.chat.type !== 'private') return;
  const text = msg.text || '';
  if (text.startsWith('/myid')) { await say(env, msg.chat.id, 'Твой Telegram ID: <code>' + msg.chat.id + '</code>'); return; }
  if (env.DB && admin(env, msg.chat.id) && await adminCmd(env, msg)) return;
  if (env.DB && (text.startsWith('/stop') || text.startsWith('/notify'))) {
    const d = await db(env), stop = text.startsWith('/stop');
    if (stop) await d.prepare('INSERT OR IGNORE INTO optout (uid) VALUES (?)').bind(msg.chat.id).run();
    else await d.prepare('DELETE FROM optout WHERE uid=?').bind(msg.chat.id).run();
    await tg(env, 'sendMessage', { chat_id: msg.chat.id,
      text: stop ? '🔕 Готово, больше не буду присылать напоминания и уведомления.\nВключить снова — /notify' : '🔔 Уведомления снова включены.',
      reply_markup: KEYBOARD });
    return;
  }
  if (/^\/start(@\w+)?\s+new_arrivals\b/i.test(text.trim())) {
    await sendNewArrivalCard(env, msg.chat.id, 0, origin);
    return;
  }
  const isStart = text.startsWith('/start');
  await tg(env, 'sendMessage', {
    chat_id: msg.chat.id,
    text: isStart ? WELCOME : OTHER,
    parse_mode: 'HTML',
    reply_markup: KEYBOARD,
  });
}

function decodeBase64Img(b64Str, prefix, index) {
  const m = String(b64Str).match(/^data:image\/(webp|png|jpe?g);base64,([\s\S]+)$/i);
  let ext = 'jpg', raw = String(b64Str);
  if (m) {
    ext = m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase();
    raw = m[2];
  }
  const bytes = unb64(raw);
  if (!m && bytes.length >= 12) {
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) ext = 'png';
    else if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
             bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) ext = 'webp';
  }
  return { path: `${prefix}_${index + 1}.${ext}`, bytes };
}

async function sniperAdd(env, request) {
  const apiKey = request.headers.get('X-API-Key');
  if (!env.SNIPER_API_KEY || apiKey !== env.SNIPER_API_KEY) {
    return json({ ok: false, error: 'Unauthorized' }, 401);
  }
  if (!env.GH_TOKEN) return json({ ok: false, error: 'GH_TOKEN not configured' }, 500);
  const body = await request.json().catch(() => null);
  if (!body || typeof body.text !== 'string' || !Array.isArray(body.images) || !body.images.length) {
    return json({ ok: false, error: 'Invalid payload: text and images[] required' }, 400);
  }
  try {
    const { P } = await loadP(env);
    const o = parseItem(body.text, P);
    if (!o) return json({ ok: false, error: 'Could not parse text' }, 400);
    const bodyAuth = parseAuth(body.authenticity ?? body.auth ?? '');
    if (bodyAuth) o.auth = bodyAuth;
    const bodyCond = normalizeCondition(body.condition ?? body.state ?? '');
    if (bodyCond) o.state = bodyCond;
    const bodyKzt = parseInt(body.priceKzt ?? body.kzt, 10) || 0;
    if (!o.kzt && bodyKzt) o.kzt = bodyKzt;
    const bodyExpByn = parseInt(body.express_price_byn ?? body.expressPriceByn, 10) || 0;
    const bodyExpRub = parseInt(body.express_price_rub ?? body.expressPriceRub, 10) || 0;
    if (!o.express_price_byn && bodyExpByn) {
      o.express_price_byn = bodyExpByn;
      if (o.ship === 'warehouse' && !/(?:доставка\s+)?со\s+склада/i.test(body.text)) delete o.ship;
    }
    if (!o.express_price_rub && bodyExpRub) o.express_price_rub = bodyExpRub;
    const prefix = 'img/p' + o.id + '_' + Date.now().toString(36);
    let imgs;
    try {
      imgs = body.images.map((b, i) => decodeBase64Img(b, prefix, i));
    } catch {
      return json({ ok: false, error: 'Invalid base64 in images' }, 400);
    }
    o.photos = imgs.map(f => f.path);
    await saveWithImgs(env, imgs, [o, ...P].sort((a, b) => b.id - a.id), 'Добавлен: ' + o.title);
    return json({ ok: true, id: o.id, title: o.title });
  } catch (e) {
    return json({ ok: false, error: e.message }, 500);
  }
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => {
      await resumeRunningDrop(env);
      if (new Date(event.scheduledTime || Date.now()).getUTCMinutes() === 0) await cron(env);
    })());
  },
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (!env.BOT_TOKEN) return new Response('Не задан секрет BOT_TOKEN', { status: 500 });

    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });
    if (request.method === 'POST' && url.pathname === '/api/sniper-add') return sniperAdd(env, request);
    if (request.method === 'GET' && url.pathname.startsWith('/img/')) return serveImg(env, request, ctx, url.pathname.slice(1));
    if (['/stats', '/track', '/sub', '/mysubs'].includes(url.pathname)) {
      if (!env.DB) return json({ ok: false, reason: 'no DB binding' }, 503);
      if (url.pathname === '/stats') return stats(env);
      if (request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        if (url.pathname === '/track') return track(env, body);
        if (url.pathname === '/sub') return subscribe(env, body);
        if (url.pathname === '/mysubs') return mysubs(env, body);
      }
    }

    // один раз открыть в браузере: …workers.dev/setup
    if (url.pathname === '/setup') {
      const t = token(env);
      const me = await (await tg(env, 'getMe', {})).json();
      if (!me.ok) {
        const ok = /^\d{6,12}:[A-Za-z0-9_-]{30,}$/.test(t);
        return new Response('❌ Telegram не принял токен.\n' +
          'Длина токена: ' + t.length + ' символов (должно быть около 46).\n' +
          'Формат: ' + (ok ? 'похож на правильный — возможно, токен устарел, возьми новый в @BotFather' : 'неправильный — скопируй токен заново, только сам токен') + '\n' +
          'Начинается с: ' + t.slice(0, 4) + '…',
          { headers: { 'content-type': 'text/plain; charset=utf-8' } });
      }
      const r = await tg(env, 'setWebhook', {
        url: url.origin + '/webhook',
        secret_token: await hookSecret(env),
        allowed_updates: ['message', 'chat_join_request', 'callback_query'],
        drop_pending_updates: true,
      });
      await tg(env, 'setChatMenuButton', {
        menu_button: { type: 'web_app', text: 'Магазин', web_app: { url: SHOP } },
      });
      const j = await r.json();
      return new Response(j.ok ? '✅ Бот @' + me.result.username + ' подключён! Напиши ему /start' : '❌ Ошибка: ' + j.description,
        { headers: { 'content-type': 'text/plain; charset=utf-8' } });
    }

    if (url.pathname === '/internal/drop-step' && request.method === 'POST') {
      if (request.headers.get('X-Telegram-Bot-Api-Secret-Token') !== (await hookSecret(env)))
        return new Response('forbidden', { status: 403 });
      const { jobId, hop } = await request.json().catch(() => ({}));
      if (jobId) ctx.waitUntil(runDropStep(env, jobId, url.origin, Number(hop) || 0));
      return new Response('ok');
    }

    if (url.pathname === '/webhook' && request.method === 'POST') {
      if (request.headers.get('X-Telegram-Bot-Api-Secret-Token') !== (await hookSecret(env)))
        return new Response('forbidden', { status: 403 });
      const update = await request.json();
      ctx.waitUntil(handle(env, update, url.origin));
      return new Response('ok');
    }

    return new Response('FFS bot работает', { headers: { 'content-type': 'text/plain; charset=utf-8' } });
  },
};
