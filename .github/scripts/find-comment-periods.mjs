#!/usr/bin/env node
/**
 * Finds open federal comment periods for The Public Trust.
 *
 * Queries the Federal Register API (free, no key) for proposed rules and
 * notices from the land and wildlife agencies in
 * .github/discovery/comment-periods.json whose comment period is still open.
 * It filters and ranks them, skips any already on the page, and adds the top
 * ones to the Public Comment Opportunities section of index.html as draft
 * cards for the owner to review in a pull request.
 *
 * Each draft card's summary is the agency's own abstract, cut short. The
 * report asks the reviewer to rewrite it in plain language before approving.
 *
 * Usage:
 *   node .github/scripts/find-comment-periods.mjs            # edits index.html
 *   node .github/scripts/find-comment-periods.mjs --dry-run  # report only
 * Env: REPORT_PATH (default ./comment-periods-report.md), GITHUB_OUTPUT.
 */
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const INDEX = path.join(ROOT, "index.html");
const CONFIG = JSON.parse(fs.readFileSync(path.join(ROOT, ".github/discovery/comment-periods.json"), "utf8"));
const DRY_RUN = process.argv.includes("--dry-run");
const REPORT_PATH = process.env.REPORT_PATH || path.join(ROOT, "comment-periods-report.md");
const API = "https://www.federalregister.gov/api/v1/documents.json";
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const STATES = {
  Alabama: "AL", Alaska: "AK", Arizona: "AZ", Arkansas: "AR", California: "CA", Colorado: "CO",
  Connecticut: "CT", Delaware: "DE", Florida: "FL", Georgia: "GA", Hawaii: "HI", Idaho: "ID",
  Illinois: "IL", Indiana: "IN", Iowa: "IA", Kansas: "KS", Kentucky: "KY", Louisiana: "LA",
  Maine: "ME", Maryland: "MD", Massachusetts: "MA", Michigan: "MI", Minnesota: "MN",
  Mississippi: "MS", Missouri: "MO", Montana: "MT", Nebraska: "NE", Nevada: "NV",
  "New Hampshire": "NH", "New Jersey": "NJ", "New Mexico": "NM", "New York": "NY",
  "North Carolina": "NC", "North Dakota": "ND", Ohio: "OH", Oklahoma: "OK", Oregon: "OR",
  Pennsylvania: "PA", "Rhode Island": "RI", "South Carolina": "SC", "South Dakota": "SD",
  Tennessee: "TN", Texas: "TX", Utah: "UT", Vermont: "VT", Virginia: "VA", Washington: "WA",
  "West Virginia": "WV", Wisconsin: "WI", Wyoming: "WY",
};

// Today in US Mountain time, matching scripts/prune-expired.js.
const todayISO = new Date(Date.now() - 7 * 3600e3).toISOString().slice(0, 10);

