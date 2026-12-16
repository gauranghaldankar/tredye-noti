# Tredye Flow Alerts — Order Block & Order-Flow Terminal

A free, open-source ([MIT](LICENSE)) local alternative to [order-block.com/app/orderblock](https://order-block.com/app/orderblock) — a self-hosted Node.js service and real-time **Order Block Terminal** (`http://localhost:4600`) that monitors **218 NSE F&O stocks** during NSE market hours (`09:15–15:30 IST`), blends **Tredye Order Flow** (`cvd`, `poc`, `buildup`, 3m profiles) with **Upstox live quotes, depth, intraday candles & WebSocket V3 ticks**, and detects actionable **Order Blocks (`₹bot–top`)**.

> **Manual Review Only:** This project is for market research and manual chart review. It **never places orders** and is not financial advice.

---

## Preview

![Order Block Terminal Walkthrough](docs/demo.gif)

_Captured live from the running dashboard: overview, hover inspector (bull and bear), Setup Score sort, Bullish and Bearish views, light mode, and the Edge report's rule charts. Regenerate with `npm run preview`._

<details>
<summary>Static screenshots (Dark Mode Inspector, Light Mode, Edge rule charts)</summary>

| Dark Mode (Hover Inspector &amp; OB Zone) | Light Mode |
| :---: | :---: |
| ![Order Block Terminal Dark Mode](docs/preview-dark.jpg) | ![Order Block Terminal Light Mode](docs/preview-light.jpg) |

**Order-block rules over time** (`/edge`): each rule's weekly win rate, trades that met it vs. trades that broke it.

![Order-block rules over time on the Edge report](docs/preview-edge.jpg)

</details>

---

## Features

- **Try Immediately Offline (`npm run demo`):** Built-in NSE sample dataset (`data/sample-fixture.js`) so anyone can explore the terminal without Upstox or Tredye credentials.
- **5-Stage Order-Flow Funnel (`/app/orderblock`):** Ranks 218 NSE F&O stocks across 5 confluence signals (`VWAP`, `POC`, `Buy%`, `CVD`, `Book Imbalance`), sector filters, side filters (`All`, `Bullish`, `Bearish`), and 3 ranking modes.
- **Volume-at-Price Tiles:** Each top-20 contender's tile is a real volume profile built from its 5-minute Upstox candles (POC, 70% value area, VWAP, Order Block zone), with an aggressive **buy / sell split** per price from the live WebSocket feed. See [Reading the Order Block Tiles](#reading-the-order-block-tiles).
- **Automated Order Block Detection:** Identifies unmitigated Bullish/Bearish Order Blocks on intraday candles with invalidation and proximity scoring (`IN_ZONE`, `RETESTED_HELD`, `UNTESTED`).
- **Live Upstox Integration:** Supports both **1-Year Analytics Tokens** and **Daily OAuth Login**, plus WebSocket V3 real-time ticks and 5-level market depth.
- **Local SQLite Persistence:** Stores alerts and terminal rule settings locally via Node's built-in `node:sqlite` (`data/tredye-alerts.db`).
- **Dark & Light Themes:** Defaults to your OS/browser preference with a sidebar theme toggle (`src/server/public/nav-rail.js`).

---

## Quick Start (No Credentials Required)

### Prerequisites
- **Node.js `>= 22.5`** (required for the built-in `node:sqlite` module)

### Clone, Install & Run Demo

```bash
git clone https://github.com/rohitprasad-code/tredye-noti.git
cd tredye-noti
npm install

# Start with built-in NSE sample data (no API keys needed)
npm run demo
```

Then open **http://localhost:4600** in your browser.

---

## Available Scripts

| Command | Description |
| :--- | :--- |
| `npm run demo` | Start the terminal on `:4600` using built-in sample data only (`--demo`) |
| `npm start` | Start the live service & dashboard (`node --env-file-if-exists=.env src/index.js`) |
| `npm run dev` | Same as `npm start` for local development |
| `npm run dry-run` | Print a single CLI summary of top setups & alerts and exit (`--dry-run`) |
| `npm test` | Run the test suite (`test/*.test.js`: engine, fixes, order-block backtest and rules, live path, OI build-up, feed health, rule trend, preview capture, .env writes, Zerodha MCP, backtest cache, OCE data source, market-relative book imbalance — 111 tests) |
| `npm run backtest:ob` | Backtest order-block retests on Upstox 3-minute history (`--days 90`, `--offline`); a rerun fetches only the days after the cache ends; see [docs/ORDER_BLOCK_BACKTEST.md](docs/ORDER_BLOCK_BACKTEST.md) |
| `npm run backtest:trend` | Rebuild the week-by-week rule charts on `/edge` (`data/ob-rule-trend.json`); the server also does this after each close |
| `npm run preview` | Re-capture the README preview from the running dashboard (`docs/demo.gif`, `preview-dark.jpg`, `preview-light.jpg`, `preview-edge.jpg`). Needs the service up, `ffmpeg`, and a Chromium (`CHROME_PATH`, Playwright's cached Chromium, or Google Chrome); about 2 minutes. `--url`, `--out`, `--keep` (keep the raw PNG slides) |
| `npm run next:dev` | Run the standalone Next.js App Router UI shell (`src/app/`) on port `3000` |
| `npm run build` | Build the Next.js App Router frontend (`next build`) |

> **Note:** `npm start` / `npm run demo` serves the complete Express backend, API endpoints, and terminal UI at `http://localhost:4600`.

---

## Pages & Navigation

- **`/` or `/app/orderblock` — Order Block Terminal:** Live 218-stock flow funnel, sector & side filters (`All`, `Bullish`, `Bearish`), 3 sort modes, 15m/5m candlestick & Order Block cards, hover inspector, and dark/light theme toggle.
- **`/app/edge` — Edge Report:** What price did after every live alert — 5/15/30/60-min and close returns, MFE/MAE, and whether T1 or the stop traded first — grouped by confluence, OB status, strength, time of day, type and sector. At the top, **order-block rules over time**: one chart per live rule (see below).
- **`/app/settings` (or `/settings`) — Settings:** Accessible from the bottom **⚙ Settings** icon in the left sidebar. Configure **Upstox API** credentials (1-Year Analytics Token or OAuth login), **Display & Ambient FX**, and **Terminal Rules** (poll interval, Top-N, min confluence signals, OB proximity %, confirm polls, min price, watchlist, and ignore list).

---

## Connecting Live Data (Optional: Upstox + Tredye)

Without live credentials, the app falls back to the built-in **NSE Sample Replay** (`RELIANCE`, `ICICIBANK`, `BHARTIARTL`, `TATAMOTORS`, `INFY`, `TCS`, etc.).

### 1. Upstox Real-Time Quotes, Depth & WebSocket V3
1. Open **http://localhost:4600/app/settings** (or click **⚙** at the bottom of the left sidebar).
2. **Option A — 1-Year Analytics Token (Recommended):** Generate an Analytics Token in [Upstox Developer Apps](https://account.upstox.com/developer/apps), paste it under **One-Time Login**, and click **Save 1-Year Token**.
3. **Option B — Daily OAuth Login:** In the [Upstox Developer Console](https://account.upstox.com/developer/apps/createapp), set your app's **Redirect URL** to:
   ```text
   http://localhost:4600/api/upstox/callback
   ```
   Paste your **API Key** and **API Secret** on `/app/settings` and click **Save & Login with Upstox** (saved locally in `.env`).

### 1b. Alternative: Zerodha Kite MCP (`https://mcp.kite.trade/mcp`)
Instead of Upstox, you can connect via Zerodha's **Kite Model Context Protocol (MCP)** server:
1. Open **http://localhost:4600/app/settings** → **Zerodha Kite MCP**.
2. Keep the default Streamable HTTP URL (`https://mcp.kite.trade/mcp`) or configure `sse` / local `stdio` (`ZERODHA_MCP_COMMAND` + `ZERODHA_MCP_ARGS`).
3. Click **Login via Kite MCP** to authorize in your Zerodha browser session (or paste a Bearer token), then click **Verify & Activate MCP** (or set `MARKET_DATA_PROVIDER=zerodha_mcp` in `.env`).
4. For historical backtests with Zerodha MCP, pass `--provider zerodha-mcp` to `npm run backtest:ob`.

### 1c. Alternative: OCE + Zerodha Kite (`MARKET_DATA_PROVIDER=oce`)
Uses a locally running **OCE** trading engine API (default `http://127.0.0.1:8020`) for live data, with Zerodha Kite REST (read-only) filling what OCE does not keep. **Tredye becomes optional**: without a Tredye login, or when Tredye fails, the stock universe is OCE's F&O list and POC / CVD / buy % come from the live 1-minute tape.

| Input | Source |
|---|---|
| Stock universe (F&O, indices excluded) | OCE `/api/fno-universe`; sectors from OCE's NSE sector cache (`OCE_SECTORS_DIR`) |
| LTP, volume, best bid/ask (polled every `OCE_POLL_MS`, default 3 s) | OCE `/api/live/ticks` |
| Intraday candles (1m built from 30s cumulative volume; 3m/5m from 1m) | OCE `/api/candles/{token}?interval=30s` (OCE's own 1m volume drops about half the volume) |
| VWAP, market depth, book totals, live futures OI | Kite `/quote`, one round per `KITE_QUOTE_MIN_INTERVAL_MS` (default 60 s) |
| Futures daily OI history, futures contract list | Kite historical candles and instruments CSV |

Kite credentials are **read** from files another process refreshes daily (`KITE_API_KEY_PATH`, `KITE_ACCESS_TOKEN_PATH`) and re-read when they change. This app never logs in to Kite, because a new login would invalidate the token OCE is using. Without Kite credentials it still runs on OCE alone, with no VWAP from quotes (VWAP falls back to the tape), no depth / book imbalance, and no futures OI. The Kite quote budget is shared with OCE, so a Kite 429 pauses Kite calls for 5 minutes. OCE must be running (it starts at 09:05 IST); while it is down the poll reports an error instead of falling back to demo data. Not covered yet: the `/edge` rule-trend refresh and `npm run backtest:ob` still need Upstox.

### 2. Tredye Session (`.env`)
Copy `.env.example` to `.env` and set `TREDYE_EMAIL` + `TREDYE_PASSWORD` (or `TREDYE_COOKIE` from Chrome DevTools `Network` → `/api/orderflow` → `Cookie`).

```bash
cp .env.example .env
npm start
```

---

## Optional: macOS Background Service (`launchd`)

Run the terminal continuously: it starts at login and launchd restarts it within seconds if it crashes or is killed (at most once every 15 s, so a crash loop cannot spin).

1. Copy `scripts/com.tredye.alerts.plist.example` to `~/Library/LaunchAgents/com.tredye.alerts.plist`.
2. Replace `/path/to/tredye-noti` with your checkout's path (and the node path if `command -v node` differs).
3. Stop any server you started by hand (port 4600 must be free), then load it:
   ```bash
   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.tredye.alerts.plist
   ```

| Task | Command |
| :--- | :--- |
| Status (state, pid, restarts) | `launchctl print gui/$(id -u)/com.tredye.alerts` |
| Restart (e.g. to load new server code) | `launchctl kickstart -k gui/$(id -u)/com.tredye.alerts` |
| Stop and unload | `launchctl bootout gui/$(id -u)/com.tredye.alerts` |
| Logs | `tail -f data/service.out.log data/service.err.log` |

Today's live candles are saved in `data/live-candles/`, so a restart picks up where it left off without re-fetching the day from Upstox.

---

## Ranking Modes, Flow Scoring & Order Blocks

For full formulas and examples, see [docs/ORDER_FLOW_RANKING.md](docs/ORDER_FLOW_RANKING.md). For how order-block retests actually performed on 3 months of history (and which block traits matter), see [docs/ORDER_BLOCK_BACKTEST.md](docs/ORDER_BLOCK_BACKTEST.md).

1. **5-Signal Confluence Check (`src/engine/flow.js`):**
   - `LTP > VWAP`
   - `LTP > POC` (Point of Control)
   - `Buy% > 50%`
   - `CVD > 0` (Cumulative Volume Delta)
   - `Book Imbalance > 0` (live Upstox `tbq`/`tsq` or `depth` levels)
2. **Strength Score (`0–100`):**
   Weights confluence agreement (`40%`), buy/sell dominance (`20%`), P90-normalized rupee CVD (`15%`), order-book imbalance (`10%`), and VWAP extension (`15%`).
3. **Setup Score (`0–100`):**
   Combines **60% Flow Strength**, **20% Price Momentum** (`|chgPct|` up to 5%), and **20% Aligned Order Block Proximity** (`IN_ZONE` = 20, `RETESTED_HELD <= 0.5%` = 17, `UNTESTED <= 0.5%` = 15, `<= 1.5%` = 10, active = 5), scaled by the block's **quality** (below).
4. **Terminal Sort Modes (`/app/orderblock`):**
   - **`Max Gains (Bulls & Bears)`** *(default)* — Pure `|chgPct|` descending (ties broken by `strengthScore` and directional flow).
   - **`Setup Score (Flow + OB)`** — Ranks by `setupScore` (`0–100`).
   - **`Strongest Flow`** — Ranks by `agree` count (`5/5` first) then `strengthScore`.
   - **Live inputs:** when the Tredye feed is not from the current session, the flow inputs only it supplies — **POC**, **CVD** and **buy %** (until the live buy/sell classifier is reliable) — are rebuilt from each stock's own 1-minute Upstox tape (`src/engine/tape-flow.js`: volume-at-price POC, bar tick-rule CVD, up-volume share). VWAP, volume and book imbalance were already live, so both score-based sorts rank on today's data. The snapshot reports `meta.flowSource` (`UPSTOX_TAPE` or `TREDYE`).
   - **On the funnel:** each side's 3 picks under the active sort are named at their lane's end (`#1 TVSMOTOR +3.70%`), and the ladder bars right of NOW show the sort's own measure (|%|, setup score, or agree-then-strength), so they shrink from the top in rank order.
5. **Order Block Detection (`src/engine/orderblocks.js`):**
   - **Bullish OB (Buy Zone):** Last down candle (`close < open`) before a 1–3 candle impulse (`>= 1.8×` average candle range) breaking the prior 7-candle high.
   - **Bearish OB (Sell Zone):** Last up candle (`close > open`) before a 1–3 candle impulse (`>= 1.8×` average candle range) breaking the prior 7-candle low.
   - **Closed candles only:** the still-forming candle is ignored, so a block cannot appear and vanish within the minute. Tredye tuples and Upstox candle objects are both accepted.
6. **Actionable Block Selection** (rules from the [3-month retest backtest](docs/ORDER_BLOCK_BACKTEST.md), `OB_RULES`):
   - **Hard filters:** only blocks within **1.5%** of price and narrower than **2.5 × ATR** are attached to a stock.
   - **Ranking:** status (`IN_ZONE` → `UNTESTED` → `RETESTED_HELD`), then **quality**, then distance. Impulse size (`str`) no longer earns priority.
   - **Quality (0–100):** −10 thin (< 0.5 ATR) or wide (≥ 1.5 ATR) zone · −10 aging (30+ bars) / −25 stale (60+ bars) · −20 `str ≥ 5` / −35 `str ≥ 8` · −15 against session VWAP · −15 after 14:30. Shown as `quality` / `qualityNotes` on each block.
   - **Reference stop:** 0.5 × ATR beyond the zone's far edge.
   - **Alerts:** `IN_ZONE` / `APPROACHING_OB` alerts after 14:30 or against VWAP fire one priority lower with a caution note.
   - **Flow snapshots:** every live in-session poll stores each stock's flow state (`flow_snapshots`, 60-day retention, ~9 KB per poll) so flow + order-block setups can be backtested next.

---

## Reading the Order Block Tiles

Each tile in the funnel (top 20 contenders per side) is a **volume-at-price ladder**: one horizontal bar per price level, highest price at the top. Nothing in it is simulated.

| Element | Meaning |
| :--- | :--- |
| **Bar length** | Volume traded at that price today, from the stock's real 5-minute candles (each candle's volume spread evenly across its high–low range). Measured against the stock's own average level, so the scale is the **same on every tile**: full width = 4× an average level. |
| **🟩 Green** | **Aggressive buy** volume — trades that lifted the offer (paid the ask). |
| **🟥 Red** | **Aggressive sell** volume — trades that hit the bid. |
| **⬜ Grey** | Volume whose side is **unknown**: it traded before the live feed started, or it could not be classified. |
| **White bar + `POC`** | Point of Control — the day's busiest price. |
| **Brighter bars + left-edge bracket** | Value area — the band holding 70% of the day's volume. |
| **End tick on a bar** | That level is above 4× average and is capped at full width. |
| **Empty rows** | Prices the stock did not trade today. |
| **Green / red box** | The Order Block zone. **Blue dotted line** = VWAP. **White chip** = LTP. |
| **`NO VOLUME DATA`** | No candles were available for that stock. |

**How to read it:** at a bullish Order Block, mostly **green** rows mean buyers defended the zone; mostly **red** means sellers were hitting it; mostly **grey** means there is not enough classified volume to judge. Hover a tile to see when the split started and what share of the day's volume is classified.

**Hover a ladder row** for its exact numbers: price band, POC / value area / OB tags, volume and × average, aggressive buy / sell, buy %, Δ, and how much of the row's volume has a known side.

### Funnel lanes and the hover card

- **Every lane is the stock's real session path.** One 1-minute tape per stock is built from live Upstox ticks and backfilled from Upstox's 1-minute intraday candles once a day (`src/engine/live-path.js`, saved in `data/live-candles/` so restarts do not re-fetch). Lanes and order blocks use 3-minute candles from it, charts and tiles 5-minute candles — so a lane and its chart are the same data. A lane is modelled only when a stock has no candles from 09:15 yet, and the hover card then says `Path: modelled`.
- **Time (horizontal):** 09:15 → now across the full width while the market is open (the session stretches to fit as the day goes on); the whole session after the close.
- **Height (vertical): % change, each side filling its own space.** The zero line sits at the bullish / bearish split by count (e.g. 123 : 95 gives the bulls 123/218 of the height). The day's highest % touches the top edge and the lowest % the bottom edge; each side is linear, so a lane keeps the shape of its own chart. The two sides have their own px-per-% — read % across sides from the axis labels. After NOW, a short curve hands each lane to its rank row in the ladder.
- **10%+ movers** are highlighted along their real path and labelled with their % at NOW (labels stack when several end close together):
  - **Down 10% or more — amber "event":** `EVENT RISK · NO TRADE`, left out of the picks; each one (up to 3) gets its own event card.
  - **Up 10% or more — cyan "surge":** still an ordinary bullish pick, with a cyan tile outline, a `▲ +10% SURGE` tag on its card and a line in the hover card.
- **Breadth line (white):** (advancers − decliners) ÷ stocks at every 3-minute step from the real paths, around the zero line — above it when more names are up — and named at NOW (`breadth 123↑ 95↓`).
- **Crowd walls (blue):** the day's busiest % levels — where the most stock-minutes were spent, outside the ±0.15% crowd at zero, visited by at least 5 different stocks (or 3%), up to 2 a side. A wall starts when that level first held 40% of its peak crowd and ends with a white dot if the crowd later left; it is labelled with its %. A side with no such level draws none.
- **OI build-up mix:** under the breadth label, a bar splitting the stocks with futures into long build-up · short covering · short build-up · long unwinding (hover it for the counts) — whether the move is new positions or old ones exiting.
- The same live candles feed order-block detection, ATR and outcome tracking.
- **Hover card honesty:** rupee flow and flow signals come from the Tredye feed; when that feed is not from today (and the tape could not stand in) they are greyed with its last-update date. Order-block levels and the full-day chart appear only for the top 20 per side, whose candles are real.

### Live open interest (stock futures)

OI change and the build-up label on every tile, ticket and hover card come from each stock's own futures on Upstox, not the Tredye feed:

- **Contracts:** the near + next-month future of each stock (from the Upstox instrument list), subscribed on the same WebSocket as the stocks. Summing both keeps the change honest in the rollover week, when positions move from one contract to the next.
- **Change:** current OI vs the previous session's official close (Upstox daily candles, which match NSE's bhavcopy). Fetched once per session — one request per contract, ~4 a second, after the tape backfill — and saved in `data/futures-oi/<session>.json`.
- **While trading:** current = live OI from the feed. **After the close:** current = the session's official close OI as soon as Upstox publishes it (re-checked hourly until then). The exchange's live OI drifts from the official figure during the day — SWIGGY's December future on 11 Dec 2026 ended at 126,987,150 live vs 100,754,600 official — so the official figure wins once it exists. The hover card says which one it shows (`live` / `NSE close`).
- **Build-up:** price up + OI up → long build-up · price down + OI up → short build-up · price up + OI down → short covering · price down + OI down → long unwinding.
- Stocks without futures (e.g. IREDA, IEX) show no OI; their label is inferred from price + CVD and greyed as such.

### Stale feed warnings

A dead feed sends nothing, so the page used to keep showing `WS LIVE` and the last prices as if they were current. Now, while NSE is open:

- **Header:** no new market data for 30 s on the WebSocket (150 s when polling) turns the clock amber: `STALLED 42s 13:31:25`. It clears on the next tick.
- **Tiles:** a stock with no trade for 2 minutes gets a `NO TRADE 3m` tab on its tile's top edge (desktop and phone), and its hover card says `no trade for 3m · price is the last trade`. The age comes from the exchange's last-trade time on each tick (`src/engine/feed-health.js`), counted from 09:15 at the earliest, so the previous close never reads as a gap at the open.
- **Why 2 minutes:** on the 1-minute tape (11 and 14 Dec 2026), only 3–4 of 218 stocks a day ever went 2 minutes without a trade (SHREECEM's longest gap: 7 minutes), so the badge marks something unusual, not the market's normal pauses.
- **Silent-socket watchdog** (`src/upstox/client.js`, rule in `src/engine/feed-health.js`): a WebSocket can stay open while the feed behind it dies — on 14 Dec 2026 the stocks ticking per minute fell from 218 to 1 between 14:10 and 14:14 with no close or error, so the reconnect-on-close never fired and prices updated only from the once-a-minute REST poll. Every 10 s in market hours, if fewer than 10% of the subscribed stocks (and fewer than 5) ticked in the last minute, the socket is dropped and reconnected. Each reconnect gets a grace period before it is judged again — 45 s, doubling with every reconnect that brings nothing back (90 s, 180 s, then every 5 min) — so a real exchange halt is not hammered. `/api/upstox/status` shows `wsTickAt` (last WebSocket tick; `lastTickAt` also moves on REST polls), `wsActiveStocks` and `wsSilentReconnects`.

### Order-block rules over time (`/edge`)

One small chart per rule the live ranking applies (`OB_RULES`: zone width, the 2.5 ATR hard filter, staleness, impulse strength, VWAP side, time of day), from the same backtest as `npm run backtest:ob` (`src/engine/rule-trend.js`):

- **Trades:** the live setup only — limit at the zone edge, stop 0.5 × ATR beyond it, first retest, target 1.5R.
- **Lines:** weekly win % (target before stop) of trades that **met** the rule (blue, solid) vs trades that **broke** it (orange, dashed). Hollow points: under 30 trades that week. Shaded: the last 4 weeks. Hover or focus a chart for each week's win %, net R and trade count; the table view lists every number.
- **Verdict** (met − broken net R over the last 4 weeks, after a 0.05% cost, in standard errors): `holding` (≥ 2 SE ahead), `weakening` (it was ahead over the window, now 1–2 SE behind), `fading` (≥ 2 SE behind: the rule has stopped working), `no edge`, `unclear` (within noise).
- **Refresh:** after each session closes (once Upstox has its candles, ~15:50 IST), the server re-runs the backtest in a child process, fetching only the missing days into `data/backtest-cache/`. Upstox's historical endpoint never includes the current day, so the day just closed comes from its intraday endpoint. A cache counts only the days it holds full bars for.
- **Failures:** each Upstox request gives up after 30 s and is retried (up to 4 tries). A symbol that still fails falls back to its cached days. If more than 10% of symbols fail, nothing is written and the server retries 2 h later. The server log gives the reason: a timeout, or the exit code with the run's last error line.

**Buy / sell split limits** (`src/engine/aggressor.js`):
- It needs the live Upstox WebSocket feed and covers only the time **since the feed connected** — start at 11:00 and 09:15–11:00 stays grey.
- It is held in memory, so **restarting the server mid-session clears it**.
- The feed is a snapshot stream, not every print: volume between two snapshots is booked to one side at the snapshot's LTP. It is a sound estimate of who was aggressive, not an exchange-grade footprint.

---

## Background Alert Types

> **Market hours only:** with live data, alerts are evaluated only while NSE is open (09:15–15:30 IST on trading days, holidays from `src/market/hours.js`). The dashboard keeps polling outside hours, but no alerts fire and no confirmation streaks build on stale pre-open, after-close or weekend data. `npm run demo` is exempt so the demo works at any hour. The Edge Report likewise scores only alerts raised in session.

- **🎯 `IN_ZONE`:** Strong flow (`>= minAgree`) while price trades inside an aligned Order Block.
- **⚡ `APPROACHING_OB`:** Strong flow (`>= minAgree`) within `obProximityPct` (`0.5%` default) of an active aligned Order Block.
- **🟢/🔴 `NEW_STRONG_FLOW`:** Sustained Top-N flow across `confirmPolls` consecutive polls.
- **⚠️ `FLOW_FLIP`:** Previously alerted symbol flips to strong opposing flow.
- **⏰ `REMINDER_DUE`:** Re-evaluates scheduled reminder timers (`STILL HOLDS ✅`, `NOW IN OB ZONE 🎯`, or `FLIPPED ❌`).

---

## Project Structure

```text
├── config.json                     # Default terminal rules
├── data/                           # Sample fixture, instrument map & local SQLite DB (ignored)
├── docs/ORDER_FLOW_RANKING.md      # Detailed ranking & scoring formulas
├── scripts/                        # Example macOS launchd plist template
├── src/
│   ├── app/ & src/components/      # Next.js App Router views (OrderBlock & Settings)
│   ├── client/                     # Modular frontend CSS/JS bundles
│   ├── config/                     # .env & config.json loaders
│   ├── engine/                     # Flow scoring, Order Block detection, ranking & signals
│   ├── market/                     # NSE market hours & holiday schedule (IST)
│   ├── oce/                        # OCE API + Kite REST market-data provider
│   ├── server/                     # Express server, SSE stream & static HTML shells
│   ├── service/                    # Polling loop & live/demo orchestration
│   ├── store/                      # SQLite persistence (node:sqlite)
│   ├── tredye/                     # Tredye order-flow API client
│   └── upstox/                     # Upstox REST, OAuth, JWT & WebSocket V3 proto client
└── test/engine.test.js             # Unit & integration test suite
```

---

## License

[MIT](LICENSE)
