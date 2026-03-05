const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const path = require("path");

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

app.use(express.static(path.join(__dirname, "../public")));
app.get("*", (req, res) => res.sendFile(path.join(__dirname, "../public/index.html")));

// ─── Game Constants ───
const SUITS = ["C", "D", "H", "S"];
const RANKS = ["2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K", "A"];
const RANK_VALUES = {};
RANKS.forEach((r, i) => (RANK_VALUES[r] = i));
const BID_SUIT_ORDER = { C: 0, D: 1, H: 2, S: 3, NT: 4 };

// ─── Game Logic ───
function createDeck() {
  const deck = [];
  for (const s of SUITS) for (const r of RANKS) deck.push({ suit: s, rank: r });
  return deck;
}
function shuffleDeck(deck) {
  const d = [...deck];
  for (let i = d.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [d[i], d[j]] = [d[j], d[i]];
  }
  return d;
}
function cardSort(a, b) {
  const so = { C: 0, D: 1, H: 2, S: 3 };
  if (so[a.suit] !== so[b.suit]) return so[a.suit] - so[b.suit];
  return RANK_VALUES[a.rank] - RANK_VALUES[b.rank];
}
function handPoints(hand) {
  let pts = 0;
  const sc = { C: 0, D: 0, H: 0, S: 0 };
  for (const c of hand) {
    if (c.rank === "A") pts += 4;
    else if (c.rank === "K") pts += 3;
    else if (c.rank === "Q") pts += 2;
    else if (c.rank === "J") pts += 1;
    sc[c.suit]++;
  }
  for (const s of SUITS) {
    if (sc[s] > 4) pts += sc[s] - 4;
  }
  return pts;
}
function isHigherBid(n, c) {
  if (!c) return true;
  if (n.level > c.level) return true;
  if (n.level === c.level) return BID_SUIT_ORDER[n.suit] > BID_SUIT_ORDER[c.suit];
  return false;
}
function trickWinner(trick, trumpSuit) {
  const ledSuit = trick[0].card.suit;
  let best = 0;
  for (let i = 1; i < trick.length; i++) {
    const curr = trick[i].card;
    const bestCard = trick[best].card;
    if (trumpSuit && trumpSuit !== "NT") {
      if (curr.suit === trumpSuit && bestCard.suit !== trumpSuit) best = i;
      else if (curr.suit === trumpSuit && bestCard.suit === trumpSuit && RANK_VALUES[curr.rank] > RANK_VALUES[bestCard.rank]) best = i;
      else if (curr.suit === ledSuit && bestCard.suit === ledSuit && bestCard.suit !== trumpSuit && RANK_VALUES[curr.rank] > RANK_VALUES[bestCard.rank]) best = i;
    } else {
      if (curr.suit === ledSuit && bestCard.suit !== ledSuit) best = i;
      else if (curr.suit === ledSuit && bestCard.suit === ledSuit && RANK_VALUES[curr.rank] > RANK_VALUES[bestCard.rank]) best = i;
    }
  }
  return trick[best].playerIdx;
}
function canPlayCard(card, hand, ledSuit) {
  if (!ledSuit) return true;
  if (hand.some((c) => c.suit === ledSuit)) return card.suit === ledSuit;
  return true;
}

// ─── Room Management ───
const rooms = new Map();

function genRoomCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 5; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return code;
}

function createRoom(code) {
  return {
    code,
    players: [], // { id, name, seat }
    phase: "waiting", // waiting, dealing, bidding, calling, playing, round_end
    hands: [[], [], [], []],
    dealer: 0,
    currentPlayer: 0,
    currentBid: null,
    lastBidder: null,
    consecutivePasses: 0,
    declarer: null,
    partner: null,
    partnerCard: null,
    partnerRevealed: false,
    trumpSuit: null,
    trick: [],
    tricksPlayed: 0,
    requiredTricks: 0,
    declarerTricks: 0,
    defenderTricks: 0,
    playerTricks: [0, 0, 0, 0],
    leadPlayer: null,
  };
}

function getPublicRoomState(room, forSeat) {
  // Each player only sees their own hand
  const hands = [null, null, null, null];
  if (forSeat !== null && forSeat !== undefined) {
    hands[forSeat] = room.hands[forSeat];
  }
  // Also send hand sizes for other players
  const handSizes = room.hands.map((h) => h.length);

  return {
    code: room.code,
    players: room.players.map((p) => ({ name: p.name, seat: p.seat })),
    phase: room.phase,
    hands,
    handSizes,
    dealer: room.dealer,
    currentPlayer: room.currentPlayer,
    currentBid: room.currentBid,
    lastBidder: room.lastBidder,
    consecutivePasses: room.consecutivePasses,
    declarer: room.declarer,
    partner: room.partner,
    partnerCard: room.partnerCard,
    partnerRevealed: room.partnerRevealed,
    trumpSuit: room.trumpSuit,
    trick: room.trick,
    tricksPlayed: room.tricksPlayed,
    requiredTricks: room.requiredTricks,
    declarerTricks: room.declarerTricks,
    defenderTricks: room.defenderTricks,
    playerTricks: room.playerTricks,
    leadPlayer: room.leadPlayer,
    mySeat: forSeat,
  };
}

