/* Anonymous mode: switch your account to a random anonymous identity. Free for 7 days from the
   first time you use it, then GH₵ 10 for 30 days through Paystack (Mobile Money or card).
   Uses helpers and state from chat.js (el, $, toast, socket, state, renderMe, closeMenu). */

const anonDialog = $('anon-dialog');
const cedis = (pesewas) => `GH₵ ${(pesewas / 100).toFixed(pesewas % 100 ? 2 : 0)}`;
const fmtDate = (t) => new Date(t).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
function daysLeft(t) {
  const d = Math.ceil((t - Date.now()) / 86400000);
  return d <= 1 ? 'less than a day' : `${d} days`;
}

// A one-line summary of where you stand.
function anonSummary(s) {
  if (!s) return '';
  if (s.paidUntil) return `Paid until ${fmtDate(s.paidUntil)}`;
  if (!s.trialStartedAt) return `${s.trialDays}-day free trial available`;
  if (s.onTrial) return `Free trial · ${daysLeft(s.trialEndsAt)} left`;
  return `Trial ended · ${cedis(s.price)} for ${s.periodDays} days`;
}

async function api(url, body) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { const err = new Error(data.error || 'Something went wrong.'); err.data = data; throw err; }
  return data;
}

// Reload as the other identity (the server already moved this browser's session).
function switchIdentity() {
  window.textugSwitching = true;
  try { sessionStorage.removeItem('textug:active'); } catch {}
  location.href = '/chat';
}

async function setAnonMode(on) {
  $('anon-error').textContent = '';
  try {
    await api(on ? '/api/anon/enable' : '/api/anon/disable');
    try { sessionStorage.setItem('textug:anon-notice', on ? 'on' : 'off'); } catch {}
    switchIdentity();
  } catch (err) {
    if (err.data?.needsPayment) {
      state.me.anon = err.data.status;
      renderAnonDialog();
    }
    $('anon-error').textContent = err.message;
  }
}

// ---------- the dialog ----------

function renderAnonDialog() {
  const me = state.me;
  const s = me.anon;
  const persona = me.isPersona;
  const canPay = !!s && (!!s.trialStartedAt || !s.active); // offer payment once the trial has started
  let status;
  if (persona) {
    status = el('div', { class: 'anon-box on' },
      el('strong', {}, `You’re anonymous as “${me.displayName}”`),
      el('small', {}, `${anonSummary(s)}. Your real account is @${me.account.username} (only you can see this).`));
  } else if (!s?.active) {
    status = el('div', { class: 'anon-box ended' },
      el('strong', {}, 'Your free week is over'),
      el('small', {}, `Pay ${cedis(s.price)} to use anonymous mode for ${s.periodDays} days.`));
  } else {
    status = el('div', { class: 'anon-box' }, el('strong', {}, anonSummary(s)),
      el('small', {}, s.trialStartedAt ? `Your trial ends ${fmtDate(s.trialEndsAt)}.` : 'Your 7 days start the first time you turn it on.'));
  }
  $('anon-status').replaceChildren(status);

  // payment: after the trial has started (to extend) or once it has ended
  $('anon-pay-form').hidden = !canPay;
  $('anon-pay-form').querySelector('button').textContent = s?.paidUntil
    ? `Add ${s.periodDays} more days · ${cedis(s.price)}`
    : `Pay ${cedis(s?.price ?? 1000)} with Paystack`;
  $('anon-pay-form').querySelector('button').disabled = !s?.paymentsEnabled;
  $('anon-pay-form').querySelector('small').textContent = s?.paymentsEnabled
    ? 'You’ll be taken to Paystack’s secure page to pay, then brought back here.'
    : 'Payments aren’t switched on for this server yet (the owner needs to add a Paystack key).';

  $('anon-actions').replaceChildren(
    el('button', { type: 'button', class: 'btn secondary', onclick: () => anonDialog.close() }, 'Close'),
    persona
      ? el('button', { type: 'button', class: 'btn primary', onclick: () => setAnonMode(false) }, `Switch back to ${me.account.displayName}`)
      : s?.active
        ? el('button', { type: 'button', class: 'btn anon-gold', onclick: () => setAnonMode(true) },
          s.trialStartedAt ? 'Turn on anonymous mode' : 'Start free trial')
        : null
  );
}

