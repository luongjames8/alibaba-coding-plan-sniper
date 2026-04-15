#!/usr/bin/env node
// sniper.mjs — Alibaba Cloud Model Studio Coding Plan Pro drop-snipe.
//
// Uses the REAL request bodies captured by capture.mjs. Polls checkInventoryDetail
// directly via fetch (not via reload), uses the server-provided restockingTimeStamp
// as ground truth for T-0, and fires createOrder the moment stock flips.
//
// Modes:
//   --dry-run            Full pre-warm + poll, but NEVER fires createOrder.
//   --fake-t0=<seconds>  Target T-0 is (now + N seconds). Overrides server.
//   --fire-sold-out      Fires createOrder once at T-0 even if out of stock.
//                        Expected: OutOfStock-style error → proves body/CSRF/auth.
//   --real               Production mode. Uses restockingTimeStamp from the server,
//                        or next 00:00 Asia/Taipei if unavailable.
//
// Prereq: node capture.mjs (writes captured.json)

import 'dotenv/config';
import { chromium } from 'playwright';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Configurable via .env (see .env.example). All defaults match the original sniper layout.
const PROFILE_DIR = process.env.PROFILE_DIR
  ? path.resolve(__dirname, process.env.PROFILE_DIR)
  : path.join(__dirname, 'profile');
const LOGS_DIR = process.env.LOGS_DIR
  ? path.resolve(__dirname, process.env.LOGS_DIR)
  : path.join(__dirname, 'logs');
const CAPTURED_PATH = process.env.CAPTURED_PATH
  ? path.resolve(__dirname, process.env.CAPTURED_PATH)
  : path.join(__dirname, 'captured.json');
const TARGET_URL = process.env.TARGET_URL || 'https://common-buy-intl.alibabacloud.com/coding-plan';
const DEFAULT_BURST = parseInt(process.env.DEFAULT_BURST || '10', 10);
const DEFAULT_STAGGER_MS = parseInt(process.env.DEFAULT_STAGGER_MS || '0', 10);
const DEFAULT_AUTO_RENEW = (process.env.DEFAULT_AUTO_RENEW || 'true').toLowerCase() === 'true';

// === CLI args ===
const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const val = (n) => {
  const m = argv.find(a => a.startsWith(n + '='));
  return m ? m.slice(n.length + 1) : null;
};
const MODE = {
  dryRun: flag('--dry-run'),
  fakeT0: val('--fake-t0') !== null ? parseInt(val('--fake-t0'), 10) : null,
  fireSoldOut: flag('--fire-sold-out'),
  real: flag('--real'),
  // --auto-renew enables auto-renew; default from .env (DEFAULT_AUTO_RENEW)
  autoRenew: flag('--auto-renew') || (DEFAULT_AUTO_RENEW && !flag('--no-auto-renew')),
  burstTest: val('--burst-test') !== null ? parseInt(val('--burst-test'), 10) : null,
  // --burst-stagger overrides .env DEFAULT_STAGGER_MS
  burstStagger: val('--burst-stagger') !== null ? parseInt(val('--burst-stagger'), 10) : DEFAULT_STAGGER_MS,
  // --burst overrides .env DEFAULT_BURST
  burst: val('--burst') !== null ? parseInt(val('--burst'), 10) : DEFAULT_BURST,
};
if (!MODE.dryRun && MODE.fakeT0 === null && !MODE.fireSoldOut && !MODE.real && MODE.burstTest === null) {
  console.error('Usage:');
  console.error('  node sniper.mjs --dry-run              (no fire, just poll)');
  console.error('  node sniper.mjs --fake-t0=N            (T-0 in N seconds)');
  console.error('  node sniper.mjs --fire-sold-out        (smoke test — fires for real)');
  console.error('  node sniper.mjs --fake-t0=10 --fire-sold-out   (fast smoke test)');
  console.error('  node sniper.mjs --real                 (production, midnight Taipei)');
  console.error('  node sniper.mjs --burst-test=N         (fire N parallel createOrder immediately and log)');
  console.error('');
  console.error('Optional flags (combine with any mode):');
  console.error('  --auto-renew                           (buy Auto-renewal plan instead of One-time)');
  console.error('  --burst=N                              (fire N parallel createOrder at T-0, default 1)');
  console.error('  --burst-stagger=N                      (ms between burst fires, default 50)');
  process.exit(2);
}

// === Load captured.json ===
let captured = null;
try {
  captured = JSON.parse(fs.readFileSync(CAPTURED_PATH, 'utf8'));
} catch (e) {
  console.error('❌ Cannot read captured.json. Run `node capture.mjs` first.');
  process.exit(1);
}
if (!captured.inventoryRequest?.body) {
  console.error('❌ captured.json has no inventoryRequest.body. Re-run `node capture.mjs`.');
  process.exit(1);
}

// Parse the captured inventory body into an object — we'll modify it and re-serialize.
let CAPTURED_INV_BODY;
try {
  CAPTURED_INV_BODY = JSON.parse(captured.inventoryRequest.body);
} catch (e) {
  console.error('❌ captured inventory body is not JSON:', e.message);
  process.exit(1);
}

// Apply --auto-renew flag: flip configuration.autoRenew once at load time so all
// downstream builders (pollInventory and fireCreateOrder) inherit it automatically.
// Source: AutoRenewSegmented-B-b7DMDk.js — the tab toggle is literally setAutoRenew(bool),
// which only flips configuration.autoRenew. No other fields change.
if (MODE.autoRenew && CAPTURED_INV_BODY.configuration) {
  CAPTURED_INV_BODY.configuration.autoRenew = true;
  console.log('[mode] --auto-renew: configuration.autoRenew = true');
}

// === Logging ===
fs.mkdirSync(LOGS_DIR, { recursive: true });
const LOG_PATH = path.join(LOGS_DIR, new Date().toISOString().replace(/[:.]/g, '-') + '.jsonl');
const logStream = fs.createWriteStream(LOG_PATH, { flags: 'a' });
function log(event, data = {}) {
  logStream.write(JSON.stringify({ t: new Date().toISOString(), event, ...data }) + '\n');
}
process.on('exit', () => { try { logStream.end(); } catch (e) {} });

