// Қыз қуу — телефонды сілкілеп ат шаптыру ойыны
// Жігіттер мен Қыздар командасы. Телефонды неғұрлым қатты сілкісе, аты соғұрлым жылдам шабады.

const path = require('path');
const crypto = require('crypto');
const QRCode = require('qrcode');

module.exports = function setupKyz(app, io, { HOST_KEY, PUBLIC_URL, MAX_PLAYERS }) {
  const nsp = io.of('/kyz');

  function baseUrl(req) {
    if (PUBLIC_URL) return PUBLIC_URL;
    const proto = (req.get('x-forwarded-proto') || req.protocol || 'http').split(',')[0];
    return `${proto}://${req.get('host')}`;
  }
  app.get('/kyz', (req, res) => res.sendFile(path.join(__dirname, 'public', 'kyz.html')));
  app.get('/kyz-screen', (req, res) => {
    if (req.query.key !== HOST_KEY) return res.status(403).send('Қате кілт.');
    res.sendFile(path.join(__dirname, 'public', 'kyz-screen.html'));
  });
  app.get('/kyz-qr.svg', async (req, res) => {
    const svg = await QRCode.toString(baseUrl(req) + '/kyz', { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
    res.type('image/svg+xml').set('Cache-Control', 'no-store').send(svg);
  });
  app.get('/kyz-url', (req, res) => res.json({ url: baseUrl(req) + '/kyz' }));

  // 0 = Жігіттер, 1 = Қыздар
  const SIDES = [
    { name: 'Жігіттер', color: '#38bdf8' },
    { name: 'Қыздар', color: '#f472b6' },
  ];
  const game = {
    phase: 'lobby', // lobby | countdown | race | finished
    mode: 'jigit', // jigit: жігіт қызды қуады; kyz: қыз жігітті қамшымен қуады
    duration: 30,
    headStart: 15,
    countdownEnd: 0,
    pos: [0, 0],
    avg: [0, 0],
    winner: null,
    reason: '',
  };
  const players = new Map();

  function state() {
    return { phase: game.phase, mode: game.mode, duration: game.duration, countdownEnd: game.countdownEnd, pos: game.pos, winner: game.winner, reason: game.reason, sides: SIDES, serverNow: Date.now() };
  }
  const broadcast = () => nsp.emit('phase', state());

  function resetPositions() {
    // Қуылатын адам алда бастайды
    if (game.mode === 'jigit') game.pos = [0, game.headStart];
    else game.pos = [game.headStart, 0];
    game.avg = [0, 0];
    game.winner = null; game.reason = '';
  }
  resetPositions();

  nsp.on('connection', socket => {
    const auth = socket.handshake.auth || {};
    if (auth.role === 'screen') {
      if (auth.key !== HOST_KEY) { socket.emit('denied'); return socket.disconnect(true); }
      socket.join('screens');
      socket.emit('phase', state());
      socket.on('host:config', ({ mode, duration } = {}) => {
        if (game.phase === 'countdown' || game.phase === 'race') return;
        if (mode === 'jigit' || mode === 'kyz') game.mode = mode;
        if (duration) game.duration = Math.max(10, Math.min(120, Number(duration) | 0));
        game.phase = 'lobby';
        resetPositions();
        broadcast();
      });
      socket.on('host:start', () => {
        if (game.phase === 'countdown' || game.phase === 'race') return;
        resetPositions();
        for (const p of players.values()) p.score = 0;
        game.phase = 'countdown';
        game.countdownEnd = Date.now() + 3500;
        broadcast();
      });
      socket.on('host:reset', () => { game.phase = 'lobby'; resetPositions(); broadcast(); });
      return;
    }

    let pid = String(auth.pid || '').slice(0, 40);
    if (!/^[a-zA-Z0-9_-]{6,40}$/.test(pid)) pid = crypto.randomBytes(8).toString('hex');
    let p = players.get(pid);
    if (!p) {
      if (players.size >= MAX_PLAYERS) { socket.emit('full'); return socket.disconnect(true); }
      p = { pid, side: -1, name: '', level: 0, lastSeen: 0, lastMsg: 0, score: 0, socketId: null };
      players.set(pid, p);
    }
    p.socketId = socket.id;
    socket.emit('pid', pid);
    socket.emit('phase', state());
    if (p.side >= 0) socket.emit('you', { side: p.side });

    socket.on('join', ({ side, name } = {}) => {
      if (side !== 0 && side !== 1) return;
      p.side = side;
      p.name = String(name || '').replace(/[<>]/g, '').trim().slice(0, 18);
      socket.emit('you', { side: p.side });
    });
    socket.on('lvl', v => {
      const now = Date.now();
      if (now - p.lastMsg < 40) return;
      p.lastMsg = now;
      const n = Number(v);
      if (!Number.isFinite(n)) return;
      p.level = Math.max(0, Math.min(100, n));
      p.lastSeen = now;
    });
    socket.on('disconnect', () => { if (p.socketId === socket.id) p.socketId = null; });
  });

  let last = Date.now(), tick = 0;
  setInterval(() => {
    const now = Date.now();
    const dt = Math.min(0.2, (now - last) / 1000);
    last = now; tick++;

    if (game.phase === 'countdown' && now >= game.countdownEnd) { game.phase = 'race'; broadcast(); }

    const sum = [0, 0], cnt = [0, 0], members = [0, 0];
    for (const p of players.values()) {
      if (p.side < 0) continue;
      if (p.socketId) members[p.side]++;
      const fresh = now - p.lastSeen < 1500;
      if (p.socketId && fresh) { sum[p.side] += p.level; cnt[p.side]++; }
      if (game.phase === 'race' && fresh) p.score += p.level * dt;
    }
    for (const s of [0, 1]) {
      const a = cnt[s] ? sum[s] / cnt[s] : 0;
      game.avg[s] = game.avg[s] * 0.7 + a * 0.3;
    }

    if (game.phase === 'race') {
      const speed = 100 / (game.duration * 0.5); // орташа сілкініс ~50 болса, game.duration секундта мәреге жетеді
      for (const s of [0, 1]) game.pos[s] = Math.min(100, game.pos[s] + (game.avg[s] / 100) * speed * dt);
      const chaser = game.mode === 'jigit' ? 0 : 1;
      const runner = 1 - chaser;
      if (game.pos[chaser] >= game.pos[runner]) {
        game.winner = chaser;
        game.reason = game.mode === 'jigit' ? 'Жігіт қызды қуып жетті! 😘' : 'Қыз жігітті қуып жетіп, қамшымен бір салды! 😄';
      } else if (game.pos[runner] >= 100) {
        game.winner = runner;
        game.reason = game.mode === 'jigit' ? 'Қыз құтылып кетті! 🏃‍♀️' : 'Жігіт қамшыдан аман қашып құтылды! 🏃';
      }
      if (game.winner !== null) { game.phase = 'finished'; broadcast(); nsp.to('screens').emit('top', top()); }
    }

    nsp.to('screens').volatile.emit('tick', { phase: game.phase, pos: game.pos, avg: game.avg, members });
    if (tick % 5 === 0) {
      for (const p of players.values()) {
        if (!p.socketId || p.side < 0) continue;
        const other = 1 - p.side;
        nsp.to(p.socketId).volatile.emit('race', { phase: game.phase, gap: Math.round(Math.abs(game.pos[p.side] - game.pos[other])), ahead: game.pos[p.side] > game.pos[other] });
      }
    }
    if (tick % 20 === 0 && game.phase === 'race') nsp.to('screens').emit('top', top());
  }, 50);

  function top() {
    return [...players.values()].filter(p => p.score > 0 && p.side >= 0).sort((a, b) => b.score - a.score).slice(0, 8)
      .map(p => ({ name: p.name, side: p.side, score: Math.round(p.score) }));
  }
};
