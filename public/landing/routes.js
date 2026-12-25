// The background of the whole page: one bundle of lines that carries records from section to section.
// Four lines bring email to the hero, pass through the product and leave it as four lanes, one per status.
// The lanes run down the margins, cross between sections and end in filed records. On small screens they share
// one line in the left margin.
// Everything is SVG. The lines are drawn once per layout, and the signals on them only move while in view.
import { STATUS_COLORS, onMotionPreference, reducedMotion, svgEl } from './motion.js';

const LEAN = Math.tan((24 * Math.PI) / 180); // The angle of the logo.
const SPEED = 190; // px per second, the same everywhere
const TAIL = 120;
const EVERY = 3.52; // Seconds between records, as in the hero loop.
const DOT_STEP = 24;
const LANES = ['applied', 'interview', 'offer', 'rejected'];

/* ---------- Geometry ---------- */

/** Moves a polyline sideways by `d`, keeping it parallel through every corner. */
function offset(points, d) {
  const unit = (a, b) => {
    const length = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    return [(b[0] - a[0]) / length, (b[1] - a[1]) / length];
  };
  return points.map((point, i) => {
    const before = i ? unit(points[i - 1], point) : unit(point, points[1]);
    const after = i < points.length - 1 ? unit(point, points[i + 1]) : before;
    const mx = -before[1] - after[1];
    const my = before[0] + after[0];
    const k = (2 * d) / (mx * mx + my * my);
    return [point[0] + mx * k, point[1] + my * k];
  });
}

/** Rounds the corners with true arcs, so parallel lines stay parallel, and measures the result. */
function trace(points, radius, d = 0) {
  const out = [points[0]];
  for (let i = 1; i < points.length - 1; i += 1) {
    const [a, b, c] = [points[i - 1], points[i], points[i + 1]];
    const la = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const lc = Math.hypot(c[0] - b[0], c[1] - b[1]);
    const u = [(b[0] - a[0]) / la, (b[1] - a[1]) / la];
    const v = [(c[0] - b[0]) / lc, (c[1] - b[1]) / lc];
    const turn = Math.atan2(u[0] * v[1] - u[1] * v[0], u[0] * v[0] + u[1] * v[1]);
    if (Math.abs(turn) < 0.01) continue;
    const side = Math.sign(turn);
    const half = Math.tan(Math.abs(turn) / 2);
    const r = Math.min(Math.max(4, radius - side * d), Math.min(la, lc) * (points.length > 3 ? 0.5 : 0.98) / half);
    const start = [b[0] - u[0] * r * half, b[1] - u[1] * r * half];
    const center = [start[0] - u[1] * side * r, start[1] + u[0] * side * r];
    const steps = Math.ceil((Math.abs(turn) * r) / 4) + 2;
    for (let k = 0; k <= steps; k += 1) {
      const t = (turn * k) / steps;
      const x = start[0] - center[0];
      const y = start[1] - center[1];
      out.push([center[0] + x * Math.cos(t) - y * Math.sin(t), center[1] + x * Math.sin(t) + y * Math.cos(t)]);
    }
  }
  out.push(points[points.length - 1]);
  const at = [0];
  for (let i = 1; i < out.length; i += 1) at.push(at[i - 1] + Math.hypot(out[i][0] - out[i - 1][0], out[i][1] - out[i - 1][1]));
  return { points: out, at, length: at[at.length - 1] };
}

function pointAt({ points, at, length }, distance) {
  const s = Math.max(0, Math.min(length, distance));
  let low = 1;
  let high = at.length - 1;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (at[mid] < s) low = mid + 1;
    else high = mid;
  }
  const k = (s - at[low - 1]) / (at[low] - at[low - 1] || 1);
  return [points[low - 1][0] + (points[low][0] - points[low - 1][0]) * k, points[low - 1][1] + (points[low][1] - points[low - 1][1]) * k];
}

const smooth = (from, to, value) => {
  const t = Math.max(0, Math.min(1, (value - from) / (to - from)));
  return t * t * (3 - 2 * t);
};

/* ---------- Scenes ---------- */

/**
 * Where the bundle runs in this layout. The innermost line keeps clear of the content, and the outermost still
 * fits inside the hero panel, so the lanes leave the panel straight down. Small screens only have room for one line.
 */