// === Heartbeat state ===
const state = {
  phase: 'INIT',
  mode: modeName(),
  t0: null,
  t0Source: '—',
  serverOffset: 0,
  session: '—',
  csrfToken: null,
  umidToken: null,
  collinaLen: 0,
  pollCount: 0,
  lastPollStatus: '—',
  lastPollMs: 0,
  inventoryNum: null,
  inventorySuccess: null,
  serverRestockTs: null,
  fired: false,
  fireResult: null,
  connectivity: '—',
  notes: [],
};
function modeName() {
  if (MODE.dryRun) return 'DRY-RUN (no fire)';
  if (MODE.fireSoldOut) return MODE.fakeT0 !== null ? `SMOKE-TEST @ +${MODE.fakeT0}s` : 'SMOKE-TEST';
  if (MODE.fakeT0 !== null) return `FAKE-T0 +${MODE.fakeT0}s`;
  return 'REAL';
}
function note(msg) {
  state.notes.push(`[${new Date().toLocaleTimeString()}] ${msg}`);
  if (state.notes.length > 6) state.notes.shift();
  log('note', { msg });
}
function pad(s, n) { s = String(s); return s.length > n ? s.slice(0, n - 1) + '…' : s + ' '.repeat(n - s.length); }
function formatMs(ms) {
  if (ms === null || ms === undefined) return '—';
  const abs = Math.abs(ms);
  const s = Math.floor(abs / 1000);
  const h = String(Math.floor(s / 3600)).padStart(2, '0');
  const m = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  const sec = String(s % 60).padStart(2, '0');
  const frac = String(abs % 1000).padStart(3, '0');
  return (ms < 0 ? '-' : '') + `${h}:${m}:${sec}.${frac}`;
}
function renderHeartbeat() {
  const now = Date.now();
  const msToT0 = state.t0 !== null ? state.t0 - now : null;
  const serverTimeStr = new Date(now - state.serverOffset).toLocaleString('sv-SE', { timeZone: 'Asia/Taipei' });
  const lines = [
    '╔══════════════════════════════════════════════════════════╗',
    '║  ALIBABA CODING PLAN SNIPER                               ║',
    '╠══════════════════════════════════════════════════════════╣',
    `║  Phase:        ${pad(state.phase, 42)}║`,
    `║  Mode:         ${pad(state.mode, 42)}║`,
    `║  Server time:  ${pad(serverTimeStr + ' Taipei', 42)}║`,
    `║  Clock offset: ${pad((state.serverOffset >= 0 ? '+' : '') + state.serverOffset + 'ms', 42)}║`,
    `║  T-0 source:   ${pad(state.t0Source, 42)}║`,
    `║  Time to T-0:  ${pad(msToT0 !== null ? (msToT0 > 0 ? formatMs(msToT0) : 'T+' + formatMs(-msToT0)) : '—', 42)}║`,
    '╠══════════════════════════════════════════════════════════╣',
    `║  Session:      ${pad(state.session, 42)}║`,
    `║  CSRF:         ${pad(state.csrfToken ? '✓ ' + state.csrfToken.slice(0, 12) + '…' : '—', 42)}║`,
    `║  umidToken:    ${pad(state.umidToken ? '✓ ' + state.umidToken.slice(0, 24) + '…' : '—', 42)}║`,
    `║  collina:      ${pad(state.collinaLen ? '✓ ' + state.collinaLen + ' chars' : '—', 42)}║`,
    `║  H2 health:    ${pad(state.connectivity, 42)}║`,
    '╠══════════════════════════════════════════════════════════╣',
    `║  Polls:        ${pad(state.pollCount + (state.lastPollMs ? ' (' + state.lastPollMs + 'ms last)' : ''), 42)}║`,
    `║  Last status:  ${pad(state.lastPollStatus, 42)}║`,
    `║  inventoryNum: ${pad(state.inventoryNum === null ? '—' : String(state.inventoryNum), 42)}║`,
    `║  inv.success:  ${pad(state.inventorySuccess === null ? '—' : String(state.inventorySuccess), 42)}║`,
    `║  Server T-0:   ${pad(state.serverRestockTs ? new Date(state.serverRestockTs).toLocaleString('sv-SE', { timeZone: 'Asia/Taipei' }) : '—', 42)}║`,
    `║  Fired:        ${pad(state.fired ? (state.fireResult || 'yes') : 'no', 42)}║`,
    '╠══════════════════════════════════════════════════════════╣',
  ];
  for (let i = 0; i < 6; i++) lines.push(`║  ${pad(state.notes[i] || '', 56)}║`);
  lines.push('╚══════════════════════════════════════════════════════════╝');
  lines.push(`Log: ${LOG_PATH}`);
  return lines.join('\n');
}
let hbTimer = null;
function startHeartbeat() {
  process.stdout.write('\x1b[?25l');
  const render = () => process.stdout.write('\x1b[H\x1b[2J' + renderHeartbeat());
  render();
  hbTimer = setInterval(render, 100);
}
function stopHeartbeat() {
  if (hbTimer) clearInterval(hbTimer);
  hbTimer = null;
  process.stdout.write('\x1b[?25h\n');
}
process.on('SIGINT', () => { stopHeartbeat(); console.log('\nInterrupted.'); process.exit(130); });

// === Target T-0 ===
function nextMidnightTaipei() {
  const now = new Date();
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  });
  const parts = Object.fromEntries(fmt.formatToParts(now).filter(p => p.type !== 'literal').map(p => [p.type, p.value]));
  const taipeiY = +parts.year, taipeiM = +parts.month, taipeiD = +parts.day;
  const taipeiH = +parts.hour, taipeiMin = +parts.minute, taipeiS = +parts.second;
  const taipeiNowUtcMs = Date.UTC(taipeiY, taipeiM - 1, taipeiD, taipeiH, taipeiMin, taipeiS);
  const taipeiMidnightUtcMs = Date.UTC(taipeiY, taipeiM - 1, taipeiD + 1, 0, 0, 0);
  const tzOffsetMs = now.getTime() - taipeiNowUtcMs;
  return taipeiMidnightUtcMs + tzOffsetMs;
}
function initialT0() {
  if (MODE.fakeT0 !== null) { state.t0Source = `fake-t0 +${MODE.fakeT0}s`; return Date.now() + MODE.fakeT0 * 1000; }
  state.t0Source = 'next midnight Taipei (will refine from server)';
  return nextMidnightTaipei();
}

