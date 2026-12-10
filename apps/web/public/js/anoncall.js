/* Anon Call: random 1:1 audio or video calls between people in anonymous mode.
   The server pairs people from a queue and relays WebRTC signaling; audio and video go between
   the two browsers. Uses helpers and state from chat.js (el, $, avatar, toast, socket, state),
   getMedia / getIceServers from calls.js, openReport from safety.js and openAnonDialog from anonmode.js. */

let rc = null; // { kind, local, matchId, role, peer, pc, pending, startedAt, timer }

const rcStage = $('rc-stage');
const rcLobby = $('rc-lobby');

function isInAnonCall() { return !!rc; }

// ---------- lobby ----------

function renderRcLobby() {
  const me = state.me;
  if (!me) return;
  const persona = !!me.isPersona;
  let gate = null;
  if (!persona) {
    const canAnon = !(me.isAnon && !me.isPersona);
    gate = el('div', { class: 'anon-box rc-gate' },
      el('strong', {}, 'Anonymous mode is off'),
      el('small', {}, me.anon?.active
        ? 'Turn on anonymous mode to start. You get 7 days free, then GH₵ 10 for 30 days.'
        : 'Anon Call is part of anonymous mode (GH₵ 10 for 30 days).'),
      canAnon ? el('button', { type: 'button', class: 'btn anon-gold', onclick: () => openAnonDialog() },
        me.anon?.active ? 'Turn on anonymous mode' : 'Get anonymous mode') : null);
  }
  $('rc-gate').replaceChildren(...(gate ? [gate] : []));
  document.querySelectorAll('.rc-go').forEach((b) => { b.disabled = !persona; });
}

function renderRcCount(c) {
  if (!c) return;
  const looking = c.waiting.audio + c.waiting.video;
  const parts = [];
  if (looking) parts.push(`${looking} ${looking === 1 ? 'person' : 'people'} looking (${c.waiting.audio} audio · ${c.waiting.video} video)`);
  if (c.inCalls) parts.push(`${c.inCalls} in calls`);
  $('rc-count').textContent = parts.length ? parts.join(' · ') : 'Nobody is looking right now. Start a call and wait for the next person.';
}

socket.on('rcall:count', renderRcCount);
document.addEventListener('viewshown', (e) => {
  if (e.detail === 'anoncall') {
    renderRcLobby();
    socket.emit('rcall:count', renderRcCount);
  } else if (rc) {
    stopAnonCall(); // leaving the section ends the call
    toast('Anon Call ended.');
  }
});
socket.on('init', () => { if (state.view === 'anoncall') { renderRcLobby(); socket.emit('rcall:count', renderRcCount); } });
socket.on('me', () => renderRcLobby());
socket.on('anon:status', () => renderRcLobby());

// ---------- the call screen ----------

function setRcStatus(text) { $('rc-status').textContent = text; }

function showStage() {
  rcLobby.hidden = true;
  rcStage.hidden = false;
  rcStage.classList.toggle('video', rc.kind === 'video');
  $('rc-local').srcObject = rc.kind === 'video' ? rc.local : null;
  $('rc-cam').hidden = rc.kind !== 'video';
  setRcMuted(false);
  setRcCamOff(false);
}

function showSearching(text = 'Looking for someone…') {
  rcStage.classList.remove('connected');
  $('rc-avatar').replaceChildren(el('span', { class: 'avatar xl rc-search-avatar' }, icon('incognito')));
  $('rc-name').textContent = 'Anon Call';
  setRcStatus(text);
  $('rc-next').disabled = true;
  $('rc-report').disabled = true;
}

function setRcMuted(muted) {
  rc?.local?.getAudioTracks().forEach((t) => { t.enabled = !muted; });
  $('rc-mute').setAttribute('aria-pressed', String(muted));
  $('rc-mute').classList.toggle('off', muted);
  $('rc-mute').setAttribute('aria-label', muted ? 'Unmute microphone' : 'Mute microphone');
}
function setRcCamOff(off) {
  rc?.local?.getVideoTracks().forEach((t) => { t.enabled = !off; });
  $('rc-cam').setAttribute('aria-pressed', String(off));
  $('rc-cam').classList.toggle('off', off);
  $('rc-cam').setAttribute('aria-label', off ? 'Turn camera on' : 'Turn camera off');
}

// Close the connection to the current person (the local camera/mic stay on for the next one).
function dropPeer() {
  if (!rc) return;
  clearInterval(rc.timer);
  try { rc.pc?.close(); } catch {}
  Object.assign(rc, { matchId: null, role: null, peer: null, pc: null, pending: [], startedAt: null, timer: null });
  $('rc-remote').srcObject = null;
}

function stopAnonCall({ notify = true } = {}) {
  if (!rc) return;
  if (notify) socket.emit('rcall:leave');
  dropPeer();
  rc.local?.getTracks().forEach((t) => t.stop());
  rc = null;
  $('rc-local').srcObject = null;
  rcStage.hidden = true;
  rcStage.classList.remove('connected', 'video');
  rcLobby.hidden = false;
  renderRcLobby();
  socket.emit('rcall:count', renderRcCount);
}

