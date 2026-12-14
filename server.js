const express = require('express');
const http = require('http');
const crypto = require('crypto');
const { Server } = require('socket.io');

const WORDS = [...new Set(require('./words'))];
console.log('Parole disponibili:', WORDS.length);

const app = express();
app.use(express.static(__dirname + '/public'));
app.get('/health', (q, r) => r.send('ok'));
const server = http.createServer(app);
const io = new Server(server);

const users = new Map(); // username -> hash password (solo pro forma)
const rooms = new Map();

const hash = p => crypto.createHash('sha256').update('chameleon:' + p).digest('hex');
const rid = () => crypto.randomBytes(12).toString('hex');
const pick = a => a[Math.floor(Math.random() * a.length)];
const shuffle = a => a.map(x => [Math.random(), x]).sort((x, y) => x[0] - y[0]).map(x => x[1]);

function newCode() {
  const L = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let c;
  do { c = Array.from({ length: 4 }, () => pick(L)).join(''); } while (rooms.has(c));
  return c;
}

function newRoom(host) {
  const room = {
    code: newCode(), host, phase: 'lobby', players: new Map(), round: [],
    impostors: new Set(), word: null, starter: null, votes: new Map(),
    used: new Set(), revealed: false, result: null, notice: '', touched: Date.now(),
  };
  rooms.set(room.code, room);
  return room;
}

const onlineRound = room => room.round.filter(u => { const p = room.players.get(u); return p && p.online; });

function view(room, p) {
  const v = {
    code: room.code, phase: room.phase, host: room.host, you: p.username, notice: room.notice,
    players: [...room.players.values()].map(x => ({ u: x.username, n: x.nick, on: x.online, r: room.round.includes(x.username) })),
    nImp: room.impostors.size,
  };
  if (room.phase !== 'lobby') {
    v.inRound = room.round.includes(p.username);
    v.isImp = room.impostors.has(p.username);
    if (room.phase === 'play') { v.starter = room.starter; v.secret = v.inRound && !v.isImp ? room.word : null; }
    if (room.phase === 'vote') { v.myVote = room.votes.get(p.username) || null; v.voted = room.votes.size; v.total = onlineRound(room).length; }
    if (room.phase === 'result') v.result = { ...room.result, word: room.revealed ? room.word : null, revealed: room.revealed };
  }
  return v;
}

function emitRoom(room) {
  room.touched = Date.now();
  for (const p of room.players.values()) if (p.online && p.sid) io.to(p.sid).emit('state', view(room, p));
}

function startRound(room) {
  const ps = [...room.players.values()].filter(p => p.online);
  if (ps.length < 3) return 'Servono almeno 3 giocatori online.';
  let pool = WORDS.filter(w => !room.used.has(w));
  if (!pool.length) { room.used.clear(); pool = WORDS; }
  room.word = pick(pool);
  room.used.add(room.word);
  room.round = ps.map(p => p.username);
  const k = Math.max(1, Math.floor(ps.length / 4)); // 1 impostore ogni 4 giocatori
  room.impostors = new Set(shuffle(room.round).slice(0, k));
  room.starter = pick(room.round);
  room.votes = new Map();
  room.revealed = false;
  room.result = null;
  room.notice = '';
  room.phase = 'play';
  return null;
}

function checkVotes(room) {
  if (room.phase !== 'vote') return;
  const online = onlineRound(room);
  if (!online.length || !online.every(u => room.votes.has(u))) return;
  const tally = {};
  room.round.forEach(u => { tally[u] = 0; });
  room.votes.forEach(t => { if (t in tally) tally[t]++; });
  const k = room.impostors.size;
  const sorted = [...room.round].sort((a, b) => tally[b] - tally[a]);
  const threshold = tally[sorted[Math.min(k, sorted.length) - 1]];
  const accused = threshold > 0 ? room.round.filter(u => tally[u] >= threshold) : [];
  const impostors = [...room.impostors];
  room.result = { tally, impostors, accused, caught: impostors.filter(u => accused.includes(u)), tie: accused.length > k };
  room.phase = 'result';
}

function ctx(socket) {
  const { code, username } = socket.data || {};
  const room = rooms.get(code);
  const p = room && room.players.get(username);
  return room && p && p.sid === socket.id ? { room, p } : null;
}

