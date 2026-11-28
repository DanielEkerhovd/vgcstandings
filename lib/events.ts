import upcomingFallback from "@/data/upcoming.json";
import { UA, type EventSummary } from "./pokedata";

export type Tier = "Worlds" | "Intl" | "Regional" | "Special" | "Cup" | "Event";

export interface CircuitEvent {
  /** pokedata tournament id — present only once results exist. */
  tid: string | null;
  /** URL segment: "2026-world-championship". Empty when the date won't parse. */
  slug: string;
  /** ISO date of day one, for sorting and grouping. */
  start: string;
  /** The original human date range, e.g. "August 28-30, 2026". */
  dates: string;
  label: string;
  tier: Tier;
  country: string | null;
  status: "done" | "upcoming";
}

/**
 * "August 28-30, 2026" -> "2026-08-28"
 * "February 27-March 1, 2026" -> "2026-02-27"
 * Returns null rather than guessing when the shape is unfamiliar.
 */
export function parseStart(dates: string): string | null {
  const md = dates.match(/([A-Za-z]+)\s+(\d{1,2})/);
  const yr = dates.match(/(\d{4})\s*$/);
  if (!md || !yr) return null;

  const month = new Date(`${md[1]} 1, 2000`).getMonth();
  if (Number.isNaN(month)) return null;

  const y = yr[1];
  const m = String(month + 1).padStart(2, "0");
  const d = md[2].padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function tierOf(name: string): Tier {
  if (/World Championship/i.test(name)) return "Worlds";
  if (/International/i.test(name)) return "Intl";
  if (/Special/i.test(name)) return "Special";
  if (/Regional/i.test(name)) return "Regional";
  if (/Cup/i.test(name)) return "Cup";
  return "Event";
}

/**
 * Pokédata's names carry a lot of boilerplate:
 *   "2026 Indianapolis Pokémon VGC Regional Championships"
 *     -> "Indianapolis Regional Championships"
 *   "2026 Pokémon VGC World Championship" -> "World Championship"
 */
export function prettyName(name: string): string {
  return name
    .replace(/^\s*\d{4}\s+/, "")
    .replace(/\s*Pokémon\s+(VGC|VG|TCG)?\s*/i, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The URL segment for an event: "2026-world-championship",
 * "2026-indianapolis-regional-championships".
 *
 * Built from the pretty label and the year rather than the tid, because the
 * words are the whole point — a path with "worlds 2026" in it can rank for
 * someone searching those words, and `?tid=0000191` never will. The tid stays
 * the key everything internal uses; this is only the address.
 */
export function eventSlug(label: string, start: string): string {
  const year = start.slice(0, 4);
  const base = label
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return year ? `${year}-${base}` : base;
}

/** Events that already have standings, newest first, from pokedata's index. */
export function toCircuit(events: EventSummary[]): CircuitEvent[] {
  return events.map((e) => {
    const start = parseStart(e.dates) ?? "";
    const label = prettyName(e.name);
    return {
      tid: e.tid,
      slug: eventSlug(label, start),
      start,
      dates: e.dates,
      label,
      tier: tierOf(e.name),
      country: null,
      status: "done" as const,
    };
  });
}

/* ------------------------------------------------------------------ *
 * Upcoming events come from RK9, because pokedata only lists events it
 * already has results for. There is no overlap to reconcile: an event
 * appears here until it finishes, then appears in pokedata's index with
 * a tid — so the timeline never shows the same event twice.
 * ------------------------------------------------------------------ */

interface UpcomingRow {
  start: string;
  dates: string;
  label: string;
  city: string;
  country: string;
  tier: string;
  rk9: string;
}

const FALLBACK = upcomingFallback as UpcomingRow[];

const toEvent = (r: UpcomingRow): CircuitEvent => ({
  tid: null,
  slug: eventSlug(r.label, r.start),
  start: r.start,
  dates: r.dates,
  label: r.label,
  tier: (r.tier as Tier) ?? "Regional",
  country: r.country,
  status: "upcoming",
});

const RK9_URL = "https://rk9.gg/events/pokemon";
const RK9_TTL_MS = 21_600_000; // the schedule moves a few times a season

/**
 * RK9's schedule page runs well past Next's 2 MB data-cache ceiling — the
 * same wall lib/upstream.ts works around for pokedata — so `next:
 * { revalidate }` was silently never actually caching this, and every call
 * refetched the full page. That page also took ~7s end to end against a 4s
 * timeout, so it aborted on nearly every try and fell back to the checked-in
 * snapshot — which is why that snapshot was the thing actually being shown.
 * Hold one copy in memory instead, with a timeout long enough to let the
 * fetch land, and share it across concurrent callers.
 */
let rk9Cache: { html: string; fetchedAt: number } | null = null;
let rk9Inflight: Promise<string> | null = null;

async function fetchRk9Html(): Promise<string> {
  if (rk9Cache && Date.now() - rk9Cache.fetchedAt < RK9_TTL_MS) return rk9Cache.html;
  if (rk9Inflight) return rk9Inflight;

  const job = (async () => {
    try {
      const res = await fetch(RK9_URL, {
        headers: { "user-agent": UA },
        cache: "no-store",
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) throw new Error(String(res.status));
      const html = await res.text();
      rk9Cache = { html, fetchedAt: Date.now() };
      return html;
    } catch (err) {
      if (rk9Cache) return rk9Cache.html;
      throw err;
    } finally {
      rk9Inflight = null;
    }
  })();

  rk9Inflight = job;
  return job;
}

export async function listUpcoming(): Promise<CircuitEvent[]> {
  const today = new Date().toISOString().slice(0, 10);
  // The checked-in snapshot is a point-in-time fallback for when RK9 can't be
  // reached at all — it's never regenerated on its own, so a date that was
  // upcoming when it was captured can read as "coming up" for months after
  // it's actually been played. Hold it to the same cutoff as the live rows.
  const fallback = () => FALLBACK.map(toEvent).filter((e) => e.start >= today);

  try {
    const html = await fetchRk9Html();

    const rows: CircuitEvent[] = [];

    // Each event is one <tr>: dates, logos, name, location, format links.
    for (const tr of html.split(/<tr[^>]*>/i).slice(1)) {
      const cells = [...tr.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((m) =>
        m[1].replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim(),
      );
      if (cells.length < 4) continue;

      const [dates, , rawName, location] = cells;
      const start = parseStart(dates);
      // Skip anything without a VG tournament link — TCG-only and online events.
      if (!start || start < today || !/\/tournament\//.test(tr)) continue;

      const name = rawName.replace(/\s*Registration .*/i, "").trim();
      if (!name) continue;

      rows.push({
        tid: null,
        slug: eventSlug(prettyName(name), start),
        start,
        dates,
        label: prettyName(name),
        tier: tierOf(name),
        country: location.split(",").pop()?.trim() || null,
        status: "upcoming",
      });
    }

    return rows.length ? rows.sort((a, b) => a.start.localeCompare(b.start)) : fallback();
  } catch {
    return fallback();
  }
}
