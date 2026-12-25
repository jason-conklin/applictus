// Privacy: two job emails leave a closed inbox through one forwarding rule, and personal email stays put.
// The switch is real: with the rule off, nothing leaves.
import { STATUS_COLORS, boxWithin, createPulse, playWhileSeen, svgEl } from './motion.js';

const TRAVEL_MS = 1150;

export function initPrivacy() {
  const root = document.querySelector('[data-vault]');
  if (!root) return;
  const wires = root.querySelector('[data-vault-wires]');
  const gate = root.querySelector('[data-vault-gate]');
  const inbox = root.querySelector('.vault-inbox');
  const note = root.querySelector('[data-vault-note]');
  const target = root.querySelector('.vault-app');
  const mails = [...root.querySelectorAll('[data-vault-mail]')].map((el) => {
    const status = el.dataset.vaultMail;
    if (!status) return { el };
    const wire = svgEl('path', { class: 'vault-wire' });
    wires.append(wire);
    el.style.setProperty('--c', STATUS_COLORS[status]);
    return { el, wire, color: STATUS_COLORS[status], label: el.querySelector('.vault-mail__fate'), record: root.querySelector(`[data-vault-record="${status}"]`) };
  });
  const jobs = mails.filter((mail) => mail.wire);
  const sendPulse = createPulse(wires);

  /** Every forwarded email takes the same way out: down the side, along the bottom and through the rule. */
  function drawWires() {
    const rect = root.getBoundingClientRect();
    const g = boxWithin(gate, rect);
    const edge = boxWithin(inbox, rect).right;
    const end = boxWithin(target, rect).top;
    const last = boxWithin(mails[mails.length - 1].el, rect).bottom;
    const floor = (last + g.top) / 2;
    jobs.forEach(({ el, wire }) => {
      const m = boxWithin(el, rect);
      const x = (m.right + edge) / 2;
      const inside = `M${m.right} ${m.midY}H${x - 10}Q${x} ${m.midY} ${x} ${m.midY + 10}V${floor - 10}Q${x} ${floor} ${x - 10} ${floor}H${g.midX + 10}Q${g.midX} ${floor} ${g.midX} ${floor + 10}`;
      wire.setAttribute('d', `${inside}V${g.top}M${g.midX} ${g.bottom}V${end}`);
      wire.dataset.whole = `${inside}V${end}`;
    });
  }

  function mark(active, landed) {
    mails.forEach((mail) => {
      mail.el.classList.toggle('is-active', mail === active);
      mail.wire?.classList.toggle('is-active', mail === active);
      mail.record?.classList.toggle('is-live', mail === active && landed);
    });
  }

  const isOn = () => gate.getAttribute('aria-checked') === 'true';

  async function loop(clock) {
    await clock.wait(700);
    for (let i = 0; ; i = (i + 1) % mails.length) {
      const mail = mails[i];
      if (!isOn()) {
        await clock.wait(400);
        continue;
      }
      mark(mail, false);
      if (!mail.wire) {
        await clock.wait(1500);
        continue;
      }
      await clock.wait(450);
      if (!isOn()) continue;
      const path = svgEl('path', { d: mail.wire.dataset.whole });
      sendPulse(path, mail.color, TRAVEL_MS);
      await clock.wait(TRAVEL_MS * 0.86);
      if (!isOn()) continue;
      mark(mail, true);
      await clock.wait(2000);
    }
  }

  gate.disabled = false; // Without this script it is part of the picture, not a control.
  gate.addEventListener('click', () => {
    const on = !isOn();
    gate.setAttribute('aria-checked', String(on));
    root.classList.toggle('is-off', !on);
    mark(null, false);
    jobs.forEach(({ label }) => { label.textContent = on ? 'Forwarded' : 'Stays here'; });
    note.textContent = on ? note.dataset.on : note.dataset.off;
  });

  note.dataset.on = note.textContent;
  drawWires();
  new ResizeObserver(drawWires).observe(root);
  document.fonts?.ready.then(drawWires);
  playWhileSeen(root, root, { loop, settle: () => mark(null, false) });
}
