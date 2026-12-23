(() => {
  const SNAPSHOT = window.TW_STOCK_SNAPSHOT || {};
  const FINMIND = 'https://api.finmindtrade.com/api/v4/data';
  const WATCH_KEY = 'tw_stock_watchlist_v2';
  const THEME_KEY = 'tw_stock_theme_v2';
  const DIR_KEY = 'tw_stock_dir_v2';
  const CACHE_PREFIX = 'tw_stock_cache_v1_';
  const CACHE_TTL_MS = 20 * 60 * 1000;
  const DEFAULT_CODES = ['2330', '0050', '2317', '2454', '8069'];

  const state = {
    codes: loadSavedCodes(),
    stocks: new Map(),
    loadingCodes: new Set(),
    errors: new Map(),
    directory: Object.entries(SNAPSHOT).map(([k, v]) => ({ id: k, name: v.n, market: v.m, industry: v.i })),
    selected: null,
    rangeDays: 60,
    overlays: { bb: true, ma5: true, ma20: false, ma60: true },
    chipMode: 'foreign',
    hoverIdx: null,
    liveMode: null,
    isRefreshing: false,
    rateLimited: false,
  };

  function readStockCache(code) {
    try {
      const raw = localStorage.getItem(CACHE_PREFIX + code);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || !Array.isArray(parsed.bars) || !parsed.bars.length) return null;
      return parsed;
    } catch (_) {
      return null;
    }
  }

  function writeStockCache(code, meta, bars) {
    try {
      const payload = JSON.stringify({ ts: Date.now(), meta, bars: bars.slice(-140) });
      localStorage.setItem(CACHE_PREFIX + code, payload);
    } catch (_) {
      // Storage quota full: clear stale stock caches and retry once
      try {
        Object.keys(localStorage).forEach((k) => {
          if (k.startsWith(CACHE_PREFIX) && !state.codes.includes(k.slice(CACHE_PREFIX.length))) {
            localStorage.removeItem(k);
          }
        });
        localStorage.setItem(CACHE_PREFIX + code, JSON.stringify({ ts: Date.now(), meta, bars: bars.slice(-120) }));
      } catch (_) {}
    }
  }

  function loadSavedCodes() {
    try {
      const raw = localStorage.getItem(WATCH_KEY);
      if (raw) {
        const arr = JSON.parse(raw);
        if (Array.isArray(arr) && arr.length) return arr;
      }
    } catch (_) {}
    return [...DEFAULT_CODES];
  }

  function saveCodes() {
    try { localStorage.setItem(WATCH_KEY, JSON.stringify(state.codes)); } catch (_) {}
  }

  function initTheme() {
    try {
      const saved = localStorage.getItem(THEME_KEY);
      if (saved === 'dark' || (!saved && window.matchMedia('(prefers-color-scheme: dark)').matches)) {
        document.documentElement.classList.add('dark');
      }
    } catch (_) {}
    document.getElementById('themeBtn').addEventListener('click', () => {
      const isDark = document.documentElement.classList.toggle('dark');
      try { localStorage.setItem(THEME_KEY, isDark ? 'dark' : 'light'); } catch (_) {}
      drawAllCharts();
    });
  }

  // Load full Taiwan stock directory (1,800+ TWSE/TPEx stocks) in background for Chinese name autocomplete
  async function loadStockDirectory() {
    try {
      const cached = JSON.parse(localStorage.getItem(DIR_KEY) || 'null');
      if (cached && Date.now() - cached.ts < 24 * 3600 * 1000 && Array.isArray(cached.list) && cached.list.length > 100) {
        state.directory = cached.list;
        return;
      }
    } catch (_) {}
    try {
      const res = await fetch(`${FINMIND}?dataset=TaiwanStockInfo`);
      if (!res.ok) return;
      const json = await res.json();
      if (json.status !== 200 || !Array.isArray(json.data)) return;
      const seen = new Map();
      for (const r of json.data) {
        if (!r.stock_id || !r.stock_name || (r.type !== 'twse' && r.type !== 'tpex')) continue;
        if (!seen.has(r.stock_id)) {
          seen.set(r.stock_id, {
            id: r.stock_id,
            name: r.stock_name,
            market: r.type === 'tpex' ? '上櫃' : '上市',
            industry: r.industry_category || '',
          });
        }
      }
      if (seen.size > 100) {
        state.directory = Array.from(seen.values());
        try { localStorage.setItem(DIR_KEY, JSON.stringify({ ts: Date.now(), list: state.directory })); } catch (_) {}
      }
    } catch (_) {}
  }

  // --- Indicator Engine ---
  const round = (v, d = 2) => (v == null || Number.isNaN(v) ? null : Math.round(v * Math.pow(10, d)) / Math.pow(10, d));

  function calcSMA(arr, p) {
    const out = new Array(arr.length).fill(null);
    let s = 0;
    for (let i = 0; i < arr.length; i++) {
      s += arr[i];
      if (i >= p) s -= arr[i - p];
      if (i >= p - 1) out[i] = round(s / p, 2);
    }
    return out;
  }

  function calcBB(closes, p = 20, mult = 2) {
    const upper = [], middle = [], lower = [], pb = [], bw = [];
    for (let i = 0; i < closes.length; i++) {
      if (i < p - 1) { upper.push(null); middle.push(null); lower.push(null); pb.push(null); bw.push(null); continue; }
      let sum = 0;
      for (let j = i - p + 1; j <= i; j++) sum += closes[j];
      const mean = sum / p;
      let sq = 0;
      for (let j = i - p + 1; j <= i; j++) sq += (closes[j] - mean) ** 2;
      const sd = Math.sqrt(sq / p);
      const u = mean + mult * sd, l = mean - mult * sd, rng = u - l;
      middle.push(round(mean, 2));
      upper.push(round(u, 2));
      lower.push(round(l, 2));
      pb.push(rng > 0 ? round(((closes[i] - l) / rng) * 100, 1) : 50);
      bw.push(mean > 0 ? round((rng / mean) * 100, 2) : 0);
    }
    return { upper, middle, lower, pb, bw };
  }

  function calcKD(bars, p = 9) {
    const k = new Array(bars.length).fill(null), d = new Array(bars.length).fill(null), cross = new Array(bars.length).fill(null);
    let pk = 50, pd = 50;
    for (let i = p - 1; i < bars.length; i++) {
      let hi = -Infinity, lo = Infinity;
      for (let j = i - p + 1; j <= i; j++) { if (bars[j].high > hi) hi = bars[j].high; if (bars[j].low < lo) lo = bars[j].low; }
      const rsv = hi > lo ? ((bars[i].close - lo) / (hi - lo)) * 100 : 50;
      const ck = (2 / 3) * pk + (1 / 3) * rsv;
      const cd = (2 / 3) * pd + (1 / 3) * ck;
      k[i] = round(ck, 2); d[i] = round(cd, 2);
      if (i > p - 1 && k[i - 1] != null && d[i - 1] != null) {
        if (k[i - 1] <= d[i - 1] && k[i] > d[i]) cross[i] = 'golden';
        else if (k[i - 1] >= d[i - 1] && k[i] < d[i]) cross[i] = 'death';
      }
      pk = ck; pd = cd;
    }
    return { k, d, cross };
  }

  function streakOf(arr) {
    let i = arr.length - 1;
    while (i >= 0 && arr[i] == null) i--;
    if (i < 0 || arr[i] === 0) return { days: 0, dir: 'neutral' };
    const isBuy = arr[i] > 0;
    let days = 0;
    while (i >= 0 && arr[i] != null && (isBuy ? arr[i] > 0 : arr[i] < 0)) { days++; i--; }
    return { days, dir: isBuy ? 'buy' : 'sell' };
  }

  function sumN(arr, n) {
    let c = 0, s = 0;
    for (let i = arr.length - 1; i >= 0 && c < n; i--) if (arr[i] != null) { s += arr[i]; c++; }
    return c ? Math.round(s) : null;
  }

  function analyze(meta, bars, sourceLabel) {
    const closes = bars.map(b => b.close);
    const ma5 = calcSMA(closes, 5), ma20 = calcSMA(closes, 20), ma60 = calcSMA(closes, 60);
    const bb = calcBB(closes, 20, 2);
    const kd = calcKD(bars, 9);
    const series = bars.map((b, i) => ({
      ...b, ma5: ma5[i], ma20: ma20[i], ma60: ma60[i],
      bbUpper: bb.upper[i], bbMiddle: bb.middle[i], bbLower: bb.lower[i], bbPercentB: bb.pb[i], bbBandwidth: bb.bw[i],
      k: kd.k[i], d: kd.d[i], kdCross: kd.cross[i],
    }));

    const lastIdx = series.length - 1;
    const lat = series[lastIdx];
    const prev = lastIdx > 0 ? series[lastIdx - 1] : null;
    const change = prev ? round(lat.close - prev.close, 2) : 0;
    const changePct = prev && prev.close ? round((change / prev.close) * 100, 2) : 0;

    const fArr = series.map(x => x.foreignNetLots), tArr = series.map(x => x.trustNetLots), dArr = series.map(x => x.dealerNetLots);
    const fStreak = streakOf(fArr);
    const f5 = sumN(fArr, 5), f20 = sumN(fArr, 20), t5 = sumN(tArr, 5), d5 = sumN(dArr, 5);
    const holds = series.filter(x => x.foreignHoldRatio != null);
    const hLat = holds[holds.length - 1]?.foreignHoldRatio ?? null;
    const h5Ago = holds.length >= 6 ? holds[holds.length - 6].foreignHoldRatio : holds[0]?.foreignHoldRatio ?? null;
    const hDelta5 = hLat != null && h5Ago != null ? round(hLat - h5Ago, 2) : null;

    let score = 0;
    const factors = [];

    // 1. Bollinger
    let bbS = 0, bbTag = '通道中性', bbTxt = '資料不足。';
    if (lat.bbMiddle != null) {
      const pb = lat.bbPercentB, bw = lat.bbBandwidth;
      const bws = series.slice(Math.max(0, lastIdx - 39)).map(x => x.bbBandwidth).filter(v => v != null);
      const avgBw = bws.reduce((a, b) => a + b, 0) / (bws.length || 1);
      const squeeze = bw < avgBw * 0.72 || bw < 7.5;
      if (pb >= 95) {
        bbS = prev && bw > (prev.bbBandwidth || bw) * 1.08 && lat.close > prev.close ? 15 : -12;
        bbTag = bbS > 0 ? '沿上軌突破' : '觸及上軌警戒';
        bbTxt = `股價接近或突破布林上軌（${lat.bbUpper}），%B 達 ${pb}%，短線乖離偏大須防獲利了結。`;
      } else if (pb >= 55) {
        bbS = 18; bbTag = '中軌之上偏多';
        bbTxt = `股價穩守 20 日中軌（${lat.bbMiddle}）之上，%B 為 ${pb}%，多方結構佔優，中軌為短線支撐。`;
      } else if (pb >= 40) {
        bbS = 2; bbTag = '中軌附近整理';
        bbTxt = `股價緊貼布林中軌（${lat.bbMiddle}）震盪（%B ${pb}%），等待方向表態。`;
      } else if (pb >= 12) {
        bbS = -16; bbTag = '中軌之下偏弱';
        bbTxt = `股價位於布林中軌（${lat.bbMiddle}）下方弱勢區（%B ${pb}%），反彈易遇中軌壓力。`;
      } else {
        bbS = 10; bbTag = '回測下軌超賣';
        bbTxt = `股價逼近或跌破布林下軌（${lat.bbLower}），%B 僅 ${pb}%，具短線反彈條件惟須防開口走空。`;
      }
      if (squeeze) bbTxt += ` 目前帶寬收斂至 ${bw}%（布林壓縮），近期留意變盤突破。`;
    }
    score += bbS;
    factors.push({ name: '布林通道 (20, 2)', tag: bbTag, sent: bbS >= 10 ? 'up' : bbS <= -10 ? 'down' : 'neutral', detail: bbTxt });

    // 2. KD
    let kdS = 0, kdTag = 'KD 中性', kdTxt = '資料不足。';
    if (lat.k != null && lat.d != null) {
      let rc = null;
      for (let i = Math.max(0, lastIdx - 2); i <= lastIdx; i++) if (series[i].kdCross) rc = { t: series[i].kdCross, ago: lastIdx - i };
      const l3 = series.slice(Math.max(0, lastIdx - 2)).map(x => x.k);
      const hiP = l3.length === 3 && l3.every(v => v != null && v >= 80);
      const loP = l3.length === 3 && l3.every(v => v != null && v <= 20);
      if (hiP) { kdS = 16; kdTag = '高檔鈍化強勢'; kdTxt = `K 值（${lat.k}）連 3 日站上 80 高檔鈍化，屬強勢主升段特徵，未死叉前偏多看待。`; }
      else if (loP) { kdS = -14; kdTag = '低檔鈍化偏弱'; kdTxt = `K 值（${lat.k}）連 3 日低於 20 低檔鈍化，空方力道未竭，宜等黃金交叉。`; }
      else if (rc?.t === 'golden') { kdS = lat.k < 45 ? 24 : 15; kdTag = lat.k < 45 ? '低檔黃金交叉' : 'KD 黃金交叉'; kdTxt = `近日出現 K（${lat.k}）上穿 D（${lat.d}）黃金交叉，短線多方動能轉強。`; }
      else if (rc?.t === 'death') { kdS = lat.k > 60 ? -24 : -15; kdTag = lat.k > 60 ? '高檔死亡交叉' : 'KD 死亡交叉'; kdTxt = `近日出現 K（${lat.k}）跌破 D（${lat.d}）死亡交叉，短線回檔風險升高。`; }
      else if (lat.k >= 80) { kdS = -8; kdTag = 'KD 超買警戒'; kdTxt = `K=${lat.k}、D=${lat.d} 進入 80 以上超買區，短線留意震盪降溫。`; }
      else if (lat.k <= 20) { kdS = 10; kdTag = 'KD 超賣區'; kdTxt = `K=${lat.k}、D=${lat.d} 處 20 以下超賣區，留意止跌回彈訊號。`; }
      else if (lat.k > lat.d) { kdS = 10; kdTag = 'KD 多方延續'; kdTxt = `K 值（${lat.k}）高於 D 值（${lat.d}），短線動能偏正。`; }
      else { kdS = -10; kdTag = 'KD 修正格局'; kdTxt = `K 值（${lat.k}）低於 D 值（${lat.d}），短線動能整理中。`; }
    }
    score += kdS;
    factors.push({ name: 'KD 隨機指標 (9, 3, 3)', tag: kdTag, sent: kdS >= 8 ? 'up' : kdS <= -8 ? 'down' : 'neutral', detail: kdTxt });

    // 3. Institutional Chips
    let cS = 0, cTag = '籌碼觀望', cTxt = '暫無近期法人籌碼資料。';
    if (f5 != null) {
      if (fStreak.dir === 'buy' && fStreak.days >= 3 && f5 > 0) { cS = 24; cTag = `外資連 ${fStreak.days} 買`; }
      else if (fStreak.dir === 'sell' && fStreak.days >= 3 && f5 < 0) { cS = -24; cTag = `外資連 ${fStreak.days} 賣`; }
      else if (f5 > 0 && (t5 || 0) > 0) { cS = 20; cTag = '土洋同買偏多'; }
      else if (f5 < 0 && (t5 || 0) < 0) { cS = -20; cTag = '法人同步調節'; }
      else if (f5 > 0) { cS = 12; cTag = '外資近 5 日偏買'; }
      else if (f5 < 0) { cS = -12; cTag = '外資近 5 日調節'; }
      if (hDelta5 != null) { if (hDelta5 >= 0.15) cS = Math.min(30, cS + 4); else if (hDelta5 <= -0.15) cS = Math.max(-30, cS - 4); }
      const fSign = v => (v > 0 ? `+${v.toLocaleString()}` : v.toLocaleString());
      const stTxt = fStreak.days >= 2 ? `外資連 ${fStreak.days} 日${fStreak.dir === 'buy' ? '買超' : '賣超'}` : `最新交易日外資 ${fSign(lat.foreignNetLots || 0)} 張`;
      cTxt = `${stTxt}，近 5 日外資累積 ${fSign(f5)} 張${t5 != null ? `、投信 ${fSign(t5)} 張` : ''}${hLat != null ? `；外資持股 ${hLat.toFixed(2)}%（5日 ${hDelta5 >= 0 ? '+' : ''}${hDelta5}%）` : ''}。`;
    }
    score += cS;
    factors.push({ name: '外資與法人籌碼', tag: cTag, sent: cS >= 10 ? 'up' : cS <= -10 ? 'down' : 'neutral', detail: cTxt });

    // 4. MA Structure
    let mS = 0, mTag = '均線整理', mTxt = '資料不足。';
    if (lat.ma5 != null && lat.ma20 != null) {
      if (lat.ma60 != null && lat.ma5 > lat.ma20 && lat.ma20 > lat.ma60 && lat.close >= lat.ma5) {
        mS = 18; mTag = '多頭排列'; mTxt = `均線多頭排列（MA5 ${lat.ma5} > MA20 ${lat.ma20} > MA60 ${lat.ma60}），中期趨勢偏多。`;
      } else if (lat.ma60 != null && lat.ma5 < lat.ma20 && lat.ma20 < lat.ma60 && lat.close < lat.ma5) {
        mS = -18; mTag = '空頭排列'; mTxt = `均線空頭排列（MA5 ${lat.ma5} < MA20 ${lat.ma20} < MA60 ${lat.ma60}），上方均線層層反壓。`;
      } else if (lat.close >= lat.ma20 && (lat.ma60 == null || lat.close >= lat.ma60)) {
        mS = 10; mTag = '站穩月季線'; mTxt = `股價站穩月線（${lat.ma20}）${lat.ma60 ? `與季線（${lat.ma60}）` : ''}之上，中期結構穩健。`;
      } else if (lat.close < lat.ma20 && lat.ma60 != null && lat.close < lat.ma60) {
        mS = -12; mTag = '跌破月季線'; mTxt = `股價跌破月線（${lat.ma20}）與季線（${lat.ma60}），中期偏弱整理。`;
      } else {
        mS = lat.close >= lat.ma5 ? 3 : -3; mTag = '均線糾結'; mTxt = `股價於短線 MA5（${lat.ma5}）與月線（${lat.ma20}）區間震盪。`;
      }
    }
    score += mS;
    factors.push({ name: '均線趨勢結構', tag: mTag, sent: mS >= 8 ? 'up' : mS <= -8 ? 'down' : 'neutral', detail: mTxt });

    score = Math.max(-100, Math.min(100, Math.round(score)));
    let signal, sent, action;
    if (score >= 40) { signal = '偏多操作'; sent = 'up'; action = '技術與籌碼共振偏多，可沿 5 日線或布林中軌觀察，留意高檔乖離風險。'; }
    else if (score >= 15) { signal = '偏多留意'; sent = 'up'; action = '結構略偏正向，建議回測支撐（布林中軌／月線）分批觀察，避免追高。'; }
    else if (score > -15) { signal = '中性觀望'; sent = 'neutral'; action = '多空分歧或區間整理，建議觀望待布林突破、KD 交叉或外資連買表態。'; }
    else if (score > -40) { signal = '謹慎保守'; sent = 'down'; action = '技術與籌碼轉弱，反彈遇中軌或月線易受壓，宜控管持股與停損。'; }
    else { signal = '偏空防守'; sent = 'down'; action = '均線、動能與法人籌碼同步偏空，建議保守防守，靜待止跌回穩訊號。'; }

    return {
      code: meta.code, name: meta.name, market: meta.market, industry: meta.industry, source: sourceLabel,
      latest: { ...lat, change, changePct, foreignHoldRatio: hLat, foreignHoldDelta5d: hDelta5 },
      chips: { fStreak, f5, f20, t5, d5, hLat, hDelta5 },
      rec: { score, signal, sent, action, factors, levels: { res: lat.bbUpper, mid: lat.bbMiddle, sup: lat.bbLower, ma60: lat.ma60 } },
      series,
    };
  }

  function expandSnapshot(code) {
    const s = SNAPSHOT[code];
    if (!s) return null;
    const bars = s.r.map(x => ({
      date: '20' + x[0], open: x[1], high: x[2], low: x[3], close: x[4], volumeLots: x[5],
      foreignNetLots: x[6], trustNetLots: x[7], dealerNetLots: x[8],
      totalInstLots: x[6] != null ? (x[6] || 0) + (x[7] || 0) + (x[8] || 0) : null,
      foreignHoldRatio: x[9],
    }));
    return analyze({ code, name: s.n, market: s.m, industry: s.i }, bars, '離線快照 (2026-12-22)');
  }

  async function fetchLiveFinMind(code) {
    const start = new Date(Date.now() - 240 * 86400000).toISOString().slice(0, 10);
    const getDS = async (ds, required = false) => {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 8000);
      try {
        const url = `${FINMIND}?dataset=${ds}&data_id=${encodeURIComponent(code)}&start_date=${start}`;
        const res = await fetch(url, { signal: ctrl.signal });
        if (res.status === 402 || res.status === 429) {
          const e = new Error('FinMind 免費 API 達每小時請求上限');
          e.isRateLimit = true;
          throw e;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const j = await res.json();
        if (j.status === 402 || j.status === 429) {
          const e = new Error(j.msg || 'FinMind 免費 API 達每小時請求上限');
          e.isRateLimit = true;
          throw e;
        }
        if (j.status !== 200 || !Array.isArray(j.data)) throw new Error(j.msg || 'API error');
        return j.data;
      } catch (err) {
        if (required || err.isRateLimit) throw err;
        return [];
      } finally { clearTimeout(t); }
    };

    // Only 3 requests per stock (directory already caches TaiwanStockInfo for 24h)
    const [pRows, iRows, hRows] = await Promise.all([
      getDS('TaiwanStockPrice', true),
      getDS('TaiwanStockInstitutionalInvestorsBuySell', false),
      getDS('TaiwanStockShareholding', false),
    ]);

    if (!pRows.length) throw new Error(`找不到股票代號「${code}」的行情資料，請確認代號是否正確`);

    const instMap = new Map();
    for (const r of iRows) {
      if (!instMap.has(r.date)) instMap.set(r.date, [0, 0, 0]);
      const e = instMap.get(r.date);
      const net = Number(r.buy || 0) - Number(r.sell || 0);
      if (r.name === 'Foreign_Investor' || r.name === 'Foreign_Dealer_Self') e[0] += net;
      else if (r.name === 'Investment_Trust') e[1] += net;
      else if (r.name === 'Dealer_self' || r.name === 'Dealer_Hedging') e[2] += net;
    }
    const holdMap = new Map();
    for (const r of hRows) if (r.ForeignInvestmentSharesRatio != null) holdMap.set(r.date, Number(r.ForeignInvestmentSharesRatio));

    const bars = pRows.filter(r => r.close > 0).map(r => {
      const im = instMap.get(r.date);
      return {
        date: r.date, open: Number(r.open), high: Number(r.max), low: Number(r.min), close: Number(r.close),
        volumeLots: Math.round(Number(r.Trading_Volume || 0) / 1000),
        foreignNetLots: im ? Math.round(im[0] / 1000) : null,
        trustNetLots: im ? Math.round(im[1] / 1000) : null,
        dealerNetLots: im ? Math.round(im[2] / 1000) : null,
        totalInstLots: im ? Math.round((im[0] + im[1] + im[2]) / 1000) : null,
        foreignHoldRatio: holdMap.has(r.date) ? holdMap.get(r.date) : null,
      };
    });

    const fromDir = state.directory.find(x => x.id === code);
    const snap = SNAPSHOT[code];
    const meta = {
      code,
      name: hRows[0]?.stock_name || fromDir?.name || snap?.n || code,
      market: fromDir?.market || snap?.m || '上市',
      industry: fromDir?.industry || snap?.i || '台股',
    };
    writeStockCache(code, meta, bars);
    return analyze(meta, bars, 'FinMind 即時日線');
  }

  function hydrateFromLocal(code) {
    const cached = readStockCache(code);
    if (cached) {
      const analyzed = analyze(cached.meta, cached.bars, '本機快取');
      state.stocks.set(code, analyzed);
      return { analyzed, fresh: Date.now() - cached.ts < CACHE_TTL_MS };
    }
    const fallback = expandSnapshot(code);
    if (fallback) {
      state.stocks.set(code, fallback);
      return { analyzed: fallback, fresh: false };
    }
    return null;
  }

  async function loadStock(code, forceRefresh = false) {
    if (!forceRefresh) {
      const cached = readStockCache(code);
      if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
        const analyzed = analyze(cached.meta, cached.bars, 'FinMind 快取');
        state.stocks.set(code, analyzed);
        state.errors.delete(code);
        if (!state.liveMode) state.liveMode = 'cache';
        return analyzed;
      }
    }

    state.loadingCodes.add(code);
    state.errors.delete(code);
    try {
      const live = await fetchLiveFinMind(code);
      state.liveMode = 'live';
      state.rateLimited = false;
      state.stocks.set(code, live);
      state.errors.delete(code);
      return live;
    } catch (err) {
      if (err.isRateLimit) state.rateLimited = true;
      const local = hydrateFromLocal(code);
      if (local) {
        if (state.liveMode !== 'live') state.liveMode = err.isRateLimit ? 'rate_limit' : 'snapshot';
        return local.analyzed;
      }
      state.errors.set(code, err.isRateLimit ? 'API 額度暫滿' : (err.name === 'AbortError' ? '連線逾時' : err.message || '讀取失敗'));
      throw err;
    } finally {
      state.loadingCodes.delete(code);
    }
  }

  // --- Formatting & Toast ---
  const fmtP = v => (v == null ? '—' : Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
  const fmtS = (v, d = 2) => (v == null ? '—' : `${v > 0 ? '+' : ''}${Number(v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d })}`);
  const fmtL = (v, signed = true) => (v == null ? '—' : `${signed && Math.round(v) > 0 ? '+' : ''}${Math.round(v).toLocaleString('en-US')}`);
  const clsDir = v => (v == null || v === 0 ? 'tw-muted' : v > 0 ? 'tw-up' : 'tw-down');
  const pillCls = sent => (sent === 'up' ? 'pill-up' : sent === 'down' ? 'pill-down' : 'pill-neutral');

  let toastT = null;
  function toast(msg, isErr = false) {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.className = `toast ${isErr ? 'error' : ''}`;
    clearTimeout(toastT);
    toastT = setTimeout(() => el.classList.add('hidden'), 4200);
  }

  function updateModeBadge() {
    const b = document.getElementById('modeBadge');
    const now = new Date().toLocaleTimeString('zh-TW', { hour12: false, hour: '2-digit', minute: '2-digit' });
    if (state.rateLimited) {
      b.textContent = `額度暫滿・快取`;
    } else if (state.liveMode === 'live') {
      b.textContent = `已更新・${now}`;
    } else if (state.liveMode === 'cache') {
      b.textContent = `快取就緒・${now}`;
    } else {
      b.textContent = '離線快照・2026-12-22';
    }
  }

  function renderWatchlist() {
    const wrap = document.getElementById('watchList');
    document.getElementById('watchCount').textContent = `${state.codes.length} 檔`;
    if (!state.codes.length) {
      wrap.innerHTML = '<div style="padding:14px;text-align:center;color:var(--muted);font-size:12px;">清單為空，請於上方新增台股代號</div>';
      return;
    }
    wrap.innerHTML = state.codes.map(code => {
      const st = state.stocks.get(code);
      const isLoading = state.loadingCodes.has(code);
      const errMsg = state.errors.get(code);
      const active = code === state.selected ? 'active' : '';
      if (!st) {
        const statusHtml = isLoading
          ? '<span class="tw-muted" style="font-weight:400">更新中…</span>'
          : `<span class="tw-up" style="font-weight:500">${errMsg || '讀取失敗'}・點此重試</span>`;
        return `<div data-code="${code}" data-retry="${isLoading ? '' : '1'}" class="watch-item ${active}">
          <button type="button" data-del="${code}" class="watch-del" title="移除 ${code}">×</button>
          <div class="watch-top"><span class="watch-code num">${code}</span></div>
          <div class="watch-mid" style="font-size:12px;">${statusHtml}</div>
        </div>`;
      }
      const l = st.latest, f5 = st.chips.f5;
      return `<div data-code="${code}" class="watch-item ${active}">
        <button type="button" data-del="${code}" class="watch-del" title="移除 ${code}">×</button>
        <div class="watch-top">
          <div class="watch-name-wrap">
            <span class="watch-code num">${st.code}</span>
            <span class="watch-name">${st.name}</span>
          </div>
          <span class="watch-price num ${clsDir(l.change)}">${fmtP(l.close)}</span>
        </div>
        <div class="watch-mid">
          <span class="signal-pill ${pillCls(st.rec.sent)}">${st.rec.signal}</span>
          <span class="watch-change num ${clsDir(l.change)}">${fmtS(l.changePct)}%</span>
        </div>
        <div class="watch-bot num">
          <span>KD ${l.k ?? '—'}/${l.d ?? '—'}</span>
          <span class="${clsDir(f5)}">${isLoading ? '同步中…' : `外5日 ${f5 != null ? fmtL(f5) + '張' : '—'}`}</span>
        </div>
      </div>`;
    }).join('');

    wrap.querySelectorAll('.watch-item').forEach(el => {
      el.addEventListener('click', e => {
        if (e.target.closest('.watch-del')) return;
        if (el.dataset.retry === '1') {
          loadStock(el.dataset.code, true)
            .then(() => { selectStock(el.dataset.code); updateModeBadge(); })
            .catch(err => { renderWatchlist(); toast(err.message || '重試失敗', true); });
          renderWatchlist();
          return;
        }
        selectStock(el.dataset.code);
      });
    });
    wrap.querySelectorAll('.watch-del').forEach(btn => {
      btn.addEventListener('click', e => { e.stopPropagation(); removeCode(btn.dataset.del); });
    });
  }

  function renderDetail() {
    const st = state.stocks.get(state.selected);
    const empty = document.getElementById('emptyBox'), wrap = document.getElementById('detailWrap');
    if (!st) { empty.classList.remove('hidden'); wrap.classList.add('hidden'); return; }
    empty.classList.add('hidden'); wrap.classList.remove('hidden');

    const l = st.latest, c = st.chips, r = st.rec;
    document.getElementById('stockName').textContent = st.name;
    document.getElementById('stockCode').textContent = st.code;
    document.getElementById('stockMarket').textContent = st.market;
    document.getElementById('stockIndustry').textContent = st.industry;
    document.getElementById('stockDate').textContent = `・${l.date}`;

    const hp = document.getElementById('heroPrice'), hc = document.getElementById('heroChange');
    hp.textContent = fmtP(l.close);
    hp.className = `hero-price num ${clsDir(l.change)}`;
    const arrow = l.change > 0 ? '▲' : l.change < 0 ? '▼' : '▬';
    hc.textContent = `${arrow} ${fmtS(l.change)} (${fmtS(l.changePct)}%)`;
    hc.className = `hero-change num ${clsDir(l.change)}`;

    const sp = document.getElementById('sigPill');
    sp.textContent = r.signal;
    sp.className = `signal-pill ${pillCls(r.sent)}`;
    document.getElementById('sigScore').textContent = `${r.score > 0 ? '+' : ''}${r.score}分`;
    document.getElementById('actionText').textContent = r.action;
    document.getElementById('lvlRes').textContent = fmtP(r.levels.res);
    document.getElementById('lvlMid').textContent = fmtP(r.levels.mid);
    document.getElementById('lvlSup').textContent = fmtP(r.levels.sup);

    document.getElementById('factorsGrid').innerHTML = r.factors.map(f => `
      <div class="factor-item">
        <div class="factor-head">
          <span class="factor-name">${f.name}</span>
          <span class="signal-pill ${pillCls(f.sent)}">${f.tag}</span>
        </div>
        <p class="factor-detail">${f.detail}</p>
      </div>`).join('');

    document.getElementById('chipTotals').innerHTML = `
      <span>近5日外資 <strong class="${clsDir(c.f5)}">${fmtL(c.f5)}</strong></span>
      <span>近20日外資 <strong class="${clsDir(c.f20)}">${fmtL(c.f20)}</strong></span>
      <span>投信5日 <strong class="${clsDir(c.t5)}">${fmtL(c.t5)}</strong></span>
    `;

    const last10 = st.series.slice(-10).reverse();
    document.getElementById('chipTbody').innerHTML = last10.map((row, idx) => {
      const oi = st.series.length - 1 - idx;
      const pc = oi > 0 ? st.series[oi - 1].close : row.open;
      const ch = row.close - pc, pct = pc ? (ch / pc) * 100 : 0;
      return `<tr>
        <td class="num">${row.date}</td>
        <td class="right num ${clsDir(ch)}">${fmtP(row.close)}</td>
        <td class="right num ${clsDir(ch)}">${fmtS(pct)}%</td>
        <td class="right num">${fmtL(row.volumeLots, false)}</td>
        <td class="right num ${clsDir(row.foreignNetLots)}">${fmtL(row.foreignNetLots)}</td>
        <td class="right num ${clsDir(row.trustNetLots)}">${fmtL(row.trustNetLots)}</td>
        <td class="right num ${clsDir(row.dealerNetLots)}">${fmtL(row.dealerNetLots)}</td>
        <td class="right num ${clsDir(row.totalInstLots)}"><strong>${fmtL(row.totalInstLots)}</strong></td>
        <td class="right num">${row.foreignHoldRatio != null ? row.foreignHoldRatio.toFixed(2) + '%' : '—'}</td>
      </tr>`;
    }).join('');

    updateReadout(null);
    drawAllCharts();
  }

  // --- Synchronized Canvas Chart Engine with Direct On-Chart Analysis ---
  const PAD = { l: 8, r: 60, t: 12, b: 20 };
  const getSlice = () => {
    const st = state.stocks.get(state.selected);
    if (!st || !st.series.length) return [];
    return state.rangeDays >= st.series.length ? st.series : st.series.slice(-state.rangeDays);
  };

  function css(name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  }

  function palette() {
    return {
      bg: css('--card'),
      text: css('--muted'),
      border: css('--border-strong'),
      grid: css('--grid'),
      cross: css('--cross'),
      up: css('--up'),
      down: css('--down'),
      bb: css('--bb'),
      bbFill: css('--bb-fill'),
      ma5: css('--ma5'),
      ma20: css('--ma20'),
      ma60: css('--ma60'),
      kdK: css('--kd-k'),
      kdD: css('--kd-d'),
      hold: css('--hold'),
    };
  }

  const CANVAS_HEIGHTS = {
    priceCanvas: 296,
    volumeCanvas: 68,
    kdCanvas: 114,
    chipCanvas: 126,
  };

  function prepCanvas(id) {
    const el = document.getElementById(id);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const rect = el.getBoundingClientRect();
    const w = Math.max(260, Math.round(rect.width || el.clientWidth || 320));
    const h = CANVAS_HEIGHTS[id] || 200;
    const targetW = Math.round(w * dpr);
    const targetH = Math.round(h * dpr);
    if (el.width !== targetW) el.width = targetW;
    if (el.height !== targetH) el.height = targetH;
    const ctx = el.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    return { ctx, w, h };
  }

  const xOf = (i, n, pw) => PAD.l + (pw / Math.max(1, n)) * (i + 0.5);

  function drawGrid(ctx, w, h, minV, maxV, steps, fmt, pal) {
    const ph = h - PAD.t - PAD.b;
    ctx.font = '11.5px ui-monospace, SFMono-Regular, monospace';
    ctx.strokeStyle = pal.grid; ctx.fillStyle = pal.text; ctx.lineWidth = 1;
    for (let s = 0; s <= steps; s++) {
      const y = PAD.t + (ph * s) / steps;
      ctx.beginPath(); ctx.moveTo(PAD.l, Math.round(y) + 0.5); ctx.lineTo(w - PAD.r, Math.round(y) + 0.5); ctx.stroke();
      ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
      ctx.fillText(fmt(maxV - ((maxV - minV) * s) / steps), w - PAD.r + 5, y);
    }
  }

  function drawDates(ctx, slice, w, h, pal) {
    const pw = w - PAD.l - PAD.r;
    ctx.fillStyle = pal.text; ctx.font = '11.5px ui-monospace, SFMono-Regular, monospace';
    ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
    const cnt = Math.min(5, slice.length);
    if (cnt < 2) return;
    for (let k = 0; k < cnt; k++) {
      const idx = Math.round((k / (cnt - 1)) * (slice.length - 1));
      ctx.fillText(slice[idx].date.slice(5), xOf(idx, slice.length, pw), h - 2);
    }
  }

  function drawCross(ctx, slice, w, h, pal) {
    if (state.hoverIdx == null || state.hoverIdx >= slice.length) return;
    const x = Math.round(xOf(state.hoverIdx, slice.length, w - PAD.l - PAD.r)) + 0.5;
    ctx.save(); ctx.strokeStyle = pal.cross; ctx.setLineDash([4, 3]); ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(x, PAD.t); ctx.lineTo(x, h - PAD.b); ctx.stroke(); ctx.restore();
  }

  function drawLine(ctx, slice, fn, yFn, pw, col, lw = 1.5, dash = false) {
    ctx.save(); ctx.strokeStyle = col; ctx.lineWidth = lw;
    if (dash) ctx.setLineDash([4, 4]);
    ctx.beginPath(); let on = false;
    for (let i = 0; i < slice.length; i++) {
      const v = fn(slice[i]);
      if (v == null || Number.isNaN(v)) { on = false; continue; }
      const x = xOf(i, slice.length, pw), y = yFn(v);
      if (!on) { ctx.moveTo(x, y); on = true; } else ctx.lineTo(x, y);
    }
    ctx.stroke(); ctx.restore();
  }

  function drawRoundRect(ctx, x, y, w, h, r) {
    if (ctx.roundRect) {
      ctx.beginPath(); ctx.roundRect(x, y, w, h, r); return;
    }
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y); ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r); ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h); ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r); ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
  }

  function drawPill(ctx, x, y, text, textCol, bgCol, borderCol, maxW) {
    ctx.save();
    ctx.font = '600 12px -apple-system, BlinkMacSystemFont, "PingFang TC", "Noto Sans TC", sans-serif';
    let t = text;
    if (maxW && ctx.measureText(t).width + 14 > maxW) {
      while (t.length > 4 && ctx.measureText(t + '…').width + 14 > maxW) t = t.slice(0, -1);
      t += '…';
    }
    const bw = ctx.measureText(t).width + 14, bh = 20;
    ctx.fillStyle = bgCol; ctx.globalAlpha = 0.92;
    drawRoundRect(ctx, x, y, bw, bh, 5); ctx.fill();
    ctx.globalAlpha = 1; ctx.strokeStyle = borderCol; ctx.lineWidth = 1; ctx.stroke();
    ctx.fillStyle = textCol; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    ctx.fillText(t, x + 7, y + bh / 2 + 0.5);
    ctx.restore();
  }

  function updateReadout(idx) {
    const slice = getSlice();
    if (!slice.length) return;
    const i = idx != null && idx < slice.length ? idx : slice.length - 1;
    const d = slice[i], prev = i > 0 ? slice[i - 1] : null;
    const ch = prev ? d.close - prev.close : 0, pct = prev && prev.close ? (ch / prev.close) * 100 : 0;
    document.getElementById('readout').innerHTML = `
      <span><strong>${d.date}</strong></span>
      <span>開 ${fmtP(d.open)} 高 ${fmtP(d.high)} 低 ${fmtP(d.low)} 收 <strong class="${clsDir(ch)}">${fmtP(d.close)} (${fmtS(pct)}%)</strong></span>
      <span>布林 [${fmtP(d.bbLower)} / ${fmtP(d.bbMiddle)} / ${fmtP(d.bbUpper)}]</span>
      <span>K ${d.k ?? '—'} D ${d.d ?? '—'}</span>
      <span class="${clsDir(d.foreignNetLots)}">外資 ${fmtL(d.foreignNetLots)}張</span>
      <span>持股 ${d.foreignHoldRatio != null ? d.foreignHoldRatio.toFixed(2) + '%' : '—'}</span>
    `;
  }

  function drawAllCharts() {
    const st = state.stocks.get(state.selected);
    const slice = getSlice();
    if (!st || !slice.length) return;
    const pal = palette();
    const sentCol = s => (s === 'up' ? pal.up : s === 'down' ? pal.down : pal.text);
    const [bbFac, kdFac, chipFac, maFac] = st.rec.factors;

    // 1. Price + Bollinger + MAs + On-chart Analysis & Level Callouts
    {
      const { ctx, w, h } = prepCanvas('priceCanvas');
      const pw = w - PAD.l - PAD.r, ph = h - PAD.t - PAD.b;
      let minP = Infinity, maxP = -Infinity;
      for (const d of slice) {
        minP = Math.min(minP, d.low); maxP = Math.max(maxP, d.high);
        if (state.overlays.bb && d.bbLower != null) { minP = Math.min(minP, d.bbLower); maxP = Math.max(maxP, d.bbUpper); }
        if (state.overlays.ma60 && d.ma60 != null) { minP = Math.min(minP, d.ma60); maxP = Math.max(maxP, d.ma60); }
      }
      const pad = (maxP - minP || 1) * 0.11; minP -= pad * 0.6; maxP += pad * 1.4;
      const yFn = v => PAD.t + ((maxP - v) / (maxP - minP)) * ph;
      drawGrid(ctx, w, h, minP, maxP, 4, v => v.toFixed(v >= 100 ? 0 : 1), pal);
      drawDates(ctx, slice, w, h, pal);

      if (state.overlays.bb) {
        const ups = [], los = [];
        for (let i = 0; i < slice.length; i++) if (slice[i].bbUpper != null) {
          const x = xOf(i, slice.length, pw);
          ups.push([x, yFn(slice[i].bbUpper)]); los.push([x, yFn(slice[i].bbLower)]);
        }
        if (ups.length > 1) {
          ctx.save(); ctx.fillStyle = pal.bbFill; ctx.beginPath();
          ups.forEach((p, idx) => idx ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1]));
          for (let j = los.length - 1; j >= 0; j--) ctx.lineTo(los[j][0], los[j][1]);
          ctx.closePath(); ctx.fill(); ctx.restore();
        }
        drawLine(ctx, slice, d => d.bbUpper, yFn, pw, pal.bb, 1.3);
        drawLine(ctx, slice, d => d.bbMiddle, yFn, pw, pal.bb, 1.1, true);
        drawLine(ctx, slice, d => d.bbLower, yFn, pw, pal.bb, 1.3);
      }
      if (state.overlays.ma5) drawLine(ctx, slice, d => d.ma5, yFn, pw, pal.ma5, 1.3);
      if (state.overlays.ma20) drawLine(ctx, slice, d => d.ma20, yFn, pw, pal.ma20, 1.3);
      if (state.overlays.ma60) drawLine(ctx, slice, d => d.ma60, yFn, pw, pal.ma60, 1.4);

      const cw = Math.max(2, Math.min(11, Math.floor((pw / slice.length) * 0.65)));
      slice.forEach((d, i) => {
        const x = xOf(i, slice.length, pw), col = d.close >= d.open ? pal.up : pal.down;
        ctx.strokeStyle = col; ctx.lineWidth = 1.2;
        ctx.beginPath(); ctx.moveTo(x, yFn(d.high)); ctx.lineTo(x, yFn(d.low)); ctx.stroke();
        const yo = yFn(d.open), yc = yFn(d.close);
        ctx.fillStyle = col; ctx.fillRect(x - cw / 2, Math.min(yo, yc), cw, Math.max(1.5, Math.abs(yc - yo)));
      });

      const lat = slice[slice.length - 1];
      const rawTags = [];
      if (state.overlays.bb && lat.bbUpper != null) {
        rawTags.push({ y: yFn(lat.bbUpper), txt: `壓${lat.bbUpper >= 100 ? Math.round(lat.bbUpper) : lat.bbUpper.toFixed(1)}`, col: pal.up });
        rawTags.push({ y: yFn(lat.bbMiddle), txt: `中${lat.bbMiddle >= 100 ? Math.round(lat.bbMiddle) : lat.bbMiddle.toFixed(1)}`, col: pal.bb });
        rawTags.push({ y: yFn(lat.bbLower), txt: `撐${lat.bbLower >= 100 ? Math.round(lat.bbLower) : lat.bbLower.toFixed(1)}`, col: pal.down });
      }
      rawTags.sort((a, b) => a.y - b.y);
      let prevY = -999;
      rawTags.forEach(tg => {
        const drawY = Math.max(PAD.t + 8, Math.min(h - PAD.b - 8, Math.max(tg.y, prevY + 17)));
        prevY = drawY;
        ctx.save(); ctx.fillStyle = tg.col;
        drawRoundRect(ctx, w - PAD.r + 2, drawY - 8, PAD.r - 4, 16, 4); ctx.fill();
        ctx.fillStyle = '#ffffff'; ctx.font = '600 11.5px ui-monospace, SFMono-Regular, monospace';
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(tg.txt, w - PAD.r / 2, drawY + 0.5, PAD.r - 6);
        ctx.restore();
      });

      const bbLine = `布林：${bbFac.tag}${lat.bbPercentB != null ? ` (%B ${lat.bbPercentB}%・寬${lat.bbBandwidth}%)` : ''} ｜ 均線：${maFac.tag}`;
      drawPill(ctx, PAD.l + 4, PAD.t + 2, bbLine, sentCol(bbFac.sent), pal.bg, sentCol(bbFac.sent), pw - 10);
      drawCross(ctx, slice, w, h, pal);
    }

    // 2. Volume + Volume Ratio Badge
    {
      const { ctx, w, h } = prepCanvas('volumeCanvas');
      const pw = w - PAD.l - PAD.r, ph = h - PAD.t - PAD.b;
      const maxV = Math.max(10, ...slice.map(d => d.volumeLots || 0)) * 1.28;
      const yFn = v => PAD.t + ((maxV - v) / maxV) * ph;
      drawGrid(ctx, w, h, 0, maxV, 2, v => v >= 10000 ? `${(v / 1000).toFixed(0)}K` : `${Math.round(v)}`, pal);
      const bw = Math.max(2, Math.min(11, Math.floor((pw / slice.length) * 0.65)));
      ctx.globalAlpha = 0.68;
      slice.forEach((d, i) => {
        const x = xOf(i, slice.length, pw), y = yFn(d.volumeLots || 0);
        ctx.fillStyle = d.close >= d.open ? pal.up : pal.down;
        ctx.fillRect(x - bw / 2, y, bw, Math.max(1, PAD.t + ph - y));
      });
      ctx.globalAlpha = 1;

      const lastVol = slice[slice.length - 1].volumeLots || 0;
      const r5 = slice.slice(-5).map(d => d.volumeLots || 0);
      const avg5 = r5.reduce((a, b) => a + b, 0) / (r5.length || 1);
      const ratio = avg5 > 0 ? lastVol / avg5 : 1;
      const vTag = ratio >= 1.35 ? '放量表態' : ratio <= 0.72 ? '縮量整理' : '量能溫和';
      drawPill(ctx, PAD.l + 4, PAD.t + 1, `今日 ${fmtL(lastVol, false)}張 · 5日均量 ${ratio.toFixed(1)}x (${vTag})`, ratio >= 1.35 ? pal.up : pal.text, pal.bg, pal.border, pw - 10);
      drawCross(ctx, slice, w, h, pal);
    }

    // 3. KD + Golden/Death Cross Callouts + Analysis Badge
    {
      const { ctx, w, h } = prepCanvas('kdCanvas');
      const pw = w - PAD.l - PAD.r, ph = h - PAD.t - PAD.b;
      const yFn = v => PAD.t + ((100 - v) / 100) * ph;
      ctx.font = '11.5px ui-monospace, SFMono-Regular, monospace';
      [80, 50, 20].forEach(lvl => {
        const y = Math.round(yFn(lvl)) + 0.5;
        ctx.save(); ctx.strokeStyle = lvl === 50 ? pal.grid : pal.border;
        if (lvl !== 50) ctx.setLineDash([4, 4]);
        ctx.beginPath(); ctx.moveTo(PAD.l, y); ctx.lineTo(w - PAD.r, y); ctx.stroke(); ctx.restore();
        ctx.fillStyle = pal.text; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
        ctx.fillText(String(lvl), w - PAD.r + 5, y);
      });
      drawLine(ctx, slice, d => d.k, yFn, pw, pal.kdK, 1.8);
      drawLine(ctx, slice, d => d.d, yFn, pw, pal.kdD, 1.8);

      const crosses = [];
      slice.forEach((d, i) => {
        if (!d.kdCross || d.k == null) return;
        const x = xOf(i, slice.length, pw), y = yFn(d.k);
        ctx.beginPath(); ctx.arc(x, y, 3.8, 0, Math.PI * 2);
        ctx.fillStyle = d.kdCross === 'golden' ? pal.up : pal.down; ctx.fill();
        ctx.strokeStyle = pal.bg; ctx.lineWidth = 1.2; ctx.stroke();
        crosses.push({ x, y, type: d.kdCross });
      });

      let lastLX = -999;
      crosses.slice(-2).forEach(cr => {
        if (cr.x - lastLX < 52 || cr.x < PAD.l + 110) return;
        lastLX = cr.x;
        const txt = cr.type === 'golden' ? '▲金叉' : '▼死叉';
        const col = cr.type === 'golden' ? pal.up : pal.down;
        const ly = cr.y > PAD.t + ph * 0.5 ? cr.y - 16 : cr.y + 14;
        ctx.save();
        ctx.font = '700 12px -apple-system, BlinkMacSystemFont, "PingFang TC", sans-serif';
        const tw = ctx.measureText(txt).width;
        const tx = Math.max(PAD.l + 4, Math.min(w - PAD.r - tw - 6, cr.x - tw / 2));
        ctx.fillStyle = pal.bg; ctx.globalAlpha = 0.88;
        ctx.fillRect(tx - 2, ly - 8, tw + 4, 16);
        ctx.globalAlpha = 1; ctx.fillStyle = col;
        ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
        ctx.fillText(txt, tx, ly);
        ctx.restore();
      });

      const lat = slice[slice.length - 1];
      drawPill(ctx, PAD.l + 4, PAD.t + 1, `${kdFac.tag} · K ${lat.k ?? '—'} / D ${lat.d ?? '—'}`, sentCol(kdFac.sent), pal.bg, sentCol(kdFac.sent), pw - 10);
      drawCross(ctx, slice, w, h, pal);
    }

    // 4. Institutional Chips + Holding % + Verdict Badge
    {
      const { ctx, w, h } = prepCanvas('chipCanvas');
      const pw = w - PAD.l - PAD.r, ph = h - PAD.t - PAD.b;
      const getV = state.chipMode === 'total' ? d => d.totalInstLots : state.chipMode === 'trust' ? d => d.trustNetLots : d => d.foreignNetLots;
      const vals = slice.map(getV).filter(v => v != null);
      const maxA = Math.max(10, ...vals.map(v => Math.abs(v))) * 1.18;
      const yFn = v => PAD.t + ((maxA - v) / (maxA * 2)) * ph;
      const zY = yFn(0);
      drawGrid(ctx, w, h, -maxA, maxA, 2, v => Math.abs(v) >= 10000 ? `${(v / 1000).toFixed(0)}K` : `${Math.round(v)}`, pal);
      drawDates(ctx, slice, w, h, pal);

      ctx.strokeStyle = pal.border; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(PAD.l, Math.round(zY) + 0.5); ctx.lineTo(w - PAD.r, Math.round(zY) + 0.5); ctx.stroke();

      const bw = Math.max(2, Math.min(11, Math.floor((pw / slice.length) * 0.65)));
      ctx.globalAlpha = 0.8;
      slice.forEach((d, i) => {
        const v = getV(d); if (v == null) return;
        const x = xOf(i, slice.length, pw), y = yFn(v);
        ctx.fillStyle = v >= 0 ? pal.up : pal.down;
        ctx.fillRect(x - bw / 2, Math.min(y, zY), bw, Math.max(1.5, Math.abs(zY - y)));
      });
      ctx.globalAlpha = 1;

      const hVals = slice.map(d => d.foreignHoldRatio).filter(v => v != null);
      if (hVals.length >= 2) {
        const mn = Math.min(...hVals), mx = Math.max(...hVals);
        const padH = Math.max(0.4, mx - mn) * 0.25;
        const hy = v => PAD.t + ((mx + padH - v) / (mx - mn + 2 * padH)) * ph;
        drawLine(ctx, slice, d => d.foreignHoldRatio, hy, pw, pal.hold, 1.9);
        ctx.font = '11.5px ui-monospace, SFMono-Regular, monospace';
        const rngTxt = `持股區間 ${mn.toFixed(1)}%~${mx.toFixed(1)}%`;
        const tw = ctx.measureText(rngTxt).width + 8;
        ctx.fillStyle = pal.bg; ctx.globalAlpha = 0.86;
        ctx.fillRect(PAD.l + 4, PAD.t + ph - 17, tw, 16);
        ctx.globalAlpha = 1; ctx.fillStyle = pal.hold;
        ctx.textAlign = 'left'; ctx.textBaseline = 'bottom';
        ctx.fillText(rngTxt, PAD.l + 8, PAD.t + ph - 2);
      }

      const c = st.chips;
      const holdPart = c.hLat != null ? ` · 持股 ${c.hLat.toFixed(2)}%${c.hDelta5 != null ? `(${fmtS(c.hDelta5)}%)` : ''}` : '';
      const chipSummary = state.chipMode === 'trust'
        ? `投信近5日 ${fmtL(c.t5)}張${holdPart}`
        : state.chipMode === 'total'
        ? `${chipFac.tag} · 外資5日 ${fmtL(c.f5)} / 投信 ${fmtL(c.t5)}張`
        : `${chipFac.tag} · 5日 ${fmtL(c.f5)}張${holdPart}`;
      drawPill(ctx, PAD.l + 4, PAD.t + 1, chipSummary, sentCol(chipFac.sent), pal.bg, sentCol(chipFac.sent), pw - 10);
      drawCross(ctx, slice, w, h, pal);
    }
  }

  // --- Actions ---
  async function refreshAll(forceRefresh = false) {
    if (state.isRefreshing) return;
    state.isRefreshing = true;
    const btn = document.getElementById('refreshBtn');
    const icon = document.getElementById('refreshIcon');
    btn.disabled = true;
    icon.classList.add('spinning');

    // Step 1: Instant 0ms hydration from localStorage cache or embedded snapshot so UI never hangs
    let anyHydrated = false;
    for (const c of state.codes) {
      if (!state.stocks.has(c)) {
        const local = hydrateFromLocal(c);
        if (local) anyHydrated = true;
      }
    }
    if (!state.selected || !state.codes.includes(state.selected)) {
      state.selected = state.codes[0] || null;
    }
    if (anyHydrated) {
      if (!state.liveMode) state.liveMode = 'cache';
      updateModeBadge();
      renderDetail();
    }

    // Prioritize selected stock first, then remaining codes
    const ordered = state.selected
      ? [state.selected, ...state.codes.filter(c => c !== state.selected)]
      : [...state.codes];

    // Mark stocks that actually need a network fetch as loading
    const toFetch = ordered.filter(c => {
      if (forceRefresh) return true;
      const cached = readStockCache(c);
      return !cached || Date.now() - cached.ts >= CACHE_TTL_MS;
    });
    toFetch.forEach(c => state.loadingCodes.add(c));
    renderWatchlist();

    // Step 2: Controlled concurrency (2 at a time) + progressive UI updates + rate-limit short-circuit
    let hitRateLimit = false;
    let idx = 0;
    const worker = async () => {
      while (idx < toFetch.length) {
        const code = toFetch[idx++];
        if (hitRateLimit) {
          state.loadingCodes.delete(code);
          if (!state.stocks.has(code)) {
            hydrateFromLocal(code);
            if (!state.stocks.has(code)) state.errors.set(code, 'API 額度暫滿');
          }
          renderWatchlist();
          continue;
        }
        try {
          await loadStock(code, forceRefresh);
        } catch (err) {
          if (err && err.isRateLimit) hitRateLimit = true;
        }
        renderWatchlist();
        if (code === state.selected) renderDetail();
      }
    };

    try {
      await Promise.all([worker(), worker()]);
    } finally {
      state.loadingCodes.clear();
      state.isRefreshing = false;
      btn.disabled = false;
      icon.classList.remove('spinning');
      updateModeBadge();
      renderWatchlist();
      renderDetail();
      if (hitRateLimit) {
        toast('FinMind 免費 API 暫達每小時上限，已自動改顯示快取資料，稍後將自動恢復', true);
      }
    }
  }

  function selectStock(code) {
    state.selected = code;
    state.hoverIdx = null;
    renderWatchlist();
    renderDetail();
  }

  async function addCode(raw) {
    const code = String(raw || '').trim().toUpperCase();
    if (!/^[0-9A-Z]{4,6}$/.test(code)) {
      toast('請輸入 4~6 碼台灣股票代號（如 2330、00878、2603）', true);
      return;
    }
    const btn = document.getElementById('addBtn');
    btn.disabled = true; btn.textContent = '抓取中…';
    try {
      const st = await loadStock(code, false);
      if (!state.codes.includes(code)) {
        state.codes.unshift(code);
        saveCodes();
      }
      state.selected = code;
      document.getElementById('codeInput').value = '';
      document.getElementById('quickDrop').classList.add('hidden');
      updateModeBadge();
      renderWatchlist();
      renderDetail();
      toast(`已加入 ${st.code} ${st.name} 並完成分析`);
    } catch (err) {
      toast(err.message || `讀取 ${code} 失敗`, true);
    } finally {
      btn.disabled = false; btn.textContent = '+ 加入';
    }
  }

  function removeCode(code) {
    state.codes = state.codes.filter(c => c !== code);
    state.errors.delete(code);
    state.loadingCodes.delete(code);
    saveCodes();
    if (state.selected === code) state.selected = state.codes[0] || null;
    renderWatchlist();
    renderDetail();
    toast(`已移除 ${code}`);
  }

  function showDropdown(q) {
    const drop = document.getElementById('quickDrop');
    const query = String(q || '').trim().toUpperCase();
    const list = state.directory;
    const matches = list
      .filter(it => !query || it.id.toUpperCase().includes(query) || it.name.toUpperCase().includes(query))
      .sort((a, b) => {
        const ae = a.id === query ? 0 : a.id.startsWith(query) ? 1 : 2;
        const be = b.id === query ? 0 : b.id.startsWith(query) ? 1 : 2;
        return ae - be || a.id.localeCompare(b.id);
      })
      .slice(0, 10);
    if (!matches.length) { drop.classList.add('hidden'); return; }
    drop.innerHTML = matches.map(m => `
      <button type="button" data-pick="${m.id}" class="search-opt">
        <span><span class="search-opt-code num">${m.id}</span>${m.name}</span>
        <span class="search-opt-meta">${m.market}${m.industry ? '・' + m.industry : ''}</span>
      </button>`).join('');
    drop.classList.remove('hidden');
    drop.querySelectorAll('[data-pick]').forEach(b => b.addEventListener('click', () => addCode(b.dataset.pick)));
  }

  // Bindings
  document.getElementById('addForm').addEventListener('submit', e => { e.preventDefault(); addCode(document.getElementById('codeInput').value); });
  const inp = document.getElementById('codeInput');
  inp.addEventListener('focus', () => showDropdown(inp.value));
  inp.addEventListener('input', () => showDropdown(inp.value));
  document.addEventListener('click', e => { if (!e.target.closest('.search-box')) document.getElementById('quickDrop').classList.add('hidden'); });
  document.getElementById('refreshBtn').addEventListener('click', () => refreshAll(true));

  document.querySelectorAll('.range-btn').forEach(b => b.addEventListener('click', () => {
    document.querySelectorAll('.range-btn').forEach(x => x.classList.remove('active'));
    b.classList.add('active');
    state.rangeDays = Number(b.dataset.range);
    state.hoverIdx = null;
    updateReadout(null);
    drawAllCharts();
  }));

  ['BB', 'MA5', 'MA20', 'MA60'].forEach(k => {
    document.getElementById('chk' + k).addEventListener('change', e => {
      state.overlays[k.toLowerCase()] = e.target.checked;
      drawAllCharts();
    });
  });

  document.getElementById('chipMode').addEventListener('change', e => {
    state.chipMode = e.target.value;
    const t = { foreign: '外資買賣超（張）＆ 外資持股比例（%）', total: '三大法人合計買賣超（張）＆ 外資持股比例（%）', trust: '投信買賣超（張）＆ 外資持股比例（%）' };
    document.getElementById('chipTitle').textContent = t[state.chipMode];
    drawAllCharts();
  });

  let rafDrawId = null;
  function scheduleDraw() {
    if (rafDrawId !== null) return;
    rafDrawId = requestAnimationFrame(() => {
      rafDrawId = null;
      drawAllCharts();
    });
  }

  ['priceCanvas', 'volumeCanvas', 'kdCanvas', 'chipCanvas'].forEach(id => {
    const el = document.getElementById(id);
    const handleX = cx => {
      const slice = getSlice(); if (!slice.length) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0) return;
      const r = Math.max(0, Math.min(0.9999, (cx - rect.left - PAD.l) / Math.max(1, rect.width - PAD.l - PAD.r)));
      const idx = Math.floor(r * slice.length);
      if (idx !== state.hoverIdx) { state.hoverIdx = idx; updateReadout(idx); scheduleDraw(); }
    };
    el.addEventListener('mousemove', e => handleX(e.clientX));
    el.addEventListener('mouseleave', () => { state.hoverIdx = null; updateReadout(null); scheduleDraw(); });

    let touchStartX = 0, touchStartY = 0, touchMode = null;
    el.addEventListener('touchstart', e => {
      if (!e.touches || !e.touches[0]) return;
      touchStartX = e.touches[0].clientX;
      touchStartY = e.touches[0].clientY;
      touchMode = null;
      handleX(touchStartX);
    }, { passive: true });
    el.addEventListener('touchmove', e => {
      if (!e.touches || !e.touches[0]) return;
      const dx = Math.abs(e.touches[0].clientX - touchStartX);
      const dy = Math.abs(e.touches[0].clientY - touchStartY);
      if (touchMode === null && (dx > 6 || dy > 6)) {
        touchMode = dx >= dy ? 'scrub' : 'scroll';
      }
      if (touchMode === 'scrub') {
        handleX(e.touches[0].clientX);
      }
    }, { passive: true });
    el.addEventListener('touchend', () => { touchMode = null; }, { passive: true });
    el.addEventListener('touchcancel', () => { touchMode = null; }, { passive: true });
  });

  let rT = null;
  let lastWinW = window.innerWidth;
  window.addEventListener('resize', () => {
    if (window.innerWidth === lastWinW) return;
    lastWinW = window.innerWidth;
    clearTimeout(rT);
    rT = setTimeout(drawAllCharts, 100);
  });

  // --- Daily Pre/Post-Market AI Brief ---
  const briefState = { data: null, activeSession: 'pre', open: false };

  function escapeHtml(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function renderMarketBrief() {
    const sec = document.getElementById('briefSection');
    const data = briefState.data;
    if (!data || (!data.pre && !data.post)) {
      sec.classList.add('hidden');
      return;
    }
    sec.classList.remove('hidden');

    const b = data[briefState.activeSession] || data[data.latestSession] || data.pre || data.post;
    if (!b) return;

    document.getElementById('briefSessionTag').textContent = `${b.sessionLabel} ${b.date.slice(5)}`;
    const pill = document.getElementById('briefOutlookPill');
    pill.textContent = b.outlook;
    pill.className = `signal-pill ${pillCls(b.outlookSentiment)}`;
    document.getElementById('briefHeadline').textContent = b.headline;

    const byKey = Object.fromEntries((b.indices || []).map(x => [x.key, x]));
    const miniItems = [byKey.twii, byKey.sox, byKey.tsm].filter(x => x && x.changePct != null);
    document.getElementById('briefMiniIndices').innerHTML = miniItems
      .map(x => `<span>${x.label.replace('費城半導體', '費半').replace('台積電 ADR', 'ADR')} <strong class="${clsDir(x.changePct)}">${fmtS(x.changePct)}%</strong></span>`)
      .join('');

    const tabPre = document.getElementById('briefTabPre');
    const tabPost = document.getElementById('briefTabPost');
    tabPre.disabled = !data.pre;
    tabPost.disabled = !data.post;
    tabPre.classList.toggle('active', b.session === 'pre');
    tabPost.classList.toggle('active', b.session === 'post');

    document.getElementById('briefEngineBadge').textContent =
      b.engine === 'gemini' ? `Gemini AI 研報` : '規則摘要（設定 GEMINI_API_KEY 升級 AI）';
    document.getElementById('briefUpdatedMeta').textContent = `更新 ${b.date} ${b.time} (台灣時間)`;

    // Indices + TAIEX Institutional Total
    const idxCards = (b.indices || []).map(x => `
      <div class="brief-idx-card">
        <div class="brief-idx-label">${escapeHtml(x.label)}</div>
        <div class="brief-idx-val">${x.close != null ? Number(x.close).toLocaleString('en-US') : '—'}</div>
        <div class="brief-idx-pct ${clsDir(x.changePct)}">${x.changePct != null ? fmtS(x.changePct) + '%' : '—'}</div>
      </div>`);
    if (b.instTotal) {
      const fb = b.instTotal.foreignBillion;
      idxCards.push(`
        <div class="brief-idx-card">
          <div class="brief-idx-label">大盤外資 (${b.instTotal.date.slice(5)})</div>
          <div class="brief-idx-val ${clsDir(fb)}">${fb >= 0 ? '+' : ''}${fb}億</div>
          <div class="brief-idx-pct ${clsDir(b.instTotal.totalBillion)}">三大 ${b.instTotal.totalBillion >= 0 ? '+' : ''}${b.instTotal.totalBillion}億</div>
        </div>`);
    }
    document.getElementById('briefIndicesGrid').innerHTML = idxCards.join('');

    document.getElementById('briefSummary').textContent = b.summary;
    document.getElementById('briefBullList').innerHTML = (b.bullCase || []).map(t => `<li>${escapeHtml(t)}</li>`).join('');
    document.getElementById('briefBearList').innerHTML = (b.bearCase || []).map(t => `<li>${escapeHtml(t)}</li>`).join('');

    document.getElementById('briefCatalysts').innerHTML = (b.catalysts || []).map(c => `
      <div class="brief-cat-row">
        <span class="signal-pill ${pillCls(c.sentiment)}">${escapeHtml(c.topic)}</span>
        <span>${escapeHtml(c.impact)}</span>
      </div>`).join('');

    document.getElementById('briefWatchList').innerHTML = (b.watchPoints || []).map(t => `<li>${escapeHtml(t)}</li>`).join('');
    document.getElementById('briefNewsList').innerHTML = (b.news || []).slice(0, 6).map(n => `
      <a class="brief-news-link" href="${escapeHtml(n.link)}" target="_blank" rel="noopener noreferrer">
        <span class="brief-news-src">[${escapeHtml(n.source)}]</span>
        <span>${escapeHtml(n.title)}</span>
      </a>`).join('');
  }

  async function loadMarketBrief() {
    try {
      const res = await fetch(`./data/market-brief.json?t=${Date.now()}`);
      if (!res.ok) return;
      const json = await res.json();
      briefState.data = json;
      briefState.activeSession = json.latestSession || (json.pre ? 'pre' : 'post');
      renderMarketBrief();
    } catch (_) {}
  }

  document.getElementById('briefToggleBtn').addEventListener('click', () => {
    briefState.open = !briefState.open;
    document.getElementById('briefDrawer').classList.toggle('hidden', !briefState.open);
    document.getElementById('briefToggleBtn').setAttribute('aria-expanded', String(briefState.open));
    document.getElementById('briefChevron').textContent = briefState.open ? '收合盤勢 ▴' : '展開盤勢 ▾';
  });

  document.getElementById('briefTabPre').addEventListener('click', () => {
    if (briefState.data?.pre) { briefState.activeSession = 'pre'; renderMarketBrief(); }
  });
  document.getElementById('briefTabPost').addEventListener('click', () => {
    if (briefState.data?.post) { briefState.activeSession = 'post'; renderMarketBrief(); }
  });

  document.getElementById('refreshBtn').addEventListener('click', loadMarketBrief);

  initTheme();
  loadStockDirectory();
  loadMarketBrief();
  refreshAll();
})();
