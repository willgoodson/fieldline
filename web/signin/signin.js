// Sign-in page: a one-time code from an admin (the link they send fills it in), or a client ID and secret.
// Afterwards it goes back to the page that sent you here, or to the right page for your role.
import { $, api, auth } from '/shared/app.js';

const HOME_BY_ROLE = { technician: '/portal/', contractor: '/portal/', dispatcher: '/board/', department_lead: '/board/', admin: '/admin/' };

/** Only a path on this site, never another origin. */
function nextPage() {
  const next = new URLSearchParams(location.search).get('next');
  return next && next.startsWith('/') && !next.startsWith('//') && !next.startsWith('/signin') ? next : null;
}

async function goOn() {
  const { data: me } = await api('GET', '/me');
  location.replace(nextPage() ?? HOME_BY_ROLE[me.role] ?? '/board/');
}

// Take the code out of the address bar so it doesn't stay in history once read.
const fromLink = new URLSearchParams(location.hash.slice(1)).get('code');
if (fromLink) {
  $('#code-form').code.value = fromLink.toUpperCase();
  history.replaceState(null, '', location.pathname + location.search);
  $('#code-form').device_label.focus();
} else {
  $('#code-form').code.focus();
}

$('#code-form').code.addEventListener('input', (e) => {
  // Friendly typing: upper case, and the dash goes in by itself.
  const raw = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  e.target.value = raw.length > 4 ? `${raw.slice(0, 4)}-${raw.slice(4)}` : raw;
});

async function submit(form, errorBox, signIn) {
  errorBox.textContent = '';
  const button = form.querySelector('button[type=submit]');
  button.disabled = true;
  try {
    await signIn();
    await goOn();
  } catch (err) {
    errorBox.textContent = err.status === undefined && err instanceof TypeError ? 'Could not reach the server. Check your signal and try again.' : err.message;
    button.disabled = false;
  }
}

$('#code-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const f = e.target;
  submit(f, $('#code-error'), () => auth.loginWithCode(f.code.value.trim(), { remember: f.remember.checked, deviceLabel: f.device_label.value.trim() || undefined }));
});

$('#secret-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const f = e.target;
  submit(f, $('#secret-error'), async () => {
    await auth.login(f.client_id.value.trim(), f.client_secret.value, { remember: f.remember.checked });
    f.client_secret.value = '';
  });
});

// Already signed in on this device (and no new code to use): say so, with a way on.
if (auth.token && !fromLink) {
  api('GET', '/me').then(({ data: me }) => {
    const p = $('#signed-in');
    p.hidden = false;
    p.replaceChildren(`You are already signed in as ${me.name}. `);
    const a = document.createElement('a');
    a.href = nextPage() ?? HOME_BY_ROLE[me.role] ?? '/board/';
    a.textContent = 'Continue';
    p.append(a);
  }).catch(() => { /* not signed in after all: the forms are right there */ });
}
