/* Group audio/video calls: a small "mesh" — every participant connects directly to every other.
   The newest person to join sends an offer to each person already in the call.
   Uses helpers from chat.js (el, $, avatar, groupAvatar, toast, socket, state, renderLists, renderHeader)
   and calls.js (CALL_ICONS, getMedia, getIceServers, iceServers, startRing, stopRing, activeCall). */

let gcall = null; // { id, groupId, kind, local, peers: Map(socketId -> peer), startedAt, timer, mic, cam, selfTile }
let gcallRing = null; // { callId, groupId, kind, from, timer }

const isInGroupCall = () => !!gcall;

// ---------- status of calls in your groups ----------

socket.on('init', (d) => {
  state.groupCalls = new Map((d.groupCalls || []).map((s) => [s.groupId, s]));
  renderLists();
  renderHeader();
});

socket.on('gcall:status', (s) => {
  if (s.callId) state.groupCalls.set(s.groupId, s);
  else state.groupCalls.delete(s.groupId);
  if (gcallRing?.groupId === s.groupId && !s.callId) closeGroupRing();
  renderLists();
  renderHeader();
  if (gcall?.groupId === s.groupId) updateGroupCallStatus();
});

// Header buttons in a group: start a call, or join the one in progress.
function renderGroupCallActions() {
  const gid = state.active?.id;
  if (state.active?.type !== 'group' || !state.groups.has(gid)) return;
  const live = state.groupCalls.get(gid);
  const box = $('chat-actions');
  if (live) {
    const inIt = gcall?.id === live.callId;
    box.prepend(el('button', {
      type: 'button', class: 'btn small success join-call', disabled: inIt,
      onclick: () => joinGroupCall(live.callId, live.kind),
    }, inIt ? 'In call' : [icon(live.kind === 'video' ? 'videocam' : 'phone'), `Join call · ${live.userIds.length}`]));
    return;
  }
  const make = (kind, label) => {
    const b = el('button', { type: 'button', class: 'round-btn accent', title: label, 'aria-label': label, onclick: () => startGroupCall(gid, kind) });
    b.innerHTML = CALL_ICONS[kind === 'video' ? 'video' : 'phone'];
    return b;
  };
  box.prepend(make('audio', 'Start group audio call'), make('video', 'Start group video call'));
}

// ---------- start / join / leave ----------

function startGroupCall(groupId, kind) {
  if (gcall || activeCall) return toast('You are already in a call.');
  socket.emit('gcall:start', { groupId, kind }, (res) => {
    if (res?.error) return toast(res.error);
    joinGroupCall(res.callId, res.kind);
  });
}

async function joinGroupCall(callId, kind) {
  if (gcall?.id === callId) return showGroupCallUi();
  if (gcall || activeCall) return toast('You are already in a call.');
  closeGroupRing();

  let local;
  try {
    await getIceServers(); // cached, so peers can be created synchronously below
    local = await getMedia(kind);
  } catch (err) {
    return toast(err.message);
  }

  socket.emit('gcall:join', callId, async (res) => {
    if (res?.error) {
      local.getTracks().forEach((t) => t.stop());
      return toast(res.error);
    }
    gcall = {
      id: callId, groupId: res.groupId, kind: res.kind, local, peers: new Map(),
      startedAt: res.startedAt, mic: true, cam: res.kind === 'video',
    };
    showGroupCallUi();
    renderHeader();
    // We're the newcomer: call everyone who's already here.
    for (const p of res.peers) {
      const peer = addPeer(p.socketId, p.user);
      try {
        await peer.pc.setLocalDescription(await peer.pc.createOffer());
        sendGroupSignal(p.socketId, { sdp: peer.pc.localDescription.toJSON() });
      } catch (err) { console.warn('group call offer failed', err); }
    }
  });
}

function leaveGroupCall() {
  if (!gcall) return;
  socket.emit('gcall:leave', gcall.id);
  cleanupGroupCall();
}

function cleanupGroupCall() {
  const c = gcall;
  gcall = null;
  if (!c) return;
  clearInterval(c.timer);
  for (const peer of c.peers.values()) { try { peer.pc.close(); } catch {} }
  c.local.getTracks().forEach((t) => t.stop());
  $('gc-grid').replaceChildren();
  if ($('gcall-ui').open) $('gcall-ui').close();
  renderHeader();
}

// ---------- peers ----------

const sendGroupSignal = (to, data) => gcall && socket.emit('gcall:signal', { callId: gcall.id, to, data });

