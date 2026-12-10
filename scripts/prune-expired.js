#!/usr/bin/env node
/**
 * Daily front-page cleanup for index.html. Runs via .github/workflows/prune-expired.yml.
 *
 * 1. Expiry: removes any article or comment-opportunity card whose
 *    data-expires="YYYY-MM-DD" date has passed (end of day, Mountain time).
 * 2. Shelf life: removes news stories older than their column's max_age_days,
 *    using each story's data-published="YYYY-MM-DD" date.
 * 3. Cap: keeps at most max_items stories per column, dropping the oldest.
 *
 * Column limits live in scripts/content-rules.json.
 * Usage: node scripts/prune-expired.js [--dry-run]
 */
const fs = require('fs');
const path = require('path');

const filePath = path.join(__dirname, '..', 'index.html');
const rules = JSON.parse(fs.readFileSync(path.join(__dirname, 'content-rules.json'), 'utf8')).columns;
const DRY_RUN = process.argv.includes('--dry-run');

const isValidDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(new Date(s).getTime());
const titleOf = (block) =>
  ((block.match(/<(?:h3|h4)[^>]*>([\s\S]*?)<\/(?:h3|h4)>/) || [])[1] || '')
    .replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
// Today's date in US Mountain time (UTC-7), as YYYY-MM-DD.
const todayMT = new Date(Date.now() - 7 * 3600e3).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((new Date(b) - new Date(a)) / 864e5);

let html;
try {
  html = fs.readFileSync(filePath, 'utf8');
} catch (error) {
  console.error('Error reading index.html:', error.message);
  process.exit(1);
}

const removed = [];

// ---- 1. data-expires ----
const expiringRegex = /\n?[ \t]*<(article|a)\b([^>]*\bdata-expires="([^"]*)"[^>]*)>[\s\S]*?<\/\1>[ \t]*\n?/g;
html = html.replace(expiringRegex, (match, tag, attrs, expires) => {
  if (!isValidDate(expires)) {
    console.warn(`Skipping item with invalid data-expires: "${expires}"`);
    return match;
  }
  if (todayMT <= expires) return match;
  removed.push(`expired ${expires}: ${titleOf(match)}`);
  return '\n';
});

// ---- 2 & 3. shelf life and per-column cap ----
for (const [column, { max_age_days: maxAge, max_items: maxItems }] of Object.entries(rules)) {
  const heading = `<h3 class="column-title">${column}</h3>`;
  const start = html.indexOf(heading);
  if (start === -1) {
    console.warn(`Column not found: ${column}`);
    continue;
  }
  const end = html.indexOf('</section>', start);
  let section = html.slice(start, end);

  const stories = [];
  const storyRegex = /<article class="news-item"[^>]*>[\s\S]*?<\/article>/g;
  let m;
  while ((m = storyRegex.exec(section))) {
    const published = (m[0].match(/data-published="([^"]*)"/) || [])[1];
    if (!published || !isValidDate(published)) {
      console.warn(`[${column}] no valid data-published, left in place: ${titleOf(m[0])}`);
      continue;
    }
    stories.push({ block: m[0], published });
  }
  stories.sort((a, b) => b.published.localeCompare(a.published)); // newest first

  const drop = new Map();
  stories.forEach((s, i) => {
    const age = daysBetween(s.published, todayMT);
    if (age > maxAge) drop.set(s.block, `older than ${maxAge} days (${s.published})`);
    else if (i >= maxItems) drop.set(s.block, `over the ${maxItems}-story limit (${s.published})`);
  });

  for (const [block, why] of drop) {
    // Remove the story plus the blank line after it.
    section = section.replace(new RegExp(block.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[ \\t]*\\n(?:[ \\t]*\\n)?'), '');
    removed.push(`[${column}] ${why}: ${titleOf(block)}`);
  }
  html = html.slice(0, start) + section + html.slice(end);
  console.log(`${column}: kept ${stories.length - drop.size}, removed ${drop.size}`);
}

if (!removed.length) {
  console.log('Nothing to prune.');
} else {
  console.log(`\nPruned ${removed.length} item(s):`);
  removed.forEach((r) => console.log(`  - ${r}`));
  if (DRY_RUN) console.log('\nDry run: index.html not changed.');
  else fs.writeFileSync(filePath, html, 'utf8');
}
