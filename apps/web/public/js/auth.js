const forms = {
  signin: document.getElementById('signin-form'),
  signup: document.getElementById('signup-form'),
};

// "Create new account" / "I already have an account" switch between the two forms.
function showForm(name) {
  for (const [key, form] of Object.entries(forms)) form.hidden = key !== name;
  forms[name].querySelectorAll('.error').forEach((e) => { e.textContent = ''; });
  forms[name].querySelector('input').focus();
}
document.querySelectorAll('[data-show]').forEach((b) => b.addEventListener('click', () => showForm(b.dataset.show)));

async function post(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Something went wrong.');
  return data;
}

// ---------- saved passwords (Google Password Manager in Chrome, or the browser's own) ----------
// Where the browser supports it, offer to save the password after you log in, and on the next
// visit show the browser's account picker: pick your saved account to log in. If you switched on
// "Auto sign-in" in the browser, it can log you in without the picker. Other browsers just
// fill in the form for you.
const canSave = 'PasswordCredential' in window && !!navigator.credentials;

async function savePassword(username, password, name) {
  if (!canSave || !username || !password) return;
  // never let the browser's "save password?" step hold up logging in
  const store = navigator.credentials.store(new PasswordCredential({ id: username, password, name: name || username })).catch(() => {});
  await Promise.race([store, new Promise((resolve) => setTimeout(resolve, 2000))]);
}

async function signInWithSavedPassword() {
  if (!canSave) return;
  let justLoggedOut = false;
  try { justLoggedOut = sessionStorage.getItem('textug:logged-out') === '1'; sessionStorage.removeItem('textug:logged-out'); } catch {}
  if (justLoggedOut) return; // you just logged out: don't pop the picker straight away
  let cred = null;
  try { cred = await navigator.credentials.get({ password: true, mediation: 'optional' }); } catch {}
  if (!cred?.password || forms.signin.hidden) return;
  forms.signin.elements.username.value = cred.id;
  forms.signin.elements.password.value = cred.password;
  forms.signin.requestSubmit();
}

// After signing in: switch straight to anonymous mode. The chat page shows how it went.
async function goAnonymous() {
  let notice = 'on';
  try {
    await post('/api/anon/enable');
  } catch {
    notice = 'login-unpaid'; // e.g. the free week is over: the chat page opens the payment dialog
  }
  try { sessionStorage.setItem('textug:anon-notice', notice); } catch {}
}

// "Log in anonymously" switch: remembered on this device, and it relabels the button.
const ANON_PREF = 'textug:login-anon';
for (const form of Object.values(forms)) {
  const box = form.elements.anon;
  const button = form.querySelector('button[type=submit]');
  const sync = () => {
    button.textContent = box.checked ? button.dataset.anonLabel : button.dataset.label;
    form.classList.toggle('anon-on', box.checked);
  };
  try { box.checked = localStorage.getItem(ANON_PREF) === '1'; } catch {}
  box.addEventListener('change', () => {
    try { localStorage.setItem(ANON_PREF, box.checked ? '1' : '0'); } catch {}
    for (const f of Object.values(forms)) if (f !== form) { f.elements.anon.checked = box.checked; f.elements.anon.dispatchEvent(new Event('sync')); }
    sync();
  });
  box.addEventListener('sync', sync);
  sync();
}

function wire(form, url, validate) {
  const errorEl = form.querySelector('.error');
  const button = form.querySelector('button[type=submit]');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    errorEl.textContent = '';
    const { anon, ...values } = Object.fromEntries(new FormData(form));
    const problem = validate?.(values);
    if (problem) return (errorEl.textContent = problem);
    button.disabled = true;
    try {
      const data = await post(url, values);
      await savePassword(values.username, values.password, data.user?.displayName);
      if (anon) await goAnonymous();
      location.href = '/chat';
    } catch (err) {
      errorEl.textContent = err.message;
      button.disabled = false;
    }
  });
}

wire(forms.signin, '/api/signin', (v) => (!v.username || !v.password ? 'Enter your username and password.' : null));
signInWithSavedPassword();

wire(forms.signup, '/api/signup', (v) => {
  if (!/^[A-Za-z0-9_]{3,20}$/.test(v.username)) return 'Username must be 3–20 letters, numbers or underscores.';
  if (v.password.length < 8) return 'Password must be at least 8 characters.';
  if (v.password !== v.confirm) return 'Passwords do not match.';
  return null;
});
