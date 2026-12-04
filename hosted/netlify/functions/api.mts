// guest-tv, hosted: what server.py answers on the house computer, for the TV and phone pages on the
// internet. Read only. Property content comes from the Concierge's Sanity project (public, no token);
// welcome videos come from the Guest TV Sanity project (read token in SANITY_TV_READ_TOKEN).
// No TV control, no Guest remote and no agent here: those need the house computer.
import type { Config, Context } from "@netlify/functions";
import QRCode from "qrcode";
import { getStore } from "@netlify/blobs";
import { HOMES, SETTINGS } from "../../lib/homes.generated.mjs";
import { PROPERTY, overlay, toHome } from "../../lib/sanity-map.mjs";
import { currentBooking, fetchBookings, firstName, localNow } from "../../lib/uplisting.mjs";

const API_VERSION = "2024-06-01";
const TV_PROJECT = "p0aigdqj";   // Sanity project "Guest TV": tvHome and guestVideo documents
const TV_DATASET = "production";
const WEB_PROJECT = "owyw3r12";   // the sosstays.com website's Sanity project (public, read only): the shop's products
const WEB_DATASET = "production";
const SHOP_URL = "https://sosstays.com/shop";

type Json = Record<string, any>;
const cache = new Map<string, { at: number; data: any }>();

/** Keep an answer for `secs`; if the fetch fails, the last good answer stays in use. */
async function cached<T>(key: string, secs: number, get: () => Promise<T>, fallback: T): Promise<T> {
  const c = cache.get(key);
  if (c && Date.now() - c.at < secs * 1000) return c.data;
  try {
    const data = await get();
    cache.set(key, { at: Date.now(), data });
    return data;
  } catch (e) {
    console.error(key, String(e));
    return c ? c.data : fallback;
  }
}

