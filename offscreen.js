// Offscreen document: loads Amazon pages in an iframe to extract rendered prices
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'offscreen_fetch') {
    fetchPriceFromIframe(msg.url, msg.asin).then(sendResponse);
    return true;
  }
});

async function fetchPriceFromIframe(url, asin) {
  return new Promise((resolve) => {
    const iframe = document.getElementById('priceFrame');
    const timeout = setTimeout(() => {
      iframe.src = 'about:blank';
      resolve({ price: null, asin, error: 'iframe timeout' });
    }, 12000);

    iframe.onload = () => {
      // Give JS a moment to render prices
      setTimeout(() => {
        try {
          const doc = iframe.contentDocument || iframe.contentWindow.document;
          const price = extractPrice(doc);
          clearTimeout(timeout);
          iframe.src = 'about:blank';
          if (price && price > 0) {
            resolve({ price, source: 'amazon', asin });
          } else {
            resolve({ price: null, asin });
          }
        } catch (e) {
          clearTimeout(timeout);
          iframe.src = 'about:blank';
          // Cross-origin error - Amazon blocks iframe access
          // Fall back to fetch + parse
          fetchAndParse(url, asin).then(resolve);
        }
      }, 2000);
    };

    iframe.src = url;
  });
}

function extractPrice(doc) {
  // Strategy 1: a-offscreen price
  const offscreen = doc.querySelector('.a-price .a-offscreen');
  if (offscreen) {
    const m = offscreen.textContent.match(/\$([0-9,]+\.\d{2})/);
    if (m) return parseFloat(m[1].replace(/,/g, ''));
  }

  // Strategy 2: whole + fraction
  const whole = doc.querySelector('.a-price-whole');
  const frac = doc.querySelector('.a-price-fraction');
  if (whole && frac) {
    return parseFloat(whole.textContent.replace(/[^0-9]/g, '') + '.' + frac.textContent.replace(/[^0-9]/g, ''));
  }

  // Strategy 3: any price element
  for (const sel of [
    '#corePriceDisplay_desktop_feature_div .a-offscreen',
    '[data-a-color="price"] .a-offscreen',
    '.apexPriceToPay .a-offscreen',
    '.priceToPay .a-offscreen',
  ]) {
    const el = doc.querySelector(sel);
    if (el) {
      const m = el.textContent.match(/\$([0-9,]+\.\d{2})/);
      if (m) return parseFloat(m[1].replace(/,/g, ''));
    }
  }

  return null;
}

async function fetchAndParse(url, asin) {
  try {
    const resp = await fetch(url, {
      headers: { 'Accept': 'text/html', 'Accept-Language': 'en-US,en;q=0.9' },
    });
    const html = await resp.text();

    if (html.includes('captcha') || html.length < 5000) {
      return { price: null, blocked: true, asin };
    }

    const patterns = [
      /class="a-offscreen"[^>]*>\s*\$([0-9,]+\.\d{2})/s,
      /"priceAmount"\s*:\s*([0-9.]+)/,
      /class="a-price-whole">(\d+)<.*?class="a-price-fraction">(\d{2})/s,
    ];

    for (const p of patterns) {
      const m = html.match(p);
      if (m) {
        const price = m[2] !== undefined
          ? parseFloat(m[1] + '.' + m[2])
          : parseFloat(m[1].replace(/,/g, ''));
        if (price > 0 && price < 100000) {
          return { price, source: 'amazon', asin };
        }
      }
    }

    return { price: null, asin };
  } catch (e) {
    return { price: null, error: e.message, asin };
  }
}
