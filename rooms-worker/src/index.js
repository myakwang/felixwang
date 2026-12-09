// Felix's Games — room relay for two-device play.
// One Durable Object per 4-letter room code. It only passes game messages
// between the two players in the room. Nothing is stored; a room disappears
// when both players leave.
const MAX_MSG = 64 * 1024;

// Live count of players currently connected to online rooms. Each room reports
// only how many players it has (a number); no names or other details are kept,
// and a room's entry is removed when it empties.
const STALE_MS = 6 * 3600 * 1000;
// Single-player Star Army and Paper Adventure each send an anonymous "still playing" signal (a random id that changes
// every time the game is opened) every 60 s while it is on screen. Each id is kept only until
// it goes quiet (150 s), then deleted; it is never linked to anything else.
const SOLO_MS = 150 * 1000;
// games that show "You're player #N today!": Star Army (+online), Paper Adventure (+online), Hide & Seek (+online), Escape Rooms (+online)
const PLAYER_GAMES = ['sa', 'sao', 'pa', 'pao', 'hs', 'hso', 'er', 'ero'];

export class Stats {
  constructor(ctx, env) { this.ctx = ctx; }
  async soloCount(prefix = 's:') {
    const now = Date.now(); let n = 0; const stale = [];
    for (const [k, ts] of await this.ctx.storage.list({ prefix })) { if (now - ts > SOLO_MS) stale.push(k); else n++; }
    for (let i = 0; i < stale.length; i += 128) await this.ctx.storage.delete(stale.slice(i, i + 128));
    return n;
  }
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/report' && request.method === 'POST') {
      const { room, n } = await request.json();
      if (typeof room !== 'string' || room.length > 100) return new Response('bad', { status: 400 });
      const players = Math.max(0, Math.min(6, n | 0));
      if (players > 0) await this.ctx.storage.put('r:' + room, { n: players, ts: Date.now() });
      else await this.ctx.storage.delete('r:' + room);
      return new Response('ok');
    }
    if (url.pathname === '/beat' && request.method === 'POST') {
      let b = {}; try { b = await request.json(); } catch (e) {}
      if (typeof b.id !== 'string' || !/^[0-9a-f]{16}$/.test(b.id)) return new Response('bad', { status: 400 });
      const pre = b.g === 'pa' ? 'p:' : b.g === 'er' ? 'e:' : 's:';
      if (b.bye) await this.ctx.storage.delete(pre + b.id); else await this.ctx.storage.put(pre + b.id, Date.now());
      return new Response('ok');
    }
    // "You're player #N today!": one anonymous number per game per day (Pacific time). Nothing else is stored; old days are deleted.
    if (url.pathname === '/tick' && request.method === 'POST') {
      let b = {}; try { b = await request.json(); } catch (e) {}
      if (!PLAYER_GAMES.includes(b.g)) return new Response('bad', { status: 400 });
      const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date());
      const pre = 'n:' + b.g + ':', key = pre + day;
      const n = ((await this.ctx.storage.get(key)) | 0) + 1;
      await this.ctx.storage.put(key, n);
      const old = [...(await this.ctx.storage.list({ prefix: pre })).keys()].filter(k => k !== key);
      if (old.length) await this.ctx.storage.delete(old);
      return Response.json({ n });
    }
    if (url.pathname === '/count') {
      const now = Date.now(); let players = 0, rooms = 0; const stale = [];
      for (const [k, v] of await this.ctx.storage.list({ prefix: 'r:' })) {
        if (!v || now - v.ts > STALE_MS) { stale.push(k); continue; }
        players += v.n; rooms++;
      }
      if (stale.length) await this.ctx.storage.delete(stale);
      return Response.json({ players, rooms, solo: await this.soloCount('s:'), paper: await this.soloCount('p:'), escape: await this.soloCount('e:') });
    }
    return new Response('not found', { status: 404 });
  }
}

