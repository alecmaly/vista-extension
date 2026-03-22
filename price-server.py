#!/usr/bin/env python3
"""Local price proxy server for Vista Auction extension.
Fetches Amazon prices using multiple strategies to avoid captcha blocking.
"""
import http.server
import json
import re
import urllib.request
import urllib.error
from urllib.parse import urlparse, parse_qs
import threading
import time
import random
import hashlib

PORT = 8790
CACHE = {}  # asin -> {data, timestamp}
CACHE_LOCK = threading.Lock()
CACHE_TTL = 1800  # 30 minutes

# Rate limiting - stagger requests to avoid triggering captchas
RATE_LIMIT_LOCK = threading.Lock()
LAST_REQUEST_TIME = [0]
RATE_LIMIT_DELAY = 3  # seconds between external requests

# Track request queue to serialize Amazon requests
REQUEST_QUEUE = threading.Semaphore(1)

USER_AGENTS = [
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:123.0) Gecko/20100101 Firefox/123.0',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:122.0) Gecko/20100101 Firefox/122.0',
]


class PriceHandler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path == '/price':
            params = parse_qs(parsed.query)
            asin = params.get('asin', [None])[0]
            if not asin or not re.match(r'^[A-Z0-9]{10}$', asin):
                self.send_json(400, {'error': 'Invalid ASIN'})
                return

            with CACHE_LOCK:
                cached = CACHE.get(asin)
            if cached and (time.time() - cached['timestamp'] < CACHE_TTL):
                self.send_json(200, cached['data'])
                return

            result = fetch_price(asin)
            with CACHE_LOCK:
                CACHE[asin] = {'data': result, 'timestamp': time.time()}
            self.send_json(200, result)

        elif parsed.path == '/health':
            with CACHE_LOCK:
                cached_count = len(CACHE)
                prices_found = sum(1 for v in CACHE.values() if v['data'].get('price'))
            self.send_json(200, {'status': 'ok', 'cached': cached_count, 'prices_found': prices_found})
        else:
            self.send_json(404, {'error': 'Not found'})

    def do_OPTIONS(self):
        self.send_response(200)
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Access-Control-Allow-Methods', 'GET, OPTIONS')
        self.send_header('Access-Control-Allow-Headers', '*')
        self.send_header('Access-Control-Allow-Private-Network', 'true')
        self.end_headers()

    def send_json(self, code, data):
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Access-Control-Allow-Private-Network', 'true')
        self.end_headers()
        self.wfile.write(json.dumps(data).encode())

    def log_message(self, format, *args):
        print(f"[{self.log_date_time_string()}] {args[0]}")


def rate_limited_request(url, headers, timeout=15):
    """Make an HTTP request with rate limiting to avoid captchas."""
    REQUEST_QUEUE.acquire()
    try:
        with RATE_LIMIT_LOCK:
            elapsed = time.time() - LAST_REQUEST_TIME[0]
            if elapsed < RATE_LIMIT_DELAY:
                time.sleep(RATE_LIMIT_DELAY - elapsed)
            LAST_REQUEST_TIME[0] = time.time()

        req = urllib.request.Request(url, headers=headers)
        resp = urllib.request.urlopen(req, timeout=timeout)
        return resp.read().decode('utf-8', errors='ignore')
    finally:
        REQUEST_QUEUE.release()


def fetch_price(asin):
    """Try multiple strategies to get the price for an ASIN."""
    strategies = [
        ('amazon_direct', try_amazon_direct),
        ('amazon_mobile', try_amazon_mobile),
        ('amazon_offer_listing', try_amazon_offer_listing),
        ('google_shopping', try_google_shopping),
        ('google_search', try_google_search),
    ]

    for name, strategy in strategies:
        try:
            result = strategy(asin)
            if result and result.get('price'):
                print(f"  [OK] {asin}: ${result['price']} via {name}")
                return result
            if result and result.get('blocked'):
                print(f"  [BLOCKED] {asin} via {name}")
                continue
        except Exception as e:
            print(f"  [ERR] {asin} via {name}: {e}")
            continue

    print(f"  [FAIL] {asin}: all strategies exhausted")
    return {'price': None, 'asin': asin}


def try_amazon_direct(asin):
    """Fetch Amazon product page directly."""
    url = f"https://www.amazon.com/dp/{asin}"
    ua = random.choice(USER_AGENTS)
    html = rate_limited_request(url, {
        'User-Agent': ua,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        'Accept-Encoding': 'identity',
    })
    return parse_amazon_price(html, asin)


def try_amazon_mobile(asin):
    """Try Amazon's mobile product page (different bot detection)."""
    url = f"https://www.amazon.com/gp/product/{asin}"
    html = rate_limited_request(url, {
        'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
        'Accept': 'text/html',
        'Accept-Language': 'en-US,en;q=0.9',
        'Accept-Encoding': 'identity',
    })
    return parse_amazon_price(html, asin)