async function startAnonCall(kind) {
  if (rc) return;
  if (!state.me?.isPersona) return openAnonDialog();
  if ((typeof activeCall !== 'undefined' && activeCall) || (typeof isInGroupCall === 'function' && isInGroupCall())) {
    return toast('You are already in a call.');
  }
  let local;
  try { local = await getMedia(kind); } catch (err) { return toast(err.message); }
  rc = { kind, local, matchId: null, pending: [] };
  showStage();
  showSearching('Connecting…');
  socket.emit('rcall:join', { kind }, (res) => {
    if (res?.error) {
      toast(res.error);
      stopAnonCall({ notify: false });
      if (res.needsAnon) openAnonDialog();
    }
  });
}

document.querySelectorAll('.rc-go').forEach((b) => b.addEventListener('click', () => startAnonCall(b.dataset.kind)));
$('rc-mute').addEventListener('click', () => setRcMuted($('rc-mute').getAttribute('aria-pressed') !== 'true'));
$('rc-cam').addEventListener('click', () => setRcCamOff($('rc-cam').getAttribute('aria-pressed') !== 'true'));
$('rc-stop').addEventListener('click', () => stopAnonCall());

function nextPerson() {
  if (!rc?.matchId) return;
  dropPeer();
  showSearching();
  socket.emit('rcall:next', (res) => { if (res?.error) toast(res.error); });
}
$('rc-next').addEventListener('click', nextPerson);

$('rc-report').addEventListener('click', () => {
  const peer = rc?.peer;
  if (!peer) return;
  nextPerson(); // stop seeing them right away
  openReport(peer.id, null, peer.displayName);
});

// ---------- matching & WebRTC ----------

const rcSignal = (data) => rc?.matchId && socket.emit('rcall:signal', { matchId: rc.matchId, data });

async function rcPeer() {
  const c = rc;
  const servers = await getIceServers();
  if (rc !== c || c.pc) return c.pc;
  // With a TURN server, send everything through it so strangers never learn each other's IP address.
  const hasTurn = servers.some((s) => [].concat(s.urls).some((u) => /^turns?:/.test(u)));
  const pc = new RTCPeerConnection({ iceServers: servers, ...(hasTurn ? { iceTransportPolicy: 'relay' } : {}) });
  c.pc = pc;
  const matchId = c.matchId;
  c.local.getTracks().forEach((t) => pc.addTrack(t, c.local));
  pc.addEventListener('icecandidate', (e) => { if (e.candidate) rcSignal({ candidate: e.candidate.toJSON() }); });
  pc.addEventListener('track', (e) => { $('rc-remote').srcObject = e.streams[0]; });
  pc.addEventListener('connectionstatechange', () => {
    if (rc !== c || c.matchId !== matchId) return;
    if (pc.connectionState === 'connected' && !c.startedAt) {
      c.startedAt = Date.now();
      rcStage.classList.add('connected');
      c.timer = setInterval(() => {
        const s = Math.floor((Date.now() - c.startedAt) / 1000);
        setRcStatus(`${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`);
      }, 500);
      setRcStatus('0:00');
    }
    if (pc.connectionState === 'failed') {
      toast('Couldn’t connect to that person. Finding someone else…');
      nextPerson();
    }
  });
  return pc;
}

socket.on('rcall:waiting', () => { if (rc && !rc.matchId) showSearching(); });

socket.on('rcall:matched', async ({ matchId, kind, peer, role }) => {
  if (!rc || kind !== rc.kind) return;
  dropPeer();
  Object.assign(rc, { matchId, role, peer, pending: [] });
  $('rc-avatar').replaceChildren(avatar(peer, 'xl'));
  $('rc-name').textContent = peer.displayName;
  setRcStatus('Connecting…');
  $('rc-next').disabled = false;
  $('rc-report').disabled = false;
  if (role !== 'caller') return; // the other side waits for our offer
  try {
    const pc = await rcPeer();
    if (rc?.matchId !== matchId) return;
    await pc.setLocalDescription(await pc.createOffer());
    rcSignal({ sdp: pc.localDescription.toJSON() });
  } catch (err) { console.warn('anon call offer error', err); }
});

socket.on('rcall:signal', async ({ matchId, data }) => {
  const c = rc;
  if (!c || c.matchId !== matchId) return;
  try {
    if (data.sdp) {
      const pc = c.pc || await rcPeer();
      if (rc !== c || c.matchId !== matchId) return;
      await pc.setRemoteDescription(data.sdp);
      if (data.sdp.type === 'offer') {
        await pc.setLocalDescription(await pc.createAnswer());
        rcSignal({ sdp: pc.localDescription.toJSON() });
      }
      for (const cand of c.pending.splice(0)) await pc.addIceCandidate(cand);
    } else if (data.candidate) {
      if (c.pc?.remoteDescription) await c.pc.addIceCandidate(data.candidate);
      else c.pending.push(data.candidate);
    }
  } catch (err) {
    console.warn('anon call signaling error', err);
  }
});

// The other person skipped or left: the server has already put us back in the queue.
socket.on('rcall:ended', ({ matchId }) => {
  if (!rc || rc.matchId !== matchId) return;
  dropPeer();
  showSearching('They left. Looking for someone new…');
});

socket.on('disconnect', () => { if (rc) { stopAnonCall({ notify: false }); toast('Anon Call ended: you lost connection.'); } });