export class Room {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; }

  async report(exclude) {
    try {
      const n = this.players().filter(s => s !== exclude).length;
      const stub = this.env.STATS.get(this.env.STATS.idFromName('global'));
      await stub.fetch('https://stats/report', { method: 'POST', body: JSON.stringify({ room: this.ctx.id.toString(), n }) });
    } catch (e) {}
  }

  players() { return this.ctx.getWebSockets().filter(s => { const t = this.ctx.getTags(s); return t[0] === 'p1' || t[0] === 'p2'; }); }

  async fetch(request) {
    if (request.headers.get('Upgrade') !== 'websocket') return new Response('Expected WebSocket', { status: 426 });
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    const players = this.players();
    if (players.length >= 2) {
      this.ctx.acceptWebSocket(server, ['full']);
      server.send(JSON.stringify({ t: 'full' }));
      server.close(4001, 'room full');
      return new Response(null, { status: 101, webSocket: client });
    }
    const taken = players.map(s => this.ctx.getTags(s)[0]);
    const role = taken.includes('p1') ? 'p2' : 'p1';
    this.ctx.acceptWebSocket(server, [role]);
    server.send(JSON.stringify({ t: 'hello', role }));
    if (players.length === 1) for (const s of [...players, server]) { try { s.send(JSON.stringify({ t: 'ready' })); } catch (e) {} }
    this.ctx.waitUntil(this.report());
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws, msg) {
    const len = typeof msg === 'string' ? msg.length : msg.byteLength;
    if (len > MAX_MSG) return;
    for (const s of this.players()) if (s !== ws) { try { s.send(msg); } catch (e) {} }
  }

  async webSocketClose(ws) {
    const tag = this.ctx.getTags(ws)[0];
    if (tag !== 'p1' && tag !== 'p2') { try { ws.close(1000, 'bye'); } catch (e) {} return; } // a turned-away 3rd visitor
    for (const s of this.players()) if (s !== ws) { try { s.send(JSON.stringify({ t: 'left' })); } catch (e) {} }
    try { ws.close(1000, 'bye'); } catch (e) {}
    await this.report(ws);
  }

  async webSocketError(ws) { await this.webSocketClose(ws); }
}

// ---------------------------------------------------------------------------
// Hide & Seek Online "servers": one Durable Object per 4-letter code, up to 6
// players. Like the two-player rooms it only passes game messages between the
// players and stores nothing about them. It adds the sender's seat number (f) to
// each message, lets the host (the player who has been there longest) kick a
// player, and, for servers made "public", keeps a tiny entry in the public server
// list: the code, the host's nickname as two list positions, the place, how many
// players and whether a round is being played. The entry is removed when the
// server empties. The only free text accepted is the host's typed name (see hn), which is cleaned again here.
// Typed names (approved by the owner on 2026-12-09) in the host nickname of the public lists: letters, numbers and spaces, up to 12 characters, no bad words.
function cleanName(s){s=String(s==null?'':s).normalize('NFKC').replace(/[^A-Za-z0-9 ]/g,'').replace(/ +/g,' ').trim().slice(0,12).trim();if(!s||(s.match(/[0-9]/g)||[]).length>3)return '';const t=s.toLowerCase().replace(/0/g,'o').replace(/1/g,'i').replace(/3/g,'e').replace(/4/g,'a').replace(/5/g,'s').replace(/7/g,'t'),l=t.replace(/[^a-z]/g,''),l2=l.replace(/(.)\1+/g,'$1'),w=t.split(' ');
  for(const b of ['fuck','shit','bitch','cunt','penis','vagina','porn','nazi','rapist','nigg','fagg','whore','slut','pussy','dildo','hitler','molest','suicide'])if(l.includes(b)||l2.includes(b.replace(/(.)\1+/g,'$1')))return '';
  for(const b of ['ass','dick','cock','sex','sexy','fag','tit','tits','boob','boobs','anal','kkk','die','kill','cum','nude'])if(w.includes(b))return '';return s;}
