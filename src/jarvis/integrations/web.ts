import type { Vault } from "../memory/vault";
import type { HistRange, MarketQuote, NewsItem, Preferences, PriceHistory, Weather } from "../memory/schemas";
import type { NewsSource, SourceStatus, TechSource, WeatherSource } from "./types";

/**
 * Free, keyless live connectors: Open-Meteo (weather, geocoding) and Google News RSS (headlines per topic).
 * Responses are cached in <vault>/.cache so the app stays fast and works offline with the last good data.
 * Set JARVIS_OFFLINE=1 to never touch the network (tests, flights).
 */
const TIMEOUT_MS = 5000;

async function getText(url: string): Promise<string> {
  const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS), headers: { "User-Agent": "Jarvis/1.0 (personal assistant)" } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

// ------------------------------------------------------------------ weather

const US_STATES: Record<string, string> = {
  AL: "Alabama", AK: "Alaska", AZ: "Arizona", AR: "Arkansas", CA: "California", CO: "Colorado", CT: "Connecticut", DE: "Delaware",
  FL: "Florida", GA: "Georgia", HI: "Hawaii", ID: "Idaho", IL: "Illinois", IN: "Indiana", IA: "Iowa", KS: "Kansas", KY: "Kentucky",
  LA: "Louisiana", ME: "Maine", MD: "Maryland", MA: "Massachusetts", MI: "Michigan", MN: "Minnesota", MS: "Mississippi", MO: "Missouri",
  MT: "Montana", NE: "Nebraska", NV: "Nevada", NH: "New Hampshire", NJ: "New Jersey", NM: "New Mexico", NY: "New York",
  NC: "North Carolina", ND: "North Dakota", OH: "Ohio", OK: "Oklahoma", OR: "Oregon", PA: "Pennsylvania", RI: "Rhode Island",
  SC: "South Carolina", SD: "South Dakota", TN: "Tennessee", TX: "Texas", UT: "Utah", VT: "Vermont", VA: "Virginia", WA: "Washington",
  WV: "West Virginia", WI: "Wisconsin", WY: "Wyoming", DC: "District of Columbia",
};

interface GeoResult { name: string; latitude: number; longitude: number; admin1?: string; country?: string; country_code?: string }

/** Pick the best geocoding match for "City, ST" / "City, Country" / "City". */
export function pickPlace(results: GeoResult[], qualifier?: string): GeoResult | undefined {
  if (!results.length) return undefined;
  if (!qualifier) return results[0];
  const q = qualifier.trim().toLowerCase();
  const state = US_STATES[qualifier.trim().toUpperCase()]?.toLowerCase();
  return (
    results.find((r) => (state && r.admin1?.toLowerCase() === state) || r.admin1?.toLowerCase() === q || r.country?.toLowerCase() === q || r.country_code?.toLowerCase() === q) ??
    results[0]
  );
}

