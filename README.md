# Vista Auction % of MSRP Extension

Shows bid as percentage of MSRP and current Amazon price on Vista auction pages.

## Features

- **MSRP Comparison**: Shows current bid as % of MSRP with color coding (green <=30%, orange <=60%)
- **Amazon Price Lookup**: Automatically finds Amazon links from listing detail pages and fetches current prices
- **Price Filter**: Filter to only highlight items at or below a configurable % of price
- **localStorage Cache**: Amazon prices cached for 5 minutes to avoid excessive requests
- **Overlay Display**: Fixed-position overlays that survive Vista's DOM refreshes

## Setup

### Option 1: Chrome Extension (recommended)

1. Open `chrome://extensions/` in Chrome
2. Enable "Developer mode" (top right)
3. Click "Load unpacked" and select this directory
4. Navigate to any Vista Auction listing page

### Option 2: With Price Proxy Server

If the extension can't make direct Amazon requests (CORS), run the local price proxy:

```bash
python3 price-server.py
```

This starts a threaded HTTP server on port 8790 that fetches Amazon prices server-side.

### Chrome Remote Debugging

For development/testing with Chrome DevTools MCP:

```bash
google-chrome-stable --remote-debugging-port=9222 --user-data-dir=/tmp/chrome-data --no-first-run
```

## How It Works

1. Content script finds all auction lots (`section[id^="LID"]`) on Vista pages
2. For each lot, fetches the detail page (same-origin) to extract the Amazon product ASIN
3. Looks up current Amazon price via background script or local proxy
4. Displays overlay showing:
   - **Line 1**: `X% of AMZ | -$savings` (or MSRP if no Amazon price)
   - **Line 2**: `$bid / AMZ: $price` (reference price)
   - **Line 3**: `X% MSRP ($msrp)` (shown when Amazon price is active)

## Settings

The in-page settings panel (top-right corner) provides:
- **Filter toggle + max %**: Only highlight items at or below the specified % of price
- **Use Amazon prices**: Toggle between Amazon price and MSRP as the reference
- Settings persist in localStorage across page refreshes
