export const mockSummary = {
  total_runs: 42,
  context_lost_runs: 17,
  context_lost_rate: 0.405,
  median_max_allocated_mb: 896,
  by_browser: [
    { name: 'Chrome 121', runs: 20, lost: 8 },
    { name: 'Firefox 122', runs: 12, lost: 5 },
    { name: 'Mobile Safari 17', runs: 10, lost: 4 },
  ],
  by_platform: [
    { name: 'Windows', runs: 18, lost: 7 },
    { name: 'Android', runs: 12, lost: 5 },
    { name: 'iOS', runs: 8, lost: 3 },
    { name: 'macOS', runs: 4, lost: 2 },
  ],
};

export const mockRecentRows = [
  {
    browser_user_agent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/122.0.0.0 Safari/537.36',
    platform: 'Windows',
    webgl_renderer: 'ANGLE (NVIDIA GeForce RTX 3070)',
    max_allocated_estimate_mb: 1420,
    status: 'context_lost',
    error_message: 'webglcontextlost',
  },
  {
    browser_user_agent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/122.0.0.0 Safari/537.36',
    platform: 'Linux',
    webgl_renderer: 'ANGLE (AMD Radeon RX 6800 XT)',
    max_allocated_estimate_mb: 1870,
    status: 'safety_stop',
    error_message: 'Max duration reached',
  },
  {
    browser_user_agent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/17.2 Safari/605.1.15',
    platform: 'macOS',
    webgl_renderer: 'Apple GPU',
    max_allocated_estimate_mb: 960,
    status: 'stopped_manual',
    error_message: 'Stopped by user',
  },
];
