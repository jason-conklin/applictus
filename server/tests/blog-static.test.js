const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const articles = require('../scripts/blog/articles');

const rootDir = path.join(__dirname, '..', '..');
const SITE = 'https://applictus.com';
const read = (file) => fs.readFileSync(path.join(rootDir, file), 'utf8').replace(/\r\n/g, '\n');
const exists = (file) => fs.existsSync(path.join(rootDir, file));
const pagePath = (slug) => (slug ? `blog/${slug}/index.html` : 'blog/index.html');
const decode = (value) =>
  value.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

function head(html) {
  const meta = (key) =>
    decode(html.match(new RegExp(`<meta (?:name|property)="${key}" content="([^"]*)"`))?.[1] || '');
  return {
    title: decode(html.match(/<title>([^<]*)<\/title>/)[1]),
    canonical: html.match(/<link rel="canonical" href="([^"]+)"/)?.[1],
    meta
  };
}
const graph = (html) =>
  JSON.parse(html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1])['@graph'];
const ofType = (html, type) => graph(html).find((node) => node['@type'] === type);

// These URLs are indexed, so they must keep working.
const SLUGS = [
  'best-free-job-application-trackers-2026',
  'job-application-tracker',
  'track-job-applications-from-email',
  'job-application-spreadsheet-alternative',
  'interview-tracker',
  'how-to-track-job-applications',
  'best-job-application-trackers',
  'how-to-use-gmail-filters-for-job-applications'
];

test('every blog URL is kept and generated the same in web and public', () => {
  assert.deepEqual(articles.map((article) => article.slug).sort(), [...SLUGS].sort());
  for (const slug of [null, ...SLUGS]) assert.equal(read(`public/${pagePath(slug)}`), read(`web/${pagePath(slug)}`));
});

