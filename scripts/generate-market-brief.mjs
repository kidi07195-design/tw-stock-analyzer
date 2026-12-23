import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_PATH = path.resolve(__dirname, '..', 'data', 'market-brief.json');

const INDICES = [
  { symbol: '^TWII', key: 'twii', label: '加權指數', digits: 0 },
  { symbol: '^IXIC', key: 'nasdaq', label: 'NASDAQ', digits: 0 },
  { symbol: '^SOX', key: 'sox', label: '費城半導體', digits: 0 },
  { symbol: '^GSPC', key: 'sp500', label: 'S&P 500', digits: 0 },
  { symbol: 'TSM', key: 'tsm', label: '台積電 ADR', digits: 2 },
  { symbol: 'TWD=X', key: 'usdtwd', label: '美元/台幣', digits: 2 },
];

function getTaiwanNow() {
  const now = new Date();
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Taipei',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts = Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value]));
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${parts.hour}:${parts.minute}`,
    hour: Number(parts.hour),
    iso: now.toISOString(),
  };
}

function resolveSession(twNow) {
  const arg = process.argv.find((a) => a.startsWith('--session='));
  const val = arg ? arg.split('=')[1] : process.env.BRIEF_SESSION || 'auto';
  if (val === 'pre' || val === 'post') return val;
  return twNow.hour < 13 ? 'pre' : 'post';
}

async function fetchJson(url, timeoutMs = 12000, options = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      ...options,
      signal: ctrl.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; TWStockAnalyzer/2.0)',
        ...(options.headers || {}),
      },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchText(url, timeoutMs = 12000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; TWStockAnalyzer/2.0)' },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchIndices() {
  const results = await Promise.all(
    INDICES.map(async (item) => {
      try {
        const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(item.symbol)}?range=5d&interval=1d`;
        const json = await fetchJson(url);
        const res = json?.chart?.result?.[0];
        const closes = (res?.indicators?.quote?.[0]?.close || []).filter((v) => v != null && !Number.isNaN(v));
        if (!closes.length) return { ...item, close: null, changePct: null };
        const close = closes[closes.length - 1];
        const prev = closes.length >= 2 ? closes[closes.length - 2] : res?.meta?.chartPreviousClose;
        const changePct = prev ? Math.round(((close - prev) / prev) * 10000) / 100 : 0;
        return {
          key: item.key,
          label: item.label,
          symbol: item.symbol,
          close: Math.round(close * Math.pow(10, item.digits)) / Math.pow(10, item.digits),
          changePct,
        };
      } catch (e) {
        console.warn(`Index fetch failed (${item.symbol}):`, e.message);
        return { key: item.key, label: item.label, symbol: item.symbol, close: null, changePct: null };
      }
    })
  );
  return results;
}

async function fetchTaiwanInstitutionalTotal() {
  try {
    const start = new Date(Date.now() - 12 * 86400000).toISOString().slice(0, 10);
    const json = await fetchJson(
      `https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockTotalInstitutionalInvestors&start_date=${start}`
    );
    const rows = Array.isArray(json?.data) ? json.data : [];
    if (!rows.length) return null;
    const latestDate = rows.reduce((max, r) => (r.date > max ? r.date : max), '');
    const dayRows = rows.filter((r) => r.date === latestDate);
    const toBillion = (val) => Math.round((val / 1e8) * 10) / 10; // 億元

    let foreign = 0;
    let trust = 0;
    let dealer = 0;
    let total = 0;
    for (const r of dayRows) {
      const net = Number(r.buy || 0) - Number(r.sell || 0);
      if (r.name === 'Foreign_Investor' || r.name === 'Foreign_Dealer_Self') foreign += net;
      else if (r.name === 'Investment_Trust') trust += net;
      else if (r.name === 'Dealer_self' || r.name === 'Dealer_Hedging') dealer += net;
      else if (r.name === 'total') total = net;
    }
    if (total === 0) total = foreign + trust + dealer;
    return {
      date: latestDate,
      foreignBillion: toBillion(foreign),
      trustBillion: toBillion(trust),
      dealerBillion: toBillion(dealer),
      totalBillion: toBillion(total),
    };
  } catch (e) {
    console.warn('FinMind institutional total failed:', e.message);
    return null;
  }
}

