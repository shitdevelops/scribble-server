const http = require("http");
const crypto = require("crypto");
const { WebSocketServer, WebSocket } = require("ws");

const server = http.createServer((req, res) => res.end("Server is running"));
const wss = new WebSocketServer({ server });

// ---------- Settings ----------
const TURN_TIME = 10000; // drawing time (use 60000 in the real game)
const CHOOSE_TIME = 5000; // choosing time (use 15000 in the real game)
const ROUNDS = 2; // use 3 in the real game
const RESTART_DELAY = 8000; // pause before a new game starts
const HEARTBEAT_INTERVAL = 30000; // ping check (use 3000 to test)
const GRACE_TIME = 10000; // how long a dropped player can come back (use 30000 for real)
const MAX_PLAYERS = 8;

const WORDS = ["cat", "house", "pizza", "guitar", "rocket", "banana", "bridge", "robot"];

// ---------- Rooms ----------
const rooms = new Map(); // roomId -> room

function generateRoomId() {
  const letters = "ABCDEFGHJKLMNPQRSTUVWXYZ"; // no I or O, they look like 1 and 0
  let id;
  do {
    id = "";
    for (let i = 0; i < 5; i++) id += letters[crypto.randomInt(letters.length)];
  } while (rooms.has(id));
  return id;
}

function createRoom() {
  const room = {
    id: generateRoomId(),
    players: new Map(), // playerId -> { id, token, name, points, connected, disconnectTimer }
    sockets: new Map(), // playerId -> socket (only players who are connected)
    gameRunning: false,
    drawIndex: 0,
    round: 1,
    turnTimer: null,
    restartTimer: null,
    currentWord: null,
    currentChoices: [],
    strokes: [],
    guessed: new Set(),
    turnEndsAt: 0,
  };
  rooms.set(room.id, room);
  return room;
}

// ---------- Sending helpers ----------
function send(socket, message) {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(message));
  }
}

function broadcast(room, message, except) {
  for (const socket of room.sockets.values()) {
    if (socket !== except) send(socket, message);
  }
}

// What other players are allowed to see. The secret token is NEVER included.
function publicPlayer(p) {
  return { id: p.id, name: p.name, points: p.points, connected: p.connected };
}

function sendPlayerList(room) {
  broadcast(room, {
    type: "players",
    players: [...room.players.values()].map(publicPlayer),
  });
}

// ---------- Lookup helpers ----------
function getDrawer(room) {
  return [...room.players.values()][room.drawIndex];
}

function connectedCount(room) {
  return [...room.players.values()].filter((p) => p.connected).length;
}

// Have all CONNECTED guessers (everyone except the drawer) guessed?
function allGuessed(room) {
  const drawer = getDrawer(room);
  const guessers = [...room.players.values()].filter(
    (p) => p.connected && p.id !== drawer.id
  );
  return guessers.length > 0 && guessers.every((p) => room.guessed.has(p.id));
}

function pickWords(count) {
  return [...WORDS].sort(() => Math.random() - 0.5).slice(0, count);
}

function cleanName(value) {
  return String(value || "").trim().slice(0, 20);
}

// ---------- Game flow (every function works on ONE room) ----------
function startGame(room) {
  clearTimeout(room.restartTimer);
  for (const p of room.players.values()) p.points = 0;
  room.gameRunning = true;
  room.drawIndex = 0;
  room.round = 1;
  sendPlayerList(room);
  broadcast(room, { type: "game-start", rounds: ROUNDS });
  startTurn(room);
}

function stopGame(room) {
  clearTimeout(room.turnTimer);
  clearTimeout(room.restartTimer);
  room.gameRunning = false;
  room.drawIndex = 0;
  room.round = 1;
  room.currentWord = null;
  room.strokes = [];
  broadcast(room, { type: "game-stop" });
}

function startTurn(room) {
  const drawer = getDrawer(room);
  room.currentWord = null;
  room.currentChoices = pickWords(3);
  room.strokes = [];
  room.guessed = new Set();
  broadcast(room, { type: "clear" });
  broadcast(room, {
    type: "turn",
    drawerId: drawer.id,
    drawerName: drawer.name,
    round: room.round,
  });

  const drawerSocket = room.sockets.get(drawer.id);
  if (drawerSocket) {
    send(drawerSocket, { type: "word-choices", words: room.currentChoices });
  }

  room.turnTimer = setTimeout(() => autoPick(room), CHOOSE_TIME); // choosing phase
}

function beginDrawing(room, word) {
  clearTimeout(room.turnTimer); // cancel the choose timer
  room.currentWord = word;
  broadcast(room, { type: "word-length", length: word.length });

  const drawerSocket = room.sockets.get(getDrawer(room).id);
  if (drawerSocket) send(drawerSocket, { type: "your-word", word });

  room.turnEndsAt = Date.now() + TURN_TIME;
  room.turnTimer = setTimeout(() => endTurn(room), TURN_TIME); // drawing phase
}

