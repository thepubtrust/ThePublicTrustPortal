#!/usr/bin/env node
/**
 * Automated article discovery for The Public Trust.
 *
 * 1. Discover: Claude searches the web for recent articles that fit the
 *    mission, reading each one to confirm its details and stance.
 * 2. Vet:      a second, independent Claude pass applies the editorial policy
 *              (no anti-hunting content) and returns structured decisions.
 * 3. Gate:     code-level checks — blocked domains, red-flag headline terms,
 *              duplicates, date window, link must resolve.
 * 4. Publish:  accepted articles are inserted into index.html in the matching
 *              column, and a report is written for the pull request.
 *
 * Usage:
 *   node .github/scripts/discover-articles.mjs            # full run, edits index.html
 *   node .github/scripts/discover-articles.mjs --dry-run  # full run, no file changes
 *   node .github/scripts/discover-articles.mjs --from-json decisions.json
 *        # skip Claude; apply gates + publishing to saved vetting decisions (testing)
 *
 * Env: ANTHROPIC_API_KEY (or an `ant auth login` profile locally),
 *      MAX_ARTICLES, LOOKBACK_DAYS (override sources.json), REPORT_PATH.
 */
import fs from "node:fs";
import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";

const ROOT = process.cwd();
const INDEX = path.join(ROOT, "index.html");
const POLICY = fs.readFileSync(path.join(ROOT, ".github/discovery/editorial-policy.md"), "utf8");
const SOURCES = JSON.parse(fs.readFileSync(path.join(ROOT, ".github/discovery/sources.json"), "utf8"));

const args = process.argv.slice(2);
const DRY_RUN = args.includes("--dry-run");
const FROM_JSON = args.includes("--from-json") ? args[args.indexOf("--from-json") + 1] : null;
const MAX_ARTICLES = Number(process.env.MAX_ARTICLES || SOURCES.max_articles_per_run || 8);
const LOOKBACK_DAYS = Number(process.env.LOOKBACK_DAYS || SOURCES.lookback_days || 10);
const REPORT_PATH = process.env.REPORT_PATH || path.join(ROOT, "discovery-report.md");
const MODEL = "claude-opus-5-5";

const COLUMNS = {
  "National Issues": "Federal policy, Congress, federal agencies (BLM, USFS, NPS, USFWS, Interior, USDA), national litigation and appointments.",
  "State Issues": "State legislatures, state wildlife agencies and commissions, state lands, state-level access fights. Always set the state.",
  "Conservation News & Field Reports": "Habitat, wildlife science and disease, access wins, on-the-ground reporting, conservation group field work.",
  "Featured Outdoor Writing": "Essays, opinion, long-form analysis and podcasts from outdoor writers and journals.",
};
const TAG_CLASSES = [
  "tag-major-policy",
  "tag-regulatory",
  "tag-proposed-legislation",
  "tag-public-lands",
  "tag-conservation",
  "tag-policy-analysis",
  "tag-podcast",
];

// ---------- helpers ----------

const today = new Date();
const todayISO = today.toISOString().slice(0, 10);
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function normalizeUrl(u) {
  try {
    const url = new URL(u.trim());
    url.hash = "";
    for (const k of [...url.searchParams.keys()]) {
      if (/^(utm_|fbclid|gclid|mc_|ref$)/i.test(k)) url.searchParams.delete(k);
    }
    const host = url.hostname.replace(/^www\./, "").toLowerCase();
    return `${host}${url.pathname.replace(/\/+$/, "")}${url.search}`.toLowerCase();
  } catch {
    return u.trim().toLowerCase();
  }
}
const normHeadline = (h) => h.toLowerCase().replace(/&amp;/g, "&").replace(/[^a-z0-9]+/g, " ").trim();
const hostOf = (u) => {
  try { return new URL(u).hostname.replace(/^www\./, "").toLowerCase(); } catch { return ""; }
};
const isBlockedHost = (host) =>
  SOURCES.blocked_domains.some((d) => host === d || host.endsWith(`.${d}`));
const esc = (s) =>
  String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const decodeEntities = (s) =>
  s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");

function displayDate(iso) {
  const [y, m, d] = iso.split("-").map(Number);
  return `${MONTHS[m - 1]} ${d}`;
}

function existingArticles(html) {
  const out = [];
  const re = /<article class="news-item"[^>]*>[\s\S]*?<a href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
  let m;
  while ((m = re.exec(html))) out.push({ url: decodeEntities(m[1]), headline: decodeEntities(m[2].trim()) });
  // Featured headline and comment opportunities use other markup; catch any remaining links too.
  const linkRe = /href="(https?:\/\/[^"]+)"/g;
  while ((m = linkRe.exec(html))) out.push({ url: decodeEntities(m[1]), headline: "" });
  return out;
}

