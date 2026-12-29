// Twice-daily proof that everything is working (.github/workflows/health.yml).
// Checks the data, the villa's prices and the live website, saves the result,
// and exits with an error if anything is wrong so GitHub raises the alarm.
// Collection that is merely late or incomplete is re-run quietly first; the
// alarm is raised only if it is still not in at the next check.
//
//   npm run health
//
// Writes health-report.md (for the alert) and, when collection is stale,
// health-heal.txt naming the job to re-run.

import "dotenv/config";
import { appendFileSync, writeFileSync } from "node:fs";
import { db } from "../lib/db.js";
import { collectionStale, runHealth, verdict, type Check } from "../lib/health.js";

const q = (text: string, params?: unknown[]) => db.query(text, params);
const SITE = process.env.SITE_URL ?? "https://lombok-rate-engine.vercel.app";

const health = await runHealth(q);

// The website: up, password gate on, and able to read the database itself.
async function site(): Promise<Check[]> {
  const out: Check[] = [];
  try {
    const home = await fetch(SITE, { redirect: "manual" });
    out.push({
      name: "Website password gate",
      ok: home.status === 401,
      detail: home.status === 401 ? "site up and asking for the password" : `expected 401, got ${home.status}`,
    });
    const api = await fetch(`${SITE}/api/health`);
    const body = api.status === 200 || api.status === 503 ? ((await api.json()) as { ok: boolean; checks: Check[] }) : null;
    out.push({
      name: "Website reads live data",
      ok: !!body,
      detail: body ? `website sees ${body.checks.filter((c) => c.ok).length}/${body.checks.length} checks passing` : `health page returned ${api.status}`,
    });
  } catch (e) {
    out.push({ name: "Website", ok: false, detail: `unreachable: ${(e as Error).message}` });
  }
  return out;
}
health.checks.push(...(await site()));
health.ok = health.checks.every((c) => c.ok);

const stale = health.checks.some(collectionStale);
const { rows: earlier } = await q("select ok, healed, checked_at from health_checks order by checked_at desc limit 1");
const state = verdict(health.checks, earlier[0]);
if (stale) writeFileSync("health-heal.txt", "nightly");

const line = (c: Check) => `| ${c.ok ? (c.warn ? "⚠️" : "✅") : "❌"} | ${c.name} | ${c.detail} |`;
const report = [
  { healthy: "**All checks passed.**", waiting: "**Waiting for today's collection.**", alert: "**Something needs attention.**" }[state],
  "",
  `Checked ${health.checkedAt.slice(0, 16).replace("T", " ")} UTC (Lombok date ${health.today}).`,
  "",
  "| | Check | Result |",
  "|---|---|---|",
  ...health.checks.map(line),
  stale ? "\nCollection looked late or incomplete, so it is being re-run automatically (unless a run is already going)." : "",
  state === "waiting" ? "\nNo alert sent: one goes out only if it is still not in at the next check." : "",
].join("\n");
writeFileSync("health-report.md", report);
console.log(report);

await q("insert into health_checks (ok, checks, healed) values ($1, $2, $3)", [
  health.ok,
  JSON.stringify(health.checks),
  stale ? "nightly" : null,
]);
await db.end();
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `state=${state}\n`);
process.exitCode = state === "alert" ? 1 : 0;
