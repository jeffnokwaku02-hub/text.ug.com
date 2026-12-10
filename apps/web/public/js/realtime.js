/* The live connection to TextUG, with the same small interface Socket.IO had, so the rest of the
   page code didn't have to change:

     const socket = io();
     socket.emit('message', payload, (reply) => …)   // sends an action to /api/rpc
     socket.on('message', (m) => …)                  // live updates from the server

   Live updates arrive over Ably on Vercel, or over a plain event stream when running locally.
   Extra events this adds: 'presence' { userId, online } and 'presence:sync' [userIds]. */

(function () {
  // Actions that don't need to wait their turn behind slower ones.
  const PARALLEL = new Set(['typing', 'read', 'viewStory', 'call:signal', 'gcall:signal', 'rcall:signal', 'rcall:count']);

  function io() {
    const listeners = new Map();
    const fire = (event, ...args) => {
      for (const fn of [...(listeners.get(event) || [])]) {
        try { fn(...args); } catch (err) { console.error(`Error in "${event}" handler`, err); }
      }
    };

    let conn = null;
    let tag = null;
    let userId = null;
    let transport = null; // { close() }
    let ready = false; // the page has received 'init'
    let buffered = [];
    let connecting = null;
    let retryTimer = null;
    let waiters = [];
    let queue = Promise.resolve();
    const presence = new Map(); // userId -> Set of tab ids

    const socket = {
      connected: false,
      id: null,
      on(event, fn) {
        if (!listeners.has(event)) listeners.set(event, []);
        listeners.get(event).push(fn);
        return socket;
      },
      off(event, fn) {
        listeners.set(event, (listeners.get(event) || []).filter((f) => f !== fn));
        return socket;
      },
      emit(event, ...args) {
        const ack = typeof args[args.length - 1] === 'function' ? args.pop() : null;
        send(event, args, ack);
        return socket;
      },
    };

    // ---------- sending actions ----------

    const whenConnected = () => (socket.connected ? Promise.resolve() : new Promise((resolve) => waiters.push(resolve)));

    function send(event, args, ack) {
      const run = async () => {
        await whenConnected();
        let res;
        try {
          res = await fetch('/api/rpc', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ e: event, a: args.map((v) => (v === undefined ? null : v)), conn }),
            credentials: 'same-origin',
          });
        } catch {
          ack?.({ error: 'You seem to be offline. Check your connection and try again.' });
          return;
        }
        if (res.status === 401) { fire('connect_error', new Error('unauthorized')); return; }
        if (res.status === 409) { // this tab's connection is too old: start a fresh one
          ack?.({ error: 'Reconnecting… please try again in a moment.' });
          restart();
          return;
        }
        const data = await res.json().catch(() => ({}));
        if (data.expired) { fire('anon:expired'); return; }
        ack?.(res.ok ? data.r : { error: data.error || 'Something went wrong. Please try again.' });
      };
      if (PARALLEL.has(event)) { run(); return; }
      queue = queue.then(run, run);
    }

    // ---------- receiving updates ----------

    function deliver(name, env) {
      if (!env || typeof env !== 'object') return;
      if (env.c && env.c !== conn) return; // for another tab
      if (env.x && env.x === conn) return; // not for this tab
      if (env.xu && env.xu.includes(userId)) return; // not for you
      if (name === '__session') {
        if (env.d?.tag !== tag) return;
        if (env.d.reason === 'switch') { if (!window.textugSwitching) location.href = '/chat'; return; }
        teardown();
        fire('disconnect', 'io server disconnect');
        return;
      }
      if (!ready) { buffered.push([name, env.d]); return; }
      fire(name, env.d);
    }

    function presenceChange(uid, tab, online) {
      if (!presence.has(uid)) presence.set(uid, new Set());
      const tabs = presence.get(uid);
      const was = tabs.size > 0;
      if (online) tabs.add(tab); else tabs.delete(tab);
      const now = tabs.size > 0;
      if (was !== now && ready) fire('presence', { userId: uid, online: now });
    }
    function presenceSync(members) {
      presence.clear();
      for (const { userId: uid, conns } of members) presence.set(uid, new Set(conns));
      if (ready) fire('presence:sync', [...presence].filter(([, t]) => t.size).map(([uid]) => uid));
    }

    // ---------- transports ----------

    function openLocal() {
      return new Promise((resolve, reject) => {
        const es = new EventSource(`/api/realtime/stream?conn=${encodeURIComponent(conn)}`);
        let opened = false;
        let lastHeard = Date.now();
        // The server sends a heartbeat every 15s. A connection can die without any error
        // (Wi-Fi change, laptop sleep), so if nothing arrives for 40s, start a new one.
        const watchdog = setInterval(() => {
          if (opened && Date.now() - lastHeard > 40000) { close(); lost(); }
        }, 5000);
        const close = () => { clearInterval(watchdog); es.close(); };
        es.onopen = () => { opened = true; lastHeard = Date.now(); resolve(); };
        es.onmessage = (e) => {
          lastHeard = Date.now();
          let msg;
          try { msg = JSON.parse(e.data); } catch { return; }
          if (msg.name === '__ping') return;
          if (msg.name === '__presence') presenceChange(msg.data.userId, msg.data.conn, msg.data.action === 'enter');
          else if (msg.name === '__presence_sync') presenceSync(msg.data.members);
          else deliver(msg.name, msg.data);
        };
        es.onerror = () => {
          close();
          if (!opened) return reject(new Error('stream failed'));
          lost();
        };
        transport = { kind: 'local', close };
      });
    }

    async function openAbly(cfg) {
      // @ably/pubsub-device (served from /vendor): the browser client Ably requires on per-user pricing
      if (!window.AblyPubSub) throw new Error('Ably library missing');
      const client = window.AblyPubSub.createClient({ authUrl: '/api/realtime/token', authMethod: 'GET', closeOnUnload: true });
      transport = { close: () => client.close() };
      await new Promise((resolve, reject) => {
        client.connection.once('connected', resolve);
        client.connection.once('failed', (s) => reject(new Error(s?.reason?.message || 'Ably failed')));
      });
      const onMsg = (m) => deliver(m.name, m.data);
      const global = client.channels.get(`${cfg.prefix}global`);
      const mine = client.channels.get(`${cfg.prefix}user:${userId}`);
      await Promise.all([global.subscribe(onMsg), mine.subscribe(onMsg)]);
      global.presence.subscribe((p) => {
        const uid = Number(p.clientId);
        const tab = p.data?.conn;
        if (!tab) return;
        if (p.action === 'leave' || p.action === 'absent') presenceChange(uid, tab, false);
        else presenceChange(uid, tab, true);
      });
      await global.presence.enter({ conn });
      const members = await global.presence.get();
      const byUser = new Map();
      for (const p of members) {
        const uid = Number(p.clientId);
        if (!byUser.has(uid)) byUser.set(uid, []);
        if (p.data?.conn) byUser.get(uid).push(p.data.conn);
      }
      presenceSync([...byUser].map(([uid, conns]) => ({ userId: uid, conns })));
      // Ably reconnects by itself and replays what was missed for up to two minutes.
      client.connection.on((change) => {
        if (change.current === 'disconnected' || change.current === 'suspended') {
          if (socket.connected) { socket.connected = false; fire('disconnect', 'transport close'); }
        } else if (change.current === 'connected' && !socket.connected) {
          if (change.resumed) { markConnected(); fire('connect'); } else restart();
        } else if (change.current === 'failed') {
          lost();
        }
      });
    }

    // ---------- connecting ----------

    function markConnected() {
      socket.connected = true;
      const w = waiters;
      waiters = [];
      w.forEach((resolve) => resolve());
    }

    function teardown() {
      socket.connected = false;
      ready = false;
      try { transport?.close(); } catch {}
      transport = null;
    }

    function lost() {
      if (socket.connected) fire('disconnect', 'transport close');
      teardown();
      clearTimeout(retryTimer);
      retryTimer = setTimeout(connect, 2000 + Math.random() * 2000);
    }

    function restart() {
      teardown();
      connect();
    }

    function connect() {
      if (connecting) return connecting;
      connecting = (async () => {
        let res;
        try {
          res = await fetch('/api/connect', { method: 'POST', credentials: 'same-origin' });
        } catch {
          fire('connect_error', new Error('network'));
          retryTimer = setTimeout(connect, 3000);
          return;
        }
        if (res.status === 401) { fire('connect_error', new Error('unauthorized')); return; }
        if (!res.ok) {
          fire('connect_error', new Error('server'));
          retryTimer = setTimeout(connect, 4000);
          return;
        }
        const data = await res.json();
        conn = data.conn;
        tag = data.tag;
        userId = data.userId;
        socket.id = conn;
        ready = false;
        buffered = [];
        try {
          if (data.realtime.provider === 'ably') await openAbly(data.realtime);
          else await openLocal();
        } catch (err) {
          console.warn('Live connection failed:', err.message);
          teardown();
          fire('connect_error', new Error('realtime'));
          retryTimer = setTimeout(connect, 4000);
          return;
        }
        markConnected();
        fire('connect');
        fire('init', data.init);
        ready = true;
        const pending = buffered;
        buffered = [];
        for (const [name, payload] of pending) fire(name, payload);
        fire('presence:sync', [...presence].filter(([, t]) => t.size).map(([uid]) => uid));
      })().finally(() => { connecting = null; });
      return connecting;
    }

    // Tell the server when this tab goes away, so calls end and you show as offline.
    window.addEventListener('pagehide', () => {
      if (conn) navigator.sendBeacon('/api/bye', JSON.stringify({ conn }));
    });
    // Back/forward navigation can restore this page from memory after the server was told it
    // closed: start a fresh connection instead of using the dead one.
    window.addEventListener('pageshow', (e) => { if (e.persisted) restart(); });
    // Don't wait for the retry timer when the network comes back or the tab is looked at again.
    const retryNow = () => {
      if (socket.connected || connecting) return;
      clearTimeout(retryTimer);
      connect();
    };
    window.addEventListener('online', () => {
      // the local stream may have died silently while offline; Ably checks its own connection
      if (socket.connected && transport?.kind === 'local') { fire('disconnect', 'network changed'); restart(); }
      else retryNow();
    });
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') retryNow(); });

    // Start once every page script has added its listeners.
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => connect(), { once: true });
    else setTimeout(connect, 0);
    return socket;
  }

  window.io = io;
}());
