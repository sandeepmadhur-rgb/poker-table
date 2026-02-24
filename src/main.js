import { initializeApp } from 'firebase/app';
import { getDatabase, ref, set, onValue, get, remove } from 'firebase/database';
import { CardGroup, OddsCalculator } from 'poker-odds-calculator';

// ============================================
// FIREBASE SETUP
// ============================================
const firebaseConfig = {
  apiKey: "AIzaSyDzdt1W1MC-TmBB85BsuRLqSrgn0rukjew",
  authDomain: "poker-night-table.firebaseapp.com",
  databaseURL: "https://poker-night-table-default-rtdb.firebaseio.com",
  projectId: "poker-night-table",
  storageBucket: "poker-night-table.firebasestorage.app",
  messagingSenderId: "497081118457",
  appId: "1:497081118457:web:9918867726f42c3049fc28"
};

const firebaseApp = initializeApp(firebaseConfig);
const db = getDatabase(firebaseApp);

// ============================================
// CONSTANTS
// ============================================
const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
const SUITS = { spades: '♠', hearts: '♥', diamonds: '♦', clubs: '♣' };
const SUIT_CLASS = { spades: 'suit-spades', hearts: 'suit-hearts', diamonds: 'suit-diamonds', clubs: 'suit-clubs' };
const RANK_TO_LIB = { 'A': 'A', '2': '2', '3': '3', '4': '4', '5': '5', '6': '6', '7': '7', '8': '8', '9': '9', '10': 'T', 'J': 'J', 'Q': 'Q', 'K': 'K' };
const SUIT_TO_LIB = { spades: 's', hearts: 'h', diamonds: 'd', clubs: 'c' };

// ============================================
// APP STATE
// ============================================
let role = null;        // 'host' or 'joiner'
let roomCode = null;
let unsubscribe = null; // Firebase listener cleanup

// Card state: indices 0-1 = hole cards, 2-6 = board cards
// For host: all are locally editable, board syncs TO Firebase
// For joiner: hole cards (0-1) are local, board (2-6) comes FROM Firebase
let selectedCards = []; // sparse array: selectedCards[0] = {rank, suit} or undefined
let currentSlot = 0;
let selectedRank = null;
let usedCards = new Set();
let playerCount = 6;    // total players at the table (including you)
let isCalculating = false;

// ============================================
// ROOM CODE GENERATION
// ============================================
function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I/O/0/1 to avoid confusion
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return code;
}

// ============================================
// FIREBASE OPERATIONS
// ============================================

// Convert board cards (indices 2-6) to Firebase format
function boardToFirebase() {
  const board = [];
  for (let i = 2; i <= 6; i++) {
    if (selectedCards[i]) {
      board.push(cardToLibFormat(selectedCards[i]));
    } else {
      board.push(null);
    }
  }
  return board;
}

// Write board state to Firebase (host only)
function syncBoardToFirebase() {
  if (role !== 'host' || !roomCode) return;
  const tableRef = ref(db, `tables/${roomCode}`);
  set(tableRef, {
    board: boardToFirebase(),
    playerCount: playerCount,
    createdAt: Date.now(),
    status: 'active'
  });
}

// Parse a Firebase board card string back to {rank, suit}
function libFormatToCard(str) {
  if (!str) return null;
  const libRank = str[0];
  const libSuit = str[1];
  const rankMap = { 'A': 'A', '2': '2', '3': '3', '4': '4', '5': '5', '6': '6', '7': '7', '8': '8', '9': '9', 'T': '10', 'J': 'J', 'Q': 'Q', 'K': 'K' };
  const suitMap = { 's': 'spades', 'h': 'hearts', 'd': 'diamonds', 'c': 'clubs' };
  return { rank: rankMap[libRank], suit: suitMap[libSuit] };
}

