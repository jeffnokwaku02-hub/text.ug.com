/* 1:1 audio & video calls over WebRTC. The server only relays signaling (offers, answers, ICE).
   Uses helpers and state from chat.js (el, $, avatar, toast, socket, state). */

const CALL_ICONS = {
  phone: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.6 10.8a15.1 15.1 0 0 0 6.6 6.6l2.2-2.2a1 1 0 0 1 1-.25c1.1.37 2.3.57 3.6.57a1 1 0 0 1 1 1V20a1 1 0 0 1-1 1A17 17 0 0 1 3 4a1 1 0 0 1 1-1h3.5a1 1 0 0 1 1 1c0 1.25.2 2.45.57 3.57a1 1 0 0 1-.25 1.02l-2.2 2.2z"/></svg>',
  video: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h11a2 2 0 0 1 2 2v1.5l4-2.5v10l-4-2.5V16a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2z"/></svg>',
};

let activeCall = null; // { id, kind, role, peer, pc, local, pending, startedAt, timer }
let incomingCall = null; // { id, kind, from }
let iceServers = null;

// Call buttons, used in the DM header and in pop-up chat windows.
function callButtons(userId) {
  const make = (kind, label) => {
    const b = el('button', { type: 'button', class: 'round-btn accent', title: label, 'aria-label': label, onclick: () => startCall(userId, kind) });
    b.innerHTML = CALL_ICONS[kind === 'video' ? 'video' : 'phone'];
    return b;
  };
  return [make('audio', 'Start audio call'), make('video', 'Start video call')];
}

function renderCallActions() {
  const c = state.active;
  if (c?.type !== 'dm' || !state.people.has(c.id)) return;
  $('chat-actions').prepend(...callButtons(c.id));
}

async function getIceServers() {
  if (!iceServers) {
    iceServers = await fetch('/api/ice').then((r) => r.json()).then((d) => d.iceServers || []).catch(() => []);
  }
  return iceServers;
}

async function getMedia(kind) {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error(window.isSecureContext ? 'Calls are not supported in this browser.' : 'Calls need a secure connection (https or localhost).');
  }
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: true,
      video: kind === 'video' ? { width: { ideal: 1280 }, height: { ideal: 720 } } : false,
    });
  } catch (err) {
    throw new Error(kind === 'video'
      ? 'Camera or microphone access was blocked. Allow it in your browser to make video calls.'
      : 'Microphone access was blocked. Allow it in your browser to make calls.');
  }
}

// ---------- ringing (generated tones, no audio files needed) ----------

let ringCtx = null;
let ringTimer = null;
function startRing(kind = 'incoming') {
  stopRing();
  try {
    ringCtx = new AudioContext();
    const beep = () => {
      const now = ringCtx.currentTime;
      const tones = kind === 'incoming' ? [[880, 0], [660, 0.25]] : [[440, 0]];
      for (const [freq, at] of tones) {
        const osc = ringCtx.createOscillator();
        const gain = ringCtx.createGain();
        osc.frequency.value = freq;
        gain.gain.setValueAtTime(0.0001, now + at);
        gain.gain.exponentialRampToValueAtTime(0.12, now + at + 0.03);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + at + (kind === 'incoming' ? 0.22 : 0.9));
        osc.connect(gain).connect(ringCtx.destination);
        osc.start(now + at);
        osc.stop(now + at + 1);
      }
    };
    beep();
    ringTimer = setInterval(beep, kind === 'incoming' ? 1600 : 3000);
  } catch { /* audio not available: the visual prompt is enough */ }
}
function stopRing() {
  clearInterval(ringTimer);
  ringTimer = null;
  ringCtx?.close().catch(() => {});
  ringCtx = null;
}

// ---------- call screen ----------

const callUi = $('call-ui');

function showCallUi() {
  const c = activeCall;
  $('call-avatar').replaceChildren(avatar(c.peer, 'xl'));
  $('call-name').textContent = c.peer.displayName;
  $('call-local').srcObject = c.kind === 'video' ? c.local : null;
  $('call-stage').classList.toggle('video', c.kind === 'video');
  $('call-stage').classList.remove('connected');
  $('call-cam').hidden = c.kind !== 'video';
  setMuted(false);
  setCamOff(false);
  if (!callUi.open) callUi.showModal();
}