function autoPick(room) {
  beginDrawing(room, room.currentChoices[0]);
}

function endTurn(room) {
  clearTimeout(room.turnTimer);
  broadcast(room, { type: "turn-end", word: room.currentWord });
  room.drawIndex++;
  advance(room);
}

// Decide what comes after a turn: next player, next round, or game over
function advance(room) {
  if (room.drawIndex >= room.players.size) {
    room.drawIndex = 0;
    room.round++;
  }
  if (room.round > ROUNDS) endGame(room);
  else startTurn(room);
}

function endGame(room) {
  room.gameRunning = false;
  room.currentWord = null;
  room.strokes = [];
  const scores = [...room.players.values()]
    .map(publicPlayer)
    .sort((a, b) => b.points - a.points);
  broadcast(room, { type: "game-end", scores });

  room.restartTimer = setTimeout(() => {
    if (connectedCount(room) >= 2) startGame(room);
  }, RESTART_DELAY);
}

// ---------- Joining, leaving, coming back ----------

// Bring a (new or returning) player up to date with the game in progress
function sendCatchUp(socket, room, player) {
  if (!room.gameRunning) return;
  const drawer = getDrawer(room);
  send(socket, {
    type: "turn",
    drawerId: drawer.id,
    drawerName: drawer.name,
    round: room.round,
  });
  if (room.currentWord) {
    send(socket, { type: "word-length", length: room.currentWord.length });
    if (drawer.id === player.id) {
      send(socket, { type: "your-word", word: room.currentWord });
    }
  } else if (drawer.id === player.id) {
    send(socket, { type: "word-choices", words: room.currentChoices });
  }
  send(socket, { type: "canvas", strokes: room.strokes });
}

function joinRoom(socket, room, name) {
  const player = {
    id: socket.id, // this ID now stays with the player for good
    token: crypto.randomUUID(), // secret, only this player ever sees it
    name,
    points: 0,
    connected: true,
    disconnectTimer: null,
  };
  socket.roomId = room.id;
  socket.playerId = player.id;
  room.players.set(player.id, player);
  room.sockets.set(player.id, socket);

  send(socket, {
    type: "room-joined",
    roomId: room.id,
    playerId: player.id,
    token: player.token,
  });
  sendPlayerList(room);

  if (room.gameRunning) sendCatchUp(socket, room, player);
  else if (connectedCount(room) >= 2) startGame(room);
}

// A player is really gone: remove them and repair the game around them
function removePlayer(room, playerId) {
  const leavingIndex = [...room.players.keys()].indexOf(playerId);
  if (leavingIndex === -1) return;

  const player = room.players.get(playerId);
  clearTimeout(player.disconnectTimer);
  room.players.delete(playerId);
  room.sockets.delete(playerId);
  room.guessed.delete(playerId);

  if (room.players.size === 0) {
    // empty room: stop its timers and delete it
    clearTimeout(room.turnTimer);
    clearTimeout(room.restartTimer);
    rooms.delete(room.id);
    return;
  }

  sendPlayerList(room);

  if (!room.gameRunning) return;

  if (room.players.size < 2) {
    stopGame(room);
  } else if (leavingIndex === room.drawIndex) {
    clearTimeout(room.turnTimer); // the drawer was removed
    broadcast(room, { type: "turn-end", word: room.currentWord });
    advance(room); // next player slid into this position, so no +1
  } else {
    if (leavingIndex < room.drawIndex) room.drawIndex--; // list shifted
    if (room.currentWord && allGuessed(room)) endTurn(room);
  }
}

