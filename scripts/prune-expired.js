#!/usr/bin/env node
/**
 * Removes items from index.html whose data-expires="YYYY-MM-DD" date has passed.
 * Works on news articles (<article ...>) and comment-opportunity cards
 * (<a class="comment-opportunity" ...>). Runs daily via .github/workflows/prune-expired.yml;
 * app.js hides the same items client-side between runs.
 */
const fs = require('fs');
const path = require('path');

const filePath = path.join(__dirname, '..', 'index.html');

const isValidDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(new Date(s).getTime());

let html;
try {
  html = fs.readFileSync(filePath, 'utf8');
} catch (error) {
  console.error('Error reading index.html:', error.message);
  process.exit(1);
}

// <article ... data-expires="..."> ... </article>  and  <a ... data-expires="..."> ... </a>
const itemRegex = /\n?[ \t]*<(article|a)\b([^>]*\bdata-expires="([^"]*)"[^>]*)>[\s\S]*?<\/\1>[ \t]*\n?/g;

const now = new Date();
const removed = [];

html = html.replace(itemRegex, (match, tag, attrs, expires) => {
  if (!isValidDate(expires)) {
    console.warn(`Skipping item with invalid data-expires: "${expires}"`);
    return match;
  }
  // Expire at the end of that day, US Mountain time (UTC-7), so nothing vanishes early.
  const endOfDay = new Date(`${expires}T23:59:59-07:00`);
  if (now <= endOfDay) return match;
  const title = (match.match(/<(?:h3|h4)[^>]*>([\s\S]*?)<\/(?:h3|h4)>/) || [])[1] || '';
  removed.push(`${expires}  ${title.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()}`);
  return '\n';
});

if (removed.length) {
  fs.writeFileSync(filePath, html, 'utf8');
  console.log(`Pruned ${removed.length} expired item(s):`);
  removed.forEach((r) => console.log(`  - ${r}`));
} else {
  console.log('No expired items to prune.');
}
