// "One email in, one record updated": visitors pick a sample email and see what is taken from it.
// Everything here is sample data. The four messages were checked against shared/emailClassifier.js.
import { EASE_OUT, STATUS_COLORS, boxWithin, leaningPath, onceVisible, reducedMotion, setPill, svgEl } from './motion.js';

const company = '<mark data-f="company">Halden Labs</mark>';
const role = '<mark data-f="role">Data Analyst</mark>';
const status = (text) => `<mark data-f="status">${text}</mark>`;

const ENTRIES = {
  applied: { date: 'Mar 3', label: 'Applied', why: 'received your application' },
  interview: { date: 'Mar 12', label: 'Interview requested', why: 'we would like to schedule an interview' },
  offer: { date: 'Mar 26', label: 'Offer received', why: 'we are pleased to offer you the position' },
  rejected: { date: 'Mar 26', label: 'Rejected', why: 'move forward with other candidates' }
};

const SCENARIOS = {
  applied: {
    subject: 'Thanks for applying to Halden Labs',
    body: `<p>Hi Jordan,</p><p>Thanks for your interest in ${company} and the ${role} role. We have ${status('received your application')}, and our hiring team will review it over the next two weeks.</p><p>We’ll be in touch either way.</p>`,
    timeline: ['applied'],
    totals: { total: 12, applied: 7, interview: 1, offer: 1, rejected: 3 },
    changed: { total: 1, applied: 1 }
  },
  interview: {
    subject: 'Next step for your application',
    body: `<p>Hi Jordan,</p><p>Thanks for applying to ${company}. We enjoyed reading your application for the ${role} role, and ${status('we would like to schedule an interview')}.</p><p>Are you free on Tuesday or Wednesday afternoon?</p>`,
    timeline: ['interview', 'applied'],
    totals: { total: 12, applied: 6, interview: 2, offer: 1, rejected: 3 },
    changed: { applied: -1, interview: 1 }
  },
  offer: {
    subject: 'Your offer from Halden Labs',
    body: `<p>Hi Jordan,</p><p>It was a pleasure getting to know you. ${company} would like you to join as a ${role}, and ${status('we are pleased to offer you the position')}.</p><p>Your offer letter is attached. Take your time.</p>`,
    timeline: ['offer', 'interview', 'applied'],
    totals: { total: 12, applied: 6, interview: 1, offer: 2, rejected: 3 },
    changed: { interview: -1, offer: 1 }
  },
  rejected: {
    subject: 'An update on your application',
    body: `<p>Hi Jordan,</p><p>Thank you for taking the time to meet ${company} about the ${role} role. After careful consideration, we have decided to ${status('move forward with other candidates')}.</p><p>We wish you well in your search.</p>`,
    timeline: ['rejected', 'interview', 'applied'],
    totals: { total: 12, applied: 6, interview: 1, offer: 1, rejected: 4 },
    changed: { interview: -1, rejected: 1 }
  }
};

// Each field has one colour, from the phrase in the email along its wire to the record (`data-f` in the CSS).
const FIELDS = ['company', 'role', 'status'];
const PORT_GAP = 15;

