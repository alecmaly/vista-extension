// Amazon price fetcher using real browser tabs (bypasses captcha 100%)
const priceCache = new Map();
const CACHE_TTL = 24 * 60 * 60 * 1000; // 24 hours
const TAB_LOAD_WAIT = 3000; // ms to wait after tab loads for JS to render
const TAB_STAGGER_DELAY = 500; // ms between opening each new tab

// Configurable via storage - default 10 concurrent tabs
let MAX_CONCURRENT = 10;

let fetchQueue = []; // {asin, endTime, callbacks[]}
let activeCount = 0;

// Load configurable max concurrent tabs from storage
chrome.storage.local.get({ maxConcurrentTabs: 10 }, (s) => {
  MAX_CONCURRENT = s.maxConcurrentTabs;
});
chrome.storage.onChanged.addListener((changes) => {
  if (changes.maxConcurrentTabs) MAX_CONCURRENT = changes.maxConcurrentTabs.newValue;
});

let stopped = false;

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'fetchAmazonPrice') {
    if (stopped) { sendResponse({ price: null, asin: msg.asin }); return; }
    const cached = priceCache.get(msg.asin);
    if (cached && (Date.now() - cached.ts < CACHE_TTL)) {
      sendResponse(cached.data);
      return;
    }
    enqueue(msg.asin, msg.endTime || Infinity, sendResponse);
    return true; // async
  }
  if (msg.type === 'stopFetching') {
    stopped = true;
    // Flush the queue - respond to all pending callbacks with null
    for (const item of fetchQueue) {
      item.callbacks.forEach(cb => cb({ price: null, asin: item.asin }));
    }
    fetchQueue = [];
    // stopped resets on next fetchAmazonPrice after a short cooldown
    setTimeout(() => { stopped = false; }, 5000);
    sendResponse({ ok: true });
  }
  if (msg.type === 'clearCache') {
    priceCache.clear();
    sendResponse({ ok: true });
  }
});

function enqueue(asin, endTime, callback) {
  // Check if already queued
  const existing = fetchQueue.find(q => q.asin === asin);
  if (existing) {
    existing.callbacks.push(callback);
    return;
  }
  // Check if already being fetched (activeCount items in flight)
  // Just add to queue and it'll get cache hit when done
  fetchQueue.push({ asin, endTime, callbacks: [callback] });
  // Sort: soonest-ending auctions first
  fetchQueue.sort((a, b) => a.endTime - b.endTime);
  drainQueue();
}

function drainQueue() {
  while (!stopped && activeCount < MAX_CONCURRENT && fetchQueue.length > 0) {
    const item = fetchQueue.shift();
    // Double-check cache (might have been fetched by another concurrent request)
    const cached = priceCache.get(item.asin);
    if (cached && (Date.now() - cached.ts < CACHE_TTL)) {
      item.callbacks.forEach(cb => cb(cached.data));
      continue;
    }
    activeCount++;
    // Stagger tab opens by 500ms to avoid slamming Amazon simultaneously
    const staggerDelay = activeCount * TAB_STAGGER_DELAY;
    sleep(staggerDelay)
      .then(() => fetchPriceViaTab(item.asin))
      .then(result => {
        if (result.price) {
          priceCache.set(item.asin, { data: result, ts: Date.now() });
        }
        item.callbacks.forEach(cb => cb(result));
      })
      .catch(() => {
        item.callbacks.forEach(cb => cb({ price: null, asin: item.asin }));
      })
      .finally(() => {
        activeCount--;
        drainQueue();
      });
  }
}

/**
 * Open an Amazon product page in a background tab, wait for JS to render
 * the price, then read it from the DOM. This bypasses captcha because
 * it's a real browser with full JS/cookie/session support.
 */
async function fetchPriceViaTab(asin) {
  const url = `https://www.amazon.com/dp/${asin}`;
  let tabId = null;

  try {
    // Create background tab (not active/focused)
    const tab = await chrome.tabs.create({ url, active: false });
    tabId = tab.id;

    // Wait for the tab to finish loading
    await waitForTabLoad(tabId, 15000);

    // Extra wait for Amazon's JS to render prices
    await sleep(TAB_LOAD_WAIT);

    // Execute price extraction script in the tab
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: extractPriceFromDOM,
    });

    const price = results?.[0]?.result;

    if (price && price > 0) {
      console.log(`[Vista] ${asin}: $${price}`);
      return { price, source: 'amazon', asin };
    }

    console.log(`[Vista] ${asin}: no price found in DOM`);
    return { price: null, asin };
  } catch (e) {
    console.error(`[Vista] ${asin}: error - ${e.message}`);
    return { price: null, error: e.message, asin };
  } finally {
    // Always close the tab
    if (tabId) {
      try { await chrome.tabs.remove(tabId); } catch {}
    }
  }
}

function waitForTabLoad(tabId, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      reject(new Error('Tab load timeout'));
    }, timeoutMs);

    function listener(id, changeInfo) {
      if (id === tabId && changeInfo.status === 'complete') {
        chrome.tabs.onUpdated.removeListener(listener);
        clearTimeout(timeout);
        resolve();
      }
    }
    chrome.tabs.onUpdated.addListener(listener);
  });
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

/**
 * Runs inside the Amazon product page tab.
 * Reads the price from the fully-rendered DOM.
 */
function extractPriceFromDOM() {
  // Strategy 1: a-offscreen (most reliable rendered price)
  const offscreen = document.querySelector('.a-price .a-offscreen');
  if (offscreen) {
    const m = offscreen.textContent.match(/\$([0-9,]+\.\d{2})/);
    if (m) return parseFloat(m[1].replace(/,/g, ''));
  }

  // Strategy 2: price whole + fraction
  const whole = document.querySelector('.a-price-whole');
  const fraction = document.querySelector('.a-price-fraction');
  if (whole && fraction) {
    const w = whole.textContent.replace(/[^0-9]/g, '');
    const f = fraction.textContent.replace(/[^0-9]/g, '');
    if (w && f) return parseFloat(w + '.' + f);
  }

  // Strategy 3: core price display
  const core = document.querySelector('#corePriceDisplay_desktop_feature_div .a-offscreen');
  if (core) {
    const m = core.textContent.match(/\$([0-9,]+\.\d{2})/);
    if (m) return parseFloat(m[1].replace(/,/g, ''));
  }

  // Strategy 4: various price selectors
  const selectors = [
    '#priceblock_ourprice',
    '#priceblock_dealprice',
    '[data-a-color="price"] .a-offscreen',
    '.apexPriceToPay .a-offscreen',
    '.priceToPay .a-offscreen',
    '.offer-price',
  ];
  for (const sel of selectors) {
    const el = document.querySelector(sel);
    if (el) {
      const m = el.textContent.match(/\$([0-9,]+\.\d{2})/);
      if (m) return parseFloat(m[1].replace(/,/g, ''));
    }
  }

  return null;
}