test('the blog uses the bar and the footer of the landing page', () => {
  const home = read('web/home.html');
  const homeNav = home.match(/<header class="home-nav[\s\S]*?<\/header>/)[0];
  const homeFooter = home.match(/<footer class="app-footer">[\s\S]*?<\/footer>/)[0];
  for (const slug of [null, ...SLUGS]) {
    const html = read(`web/${pagePath(slug)}`);
    const nav = html.match(/<header class="home-nav[\s\S]*?<\/header>/)[0];
    // Section links lead back to the homepage, and Blog is marked as current.
    assert.match(nav, slug ? /href="\/blog" aria-current="true">Blog</ : /href="\/blog" aria-current="page">Blog</);
    assert.equal(nav.replace(/ aria-current="[^"]+"/, '').replace(/href="\/#/g, 'href="#'), homeNav);
    assert.ok(html.includes(homeFooter));
    assert.doesNotMatch(html, /href="\/about/);
    assert.doesNotMatch(html, /\/styles\.css/);
  }
});

test('Escape closes the menu wherever the focus is', () => {
  // Safari does not focus a clicked button, so a listener on the bar itself never hears the key.
  assert.match(read('web/landing/nav.js'), /document\.addEventListener\('keydown'/);
  assert.equal(read('public/landing/nav.js'), read('web/landing/nav.js'));
});

test('the hub features one guide and links to each guide once', () => {
  const hub = read('web/blog/index.html');
  assert.equal(head(hub).title, 'Applictus Blog | Job Application Tracking Guides');
  assert.match(hub, /<h1>Guides for a smarter job search<\/h1>/);
  assert.match(hub, /The Applictus Blog covers/);
  assert.equal((hub.match(/class="post-featured"/g) || []).length, 1);
  for (const { slug, title } of articles) {
    assert.equal(hub.split(`href="/blog/${slug}"`).length - 1, 1, `${slug} should be linked once`);
    assert.ok(decode(hub).includes(`>${title}</a>`));
  }
  assert.deepEqual(ofType(hub, 'Blog').blogPost.map((post) => post.url).sort(), SLUGS.map((slug) => `${SITE}/blog/${slug}`).sort());
});

test('titles and descriptions are unique and fit a search result', () => {
  const pages = [null, ...SLUGS].map((slug) => ({ slug, ...head(read(`web/${pagePath(slug)}`)) }));
  for (const key of ['title', 'description']) {
    const values = pages.map((page) => (key === 'title' ? page.title : page.meta('description')));
    assert.equal(new Set(values).size, values.length, `${key}s should be unique`);
  }
  for (const { slug, title, canonical, meta } of pages) {
    const url = `${SITE}/blog${slug ? `/${slug}` : ''}`;
    assert.ok(title.length <= 66, `${title} is ${title.length} characters`);
    assert.ok(meta('description').length >= 100 && meta('description').length <= 165, `${slug}: ${meta('description').length}`);
    assert.equal(canonical, url);
    assert.equal(meta('og:url'), url);
    assert.equal(meta('og:title'), title);
    assert.equal(meta('twitter:title'), title);
    assert.equal(meta('og:type'), slug ? 'article' : 'website');
  }
});

test('articles have one H1, linked sections, a cover and accurate structured data', () => {
  for (const article of articles) {
    const html = read(`web/${pagePath(article.slug)}`);
    const url = `${SITE}/blog/${article.slug}`;
    assert.equal((html.match(/<h1[ >]/g) || []).length, 1);
    assert.ok(decode(html).includes(`<h1>${article.title}</h1>`));

    const prose = html.match(/<div class="prose">([\s\S]*?)\n {10}<\/div>\n {8}<\/div>/)[1];
    const sections = [...prose.matchAll(/<h2([^>]*)>/g)].map(([, attributes]) => attributes.match(/id="([^"]+)"/)?.[1]);
    assert.ok(sections.length >= 5 && sections.every(Boolean), `${article.slug} sections need ids`);
    assert.equal(new Set(sections).size, sections.length);
    for (const toc of [html.match(/<details class="toc-inline">[\s\S]*?<\/details>/)[0], html.match(/<nav class="toc"[\s\S]*?<\/nav>/)[0]]) {
      assert.deepEqual([...toc.matchAll(/href="#([^"]+)"/g)].map((match) => match[1]), sections);
    }

    const cover = html.match(/<figure class="post-cover"><img [^>]+>/)[0];
    assert.match(cover, /width="1280" height="720" alt="[^"]{20,}" fetchpriority="high"/);
    assert.match(cover, /srcset="[^"]+480w, [^"]+800w, [^"]+1280w(?:, [^"]+(?:1664|1920)w)?" sizes="/);
    // Every size that is offered exists and is as wide as it says, so no screen gets a missing or stretched cover.
    for (const [, file, width] of cover.match(/srcset="([^"]+)"/)[1].matchAll(/(\/landing\/img\/blog\/\S+-(\d+)\.webp) \2w/g)) {
      const image = fs.readFileSync(path.join(rootDir, 'public', file));
      const wide = image.toString('latin1', 12, 16) === 'VP8X' ? image.readUIntLE(24, 3) + 1 : image.readUInt16LE(26) & 0x3fff;
      assert.equal(wide, Number(width), file);
    }

    const post = ofType(html, 'BlogPosting');
    assert.equal(post.headline, article.title);
    assert.equal(post.url, url);
    assert.equal(post.datePublished, article.published);
    assert.equal(post.dateModified, article.updated);
    assert.ok(article.updated >= article.published);
    // There is no named author to credit, so the organization is the author.
    assert.deepEqual(post.author, { '@type': 'Organization', name: 'Applictus', url: `${SITE}/` });
    assert.match(html, new RegExp(`Updated <time datetime="${article.updated}">`));
    assert.deepEqual(ofType(html, 'BreadcrumbList').itemListElement.map((item) => item.item), [`${SITE}/`, `${SITE}/blog`, url]);
    assert.match(html, /<nav class="crumbs" aria-label="Breadcrumb">\s*<ol>\s*<li><a href="\/">Home<\/a><\/li>\s*<li><a href="\/blog">Blog<\/a><\/li>/);

    assert.equal(article.related.length, 3);
    assert.ok(!article.related.includes(article.slug));
    const related = html.match(/aria-labelledby="related-title">([\s\S]*?)<\/section>/)[1];
    for (const slug of article.related) assert.ok(related.includes(`href="/blog/${slug}"`));
    // At least two other guides are linked from the text itself.
    assert.ok(new Set(prose.match(/href="\/blog\/[^"#]+/g)).size >= 2, `${article.slug} needs links in the text`);
    assert.equal((prose.match(/class="callout"/g) || []).length, 1);
    for (const table of prose.match(/<table>[\s\S]*?<\/table>/g) || []) {
      assert.match(table, /<caption>/);
      assert.match(table, /<th scope="col">/);
    }
  }
});

test('no link, anchor or image is broken on the public pages', () => {
  const pages = { '/': 'web/home.html', '/app': 'public/app/index.html', '/privacy': 'web/privacy/index.html', '/terms': 'web/terms/index.html', '/contact': 'web/contact/index.html', '/blog': 'web/blog/index.html' };
  for (const slug of SLUGS) pages[`/blog/${slug}`] = `web/blog/${slug}/index.html`;
  for (const [from, file] of [...Object.entries(pages).filter(([url]) => url !== '/app'), ['404', 'web/404.html']]) {
    const html = read(file);
    for (const [, target] of html.matchAll(/<a [^>]*href="([^"]+)"/g)) {
      if (target.startsWith('https://')) continue;
      const [url, hash] = target.split('#');
      assert.ok(!url || pages[url], `${from} links to ${target}`);
      if (hash) assert.match(read(url ? pages[url] : file), new RegExp(`id="${hash}"`), `${from} links to ${target}`);
    }
    const files = [...html.matchAll(/(?:src|href)="(\/[^"?]+\.\w+)/g), ...html.matchAll(/(\/landing\/img\/blog\/[\w.-]+)/g)];
    for (const [, asset] of files) assert.ok(exists(`public${asset}`), `${from} uses ${asset}`);
  }
});

test('privacy, terms, contact and the 404 page have their own metadata', () => {
  const titles = new Set();
  for (const [name, title, type] of [['privacy', 'Privacy Policy', 'WebPage'], ['terms', 'Terms of Service', 'WebPage'], ['contact', 'Contact', 'ContactPage']]) {
    const html = read(`web/${name}/index.html`);
    const { title: pageTitle, canonical, meta } = head(html);
    assert.equal(pageTitle, `${title} | Applictus`);
    assert.equal(canonical, `${SITE}/${name}`);
    assert.equal(meta('og:url'), canonical);
    assert.equal(meta('robots'), '');
    assert.ok(meta('description').length >= 100 && meta('description').length <= 165, `${name}: ${meta('description').length}`);
    assert.equal((html.match(/<h1[ >]/g) || []).length, 1);
    assert.equal(ofType(html, type).url, canonical);
    titles.add(pageTitle);
  }
  assert.equal(titles.size, 3);
  // Nothing links to the 404 page and it stays out of search results.
  const missing = read('web/404.html');
  assert.equal(missing, read('public/404.html'));
  assert.equal(head(missing).meta('robots'), 'noindex');
  assert.doesNotMatch(missing, /rel="canonical"|og:url/);
  assert.equal((missing.match(/<h1[ >]/g) || []).length, 1);
});

test('the contact form sends what the contact endpoint accepts', () => {
  const html = read('web/contact/index.html');
  const fields = [...html.matchAll(/<(?:input|textarea) id="contact-(\w+)" name="(\w+)"[^>]*maxlength="(\d+)"/g)];
  assert.deepEqual(fields.map(([, id, name, max]) => [id, name, max]), [['name', 'name', '120'], ['email', 'email', '254'], ['message', 'message', '4000']]);
  for (const [, id] of fields) {
    assert.match(html, new RegExp(`<label for="contact-${id}">`));
    assert.match(html, new RegExp(`id="contact-${id}-error"`));
  }
  // Without the script the form must not put what was typed into the address.
  assert.match(html, /<form [^>]*method="post"/);
  assert.match(html, /<noscript>/);
  const script = read('web/landing/contact.js');
  assert.match(script, /fetch\('\/api\/contact', \{\s*method: 'POST'/);
  assert.match(script, /'X-CSRF-Token'/);
});

test('articles describe Applictus and its limits accurately', () => {
  const { PLAN_LIMITS } = require('../src/planUsage');
  for (const article of articles) {
    const text = read(`web/${pagePath(article.slug)}`).replace(/<[^>]+>/g, ' ');
    assert.doesNotMatch(text, /only (?:the )?(?:email )?metadata|metadata only|localhost/i);
    assert.doesNotMatch(text, /end-to-end|military|bank-level|100% accurat|guarantee/i);
    for (const [, limit] of text.matchAll(/(\d+)\s+(?:tracked )?updates a\s+month/g)) assert.equal(Number(limit), PLAN_LIMITS.free);
  }
  assert.match(read('web/blog/track-job-applications-from-email/index.html'), /stores those emails, including their content/);
});
