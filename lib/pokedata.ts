/* ------------------------------------------------------------------ *
 * Raw shapes, exactly as pokedata.ovh serves them.
 * Every "| string" and "| number" below is a real quirk, not caution.
 * ------------------------------------------------------------------ */

export type MatchResult = "W" | "L" | "T";

export interface RawRound {
  /** Opponent's display name. "" for a Swiss bye — but the literal string
   *  "BYE" for a top-cut bye. Both mean the same thing. */
  name: string;
  /** null while the table is still playing. */
  result: MatchResult | null;
  /** VGC sends a padded string " 129 ". TCG sends a number. */
  table: string | number;
}

export interface RawMon {
  /** Usually a string "445". Special forms arrive as numbers (670005). */
  id: string | number;
  name: string;
  ability: string;
  item: string;
  /** The nature, oddly named. */
  stat_alignment: string;
  /** The four moves. */
  badges: string[];
}

export interface RawPlayer {
  name: string;
  placing: number;
  record: { wins: number; losses: number; ties: number };
  resistances: { self: number; opp: number; oppopp: number };
  /** An array when the team list is public, the empty STRING when it isn't. */
  decklist: RawMon[] | "";
  /** -1 = still in; otherwise the round after which they dropped. */
  drop: number;
  /** VGC only, and the key really does contain a space. */
  "Trainer name"?: string;
  /** Keys are round numbers as strings, and sparse if the player dropped. */
  rounds: Record<string, RawRound>;
}

/* ------------------------------------------------------------------ *
 * Normalised shapes — what the UI actually wants to work with.
 * ------------------------------------------------------------------ */

export interface Match {
  round: number;
  opponent: string | null; // null = bye
  result: MatchResult | null; // null = still playing
  table: number; // 0 = bye
}

export interface Mon {
  id: string;
  name: string;
  ability: string;
  item: string;
  nature: string;
  moves: string[];
}

export interface Player {
  name: string; // full string, still the join key
  /**
   * Unique within one event's rows. Equal to `name` unless the field holds
   * two people with the same name — Baltimore 2026 had two "Chase Thompson
   * [US]", both IGN "Chase" — in which case the second is `name#2` and so on.
   * Use this for React keys, DOM ids and the open row. Keep `name` for
   * everything that has to cross rows or events (opponent links, favourites):
   * pokedata itself can't tell the two apart, so neither can those.
   */
  key: string;
  display: string; // without the [CC] suffix
  country: string | null;
  trainerName: string | null;
  placing: number;
  wins: number;
  losses: number;
  ties: number;
  points: number;
  oppWinPct: number;
  oppOppWinPct: number;
  team: Mon[];
  hasTeam: boolean; // false = list not public, which is NOT "empty team"
  /** standings2 only: false here means "not released yet", not "kept private". */
  teamPending?: boolean;
  droppedAfter: number | null;
  matches: Match[];
}

const COUNTRY = /\s*\[([A-Za-z]{2,3})\]\s*$/;

/** The name split `normalize()` does, for the places that hold a name with no
 *  row behind it — a favourite starred at some other event, say. Exported so
 *  those read `RIN NAKAMURA · JP` like every other row rather than printing
 *  the raw `RIN NAKAMURA [JP]` the store keys on. */
export function splitName(name: string): { display: string; country: string | null } {
  const cc = name.match(COUNTRY)?.[1] ?? null;
  return { display: name.replace(COUNTRY, ""), country: cc ? cc.toUpperCase() : null };
}

/** "`name`", or "`name#2`"/"`name#3`"/... for repeats — pokedata's only
 *  safeguard against two entrants sharing a display name in one event. Shared
 *  by both normalize() and normalizeV2(), which hit the exact same problem. */
function dedupeKey(seen: Map<string, number>, name: string): string {
  const nth = (seen.get(name) ?? 0) + 1;
  seen.set(name, nth);
  return nth === 1 ? name : `${name}#${nth}`;
}