// Subscribe to board updates from Firebase (joiner)
function subscribeToBoardUpdates() {
  const tableRef = ref(db, `tables/${roomCode}`);
  unsubscribe = onValue(tableRef, (snapshot) => {
    const data = snapshot.val();
    if (!data) return;

    // Update board cards from Firebase
    const board = data.board || [null, null, null, null, null];
    for (let i = 0; i < 5; i++) {
      const slotIndex = i + 2;
      const oldCard = selectedCards[slotIndex];
      const newCard = board[i] ? libFormatToCard(board[i]) : null;

      // Remove old card from usedCards if it changed
      if (oldCard) {
        const oldKey = `${oldCard.rank}-${oldCard.suit}`;
        // Only remove if the new card is different
        if (!newCard || `${newCard.rank}-${newCard.suit}` !== oldKey) {
          usedCards.delete(oldKey);
        }
      }

      if (newCard) {
        selectedCards[slotIndex] = newCard;
        usedCards.add(`${newCard.rank}-${newCard.suit}`);
      } else {
        selectedCards[slotIndex] = undefined;
      }
      renderSlot(slotIndex);
    }

    // Update player count
    if (data.playerCount) {
      playerCount = data.playerCount;
      updateOpponentButtons();
    }

    // Update sync label
    const syncLabel = document.getElementById('board-sync-label');
    const boardCount = board.filter(b => b !== null).length;
    if (boardCount > 0) {
      syncLabel.textContent = `Board synced (${boardCount} card${boardCount !== 1 ? 's' : ''})`;
    } else {
      syncLabel.textContent = 'Waiting for host to deal...';
    }

    updateRankAvailability();
    updateOdds();
  });
}

// ============================================
// CARD FORMAT HELPERS
// ============================================
function cardToLibFormat(card) {
  return RANK_TO_LIB[card.rank] + SUIT_TO_LIB[card.suit];
}