const esc = (s) => String(s ?? "")
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const lc = (s) => String(s || "").toLowerCase();
const hasAny = (text, terms) => terms.some((t) => lc(text).includes(lc(t)));
const httpsUrl = (u) => (u ? u.replace(/^http:\/\//, "https://") : "");
const fmtDate = (iso) => {
  const [y, m, d] = iso.split("-").map(Number);
  return `${MONTHS[m - 1]} ${d}, ${y}`;
};

async function fetchOpenDocuments() {
  const fields = ["title", "type", "abstract", "document_number", "html_url", "comment_url",
    "comments_close_on", "agency_names", "regulations_dot_gov_info", "publication_date"];
  const results = [];
  for (let page = 1; page <= 10; page++) {
    const params = new URLSearchParams({ per_page: "100", page: String(page), order: "newest" });
    params.append("conditions[comment_date][gte]", todayISO);
    for (const a of CONFIG.agencies) params.append("conditions[agencies][]", a);
    for (const t of ["PRORULE", "NOTICE"]) params.append("conditions[type][]", t);
    for (const f of fields) params.append("fields[]", f);
    const res = await fetch(`${API}?${params}`, { headers: { "User-Agent": "the-public-trust-comment-finder" } });
    if (!res.ok) throw new Error(`Federal Register API ${res.status}: ${await res.text()}`);
    const data = await res.json();
    results.push(...(data.results || []));
    if (!data.next_page_url) break;
  }
  return results;
}

function score(doc) {
  const text = `${doc.title} ${doc.abstract || ""}`;
  let s = 0;
  for (const [term, weight] of Object.entries(CONFIG.priority_terms)) {
    if (lc(text).includes(lc(term))) s += weight;
  }
  if (doc.type === "Proposed Rule") s += 2;
  return s;
}

function stateOf(doc) {
  const text = `${doc.title} ${doc.abstract || ""}`;
  for (const [name, abbr] of Object.entries(STATES)) {
    if (new RegExp(`\\b${name}\\b`).test(text)) {
      // "Washington, DC" is not the state.
      if (name === "Washington" && /Washington,? D\.?C\.?/.test(text)) continue;
      return abbr;
    }
  }
  return null;
}

function tagFor(doc) {
  const t = lc(`${doc.title} ${doc.abstract || ""}`);
  if (/sale of public land|competitive sale|direct sale|land exchange|conveyance/.test(t)) return ["tag-major-policy", "Land Sales / Disposal"];
  if (/hunting|fishing/.test(t)) return ["tag-regulatory", "Hunting & Fishing Access"];
  if (/land management plan|resource management plan|forest plan|plan revision|plan amendment/.test(t)) return ["tag-public-lands", "Land Management Plan"];
  if (/travel management|closure/.test(t)) return ["tag-regulatory", "Access / Closures"];
  if (/withdrawal/.test(t)) return ["tag-public-lands", "Mineral Withdrawal"];
  if (/endangered|threatened|critical habitat/.test(t)) return ["tag-conservation", "Endangered Species"];
  if (/environmental impact statement|environmental assessment/.test(t)) return ["tag-public-lands", "Environmental Review"];
  if (/grazing/.test(t)) return ["tag-regulatory", "Grazing"];
  return ["tag-regulatory", doc.type === "Proposed Rule" ? "Proposed Rule" : "Federal Notice"];
}

function shortAgency(doc) {
  const names = (doc.agency_names || []).filter((n) => !/^(Interior|Agriculture|Defense) Department$/.test(n));
  const map = {
    "Land Management Bureau": "Bureau of Land Management",
    "Forest Service": "U.S. Forest Service",
    "Fish and Wildlife Service": "U.S. Fish and Wildlife Service",
    "National Park Service": "National Park Service",
    "Reclamation Bureau": "Bureau of Reclamation",
    "Engineers Corps": "U.S. Army Corps of Engineers",
  };
  return map[names[0]] || names[0] || (doc.agency_names || [])[0] || "Federal agency";
}

function summaryOf(doc) {
  const abs = (doc.abstract || "").replace(/\s+/g, " ").trim();
  if (!abs) return "";
  const sentences = abs.match(/[^.!?]+[.!?]+/g) || [abs];
  let out = "";
  for (const s of sentences) {
    if ((out + s).length > 300) break;
    out += s;
  }
  out = (out || abs.slice(0, 297) + "...").trim();
  return out;
}

// Generic Federal Register dockets (e.g. FS_FRDOC_0001) aren't real project dockets.
const realDocket = (info) => (info.docket_id && !/FRDOC/i.test(info.docket_id) ? info.docket_id : "");

function cardHtml(doc) {
  const info = doc.regulations_dot_gov_info || {};
  const docket = realDocket(info);
  const commentUrl = httpsUrl(doc.comment_url);
  const readUrl = doc.html_url;
  const [tagClass, tagLabel] = tagFor(doc);
  const state = stateOf(doc);
  const title = doc.title.length > 140 ? doc.title.slice(0, 137).trim() + "..." : doc.title;
  const id = `pco-fr-${doc.document_number}`;
  const i = "                    ";
  const lines = [
    `${i}<article class="comment-opportunity" id="${id}" data-expires="${doc.comments_close_on}" data-source="federal-register" data-fr-doc="${esc(doc.document_number)}">`,
    `${i}    <h3 class="opportunity-title">`,
    `${i}        <a href="${esc(readUrl)}" target="_blank" rel="noopener">${esc(title)}</a>`,
    `${i}    </h3>`,
    `${i}    <div class="opportunity-meta">`,
    ...(state ? [`${i}        <span class="tag-state">${state}</span>`] : []),
    `${i}        <span class="${tagClass}">${esc(tagLabel)}</span>`,
    `${i}        <span class="source">${esc(shortAgency(doc))}</span>`,
    `${i}        <span class="deadline">Comment By: ${fmtDate(doc.comments_close_on)}</span>`,
    `${i}    </div>`,
    `${i}    <p class="opportunity-summary">${esc(summaryOf(doc))}</p>`,
    `${i}    <div class="opportunity-actions">`,
    commentUrl
      ? `${i}        <a class="btn-comment" href="${esc(commentUrl)}" target="_blank" rel="noopener">Comment now</a>`
      : `${i}        <a class="btn-comment" href="${esc(readUrl)}" target="_blank" rel="noopener">How to comment</a>`,
    ...(commentUrl ? [`${i}        <a class="btn-read" href="${esc(readUrl)}" target="_blank" rel="noopener">Read the proposal</a>`] : []),
    ...(docket ? [`${i}        <span class="docket">Docket ${esc(docket)}</span>`] : []),
    `${i}    </div>`,
    `${i}</article>`,
  ];
  return lines.join("\n");
}

function alreadyOnPage(html, doc) {
  const info = doc.regulations_dot_gov_info || {};
  const keys = [doc.document_number, realDocket(info), info.document_id, doc.html_url]
    .filter(Boolean)
    .map((k) => k.replace(/^https?:\/\/(www\.)?/, ""));
  return keys.some((k) => html.includes(k));
}

function writeOutput(name, value) {
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

async function main() {
  let html = fs.readFileSync(INDEX, "utf8");
  const docs = await fetchOpenDocuments();

  const candidates = [];
  const skipped = { excluded: 0, notice: 0, onPage: 0, closed: 0 };
  const seen = new Set();
  for (const doc of docs) {
    if (seen.has(doc.document_number)) continue;
    seen.add(doc.document_number);
    if (!doc.comments_close_on || doc.comments_close_on < todayISO) { skipped.closed++; continue; }
    if (hasAny(doc.title, CONFIG.exclude_title_terms)) { skipped.excluded++; continue; }
    if (doc.type !== "Proposed Rule" && !hasAny(doc.title, CONFIG.notice_include_terms)) { skipped.notice++; continue; }
    if (alreadyOnPage(html, doc)) { skipped.onPage++; continue; }
    candidates.push({ doc, score: score(doc) });
  }
  // Highest priority first; among equals, soonest deadline first.
  candidates.sort((a, b) => b.score - a.score || a.doc.comments_close_on.localeCompare(b.doc.comments_close_on));

  const max = Number(process.env.MAX_COMMENT_CARDS || CONFIG.max_cards_per_run || 6);
  const chosen = candidates.slice(0, max);
  const others = candidates.slice(max);

  if (chosen.length && !DRY_RUN) {
    const gridStart = html.indexOf('<div class="comment-opportunities-grid">');
    if (gridStart === -1) throw new Error("Comment opportunities grid not found in index.html");
    const sectionEnd = html.indexOf("</section>", gridStart);
    const gridEnd = html.lastIndexOf("</div>", sectionEnd);
    const lineStart = html.lastIndexOf("\n", gridEnd) + 1;
    const insert = chosen.map(({ doc }) => cardHtml(doc)).join("\n") + "\n";
    html = html.slice(0, lineStart) + insert + html.slice(lineStart);
    fs.writeFileSync(INDEX, html, "utf8");
  }

  const row = ({ doc, score: s }) => {
    const info = doc.regulations_dot_gov_info || {};
    return `- **${doc.title}** (${shortAgency(doc)}, ${doc.type}), closes **${fmtDate(doc.comments_close_on)}**, priority ${s}` +
      `${realDocket(info) ? `, docket ${realDocket(info)}` : ""}\n  ${doc.html_url}`;
  };
  const report = [
    `# Open federal comment periods: ${fmtDate(todayISO)}`,
    "",
    `Searched the Federal Register for proposed rules and notices from ${CONFIG.agencies.join(", ")} with comment periods open on or after ${todayISO}.`,
    `Found ${seen.size}. Skipped ${skipped.excluded} routine items (permits, information collections, meetings), ${skipped.notice} notices off topic, and ${skipped.onPage} already on the page.`,
    "",
    `## ${DRY_RUN ? "Would add" : "Added"} ${chosen.length} card(s)`,
    "",
    "**Before approving:** each card's summary is the agency's abstract. Rewrite it in plain language: what is changing, and why it matters for hunters, anglers, and public-land users. Delete any card that isn't worth readers' time.",
    "",
    ...(chosen.length ? chosen.map(row) : ["None."]),
    "",
    `## Other open comment periods (${others.length}), not added`,
    "",
    ...(others.length ? others.map(row) : ["None."]),
    "",
  ].join("\n");
  fs.writeFileSync(REPORT_PATH, report, "utf8");
  console.log(report);
  writeOutput("added", DRY_RUN ? 0 : chosen.length);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