function attach(socket, room, p) {
  p.sid = socket.id;
  p.online = true;
  socket.data = { code: room.code, username: p.username };
  emitRoom(room);
}

function removePlayer(room, p) {
  room.players.delete(p.username);
  if (!room.players.size) { rooms.delete(room.code); return; }
  if (room.host === p.username) {
    const next = [...room.players.values()].find(x => x.online) || [...room.players.values()][0];
    room.host = next.username;
  }
  if ((room.phase === 'play' || room.phase === 'vote') && room.round.includes(p.username)) {
    room.phase = 'lobby';
    room.notice = 'Un giocatore è uscito: round annullato.';
  }
  checkVotes(room);
  emitRoom(room);
}

io.on('connection', socket => {
  socket.on('join', (d, cb) => {
    d = d || {};
    const nick = String(d.nick || '').trim().slice(0, 16);
    const username = String(d.username || '').trim().toLowerCase().slice(0, 20);
    const pw = String(d.password || '');
    if (!nick || username.length < 2 || !pw) return cb({ ok: false, error: 'Compila nickname, username (almeno 2 caratteri) e password.' });
    let room;
    if (d.create) room = null;
    else {
      room = rooms.get(String(d.code || '').trim().toUpperCase());
      if (!room) return cb({ ok: false, error: 'Tavolo non trovato. Controlla il codice.' });
    }
    const h = hash(pw);
    if (users.has(username) && users.get(username) !== h) return cb({ ok: false, error: 'Questo username esiste già con un’altra password.' });
    users.set(username, h);
    if (!room) room = newRoom(username);
    let p = room.players.get(username);
    if (!p) {
      if (room.phase === 'play' || room.phase === 'vote') return cb({ ok: false, error: 'Round in corso: entra quando finisce.' });
      if ([...room.players.values()].some(x => x.nick.toLowerCase() === nick.toLowerCase())) return cb({ ok: false, error: 'Nickname già usato in questo tavolo.' });
      p = { username, nick, token: rid(), online: true, sid: null };
      room.players.set(username, p);
    } else { p.nick = nick; p.token = rid(); }
    attach(socket, room, p);
    cb({ ok: true, code: room.code, token: p.token });
  });

  socket.on('resume', (d, cb) => {
    d = d || {};
    const room = rooms.get(d.code);
    const p = room && room.players.get(d.username);
    if (!p || p.token !== d.token) return cb({ ok: false });
    attach(socket, room, p);
    cb({ ok: true });
  });

  socket.on('start', cb => {
    const c = ctx(socket);
    if (!c || c.room.host !== c.p.username || !['lobby', 'result'].includes(c.room.phase)) return;
    const err = startRound(c.room);
    if (err) { c.room.notice = err; }
    emitRoom(c.room);
  });

  socket.on('finish', () => {
    const c = ctx(socket);
    if (!c || c.room.phase !== 'play' || !c.room.round.includes(c.p.username)) return;
    c.room.votes = new Map();
    c.room.phase = 'vote';
    emitRoom(c.room);
  });

  socket.on('vote', target => {
    const c = ctx(socket);
    if (!c || c.room.phase !== 'vote') return;
    const { room, p } = c;
    if (!room.round.includes(p.username) || !room.round.includes(target) || target === p.username) return;
    room.votes.set(p.username, target);
    checkVotes(room);
    emitRoom(room);
  });

  socket.on('reveal', () => {
    const c = ctx(socket);
    if (!c || c.room.phase !== 'result') return;
    c.room.revealed = true;
    emitRoom(c.room);
  });

  socket.on('leave', () => {
    const c = ctx(socket);
    if (!c) return;
    socket.data = {};
    removePlayer(c.room, c.p);
  });

  socket.on('disconnect', () => {
    const c = ctx(socket);
    if (!c) return;
    const { room, p } = c;
    p.online = false;
    p.sid = null;
    if (room.host === p.username) {
      const next = [...room.players.values()].find(x => x.online);
      if (next) room.host = next.username;
    }
    checkVotes(room);
    emitRoom(room);
  });
});

// pulizia tavoli inattivi da più di 4 ore
setInterval(() => {
  const limit = Date.now() - 4 * 3600 * 1000;
  for (const [code, r] of rooms) if (r.touched < limit) rooms.delete(code);
}, 10 * 60 * 1000);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log('The Chameleon su porta', PORT));
