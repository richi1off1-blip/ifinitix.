// Servidor de IFINITIX: entrega el juego y conecta a los jugadores.
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { WebSocketServer } = require('ws');
const PORT = process.env.PORT || 3000;
const KEY = process.env.CREATOR_KEY || ''; // tu clave secreta: se pone en el hosting, nunca en el código
const DATA = path.join(__dirname, 'datos.json');
const FILES = { '/': ['index.html', 'text/html; charset=utf-8'], '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/manifest.json': ['manifest.json', 'application/manifest+json'], '/sw.js': ['sw.js', 'text/javascript'],
  '/icon-192.png': ['icon-192.png', 'image/png'], '/icon-512.png': ['icon-512.png', 'image/png'] };
let store = {};
try { store = JSON.parse(fs.readFileSync(DATA, 'utf8')); } catch (e) {}
const persist = () => fs.writeFile(DATA, JSON.stringify(store), () => {});

const server = http.createServer((req, res) => {
  const f = FILES[req.url.split('?')[0]];
  if (!f) { res.writeHead(404); return res.end('No encontrado'); }
  fs.readFile(path.join(__dirname, f[0]), (err, data) => {
    if (err) { res.writeHead(500); return res.end('Falta el archivo ' + f[0]); }
    res.writeHead(200, { 'Content-Type': f[1], 'Cache-Control': 'no-cache' });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server, maxPayload: 40000 });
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
    if (m.t === 'hello' && !ws.uid) {
      if (wss.clients.size > 40) return ws.close();
      const secret = String(m.secret || '');
      if (secret.length < 16) return ws.close();
      ws.uid = 'u' + crypto.createHash('sha256').update(secret).digest('hex').slice(0, 16);
      ws.peer = crypto.randomBytes(6).toString('hex');
      ws.owner = KEY.length >= 6 && m.key === KEY;
      send(ws, { t: 'welcome', uid: ws.uid, peer: ws.peer, owner: ws.owner, store });
      wss.clients.forEach(c => c !== ws && c.presence && send(ws, { t: 'presence', peer: c.peer, by: c.uid, presence: c.presence }));
      return;
    }
    if (!ws.uid) return;
    if (m.t === 'presence' && m.presence && typeof m.presence === 'object') {
      if (banned(ws.uid)) return;
      ws.presence = m.presence;
      wss.clients.forEach(c => c !== ws && c.uid && send(c, { t: 'presence', peer: ws.peer, by: ws.uid, presence: ws.presence }));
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
server.listen(PORT, () => console.log('IFINITIX listo en el puerto ' + PORT));