def try_amazon_offer_listing(asin):
    """Try Amazon's offer listing page which sometimes avoids captcha."""
    url = f"https://www.amazon.com/gp/offer-listing/{asin}"
    html = rate_limited_request(url, {
        'User-Agent': random.choice(USER_AGENTS),
        'Accept': 'text/html',
        'Accept-Language': 'en-US,en;q=0.9',
        'Accept-Encoding': 'identity',
    })
    return parse_amazon_price(html, asin)


def try_google_shopping(asin):
    """Search Google Shopping for the ASIN to find the price."""
    url = f"https://www.google.com/search?q={asin}&tbm=shop&hl=en"
    html = rate_limited_request(url, {
        'User-Agent': random.choice(USER_AGENTS),
        'Accept': 'text/html',
        'Accept-Language': 'en-US,en;q=0.9',
        'Accept-Encoding': 'identity',
    })
    # Google Shopping shows prices inline
    prices = re.findall(r'\$(\d{1,3}(?:,\d{3})*\.\d{2})', html)
    if prices:
        # Take the most common price (likely the main listing)
        from collections import Counter
        price_counts = Counter(prices)
        best_price = price_counts.most_common(1)[0][0]
        price = float(best_price.replace(',', ''))
        if 0 < price < 100000:
            return {'price': price, 'source': 'google_shopping', 'asin': asin}
    return {'price': None, 'asin': asin}


def try_google_search(asin):
    """Search Google for the ASIN + 'price' to find pricing info."""
    url = f"https://www.google.com/search?q=amazon+{asin}+price+USD&hl=en"
    html = rate_limited_request(url, {
        'User-Agent': random.choice(USER_AGENTS),
        'Accept': 'text/html',
        'Accept-Language': 'en-US,en;q=0.9',
        'Accept-Encoding': 'identity',
    })
    # Google often shows the price in a knowledge panel or featured snippet
    # Look for price near "Amazon" text
    amazon_section = re.search(r'(?:Amazon|amazon\.com)[^$]*?\$(\d{1,3}(?:,\d{3})*\.\d{2})', html)
    if amazon_section:
        price = float(amazon_section.group(1).replace(',', ''))
        if 0 < price < 100000:
            return {'price': price, 'source': 'google_search', 'asin': asin}

    # Broader price search
    prices = re.findall(r'\$(\d{1,3}(?:,\d{3})*\.\d{2})', html)
    if prices:
        # Filter reasonable prices (not tiny or huge)
        valid = [float(p.replace(',', '')) for p in prices if 1 < float(p.replace(',', '')) < 100000]
        if valid:
            # Use the median to avoid outliers
            valid.sort()
            median = valid[len(valid) // 2]
            return {'price': median, 'source': 'google_search', 'asin': asin}

    return {'price': None, 'asin': asin}


def parse_amazon_price(html, asin):
    """Extract price from Amazon product page HTML."""
    if 'captcha' in html.lower() or 'robot' in html.lower() or len(html) < 10000:
        return {'price': None, 'blocked': True, 'asin': asin}

    patterns = [
        r'class="a-offscreen"[^>]*>\s*\$([0-9,]+\.\d{2})',
        r'class="a-price-whole">(\d+)</span>.*?class="a-price-fraction">(\d{2})',
        r'"priceAmount"\s*:\s*([0-9.]+)',
        r'id="priceblock_ourprice"[^>]*>\s*\$([0-9,]+\.\d{2})',
        r'id="priceblock_dealprice"[^>]*>\s*\$([0-9,]+\.\d{2})',
        r'<span[^>]*data-a-color="price"[^>]*>.*?\$([0-9,]+\.\d{2})',
    ]
    for pattern in patterns:
        m = re.search(pattern, html, re.DOTALL)
        if m:
            if m.lastindex == 2:
                price = float(m.group(1) + '.' + m.group(2))
            else:
                price = float(m.group(1).replace(',', ''))
            if 0 < price < 100000:
                return {'price': price, 'source': 'amazon', 'asin': asin}

    return {'price': None, 'asin': asin}


class ThreadedHTTPServer(http.server.HTTPServer):
    """Handle each request in a separate thread."""
    def process_request(self, request, client_address):
        t = threading.Thread(target=self.process_request_thread, args=(request, client_address))
        t.daemon = True
        t.start()

    def process_request_thread(self, request, client_address):
        try:
            self.finish_request(request, client_address)
        except Exception:
            self.handle_error(request, client_address)
        finally:
            self.shutdown_request(request)


if __name__ == '__main__':
    server = ThreadedHTTPServer(('0.0.0.0', PORT), PriceHandler)
    print(f"Price proxy server running on http://localhost:{PORT}")
    print(f"  GET /price?asin=XXXXXXXXXX - Fetch Amazon price")
    print(f"  GET /health - Health check")
    print(f"  Strategies: amazon_direct -> amazon_mobile -> amazon_offer_listing -> google_shopping -> google_search")
    server.serve_forever()
