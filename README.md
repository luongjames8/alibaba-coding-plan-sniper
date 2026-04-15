# alibaba-coding-plan-sniper

A Playwright-based sniper for Alibaba Cloud's Model Studio Coding Plan Pro
flash-restock at midnight Taipei (UTC+8). Stock is limited to ~2 units per day
and sells out within seconds. This bot reverse-engineers the `common-buy-intl`
checkout flow, captures real request bodies, and fires concurrent
`createOrder.json` requests at exactly T-0.

**This is a research / personal-use project.** Read the warnings at the bottom
before running it.

## What it does

1. **`capture.mjs`** — opens a real Chromium with a persistent profile, lets you
   log in to Alibaba Cloud once, then records the exact request bodies the
   coding-plan page sends (`checkInventoryDetail.json`, `getPrice.json`,
   `getCommodity.json`). Saves them to `captured.json` so the sniper can replay
   them later with fresh tokens.
2. **`sniper.mjs`** — reads `captured.json`, pre-warms the session, syncs
   server time via the `restockingTimeStamp` field returned in
   `checkInventoryDetail`, and at exact T-0 fires N parallel
   `createOrder.json` requests from inside the warm Chromium page context (so
   TLS fingerprint, cookies, and CSRF all match a real browser). On success it
   navigates to the payment page and you solve the captcha + confirm payment
   manually.

## Setup

Requires Node.js 20+ and Chromium (installed by Playwright).

```bash
git clone https://github.com/luongjames8/alibaba-coding-plan-sniper.git
cd alibaba-coding-plan-sniper
npm install
npx playwright install chromium
cp .env.example .env
# (edit .env if you want to change defaults)
```

## Usage

### Step 1 — Capture (one-time)

```bash
node capture.mjs
```

A Chromium window opens. Log in to Alibaba Cloud. Once the coding-plan page
loads, **click the "Auto-renewal" tab** within ~8 seconds (this records the
auto-renewal body shape). The script auto-detects the session, waits for the
initial API calls to settle, and writes `captured.json`.

You only need to re-run this if your session expires (every few weeks) or if
Alibaba changes the page structure.

### Step 2 — Smoke test (recommended)

Verify the fire path works against the (currently sold-out) target before the
real drop:

```bash
node sniper.mjs --fake-t0=15 --fire-sold-out --burst=5
```

This fires 5 real `createOrder` requests 15 seconds from now. Expected result:
all 5 return `OutOfStock`. If you see `WINNER` (impossible because stock is 0),
something is very wrong.

### Step 3 — The real run

About 5 minutes before midnight Taipei (`23:55` local TW time):

```bash
node sniper.mjs --real --auto-renew --burst=10 --burst-stagger=0
```

