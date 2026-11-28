import {
  UA,
  deriveRoundMeta,
  isV2,
  listEvents,
  normalize,
  normalizeV2,
  swissRoundsV2,
  urlsFor,
  type Division,
  type Player,
  type RawPlayer,
  type RawRosterEntryV2,
  type RawStandingsFileV2,
} from "./pokedata";
import { eventSlug, prettyName, tierOf, toCircuit, type CircuitEvent, type Tier } from "./events";
import { fetchOptionalFile, fetchStandingsFile } from "./upstream";

/**
 * A server-side read of one event, for the things that have to be true before
 * the page renders: the <title>, the description, and the link-preview card.
 *
 * The browser gets all of this from `/api/standings/...` already, but a
 * crawler never runs the client. Facebook, Discord and Google read the HTML
 * once and leave, so whatever they should see has to be in the first response.
 * That's the whole reason this file exists next to the proxy rather than
 * inside it.
 */

export type { Division };

export const asDiv = (v?: string | null): Division =>
  v === "juniors" || v === "seniors" ? v : "masters";

export interface EventSnapshot {
  tid: string;
  division: Division;
  /** "World Championship" — the same pretty label the masthead shows. */
  label: string;
  tier: Tier;
  dates: string | null;
  players: number | null;
  round: number | null;
  rounds: number | null;
  playing: number | null;
  /** Last round played out, nothing still on a table. */
  finished: boolean;
  standings: Player[];
}

/** The header line off the standings page. Same scrape as the proxy's.
 *  v1 only — standings2 has nothing to scrape, see deriveRoundMeta(). */
