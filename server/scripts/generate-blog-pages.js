// Builds the static pages into web and public, and the sitemap: npm run blog:build
// The blog: article text is in blog/content, titles and dates in blog/articles.js, styles in web/landing/blog.css.
// Privacy, Terms, Contact and the 404 page: text is in pages, the rest is below, styles in web/landing/pages.css.
// The navigation bar and the footer are taken from web/home.html, so there is one copy to maintain.
const fs = require('fs');
const path = require('path');
const articles = require('./blog/articles');

const rootDir = path.join(__dirname, '..', '..');
const SITE_URL = 'https://applictus.com';
const GOOGLE_ADS_ID = 'AW-18215087830';
const FEATURED = 'best-free-job-application-trackers-2026';
const WORDS_PER_MINUTE = 220;
// Privacy and Terms carry the date (or month) their wording last changed, which is also printed on the page.
const LAST_CHANGED = { '/': '2026-12-24', '/contact': '2026-12-24', '/privacy': '2026-12-24', '/terms': '2026-06' };

const bySlug = new Map(articles.map((article) => [article.slug, article]));
const homeHtml = fs.readFileSync(path.join(rootDir, 'web', 'home.html'), 'utf8').replace(/\r\n/g, '\n');

const escapeHtml = (value) =>
  String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const href = (article) => `/blog/${article.slug}`;
const image = (article, size) => `/landing/img/blog/${article.slug}-${size}`;
const formatDate = (iso) =>
  new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });

const readHeadings = (html) => [...html.matchAll(/<h2 id="([^"]+)">([\s\S]*?)<\/h2>/g)].map(([, id, text]) => ({ id, text }));

function readContent(article) {
  const file = path.join(__dirname, 'blog', 'content', `${article.slug}.html`);
  const source = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n').trim();
  const words = source.replace(/<[^>]+>/g, ' ').split(/\s+/).filter(Boolean).length;
  const headings = readHeadings(source);
  const [ctaTitle, ctaText] = article.cta;
  const cta = `<aside class="callout" aria-label="Try Applictus">
  <div><p class="callout-title">${escapeHtml(ctaTitle)}</p><p>${escapeHtml(ctaText)}</p></div>
  <a class="btn btn--primary" href="/app">Start for free</a>
</aside>`;
  const body = source
    .replace('{{cta}}', () => cta)
    // Wide tables scroll inside their own box. blog.js makes it focusable while it does.
    .replace(/<table>\s*<caption>([\s\S]*?)<\/caption>/g, (_match, caption) =>
      `<div class="table-scroll"><table>\n  <caption><span>${caption}</span></caption>`)
    .replace(/<\/table>/g, '</table></div>');
  return { body, headings, minutes: Math.max(1, Math.round(words / WORDS_PER_MINUTE)) };
}
const content = new Map(articles.map((article) => [article.slug, readContent(article)]));