async function linkResolves(url) {
  const opts = {
    redirect: "follow",
    signal: AbortSignal.timeout(15000),
    headers: { "user-agent": "Mozilla/5.0 (compatible; ThePublicTrustBot/1.0)" },
  };
  try {
    let res = await fetch(url, { ...opts, method: "HEAD" });
    if (res.status === 405 || res.status === 501) res = await fetch(url, { ...opts, method: "GET" });
    // 401/403/429 usually mean bot protection on a page that exists; let a human reviewer check it.
    if (res.ok || [401, 403, 429].includes(res.status)) return { ok: true, status: res.status };
    return { ok: false, status: res.status };
  } catch (e) {
    return { ok: false, status: e.name === "TimeoutError" ? "timeout" : "network error" };
  }
}

// ---------- step 1: discover ----------

async function discover(client, existing) {
  const recentList = existing
    .filter((a) => a.headline)
    .map((a) => `- ${a.headline} — ${a.url}`)
    .join("\n");
  const columnGuide = Object.entries(COLUMNS).map(([k, v]) => `- ${k}: ${v}`).join("\n");

  const system = `You are the research editor for The Public Trust, a news front page about public lands, waters, and wildlife. You find recent articles worth featuring. Follow this editorial policy exactly:\n\n${POLICY}`;

  const user = `Today is ${todayISO}. Find up to ${MAX_ARTICLES * 2} candidate articles published on or after ${new Date(today - LOOKBACK_DAYS * 864e5).toISOString().slice(0, 10)} that fit the editorial policy.

Spread candidates across these site columns:
${columnGuide}

Good places to start (not required): ${SOURCES.preferred_sources.join(", ")}. Also look at state wildlife agencies, state outlets, and outdoor journals in different regions so coverage is not only the Mountain West.

For each promising result, open the article with web fetch and confirm: the exact headline, outlet, author, publication date, and how it treats hunting, fishing, and public lands. Drop anything that fails the policy, is older than the window, is paywalled with no readable summary, or covers the same story as an article already on the site.

Already on the site (do not suggest these or the same stories):
${recentList}

When finished, write a report listing every candidate you checked — kept or dropped — one block each:

URL: <canonical article URL>
Headline: <exact headline>
Outlet: <publication name>
Author: <name or "none">
Published: <YYYY-MM-DD>
State: <two-letter code if the story is about one state, else "none">
Suggested column: <one of the four columns>
Summary: <two sentences>
Stance on hunting/fishing: <one or two sentences, quoting the article where it matters>
Verdict: <KEEP or DROP, with the reason>`;

  const tools = [
    {
      type: "web_search_20260318",
      name: "web_search",
      max_uses: 25,
      blocked_domains: SOURCES.blocked_domains.slice(0, 64),
    },
    {
      type: "web_fetch_20260318",
      name: "web_fetch",
      max_uses: 40,
      blocked_domains: SOURCES.blocked_domains.slice(0, 64),
      max_content_tokens: 20000,
    },
  ];

  const messages = [{ role: "user", content: user }];
  let container;
  const texts = [];
  for (let round = 0; round < 6; round++) {
    const stream = client.beta.messages.stream({
      model: MODEL,
      max_tokens: 64000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: "high" },
      system,
      tools,
      messages,
      ...(container ? { container } : {}),
    });
    const res = await stream.finalMessage();
    if (res.container?.id) container = res.container.id;
    for (const b of res.content) if (b.type === "text") texts.push(b.text);
    if (res.stop_reason === "refusal") throw new Error(`Discovery refused: ${JSON.stringify(res.stop_details)}`);
    if (res.stop_reason !== "pause_turn") break;
    messages.push({ role: "assistant", content: res.content });
    if (round === 5) throw new Error("Discovery still paused after 5 resumes");
  }
  const report = texts.join("\n").trim();
  if (!report) throw new Error("Discovery returned no report");
  return report;
}

// ---------- step 2: vet ----------