function broadcastState(room) {
  for (const p of room.players) {
    const state = getPublicRoomState(room, p.seat);
    io.to(p.id).emit("gameState", state);
  }
}

function broadcastMessage(room, msg) {
  io.to(room.code).emit("message", msg);
}

function dealCards(room) {
  let attempts = 0;
  let hands;
  while (attempts < 100) {
    const deck = shuffleDeck(createDeck());
    hands = [[], [], [], []];
    for (let i = 0; i < 52; i++) hands[i % 4].push(deck[i]);
    if (hands.every((h) => handPoints(h) >= 4)) break;
    attempts++;
  }
  hands.forEach((h) => h.sort(cardSort));

  room.hands = hands;
  room.currentBid = null;
  room.lastBidder = null;
  room.consecutivePasses = 0;
  room.declarer = null;
  room.partner = null;
  room.partnerCard = null;
  room.partnerRevealed = false;
  room.trumpSuit = null;
  room.trick = [];
  room.tricksPlayed = 0;
  room.requiredTricks = 0;
  room.declarerTricks = 0;
  room.defenderTricks = 0;
  room.playerTricks = [0, 0, 0, 0];
  room.currentPlayer = (room.dealer + 1) % 4;
  room.leadPlayer = null;
  room.phase = "bidding";

  const playerName = room.players.find((p) => p.seat === room.currentPlayer)?.name || `Seat ${room.currentPlayer + 1}`;
  broadcastState(room);
  broadcastMessage(room, `Cards dealt! ${playerName} bids first.`);
}

