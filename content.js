// ---- Configuration ----
const PRICE_SERVER = 'http://localhost:8790';
const PRICE_CACHE_TTL = 24 * 60 * 60 * 1000; // 24 hours
const PAGE_FETCH_CONCURRENT = 3; // how many auction pages to fetch at once

// ---- State ----
const lotData = new Map();   // lotId -> { asin, amazonPrice, source, fetching, detailFetching }
let settings = { filterEnabled: false, maxPercent: 50, useAmazon: true, maxConcurrentTabs: 10, pagesPerScan: 10 };
let stats = { total: 0, found: 0, blocked: 0 };
let allPagesLoaded = false;
let allPagesLoading = false;
let totalPages = 0;
let pagesLoaded = 0;

// ---- localStorage price cache ----
function getCachedPrice(asin) {
  try {
    const raw = localStorage.getItem('vista_price_' + asin);
    if (!raw) return null;
    const cached = JSON.parse(raw);
    if (Date.now() - cached.ts > PRICE_CACHE_TTL) {
      localStorage.removeItem('vista_price_' + asin);
      return null;
    }
    return cached;
  } catch { return null; }
}

function setCachedPrice(asin, price, source) {
  try {
    localStorage.setItem('vista_price_' + asin, JSON.stringify({ price, source, ts: Date.now() }));
  } catch {}
}

// Load settings from localStorage
try {
  const savedSettings = localStorage.getItem('vista_settings');
  if (savedSettings) Object.assign(settings, JSON.parse(savedSettings));
} catch {}

// Load settings from chrome.storage if available
try {
  if (typeof chrome !== 'undefined' && chrome.storage) {
    chrome.storage.local.get(settings, (s) => { Object.assign(settings, s); });
    chrome.storage.onChanged.addListener((changes) => {
      for (const [k, v] of Object.entries(changes)) {
        if (k in settings) settings[k] = v.newValue;
      }
    });
  }
} catch (e) {}

// ---- Overlay container ----
let overlay = document.getElementById('percentage-overlay');
if (!overlay) {
  overlay = document.createElement('div');
  overlay.id = 'percentage-overlay';
  overlay.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;pointer-events:none;z-index:9999;';
  document.body.appendChild(overlay);
}