const Decision = z.object({
  url: z.string(),
  headline: z.string(),
  outlet: z.string(),
  author: z.string().nullable(),
  published_date: z.string().describe("YYYY-MM-DD"),
  state: z.string().nullable().describe("Two-letter US state code, or null"),
  column: z.enum(Object.keys(COLUMNS)),
  label: z.string().describe("Short topic label like 'BLM / Public Lands' or, for Featured Outdoor Writing, 'Essay' / 'Policy Analysis' / 'Podcast'"),
  tag_class: z.enum(TAG_CLASSES),
  anti_hunting: z.boolean().describe("True if the piece fails the no-anti-hunting rule in any way"),
  accept: z.boolean(),
  reason: z.string().describe("One sentence explaining the decision"),
});
const Decisions = z.object({ decisions: z.array(Decision) });

async function vet(client, report) {
  const res = await client.messages.parse({
    model: MODEL,
    max_tokens: 16000,
    output_config: { effort: "high", format: zodOutputFormat(Decisions) },
    system: `You are the standards editor for The Public Trust. You did not find these articles; your job is to check them independently against the editorial policy below and reject anything that does not clearly pass. The no-anti-hunting rule is absolute: if a piece is ambiguous on it, set anti_hunting to true and reject it.\n\n${POLICY}`,
    messages: [
      {
        role: "user",
        content: `Today is ${todayISO}. Review every candidate in this research report, including ones the researcher dropped, and return one decision per candidate.

Tag classes: tag-major-policy (major federal/state policy change), tag-regulatory (rules, agency actions, budgets), tag-proposed-legislation (bills), tag-public-lands (general public-lands news), tag-conservation (habitat, wildlife, access, field reports), tag-policy-analysis (essays and analysis in Featured Outdoor Writing), tag-podcast (podcast episodes).

<research_report>
${report}
</research_report>`,
      },
    ],
  });
  if (res.stop_reason === "refusal") throw new Error("Vetting refused");
  if (!res.parsed_output) throw new Error(`Vetting returned no parseable output (stop_reason: ${res.stop_reason})`);
  return res.parsed_output.decisions;
}

// ---------- step 3: gates ----------

async function gate(decisions, existing) {
  const seenUrls = new Set(existing.map((a) => normalizeUrl(a.url)));
  const seenHeads = new Set(existing.filter((a) => a.headline).map((a) => normHeadline(a.headline)));
  const oldest = new Date(today - LOOKBACK_DAYS * 864e5).toISOString().slice(0, 10);
  const accepted = [];
  const rejected = [];

  for (const d of decisions) {
    const reject = (why) => rejected.push({ ...d, reason: why });
    const host = hostOf(d.url);
    const head = d.headline.toLowerCase();
    const flag = SOURCES.red_flag_terms.find((t) => head.includes(t.toLowerCase()));

    if (!d.accept) { reject(`Vetting: ${d.reason}`); continue; }
    if (d.anti_hunting) { reject(`Anti-hunting: ${d.reason}`); continue; }
    if (!/^https?:\/\//.test(d.url) || !host) { reject("Invalid URL"); continue; }
    if (isBlockedHost(host)) { reject(`Blocked source (${host})`); continue; }
    if (flag) { reject(`Headline contains red-flag term "${flag}"`); continue; }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d.published_date)) { reject("Missing or malformed publication date"); continue; }
    if (d.published_date < oldest || d.published_date > todayISO) { reject(`Outside date window (${d.published_date})`); continue; }
    if (seenUrls.has(normalizeUrl(d.url))) { reject("Already on the site"); continue; }
    if (seenHeads.has(normHeadline(d.headline))) { reject("Same headline already on the site"); continue; }
    if (d.state && !/^[A-Z]{2}$/.test(d.state)) d.state = null;
    if (accepted.length >= MAX_ARTICLES) { reject(`Over the per-run limit of ${MAX_ARTICLES}`); continue; }

    const link = await linkResolves(d.url);
    if (!link.ok) { reject(`Link did not resolve (${link.status})`); continue; }

    seenUrls.add(normalizeUrl(d.url));
    seenHeads.add(normHeadline(d.headline));
    accepted.push({ ...d, linkStatus: link.status });
  }
  return { accepted, rejected };
}

// ---------- step 4: publish ----------