const hn = h => { if (!Array.isArray(h)) return [0, 0]; const o = [(h[0] | 0) & 15, (h[1] | 0) & 15], t = cleanName(h[2]); if (t) o.push(t); return o; };
const MAXP = 6;
// Felix's Soccer Manager uses the same servers for its online matches (g=sm): 2 players, own public list.
const maxFor = g => (g === 'sm' ? 2 : MAXP);
export class Server {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; }
  // players still connected (a socket that is closing or closed no longer counts, so a server emptied by two players leaving at once is unlisted)
  socks() { return this.ctx.getWebSockets().filter(s => { const t = this.ctx.getTags(s)[0]; let gone = false; try { gone = !!(s.deserializeAttachment() || {}).gone; } catch (e) {} return t && t[0] === 's' && !gone && s.readyState !== 2 && s.readyState !== 3; }); }
  idOf(s) { return +this.ctx.getTags(s)[0].slice(1); }
  joinT(s) { return +(this.ctx.getTags(s)[1] || 'j0').slice(1); }
  hostOf(list) { let h = null; for (const s of list) if (!h || this.joinT(s) < this.joinT(h)) h = s; return h ? this.idOf(h) : 0; }
  async info() { return (await this.ctx.storage.get('info')) || null; }
  // list updates run one after another, so a late "1 player" update can never land after the "empty" one
  publish(exclude) { this.pubChain = (this.pubChain || Promise.resolve()).then(() => this.publishNow(exclude)).catch(() => {}); return this.pubChain; }
  async publishNow(exclude) {
    const n = this.socks().filter(s => s !== exclude).length; const info = await this.info();
    try { await this.env.STATS.get(this.env.STATS.idFromName('global')).fetch('https://stats/report', { method: 'POST', body: JSON.stringify({ room: (info && info.g === 'sm' ? 'sm:' : 'hs:') + this.ctx.id.toString(), n }) }); } catch (e) {}
    try { if (info) await this.env.LISTING.get(this.env.LISTING.idFromName('global')).fetch('https://list/set', { method: 'POST', body: JSON.stringify({ code: info.code, pub: !!info.pub && n > 0, n, m: info.m, h: info.h, ph: info.ph, g: info.g || 'hs' }) }); } catch (e) {}
    if (n === 0) await this.ctx.storage.deleteAll();
  }
  async fetch(request) {
    if (request.headers.get('Upgrade') !== 'websocket') return new Response('Expected WebSocket', { status: 426 });
    const url = new URL(request.url);
    const make = url.searchParams.get('make') === '1', pub = url.searchParams.get('pub') === '1', g = url.searchParams.get('g') === 'sm' ? 'sm' : 'hs';
    const code = (url.searchParams.get('code') || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
    const pair = new WebSocketPair(); const [client, server] = Object.values(pair);
    const list = this.socks();
    const turn = t => { this.ctx.acceptWebSocket(server, ['x']); server.send(JSON.stringify({ t })); server.close(4001, t); return new Response(null, { status: 101, webSocket: client }); };
    if (make && list.length > 0) return turn('taken');
    if (!make && list.length === 0) return turn('nosuch');
    const before = make ? null : await this.info();
    if (list.length >= maxFor(make ? g : before && before.g)) return turn('full');
    if (make) await this.ctx.storage.put('info', { code, pub, g, m: g === 'sm' ? 'soccer' : 'house', h: [0, 0], ph: 'lobby' });
    const used = list.map(s => this.idOf(s)); let id = 1; while (used.includes(id)) id++;
    this.ctx.acceptWebSocket(server, ['s' + id, 'j' + Date.now()]);
    const info = await this.info(); const host = this.hostOf([...list, server]);
    server.send(JSON.stringify({ t: 'hello', id, host, ids: used, pub: !!(info && info.pub), code: info ? info.code : code }));
    for (const s of list) { try { s.send(JSON.stringify({ t: 'join', id, host })); } catch (e) {} }
    this.ctx.waitUntil(this.publish());
    return new Response(null, { status: 101, webSocket: client });
  }
  async webSocketMessage(ws, msg) {
    const tag = this.ctx.getTags(ws)[0]; if (!tag || tag[0] !== 's') return;
    if (typeof msg !== 'string' || msg.length > MAX_MSG) return;
    let m; try { m = JSON.parse(msg); } catch (e) { return; }
    if (!m || typeof m !== 'object' || Array.isArray(m)) return;
    const id = this.idOf(ws), list = this.socks(), host = this.hostOf(list);
    if (m.t === 'kick') {
      if (id !== host) return;
      const tgt = list.find(s => this.idOf(s) === (m.id | 0));
      if (tgt && tgt !== ws) { try { tgt.send(JSON.stringify({ t: 'kicked' })); } catch (e) {} try { tgt.close(4003, 'kicked'); } catch (e) {} }
      return;
    }
    if (m.t === 'list') {
      if (id !== host) return; const info = await this.info(); if (!info) return;
      info.m = typeof m.m === 'string' && /^[a-z]{1,16}$/.test(m.m) ? m.m : info.g === 'sm' ? 'soccer' : 'house';
      info.h = hn(m.h);
      info.ph = m.ph === 'play' ? 'play' : 'lobby';
      await this.ctx.storage.put('info', info); await this.publish(); return;
    }
    m.f = id; const to = m.to | 0; delete m.to; const out = JSON.stringify(m);
    for (const s of list) { if (s === ws || (to && this.idOf(s) !== to)) continue; try { s.send(out); } catch (e) {} }
  }
  async webSocketClose(ws) {
    const tag = this.ctx.getTags(ws)[0]; try { ws.serializeAttachment({ gone: 1 }); } catch (e) {} try { ws.close(1000, 'bye'); } catch (e) {}
    if (!tag || tag[0] !== 's') return;
    const id = this.idOf(ws), list = this.socks().filter(s => s !== ws), host = this.hostOf(list);
    for (const s of list) { try { s.send(JSON.stringify({ t: 'leave', id, host })); } catch (e) {} }
    await this.publish(ws);
  }
  async webSocketError(ws) { await this.webSocketClose(ws); }
}

