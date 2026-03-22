const defaults = { filterEnabled: false, maxPercent: 50, useAmazon: true };

document.addEventListener('DOMContentLoaded', () => {
  chrome.storage.local.get(defaults, (settings) => {
    document.getElementById('filterEnabled').checked = settings.filterEnabled;
    document.getElementById('maxPercent').value = settings.maxPercent;
    document.getElementById('useAmazon').checked = settings.useAmazon;
  });

  // Auto-save on change
  for (const id of ['filterEnabled', 'maxPercent', 'useAmazon']) {
    document.getElementById(id).addEventListener('change', save);
    document.getElementById(id).addEventListener('input', save);
  }

  updateStatus();
});

function save() {
  const settings = {
    filterEnabled: document.getElementById('filterEnabled').checked,
    maxPercent: parseInt(document.getElementById('maxPercent').value) || 50,
    useAmazon: document.getElementById('useAmazon').checked,
  };
  chrome.storage.local.set(settings, () => {
    const el = document.getElementById('saved');
    el.classList.add('show');
    setTimeout(() => el.classList.remove('show'), 1500);
  });
}

function updateStatus() {
  chrome.storage.local.get({ priceStats: {} }, (data) => {
    const stats = data.priceStats || {};
    const total = stats.total || 0;
    const found = stats.found || 0;
    const blocked = stats.blocked || 0;
    document.getElementById('status').textContent =
      total > 0
        ? `Prices fetched: ${found}/${total} | Blocked: ${blocked}`
        : 'No price lookups yet on this session';
  });
}