function setCallStatus(text) { $('call-status').textContent = text; }

function startCallTimer() {
  const c = activeCall;
  c.startedAt = Date.now();
  $('call-stage').classList.add('connected');
  c.timer = setInterval(() => {
    const s = Math.floor((Date.now() - c.startedAt) / 1000);
    setCallStatus(`${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`);
  }, 500);
  setCallStatus('0:00');
}

function setMuted(muted) {
  activeCall?.local?.getAudioTracks().forEach((t) => { t.enabled = !muted; });
  $('call-mute').setAttribute('aria-pressed', String(muted));
  $('call-mute').classList.toggle('off', muted);
  $('call-mute').setAttribute('aria-label', muted ? 'Unmute microphone' : 'Mute microphone');
}
function setCamOff(off) {
  activeCall?.local?.getVideoTracks().forEach((t) => { t.enabled = !off; });
  $('call-cam').setAttribute('aria-pressed', String(off));
  $('call-cam').classList.toggle('off', off);
  $('call-cam').setAttribute('aria-label', off ? 'Turn camera on' : 'Turn camera off');
}

$('call-mute').addEventListener('click', () => setMuted($('call-mute').getAttribute('aria-pressed') !== 'true'));
$('call-cam').addEventListener('click', () => setCamOff($('call-cam').getAttribute('aria-pressed') !== 'true'));
$('call-hangup').addEventListener('click', hangUp);
callUi.addEventListener('cancel', (e) => e.preventDefault()); // Esc shouldn't silently hide a live call

function cleanupCall() {
  const c = activeCall;
  activeCall = null;
  stopRing();
  if (!c) return;
  clearInterval(c.timer);
  clearTimeout(c.ringTimer);
  c.local?.getTracks().forEach((t) => t.stop());
  try { c.pc?.close(); } catch {}
  $('call-remote').srcObject = null;
  $('call-local').srcObject = null;
  if (callUi.open) callUi.close();
}

function hangUp() {
  if (activeCall?.id) socket.emit('call:end', activeCall.id);
  cleanupCall();
}

// ---------- WebRTC ----------

const sendSignal = (data) => activeCall?.id && socket.emit('call:signal', { callId: activeCall.id, data });

async function createPeer() {
  const c = activeCall;
  const servers = await getIceServers();
  if (c.pc) return c.pc; // created meanwhile by another signal
  const pc = new RTCPeerConnection({ iceServers: servers });
  c.pc = pc;
  c.pending ||= []; // candidates that arrived before the offer/answer was applied
  c.local.getTracks().forEach((t) => pc.addTrack(t, c.local));
  pc.addEventListener('icecandidate', (e) => { if (e.candidate) sendSignal({ candidate: e.candidate.toJSON() }); });
  pc.addEventListener('track', (e) => { $('call-remote').srcObject = e.streams[0]; });
  pc.addEventListener('connectionstatechange', () => {
    if (activeCall !== c) return;
    if (pc.connectionState === 'connected' && !c.startedAt) startCallTimer();
    if (pc.connectionState === 'failed') {
      toast('The call could not connect. If you are on different networks, the server needs ICE_SERVERS set up.');
      hangUp();
    }
  });
  return pc;
}

async function startCall(userId, kind) {
  if (activeCall || (typeof isInGroupCall === 'function' && isInGroupCall())) return toast('You are already in a call.');
  const peer = state.people.get(userId);
  if (!peer) return toast('User not found.');
  if (!peer.online) return toast(`${peer.displayName} is offline right now.`);

  let local;
  try { local = await getMedia(kind); } catch (err) { return toast(err.message); }

  activeCall = { id: null, kind, role: 'caller', peer, local };
  showCallUi();
  setCallStatus('Calling…');
  socket.emit('call:invite', { to: userId, kind }, (res) => {
    if (!activeCall || activeCall.local !== local) return;
    if (res?.error) { toast(res.error); return cleanupCall(); }
    activeCall.id = res.callId;
    setCallStatus('Ringing…');
    startRing('outgoing');
    // nobody answered: tell the server, which ends the call and logs it as missed
    const c = activeCall;
    c.ringTimer = setTimeout(() => { if (activeCall === c && !c.accepted) socket.emit('call:timeout', c.id); }, 35 * 1000);
  });
}