function measure() {
  const width = document.documentElement.clientWidth;
  const content = document.querySelector('.demo .wrap');
  const style = getComputedStyle(content);
  const start = content.getBoundingClientRect().left + parseFloat(style.paddingLeft);
  const margin = start;
  const wide = margin >= 50;
  const inner = margin < 60 ? 14 : margin < 90 ? 24 : 30;
  const room = Math.min(margin - 26, 128) - inner;
  const gap = Math.max(5, Math.min(10, room / 3));
  const middle = inner + 1.5 * gap;
  return {
    width, margin, wide, gap, inner, start, end: width - start,
    // Going down the page, the first lane is the outermost on the right.
    lines: [-1.5, -0.5, 0.5, 1.5].map((step) => step * gap),
    left: wide ? start - middle : margin * 0.4,
    right: width - start + middle
  };
}

/** Collects what a section needs drawn: lines, lattice dots and the lanes signals travel along. */
function createSheet(host, page) {
  const frame = host.el.getBoundingClientRect();
  const sheet = { width: frame.width, height: frame.height, lines: [], lanes: [], entries: [], dots: [] }; // Dots are kept by row.
  sheet.box = (selector) => {
    const el = typeof selector === 'string' ? document.querySelector(selector) : selector;
    const r = el.getBoundingClientRect();
    return { left: r.left - frame.left, right: r.right - frame.left, top: r.top - frame.top, bottom: r.bottom - frame.top, y: (r.top + r.bottom) / 2 - frame.top };
  };
  sheet.line = (points, radius = 14, d = 0) => {
    const path = trace(points, radius, d);
    sheet.lines.push(path);
    return path;
  };
  sheet.bundle = (points) =>
    page.lines.forEach((d, lane) => {
      sheet.lanes[lane] = sheet.line(offset(points, d), 44, d);
    });
  /** A lattice of small dots, `strength(x, y)` strong. */
  sheet.lattice = (x0, y0, x1, y1, strength) => {
    for (let y = Math.ceil(y0 / DOT_STEP) * DOT_STEP; y < y1; y += DOT_STEP) {
      const middle = sheet.width / 2;
      for (let x = middle - Math.floor((middle - x0) / DOT_STEP) * DOT_STEP; x < x1; x += DOT_STEP) {
        const a = strength(x, y);
        if (a > 0.06) (sheet.dots[y / DOT_STEP] ||= []).push([x, y, a]);
      }
    }
  };
  return sheet;
}

/** On small screens all four lanes share one line. */
function single(sheet, points) {
  const path = sheet.line(points);
  for (let i = 0; i < 4; i += 1) sheet.lanes[i] = path;
  return path;
}

/** The bundle keeps to one margin. */
function rail(sheet, page, x) {
  if (page.wide) sheet.bundle([[x, 0], [x, sheet.height]]);
  else single(sheet, [[page.left, 0], [page.left, sheet.height]]);
}

/** The bundle enters in one margin and crosses over to the other above the section's heading. */
function crossing(sheet, page, from, to) {
  if (!page.wide) {
    single(sheet, [[page.left, 0], [page.left, sheet.height]]);
    return;
  }
  const y = 82;
  sheet.bundle([[from, 0], [from, y], [to, y], [to, sheet.height]]);
  sheet.lattice(0, 0, sheet.width, 150, (x, dy) => smooth(76, 24, Math.abs(dy - y)));
}