// ---------- One player connects ----------
wss.on("connection", (socket) => {
  socket.id = crypto.randomUUID();
  socket.roomId = null;
  socket.playerId = null;
  socket.isAlive = true;
  socket.on("pong", () => {
    socket.isAlive = true;
  });

  send(socket, { type: "welcome", id: socket.id });
  console.log("connected: ", socket.id);

  socket.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      console.log("bad message from", socket.id);
      return;
    }
    if (!msg || typeof msg !== "object") return;

    const room = rooms.get(socket.roomId); // undefined if not in a room yet

    switch (msg.type) {
      case "create-room": {
        if (room) return;
        const name = cleanName(msg.name);
        if (!name) {
          send(socket, { type: "error", text: "Name is required" });
          return;
        }
        joinRoom(socket, createRoom(), name);
        break;
      }

      case "join-room": {
        if (room) return;
        const name = cleanName(msg.name);
        if (!name) {
          send(socket, { type: "error", text: "Name is required" });
          return;
        }
        const target = rooms.get(String(msg.roomId || "").trim().toUpperCase());
        if (!target) {
          send(socket, { type: "error", text: "Room not found" });
          return;
        }
        if (target.players.size >= MAX_PLAYERS) {
          send(socket, { type: "error", text: "Room is full" });
          return;
        }
        joinRoom(socket, target, name);
        break;
      }

      case "rejoin": {
        if (room) return;
        const target = rooms.get(String(msg.roomId || "").trim().toUpperCase());
        const token = String(msg.token || "");
        const player = target && [...target.players.values()].find((p) => p.token === token);
        if (!player) {
          send(socket, { type: "rejoin-failed" });
          return;
        }

        // if the old connection is still around, this new one takes over
        const old = target.sockets.get(player.id);
        if (old && old !== socket) {
          old.roomId = null; // so its late "close" does nothing
          old.terminate();
        }

        clearTimeout(player.disconnectTimer);
        player.connected = true;
        socket.roomId = target.id;
        socket.playerId = player.id;
        target.sockets.set(player.id, socket);

        send(socket, {
          type: "room-joined",
          roomId: target.id,
          playerId: player.id,
          token: player.token,
        });
        sendPlayerList(target);
        sendCatchUp(socket, target, player);
        break;
      }

      case "chat": {
        if (!room) return;
        const player = room.players.get(socket.playerId);
        if (!player) return;
        const text = String(msg.text || "").trim().slice(0, 200);
        if (!text) return;

        if (room.gameRunning && room.currentWord) {
          const isDrawer = getDrawer(room).id === player.id;
          const word = room.currentWord.toLowerCase();
          const lower = text.toLowerCase();

          if (isDrawer && lower.includes(word)) return; // drawer can't leak it
          if (!isDrawer && room.guessed.has(player.id)) return; // already guessed

          if (!isDrawer && lower === word) {
            // correct guess
            room.guessed.add(player.id);

            const timeLeft = Math.max(0, room.turnEndsAt - Date.now());
            const points = 50 + Math.round((150 * timeLeft) / TURN_TIME); // 50 to 200
            player.points += points;
            getDrawer(room).points += 25; // bonus for the drawer

            broadcast(room, { type: "correct-guess", name: player.name, points });
            sendPlayerList(room);

            if (allGuessed(room)) endTurn(room);
            return;
          }
        }

        broadcast(room, { type: "chat", from: player.name, text });
        break;
      }

      case "word-select": {
        if (!room || !room.gameRunning || room.currentWord) return;
        const drawer = getDrawer(room);
        if (!drawer || drawer.id !== socket.playerId) return;

        const word = String(msg.word || "");
        if (!room.currentChoices.includes(word)) return;

        beginDrawing(room, word);
        break;
      }

      case "draw": {
        if (!room || !room.gameRunning || !room.currentWord) return;
        const drawer = getDrawer(room);
        if (!drawer || drawer.id !== socket.playerId) return;

        const line = msg.line;
        if (!Array.isArray(line) || line.length !== 4 || !line.every(Number.isFinite)) return;

        if (room.strokes.length < 20000) room.strokes.push(line);
        broadcast(room, { type: "draw", line }, socket);
        break;
      }

      case "clear": {
        if (!room || !room.gameRunning || !room.currentWord) return;
        const drawer = getDrawer(room);
        if (!drawer || drawer.id !== socket.playerId) return;

        room.strokes = [];
        broadcast(room, { type: "clear" });
        break;
      }
    }
  });

  socket.on("close", () => {
    console.log("disconnected", socket.id);

    const room = rooms.get(socket.roomId);
    if (!room) return; // never joined a room

    const player = room.players.get(socket.playerId);
    // ignore if this player already came back on a newer connection
    if (!player || room.sockets.get(player.id) !== socket) return;

    // don't remove them yet: give them a chance to come back
    room.sockets.delete(player.id);
    player.connected = false;
    sendPlayerList(room);
    player.disconnectTimer = setTimeout(
      () => removePlayer(room, player.id),
      GRACE_TIME
    );

    // everyone still connected may already have guessed
    if (room.gameRunning && room.currentWord && allGuessed(room)) endTurn(room);
  });
});

// ---------- Heartbeat: remove players whose connection went silent ----------
const heartbeat = setInterval(() => {
  for (const client of wss.clients) {
    if (!client.isAlive) {
      console.log("terminating ghost:", client.id);
      client.terminate();
      continue;
    }
    client.isAlive = false;
    client.ping();
  }
}, HEARTBEAT_INTERVAL);

wss.on("close", () => clearInterval(heartbeat));

server.listen(3000, () => {
  console.log("The server is running on PORT 3000 at http://localhost:3000/");
});