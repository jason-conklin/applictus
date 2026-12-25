// Hero: the logo assembles once, then four sample emails keep passing through it to the dashboard.
// The dashboard in the HTML is complete and stays complete. Each email lights up the record it belongs
// to, so the loop has no reset, no blank state and no changing counts.
import { EASE_OUT, STATUS_COLORS, boxWithin, createPulse, leaningPath, playWhileSeen, svgEl, sweep } from './motion.js';
import { emailArriving, recordUpdated } from './routes.js';

const INTRO_MS = 1950;
const READ_MS = 520;
const TRAVEL_MS = 620;
const PROCESS_MS = 260;
const REST_MS = 1500;
const PORT_GAP = 20;

export function initHeroFlow() {
  const root = document.querySelector('[data-flow]');
  if (!root) return;

  const wires = root.querySelector('[data-flow-wires]');
  const stage = root.querySelector('.flow-stage');
  const plate = root.querySelector('.flow-mark__plate');
  const board = root.querySelector('.flow-board');
  const inbox = root.querySelector('.flow-inbox');
  const items = [...root.querySelectorAll('[data-flow-mail]')].map((mail) => {
    const status = mail.dataset.flowMail;
    const row = root.querySelector(`[data-flow-row="${status}"]`);
    const color = STATUS_COLORS[status];
    [mail, row].forEach((el) => el.style.setProperty('--c', color));
    return {
      status,
      color,
      mail,
      row,
      pill: row.querySelector('.pill'),
      when: row.querySelector('[data-flow-when]'),
      kpi: root.querySelector(`[data-flow-kpi="${status}"]`).parentElement,
      wires: [svgEl('path', { class: 'wire' }), svgEl('path', { class: 'wire wire--out' })]
    };
  });

  items.forEach((item) => item.wires.forEach((wire) => wire.style.setProperty('--c', item.color)));
  wires.replaceChildren(...items.flatMap((item) => item.wires));
  const sendPulse = createPulse(wires);

  function drawWires() {
    const rect = stage.getBoundingClientRect();
    const p = boxWithin(plate, rect);
    const b = boxWithin(board, rect);
    const inboxEdge = boxWithin(inbox, rect).right; // The active email itself is shifted.
    const vertical = b.top > p.bottom;
    items.forEach(({ mail, row, wires: [into, out] }, i) => {
      const m = boxWithin(mail, rect);
      const r = boxWithin(row, rect);
      const port = p.midY + (i - (items.length - 1) / 2) * PORT_GAP;
      into.setAttribute('d', vertical ? `M${p.midX} ${m.bottom}V${p.top}` : leaningPath(inboxEdge, m.midY, p.left, port, 0.42));
      out.setAttribute('d', vertical ? `M${p.midX} ${p.bottom}V${b.top}` : leaningPath(p.right, port, b.left, r.midY, 0.58));
    });
  }

  /** `step`: 0 the email is read, 1 the logo passes it on, 2 the record is updated. */
  function mark(active, step) {
    const landed = step === 2;
    items.forEach((item) => {
      const on = item === active;
      item.mail.classList.toggle('is-active', on);
      item.wires[0].classList.toggle('is-active', on);
      item.wires[1].classList.toggle('is-active', on && step > 0);
      item.row.classList.toggle('is-live', on && landed);
      item.kpi.classList.toggle('is-live', on && landed);
      item.when.textContent = on && landed ? 'Just now' : 'Today';
    });
  }

  async function loop(clock) {
    root.classList.add('is-building');
    await clock.wait(INTRO_MS);
    root.classList.remove('is-building');
    for (let i = 0; ; i = (i + 1) % items.length) {
      const item = items[i];
      root.classList.add('is-looping');
      mark(item, 0);
      await clock.wait(READ_MS);
      sendPulse(item.wires[0], 'var(--signal)', TRAVEL_MS);
      await clock.wait(TRAVEL_MS);
      plate.style.setProperty('--hit', item.color);
      plate.classList.add('is-hit');
      await clock.wait(PROCESS_MS);
      mark(item, 1);
      sendPulse(item.wires[1], item.color, TRAVEL_MS);
      await clock.wait(TRAVEL_MS);
      plate.classList.remove('is-hit');
      mark(item, 2);
      sweep(item.row, item.status);
      item.pill.animate([{ transform: 'scale(0.9)' }, { transform: 'scale(1.07)', offset: 0.45 }, { transform: 'none' }], { duration: 520, easing: EASE_OUT });
      item.kpi.querySelector('dd').animate([{ transform: 'none' }, { transform: 'translateY(-3px)', offset: 0.35 }, { transform: 'none' }], { duration: 520, easing: EASE_OUT });
      // The record goes on down the page while the next email is already on its way in.
      recordUpdated(i);
      emailArriving((i + 1) % items.length, REST_MS);
      await clock.wait(REST_MS);
    }
  }

  function settle() {
    root.classList.remove('is-building', 'is-looping');
    plate.classList.remove('is-hit');
    mark(null, 0);
  }

  drawWires();
  new ResizeObserver(drawWires).observe(stage);
  document.fonts?.ready.then(drawWires);

  playWhileSeen(root, stage, { loop, settle });
}
