// Article pages: marks the current section in the table of contents, adds copy buttons to code,
// and lets the keyboard reach a table that scrolls sideways.
const links = [...document.querySelectorAll('[data-toc] a')];
const headings = links.map((link) => document.getElementById(link.hash.slice(1)));

function markCurrent() {
  let index = headings.findLastIndex((heading) => heading.getBoundingClientRect().top < 160);
  // The last sections can be too short to reach the line: at the end of the page, the one in the address is current.
  if (index >= 0 && window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4) {
    const target = links.findIndex((link) => link.hash === window.location.hash);
    index = target > index ? target : links.length - 1;
  }
  links.forEach((link, position) => {
    if (position === index) link.setAttribute('aria-current', 'true');
    else link.removeAttribute('aria-current');
  });
}
let queued = false;
window.addEventListener(
  'scroll',
  () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      markCurrent();
    });
  },
  { passive: true }
);
markCurrent();

const scrollers = [...document.querySelectorAll('.table-scroll')];
function updateScrollers() {
  scrollers.forEach((box) => {
    const scrolls = box.scrollWidth > box.clientWidth + 1 && getComputedStyle(box).overflowX !== 'visible';
    box.toggleAttribute('tabindex', scrolls);
    if (scrolls) {
      box.tabIndex = 0;
      box.setAttribute('role', 'region');
      box.setAttribute('aria-label', box.querySelector('caption').textContent);
    } else {
      box.removeAttribute('role');
      box.removeAttribute('aria-label');
    }
  });
}
window.addEventListener('resize', updateScrollers);
updateScrollers();

if (navigator.clipboard) {
  document.querySelectorAll('.prose pre').forEach((block) => {
    const text = block.textContent;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'copy';
    button.textContent = 'Copy';
    button.setAttribute('aria-live', 'polite');
    button.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(text);
        button.textContent = 'Copied';
      } catch {
        button.textContent = 'Select and copy';
      }
      setTimeout(() => (button.textContent = 'Copy'), 2000);
    });
    block.prepend(button);
  });
}