// === Init script for in-page overlay + interstitial watcher ===
// Note: we do NOT use this for API interception — that's done via ctx.on()
const INIT_SCRIPT = `
(() => {
  if (window.__sniperInit) return;
  window.__sniperInit = true;
  window.__interstitials = [];
  const mk = () => {
    if (!document.body) { setTimeout(mk, 50); return; }
    if (document.getElementById('__sniper_overlay')) return;
    const d = document.createElement('div');
    d.id = '__sniper_overlay';
    d.style.cssText = 'position:fixed;top:8px;right:8px;z-index:2147483647;padding:10px 14px;font:bold 13px/1.4 monospace;border-radius:8px;background:#222;color:#fff;box-shadow:0 3px 10px rgba(0,0,0,.5);max-width:380px;white-space:pre;pointer-events:none';
    d.textContent = 'SNIPER READY';
    document.body.appendChild(d);
  };
  mk();
  window.__setOverlay = (txt, bg) => {
    const d = document.getElementById('__sniper_overlay');
    if (d) { d.textContent = txt; if (bg) d.style.background = bg; }
  };
  const watch = () => {
    if (!document.body) { setTimeout(watch, 100); return; }
    new MutationObserver(muts => {
      for (const m of muts) for (const n of m.addedNodes) {
        if (n.nodeType !== 1) continue;
        const cls = (typeof n.className === 'string') ? n.className : '';
        const txt = (n.textContent || '').slice(0, 200);
        if (/slider|captcha|nc_wrapper|verify|risk_verify|secverify/i.test(cls) ||
            /slide to verify|security verification|drag to verify/i.test(txt)) {
          window.__interstitials.push({ t: Date.now(), cls, txt });
        }
      }
    }).observe(document.body, { childList: true, subtree: true });
  };
  watch();
})();
`;

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// === Clock sync ===
async function measureClockOffset(page) {
  const samples = [];
  for (let i = 0; i < 10; i++) {
    try {
      const r = await page.evaluate(async () => {
        const t0 = Date.now();
        const resp = await fetch('https://buy-api.alibabacloud.com/getCsrfToken.json', { credentials: 'include' });
        const t1 = Date.now();
        return { mid: (t0 + t1) / 2, date: resp.headers.get('date'), rtt: t1 - t0 };
      });
      if (r.date) {
        const serverMs = new Date(r.date).getTime() + 500; // center in the Date header's second
        samples.push({ offset: r.mid - serverMs, rtt: r.rtt });
        log('clock_sample', { ...r });
      }
    } catch (e) { log('clock_err', { err: String(e) }); }
    await sleep(150);
  }
  if (!samples.length) { note('⚠ no Date headers — using local clock'); return 0; }
  samples.sort((a, b) => a.offset - b.offset);
  const median = samples[Math.floor(samples.length / 2)].offset;
  note(`clock offset: ${median}ms (median of ${samples.length})`);
  return median;
}

// === Build the inventory request body with fresh umidToken + cna ===
function buildInventoryBody(freshUmid, freshCna, freshUserAgent) {
  const body = JSON.parse(JSON.stringify(CAPTURED_INV_BODY));
  if (body.configuration?.orderParams) {
    if (freshUmid) body.configuration.orderParams.umidToken = freshUmid;
    if (freshCna) body.configuration.orderParams.cna = freshCna;
    if (freshUserAgent) body.configuration.orderParams.userAgent = freshUserAgent;
  }
  return JSON.stringify(body);
}

// Read live cna cookie from page — Alibaba's visitor tracking cookie
async function readLiveCna(page) {
  try {
    return await page.evaluate(() => {
      const m = document.cookie.match(/(?:^|;\s*)cna=([^;]+)/);
      return m ? decodeURIComponent(m[1]) : null;
    });
  } catch (e) { return null; }
}

// === Poll inventory ===
async function pollInventory(page, freshUmid, freshCna, freshUA) {
  const start = Date.now();
  const invBody = buildInventoryBody(freshUmid, freshCna, freshUA);
  try {
    const result = await page.evaluate(async (body) => {
      const t0 = Date.now();
      const r = await fetch('https://buy-api.alibabacloud.com/commodity/checkInventoryDetail.json', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body,
      });
      const t1 = Date.now();
      let j = null;
      try { j = await r.json(); } catch (e) {}
      return { status: r.status, latency: t1 - t0, json: j };
    }, invBody);
    state.pollCount++;
    state.lastPollMs = result.latency;

    // Parse signals
    let available = false;
    let inventoryNum = null;
    let invSuccess = null;
    let restockTs = null;
    if (result.json?.success && Array.isArray(result.json.data) && result.json.data[0]) {
      const d = result.json.data[0];
      inventoryNum = d.inventoryNum ?? null;
      invSuccess = d.success ?? null;
      restockTs = d.restockingTimeStamp ?? null;
      available = (inventoryNum > 0) || d.success === true;
    }
    state.inventoryNum = inventoryNum;
    state.inventorySuccess = invSuccess;
    if (restockTs) state.serverRestockTs = restockTs;
    state.lastPollStatus = `${result.status} num=${inventoryNum} ok=${invSuccess}`;
    log('poll', { ...result, available, inventoryNum, invSuccess, restockTs });
    return { ok: true, available, inventoryNum, restockTs, json: result.json };
  } catch (e) {
    state.lastPollMs = Date.now() - start;
    state.lastPollStatus = 'ERR: ' + String(e).slice(0, 30);
    log('poll_err', { err: String(e) });
    return { ok: false, err: String(e) };
  }
}

