# Scribble Server

A real-time drawing and guessing game server (a skribbl.io-style backend) built on plain WebSockets with the [`ws`](https://github.com/websockets/ws) library. No Socket.IO.

One player draws a secret word, everyone else guesses it in chat. The server is the referee: it owns the rooms, turns, words, timers and scores.

## Features

- Rooms with 5-letter codes (up to 8 players each)
- Turn order, rounds, scoring (faster guesses earn more, the drawer gets a bonus) and a final scoreboard
- Word choices that are private to the drawer, and a choose-time auto-pick
- Live stroke relay, with the drawing replayed to players who join mid-turn
- Heartbeat (ping/pong) that removes dead connections
- Reconnection: a dropped player can rejoin with a secret token and keep their score

## Run it

You need [Node.js](https://nodejs.org) 18 or newer.

```
npm install
npm start
```

The server listens on port 3000. Opening `http://localhost:3000` shows a short status message, and game clients connect to `ws://localhost:3000`.

## Settings

The constants at the top of `backend/server.js` control the game:

| Constant | Meaning |
|---|---|
| `TURN_TIME` | Drawing time per turn, in milliseconds |
| `CHOOSE_TIME` | Time the drawer has to pick a word |
| `ROUNDS` | Rounds per game (everyone draws once per round) |
| `RESTART_DELAY` | Pause before a new game starts after one ends |
| `GRACE_TIME` | How long a disconnected player can rejoin before being removed |
| `HEARTBEAT_INTERVAL` | How often dead connections are checked |
| `MAX_PLAYERS` | Players per room |

## Message protocol

Every message is JSON with a `type` field.

### Client to server

| type | Fields | Notes |
|---|---|---|
| `create-room` | `name` | Creates a room and joins it |
| `join-room` | `name`, `roomId` | |
| `rejoin` | `roomId`, `token` | Come back after a dropped connection |
| `chat` | `text` | Also used for guesses |
| `word-select` | `word` | Drawer only, must be one of the offered words |
| `draw` | `line: [x1, y1, x2, y2]` | Drawer only, one stroke segment |
| `clear` | | Drawer only |

### Server to client

| type | Fields | Sent to |
|---|---|---|
| `welcome` | `id` | The new connection |
| `room-joined` | `roomId`, `playerId`, `token` | The joining player (keep the token secret) |
| `players` | `players: [{ id, name, points, connected }]` | The room |
| `game-start` | `rounds` | The room |
| `game-stop` | | The room |
| `turn` | `drawerId`, `drawerName`, `round` | The room |
| `word-choices` | `words` | The drawer |
| `word-length` | `length` | The room |
| `your-word` | `word` | The drawer |
| `draw` | `line` | Everyone except the drawer |
| `clear` | | The room |
| `canvas` | `strokes` | A player who joins mid-turn |
| `chat` | `from`, `text` | The room |
| `correct-guess` | `name`, `points` | The room (the guess itself is never shown) |
| `turn-end` | `word` | The room |
| `game-end` | `scores` | The room |
| `error` | `text` | One player |
| `rejoin-failed` | | One player |

## Try it from the browser console

Open a blank tab (`about:blank`), press F12, and paste:

```js
const ws = new WebSocket("ws://localhost:3000");
ws.onmessage = (e) => console.log(e.data);
```

Then, once connected:

```js
ws.send(JSON.stringify({ type: "create-room", name: "Alice" }));
```

Create a second connection and use `join-room` with the room code to start a game.

## Project layout

```
backend/
  server.js      the whole server
package.json
README.md
LICENSE
.gitignore
```

## License

MIT, see [LICENSE](LICENSE).