socket.on('call:accepted', async ({ callId }) => {
  const c = activeCall;
  if (!c || c.id !== callId) return;
  c.accepted = true;
  clearTimeout(c.ringTimer);
  stopRing();
  setCallStatus('Connecting…');
  const pc = await createPeer();
  await pc.setLocalDescription(await pc.createOffer());
  sendSignal({ sdp: pc.localDescription.toJSON() });
});

socket.on('call:signal', async ({ callId, data }) => {
  const c = activeCall;
  if (!c || c.id !== callId) return;
  try {
    if (data.sdp) {
      const pc = c.pc || await createPeer();
      await pc.setRemoteDescription(data.sdp);
      if (data.sdp.type === 'offer') {
        await pc.setLocalDescription(await pc.createAnswer());
        sendSignal({ sdp: pc.localDescription.toJSON() });
      }
      for (const cand of c.pending.splice(0)) await pc.addIceCandidate(cand);
    } else if (data.candidate) {
      if (c.pc?.remoteDescription) await c.pc.addIceCandidate(data.candidate);
      else c.pending?.push(data.candidate);
    }
  } catch (err) {
    console.warn('call signaling error', err);
  }
});

// ---------- incoming calls ----------

const incomingUi = $('call-incoming');

socket.on('call:incoming', ({ callId, kind, from }) => {
  if (activeCall) return socket.emit('call:decline', callId); // busy here (e.g. call in another tab)
  incomingCall = { id: callId, kind, from };
  $('ci-avatar').replaceChildren(avatar(from, 'xl'));
  $('ci-name').textContent = from.displayName;
  $('ci-kind').textContent = kind === 'video' ? 'Incoming video call…' : 'Incoming audio call…';
  if (!incomingUi.open) incomingUi.showModal();
  startRing('incoming');
  // stop ringing if the caller's tab vanished without hanging up
  clearTimeout(incomingTimer);
  incomingTimer = setTimeout(() => { if (incomingCall?.id === callId) closeIncoming(); }, 40 * 1000);
  if (document.hidden && 'Notification' in window && Notification.permission === 'granted') {
    try { new Notification(`${from.displayName} is calling you`, { body: kind === 'video' ? 'Video call' : 'Audio call' }); } catch {}
  }
});

let incomingTimer = null;
function closeIncoming() {
  clearTimeout(incomingTimer);
  incomingCall = null;
  stopRing();
  if (incomingUi.open) incomingUi.close();
}

$('ci-decline').addEventListener('click', () => {
  if (incomingCall) socket.emit('call:decline', incomingCall.id);
  closeIncoming();
});
incomingUi.addEventListener('cancel', (e) => { e.preventDefault(); $('ci-decline').click(); });

$('ci-accept').addEventListener('click', async () => {
  const inc = incomingCall;
  if (!inc) return;
  closeIncoming();
  let local;
  try {
    local = await getMedia(inc.kind);
  } catch (err) {
    toast(err.message);
    return socket.emit('call:decline', inc.id);
  }
  const peer = state.people.get(inc.from.id) || inc.from;
  activeCall = { id: inc.id, kind: inc.kind, role: 'callee', peer, local, pending: [] };
  showCallUi();
  setCallStatus('Connecting…');
  socket.emit('call:accept', inc.id, (res) => {
    if (res?.error) { toast(res.error); cleanupCall(); }
  });
});

socket.on('call:taken', ({ callId }) => {
  if (incomingCall?.id === callId) closeIncoming(); // answered in another tab
});

const END_REASONS = {
  declined: 'Call declined.',
  'no-answer': 'No answer.',
  cancelled: 'Call cancelled.',
  disconnected: 'Call dropped: the other person disconnected.',
  ended: 'Call ended.',
};
socket.on('call:ended', ({ callId, reason }) => {
  if (incomingCall?.id === callId) closeIncoming();
  if (activeCall?.id === callId) {
    toast(END_REASONS[reason] || 'Call ended.');
    cleanupCall();
  }
});

socket.on('disconnect', () => { closeIncoming(); cleanupCall(); });
socket.on('init', () => { getIceServers(); });
window.addEventListener('beforeunload', () => { if (activeCall?.id) socket.emit('call:end', activeCall.id); });
