#!/usr/bin/env node
// capture.mjs — uses Playwright's page.on('request'/'response') to capture
// every API call (bodies included) at the Chromium network layer, below any
// JS-level fetch wrapping.

import 'dotenv/config';
import { chromium } from 'playwright';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Configurable via .env (see .env.example)
const PROFILE_DIR = process.env.PROFILE_DIR
  ? path.resolve(__dirname, process.env.PROFILE_DIR)
  : path.join(__dirname, 'profile');
const OUT_PATH = process.env.CAPTURED_PATH
  ? path.resolve(__dirname, process.env.CAPTURED_PATH)
  : path.join(__dirname, 'captured.json');
const TARGET_URL = process.env.TARGET_URL || 'https://common-buy-intl.alibabacloud.com/coding-plan';
const LOGIN_TIMEOUT_MS = parseInt(process.env.LOGIN_TIMEOUT_MS || (15 * 60 * 1000), 10);

const CAPTURE_PAT = /createOrder|checkInventoryDetail|getPrice|getCommodity|getCsrfToken|orderConfirm|\/buy\//i;

function isLoginUrl(url) {
  return /account\.alibabacloud\.com\/login|passport\.alibabacloud\.com|\/login\/login\.htm/i.test(url);
}

async function verifySession(page) {
  try {
    const r = await page.evaluate(async () => {
      const resp = await fetch('https://buy-api.alibabacloud.com/getCsrfToken.json', { credentials: 'include' });
      const j = await resp.json();
      return { ok: resp.ok, success: j?.success, hasData: !!j?.data };
    });
    return r.ok && r.success === true && r.hasData;
  } catch (e) {
    return false;
  }
}

console.log('Launching browser with persistent context...');
const ctx = await chromium.launchPersistentContext(PROFILE_DIR, {
  headless: false,
  viewport: { width: 1280, height: 900 },
  args: ['--disable-blink-features=AutomationControlled'],
});

// === Network capture at the Chromium layer ===
// Map request URL+timestamp → capture entry so we can pair responses.
const captureLog = [];
const pendingByReq = new Map();

ctx.on('request', (request) => {
  const url = request.url();
  if (!CAPTURE_PAT.test(url)) return;
  const entry = {
    t: Date.now(),
    url: url.slice(0, 500),
    method: request.method(),
    headers: request.headers(),
    body: request.postData(), // null for GET
  };
  captureLog.push(entry);
  pendingByReq.set(request, entry);
});

ctx.on('response', async (response) => {
  const req = response.request();
  const entry = pendingByReq.get(req);
  if (!entry) return;
  try {
    entry.status = response.status();
    entry.responseHeaders = response.headers();
    // body may be binary or compressed — playwright handles decoding
    const text = await response.text();
    entry.responseBody = text.slice(0, 8000);
    entry.t_resp = Date.now();
  } catch (e) {
    entry.respErr = String(e);
  }
  pendingByReq.delete(req);
});

const page = ctx.pages()[0] || await ctx.newPage();

console.log('Navigating to', TARGET_URL);
try {
  await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
} catch (e) {
  console.error('❌ Navigation failed:', e.message);
  await ctx.close();
  process.exit(1);
}

// Login loop
let sessionValid = false;
const loginStart = Date.now();
while (!sessionValid) {
  if (Date.now() - loginStart > LOGIN_TIMEOUT_MS) {
    console.error('\n❌ Login timeout.');
    await ctx.close();
    process.exit(1);
  }
  const url = page.url();
  if (isLoginUrl(url)) {
    process.stdout.write('\r⏳ Please log in in the Chromium window...           ');
    await new Promise(r => setTimeout(r, 1500));
    continue;
  }
  sessionValid = await verifySession(page);
  if (!sessionValid) {
    process.stdout.write('\r⏳ Waiting for session to become valid...           ');
    await new Promise(r => setTimeout(r, 1500));
    continue;
  }
}
process.stdout.write('\n✓ Session valid.\n');

// Navigate (or re-navigate) to the coding-plan page fresh — this triggers the
// initial API calls we want to capture.
console.log('Re-navigating to coding-plan page to capture fresh API calls...');
// Clear log so we only keep calls from this clean navigation
captureLog.length = 0;
pendingByReq.clear();
await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded' });

