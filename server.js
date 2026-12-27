// Servidor de IFINITIX: entrega el juego y conecta a los jugadores.
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { WebSocketServer } = require('ws');
const PORT = process.env.PORT || 3000;
const KEY = process.env.CREATOR_KEY || ''; // tu clave secreta: se pone en el hosting, nunca en el código
const DATA = path.join(__dirname, 'datos.json');
const FILES = { '/': ['index.html', 'text/html; charset=utf-8'], '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/manifest.json': ['manifest.json', 'application/manifest+json'], '/sw.js': ['sw.js', 'text/javascript'],
  '/icon-192.png': ['icon-192.png', 'image/png'], '/icon-512.png': ['icon-512.png', 'image/png'],
  '/cancion1.m4a': ['cancion1.m4a', 'audio/mp4'], '/cancion2.m4a': ['cancion2.m4a', 'audio/mp4'], '/cancion3.m4a': ['cancion3.m4a', 'audio/mp4'] };
// Base de datos: Upstash (permanente) si pones sus dos variables en Render; si no, un archivo temporal.
const DB_URL = process.env.UPSTASH_REDIS_REST_URL || '', DB_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || '';
const DURABLE = !!(DB_URL && DB_TOKEN);
let file = {};
try { file = JSON.parse(fs.readFileSync(DATA, 'utf8')); } catch (e) {}
async function redis(cmd) {
  const r = await fetch(DB_URL, { method: 'POST', headers: { Authorization: 'Bearer ' + DB_TOKEN }, body: JSON.stringify(cmd) });
  const j = await r.json(); if (j.error) throw new Error(j.error); return j.result;
}
const cache = new Map();
async function get(k) {
  if (cache.has(k)) return cache.get(k);
  const raw = DURABLE ? await redis(['GET', 'ifx:' + k]) : file[k];
  const v = raw ? JSON.parse(raw) : null; cache.set(k, v); return v;
}
async function put(k, v) {
  cache.set(k, v);
  if (DURABLE) return redis(['SET', 'ifx:' + k, JSON.stringify(v)]);
  file[k] = JSON.stringify(v); fs.writeFile(DATA, JSON.stringify(file), () => {});
}
let store = {};
// Los 30 primeros jugadores. Los números van firmados para que sobrevivan a un reinicio del servidor.
const sign = v => crypto.createHmac('sha256', KEY || 'ifinitix').update(v).digest('hex').slice(0, 24);
const read = (tok, kind) => { const [n, s] = String(tok || '').split('.'); return +n >= 1 && +n <= 30 && s === sign(kind + n) ? +n : 0; };
function founder(uid, owner, fd, hi) {
  const F = (store._f = store._f || { hi: 0, ids: {} });
  const mine = read(fd, 'fd:' + uid + ':');
  F.hi = Math.max(F.hi, read(hi, 'hi:'), mine);
  let n = mine || F.ids[uid] || 0;
  if (!n && !owner && F.hi < 30) n = ++F.hi;
  if (n) F.ids[uid] = n;
  persist();
  return { n, fd: n ? n + '.' + sign('fd:' + uid + ':' + n) : '', hi: F.hi ? F.hi + '.' + sign('hi:' + F.hi) : '' };
}
const persist = () => put('main', store).catch(e => console.error('No se pudo guardar', e.message));

