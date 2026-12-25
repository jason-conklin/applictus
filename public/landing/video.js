// Setup walkthrough: opens the YouTube video in a dialog. Without JS the link opens YouTube.
function embedUrl(link) {
  const url = new URL(link);
  const id = url.hostname === 'youtu.be' ? url.pathname.slice(1) : url.searchParams.get('v');
  return id ? `https://www.youtube-nocookie.com/embed/${encodeURIComponent(id)}?autoplay=1&rel=0` : '';
}

export function initVideo() {
  const trigger = document.querySelector('[data-setup-video-open]');
  if (!trigger || typeof HTMLDialogElement !== 'function') return;
  let dialog = null;

  function build() {
    dialog = document.createElement('dialog');
    dialog.className = 'video-dialog';
    dialog.setAttribute('aria-labelledby', 'video-dialog-title');
    dialog.innerHTML = `
      <div class="video-dialog__bar">
        <h2 id="video-dialog-title">Setup walkthrough</h2>
        <a href="${trigger.href}" target="_blank" rel="noopener">Watch on YouTube</a>
        <button class="btn btn--secondary btn--sm" type="button">Close</button>
      </div>
      <div data-frame></div>`;
    dialog.querySelector('button').addEventListener('click', () => dialog.close());
    dialog.addEventListener('click', (event) => {
      if (event.target === dialog) dialog.close();
    });
    dialog.addEventListener('close', () => {
      dialog.querySelector('[data-frame]').replaceChildren();
      document.documentElement.style.overflow = '';
      trigger.focus();
    });
    document.body.append(dialog);
  }

  trigger.addEventListener('click', (event) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const src = embedUrl(trigger.href);
    if (!src) return;
    event.preventDefault();
    if (!dialog) build();
    const iframe = document.createElement('iframe');
    iframe.src = src;
    iframe.title = 'Applictus setup walkthrough video';
    iframe.allow = 'autoplay; encrypted-media; fullscreen; picture-in-picture';
    iframe.allowFullscreen = true;
    iframe.referrerPolicy = 'strict-origin-when-cross-origin';
    dialog.querySelector('[data-frame]').replaceChildren(iframe);
    document.documentElement.style.overflow = 'hidden';
    dialog.showModal();
    dialog.querySelector('button').focus();
  });
}
