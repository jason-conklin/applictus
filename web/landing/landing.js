import { initDemo } from './demo.js';
import { initHeroFlow } from './hero-flow.js';
import { initMarquee } from './marquee.js';
import { EASE_OUT, onceVisible, reducedMotion } from './motion.js';
import { initPrivacy } from './privacy.js';
import { initRoutes } from './routes.js';
import { initVideo } from './video.js';

// The bar is dark over the dark sections and light over the light ones, judged on a one-pixel line
// through its middle. Where a light and a dark section meet on that line, light wins.
function initNavColour() {
  const nav = document.querySelector('[data-nav]');
  const sections = document.querySelectorAll('main > section');
  const behind = new Set();
  let observer = null;
  let height = 0;
  function watchSections() {
    if (window.innerHeight === height) return;
    height = window.innerHeight;
    observer?.disconnect();
    behind.clear();
    observer = new IntersectionObserver(
      (entries) => {
        entries.forEach(({ target, isIntersecting }) => behind[isIntersecting ? 'add' : 'delete'](target));
        if (behind.size) nav.classList.toggle('is-light', [...behind].some((section) => !section.hasAttribute('data-dark')));
      },
      { rootMargin: `-44px 0px ${45 - height}px 0px` }
    );
    sections.forEach((section) => observer.observe(section));
  }
  window.addEventListener('resize', watchSections);
  return watchSections;
}

// <details> already works without this; it only adds a height transition.
function initFaq() {
  const list = document.querySelector('[data-faq]');
  if (!list) return;
  const items = [...list.querySelectorAll('details')];
  const running = new WeakMap();

  function slide(item, open) {
    const answer = item.querySelector('.home-faq-answer');
    const from = item.open ? answer.offsetHeight : 0;
    running.get(item)?.cancel();
    item.classList.toggle('is-closing', !open);
    if (open) item.open = true;
    const animation = answer.animate(
      [{ height: `${from}px` }, { height: open ? `${answer.scrollHeight}px` : '0px' }],
      { duration: 300, easing: EASE_OUT }
    );
    running.set(item, animation);
    animation.onfinish = () => {
      running.delete(item);
      item.classList.remove('is-closing');
      if (!open) item.open = false;
    };
  }

  list.addEventListener('click', (event) => {
    const item = event.target.closest('summary')?.parentElement;
    if (!item || reducedMotion.matches) return;
    event.preventDefault();
    const open = !item.open || item.classList.contains('is-closing');
    items.forEach((other) => {
      // The shared name would snap siblings shut, so close them with the same transition.
      other.removeAttribute('name');
      if (open && other !== item && other.open) slide(other, false);
    });
    slide(item, open);
  });
}

function initReveals() {
  document.querySelectorAll('[data-inview]').forEach((el) => {
    onceVisible(el, () => el.classList.add('is-in'), 0.25);
  });
}

/**
 * Runs the parts that measure the page after it has painted, one task each, so a slow phone shows the page
 * first and stays responsive. The timer covers a tab opened in the background, which does not paint.
 */
function afterPaint(steps) {
  let begun = false;
  const next = () => {
    const step = steps.shift();
    if (!step) return;
    step();
    setTimeout(next);
  };
  const begin = () => {
    if (begun) return;
    begun = true;
    next();
  };
  requestAnimationFrame(() => setTimeout(begin));
  setTimeout(begin, 200);
}

document.documentElement.classList.replace('no-js', 'js');
const watchSections = initNavColour();
initVideo();
initFaq();
initReveals();
afterPaint([
  () => {
    initHeroFlow();
    document.documentElement.classList.add('flow-ready');
  },
  initRoutes,
  watchSections,
  initMarquee,
  initDemo,
  initPrivacy
]);