function openAnonDialog() {
  if (!state.me) return;
  if (state.me.isAnon && !state.me.isPersona) {
    toast('Create an account first, then you can use anonymous mode.');
    return openPublicDialog();
  }
  $('anon-error').textContent = '';
  renderAnonDialog();
  anonDialog.showModal();
}

$('anon-pay-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const button = e.currentTarget.querySelector('button');
  $('anon-error').textContent = '';
  button.disabled = true;
  try {
    const { url } = await api('/api/anon/pay', { email: e.currentTarget.elements.email.value });
    location.href = url; // Paystack's checkout; it sends us back to /chat?anon=paid
  } catch (err) {
    $('anon-error').textContent = err.message;
    button.disabled = false;
  }
});

// ---------- profile menu, top-bar chip ----------

function anonMenuItems() {
  const me = state.me;
  if (!me || (me.isAnon && !me.isPersona)) return [];
  const item = (icon, label, sub, onclick, cls = '') => el('button', { type: 'button', class: `menu-item ${cls}`, role: 'menuitem', onclick: () => { closeMenu(); onclick(); } },
    el('span', { class: 'menu-icon' }, icon), el('span', { class: 'menu-item-text' }, el('span', {}, label), sub ? el('small', {}, sub) : null));
  if (me.isPersona) {
    return [
      item(icon('person'), `Switch back to ${me.account.displayName}`, 'Leave anonymous mode', () => setAnonMode(false), 'anon-item'),
      item(icon('incognito'), 'Anonymous mode', anonSummary(me.anon), openAnonDialog),
    ];
  }
  return [item(icon('incognito'), me.anon?.active ? 'Go anonymous' : 'Anonymous mode', anonSummary(me.anon), openAnonDialog, 'anon-item')];
}

function renderAnonChip() {
  const persona = !!state.me?.isPersona;
  $('anon-chip').hidden = !persona;
  document.body.classList.toggle('is-anon', persona);
}
$('anon-chip').addEventListener('click', openAnonDialog);

// In anonymous mode, things that need your real account point you back to it.
const realOpenPublicDialog = openPublicDialog;
openPublicDialog = function openPublicDialogOrAnon() {
  if (state.me?.isPersona) return openAnonDialog();
  return realOpenPublicDialog();
};

// ---------- live updates & notices ----------

socket.on('init', (data) => {
  renderAnonChip();
  let notice = null;
  try { notice = sessionStorage.getItem('textug:anon-notice'); sessionStorage.removeItem('textug:anon-notice'); } catch {}
  if (notice === 'on') toast(`You’re anonymous now as “${data.me.displayName}”.`);
  if (notice === 'off') toast(`Welcome back, ${data.me.displayName}.`);
  if (notice === 'login-unpaid') { toast('You’re logged in with your account. Your free week of anonymous mode is over, so pay to keep using it.'); setTimeout(openAnonDialog, 400); }
  if (notice === 'expired') { toast('Your anonymous access has ended, so you’re back on your account.'); setTimeout(openAnonDialog, 400); }

  // back from Paystack
  const params = new URLSearchParams(location.search);
  const result = params.get('anon');
  if (result) {
    history.replaceState(null, '', location.pathname);
    if (result === 'paid') toast(`Payment received. Anonymous mode is yours until ${fmtDate(data.me.anon?.paidUntil ?? Date.now())}.`);
    else toast('The payment didn’t go through. You haven’t been charged. Please try again.');
    setTimeout(openAnonDialog, 400);
  }
});
socket.on('me', renderAnonChip);
socket.on('anon:status', (status) => {
  if (!state.me) return;
  state.me.anon = status;
  renderMe();
  if (anonDialog.open) renderAnonDialog();
});
socket.on('anon:expired', () => {
  try { sessionStorage.setItem('textug:anon-notice', 'expired'); } catch {}
  switchIdentity();
});
