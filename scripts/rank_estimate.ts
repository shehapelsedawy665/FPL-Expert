/**
 * What overall rank does a points total correspond to right now?
 *
 * The overall league (id 314) is ordered by rank, so its standings pages give
 * (rank, points) pairs. Walk to the page where a total sits and read the rank
 * off it. This is an estimate, not a fact: the standings move as gameweeks are
 * played, the page boundary is 50 managers wide, and the league keeps growing.
 *
 * Run: npx tsx scripts/rank_estimate.ts 486 644
 */

const STANDINGS_URL =
  "https://fantasy.premierleague.com/api/leagues-classic/314/standings/?page_standings={page}";

interface PageRow {
  rank: number;
  points: number;
}

async function fetchPage(page: number): Promise<{ rows: PageRow[]; hasNext: boolean; entries: number | null }> {
  const response = await fetch(STANDINGS_URL.replace("{page}", String(page)), {
    headers: { Accept: "application/json", "User-Agent": "FPL-Expert/1.0" },
  });
  if (!response.ok) throw new Error(`page ${page} returned HTTP ${response.status}`);
  const payload = await response.json();
  const rows = (payload.standings?.results || []).map((row: any) => ({
    rank: Number(row.rank),
    points: Number(row.total),
  }));
  return {
    rows,
    hasNext: Boolean(payload.standings?.has_next),
    entries: Number(payload.league?.entries) || null,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  const targets = process.argv.slice(2).map(Number).filter((value) => Number.isFinite(value) && value > 0);
  if (targets.length === 0) targets.push(486, 644);

  const first = await fetchPage(1);
  const totalEntries = first.entries;
  const totalPages = totalEntries ? Math.ceil(totalEntries / 50) : 200000;
  const results: Array<Record<string, any>> = [];

  for (const target of targets) {
    let low = 1;
    let high = totalPages;
    let found: { page: number; rows: PageRow[] } | null = null;
    // The standings are sorted by rank, so points fall as the page number rises.
    // Binary search for the first page whose last entry has fewer points than the
    // target, then read the rank from that page.
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const page = await fetchPage(mid);
      await sleep(1100);
      const last = page.rows[page.rows.length - 1];
      const firstRow = page.rows[0];
      if (!last || !firstRow) break;
      if (firstRow.points < target) {
        high = mid - 1;
        continue;
      }
      if (last.points > target) {
        low = mid + 1;
        continue;
      }
      found = { page: mid, rows: page.rows };
      break;
    }
    if (!found) {
      results.push({ target, rank: null, note: "no page bracketed the total" });
      continue;
    }
    const match = found.rows.find((row) => row.points <= target) || found.rows[found.rows.length - 1];
    results.push({
      target,
      rank: match.rank,
      pointsOnPage: match.points,
      page: found.page,
      rankInMillions: Math.round((match.rank / 1_000_000) * 100) / 100,
    });
  }

  console.log(
    JSON.stringify(
      {
        overallLeagueEntries: totalEntries,
        sampledPages: "50 managers per page, read one page per second",
        method:
          "binary search over the overall league standings pages for the page that brackets the total, then the rank of the first manager on that page at or below it",
        results,
      },
      null,
      2
    )
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