function rankValue(rank) {
  const values = { '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7, '8': 8, '9': 9, '10': 10, 'J': 11, 'Q': 12, 'K': 13, 'A': 14 };
  return values[rank] || 0;
}

// ============================================
// ODDS CALCULATION (Monte Carlo — ported from validated poker-odds project)
// ============================================

// Build a full 52-card deck in library format
const FULL_DECK = [];
const LIB_RANKS = ['A','2','3','4','5','6','7','8','9','T','J','Q','K'];
const LIB_SUITS = ['s','h','d','c'];
for (const r of LIB_RANKS) {
  for (const s of LIB_SUITS) {
    FULL_DECK.push(r + s);
  }
}

function calculateOdds(handCards, boardCards, numOpponents) {
  const NUM_SIMULATIONS = 5000;

  // Convert known cards to library format
  const myHand = handCards.map(cardToLibFormat);
  const knownBoard = boardCards.map(cardToLibFormat);
  const knownCards = new Set([...myHand, ...knownBoard]);

  // Remaining deck (cards not yet seen)
  const remaining = FULL_DECK.filter(c => !knownCards.has(c));

  let wins = 0;
  let ties = 0;
  let validSims = 0;

  for (let sim = 0; sim < NUM_SIMULATIONS; sim++) {
    // Shuffle remaining cards (Fisher-Yates on a copy)
    const deck = [...remaining];
    for (let i = deck.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [deck[i], deck[j]] = [deck[j], deck[i]];
    }

    let dealIdx = 0;

    // Deal opponent hands (2 cards each)
    const opponentHands = [];
    for (let o = 0; o < numOpponents; o++) {
      opponentHands.push([deck[dealIdx++], deck[dealIdx++]]);
    }

    // Complete the board to 5 cards
    const fullBoard = [...knownBoard];
    while (fullBoard.length < 5) {
      fullBoard.push(deck[dealIdx++]);
    }

    // Evaluate hands using the library
    try {
      const allHands = [CardGroup.fromString(myHand.join(''))];
      for (const oppHand of opponentHands) {
        allHands.push(CardGroup.fromString(oppHand.join('')));
      }
      const boardGroup = CardGroup.fromString(fullBoard.join(''));

      // Calculate with all cards known — library runs exhaustive eval
      const result = OddsCalculator.calculate(allHands, boardGroup);

      const myEquity = result.equities[0].getEquity();
      const myTie = result.equities[0].getTiePercentage();

      validSims++;

      if (myEquity >= 99) {
        // Clear win
        wins++;
      } else if (myTie > 0 && myEquity + myTie >= 99) {
        // Tie (we didn't win outright but equity + tie = ~100%)
        ties++;
      }
      // Otherwise we lost
    } catch (e) {
      // Skip this simulation if there's an error
      continue;
    }
  }

  const total = validSims || 1;
  return {
    winPct: Math.round((wins / total) * 100),
    tiePct: Math.round((ties / total) * 100),
  };
}

function getHandName(handCards, boardCards) {
  const all = [...handCards, ...boardCards];
  if (boardCards.length === 0) {
    const isPair = handCards[0].rank === handCards[1].rank;
    const isSuited = handCards[0].suit === handCards[1].suit;
    const highCard = Math.max(rankValue(handCards[0].rank), rankValue(handCards[1].rank));
    if (isPair) return `Pocket ${handCards[0].rank}s`;
    if (highCard === 14) return `Ace ${isSuited ? 'Suited' : 'High'}`;
    return isSuited ? 'Suited' : 'Off-suit';
  }

  const ranks = all.map(c => rankValue(c.rank));
  const suits = all.map(c => c.suit);

  // Check flush
  const suitCounts = {};
  suits.forEach(s => { suitCounts[s] = (suitCounts[s] || 0) + 1; });
  const isFlush = Object.values(suitCounts).some(c => c >= 5);

  // Check pairs/trips/quads
  const rankCounts = {};
  ranks.forEach(r => { rankCounts[r] = (rankCounts[r] || 0) + 1; });
  const counts = Object.values(rankCounts).sort((a, b) => b - a);

  if (counts[0] === 4) return 'Four of a Kind';
  if (counts[0] === 3 && counts[1] >= 2) return 'Full House';
  if (isFlush) return 'Flush';

  // Check straight
  const uniqueRanks = [...new Set(ranks)].sort((a, b) => a - b);
  let hasStraight = false;
  for (let i = 0; i <= uniqueRanks.length - 5; i++) {
    if (uniqueRanks[i + 4] - uniqueRanks[i] === 4) hasStraight = true;
  }
  // Ace-low straight
  if (uniqueRanks.includes(14) && uniqueRanks.includes(2) && uniqueRanks.includes(3) && uniqueRanks.includes(4) && uniqueRanks.includes(5)) {
    hasStraight = true;
  }

  if (hasStraight) return 'Straight';
  if (counts[0] === 3) return 'Three of a Kind';
  if (counts[0] === 2 && counts[1] === 2) return 'Two Pair';
  if (counts[0] === 2) return 'Pair';
  return 'High Card';
}

function updateOdds() {
  const hand = [selectedCards[0], selectedCards[1]].filter(Boolean);
  const board = [];
  for (let i = 2; i <= 6; i++) {
    if (selectedCards[i]) board.push(selectedCards[i]);
  }

  const oddsBar = document.getElementById('odds-bar');

  if (hand.length < 2) {
    oddsBar.classList.add('empty');
    oddsBar.innerHTML = '<span class="odds-placeholder">Select your hole cards to see odds</span>';
    return;
  }

  // Only calculate at valid game states: pre-flop (0), flop (3), turn (4), river (5)
  if (board.length > 0 && board.length < 3) {
    oddsBar.classList.remove('empty');
    oddsBar.innerHTML = '<span class="odds-placeholder">Add flop cards to see odds</span>';
    return;
  }

  if (isCalculating) return;
  isCalculating = true;
  oddsBar.classList.remove('empty');
  oddsBar.innerHTML = '<span class="odds-calculating">Calculating...</span>';

  // Use setTimeout to let the UI update before the heavy calculation
  setTimeout(() => {
    try {
      const numOpponents = playerCount - 1;
      const result = calculateOdds(hand, board, numOpponents);
      const handName = getHandName(hand, board);

      let html = '<div class="odds-result">';
      html += `<span class="odds-win">${result.winPct}%</span>`;
      html += `<span class="odds-hand-name">${handName}</span>`;
      if (result.tiePct > 0) {
        html += `<span class="odds-tie">Tie ${result.tiePct}%</span>`;
      }
      html += '</div>';
      oddsBar.innerHTML = html;
    } catch (e) {
      oddsBar.innerHTML = '<span class="odds-calculating">Error calculating odds</span>';
    }
    isCalculating = false;
  }, 10);
}

// ============================================
// UI RENDERING
// ============================================
function renderSlot(index) {
  const slot = document.querySelector(`.card-slot[data-index="${index}"]`);
  if (!slot) return;
  const card = selectedCards[index];

  if (card) {
    slot.innerHTML = `<span class="${SUIT_CLASS[card.suit]}">${card.rank}</span><span class="${SUIT_CLASS[card.suit]}">${SUITS[card.suit]}</span>`;
    slot.classList.add('filled');
  } else {
    slot.innerHTML = '<span style="font-size:18px;color:#484f58">?</span>';
    slot.classList.remove('filled');
  }
}

function advanceSlot() {
  const allSlots = document.querySelectorAll('.card-slot:not(.readonly)');
  allSlots.forEach(s => s.classList.remove('active-target'));

  // Find the next empty editable slot
  const editableIndices = getEditableSlotIndices();
  let nextSlot = null;
  for (const idx of editableIndices) {
    if (!selectedCards[idx]) {
      nextSlot = idx;
      break;
    }
  }

  if (nextSlot !== null) {
    currentSlot = nextSlot;
    const targetSlot = document.querySelector(`.card-slot[data-index="${nextSlot}"]`);
    if (targetSlot) targetSlot.classList.add('active-target');
    document.getElementById('step-label').textContent = 'Pick a rank';
  } else {
    currentSlot = -1;
    document.getElementById('step-label').textContent = 'All cards selected';
  }
}

// Which slots can the user edit?
function getEditableSlotIndices() {
  if (role === 'host') {
    // Host edits: hole cards (0, 1) then board cards (2, 3, 4, 5, 6)
    return [0, 1, 2, 3, 4, 5, 6];
  } else {
    // Joiner edits: only hole cards (0, 1). Board comes from Firebase.
    return [0, 1];
  }
}

function updateOpponentButtons() {
  document.querySelectorAll('.opponent-btn').forEach(btn => {
    const count = parseInt(btn.dataset.count);
    btn.classList.toggle('active', count === playerCount);
  });
}

function buildRankGrid() {
  const grid = document.getElementById('rank-grid');
  grid.innerHTML = '';
  RANKS.forEach(rank => {
    const btn = document.createElement('div');
    btn.className = 'rank-btn';
    btn.dataset.rank = rank;
    btn.textContent = rank;
    btn.addEventListener('click', () => selectRank(rank));
    grid.appendChild(btn);
  });
}

function updateRankAvailability() {
  RANKS.forEach(rank => {
    const btn = document.querySelector(`.rank-btn[data-rank="${rank}"]`);
    if (!btn) return;
    const allUsed = Object.keys(SUITS).every(suit => usedCards.has(`${rank}-${suit}`));
    btn.classList.toggle('all-used', allUsed);
  });
}

function updateSuitAvailability() {
  if (!selectedRank) return;
  document.querySelectorAll('.suit-btn').forEach(btn => {
    const suit = btn.dataset.suit;
    const key = `${selectedRank}-${suit}`;
    btn.classList.toggle('used', usedCards.has(key));
  });
}

// ============================================
// CARD SELECTION LOGIC
// ============================================
function selectRank(rank) {
  if (currentSlot < 0) return;

  // Check if all suits are used for this rank
  const allUsed = Object.keys(SUITS).every(suit => usedCards.has(`${rank}-${suit}`));
  if (allUsed) return;

  selectedRank = rank;
  document.querySelectorAll('.rank-btn').forEach(b => b.classList.remove('selected'));
  document.querySelector(`.rank-btn[data-rank="${rank}"]`).classList.add('selected');

  document.getElementById('suit-selector').classList.add('visible');
  document.getElementById('step-label').textContent = 'Pick a suit';
  updateSuitAvailability();
}

function selectSuit(suit) {
  if (!selectedRank || currentSlot < 0) return;

  const key = `${selectedRank}-${suit}`;
  if (usedCards.has(key)) return;

  const card = { rank: selectedRank, suit: suit };
  selectedCards[currentSlot] = card;
  usedCards.add(key);

  renderSlot(currentSlot);

  // Reset picker state
  selectedRank = null;
  document.querySelectorAll('.rank-btn').forEach(b => b.classList.remove('selected'));
  document.getElementById('suit-selector').classList.remove('visible');

  // If host changed a board card, sync to Firebase
  if (role === 'host' && currentSlot >= 2) {
    syncBoardToFirebase();
  }

  advanceSlot();
  updateRankAvailability();
  updateOdds();
}

function removeCard(index) {
  const card = selectedCards[index];
  if (!card) return;

  // Don't let joiner remove board cards
  if (role === 'joiner' && index >= 2) return;

  const key = `${card.rank}-${card.suit}`;
  usedCards.delete(key);
  selectedCards[index] = undefined;
  renderSlot(index);

  const allSlots = document.querySelectorAll('.card-slot');
  allSlots.forEach(s => s.classList.remove('active-target'));
  currentSlot = index;
  allSlots[index].classList.add('active-target');

  // If host removed a board card, sync to Firebase
  if (role === 'host' && index >= 2) {
    syncBoardToFirebase();
  }

  updateOdds();
  updateRankAvailability();
  document.getElementById('step-label').textContent = 'Pick a rank';
  selectedRank = null;
  document.querySelectorAll('.rank-btn').forEach(b => b.classList.remove('selected'));
  document.getElementById('suit-selector').classList.remove('visible');
}

function undoLast() {
  const editableIndices = getEditableSlotIndices();
  // Go from highest editable index down
  for (let i = editableIndices.length - 1; i >= 0; i--) {
    const idx = editableIndices[i];
    if (selectedCards[idx]) {
      removeCard(idx);
      return;
    }
  }
}

function resetMyCards() {
  if (role === 'host') {
    // Host resets everything
    for (let i = 0; i <= 6; i++) {
      if (selectedCards[i]) {
        usedCards.delete(`${selectedCards[i].rank}-${selectedCards[i].suit}`);
        selectedCards[i] = undefined;
        renderSlot(i);
      }
    }
    syncBoardToFirebase();
  } else {
    // Joiner only resets hole cards
    for (let i = 0; i <= 1; i++) {
      if (selectedCards[i]) {
        usedCards.delete(`${selectedCards[i].rank}-${selectedCards[i].suit}`);
        selectedCards[i] = undefined;
        renderSlot(i);
      }
    }
  }

  selectedRank = null;
  document.querySelectorAll('.rank-btn').forEach(b => b.classList.remove('selected'));
  document.getElementById('suit-selector').classList.remove('visible');
  updateRankAvailability();
  advanceSlot();
  updateOdds();
}

function newHand() {
  // Clear all cards (board syncs via Firebase, hole cards are local)
  for (let i = 0; i <= 6; i++) {
    if (selectedCards[i]) {
      usedCards.delete(`${selectedCards[i].rank}-${selectedCards[i].suit}`);
      selectedCards[i] = undefined;
      renderSlot(i);
    }
  }

  selectedRank = null;
  document.querySelectorAll('.rank-btn').forEach(b => b.classList.remove('selected'));
  document.getElementById('suit-selector').classList.remove('visible');

  // Reset player count to table default is NOT done here — host keeps it
  // but sync the cleared board
  if (role === 'host') {
    syncBoardToFirebase();
  }

  updateRankAvailability();
  advanceSlot();
  updateOdds();
}

// ============================================
// SCREEN MANAGEMENT
// ============================================
function showGameScreen() {
  document.getElementById('landing-screen').style.display = 'none';
  const gameScreen = document.getElementById('game-screen');
  gameScreen.classList.add('active');

  document.getElementById('display-room-code').textContent = roomCode;
  document.getElementById('display-role').textContent = role === 'host' ? 'Host' : 'Player';

  // Show New Hand button for host only
  document.getElementById('new-hand-btn').style.display = role === 'host' ? 'inline-block' : 'none';

  // Make board cards readonly for joiner
  if (role === 'joiner') {
    document.querySelectorAll('#board-slots .card-slot').forEach(slot => {
      slot.classList.add('readonly');
    });
    document.getElementById('board-sync-label').textContent = 'Waiting for host to deal...';
  }

  // Set opponent button interactivity
  document.querySelectorAll('.opponent-btn').forEach(btn => {
    if (role === 'host') {
      btn.classList.add('host-control');
    } else {
      btn.classList.add('readonly');
    }
  });

  buildRankGrid();
  updateOpponentButtons();
  advanceSlot();
}

function leaveTable() {
  // Cleanup Firebase listener
  if (unsubscribe) {
    unsubscribe(); // onValue returns an unsubscribe function
    unsubscribe = null;
  }

  // Reset state
  role = null;
  roomCode = null;
  selectedCards = [];
  currentSlot = 0;
  selectedRank = null;
  usedCards.clear();
  playerCount = 6;

  // Show landing screen
  document.getElementById('game-screen').classList.remove('active');
  document.getElementById('landing-screen').style.display = 'flex';
  document.getElementById('join-form').classList.remove('visible');
  document.getElementById('room-code-input').value = '';
  document.getElementById('join-error').textContent = '';
}

// ============================================
// HOST FLOW
// ============================================
async function hostTable() {
  roomCode = generateRoomCode();

  // Check if room code already exists (very unlikely but let's be safe)
  const tableRef = ref(db, `tables/${roomCode}`);
  const snapshot = await get(tableRef);
  if (snapshot.exists()) {
    // Extremely rare collision — just generate again
    roomCode = generateRoomCode();
  }

  role = 'host';

  // Create the table in Firebase
  await set(tableRef, {
    board: [null, null, null, null, null],
    playerCount: playerCount,
    createdAt: Date.now(),
    status: 'active'
  });

  showGameScreen();
}

// ============================================
// JOIN FLOW
// ============================================
async function joinTable(code) {
  const errorEl = document.getElementById('join-error');
  errorEl.textContent = '';

  const cleanCode = code.trim().toUpperCase();
  if (cleanCode.length !== 6) {
    errorEl.textContent = 'Room code must be 6 characters';
    return;
  }

  // Check if table exists
  const tableRef = ref(db, `tables/${cleanCode}`);
  try {
    const snapshot = await get(tableRef);
    if (!snapshot.exists()) {
      errorEl.textContent = 'Table not found — check the code';
      return;
    }
  } catch (e) {
    errorEl.textContent = 'Can\'t connect — check your internet';
    return;
  }

  roomCode = cleanCode;
  role = 'joiner';

  // Subscribe to board updates
  subscribeToBoardUpdates();

  showGameScreen();
}

// ============================================
// EVENT LISTENERS
// ============================================

// Landing screen
document.getElementById('host-btn').addEventListener('click', hostTable);

document.getElementById('show-join-btn').addEventListener('click', () => {
  document.getElementById('join-form').classList.toggle('visible');
  setTimeout(() => document.getElementById('room-code-input').focus(), 100);
});

document.getElementById('join-btn').addEventListener('click', () => {
  const code = document.getElementById('room-code-input').value;
  joinTable(code);
});

document.getElementById('room-code-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    const code = document.getElementById('room-code-input').value;
    joinTable(code);
  }
});

