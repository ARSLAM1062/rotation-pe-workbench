import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3456);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

const INDEX_MAP = {
  '000300': '沪深300',
  '399006': '创业板指',
  '000905': '中证500',
  '000001': '上证指数',
  '399001': '深证成指',
  '000688': '科创50',
};

// 内存 TTL 缓存（10 分钟），极大加速重复查询与年份切换
const PE_CACHE = new Map();
const SUGGEST_CACHE = new Map();
const CACHE_TTL_MS = 10 * 60 * 1000;

function getCache(map, key) {
  const hit = map.get(key);
  if (!hit) return null;
  if (Date.now() - hit.ts > CACHE_TTL_MS) {
    map.delete(key);
    return null;
  }
  return hit.data;
}

function setCache(map, key, data) {
  if (map.size > 200) {
    const firstKey = map.keys().next().value;
    map.delete(firstKey);
  }
  map.set(key, { ts: Date.now(), data });
}

function sendJson(res, payload, status = 200, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    ...extraHeaders,
  });
  res.end(JSON.stringify(payload));
}

async function fetchJson(url, headers = {}, timeoutMs = 4500) {
  const resp = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', ...headers },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return resp.json();
}

async function suggestEastmoney(q) {
  const key = q.trim().toLowerCase();
  const cached = getCache(SUGGEST_CACHE, key);
  if (cached) return cached;

  const url = `https://searchapi.eastmoney.com/api/suggest/get?input=${encodeURIComponent(q)}&type=14&token=D43BF722C8E33BDC906FB84D85E726E1`;
  const data = await fetchJson(url);
  const list = (data?.QuotationCodeTable?.Data || [])
    .filter((item) => /^\d{6}$/.test(item.Code))
    .slice(0, 8)
    .map((item) => ({
      symbol: item.Code,
      name: item.Name,
      market: item.MktNum === '1' ? 'SH' : 'SZ',
    }));

  setCache(SUGGEST_CACHE, key, list);
  return list;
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
  if (codeMatch) {
    const code = codeMatch[1];
    try {
      const hits = await suggestEastmoney(code);
      return { symbol: code, name: hits[0]?.name || code, isIndex: false };
    } catch {
      return { symbol: code, name: code, isIndex: false };
    }
  }

  const hits = await suggestEastmoney(q);
  if (!hits.length) throw new Error(`未找到匹配的 A 股或指数：${q}`);
  return { symbol: hits[0].symbol, name: hits[0].name, isIndex: false };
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
  if (!points.length) throw new Error(`蛋卷基金无有效 PE 数据`);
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

async function fetchFullPE(symbol, name, isIndex) {
  const cacheKey = `${isIndex ? 'IDX' : 'STK'}:${symbol}`;
  const cached = getCache(PE_CACHE, cacheKey);
  if (cached) return { ...cached, cached: true };

  let result;
  if (isIndex) {
    // 指数多源并发竞速：中证指数官网（日频，含 000001 上证指数） + 蛋卷基金（含 399006/399001 深市指数）
    try {
      result = await Promise.any([fetchCSIIndexPE(symbol), fetchDanjuanIndexPE(symbol, name)]);
    } catch {
      throw new Error(`未能获取到指数 ${name}(${symbol}) 的市盈率数据`);
    }
  } else {
    // 个股多源并发竞速：百度股市通 + 乐咕乐股
    try {
      result = await Promise.any([fetchBaiduPE(symbol), fetchLeguleguPE(symbol)]);
    } catch {
      throw new Error(`未能获取到 ${name}(${symbol}) 的市盈率数据`);
    }
  }

  const fullPayload = {
    symbol,
    name,
    isIndex,
    source: result.source,
    dates: result.points.map((p) => p.date),
    values: result.points.map((p) => Number(p.value.toFixed(2))),
  };
  setCache(PE_CACHE, cacheKey, fullPayload);
  return { ...fullPayload, cached: false };
}

const server = createServer(async (req, res) => {
  const reqUrl = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
  const pathname = reqUrl.pathname;

  // 1. 搜索联想接口
  if (pathname === '/api/suggest') {
    const q = (reqUrl.searchParams.get('q') || '').trim();
    if (!q) return sendJson(res, { items: [] });
    try {
      const items = await suggestEastmoney(q);
      return sendJson(res, { items });
    } catch {
      return sendJson(res, { items: [] });
    }
  }

  // 2. PE-TTM 全量历史查询接口（支持服务端内存缓存 + 前端按年份瞬时切片）
  if (pathname === '/api/pe') {
    const t0 = performance.now();
    try {
      const q = reqUrl.searchParams.get('q') || '000300';
      const { symbol, name, isIndex } = await resolveStock(q);
      const data = await fetchFullPE(symbol, name, isIndex);
      const costMs = Number((performance.now() - t0).toFixed(1));
      return sendJson(res, { ...data, costMs });
    } catch (err) {
      return sendJson(res, { error: err.message || 'PE 数据查询失败' }, 400);
    }
  }

  // 3. 静态文件服务
  const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const filePath = resolve(__dirname, relPath);
  if (!filePath.startsWith(__dirname)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  try {
    const data = await readFile(filePath);
    const ext = extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  } catch {
    res.writeHead(404);
    res.end('Not Found');
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`创业板/红利低波轮动 & PE估值工作台已启动: http://127.0.0.1:${PORT}`);
  // 后台静默预热 6 大常用宽基指数 PE 缓存，点开即毫秒级响应
  Promise.allSettled(
    Object.entries(INDEX_MAP).map(([sym, name]) => fetchFullPE(sym, name, true))
  ).then((res) => {
    const ok = res.filter((r) => r.status === 'fulfilled').length;
    console.log(`常用指数 PE 预热完成: ${ok}/${Object.keys(INDEX_MAP).length}`);
  });
});
