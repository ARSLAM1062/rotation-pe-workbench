import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, '..');
const DATA_DIR = resolve(ROOT_DIR, 'data');

const CSI_URL =
  'https://www.csindex.com.cn/csindex-home/perf/index-perf?indexCode=H30269&startDate=20130101&endDate=20500101';
const EM_399006_URL =
  'https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=0.399006&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57&klt=101&fqt=0&beg=20130101&end=20500101';

/**
 * O(N log N) 二分插入计算滚动/扩张窗口分位，替代 O(N^2) 全量扫描
 */
function lowerBound(sorted, target) {
  let l = 0;
  let r = sorted.length;
  while (l < r) {
    const m = (l + r) >>> 1;
    if (sorted[m] <= target) l = m + 1;
    else r = m;
  }
  return l;
}

function insertSorted(sorted, val) {
  const idx = lowerBound(sorted, val);
  sorted.splice(idx, 0, val);
  return idx;
}

function removeSorted(sorted, val) {
  let l = 0;
  let r = sorted.length - 1;
  while (l <= r) {
    const m = (l + r) >>> 1;
    if (sorted[m] === val) {
      sorted.splice(m, 1);
      return;
    }
    if (sorted[m] < val) l = m + 1;
    else r = m - 1;
  }
}

function calcQuantileValue(sortedArr, q) {
  if (!sortedArr.length) return 0;
  const idx = Math.max(0, Math.min(sortedArr.length - 1, Math.floor((sortedArr.length - 1) * q)));
  return sortedArr[idx];
}

async function fetchCSI() {
  const res = await fetch(CSI_URL, {
    headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://www.csindex.com.cn/' },
  });
  if (!res.ok) throw new Error(`CSI fetch failed: ${res.status}`);
  const json = await res.json();
  const map = new Map();
  for (const row of json.data || []) {
    const d = row.tradeDate;
    if (!d || row.close == null) continue;
    const date = `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`;
    map.set(date, {
      close: Number(row.close),
      amountYi: Number(row.tradingValue || 0),
    });
  }
  return map;
}