// The public server lists for Hide & Seek Online and Soccer Manager (?g=sm). Entries are written only by the
// servers themselves and expire 5 minutes after their last update.
const LIST_TTL = 5 * 60 * 1000;
export class Listing {
  constructor(ctx) { this.ctx = ctx; }
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/set' && request.method === 'POST') {
      let b = {}; try { b = await request.json(); } catch (e) {}
      if (typeof b.code !== 'string' || !/^[A-Z]{4}$/.test(b.code)) return new Response('bad', { status: 400 });
      const n = b.n | 0;
      const g = b.g === 'sm' ? 'sm' : 'hs';
      if (b.pub && n > 0 && n <= maxFor(g)) await this.ctx.storage.put('l:' + b.code, { g, n, m: typeof b.m === 'string' && /^[a-z]{1,16}$/.test(b.m) ? b.m : 'house', h: hn(b.h), ph: b.ph === 'play' ? 'play' : 'lobby', ts: Date.now() });
      else await this.ctx.storage.delete('l:' + b.code);
      return new Response('ok');
    }
    if (url.pathname === '/list') {
      const g = url.searchParams.get('g') === 'sm' ? 'sm' : 'hs';
      const now = Date.now(), out = [], stale = [];
      for (const [k, v] of await this.ctx.storage.list({ prefix: 'l:' })) { if (!v || now - v.ts > LIST_TTL) { stale.push(k); continue; } if ((v.g || 'hs') !== g) continue; out.push({ c: k.slice(2), n: v.n, m: v.m, h: v.h, ph: v.ph }); }
      if (stale.length) await this.ctx.storage.delete(stale.slice(0, 128));
      out.sort((a, b) => (a.ph === b.ph ? 0 : a.ph === 'lobby' ? -1 : 1) || b.n - a.n);
      return Response.json(out.filter(x => x.n < maxFor(g)).slice(0, 30));
    }
    return new Response('not found', { status: 404 });
  }
}

export default { fetch() { return new Response('Felix game rooms', { status: 200 }); } };
