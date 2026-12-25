const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

process.env.NODE_ENV = 'test';
process.env.JOBTRACK_DB_PATH = ':memory:';
process.env.JOBTRACK_LOG_LEVEL = 'error';

const { startServer, stopServer } = require('../src/index');

const publicUrls = [
  'https://applictus.com/',
  'https://applictus.com/contact',
  'https://applictus.com/privacy',
  'https://applictus.com/terms',
  'https://applictus.com/blog',
  'https://applictus.com/blog/best-free-job-application-trackers-2026',
  'https://applictus.com/blog/job-application-tracker',
  'https://applictus.com/blog/track-job-applications-from-email',
  'https://applictus.com/blog/job-application-spreadsheet-alternative',
  'https://applictus.com/blog/interview-tracker',
  'https://applictus.com/blog/how-to-track-job-applications',
  'https://applictus.com/blog/best-job-application-trackers',
  'https://applictus.com/blog/how-to-use-gmail-filters-for-job-applications'
];

const blogPaths = publicUrls
  .filter((url) => url.includes('/blog'))
  .map((url) => new URL(url).pathname);

const REDIRECTS = [
  ['/about', '/'],
  ['/about/', '/'],
  ['/about.html', '/'],
  ['/about/index.html', '/'],
  ['/free-job-application-tracker', '/blog/best-free-job-application-trackers-2026'],
  ['/free-job-application-tracker/', '/blog/best-free-job-application-trackers-2026'],
  ['/blog/', '/blog'],
  ['/blog/interview-tracker/', '/blog/interview-tracker'],
  ['/privacy/', '/privacy'],
  ['/terms/', '/terms'],
  ['/contact/', '/contact']
];

const publicPaths = publicUrls.map((url) => new URL(url).pathname);
// The contact form asks for a name and an email address, so the ad tag stays off that page.
const untaggedPaths = ['/contact'];
const bannerUrl = 'https://applictus.com/applictus-banner.png';
const rootDir = path.join(__dirname, '..', '..');

