// Айқай жарысы — сервер
// Қонақтар QR арқылы кіреді, телефонға айқайлайды, дауыс неғұрлым қатты болса,
// олардың командасының көлігі LED экранда соғұрлым жылдам жүреді.

const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const QRCode = require('qrcode');
const { Server } = require('socket.io');

const PORT = Number(process.env.PORT) || 3000;
const HOST_KEY = process.env.HOST_KEY || crypto.randomBytes(3).toString('hex');
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/+$/, '');
const MAX_PLAYERS = Number(process.env.MAX_PLAYERS) || 800;
const MAX_TEAMS = Number(process.env.MAX_TEAMS) || MAX_PLAYERS; // іс жүзінде шектеусіз: әр қонаққа бір көлікке дейін

const TEAMS_ALL = [
  { name: 'Қызыл', color: '#ff3b3b' },
  { name: 'Көк', color: '#2f7bff' },
  { name: 'Жасыл', color: '#22c55e' },
  { name: 'Сары', color: '#facc15' },
  { name: 'Күлгін', color: '#a855f7' },
  { name: 'Қызғылт сары', color: '#fb923c' },
  { name: 'Көгілдір', color: '#22d3ee' },
  { name: 'Қызғылт', color: '#f472b6' },
];

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' },
  pingInterval: 10000,
  pingTimeout: 20000,
  perMessageDeflate: false,
});

app.set('trust proxy', true);
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'play.html')));
app.get('/screen', (req, res) => {
  if (req.query.key !== HOST_KEY) return res.status(403).send('Қате кілт. Сервер консолінде көрсетілген сілтемені ашыңыз.');
  res.sendFile(path.join(__dirname, 'public', 'screen.html'));
});
app.get('/qr.svg', async (req, res) => {
  const url = playerUrl(req);
  const svg = await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M', color: { dark: '#000000', light: '#ffffff' } });
  res.type('image/svg+xml').set('Cache-Control', 'no-store').send(svg);
});
app.get('/join-url', (req, res) => res.json({ url: playerUrl(req) }));
require('./kyz')(app, io, { HOST_KEY, PUBLIC_URL, MAX_PLAYERS }); // Қыз қуу ойыны: /kyz және /kyz-screen
require('./vote')(app, io, { HOST_KEY, PUBLIC_URL }); // Дауыс беру: /vote және /vote-screen
app.use(express.static(path.join(__dirname, 'public'), { index: false }));

function playerUrl(req) {
  if (PUBLIC_URL) return PUBLIC_URL + '/';
  const proto = (req.get('x-forwarded-proto') || req.protocol || 'http').split(',')[0];
  return `${proto}://${req.get('host')}/`;
}

// ---------------- Ойын күйі ----------------
const game = {
  phase: 'lobby', // lobby | countdown | race | finished
  teamCount: 4,
  duration: 45, // орташа айқаймен жарыс шамамен осынша секунд
  countdownEnd: 0,
  raceStart: 0,
  winner: null,
  finishOrder: [],
  teams: [],
};
const players = new Map(); // pid -> {pid, name, team, level, lastSeen, score, socketId, lastMsg}

// Алғашқы 8 көліктің аты бар, қалғандарына нөмір мен түс автоматты беріледі
function teamInfo(i) {
  if (i < TEAMS_ALL.length) return TEAMS_ALL[i];
  const hue = Math.round((i * 137.508) % 360);
  return { name: `${i + 1}-көлік`, color: `hsl(${hue}, 85%, 58%)` };
}
function resetTeams() {
  game.teams = Array.from({ length: game.teamCount }, (_, i) => ({ id: i, ...teamInfo(i), pos: 0, avg: 0, active: 0 }));
}
resetTeams();

function teamSizes() {
  const sizes = new Array(game.teamCount).fill(0);
  for (const p of players.values()) if (p.team < game.teamCount) sizes[p.team]++;
  return sizes;
}
function smallestTeam() {
  const s = teamSizes();
  let best = 0;
  for (let i = 1; i < s.length; i++) if (s[i] < s[best]) best = i;
  return best;
}
function rebalanceAll() {
  // Барлығын тең бөлеміз (кіру ретімен)
  let i = 0;
  for (const p of players.values()) { p.team = i % game.teamCount; i++; }
  for (const p of players.values()) sendYou(p);
}

