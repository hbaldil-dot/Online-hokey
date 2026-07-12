const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);
app.use(express.static(path.join(__dirname, 'public')));

const W = 400, H = 650;
const PUCK_R = 11, PADDLE_R = 26;
const GOAL_W = 130;
const FRICTION = 0.994;
const MAX_SPEED = 16;
const CHAMFER = 46;

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

let lobby = {};      // socketId -> name  (sadece odada olmayanlar)
let socketRoom = {}; // socketId -> roomId
let rooms = {};      // roomId -> oda durumu

function broadcastLobby() {
  const list = Object.entries(lobby).map(([id, name]) => ({ id, name }));
  for (const id of Object.keys(lobby)) {
    io.to(id).emit('lobbyList', list.filter(u => u.id !== id));
  }
}

function resetPuck(room, dir) {
  room.puck.x = W / 2; room.puck.y = H / 2;
  const angle = (Math.random() - 0.5) * 0.7;
  const speed = 5;
  const d = dir || (Math.random() < 0.5 ? 1 : -1);
  room.puck.vx = Math.sin(angle) * speed;
  room.puck.vy = Math.cos(angle) * speed * d;
}

function createRoom(hostId, guestId, hostName, guestName) {
  const id = 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  const room = {
    id, hostId, guestId, hostName, guestName,
    paddles: { p1: { x: W/2, y: H-90 }, p2: { x: W/2, y: 90 } },
    prevPaddles: { p1: { x: W/2, y: H-90 }, p2: { x: W/2, y: 90 } },
    puck: { x: W/2, y: H/2, vx: 0, vy: 0 },
    score: { p1: 0, p2: 0 },
    phase: 'room', // 'room' | 'playing' | 'result'
    duration: 0,
    timeLeft: 0,
    timer: null,
  };
  return room;
}

function cleanupRoom(roomId, leavingId) {
  const room = rooms[roomId];
  if (!room) return;
  const otherId = room.hostId === leavingId ? room.guestId : room.hostId;
  if (room.timer) clearInterval(room.timer);
  delete socketRoom[room.hostId];
  delete socketRoom[room.guestId];
  delete rooms[roomId];
  if (otherId) io.to(otherId).emit('opponentLeft');
}

function endGame(room) {
  room.phase = 'result';
  if (room.timer) clearInterval(room.timer);
  room.timer = null;
  io.to(room.id).emit('gameOver', { score: room.score });
}

const CORNERS = [{ sx: -1, sy: -1 }, { sx: 1, sy: -1 }, { sx: -1, sy: 1 }, { sx: 1, sy: 1 }];
function applyChamfer(room, obj, r, bounce) {
  for (const { sx, sy } of CORNERS) {
    const ax = sx === 1 ? (W - obj.x) : obj.x;
    const ay = sy === 1 ? (H - obj.y) : obj.y;
    const f = ax + ay;
    const perp = (f - CHAMFER) / Math.SQRT2;
    if (perp < r) {
      const overlap = r - perp;
      const nx = -sx / Math.SQRT2, ny = -sy / Math.SQRT2;
      obj.x += nx * overlap; obj.y += ny * overlap;
      if (bounce) {
        const dot = obj.vx * nx + obj.vy * ny;
        if (dot < 0) {
          obj.vx -= 2 * dot * nx; obj.vy -= 2 * dot * ny;
          io.to(room.id).volatile.emit('sfx', { type: 'wall' });
        }
      }
    }
  }
}

function collide(room, px, py, pr, pvx, pvy) {
  const puck = room.puck;
  const dx = puck.x - px, dy = puck.y - py;
  const dist = Math.sqrt(dx*dx + dy*dy);
  const minDist = PUCK_R + pr;
  if (dist < minDist) {
    const nx = dist > 0 ? dx/dist : 1, ny = dist > 0 ? dy/dist : 0;
    const overlap = (minDist - dist) + 2;
    puck.x += nx * overlap; puck.y += ny * overlap;
    const rvx = puck.vx - pvx, rvy = puck.vy - pvy;
    const velAlongNormal = rvx*nx + rvy*ny;
    let impulse = -velAlongNormal * 1.6;
    if (impulse < 7) impulse = 7;
    puck.vx += impulse * nx + pvx * 0.5;
    puck.vy += impulse * ny + pvy * 0.5;
    const sp = Math.sqrt(puck.vx**2 + puck.vy**2);
    if (sp > MAX_SPEED) { puck.vx = puck.vx/sp*MAX_SPEED; puck.vy = puck.vy/sp*MAX_SPEED; }
    io.to(room.id).volatile.emit('sfx', { type: 'paddle', speed: sp });
  }
}