export function normalize(raw: RawPlayer[]): Player[] {
  const seen = new Map<string, number>();
  return raw.map((p) => {
    const key = dedupeKey(seen, p.name);
    const country = p.name.match(COUNTRY)?.[1] ?? null;
    const hasTeam = Array.isArray(p.decklist);

    const matches: Match[] = Object.entries(p.rounds ?? {})
      .map(([round, r]) => {
        const opp = r.name?.trim() ?? "";
        return {
          round: Number(round),
          // Swiss byes arrive as "", cut byes as the literal "BYE".
          opponent: opp && opp.toUpperCase() !== "BYE" ? opp : null,
          // null while the table is still out. Anything unexpected is also
          // "not known yet" rather than a value the UI has to guess at.
          result:
            r.result === "W" || r.result === "L" || r.result === "T"
              ? r.result
              : null,
          table: Number(String(r.table).trim()) || 0,
        };
      })
      .sort((a, b) => a.round - b.round);

    const team: Mon[] = hasTeam
      ? (p.decklist as RawMon[]).map((m) => ({
          id: String(m.id), // ids mix string and number — pin it to string
          name: m.name,
          ability: m.ability,
          item: m.item,
          nature: m.stat_alignment,
          moves: m.badges ?? [],
        }))
      : [];

    return {
      name: p.name,
      key,
      display: p.name.replace(COUNTRY, ""),
      country: country ? country.toUpperCase() : null,
      trainerName: p["Trainer name"]?.trim() || null,
      placing: p.placing,
      wins: p.record.wins,
      losses: p.record.losses,
      ties: p.record.ties,
      points: p.record.wins * 3 + p.record.ties, // not in the JSON — derived
      oppWinPct: p.resistances.opp * 100,
      oppOppWinPct: p.resistances.oppopp * 100,
      team,
      hasTeam,
      droppedAfter: p.drop === -1 ? null : p.drop,
      matches,
    };
  });
}

/** Names are the only key the data gives you, so index on them once. */
export const indexByName = (players: Player[]) =>
  new Map(players.map((p) => [p.name, p]));

/* ------------------------------------------------------------------ *
 * standings2 — pokedata.ovh's newer backend. Its own id space (from
 * 1,000,001), its own filename convention, a much more compact JSON
 * schema, and decklists split out into their own file that may not
 * exist yet. Adapted here into the exact same Player/Mon/Match shape
 * above so nothing downstream needs to know which backend a row came
 * from.
 * ------------------------------------------------------------------ */

export type Division = "juniors" | "seniors" | "masters";

/** The app's own URL segment → the filename each backend actually wants. */
export const DIVISIONS_V1: Record<Division, string> = {
  juniors: "Juniors",
  seniors: "Seniors",
  masters: "Masters",
};
export const DIVISIONS_V2: Record<Division, string> = {
  juniors: "Junior",
  seniors: "Senior",
  masters: "Masters",
};
const ROSTER_LETTER: Record<Division, string> = { juniors: "J", seniors: "S", masters: "M" };

/**
 * standings2 numbers events from 1,000,001; the old /standingsVGC catalogue
 * never passed four digits (current high point: 0000191). A tid at or above
 * this line always means the new backend — simpler and more durable than
 * threading a source flag through every event list this app keeps.
 */
const V2_MIN_TID = 1_000_000;
export const isV2 = (tid: string): boolean => Number(tid) >= V2_MIN_TID;

/** Where to fetch a given event+division from, on whichever backend owns its
 *  tid. `v1Tree` only matters for the old backend — it's how `?game=tcg`
 *  picks the TCG tree over the VGC one; standings2 has no such switch here. */
export function urlsFor(
  tid: string,
  division: Division,
  v1Tree: "standings" | "standingsVGC" = "standingsVGC",
): { standingsUrl: string; rosterUrl: string | null; metaUrl: string | null } {
  if (isV2(tid)) {
    const base = "https://www.pokedata.ovh/standings2";
    return {
      standingsUrl: `${base}/standings/${tid}_${DIVISIONS_V2[division]}.json`,
      rosterUrl: `${base}/RosterData/${tid}.json`,
      // Nothing to scrape — deriveRoundMeta() reads the standings file itself.
      metaUrl: null,
    };
  }
  const file = `${tid}_${DIVISIONS_V1[division]}.json`;
  return {
    standingsUrl: `https://www.pokedata.ovh/${v1Tree}/${tid}/${division}/${file}`,
    rosterUrl: null,
    metaUrl: `https://www.pokedata.ovh/${v1Tree}/${tid}/${division}/`,
  };
}

