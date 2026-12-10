// A stand-in for Socket.IO's `io` and `socket` objects, so handlers can keep writing
//   io.to(`user:${id}`).emit('friends', list)
//   io.to(`group:${gid}`).except(`user:${me.id}`).emit('gcall:ring', data)
//   socket.to(`group:${gid}`).emit('read', data)        // everyone else, not this tab
//   io.to(connId).emit('call:accepted', data)           // one browser tab
//   io.emit('post:new', post)                           // everyone
// Messages are collected during a request and published together by flush().
import { realtime, GLOBAL } from './realtime.js';
import * as store from './store.js';

export function createHub({ conn = null } = {}) {
  const pending = []; // { rooms, exceptRooms, exceptConn, event, data }

  const target = (rooms, exceptRooms = [], exceptConn = null) => ({
    to: (room) => target([...rooms, room], exceptRooms, exceptConn),
    in: (room) => target([...rooms, room], exceptRooms, exceptConn),
    except: (room) => target(rooms, [...exceptRooms, room], exceptConn),
    emit: (event, data) => { pending.push({ rooms, exceptRooms, exceptConn, event, data }); },
  });

  const io = {
    to: (room) => target([room]),
    in: (room) => target([room]),
    emit: (event, data) => target([GLOBAL]).emit(event, data),
  };
  const socket = {
    id: conn,
    to: (room) => target([room], [], conn),
    emit: (event, data) => target([conn]).emit(event, data),
    broadcast: { emit: (event, data) => target([GLOBAL], [], conn).emit(event, data) },
  };

  // Work out which channels each message goes to, then publish everything.
  async function flush() {
    if (!pending.length) return;
    const groupMembers = new Map();
    const membersOf = async (gid) => {
      if (!groupMembers.has(gid)) groupMembers.set(gid, await store.groupMemberIds(gid));
      return groupMembers.get(gid);
    };
    const conns = [...new Set(pending.flatMap((p) => p.rooms.filter(isConnId)))];
    const connUser = await store.connectionUsers(conns);

    const batch = [];
    for (const p of pending.splice(0)) {
      const exceptUsers = new Set(p.exceptRooms.filter((r) => r.startsWith('user:')).map((r) => Number(r.slice(5))));
      const envelope = (extra = {}) => ({ d: p.data, ...(p.exceptConn ? { x: p.exceptConn } : {}), ...extra });

      if (p.rooms.includes(GLOBAL)) {
        batch.push({ channel: GLOBAL, name: p.event, data: envelope(exceptUsers.size ? { xu: [...exceptUsers] } : {}) });
        continue;
      }
      const users = new Set();
      const tabs = [];
      for (const room of p.rooms) {
        if (room.startsWith('user:')) users.add(Number(room.slice(5)));
        else if (room.startsWith('group:')) for (const uid of await membersOf(Number(room.slice(6)))) users.add(uid);
        else if (isConnId(room) && connUser.has(room)) tabs.push({ conn: room, userId: connUser.get(room) });
      }
      for (const uid of users) {
        if (!exceptUsers.has(uid)) batch.push({ channel: `user:${uid}`, name: p.event, data: envelope() });
      }
      for (const t of tabs) {
        if (!users.has(t.userId)) batch.push({ channel: `user:${t.userId}`, name: p.event, data: envelope({ c: t.conn }) });
      }
    }
    if (batch.length) await realtime.publish(batch);
  }

  return { io, socket, flush };
}

const isConnId = (room) => /^[0-9a-f-]{36}$/.test(room);