function stepPhysics(room) {
  const p1vx = room.paddles.p1.x - room.prevPaddles.p1.x, p1vy = room.paddles.p1.y - room.prevPaddles.p1.y;
  const p2vx = room.paddles.p2.x - room.prevPaddles.p2.x, p2vy = room.paddles.p2.y - room.prevPaddles.p2.y;

  const puck = room.puck;
  puck.x += puck.vx; puck.y += puck.vy;
  puck.vx *= FRICTION; puck.vy *= FRICTION;

  applyChamfer(room, puck, PUCK_R, true);

  if (puck.x - PUCK_R < 0) { puck.x = PUCK_R; puck.vx *= -1; io.to(room.id).volatile.emit('sfx', { type: 'wall' }); }
  if (puck.x + PUCK_R > W) { puck.x = W - PUCK_R; puck.vx *= -1; io.to(room.id).volatile.emit('sfx', { type: 'wall' }); }

  const goalL = W/2 - GOAL_W/2, goalR = W/2 + GOAL_W/2;

  if (puck.y - PUCK_R < 0) {
    if (puck.x > goalL && puck.x < goalR) {
      room.score.p1++;
      io.to(room.id).emit('goal', { who: 'p1' });
      resetPuck(room, 1);
    } else { puck.y = PUCK_R; puck.vy *= -1; io.to(room.id).volatile.emit('sfx', { type: 'wall' }); }
  }
  if (puck.y + PUCK_R > H) {
    if (puck.x > goalL && puck.x < goalR) {
      room.score.p2++;
      io.to(room.id).emit('goal', { who: 'p2' });
      resetPuck(room, -1);
    } else { puck.y = H - PUCK_R; puck.vy *= -1; io.to(room.id).volatile.emit('sfx', { type: 'wall' }); }
  }

  collide(room, room.paddles.p1.x, room.paddles.p1.y, PADDLE_R, p1vx, p1vy);
  collide(room, room.paddles.p2.x, room.paddles.p2.y, PADDLE_R, p2vx, p2vy);

  room.prevPaddles.p1 = { ...room.paddles.p1 };
  room.prevPaddles.p2 = { ...room.paddles.p2 };
}

io.on('connection', (socket) => {
  socket.on('joinLobby', (name) => {
    const clean = (name && String(name).trim()) ? String(name).trim().slice(0, 16) : ('Oyuncu' + Math.floor(100 + Math.random()*900));
    lobby[socket.id] = clean;
    broadcastLobby();
  });

  socket.on('invite', (targetId) => {
    if (!lobby[socket.id] || !lobby[targetId]) return;
    io.to(targetId).emit('inviteReceived', { fromId: socket.id, fromName: lobby[socket.id] });
  });

  socket.on('respondInvite', ({ fromId, accept }) => {
    if (!accept) {
      io.to(fromId).emit('inviteDeclined', { byName: lobby[socket.id] || 'Oyuncu' });
      return;
    }
    if (!lobby[fromId] || !lobby[socket.id]) return;
    const hostName = lobby[fromId], guestName = lobby[socket.id];
    const room = createRoom(fromId, socket.id, hostName, guestName);
    rooms[room.id] = room;
    delete lobby[fromId]; delete lobby[socket.id];
    socketRoom[fromId] = room.id; socketRoom[socket.id] = room.id;
    io.sockets.sockets.get(fromId)?.join(room.id);
    socket.join(room.id);
    io.to(fromId).emit('roomJoined', { role: 'p1', hostName, guestName });
    socket.emit('roomJoined', { role: 'p2', hostName, guestName });
    broadcastLobby();
  });

  socket.on('cancelInvite', (targetId) => {
    io.to(targetId).emit('inviteCancelled');
  });

  socket.on('paddleMove', (pos) => {
    const room = rooms[socketRoom[socket.id]];
    if (!room) return;
    if (room.hostId === socket.id) {
      room.paddles.p1.x = clamp(pos.x, PADDLE_R, W - PADDLE_R);
      room.paddles.p1.y = clamp(pos.y, H/2 + PADDLE_R, H - PADDLE_R);
      applyChamfer(room, room.paddles.p1, PADDLE_R, false);
    } else if (room.guestId === socket.id) {
      room.paddles.p2.x = clamp(pos.x, PADDLE_R, W - PADDLE_R);
      room.paddles.p2.y = clamp(pos.y, PADDLE_R, H/2 - PADDLE_R);
      applyChamfer(room, room.paddles.p2, PADDLE_R, false);
    }
  });

  socket.on('startGame', (opts) => {
    const room = rooms[socketRoom[socket.id]];
    if (!room || room.hostId !== socket.id) return;
    room.duration = (opts && opts.duration) || 0;
    room.score = { p1: 0, p2: 0 };
    room.paddles = { p1: { x: W/2, y: H-90 }, p2: { x: W/2, y: 90 } };
    resetPuck(room);
    room.phase = 'playing';
    if (room.timer) clearInterval(room.timer);
    if (room.duration > 0) {
      room.timeLeft = room.duration;
      room.timer = setInterval(() => {
        room.timeLeft--;
        io.to(room.id).emit('timer', room.timeLeft);
        if (room.timeLeft <= 0) endGame(room);
      }, 1000);
    } else {
      room.timeLeft = 0;
    }
    io.to(room.id).emit('gameStarted', { duration: room.duration });
  });

  socket.on('leaveRoom', () => {
    const roomId = socketRoom[socket.id];
    if (roomId) cleanupRoom(roomId, socket.id);
  });

  socket.on('disconnect', () => {
    delete lobby[socket.id];
    const roomId = socketRoom[socket.id];
    if (roomId) cleanupRoom(roomId, socket.id);
    broadcastLobby();
  });
});

setInterval(() => {
  for (const room of Object.values(rooms)) {
    if (room.phase !== 'playing') continue;
    stepPhysics(room);
    io.to(room.id).emit('state', { puck: room.puck, paddles: room.paddles, score: room.score, timeLeft: room.timeLeft });
  }
}, 1000 / 60);

const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => console.log('Sunucu çalışıyor, port:', PORT));
