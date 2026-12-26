const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const rootDir = path.join(__dirname, '..', '..');
const HOME_TITLE = 'Applictus | Automatic Job Application Tracker';
const HOME_SOCIAL_DESCRIPTION =
  'Automatically track job applications, interviews, offers, and rejections from job-related emails.';
const HOME_SOCIAL_IMAGE = 'https://applictus.com/applictus-banner.png';
const HOME_URL = 'https://applictus.com/';

function readProjectFile(relativePath) {
  return fs.readFileSync(path.join(rootDir, relativePath), 'utf8');
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function assertMetaTag(html, attrName, attrValue, content) {
  assert.match(
    html,
    new RegExp(
      `<meta\\s+${attrName}="${escapeRegExp(attrValue)}"\\s+content="${escapeRegExp(content)}"\\s*\\/>`
    )
  );
}

function assertHomepageSocialMetadata(html) {
  assert.match(html, new RegExp(`<title>${escapeRegExp(HOME_TITLE)}<\\/title>`));
  assertMetaTag(html, 'name', 'description', HOME_SOCIAL_DESCRIPTION);
  assert.match(html, new RegExp(`<link rel="canonical" href="${escapeRegExp(HOME_URL)}" \\/>`));
  assertMetaTag(html, 'property', 'og:title', HOME_TITLE);
  assertMetaTag(html, 'property', 'og:description', HOME_SOCIAL_DESCRIPTION);
  assertMetaTag(html, 'property', 'og:image', HOME_SOCIAL_IMAGE);
  assertMetaTag(html, 'property', 'og:url', HOME_URL);
  assertMetaTag(html, 'property', 'og:type', 'website');
  assertMetaTag(html, 'name', 'twitter:card', 'summary_large_image');
  assertMetaTag(html, 'name', 'twitter:title', HOME_TITLE);
  assertMetaTag(html, 'name', 'twitter:description', HOME_SOCIAL_DESCRIPTION);
  assertMetaTag(html, 'name', 'twitter:image', HOME_SOCIAL_IMAGE);
  assert.equal((html.match(/property="og:image"/g) || []).length, 1);
  assert.equal((html.match(/name="twitter:image"/g) || []).length, 1);
}

// One bar on every public page.
function publicNavigation(html) {
  const bars = html.match(/<header class="home-nav[\s\S]*?<\/header>/g) || [];
  assert.equal(bars.length, 1);
  return bars[0].replace(/href="\/#/g, 'href="#');
}

function assertTopNavigation(html) {
  const nav = publicNavigation(html);
  const [sections, actions] = ['sections', 'actions'].map(
    (side) => nav.match(new RegExp(`<div class="home-nav-${side}">([\\s\\S]*?)<\\/div>`))[1]
  );
  assert.deepEqual(
    [...sections.matchAll(/>([^<>]+)<\/a>/g)].map((match) => match[1]),
    ['How it works', 'Setup', 'FAQ']
  );
  assert.match(actions, /^\s*<a class="home-link" href="\/blog">Blog<\/a>\s*<a class="btn btn--secondary btn--sm" href="\/app">Login<\/a>\s*<a class="btn btn--primary btn--sm" href="\/app">Sign up<\/a>\s*$/);
  assert.doesNotMatch(nav, /href="\/privacy"|href="\/terms"|href="\/about"/);
}

function extractFooterLinks(html) {
  return html.match(/<nav class="app-footer-links"[^>]*>([\s\S]*?)<\/nav>/)?.[1] || '';
}

function assertTrimmedFooterLinks(html) {
  const footer = extractFooterLinks(html);
  assert.match(footer, /<a class="app-footer-link" href="\/contact">contact<\/a>/i);
  assert.match(footer, /<a class="app-footer-link" href="\/privacy">privacy<\/a>/i);
  assert.match(footer, /<a class="app-footer-link" href="\/terms">terms<\/a>/i);
  assert.doesNotMatch(footer, /FREE TRACKERS|href="\/about"/);
}

function assertPlatformCarousel(html) {
  const platformLogos = [
    ['/landing/img/linkedin.webp', 'LinkedIn', 360, 90],
    ['/landing/img/indeed.webp', 'Indeed', 359, 96],
    ['/landing/img/workday.webp', 'Workday', 240, 96],
    ['/landing/img/greenhouse.webp', 'Greenhouse', 360, 81],
    ['/landing/img/glassdoor.webp', 'Glassdoor', 360, 71],
    ['/landing/img/ziprecruiter.webp', 'ZipRecruiter', 360, 79],
    ['/landing/img/monster.webp', 'Monster', 360, 60],
    ['/landing/img/dice.webp', 'Dice', 191, 96],
    ['/landing/img/builtin.webp', 'Built In', 222, 96],
    ['/landing/img/showbizjobs.webp', 'ShowbizJobs', 189, 96]
  ];
  const groups = [...html.matchAll(/<div class="home-hero-platforms__group"[^>]*>([\s\S]*?)<\/div>/g)].map(
    (match) => match[1]
  );
  assert.equal(groups.length, 2);
  for (const [src, alt, width, height] of platformLogos) {
    assert.ok(fs.existsSync(path.join(rootDir, 'public', src.slice(1))));
    assert.match(
      groups[0],
      new RegExp(`src="${src}" alt="${alt}" width="${width}" height="${height}" loading="lazy"`)
    );
    assert.match(
      groups[1],
      new RegExp(`src="${src}" alt="" width="${width}" height="${height}" loading="lazy"`)
    );
  }
  assert.match(html, /Not affiliated with or endorsed by them\./);
}

function assertLandingFilesInSync() {
  const sourceDir = path.join(rootDir, 'web', 'landing');
  const files = fs.readdirSync(sourceDir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
  assert.ok(files.length > 0);
  for (const entry of files) {
    const file = path.join(entry.parentPath || entry.path, entry.name);
    const published = path.join(rootDir, 'public', 'landing', path.relative(sourceDir, file));
    assert.ok(fs.readFileSync(file).equals(fs.readFileSync(published)), `${entry.name} differs between web and public`);
  }
}

// Each section has a heading, and the table of contents links to every one of them, in both of its forms.
function assertLegalPage(html, title, [month, label], headings) {
  assert.deepEqual(html.match(/<h1>.*?<\/h1>/g), [`<h1>${title}</h1>`]);
  assert.ok(html.includes(`Last updated: <time datetime="${month}">${label}</time>`));
  const prose = html.split('<div class="prose">')[1].split('</article>')[0];
  const sections = [...prose.matchAll(/<h2 id="([^"]+)">([^<]+)<\/h2>/g)].map(([, id, text]) => ({ id, text }));
  assert.deepEqual(sections.map((section) => section.text), headings);
  assert.equal(new Set(sections.map((section) => section.id)).size, sections.length);
  for (const { id, text } of sections) assert.equal(html.split(`<li><a href="#${id}">${text}</a></li>`).length, 3);
}

function assertPrivacyPolicy(privacy) {
  assert.match(privacy, /user-controlled forwarding, secure sign-in, and transparent job application tracking/);
  assert.match(privacy, /No full inbox access required/);
  assert.match(privacy, /User-controlled forwarding/);
  assert.match(privacy, /Data stays tied to your account/);
  assertLegalPage(privacy, 'Privacy Policy', ['2026-12-24', 'December 24, 2026'], [
    'Overview',
    'How Applictus receives job emails',
    'Information we collect',
    'How we use information',
    'What we do not do',
    'Site analytics',
    'Google Ads',
    'Cookies and browser storage',
    'Google sign-in and limited permissions',
    'Data retention and deletion',
    'Security',
    'Third-party services',
    'Your controls',
    'Contact'
  ]);
  assert.match(privacy, /standard product workflow is forwarding-based/);
  assert.match(privacy, /the full content of every email sent to your Applictus address/);
  assert.match(privacy, /such as company, role, status, timeline events, confidence, and explanation metadata/);
  // The policy has to match what the site does: full emails are stored, visits are recorded, and pages load the Google Ads tag.
  assert.match(privacy, /We store these emails and use them to detect job updates/);
  assert.match(privacy, /A random visitor ID and a random session ID/);
  assert.match(privacy, /this activity is linked to your account/);
  assert.match(privacy, /do not send it to Google Ads or other advertising providers/);
  assert.match(privacy, /It does not delete the original forwarded emails, which stay stored until you ask us to delete them/);
  assert.match(privacy, /<strong>Deleting your account<\/strong> is handled by hand, on request/);
  assert.match(privacy, /tell us if you also want your stored emails deleted/);
  assert.match(privacy, /use the Google Ads tag to measure visits that come from our ads/);
  assert.match(privacy, /It does not run on the Contact page, the sign-in and sign-up pages, or anywhere in your account/);
  assert.match(privacy, /We do not use forwarded email content or job application data for advertising/);
  assert.doesNotMatch(privacy, /Limited message content|do not use user data for advertising/);
  assert.match(privacy, /We do not require full Gmail inbox access for standard tracking/);
  assert.match(privacy, /We do not access non-forwarded emails in the standard forwarding workflow/);
  assert.match(privacy, /A separate legacy, admin, or internal mode may use Gmail read-only access/);
  assert.match(privacy, /That mode is not the standard user workflow/);
  assert.doesNotMatch(privacy, /Last updated: Feb 2026|Gmail Read.?Only Access|permitted read.?only mailbox access|disconnect Gmail|stops reading/);
}

function assertTermsOfService(terms) {
  assert.match(terms, /These terms explain how Applictus works, what users are responsible for, and how we provide the service/);
  assert.match(terms, /User-controlled forwarding/);
  assert.match(terms, /Secure account access/);
  assert.match(terms, /Best-effort application tracking/);
  assertLegalPage(terms, 'Terms of Service', ['2026-06', 'June 2026'], [
    'Overview',
    'How Applictus Works',
    'Account Responsibilities',
    'Subscription Plans and Billing',
    'Acceptable Use',
    'Application Tracking Accuracy',
    'Service Availability',
    'Termination',
    'Changes to These Terms',
    'Contact'
  ]);
  assert.match(terms, /standard Applictus workflow uses user-controlled email forwarding/);
  assert.match(terms, /Applictus processes forwarded job-related emails to organize applications, interviews, offers, rejections, assessments, and hiring updates/);
  assert.match(terms, /Google sign-in is used for authentication/);
  assert.match(terms, /A separate legacy, admin, or internal mode may support Gmail read-only access/);
  assert.match(terms, /That mode is not the default user workflow/);
  assert.match(terms, /Applictus may offer a free plan and paid plans/);
  assert.match(terms, /Paid plan billing is handled through Stripe/);
  assert.match(terms, /Classification is best-effort and may not always be perfect/);
  assert.match(terms, /Applictus should not be your sole source of truth for employment opportunities/);
  assert.doesNotMatch(terms, /Last updated: Feb 2026|Gmail Connection \(Optional\)|Connecting Gmail is optional|uses <strong>read.?only<\/strong> access|disconnect Gmail/);
}

test('landing page metadata and FAQ content are SEO-ready', () => {
  const sourceHtml = readProjectFile('web/home.html');
  const publicHtml = readProjectFile('public/index.html');
  const appShellHtml = readProjectFile('web/index.html');
  const webAppShellHtml = readProjectFile('web/app/index.html');
  const publicAppShellHtml = readProjectFile('public/app/index.html');
  const sourceCss = readProjectFile('web/styles.css');
  const publicCss = readProjectFile('public/styles.css');
  const landingCss = readProjectFile('web/landing/landing.css');

  assert.equal(publicHtml, sourceHtml);
  assert.equal(publicCss, sourceCss);
  assertLandingFilesInSync();
  assertHomepageSocialMetadata(sourceHtml);
  assert.ok(fs.existsSync(path.join(rootDir, 'public', 'applictus-banner.png')));
  assertTopNavigation(sourceHtml);
  assertTrimmedFooterLinks(sourceHtml);
  assertPlatformCarousel(sourceHtml);
  assert.equal((sourceHtml.match(/<h1[\s>]/g) || []).length, 1);
  assert.match(sourceHtml, /<h1 id="hero-title">Simplify your job search <span>with automatic tracking\.<\/span><\/h1>/);
  // The intro still builds the logo from its six frames.
  for (let frame = 1; frame <= 6; frame += 1) {
    assert.match(sourceHtml, new RegExp(`mark-frame--${frame}" src="/applictus-animation-frame${frame}\\.png"`));
  }
  // The hero loop shows these four emails in this order, each beside the record it updates.
  const flowMails = [...sourceHtml.matchAll(/data-flow-mail="(\w+)">[\s\S]*?<b>([^<]+)<\/b><small>([^<]+)<\/small>/g)].map((match) => match.slice(1));
  assert.deepEqual(flowMails, [
    ['applied', 'Thanks for applying', 'Northfield Supply'],
    ['interview', 'Interview availability', 'Halden Labs'],
    ['offer', 'Your offer letter', 'Corvid Health'],
    ['rejected', 'Application update', 'Pinemark Studio']
  ]);
  const flowRows = [...sourceHtml.matchAll(/data-flow-row="(\w+)"><b>([^<]+)<\/b>[\s\S]*?<span class="pill pill--(\w+)">([^<]+)<\/span>/g)].map((match) => match.slice(1));
  assert.deepEqual(flowRows, [
    ['applied', 'Northfield Supply', 'applied', 'Applied'],
    ['interview', 'Halden Labs', 'interview', 'Interview requested'],
    ['offer', 'Corvid Health', 'offer', 'Offer received'],
    ['rejected', 'Pinemark Studio', 'rejected', 'Rejected']
  ]);
  // The hero is the headline, the product, two buttons and the platforms. Everything in it runs by itself
  // and nothing on the page pauses it. Out of view, in a hidden tab or with reduced motion it rests.
  const heroSection = sourceHtml.slice(sourceHtml.indexOf('<section class="hero"'), sourceHtml.indexOf('<section class="demo"'));
  const heroParts = ['id="hero-title"', 'data-flow ', 'class="cta-row"', 'id="platforms-title"', 'data-marquee>', 'Not affiliated with'];
  const heroOrder = heroParts.map((part) => heroSection.indexOf(part));
  assert.ok(heroOrder.every((at, i) => at > (heroOrder[i - 1] ?? 0)), heroOrder.join());
  assert.match(heroSection, /href="\/app">Start tracking your applications<\/a>\s*<a [^>]*href="#how">See how it works</);
  assert.match(heroSection, />Tracks application emails from the platforms you already use<\/h2>/);
  assert.doesNotMatch(heroSection, /Forward your job emails|50 job emails/);
  assert.doesNotMatch(heroSection, /<button/);
  assert.doesNotMatch(sourceHtml + landingCss, /motion-control|flow-control|vault-control|Pause (?:motion|animation)/);
  assert.match(readProjectFile('web/landing/motion.js'), /visible && !document\.hidden && !reduced/);
  // What the hero no longer says is still answered further down.
  assert.match(sourceHtml, /It covers 50 tracked updates a month/);
  assert.match(sourceHtml, /without access to your Gmail inbox/);
  assert.doesNotMatch(sourceHtml, /Skip animation|Replay|Restart/);
  // The background is lines drawn by routes.js around the content, so the page ships no artwork for it and
  // is complete without it.
  assert.doesNotMatch(sourceHtml + landingCss, /mail-[\w-]+\.webp/);
  assert.doesNotMatch(sourceHtml, /<canvas|rel="preload" as="image"/);
  const routes = readProjectFile('web/landing/routes.js');
  for (const selector of ['.hero', '.demo', '.setup', '.records', '.privacy', '.faq', '.closing']) {
    assert.match(routes, new RegExp(`'\\${selector}', '(light|dark)'`));
  }
  assert.match(routes, /aria-hidden/);
  assert.match(landingCss, /\.routes \{[^}]*pointer-events: none/);
  assert.match(sourceHtml, /href="\/landing\/landing\.css/);
  assert.doesNotMatch(sourceHtml, /href="\/styles\.css/);
  // The email demo: company, role and status are each marked in the email, named in the key, joined by a wire of the
  // same colour and shown in the record. Company and role never borrow a status colour.
  const demoSection = sourceHtml.slice(sourceHtml.indexOf('id="how"'), sourceHtml.indexOf('id="setup"'));
  const demoScript = readProjectFile('web/landing/demo.js');
  const statusColors = [...landingCss.matchAll(/--st-\w+: (#\w+)/g)].map((match) => match[1]);
  for (const [field, name] of [['company', 'Company'], ['role', 'Role'], ['status', 'Status']]) {
    assert.match(demoSection, new RegExp(`<mark data-f="${field}">`));
    assert.match(demoSection, new RegExp(`<li data-f="${field}">${name}</li>`));
    assert.match(demoSection, new RegExp(`data-field="${field}" data-f="${field}"`));
    const [, color] = landingCss.match(new RegExp(`\\[data-f='${field}'\\] \\{ --f: ([^;]+);`));
    if (field === 'status') assert.equal(color, 'var(--c)');
    else assert.ok(!statusColors.includes(color), `${field} has its own colour`);
  }
  assert.match(landingCss, /\.demo-wires path \{[^}]*stroke: var\(--f\)/);
  assert.equal((demoScript.match(/\$\{status\('/g) || []).length, 4);

  // The setup video: one link holding the thumbnail, its title and its length. The play symbol is part of the image.
  const videoCard = sourceHtml.match(/<a class="video-card"[\s\S]*?<\/a>/)[0];
  assert.match(videoCard, /href="https:\/\/youtu\.be\/T3BOqdSZAxw[^"]*"[^>]*data-setup-video-open/);
  assert.match(videoCard, /<b>Watch the setup walkthrough<\/b><small>1 min 52 sec<\/small>/);
  assert.match(videoCard, /<img [^>]*alt="" width="1672" height="941" loading="lazy" decoding="async"/);
  assert.doesNotMatch(videoCard, /<svg|<button|\.png/);
  const thumbnails = new Set(videoCard.match(/\/landing\/img\/[\w-]+\.webp/g));
  assert.equal(thumbnails.size, 3);
  for (const src of thumbnails) {
    assert.ok(fs.statSync(path.join(rootDir, 'public', src)).size < 100 * 1024, `${src} is under 100 KB`);
  }

  // Claims the product does not support.
  assert.doesNotMatch(sourceHtml, /real-time|all job platforms|Works with Gmail automatically|Scanning inbox/i);

  // Privacy: the headline, the exact limits of the claim, and a rule that works as a switch.
  const privacySection = sourceHtml.slice(sourceHtml.indexOf('id="privacy-model"'), sourceHtml.indexOf('id="faq"'));
  for (const text of [
    'Your inbox stays&nbsp;yours.',
    'Applictus receives the emails you forward, without access to your Gmail inbox.',
    'Signing in with Google shares your basic profile and email address, nothing more.',
    'Your email provider forwards what matches. We store those emails, including their content, to build your timeline.',
    'Turn the rule off in your email settings and nothing further arrives.',
    'Sample data'
  ]) {
    assert.ok(privacySection.includes(text), text);
  }
  assert.match(privacySection, /role="switch" aria-checked="true" data-vault-gate/);
  assert.match(privacySection, /aria-live="polite" data-vault-note/);
  assert.deepEqual([...privacySection.matchAll(/class="vault-mail__fate">([^<]+)</g)].map((match) => match[1]), ['Forwarded', 'Stays here', 'Forwarded', 'Stays here']);

  const permissionsIndex = sourceHtml.indexOf('Your inbox stays&nbsp;yours.');
  const faqIndex = sourceHtml.indexOf('Frequently asked questions');
  const ctaIndex = sourceHtml.indexOf('Spend your time on the interview, not the spreadsheet.');
  assert.ok(permissionsIndex > -1);
  assert.ok(faqIndex > permissionsIndex);
  assert.ok(ctaIndex > faqIndex);

  const faqItemCount = (sourceHtml.match(/class="home-faq-item"/g) || []).length;
  assert.equal(faqItemCount, 7);
  for (const question of [
    'Does Applictus have access to my Gmail inbox?',
    'What happens to the emails I forward?',
    'What job boards does Applictus support?',
    'How does Applictus track my applications?',
    'Can Applictus detect interview requests?',
    'Can I stop forwarding emails anytime?',
    'Is Applictus free?'
  ]) {
    assert.match(sourceHtml, new RegExp(question.replace(/[?]/g, '\\?')));
  }
  assert.match(
    sourceHtml,
    /Applictus offers a free plan so you can start organizing your job search without paying upfront\./
  );

  assert.match(landingCss, /\.home-panel-faq/);
  assert.match(landingCss, /\.home-faq-layout/);
  assert.match(landingCss, /prefers-reduced-motion: reduce/);

  for (const shellHtml of [appShellHtml, webAppShellHtml, publicAppShellHtml]) {
    assertTrimmedFooterLinks(shellHtml);
    // The public pages are files of their own: the shell holds only the app.
    assert.doesNotMatch(shellHtml, /(?:about|privacy|terms|contact)-view|about-banner|profile-badge|class="home-nav|href="\/about"/);
    const views = [...shellHtml.matchAll(/<section\b[^>]*id="([\w-]+)-view"/g)].map((match) => match[1]);
    for (const view of ['auth', 'dashboard', 'account', 'archive']) assert.ok(views.includes(view), `${view} is missing`);
  }

  for (const name of ['privacy', 'terms', 'contact']) {
    const html = readProjectFile(`web/${name}/index.html`);
    assert.equal(readProjectFile(`public/${name}/index.html`), html);
    assert.equal(publicNavigation(html), publicNavigation(sourceHtml));
    assertTrimmedFooterLinks(html);
  }
  assertPrivacyPolicy(readProjectFile('web/privacy/index.html'));
  assertTermsOfService(readProjectFile('web/terms/index.html'));

  assert.doesNotMatch(sourceCss, /\.about-|\.privacy-|\.legal|\.profile-badge|\.blog-|\.home-nav/);
  for (const file of ['about-page-banner.png', 'jason.png', 'shane.png']) {
    assert.equal(fs.existsSync(path.join(rootDir, 'public', file)), false);
  }
  const appJs = readProjectFile('web/app.js');
  assert.equal(readProjectFile('public/app.js'), appJs);
  assert.doesNotMatch(appJs, /(?:about|privacy|terms|contact)-view|'\/about'|\/api\/contact/);
});
