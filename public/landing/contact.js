// The form on the contact page.
const form = document.getElementById('contact-form');
const status = document.getElementById('contact-status');
const alertBox = document.getElementById('contact-alert');
const button = form.querySelector('button[type="submit"]');
const FIELDS = ['name', 'email', 'message'];

const MESSAGES = {
  NAME_REQUIRED: 'Enter your name.',
  NAME_TOO_LONG: 'Name is too long.',
  EMAIL_REQUIRED: 'Enter an email address.',
  EMAIL_TOO_LONG: 'Email is too long.',
  INVALID_EMAIL: 'Enter a valid email address.',
  MESSAGE_REQUIRED: 'Enter a message.',
  MESSAGE_TOO_LONG: 'Message is too long.',
  RATE_LIMITED: 'Too many messages. Please try again in a bit.',
  CSRF_REQUIRED: 'Please refresh the page and try again.',
  CSRF_INVALID: 'Please refresh the page and try again.',
  CONTACT_NOTIFICATION_NOT_CONFIGURED: 'Messages can’t be sent right now. Please try again later.'
};
const FALLBACK = 'Your message couldn’t be sent. Please try again later.';

function show(element, text) {
  element.textContent = text;
  element.hidden = !text;
}

function setFieldError(name, text) {
  show(document.getElementById(`contact-${name}-error`), text);
  if (text) form.elements[name].setAttribute('aria-invalid', 'true');
  else form.elements[name].removeAttribute('aria-invalid');
}

function check(name) {
  const field = form.elements[name];
  if (!field.value.trim()) return MESSAGES[`${name.toUpperCase()}_REQUIRED`];
  return field.validity.typeMismatch ? MESSAGES.INVALID_EMAIL : '';
}

async function send(body) {
  const csrf = await fetch('/api/auth/csrf', { credentials: 'same-origin' }).then((response) => response.json());
  const response = await fetch('/api/contact', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf.csrfToken || '' },
    body: JSON.stringify(body)
  });
  if (response.ok) return '';
  return (await response.json().catch(() => ({}))).error || 'FAILED';
}

FIELDS.forEach((name) => {
  form.elements[name].addEventListener('input', () => setFieldError(name, ''));
});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (button.getAttribute('aria-disabled') === 'true') return;
  show(status, '');
  show(alertBox, '');
  FIELDS.forEach((name) => setFieldError(name, check(name)));
  const invalid = form.querySelector('[aria-invalid]');
  if (invalid) {
    invalid.focus();
    return;
  }

  // Not the disabled attribute, which would drop the keyboard focus.
  button.setAttribute('aria-disabled', 'true');
  button.textContent = 'Sending…';
  const error = await send(Object.fromEntries(FIELDS.map((name) => [name, form.elements[name].value.trim()]))).catch(() => 'FAILED');
  button.removeAttribute('aria-disabled');
  button.textContent = 'Send message';

  if (!error) {
    form.reset();
    show(status, 'Thanks, your message was sent.');
    status.focus();
    return;
  }
  const field = FIELDS.find((name) => error.includes(name.toUpperCase()));
  if (field && MESSAGES[error]) {
    setFieldError(field, MESSAGES[error]);
    form.elements[field].focus();
  } else {
    show(alertBox, MESSAGES[error] || FALLBACK);
  }
});