// === Fire createOrder — retries on transient errors until fireDeadline ===
// csrf must be prefetched before calling (do NOT fetch inline — saves ~85ms)
async function fireCreateOrder(page, csrf, fireDeadlineMs) {
  log('fire_start', {
    csrfPrefetched: !!csrf,
    autoRenew: CAPTURED_INV_BODY?.configuration?.autoRenew,
    chargeType: CAPTURED_INV_BODY?.configuration?.chargeType,
  });
  note('🔥 FIRING createOrder');
  await page.evaluate(() => window.__setOverlay && window.__setOverlay('FIRING', '#ff8800'));

  // Build the createOrder body from captured inventory body's configuration
  const configuration = JSON.parse(JSON.stringify(CAPTURED_INV_BODY.configuration));
  configuration.orderIndex = 0;

  const fallbackUmid = captured.umidToken || '';
  const fallbackCollina = captured.collina || '';

  // Live cna cookie
  const liveCna = await readLiveCna(page);
  if (liveCna && configuration.orderParams) {
    configuration.orderParams.cna = liveCna;
  }

  // Retry loop — fires until we get a terminal response or run out of time.
  // Terminal = success with orderId, OR a recognized hard error (OutOfStock/INVENTORY_INSUFFICIENT/NEED_LOGIN).
  // Retryable = 5xx, network error, empty/HTML/non-JSON body, 4xx without recognized code.
  let attempt = 0;
  let lastResult = null;
  while (true) {
    attempt++;
    const result = await page.evaluate(async (args) => {
      const { cfg, fallbackUmid, fallbackCollina, csrf } = args;
      const umid = (typeof window.getUmidToken === 'function' ? window.getUmidToken() : '') || fallbackUmid || '';
      const collina = (typeof window.getUA === 'function' ? window.getUA() : '') || fallbackCollina || '';

      // Freshen umidToken inside configuration.orderParams
      if (cfg.orderParams) {
        cfg.orderParams.umidToken = umid;
        cfg.orderParams.userAgent = navigator.userAgent;
      }

      const body = {
        configuration: cfg,
        couponNum: cfg.couponNum || 'default',
        umidToken: umid,
        collina: collina,
        channel: 'commonbuy',
        'bx-umidtoken': umid,
      };

      const t0 = Date.now();
      let status = 0, text = '', fetchErr = null;
      try {
        const resp = await fetch('https://buy-api.alibabacloud.com/order/createOrder.json', {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json', 'X-XSRF-TOKEN': csrf },
          body: JSON.stringify(body),
        });
        status = resp.status;
        try { text = await resp.text(); } catch (e) { fetchErr = 'read:' + String(e); }
      } catch (e) {
        fetchErr = String(e);
      }
      const t1 = Date.now();
      return {
        status,
        latency: t1 - t0,
        responseText: text.slice(0, 5000),
        fetchErr,
        hadUmid: !!umid,
        hadCollina: !!collina,
        umidSource: (typeof window.getUmidToken === 'function' && window.getUmidToken()) ? 'window' : (fallbackUmid ? 'captured' : 'none'),
        collinaSource: (typeof window.getUA === 'function' && window.getUA()) ? 'window' : (fallbackCollina ? 'captured' : 'none'),
      };
    }, { cfg: configuration, fallbackUmid, fallbackCollina, csrf });

    log('fire_attempt', { attempt, ...result });
    lastResult = result;

    // Classify response
    let parsed = null;
    try { parsed = JSON.parse(result.responseText); } catch (e) {}
    const orderId = parsed?.data?.orderId || parsed?.orderId;
    const redirectUrl = parsed?.data?.redirectUrl || parsed?.redirectUrl;
    const success = parsed?.success === true;
    const code = parsed?.code || '';
    const message = parsed?.message || '';
    const nestedCode = parsed?.data?.order?.code || '';
    const allText = (code + ' ' + message + ' ' + nestedCode).toLowerCase();

    // Terminal: success
    if (success && (orderId || redirectUrl)) {
      state.fired = true;
      state.fireResult = `WON orderId=${orderId} attempt=${attempt}`;
      note(`✓ ORDER ${orderId} (attempt ${attempt}, ${result.latency}ms)`);
      log('fire_won', { orderId, redirectUrl, attempt, ...result });
      await page.evaluate((u) => window.__setOverlay && window.__setOverlay('WON → ' + (u || '').slice(0, 50), '#33cc55'), redirectUrl || '');
      audibleAlert();
      if (redirectUrl) {
        try { await page.goto(redirectUrl, { waitUntil: 'domcontentloaded' }); }
        catch (e) { log('goto_redirect_err', { err: String(e) }); }
      }
      note('→ payment page. SOLVE CAPTCHA + CONFIRM NOW.');
      return result;
    }

    // Terminal: recognized hard error (no point retrying)
    if (/outofstock|inventory_insufficient|insufficient resources|库存|need_login|not logged/i.test(allText)) {
      state.fired = true;
      state.fireResult = `${code || 'hard-err'} attempt=${attempt}`;
      if (/need_login|not logged/i.test(allText)) {
        note(`✗ NEED_LOGIN — fingerprint/session rejected (attempt ${attempt})`);
        log('fire_need_login', { ...result });
        await page.evaluate(() => window.__setOverlay && window.__setOverlay('NEED_LOGIN — session bad', '#ff4444'));
      } else {
        note(`✗ out of stock (attempt ${attempt}, ${result.latency}ms)`);
        log('fire_sold_out', { ...result });
        await page.evaluate(() => window.__setOverlay && window.__setOverlay('OUT OF STOCK', '#ffcc00'));
      }
      return result;
    }

    // Retryable: 5xx, network error, empty/HTML, non-JSON, 4xx without known code
    const isRetryable =
      result.fetchErr ||
      result.status >= 500 ||
      result.status === 0 ||
      !result.responseText ||
      !parsed ||
      (result.status >= 400 && !code);

    const now = Date.now();
    const timeLeft = fireDeadlineMs - now;
    if (!isRetryable || timeLeft < 100) {
      // Unknown non-retryable response — log and bail
      state.fired = true;
      state.fireResult = `UNK ${result.status} attempt=${attempt}`;
      note(`⚠ ${code || result.status || 'err'}: ${(message || result.responseText || result.fetchErr || '').slice(0, 50)}`);
      log('fire_unknown', { ...result, parsed, attempt, timeLeft });
      await page.evaluate((t) => window.__setOverlay && window.__setOverlay('ERR: ' + t, '#ff4444'), String(code || result.status));
      return result;
    }

    // Retry after short backoff
    note(`↻ retry ${attempt} (${result.status || 'err'}, ${timeLeft}ms left)`);
    log('fire_retry', { attempt, status: result.status, fetchErr: result.fetchErr });
    await sleep(80);
  }
}