interface RawPlayerV2 {
  n: string;
  c: string;
  s: [number, number, number]; // wins, losses, ties
  p: number; // points — shipped directly, unlike v1
  d: number | null; // round dropped after; null = still in
  t: number; // table
  /** Stable, but only used here to resolve `r`'s opponent references —
   *  everything downstream still keys on the synthesized name string below. */
  i: number;
  /** One entry per round, in order: [opponentId, result, table]. */
  r: [number, number, number | null][];
  w1: number[];
  w2: number[]; // opponents' win % per round — the closest thing to v1's resistances.opp
  w3: number[]; // opponents' opponents' win % per round
}

export interface RawStandingsFileV2 {
  tournament?: Record<string, unknown>;
  standings: { division: string; players: RawPlayerV2[] };
}

export interface RawRosterEntryV2 {
  n: string;
  c: string;
  d: string; // division letter: "M" | "S" | "J"
  /** The in-game trainer name/nickname — standings2's equivalent of v1's
   *  "Trainer name", but it only ever arrives alongside a published roster. */
  t?: string;
  /** [dex number, form, nature, tera type, ability, species name, item, moves]. */
  tl: [string, string, string, string | null, string, string, string, string[]][];
}

/** v2's result codes: 3 = win, 1 = tie, 0 = loss, anything else (notably -1)
 *  = still playing — the same "not decided yet" meaning v1 spells as a bare
 *  `null` mid-match. */
function resultFromCode(code: number): MatchResult | null {
  if (code === 3) return "W";
  if (code === 1) return "T";
  if (code === 0) return "L";
  return null;
}

/**
 * standings2's adapter. `roster` is the whole event's RosterData file (every
 * division in one array) or null if it 404s — which is the normal state for
 * a live event, not a failure. `placing` is taken from array order: the file
 * is already rank-ordered the same way the rendered page is, same as every
 * other place this app has had to trust pokedata's own ordering.
 */
export function normalizeV2(
  file: RawStandingsFileV2,
  roster: RawRosterEntryV2[] | null,
  division: Division,
): Player[] {
  const raw = file.standings.players;
  const nameById = new Map(raw.map((p) => [p.i, `${p.n} [${p.c}]`]));
  const rosterByName = new Map(
    (roster ?? [])
      .filter((r) => r.d === ROSTER_LETTER[division])
      .map((r): [string, RawRosterEntryV2] => [`${r.n} [${r.c}]`, r]),
  );

  const seen = new Map<string, number>();
  return raw.map((p, i) => {
    const name = `${p.n} [${p.c}]`;
    const key = dedupeKey(seen, name);
    const rosterEntry = rosterByName.get(name);
    // Once the roster file itself exists, an entrant missing from it just
    // never had a public list — same meaning as v1's hasTeam: false. Only
    // while the whole file 404s is a team actually "not released yet".
    const hasTeam = rosterEntry !== undefined;
    const teamPending = roster === null;

    const team: Mon[] = hasTeam
      ? rosterEntry!.tl.map(([dex, , nature, , ability, species, item, moves]) => ({
          id: dex,
          name: species,
          ability,
          item,
          nature,
          moves,
        }))
      : [];

    const matches: Match[] = p.r.map(([oppId, code, table], idx) => ({
      round: idx + 1,
      opponent: nameById.get(oppId) ?? null, // not found = a bye
      result: resultFromCode(code),
      table: table ?? 0,
    }));

    return {
      name,
      key,
      display: p.n,
      country: p.c ? p.c.toUpperCase() : null,
      trainerName: rosterEntry?.t?.trim() || null,
      placing: i + 1,
      wins: p.s[0],
      losses: p.s[1],
      ties: p.s[2],
      points: p.p,
      oppWinPct: (p.w2.at(-1) ?? 0) * 100,
      oppOppWinPct: (p.w3.at(-1) ?? 0) * 100,
      team,
      hasTeam,
      teamPending,
      droppedAfter: p.d,
      matches,
    };
  });
}