function addPeer(socketId, user) {
  const existing = gcall.peers.get(socketId);
  if (existing) return existing;
  const pc = new RTCPeerConnection({ iceServers: iceServers || [] });
  const peer = { socketId, user, pc, pending: [], mic: true, cam: gcall.kind === 'video', connected: false };
  peer.tile = makeTile(user, false);
  gcall.local.getTracks().forEach((t) => pc.addTrack(t, gcall.local));
  pc.addEventListener('icecandidate', (e) => { if (e.candidate) sendGroupSignal(socketId, { candidate: e.candidate.toJSON() }); });
  pc.addEventListener('track', (e) => {
    if (peer.tile.video.srcObject !== e.streams[0]) peer.tile.video.srcObject = e.streams[0];
    peer.tile.video.play?.().catch(() => {});
  });
  pc.addEventListener('connectionstatechange', () => {
    peer.connected = pc.connectionState === 'connected';
    updateTile(peer);
    if (pc.connectionState === 'failed') toast(`Couldn't connect to ${user.displayName}. They may be on a different network.`);
  });
  gcall.peers.set(socketId, peer);
  // let them know whether my mic/camera are on
  sendGroupSignal(socketId, { state: { mic: gcall.mic, cam: gcall.cam } });
  updateTile(peer);
  layoutGrid();
  return peer;
}

function removePeer(socketId) {
  const peer = gcall?.peers.get(socketId);
  if (!peer) return;
  try { peer.pc.close(); } catch {}
  peer.tile.node.remove();
  gcall.peers.delete(socketId);
  layoutGrid();
  updateGroupCallStatus();
}

socket.on('gcall:peer-joined', ({ callId, socketId, user }) => {
  if (gcall?.id !== callId) return;
  addPeer(socketId, user); // they'll send us an offer
  toast(`${user.displayName} joined the call.`);
  updateGroupCallStatus();
});

socket.on('gcall:peer-left', ({ callId, socketId }) => {
  if (gcall?.id !== callId) return;
  const name = gcall.peers.get(socketId)?.user.displayName;
  removePeer(socketId);
  if (name) toast(`${name} left the call.`);
});

socket.on('gcall:signal', async ({ callId, from, fromUser, data }) => {
  if (gcall?.id !== callId) return;
  const peer = gcall.peers.get(from) || addPeer(from, fromUser);
  try {
    if (data.state) {
      peer.mic = !!data.state.mic;
      peer.cam = !!data.state.cam;
      updateTile(peer);
    } else if (data.sdp) {
      await peer.pc.setRemoteDescription(data.sdp);
      if (data.sdp.type === 'offer') {
        await peer.pc.setLocalDescription(await peer.pc.createAnswer());
        sendGroupSignal(from, { sdp: peer.pc.localDescription.toJSON() });
      }
      for (const cand of peer.pending.splice(0)) await peer.pc.addIceCandidate(cand);
    } else if (data.candidate) {
      if (peer.pc.remoteDescription) await peer.pc.addIceCandidate(data.candidate);
      else peer.pending.push(data.candidate);
    }
  } catch (err) {
    console.warn('group call signaling error', err);
  }
});

socket.on('gcall:kicked', ({ callId }) => {
  if (gcall?.id !== callId) return;
  toast('You left the group, so you were removed from its call.');
  cleanupGroupCall();
});

socket.on('disconnect', () => { closeGroupRing(); cleanupGroupCall(); });
window.addEventListener('beforeunload', () => { if (gcall) socket.emit('gcall:leave', gcall.id); });

// ---------- call screen ----------

const MIC_OFF_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.3 2.3 2 3.6l6.5 6.5v1.4a3.5 3.5 0 0 0 5.2 3.05l1.5 1.5A5.5 5.5 0 0 1 6.5 12.5a1 1 0 1 0-2 0 7.5 7.5 0 0 0 6.5 7.43V22a1 1 0 1 0 2 0v-2.07a7.4 7.4 0 0 0 3.6-1.43l3.8 3.8 1.3-1.3L3.3 2.3zM15.5 5.5a3.5 3.5 0 0 0-6.9-.8l6.9 6.9V5.5zm4 7a1 1 0 1 0-2 0c0 .7-.13 1.36-.37 1.97l1.5 1.5c.56-1.04.87-2.22.87-3.47z"/></svg>';

function makeTile(user, self) {
  const video = el('video', { autoplay: true, playsinline: true });
  video.muted = self; // never play your own audio back
  const micOff = el('span', { class: 'gc-mic-off', title: 'Muted' });
  micOff.innerHTML = MIC_OFF_ICON;
  const label = el('span', { class: 'gc-label' }, micOff, el('span', {}, self ? `${user.displayName} (you)` : user.displayName));
  const status = el('span', { class: 'gc-connecting' }, 'Connecting…');
  const node = el('div', { class: `gc-tile ${self ? 'self' : ''}` },
    video,
    el('div', { class: 'gc-avatar' }, avatar(user, 'xl')),
    status,
    label
  );
  return { node, video, micOff, status };
}

function updateTile(peer) {
  const t = peer.tile;
  t.node.classList.toggle('cam-off', !peer.cam || gcall?.kind !== 'video');
  t.node.classList.toggle('mic-muted', !peer.mic);
  t.status.hidden = peer.connected;
}