// === Fire burst: N parallel createOrder requests, race for first success ===
// Returns the winning response (if any) or null. Logs every response durably.
async function fireBurstCreateOrder(page, csrf, N, stagger, fireDeadlineMs) {
  log('burst_fire_start', { N, stagger, csrfPrefetched: !!csrf, fireDeadlineMs });
  note(`🔥 BURST: ${N} createOrder requests, ${stagger}ms stagger`);
  await page.evaluate(() => window.__setOverlay && window.__setOverlay('BURST FIRING', '#ff8800'));

  const baseConfig = JSON.parse(JSON.stringify(CAPTURED_INV_BODY.configuration));
  const liveCna = await readLiveCna(page);
  if (liveCna && baseConfig.orderParams) baseConfig.orderParams.cna = liveCna;

  const fallbackUmid = captured.umidToken || '';
  const fallbackCollina = captured.collina || '';

  // Fire all N in parallel inside the page context.
  // CRITICAL: each request gets its OWN orderIndex (0,1,2,...) so the server
  // risk engine doesn't dedupe them as identical-body replays.
  // Every request records a classification label in-browser so we can return
  // on the FIRST winner, not wait for the slowest loser.
  const allResults = await Promise.race([
    page.evaluate(async (args) => {
      const { baseCfg, csrf, N, stagger, fallbackUmid, fallbackCollina } = args;
      const umid = (typeof window.getUmidToken === 'function' ? window.getUmidToken() : '') || fallbackUmid || '';
      const collina = (typeof window.getUA === 'function' ? window.getUA() : '') || fallbackCollina || '';
      const headers = { 'Content-Type': 'application/json', 'X-XSRF-TOKEN': csrf };
      const allowed = new AbortController();  // abort any still-in-flight request once we've navigated

      const fireOne = async (idx, delayMs) => {
        if (delayMs > 0) await new Promise(r => setTimeout(r, delayMs));
        // Per-request body with unique orderIndex — defeat server-side dedup
        const cfg = JSON.parse(JSON.stringify(baseCfg));
        cfg.orderIndex = idx;
        if (cfg.orderParams) {
          cfg.orderParams.umidToken = umid;
          cfg.orderParams.userAgent = navigator.userAgent;
        }
        const body = {
          configuration: cfg,
          couponNum: cfg.couponNum || 'default',
          umidToken: umid,
          collina,
          channel: 'commonbuy',
          'bx-umidtoken': umid,
        };
        const bodyStr = JSON.stringify(body);
        const t0 = Date.now();
        let status = 0, text = '', err = null;
        try {
          const r = await fetch('https://buy-api.alibabacloud.com/order/createOrder.json', {
            method: 'POST', credentials: 'include', headers, body: bodyStr,
            signal: allowed.signal,
          });
          status = r.status;
          text = await r.text();
        } catch (e) { err = String(e); }
        const t1 = Date.now();
        return { idx, delayMs, t_start: t0, t_end: t1, latency: t1 - t0, status, responseText: text.slice(0, 5000), err };
      };

      const promises = [];
      for (let i = 0; i < N; i++) promises.push(fireOne(i, i * stagger));
      return await Promise.all(promises);
    }, {
      baseCfg: baseConfig,
      csrf,
      N,
      stagger,
      fallbackUmid,
      fallbackCollina,
    }),
    // Hard deadline for the whole burst — if all 5 hang, don't hang forever
    new Promise(resolve => setTimeout(() => resolve(null), Math.max(1000, fireDeadlineMs - Date.now()))),
  ]);

  if (!allResults) {
    log('burst_fire_deadline_hit');
    note('✗ burst fire deadline — no responses in time');
    state.fired = true;
    state.fireResult = 'DEADLINE_HIT';
    await page.evaluate(() => window.__setOverlay && window.__setOverlay('DEADLINE HIT', '#ff4444'));
    return null;
  }

  const results = allResults;

  // Classify every response, log each one durably
  const t0ref = Math.min(...results.map(r => r.t_start));
  const classified = results.map(r => {
    let parsed = null;
    try { parsed = JSON.parse(r.responseText); } catch (e) {}
    // Winner detection: broaden orderId extraction paths
    const orderId = parsed?.data?.orderId
      || parsed?.data?.bizOrderId
      || parsed?.data?.orderIds?.[0]
      || parsed?.data?.orderInfo?.orderId
      || parsed?.orderId;
    const redirectUrl = parsed?.data?.redirectUrl || parsed?.redirectUrl;
    const success = parsed?.success === true;
    const code = parsed?.code || '';
    const message = parsed?.message || '';
    // A success:true response is a WIN even without orderId (fallback to billing page)
    const isWinner = success;
    // Tight OOS regex — word-boundary, no bare 'stock' substring false positives
    const isOutOfStock = /\bout.?of.?stock\b|inventory_insufficient|insufficient resources|库存不足/i.test(code + ' ' + message);
    const isNeedLogin = /need_login|not logged/i.test(code + ' ' + message);
    const isParseFail = !parsed;
    const is5xx = r.status >= 500;
    const classification = isWinner ? 'WINNER'
      : isOutOfStock ? 'OUT_OF_STOCK'
      : isNeedLogin ? 'NEED_LOGIN'
      : isParseFail ? 'PARSE_FAIL'
      : is5xx ? '5XX'
      : 'UNKNOWN';
    return {
      idx: r.idx,
      offset_start_ms: r.t_start - t0ref,
      offset_end_ms: r.t_end - t0ref,
      latency: r.latency,
      status: r.status,
      classification,
      orderId,
      redirectUrl,
      code,
      message,
      requestId: parsed?.requestId,
      responseText: r.responseText,
      err: r.err,
    };
  });

  for (const c of classified) {
    log('burst_fire_response', c);
    note(`  [${c.idx}] t+${c.offset_start_ms}→${c.offset_end_ms}ms  ${c.classification}  ${c.status} ${c.code} ${c.orderId ? 'order=' + c.orderId : ''}`);
  }

  const winners = classified.filter(c => c.classification === 'WINNER');
  const soldOuts = classified.filter(c => c.classification === 'OUT_OF_STOCK');
  const errors = classified.filter(c => !['WINNER', 'OUT_OF_STOCK'].includes(c.classification));
  const latencies = classified.map(c => c.latency).sort((a, b) => a - b);
  const summary = {
    N,
    winners: winners.length,
    soldOuts: soldOuts.length,
    errors: errors.length,
    latencyMin: latencies[0],
    latencyMedian: latencies[Math.floor(latencies.length / 2)],
    latencyMax: latencies[latencies.length - 1],
    winnerOrderIds: winners.map(w => w.orderId),
    errorCodes: [...new Set(errors.map(e => e.code))],
  };
  log('burst_fire_summary', summary);
  note(`SUMMARY: ${winners.length} winners, ${soldOuts.length} sold out, ${errors.length} errors — latency ${summary.latencyMin}/${summary.latencyMedian}/${summary.latencyMax}ms`);

  state.fired = true;

  if (winners.length === 0) {
    state.fireResult = `${classified[0]?.classification || 'ALL_FAIL'} (${N} attempts)`;
    note('✗ all ' + N + ' attempts failed');
    await page.evaluate((txt) => window.__setOverlay && window.__setOverlay('LOST: ' + txt, '#ff4444'), classified[0]?.classification || 'ALL_FAIL');
    return null;
  }

  // Pick the EARLIEST winner (lowest offset_end_ms)
  const sortedWinners = [...winners].sort((a, b) => a.offset_end_ms - b.offset_end_ms);
  const winner = sortedWinners[0];
  log('burst_fire_winner', { idx: winner.idx, orderId: winner.orderId, redirectUrl: winner.redirectUrl });
  state.fireResult = `WON orderId=${winner.orderId || 'unknown'} (${winners.length}/${N})`;
  note(`✓ WINNER: idx=${winner.idx}  order=${winner.orderId || 'unknown (no orderId in body)'}`);

  // Stop heartbeat so the winner/orphan info is the last thing on screen
  stopHeartbeat();
  console.log('\n╔══════════════════════════════════════════════════════════╗');
  console.log('║                     WINNER CAPTURED                      ║');
  console.log('╚══════════════════════════════════════════════════════════╝');
  console.log(`Order ID:     ${winner.orderId || 'unknown'}`);
  console.log(`Redirect URL: ${winner.redirectUrl || '(none — check billing manually)'}`);
  console.log('');

  // Orphan handling — write orphans.txt so user can't miss it
  if (winners.length > 1) {
    const orphans = winners.filter(w => w !== winner);
    const orphanLines = orphans.map(o =>
      `Order ${o.orderId || 'unknown'} (idx=${o.idx})  ${o.redirectUrl || ''}`
    );
    const orphanText = [
      '🚨 ORPHAN ORDERS — CANCEL MANUALLY 🚨',
      `Time: ${new Date().toISOString()}`,
      `Mode: ${state.mode}`,
      '',
      ...orphanLines,
      '',
      'Cancel at: https://usercenter2-intl.aliyun.com/',
      '',
    ].join('\n');
    const orphanPath = path.join(__dirname, 'orphans.txt');
    try { fs.writeFileSync(orphanPath, orphanText); } catch (e) {}
    console.log('╔══════════════════════════════════════════════════════════╗');
    console.log('║  ORPHAN ORDERS — GO CANCEL THESE NOW                      ║');
    console.log('╚══════════════════════════════════════════════════════════╝');
    console.log(orphanText);
    console.log('Written to: ' + orphanPath);
    log('burst_fire_orphans', { orphans: orphans.map(o => ({ idx: o.idx, orderId: o.orderId, redirectUrl: o.redirectUrl })) });
  }

  await page.evaluate((orderId) => window.__setOverlay && window.__setOverlay('WON ' + orderId, '#33cc55'), String(winner.orderId || ''));
  audibleAlert();

  // Navigate browser to the winning order's payment page
  let navUrl = winner.redirectUrl;
  if (navUrl && !/^https?:\/\//.test(navUrl)) {
    // Relative URL — resolve against current page origin
    try { navUrl = new URL(navUrl, page.url()).href; }
    catch (e) { log('relative_url_resolve_err', { navUrl, err: String(e) }); }
  }
  // Fallback: if no redirectUrl at all, send user to billing/orders page
  if (!navUrl) {
    navUrl = 'https://usercenter2-intl.aliyun.com/';
    note('no redirectUrl — navigating to Orders page instead');
  }

  log('burst_fire_navigate_start', { url: navUrl });
  try {
    const urlBefore = page.url();
    await page.goto(navUrl, { waitUntil: 'domcontentloaded', timeout: 8000 });
    const urlAfter = page.url();
    log('burst_fire_navigate_done', { urlBefore, urlAfter });
    console.log(`→ Navigated to: ${urlAfter}`);
  } catch (e) {
    log('burst_fire_navigate_err', { err: String(e) });
    console.log(`⚠ Navigation failed: ${String(e).slice(0, 80)}`);
    console.log(`  Open this URL manually: ${navUrl}`);
  }

  console.log('');
  console.log('→ SOLVE CAPTCHA + CONFIRM PAYMENT NOW');
  return winner;
}