export async function geocode(place: string, env: NodeJS.ProcessEnv = process.env): Promise<{ name: string; lat: number; lon: number }> {
  if (env.JARVIS_OFFLINE === "1") throw new Error("Offline mode (JARVIS_OFFLINE=1)");
  const [city, ...rest] = place.split(",").map((x) => x.trim());
  const json = JSON.parse(await getText(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=10&language=en&format=json`));
  const hit = pickPlace(json.results ?? [], rest.join(", ") || undefined);
  if (!hit) throw new Error(`Couldn't find "${place}"`);
  const label = [hit.name, hit.admin1, hit.country_code === "US" ? undefined : hit.country].filter(Boolean).join(", ");
  return { name: label, lat: hit.latitude, lon: hit.longitude };
}

export function parseForecast(json: Record<string, unknown>, place: string, unit: "F" | "C", asOf: string): Weather {
  type N = (number | null)[] | undefined;
  const cur = json.current as { time?: string; temperature_2m: number; weather_code: number; wind_speed_10m?: number; apparent_temperature?: number; relative_humidity_2m?: number; wind_gusts_10m?: number };
  const d = json.daily as { time: string[]; temperature_2m_max: number[]; temperature_2m_min: number[]; precipitation_probability_max?: N; weather_code: number[]; sunrise?: string[]; sunset?: string[]; uv_index_max?: N; precipitation_sum?: N; wind_speed_10m_max?: N };
  const hr = json.hourly as { time: string[]; temperature_2m: number[]; weather_code: number[]; precipitation_probability?: N; wind_speed_10m?: N } | undefined;
  const v = (a: N, i: number) => (a && a[i] !== null && a[i] !== undefined ? (a[i] as number) : undefined);
  // Hourly times are local wall-clock ("2026-12-10T14:00"); keep the next 24 from the current hour.
  const nowKey = (cur.time ?? "").slice(0, 13);
  const start = hr ? Math.max(0, hr.time.findIndex((t) => t.slice(0, 13) >= nowKey)) : 0;
  return {
    place,
    unit,
    asOf,
    current: { temp: cur.temperature_2m, code: cur.weather_code, wind: cur.wind_speed_10m, feels: cur.apparent_temperature, humidity: cur.relative_humidity_2m, gusts: cur.wind_gusts_10m },
    days: d.time.map((day, i) => ({
      day,
      max: d.temperature_2m_max[i],
      min: d.temperature_2m_min[i],
      rainPct: v(d.precipitation_probability_max, i),
      code: d.weather_code[i],
      sunrise: d.sunrise?.[i],
      sunset: d.sunset?.[i],
      uv: v(d.uv_index_max, i),
      rainIn: v(d.precipitation_sum, i),
      windMax: v(d.wind_speed_10m_max, i),
    })),
    hours: hr ? hr.time.slice(start, start + 24).map((time, k) => ({ time, temp: hr.temperature_2m[start + k], code: hr.weather_code[start + k], rainPct: v(hr.precipitation_probability, start + k), wind: v(hr.wind_speed_10m, start + k) })) : [],
  };
}

export class OpenMeteoWeather implements WeatherSource {
  private lastError?: string;
  constructor(private vault: Vault, private prefs: Preferences, private env: NodeJS.ProcessEnv) {}
  status(): SourceStatus {
    if (!this.prefs.location) return { name: "Weather", provides: "weather", state: "not_configured", detail: 'Set your city: jarvis location "Hickory, NC"' };
    if (this.lastError) return { name: `Weather (${this.prefs.location.name})`, provides: "weather", state: "error", detail: this.lastError };
    return { name: `Weather (${this.prefs.location.name})`, provides: "weather", state: "connected" };
  }
  async forecast(): Promise<Weather | undefined> {
    const loc = this.prefs.location;
    if (!loc) return undefined;
    const key = `weather2-${loc.lat.toFixed(2)}_${loc.lon.toFixed(2)}`;
    const fresh = this.vault.readCache<Weather>(key, 30 * 60 * 1000);
    if (fresh) return fresh;
    if (this.env.JARVIS_OFFLINE === "1") return this.vault.readCache<Weather>(key, 7 * 864e5);
    const unit: "F" | "C" = /^America\/|^Pacific\/Honolulu/.test(this.prefs.timezone) ? "F" : "C";
    const url =
      `https://api.open-meteo.com/v1/forecast?latitude=${loc.lat}&longitude=${loc.lon}` +
      `&current=temperature_2m,weather_code,wind_speed_10m,apparent_temperature,relative_humidity_2m,wind_gusts_10m` +
      `&hourly=temperature_2m,weather_code,precipitation_probability,wind_speed_10m` +
      `&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,sunrise,sunset,uv_index_max,precipitation_sum,wind_speed_10m_max` +
      `&timezone=auto&forecast_days=7${unit === "F" ? "&temperature_unit=fahrenheit&wind_speed_unit=mph&precipitation_unit=inch" : ""}`;
    try {
      const w = parseForecast(JSON.parse(await getText(url)), loc.name, unit, new Date().toISOString());
      this.vault.writeCache(key, w);
      return w;
    } catch (e) {
      this.lastError = `couldn't reach Open-Meteo (${(e as Error).message}); showing last known`;
      return this.vault.readCache<Weather>(key, 7 * 864e5);
    }
  }
}

// ------------------------------------------------------------------ news

const decode = (s: string) =>
  s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .trim();

/** Parse an RSS 2.0 feed (Google News format) into headlines. */
export function parseRss(xml: string, topic?: string): NewsItem[] {
  const out: NewsItem[] = [];
  for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const body = m[1];
    const tag = (t: string) => body.match(new RegExp(`<${t}[^>]*>([\\s\\S]*?)<\\/${t}>`))?.[1];
    const rawTitle = tag("title");
    if (!rawTitle) continue;
    const outlet = tag("source") ? decode(tag("source")!) : "";
    let title = decode(rawTitle);
    if (outlet && title.endsWith(` - ${outlet}`)) title = title.slice(0, -(outlet.length + 3));
    const link = tag("link") ? decode(tag("link")!) : undefined;
    const pub = tag("pubDate") ? new Date(decode(tag("pubDate")!)) : undefined;
    out.push({
      title,
      outlet: outlet || "News",
      url: link && /^https?:\/\//.test(link) ? link : undefined,
      publishedAt: pub && !isNaN(pub.getTime()) ? pub.toISOString() : undefined,
      topic,
    });
  }
  return out;
}

export class GoogleNewsRss implements NewsSource {
  private lastError?: string;
  constructor(private vault: Vault, private prefs: Preferences, private env: NodeJS.ProcessEnv) {}
  status(): SourceStatus {
    const topics = this.prefs.watchlist.topics;
    if (!topics.length) return { name: "News", provides: "news", state: "not_configured", detail: "Add topics: jarvis watch add topic:ai topic:markets" };
    if (this.lastError) return { name: `News (${topics.join(", ")})`, provides: "news", state: "error", detail: this.lastError };
    return { name: `News (${topics.join(", ")})`, provides: "news", state: "connected" };
  }
  async headlines(topics: string[]): Promise<NewsItem[]> {
    if (!topics.length) return [];
    const all: NewsItem[] = [];
    await Promise.all(
      topics.slice(0, 6).map(async (topic) => {
        const key = `news-${topic.replace(/[^a-z0-9]+/gi, "_")}`;
        let items = this.vault.readCache<NewsItem[]>(key, 60 * 60 * 1000);
        if (!items && this.env.JARVIS_OFFLINE !== "1") {
          try {
            const xml = await getText(`https://news.google.com/rss/search?q=${encodeURIComponent(topic)}+when:1d&hl=en-US&gl=US&ceid=US:en`);
            items = parseRss(xml, topic).slice(0, 6);
            this.vault.writeCache(key, items);
          } catch (e) {
            this.lastError = `couldn't reach Google News (${(e as Error).message})`;
          }
        }
        items ??= this.vault.readCache<NewsItem[]>(key, 7 * 864e5) ?? [];
        all.push(...items.slice(0, 3));
      }),
    );
    const seen = new Set<string>();
    return all
      .filter((n) => !seen.has(n.title) && seen.add(n.title))
      .sort((a, b) => (b.publishedAt ?? "").localeCompare(a.publishedAt ?? ""))
      .slice(0, 8);
  }
  async quotes(symbols: string[]): Promise<MarketQuote[]> {
    return yahooQuotes(this.vault, symbols, this.env);
  }
  async history(symbol: string, range: HistRange): Promise<PriceHistory | undefined> {
    return yahooHistory(this.vault, symbol, range, this.env);
  }
}

// ------------------------------------------------------------------ markets (Yahoo Finance chart endpoint, keyless)

export function parseYahooChart(json: Record<string, unknown>): MarketQuote | undefined {
  const meta = (json as { chart?: { result?: { meta?: Record<string, unknown> }[] } }).chart?.result?.[0]?.meta;
  if (!meta || typeof meta.regularMarketPrice !== "number") return undefined;
  const price = meta.regularMarketPrice as number;
  const prev = (meta.chartPreviousClose ?? meta.previousClose) as number | undefined;
  const pct = typeof meta.regularMarketChangePercent === "number" ? (meta.regularMarketChangePercent as number) : prev ? ((price - prev) / prev) * 100 : 0;
  const t = typeof meta.regularMarketTime === "number" ? new Date((meta.regularMarketTime as number) * 1000).toISOString() : new Date().toISOString();
  const num = (k: string) => (typeof meta[k] === "number" ? Math.round((meta[k] as number) * 100) / 100 : undefined);
  const str = (k: string) => (typeof meta[k] === "string" ? (meta[k] as string) : undefined);
  return {
    symbol: String(meta.symbol), price: Math.round(price * 100) / 100, changePct: Math.round(pct * 100) / 100, asOf: t,
    name: str("shortName") ?? str("longName"), currency: str("currency"), exchange: str("fullExchangeName") ?? str("exchangeName"),
    dayHigh: num("regularMarketDayHigh"), dayLow: num("regularMarketDayLow"), high52: num("fiftyTwoWeekHigh"), low52: num("fiftyTwoWeekLow"),
    volume: typeof meta.regularMarketVolume === "number" ? (meta.regularMarketVolume as number) : undefined, prevClose: prev !== undefined ? Math.round(prev * 100) / 100 : undefined,
  };
}

/** Daily closes from the same chart endpoint (range=1mo|3mo|6mo|1y). */
type Series = (number | null)[];
/** Interval Yahoo is asked for: daily bars up to 1y, weekly beyond. */
export const histInterval = (range: string) => (range === "2y" || range === "5y" ? "1wk" : "1d");

export function parseYahooHistory(json: Record<string, unknown>, range: string): PriceHistory | undefined {
  const r = (json as { chart?: { result?: { meta?: { symbol?: string }; timestamp?: number[]; indicators?: { quote?: { open?: Series; high?: Series; low?: Series; close?: Series; volume?: Series }[] } }[] } }).chart?.result?.[0];
  const ts = r?.timestamp ?? [];
  const q = r?.indicators?.quote?.[0] ?? {};
  if (!r?.meta?.symbol || !ts.length) return undefined;
  const r2 = (v: number | null | undefined) => (typeof v === "number" && Number.isFinite(v) ? Math.round(v * 100) / 100 : undefined);
  const points: PriceHistory["points"] = [];
  ts.forEach((t, i) => {
    const close = r2(q.close?.[i]);
    if (close === undefined) return;
    const open = r2(q.open?.[i]), high = r2(q.high?.[i]), low = r2(q.low?.[i]);
    const vol = q.volume?.[i];
    const day = new Date(t * 1000).toISOString().slice(0, 10);
    // Yahoo repeats the live bar with the same day; keep the last one.
    if (points.length && points[points.length - 1].day === day) points.pop();
    points.push({ day, close, ...(open !== undefined && { open }), ...(high !== undefined && { high: Math.max(high, close, open ?? close) }), ...(low !== undefined && { low: Math.min(low, close, open ?? close) }), ...(typeof vol === "number" && { volume: vol }) });
  });
  return { symbol: r.meta.symbol, range, interval: histInterval(range), points, asOf: new Date().toISOString() };
}

export async function yahooHistory(vault: Vault, symbol: string, range: HistRange, env: NodeJS.ProcessEnv): Promise<PriceHistory | undefined> {
  const sym = symbol.toUpperCase();
  const key = `hist3-${range}-${sym.replace(/[^A-Z0-9]/g, "_")}`;
  let h = vault.readCache<PriceHistory>(key, 6 * 3600 * 1000);
  if (!h && env.JARVIS_OFFLINE !== "1") {
    try {
      h = parseYahooHistory(JSON.parse(await getText(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=${range}&interval=${histInterval(range)}`)), range);
      if (h) vault.writeCache(key, h);
    } catch {
      /* last known below */
    }
  }
  return h ?? vault.readCache<PriceHistory>(key, 30 * 864e5);
}

export async function yahooQuotes(vault: Vault, symbols: string[], env: NodeJS.ProcessEnv): Promise<MarketQuote[]> {
  const out: MarketQuote[] = [];
  await Promise.all(
    symbols.slice(0, 12).map(async (raw) => {
      const sym = raw.toUpperCase();
      const key = `quote2-${sym.replace(/[^A-Z0-9]/g, "_")}`;
      let q = vault.readCache<MarketQuote>(key, 15 * 60 * 1000);
      if (!q && env.JARVIS_OFFLINE !== "1") {
        try {
          q = parseYahooChart(JSON.parse(await getText(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=1d&interval=1d`)));
          if (q) vault.writeCache(key, q);
        } catch {
          /* fall back to last known */
        }
      }
      q ??= vault.readCache<MarketQuote>(key, 7 * 864e5);
      if (q) out.push(q);
    }),
  );
  const order = symbols.map((s) => s.toUpperCase());
  return out.sort((a, b) => order.indexOf(a.symbol) - order.indexOf(b.symbol));
}