// ---- Settings UI ----
function createSettingsPanel() {
  if (document.getElementById('vista-settings-panel')) return;
  const panel = document.createElement('div');
  panel.id = 'vista-settings-panel';
  panel.style.cssText = 'position:fixed;top:8px;right:8px;z-index:10000;background:rgba(0,0,0,0.9);color:#fff;padding:8px 12px;border-radius:6px;font-size:12px;font-family:sans-serif;cursor:default;pointer-events:auto;border:1px solid #333;';
  panel.innerHTML = `
    <div style="margin-bottom:4px;font-weight:bold;font-size:13px;">Vista Price Filter</div>
    <label style="display:flex;align-items:center;gap:6px;margin-bottom:4px;">
      <input type="checkbox" id="vista-filter-enabled" ${settings.filterEnabled ? 'checked' : ''}>
      Max % of price:
      <input type="number" id="vista-max-pct" value="${settings.maxPercent}" min="1" max="100" style="width:45px;background:#222;color:#fff;border:1px solid #555;border-radius:3px;padding:1px 4px;">%
    </label>
    <label style="display:flex;align-items:center;gap:6px;">
      <input type="checkbox" id="vista-use-amazon" ${settings.useAmazon ? 'checked' : ''}>
      Use Amazon prices
    </label>
    <label style="display:flex;align-items:center;gap:6px;margin-top:4px;">
      Concurrent tabs:
      <input type="number" id="vista-max-tabs" value="${settings.maxConcurrentTabs}" min="1" max="20" style="width:40px;background:#222;color:#fff;border:1px solid #555;border-radius:3px;padding:1px 4px;">
    </label>
    <label style="display:flex;align-items:center;gap:6px;margin-top:4px;">
      Pages per scan:
      <input type="number" id="vista-pages-per-scan" value="${settings.pagesPerScan}" min="1" max="200" style="width:45px;background:#222;color:#fff;border:1px solid #555;border-radius:3px;padding:1px 4px;">
    </label>
    <div style="margin-top:6px;border-top:1px solid #444;padding-top:6px;">
      <button id="vista-load-more" style="background:#2a5;color:#fff;border:none;padding:4px 10px;border-radius:3px;cursor:pointer;font-size:11px;width:100%;">
        Scan More Pages
      </button>
      <button id="vista-stop-loading" style="background:#a33;color:#fff;border:none;padding:4px 10px;border-radius:3px;cursor:pointer;font-size:11px;width:100%;margin-top:3px;display:none;">
        Stop
      </button>
    </div>
    <div style="margin-top:4px;display:flex;gap:4px;">
      <button id="vista-stop-amazon" style="background:#a33;color:#fff;border:none;padding:3px 8px;border-radius:3px;cursor:pointer;font-size:10px;flex:1;">
        Stop Amazon
      </button>
      <button id="vista-clear-cache" style="background:#555;color:#fff;border:none;padding:3px 8px;border-radius:3px;cursor:pointer;font-size:10px;flex:1;">
        Clear Cache
      </button>
    </div>
    <div id="vista-stats" style="margin-top:4px;font-size:10px;color:#888;"></div>
  `;
  document.body.appendChild(panel);

  document.getElementById('vista-filter-enabled').addEventListener('change', (e) => {
    settings.filterEnabled = e.target.checked;
    saveSettings();
  });
  document.getElementById('vista-max-pct').addEventListener('input', (e) => {
    settings.maxPercent = parseInt(e.target.value) || 50;
    saveSettings();
  });
  document.getElementById('vista-use-amazon').addEventListener('change', (e) => {
    settings.useAmazon = e.target.checked;
    saveSettings();
  });
  document.getElementById('vista-max-tabs').addEventListener('input', (e) => {
    settings.maxConcurrentTabs = parseInt(e.target.value) || 10;
    saveSettings();
  });
  document.getElementById('vista-pages-per-scan').addEventListener('input', (e) => {
    settings.pagesPerScan = parseInt(e.target.value) || 10;
    saveSettings();
  });
  document.getElementById('vista-load-more').addEventListener('click', () => {
    loadMorePages();
  });
  document.getElementById('vista-stop-loading').addEventListener('click', () => {
    stopLoading = true;
  });
  document.getElementById('vista-stop-amazon').addEventListener('click', () => {
    // Tell background script to stop fetching Amazon prices
    try {
      if (typeof chrome !== 'undefined' && chrome.runtime) {
        chrome.runtime.sendMessage({ type: 'stopFetching' });
      }
    } catch {}
    // Mark all pending lots as done so no new requests are sent
    lotData.forEach((v) => {
      if (v.amazonPrice === undefined) v.amazonPrice = null;
      v.fetching = true;
    });
    document.getElementById('vista-stop-amazon').textContent = 'Stopped';
    document.getElementById('vista-stop-amazon').disabled = true;
  });
  document.getElementById('vista-clear-cache').addEventListener('click', () => {
    // Clear localStorage price cache
    const keys = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key.startsWith('vista_price_')) keys.push(key);
    }
    keys.forEach(k => localStorage.removeItem(k));
    // Tell background to clear its in-memory cache
    try {
      if (typeof chrome !== 'undefined' && chrome.runtime) {
        chrome.runtime.sendMessage({ type: 'clearCache' });
      }
    } catch {}
    // Reset lotData amazon prices so they'll be re-fetched
    lotData.forEach((v) => {
      v.amazonPrice = undefined;
      v.fetching = false;
    });
    stats.total = 0; stats.found = 0; stats.blocked = 0;
    document.getElementById('vista-clear-cache').textContent = 'Cleared!';
    setTimeout(() => { document.getElementById('vista-clear-cache').textContent = 'Clear Cache'; }, 2000);
    updateStatsDisplay();
  });
}