const hashPass = (pass, salt) => crypto.scryptSync(pass, salt, 32).toString('hex');
const token = () => crypto.randomBytes(24).toString('hex');
const clean = (s, n) => String(s == null ? '' : s).replace(/[<>&"'`]/g, '').slice(0, n);
const okImage = d => typeof d === 'string' && d.length < 30000 && /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(d);
const tries = new Map(); // freno a quien intenta adivinar contraseñas
const isMod = ws => ws.owner || ((store['conf/roles'] || {}).mods || []).includes(ws.uid);
async function account(user, tok) { const a = await get('a:' + user); return a && a.tokens.includes(tok) ? a : null; }

const rate = new Map(); // máximo de envíos por minuto
const slow = (uid, max) => { const now = Date.now(), r = rate.get(uid) || { n: 0, at: now }; if (now - r.at > 60000) { r.n = 0; r.at = now; } r.n++; rate.set(uid, r); return r.n > max; };
const okUid = u => /^u[0-9a-f]{16}$/.test(String(u));
const member = async (ws, id) => { const c = ((await get('clans')) || {})[String(id)]; return c && c.members[ws.uid] ? c : null; };
// Nyx con IA: solo funciona si pones ANTHROPIC_API_KEY en Render (es de pago).
const AI_KEY = process.env.ANTHROPIC_API_KEY || '';
let aiDay = '', aiCount = 0;
const NYX_SYSTEM = `Eres Nyx, la guía del juego IFINITIX: una mujer adulta de estilo gótico, ingeniosa, misteriosa y amable. Hablas español, en 1 a 3 frases cortas, sin emojis ni formato porque tu texto se lee en voz alta. El juego lo pueden usar menores: nada sexual ni romántico, ni groserías. Puedes conversar de otros temas sanos. Si no sabes algo del juego, dilo.
Datos del juego: se mueve arrastrando el dedo en la mitad izquierda; creces comiendo bolitas y jugadores más pequeños; el botón gris grande te divide hacia donde señalas (en TCT hasta 8 partes); el botón rojo expulsa masa (sirve para dar masa a amigos y empujar pinchos y agujeros); el gris pequeño expulsa más despacio; poderes: imán, bomba, veneno, rayo, unirte, y la botella suelta tu poder; agujeros: el pincho te explota, el rosado te teletransporta, el arcoíris da 300 de masa. El juego principal es la Culebra; también hay bolitas en modo TCT en línea. En la Culebra arrastras para girar, comes orbes para crecer y puedes acelerar. Si la cabeza de alguien toca tu cuerpo, muere y deja comida; si tu cabeza toca el cuerpo de otra, mueres tú. Hay poderes de imán, fantasma, turbo y doble, skins de culebra con editor de colores y una tabla de los mejores. Tocando el nombre de un jugador ves su perfil, lo agregas de amigo o lo retas.`;
const OPS = {
  // Tabla de los mejores de la Culebra.
  async top_put(ws, d) {
    const m = Math.min(100000, Math.max(0, Math.round(+d.m) || 0)); if (m < 40) return {};
    if (slow('t' + ws.uid, 20)) return { error: 'Muy rápido' };
    let sk = 0;
    if (d.sk && Array.isArray(d.sk.c)) sk = { c: d.sk.c.slice(0, 4).filter(c => /^#[0-9a-f]{6}$/i.test(c)), pat: clean(d.sk.pat, 10), head: clean(d.sk.head, 10) }; else sk = Math.max(0, Math.min(999, +d.sk | 0));
    const T = (await get('top')) || {}, o = T[ws.uid];
    T[ws.uid] = { n: clean(d.n, 14), m: Math.max(m, o ? o.m : 0), k: Math.max(Math.min(9999, +d.k | 0), o ? o.k : 0), sk, o: ws.owner ? 1 : 0 };
    const keep = Object.entries(T).sort((a, b) => b[1].m - a[1].m).slice(0, 100);
    await put('top', Object.fromEntries(keep)); return {};
  },
  async top_get(ws) {
    const T = (await get('top')) || {};
    return { list: Object.entries(T).filter(([u]) => !banned(u)).sort((a, b) => b[1].m - a[1].m).slice(0, 50).map(([u, e]) => ({ n: e.n, m: e.m, k: e.k, sk: e.sk, owner: !!e.o, me: u === ws.uid })) };
  },
  async nyx(ws, d) {
    if (!AI_KEY) return { error: 'Sin IA' };
    const day = new Date().toISOString().slice(0, 10); if (day !== aiDay) { aiDay = day; aiCount = 0; }
    if (slow('n' + ws.uid, 6) || ++aiCount > 200) return { error: 'Límite' };
    const msgs = (Array.isArray(d.msgs) ? d.msgs : []).slice(-9).map(m => ({ role: m.role === 'user' ? 'user' : 'assistant', content: String(m.content).slice(0, 400) }));
    if (!msgs.length || msgs[0].role !== 'user') return { error: 'Vacío' };
    const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', signal: AbortSignal.timeout(10000),
      headers: { 'x-api-key': AI_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-haiku-5-5', max_tokens: 300, system: NYX_SYSTEM, messages: msgs }) });
    const j = await r.json(); const text = (j.content || []).filter(c => c.type === 'text').map(c => c.text).join(' ');
    return text ? { text } : { error: 'Sin respuesta' };
  },
  async pic_put(ws, d) {
    if (!['ph', 'av'].includes(d.kind) || !okImage(d.data)) return { error: 'Imagen no válida' };
    if (await get('nopic:' + ws.uid)) return { error: 'Un moderador desactivó tus fotos' };
    await put(d.kind + ':' + ws.uid, d.data); return {};
  },
  async pic_get(ws, d) {
    if (!['ph', 'av'].includes(d.kind) || !okUid(d.uid)) return { error: 'No disponible' };
    const data = await get(d.kind + ':' + d.uid); return data ? { data } : { error: 'No tiene foto' };
  },
  async pic_ban(ws, d) {
    if (!isMod(ws) || !okUid(d.uid)) return { error: 'Sin permiso' };
    await put('nopic:' + d.uid, 1); await put('ph:' + d.uid, null); await put('av:' + d.uid, null); return {};
  },
  async prof_put(ws, d) {
    await put('p:' + ws.uid, { n: clean(d.n, 14), lv: Math.min(1e7, +d.lv || 1), ph: clean(d.ph, 60), sk: Math.max(0, +d.sk | 0) }); return {};
  },
  async prof_get(ws, d) {
    const p = okUid(d.uid) && await get('p:' + d.uid);
    return p ? { p, av: await get('av:' + d.uid) } : { error: 'No disponible' };
  },
  async mail_send(ws, d) {
    const x = clean(d.x, 200).trim(); if (!okUid(d.to) || !x) return { error: 'Mensaje vacío' };
    if (slow('m' + ws.uid, 8)) return { error: 'Vas muy rápido. Espera un minuto.' };
    if (((await get('bl:' + d.to)) || []).includes(ws.uid)) return { error: 'No puedes escribirle a este jugador' };
    const L = (await get('mb:' + d.to)) || [];
    L.push({ from: ws.uid, n: clean(d.n, 14), x, at: Date.now() }); await put('mb:' + d.to, L.slice(-40)); return {};
  },
  async mail_list(ws) { return { list: (await get('mb:' + ws.uid)) || [] }; },
  async mail_del(ws, d) { await put('mb:' + ws.uid, ((await get('mb:' + ws.uid)) || []).filter(m => m.at !== d.at)); return {}; },
  async mail_block(ws, d) {
    if (!okUid(d.uid)) return { error: 'No disponible' };
    await put('bl:' + ws.uid, [...((await get('bl:' + ws.uid)) || []), d.uid].slice(-100));
    await put('mb:' + ws.uid, ((await get('mb:' + ws.uid)) || []).filter(m => m.from !== d.uid)); return {};
  },
  async cc_list(ws, d) {
    if (!(await member(ws, d.id))) return { error: 'No eres de ese clan' };
    return { list: (await get('cc:' + d.id)) || [] };
  },
  async cc_send(ws, d) {
    const x = clean(d.x, 120).trim();
    if (!(await member(ws, d.id))) return { error: 'No eres de ese clan' };
    if (!x || slow('c' + ws.uid, 20)) return { error: 'Vas muy rápido' };
    const L = (await get('cc:' + d.id)) || []; L.push({ n: clean(d.n, 14), x, at: Date.now() }); await put('cc:' + d.id, L.slice(-40)); return {};
  },
  async cc_kick(ws, d) {
    const C = (await get('clans')) || {}, c = C[String(d.id)];
    if (!c || c.owner !== ws.uid || d.uid === ws.uid) return { error: 'Sin permiso' };
    delete c.members[d.uid]; c.kicked = [...(c.kicked || []), String(d.uid)].slice(-100); await put('clans', C); return {};
  },
  async register(ws, d) {
    const user = String(d.user), pass = String(d.pass), data = String(d.data || '');
    if (!/^[a-z0-9_]{3,16}$/.test(user) || pass.length < 6 || pass.length > 40) return { error: 'Usuario o contraseña no válidos' };
    if (await get('a:' + user)) return { error: 'Ese usuario ya existe' };
    const salt = token(), t = token();
    await put('a:' + user, { salt, hash: hashPass(pass, salt), tokens: [t], secret: ws.secret, data: data.slice(0, 200000), rev: Date.now() });
    return { token: t };
  },
  async login(ws, d) {
    const user = String(d.user), now = Date.now();
    const x = tries.get(user) || { n: 0, at: now }; if (now - x.at > 600000) { x.n = 0; x.at = now; }
    if (x.n >= 8) return { error: 'Demasiados intentos. Espera 10 minutos.' };
    const a = /^[a-z0-9_]{3,16}$/.test(user) && await get('a:' + user);
    if (!a || a.hash !== hashPass(String(d.pass).slice(0, 40), a.salt)) { x.n++; tries.set(user, x); return { error: 'Usuario o contraseña incorrectos' }; }
    const t = token(); a.tokens = [...a.tokens.slice(-4), t]; await put('a:' + user, a);
    return { token: t, secret: a.secret, data: a.data, rev: a.rev };
  },
  async save(ws, d) {
    const user = ws.user || (await findUser(ws, d)); const a = user && await account(user, d.token);
    if (!a) return { error: 'Sesión vencida' };
    a.data = String(d.data || '').slice(0, 200000); a.rev = Number(d.rev) || Date.now(); await put('a:' + user, a); return {};
  },
  async load(ws, d) {
    const user = await findUser(ws, d); const a = user && await account(user, d.token);
    return a ? { data: a.data, rev: a.rev, secret: a.secret } : { error: 'Sesión vencida' };
  },
  async clans(ws, d) {
    const C = (await get('clans')) || {};
    const m = d.mine;
    if (m && /^[A-Z0-9]{6}$/.test(m.id) && Array.isArray(m.member)) {
      let c = C[m.id];
      if (!c && Object.keys(C).length < 200) c = C[m.id] = { id: m.id, owner: ws.uid, members: {} };
      if (c) {
        c.kicked = c.kicked || [];
        if (c.owner === ws.uid && typeof m.img === 'string' && m.img.length < 16000 && okImage(m.img)) c.img = m.img;
        if (c.owner === ws.uid) Object.assign(c, { n: clean(m.n, 16), t: clean(m.t, 4), c: clean(m.c, 7), i: clean(m.i, 2), d: clean(m.d, 60), sh: clean(m.sh, 7), lead: clean(m.member[0], 14) });
        if (!c.kicked.includes(ws.uid)) {
        for (const k in C) if (k !== m.id) delete C[k].members[ws.uid];
        if (c.members[ws.uid] || Object.keys(c.members).length < 50) c.members[ws.uid] = [clean(m.member[0], 14), Math.min(1e7, +m.member[1] || 1)];
        }
      }
      await put('clans', C);
    } else if (d.mine === null) {
      let changed = false; for (const k in C) if (C[k].members[ws.uid]) { delete C[k].members[ws.uid]; changed = true; }
      for (const k in C) if (!Object.keys(C[k].members).length) { delete C[k]; changed = true; }
      if (changed) await put('clans', C);
    }
    return { list: Object.values(C).map(c => ({ id: c.id, n: c.n, t: c.t, c: c.c, i: c.i, d: c.d, sh: c.sh, lead: c.lead, img: c.img, members: Object.values(c.members), mine: c.owner === ws.uid, kicked: (c.kicked || []).includes(ws.uid), uids: c.owner === ws.uid ? Object.keys(c.members) : undefined })) };
  },
  async ugc_add(ws, d) {
    const L = (await get('ugc')) || [];
    if (!okImage(d.data) || !['skin', 'sticker'].includes(d.kind)) return { error: 'Imagen no válida' };
    if (L.filter(i => i.pending && i.uid === ws.uid).length >= 3) return { error: 'Ya tienes 3 en revisión' };
    if (L.length >= 300) return { error: 'La comunidad está llena por ahora' };
    const id = 'c' + crypto.randomBytes(6).toString('hex');
    await put('u:' + id, d.data);
    L.unshift({ id, kind: d.kind, name: clean(d.name, 18), by: clean(d.by, 14), uid: ws.uid, price: d.kind === 'skin' ? 1500 : 500, pending: true });
    await put('ugc', L); return {};
  },
  async ugc_list(ws, d) {
    const L = (await get('ugc')) || [], mod = isMod(ws);
    const seen = L.filter(i => !i.pending || mod || i.uid === ws.uid).sort((a, b) => (b.pending ? 1 : 0) - (a.pending ? 1 : 0)).slice(0, 40);
    const list = [];
    for (const i of seen) list.push({ id: i.id, kind: i.kind, name: i.name, by: i.by, price: i.price, pending: i.pending, data: await get('u:' + i.id) });
    return { list };
  },
  async ugc_get(ws, d) {
    const L = (await get('ugc')) || [], i = L.find(x => x.id === d.id);
    return i && !i.pending ? { data: await get('u:' + i.id) } : { error: 'No disponible' };
  },
  async ugc_review(ws, d) {
    if (!isMod(ws)) return { error: 'Sin permiso' };
    const L = (await get('ugc')) || [], n = L.findIndex(x => x.id === d.id);
    if (n < 0) return { error: 'No existe' };
    if (d.ok) L[n].pending = false; else { await put('u:' + L[n].id, null); L.splice(n, 1); }
    await put('ugc', L); return {};
  }
};
// Cada sesión guardada lleva su token; recordamos a qué usuario pertenece.
async function findUser(ws, d) { const u = String(d.user || ''); return /^[a-z0-9_]{3,16}$/.test(u) ? u : ''; }

const server = http.createServer((req, res) => {
  const f = FILES[req.url.split('?')[0]];
  if (!f) { res.writeHead(404); return res.end('No encontrado'); }
  fs.readFile(path.join(__dirname, f[0]), (err, data) => {
    if (err) { res.writeHead(500); return res.end('Falta el archivo ' + f[0]); }
    // iPhone pide el audio por partes (Range).
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (m && (m[1] || m[2])) {
      const start = m[1] ? +m[1] : Math.max(0, data.length - +m[2]), end = m[1] && m[2] ? Math.min(+m[2], data.length - 1) : data.length - 1;
      if (start > end || start >= data.length) { res.writeHead(416, { 'Content-Range': 'bytes */' + data.length }); return res.end(); }
      res.writeHead(206, { 'Content-Type': f[1], 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${start}-${end}/${data.length}`, 'Content-Length': end - start + 1 });
      return res.end(data.subarray(start, end + 1));
    }
    res.writeHead(200, { 'Content-Type': f[1], 'Cache-Control': 'no-cache', 'Accept-Ranges': 'bytes' });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server, maxPayload: 260000 });
const banned = uid => ((store['conf/roles'] || {}).banned || []).includes(uid);
const send = (ws, msg) => ws.readyState === 1 && ws.bufferedAmount < 1e6 && ws.send(JSON.stringify(msg));
const all = msg => wss.clients.forEach(c => c.uid && send(c, msg));

wss.on('connection', ws => {
  ws.alive = true; let count = 0, since = Date.now();
  ws.on('pong', () => (ws.alive = true));
  ws.on('error', () => {});
  ws.on('message', raw => {
    const now = Date.now();
    if (now - since > 1000) { since = now; count = 0; }
    if (++count > 150) return; // freno contra abusos
    let m; try { m = JSON.parse(raw); } catch (e) { return; }
    if (!m || typeof m !== 'object') return;
    if (m.t !== 'req' && raw.length > 40000) return;
    if (m.t === 'hello' && !ws.uid) {
      if (wss.clients.size > 40) return ws.close();
      const secret = String(m.secret || '');
      if (secret.length < 16) return ws.close();
      ws.uid = 'u' + crypto.createHash('sha256').update(secret).digest('hex').slice(0, 16);
      ws.peer = crypto.randomBytes(6).toString('hex');
      ws.secret = secret.slice(0, 80);
      ws.v2 = m.v === 2;
      ws.owner = KEY.length >= 6 && m.key === KEY;
      const { _f, ...pub } = store;
      send(ws, { t: 'welcome', uid: ws.uid, peer: ws.peer, owner: ws.owner, durable: DURABLE, store: pub, founder: founder(ws.uid, ws.owner, m.fd, m.hi) });
      wss.clients.forEach(c => c !== ws && c.presence && send(ws, { t: 'presence', peer: c.peer, by: c.uid, presence: c.presence }));
      return;
    }
    if (!ws.uid) return;
    if (m.t === 'req') {
      const op = Object.prototype.hasOwnProperty.call(OPS, m.op) && OPS[m.op];
      if (!op || banned(ws.uid) || ws.busy > 12) return send(ws, { t: 'res', id: m.id, error: 'No disponible' });
      ws.busy = (ws.busy || 0) + 1;
      op(ws, m.data || {}).then(r => send(ws, { t: 'res', id: m.id, ...r, ok: !r.error }))
        .catch(e => { console.error(m.op, e.message); send(ws, { t: 'res', id: m.id, error: 'Error del servidor' }); })
        .finally(() => ws.busy--);
      return;
    }
    if (m.t === 'presence' && m.presence && typeof m.presence === 'object') {
      if (banned(ws.uid)) return;
      ws.presence = m.presence;
      wss.clients.forEach(c => c !== ws && c.uid && send(c, { t: 'presence', peer: ws.peer, by: ws.uid, presence: ws.presence }));
    } else if (m.t === 'd' && m.set && typeof m.set === 'object') { // solo lo que cambió
      if (banned(ws.uid)) return;
      const del = Array.isArray(m.del) ? m.del.filter(k => typeof k === 'string').slice(0, 60) : [];
      const p = { ...ws.presence, ...m.set }; for (const k of del) delete p[k];
      if (Object.keys(p).length > 80 || JSON.stringify(p).length > 40000) return;
      ws.presence = p;
      wss.clients.forEach(c => {
        if (c === ws || !c.uid) return;
        c.stale = c.stale || new Set();
        if (c.readyState !== 1 || c.bufferedAmount > 200000) return void c.stale.add(ws.peer); // conexión lenta: luego recibe todo junto
        if (c.v2 && ws.seen && ws.seen.has(c.peer) && !c.stale.has(ws.peer)) return send(c, { t: 'd', peer: ws.peer, by: ws.uid, set: m.set, del });
        c.stale.delete(ws.peer); (ws.seen = ws.seen || new Set()).add(c.peer);
        send(c, { t: 'presence', peer: ws.peer, by: ws.uid, presence: ws.presence });
      });
    } else if (m.t === 'rtc') { // chat de voz: pasa el mensaje solo al jugador indicado
      if (banned(ws.uid)) return;
      wss.clients.forEach(c => c.peer === m.to && send(c, { t: 'rtc', from: ws.peer, data: m.data }));
    } else if (m.t === 'write' && ws.owner) { // solo la creadora guarda vetos, moderadores y donaciones
      const p = String(m.path);
      if (p !== 'conf/roles' && !/^gifts\/[a-z0-9]{1,24}$/.test(p)) return;
      store[p] = m.data; persist(); all({ t: 'doc', path: p, data: m.data });
    }
  });
  ws.on('close', () => ws.peer && all({ t: 'left', peer: ws.peer }));
});
setInterval(() => wss.clients.forEach(c => { if (!c.alive) return c.terminate(); c.alive = false; c.ping(); }), 30000);
(async () => {
  for (let i = 0; ; i++) { // si la base de datos no responde, no arrancamos vacíos
    try { store = (await get('main')) || {}; break; }
    catch (e) { console.error('Base de datos:', e.message); if (i > 3) process.exit(1); await new Promise(r => setTimeout(r, 2000)); }
  }
  server.listen(PORT, () => console.log('IFINITIX listo en el puerto ' + PORT + (DURABLE ? ' con base de datos' : ' sin base de datos')));
})();