// ------------------------------------------------------------------ AI & tech (Hacker News API + Google News)

export class TechNews implements TechSource {
  private lastError?: string;
  constructor(private vault: Vault, private env: NodeJS.ProcessEnv) {}
  status(): SourceStatus {
    if (this.lastError) return { name: "AI & Tech news", provides: "tech", state: "error", detail: this.lastError };
    return { name: "AI & Tech news (Hacker News + Google News)", provides: "tech", state: "connected" };
  }
  async headlines(): Promise<NewsItem[]> {
    const cached = this.vault.readCache<NewsItem[]>("tech", 45 * 60 * 1000);
    if (cached) return cached;
    if (this.env.JARVIS_OFFLINE === "1") return this.vault.readCache<NewsItem[]>("tech", 7 * 864e5) ?? [];
    const items: NewsItem[] = [];
    const tasks: Promise<void>[] = [];
    tasks.push(
      (async () => {
        const ids = (JSON.parse(await getText("https://hacker-news.firebaseio.com/v0/topstories.json")) as number[]).slice(0, 10);
        const stories = await Promise.all(ids.map(async (id) => JSON.parse(await getText(`https://hacker-news.firebaseio.com/v0/item/${id}.json`)) as { title?: string; url?: string; score?: number; descendants?: number; time?: number; id: number }));
        for (const st of stories) {
          if (!st?.title) continue;
          items.push({ title: st.title, outlet: "Hacker News", url: st.url ?? `https://news.ycombinator.com/item?id=${st.id}`, points: st.score, comments: st.descendants, publishedAt: st.time ? new Date(st.time * 1000).toISOString() : undefined, topic: "tech" });
        }
      })(),
    );
    for (const [topic, q] of [["AI", '"artificial intelligence" OR OpenAI OR Anthropic OR "AI model"'], ["Tech", "technology"]] as const) {
      tasks.push(
        (async () => {
          const xml = await getText(`https://news.google.com/rss/search?q=${encodeURIComponent(q)}+when:1d&hl=en-US&gl=US&ceid=US:en`);
          items.push(...parseRss(xml, topic).slice(0, 6));
        })(),
      );
    }
    const results = await Promise.allSettled(tasks);
    if (results.every((r) => r.status === "rejected")) {
      this.lastError = "couldn't reach the news sources; showing last known";
      return this.vault.readCache<NewsItem[]>("tech", 7 * 864e5) ?? [];
    }
    const seen = new Set<string>();
    const unique = items.filter((n) => !seen.has(n.title) && seen.add(n.title));
    this.vault.writeCache("tech", unique);
    return unique;
  }
}