const SCENES = {
  /** The dark panel the product runs in. */
  stage(sheet, page) {
    const { width, height, box } = sheet;
    const cards = [...document.querySelectorAll('[data-flow-mail]')].map(box);
    const rows = [...document.querySelectorAll('[data-flow-row]')].map(box);
    const board = box('.flow-board');
    const inbox = box('.flow-inbox'); // The active email itself is shifted.
    const hub = box('.flow-mark__plate');
    const hubX = (hub.left + hub.right) / 2;
    sheet.lattice(0, 0, width, height, (x, y) => 0.95 - 0.8 * smooth(520, 90, Math.hypot(x - hubX, (y - hub.y) * 1.5)));
    if (board.top > hub.bottom) {
      const path = sheet.line([[hubX, 0], [hubX, cards[0].top + 2]]);
      for (let i = 0; i < 4; i += 1) sheet.entries[i] = path;
      single(sheet, [[hubX, board.bottom - 2], [hubX, height]]);
      return;
    }
    for (let i = 0; i < 4; i += 1) {
      const { y } = cards[i];
      const { y: rowY } = rows[i];
      const x = inbox.left - page.inner - i * page.gap;
      const out = board.right + page.inner + (3 - i) * page.gap;
      sheet.entries[i] = sheet.line(page.wide ? [[x, 0], [x, y], [inbox.left + 12, y]] : [[0, y], [inbox.left + 12, y]]);
      sheet.lanes[i] = sheet.line(page.wide ? [[board.right - 4, rowY], [out, rowY], [out, height]] : [[board.right - 4, rowY], [width, rowY]]);
    }
  },

  /** Email arrives beside the headline, and records leave the panel for the rest of the page. */
  hero(sheet, page) {
    const { width, height, box } = sheet;
    const stage = box('[data-flow]');
    if (!page.wide) {
      const x = (stage.left + stage.right) / 2;
      const y = (stage.bottom + box('.hero .cta-row').top) / 2;
      single(sheet, [[x, stage.bottom], [x, y], [page.left, y], [page.left, height]]);
      return;
    }
    const range = document.createRange();
    range.selectNodeContents(document.querySelector('.hero h1'));
    const title = box(range);
    const y = Math.max(stage.top - 98, 104); // Below the nav, also on short screens.
    const bend = stage.top - 26;
    const run = (bend - y) * LEAN;
    for (let i = 0; i < 4; i += 1) {
      const d = (1.5 - i) * page.gap;
      const x = page.start - page.inner - 1.5 * page.gap;
      sheet.entries[i] = sheet.line(offset([[-12, y], [x - run, y], [x, bend], [x, stage.top + 1]], -d), 26, -d);
    }
    sheet.lattice(0, 84, width, stage.top - 10, (dx, dy) => {
      const aside = Math.abs(dx - width / 2) - (title.right - title.left) / 2; // Clear of the headline.
      const beside = smooth(20, 170, aside);
      return 0.85 * beside * smooth(y - 110, y - 10, dy);
    });
    page.lines.forEach((d, lane) => {
      sheet.lanes[lane] = sheet.line([[page.right - d, stage.bottom - 24], [page.right - d, height]]);
    });
  },

  demo: (sheet, page) => rail(sheet, page, page.right),
  setup: (sheet, page) => crossing(sheet, page, page.right, page.left),
  records: (sheet, page) => rail(sheet, page, page.left),
  /** Beside a picture of the one way out of an inbox, nothing else moves. */
  privacy(sheet, page) {
    crossing(sheet, page, page.left, page.right);
    sheet.lanes.forEach((path) => { path.quietFrom = page.wide ? page.right - page.left - 60 : 0; });
  },
  faq: (sheet, page) => rail(sheet, page, page.right),

  /** The end of the line: every lane is filed as a record. */
  closing(sheet, page) {
    const { width, height, box } = sheet;
    const items = [...document.querySelectorAll('.filed li')];
    const rows = items.map(box);
    rows.forEach((row, i) => {
      // The lane nearest the records turns in first, so no line crosses another.
      const lane = 3 - i;
      const x = page.right - page.lines[lane];
      const path = sheet.line(page.wide ? [[x, 0], [x, row.y], [row.right, row.y]] : [[page.left, 0], [page.left, row.y], [row.left, row.y]], 16);
      path.target = items[i];
      sheet.lanes[lane] = path;
    });
    const from = page.wide ? rows[0].left - 120 : 0;
    sheet.lattice(from, 0, width, height, (x, y) => {
      if (rows.some((row) => x > row.left - 4 && x < row.right + 4 && y > row.top - 4 && y < row.bottom + 4)) return 0;
      return page.wide ? 0.7 * smooth(from, from + 200, x) : 0.5;
    });
  }
};

const HOSTS = [
  ['stage', '[data-flow]', 'dark'],
  ['hero', '.hero', 'light'],
  ['demo', '.demo', 'light'],
  ['setup', '.setup', 'light'],
  ['records', '.records', 'light'],
  ['privacy', '.privacy', 'dark'],
  ['faq', '.faq', 'light'],
  ['closing', '.closing', 'dark']
];

/* ---------- Drawing ---------- */

const round = (value) => Math.round(value * 10) / 10;
/** Lines that run on into the next section get some spare length, for when this one grows (the FAQ). */
const pathData = ({ points }, height) => points.map(([x, y], i) => `${i ? 'L' : 'M'}${round(x)} ${round(y)}`).join('') + (points[points.length - 1][1] === height ? 'v400' : '');