function saveSettings() {
  try {
    localStorage.setItem('vista_settings', JSON.stringify(settings));
    if (typeof chrome !== 'undefined' && chrome.storage) {
      chrome.storage.local.set(settings);
    }
  } catch (e) {}
}

function updateStatsDisplay() {
  const el = document.getElementById('vista-stats');
  if (!el) return;
  const lots = document.querySelectorAll('section[id^="LID"]');
  const visible = Array.from(lots).filter(l => l.style.display !== 'none').length;
  const hidden = lots.length - visible;
  let text = `Showing: ${visible} | Hidden: ${hidden} | Total: ${lots.length}`;
  if (stats.total > 0) text += ` | AMZ: ${stats.found}/${stats.total}`;
  if (allPagesLoading) text += ` | Loading pages: ${pagesLoaded}/${totalPages}`;
  else if (allPagesLoaded) text += ` | All pages loaded`;
  el.textContent = text;
}

// ---- Load all paginated pages ----
function detectPagination() {
  const pag = document.querySelector('.pagination');
  if (!pag) return { baseUrl: null, lastPage: 0 };

  const links = Array.from(pag.querySelectorAll('a[href]'));
  let maxPage = 0;
  let baseUrl = '';
  for (const link of links) {
    const m = link.href.match(/(.+)\?page=(\d+)/);
    if (m) {
      baseUrl = m[1];
      maxPage = Math.max(maxPage, parseInt(m[2]));
    }
  }
  return { baseUrl, lastPage: maxPage };
}

let stopLoading = false;
let nextPageToFetch = 0; // tracks where we left off so "Scan More" continues