function assertNoGoogleAdsTag(html, path) {
  assert.doesNotMatch(html, /googletagmanager|gtag\(|AW-18215087830/, `${path} must not load the Google Ads tag`);
}

function assertGoogleAdsTag(html, path) {
  const head = html.match(/<head>([\s\S]*?)<\/head>/)?.[1] || '';
  assert.match(
    head,
    /<script async src="https:\/\/www\.googletagmanager\.com\/gtag\/js\?id=AW-18215087830"><\/script>/,
    `${path} should load the Google Ads gtag script in the head`
  );
  assert.match(head, /gtag\('config', 'AW-18215087830'\);/, `${path} should initialize AW-18215087830`);
  // The consent default only counts if it comes before the tag is configured.
  const consent = head.match(/gtag\('consent', 'default', \{([\s\S]*?)\}\);/);
  assert.ok(consent && consent.index < head.indexOf("gtag('config'"), `${path} should set the consent default first`);
  for (const type of ['ad_storage', 'ad_user_data', 'ad_personalization', 'analytics_storage']) {
    assert.match(consent[1], new RegExp(`${type}: 'denied'`), `${path} should deny ${type} in the listed regions`);
  }
  assert.equal(consent[1].match(/'[A-Z]{2}'/g)?.length, 32, `${path} should list the EEA, the UK and Switzerland`);
  assert.equal(
    (html.match(/googletagmanager\.com\/gtag\/js\?id=AW-18215087830/g) || []).length,
    1,
    `${path} should include the Google Ads script once`
  );
  assert.equal(
    (html.match(/gtag\('config', 'AW-18215087830'\);/g) || []).length,
    1,
    `${path} should configure AW-18215087830 once`
  );
}

// Left: How it works, Setup, FAQ. Right: Blog, Login, Sign up.
function assertPublicNavigation(html, path) {
  const nav = html.match(/<header class="home-nav site-nav[\s\S]*?<\/header>/)?.[0] || '';
  const links = [...nav.matchAll(/<div class="home-nav-(sections|actions)">([\s\S]*?)<\/div>/g)].map(([, side, body]) => [
    side,
    ...[...body.matchAll(/href="([^"]+)"[^>]*>([^<]+)</g)].map(([, href, label]) => `${label} ${href}`)
  ]);
  const root = path === '/' ? '' : '/';
  assert.deepEqual(
    links,
    [
      ['sections', `How it works ${root}#how`, `Setup ${root}#how-it-works`, `FAQ ${root}#faq`],
      ['actions', 'Blog /blog', 'Login /app', 'Sign up /app']
    ],
    `${path} should use the shared navigation`
  );
  assert.doesNotMatch(html, /href="\/about/, `${path} should not link to the removed About page`);
}

function assertSocialPreviewImage(html, path) {
  // Articles are shared with their own cover, everything else with the Applictus banner.
  const slug = path.match(/^\/blog\/(.+)/)?.[1];
  const socialImageUrl = slug ? `https://applictus.com/landing/img/blog/${slug}-social.jpg` : bannerUrl;
  const head = html.match(/<head>([\s\S]*?)<\/head>/)?.[1] || '';
  assert.match(
    head,
    new RegExp(`<meta\\s+property="og:image"\\s+content="${socialImageUrl}"\\s*\\/>`),
    `${path} should use the expected Open Graph image`
  );
  assert.match(
    head,
    new RegExp(`<meta\\s+name="twitter:image"\\s+content="${socialImageUrl}"\\s*\\/>`),
    `${path} should use the expected Twitter image`
  );
  assert.equal((head.match(/property="og:image"/g) || []).length, 1);
  assert.equal((head.match(/name="twitter:image"/g) || []).length, 1);
}

test('vercel routes expose hidden testing pages before the 404 page', () => {
  const config = JSON.parse(fs.readFileSync(path.join(rootDir, 'vercel.json'), 'utf8'));
  const routes = Array.isArray(config.routes) ? config.routes : [];
  const testingRouteIndex = routes.findIndex(
    (route) => route.src === '/testing' && route.dest === '/testing.html'
  );
  const testingLightRouteIndex = routes.findIndex(
    (route) => route.src === '/testing-light' && route.dest === '/testing-light.html'
  );
  const fallbackIndex = routes.findIndex((route) => route.src === '/(.*)' && route.dest === '/404.html' && route.status === 404);

  assert.notEqual(testingRouteIndex, -1, 'Vercel should rewrite /testing to /testing.html');
  assert.notEqual(
    testingLightRouteIndex,
    -1,
    'Vercel should rewrite /testing-light to /testing-light.html'
  );
  assert.notEqual(fallbackIndex, -1, 'Vercel should answer unknown addresses with the 404 page');
  assert.ok(testingRouteIndex < fallbackIndex, '/testing route must come before the 404 page');
  assert.ok(
    testingLightRouteIndex < fallbackIndex,
    '/testing-light route must come before the 404 page'
  );
});

test('sitemap.xml and robots.txt are served as crawlable SEO files', async (t) => {
  const server = await startServer(0, { log: false, host: '127.0.0.1' });
  const address = server.address();
  const baseUrl =
    address && typeof address === 'object' ? `http://localhost:${address.port}` : 'http://localhost';
  t.after(async () => {
    await stopServer();
  });

  const sitemapResponse = await fetch(`${baseUrl}/sitemap.xml`, { redirect: 'manual' });
  assert.equal(sitemapResponse.status, 200);
  assert.match(sitemapResponse.headers.get('content-type') || '', /application\/xml/);
  const sitemap = await sitemapResponse.text();
  assert.match(sitemap, /^<\?xml version="1.0" encoding="UTF-8"\?>/);
  for (const url of publicUrls) {
    assert.match(sitemap, new RegExp(`<loc>${url.replace(/\//g, '\\/')}</loc>`));
  }
  for (const excluded of ['/dashboard', '/account', '/auth/']) {
    assert.equal(sitemap.includes(excluded), false);
  }
  assert.equal(sitemap.includes('https://applictus.com/free-job-application-tracker'), false);
  assert.equal(sitemap.includes('/about'), false);
  assert.equal((sitemap.match(/<loc>/g) || []).length, publicUrls.length);
  assert.equal(sitemap.includes('https://applictus.com/testing'), false);
  assert.equal(sitemap.includes('https://applictus.com/testing-light'), false);

  const robotsResponse = await fetch(`${baseUrl}/robots.txt`, { redirect: 'manual' });
  assert.equal(robotsResponse.status, 200);
  assert.match(robotsResponse.headers.get('content-type') || '', /text\/plain/);
  const robots = await robotsResponse.text();
  assert.equal(
    robots.trim(),
    [
      'User-agent: *',
      'Allow: /',
      '',
      'Sitemap: https://applictus.com/sitemap.xml'
    ].join('\n')
  );
  assert.equal(robots.includes('Disallow: /applictus-banner.png'), false);

  const bannerResponse = await fetch(`${baseUrl}/applictus-banner.png`, { redirect: 'manual' });
  assert.equal(bannerResponse.status, 200);
  assert.match(bannerResponse.headers.get('content-type') || '', /image\/png/);

  const testingResponse = await fetch(`${baseUrl}/testing`, { redirect: 'manual' });
  assert.equal(testingResponse.status, 200);
  assert.match(testingResponse.headers.get('content-type') || '', /text\/html/);
  const testingHtml = await testingResponse.text();
  assert.match(testingHtml, /<meta name="robots" content="noindex, nofollow" \/>/);
  assert.match(testingHtml, /id="testing-cosmos"/);
  assert.match(testingHtml, /getContext\('webgl'/);
  assert.match(testingHtml, /<nav class="testing-nav-actions" aria-label="Public pages">/);
  assert.doesNotMatch(testingHtml, /href="\/about/);
  assert.match(testingHtml, /href="\/blog">Blog<\/a>/);
  assert.match(testingHtml, /testing-nav-button--login" href="\/app">Login<\/a>/);
  assert.match(testingHtml, /testing-nav-button--signup" href="\/app">Sign up<\/a>/);
  assert.doesNotMatch(testingHtml, /Hidden experiment/);
  assert.match(testingHtml, /testing-brand-lockup/);
  assert.match(testingHtml, /testing-brand-logo--frame1/);
  assert.match(testingHtml, /testing-brand-logo-blue--diagonal/);
  assert.match(testingHtml, /<span aria-hidden="true">pplictus<\/span>/);
  assert.match(testingHtml, /<span class="testing-brand-accent--application">Applic<\/span><span>ation<\/span>/);
  assert.match(testingHtml, /<span>Sta<\/span><span class="testing-brand-accent--status">tus<\/span>/);
  assert.match(testingHtml, /<span>Tracker<\/span>/);
  assert.match(testingHtml, /@keyframes testingBrandIcon/);
  assert.match(testingHtml, /class="holo-card/);
  assert.match(testingHtml, /Application updates/);
  assert.match(testingHtml, /Forwarded emails become application activity/);
  assert.match(testingHtml, /Application timeline/);
  assert.match(testingHtml, /Inbox to timeline/);
  assert.doesNotMatch(testingHtml, /Privacy first|Processes forwarded job updates, not your entire inbox|holo-card--bottom/i);
  assert.match(testingHtml, /LinkedIn/);
  assert.match(testingHtml, /Indeed/);
  assert.match(testingHtml, /Workday/);
  assert.match(testingHtml, /Greenhouse/);
  assert.match(testingHtml, /Application activity/);
  assert.match(testingHtml, /Interview Requested/);
  assert.match(testingHtml, /Assessment Received/);
  assert.match(testingHtml, /Offer Received/);
  assert.match(testingHtml, /Rejected/);
  assert.match(testingHtml, /Tracks emails from all job platforms/);
  assert.match(testingHtml, /data-platform-marquee/);
  assert.match(testingHtml, /data-platform-track/);
  assert.match(testingHtml, /@keyframes testingPlatformMarquee/);
  for (const logo of [
    'linkedin-logo.png',
    'indeed-logo.png',
    'workday-logo.png',
    'greenhouse-logo.png',
    'glassdoor-logo.png',
    'Dice_Logo.png',
    'Built_In_Logo.png',
    'showbiz-logo.png'
  ]) {
    assert.match(testingHtml, new RegExp(logo.replace('.', '\\.')));
  }
  assert.match(testingHtml, /application-motifs/);
  assert.doesNotMatch(testingHtml, /Track the signal in your job search/);
  assert.doesNotMatch(testingHtml, /living holographic\s+command center/);
  assert.doesNotMatch(testingHtml, /Inbox signal|Timeline core|Privacy field|Signal matrix/i);
  assert.doesNotMatch(testingHtml, /class="home-nav"|class="app-footer/);

  const testingLightResponse = await fetch(`${baseUrl}/testing-light`, { redirect: 'manual' });
  assert.equal(testingLightResponse.status, 200);
  assert.match(testingLightResponse.headers.get('content-type') || '', /text\/html/);
  const testingLightHtml = await testingLightResponse.text();
  assert.match(testingLightHtml, /<title>Applictus Light Experimental Interface<\/title>/);
  assert.match(testingLightHtml, /<meta name="robots" content="noindex, nofollow" \/>/);
  assert.match(testingLightHtml, /id="testing-cosmos"/);
  assert.match(testingLightHtml, /getContext\('webgl'/);
  assert.match(testingLightHtml, /color-scheme: light/);
  assert.match(testingLightHtml, /#f4f8ff/);
  assert.match(testingLightHtml, /#eaf3ff/);
  assert.match(testingLightHtml, /#dcebff/);
  assert.match(testingLightHtml, /<nav class="testing-nav-actions" aria-label="Public pages">/);
  assert.match(testingLightHtml, /testing-brand-lockup/);
  assert.match(testingLightHtml, /<span aria-hidden="true">pplictus<\/span>/);
  assert.match(testingLightHtml, /Application updates/);
  assert.match(testingLightHtml, /Inbox to timeline/);
  assert.match(testingLightHtml, /Application timeline/);
  assert.match(testingLightHtml, /Application activity/);
  assert.match(testingLightHtml, /Tracks emails from all job platforms/);
  assert.match(testingLightHtml, /data-platform-track/);
  assert.match(testingLightHtml, /rgba\(255, 255, 255, 0\.78\)/);
  assert.doesNotMatch(testingLightHtml, /#030712|#02030a|Privacy first|Hidden experiment/i);
  assert.doesNotMatch(testingLightHtml, /class="home-nav"|class="app-footer/);

  for (const path of blogPaths) {
    const response = await fetch(`${baseUrl}${path}`, { redirect: 'manual' });
    assert.equal(response.status, 200, `${path} should load directly`);
    assert.match(response.headers.get('content-type') || '', /text\/html/);
    const html = await response.text();
    assert.match(html, /<body class="site">/);
    assert.doesNotMatch(html, /name="robots" content="[^"]*noindex/);
    assertSocialPreviewImage(html, path);
  }

  for (const path of publicPaths) {
    const response = await fetch(`${baseUrl}${path}`, { redirect: 'manual' });
    assert.equal(response.status, 200, `${path} should load for Google tag verification`);
    const csp = response.headers.get('content-security-policy') || '';
    assert.match(csp, /script-src[^;]*https:\/\/www\.googletagmanager\.com/);
    assert.match(csp, /script-src[^;]*'unsafe-inline'/);
    assert.match(csp, /connect-src[^;]*https:\/\/www\.googletagmanager\.com/);
    // Only the setup walkthrough's embed host may be framed.
    assert.match(csp, /; frame-src 'self' https:\/\/www\.youtube-nocookie\.com;/);
    const html = await response.text();
    if (untaggedPaths.includes(path)) assertNoGoogleAdsTag(html, path);
    else assertGoogleAdsTag(html, path);
    assertPublicNavigation(html, path);
    assertSocialPreviewImage(html, path);
  }

  const appHtml = await (await fetch(`${baseUrl}/app`)).text();
  assert.match(appHtml, /id="app"/);
  assertNoGoogleAdsTag(appHtml, '/app');

  const legacyFreeTrackerResponse = await fetch(`${baseUrl}/free-job-application-tracker`, {
    redirect: 'manual'
  });
  assert.equal(legacyFreeTrackerResponse.status, 301);
  assert.equal(
    legacyFreeTrackerResponse.headers.get('location'),
    '/blog/best-free-job-application-trackers-2026'
  );

  for (const unknown of ['/no-such-page', '/blog/no-such-guide', '/privacy/more']) {
    const response = await fetch(baseUrl + unknown, { redirect: 'manual' });
    assert.equal(response.status, 404, `${unknown} should not exist`);
    assert.match(await response.text(), /<title>Page not found \| Applictus<\/title>/);
  }
  // The API keeps its own answer for unknown paths.
  const unknownApi = await fetch(`${baseUrl}/api/no-such-endpoint`);
  assert.equal(unknownApi.status, 404);
  assert.doesNotMatch(await unknownApi.text(), /Page not found/);

  for (const [from, to] of REDIRECTS) {
    const response = await fetch(baseUrl + from, { redirect: 'manual' });
    assert.equal(response.status, 301, `${from} should redirect permanently`);
    assert.equal(response.headers.get('location'), to);
    const target = await fetch(baseUrl + to, { redirect: 'manual' });
    assert.equal(target.status, 200, `${from} should reach ${to} in one step`);
  }
});

test('vercel answers the same redirects as the local server, before any page route', () => {
  const { routes } = JSON.parse(fs.readFileSync(path.join(rootDir, 'vercel.json'), 'utf8'));
  // The first route whose pattern matches the whole path wins.
  const resolve = (url) => {
    for (const route of routes) {
      const match = route.src && url.match(new RegExp(`^${route.src}$`));
      if (match) return { ...route, location: route.headers?.Location.replace(/\$(\d)/g, (_, group) => match[group]) };
    }
    return null;
  };
  for (const [from, to] of REDIRECTS) {
    assert.equal(resolve(from).status, 301, `${from} should redirect permanently`);
    assert.equal(resolve(from).location, to);
    assert.equal(resolve(to).status, undefined, `${to} should not redirect again`);
  }
  assert.equal(resolve('/blog').dest, '/blog/index.html');
  assert.equal(resolve('/blog/interview-tracker').dest, '/blog/$1/index.html');
  assert.equal(resolve('/').dest, '/index.html');
  for (const name of ['privacy', 'terms', 'contact']) assert.equal(resolve(`/${name}`).dest, `/${name}/index.html`);
  assert.equal(resolve('/app').dest, '/app/index.html');
  assert.equal(resolve('/api/auth/google/callback').dest, '/api/[...path].js');
  // Files are looked up before the last route, which is the only one that answers 404.
  assert.deepEqual(routes.at(-2), { handle: 'filesystem' });
  assert.deepEqual(resolve('/no-such-page'), { src: '/(.*)', status: 404, dest: '/404.html', location: undefined });
});

test('the app never loads the Google Ads tag, signed in or out', () => {
  for (const file of ['web/index.html', 'web/app/index.html', 'public/app/index.html', 'web/app.js', 'public/app.js', 'public/analytics.js']) {
    assertNoGoogleAdsTag(fs.readFileSync(path.join(rootDir, file), 'utf8'), file);
  }
});