// ─── Socket.IO ───
io.on("connection", (socket) => {
  console.log(`Connected: ${socket.id}`);
  let currentRoom = null;
  let mySeat = null;

  // List open rooms
  socket.on("listRooms", (cb) => {
    const list = [];
    for (const [code, room] of rooms) {
      if (room.players.length < 4 && room.phase === "waiting") {
        list.push({ code, playerCount: room.players.length });
      }
    }
    cb(list);
  });

  // Create room
  socket.on("createRoom", ({ name }, cb) => {
    let code = genRoomCode();
    while (rooms.has(code)) code = genRoomCode();
    const room = createRoom(code);
    rooms.set(code, room);
    mySeat = 0;
    room.players.push({ id: socket.id, name, seat: 0 });
    socket.join(code);
    currentRoom = code;
    cb({ success: true, code, seat: 0 });
    broadcastState(room);
    broadcastMessage(room, `${name} created the room. Waiting for players...`);
    console.log(`Room ${code} created by ${name}`);
  });

  // Join room
  socket.on("joinRoom", ({ code, name }, cb) => {
    const room = rooms.get(code);
    if (!room) return cb({ success: false, error: "Room not found" });
    if (room.players.length >= 4) return cb({ success: false, error: "Room is full" });
    if (room.phase !== "waiting") return cb({ success: false, error: "Game already started" });

    // Find available seat
    const taken = new Set(room.players.map((p) => p.seat));
    let seat = 0;
    while (taken.has(seat)) seat++;

    mySeat = seat;
    room.players.push({ id: socket.id, name, seat });
    socket.join(code);
    currentRoom = code;
    cb({ success: true, code, seat });
    broadcastState(room);
    broadcastMessage(room, `${name} joined! (${room.players.length}/4)`);
    console.log(`${name} joined room ${code} at seat ${seat}`);

    // Auto-start when 4 players
    if (room.players.length === 4) {
      setTimeout(() => {
        room.phase = "dealing";
        broadcastMessage(room, "All players here! Dealing cards...");
        broadcastState(room);
        setTimeout(() => dealCards(room), 1000);
      }, 500);
    }
  });

  // Bid
  socket.on("bid", ({ level, suit }) => {
    const room = rooms.get(currentRoom);
    if (!room || room.phase !== "bidding") return;
    if (room.currentPlayer !== mySeat) return;
    const bid = { level, suit };
    if (room.currentBid && !isHigherBid(bid, room.currentBid)) {
      socket.emit("message", "Bid must be higher than current bid!");
      return;
    }
    const pName = room.players.find((p) => p.seat === mySeat)?.name;
    room.currentBid = bid;
    room.lastBidder = mySeat;
    room.consecutivePasses = 0;
    room.currentPlayer = (room.currentPlayer + 1) % 4;

    const SUIT_NAMES = { C: "♣", D: "♦", H: "♥", S: "♠", NT: "NT" };
    broadcastMessage(room, `${pName} bids ${bid.level} ${SUIT_NAMES[bid.suit]}`);
    broadcastState(room);
  });

  // Pass
  socket.on("pass", () => {
    const room = rooms.get(currentRoom);
    if (!room || room.phase !== "bidding") return;
    if (room.currentPlayer !== mySeat) return;

    const pName = room.players.find((p) => p.seat === mySeat)?.name;
    room.consecutivePasses++;

    broadcastMessage(room, `${pName} passes`);

    // All 4 pass with no bid -> reshuffle
    if (!room.currentBid && room.consecutivePasses >= 4) {
      room.dealer = (room.dealer + 1) % 4;
      broadcastMessage(room, "All passed! Reshuffling...");
      setTimeout(() => dealCards(room), 1000);
      return;
    }

    // 3 consecutive passes after a bid -> bidding ends
    if (room.currentBid && room.consecutivePasses >= 3) {
      const dec = room.lastBidder;
      room.declarer = dec;
      room.trumpSuit = room.currentBid.suit;
      room.requiredTricks = room.currentBid.level + 6;
      room.currentPlayer = dec;
      room.phase = "calling";
      const decName = room.players.find((p) => p.seat === dec)?.name;
      broadcastMessage(room, `${decName} wins the bid! Choose partner card.`);
      broadcastState(room);
      return;
    }

    room.currentPlayer = (room.currentPlayer + 1) % 4;
    broadcastState(room);
  });

  // Call partner card
  socket.on("callCard", ({ rank, suit }) => {
    const room = rooms.get(currentRoom);
    if (!room || room.phase !== "calling") return;
    if (room.currentPlayer !== mySeat) return;

    room.partnerCard = { rank, suit };
    // Find partner
    let pi = null;
    for (let i = 0; i < 4; i++) {
      if (room.hands[i].some((c) => c.rank === rank && c.suit === suit)) {
        pi = i;
        break;
      }
    }
    room.partner = pi;
    room.partnerRevealed = pi === room.declarer;

    const isNT = room.trumpSuit === "NT";
    room.leadPlayer = isNT ? room.declarer : (room.declarer + 1) % 4;
    room.currentPlayer = room.leadPlayer;
    room.trick = [];
    room.phase = "playing";

    const SUIT_SYM = { C: "♣", D: "♦", H: "♥", S: "♠" };
    const leadName = room.players.find((p) => p.seat === room.leadPlayer)?.name;
    broadcastMessage(room, `Partner card: ${rank}${SUIT_SYM[suit]}. ${leadName} leads.`);
    broadcastState(room);
  });

  // Play card
  socket.on("playCard", ({ rank, suit }) => {
    const room = rooms.get(currentRoom);
    if (!room || room.phase !== "playing") return;
    if (room.currentPlayer !== mySeat) return;

    const hand = room.hands[mySeat];
    const card = { rank, suit };
    const ledSuit = room.trick.length > 0 ? room.trick[0].card.suit : null;

    if (!canPlayCard(card, hand, ledSuit)) {
      socket.emit("message", "You must follow suit!");
      return;
    }

    // Remove card from hand
    room.hands[mySeat] = hand.filter((c) => !(c.rank === rank && c.suit === suit));
    room.trick.push({ playerIdx: mySeat, card });

    // Check if partner card revealed
    if (room.partnerCard && rank === room.partnerCard.rank && suit === room.partnerCard.suit) {
      room.partnerRevealed = true;
    }

    if (room.trick.length === 4) {
      // Trick complete
      const winner = trickWinner(room.trick, room.trumpSuit);
      const isDT = winner === room.declarer || winner === room.partner;
      room.declarerTricks += isDT ? 1 : 0;
      room.defenderTricks += isDT ? 0 : 1;
      room.tricksPlayed++;
      room.playerTricks[winner]++;

      const winnerName = room.players.find((p) => p.seat === winner)?.name;
      broadcastMessage(room, `${winnerName} wins the trick!`);
      broadcastState(room);

      setTimeout(() => {
        room.trick = [];
        room.currentPlayer = winner;
        room.leadPlayer = winner;

        if (room.tricksPlayed === 13) {
          room.phase = "round_end";
          const won = room.declarerTricks >= room.requiredTricks;
          const decName = room.players.find((p) => p.seat === room.declarer)?.name;
          broadcastMessage(room, won ? `${decName}'s team wins!` : `Defenders win!`);
        } else {
          const leadName = room.players.find((p) => p.seat === winner)?.name;
          broadcastMessage(room, `${leadName} leads.`);
        }
        broadcastState(room);
      }, 1500);
    } else {
      room.currentPlayer = (room.currentPlayer + 1) % 4;
      broadcastState(room);
    }
  });

  // Next round
  socket.on("nextRound", () => {
    const room = rooms.get(currentRoom);
    if (!room || room.phase !== "round_end") return;
    room.dealer = (room.dealer + 1) % 4;
    broadcastMessage(room, "New round! Dealing...");
    setTimeout(() => dealCards(room), 800);
  });

  // Disconnect
  socket.on("disconnect", () => {
    console.log(`Disconnected: ${socket.id}`);
    if (currentRoom) {
      const room = rooms.get(currentRoom);
      if (room) {
        const player = room.players.find((p) => p.id === socket.id);
        room.players = room.players.filter((p) => p.id !== socket.id);
        if (player) {
          broadcastMessage(room, `${player.name} disconnected.`);
          broadcastState(room);
        }
        if (room.players.length === 0) {
          rooms.delete(currentRoom);
          console.log(`Room ${currentRoom} deleted (empty)`);
        }
      }
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`SG Bridge server running on port ${PORT}`);
});