The sniper will:
- Pre-warm the browser session
- Idle until T-60s
- Re-verify the session at T-120s (audio alarm if invalid)
- Stop H2 keepalive at T-5s and prefetch a fresh CSRF token
- At exact T-0, fire 10 parallel `createOrder.json` requests
- Race for the first winner, navigate to the payment page, audio alert
- Write `orphans.txt` if multiple succeed (cancel extras manually within Alibaba's order-cancel window)

Then you solve any captcha and confirm payment in the visible browser window.

## CLI flags

| Flag | Default (.env) | Meaning |
|---|---|---|
| `--real` | — | Production mode (waits for real midnight Taipei) |
| `--fake-t0=N` | — | Override T-0 to "now + N seconds" (testing) |
| `--dry-run` | — | Poll but never fire (verify the path) |
| `--fire-sold-out` | — | Actually fire `createOrder` even out-of-stock (smoke test) |
| `--burst=N` | `DEFAULT_BURST=10` | Number of parallel `createOrder` requests |
| `--burst-stagger=N` | `DEFAULT_STAGGER_MS=0` | ms between successive burst fires |
| `--auto-renew` | `DEFAULT_AUTO_RENEW=true` | Buy the auto-renewal plan instead of one-time |
| `--burst-test=N` | — | Diagnostic: fire N parallel `createOrder` immediately and exit |

## Architecture / how it works

**Polling vs direct fire**: Earlier research confirmed Alibaba's published
seckill pattern: inventory is gated by an atomic Redis Lua DECR on request
arrival. There is no benefit to detecting stock client-side first — the
research suggests pre-firing is rejected before reaching the DECR. This sniper
fires at exact T-0 (the server's own `restockingTimeStamp`) without waiting for
a poll to confirm availability.

**Burst-fire**: instead of one shot, it fires N concurrent `createOrder`
requests with unique `orderIndex` values (0, 1, 2, ...) so the server-side
risk engine doesn't dedupe them as identical-body replays. The first to win
the Redis DECR is the winner.

**Why not raw Node `undici` instead of in-page `fetch`?** Aliyun's risk engine
inspects TLS fingerprint (JA3/JA4). Firing from inside Chromium ensures the
request looks identical to a real browser, which matters more than the ~10ms
overhead of CDP.

**Why not pre-fire?** Public sources (Alibaba Cloud Tair best-practice docs,
Tmall seckill architecture writeups) describe a `goodsId_start` flag at the
edge — requests that arrive before the flag flips are rejected immediately.
We tested anyway and pre-firing returned the same `OutOfStock` errors.

**The 2-second latency floor**: every `createOrder` response takes ~1500-2000ms
even for fast `OutOfStock` rejections. This appears to be downstream
synchronous work (risk engine, currency conversion, agreement validation) on
the reject path. Not artificial.

## Configuration

All configurable values live in `.env`. See `.env.example` for documentation.

| Variable | Default | What |
|---|---|---|
| `TARGET_URL` | coding-plan page | Product to snipe |
| `PROFILE_DIR` | `./profile` | Persistent Chromium profile |
| `LOGS_DIR` | `./logs` | JSONL run logs |
| `CAPTURED_PATH` | `./captured.json` | Captured request body shape |
| `DEFAULT_BURST` | `10` | Default parallel request count |
| `DEFAULT_STAGGER_MS` | `0` | Default ms between fires |
| `DEFAULT_AUTO_RENEW` | `true` | Default to auto-renewal plan |
| `LOGIN_TIMEOUT_MS` | `900000` | How long to wait for manual login |

## Logs

Every run writes a JSONL log to `logs/<timestamp>.jsonl`. Useful events:

- `start` — mode, T-0, configuration shape
- `poll` — every inventory poll with latency + parsed inventory state
- `clock_sample` — server time offset measurements
- `keepalive_*` — H2 connection health
- `burst_fire_start` / `burst_fire_response` / `burst_fire_summary` — every shot
- `burst_fire_winner` — which order won, orderId, redirectUrl
- `burst_fire_orphans` — orderIds of extra successful orders that need manual cancellation

Logs contain session-tied data (orderIds, requestIds, response bodies). They
are gitignored by default.

## Limitations

1. **Auto-renewal plan**: even when `--auto-renew` is set, the resulting
   order has been observed to come through as a one-time prepaid plan, not
   subscription. The `autoRenew: true` field in the captured body alone may
   not be sufficient. There may be additional fields (`chargeType`,
   `pricingCycle`) that change when the user clicks the Auto-renewal tab in
   the real browser. The Auto-renewal tab click failed with "failed to fetch"
   during capture, so this hasn't been fully reverse-engineered.
   **Workaround**: secure the plan with `--auto-renew`, then enable auto-renew
   from the Alibaba Cloud billing console after purchase if the plan supports it.

2. **Geographic latency**: from Taiwan, RTT to `buy-api.alibabacloud.com` is
   ~75ms. Bots running inside Alibaba Cloud's Singapore/HK regions have ~5ms
   RTT. With only 2 units released per day, the win condition is essentially
   "be the first 2 packets to reach the Redis DECR." This sniper has won
   from Taiwan but the odds increase substantially with a co-located VPS.

3. **Stock count**: tested against ~2 units/day. Higher stock counts are
   easier; lower (1 unit/day) is brutally hard.

4. **No HTTP/2 stream pre-flighting**: this script doesn't pre-serialize the
   request body or pre-open H2 streams. Both are theoretical wins of ~10-30ms
   that haven't been implemented.

## Warnings

- **This violates Alibaba Cloud's Terms of Service**. Automated purchasing
  is explicitly prohibited. Account suspension is a real risk. Use an account
  you're willing to lose.
- **No refunds on the Coding Plan**. If the bot wins, you own the plan. Cancel
  any orphan orders within the Alibaba Cloud unpaid-order expiry window.
- **The author is not responsible** for charges, account loss, banned
  payment methods, or any other consequence of running this bot.
- **Test mode (`--fire-sold-out`) sends real createOrder requests** to
  Alibaba's servers. They are rejected because stock is 0, but they still
  count as activity on your account. Don't run smoke tests excessively.

## License

MIT — see [LICENSE](LICENSE).

## Contributing

PRs welcome, especially for:
- Auto-renewal plan body shape (the actual fields that flip when the
  Auto-renewal tab is clicked)
- Singapore/HK VPS deployment guide
- Pre-flighted H2 stream support
- Better captcha solving integration (currently manual)