export function initDemo() {
  const stage = document.querySelector('[data-demo-stage]');
  const tabs = document.querySelector('[data-demo-tabs]');
  if (!stage || !tabs) return;

  const find = (name) => stage.querySelector(`[data-demo-${name}]`);
  const wires = find('wires');
  const mail = find('mail');
  const record = find('record');
  const subject = find('subject');
  const date = find('date');
  const body = find('body');
  const statusHost = find('status');
  const timeline = find('timeline');
  const live = document.querySelector('[data-demo-live]');
  const kpis = [...document.querySelectorAll('[data-demo-kpi]')];

  // Three nodes per field, reused so that a resize never interrupts their animation.
  const wireNodes = FIELDS.map((field) => ({
    path: svgEl('path', { 'data-f': field, pathLength: 1 }),
    start: svgEl('circle', { 'data-f': field, r: 4 }),
    end: svgEl('circle', { 'data-f': field, r: 4 })
  }));
  wires.replaceChildren(...wireNodes.flatMap(({ path, start, end }) => [path, start, end]));

  function drawWires() {
    if (getComputedStyle(wires).display === 'none') return;
    const rect = stage.getBoundingClientRect();
    const from = boxWithin(mail, rect).right;
    // Every wire leaves the email level with the line its phrase ends on.
    const lines = FIELDS.map((field) => {
      const last = [...body.querySelector(`[data-f="${field}"]`).getClientRects()].pop();
      return Math.round(last.top + last.height / 2 - rect.top);
    });
    FIELDS.forEach((field, i) => {
      const target = boxWithin(stage.querySelector(`[data-field="${field}"]`), rect);
      // Phrases that share a line spread evenly around it.
      const y = lines[i] + (i - (lines.indexOf(lines[i]) + lines.lastIndexOf(lines[i])) / 2) * PORT_GAP;
      const { path, start, end } = wireNodes[i];
      path.setAttribute('d', leaningPath(from, y, target.left, target.midY, 0.2 + i * 0.3, 12));
      start.setAttribute('cx', from);
      start.setAttribute('cy', y);
      end.setAttribute('cx', target.left);
      end.setAttribute('cy', target.midY);
    });
  }

  function renderTimeline(keys) {
    const next = document.createElement('li');
    next.className = 'is-next';
    next.innerHTML = '<time></time><div><span>The next email about this role joins here</span></div>';
    const open = !['offer', 'rejected'].includes(keys[0]);
    timeline.replaceChildren(
      ...keys.map((key) => {
        const entry = ENTRIES[key];
        const li = document.createElement('li');
        li.style.setProperty('--c', STATUS_COLORS[key]);
        li.innerHTML = `<time>${entry.date}</time><div><b>${entry.label}</b><span>Matched “${entry.why}”</span></div>`;
        return li;
      }),
      ...(open ? [next] : [])
    );
  }

  function render(key) {
    const scenario = SCENARIOS[key];
    stage.dataset.status = key;
    subject.textContent = scenario.subject;
    date.textContent = ENTRIES[key].date;
    body.innerHTML = scenario.body;
    setPill(statusHost, key, ENTRIES[key].label);
    renderTimeline(scenario.timeline);
    kpis.forEach((el) => {
      const change = scenario.changed[el.dataset.demoKpi];
      el.textContent = scenario.totals[el.dataset.demoKpi];
      el.parentElement.classList.toggle('is-up', change > 0);
      el.parentElement.classList.toggle('is-down', change < 0);
    });
  }

  /** Makes room for the longest email and record, so that picking another one moves nothing below them. */
  let width = 0;
  function fit() {
    if (stage.clientWidth !== width) {
      width = stage.clientWidth;
      const current = stage.dataset.status;
      const cards = [mail, record];
      cards.forEach((card) => { card.style.minHeight = ''; });
      const heights = Object.keys(SCENARIOS).map((key) => {
        render(key);
        return cards.map((card) => Math.ceil(card.getBoundingClientRect().height));
      });
      cards.forEach((card, i) => { card.style.minHeight = `${Math.max(...heights.map((row) => row[i]))}px`; });
      render(current);
    }
    drawWires();
  }

  let running = [];
  let played = false;

  /** Company, role, then status: the phrase lights up, its wire runs across and the record takes it in. */
  function animate() {
    running.forEach((animation) => animation.cancel());
    running = [];
    played = true;
    if (reducedMotion.matches) return;
    const play = (el, frames, delay, duration, options) => running.push(el.animate(frames, { duration, delay, easing: EASE_OUT, fill: 'backwards', ...options }));
    const fill = [
      { backgroundSize: '0% 100%', boxShadow: 'inset 0 0 0 1px transparent' },
      { backgroundSize: '100% 100%', boxShadow: 'inset 0 0 0 1px var(--edge)' }
    ];
    play(body, [{ opacity: 0.2 }, { opacity: 1 }], 0, 200);
    FIELDS.forEach((field, i) => {
      const read = 120 + i * 200;
      const land = read + 440;
      const { path, start, end } = wireNodes[i];
      const row = stage.querySelector(`[data-field="${field}"]`);
      play(body.querySelector(`[data-f="${field}"]`), fill, read, 260);
      play(start, [{ opacity: 0 }, { opacity: 1 }], read + 120, 100);
      play(path, [{ strokeDasharray: '1', strokeDashoffset: 1 }, { strokeDasharray: '1', strokeDashoffset: 0 }], read + 120, 340, { easing: 'cubic-bezier(0.5, 0, 0.3, 1)' });
      play(end, [{ opacity: 0 }, { opacity: 1 }], land, 100);
      play(row, [{ backgroundColor: 'transparent' }, { backgroundColor: 'var(--glow)', offset: 0.2 }, { backgroundColor: 'transparent' }], land, 700, { easing: 'ease-out' });
      // The company and role stay readable while their highlight arrives. The status is what changes.
      const value = row.querySelector('.demo-value');
      if (value) play(value, fill, land, 260);
      else play(statusHost, [{ opacity: 0, transform: 'translateX(-10px)' }, { opacity: 1, transform: 'none' }], land, 260);
    });
    const done = 1040;
    play(timeline.firstElementChild, [{ opacity: 0, transform: 'translateY(-10px)' }, { opacity: 1, transform: 'none' }], done, 320);
    kpis.filter((el) => el.parentElement.matches('.is-up, .is-down')).forEach((el) => {
      // The totals can be read at once. What changed is pointed out last.
      play(el, [{ transform: 'none' }, { transform: 'translateY(-3px)', offset: 0.35 }, { transform: 'none' }], done, 420);
      play(el, [{ opacity: 0 }, { opacity: 1 }], done, 240, { pseudoElement: '::after' });
    });
  }

  tabs.addEventListener('click', (event) => {
    const tab = event.target.closest('[data-demo]');
    if (!tab) return;
    tabs.querySelectorAll('[data-demo]').forEach((el) => el.setAttribute('aria-pressed', String(el === tab)));
    const key = tab.dataset.demo;
    render(key);
    drawWires();
    animate();
    live.textContent = `Status is now ${ENTRIES[key].label}, matched on “${ENTRIES[key].why}”.`;
  });

  fit();
  // In the next frame, as this changes the height of what is being observed.
  new ResizeObserver(() => requestAnimationFrame(fit)).observe(stage);
  document.fonts?.ready.then(() => {
    width = 0;
    fit();
  });
  // Plays once on arrival, unless the visitor has already picked an email.
  onceVisible(stage, () => {
    if (!played) animate();
  });
}