function audibleAlert() {
  process.stdout.write('\x07\x07\x07');
  try {
    import('node:child_process').then(({ spawn }) => {
      spawn('paplay', ['/usr/share/sounds/freedesktop/stereo/complete.oga'], { detached: true, stdio: 'ignore' }).on('error', () => {});
    });
  } catch (e) {}
}

// === Main ===
async function main() {
  state.t0 = initialT0();
  state.phase = 'LAUNCHING';
  log('start', {
    mode: state.mode,
    initialT0: new Date(state.t0).toISOString(),
    bodyAutoRenew: CAPTURED_INV_BODY?.configuration?.autoRenew,
    bodyChargeType: CAPTURED_INV_BODY?.configuration?.chargeType,
    bodyCommodityCode: CAPTURED_INV_BODY?.configuration?.commodityCode,
    autoRenewFlag: MODE.autoRenew,
  });

  startHeartbeat();

  const ctx = await chromium.launchPersistentContext(PROFILE_DIR, {
    headless: false,
    viewport: { width: 1280, height: 900 },
    args: [
      '--disable-blink-features=AutomationControlled',
      // Prevent Chrome from throttling setTimeout/fetch when the tab is
      // backgrounded or the user clicks another window — critical for
      // burst-fire stagger which uses in-page setTimeout.
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
    ],
  });
  await ctx.addInitScript(INIT_SCRIPT);
  const page = ctx.pages()[0] || await ctx.newPage();

  state.phase = 'PRE_WARM';
  try {
    await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
  } catch (e) {
    stopHeartbeat();
    console.error('Navigation failed:', e.message);
    await ctx.close();
    process.exit(1);
  }

  // Session check via actual API call — more reliable than URL pattern.
  // If session is invalid, wait in a loop for the user to log in manually.
  async function verifySession() {
    try {
      const r = await page.evaluate(async () => {
        try {
          const resp = await fetch('https://buy-api.alibabacloud.com/getCsrfToken.json', { credentials: 'include' });
          const j = await resp.json();
          return { ok: resp.ok, success: j?.success, hasData: !!j?.data };
        } catch (e) { return { err: String(e) }; }
      });
      return r.ok && r.success === true && r.hasData;
    } catch (e) { return false; }
  }

  let sessionOk = await verifySession();
  if (!sessionOk) {
    state.phase = 'LOGIN_WAIT';
    note('session invalid — waiting for you to log in in the browser');
    const loginStart = Date.now();
    const loginTimeoutMs = parseInt(process.env.LOGIN_TIMEOUT_MS || (15 * 60 * 1000), 10);
    while (!sessionOk) {
      if (Date.now() - loginStart > loginTimeoutMs) {
        stopHeartbeat();
        console.error(`\n❌ Login timeout after ${Math.round(loginTimeoutMs / 60000)} minutes.`);
        await ctx.close();
        process.exit(1);
      }
      await sleep(1500);
      sessionOk = await verifySession();
    }
    note('✓ session valid');
    // Re-navigate to the target page to ensure we have fresh state
    try { await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded', timeout: 30000 }); } catch (e) {}
  }

  // Wait longer for fingerprinting — collina.js is slow. If it times out, reload once.
  let fpReady = false;
  try {
    await page.waitForFunction(() => typeof window.getUmidToken === 'function' && typeof window.getUA === 'function', { timeout: 30000 });
    fpReady = true;
  } catch (e) {
    note('⚠ fingerprinting timeout — reloading once');
    try {
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => typeof window.getUmidToken === 'function' && typeof window.getUA === 'function', { timeout: 20000 });
      fpReady = true;
      note('✓ fingerprinting ready after reload');
    } catch (e2) {
      note('⚠ fingerprinting still missing — will use captured fallback');
    }
  }

  const tokens = await page.evaluate(async () => {
    const csrfResp = await fetch('https://buy-api.alibabacloud.com/getCsrfToken.json', { credentials: 'include' });
    const csrfJson = await csrfResp.json();
    return {
      csrfToken: csrfJson?.data || null,
      umidToken: typeof window.getUmidToken === 'function' ? window.getUmidToken() : null,
      collina: typeof window.getUA === 'function' ? window.getUA() : null,
    };
  });
  state.csrfToken = tokens.csrfToken;
  state.umidToken = tokens.umidToken;
  state.collinaLen = tokens.collina?.length || 0;
  state.session = await page.evaluate(() => {
    const m = (document.body.innerText || '').match(/[\w]+\*+@[\w.]+/);
    return m ? m[0] : null;
  }).catch(() => null) || 'unknown';

  state.phase = 'CLOCK_SYNC';
  state.serverOffset = await measureClockOffset(page);

  // First inventory poll — establish baseline AND grab restockingTimeStamp
  const firstPoll = await pollInventory(page, state.umidToken);
  if (firstPoll.ok && firstPoll.restockTs && MODE.real) {
    state.t0 = firstPoll.restockTs;
    state.t0Source = 'server restockingTimeStamp';
    note(`server T-0: ${new Date(firstPoll.restockTs).toLocaleString('sv-SE', { timeZone: 'Asia/Taipei' })} Taipei`);
  }

  // === BURST TEST MODE ===
  // Fire N parallel createOrder requests with stagger, log all responses, exit.
  // Purpose: learn server-side concurrency/dedup/rate-limit behavior without burning a drop.
  if (MODE.burstTest !== null) {
    state.phase = 'BURST_TEST';
    const N = MODE.burstTest;
    const stagger = MODE.burstStagger;
    note(`BURST: firing ${N} createOrder requests, ${stagger}ms stagger`);
    log('burst_test_start', { N, stagger });

    // Prefetch CSRF once
    const csrf = await page.evaluate(async () => {
      const r = await fetch('https://buy-api.alibabacloud.com/getCsrfToken.json', { credentials: 'include' });
      const j = await r.json();
      return j?.data || null;
    });

    // Build configuration (same as fireCreateOrder)
    const configuration = JSON.parse(JSON.stringify(CAPTURED_INV_BODY.configuration));
    configuration.orderIndex = 0;
    const liveCna = await readLiveCna(page);
    if (liveCna && configuration.orderParams) configuration.orderParams.cna = liveCna;

    // Fire N in parallel from inside the page context, each with its own stagger delay
    const results = await page.evaluate(async (args) => {
      const { cfg, csrf, N, stagger, fallbackUmid, fallbackCollina } = args;
      const umid = (typeof window.getUmidToken === 'function' ? window.getUmidToken() : '') || fallbackUmid || '';
      const collina = (typeof window.getUA === 'function' ? window.getUA() : '') || fallbackCollina || '';
      if (cfg.orderParams) {
        cfg.orderParams.umidToken = umid;
        cfg.orderParams.userAgent = navigator.userAgent;
      }
      const body = {
        configuration: cfg,
        couponNum: cfg.couponNum || 'default',
        umidToken: umid,
        collina: collina,
        channel: 'commonbuy',
        'bx-umidtoken': umid,
      };
      const bodyStr = JSON.stringify(body);
      const headers = { 'Content-Type': 'application/json', 'X-XSRF-TOKEN': csrf };

      const fireOne = async (idx, delayMs) => {
        if (delayMs > 0) await new Promise(r => setTimeout(r, delayMs));
        const t0 = Date.now();
        let status = 0, text = '', err = null;
        try {
          const r = await fetch('https://buy-api.alibabacloud.com/order/createOrder.json', {
            method: 'POST',
            credentials: 'include',
            headers,
            body: bodyStr,
          });
          status = r.status;
          text = await r.text();
        } catch (e) { err = String(e); }
        const t1 = Date.now();
        return { idx, delayMs, t_start: t0, t_end: t1, latency: t1 - t0, status, responseText: text.slice(0, 2000), err };
      };

      // Kick off all N promises with stagger delays
      const promises = [];
      for (let i = 0; i < N; i++) promises.push(fireOne(i, i * stagger));
      return await Promise.all(promises);
    }, {
      cfg: configuration,
      csrf,
      N,
      stagger,
      fallbackUmid: captured.umidToken || '',
      fallbackCollina: captured.collina || '',
    });

    // Analyze + log
    const t0ref = Math.min(...results.map(r => r.t_start));
    log('burst_test_results', { N, stagger, results: results.map(r => ({
      ...r,
      offset_start_ms: r.t_start - t0ref,
      offset_end_ms: r.t_end - t0ref,
    })) });

    note('BURST DONE — results:');
    for (const r of results) {
      let parsed = null;
      try { parsed = JSON.parse(r.responseText); } catch (e) {}
      const code = parsed?.code || 'parse-fail';
      const reqId = parsed?.requestId || '?';
      note(`  [${r.idx}] t+${r.t_start - t0ref}ms → t+${r.t_end - t0ref}ms (${r.latency}ms) ${r.status} ${code} ${reqId.slice(0, 8)}`);
    }

    // Pretty-print summary stats
    const latencies = results.map(r => r.latency).sort((a, b) => a - b);
    const codes = [...new Set(results.map(r => { try { return JSON.parse(r.responseText).code; } catch (e) { return 'parse-fail'; }}))];
    const reqIds = results.map(r => { try { return JSON.parse(r.responseText).requestId; } catch (e) { return null; }}).filter(Boolean);
    const uniqueReqIds = new Set(reqIds).size;
    note(`  latencies: min=${latencies[0]}ms  median=${latencies[Math.floor(latencies.length/2)]}ms  max=${latencies[latencies.length-1]}ms`);
    note(`  distinct codes: ${codes.join(',')}`);
    note(`  unique requestIds: ${uniqueReqIds}/${reqIds.length}`);
    log('burst_test_summary', { N, stagger, latencies, codes, uniqueReqIds, totalReqIds: reqIds.length });

    note('BURST TEST COMPLETE — Ctrl+C to exit');
    // Stay alive so user can read heartbeat
    await new Promise(() => {});
  }

  // H2 keepalive
  const keepalive = setInterval(async () => {
    try {
      const t0 = Date.now();
      await page.evaluate(async () => {
        await fetch('https://buy-api.alibabacloud.com/getCsrfToken.json', { credentials: 'include' });
      });
      state.connectivity = `✓ ${Date.now() - t0}ms`;
    } catch (e) {
      state.connectivity = '✗ ' + String(e).slice(0, 20);
    }
  }, 20000);

  state.phase = 'WAITING';
  // Tighter ramp: aggressive cadence in the final half-second
  const getCadence = (ms) => (ms > 5000 ? 500 : ms > 500 ? 150 : ms > 0 ? 50 : 60);
  // Fire deadline: 90s after T-0 (was 30s — too tight under jitter)
  let fireDeadline = state.t0 + 90 * 1000;
  // Cache initial t0 to bound refinement (renamed from initialT0 to avoid clashing with outer function)
  const initialT0Snapshot = state.t0;
  let sessionRecheckedT120 = false;
  let keepaliveStoppedForRace = false;
  let cachedCsrf = state.csrfToken; // prefetched at pre-warm

  // CSRF refresher — refresh every 20s during wait so the token we use at fire is fresh
  const csrfRefresher = setInterval(async () => {
    try {
      const fresh = await page.evaluate(async () => {
        const r = await fetch('https://buy-api.alibabacloud.com/getCsrfToken.json', { credentials: 'include' });
        const j = await r.json();
        return j?.data || null;
      });
      if (fresh) { cachedCsrf = fresh; state.csrfToken = fresh; }
    } catch (e) { log('csrf_refresh_err', { err: String(e) }); }
  }, 20000);

  while (!state.fired) {
    const now = Date.now();
    // Apply server clock offset so msToT0 is in SERVER time, not local
    const serverNow = now - state.serverOffset;
    const msToT0 = state.t0 - serverNow;
    if (serverNow > fireDeadline) { note('⚠ fire deadline reached'); state.phase = 'TIMEOUT'; break; }

    // Session re-verify at T-120s (once)
    if (!sessionRecheckedT120 && msToT0 <= 120000 && msToT0 > 60000) {
      sessionRecheckedT120 = true;
      const ok = await verifySession();
      if (!ok) {
        note('⚠⚠ session invalid at T-120s — LOG IN NOW');
        audibleAlert();
        // Wait for user to fix it; poll every 1.5s up to 60s
        for (let i = 0; i < 40; i++) {
          await sleep(1500);
          if (await verifySession()) { note('✓ session recovered'); break; }
        }
      } else {
        note('✓ session verified at T-120s');
      }
    }

    // Stop keepalive + CSRF refresher at T-5s so they don't compete on CDP pipe
    if (!keepaliveStoppedForRace && msToT0 <= 5000) {
      keepaliveStoppedForRace = true;
      clearInterval(keepalive);
      clearInterval(csrfRefresher);
      // Do ONE final CSRF prefetch right now so we have the freshest token for fire
      try {
        const fresh = await page.evaluate(async () => {
          const r = await fetch('https://buy-api.alibabacloud.com/getCsrfToken.json', { credentials: 'include' });
          const j = await r.json();
          return j?.data || null;
        });
        if (fresh) { cachedCsrf = fresh; state.csrfToken = fresh; }
      } catch (e) {}
      note('keepalive stopped, csrf prefetched for fire');
    }

    if (msToT0 > 60 * 1000) {
      state.phase = 'IDLE';
      await sleep(Math.min(1000, msToT0 - 60 * 1000));
      continue;
    }

    state.phase = msToT0 > 0 ? 'RAMPING' : 'RACING';

    // CRITICAL: in burst mode, fire at EXACT T-0 without waiting for polling.
    // The server's Redis DECR gate is at arrival time, so polling gives no benefit —
    // it just adds ~240ms of detection lag. Fire immediately when serverNow >= t0.
    if (!MODE.dryRun && MODE.burst > 1 && msToT0 <= 0) {
      note('🔥 T-0 reached — firing burst NOW (no poll gate)');
      await fireBurstCreateOrder(page, cachedCsrf, MODE.burst, MODE.burstStagger, fireDeadline);
      break;
    }

    // Polling path: used for single-shot fire (MODE.burst <= 1) and for T-0 refinement.
    // Skip polling entirely in burst mode when msToT0 <= 0 (handled above).
    // In burst mode, still poll during ramp (msToT0 > 0) for T-0 refinement.
    const liveCna = await readLiveCna(page);
    const poll = await pollInventory(page, state.umidToken, liveCna, null);

    // Refine T-0 from server restock timestamp (only in real mode)
    // Sanity: only accept within ±60s of initial target, and freeze refinement at T-2s
    if (poll.ok && poll.restockTs && MODE.real && msToT0 > 2000) {
      const delta = poll.restockTs - initialT0Snapshot;
      if (Math.abs(delta) <= 60000 && Math.abs(poll.restockTs - state.t0) > 500) {
        const prev = state.t0;
        state.t0 = poll.restockTs;
        fireDeadline = state.t0 + 90 * 1000; // RECOMPUTE deadline
        state.t0Source = 'server restockingTimeStamp (refined)';
        note(`T-0 refined: ${formatMs(poll.restockTs - (Date.now() - state.serverOffset))} (Δ${poll.restockTs - prev}ms)`);
      } else if (Math.abs(delta) > 60000) {
        // Suspicious jump — ignore
        log('t0_refine_ignored', { delta, restockTs: poll.restockTs, initialT0Snapshot });
      }
    }

    const inters = await page.evaluate(() => window.__interstitials || []);
    if (inters.length) {
      note(`⚠ interstitial: ${inters[inters.length - 1].cls}`);
      log('interstitial', { inters });
    }

    // Fire logic for single-shot mode (MODE.burst <= 1)
    if (poll.ok && MODE.burst <= 1) {
      const shouldFire =
        !MODE.dryRun &&
        (
          (MODE.fireSoldOut && msToT0 <= 0) ||      // smoke test: fire at T-0 regardless
          (poll.available === true && msToT0 <= 0)   // real: only fire when inventory available AND past T-0
        );
      if (shouldFire) {
        await fireCreateOrder(page, cachedCsrf, fireDeadline);
        break;
      }
    }

    await sleep(getCadence(msToT0));
  }

  try { clearInterval(csrfRefresher); } catch (e) {}

  clearInterval(keepalive);

  if (state.fired) note('fired — browser stays open. Ctrl+C to exit.');
  else if (MODE.dryRun) note('dry-run complete — Ctrl+C to exit.');
  else note('loop ended — Ctrl+C to exit.');

  await new Promise(() => {});
}

main().catch(e => {
  stopHeartbeat();
  console.error('\nFATAL:', e);
  log('fatal', { err: String(e), stack: e.stack });
  process.exit(1);
});
