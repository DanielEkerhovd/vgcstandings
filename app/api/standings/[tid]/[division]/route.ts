import { NextRequest } from "next/server";
import {
  DIVISIONS_V1,
  UA,
  deriveRoundMeta,
  isV2,
  normalize,
  normalizeV2,
  swissRoundsV2,
  urlsFor,
  type Division,
  type RawPlayer,
  type RawRosterEntryV2,
  type RawStandingsFileV2,
} from "@/lib/pokedata";
import { fetchOptionalFile, fetchStandingsFile } from "@/lib/upstream";
import { fixtureFor } from "@/lib/fixtures";
import sample from "@/data/worlds-2026-masters-sample.json";

/**
 * Test tournaments, loaded only if one is actually asked for.
 *
 * Dynamic rather than top-level imports: together the rows are half a
 * megabyte, and a production build with fixtures off should not be carrying
 * them around in the route bundle at all.
 */
const FIXTURE_ROWS: Record<string, () => Promise<{ default: unknown }>> = {
  "9000001": () => import("@/data/fixtures/9000001.json"),
  "9000002": () => import("@/data/fixtures/9000002.json"),
  "9000003": () => import("@/data/fixtures/9000003.json"),
};

/**
 * The JSON has no tournament-level context — no round number, no player count.
 * That lives as a line of text on the standings page:
 *
 *   "395 players - Round 8/11 - Tables Still Playing : 0 - Tie Rate : 0.00"
 *
 * One extra cached request per 30s buys the whole header. Failures are silent:
 * the header just shows less.
 */
async function fetchMeta(
  tree: string,
  tid: string,
  division: string,
): Promise<Record<string, string>> {
  try {
    const res = await fetch(
      `https://www.pokedata.ovh/${tree}/${tid}/${division}/`,
      { headers: { "user-agent": UA }, next: { revalidate: 30 } },
    );
    if (!res.ok) return {};
    const text = (await res.text()).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

    const m = text.match(
      /(\d+)\s*players\s*-\s*Round\s*(\d+)\s*\/\s*(\d+)\s*-\s*Tables Still Playing\s*:\s*(\d+)\s*-\s*Tie Rate\s*:\s*([\d.]+)/i,
    );
    if (!m) return {};

    return {
      "x-players": m[1],
      "x-round": m[2],
      "x-rounds": m[3],
      "x-playing": m[4],
      "x-tierate": m[5],
    };
  } catch {
    return {};
  }
}

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ tid: string; division: string }> },
) {
  const { tid, division } = await params;

  if (!/^\d{1,9}$/.test(tid) || !(division in DIVISIONS_V1)) {
    return Response.json({ error: "bad tid or division" }, { status: 400 });
  }

  // A fixture never touches the network. One set of rows serves all three
  // divisions — the generator builds a Masters-sized field and the division
  // toggle isn't what these are testing.
  //
  // The switch itself is localStorage, which only the browser can read, so the
  // caller says whether the tools are on and this trusts it. Nothing is
  // exposed by trusting it: a fixture is only reachable by naming one of three
  // reserved tids, and the page says on its face that it's invented.
  const fixture = fixtureFor(tid, req.nextUrl.searchParams.get("tools") === "1");
  if (fixture) {
    const rows = (await FIXTURE_ROWS[tid]()).default;
    return Response.json(rows, {
      headers: {
        // No caching: a fixture is for staring at while you edit the code
        // that renders it, and a stale one would waste an afternoon.
        "cache-control": "no-store",
        "x-source": "fixture",
        // The header line the scraper would have read off the standings page.
        "x-players": String(fixture.players),
        "x-round": String(fixture.round),
        "x-rounds": String(fixture.rounds),
        "x-playing": String(fixture.playing),
        "x-tierate": fixture.tieRate,
        // Written now, so the 24-hour idle backstop never reads a fixture as
        // an event that finished and went quiet.
        "x-upstream-modified": new Date().toUTCString(),
      },
    });
  }

  const div = division as Division;

  try {
    if (isV2(tid)) {
      const urls = urlsFor(tid, div);

      // Same 30s-per-URL collapsing cache as the standings file. The roster
      // genuinely doesn't exist yet for a live event — that's a normal 404,
      // not upstream flakiness, which is exactly what fetchOptionalFile is for.
      const [standingsFile, rosterFile] = await Promise.all([
        fetchStandingsFile(urls.standingsUrl),
        fetchOptionalFile(urls.rosterUrl!), // always set for a v2 tid
      ]);

      const parsed = JSON.parse(standingsFile.text) as RawStandingsFileV2;
      const roster = rosterFile ? (JSON.parse(rosterFile.text) as RawRosterEntryV2[]) : null;
      const rows = normalizeV2(parsed, roster, div);
      // Nothing to scrape for this backend — round/playing come straight out
      // of the same file already fetched for standings.
      const { round, playing } = deriveRoundMeta(rows);
      const rounds = swissRoundsV2(parsed.tournament);

      return Response.json(rows, {
        headers: {
          "cache-control": "public, s-maxage=30, stale-while-revalidate=120",
          "x-source": "live",
          "x-upstream-modified": standingsFile.lastModified,
          "x-round": String(round),
          "x-playing": String(playing),
          ...(rounds !== null ? { "x-rounds": String(rounds) } : {}),
        },
      });
    }

    const tree =
      req.nextUrl.searchParams.get("game") === "tcg" ? "standings" : "standingsVGC";
    const { standingsUrl } = urlsFor(tid, div, tree);

    // One upstream request per 30s no matter how many browsers are open.
    // Their file only changes about once a minute; polling faster is waste.
    // Not `next: { revalidate }` — lib/upstream.ts says why.
    const upstream = await fetchStandingsFile(standingsUrl);

    const meta = await fetchMeta(tree, tid, division);

    return new Response(upstream.text, {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "public, s-maxage=30, stale-while-revalidate=120",
        "x-source": "live",
        // Their file mtime IS the "last updated" the site shows.
        "x-upstream-modified": upstream.lastModified,
        ...meta,
      },
    });
  } catch {
    // Offline, blocked, or the event doesn't exist: fall back to the bundled
    // snapshot so the demo always renders something real. A v2 tid still has
    // to get back the Player[] shape its client branch expects.
    const rows = isV2(tid)
      ? normalize(sample as unknown as RawPlayer[])
      : (sample as unknown as RawPlayer[]);
    return Response.json(rows, {
      headers: {
        "cache-control": "no-store",
        "x-source": "sample",
        "x-upstream-modified": "",
      },
    });
  }
}