function sendYou(p) {
  if (!p.socketId) return;
  const t = game.teams[p.team];
  io.to(p.socketId).emit('you', { team: p.team, teamName: t.name, color: t.color, name: p.name });
}

function publicState() {
  return {
    phase: game.phase,
    teamCount: game.teamCount,
    duration: game.duration,
    countdownEnd: game.countdownEnd,
    raceStart: game.raceStart,
    winner: game.winner,
    finishOrder: game.finishOrder,
    teams: game.teams.map(t => ({ id: t.id, name: t.name, color: t.color, pos: t.pos })),
    serverNow: Date.now(),
  };
}
function broadcastPhase() { io.emit('phase', publicState()); }

function topPlayers(n = 10) {
  return [...players.values()]
    .filter(p => p.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, n)
    .map(p => ({ name: p.name, team: p.team, score: Math.round(p.score) }));
}

// ---------------- Socket ----------------
io.on('connection', socket => {
  const auth = socket.handshake.auth || {};

  if (auth.role === 'screen') {
    if (auth.key !== HOST_KEY) { socket.emit('denied'); return socket.disconnect(true); }
    socket.join('screens');
    socket.emit('phase', publicState());

    socket.on('host:config', ({ teamCount, duration } = {}) => {
      if (game.phase !== 'lobby' && game.phase !== 'finished') return;
      if (teamCount) {
        const tc = Math.max(2, Math.min(MAX_TEAMS, Number(teamCount) | 0));
        if (tc !== game.teamCount) { game.teamCount = tc; resetTeams(); rebalanceAll(); }
      }
      if (duration) game.duration = Math.max(15, Math.min(180, Number(duration) | 0));
      broadcastPhase();
    });
    socket.on('host:start', () => {
      if (game.phase === 'countdown' || game.phase === 'race') return;
      for (const t of game.teams) { t.pos = 0; t.avg = 0; }
      for (const p of players.values()) p.score = 0;
      game.winner = null; game.finishOrder = [];
      game.phase = 'countdown';
      game.countdownEnd = Date.now() + 3500;
      broadcastPhase();
    });
    socket.on('host:reset', () => {
      game.phase = 'lobby'; game.winner = null; game.finishOrder = [];
      for (const t of game.teams) { t.pos = 0; t.avg = 0; }
      for (const p of players.values()) p.score = 0;
      broadcastPhase();
    });
    socket.on('host:rebalance', () => { if (game.phase === 'lobby') { rebalanceAll(); } });
    return;
  }

  // ---- Ойыншы ----
  let pid = String(auth.pid || '').slice(0, 40);
  if (!/^[a-zA-Z0-9_-]{6,40}$/.test(pid)) pid = crypto.randomBytes(8).toString('hex');
  let p = players.get(pid);
  if (!p) {
    if (players.size >= MAX_PLAYERS) { socket.emit('full'); return socket.disconnect(true); }
    p = { pid, joined: false, name: '', team: smallestTeam(), level: 0, lastSeen: 0, score: 0, socketId: null, lastMsg: 0 };
    players.set(pid, p);
  }
  if (p.team >= game.teamCount) p.team = smallestTeam();
  p.socketId = socket.id;
  socket.join('players');
  socket.emit('pid', pid);
  sendYou(p);
  socket.emit('phase', publicState());

  socket.on('name', name => {
    p.joined = true;
    p.name = String(name || '').replace(/[<>]/g, '').trim().slice(0, 18);
    sendYou(p);
  });
  socket.on('lvl', v => {
    const now = Date.now();
    if (now - p.lastMsg < 40) return; // жиілікті шектеу
    p.lastMsg = now;
    let n = Number(v);
    if (!Number.isFinite(n)) return;
    p.level = Math.max(0, Math.min(100, n));
    p.lastSeen = now;
  });
  socket.on('disconnect', () => {
    if (p.socketId === socket.id) p.socketId = null;
  });
});

// Ұзақ уақыт байланыссыз ойыншыларды тазалау (лоббиде ғана)
setInterval(() => {
  if (game.phase !== 'lobby') return;
  const now = Date.now();
  for (const [id, p] of players) if (!p.socketId && now - p.lastSeen > 10 * 60 * 1000) players.delete(id);
}, 60000);