async function loadMorePages() {
  if (allPagesLoading) return;

  const { baseUrl, lastPage } = detectPagination();
  if (!baseUrl || lastPage === 0) {
    const btn = document.getElementById('vista-load-more');
    if (btn) btn.textContent = 'No pagination found';
    return;
  }

  allPagesLoading = true;
  stopLoading = false;
  totalPages = lastPage + 1;

  const btn = document.getElementById('vista-load-more');
  const stopBtn = document.getElementById('vista-stop-loading');
  if (btn) { btn.textContent = 'Loading...'; btn.disabled = true; }
  if (stopBtn) stopBtn.style.display = '';

  const listingContainer = document.querySelector('section[id^="LID"]')?.parentElement;
  if (!listingContainer) return;

  // Figure out which page we're currently on
  const currentPageMatch = location.href.match(/\?page=(\d+)/);
  const currentPage = currentPageMatch ? parseInt(currentPageMatch[1]) : 0;

  // If first run, start from page 0; otherwise continue from where we left off
  if (nextPageToFetch === 0 && currentPage === 0) nextPageToFetch = 1;

  // Build list of pages for THIS scan (limited by pagesPerScan)
  const pageNums = [];
  for (let i = nextPageToFetch; i <= lastPage && pageNums.length < settings.pagesPerScan; i++) {
    if (i === currentPage) continue;
    pageNums.push(i);
  }

  if (pageNums.length === 0) {
    allPagesLoading = false;
    allPagesLoaded = true;
    if (btn) { btn.textContent = 'All pages scanned'; btn.disabled = true; btn.style.background = '#555'; }
    if (stopBtn) stopBtn.style.display = 'none';
    return;
  }

  let fetchedCount = 0;
  let newMatchCount = 0;

  // Fetch in small batches, checking for stop between each
  for (let batch = 0; batch < pageNums.length; batch += PAGE_FETCH_CONCURRENT) {
    if (stopLoading) break;

    const batchNums = pageNums.slice(batch, batch + PAGE_FETCH_CONCURRENT);
    const promises = batchNums.map(pageNum => {
      const url = pageNum === 0 ? baseUrl : `${baseUrl}?page=${pageNum}`;
      return fetch(url, { credentials: 'include' })
        .then(r => r.text())
        .then(html => {
          const parser = new DOMParser();
          const doc = parser.parseFromString(html, 'text/html');
          const sections = doc.querySelectorAll('section[id^="LID"]');

          for (const section of sections) {
            if (document.getElementById(section.id)) continue;

            // Quick-check MSRP before adding to DOM to avoid bloating the page
            const subtitleEl = section.querySelector('.subtitle');
            const msrpMatch = subtitleEl?.textContent?.match(/MSRP: \$([\d,]+\.?\d*)/);
            const bidEl = section.querySelector('.NumberPart');
            const bid = bidEl ? parseFloat(bidEl.textContent.replace(/[^0-9.]/g, '')) : null;

            if (msrpMatch && bid) {
              const msrp = parseFloat(msrpMatch[1].replace(/,/g, ''));
              const pct = msrp > 0 ? (bid / msrp) * 100 : 100;
              // Only add items that MIGHT pass the filter (use MSRP as rough check;
              // Amazon price check happens later). Use 2x the filter threshold as a
              // generous buffer since Amazon price could be lower than MSRP.
              const threshold = settings.filterEnabled ? settings.maxPercent * 2 : 100;
              if (pct > threshold) continue;
            }

            const imported = document.importNode(section, true);
            imported.dataset.vistaPage = pageNum + 1;
            listingContainer.appendChild(imported);
            newMatchCount++;
          }
          fetchedCount++;
          nextPageToFetch = Math.max(nextPageToFetch, pageNum + 1);
        })
        .catch(() => { fetchedCount++; });
    });
    await Promise.all(promises);

    pagesLoaded = nextPageToFetch;
    if (btn) btn.textContent = `Scanning... p${nextPageToFetch}/${totalPages} (+${newMatchCount} deals)`;
    updateStatsDisplay();
  }

  allPagesLoading = false;
  const allDone = nextPageToFetch > lastPage;
  if (allDone) {
    allPagesLoaded = true;
    if (btn) { btn.textContent = `All ${totalPages} pages scanned (+${newMatchCount})`; btn.disabled = true; btn.style.background = '#555'; }
  } else if (stopLoading) {
    if (btn) { btn.textContent = `Stopped p${nextPageToFetch}/${totalPages} (+${newMatchCount}) — Scan More`; btn.disabled = false; }
  } else {
    if (btn) { btn.textContent = `Scanned to p${nextPageToFetch}/${totalPages} (+${newMatchCount}) — Scan More`; btn.disabled = false; }
  }
  if (stopBtn) stopBtn.style.display = 'none';
  updateStatsDisplay();
}

// ---- Parse auction end time from lot element ----
function getEndTimeMs(lot) {
  const timeText = lot.textContent;
  const m = timeText.match(/(\d+)\s*Hours?,\s*(\d+)\s*Minutes?\s*remaining/i);
  if (m) {
    return (parseInt(m[1]) * 60 + parseInt(m[2])) * 60 * 1000;
  }
  if (timeText.includes('Ended') || timeText.includes('Closed')) {
    return Infinity;
  }
  return Infinity;
}

// ---- Fetch detail page to get ASIN ----
function fetchAsinForLot(lotId, detailUrl) {
  const entry = lotData.get(lotId);
  if (!entry || entry.detailFetching || entry.asin !== undefined) return;
  entry.detailFetching = true;

  fetch(detailUrl, { credentials: 'include' })
    .then(r => r.text())
    .then(html => {
      const m = html.match(/amazon\.com\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i);
      entry.asin = m ? m[1] : null;
      if (entry.asin && settings.useAmazon) {
        const lot = document.getElementById(lotId);
        const endTime = lot ? getEndTimeMs(lot) : Infinity;
        fetchAmazonPrice(lotId, entry.asin, endTime);
      }
    })
    .catch(() => { entry.asin = null; });
}

