(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const TABS = ["overview", "holdings", "transactions"];
  const DATA_KEY = "portfolio-data-v1";
  const SETTINGS_KEY = "portfolio-settings-v1"; // kept apart so backups never contain the API key
  const AUTO_REFRESH_MIN = 15;

  let state = blankState();
  let settings = { finnhubKey: "" };
  let editingId = null;
  let confirmDel = null;
  let refreshing = false;

  function blankState() { return { txns: [], prices: {}, fx: 3.3, fxAuto: true, fxAt: null, base: "ILS", sample: false, lastRefresh: null }; }
  function normalize(d) {
    const s = blankState();
    if (!d || typeof d !== "object") return s;
    if (Array.isArray(d.txns)) s.txns = d.txns.filter(t => t && typeof t === "object" && t.symbol);
    if (d.prices && typeof d.prices === "object") s.prices = d.prices;
    if (Number(d.fx) > 0) s.fx = Number(d.fx);
    if (typeof d.fxAuto === "boolean") s.fxAuto = d.fxAuto;
    s.fxAt = d.fxAt || null;
    if (d.base === "USD" || d.base === "ILS") s.base = d.base;
    s.sample = !!d.sample;
    s.lastRefresh = d.lastRefresh || null;
    return s;
  }

  // ---------- storage (on this device) ----------
  function load() {
    try { state = normalize(JSON.parse(localStorage.getItem(DATA_KEY) || "null")); } catch (e) { state = blankState(); }
    try { settings = Object.assign({ finnhubKey: "" }, JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}")); } catch (e) {}
  }
  function save() {
    try { localStorage.setItem(DATA_KEY, JSON.stringify(state)); return true; }
    catch (e) { setStatus("השמירה נכשלה: אין מקום פנוי בדפדפן.", true); return false; }
  }
  function saveSettings() { try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch (e) {} }
  function commit() { save(); render(); }
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});

  // ---------- DOM helpers (text only) ----------
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    if (attrs) for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === "class") el.className = v;
      else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? "" : String(v));
    }
    for (const k of kids.flat()) if (k != null && k !== false) el.append(k instanceof Node ? k : document.createTextNode(String(k)));
    return el;
  }
  const SVGNS = "http://www.w3.org/2000/svg";
  function s(tag, attrs) { const el = document.createElementNS(SVGNS, tag); for (const [k, v] of Object.entries(attrs || {})) el.setAttribute(k, String(v)); return el; }

  // ---------- formatting ----------
  const nfCache = {};
  function money(v, cur) {
    const digits = Math.abs(v) >= 10000 ? 0 : 2;
    const key = cur + digits;
    nfCache[key] ||= new Intl.NumberFormat("he-IL", { style: "currency", currency: cur, minimumFractionDigits: digits, maximumFractionDigits: digits });
    return nfCache[key].format(v || 0);
  }
  const pctF = new Intl.NumberFormat("he-IL", { style: "percent", minimumFractionDigits: 1, maximumFractionDigits: 1, signDisplay: "exceptZero" });
  const plainPct = (v) => pctF.format(v).replace("+", "");
  const qtyF = new Intl.NumberFormat("he-IL", { maximumFractionDigits: 4 });
  const dateF = new Intl.DateTimeFormat("he-IL", { day: "numeric", month: "short", year: "numeric" });
  const timeF = new Intl.DateTimeFormat("he-IL", { hour: "2-digit", minute: "2-digit" });
  function fmtDate(iso) { const d = new Date(iso.length === 10 ? iso + "T00:00:00" : iso); return isNaN(d) ? iso : dateF.format(d); }
  function fmtWhen(iso) {
    const d = new Date(iso); if (isNaN(d)) return "";
    return new Date().toDateString() === d.toDateString() ? "היום " + timeF.format(d) : dateF.format(d);
  }
  function signCls(v) { return v > 0.000001 ? "up" : v < -0.000001 ? "down" : ""; }
  function today() { const d = new Date(); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10); }
  function toBase(amount, cur) {
    const b = state.base, fx = state.fx || 1;
    if (cur === b) return amount;
    return cur === "USD" ? amount * fx : amount / fx;
  }
  function minutesSince(iso) { if (!iso) return Infinity; return (Date.now() - new Date(iso).getTime()) / 60000; }
  function setStatus(text, err) { const el = $("status"); el.textContent = text; el.classList.toggle("err", !!err); }
  function idleStatus() {
    setStatus(state.lastRefresh ? "מחירים עודכנו " + fmtWhen(state.lastRefresh) : settings.finnhubKey ? "נשמר במכשיר" : "מחירים ידניים · אפשר להוסיף מפתח בהגדרות");
  }

  // ---------- portfolio math (average-cost method) ----------
  function compute() {
    const map = new Map();
    const txs = [...state.txns].sort((a, b) => (a.date || "").localeCompare(b.date || "") || (a.created || 0) - (b.created || 0));
    for (const t of txs) {
      const sym = String(t.symbol || "").toUpperCase();
      let p = map.get(sym);
      if (!p) { p = { symbol: sym, name: t.name || "", currency: t.currency || "USD", qty: 0, cost: 0, realized: 0, divs: 0, lastPrice: 0 }; map.set(sym, p); }
      if (t.name) p.name = t.name;
      const qty = Number(t.qty) || 0, price = Number(t.price) || 0, fee = Number(t.fee) || 0;
      if (t.type === "buy") { p.cost += qty * price + fee; p.qty += qty; p.lastPrice = price; }
      else if (t.type === "sell") {
        const sold = Math.min(qty, p.qty);
        const avg = p.qty > 0 ? p.cost / p.qty : 0;
        p.realized += sold * price - fee - avg * sold;
        p.cost -= avg * sold; p.qty -= sold; p.lastPrice = price;
        if (p.qty < 1e-9) { p.qty = 0; p.cost = 0; }
      } else if (t.type === "div") { p.divs += price - fee; }
    }
    const rows = [];
    let value = 0, cost = 0, realized = 0, divs = 0, day = 0, dayBase = 0;
    for (const p of map.values()) {
      const pr = state.prices[p.symbol];
      const price = pr && Number(pr.price) > 0 ? Number(pr.price) : p.lastPrice;
      const val = p.qty * price;
      const r = { ...p, price, pr: pr || null, value: val,
        valueB: toBase(val, p.currency), costB: toBase(p.cost, p.currency),
        realizedB: toBase(p.realized, p.currency), divsB: toBase(p.divs, p.currency) };
      r.unrealB = r.valueB - r.costB;
      if (p.qty > 0 && pr && Number(pr.prev) > 0 && minutesSince(pr.at) < 60 * 24 * 4) {
        r.dayB = toBase((price - Number(pr.prev)) * p.qty, p.currency);
        r.dayPct = price / Number(pr.prev) - 1;
        day += r.dayB; dayBase += toBase(Number(pr.prev) * p.qty, p.currency);
      }
      value += r.valueB; cost += r.costB; realized += r.realizedB; divs += r.divsB;
      rows.push(r);
    }
    const open = rows.filter(r => r.qty > 0).sort((a, b) => b.valueB - a.valueB);
    const closed = rows.filter(r => r.qty === 0);
    for (const r of open) r.weight = value > 0 ? r.valueB / value : 0;
    return { open, closed, value, cost, unreal: value - cost, realized, divs, day, dayPct: dayBase > 0 ? day / dayBase : null };
  }

  // ---------- live prices ----------
  async function fetchJson(url, ms) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), ms || 10000);
    try {
      const r = await fetch(url, { signal: ctl.signal, cache: "no-store" });
      if (r.status === 401 || r.status === 403) throw { code: "auth" };
      if (r.status === 429) throw { code: "rate" };
      if (!r.ok) throw { code: "http" };
      return await r.json();
    } finally { clearTimeout(t); }
  }
  async function refreshFx() {
    if (!state.fxAuto) return false;
    if (state.fxAt && minutesSince(state.fxAt) < 60 * 6) return false;
    let v = 0;
    for (const url of ["https://api.frankfurter.dev/v1/latest?base=USD&symbols=ILS", "https://open.er-api.com/v6/latest/USD"]) {
      try { const d = await fetchJson(url); v = d && d.rates && Number(d.rates.ILS); if (v > 0) break; } catch (e) { /* try the next source */ }
    }
    if (v > 0) { state.fx = v; state.fxAt = new Date().toISOString(); return true; }
    return false;
  }
  async function refreshPrices(manual) {
    if (refreshing || !navigator.onLine) { if (manual && !navigator.onLine) setStatus("אין חיבור לאינטרנט. מוצגים המחירים האחרונים.", true); return; }
    refreshing = true; $("refresh").classList.add("spin"); setStatus("מעדכן מחירים…");
    let ok = 0, missing = [], err = null;
    try { await refreshFx(); } catch (e) { /* keep the last rate */ }
    const key = (settings.finnhubKey || "").trim();
    if (key) {
      const syms = compute().open.filter(r => r.currency === "USD").map(r => r.symbol);
      for (const sym of syms) {
        try {
          const q = await fetchJson("https://finnhub.io/api/v1/quote?symbol=" + encodeURIComponent(sym) + "&token=" + encodeURIComponent(key));
          if (q && Number(q.c) > 0) { state.prices[sym] = { price: Number(q.c), prev: Number(q.pc) || null, at: new Date().toISOString(), src: "auto" }; ok++; }
          else missing.push(sym);
        } catch (e) { err = e; if (e && (e.code === "auth" || e.code === "rate")) break; }
      }
    }
    if (ok) state.lastRefresh = new Date().toISOString();
    save(); render();
    refreshing = false; $("refresh").classList.remove("spin");
    if (err && err.code === "auth") setStatus("מפתח Finnhub לא תקין. בדוק אותו בהגדרות.", true);
    else if (err && err.code === "rate") setStatus("Finnhub הגביל את מספר הבקשות. נסה שוב בעוד דקה.", true);
    else if (err) setStatus("חלק מהמחירים לא התעדכנו. בדוק את החיבור ונסה שוב.", true);
    else if (!key && manual) setStatus("כדי לעדכן מחירים אוטומטית, הוסף מפתח Finnhub בהגדרות.", true);
    else if (missing.length) setStatus("לא נמצא מחיר ל-" + missing.join(", ") + ". עדכן ידנית.", true);
    else idleStatus();
  }
  function maybeAutoRefresh() {
    if (document.visibilityState !== "visible" || !state.txns.length) return;
    if (minutesSince(state.lastRefresh) > AUTO_REFRESH_MIN || (state.fxAuto && minutesSince(state.fxAt) > 60 * 6)) refreshPrices(false);
  }

  // ---------- sample data ----------
  function loadSample() {
    const now = Date.now();
    const mk = (i, date, type, symbol, name, currency, qty, price, fee) => ({ id: "s" + i, created: now + i, date, type, symbol, name, currency, qty, price, fee });
    state.txns = [
      mk(1, "2024-02-12", "buy", "VOO", "Vanguard S&P 500 ETF", "USD", 12, 452.3, 2),
      mk(2, "2024-06-03", "buy", "AAPL", "Apple", "USD", 20, 193.1, 2),
      mk(3, "2024-09-18", "buy", "TA35", "קרן סל ת\"א 35", "ILS", 150, 21.4, 7),
      mk(4, "2025-01-15", "buy", "VOO", "Vanguard S&P 500 ETF", "USD", 6, 540.2, 2),
      mk(5, "2025-03-27", "div", "VOO", "Vanguard S&P 500 ETF", "USD", 0, 32.6, 8.15),
      mk(6, "2025-05-08", "sell", "AAPL", "Apple", "USD", 8, 198.4, 2),
      mk(7, "2025-07-21", "buy", "MSFT", "Microsoft", "USD", 7, 505.6, 2),
      mk(8, "2025-10-02", "buy", "BOND-IL", "אג\"ח ממשלתי שקלי", "ILS", 400, 9.85, 6),
    ];
    state.prices = { TA35: { price: 27.6, at: new Date().toISOString(), src: "manual" }, "BOND-IL": { price: 10.02, at: new Date().toISOString(), src: "manual" } };
    state.sample = true;
    commit();
    refreshPrices(false);
  }
  function wipe() {
    const keep = { fx: state.fx, fxAuto: state.fxAuto, fxAt: state.fxAt, base: state.base };
    state = Object.assign(blankState(), keep);
    commit();
  }

  // ---------- views ----------
  function currentTab() { const t = location.hash.slice(1); return TABS.includes(t) ? t : "overview"; }
  function pnlPill(v, base, pct) {
    return h("span", { class: "pill " + signCls(v) }, h("span", { class: "num" }, money(v, base)),
      pct != null && isFinite(pct) ? h("span", { class: "num" }, "(" + pctF.format(pct) + ")") : null);
  }
  function sampleBanner() {
    if (!state.sample) return null;
    return h("div", { class: "banner" }, "מוצגים נתוני דוגמה, לא התיק שלך.",
      h("button", { class: "btn sm", type: "button", onclick: wipe }, "ניקוי והתחלה עם הנתונים שלי"));
  }
  function emptyView() {
    return h("section", { class: "card empty" },
      h("h2", null, "התיק עדיין ריק"),
      h("p", null, "הוסף את הקנייה הראשונה עם הכפתור „עסקה חדשה”. האפליקציה תחשב כמות, מחיר ממוצע, רווח והפסד ופיזור."),
      h("div", { class: "tools" },
        h("button", { class: "btn primary", type: "button", onclick: () => openForm() }, "הוספת עסקה ראשונה"),
        h("button", { class: "btn", type: "button", onclick: loadSample }, "הצגת נתוני דוגמה")));
  }
  function kpi(label, value, cls) { return h("div", { class: "kpi" }, h("span", { class: "label" }, label), h("span", { class: "v num " + (cls || "") }, value)); }

  function donut(open, total) {
    const COLORS = ["--c1", "--c2", "--c3", "--c4", "--c5", "--c6"];
    const slices = open.slice(0, 6).map((r, i) => ({ label: r.symbol, sub: r.name, v: r.valueB, color: `var(${COLORS[i]})` }));
    const rest = open.slice(6).reduce((a, r) => a + r.valueB, 0);
    if (rest > 0) slices.push({ label: "אחר", sub: (open.length - 6) + " ניירות", v: rest, color: "var(--c7)" });
    const svg = s("svg", { viewBox: "0 0 120 120", role: "img", "aria-label": "פיזור התיק לפי נייר" });
    const R = 46, C = 2 * Math.PI * R;
    svg.append(s("circle", { cx: 60, cy: 60, r: R, fill: "none", stroke: "var(--surface-2)", "stroke-width": 18 }));
    let off = 0;
    for (const sl of slices) {
      const frac = total > 0 ? sl.v / total : 0;
      if (frac <= 0) continue;
      const len = Math.max(frac * C - (slices.length > 1 ? 1.2 : 0), 0.5);
      svg.append(s("circle", { cx: 60, cy: 60, r: R, fill: "none", stroke: sl.color, "stroke-width": 18,
        "stroke-dasharray": `${len} ${C - len}`, "stroke-dashoffset": -off, transform: "rotate(-90 60 60)" }));
      off += frac * C;
    }
    const t1 = s("text", { x: 60, y: 57, "text-anchor": "middle", fill: "var(--muted)", "font-size": 8 }); t1.textContent = "ניירות";
    const t2 = s("text", { x: 60, y: 72, "text-anchor": "middle", fill: "var(--fg)", "font-size": 16, "font-weight": 700 }); t2.textContent = String(open.length);
    svg.append(t1, t2);
    const legend = h("ul", { class: "legend" }, slices.map(sl => h("li", null,
      h("span", { class: "sw", style: `background:${sl.color}` }),
      h("span", { class: "nm" }, h("b", { class: "sym" }, sl.label), " ", h("span", { class: "sub" }, sl.sub)),
      h("span", { class: "num" }, plainPct(total > 0 ? sl.v / total : 0)))));
    return h("div", { class: "donut-wrap" }, svg, legend);
  }
  function currencySplit(open, total) {
    const by = {};
    for (const r of open) by[r.currency] = (by[r.currency] || 0) + r.valueB;
    return h("div", { class: "hlist" }, Object.entries(by).sort((a, b) => b[1] - a[1]).map(([cur, v]) =>
      h("div", { class: "hrow" },
        h("div", null, h("div", { class: "sym" }, cur === "USD" ? "דולר" : "שקל"), h("div", { class: "sub" }, cur === "USD" ? "ניירות הנסחרים בדולר" : "ניירות הנסחרים בשקל")),
        h("div", { class: "end" }, h("span", { class: "num" }, money(v, state.base)), h("span", { class: "sub num" }, plainPct(total > 0 ? v / total : 0))))));
  }

  function overview(c) {
    const base = state.base;
    const stale = c.open.filter(r => minutesSince(r.pr && r.pr.at) > 60 * 24 * 7).length;
    return [
      sampleBanner(),
      h("section", { class: "card" },
        h("div", { class: "hero-total" },
          h("span", { class: "label" }, "שווי התיק"),
          h("span", { class: "big num" }, money(c.value, base)),
          h("div", null, pnlPill(c.unreal, base, c.cost > 0 ? c.unreal / c.cost : null), " ", h("span", { class: "sub" }, "רווח/הפסד על הפוזיציות הפתוחות"))),
        h("div", { class: "kpis" },
          c.dayPct != null ? kpi("שינוי מהסגירה האחרונה", money(c.day, base) + " (" + pctF.format(c.dayPct) + ")", signCls(c.day)) : null,
          kpi("עלות הפוזיציות", money(c.cost, base)),
          kpi("רווח ממומש", money(c.realized, base), signCls(c.realized)),
          kpi("דיבידנדים נטו", money(c.divs, base), signCls(c.divs)),
          kpi("סה\"כ רווח", money(c.unreal + c.realized + c.divs, base), signCls(c.unreal + c.realized + c.divs))),
        stale ? h("p", { class: "note", style: "margin-top:12px" }, h("span", { class: "stale" }, `${stale} מחירים לא עודכנו בשבוע האחרון`), " · עדכן אותם בלשונית „אחזקות”") : null),
      h("div", { class: "two" },
        h("section", { class: "card" }, h("h2", null, "פיזור לפי נייר"), donut(c.open, c.value)),
        h("section", { class: "card" }, h("h2", null, "חשיפה למטבע"), currencySplit(c.open, c.value),
          h("p", { class: "note", style: "margin-top:10px" }, "שער הדולר: ", h("span", { class: "num" }, state.fx.toFixed(4)), " ₪",
            state.fxAuto && state.fxAt ? " · עודכן " + fmtWhen(state.fxAt) : " · מוגדר ידנית"))),
    ];
  }

  function holdings(c) {
    const base = state.base;
    const list = h("div", { class: "hlist" }, c.open.map(r => {
      const inp = h("input", { id: "price-" + r.symbol, class: "num", type: "number", step: "any", min: "0", inputmode: "decimal", value: String(r.price), "aria-label": "מחיר נוכחי של " + r.symbol });
      inp.addEventListener("change", () => {
        const v = Number(inp.value);
        if (!(v > 0)) { inp.value = String(r.price); return; }
        state.prices[r.symbol] = { price: v, at: new Date().toISOString(), src: "manual" };
        commit();
      });
      const avg = r.qty > 0 ? r.cost / r.qty : 0;
      let badge;
      if (!r.pr) badge = h("span", { class: "stale" }, "לפי מחיר העסקה האחרונה");
      else if (minutesSince(r.pr.at) > 60 * 24 * 7) badge = h("span", { class: "stale" }, "עודכן " + fmtWhen(r.pr.at));
      else badge = h("span", { class: r.pr.src === "auto" ? "auto" : "" }, (r.pr.src === "auto" ? "אוטומטי · " : "ידני · ") + fmtWhen(r.pr.at));
      return h("div", { class: "hrow" },
        h("div", { style: "min-width:0" }, h("div", { class: "sym" }, r.symbol), h("div", { class: "sub" }, r.name || "—")),
        h("div", { class: "end" }, h("span", { class: "num", style: "font-weight:600" }, money(r.valueB, base)), pnlPill(r.unrealB, base, r.costB > 0 ? r.unrealB / r.costB : null)),
        h("div", { class: "hmeta" },
          h("span", null, "כמות ", h("span", { class: "num" }, qtyF.format(r.qty))),
          h("span", null, "ממוצע ", h("span", { class: "num" }, money(avg, r.currency))),
          h("span", null, "משקל ", h("span", { class: "num" }, plainPct(r.weight))),
          r.dayPct != null ? h("span", { class: signCls(r.dayPct) }, "היום ", h("span", { class: "num" }, pctF.format(r.dayPct))) : null,
          h("label", { class: "price-edit" }, "מחיר (" + (r.currency === "USD" ? "$" : "₪") + ")", inp),
          badge));
    }));
    const closed = c.closed.length ? h("section", { class: "card" }, h("h2", null, "פוזיציות סגורות"),
      h("div", { class: "hlist" }, c.closed.map(r => h("div", { class: "hrow" },
        h("div", null, h("div", { class: "sym" }, r.symbol), h("div", { class: "sub" }, r.name || "—")),
        h("div", { class: "end" }, h("span", { class: "sub" }, "רווח ממומש + דיבידנדים"), pnlPill(r.realizedB + r.divsB, base)))))) : null;
    return [sampleBanner(),
      h("section", { class: "card" }, h("h2", null, `אחזקות פתוחות (${c.open.length})`),
        c.open.length ? list : h("p", { class: "note" }, "אין כרגע אחזקות פתוחות."),
        h("p", { class: "note", style: "margin-top:12px" }, settings.finnhubKey
          ? "ניירות בדולר מתעדכנים אוטומטית. ניירות בשקל, או כאלה ש-Finnhub לא מכיר, מעדכנים כאן ידנית."
          : "המחירים מתעדכנים ידנית. להוספת עדכון אוטומטי לניירות בדולר, הכנס מפתח Finnhub בהגדרות (⚙).")),
      closed];
  }

  function transactions() {
    const TYPE = { buy: "קנייה", sell: "מכירה", div: "דיבידנד" };
    const txs = [...state.txns].sort((a, b) => (b.date || "").localeCompare(a.date || "") || (b.created || 0) - (a.created || 0));
    const list = h("div", { class: "tlist" }, txs.map(t => {
      const cur = t.currency || "USD";
      const amount = t.type === "div" ? Number(t.price) - Number(t.fee || 0) : Number(t.qty) * Number(t.price) + (t.type === "buy" ? 1 : -1) * Number(t.fee || 0);
      const delBtn = confirmDel === t.id
        ? h("button", { class: "btn sm danger", type: "button", onclick: () => { state.txns = state.txns.filter(x => x.id !== t.id); confirmDel = null; commit(); } }, "למחוק?")
        : h("button", { class: "btn ghost", type: "button", onclick: () => { confirmDel = t.id; render(); } }, "מחיקה");
      return h("div", { class: "trow" },
        h("span", { class: "tag " + t.type }, TYPE[t.type] || t.type),
        h("div", { style: "min-width:0" },
          h("div", null, h("b", { class: "sym" }, t.symbol), " ", h("span", { class: "sub" }, fmtDate(t.date))),
          h("div", { class: "sub" }, t.type === "div" ? "סכום ברוטו " : h("span", null, h("span", { class: "num" }, qtyF.format(t.qty)), " × "),
            h("span", { class: "num" }, money(Number(t.price), cur)),
            Number(t.fee) ? h("span", null, " · עמלה ", h("span", { class: "num" }, money(Number(t.fee), cur))) : null)),
        h("div", { class: "end" },
          h("span", { class: "num", style: "font-weight:600" }, money(amount, cur)),
          h("div", { class: "tactions" }, h("button", { class: "btn ghost", type: "button", onclick: () => openForm(t) }, "עריכה"), delBtn)));
    }));
    return [sampleBanner(),
      h("section", { class: "card" }, h("h2", null, `כל העסקאות (${txs.length})`), txs.length ? list : h("p", { class: "note" }, "עוד לא נרשמו עסקאות."))];
  }

  function render() {
    const tab = currentTab();
    document.querySelectorAll("nav.tabs a").forEach(a => a.setAttribute("aria-current", a.dataset.tab === tab ? "page" : "false"));
    $("base-ILS").setAttribute("aria-pressed", String(state.base === "ILS"));
    $("base-USD").setAttribute("aria-pressed", String(state.base === "USD"));
    const main = $("main");
    const ae = document.activeElement;
    const focusId = ae && ae.id && ae.id.startsWith("price-") ? ae.id : null;
    main.replaceChildren();
    if (!state.txns.length) { main.append(emptyView()); return; }
    const c = compute();
    const parts = tab === "holdings" ? holdings(c) : tab === "transactions" ? transactions() : overview(c);
    for (const p of parts) if (p) main.append(p);
    if (focusId && $(focusId)) $(focusId).focus();
  }

  // ---------- transaction form ----------
  const dlg = $("dlg");
  function syncFormType() {
    const isDiv = $("f-type").value === "div";
    $("qty-field").hidden = isDiv;
    $("price-label").textContent = isDiv ? "סכום הדיבידנד (ברוטו)" : "מחיר ליחידה";
  }
  function openForm(t) {
    editingId = t ? t.id : null;
    $("dlg-title").textContent = t ? "עריכת עסקה" : "עסקה חדשה";
    $("f-type").value = t ? t.type : "buy";
    $("f-date").value = t ? t.date : today();
    $("f-symbol").value = t ? t.symbol : "";
    $("f-name").value = t ? (t.name || "") : "";
    $("f-cur").value = t ? (t.currency || "USD") : "USD";
    $("f-qty").value = t && t.type !== "div" ? String(t.qty) : "";
    $("f-price").value = t ? String(t.price) : "";
    $("f-fee").value = t ? String(t.fee || 0) : "0";
    $("formerr").textContent = "";
    const known = [...new Set(state.txns.map(x => x.symbol))];
    $("symbols").replaceChildren(...known.map(sy => h("option", { value: sy })));
    syncFormType();
    dlg.showModal();
  }
  $("f-type").addEventListener("change", syncFormType);
  $("f-symbol").addEventListener("change", () => {
    const sym = $("f-symbol").value.trim().toUpperCase();
    const prev = [...state.txns].reverse().find(x => x.symbol === sym);
    if (prev) { if (!$("f-name").value) $("f-name").value = prev.name || ""; $("f-cur").value = prev.currency || "USD"; }
    else if (/^\d+$/.test(sym)) $("f-cur").value = "ILS"; // TASE security numbers
  });
  $("f-cancel").addEventListener("click", () => dlg.close());
  $("txform").addEventListener("submit", (e) => {
    e.preventDefault();
    const type = $("f-type").value;
    const symbol = $("f-symbol").value.trim().toUpperCase();
    const qty = type === "div" ? 0 : Number($("f-qty").value);
    const price = Number($("f-price").value);
    const fee = Number($("f-fee").value || 0);
    const date = $("f-date").value;
    const currency = $("f-cur").value;
    const err = (m) => { $("formerr").textContent = m; };
    if (!symbol) return err("חסר סימול של הנייר.");
    if (!date) return err("חסר תאריך.");
    if (type !== "div" && !(qty > 0)) return err("הכמות צריכה להיות מספר גדול מאפס.");
    if (!(price > 0)) return err(type === "div" ? "סכום הדיבידנד צריך להיות גדול מאפס." : "המחיר צריך להיות גדול מאפס.");
    if (!(fee >= 0)) return err("העמלה לא יכולה להיות שלילית.");
    if (type === "sell") {
      const held = state.txns.filter(x => x.id !== editingId && x.symbol === symbol)
        .reduce((a, x) => a + (x.type === "buy" ? Number(x.qty) : x.type === "sell" ? -Number(x.qty) : 0), 0);
      if (qty > held + 1e-9) return err(`אפשר למכור עד ${qtyF.format(Math.max(held, 0))} יחידות של ${symbol}.`);
    }
    const rec = { type, symbol, name: $("f-name").value.trim(), currency, qty, price, fee, date };
    const isNewSymbol = !state.txns.some(x => x.symbol === symbol);
    if (editingId) state.txns = state.txns.map(x => x.id === editingId ? { ...x, ...rec } : x);
    else state.txns.push({ id: "t" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7), created: Date.now(), ...rec });
    dlg.close();
    commit();
    if (isNewSymbol && ((currency === "USD" && settings.finnhubKey) || (state.fxAuto && minutesSince(state.fxAt) > 60 * 6))) refreshPrices(false);
  });

  // ---------- settings ----------
  const sdlg = $("settings");
  function openSettings() {
    $("s-key").value = settings.finnhubKey || "";
    $("s-fxauto").checked = state.fxAuto;
    $("s-fx").value = String(state.fx);
    $("s-fx").disabled = state.fxAuto;
    $("seterr").textContent = "";
    $("s-wipe").textContent = "מחיקת כל הנתונים";
    sdlg.showModal();
  }
  $("open-settings").addEventListener("click", openSettings);
  $("s-cancel").addEventListener("click", () => sdlg.close());
  $("s-fxauto").addEventListener("change", () => { $("s-fx").disabled = $("s-fxauto").checked; });
  $("setform").addEventListener("submit", (e) => {
    e.preventDefault();
    const fx = Number($("s-fx").value);
    if (!$("s-fxauto").checked && !(fx > 0)) { $("seterr").textContent = "שער הדולר צריך להיות מספר גדול מאפס."; return; }
    const keyChanged = ($("s-key").value.trim() !== (settings.finnhubKey || ""));
    settings.finnhubKey = $("s-key").value.trim();
    saveSettings();
    const fxAutoTurnedOn = $("s-fxauto").checked && !state.fxAuto;
    state.fxAuto = $("s-fxauto").checked;
    if (!state.fxAuto) { state.fx = fx; state.fxAt = null; }
    if (fxAutoTurnedOn) state.fxAt = null;
    sdlg.close();
    commit();
    if (keyChanged || fxAutoTurnedOn) refreshPrices(true); else idleStatus();
  });
  $("s-wipe").addEventListener("click", () => {
    const b = $("s-wipe");
    if (b.dataset.armed === "1") { b.dataset.armed = ""; wipe(); sdlg.close(); setStatus("כל הנתונים נמחקו"); }
    else { b.dataset.armed = "1"; b.textContent = "בטוח? אין דרך לשחזר בלי גיבוי"; }
  });

  // ---------- backup ----------
  async function exportJson() {
    const name = "portfolio-backup-" + today() + ".json";
    const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
    try {
      const file = new File([blob], name, { type: "application/json" });
      if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], title: name }); return; }
    } catch (e) { if (e && e.name === "AbortError") return; }
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob); a.download = name;
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }
  $("s-export").addEventListener("click", exportJson);
  $("s-import").addEventListener("change", (ev) => {
    const f = ev.target.files && ev.target.files[0];
    if (!f) return;
    const rd = new FileReader();
    rd.onload = () => {
      try {
        const d = JSON.parse(String(rd.result));
        if (!d || !Array.isArray(d.txns)) throw 0;
        state = normalize(d); commit(); sdlg.close(); setStatus("הנתונים שוחזרו מהגיבוי");
      } catch (e) { $("seterr").textContent = "הקובץ אינו גיבוי תקין של התיק."; }
      ev.target.value = "";
    };
    rd.readAsText(f);
  });

  // ---------- header controls ----------
  $("fab").addEventListener("click", () => openForm());
  $("refresh").addEventListener("click", () => refreshPrices(true));
  $("base-ILS").addEventListener("click", () => { if (state.base !== "ILS") { state.base = "ILS"; commit(); } });
  $("base-USD").addEventListener("click", () => { if (state.base !== "USD") { state.base = "USD"; commit(); } });
  window.addEventListener("hashchange", () => { confirmDel = null; render(); window.scrollTo(0, 0); });
  document.addEventListener("visibilitychange", maybeAutoRefresh);
  window.addEventListener("online", maybeAutoRefresh);

  if ("serviceWorker" in navigator && location.protocol !== "file:") {
    navigator.serviceWorker.register("sw.js").catch(() => {});
  }

  load();
  render();
  idleStatus();
  maybeAutoRefresh();
})();