function layoutGrid() {
  if (!gcall) return;
  const tiles = [gcall.selfTile.node, ...[...gcall.peers.values()].map((p) => p.tile.node)];
  const n = tiles.length;
  const cols = n <= 1 ? 1 : n <= 4 || window.innerWidth <= 760 ? 2 : 3;
  const grid = $('gc-grid');
  grid.style.setProperty('--cols', String(cols));
  grid.style.setProperty('--rows', String(Math.ceil(n / cols)));
  // Only add new tiles; never move existing ones (taking a <video> out of the page pauses it).
  for (const node of tiles) if (node.parentNode !== grid) grid.append(node);
}

function showGroupCallUi() {
  const c = gcall;
  const g = state.groups.get(c.groupId);
  $('gc-title').textContent = g ? g.name : 'Group call';
  if (!c.selfTile) {
    c.selfTile = makeTile(state.me, true);
    c.selfTile.video.srcObject = c.kind === 'video' ? c.local : null;
    c.selfTile.status.hidden = true;
  }
  $('gc-cam').hidden = c.kind !== 'video';
  setGroupMic(true);
  setGroupCam(c.kind === 'video');
  layoutGrid();
  clearInterval(c.timer);
  c.timer = setInterval(updateGroupCallStatus, 1000);
  updateGroupCallStatus();
  if (!$('gcall-ui').open) $('gcall-ui').showModal();
}

function updateGroupCallStatus() {
  if (!gcall) return;
  const s = Math.max(0, Math.floor((Date.now() - gcall.startedAt) / 1000));
  const n = gcall.peers.size + 1;
  const time = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  $('gc-status').textContent = n === 1 ? `Waiting for others to join… · ${time}` : `${n} people · ${time}`;
}

function setGroupMic(on) {
  if (!gcall) return;
  gcall.mic = on;
  gcall.local.getAudioTracks().forEach((t) => { t.enabled = on; });
  $('gc-mute').classList.toggle('off', !on);
  $('gc-mute').setAttribute('aria-pressed', String(!on));
  $('gc-mute').setAttribute('aria-label', on ? 'Mute microphone' : 'Unmute microphone');
  gcall.selfTile.node.classList.toggle('mic-muted', !on);
  broadcastMyState();
}
function setGroupCam(on) {
  if (!gcall) return;
  gcall.cam = on && gcall.kind === 'video';
  gcall.local.getVideoTracks().forEach((t) => { t.enabled = gcall.cam; });
  $('gc-cam').classList.toggle('off', !gcall.cam);
  $('gc-cam').setAttribute('aria-pressed', String(!gcall.cam));
  $('gc-cam').setAttribute('aria-label', gcall.cam ? 'Turn camera off' : 'Turn camera on');
  gcall.selfTile.node.classList.toggle('cam-off', !gcall.cam);
  broadcastMyState();
}
function broadcastMyState() {
  for (const sid of gcall.peers.keys()) sendGroupSignal(sid, { state: { mic: gcall.mic, cam: gcall.cam } });
}

$('gc-mute').addEventListener('click', () => setGroupMic(!gcall?.mic));
$('gc-cam').addEventListener('click', () => setGroupCam(!gcall?.cam));
$('gc-leave').addEventListener('click', leaveGroupCall);
$('gcall-ui').addEventListener('cancel', (e) => e.preventDefault()); // Esc shouldn't hide a live call

// ---------- someone started a call in one of your groups ----------

socket.on('gcall:ring', ({ callId, groupId, groupName, kind, from }) => {
  if (gcall || activeCall) return; // busy: the header still shows "Join call"
  closeGroupRing();
  const g = state.groups.get(groupId) || { id: groupId, name: groupName };
  gcallRing = { callId, groupId, kind };
  $('gci-avatar').replaceChildren(groupAvatar(g, 'xl'));
  $('gci-group').textContent = g.name;
  $('gci-text').textContent = `${from.displayName} started a group ${kind} call`;
  $('gcall-incoming').showModal();
  startRing('incoming');
  gcallRing.timer = setTimeout(closeGroupRing, 30 * 1000); // stop ringing; "Join call" stays in the header
});

function closeGroupRing() {
  if (!gcallRing) return;
  clearTimeout(gcallRing.timer);
  gcallRing = null;
  stopRing();
  if ($('gcall-incoming').open) $('gcall-incoming').close();
}

$('gci-join').addEventListener('click', () => {
  const r = gcallRing;
  if (r) joinGroupCall(r.callId, r.kind);
});
$('gci-ignore').addEventListener('click', closeGroupRing);
$('gcall-incoming').addEventListener('cancel', (e) => { e.preventDefault(); closeGroupRing(); });
socket.on('gcall:taken', ({ callId }) => { if (gcallRing?.callId === callId) closeGroupRing(); });
