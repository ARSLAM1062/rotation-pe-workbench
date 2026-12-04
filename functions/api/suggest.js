function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'public, max-age=300',
    },
  });
}

async function fetchJson(url, headers = {}, timeoutMs = 5000) {
  const resp = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', ...headers },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return resp.json();
}

export async function onRequestGet(context) {
  const url = new URL(context.request.url);
  const q = (url.searchParams.get('q') || '').trim();
  if (!q) return jsonResponse({ items: [] });

  try {
    const api = `https://searchapi.eastmoney.com/api/suggest/get?input=${encodeURIComponent(q)}&type=14&token=D43BF722C8E33BDC906FB84D85E726E1`;
    const data = await fetchJson(api);
    const items = (data?.QuotationCodeTable?.Data || [])
      .filter((item) => /^\d{6}$/.test(item.Code))
      .slice(0, 8)
      .map((item) => ({
        symbol: item.Code,
        name: item.Name,
        market: item.MktNum === '1' ? 'SH' : 'SZ',
      }));
    return jsonResponse({ items });
  } catch {
    return jsonResponse({ items: [] });
  }
}