// ---------------- Ойын циклі ----------------
const TICK = 50;
let lastTick = Date.now();
let tickN = 0;
setInterval(() => {
  const now = Date.now();
  const dt = Math.min(0.2, (now - lastTick) / 1000);
  lastTick = now;
  tickN++;

  if (game.phase === 'countdown' && now >= game.countdownEnd) {
    game.phase = 'race';
    game.raceStart = now;
    broadcastPhase();
  }

  // Команда бойынша орташа дауыс
  const sum = new Array(game.teamCount).fill(0);
  const cnt = new Array(game.teamCount).fill(0);
  const members = new Array(game.teamCount).fill(0);
  for (const p of players.values()) {
    if (p.team >= game.teamCount) continue;
    if (p.socketId && p.joined) members[p.team]++;
    const fresh = now - p.lastSeen < 1500;
    if (!fresh) p.level *= 0.8;
    if (p.socketId && fresh) { sum[p.team] += p.level; cnt[p.team]++; }
    if (game.phase === 'race' && fresh) p.score += p.level * dt;
  }

  // Орташа айқай ~40 болса, жарыс game.duration секундқа созылады
  const speed = 100 / (game.duration * 0.4);
  for (const t of game.teams) {
    const avg = cnt[t.id] ? sum[t.id] / cnt[t.id] : 0;
    t.avg = t.avg * 0.7 + avg * 0.3;
    t.active = cnt[t.id];
    t.members = members[t.id];
    if (game.phase === 'race' && t.pos < 100) {
      t.pos = Math.min(100, t.pos + (t.avg / 100) * speed * dt);
      if (t.pos >= 100 && !game.finishOrder.includes(t.id)) {
        game.finishOrder.push(t.id);
        if (game.winner === null) game.winner = t.id;
      }
    }
  }
  if (game.phase === 'race' && game.winner !== null) {
    // Жеңімпаз келгеннен кейін, қалғандарының ретін позиция бойынша аяқтаймыз
    const rest = game.teams.filter(t => !game.finishOrder.includes(t.id)).sort((a, b) => b.pos - a.pos);
    for (const t of rest) game.finishOrder.push(t.id);
    game.phase = 'finished';
    broadcastPhase();
    io.to('screens').emit('top', topPlayers(10));
  }

  // Экранға 20 Гц
  io.to('screens').volatile.emit('tick', {
    phase: game.phase,
    players: players.size,
    online: [...players.values()].reduce((a, p) => a + (p.socketId && p.joined ? 1 : 0), 0),
    teams: game.teams.map(t => ({ pos: t.pos, avg: t.avg, active: t.active, members: t.members })),
  });
  // Ойыншыларға 4 Гц
  if (tickN % 5 === 0) {
    // Әр ойыншыға тек өз командасының орны мен позициясы (көлік көп болса да трафик аз)
    const rankOf = new Array(game.teamCount);
    [...game.teams].sort((a, b) => b.pos - a.pos).forEach((t, i) => { rankOf[t.id] = i + 1; });
    for (const p of players.values()) {
      if (!p.socketId || !p.joined) continue;
      const t = game.teams[p.team];
      if (!t) continue;
      io.to(p.socketId).volatile.emit('race', { phase: game.phase, pos: Math.round(t.pos * 10) / 10, rank: rankOf[p.team], total: game.teamCount });
    }
  }
  if (tickN % 20 === 0 && (game.phase === 'race')) io.to('screens').emit('top', topPlayers(10));
}, TICK);

server.listen(PORT, () => {
  const ips = Object.values(os.networkInterfaces()).flat().filter(i => i && i.family === 'IPv4' && !i.internal).map(i => i.address);
  const base = PUBLIC_URL || `http://localhost:${PORT}`;
  console.log('\n==============================================');
  console.log('  АЙҚАЙ ЖАРЫСЫ іске қосылды');
  console.log('==============================================');
  console.log(`  LED экран (жүргізуші):  ${base}/screen?key=${HOST_KEY}`);
  console.log(`  Қонақтар сілтемесі:     ${base}/`);
  if (!PUBLIC_URL && ips.length) console.log(`  Жергілікті желі:        http://${ips[0]}:${PORT}/  (микрофон үшін HTTPS керек!)`);
  console.log('----------------------------------------------');
  console.log('  Ескерту: телефон микрофоны тек HTTPS арқылы жұмыс істейді.');
  console.log('  README.md файлындағы нұсқаулықты қараңыз.\n');
});