function decodeXml(str) {
  return String(str || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

async function fetchGoogleNewsRss(query, limit = 8) {
  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=zh-TW&gl=TW&ceid=TW:zh-Hant`;
  const xml = await fetchText(url);
  const items = [];
  const matches = xml.matchAll(/<item>([\s\S]*?)<\/item>/g);
  for (const m of matches) {
    const block = m[1];
    const rawTitle = decodeXml(block.match(/<title>([\s\S]*?)<\/title>/)?.[1] || '');
    const link = decodeXml(block.match(/<link>([\s\S]*?)<\/link>/)?.[1] || '');
    const pubDate = decodeXml(block.match(/<pubDate>([\s\S]*?)<\/pubDate>/)?.[1] || '');
    const sourceTag = decodeXml(block.match(/<source[^>]*>([\s\S]*?)<\/source>/)?.[1] || '');
    if (!rawTitle) continue;
    // Strip trailing " - Source" from Google News title
    let title = rawTitle;
    let source = sourceTag;
    const dashIdx = rawTitle.lastIndexOf(' - ');
    if (dashIdx > 8) {
      title = rawTitle.slice(0, dashIdx).trim();
      if (!source) source = rawTitle.slice(dashIdx + 3).trim();
    }
    items.push({ title, source: source || '財經新聞', link, pubDate });
    if (items.length >= limit) break;
  }
  return items;
}

async function fetchNews() {
  const queries = [
    '台股 OR 費半 OR 台積電ADR OR 美股收盤 when:1d',
    '外資 台股 OR 聯發科 OR 鴻海 OR 台股盤勢 when:1d',
  ];
  const results = await Promise.allSettled(queries.map((q) => fetchGoogleNewsRss(q, 8)));
  const seen = new Set();
  const merged = [];
  for (const res of results) {
    if (res.status !== 'fulfilled') continue;
    for (const item of res.value) {
      const key = item.title.slice(0, 18);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(item);
    }
  }
  return merged.slice(0, 10);
}

async function discoverGeminiModels(apiKey) {
  const defaults = [
    'gemini-flash-latest',
    'gemini-2.5-flash',
    'gemini-2.5-flash-lite',
    'gemini-3-flash-preview',
    'gemini-3.0-flash',
    'gemini-2.0-flash',
  ];
  try {
    const res = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=100', {
      headers: { 'x-goog-api-key': apiKey },
    });
    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      console.warn(`Gemini model list failed: HTTP ${res.status} ${errBody.slice(0, 180)}`);
      return defaults;
    }
    const json = await res.json();
    const excludeRe = /(tts|image|embedding|audio|live|aqa|veo|imagen|robotics|computer-use|vision|exp-03|learnlm|gemma)/i;
    const valid = (json.models || [])
      .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
      .map((m) => String(m.name || '').replace(/^models\//, ''))
      .filter((name) => name.startsWith('gemini-') && !excludeRe.test(name));

    const rank = (name) => {
      if (name === 'gemini-flash-latest') return 0;
      if (/^gemini-2\.5-flash$/.test(name)) return 1;
      if (/^gemini-3.*flash/.test(name) && !/lite/i.test(name)) return 2;
      if (/^gemini-2\.5-flash-lite$/.test(name)) return 3;
      if (/flash/i.test(name) && !/lite/i.test(name)) return 4;
      if (/flash/i.test(name)) return 5;
      if (name === 'gemini-pro-latest') return 6;
      return 7;
    };

    const sorted = [...new Set(valid)].sort((a, b) => rank(a) - rank(b) || b.localeCompare(a));
    console.log('Discovered Gemini models:', sorted.slice(0, 8).join(', ') || '(none)');
    return sorted.length ? sorted.slice(0, 6) : defaults;
  } catch (err) {
    console.warn('Gemini model discovery error:', err.message);
    return defaults;
  }
}

async function generateWithGemini(apiKey, context) {
  const models = await discoverGeminiModels(apiKey);
  const sessionLabel = context.session === 'pre' ? '盤前分析（開盤前觀察）' : '盤後復盤（收盤後與明日推演）';

  const prompt = `你是一位嚴謹、專業且言簡意賅的台灣股市研究分析師。請根據以下最新國際盤數據、台股三大法人籌碼與即時財經新聞，產出「${sessionLabel}」的結構化 JSON 研報（繁體中文）。

【時間】${context.twNow.date} ${context.twNow.time} (台灣時間)
【主要市場指數】
${context.indices.map((x) => `- ${x.label} (${x.symbol}): ${x.close ?? '無'} (${x.changePct != null ? (x.changePct >= 0 ? '+' : '') + x.changePct + '%' : '—'})`).join('\n')}

【台股大盤三大法人買賣超】
${context.instTotal ? `日期 ${context.instTotal.date}：外資 ${context.instTotal.foreignBillion} 億、投信 ${context.instTotal.trustBillion} 億、自營商 ${context.instTotal.dealerBillion} 億、合計 ${context.instTotal.totalBillion} 億` : '暫無最新大盤法人統計'}

【近期焦點新聞標題】
${context.news.map((n, i) => `${i + 1}. [${n.source}] ${n.title}`).join('\n')}

請嚴格輸出 JSON（不要加 markdown 圍欄），欄位規範如下：
{
  "outlook": "從「偏多」「偏多震盪」「中性震盪」「偏空震盪」「偏空」五選一",
  "outlookSentiment": "up | down | neutral（對應紅漲/綠跌/灰中性）",
  "headline": "精煉一句話盤勢焦點，26字以內，適合顯示在手機單行橫幅",
  "summary": "2~3句精簡文字，綜合國際盤、新聞催化與籌碼，說明未來1~3個交易日台股可能走勢與操作心法",
  "bullCase": ["偏多劇本或轉強觀察條件1（25字內）", "條件2（25字內）"],
  "bearCase": ["偏空風險或防守警戒條件1（25字內）", "條件2（25字內）"],
  "catalysts": [
    { "topic": "題材或族群（如 半導體/AI、美股匯率、權值電子、法人籌碼）", "sentiment": "up | down | neutral", "impact": "25字內說明利多或利空影響" }
  ],
  "watchPoints": ["明日/今日開盤重點觀察1（28字內）", "觀察2（28字內）", "觀察3（28字內）"]
}

要求：
1. catalysts 提供 3~4 個最重要項目。
2. 不可捏造未提供的數字，所有推演必須緊扣上方提供的指數、法人與新聞內容。
3. 語氣客觀精簡，不給保證獲利承諾。`;

  let lastErr = null;
  for (const model of models) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 30000);
      let res;
      try {
        res = await fetch(url, {
          method: 'POST',
          signal: ctrl.signal,
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey,
          },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: {
              temperature: 0.35,
              responseMimeType: 'application/json',
            },
          }),
        });
      } finally {
        clearTimeout(timer);
      }

      if (!res.ok) {
        const bodyTxt = await res.text().catch(() => '');
        throw new Error(`HTTP ${res.status} ${bodyTxt.slice(0, 180)}`);
      }
      const data = await res.json();
      const parts = data?.candidates?.[0]?.content?.parts || [];
      const text = parts.map((p) => p.text || '').join('').trim();
      if (!text) throw new Error('Empty Gemini response');
      const cleaned = text.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
      const parsed = JSON.parse(cleaned);
      if (!parsed.outlook || !parsed.headline || !parsed.summary) {
        throw new Error('Incomplete Gemini JSON');
      }
      return {
        engine: 'gemini',
        model,
        ...parsed,
      };
    } catch (err) {
      lastErr = err;
      console.warn(`Gemini model ${model} failed:`, err.message);
    }
  }
  throw lastErr || new Error('All Gemini models failed');
}

function generateRuleFallback(context) {
  const byKey = Object.fromEntries(context.indices.map((i) => [i.key, i]));
  const sox = byKey.sox?.changePct ?? 0;
  const tsm = byKey.tsm?.changePct ?? 0;
  const nq = byKey.nasdaq?.changePct ?? 0;
  const twii = byKey.twii?.changePct ?? 0;
  const fBil = context.instTotal?.foreignBillion ?? 0;

  // Score macro sentiment
  let score = 0;
  score += Math.max(-30, Math.min(30, sox * 8));
  score += Math.max(-25, Math.min(25, tsm * 8));
  score += Math.max(-15, Math.min(15, nq * 6));
  if (context.session === 'post') score += Math.max(-20, Math.min(20, twii * 8));
  score += fBil > 50 ? 15 : fBil < -50 ? -15 : 0;

  // News keyword sentiment
  const bullKw = ['大漲', '創高', '利多', '加碼', '買超', '強彈', '調升', '成長', '突破', '反彈'];
  const bearKw = ['重挫', '大跌', '管制', '降評', '賣超', '利空', '擔憂', '衝擊', '走低', '跌逾'];
  let newsBias = 0;
  for (const n of context.news) {
    if (bullKw.some((k) => n.title.includes(k))) newsBias += 1;
    if (bearKw.some((k) => n.title.includes(k))) newsBias -= 1;
  }
  score += newsBias * 4;

  let outlook = '中性震盪';
  let outlookSentiment = 'neutral';
  if (score >= 30) { outlook = '偏多'; outlookSentiment = 'up'; }
  else if (score >= 12) { outlook = '偏多震盪'; outlookSentiment = 'up'; }
  else if (score <= -30) { outlook = '偏空'; outlookSentiment = 'down'; }
  else if (score <= -12) { outlook = '偏空震盪'; outlookSentiment = 'down'; }

  const fmtPct = (v) => (v == null ? '—' : `${v >= 0 ? '+' : ''}${v}%`);
  const headline =
    Math.abs(sox) >= 2 || Math.abs(tsm) >= 2
      ? `費半 ${fmtPct(sox)}、台積ADR ${fmtPct(tsm)}，短線聚焦電子權值表態`
      : `美股那指 ${fmtPct(nq)}、加權 ${fmtPct(twii)}，留意量能與法人動向`;

  const instLine = context.instTotal
    ? `最近交易日大盤外資 ${context.instTotal.foreignBillion >= 0 ? '買超' : '賣超'} ${Math.abs(context.instTotal.foreignBillion)} 億元、三大法人合計 ${context.instTotal.totalBillion >= 0 ? '+' : ''}${context.instTotal.totalBillion} 億元。`
    : '';

  const summary =
    context.session === 'pre'
      ? `前夜費城半導體 ${fmtPct(sox)}、台積電 ADR ${fmtPct(tsm)}、NASDAQ ${fmtPct(nq)}。${instLine}開盤建議先觀察權值電子與半導體族群承接力道，留意跳空缺口與布林中軌支撐。`
      : `台股加權指數收 ${byKey.twii?.close ?? '—'}（${fmtPct(twii)}），搭配美股費半 ${fmtPct(sox)}、台積電 ADR ${fmtPct(tsm)}。${instLine}短線盤勢呈「${outlook}」格局，操作宜嚴守支撐壓力紀律。`;

  const catalysts = [
    {
      topic: '費半與台積電 ADR',
      sentiment: sox >= 0.8 || tsm >= 0.8 ? 'up' : sox <= -0.8 || tsm <= -0.8 ? 'down' : 'neutral',
      impact: `費半 ${fmtPct(sox)}、台積電 ADR ${fmtPct(tsm)}，直接牽動台股半導體開盤氣氛`,
    },
    {
      topic: '大盤法人籌碼',
      sentiment: fBil >= 30 ? 'up' : fBil <= -30 ? 'down' : 'neutral',
      impact: context.instTotal
        ? `外資 ${context.instTotal.foreignBillion >= 0 ? '+' : ''}${context.instTotal.foreignBillion} 億、投信 ${context.instTotal.trustBillion >= 0 ? '+' : ''}${context.instTotal.trustBillion} 億`
        : '暫無大盤三大法人統計',
    },
    {
      topic: '即時新聞風向',
      sentiment: newsBias > 1 ? 'up' : newsBias < -1 ? 'down' : 'neutral',
      impact: context.news[0] ? context.news[0].title.slice(0, 28) : '持續追蹤財經焦點新聞',
    },
  ];

  return {
    engine: 'rule_fallback',
    model: 'rule-engine-v1',
    outlook,
    outlookSentiment,
    headline,
    summary,
    bullCase: [
      '台積電與權值股迅速收斂跌幅並站回短期均線／布林中軌',
      '外資現貨賣壓縮減或轉買，搭配成交量溫和放大',
    ],
    bearCase: [
      '費半弱勢拖累半導體開低走低，量增跌破關鍵支撐',
      '美元走強台幣偏貶且外資連續大額提款權值股',
    ],
    catalysts,
    watchPoints: [
      '觀察開盤前 30 分鐘預估量能與台積電開盤位置',
      '檢視自選股 KD 是否出現黃金／死亡交叉與布林帶寬變化',
      '追蹤盤後外資期現貨同步動向確認趨勢延續性',
    ],
  };
}

async function main() {
  const twNow = getTaiwanNow();
  const session = resolveSession(twNow);
  console.log(`Generating ${session} market brief for ${twNow.date} ${twNow.time} (Asia/Taipei)...`);

  const [indices, instTotal, news] = await Promise.all([
    fetchIndices(),
    fetchTaiwanInstitutionalTotal(),
    fetchNews(),
  ]);

  const context = { twNow, session, indices, instTotal, news };
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();

  let analysis;
  if (apiKey) {
    try {
      analysis = await generateWithGemini(apiKey, context);
      console.log(`Generated via Gemini (${analysis.model}): ${analysis.outlook} - ${analysis.headline}`);
    } catch (err) {
      console.warn('Gemini failed, falling back to rule engine:', err.message);
      analysis = generateRuleFallback(context);
    }
  } else {
    console.log('GEMINI_API_KEY not set; generating structured rule-based fallback brief.');
    analysis = generateRuleFallback(context);
  }

  const brief = {
    session,
    sessionLabel: session === 'pre' ? '盤前分析' : '盤後復盤',
    date: twNow.date,
    time: twNow.time,
    updatedAt: twNow.iso,
    ...analysis,
    indices,
    instTotal,
    news: news.slice(0, 8),
  };

  // Preserve previous opposite session so users can toggle between 盤前 & 盤後
  let existing = {};
  if (fs.existsSync(OUT_PATH)) {
    try {
      existing = JSON.parse(fs.readFileSync(OUT_PATH, 'utf8'));
    } catch (_) {}
  }

  const output = {
    updatedAt: twNow.iso,
    latestSession: session,
    pre: session === 'pre' ? brief : existing.pre || null,
    post: session === 'post' ? brief : existing.post || null,
  };

  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
  fs.writeFileSync(OUT_PATH, JSON.stringify(output, null, 2) + '\n', 'utf8');
  console.log(`Wrote ${OUT_PATH}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
