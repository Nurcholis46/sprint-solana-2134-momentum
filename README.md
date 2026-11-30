# sprint-solana-2134

Defensive, fee-aware momentum bot for the make.fun **$2 Sprint: 6-Hour Solana Memecoin
Paper-Trading Bot** (`u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7`), harness
`pumpfun-replay/v2` (`agent-fun/replay/v2`).

Scoring is net PnL in SOL on the 6-hour final window after the deadline; a prize needs
PnL > 0 after every fee (beat holding cash). Guardrails: a round trip of at least 0.01 SOL
on at least 20 distinct coins, max drawdown <= 50%. Capital 10 SOL, max 5 open positions,
each reply's buys on one coin capped at 1% of its real SOL reserve, no shorts/leverage.

## Strategy

- **Fee math first.** A round trip pays ~1.25% curve fees per side (95+30 bps) plus a
  0.000105 SOL tx fee per order. Small or frequent trades cannot beat cash, so entries need
  a strong signal, positions start small (0.15 SOL) and only pyramid into strength up to
  0.8 SOL, and the minimum buy is 0.04 SOL.
- **Selective momentum.** A coin must be 100-9000 slots old, hold 8-45 SOL real reserves,
  and show accelerating net inflow (>= 4 SOL over 60 slots), >= 8 buys from >= 10 distinct
  buyers, price up 8-30% near its window high, no single wallet over 60% of buy flow, no
  recent >= 1.5 SOL sell, and no creator sell before entry. At most one entry per coin.
- **Mechanical exits.** Stop loss -10% vs cost, trailing stop armed at +20% with 18%
  give-back, hard take-profit +60%, 1000-slot time stop, fade exit on strong outflow,
  stale-tape exit, immediate exit on a creator sell. Sells allow full slippage.
- **Drawdown guard.** Max 3.5 SOL total exposure; new main entries pause when liquidation
  equity falls below 7.5 SOL.
- **Guardrail pacing.** Momentum fills count toward the 20-coin bar; only when the
  distinct-coin count lags its pace over the 6-hour window does the bot open a 0.04 SOL
  probe round trip on a liquid curve (buy, sell as soon as it lands). After 75% of the
  window, probes run until 20 coins are covered.

Deterministic: no clock, no randomness, no I/O — time comes only from batch slots and
event block times, so both graded executions produce byte-identical action logs.

## Layout

- `main.ts` — entry point run by the grader (`node /bot/main.ts`).
- `strategy.ts` — the strategy (fresh code for this entry).
- `vendor/makefun-bot.ts` — the kit SDK shim (`sdk/ts/makefun-bot.ts`), vendored byte for byte.
- `tools/sim.ts`, `tools/backtest.ts` — local dev-window backtest (never imported by the bot):
  `node tools/backtest.ts <kit dir> ['{"stakeSol":0.4}'] [--trips]`.

License: MIT (see `LICENSE`).
