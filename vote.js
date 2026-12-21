// Дауыс беру — қонақтар QR арқылы кіріп, ұнаған қатысушының атын жазады.
// Соңында экранда: «86 дауыспен Алмаз жеңді!»

const path = require('path');
const crypto = require('crypto');
const QRCode = require('qrcode');

module.exports = function setupVote(app, io, { HOST_KEY, PUBLIC_URL }) {
  const nsp = io.of('/vote');

  function baseUrl(req) {
    if (PUBLIC_URL) return PUBLIC_URL;
    const proto = (req.get('x-forwarded-proto') || req.protocol || 'http').split(',')[0];
    return `${proto}://${req.get('host')}`;
  }
  app.get('/vote', (req, res) => res.sendFile(path.join(__dirname, 'public', 'vote.html')));
  app.get('/vote-screen', (req, res) => {
    if (req.query.key !== HOST_KEY) return res.status(403).send('Қате кілт.');
    res.sendFile(path.join(__dirname, 'public', 'vote-screen.html'));
  });
  app.get('/vote-qr.svg', async (req, res) => {
    const svg = await QRCode.toString(baseUrl(req) + '/vote', { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
    res.type('image/svg+xml').set('Cache-Control', 'no-store').send(svg);
  });
  app.get('/vote-url', (req, res) => res.json({ url: baseUrl(req) + '/vote' }));

  // Атты салыстыру үшін қалыпқа келтіру: кіші әріп, бос орын, тыныс белгілері жоқ
  const norm = s => String(s || '').toLowerCase().replace(/ё/g, 'е').replace(/[^\p{L}\p{N} ]+/gu, ' ').replace(/\s+/g, ' ').trim();
  const pretty = s => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 30);

  const state = {
    phase: 'open',       // open (дауыс жиналып жатыр) | closed (нәтиже көрсетілді)
    title: 'Кім жеңді?', // сұрақ / номинация
    candidates: [],      // жүргізуші енгізген аттар (бос болса — қонақ өзі жазады)
    showLive: false,     // дауыстарды экранда тікелей көрсету
  };
  const votes = new Map();   // pid -> key
  const labels = new Map();  // key -> көрсетілетін ат (ең алғашқы жазылған түрі)

  function tally() {
    const counts = new Map();
    for (const k of votes.values()) counts.set(k, (counts.get(k) || 0) + 1);
    return [...counts.entries()]
      .map(([k, n]) => ({ name: labels.get(k) || k, votes: n }))
      .sort((a, b) => b.votes - a.votes || a.name.localeCompare(b.name));
  }
  function publicState() {
    return { phase: state.phase, title: state.title, candidates: state.candidates, showLive: state.showLive };
  }
  function screenData() {
    const list = tally();
    return { ...publicState(), total: votes.size, results: (state.phase === 'closed' || state.showLive) ? list.slice(0, 12) : [], online: nsp.sockets.size };
  }
  let pending = false;
  function pushScreens() {
    if (pending) return; pending = true;
    setTimeout(() => { pending = false; nsp.to('screens').emit('data', screenData()); }, 150);
  }
  function broadcast() { nsp.emit('phase', publicState()); pushScreens(); }

  nsp.on('connection', socket => {
    const auth = socket.handshake.auth || {};
    if (auth.role === 'screen') {
      if (auth.key !== HOST_KEY) { socket.emit('denied'); return socket.disconnect(true); }
      socket.join('screens');
      socket.emit('data', screenData());
      socket.on('host:config', ({ title, candidates, showLive } = {}) => {
        if (typeof title === 'string') state.title = pretty(title).slice(0, 60) || 'Кім жеңді?';
        if (typeof showLive === 'boolean') state.showLive = showLive;
        if (Array.isArray(candidates)) {
          state.candidates = [...new Set(candidates.map(pretty).filter(Boolean))].slice(0, 30);
          for (const c of state.candidates) labels.set(norm(c), c);
        }
        broadcast();
      });
      socket.on('host:close', () => { state.phase = 'closed'; broadcast(); });
      socket.on('host:open', () => { state.phase = 'open'; broadcast(); });
      socket.on('host:reset', () => {
        votes.clear(); labels.clear();
        for (const c of state.candidates) labels.set(norm(c), c);
        state.phase = 'open';
        nsp.emit('cleared');
        broadcast();
      });
      return;
    }

    // Қонақ
    let pid = String(auth.pid || '');
    if (!/^[a-zA-Z0-9_-]{6,40}$/.test(pid)) { pid = crypto.randomBytes(8).toString('hex'); socket.emit('pid', pid); }
    socket.emit('phase', publicState());
    const mine = votes.get(pid);
    if (mine) socket.emit('voted', { name: labels.get(mine) || mine });
    pushScreens();

    let last = 0;
    socket.on('vote', name => {
      const now = Date.now();
      if (now - last < 800) return; last = now;
      if (state.phase !== 'open') return socket.emit('err', 'Дауыс беру жабылды.');
      const shown = pretty(name);
      let key = norm(shown);
      if (!key) return socket.emit('err', 'Атын жазыңыз.');
      if (state.candidates.length) {
        const ok = state.candidates.some(c => norm(c) === key);
        if (!ok) return socket.emit('err', 'Тізімнен таңдаңыз.');
      }
      if (!labels.has(key)) {
        if (labels.size > 2000) return socket.emit('err', 'Тым көп әртүрлі ат.');
        labels.set(key, shown);
      }
      votes.set(pid, key);
      socket.emit('voted', { name: labels.get(key) });
      pushScreens();
    });
    socket.on('disconnect', pushScreens);
  });
};
