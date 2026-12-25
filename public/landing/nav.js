// The menu of the public navigation bar. It runs on the landing page, the blog and the legal pages.
document.querySelectorAll('[data-nav]').forEach((nav) => {
  const toggle = nav.querySelector('[data-nav-toggle]');
  const panel = nav.querySelector('.home-nav-panel');

  const setOpen = (open) => {
    panel.classList.toggle('is-open', open);
    toggle.setAttribute('aria-expanded', String(open));
  };
  toggle.addEventListener('click', () => setOpen(!panel.classList.contains('is-open')));
  panel.addEventListener('click', (event) => {
    if (event.target.closest('a')) setOpen(false);
  });
  document.addEventListener('click', (event) => {
    if (!nav.contains(event.target)) setOpen(false);
  });
  // On the document, because Safari does not focus a button when it is clicked.
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !panel.classList.contains('is-open')) return;
    setOpen(false);
    toggle.focus();
  });
});
