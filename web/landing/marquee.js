// Platform logos: drifts on its own, can be dragged with momentum, and rests while pointed at or offscreen.
import { onMotionPreference, reducedMotion } from './motion.js';

const DRIFT = -0.032; // px per ms
const MAX_SPEED = 3.4;
const FRICTION = 0.9; // per 16ms

export function initMarquee() {
  const marquee = document.querySelector('[data-marquee]');
  const track = marquee?.querySelector('[data-marquee-track]');
  if (!track) return;

  let position = 0;
  let velocity = 0;
  let frame = 0;
  let lastTime = 0;
  let hovered = false;
  let visible = false;
  let drag = null;

  const move = (delta) => {
    if (reducedMotion.matches) return;
    const cycle = track.scrollWidth / 2;
    if (!cycle) return;
    position = (position + delta) % cycle;
    if (position > 0) position -= cycle;
    track.style.transform = `translate3d(${position.toFixed(2)}px, 0, 0)`;
  };

  const drifting = () => !hovered && !reducedMotion.matches;
  const active = () => visible && !drag && (drifting() || velocity !== 0);

  function tick(now) {
    frame = 0;
    if (!active()) return; // Held or let go since this frame was requested.
    const dt = Math.max(0, Math.min(64, now - lastTime)); // A frame's time can lie just before the call that asked for it.
    lastTime = now;
    if (velocity) {
      move(velocity * dt);
      velocity *= Math.pow(FRICTION, dt / 16);
      if (Math.abs(velocity) < 0.02) velocity = 0;
    } else {
      move(DRIFT * dt);
    }
    schedule();
  }

  function schedule() {
    if (frame || !active()) return;
    if (performance.now() - lastTime > 100) lastTime = performance.now();
    frame = requestAnimationFrame(tick);
  }

  new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    // The logos waiting outside the strip would otherwise only load as they come in.
    if (visible) track.querySelectorAll('img').forEach((logo) => { logo.loading = 'eager'; });
    schedule();
  }).observe(marquee);

  marquee.addEventListener('pointerenter', (event) => { hovered = event.pointerType === 'mouse'; });
  marquee.addEventListener('pointerleave', () => { hovered = false; schedule(); });
  marquee.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    drag = { id: event.pointerId, x: event.clientX, time: event.timeStamp, speed: 0 };
    velocity = 0;
    marquee.setPointerCapture(event.pointerId);
    marquee.classList.add('is-dragging');
  });
  marquee.addEventListener('pointermove', (event) => {
    if (drag?.id !== event.pointerId) return;
    const dx = event.clientX - drag.x;
    drag.speed = dx / Math.max(1, event.timeStamp - drag.time);
    drag.x = event.clientX;
    drag.time = event.timeStamp;
    move(dx);
  });
  const release = (event) => {
    if (!drag) return;
    // Only a flick carries on: holding still before letting go should stop the logos.
    const flicked = event.type === 'pointerup' && event.timeStamp - drag.time < 80;
    velocity = flicked ? Math.max(-MAX_SPEED, Math.min(MAX_SPEED, drag.speed)) : 0;
    drag = null;
    marquee.classList.remove('is-dragging');
    schedule();
  };
  marquee.addEventListener('pointerup', release);
  marquee.addEventListener('pointercancel', release);
  marquee.addEventListener('lostpointercapture', release);

  onMotionPreference(() => {
    if (reducedMotion.matches) track.style.transform = '';
    schedule();
  });
}