// Game screen — card slot clicks
document.addEventListener('click', (e) => {
  const slot = e.target.closest('.card-slot');
  if (!slot) return;
  const index = parseInt(slot.dataset.index);

  // Don't let joiner interact with board slots
  if (role === 'joiner' && index >= 2) return;

  if (selectedCards[index]) {
    // Clicking a filled slot removes it
    removeCard(index);
  } else {
    // Clicking an empty slot makes it the target
    const allSlots = document.querySelectorAll('.card-slot');
    allSlots.forEach(s => s.classList.remove('active-target'));
    currentSlot = index;
    slot.classList.add('active-target');
    document.getElementById('step-label').textContent = 'Pick a rank';
    selectedRank = null;
    document.querySelectorAll('.rank-btn').forEach(b => b.classList.remove('selected'));
    document.getElementById('suit-selector').classList.remove('visible');
  }
});

// Suit selection
document.querySelectorAll('.suit-btn').forEach(btn => {
  btn.addEventListener('click', () => selectSuit(btn.dataset.suit));
});

// Opponent count (host only)
document.getElementById('opponent-row').addEventListener('click', (e) => {
  const btn = e.target.closest('.opponent-btn');
  if (!btn) return;
  if (role !== 'host') return;

  playerCount = parseInt(btn.dataset.count);
  updateOpponentButtons();
  syncBoardToFirebase();
  updateOdds();
});

// Action buttons
document.getElementById('undo-btn').addEventListener('click', undoLast);
document.getElementById('reset-btn').addEventListener('click', resetMyCards);
document.getElementById('new-hand-btn').addEventListener('click', newHand);
document.getElementById('leave-btn').addEventListener('click', leaveTable);