// ---- Fetch Amazon price ----
function fetchAmazonPrice(lotId, asin, endTime) {
  const entry = lotData.get(lotId);
  if (!entry || entry.fetching || entry.amazonPrice !== undefined) return;

  // Check localStorage cache first
  const cached = getCachedPrice(asin);
  if (cached && cached.price) {
    entry.amazonPrice = cached.price;
    entry.source = cached.source || 'cache';
    entry.fetching = true;
    stats.total++;
    stats.found++;
    updateStatsDisplay();
    return;
  }

  entry.fetching = true;
  stats.total++;

  // Try background script first (if extension is properly loaded)
  try {
    if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage) {
      chrome.runtime.sendMessage({ type: 'fetchAmazonPrice', asin, endTime: endTime || Infinity }, (resp) => {
        if (chrome.runtime.lastError || !resp || !resp.price) {
          fetchFromProxy(lotId, asin);
          return;
        }
        entry.amazonPrice = resp.price;
        entry.source = resp.source;
        stats.found++;
        setCachedPrice(asin, resp.price, resp.source);
        updateStatsDisplay();
      });
      return;
    }
  } catch (e) {}

  fetchFromProxy(lotId, asin);
}

function fetchFromProxy(lotId, asin) {
  const entry = lotData.get(lotId);
  if (!entry) return;

  fetch(`${PRICE_SERVER}/price?asin=${asin}`)
    .then(r => r.json())
    .then(data => {
      if (data.price) {
        entry.amazonPrice = data.price;
        entry.source = data.source || 'proxy';
        stats.found++;
        setCachedPrice(asin, data.price, data.source);
      } else {
        entry.amazonPrice = null;
        if (data.blocked) stats.blocked++;
      }
      updateStatsDisplay();
    })
    .catch(() => {
      entry.amazonPrice = null;
      updateStatsDisplay();
    });
}