// Wait for fingerprinting globals
try {
  await page.waitForFunction(() => typeof window.getUmidToken === 'function' && typeof window.getUA === 'function', { timeout: 15000 });
  console.log('✓ Fingerprinting globals ready.');
} catch (e) {
  console.warn('⚠ Fingerprinting globals never appeared:', e.message);
}

console.log('Waiting 8s for all initial API calls to settle...');
await page.waitForTimeout(8000);

// Extract from the browser: umidToken, collina, CSRF token
const umidToken = await page.evaluate(() => typeof window.getUmidToken === 'function' ? window.getUmidToken() : null);
const collina = await page.evaluate(() => typeof window.getUA === 'function' ? window.getUA() : null);
const csrfData = await page.evaluate(async () => {
  try {
    const r = await fetch('https://buy-api.alibabacloud.com/getCsrfToken.json', { credentials: 'include' });
    return await r.json();
  } catch (e) { return { error: String(e) }; }
});

// Pick the interesting requests from captureLog
// Pick the LAST match for each (if the user switched tabs, the later call reflects the final choice)
const invReqs = captureLog.filter(c => c.url.includes('checkInventoryDetail') && c.method === 'POST');
const priceReqs = captureLog.filter(c => c.url.includes('getPrice') && c.method === 'POST');
const commodityReqs = captureLog.filter(c => c.url.includes('getCommodity'));
const invReq = invReqs.length ? invReqs[invReqs.length - 1] : null;
const priceReq = priceReqs.length ? priceReqs[priceReqs.length - 1] : null;
const commodityReq = commodityReqs.length ? commodityReqs[commodityReqs.length - 1] : null;
console.log(`  (picked last of ${invReqs.length} inventory, ${priceReqs.length} price, ${commodityReqs.length} commodity requests)`);

const out = {
  capturedAt: new Date().toISOString(),
  pageUrl: page.url(),
  csrfToken: csrfData?.data || null,
  umidToken: umidToken,
  collina: collina,
  collinaLen: collina?.length || 0,
  allInventoryBodies: invReqs.map((r, i) => ({ idx: i, body: r.body, status: r.status })),
  allPriceBodies: priceReqs.map((r, i) => ({ idx: i, body: r.body, status: r.status })),
  inventoryRequest: invReq ? {
    url: invReq.url,
    method: invReq.method,
    body: invReq.body,
    headers: invReq.headers,
    responseStatus: invReq.status,
    responseBody: invReq.responseBody?.slice(0, 3000),
  } : null,
  priceRequest: priceReq ? {
    url: priceReq.url,
    method: priceReq.method,
    body: priceReq.body,
    responseStatus: priceReq.status,
    responseBody: priceReq.responseBody?.slice(0, 2000),
  } : null,
  commodityRequest: commodityReq ? {
    url: commodityReq.url,
    method: commodityReq.method,
    responseStatus: commodityReq.status,
    responseBodyPreview: commodityReq.responseBody?.slice(0, 2000),
  } : null,
  allCapturedUrls: captureLog.map(c => ({
    url: c.url?.slice(0, 200),
    method: c.method,
    hasBody: !!c.body,
    status: c.status,
  })),
  totalCaptured: captureLog.length,
};

fs.writeFileSync(OUT_PATH, JSON.stringify(out, null, 2));

console.log('');
console.log('═══════════════════════════════════════════════════════════');
console.log('  CAPTURED:');
console.log('  • page URL:       ' + out.pageUrl);
console.log('  • CSRF token:     ' + (out.csrfToken ? '✓ ' + out.csrfToken.slice(0, 12) + '…' : '❌'));
console.log('  • umidToken:      ' + (out.umidToken ? '✓ (' + out.umidToken.length + ' chars)' : '❌'));
console.log('  • collina:        ' + (out.collinaLen ? '✓ (' + out.collinaLen + ' chars)' : '❌'));
console.log('  • inventory body: ' + (invReq ? '✓ (' + (invReq.body?.length || 0) + ' chars)' : '❌'));
console.log('  • price body:     ' + (priceReq ? '✓' : '❌'));
console.log('  • getCommodity:   ' + (commodityReq ? '✓' : '❌'));
console.log('  • Total URLs:     ' + out.totalCaptured);
console.log('');
console.log('  → ' + OUT_PATH);
console.log('═══════════════════════════════════════════════════════════');
console.log('');
console.log('Closing browser in 3s...');
await page.waitForTimeout(3000);
await ctx.close();
process.exit(0);
