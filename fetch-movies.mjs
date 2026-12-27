// Runs once a day on GitHub. Finds what started playing at the theater in the
// last seven days, adds posters and summaries, and writes movies.json.
import { readFile, writeFile } from "node:fs/promises";

/* ---- Things you might change ---- */
const SEARCH = "Regal Majestic Silver Spring showtimes";
const LOCATION = "Silver Spring, Maryland, United States";
const NEW_FOR_DAYS = 14;        // how long a movie counts as new
const FORGET_AFTER_DAYS = 21;  // a movie that comes back after this long counts as new again
/* --------------------------------- */

const { SERPAPI_KEY, TMDB_KEY } = process.env;
if (!SERPAPI_KEY || !TMDB_KEY) stop("Add both secrets, SERPAPI_KEY and TMDB_KEY, under Settings > Secrets and variables > Actions.");

const DAY = 86400000;
const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());   // YYYY-MM-DD
const addDays = (d, n) => new Date(Date.parse(d) + n * DAY).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / DAY);

function stop(message) { console.error("Stopped: " + message); process.exit(1); }

async function getJSON(name, url, headers = {}) {
  let r;
  try { r = await fetch(url, { headers, signal: AbortSignal.timeout(60000) }); }
  catch (e) { stop(`${name} didn't answer (${e.name}).`); }
  const body = await r.json().catch(() => ({}));
  if (!r.ok) stop(`${name} returned error ${r.status}. ${body.error || body.status_message || ""}`);
  return body;
}

/* "Today", "Tomorrow", "Dec 29", "Tue Dec 29" or "Tue" -> YYYY-MM-DD */
export function toDate(entry, index) {
  const text = `${entry.day || ""} ${entry.date || ""}`;
  if (/today/i.test(text)) return today;
  if (/tomorrow/i.test(text)) return addDays(today, 1);
  const md = text.match(/(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.? ?(\d{1,2})/i);
  if (md) {
    const year = +today.slice(0, 4);
    let d = new Date(`${md[1]} ${md[2]}, ${year} UTC`).toISOString().slice(0, 10);
    if (daysBetween(today, d) < -180) d = new Date(`${md[1]} ${md[2]}, ${year + 1} UTC`).toISOString().slice(0, 10);
    return d;
  }
  const wd = text.match(/\b(sun|mon|tue|wed|thu|fri|sat)/i);
  if (wd) {
    const want = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"].indexOf(wd[1].toLowerCase());
    return addDays(today, (want - new Date(today).getUTCDay() + 7) % 7);
  }
  return addDays(today, index);
}

const cleanTitle = t => t
  .replace(/\s*[-:(\[]*\s*(the )?imax( 2d| 3d)?( experience)?[)\]]*\s*$/i, "")
  .replace(/\s*[-:(\[]+\s*(3d|2d|early access|fan event|dubbed|subtitled|dub|sub|\d+(st|nd|rd|th) anniversary)[^)\]]*[)\]]*\s*$/i, "")
  .replace(/\s+(in )?3d\s*$/i, "").replace(/\s*\((19|20)\d\d\)\s*$/, "").trim();
const key = t => t.toLowerCase().normalize("NFKD").replace(/&/g, "and").replace(/[^a-z0-9]/g, "");

/* ---- 1. What is playing ---- */
const listing = await getJSON("SerpApi", "https://serpapi.com/search.json?" + new URLSearchParams({
  engine: "google", q: SEARCH, location: LOCATION, hl: "en", gl: "us", api_key: SERPAPI_KEY }));
const playing = new Map();
(listing.showtimes || []).forEach((entry, i) => {
  const date = toDate(entry, i);
  for (const m of entry.movies || []) {
    if (!m.name) continue;
    const title = cleanTitle(m.name), k = key(title), had = playing.get(k);
    if (!had || date < had.date) playing.set(k, { title, date });
  }
});
if (!playing.size) stop("Google didn't return a movie list for this theater today. The last good movies.json was kept.");

/* ---- 2. Which of those are new ---- */
let old = {};
try { old = JSON.parse(await readFile("movies.json", "utf8")); } catch {}
const firstRun = !old.seen;
const seen = old.seen || {};

async function tmdb(path, params = {}) {
  const v4 = TMDB_KEY.startsWith("eyJ");
  const q = new URLSearchParams({ language: "en-US", ...params, ...(v4 ? {} : { api_key: TMDB_KEY }) });
  return getJSON("TMDB", `https://api.themoviedb.org/3${path}?${q}`, v4 ? { Authorization: "Bearer " + TMDB_KEY } : {});
}
async function lookUp(title) {
  const { results = [] } = await tmdb("/search/movie", { query: title, region: "US", include_adult: "false" });
  const recent = r => r.release_date && Math.abs(daysBetween(r.release_date, today)) <= 120;
  const exact = results.filter(r => key(r.title) === key(title) || key(r.original_title || "") === key(title));
  const pick = exact.find(recent) || exact.sort((a, b) => b.popularity - a.popularity)[0] || results.find(recent);
  if (!pick) return null;
  const d = await tmdb(`/movie/${pick.id}`, { append_to_response: "release_dates" });
  const us = (d.release_dates?.results || []).find(r => r.iso_3166_1 === "US")?.release_dates || [];
  const inTheaters = us.filter(r => r.type === 2 || r.type === 3).map(r => r.release_date.slice(0, 10)).filter(x => x <= today).sort().pop();
  return { title: d.title, poster: d.poster_path || null, summary: d.overview || "", runtime: d.runtime || 0,
    rating: us.map(r => r.certification).find(Boolean) || "", genres: (d.genres || []).slice(0, 3).map(g => g.name),
    released: inTheaters || d.release_date || "" };
}

const info = new Map();
for (const [k, m] of playing) {
  if (m.date > today) continue;                                  // on sale, but not playing yet
  const s = seen[k];
  if (s && daysBetween(s.last, today) <= FORGET_AFTER_DAYS) { s.last = today; continue; }
  let first = today;
  if (firstRun) {                                                // no history yet, so go by the release date
    info.set(k, await lookUp(m.title));
    first = info.get(k)?.released || addDays(today, -365);
  }
  seen[k] = { first, last: today };
}
for (const k of Object.keys(seen)) if (daysBetween(seen[k].last, today) > 120) delete seen[k];

/* ---- 3. Posters and summaries for the new ones ---- */
const movies = [];
for (const [k, m] of playing) {
  const s = seen[k];
  if (m.date > today || !s || daysBetween(s.first, today) >= NEW_FOR_DAYS) continue;
  const d = info.has(k) ? info.get(k) : await lookUp(m.title);
  movies.push({ title: d?.title || m.title, opened: s.first, poster: d?.poster || null, rating: d?.rating || "",
    runtime: d?.runtime || 0, genres: d?.genres || [], summary: d?.summary || "" });
}
movies.sort((a, b) => b.opened.localeCompare(a.opened) || a.title.localeCompare(b.title));

await writeFile("movies.json", JSON.stringify({ checked: today, movies, seen }, null, 1) + "\n");
console.log(`${playing.size} movies listed. New this week: ${movies.map(m => m.title).join(", ") || "none"}`);