function sharedPart(pattern) {
  const part = homeHtml.match(pattern)?.[0];
  if (!part) throw new Error(`Not found in web/home.html: ${pattern}`);
  return part;
}
const nav = sharedPart(/ {4}<header class="home-nav[\s\S]*?<\/header>/)
  .replace(/href="#/g, 'href="/#')
  .replace('href="/blog"', 'href="/blog" aria-current="CURRENT"');
const footer = sharedPart(/ {4}<footer class="app-footer">[\s\S]*?<\/footer>/);

const publisher = {
  '@type': 'Organization',
  '@id': `${SITE_URL}/#organization`,
  name: 'Applictus',
  url: `${SITE_URL}/`,
  logo: { '@type': 'ImageObject', url: `${SITE_URL}/Applictus_logo.png`, width: 239, height: 239 }
};
const breadcrumbs = (trail) => ({
  '@type': 'BreadcrumbList',
  itemListElement: trail.map(([name, url], index) => ({ '@type': 'ListItem', position: index + 1, name, item: SITE_URL + url }))
});
const posting = (article) => ({
  '@type': 'BlogPosting',
  '@id': `${SITE_URL}${href(article)}#article`,
  headline: article.title,
  description: article.description,
  url: SITE_URL + href(article),
  image: SITE_URL + image(article, 'social.jpg'),
  datePublished: article.published,
  dateModified: article.updated,
  author: { '@type': 'Organization', name: 'Applictus', url: `${SITE_URL}/` },
  publisher: { '@id': publisher['@id'] }
});

// The Google Ads tag, for public pages only. It never belongs in the app, or on a page with a form that asks for
// personal details.
const GOOGLE_TAG = `    <!-- Google tag (gtag.js) -->
    <script async src="https://www.googletagmanager.com/gtag/js?id=${GOOGLE_ADS_ID}"></script>
    <script>
      window.dataLayer = window.dataLayer || [];
      function gtag(){dataLayer.push(arguments);}
      gtag('js', new Date());

      // No ad cookies or ad personalization for visitors in the EEA, the UK or Switzerland.
      gtag('consent', 'default', {
        ad_storage: 'denied',
        ad_user_data: 'denied',
        ad_personalization: 'denied',
        analytics_storage: 'denied',
        region: [
          'AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU', 'IS', 'IE', 'IT',
          'LV', 'LI', 'LT', 'LU', 'MT', 'NL', 'NO', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE', 'GB', 'CH'
        ]
      });

      gtag('config', '${GOOGLE_ADS_ID}');
    </script>
`;

const BANNER = { socialImage: '/applictus-banner.png', socialAlt: 'Applictus, an automatic job application tracker' };

// `url` is left out for the 404 page, which has no address of its own and stays out of search results.
function page({ title, description, url, type = 'website', socialImage, socialAlt, current, graph, styles = [], main, article, ads = true }) {
  const json = graph && JSON.stringify({ '@context': 'https://schema.org', '@graph': graph }, null, 2).replace(/</g, '\\u003c');
  const dates = article
    ? `\n    <meta property="article:published_time" content="${article.published}" />\n    <meta property="article:modified_time" content="${article.updated}" />`
    : '';
  return `<!DOCTYPE html>
<html class="no-js" lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escapeHtml(title)}</title>
    <meta name="description" content="${escapeHtml(description)}" />
    ${url ? `<link rel="canonical" href="${SITE_URL}${url}" />` : '<meta name="robots" content="noindex" />'}
    <meta property="og:site_name" content="Applictus" />
    <meta property="og:type" content="${type}" />
    <meta property="og:title" content="${escapeHtml(title)}" />
    <meta property="og:description" content="${escapeHtml(description)}" />
${url ? `    <meta property="og:url" content="${SITE_URL}${url}" />\n` : ''}    <meta property="og:image" content="${SITE_URL}${socialImage}" />
    <meta property="og:image:alt" content="${escapeHtml(socialAlt)}" />${dates}
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="twitter:title" content="${escapeHtml(title)}" />
    <meta name="twitter:description" content="${escapeHtml(description)}" />
    <meta name="twitter:image" content="${SITE_URL}${socialImage}" />
    <link rel="icon" href="/Applictus_logo.png" type="image/png" />
${ads ? GOOGLE_TAG : ''}    <script>document.documentElement.classList.replace('no-js', 'js');</script>
    <link rel="preload" as="font" type="font/woff2" href="/landing/fonts/geist.woff2" crossorigin />
    <link rel="stylesheet" href="/landing/site.css?v=1" />
    <link rel="stylesheet" href="/landing/nav.css?v=2" />
    <link rel="stylesheet" href="/landing/blog.css?v=2" />${styles.map((file) => `\n    <link rel="stylesheet" href="${file}" />`).join('')}
    <script type="module" src="/landing/nav.js?v=1"></script>
${json ? `    <script type="application/ld+json">\n${json}\n    </script>\n` : ''}  </head>
  <body class="site">
    <a class="skip-link" href="#main">Skip to content</a>

${nav.replace(/ aria-current="CURRENT"/, current ? ` aria-current="${current}"` : '')}

    <main id="main">
${main}
    </main>

${footer}
    <script src="/analytics.js?v=1" defer></script>
  </body>
</html>
`;
}

const CARD_SIZES = '(min-width: 1664px) 480px, (min-width: 1081px) 30vw, (min-width: 681px) 46vw, calc(100vw - 40px)';
const COVER_SIZES = '(min-width: 1664px) 696px, (min-width: 901px) 44vw, calc(100vw - 40px)';
const FEATURED_SIZES = '(min-width: 1664px) 887px, (min-width: 981px) 54vw, calc(100vw - 40px)';

function picture(article, sizes, attributes) {
  // Covers made from smaller originals stop at the largest size they can fill without being enlarged.
  const widths = [480, 800, 1280, 1664, 1920].filter((width) => fs.existsSync(path.join(rootDir, 'web', image(article, `${width}.webp`))));
  const srcset = widths.map((width) => `${image(article, `${width}.webp`)} ${width}w`).join(', ');
  return `<img src="${image(article, '800.webp')}" srcset="${srcset}" sizes="${sizes}" width="1280" height="720" alt="${escapeHtml(article.imageAlt)}" ${attributes} />`;
}

const meta = (article) =>
  `<p class="post-meta"><span>${escapeHtml(article.category)}</span><span>${content.get(article.slug).minutes} min read</span></p>`;

const card = (article) => `
          <article class="post-card">
            ${picture(article, CARD_SIZES, 'loading="lazy" decoding="async"')}
            ${meta(article)}
            <h3><a href="${href(article)}">${escapeHtml(article.title)}</a></h3>
            <p>${escapeHtml(article.card)}</p>
          </article>`;

function renderHub() {
  const featured = bySlug.get(FEATURED);
  const rest = articles.filter((article) => article !== featured);
  const description =
    'Practical guides to tracking job applications and interviews, organizing job search email, and choosing the right tracker.';
  return page({
    title: 'Applictus Blog | Job Application Tracking Guides',
    description,
    url: '/blog',
    ...BANNER,
    current: 'page',
    graph: [
      publisher,
      {
        '@type': 'Blog',
        '@id': `${SITE_URL}/blog#blog`,
        name: 'Applictus Blog',
        description,
        url: `${SITE_URL}/blog`,
        inLanguage: 'en',
        publisher: { '@id': publisher['@id'] },
        blogPost: [featured, ...rest].map((article) => ({ '@type': 'BlogPosting', headline: article.title, url: SITE_URL + href(article) }))
      },
      breadcrumbs([['Home', '/'], ['Blog', '/blog']])
    ],
    main: `      <section class="blog-intro">
        <svg class="traces" viewBox="0 0 420 330" fill="none" aria-hidden="true"><path d="M2400 58H168q-18 0-18 18v254M2400 76H186q-18 0-18 18v236M2400 94H204q-18 0-18 18v218M2400 112H222q-18 0-18 18v200" /></svg>
        <div class="wrap">
          <div class="blog-intro-copy">
            <h1>Guides for a smarter job search</h1>
            <p>The Applictus Blog covers how to track applications, stay on top of interviews and keep job email under control.</p>
          </div>

          <article class="post-featured">
            <div class="post-featured-media">${picture(featured, FEATURED_SIZES, 'fetchpriority="high"')}</div>
            <div class="post-featured-copy">
              ${meta(featured)}
              <h2><a href="${href(featured)}">${escapeHtml(featured.title)}</a></h2>
              <p>${escapeHtml(featured.description)}</p>
              <span class="read-on" aria-hidden="true">Read the comparison</span>
            </div>
          </article>
        </div>
      </section>

      <section class="wrap blog-list" aria-labelledby="all-guides">
        <h2 id="all-guides">More guides</h2>
        <div class="post-grid">${rest.map(card).join('')}
          <aside class="blog-cta" aria-labelledby="blog-cta-title">
            <h2 id="blog-cta-title">Let your job emails keep the list up to date.</h2>
            <p>Forward them to Applictus and each application gets a status and a timeline. Free for 50 updates a month.</p>
            <div class="cta-row">
              <a class="btn btn--primary" href="/app">Start tracking your applications</a>
              <a class="btn btn--secondary" href="/#how">See how it works</a>
            </div>
          </aside>
        </div>
      </section>`
  });
}

// The table of contents: a list beside the text on wide screens, a collapsed one above it on small screens.
function renderToc(headings) {
  const links = headings.map(({ id, text }) => `<li><a href="#${id}">${text}</a></li>`).join('\n              ');
  return `          <details class="toc-inline">
            <summary>On this page</summary>
            <ol>
              ${links}
            </ol>
          </details>
          <nav class="toc" aria-labelledby="toc-title" data-toc>
            <h2 id="toc-title">On this page</h2>
            <ol>
              ${links}
            </ol>
          </nav>`;
}

function renderArticle(article) {
  const { body, headings } = content.get(article.slug);
  const related = article.related.map((slug) => bySlug.get(slug));
  return page({
    title: `${article.metaTitle || article.title} | Applictus`,
    description: article.description,
    url: href(article),
    type: 'article',
    socialImage: image(article, 'social.jpg'),
    socialAlt: article.imageAlt,
    current: 'true',
    article,
    graph: [
      publisher,
      { ...posting(article), mainEntityOfPage: SITE_URL + href(article), articleSection: article.category, inLanguage: 'en' },
      breadcrumbs([['Home', '/'], ['Blog', '/blog'], [article.title, href(article)]])
    ],
    main: `      <article class="post">
        <header class="post-header">
          <div class="wrap">
            <div class="post-header-copy">
              <nav class="crumbs" aria-label="Breadcrumb">
                <ol>
                  <li><a href="/">Home</a></li>
                  <li><a href="/blog">Blog</a></li>
                </ol>
              </nav>
              <h1>${escapeHtml(article.title)}</h1>
              <p class="post-meta"><span>${escapeHtml(article.category)}</span><span>${content.get(article.slug).minutes} min read</span><span>By Applictus</span><span>Updated <time datetime="${article.updated}">${formatDate(article.updated)}</time></span></p>
            </div>
            <figure class="post-cover">${picture(article, COVER_SIZES, 'fetchpriority="high"')}</figure>
          </div>
        </header>

        <div class="wrap post-layout">
${renderToc(headings)}
          <div class="prose">
${body}
          </div>
        </div>
      </article>

      <section class="wrap blog-list related" aria-labelledby="related-title">
        <div class="related-head">
          <h2 id="related-title">Related guides</h2>
          <a href="/blog">All guides</a>
        </div>
        <div class="post-grid">${related.map(card).join('')}
        </div>
      </section>
      <script type="module" src="/landing/blog.js?v=2"></script>`
  });
}

const PAGE_STYLES = ['/landing/pages.css?v=1'];
const readPage = (name) => fs.readFileSync(path.join(__dirname, 'pages', `${name}.html`), 'utf8').replace(/\r\n/g, '\n').trim();
const indent = (html, spaces) => html.replace(/^(?=.)/gm, ' '.repeat(spaces));

const LEGAL = {
  privacy: {
    title: 'Privacy Policy',
    description:
      'How Applictus receives, uses and stores the job emails you forward, what it does not do with your data, and how to have your data deleted.',
    intro: 'Applictus is built around clear boundaries: user-controlled forwarding, secure sign-in, and transparent job application tracking.',
    highlights: [
      ['No full inbox access required', 'Standard tracking works from emails you choose to forward.'],
      ['User-controlled forwarding', 'You control forwarding settings and Gmail filters.'],
      ['Data stays tied to your account', 'Application records and timeline events are kept with your Applictus account.']
    ]
  },
  terms: {
    title: 'Terms of Service',
    description:
      'The terms for using Applictus: how the service works, your account responsibilities, billing, acceptable use and the limits of automatic tracking.',
    intro: 'These terms explain how Applictus works, what users are responsible for, and how we provide the service.',
    highlights: [
      ['User-controlled forwarding', 'You choose which job-related emails are sent to Applictus.'],
      ['Secure account access', 'Google sign-in is used for authentication, not full inbox access.'],
      ['Best-effort application tracking', 'Applictus organizes updates automatically, and you should review important details.']
    ]
  }
};
const webPage = (type, name, description, url) => [
  publisher,
  { '@type': type, '@id': `${SITE_URL}${url}#page`, name, description, url: SITE_URL + url, inLanguage: 'en', publisher: { '@id': publisher['@id'] } },
  breadcrumbs([['Home', '/'], [name, url]])
];

function renderLegal(name) {
  const { title, description, intro, highlights } = LEGAL[name];
  const url = `/${name}`;
  const body = readPage(name);
  const changed = LAST_CHANGED[url];
  const updated = changed.length === 7 ? formatDate(`${changed}-15`).replace(' 15,', '') : formatDate(changed);
  return page({
    title: `${title} | Applictus`,
    description,
    url,
    ...BANNER,
    graph: webPage('WebPage', title, description, url),
    styles: PAGE_STYLES,
    main: `      <article class="legal">
        <header class="post-header legal-header">
          <div class="wrap">
            <div>
              <h1>${title}</h1>
              <p class="lede">${intro}</p>
              <p class="post-meta"><span>Last updated: <time datetime="${changed}">${updated}</time></span></p>
            </div>
            <dl class="highlights">
${highlights.map(([term, text]) => `              <div><dt>${term}</dt><dd>${text}</dd></div>`).join('\n')}
            </dl>
          </div>
        </header>

        <div class="wrap post-layout">
${renderToc(readHeadings(body))}
          <div class="prose">
${indent(body, 12)}
          </div>
        </div>
      </article>
      <script type="module" src="/landing/blog.js?v=2"></script>`
  });
}

function renderContact() {
  const description = 'Get help with Applictus, send feedback or report a bug. Links to the forwarding setup, Gmail filters and common questions.';
  return page({
    title: 'Contact | Applictus',
    description,
    url: '/contact',
    ...BANNER,
    graph: webPage('ContactPage', 'Contact', description, '/contact'),
    styles: PAGE_STYLES,
    ads: false,
    main: indent(readPage('contact'), 6)
  });
}

const renderNotFound = () =>
  page({
    title: 'Page not found | Applictus',
    description: 'This page does not exist on Applictus.',
    ...BANNER,
    styles: PAGE_STYLES,
    main: indent(readPage('not-found'), 6)
  });

function renderSitemap() {
  const latest = articles.map((article) => article.updated).sort().at(-1);
  const urls = [
    ['/', LAST_CHANGED['/']],
    ['/blog', latest],
    ...articles.map((article) => [href(article), article.updated]),
    ...['/contact', '/privacy', '/terms'].map((url) => [url, LAST_CHANGED[url]])
  ];
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map(([url, date]) => `  <url>\n    <loc>${SITE_URL}${url}</loc>\n    <lastmod>${date}</lastmod>\n  </url>`).join('\n')}
</urlset>
`;
}

function write(relativePath, text) {
  const target = path.join(rootDir, relativePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text);
}

const pages = [
  ['blog/index.html', renderHub()],
  ...articles.map((article) => [`blog/${article.slug}/index.html`, renderArticle(article)]),
  ['privacy/index.html', renderLegal('privacy')],
  ['terms/index.html', renderLegal('terms')],
  ['contact/index.html', renderContact()],
  ['404.html', renderNotFound()]
];
for (const [file, html] of pages) {
  for (const root of ['web', 'public']) write(`${root}/${file}`, html);
}
write('public/sitemap.xml', renderSitemap());

// eslint-disable-next-line no-console
console.log(`[pages] wrote ${pages.length} pages and the sitemap.`);
