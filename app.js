(() => {
  const STORAGE_LOG_KEY = 'rotation_signal_daily_v1';
  const STORAGE_WATCH_KEY = 'pe_watchlist_v1';
  const STORAGE_THEME_KEY = 'workbench_theme_v1';
  const POLL_MS = 20000;

  const DEFAULT_INDEXES = [
    { symbol: '000300', name: '沪深300' },
    { symbol: '399006', name: '创业板指' },
    { symbol: '000905', name: '中证500' },
    { symbol: '000001', name: '上证指数' },
    { symbol: '399001', name: '深证成指' },
    { symbol: '000688', name: '科创50' },
  ];

  let payload = null;
  let activeDays = 1250;
  let mainChart = null;
  let subChart = null;
  let ratchetChart = null;
  let peChart = null;

  // PE 工作台前端内存缓存（切换年份 0 网络请求，毫秒级切片重算）
  const peFullCache = new Map();
  let currentPeSymbol = '000300';
  let currentPeName = '沪深300';
  let currentPeYears = 8;
  let peInitialized = false;

  const $ = (id) => document.getElementById(id);

  function getCssVar(name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  }

  function calcPercentile(arr, x) {
    if (!arr.length) return 50;
    let cnt = 0;
    for (let i = 0; i < arr.length; i++) {
      if (arr[i] <= x) cnt++;
    }
    return (cnt / arr.length) * 100;
  }

  function formatTime(d = new Date()) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function formatDateYMD(d = new Date()) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  function isTradingTime(now = new Date()) {
    const day = now.getDay();
    if (day === 0 || day === 6) return false;
    const mins = now.getHours() * 60 + now.getMinutes();
    return (mins >= 9 * 60 + 30 && mins <= 11 * 60 + 30) || (mins >= 13 * 60 && mins <= 15 * 60);
  }

  // ==================== 主题切换 ====================
  function initTheme() {
    const saved = localStorage.getItem(STORAGE_THEME_KEY);
    const preferDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    const theme = saved || (preferDark ? 'dark' : 'light');
    document.documentElement.setAttribute('data-theme', theme);

    $('themeBtn').addEventListener('click', () => {
      const cur = document.documentElement.getAttribute('data-theme');
      const next = cur === 'dark' ? 'light' : 'dark';
      const applyTheme = () => {
        document.documentElement.setAttribute('data-theme', next);
        localStorage.setItem(STORAGE_THEME_KEY, next);
        if (payload) renderRotationCharts();
        if (peFullCache.has(currentPeSymbol)) renderPeViewFromCache(currentPeSymbol);
      };
      if (document.startViewTransition && !reduceMotionQuery.matches) {
        document.startViewTransition(applyTheme);
      } else {
        applyTheme();
      }
    });
  }

  // ==================== 1.7 弹性共享胶囊 & 2.2 按钮闭环 & 2.4 数字滚轮 ====================
  function moveSharedPill(container, activeBtn, immediate = false) {
    if (!container || !activeBtn) return;
    const pill = container.querySelector('.seg-pill');
    if (!pill) return;
    const pad = 3;
    const x = activeBtn.offsetLeft - pad;
    const w = activeBtn.offsetWidth;
    if (immediate) {
      pill.style.transition = 'none';
      pill.style.width = `${w}px`;
      pill.style.transform = `translate3d(${x}px, 0, 0)`;
      void pill.offsetWidth;
      pill.style.transition = '';
    } else {
      pill.style.width = `${w}px`;
      pill.style.transform = `translate3d(${x}px, 0, 0)`;
    }
  }

  function setMorphButtonState(btn, state, idleText, doneText = '✓ 已同步') {
    if (!btn) return;
    const label = btn.querySelector('.btn-label');
    clearTimeout(btn._morphTimer);
    btn.classList.remove('is-loading', 'is-done');

    if (state === 'loading') {
      btn.disabled = true;
      btn.classList.add('is-loading');
      if (label) label.textContent = idleText;
    } else if (state === 'done') {
      btn.disabled = false;
      btn.classList.add('is-done');
      if (label) label.textContent = doneText;
      btn._morphTimer = setTimeout(() => {
        btn.classList.remove('is-done');
        if (label) label.textContent = idleText;
      }, 1100);
    } else {
      btn.disabled = false;
      if (label) label.textContent = idleText;
    }
  }

  const reduceMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
  function animateNumericText(el, targetVal, decimals = 2, suffix = '') {
    if (!el || !Number.isFinite(targetVal)) return;
    if (el._rafId) cancelAnimationFrame(el._rafId);

    const prev = Number.isFinite(el._numVal) ? el._numVal : targetVal;
    el._numVal = targetVal;
    if (reduceMotionQuery.matches || Math.abs(prev - targetVal) < 1e-6) {
      el.textContent = `${targetVal.toFixed(decimals)}${suffix}`;
      return;
    }

    const duration = 260;
    const start = performance.now();
    const tick = (now) => {
      const t = Math.min(1, (now - start) / duration);
      const eased = 1 - Math.pow(1 - t, 3);
      const cur = prev + (targetVal - prev) * eased;
      el.textContent = `${cur.toFixed(decimals)}${suffix}`;
      if (t < 1) el._rafId = requestAnimationFrame(tick);
      else el._rafId = null;
    };
    el._rafId = requestAnimationFrame(tick);
  }

  // ==================== Tab 视图切换 ====================
  function switchTab(tab) {
    const tabsEl = $('navTabs');
    let activeBtn = null;
    tabsEl.querySelectorAll('.tab-btn').forEach((b) => {
      const isAct = b.dataset.tab === tab;
      b.classList.toggle('active', isAct);
      if (isAct) activeBtn = b;
    });
    moveSharedPill(tabsEl, activeBtn);

    $('view-rotation').classList.toggle('active', tab === 'rotation');
    $('view-pe').classList.toggle('active', tab === 'pe');

    if (tab === 'pe') {
      const yrSeg = $('peYearsSeg');
      moveSharedPill(yrSeg, yrSeg.querySelector('button.on'), true);
      if (!peInitialized) {
        peInitialized = true;
        queryPE('000300');
      }
    }
  }

  // ==================== 腾讯实时行情 (JSONP) ====================
  function fetchTencentQuote() {
    return new Promise((resolve, reject) => {
      const old = document.getElementById('tx-quote-jsonp');
      if (old) old.remove();

      const script = document.createElement('script');
      script.id = 'tx-quote-jsonp';
      script.charset = 'gbk';
      script.src = `https://qt.gtimg.cn/q=sz399006,sh512890&_=${Date.now()}`;

      const timer = setTimeout(() => {
        script.remove();
        reject(new Error('腾讯行情超时'));
      }, 6000);

      script.onload = () => {
        clearTimeout(timer);
        try {
          const rawGem = window.v_sz399006;
          const rawDiv = window.v_sh512890;
          if (!rawGem || !rawDiv) {
            reject(new Error('腾讯行情字段缺失'));
            return;
          }
          const g = rawGem.split('~');
          const v = rawDiv.split('~');
          const gemPrice = Number(g[3]);
          const gemAmountYi = Number(g[37]) / 10000;
          const gemTime = g[30] || '';
          const divEtfPct = Number(v[32]);
          const quoteDate = gemTime.length >= 8
            ? `${gemTime.slice(0, 4)}-${gemTime.slice(4, 6)}-${gemTime.slice(6, 8)}`
            : formatDateYMD();

          resolve({ gemPrice, gemAmountYi, divEtfPct, quoteDate });
        } catch (err) {
          reject(err);
        }
      };

      script.onerror = () => {
        clearTimeout(timer);
        reject(new Error('腾讯行情加载失败'));
      };
      document.head.appendChild(script);
    });
  }

  // ==================== 轮动看板渲染 ====================
  function renderMetrics(state) {
    const { ratio, pf, p5, isLiveQuote, baseDate, quoteDate, gemAmountYi, divAmountYi } = state;
    const { growthTarget, valueTarget } = payload.meta.thresholds;

    let zone = 'NEUTRAL';
    let titleHtml = '中间区域 <em>不产生调仓信号</em>';
    let posText = '维持';
    let posFoot = '无信号';
    let desc = '';

    const distGrowthPp = (pf - 10).toFixed(1);
    const distValuePp = (90 - pf).toFixed(1);

    if (pf <= 10 && p5 <= 15) {
      zone = 'GROWTH';
      titleHtml = '成长便宜区 <em>关注切向创业板</em>';
      posText = '75 / 25';
      posFoot = '需连续 5 日确认';
      desc = `全历史 ${pf.toFixed(1)}% 分位（≤10%）、5 年 ${p5.toFixed(1)}% 分位（≤15%），创业板相对红利低波处于极度便宜区间。`;
    } else if (pf >= 90 && p5 >= 85) {
      zone = 'VALUE';
      titleHtml = '红利便宜区 <em>关注切向红利低波</em>';
      posText = '25 / 75';
      posFoot = '需连续 5 日确认';
      desc = `全历史 ${pf.toFixed(1)}% 分位（≥90%）、5 年 ${p5.toFixed(1)}% 分位（≥85%），红利低波相对创业板处于极度便宜区间。`;
    } else {
      desc = `全历史 ${pf.toFixed(1)}% 分位、5 年 ${p5.toFixed(1)}% 分位，未触及任一极端区。距成长便宜 ${distGrowthPp}pp，距红利便宜 ${distValuePp}pp。`;
    }

    $('verdictCard').setAttribute('data-zone', zone);
    $('verdictTitle').innerHTML = titleHtml;
    const tagEl = $('verdictTag');
    tagEl.textContent = zone;
    tagEl.className = `tag ${zone === 'GROWTH' ? 'growth' : zone === 'VALUE' ? 'value' : ''}`;
    $('verdictDesc').textContent = desc;

    animateNumericText($('kpiRatio'), ratio, 4);
    $('kpiRatioFoot').textContent = isLiveQuote ? `实时推算 · 基准 ${baseDate}` : `收盘 · ${baseDate}`;
    animateNumericText($('kpiPf'), pf, 1, '%');
    animateNumericText($('kpiP5'), p5, 1, '%');
    $('kpiPos').textContent = posText;
    $('kpiPosFoot').textContent = posFoot;

    $('volNow').textContent = `最新 红利低波 ${Math.round(divAmountYi)} 亿 · 创业板 ${Math.round(gemAmountYi)} 亿`;

    const growthDiffPct = (growthTarget / ratio - 1) * 100;
    const valueDiffPct = (valueTarget / ratio - 1) * 100;
    const fmtPct = (v) => `${v >= 0 ? '+' : ''}${v.toFixed(1)}%`;

    $('distBody').innerHTML = `
      <tr>
        <td>成长便宜（买创业板）</td>
        <td class="num">${growthTarget.toFixed(4)}</td>
        <td class="${growthDiffPct <= 0 ? 'down' : 'up'}">${fmtPct(growthDiffPct)}</td>
        <td>75 / 25</td>
      </tr>
      <tr>
        <td>红利便宜（买红利）</td>
        <td class="num">${valueTarget.toFixed(4)}</td>
        <td class="${valueDiffPct >= 0 ? 'up' : 'down'}">${fmtPct(valueDiffPct)}</td>
        <td>25 / 75</td>
      </tr>
    `;

    updateLocalLog(quoteDate || baseDate, ratio, pf, p5, zone);
  }

  function updateLocalLog(recordDate, ratio, pf, p5, zone) {
    let logs = [];
    try {
      logs = JSON.parse(localStorage.getItem(STORAGE_LOG_KEY) || '[]');
      if (!Array.isArray(logs)) logs = [];
    } catch {
      logs = [];
    }

    const today = formatDateYMD();
    const stateLabel = zone === 'GROWTH' ? '成长便宜' : zone === 'VALUE' ? '红利便宜' : '中性';
    const existingIdx = logs.findIndex((item) => item.date === recordDate);

    if (recordDate === today) {
      const entry = {
        date: recordDate,
        ratio: Number(ratio.toFixed(4)),
        pf: Number(pf.toFixed(1)),
        p5: Number(p5.toFixed(1)),
        state: stateLabel,
      };
      if (existingIdx === -1) {
        logs.unshift(entry);
        $('cloudState').textContent = '已留存今日信号';
      } else {
        logs[existingIdx] = entry;
        $('cloudState').textContent = '今日已留存 · 已同步最新';
      }
      logs = logs.slice(0, 30);
      localStorage.setItem(STORAGE_LOG_KEY, JSON.stringify(logs));
    } else {
      if (!logs.length) {
        logs.push({
          date: recordDate,
          ratio: Number(ratio.toFixed(4)),
          pf: Number(pf.toFixed(1)),
          p5: Number(p5.toFixed(1)),
          state: stateLabel,
        });
        localStorage.setItem(STORAGE_LOG_KEY, JSON.stringify(logs));
      }
      $('cloudState').textContent = '数据非当日，跳过写入';
    }

    $('logBody').innerHTML = logs
      .slice(0, 15)
      .map(
        (r) => `
      <tr>
        <td>${r.date}</td>
        <td class="num">${Number(r.ratio).toFixed(4)}</td>
        <td>${Number(r.pf).toFixed(1)}%</td>
        <td>${Number(r.p5).toFixed(1)}%</td>
        <td>${r.state}</td>
      </tr>`
      )
      .join('');
  }

  const signalRibbonPlugin = {
    id: 'signalRibbon',
    afterDatasetsDraw(chart) {
      const { ctx, chartArea, scales, config } = chart;
      const zones = config.options?.plugins?.signalRibbon?.zones;
      if (!zones || !chartArea || !scales.x) return;

      const orange = getCssVar('--amber');
      const green = getCssVar('--green');
      const ribbonHeight = 7;
      const yTop = chartArea.bottom - ribbonHeight;
      const xScale = scales.x;
      const minIdx = Math.max(0, Math.floor(xScale.min ?? 0));
      const maxIdx = Math.min(zones.length - 1, Math.ceil(xScale.max ?? zones.length - 1));

      ctx.save();
      for (let i = minIdx; i <= maxIdx; i++) {
        const z = zones[i];
        if (z === 0) continue;
        const x0 = xScale.getPixelForValue(i);
        const x1 = i < zones.length - 1 ? xScale.getPixelForValue(i + 1) : x0 + 2;
        const w = Math.max(1.5, x1 - x0);
        if (x1 < chartArea.left || x0 > chartArea.right) continue;
        ctx.fillStyle = z === 1 ? orange : green;
        ctx.globalAlpha = 0.78;
        ctx.fillRect(
          Math.max(x0, chartArea.left),
          yTop,
          Math.min(w, chartArea.right - Math.max(x0, chartArea.left)),
          ribbonHeight
        );
      }
      ctx.restore();
    },
  };
  Chart.register(signalRibbonPlugin);

  function syncSubChartRange(min, max) {
    if (!subChart) return;
    subChart.options.scales.x.min = min;
    subChart.options.scales.x.max = max;
    subChart.update('none');
  }

  /**
   * 原生 Pointer Events 按住拖动平移（100% 可靠，替代不稳定的 plugin-zoom pan）
   */
  function attachCanvasDragPan(canvas, getChart, getTotalLen, onRangeChange) {
    let dragging = false;
    let startX = 0;
    let startMin = 0;
    let startMax = 0;

    canvas.onpointerdown = (e) => {
      if (e.button !== 0) return;
      const chart = getChart();
      const total = getTotalLen();
      if (!chart || total < 2) return;

      const xScale = chart.scales.x;
      startMin = Math.round(xScale.min ?? 0);
      startMax = Math.round(xScale.max ?? total - 1);
      if (startMax - startMin >= total - 1) return; // 处于全量范围时无需平移

      dragging = true;
      startX = e.clientX;
      canvas.classList.add('dragging');
      canvas.setPointerCapture(e.pointerId);
    };

    canvas.onpointermove = (e) => {
      if (!dragging) return;
      const chart = getChart();
      const total = getTotalLen();
      if (!chart || !chart.chartArea) return;

      const areaW = Math.max(1, chart.chartArea.width);
      const span = startMax - startMin;
      const dx = e.clientX - startX;
      const deltaIdx = Math.round((-dx / areaW) * span);

      let newMin = startMin + deltaIdx;
      let newMax = startMax + deltaIdx;
      if (newMin < 0) {
        newMin = 0;
        newMax = span;
      }
      if (newMax > total - 1) {
        newMax = total - 1;
        newMin = Math.max(0, newMax - span);
      }

      chart.options.scales.x.min = newMin;
      chart.options.scales.x.max = newMax;
      chart.update('none');
      if (onRangeChange) onRangeChange(newMin, newMax);
    };

    const endDrag = (e) => {
      if (!dragging) return;
      dragging = false;
      canvas.classList.remove('dragging');
      try {
        canvas.releasePointerCapture(e.pointerId);
      } catch {}
    };

    canvas.onpointerup = endDrag;
    canvas.onpointercancel = endDrag;
  }

  /**
   * 底部双柄时间轴滑动条控制器
   */
  function bindRangeSlider(prefix, getDates, applyRange) {
    const track = $(`${prefix}Track`);
    const sel = $(`${prefix}Sel`);
    const textEl = $(`${prefix}RangeText`);
    const minSpan = 20;

    let curMin = 0;
    let curMax = 0;

    function updateUI(min, max) {
      const dates = getDates();
      const total = dates.length;
      if (!total) return;
      curMin = Math.max(0, Math.min(total - 1, Math.round(min)));
      curMax = Math.max(curMin, Math.min(total - 1, Math.round(max)));

      const denom = Math.max(1, total - 1);
      const leftPct = (curMin / denom) * 100;
      const rightPct = (curMax / denom) * 100;
      sel.style.left = `${leftPct}%`;
      sel.style.width = `${Math.max(1.5, rightPct - leftPct)}%`;
      textEl.textContent = `${dates[curMin]} ~ ${dates[curMax]}`;
    }

    let mode = null; // 'left' | 'right' | 'move'
    let dragStartX = 0;
    let lastClientX = 0;
    let origMin = 0;
    let origMax = 0;

    track.onpointerdown = (e) => {
      const dates = getDates();
      const total = dates.length;
      if (total < 2) return;

      const handle = e.target.closest('.range-handle');
      if (handle) {
        mode = handle.dataset.role;
      } else if (e.target === sel || sel.contains(e.target)) {
        mode = 'move';
      } else {
        const rect = track.getBoundingClientRect();
        const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
        const span = curMax - curMin;
        let nextMin = Math.round(pct * (total - 1) - span / 2);
        nextMin = Math.max(0, Math.min(total - 1 - span, nextMin));
        const nextMax = nextMin + span;
        updateUI(nextMin, nextMax);
        applyRange(nextMin, nextMax);
        return;
      }

      dragStartX = e.clientX;
      lastClientX = e.clientX;
      origMin = curMin;
      origMax = curMax;
      track.setPointerCapture(e.pointerId);
    };

    track.onpointermove = (e) => {
      if (!mode) return;
      const dates = getDates();
      const total = dates.length;
      const rect = track.getBoundingClientRect();
      const deltaIdx = Math.round(((e.clientX - dragStartX) / Math.max(1, rect.width)) * (total - 1));

      // 3.2 速度倾斜日期读数 (限 ±7 deg)
      const vx = e.clientX - lastClientX;
      lastClientX = e.clientX;
      const tilt = Math.max(-7, Math.min(7, vx * 0.45));
      textEl.style.transform = `rotate(${tilt.toFixed(1)}deg)`;

      let nextMin = origMin;
      let nextMax = origMax;
      let hitEdge = false;

      if (mode === 'left') {
        const raw = origMin + deltaIdx;
        if (raw < 0) hitEdge = true;
        nextMin = Math.max(0, Math.min(origMax - minSpan, raw));
      } else if (mode === 'right') {
        const raw = origMax + deltaIdx;
        if (raw > total - 1) hitEdge = true;
        nextMax = Math.min(total - 1, Math.max(origMin + minSpan, raw));
      } else if (mode === 'move') {
        const span = origMax - origMin;
        nextMin = origMin + deltaIdx;
        nextMax = origMax + deltaIdx;
        if (nextMin < 0) {
          hitEdge = true;
          nextMin = 0;
          nextMax = span;
        }
        if (nextMax > total - 1) {
          hitEdge = true;
          nextMax = total - 1;
          nextMin = Math.max(0, nextMax - span);
        }
      }

      // 边界橡皮筋阻尼微拉伸
      sel.style.transform = hitEdge ? 'scaleX(1.03) scaleY(0.9)' : '';

      updateUI(nextMin, nextMax);
      applyRange(nextMin, nextMax);
    };

    const stop = (e) => {
      if (!mode) return;
      mode = null;
      textEl.style.transform = '';
      sel.style.transform = '';
      try {
        track.releasePointerCapture(e.pointerId);
      } catch {}
    };
    track.onpointerup = stop;
    track.onpointercancel = stop;

    return { updateUI };
  }

  let rotSliderCtrl = null;
  let peSliderCtrl = null;

  function renderRotationCharts() {
    const t0 = performance.now();
    const series = payload.series;
    const normFactor = payload.meta.normFactor;
    const { growthTarget, valueTarget } = payload.meta.thresholds;
    const growthNorm = Number((growthTarget * normFactor).toFixed(2));
    const valueNorm = Number((valueTarget * normFactor).toFixed(2));

    const labels = series.map((s) => s.d);
    const normVals = series.map((s) => s.n);
    const growthLine = series.map(() => growthNorm);
    const valueLine = series.map(() => valueNorm);
    const zones = series.map((s) => s.z);
    const gemAmts = series.map((s) => s.ga);
    const divAmts = series.map((s) => s.va);

    const total = series.length;
    const startIdx = activeDays > 0 ? Math.max(0, total - activeDays) : 0;
    const endIdx = total - 1;

    const blue = getCssVar('--blue');
    const orange = getCssVar('--amber');
    const green = getCssVar('--green');
    const text3 = getCssVar('--muted');
    const gridColor = getCssVar('--grid');

    if (mainChart) mainChart.destroy();
    if (subChart) subChart.destroy();

    mainChart = new Chart($('mainChart').getContext('2d'), {
      type: 'line',
      data: {
        labels,
        datasets: [
          {
            label: '比值',
            data: normVals,
            borderColor: blue,
            borderWidth: 1.8,
            pointRadius: 0,
            pointHoverRadius: 4,
            tension: 0.1,
          },
          {
            label: '成长便宜线',
            data: growthLine,
            borderColor: orange,
            borderWidth: 1.2,
            borderDash: [5, 5],
            pointRadius: 0,
            pointHoverRadius: 0,
          },
          {
            label: '红利便宜线',
            data: valueLine,
            borderColor: green,
            borderWidth: 1.2,
            borderDash: [5, 5],
            pointRadius: 0,
            pointHoverRadius: 0,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: false,
        interaction: { mode: 'index', intersect: false },
        scales: {
          x: {
            min: startIdx,
            max: endIdx,
            grid: { display: false },
            ticks: {
              color: text3,
              maxTicksLimit: 7,
              maxRotation: 0,
              callback(val) {
                const lbl = this.getLabelForValue(val);
                return lbl ? lbl.slice(0, 7) : '';
              },
            },
          },
          y: {
            grid: { color: gridColor },
            ticks: { color: text3 },
          },
        },
        plugins: {
          legend: { display: false },
          signalRibbon: { zones },
          tooltip: {
            callbacks: {
              title: (items) => items[0]?.label || '',
              label: (ctx) => {
                const item = series[ctx.dataIndex];
                if (ctx.datasetIndex === 0) {
                  return ` 比值 ${item.r.toFixed(4)}   归一化 ${item.n.toFixed(1)}  (全历史 ${item.pf}% / 5年 ${item.p5}%)`;
                }
                if (ctx.datasetIndex === 1) return ` 成长便宜线 ${growthTarget.toFixed(4)}`;
                return ` 红利便宜线 ${valueTarget.toFixed(4)}`;
              },
            },
          },
          zoom: {
            limits: {
              x: { min: 0, max: total - 1, minRange: 20 },
            },
            pan: { enabled: false },
            zoom: {
              wheel: { enabled: true },
              pinch: { enabled: true },
              mode: 'x',
              onZoom({ chart }) {
                const min = chart.scales.x.min;
                const max = chart.scales.x.max;
                syncSubChartRange(min, max);
                if (rotSliderCtrl) rotSliderCtrl.updateUI(min, max);
              },
            },
          },
        },
      },
    });

    rotSliderCtrl = bindRangeSlider(
      'rot',
      () => labels,
      (min, max) => {
        mainChart.options.scales.x.min = min;
        mainChart.options.scales.x.max = max;
        mainChart.update('none');
        syncSubChartRange(min, max);
      }
    );
    rotSliderCtrl.updateUI(startIdx, endIdx);

    attachCanvasDragPan(
      $('mainChart'),
      () => mainChart,
      () => labels.length,
      (min, max) => {
        syncSubChartRange(min, max);
        if (rotSliderCtrl) rotSliderCtrl.updateUI(min, max);
      }
    );

    $('mainChart').ondblclick = () => {
      const s = activeDays > 0 ? Math.max(0, series.length - activeDays) : 0;
      const e = series.length - 1;
      mainChart.options.scales.x.min = s;
      mainChart.options.scales.x.max = e;
      mainChart.update('none');
      syncSubChartRange(s, e);
      if (rotSliderCtrl) rotSliderCtrl.updateUI(s, e);
    };

    subChart = new Chart($('subChart').getContext('2d'), {
      type: 'line',
      data: {
        labels,
        datasets: [
          {
            label: '红利低波成交额',
            data: divAmts,
            yAxisID: 'yLeft',
            borderColor: orange,
            backgroundColor: getCssVar('--amber-soft'),
            borderWidth: 1.4,
            fill: true,
            pointRadius: 0,
            tension: 0.15,
          },
          {
            label: '创业板成交额',
            data: gemAmts,
            yAxisID: 'yRight',
            borderColor: blue,
            backgroundColor: getCssVar('--blue-soft'),
            borderWidth: 1.4,
            fill: true,
            pointRadius: 0,
            tension: 0.15,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: false,
        interaction: { mode: 'index', intersect: false },
        scales: {
          x: {
            min: startIdx,
            max: endIdx,
            grid: { display: false },
            ticks: {
              color: text3,
              maxTicksLimit: 7,
              maxRotation: 0,
              callback(val) {
                const lbl = this.getLabelForValue(val);
                return lbl ? lbl.slice(0, 7) : '';
              },
            },
          },
          yLeft: { position: 'left', grid: { color: gridColor }, ticks: { color: orange, maxTicksLimit: 4 } },
          yRight: { position: 'right', grid: { display: false }, ticks: { color: blue, maxTicksLimit: 4 } },
        },
        plugins: {
          legend: { display: false },
          tooltip: {
            callbacks: {
              label: (ctx) => ` ${ctx.dataset.label} ${Math.round(ctx.parsed.y)} 亿`,
            },
          },
        },
      },
    });

    // 渲染三段式单向棘轮回测模块
    if (payload.ratchet) {
      renderRatchetSection(payload.ratchet, t0);
    }
  }

  function renderRatchetSection(rt, startPerf) {
    const blue = getCssVar('--blue');
    const orange = getCssVar('--amber');
    const green = getCssVar('--green');
    const text3 = getCssVar('--muted');
    const gridColor = getCssVar('--grid');

    $('ratchetStateTag').textContent = `当前持仓 ${rt.currentWeightCyb}% 创业板 · ${100 - rt.currentWeightCyb}% 红利`;
    $('ratchetSummary').textContent = `${rt.marketState} · ETF 5年分位 ${rt.latestPercentile}% · 累计调仓 ${rt.tradeCount} 次`;

    $('rtStratAnnual').textContent = `${rt.metrics.ratchet.annualReturn}%`;
    $('rtStratFoot').textContent = `总收益 ${rt.metrics.ratchet.totalReturn}% · 最大回撤 ${rt.metrics.ratchet.maxDrawdown}%`;

    $('rtCybAnnual').textContent = `${rt.metrics.cyb.annualReturn}%`;
    $('rtCybFoot').textContent = `总收益 ${rt.metrics.cyb.totalReturn}% · 最大回撤 ${rt.metrics.cyb.maxDrawdown}%`;

    $('rtHlAnnual').textContent = `${rt.metrics.hl.annualReturn}%`;
    $('rtHlFoot').textContent = `总收益 ${rt.metrics.hl.totalReturn}% · 最大回撤 ${rt.metrics.hl.maxDrawdown}%`;

    if (ratchetChart) ratchetChart.destroy();
    ratchetChart = new Chart($('ratchetChart').getContext('2d'), {
      type: 'line',
      data: {
        labels: rt.dates,
        datasets: [
          {
            label: '棘轮策略净值',
            data: rt.navRatchet,
            borderColor: blue,
            borderWidth: 2,
            pointRadius: 0,
            tension: 0.1,
          },
          {
            label: '创业板 ETF (159915)',
            data: rt.navCyb,
            borderColor: orange,
            borderWidth: 1.3,
            pointRadius: 0,
            tension: 0.1,
          },
          {
            label: '红利低波 ETF (512890)',
            data: rt.navHl,
            borderColor: green,
            borderWidth: 1.3,
            pointRadius: 0,
            tension: 0.1,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: false,
        interaction: { mode: 'index', intersect: false },
        scales: {
          x: {
            grid: { display: false },
            ticks: {
              color: text3,
              maxTicksLimit: 7,
              maxRotation: 0,
              callback(val) {
                const lbl = this.getLabelForValue(val);
                return lbl ? lbl.slice(0, 7) : '';
              },
            },
          },
          y: {
            grid: { color: gridColor },
            ticks: { color: text3 },
          },
        },
        plugins: {
          legend: { display: false },
          tooltip: {
            callbacks: {
              label: (ctx) => ` ${ctx.dataset.label}: ${Number(ctx.parsed.y).toFixed(3)}`,
            },
          },
          zoom: {
            limits: {
              x: { min: 0, max: rt.dates.length - 1, minRange: 20 },
            },
            pan: { enabled: false },
            zoom: { wheel: { enabled: true }, pinch: { enabled: true }, mode: 'x' },
          },
        },
      },
    });

    attachCanvasDragPan(
      $('ratchetChart'),
      () => ratchetChart,
      () => rt.dates.length
    );

    $('ratchetChart').ondblclick = () => {
      ratchetChart.options.scales.x.min = 0;
      ratchetChart.options.scales.x.max = rt.dates.length - 1;
      ratchetChart.update('none');
    };
    const cost = (performance.now() - startPerf).toFixed(1);
    $('ratchetPerfChip').textContent = `本地渲染 ${cost} ms`;
  }

  async function refreshLiveQuote(manual = false) {
    const btn = $('refreshBtn');
    if (manual) setMorphButtonState(btn, 'loading', '刷新');

    try {
      const q = await fetchTencentQuote();
      const { baseDate, baseDivClose } = payload.meta;
      const estimatedDivClose = baseDivClose * (1 + q.divEtfPct / 100);
      const liveRatio = q.gemPrice / estimatedDivClose;

      const allRatios = payload.series.map((s) => s.r);
      const livePf = calcPercentile([...allRatios, liveRatio], liveRatio);
      const liveP5 = calcPercentile([...allRatios.slice(-1249), liveRatio], liveRatio);

      const trading = isTradingTime();
      $('stamp').textContent = `实时直连 · ${formatTime()}`;
      $('badge').className = `badge ${trading ? 'live' : ''}`;
      $('badgeText').textContent = trading ? '盘中实时' : '已收盘';

      renderMetrics({
        ratio: liveRatio,
        pf: livePf,
        p5: liveP5,
        isLiveQuote: true,
        baseDate,
        quoteDate: q.quoteDate,
        gemAmountYi: q.gemAmountYi,
        divAmountYi: payload.meta.baseDivAmount,
      });
      if (manual) setMorphButtonState(btn, 'done', '刷新', '✓ 已刷新');
    } catch {
      $('stamp').textContent = `本地快照 · ${formatTime()}`;
      $('badge').className = 'badge';
      $('badgeText').textContent = '显示收盘数据';
      if (manual) setMorphButtonState(btn, 'idle', '刷新');
    }
  }

  // ==================== PE 估值工作台 ====================
  function getCustomWatchlist() {
    try {
      const list = JSON.parse(localStorage.getItem(STORAGE_WATCH_KEY) || '[]');
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  let currentPeDates = [];
  let latestPeQueryId = 0;

  function moveWatchPill(immediate = false) {
    const sidebar = $('peSidebar');
    const pill = $('watchPill');
    if (!sidebar || !pill) return;
    const activeItem = sidebar.querySelector('.watch-item.active');
    if (!activeItem) {
      pill.classList.remove('visible');
      return;
    }
    const y = activeItem.getBoundingClientRect().top - sidebar.getBoundingClientRect().top;
    const h = activeItem.offsetHeight;
    pill.classList.add('visible');
    if (immediate) {
      pill.style.transition = 'none';
      pill.style.height = `${h}px`;
      pill.style.transform = `translate3d(0, ${y}px, 0)`;
      void pill.offsetWidth;
      pill.style.transition = '';
    } else {
      pill.style.height = `${h}px`;
      pill.style.transform = `translate3d(0, ${y}px, 0)`;
    }
  }

  function renderWatchlists(forceRebuild = false) {
    const idxContainer = $('indexWatchList');
    const customContainer = $('customWatchList');

    if (forceRebuild || !idxContainer.children.length) {
      idxContainer.innerHTML = DEFAULT_INDEXES.map(
        (item) => `
        <div class="watch-item ${item.symbol === currentPeSymbol ? 'active' : ''}" data-sym="${item.symbol}">
          <span class="watch-name">${item.name}</span>
          <span class="watch-code">${item.symbol}</span>
        </div>`
      ).join('');
    } else {
      idxContainer.querySelectorAll('.watch-item').forEach((el) => {
        el.classList.toggle('active', el.dataset.sym === currentPeSymbol);
      });
    }

    const custom = getCustomWatchlist();
    if (forceRebuild || customContainer.dataset.count !== String(custom.length)) {
      customContainer.dataset.count = String(custom.length);
      customContainer.innerHTML = custom.length
        ? custom
            .map(
              (item) => `
          <div class="watch-item ${item.symbol === currentPeSymbol ? 'active' : ''}" data-sym="${item.symbol}">
            <div>
              <div class="watch-name">${item.name}</div>
              <div class="watch-code">${item.symbol}</div>
            </div>
            <button class="watch-del" data-del="${item.symbol}" type="button" title="移除">×</button>
          </div>`
            )
            .join('')
        : '<div class="muted" style="font-size:12px;">暂无自选，查询后点击上方收藏</div>';
    } else {
      customContainer.querySelectorAll('.watch-item').forEach((el) => {
        el.classList.toggle('active', el.dataset.sym === currentPeSymbol);
      });
    }

    requestAnimationFrame(() => moveWatchPill(forceRebuild));
  }

  async function queryPE(q) {
    const t0 = performance.now();
    const queryStr = (q || '').trim();
    if (!queryStr) return;

    const myQueryId = ++latestPeQueryId;
    const qBtn = $('peQueryBtn');
    const peMain = document.querySelector('#view-pe .pe-main');
    setMorphButtonState(qBtn, 'loading', '查询估值');
    $('pePerfChip').textContent = '查询中…';

    try {
      let full = peFullCache.get(queryStr);
      let hitLocal = Boolean(full);

      if (!full) {
        if (peMain) peMain.classList.add('is-fetching');
        const res = await fetch(`/api/pe?q=${encodeURIComponent(queryStr)}`);
        const data = await res.json();
        if (myQueryId !== latestPeQueryId) return; // 已被更新的点击打断
        if (!res.ok) throw new Error(data.error || '查询失败');
        full = data;
        peFullCache.set(full.symbol, full);
        peFullCache.set(full.name, full);
      }

      if (myQueryId !== latestPeQueryId) return;
      const symbolChanged = currentPeSymbol !== full.symbol;
      currentPeSymbol = full.symbol;
      currentPeName = full.name;
      renderWatchlists(false);
      renderPeViewFromCache(
        full.symbol,
        hitLocal ? '前端缓存' : full.cached ? '服务端缓存' : '实时拉取',
        t0,
        symbolChanged
      );
      setMorphButtonState(qBtn, 'done', '查询估值', '✓ 已加载');
    } catch (err) {
      if (myQueryId !== latestPeQueryId) return;
      $('peTitle').innerHTML = `查询失败 <em>${err.message}</em>`;
      $('peZoneTag').textContent = 'ERROR';
      $('peZoneTag').className = 'tag growth';
      $('pePerfChip').textContent = '失败';
      setMorphButtonState(qBtn, 'idle', '查询估值');
    } finally {
      if (myQueryId === latestPeQueryId && peMain) {
        peMain.classList.remove('is-fetching');
      }
    }
  }

  let heroSwapTimer = null;
  function updatePeHeroSmooth(titleHtml, descText, tagText, tagCls, smooth) {
    const body = $('peHeroBody');
    clearTimeout(heroSwapTimer);
    if (!smooth || !body || reduceMotionQuery.matches) {
      if (body) body.classList.remove('is-swapping');
      $('peTitle').innerHTML = titleHtml;
      $('peDesc').textContent = descText;
      $('peZoneTag').textContent = tagText;
      $('peZoneTag').className = tagCls;
      return;
    }

    body.classList.add('is-swapping');
    heroSwapTimer = setTimeout(() => {
      $('peTitle').innerHTML = titleHtml;
      $('peDesc').textContent = descText;
      $('peZoneTag').textContent = tagText;
      $('peZoneTag').className = tagCls;
      body.classList.remove('is-swapping');
    }, 90);
  }

  function renderPeViewFromCache(symbol, sourceTag = '内存切片', startPerf = performance.now(), animateTransition = false) {
    const full = peFullCache.get(symbol);
    if (!full) return;

    let dates = full.dates;
    let values = full.values;

    if (currentPeYears > 0 && dates.length > 0) {
      const latest = new Date(dates[dates.length - 1]);
      latest.setFullYear(latest.getFullYear() - currentPeYears);
      const cutoff = latest.toISOString().slice(0, 10);
      let startIdx = 0;
      while (startIdx < dates.length && dates[startIdx] < cutoff) startIdx++;
      dates = dates.slice(startIdx);
      values = values.slice(startIdx);
    }

    const n = values.length;
    if (!n) return;
    currentPeDates = dates;

    let sum = 0;
    for (let i = 0; i < n; i++) sum += values[i];
    const mean = sum / n;

    let varSum = 0;
    for (let i = 0; i < n; i++) varSum += (values[i] - mean) ** 2;
    const std = n > 1 ? Math.sqrt(varSum / (n - 1)) : 0;
    const upper = mean + std;
    const lower = mean - std;

    const currentPe = values[n - 1];
    const percentile = calcPercentile(values, currentPe);

    let zoneText = '合理区间（±1σ 之间）';
    let tagText = 'FAIR';
    let tagCls = 'tag';
    if (currentPe >= upper) {
      zoneText = '高估区间（高于 均值+1σ）';
      tagText = 'HIGH';
      tagCls = 'tag growth';
    } else if (currentPe <= lower) {
      zoneText = '低估区间（低于 均值-1σ）';
      tagText = 'LOW';
      tagCls = 'tag value';
    }

    updatePeHeroSmooth(
      `${full.name} (${full.symbol}) <em>${zoneText}</em>`,
      `统计区间 ${dates[0]} 至 ${dates[n - 1]}（共 ${n} 个样本），当前市盈率处于该区间 ${percentile.toFixed(1)}% 分位。`,
      tagText,
      tagCls,
      animateTransition
    );

    animateNumericText($('peVal'), currentPe, 2);
    $('peValFoot').textContent = `最新日期 ${dates[n - 1]}`;
    animateNumericText($('pePct'), percentile, 1, '%');
    $('pePctFoot').textContent = `样本数 ${n}`;
    animateNumericText($('peMean'), mean, 2);
    $('peStdFoot').textContent = `标准差 ±${std.toFixed(2)}`;
    $('peBand').textContent = `${lower.toFixed(1)} ~ ${upper.toFixed(1)}`;
    $('peSourceFoot').textContent = `数据源：${full.source}`;

    const blue = getCssVar('--blue');
    const orange = getCssVar('--amber');
    const green = getCssVar('--green');
    const text3 = getCssVar('--muted');
    const gridColor = getCssVar('--grid');

    const upperArr = dates.map(() => Number(upper.toFixed(2)));
    const meanArr = dates.map(() => Number(mean.toFixed(2)));
    const lowerArr = dates.map(() => Number(lower.toFixed(2)));

    if (!peChart) {
      peChart = new Chart($('peChart').getContext('2d'), {
        type: 'line',
        data: {
          labels: dates,
          datasets: [
            {
              label: 'PE (TTM)',
              data: values,
              borderColor: blue,
              borderWidth: 1.8,
              pointRadius: 0,
              tension: 0.1,
            },
            {
              label: '+1σ 高估线',
              data: upperArr,
              borderColor: orange,
              borderWidth: 1.2,
              borderDash: [5, 5],
              pointRadius: 0,
            },
            {
              label: '历史均值',
              data: meanArr,
              borderColor: text3,
              borderWidth: 1.2,
              borderDash: [3, 3],
              pointRadius: 0,
            },
            {
              label: '-1σ 低估线',
              data: lowerArr,
              borderColor: green,
              borderWidth: 1.2,
              borderDash: [5, 5],
              pointRadius: 0,
            },
          ],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          animation: false,
          interaction: { mode: 'index', intersect: false },
          scales: {
            x: {
              min: 0,
              max: dates.length - 1,
              grid: { display: false },
              ticks: {
                color: text3,
                maxTicksLimit: 8,
                maxRotation: 0,
                callback(val) {
                  const lbl = this.getLabelForValue(val);
                  return lbl ? lbl.slice(0, 7) : '';
                },
              },
            },
            y: {
              grid: { color: gridColor },
              ticks: { color: text3 },
            },
          },
          plugins: {
            legend: { display: false },
            zoom: {
              limits: {
                x: { min: 0, max: dates.length - 1, minRange: 20 },
              },
              pan: { enabled: false },
              zoom: {
                wheel: { enabled: true },
                pinch: { enabled: true },
                mode: 'x',
                onZoom({ chart }) {
                  if (peSliderCtrl) peSliderCtrl.updateUI(chart.scales.x.min, chart.scales.x.max);
                },
              },
            },
          },
        },
      });

      peSliderCtrl = bindRangeSlider(
        'pe',
        () => currentPeDates,
        (min, max) => {
          peChart.options.scales.x.min = min;
          peChart.options.scales.x.max = max;
          peChart.update('none');
        }
      );

      attachCanvasDragPan(
        $('peChart'),
        () => peChart,
        () => currentPeDates.length,
        (min, max) => {
          if (peSliderCtrl) peSliderCtrl.updateUI(min, max);
        }
      );

      $('peChart').ondblclick = () => {
        peChart.options.scales.x.min = 0;
        peChart.options.scales.x.max = currentPeDates.length - 1;
        peChart.update('none');
        if (peSliderCtrl) peSliderCtrl.updateUI(0, currentPeDates.length - 1);
      };
    } else {
      // 复用已有 Chart 实例，更新颜色（适配主题切换）与数据并做平滑形变
      peChart.data.labels = dates;
      peChart.data.datasets[0].data = values;
      peChart.data.datasets[0].borderColor = blue;
      peChart.data.datasets[1].data = upperArr;
      peChart.data.datasets[1].borderColor = orange;
      peChart.data.datasets[2].data = meanArr;
      peChart.data.datasets[2].borderColor = text3;
      peChart.data.datasets[3].data = lowerArr;
      peChart.data.datasets[3].borderColor = green;

      peChart.options.scales.x.min = 0;
      peChart.options.scales.x.max = dates.length - 1;
      peChart.options.scales.x.ticks.color = text3;
      peChart.options.scales.y.grid.color = gridColor;
      peChart.options.scales.y.ticks.color = text3;
      peChart.options.plugins.zoom.limits.x.max = dates.length - 1;

      if (animateTransition && !reduceMotionQuery.matches) {
        peChart.options.animation = { duration: 280, easing: 'easeOutCubic' };
        peChart.update();
        peChart.options.animation = false;
      } else {
        peChart.update('none');
      }
    }

    if (peSliderCtrl) peSliderCtrl.updateUI(0, dates.length - 1);
    const cost = (performance.now() - startPerf).toFixed(1);
    $('pePerfChip').textContent = `${sourceTag} · ${cost} ms`;
  }

  function initPeWorkbenchEvents() {
    renderWatchlists();

    // 侧边栏点击
    $('view-pe').addEventListener('click', (e) => {
      const delBtn = e.target.closest('button[data-del]');
      if (delBtn) {
        e.stopPropagation();
        const sym = delBtn.dataset.del;
        const next = getCustomWatchlist().filter((x) => x.symbol !== sym);
        localStorage.setItem(STORAGE_WATCH_KEY, JSON.stringify(next));
        renderWatchlists(true);
        return;
      }
      const item = e.target.closest('.watch-item[data-sym]');
      if (item) {
        queryPE(item.dataset.sym);
      }
    });

    $('addWatchBtn').addEventListener('click', () => {
      if (!currentPeSymbol) return;
      const list = getCustomWatchlist();
      if (!list.some((x) => x.symbol === currentPeSymbol)) {
        list.unshift({ symbol: currentPeSymbol, name: currentPeName });
        localStorage.setItem(STORAGE_WATCH_KEY, JSON.stringify(list.slice(0, 20)));
        renderWatchlists(true);
      }
    });

    // 年份切片：0 网络请求，直接内存重算 + 1.7 弹性胶囊
    $('peYearsSeg').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-y]');
      if (!btn) return;
      $('peYearsSeg').querySelectorAll('button').forEach((b) => b.classList.remove('on'));
      btn.classList.add('on');
      moveSharedPill($('peYearsSeg'), btn);
      currentPeYears = Number(btn.dataset.y);
      if (peFullCache.has(currentPeSymbol)) {
        renderPeViewFromCache(currentPeSymbol, '零延迟切片');
      }
    });

    // 搜索框联想防抖
    let suggestTimer = null;
    const input = $('peInput');
    const menu = $('suggestMenu');

    input.addEventListener('input', () => {
      clearTimeout(suggestTimer);
      const val = input.value.trim();
      if (!val) {
        menu.classList.remove('open');
        return;
      }
      suggestTimer = setTimeout(async () => {
        try {
          const res = await fetch(`/api/suggest?q=${encodeURIComponent(val)}`);
          const data = await res.json();
          const items = data.items || [];
          if (!items.length) {
            menu.classList.remove('open');
            return;
          }
          menu.innerHTML = items
            .map(
              (it) => `
            <div class="suggest-item" data-sym="${it.symbol}">
              <span>${it.name}</span>
              <span class="muted">${it.symbol}</span>
            </div>`
            )
            .join('');
          menu.classList.add('open');
        } catch {
          menu.classList.remove('open');
        }
      }, 200);
    });

    menu.addEventListener('click', (e) => {
      const item = e.target.closest('.suggest-item[data-sym]');
      if (!item) return;
      menu.classList.remove('open');
      input.value = item.dataset.sym;
      queryPE(item.dataset.sym);
    });

    document.addEventListener('click', (e) => {
      if (!e.target.closest('.search-box')) menu.classList.remove('open');
    });

    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        menu.classList.remove('open');
        queryPE(input.value);
      }
    });

    $('peQueryBtn').addEventListener('click', () => {
      menu.classList.remove('open');
      queryPE(input.value);
    });
  }

  // ==================== 初始化入口 ====================
  async function init() {
    initTheme();

    // 滚动 1px 发丝底线
    const navEl = document.querySelector('.nav');
    const onScroll = () => navEl.classList.toggle('scrolled', window.scrollY > 8);
    window.addEventListener('scroll', onScroll, { passive: true });
    onScroll();

    // 初始化所有弹性共享胶囊初始位置
    moveSharedPill($('navTabs'), $('navTabs').querySelector('.tab-btn.active'), true);
    moveSharedPill($('seg'), $('seg').querySelector('button.on'), true);
    window.addEventListener('resize', () => {
      moveSharedPill($('navTabs'), $('navTabs').querySelector('.tab-btn.active'), true);
      moveSharedPill($('seg'), $('seg').querySelector('button.on'), true);
      moveSharedPill($('peYearsSeg'), $('peYearsSeg').querySelector('button.on'), true);
      moveWatchPill(true);
    });

    $('navTabs').addEventListener('click', (e) => {
      const btn = e.target.closest('.tab-btn[data-tab]');
      if (btn) switchTab(btn.dataset.tab);
    });

    $('seg').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-d]');
      if (!btn || !payload) return;
      $('seg').querySelectorAll('button').forEach((b) => b.classList.remove('on'));
      btn.classList.add('on');
      moveSharedPill($('seg'), btn);
      activeDays = Number(btn.dataset.d);

      const s = activeDays > 0 ? Math.max(0, payload.series.length - activeDays) : 0;
      const eIdx = payload.series.length - 1;
      mainChart.options.scales.x.min = s;
      mainChart.options.scales.x.max = eIdx;
      mainChart.update('none');
      syncSubChartRange(s, eIdx);
      if (rotSliderCtrl) rotSliderCtrl.updateUI(s, eIdx);
    });

    $('refreshBtn').addEventListener('click', () => {
      if ($('view-pe').classList.contains('active')) {
        peFullCache.delete(currentPeSymbol);
        queryPE(currentPeSymbol);
      } else {
        refreshLiveQuote(true);
      }
    });

    initPeWorkbenchEvents();

    const res = await fetch(`./data/payload.json?_=${Date.now()}`);
    if (!res.ok) throw new Error('无法加载 data/payload.json');
    payload = await res.json();

    const m = payload.meta;
    $('stamp').textContent = `本地快照 · ${formatTime()}`;
    $('badgeText').textContent = '显示收盘数据';

    renderMetrics({
      ratio: m.baseRatio,
      pf: m.basePf,
      p5: m.baseP5,
      isLiveQuote: false,
      baseDate: m.baseDate,
      quoteDate: m.baseDate,
      gemAmountYi: m.baseGemAmount,
      divAmountYi: m.baseDivAmount,
    });
    renderRotationCharts();

    await refreshLiveQuote(false);
    setInterval(() => {
      if (isTradingTime()) refreshLiveQuote(false);
    }, POLL_MS);
  }

  init().catch((err) => {
    console.error(err);
    $('verdictTitle').textContent = '数据加载失败';
    $('verdictDesc').textContent = err.message;
  });
})();
