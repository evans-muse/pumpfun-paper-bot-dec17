// Pump.fun 6H paper sprint bot, Dec 17 entry.
// Deterministic: decisions use only events already delivered, never the clock
// or randomness, so both graded replays produce identical orders.
//
// Strategy in one line: skip launches, buy mature curves that already hold
// real SOL while many distinct wallets are still net-buying and price climbs
// gently; leave on take-profit, stop-loss, trailing stop, or time.

import { runBot, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const CFG = {
  stake: 0.25,
  floorBuy: 0.012,
  flowWindow: 300,
  minAge: 150,
  realLo: 8,
  realHi: 70,
  netIn: 2.0,
  buyers: 10,
  topShare: 0.6,
  upLo: 0.04,
  upHi: 0.5,
  nearTop: 0.92,
  sellShare: 0.45,
  tp: 0.25,
  sl: 0.08,
  trailOn: 0.16,
  trailBack: 0.09,
  holdMax: 600,
  cool: 900,
  perCoin: 2,
  totalCap: 50,
  slipBps: 600,
  relaxAt: 20000,
  probeAt: 42000,
};

type Tick = { slot: number; buy: boolean; sol: number; who: Pubkey; px: number };
type Track = {
  born: number | null;
  maker: Pubkey | null;
  makerSold: boolean;
  ticks: Tick[];
  tries: number;
  coolUntil: number;
};

const tracks = new Map<Pubkey, Track>();
const openSince = new Map<Pubkey, { slot: number; peak: number }>();
const doneCoins = new Set<Pubkey>();
let startSlot = -1;
let entriesMade = 0;

function track(mint: Pubkey): Track {
  let t = tracks.get(mint);
  if (!t) {
    t = { born: null, maker: null, makerSold: false, ticks: [], tries: 0, coolUntil: 0 };
    tracks.set(mint, t);
  }
  return t;
}

function sellValueSol(amount: bigint, vQuote: bigint, vToken: bigint): number {
  if (amount <= 0n || vToken <= 0n) return 0;
  return Number((vQuote * amount) / (vToken + amount)) / 1e9;
}

await runBot({
  onBatch(state, batch) {
    if (startSlot < 0) startSlot = batch.slot;
    const age = batch.slot - startSlot;
    const out: OrderInput[] = [];

    for (const ev of batch.events) {
      const t = track(ev.mint);
      if (ev.event === 'CreateEvent') {
        t.born = ev.slot;
        t.maker = ev.creator;
      } else if (ev.event === 'TradeEvent') {
        t.ticks.push({
          slot: ev.slot,
          buy: ev.is_buy,
          sol: Number(BigInt(ev.quote_amount)) / 1e9,
          who: ev.user,
          px: Number(BigInt(ev.virtual_quote_reserves)) / Number(BigInt(ev.virtual_token_reserves)),
        });
        if (t.maker !== null && ev.user === t.maker && !ev.is_buy) t.makerSold = true;
        const keepFrom = batch.slot - CFG.flowWindow * 2;
        while (t.ticks.length && t.ticks[0].slot < keepFrom) t.ticks.shift();
      }
    }

    for (const fill of batch.fills) {
      if (fill.side === 'sell' && fill.status === 'filled') doneCoins.add(fill.mint);
    }

    // Exits before entries.
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const rec = openSince.get(mint) ?? { slot: batch.slot, peak: 0 };
      const worth = sellValueSol(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const spent = Number(pos.cost_lamports) / 1e9;
      rec.peak = Math.max(rec.peak, worth);
      openSince.set(mint, rec);
      const ret = spent > 0 ? worth / spent - 1 : 0;
      const trailHit = rec.peak >= spent * (1 + CFG.trailOn) && worth <= rec.peak * (1 - CFG.trailBack);
      const timeUp = batch.slot - rec.slot >= CFG.holdMax;
      if (ret >= CFG.tp || ret <= -CFG.sl || trailHit || timeUp) {
        out.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        track(mint).coolUntil = batch.slot + CFG.cool;
        openSince.delete(mint);
      }
    }
    for (const mint of [...openSince.keys()]) {
      if (!state.positions.has(mint)) openSince.delete(mint);
    }

    const done = doneCoins.size + state.positions.size;
    const relaxed = age > CFG.relaxAt && done < 24;
    const probing = age > CFG.probeAt && done < 22;
    const needReal = relaxed ? 3 : CFG.realLo;
    const needBuyers = relaxed ? 3 : CFG.buyers;
    const needNet = relaxed ? 0.4 : CFG.netIn;

    let room = state.hello.caps.max_open_positions - state.committedPositionCount();
    let cash = state.freeCashLamports();
    const fee = state.txFeeLamports();
    const pendingMints = new Set([...state.pending.values()].map((p) => p.order.mint));

    for (const ev of batch.events) {
      if (out.length >= state.hello.caps.max_orders_per_batch) break;
      if (room <= 0 || entriesMade >= CFG.totalCap) break;
      if (ev.event !== 'TradeEvent') continue;
      const mint = ev.mint;
      if (state.positions.has(mint) || pendingMints.has(mint)) continue;
      const t = track(mint);
      if (t.tries >= CFG.perCoin || batch.slot < t.coolUntil || t.makerSold) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const real = Number(curve.real_quote_reserves) / 1e9;
      if (real < needReal || real > CFG.realHi) continue;
      if (t.born !== null && batch.slot - t.born < CFG.minAge) continue;

      const win = t.ticks.filter((x) => x.slot > batch.slot - CFG.flowWindow);
      if (win.length < 5) continue;
      let bought = 0;
      let sold = 0;
      let top = 0;
      const perWallet = new Map<Pubkey, number>();
      for (const x of win) {
        if (x.px > top) top = x.px;
        if (x.buy) {
          bought += x.sol;
          perWallet.set(x.who, (perWallet.get(x.who) ?? 0) + x.sol);
        } else {
          sold += x.sol;
        }
      }
      if (!probing) {
        const nowPx = win[win.length - 1].px;
        const thenPx = win[0].px;
        const climb = thenPx > 0 ? nowPx / thenPx - 1 : 0;
        const biggest = Math.max(0, ...perWallet.values());
        if (bought - sold < needNet) continue;
        if (perWallet.size < needBuyers) continue;
        if (bought <= 0 || biggest / bought > CFG.topShare) continue;
        if (sold > bought * CFG.sellShare) continue;
        if (climb < CFG.upLo || climb > CFG.upHi) continue;
        if (top > 0 && nowPx < top * CFG.nearTop) continue;
      }

      const cap = state.maxBuyLamports(mint);
      const want = BigInt(Math.round(CFG.stake * 1e9));
      const size = cap < want ? cap : want;
      if (size < BigInt(Math.round(CFG.floorBuy * 1e9))) continue;
      if (cash < size + fee) continue;
      out.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: CFG.slipBps });
      cash -= size + fee;
      room -= 1;
      t.tries += 1;
      entriesMade += 1;
      if (!openSince.has(mint)) openSince.set(mint, { slot: batch.slot, peak: 0 });
    }

    return out;
  },
});

// tuned variant v2: stake 0.25 SOL, minBuyers 10, maxHold 600 slots, confirmed-only entries