// ---- Main render loop ----
function updateOverlay() {
  let html = '';
  const lots = document.querySelectorAll('section[id^="LID"]');
  let visibleCount = 0;
  let hiddenCount = 0;

  for (const lot of lots) {
    try {
      const lotId = lot.id;

      // Initialize lot data entry
      if (!lotData.has(lotId)) {
        lotData.set(lotId, { asin: undefined, amazonPrice: undefined, fetching: false, detailFetching: false });
        const detailLink = lot.querySelector('h2.title a');
        if (detailLink && detailLink.href) {
          fetchAsinForLot(lotId, detailLink.href);
        }
      }

      // Parse MSRP
      const subtitle = lot.querySelector('.subtitle');
      if (!subtitle) continue;
      const msrpSplit = subtitle.textContent.split("MSRP: $");
      if (msrpSplit.length < 2) continue;
      const msrpRaw = msrpSplit[1].match(/[\d,]+\.?\d*/);
      if (!msrpRaw) continue;
      const MSRP = parseFloat(msrpRaw[0].replace(/,/g, ''));
      if (!MSRP) continue;

      // Parse current bid
      const currentBidEl = lot.querySelector('.NumberPart');
      const currentBid = currentBidEl ? parseFloat(currentBidEl.textContent.replace(/[^0-9.]/g, '')) : null;

      const entry = lotData.get(lotId);
      const amazonPrice = entry ? entry.amazonPrice : null;

      // Determine the reference price
      const refPrice = (amazonPrice && settings.useAmazon) ? amazonPrice : MSRP;
      const refLabel = (amazonPrice && settings.useAmazon) ? 'AMZ' : 'MSRP';

      const pctOfMSRP = currentBid ? ((currentBid / MSRP) * 100).toFixed(0) : null;
      const pctOfRef = currentBid ? ((currentBid / refPrice) * 100).toFixed(0) : null;
      const diffRef = currentBid ? (refPrice - currentBid).toFixed(2) : null;

      // Apply filter - completely hide items that don't pass
      if (settings.filterEnabled && currentBid) {
        const filterPct = parseInt(pctOfRef);
        if (filterPct > settings.maxPercent) {
          lot.style.display = 'none';
          hiddenCount++;
          continue;
        } else {
          lot.style.display = '';
          visibleCount++;
        }
      } else {
        lot.style.display = '';
        visibleCount++;
      }

      const rect = lot.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;

      // Color coding
      const pct = parseInt(pctOfRef);
      let accent = '#fff';
      if (pctOfRef) {
        if (pct <= 30) accent = '#4f2';
        else if (pct <= 60) accent = '#fa0';
      }

      // Build overlay
      let line1, line2, line3;

      if (pctOfRef && currentBid) {
        line1 = `<span style="color:${accent}">${pctOfRef}% of ${refLabel}</span> | <span style="color:${accent}">-$${parseFloat(diffRef).toLocaleString('en-US', {minimumFractionDigits:2})}</span>`;
        line2 = `$${currentBid.toFixed(2)} / ${refLabel}: $${refPrice.toLocaleString('en-US', { minimumFractionDigits: 2 })}`;

        if (amazonPrice && settings.useAmazon) {
          const pctMSRP = parseInt(pctOfMSRP);
          let msrpAccent = '#fff';
          if (pctMSRP <= 30) msrpAccent = '#4f2';
          else if (pctMSRP <= 60) msrpAccent = '#fa0';
          line3 = `<span style="color:${msrpAccent}">${pctOfMSRP}% MSRP</span> ($${MSRP.toLocaleString('en-US', { minimumFractionDigits: 2 })})`;
        }
      } else {
        line1 = `MSRP: $${MSRP.toLocaleString('en-US', { minimumFractionDigits: 2 })}`;
        if (amazonPrice) {
          line2 = `AMZ: $${amazonPrice.toLocaleString('en-US', { minimumFractionDigits: 2 })}`;
        }
      }

      // Status indicator
      let statusDot = '';
      if (settings.useAmazon && entry) {
        if (entry.asin === undefined || (entry.asin && entry.amazonPrice === undefined)) {
          statusDot = '<span style="color:#ff0;font-size:9px;" title="Fetching price...">&#x27F3;</span> ';
        } else if (entry.asin === null) {
          statusDot = '';
        } else if (entry.amazonPrice === null) {
          statusDot = '<span style="color:#f44;font-size:9px;" title="Price unavailable">&#x2717;</span> ';
        } else {
          statusDot = '<span style="color:#4f2;font-size:9px;" title="Amazon price loaded">&#x2713;</span> ';
        }
      }

      // Page badge for items loaded from other pages
      let pageBadge = '';
      if (lot.dataset.vistaPage) {
        pageBadge = `<span style="color:#888;font-size:9px;"> p${lot.dataset.vistaPage}</span>`;
      }

      const overlayTop = rect.top + 4;
      html += `<div style="position:fixed;top:${overlayTop}px;right:8px;pointer-events:none;font-weight:bold;color:white;background:rgba(0,0,0,0.88);padding:4px 10px;border-radius:5px;font-size:13px;white-space:nowrap;text-align:center;border-left:3px solid ${accent};">`;
      html += `${statusDot}${line1}${pageBadge}`;
      if (line2) html += `<br><span style="font-size:11px;font-weight:normal;opacity:0.85;">${line2}</span>`;
      if (line3) html += `<br><span style="font-size:10px;font-weight:normal;opacity:0.7;">${line3}</span>`;
      html += `</div>`;
    } catch {}
  }

  updateStatsDisplay();
  overlay.innerHTML = html;
}

// Create settings panel
createSettingsPanel();

// RAF loop
function loop() {
  updateOverlay();
  requestAnimationFrame(loop);
}
requestAnimationFrame(loop);