function renderArticle(a) {
  const author = a.author && a.author.toLowerCase() !== "none" ? a.author : null;
  const meta = [`<span class="date">${displayDate(a.published_date)}</span>`];
  if (a.column === "Featured Outdoor Writing") {
    meta.push(`<span class="publication">${esc(a.outlet)}</span>`);
    if (author) meta.push(`<span class="author">${esc(author)}</span>`);
    if (a.state) meta.push(`<span class="tag-state">${esc(a.state)}</span>`);
    meta.push(`<span class="${a.tag_class}">${esc(a.label)}</span>`);
  } else {
    meta.push(`<span class="${a.tag_class}">${esc(a.label)}</span>`);
    meta.push(`<span class="source">${esc(a.outlet)}</span>`);
    if (author) meta.push(`<span class="author">${esc(author)}</span>`);
    if (a.state) meta.push(`<span class="tag-state">${esc(a.state)}</span>`);
  }
  return `
<article class="news-item" data-published="${a.published_date}">
                            <h4><a href="${esc(a.url)}" target="_blank" rel="noopener">${esc(a.headline)}</a></h4>
                            <div class="item-meta">
                                ${meta.join("\n                                ")}
                            </div>
                        </article>
`;
}

function insertArticles(html, accepted) {
  for (const a of accepted) {
    const title = a.column.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`(<h3 class="column-title">${title}</h3>\\s*<div class="news-items">\\n?)`);
    if (!re.test(html)) throw new Error(`Column not found in index.html: ${a.column}`);
    html = html.replace(re, (m) => m + renderArticle(a));
  }
  const stamp = `${MONTHS[today.getUTCMonth()]} ${today.getUTCDate()}, ${today.getUTCFullYear()}`;
  return html.replace(/(<p class="last-updated">Last Updated: )[^<]*(<\/p>)/, `$1${stamp}$2`);
}

function writeReport(accepted, rejected) {
  const row = (a) => `| [${a.headline.replace(/\|/g, "\\|")}](${a.url}) | ${a.outlet} | ${a.column} | ${a.published_date} |`;
  const lines = [
    `## Automated article discovery — ${todayISO}`,
    "",
    `**${accepted.length} article(s) added**, ${rejected.length} rejected. Every item was checked against \`.github/discovery/editorial-policy.md\` (including the no-anti-hunting rule) by two separate Claude passes, then by code checks for blocked sources, red-flag terms, duplicates, dates and dead links.`,
    "",
  ];
  if (accepted.length) {
    lines.push("### Added", "", "| Article | Outlet | Column | Published |", "|---|---|---|---|", ...accepted.map(row), "");
    lines.push("<details><summary>Why each was accepted</summary>", "", ...accepted.map((a) => `- **${a.headline}**: ${a.reason}`), "", "</details>", "");
  }
  if (rejected.length) {
    lines.push("<details><summary>Rejected candidates</summary>", "", ...rejected.map((r) => `- [${r.headline}](${r.url}) (${r.outlet}): ${r.reason}`), "", "</details>", "");
  }
  lines.push("Review each link before merging. To change what gets picked, edit `.github/discovery/editorial-policy.md` or `.github/discovery/sources.json`.");
  fs.writeFileSync(REPORT_PATH, lines.join("\n"));
}

function setOutput(name, value) {
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

// ---------- main ----------

async function main() {
  const html = fs.readFileSync(INDEX, "utf8");
  const existing = existingArticles(html);

  let decisions;
  if (FROM_JSON) {
    decisions = JSON.parse(fs.readFileSync(FROM_JSON, "utf8")).decisions;
  } else {
    const client = new Anthropic();
    console.log(`Discovering articles (window ${LOOKBACK_DAYS} days, up to ${MAX_ARTICLES})...`);
    const report = await discover(client, existing);
    console.log("Vetting candidates...");
    decisions = await vet(client, report);
  }
  console.log(`${decisions.length} candidate(s) returned; applying checks...`);

  const { accepted, rejected } = await gate(decisions, existing);
  for (const a of accepted) console.log(`  + [${a.column}] ${a.headline} (${a.outlet})`);
  for (const r of rejected) console.log(`  - ${r.headline}: ${r.reason}`);

  writeReport(accepted, rejected);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, fs.readFileSync(REPORT_PATH, "utf8"));
  setOutput("added", String(accepted.length));

  if (!accepted.length) return console.log("Nothing new to publish.");
  if (DRY_RUN) return console.log(`Dry run: index.html not changed. Report: ${REPORT_PATH}`);
  fs.writeFileSync(INDEX, insertArticles(html, accepted));
  console.log(`index.html updated with ${accepted.length} article(s). Report: ${REPORT_PATH}`);
}

main().catch((err) => {
  if (err instanceof Anthropic.AuthenticationError) console.error("Claude API key missing or invalid (set ANTHROPIC_API_KEY).");
  else if (err instanceof Anthropic.RateLimitError) console.error("Claude API rate limit hit; try again later.");
  else if (err instanceof Anthropic.APIError) console.error(`Claude API error ${err.status}: ${err.message}`);
  else console.error(err);
  process.exit(1);
});
