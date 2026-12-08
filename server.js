const http = require("http");
const fs = require("fs");
const path = require("path");
const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 3000;
const page = path.join(__dirname, "index.html");

const server = http.createServer((req, res) => {
  const url = req.url.split("?")[0];
  if (url === "/" || url === "/index.html") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return fs.createReadStream(page).pipe(res);
  }
  res.writeHead(404);
  res.end("Topilmadi");
});

// Savollar: [so'z, yo'nalish, to'g'ri javob, variantlar]
const WORDS = [
  ["Apple", "English → Uzbek", "Olma", ["Olma", "Kitob", "Suv", "Uy"]],
  ["Книга", "Russian → Uzbek", "Kitob", ["Do‘st", "Kitob", "Quyosh", "Shahar"]],
  ["Maktab", "Uzbek → English", "School", ["Water", "School", "Moon", "Tree"]],
  ["Вода", "Russian → Uzbek", "Suv", ["Olov", "Havo", "Suv", "Yer"]],
  ["Sun", "English → Uzbek", "Quyosh", ["Yulduz", "Oy", "Quyosh", "Bulut"]],
  ["Друг", "Russian → Uzbek", "Do‘st", ["Do‘st", "Dushman", "Ustoz", "Qo‘shni"]],
  ["Kitob", "Uzbek → English", "Book", ["Pen", "Book", "Desk", "Bag"]],
  ["Город", "Russian → Uzbek", "Shahar", ["Qishloq", "Shahar", "Daryo", "Tog‘"]],
  ["Friend", "English → Uzbek", "Do‘st", ["Oila", "Do‘st", "Sinf", "Bog‘"]],
  ["Время", "Russian → Uzbek", "Vaqt", ["Vaqt", "Kun", "Yil", "Soat"]]
];

const MAX = 4;
const rooms = new Map(); // xona kodi -> hali boshlanmagan xona

function send(p, data) {
  if (p.ws.readyState === 1) p.ws.send(JSON.stringify(data));
}

function sendLobby(room) {
  room.players.forEach((p, i) => send(p, {
    type: "waiting",
    players: room.players.map(x => x.name),
    host: i === 0
  }));
}

function sendState(room) {
  for (const p of room.players) {
    const w = room.words[p.step];
    send(p, {
      type: "state",
      players: room.players.map(x => ({ name: x.name, hp: x.hp, you: x === p, left: !!x.left })),
      step: p.step, total: room.words.length,
      locked: p.locked, out: p.hp === 0,
      question: p.hp > 0 && w ? { q: w[0], sub: w[1], opts: w[3] } : null
    });
  }
}

const alive = room => room.players.filter(p => p.hp > 0);

// O'yin tugaganini tekshiradi, aks holda hammaga yangi holatni yuboradi
function update(room) {
  if (room.over) return;
  const live = alive(room);
  if (live.length > 1 && live.some(p => p.step < room.words.length)) return sendState(room);

  room.over = true;
  const best = Math.max(...live.map(p => p.hp));
  const winners = live.filter(p => p.hp === best);
  const ranking = [...room.players].sort((a, b) => b.hp - a.hp).map(p => ({ name: p.name, hp: p.hp }));
  for (const p of room.players) {
    clearTimeout(p.timer);
    const result = !winners.includes(p) ? "lose" : winners.length > 1 ? "draw" : "win";
    let reward = 10 + p.correct * 5;
    reward = result === "lose" ? Math.floor(reward / 2) : reward + 15;
    if (p.buffs.tok2x) reward *= 2;
    send(p, { type: "end", result, reward, ranking });
    p.room = null;
  }
}

function startGame(room) {
  rooms.delete(room.code);
  room.started = true;
  room.words = [...WORDS].sort(() => Math.random() - 0.5);
  for (const p of room.players) {
    Object.assign(p, { hp: 100, step: 0, correct: 0, locked: false });
    send(p, { type: "start", buffs: p.buffs });
  }
  sendState(room);
}

function damage(p, amount) {
  p.hp = Math.max(0, p.hp - amount);
  if (p.hp === 0 && p.totem) {
    p.totem = false;
    p.hp = 50;
    send(p, { type: "totem" });
  }
  if (p.hp === 0) clearTimeout(p.timer);
}

function next(p) {
  p.step += 1;
  p.locked = false;
  update(p.room);
}

function answer(p, msg) {
  const room = p.room;
  if (!room || !room.started || p.hp === 0 || p.locked || msg.step !== p.step) return;
  const w = room.words[p.step];
  if (!w) return;

  if (msg.choice === w[2]) {
    p.correct += 1;
    // Zarba eng ko'p HP'si qolgan raqibga tegadi
    const target = alive(room).filter(x => x !== p).sort((a, b) => b.hp - a.hp)[0];
    const dmg = p.buffs.sila ? 20 : 10;
    damage(target, dmg);
    send(p, { type: "info", ok: true, text: `To‘g‘ri! ${target.name}: -${dmg} HP` });
    return next(p);
  }

  damage(p, 15);
  if (p.hp === 0) return update(room);
  if (p.koz) {
    p.koz = false;
    send(p, { type: "info", ok: true, text: "Xato (-15 HP), Ko‘z pauzani o‘tkazdi!" });
    return next(p);
  }
  p.locked = true;
  send(p, { type: "info", ok: false, text: "Xato (-15 HP)! 3 soniya kutish..." });
  update(room);
  p.timer = setTimeout(() => {
    if (!room.over) next(p);
  }, 3000);
}

function join(p, msg) {
  const b = msg.buffs || {};
  p.name = String(msg.name || "O‘yinchi").slice(0, 30);
  p.buffs = { sila: !!b.sila, tok2x: !!b.tok2x, koz: !!b.koz && !(b.sila && b.tok2x) };
  p.koz = p.buffs.koz;
  p.totem = !!msg.totem;

  const code = String(msg.room || "").trim().toLowerCase().slice(0, 20);
  let room = rooms.get(code);
  if (!room) rooms.set(code, (room = { code, players: [] }));
  room.players.push(p);
  p.room = room;
  if (room.players.length === MAX) startGame(room);
  else sendLobby(room);
}

function leave(p) {
  const room = p.room;
  if (!room) return;
  p.room = null;
  clearTimeout(p.timer);
  if (!room.started) {
    room.players = room.players.filter(x => x !== p);
    if (room.players.length) sendLobby(room);
    else rooms.delete(room.code);
    return;
  }
  p.hp = 0;
  p.left = true;
  update(room);
}

const wss = new WebSocketServer({ server, maxPayload: 2048 });

wss.on("connection", ws => {
  const p = { ws, buffs: {} };
  ws.isAlive = true;
  ws.on("pong", () => (ws.isAlive = true));
  ws.on("error", () => {});

  ws.on("message", raw => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (!msg) return;

    if (msg.type === "answer") return answer(p, msg);
    if (msg.type === "start") {
      const room = p.room;
      if (room && !room.started && room.players[0] === p && room.players.length >= 2) startGame(room);
      return;
    }
    if (msg.type === "join" && !p.room) join(p, msg);
  });

  ws.on("close", () => leave(p));
});

// Uzilib qolgan ulanishlarni tozalash
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);

server.listen(PORT, () => console.log("Server ishga tushdi, port " + PORT));