async function fetchJsonWithRetry(url, headers = {}, retries = 2) {
  let lastErr;
  for (let i = 0; i <= retries; i++) {
    try {
      const opts = { signal: AbortSignal.timeout(8000) };
      if (Object.keys(headers).length) opts.headers = headers;
      const res = await fetch(url, opts);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (err) {
      lastErr = err;
      if (i < retries) await new Promise((r) => setTimeout(r, 300 * (i + 1)));
    }
  }
  throw lastErr;
}

async function fetchEastmoneyKline(secid, fqt = 0, beg = '20130101') {
  const url = `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${secid}&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57&klt=101&fqt=${fqt}&beg=${beg}&end=20500101`;
  const json = await fetchJsonWithRetry(url);
  const klines = json?.data?.klines || [];
  if (!klines.length) throw new Error(`Eastmoney(${secid}) empty`);
  const map = new Map();
  for (const line of klines) {
    const [date, , closeStr, , , , amountYuanStr] = line.split(',');
    const close = Number(closeStr);
    const amountYi = Number(amountYuanStr) / 1e8;
    if (date && Number.isFinite(close) && close > 0) {
      map.set(date, {
        close,
        amountYi: Number.isFinite(amountYi) ? Number(amountYi.toFixed(2)) : 0,
      });
    }
  }
  return map;
}

async function fetchTencentHFQ(symbol) {
  const url = `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${symbol},day,2019-01-01,2050-01-01,2500,hfq`;
  const json = await fetchJsonWithRetry(url, { 'User-Agent': 'Mozilla/5.0' });
  const node = json?.data?.[symbol];
  const klines = node?.hfqday || node?.day || [];
  if (!klines.length) throw new Error(`Tencent(${symbol}) empty`);
  const map = new Map();
  for (const row of klines) {
    const date = String(row[0] || '').slice(0, 10);
    const close = Number(row[2]);
    if (date && Number.isFinite(close) && close > 0) {
      map.set(date, { close, amountYi: 0 });
    }
  }
  return map;
}

async function fetchSinaETF(symbol) {
  const url = `https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/CN_MarketData.getKLineData?symbol=${symbol}&scale=240&ma=no&datalen=2000`;
  const list = await fetchJsonWithRetry(url);
  if (!Array.isArray(list) || !list.length) throw new Error(`Sina(${symbol}) empty`);
  const map = new Map();
  for (const row of list) {
    const date = String(row.day || '').slice(0, 10);
    const close = Number(row.close);
    if (date && Number.isFinite(close) && close > 0) {
      map.set(date, { close, amountYi: 0 });
    }
  }
  return map;
}

async function fetchETFKline(txSymbol, emSecid) {
  for (const fn of [
    () => fetchTencentHFQ(txSymbol),
    () => fetchSinaETF(txSymbol),
    () => fetchEastmoneyKline(emSecid, 2, '20190101'),
  ]) {
    try {
      return await fn();
    } catch {}
  }
  throw new Error(`All sources failed for ${txSymbol}`);
}

async function fetchSina399006Fallback() {
  const url =
    'https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/CN_MarketData.getKLineData?symbol=sz399006&scale=240&ma=no&datalen=4000';
  const list = await fetchJsonWithRetry(url);
  // 若本地已有 payload.json，则复用其历史成交额，确保成交额不丢失
  let existingAmt = new Map();
  try {
    const { readFile } = await import('node:fs/promises');
    const prev = JSON.parse(await readFile(resolve(DATA_DIR, 'payload.json'), 'utf8'));
    for (const s of prev.series || []) {
      if (s.ga > 0) existingAmt.set(s.d, s.ga);
    }
  } catch {}
  const map = new Map();
  for (const row of list || []) {
    const date = String(row.day || '').slice(0, 10);
    const close = Number(row.close);
    if (date && Number.isFinite(close) && close > 0) {
      map.set(date, { close, amountYi: existingAmt.get(date) || 0 });
    }
  }
  return map;
}

function calcBacktestMetrics(navs, dates) {
  if (navs.length < 2) return { annualReturn: 0, maxDrawdown: 0, totalReturn: 0 };
  const start = new Date(dates[0]);
  const end = new Date(dates[dates.length - 1]);
  const years = Math.max((end - start) / (365.25 * 24 * 3600 * 1000), 0.1);
  const totalRet = navs[navs.length - 1] / navs[0];
  const annualReturn = (Math.pow(totalRet, 1 / years) - 1) * 100;

  let peak = navs[0];
  let maxDD = 0;
  for (let i = 0; i < navs.length; i++) {
    const v = navs[i];
    if (v > peak) peak = v;
    const dd = (peak - v) / peak;
    if (dd > maxDD) maxDD = dd;
  }
  return {
    totalReturn: Number(((totalRet - 1) * 100).toFixed(2)),
    annualReturn: Number(annualReturn.toFixed(2)),
    maxDrawdown: Number((maxDD * 100).toFixed(2)),
  };
}

function computeRatchetBacktest(etf159915Map, etf512890Map) {
  const dates = [...etf159915Map.keys()].filter((d) => etf512890Map.has(d)).sort();
  if (dates.length < 30) return null;

  const pCyb = dates.map((d) => etf159915Map.get(d).close);
  const pHl = dates.map((d) => etf512890Map.get(d).close);
  const ratios = pCyb.map((v, i) => v / pHl[i]);

  // O(N log N) 5年滚动窗口分位
  const windowSize = 1210;
  const winSorted = [];
  const percentiles = new Array(ratios.length);
  for (let i = 0; i < ratios.length; i++) {
    const r = ratios[i];
    insertSorted(winSorted, r);
    if (i >= windowSize) {
      removeSorted(winSorted, ratios[i - windowSize]);
    }
    const leCount = lowerBound(winSorted, r);
    percentiles[i] = (leCount / winSorted.length) * 100;
  }

  let wCyb = 0.5;
  const q0 = percentiles[0];
  if (q0 <= 8) wCyb = 1.0;
  else if (q0 <= 12) wCyb = 0.7;
  else if (q0 <= 18) wCyb = 0.3;
  else if (q0 >= 92) wCyb = 0.0;
  else if (q0 >= 88) wCyb = 0.3;
  else if (q0 >= 82) wCyb = 0.7;
  else wCyb = 0.3;

  const navRatchet = [1.0];
  const navCyb = [1.0];
  const navHl = [1.0];
  let tradeCount = 0;

  for (let i = 1; i < dates.length; i++) {
    const rCyb = pCyb[i] / pCyb[i - 1] - 1;
    const rHl = pHl[i] / pHl[i - 1] - 1;
    const portRet = wCyb * rCyb + (1 - wCyb) * rHl;

    navRatchet.push(navRatchet[i - 1] * (1 + portRet));
    navCyb.push(navCyb[i - 1] * (1 + rCyb));
    navHl.push(navHl[i - 1] * (1 + rHl));

    const q = percentiles[i];
    if (q <= 18) {
      const target = q <= 8 ? 1.0 : q <= 12 ? 0.7 : 0.3;
      if (target > wCyb + 0.049) {
        wCyb = target;
        tradeCount++;
      }
    } else if (q >= 82) {
      const target = q >= 92 ? 0.0 : q >= 88 ? 0.3 : 0.7;
      if (target < wCyb - 0.049) {
        wCyb = target;
        tradeCount++;
      }
    }
  }

  const latestQ = percentiles[percentiles.length - 1];
  let marketState = '中性宽幅滞回带（锁仓静默区）';
  if (latestQ <= 8) marketState = '创业板极度低估（满仓区 ≤8%）';
  else if (latestQ <= 12) marketState = '创业板深度低估（主攻区 8%~12%）';
  else if (latestQ <= 18) marketState = '创业板初步低估（试探区 12%~18%）';
  else if (latestQ >= 92) marketState = '创业板极度高估（满仓防御 ≥92%）';
  else if (latestQ >= 88) marketState = '创业板深度高估（防御区 88%~92%）';
  else if (latestQ >= 82) marketState = '创业板初步高估（止盈区 82%~88%）';

  return {
    latestDate: dates[dates.length - 1],
    latestRatio: Number(ratios[ratios.length - 1].toFixed(4)),
    latestPercentile: Number(latestQ.toFixed(1)),
    currentWeightCyb: Number((wCyb * 100).toFixed(0)),
    marketState,
    tradeCount,
    metrics: {
      ratchet: calcBacktestMetrics(navRatchet, dates),
      cyb: calcBacktestMetrics(navCyb, dates),
      hl: calcBacktestMetrics(navHl, dates),
    },
    dates,
    navRatchet: navRatchet.map((v) => Number(v.toFixed(3))),
    navCyb: navCyb.map((v) => Number(v.toFixed(3))),
    navHl: navHl.map((v) => Number(v.toFixed(3))),
  };
}

async function main() {
  const t0 = performance.now();
  console.log('正在并行拉取 H30269、399006、159915(后复权)、512890(后复权) 全历史数据...');
  const [csiMap, gemMap, etf159915Map, etf512890Map] = await Promise.all([
    fetchCSI(),
    fetchEastmoneyKline('0.399006', 0, '20130101').catch(() => fetchSina399006Fallback()),
    fetchETFKline('sz159915', '0.159915'),
    fetchETFKline('sh512890', '1.512890'),
  ]);

  const commonDates = [...csiMap.keys()].filter((d) => gemMap.has(d)).sort();
  if (commonDates.length < 1300) {
    throw new Error(`对齐后的交易日数量过少: ${commonDates.length}`);
  }

  const fullSorted = [];
  const win5ySorted = [];
  const rawRatios = [];
  const series = [];

  let currentPosition = 'NEUTRAL';
  let growthStreak = 0;
  let valueStreak = 0;
  let lastRebalanceMonth = '';

  const baseRatio = gemMap.get(commonDates[0]).close / csiMap.get(commonDates[0]).close;
  const normFactor = 100 / baseRatio;

  for (let i = 0; i < commonDates.length; i++) {
    const date = commonDates[i];
    const gem = gemMap.get(date);
    const csi = csiMap.get(date);
    const ratio = gem.close / csi.close;
    rawRatios.push(ratio);

    insertSorted(fullSorted, ratio);
    const pf = (lowerBound(fullSorted, ratio) / fullSorted.length) * 100;

    insertSorted(win5ySorted, ratio);
    if (i >= 1250) {
      removeSorted(win5ySorted, rawRatios[i - 1250]);
    }
    const p5 = (lowerBound(win5ySorted, ratio) / win5ySorted.length) * 100;

    let rawZone = 'NEUTRAL';
    if (i >= 250) {
      if (pf <= 10 && p5 <= 15) {
        rawZone = 'GROWTH';
        growthStreak++;
        valueStreak = 0;
      } else if (pf >= 90 && p5 >= 85) {
        rawZone = 'VALUE';
        valueStreak++;
        growthStreak = 0;
      } else {
        growthStreak = 0;
        valueStreak = 0;
      }
    }

    const month = date.slice(0, 7);
    if (growthStreak >= 5 && currentPosition !== 'GROWTH' && lastRebalanceMonth !== month) {
      currentPosition = 'GROWTH';
      lastRebalanceMonth = month;
    } else if (valueStreak >= 5 && currentPosition !== 'VALUE' && lastRebalanceMonth !== month) {
      currentPosition = 'VALUE';
      lastRebalanceMonth = month;
    }

    series.push({
      d: date,
      g: Number(gem.close.toFixed(2)),
      v: Number(csi.close.toFixed(2)),
      r: Number(ratio.toFixed(4)),
      n: Number((ratio * normFactor).toFixed(2)),
      pf: Number(pf.toFixed(1)),
      p5: Number(p5.toFixed(1)),
      ga: Number(gem.amountYi.toFixed(1)),
      va: Number(csi.amountYi.toFixed(1)),
      z: rawZone === 'GROWTH' ? 1 : rawZone === 'VALUE' ? -1 : 0,
      sig: currentPosition === 'GROWTH' ? 1 : currentPosition === 'VALUE' ? -1 : 0,
    });
  }

  const latest = series[series.length - 1];
  const growthTarget = Math.min(
    calcQuantileValue(fullSorted, 0.1),
    calcQuantileValue(win5ySorted, 0.15)
  );
  const valueTarget = Math.max(
    calcQuantileValue(fullSorted, 0.9),
    calcQuantileValue(win5ySorted, 0.85)
  );

  const ratchet = computeRatchetBacktest(etf159915Map, etf512890Map);

  const payload = {
    meta: {
      updatedAt: new Date().toISOString(),
      baseDate: latest.d,
      count: series.length,
      normFactor: Number(normFactor.toFixed(4)),
      baseGemClose: latest.g,
      baseDivClose: latest.v,
      baseRatio: latest.r,
      basePf: latest.pf,
      baseP5: latest.p5,
      baseGemAmount: latest.ga,
      baseDivAmount: latest.va,
      thresholds: {
        growthTarget: Number(growthTarget.toFixed(4)),
        valueTarget: Number(valueTarget.toFixed(4)),
      },
    },
    series,
    ratchet,
  };

  await mkdir(DATA_DIR, { recursive: true });
  const outPath = resolve(DATA_DIR, 'payload.json');
  await writeFile(outPath, JSON.stringify(payload), 'utf8');

  const elapsed = (performance.now() - t0).toFixed(1);
  console.log(`已生成 ${outPath} (耗时 ${elapsed} ms)`);
  console.log(`基准日: ${latest.d} | 比值 R: ${latest.r} | 全历史分位: ${latest.pf}% | 5年分位: ${latest.p5}%`);
  if (ratchet) {
    console.log(
      `棘轮回测 -> 策略年化: ${ratchet.metrics.ratchet.annualReturn}% (最大回撤 ${ratchet.metrics.ratchet.maxDrawdown}%), 换手 ${ratchet.tradeCount} 次`
    );
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