async function groq(project: string, dataset: string, query: string, params: Json, token?: string) {
  const q = new URLSearchParams({ query, perspective: "published" });
  for (const [k, v] of Object.entries(params)) q.set("$" + k, JSON.stringify(v));
  const host = token ? "api" : "apicdn";   // a private dataset is not on the CDN
  const r = await fetch(`https://${project}.${host}.sanity.io/v${API_VERSION}/data/query/${dataset}?${q}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    signal: AbortSignal.timeout(10000),
  });
  if (!r.ok) throw new Error(`Sanity ${project}: ${r.status}`);
  return (await r.json()).result;
}

function todayIn(tz: string) {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

/**
 * The welcome video for this home today: one made for the guest who is staying, else the default.
 * `videoHome` is the home whose default video this one shows (a room shares its property's video).
 */
async function videoFor(id: string, videoHome: string, today: string) {
  const token = Netlify.env.get("SANITY_TV_READ_TOKEN") || undefined;
  const r = await cached("tv:" + id + ":" + videoHome + ":" + today, 60, () => groq(TV_PROJECT, TV_DATASET, `{
    "home": *[_type == "tvHome" && homeId == $videoHome][0]{videoSound, videoEvery, "video": defaultVideo.asset->{_id, url}},
    "guest": *[_type == "guestVideo" && home->homeId == $id && from <= $today && to >= $today] | order(from desc)[0]{
      _id, guestName, from, to, message, popupEnabled, occasion, wishHeadline, hostNote, "video": video.asset->{_id, url}}
  }`, { id, videoHome, today }, token), null as any);
  const home = (r && r.home) || {}, guest = (r && r.guest) || null;
  const asset = (guest && guest.video) || home.video;
  return {
    guest,
    video: asset && asset.url ? {
      url: asset.url, id: asset._id, kind: guest && guest.video ? "guest" : "default",
      sound: home.videoSound !== false, every: home.videoEvery || "day",
    } : null,
  };
}

/**
 * The shop items to show on this home's TV: the website's products that are enabled and offered as an
 * add-on at this property ("shop_property" in home.json is the property's slug on the website). Edit
 * them in the website's Studio and the TV follows within 10 minutes. Failure or none: no Shop button.
 */
async function shopFor(h: Json): Promise<any[]> {
  const slug = h.shop_property;
  if (!slug) return [];
  const items = await cached("shop:" + slug, 600, async () => {
    const r = await groq(WEB_PROJECT, WEB_DATASET, `*[_type == "shopProduct" && enabled == true && offerAsAddOn == true &&
      $slug in addOnProperties[]->slug.current] | order(kind desc, price asc){
      name, kind, tagline, badge, price, unit, shortDescription, "image": image.asset->url}`, { slug });
    return (r || []).map((x: Json) => ({ ...x, name: String(x.name || "").trim(), price: Number(x.price) || 0 }));
  }, [] as any[]);
  return items;
}

/**
 * First name of whoever is staying in this room now, from Uplisting ("uplisting": {"property": <id>}
 * in home.json), or "". Needs UPLISTING_API_KEY in Netlify. Any failure gives "" (the generic welcome)
 * and the last good answer is kept for 10 minutes, so Uplisting being down never blanks the screen.
 */
async function uplistingGuest(home: Json, tz: string): Promise<{ name: string; since: string }> {
  const none = { name: "", since: "" };
  const prop = home.uplisting && home.uplisting.property;
  const key = Netlify.env.get("UPLISTING_API_KEY");
  if (!prop || !key) return none;
  const { date, time } = localNow(tz);
  const b = await cached("up:" + prop + ":" + date, 600, async () => {
    const { bookings } = await fetchBookings(prop, key, date);
    return bookings;
  }, [] as any[]);
  const cur = currentBooking(b, date, time, home.uplisting.departure || "11:00", home.uplisting.arrival || "15:00");
  return cur ? { name: firstName(cur.guest_name), since: cur.check_in } : none;
}

async function state(id: string, origin: string) {
  const base = (HOMES as Json)[id];
  if (!base) return null;
  const brand = (SETTINGS as Json).brand || {};
  const sanity = (SETTINGS as Json).sanity || {};
  const mapped = await cached("prop:" + id, 300, async () => {
    const doc = await groq(sanity.project, sanity.dataset || "production",
      '*[_type == "property" && _id == $id][0]' + PROPERTY, { id: base.home.sanity.property });
    return doc ? toHome(doc, brand.name || "SOS Stays") : null;
  }, null as any);
  const { home: h, guide: g } = overlay(base.home, base.guide || {}, mapped);
  const tz = (h.weather || {}).tz || ((SETTINGS as Json).weather || {}).tz || "UTC";
  const tv = await videoFor(id, h.video_home || id, todayIn(tz));
  const guestRoom = h.mode === "guest";
  // The welcome, Wi-Fi and guide always show ("stay_open" in home.json). The guest's first name comes
  // from a Guest welcome in Sanity for their dates, else from the booking in Uplisting (if this home
  // names an Uplisting property).
  const shopItems = await shopFor(h);
  const booked = (tv.guest && tv.guest.guestName) ? { name: "", since: "" } : await uplistingGuest(h, tz);
  // "since" is when this stay began: the page plays the welcome video once per stay
  // A host note and wishes (birthday, anniversary...) from the Guest welcome in Sanity. Not before check-in
  // time on arrival day, so a cleaner switching the TV on at noon does not use up the guest's pop-up.
  let celebration: Json | null = null;
  const cg = tv.guest as Json | null;
  if (cg && cg.popupEnabled && (cg.hostNote || cg.wishHeadline)) {
    const nowL = localNow(tz);
    const early = cg.from === nowL.date && nowL.time < String(h.checkin || "15:00").slice(0, 5);
    if (!early) celebration = { id: cg._id, occasion: cg.occasion || "note", headline: cg.wishHeadline || "", note: cg.hostNote || "" };
  }
  if (!celebration && h.demo_celebration) celebration = h.demo_celebration;   // a fixed note in home.json, to try the pop-up without Sanity
  const stay = { phase: "open", guest: (tv.guest && tv.guest.guestName) || booked.name, active: true,
    since: (tv.guest && tv.guest.guestName ? tv.guest.from : booked.since) || "" };
  return {
    id, mode: h.mode || "stay", demo: false, name: h.name, kind: h.kind, host: h.host,
    photos: h.photos || {}, scene: h.scene || {}, stay, checkin: h.checkin, checkout_time: h.checkout,
    wifi: h.wifi || null, access: [],
    welcome: (tv.guest && tv.guest.message) || g.welcome || "",
    rules: guestRoom ? [] : g.rules || [], howto: g.howto || [], local: g.local || [],
    checkout: guestRoom ? {} : g.checkout || {}, emergency: g.emergency || [], notes: h.notes || [],
    // the QR on the TV opens the property's Concierge ("concierge_url" in home.json), else our own phone page
    phone_url: h.concierge_url || `${origin}/p/?home=${id}`, has_concierge: !!h.concierge_url,
    celebration: celebration && { ...celebration, name: stay.guest },
    shop: shopItems.length ? { items: shopItems, url: h.shop_url || SHOP_URL } : null,
    late_checkout_fee: h.late_checkout_fee === undefined ? 30 : h.late_checkout_fee,
    room: h.room || "",
    concierge_offer: h.concierge_offer === undefined ? "10% off your next stay" : h.concierge_offer,
    address: h.address, whatsapp: h.whatsapp,
    brand, has_climate: false, remote_url: null, video: tv.video, hosted: true,
    // a room that shows a guest's name keeps its unguessable address out of this list
    homes: Object.entries(HOMES as Json).filter(([, x]: [string, any]) => !x.home.uplisting)
      .map(([i, x]: [string, any]) => ({ id: i, name: x.home.name || i })),
  };
}

async function weather(id: string) {
  const base = (HOMES as Json)[id];
  const w = (base && base.home.weather) || (SETTINGS as Json).weather;
  if (!w || w.lat == null) return { ok: false, place: "" };
  return cached("wx:" + w.lat + "," + w.lon, 1800, async () => {
    const q = new URLSearchParams({
      latitude: String(w.lat), longitude: String(w.lon), timezone: w.tz || "auto", forecast_days: "7",
      current: "temperature_2m,weather_code,is_day",
      daily: "weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,sunrise,sunset",
    });
    const r = await fetch("https://api.open-meteo.com/v1/forecast?" + q, { signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error("weather " + r.status);
    const d = await r.json(), dl = d.daily;
    return {
      ok: true, place: w.place,
      now: { temp: Math.round(d.current.temperature_2m), code: d.current.weather_code, day: d.current.is_day },
      days: dl.time.map((t: string, i: number) => ({
        date: t, code: dl.weather_code[i], hi: Math.round(dl.temperature_2m_max[i]), lo: Math.round(dl.temperature_2m_min[i]),
        rain: dl.precipitation_probability_max[i], sunrise: dl.sunrise[i].slice(-5), sunset: dl.sunset[i].slice(-5),
      })),
    };
  }, { ok: false, place: w.place } as any);
}

function wifiQr(w: Json) {
  const esc = (s: string) => String(s || "").replace(/([\\;,:"])/g, "\\$1");
  if (!w.password) return `WIFI:T:nopass;S:${esc(w.ssid)};;`;   // an open network: the phone joins with no password asked
  return `WIFI:T:WPA;S:${esc(w.ssid)};P:${esc(w.password)};;`;
}

// ---- usage counts: per TV and day, {event: count}. Anonymous: no guest names, no booking data.
const usageMem = new Map<string, any>();   // used when Netlify Blobs is not there (the local preview)
async function usageGet(key: string): Promise<any> {
  try { return await getStore({ name: "usage", consistency: "strong" }).get(key, { type: "json" }); } catch { return usageMem.get(key) || null; }
}
async function usageSet(key: string, val: any) {
  try { await getStore({ name: "usage", consistency: "strong" }).setJSON(key, val); } catch { usageMem.set(key, val); }
}
const EVENT_NAME = /^[a-z]{2,12}(:[^\r\n<>]{1,60})?$/;
function dayBack(from: string, n: number) { const d = new Date(from + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() - n); return d.toISOString().slice(0, 10); }

const json = (body: any, status = 200, maxAge = 0) => new Response(JSON.stringify(body), {
  status, headers: { "Content-Type": "application/json", "Cache-Control": maxAge ? `public, max-age=${maxAge}` : "no-store" },
});

export default async (req: Request, _context: Context) => {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, "");
  const id = url.searchParams.get("home") || (SETTINGS as Json).default_home;

  // The couch-tv app on the TV calls /api/health when it wakes, with a 1.5 s timeout, and shows its own
  // built-in home (and tries again a minute later) if that is slow. So the plain address must answer at
  // once, with no outbound call (and the site serves it as a static file, see build.mjs). The real
  // checks are at /api/diag.
  if (path === "/api/health") return json({ ok: true, hosted: true });
  if (path === "/api/diag") {   // is the Guest TV project readable from here? (says yes or why not, never the token)
    let tv = "ok";
    try {
      await groq(TV_PROJECT, TV_DATASET, 'count(*[_type == "tvHome"])', {}, Netlify.env.get("SANITY_TV_READ_TOKEN") || undefined);
    } catch (e) { tv = String(e); }
    // Uplisting: says whether the key works and which route answered, never the key or any guest
    let uplisting = "not used";
    const withUp = Object.values(HOMES as Json).find((x: any) => x.home.uplisting && x.home.uplisting.property);
    if (withUp) {
      const key = Netlify.env.get("UPLISTING_API_KEY");
      if (!key) uplisting = "no key set";
      else {
        try {
          const r = await fetchBookings(withUp.home.uplisting.property, key, localNow("Europe/Dublin").date);
          // field NAMES of the first booking (never values), so a format surprise can be seen from here
          const first = (r.bookings[0] && (r.bookings[0].attributes || r.bookings[0])) || {};
          uplisting = "ok (" + r.route + " route; fields: " + Object.keys(first).slice(0, 30).join(",") + ")";
        } catch (e) { uplisting = String(e); }
      }
    }
    return json({ ok: tv === "ok", hosted: true, token: !!Netlify.env.get("SANITY_TV_READ_TOKEN"), guest_tv: tv, uplisting });
  }
  if (path === "/api/log") {   // the TV page reports its own script errors here (TVs have no console to look at)
    if (req.method === "POST") console.log("tv page:", (await req.text()).slice(0, 600));
    return json({ ok: true });
  }
  if (path === "/api/event") {   // the TV page reports counts of what guests opened (batched, anonymous)
    const base = (HOMES as Json)[id];
    if (req.method !== "POST" || !base) return json({ ok: false }, base ? 405 : 404);
    let body: Json = {};
    try { body = JSON.parse((await req.text()).slice(0, 8000)); } catch { return json({ ok: false }, 400); }
    const ev = body && typeof body.e === "object" && body.e ? body.e : {};
    const key = `${id}/${todayIn(base.home.weather?.tz || "Europe/Dublin")}`;
    const doc = (await usageGet(key)) || { n: {} };
    let kept = 0;
    for (const [name, c] of Object.entries(ev).slice(0, 40)) {
      const n = Math.max(1, Math.min(100, Math.floor(Number(c)) || 0));
      if (!EVENT_NAME.test(name) || !n) continue;
      if (!(name in doc.n) && Object.keys(doc.n).length >= 150) continue;   // a day never holds more than 150 kinds
      doc.n[name] = (doc.n[name] || 0) + n; kept++;
    }
    doc.last = new Date().toISOString();
    if (kept) await usageSet(key, doc);
    return json({ ok: true, kept });
  }
  if (path === "/api/stats") {   // the numbers for /stats/: needs the STATS_KEY set in Netlify
    const want = Netlify.env.get("STATS_KEY") || "";
    const got = req.headers.get("x-stats-key") || "";
    if (!want) return json({ error: "STATS_KEY is not set" }, 403);
    if (got.length !== want.length || got !== want) return json({ error: "wrong key" }, 401);
    const days = Math.max(1, Math.min(60, Number(url.searchParams.get("days")) || 14));
    const today = todayIn("Europe/Dublin");
    const out: Json[] = [];
    for (const [hid, x] of Object.entries(HOMES as Json) as [string, any][]) {
      const label = [x.home.name, x.home.room].filter(Boolean).join(" · ") || hid;
      const rows = await Promise.all(Array.from({ length: days }, async (_, i) => {
        const day = dayBack(today, i);
        const d = await usageGet(`${hid}/${day}`);
        return { day, n: (d && d.n) || {}, last: (d && d.last) || null };
      }));
      if (rows.some((r) => r.last)) out.push({ id: hid, label, days: rows });
    }
    return json({ today, days, homes: out });
  }
  if (req.method !== "GET") return json({ ok: false, error: "This screen is read only. Change it in Sanity." }, 405);

  if (path === "/api/state") {
    const s = await state(id, url.origin);
    return s ? json(s) : json({ error: "No home called " + id }, 404);
  }
  if (path === "/api/weather") return json(await weather(id), 200, 600);
  if (path === "/api/qr") {
    const s = await state(id, url.origin);
    if (!s) return json({ error: "No home called " + id }, 404);
    const what = url.searchParams.get("what");
    if (what === "remote") return json({ error: "no remote here" }, 404);
    if (what === "wifi" && !(s.wifi && s.wifi.ssid)) return json({ error: "no wifi now" }, 404);
    if ((what === "whatsapp" || what === "help") && !s.whatsapp) return json({ error: "no whatsapp number" }, 404);
    if (what === "shop" && !s.shop) return json({ error: "no shop here" }, 404);
    // WhatsApp opens a chat with the host, with the property (and room) already typed in
    const where = `${s.name}${s.room ? " (" + s.room + ")" : ""}`;
    const waText = what === "help" ? `Hi SOS Stays! I need a hand at ${where}.` : `Hi SOS Stays! Could I request a late check-out at ${where}?`;
    const target = what === "wifi" ? wifiQr(s.wifi)
      : what === "whatsapp" || what === "help" ? `https://wa.me/${String(s.whatsapp).replace(/\D/g, "")}?text=${encodeURIComponent(waText)}`
      : what === "shop" ? s.shop.url : s.phone_url;
    const svg = await QRCode.toString(target,
      { type: "svg", errorCorrectionLevel: "M", margin: 2, color: { dark: "#111111", light: "#ffffff" } });
    return new Response(svg, { headers: { "Content-Type": "image/svg+xml", "Cache-Control": "no-store" } });
  }
  // the parts that need the house computer: say so in the shape the pages expect
  if (path === "/api/aircon") return json({ connected: false, zones: [] });
  if (path === "/api/hub") return json({ rooms: [], speakers: [], pool: null });
  if (path === "/api/tv/apps") return json({ apps: [] });
  return json({ error: "not found" }, 404);
};

export const config: Config = { path: "/api/*" };
