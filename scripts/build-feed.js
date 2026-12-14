#!/usr/bin/env node
/**
 * Builds feed.xml (RSS 2.0) from index.html: open comment periods first, then
 * the news stories, newest first. Runs after the daily prune and after the
 * comment-period finder, so the feed always matches the front page.
 *
 * Set "site_url" in scripts/site.json to the live site's address (for example
 * "https://example.org/") so feed readers can link back to the site.
 *
 * Usage: node scripts/build-feed.js
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const site = JSON.parse(fs.readFileSync(path.join(__dirname, 'site.json'), 'utf8'));
const siteUrl = (site.site_url || '').trim();
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const decode = (s) => s
  .replace(/<[^>]+>/g, '')
  .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
  .replace(/\s+/g, ' ').trim();
const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const pick = (block, re) => ((block.match(re) || [])[1] || '');
const rfc822 = (iso) => new Date(`${iso}T12:00:00Z`).toUTCString();
const niceDate = (iso) => { const [y, m, d] = iso.split('-').map(Number); return `${MONTHS[m - 1]} ${d}, ${y}`; };
const todayMT = new Date(Date.now() - 7 * 3600e3).toISOString().slice(0, 10);

const items = [];

// Open comment periods
for (const block of html.match(/<article class="comment-opportunity"[\s\S]*?<\/article>/g) || []) {
  const expires = pick(block, /data-expires="(\d{4}-\d{2}-\d{2})"/);
  if (!expires || expires < todayMT) continue;
  const title = decode(pick(block, /<h3 class="opportunity-title">([\s\S]*?)<\/h3>/));
  const commentLink = pick(block, /class="btn-comment" href="([^"]+)"/);
  const link = (commentLink && !commentLink.startsWith('mailto:')) ? commentLink : pick(block, /<h3[\s\S]*?href="([^"]+)"/);
  const summary = decode(pick(block, /<p class="opportunity-summary">([\s\S]*?)<\/p>/));
  const source = decode(pick(block, /<span class="source">([\s\S]*?)<\/span>/));
  const id = pick(block, /id="([^"]+)"/);
  items.push({
    title: `Comment period: ${title} (closes ${niceDate(expires)})`,
    link: decode(link),
    description: [summary, source && `Agency: ${source}.`].filter(Boolean).join(' '),
    guid: `comment-period:${id || link}`,
    category: 'Public Comment Opportunity',
    sortKey: `9-${expires}`,
    pubDate: rfc822(todayMT),
  });
}

// News stories, labeled with their column
const columnRe = /<h3 class="column-title">([\s\S]*?)<\/h3>([\s\S]*?)<\/section>/g;
let col;
while ((col = columnRe.exec(html))) {
  const column = decode(col[1]);
  for (const block of col[2].match(/<article class="news-item"[\s\S]*?<\/article>/g) || []) {
    const published = pick(block, /data-published="(\d{4}-\d{2}-\d{2})"/);
    const link = pick(block, /<h4><a href="([^"]+)"/);
    if (!published || !link) continue;
    const title = decode(pick(block, /<h4>([\s\S]*?)<\/h4>/));
    const source = decode(pick(block, /<span class="source">([\s\S]*?)<\/span>/));
    const author = decode(pick(block, /<span class="author">([\s\S]*?)<\/span>/));
    items.push({
      title,
      link: decode(link),
      description: [source, author && `by ${author}`].filter(Boolean).join(', '),
      guid: decode(link),
      category: column,
      sortKey: `0-${published}`,
      pubDate: rfc822(published),
    });
  }
}

// Comment periods first (soonest deadline first), then stories newest first.
const periods = items.filter((i) => i.sortKey.startsWith('9-')).sort((a, b) => a.sortKey.localeCompare(b.sortKey));
const stories = items.filter((i) => i.sortKey.startsWith('0-')).sort((a, b) => b.sortKey.localeCompare(a.sortKey));

const channelLink = siteUrl || 'https://github.com/thepubtrust/ThePublicTrustPortal';
const feed = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>The Public Trust</title>
    <link>${xml(channelLink)}</link>
${siteUrl ? `    <atom:link href="${xml(new URL('feed.xml', siteUrl).href)}" rel="self" type="application/rss+xml"/>\n` : ''}    <description>Open public comment periods and news on America's public lands, waters, and wildlife.</description>
    <language>en-us</language>
    <lastBuildDate>${new Date().toUTCString()}</lastBuildDate>
${[...periods, ...stories].map((i) => `    <item>
      <title>${xml(i.title)}</title>
      <link>${xml(i.link)}</link>
      <guid isPermaLink="${i.guid === i.link}">${xml(i.guid)}</guid>
      <category>${xml(i.category)}</category>
      <pubDate>${i.pubDate}</pubDate>
      <description>${xml(i.description)}</description>
    </item>`).join('\n')}
  </channel>
</rss>
`;

fs.writeFileSync(path.join(ROOT, 'feed.xml'), feed, 'utf8');
console.log(`feed.xml: ${periods.length} comment periods, ${stories.length} stories`);
