const INDEX_MAP = {
  '000300': '沪深300',
  '399006': '创业板指',
  '000905': '中证500',
  '000001': '上证指数',
  '399001': '深证成指',
  '000688': '科创50',
};

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'public, max-age=600',
    },
  });
}

async function fetchJson(url, headers = {}, timeoutMs = 5500) {
  const resp = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', ...headers },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return resp.json();
}

async function resolveStock(query) {
  const q = (query || '').trim();
  if (!q) throw new Error('请输入股票/指数代码或名称');

  for (const [code, name] of Object.entries(INDEX_MAP)) {
    if (q === name || q === code) {
      return { symbol: code, name, isIndex: true };
    }
  }

  const codeMatch = q.match(/\b(\d{6})\b/);
  const searchInput = codeMatch ? codeMatch[1] : q;
  try {
    const url = `https://searchapi.eastmoney.com/api/suggest/get?input=${encodeURIComponent(searchInput)}&type=14&token=D43BF722C8E33BDC906FB84D85E726E1`;
    const data = await fetchJson(url);
    const list = (data?.QuotationCodeTable?.Data || []).filter((i) => /^\d{6}$/.test(i.Code));
    if (codeMatch) {
      return { symbol: codeMatch[1], name: list[0]?.Name || codeMatch[1], isIndex: false };
    }
    if (!list.length) throw new Error(`未找到匹配的 A 股或指数：${q}`);
    return { symbol: list[0].Code, name: list[0].Name, isIndex: false };
  } catch (err) {
    if (codeMatch) return { symbol: codeMatch[1], name: codeMatch[1], isIndex: false };
    throw err;
  }
}

async function fetchBaiduPE(symbol) {
  const params = new URLSearchParams({
    openapi: '1',
    dspName: 'iphone',
    tn: 'tangram',
    client: 'app',
    query: '市盈率(TTM)',
    code: symbol,
    word: '',
    resource_id: '51171',
    market: 'ab',
    tag: '市盈率(TTM)',
    chart_select: '全部',
    industry_select: '',
    skip_industry: '1',
    finClientType: 'pc',
  });
  const data = await fetchJson(`https://gushitong.baidu.com/opendata?${params.toString()}`, {
    Referer: 'https://gushitong.baidu.com/',
  });
  const rawBody = data?.Result?.[0]?.DisplayData?.resultData?.tplData?.result?.chartInfo?.[0]?.body;
  if (!Array.isArray(rawBody) || !rawBody.length) throw new Error('百度股市通无数据');
  const points = rawBody
    .map((row) => ({ date: String(row[0] || '').slice(0, 10), value: Number(row[1]) }))
    .filter((p) => /^\d{4}-\d{2}-\d{2}$/.test(p.date) && Number.isFinite(p.value))
    .sort((a, b) => a.date.localeCompare(b.date));
  if (!points.length) throw new Error('百度股市通无有效 PE 数据');
  return { points, source: '百度股市通' };
}

async function fetchLeguleguPE(symbol) {
  const data = await fetchJson(`https://legulegu.com/api/s/base-info/${encodeURIComponent(symbol)}`, {
    Referer: 'https://legulegu.com/',
  });
  const list = data?.data || data;
  if (!Array.isArray(list) || !list.length) throw new Error('乐咕乐股无数据');
  const points = list
    .map((item) => {
      const rawDate = String(item.date || item.tradeDate || '');
      const date = rawDate.includes('-')
        ? rawDate.slice(0, 10)
        : rawDate.length === 8
        ? `${rawDate.slice(0, 4)}-${rawDate.slice(4, 6)}-${rawDate.slice(6, 8)}`
        : '';
      const value = Number(item.peTTM ?? item.pe_ttm ?? item.pe);
      return { date, value };
    })
    .filter((p) => /^\d{4}-\d{2}-\d{2}$/.test(p.date) && Number.isFinite(p.value) && p.value > 0)
    .sort((a, b) => a.date.localeCompare(b.date));
  if (!points.length) throw new Error('乐咕乐股无有效 PE 数据');
  return { points, source: '乐咕乐股' };
}

async function fetchDanjuanIndexPE(symbol, name) {
  const prefix = symbol.startsWith('39') ? 'SZ' : 'SH';
  const data = await fetchJson(`https://danjuanfunds.com/djapi/index_eva/pe_history/${prefix}${symbol}?day=all`, {
    Referer: 'https://danjuanfunds.com/',
  });
  const list = data?.data?.index_eva_pe_growths;
  if (!Array.isArray(list) || !list.length) throw new Error(`蛋卷基金无 ${name}(${symbol}) 数据`);
  const points = list
    .map((item) => ({
      date: new Date(Number(item.ts)).toISOString().slice(0, 10),
      value: Number(item.pe),
    }))
    .filter((p) => /^\d{4}-\d{2}-\d{2}$/.test(p.date) && Number.isFinite(p.value) && p.value > 0)
    .sort((a, b) => a.date.localeCompare(b.date));
  if (!points.length) throw new Error('蛋卷基金无有效 PE 数据');
  return { points, source: '蛋卷基金' };
}

async function fetchCSIIndexPE(symbol) {
  const data = await fetchJson(
    `https://www.csindex.com.cn/csindex-home/perf/index-perf?indexCode=${encodeURIComponent(symbol)}&startDate=20140101&endDate=20500101`,
    { Referer: 'https://www.csindex.com.cn/' },
    6000
  );
  const list = data?.data;
  if (!Array.isArray(list) || !list.length) throw new Error(`中证官网无 ${symbol} 数据`);
  const points = list
    .map((item) => {
      const d = String(item.tradeDate || '');
      const date = d.length === 8 ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}` : '';
      const value = Number(item.peg);
      return { date, value };
    })
    .filter((p) => /^\d{4}-\d{2}-\d{2}$/.test(p.date) && Number.isFinite(p.value) && p.value > 0)
    .sort((a, b) => a.date.localeCompare(b.date));
  if (!points.length) throw new Error(`中证官网无 ${symbol} 有效 PE 数据`);
  return { points, source: '中证指数官网' };
}

export async function onRequestGet(context) {
  try {
    const url = new URL(context.request.url);
    const q = url.searchParams.get('q') || '000300';
    const { symbol, name, isIndex } = await resolveStock(q);

    let result;
    if (isIndex) {
      try {
        result = await Promise.any([fetchCSIIndexPE(symbol), fetchDanjuanIndexPE(symbol, name)]);
      } catch {
        throw new Error(`未能获取到指数 ${name}(${symbol}) 的市盈率数据`);
      }
    } else {
      try {
        result = await Promise.any([fetchBaiduPE(symbol), fetchLeguleguPE(symbol)]);
      } catch {
        throw new Error(`未能获取到 ${name}(${symbol}) 的市盈率数据`);
      }
    }

    return jsonResponse({
      symbol,
      name,
      isIndex,
      source: result.source,
      cached: false,
      dates: result.points.map((p) => p.date),
      values: result.points.map((p) => Number(p.value.toFixed(2))),
    });
  } catch (err) {
    return jsonResponse({ error: err.message || 'PE 数据查询失败' }, 400);
  }
}