/**
 * standings2 carries everything the old meta-scrape needed right in the file
 * already being fetched for standings — no second request. A round's entry
 * exists the moment it's paired (result -1 until decided), exactly like v1
 * writing a pairing with `result: null` mid-match. Confirmed against a live
 * event (most players mid-round, flagged accordingly) and a finished one
 * (zero unresolved entries anywhere).
 */
export function deriveRoundMeta(players: Player[]): { round: number; playing: number } {
  let round = 0;
  for (const p of players) {
    if (p.droppedAfter !== null) continue;
    round = Math.max(round, p.matches.length);
  }
  let playing = 0;
  for (const p of players) {
    if (p.matches.length !== round) continue;
    if (p.matches[p.matches.length - 1]?.result === null) playing += 1;
  }
  return { round, playing };
}

/**
 * standings2's best-effort total Swiss rounds, for the same slot the old
 * header line's "Round X/Y" filled. `tournament.day1`/`day2` are the two
 * Swiss phases a multi-day Championship/International runs before any cut
 * (a 2-day Regional's "day2" is the same idea, just its own second phase of
 * Swiss, not the cut itself) — confirmed against two finished events of
 * different tiers and sizes, both matching their actual observed round
 * count exactly. Not a documented field, so this is a close total rather
 * than a guaranteed one; the dots this feeds are still better fed an
 * approximation than none at all.
 */
export function swissRoundsV2(tournament: Record<string, unknown> | undefined): number | null {
  const day1 = tournament?.day1;
  if (typeof day1 !== "number") return null;
  const day2 = tournament?.day2;
  return day1 + (typeof day2 === "number" ? day2 : 0);
}

/** Species usage across the field, most-played first. */
export function usage(players: Player[]) {
  const counts = new Map<string, { id: string; name: string; count: number }>();
  for (const p of players) {
    for (const m of p.team) {
      const row = counts.get(m.name) ?? { id: m.id, name: m.name, count: 0 };
      row.count += 1;
      counts.set(m.name, row);
    }
  }
  return [...counts.values()].sort(
    (a, b) => b.count - a.count || a.name.localeCompare(b.name),
  );
}

export interface Tally {
  name: string;
  count: number;
}

export interface MonDetail {
  /** Players running this species — the denominator for every percentage. */
  users: number;
  items: Tally[];
  moves: Tally[];
  abilities: Tally[];
  /** Of those users, how many held its Mega Stone. 0 = never Mega'd here. */
  megaUsers: number;
  /**
   * The abilities of the Mega forms the field actually used — a fact of the
   * form, not of the sheet. It's a list rather than one entry because a species
   * can have two stones: Charizardite X is Tough Claws, Y is Drought.
   */
  megaAbilities: Tally[];
  natures: Tally[];
  teammates: Tally[];
}

/**
 * What lib/dex.ts makes of a slot that Mega Evolved. Null from the callback
 * means the slot didn't Mega Evolve at all.
 */
export interface MegaSlot {
  /** The form's ability. Null for a stone PokéAPI has published no form for. */
  ability: string | null;
}