function draw(host, sheet) {
  const shades = [[], [], []];
  sheet.dots.flat().forEach(([x, y, a]) => shades[a > 0.66 ? 0 : a > 0.33 ? 1 : 2].push(`M${round(x - 0.6)} ${y}h1.2`));
  const dots = shades.map((shade, i) => (shade.length ? `<path class="route-dots route-dots--${i}" d="${shade.join('')}"/>` : '')).join('');
  const lines = sheet.lines.map((path) => `<path class="route" d="${pathData(path, sheet.height)}"/>`).join('');
  host.svg.innerHTML = dots + lines;
}

export function initRoutes() {
  const hosts = HOSTS.map(([name, selector, theme]) => {
    const el = document.querySelector(selector);
    const layer = document.createElement('div');
    layer.className = `routes routes--${theme}`;
    layer.setAttribute('aria-hidden', 'true');
    layer.innerHTML = '<svg></svg><svg></svg>';
    el.prepend(layer);
    return { name, el, theme, svg: layer.firstChild, signals: createSignalPool(layer.lastChild, name), visible: false, sheet: null };
  });
  const byLane = [[], [], [], []];
  const byEntry = [[], [], [], []];

  function layout() {
    const page = measure();
    byLane.forEach((lane) => lane.splice(0));
    byEntry.forEach((entry) => entry.splice(0));
    // Measure every section before drawing any, so the browser works out the page layout only once.
    hosts.forEach((host) => {
      host.sheet = createSheet(host, page);
      SCENES[host.name](host.sheet, page);
    });
    hosts.forEach((host) => {
      draw(host, host.sheet);
      host.sheet.lanes.forEach((path, i) => {
        const last = byLane[i][byLane[i].length - 1];
        byLane[i].push({ host, path, from: last ? last.from + last.path.length : 0 });
      });
    });
    // Mail reaches the panel through the hero, so that part comes first.
    [hosts[1], hosts[0]].forEach((host) =>
      host.sheet.entries.forEach((path, i) => {
        const last = byEntry[i][byEntry[i].length - 1];
        byEntry[i].push({ host, path, from: last ? last.from + last.path.length : 0 });
      })
    );
    signals.wake();
  }

  const signals = createSignals(hosts, byLane, byEntry);
  layout();
  if (document.fonts && document.fonts.status !== 'loaded') document.fonts.ready.then(layout);

  let queued = 0;
  const resize = new ResizeObserver((entries) => {
    const changed = entries.some(({ target }) => {
      const { sheet } = hosts.find(({ el }) => el === target);
      const now = target.getBoundingClientRect();
      return Math.abs(now.width - sheet.width) > 0.5 || Math.abs(now.height - sheet.height) > 0.5;
    });
    if (!changed) return;
    // An opening answer or a dragged window changes size on every frame. Once it settles is enough.
    clearTimeout(queued);
    queued = setTimeout(layout, 120);
  });
  hosts.forEach((host) => resize.observe(host.el));

  const view = new IntersectionObserver((entries) => {
    entries.forEach(({ target, isIntersecting }) => {
      hosts.find(({ el }) => el === target).visible = isIntersecting;
    });
    signals.wake();
  });
  hosts.forEach((host) => view.observe(host.el));
}

/* ---------- Signals ---------- */

/** A few signals per section, reused: a fading trail, a head, and the dots of the lattice around it. */
function createSignalPool(svg, name) {
  const pool = [];
  let used = 0;
  const create = () => {
    const id = `signal-${name}-${pool.length}`;
    const group = svgEl('g', { class: 'signal' });
    group.innerHTML = `<linearGradient id="${id}" gradientUnits="userSpaceOnUse"><stop offset="0" stop-opacity="0"/><stop offset="0.55" stop-opacity="0.22"/><stop offset="1"/></linearGradient><path class="signal-near"/><path class="signal-trail" stroke="url(#${id})"/><circle r="3"/>`;
    svg.append(group);
    const [gradient, near, trail, head] = group.children;
    return { group, gradient, near, trail, head };
  };
  return {
    next() {
      pool[used] ||= create();
      used += 1;
      return pool[used - 1];
    },
    /** Hides the ones this frame did not use. */
    done() {
      pool.forEach(({ group }, i) => { group.style.display = i < used ? '' : 'none'; });
      used = 0;
    }
  };
}

const setAttributes = (el, values) => Object.entries(values).forEach(([name, value]) => el.setAttribute(name, value));

let live = null;
/** The hero loop calls these, so the lines around the product move in step with it. */
export const emailArriving = (lane, ms) => live?.arrive(lane, ms / 1000);
export const recordUpdated = (lane) => live?.leave(lane);