async function meta(tid: string, division: Division) {
  try {
    const metaUrl = urlsFor(tid, division).metaUrl!;
    const res = await fetch(metaUrl, {
      headers: { "user-agent": UA },
      next: { revalidate: 30 },
      // Rendering waits on this. One person's server having a bad afternoon
      // must not turn into a page that never answers.
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return null;
    const text = (await res.text()).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    const m = text.match(
      /(\d+)\s*players\s*-\s*Round\s*(\d+)\s*\/\s*(\d+)\s*-\s*Tables Still Playing\s*:\s*(\d+)/i,
    );
    if (!m) return null;
    return {
      players: Number(m[1]),
      round: Number(m[2]),
      rounds: Number(m[3]),
      playing: Number(m[4]),
    };
  } catch {
    return null;
  }
}

/**
 * Null when the event can't be read — a bad id, or upstream being down. The
 * callers all fall back to generic copy rather than inventing a number, which
 * matters more here than anywhere else in the app: a wrong OG card gets cached
 * by Facebook and Discord for days.
 */
export async function eventSnapshot(
  rawTid: string | undefined,
  rawDivision: string | undefined,
  /**
   * `rows: false` is the light snapshot: the catalogue and the header line,
   * with `standings` left empty. It's what a person's page render gets — the
   * masthead can be drawn from it at once and the browser fetches the rows
   * itself — while a crawler, which never runs the client, gets the full one.
   * `lib/crawler.ts` decides which; nothing else should.
   */
  opts: { rows?: boolean } = {},
): Promise<EventSnapshot | null> {
  const rows = opts.rows ?? true;
  const division = asDiv(rawDivision);
  const tid = rawTid ?? (await listEvents())[0]?.tid;
  if (!tid || !/^\d{1,9}$/.test(tid)) return null;

  const urls = urlsFor(tid, division);

  try {
    if (isV2(tid)) {
      const [standingsFile, rosterFile, events] = await Promise.all([
        // Fetched even for the light snapshot: standings2 has no separate
        // header line, so round/playing come out of this same file.
        fetchStandingsFile(urls.standingsUrl, 4000),
        rows ? fetchOptionalFile(urls.rosterUrl!, 4000) : Promise.resolve(null),
        listEvents(),
      ]);

      const parsed = JSON.parse(standingsFile.text) as RawStandingsFileV2;
      const roster = rosterFile ? (JSON.parse(rosterFile.text) as RawRosterEntryV2[]) : null;
      const allPlayers = normalizeV2(parsed, roster, division);
      const { round, playing } = deriveRoundMeta(allPlayers);
      const swissRounds = swissRoundsV2(parsed.tournament);
      const standings = rows ? allPlayers.sort((a, b) => a.placing - b.placing) : [];
      if (rows && standings.length === 0) return null;

      const event = events.find((e) => e.tid === tid);

      return {
        tid,
        division,
        label: event ? prettyName(event.name) : "VGC event",
        tier: tierOf(event?.name ?? ""),
        dates: event?.dates ?? null,
        players: allPlayers.length,
        round,
        rounds: swissRounds,
        playing,
        // Same crude Swiss-only check v1 uses below (it already can't see
        // a cut coming either). A false negative just means a late OG card;
        // a false positive gets cached by Facebook/Discord for days, so this
        // stays as conservative as the v1 check it mirrors, not more eager.
        finished: Boolean(swissRounds && round === swissRounds && playing === 0),
        standings,
      };
    }

    const [file, events, line] = await Promise.all([
      // Same in-memory copy the proxy route serves, so the HTML and the first
      // client refresh agree. Not Next's fetch cache — lib/upstream.ts says why.
      rows ? fetchStandingsFile(urls.standingsUrl, 4000) : Promise.resolve(null),
      listEvents(),
      meta(tid, division),
    ]);

    const standings = file
      ? normalize(JSON.parse(file.text) as RawPlayer[]).sort(
          (a, b) => a.placing - b.placing,
        )
      : [];
    if (rows && standings.length === 0) return null;

    const event = events.find((e) => e.tid === tid);

    return {
      tid,
      division,
      label: event ? prettyName(event.name) : "VGC event",
      tier: tierOf(event?.name ?? ""),
      dates: event?.dates ?? null,
      players: line?.players ?? standings.length,
      round: line?.round ?? null,
      rounds: line?.rounds ?? null,
      playing: line?.playing ?? null,
      finished: Boolean(line && line.round === line.rounds && line.playing === 0),
      standings,
    };
  } catch {
    return null;
  }
}

/** Match a `?player=` value against a field, tolerating the [CC] suffix. */
export function findPlayer(snap: EventSnapshot, wanted?: string | null) {
  if (!wanted) return null;
  const want = wanted.trim().toLowerCase();
  return (
    snap.standings.find((p) => p.name.toLowerCase() === want) ??
    snap.standings.find((p) => p.display.toLowerCase() === want) ??
    null
  );
}

export const recordOf = (p: Player) => `${p.wins}-${p.losses}-${p.ties}`;

/** "Round 8 of 11 · 395 players", or as much of it as we actually know. */
export function progressLine(snap: EventSnapshot) {
  const bits: string[] = [];
  if (snap.round && snap.rounds) {
    bits.push(snap.finished ? `${snap.rounds} rounds` : `Round ${snap.round} of ${snap.rounds}`);
  }
  if (snap.players) bits.push(`${snap.players} players`);
  return bits.join(" · ");
}

/** 1 -> "1st". Used by both the <title> and the card. */
export function ordinal(n: number) {
  const s = ["th", "st", "nd", "rd"];
  const v = n % 100;
  return `${n}${s[(v - 20) % 10] ?? s[v] ?? s[0]}`;
}

/* ------------------------------------------------------------------ *
 * Slugs
 *
 * Pokédata has no slugs, only numeric ids, so the mapping is built from the
 * catalogue on every request — a cached fetch that the event picker already
 * makes anyway. Unknown slug means the event fell off the index or the URL was
 * invented, and both should 404 rather than quietly show the newest event.
 * ------------------------------------------------------------------ */

export async function circuitEvents(): Promise<CircuitEvent[]> {
  return toCircuit(await listEvents());
}

export async function eventBySlug(slug: string): Promise<CircuitEvent | null> {
  const events = await circuitEvents();
  return events.find((e) => e.slug === slug) ?? null;
}

/** The event the site opens on: whatever pokedata listed most recently. */
export async function latestEvent(): Promise<CircuitEvent | null> {
  return (await circuitEvents())[0] ?? null;
}

/** `/event/2026-world-championship/masters` for a given event. */
export const eventPath = (slug: string, division: Division) =>
  `/event/${slug}/${division}`;

export { eventSlug };
