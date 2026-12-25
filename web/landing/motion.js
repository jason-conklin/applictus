// Small helpers shared by the landing page modules.
const REDUCED = '(prefers-reduced-motion: reduce)';
export const reducedMotion = window.matchMedia(REDUCED);
// Chrome drops the change event on a query whose `matches` was read first, which the animation
// loops do every frame, so changes are heard on a query of their own.
const preference = window.matchMedia(REDUCED);
export const onMotionPreference = (callback) => preference.addEventListener('change', callback);
export const EASE_OUT = 'cubic-bezier(0.22, 1, 0.36, 1)';
export const STATUS_COLORS = {
  applied: 'var(--st-applied)',
  interview: 'var(--st-interview)',
  offer: 'var(--st-offer)',
  rejected: 'var(--st-rejected)'
};

const SVG_NS = 'http://www.w3.org/2000/svg';
// Horizontal distance covered per vertical pixel at the logo's 24-degree lean.
const LEAN = Math.tan((24 * Math.PI) / 180);

export function svgEl(name, attributes) {
  const el = document.createElementNS(SVG_NS, name);
  Object.entries(attributes).forEach(([key, value]) => el.setAttribute(key, value));
  return el;
}

/**
 * Flat, then a run at the logo's angle, then flat again, with soft corners. `bend` is where the run starts (0-1),
 * and `flat` is how much stays flat at both ends when there is little room.
 */
export function leaningPath(x1, y1, x2, y2, bend = 0.5, flat = 0) {
  const rise = y2 - y1;
  const room = x2 - x1 - 2 * flat;
  const run = Math.min(Math.abs(rise) * LEAN, room);
  const start = x1 + flat + (room - run) * bend;
  const end = start + run;
  const length = Math.hypot(run, rise);
  if (length < 1) return `M${x1} ${y1}H${x2}`;
  const r = Math.min(14, length / 2, start - x1, x2 - end);
  const dx = (run / length) * r;
  const dy = (rise / length) * r;
  return `M${x1} ${y1}H${start - r}Q${start} ${y1} ${start + dx} ${y1 + dy}L${end - dx} ${y2 - dy}Q${end} ${y2} ${end + r} ${y2}H${x2}`;
}

/** A stroke that runs along a wire once: a wide faint one under a thin bright one, reused every time. */
export function createPulse(svg) {
  const strokes = ['pulse pulse--glow', 'pulse'].map((name) => svgEl('path', { class: name }));
  svg.append(...strokes);
  return (wire, color, duration) => {
    strokes.forEach((stroke) => {
      stroke.setAttribute('d', wire.getAttribute('d'));
      stroke.style.stroke = color;
      const length = stroke.getTotalLength();
      const dash = Math.min(54, length * 0.5);
      stroke.style.strokeDasharray = `${dash} ${length + dash}`;
      stroke.animate(
        [
          { strokeDashoffset: dash, opacity: 0 },
          { strokeDashoffset: dash * 0.4, opacity: 1, offset: 0.12 },
          { strokeDashoffset: dash * 0.6 - length, opacity: 1, offset: 0.9 },
          { strokeDashoffset: -length, opacity: 0 }
        ],
        { duration, easing: 'cubic-bezier(0.45, 0, 0.35, 1)' }
      );
    });
  };
}

/** Element box relative to a positioned ancestor. */
export function boxWithin(el, rootRect) {
  const r = el.getBoundingClientRect();
  return {
    left: r.left - rootRect.left,
    right: r.right - rootRect.left,
    top: r.top - rootRect.top,
    bottom: r.bottom - rootRect.top,
    midX: r.left + r.width / 2 - rootRect.left,
    midY: r.top + r.height / 2 - rootRect.top
  };
}

/** Sends one leaning band of colour across an element, then removes it. */
export function sweep(el, status) {
  if (reducedMotion.matches) return;
  const band = document.createElement('i');
  band.className = 'sweep';
  band.setAttribute('aria-hidden', 'true');
  band.style.setProperty('--c', STATUS_COLORS[status]);
  el.prepend(band);
  const distance = el.clientWidth * 1.7;
  band
    .animate(
      [
        { transform: 'translateX(0) skewX(-24deg)', opacity: 0.55 },
        { transform: `translateX(${distance}px) skewX(-24deg)`, opacity: 0.15 }
      ],
      { duration: 800, easing: 'cubic-bezier(0.4, 0, 0.2, 1)' }
    )
    .finished.catch(() => {})
    .then(() => band.remove());
}

export function setPill(host, status, label) {
  const pill = document.createElement('span');
  pill.className = `pill pill--${status}`;
  pill.textContent = label;
  host.replaceChildren(pill);
  return pill;
}

/** Calls back once, the first time the element is meaningfully on screen. */
export function onceVisible(el, callback, threshold = 0.3) {
  const observer = new IntersectionObserver(
    (entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      callback();
    },
    { threshold }
  );
  observer.observe(el);
}

/** One timer at a time, which can be held and carried on from where it stopped. */
function createClock() {
  let timer = 0;
  let left = 0;
  let since = 0;
  let done = null;
  let running = false;
  const begin = () => {
    since = performance.now();
    timer = setTimeout(() => {
      const resolve = done;
      done = null;
      resolve();
    }, left);
  };
  return {
    wait(ms) {
      left = ms;
      return new Promise((resolve) => {
        done = resolve;
        if (running) begin();
      });
    },
    start() {
      running = true;
      if (done) begin();
    },
    stop() {
      running = false;
      clearTimeout(timer);
      left = Math.max(0, left - (performance.now() - since));
    }
  };
}

/**
 * Runs an endless figure only while it can be seen. Offscreen or in a hidden tab, its timer and
 * every animation inside it are held in place and carry on later. With reduced motion it settles into its still state.
 */
export function playWhileSeen(root, watched, { loop, settle }) {
  const clock = createClock();
  let started = false;
  let running = false;
  let visible = false;

  function update() {
    const reduced = reducedMotion.matches;
    root.classList.toggle('is-static', reduced);
    if (reduced && started) settle();
    const animations = root.getAnimations({ subtree: true });
    // With reduced motion everything settles at once, including anything that was held mid-way.
    if (reduced) animations.forEach((animation) => animation.finish());
    const next = visible && !document.hidden && !reduced;
    if (next === running) return;
    running = next;
    if (running) {
      animations.filter((animation) => animation.playState === 'paused').forEach((animation) => animation.play());
      clock.start();
      if (!started) {
        started = true;
        loop(clock);
      }
    } else {
      clock.stop();
      // Transitions run out by themselves. Holding one would leave a control half-way to its new state.
      animations.filter((animation) => animation.playState === 'running' && !(animation instanceof CSSTransition)).forEach((animation) => animation.pause());
    }
  }

  new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    update();
  }).observe(watched);
  document.addEventListener('visibilitychange', update);
  onMotionPreference(update);
  update();
}