function createSignals(hosts, byLane, byEntry) {
  let time = 0;
  let last = 0;
  let frame = 0;
  // Records already under way when the page opens, so no stretch of it starts empty.
  const records = Array.from({ length: 24 }, (_, i) => ({ lane: (47 - i) % 4, born: -(i + 1.7) * EVERY }));
  let arriving = null;

  const canRun = () => !reducedMotion.matches && !document.hidden && hosts.some((host) => host.visible);

  function place(host, path, at, color) {
    const strength = path.quietFrom === undefined ? 1 : smooth(path.quietFrom + 1, path.quietFrom - 160, at);
    if (!strength) return;
    const { group, gradient, near, trail, head } = host.signals.next();
    const [x, y] = pointAt(path, at);
    const steps = 12;
    const points = Array.from({ length: steps + 1 }, (_, i) => pointAt(path, at - TAIL * (1 - i / steps)).map(round));
    group.style.opacity = strength;
    group.style.color = color;
    trail.setAttribute('d', `M${points.join('L')}`);
    setAttributes(gradient, { x1: points[0][0], y1: points[0][1], x2: round(x), y2: round(y) });
    setAttributes(head, { cx: round(x), cy: round(y), r: at < path.length ? 3 : 0 });
    // Nearby dots of the lattice answer as it passes.
    const row = Math.round(y / DOT_STEP);
    const lit = host.sheet.dots.slice(Math.max(0, row - 2), row + 3).flat().map(([dx, dy]) => {
      const size = round(1.6 * (1 - Math.hypot(dx - x, dy - y) / 40));
      return size > 0 ? `M${round(dx - size)} ${dy}a${size} ${size} 0 1 0 ${2 * size} 0a${size} ${size} 0 1 0 ${-2 * size} 0` : '';
    });
    near.setAttribute('d', lit.join(''));
  }

  function tick(now) {
    frame = 0;
    if (!canRun()) return;
    frame = requestAnimationFrame(tick);
    time += Math.min(0.05, (now - last) / 1000);
    last = now;
    // The hero sends a record each time it updates one. While it is offscreen they keep coming by themselves.
    if (!hosts[0].visible && time - records[0].born > EVERY) records.unshift({ lane: (records[0].lane + 1) % 4, born: time });
    paint();
  }

  function paint() {
    const landed = new Set();
    const end = Math.max(...byLane.map((lane) => (lane.length ? lane[lane.length - 1].from + lane[lane.length - 1].path.length : 0))) + SPEED * 3;
    while (records.length > 1 && (time - records[records.length - 1].born) * SPEED > end) records.pop();
    records.forEach(({ lane, born }) => {
      const travelled = (time - born) * SPEED;
      byLane[lane].forEach(({ host, path, from }) => {
        const at = travelled - from;
        if (!host.visible || at < 0) return;
        if (at < path.length + TAIL) place(host, path, at, host.name === 'stage' ? STATUS_COLORS[LANES[lane]] : '');
        if (at > path.length && at < path.length + SPEED) landed.add(path.target);
      });
    });
    if (arriving) {
      const t = (time - arriving.born) / arriving.duration;
      const segments = byEntry[arriving.lane];
      const total = segments.length ? segments[segments.length - 1].from + segments[segments.length - 1].path.length : 0;
      const travelled = total * Math.min(1, t) + Math.max(0, t - 1) * 400;
      segments.forEach(({ host, path, from }) => {
        const at = travelled - from;
        if (host.visible && at > 0 && at < path.length + TAIL) place(host, path, at, '');
      });
      if (t > 1.6) arriving = null;
    }
    // The record at the end of a lane lights up when a signal is filed in it.
    byLane.forEach((lane) => {
      const { target } = lane[lane.length - 1].path;
      target.classList.toggle('is-filed', landed.has(target));
    });
    hosts.forEach((host) => host.signals.done());
  }

  function wake() {
    if (frame || !canRun()) return;
    last = performance.now();
    frame = requestAnimationFrame(tick);
  }

  function clear() {
    if (reducedMotion.matches) hosts.forEach((host) => host.signals.done());
    wake();
  }
  document.addEventListener('visibilitychange', wake);
  onMotionPreference(clear);

  live = {
    wake,
    arrive(lane, duration) {
      arriving = { lane, duration, born: time };
    },
    leave(lane) {
      records.unshift({ lane, born: time });
    }
  };
  return live;
}
