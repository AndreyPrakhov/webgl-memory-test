import { config } from './config.js';
import { mockRecentRows, mockSummary } from './mock-data.js';

export async function fetchSummary() {
  if (config.useMockApi || !config.appsScriptUrl) {
    await wait(150);
    return mockSummary;
  }

  const url = new URL(config.appsScriptUrl);
  url.searchParams.set('mode', 'summary');
  if (config.apiToken) {
    url.searchParams.set('api_token', config.apiToken);
  }

  const res = await fetch(url, {
    method: 'GET',
  });

  if (!res.ok) {
    throw new Error(`Summary request failed: HTTP ${res.status}`);
  }

  const data = await res.json();
  if (!data?.ok) {
    throw new Error(data?.error || 'Summary response has ok=false');
  }
  return data;
}

export async function fetchRecentRuns(limit = 50) {
  if (config.useMockApi || !config.appsScriptUrl) {
    await wait(120);
    return {
      ok: true,
      rows: mockRecentRows.slice(0, Math.max(1, Math.min(limit, 200))),
    };
  }

  const url = new URL(config.appsScriptUrl);
  url.searchParams.set('mode', 'recent');
  url.searchParams.set('limit', String(limit));
  if (config.apiToken) {
    url.searchParams.set('api_token', config.apiToken);
  }

  const res = await fetch(url, {
    method: 'GET',
  });

  if (!res.ok) {
    throw new Error(`Recent request failed: HTTP ${res.status}`);
  }

  const data = await res.json();
  if (!data?.ok || !Array.isArray(data?.rows)) {
    throw new Error(data?.error || 'Recent response has invalid shape');
  }
  return data;
}

export async function sendRunResult(payload) {
  const payloadWithToken = {
    ...payload,
    api_token: config.apiToken || '',
  };

  if (config.useMockApi || !config.appsScriptUrl) {
    await wait(120);
    return {
      ok: true,
      run_id: payload.run_id,
      written_at: new Date().toISOString(),
      mode: 'mock',
    };
  }

  const form = new URLSearchParams();
  form.set('payload', JSON.stringify(payloadWithToken));

  const res = await fetch(config.appsScriptUrl, {
    method: 'POST',
    body: form,
    keepalive: true,
  });

  if (!res.ok) {
    throw new Error(`Send request failed: HTTP ${res.status}`);
  }

  const data = await res.json();
  if (!data?.ok) {
    throw new Error(data?.error || 'Send response has ok=false');
  }
  return data;
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
