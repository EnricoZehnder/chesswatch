// Maia-3 as a UCI engine in a web worker.
// Maia-3 (CSSLab, University of Toronto, AGPL-3.0) predicts the move a human of a
// given rating would play. It has no search: one network call per move.
// The ONNX model is the 5M version converted by Chess League Masters (AGPL-3.0).
import { Chess } from '../../vendor/chess.js';
import * as ort from '../../vendor/ort/ort.wasm.min.mjs';

const HISTORY = 8;
const MIN_ELO = 600;
const MAX_ELO = 2600;
const FILES = 'abcdefgh';
const PIECES = { p: 0, n: 1, b: 2, r: 3, q: 4, k: 5 };

// Move vocabulary: every from-to pair (a1..h8, rank by rank), then promotions
// from rank 7 to 8, always from the side to move's point of view.
const MOVES = [];
for (let from = 0; from < 64; from++) for (let to = 0; to < 64; to++) MOVES.push(sq(from) + sq(to));
for (const f of FILES) for (const t of FILES) for (const p of 'qrbn') MOVES.push(`${f}7${t}8${p}`);
const MOVE_INDEX = new Map(MOVES.map((m, i) => [m, i]));

function sq(i) {
  return FILES[i % 8] + (Math.floor(i / 8) + 1);
}
const mirror = (uci) => uci[0] + (9 - +uci[1]) + uci[2] + (9 - +uci[3]) + uci.slice(4);

let session = null;
let loading = null;
let elo = 1500;
let fullStrength = true;
let moves = [];
let searching = null; // { resolve } while waiting to send bestmove
let stopRequested = false;

const send = (line) => postMessage(line);

function load() {
  loading ??= (async () => {
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.wasmPaths = new URL('../../vendor/ort/', import.meta.url).href;
    session = await ort.InferenceSession.create(new URL('./maia3-5m.onnx', import.meta.url).href, {
      executionProviders: ['wasm'],
    });
  })();
  return loading;
}

// 64 squares × 12 piece channels, from the side to move's view (mirrored for Black).
function tokenize(game) {
  const out = new Float32Array(64 * 12);
  const black = game.turn() === 'b';
  game.board().forEach((row, r) =>
    row.forEach((p, f) => {
      if (!p) return;
      let rank = 7 - r;
      if (black) rank = 7 - rank;
      const mine = (p.color === 'w') !== black;
      out[(rank * 8 + f) * 12 + PIECES[p.type] + (mine ? 0 : 6)] = 1;
    }),
  );
  return out;
}

function buildInput() {
  const game = new Chess();
  const history = [tokenize(game)];
  for (const m of moves) {
    game.move({ from: m.slice(0, 2), to: m.slice(2, 4), promotion: m[4] });
    history.push(tokenize(game));
  }
  const last = history.slice(-HISTORY);
  while (last.length < HISTORY) last.unshift(last[0]); // pad with the earliest position
  const tokens = new Float32Array(64 * 12 * HISTORY);
  for (let s = 0; s < 64; s++)
    for (let h = 0; h < HISTORY; h++)
      tokens.set(last[h].subarray(s * 12, s * 12 + 12), s * 12 * HISTORY + h * 12);
  return { game, tokens };
}

function softmax(xs) {
  const m = Math.max(...xs);
  const e = xs.map((x) => Math.exp(x - m));
  const s = e.reduce((a, b) => a + b, 0);
  return e.map((x) => x / s);
}

async function think(goArgs) {
  stopRequested = false;
  await load();
  const { game, tokens } = buildInput();
  const legal = game.moves({ verbose: true });
  if (!legal.length) return { best: '(none)' };
  const black = game.turn() === 'b';
  const rating = fullStrength ? MAX_ELO : elo;
  const out = await session.run({
    tokens: new ort.Tensor('float32', tokens, [1, 64, 12 * HISTORY]),
    self_elo: new ort.Tensor('float32', new Float32Array([rating]), [1]),
    oppo_elo: new ort.Tensor('float32', new Float32Array([rating]), [1]),
  });
  const logits = out.logits_move.data;
  const cands = [];
  for (const m of legal) {
    const uci = m.from + m.to + (m.promotion || '');
    const idx = MOVE_INDEX.get(black ? mirror(uci) : uci);
    if (idx != null) cands.push({ uci, logit: logits[idx] });
  }
  const probs = softmax(cands.map((c) => c.logit));
  cands.forEach((c, i) => (c.p = probs[i]));
  cands.sort((a, b) => b.p - a.p);

  // Full strength plays its most likely move; a set rating samples like a person would.
  let pick = cands[0];
  if (!fullStrength) {
    let r = Math.random();
    for (const c of cands) if ((r -= c.p) <= 0) { pick = c; break; }
  }

  // Value head: [loss, draw, win] for the side to move -> centipawns for the eval bar.
  const [l, d, w] = softmax([...out.logits_value.data]);
  const expected = Math.min(0.999, Math.max(0.001, w + d / 2));
  const cp = Math.round(Math.log(expected / (1 - expected)) / 0.00368208);
  send(`info depth 1 seldepth 1 multipv 1 score cp ${cp} nodes 1 nps 0 time 0 pv ${pick.uci}`);

  // Take some time like a human would: the given move time, or a few seconds on a clock.
  let wait = 600;
  const mt = goArgs.match(/movetime (\d+)/);
  const wt = goArgs.match(/wtime (\d+)/);
  const bt = goArgs.match(/btime (\d+)/);
  if (/infinite/.test(goArgs)) wait = Infinity;
  else if (mt) wait = +mt[1];
  else if (wt && bt) wait = Math.min(3000, (black ? +bt[1] : +wt[1]) / 40);
  if (wait > 0 && !stopRequested) {
    await new Promise((resolve) => {
      searching = { resolve };
      if (wait !== Infinity) setTimeout(resolve, wait);
    });
    searching = null;
  }
  return { best: pick.uci };
}

const queue = [];
let busy = false;

async function handle(line) {
  const [cmd, ...rest] = line.split(/\s+/);
  const args = rest.join(' ');
  switch (cmd) {
    case 'uci':
      send('id name Maia-3');
      send('id author CSSLab, University of Toronto');
      send(`option name UCI_LimitStrength type check default false`);
      send(`option name UCI_Elo type spin default 1500 min ${MIN_ELO} max ${MAX_ELO}`);
      send('uciok');
      break;
    case 'isready':
      await load();
      send('readyok');
      break;
    case 'setoption': {
      const m = args.match(/name (.+?) value (.+)/);
      if (m?.[1] === 'UCI_Elo') elo = Math.max(MIN_ELO, Math.min(MAX_ELO, +m[2]));
      if (m?.[1] === 'UCI_LimitStrength') fullStrength = m[2] !== 'true';
      break;
    }
    case 'ucinewgame':
      moves = [];
      break;
    case 'position': {
      const i = rest.indexOf('moves');
      moves = i >= 0 ? rest.slice(i + 1) : [];
      break;
    }
    case 'go': {
      const { best } = await think(args);
      send(`bestmove ${best}`);
      break;
    }
  }
}

self.onmessage = (e) => {
  const line = String(e.data).trim();
  if (line === 'stop') {
    stopRequested = true;
    searching?.resolve();
    return;
  }
  if (line === 'isready' && busy) {
    send('readyok');
    return;
  }
  queue.push(line);
  pump();
};

async function pump() {
  if (busy) return;
  busy = true;
  while (queue.length) {
    try {
      await handle(queue.shift());
    } catch (err) {
      send('info string ' + (err?.message || err));
    }
  }
  busy = false;
}