/** Same tiebreak as usage(), so every list in the app orders alike. */
const byCount = (t: Map<string, number>): Tally[] =>
  [...t.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

/**
 * Everything the field runs on one species: held items, moves, abilities,
 * natures and the Pokémon it's brought alongside.
 *
 * One pass over the whole field, so it's called on expand rather than folded
 * for every species up front. Percentages are all a share of `users` — "88%"
 * means 88% of this species' users, not 88% of the tournament. The one
 * exception is `megaAbilities`, which is a share of `megaUsers`.
 *
 * `mega` is passed in rather than imported because the Mega Stone test lives in
 * lib/dex.ts, and that pulls data/pokedex.json in behind it. This module is
 * also imported by the API routes, which have no use for either.
 */
export function monDetail(
  players: Player[],
  name: string,
  mega?: (mon: Mon) => MegaSlot | null,
): MonDetail {
  const items = new Map<string, number>();
  const moves = new Map<string, number>();
  const abilities = new Map<string, number>();
  const megaAbilities = new Map<string, number>();
  const natures = new Map<string, number>();
  const teammates = new Map<string, number>();
  let users = 0;
  let megaUsers = 0;

  // An unrevealed list is not a zero, so those players sit out entirely.
  const bump = (t: Map<string, number>, key: string) => {
    const k = key?.trim();
    if (k) t.set(k, (t.get(k) ?? 0) + 1);
  };

  for (const p of players) {
    if (!p.hasTeam) continue;
    // Species clause — a team carries this name at most once.
    const mon = p.team.find((m) => m.name === name);
    if (!mon) continue;

    users += 1;
    bump(items, mon.item);
    bump(abilities, mon.ability);
    bump(natures, mon.nature);
    const megaSlot = mega?.(mon);
    if (megaSlot) {
      megaUsers += 1;
      // mon.ability is deliberately not a fallback: a sheet lists the ability
      // the Pokémon has *before* it Mega Evolves, so falling back would file
      // Blaze under Mega Abilities, which is the one thing it isn't.
      if (megaSlot.ability) bump(megaAbilities, megaSlot.ability);
    }
    for (const mv of mon.moves) bump(moves, mv);
    for (const other of p.team) {
      if (other.name !== name) bump(teammates, other.name);
    }
  }

  return {
    users,
    items: byCount(items),
    moves: byCount(moves),
    abilities: byCount(abilities),
    megaUsers,
    megaAbilities: byCount(megaAbilities),
    natures: byCount(natures),
    teammates: byCount(teammates),
  };
}

/* ------------------------------------------------------------------ *
 * The event catalogue. Only available by scraping their index page —
 * there is no JSON for it.
 * ------------------------------------------------------------------ */

export interface EventSummary {
  tid: string;
  name: string;
  dates: string;
}

/** standings2 lists each tournament as a title/dates pair plus a hidden-form
 *  id, with a TCG and a VGC entry side by side — `tournament vg` picks out
 *  only the one this app cares about. */
const EVENT_RE = /class="tournament vg"[^>]*>[\s\S]*?<div class="title">([\s\S]*?)<\/div><div class="dates">([\s\S]*?)<\/div>[\s\S]*?name="id" value="(\d+)"/g;

/**
 * What pokedata's logs see on every request this site makes. It carries a URL
 * rather than nothing, so the one person running that server can look up who
 * is polling them and get in touch before deciding to block it.
 */
export const UA = "vgcstandings/1.0 (+https://www.vgcstandings.com)";

/** Fallback so the demo still runs when the index can't be reached. */
export const FALLBACK_EVENTS: EventSummary[] = [
  { tid: "0000191", name: "2026 Pokémon VGC World Championship", dates: "August 28-30, 2026" },
  { tid: "0000190", name: "2026 North America Pokémon VGC International Championships", dates: "June 12-14, 2026" },
  { tid: "0000189", name: "2026 Turin Pokémon VGC Cup", dates: "June 6-7, 2026" },
];

// The fixtures are *not* merged here. This runs on the server, and whether
// they're wanted is a localStorage answer only the browser has — `useCircuit`
// appends them client-side instead.
//
// Sourced from standings2 alone, not merged with the old /standingsVGC index:
// standings2 is a full history back to 2018, under its own id for every
// event, including ones the old index also still lists (Louisville, e.g.) —
// merging both would show those twice. The old tree's fetch path stays alive
// in urlsFor() purely for an already-shared or indexed old-style link; the
// picker itself only ever needs to offer one id per event going forward.
export async function listEvents(): Promise<EventSummary[]> {
  try {
    const res = await fetch("https://www.pokedata.ovh/standings2/", {
      headers: { "user-agent": UA },
      next: { revalidate: 3600 }, // the catalogue changes a few times a month
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return FALLBACK_EVENTS;

    const html = await res.text();
    const clean = (s: string) => s.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
    const events = [...html.matchAll(EVENT_RE)].map(([, name, dates, tid]) => ({
      tid,
      name: clean(name),
      dates: clean(dates),
    }));
    return events.length ? events : FALLBACK_EVENTS;
  } catch {
    return FALLBACK_EVENTS;
  }
}
