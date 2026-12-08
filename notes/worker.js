// Notes — Apple Notes + Reminders in one place. One Cloudflare Worker + D1 (binding DB).
//
// Sign-in: Cloudflare Access (Google only) sits in front of notes.whomemc.com. The Worker verifies the Access JWT
// (vars ACCESS_TEAM + ACCESS_AUD) and only lets in emails listed in the `users` table.
// The app itself (public/index.html, app.js, app.css, sw.js) is static; this file is the JSON API plus the cron.
//
// Folders hold both notes and reminders. A folder with shared = 1 is visible to and editable by every user.
// Notes are blocks (paragraph, heading, bullet, checklist). A checklist line can become a reminder (block.r = reminder id);
// checking one checks the other.
// Reminders alert by Web Push (iPhone: add the site to the Home Screen first). A cron runs every minute and sends
// what's due. Keys: var VAPID_PUBLIC (raw, base64url) + secret VAPID_PRIVATE_JWK (JSON JWK).
//
// Local dev: `npx wrangler dev` with DEV_EMAIL in .dev.vars signs you in as that person. Never set DEV_EMAIL on the deployed Worker.

const MAX_BODY = 200000;          // a note's JSON body
const MAX_IMPORT = 8_000_000;     // import file
const TRASH_DAYS = 30;
const PUSH_SUB = 'mailto:alerts@whomemc.com';

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(sendDue(env).then((r) => { if (r.sent || r.failed) console.log('push', JSON.stringify(r)); }));
    const t = new Date(event.scheduledTime || Date.now());
    if (t.getUTCHours() === 9 && t.getUTCMinutes() === 0) ctx.waitUntil(emptyTrash(env));
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/robots.txt') return text('User-agent: *\nDisallow: /\n');
    if (!url.pathname.startsWith('/api/')) return text('Not found', 404);

    const auth = { why: '' };
    let me = null;
    try { me = await whoAmI(request, env, auth); } catch (e) { auth.why = 'error: ' + (e && e.message); console.log('auth error', e && e.stack); }
    if (!me) return json({ error: 'not-allowed', email: auth.email || '', why: auth.why || 'unknown' }, 403);

    if (request.method !== 'GET') {
      const origin = request.headers.get('Origin');
      if (origin && origin !== url.origin) return json({ error: 'bad origin' }, 403);
    }
    try {
      return await api(request, env, url, me);
    } catch (e) {
      if (e && e.status) return json({ error: e.message }, e.status);
      console.log('error', e && e.stack);
      return json({ error: 'Something went wrong' }, 500);
    }
  },
};

// ---------- auth ----------
async function whoAmI(request, env, auth) {
  let email = '';
  if (env.DEV_EMAIL) {
    email = env.DEV_EMAIL;
  } else {
    if (!env.ACCESS_TEAM || !env.ACCESS_AUD) { auth.why = 'access-not-configured'; return null; }
    const token = request.headers.get('Cf-Access-Jwt-Assertion') || cookie(request, 'CF_Authorization');
    if (!token) { auth.why = 'no-access-token'; return null; }
    const claims = await verifyAccessJwt(token, env, auth);
    if (!claims) return null;
    email = claims.email || '';
    if (!email) { auth.why = 'token-has-no-email'; return null; }
  }
  email = String(email).trim().toLowerCase();
  auth.email = email;
  const row = await env.DB.prepare('SELECT email, name, admin, tz FROM users WHERE email = ?').bind(email).first();
  if (!row) auth.why = 'email-not-on-list';
  return row || null;
}

let certCache = { at: 0, keys: null };
async function accessKeys(team) {
  if (certCache.keys && Date.now() - certCache.at < 3600e3) return certCache.keys;
  const r = await fetch(`https://${team}.cloudflareaccess.com/cdn-cgi/access/certs`);
  const j = await r.json();
  certCache = { at: Date.now(), keys: j.keys || [] };
  return certCache.keys;
}
async function verifyAccessJwt(token, env, auth) {
  const parts = token.split('.');
  if (parts.length !== 3) { auth.why = 'token-malformed'; return null; }
  const header = JSON.parse(new TextDecoder().decode(unb64(parts[0])));
  const claims = JSON.parse(new TextDecoder().decode(unb64(parts[1])));
  const keys = await accessKeys(env.ACCESS_TEAM);
  const jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) { auth.why = 'signing-key-not-found'; return null; }
  const { kty, n, e } = jwk;
  const key = await crypto.subtle.importKey('jwk', { kty, n, e, alg: 'RS256', ext: true }, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, unb64(parts[2]), new TextEncoder().encode(parts[0] + '.' + parts[1]));
  if (!ok) { auth.why = 'bad-signature'; return null; }
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(env.ACCESS_AUD)) { auth.why = 'wrong-audience'; return null; }
  if (claims.exp && claims.exp * 1000 < Date.now()) { auth.why = 'token-expired'; return null; }
  if (claims.iss && claims.iss.replace(/\/$/, '') !== `https://${env.ACCESS_TEAM}.cloudflareaccess.com`) { auth.why = 'wrong-issuer'; return null; }
  return claims;
}

// ---------- API ----------
async function api(request, env, url, me) {
  const db = env.DB;
  const m = request.method;
  const path = url.pathname.replace(/\/+$/, '');
  const seg = path.split('/').slice(2); // ['notes', id, 'restore']
  const now = Date.now();

  if (path === '/api/me' && m === 'GET') {
    const users = (await db.prepare('SELECT email, name FROM users ORDER BY created, name').all()).results;
    const subs = (await db.prepare('SELECT label, created, last_ok FROM push_subs WHERE email = ? ORDER BY created').bind(me.email).all()).results;
    return json({ me: { email: me.email, name: me.name, admin: !!me.admin, tz: me.tz }, users, vapid: env.VAPID_PUBLIC || '', subs });
  }

  if (path === '/api/me' && m === 'PATCH') {
    const b = await readJson(request);
    if (b.tz && validTz(b.tz) && b.tz !== me.tz) await db.prepare('UPDATE users SET tz = ? WHERE email = ?').bind(b.tz, me.email).run();
    if (typeof b.name === 'string' && b.name.trim()) await db.prepare('UPDATE users SET name = ? WHERE email = ?').bind(clip(b.name.trim(), 60), me.email).run();
    return json({ ok: true });
  }

  // Everything the app needs to draw lists: folders, note summaries (no bodies), open + recently completed reminders.
  if (path === '/api/data' && m === 'GET') {
    const shared = await sharedFolderIds(db);
    const folders = (await db.prepare(`SELECT f.*, u.name AS owner_name FROM folders f LEFT JOIN users u ON u.email = f.owner
      WHERE f.owner = ? OR f.shared = 1 ORDER BY f.sort, f.created`).bind(me.email).all()).results;
    const vis = visibleSql(shared);
    const notes = (await db.prepare(`SELECT id, owner, folder_id, title, substr(text, 1, 400) AS text, tags, pinned, created, updated, edited_by, body
      FROM notes WHERE deleted_at IS NULL AND ${vis.sql} ORDER BY pinned DESC, updated DESC`).bind(me.email, ...vis.args).all()).results.map(noteMeta);
    const since = now - 30 * 864e5;
    const reminders = (await db.prepare(`SELECT * FROM reminders WHERE deleted_at IS NULL AND (done_at IS NULL OR done_at > ?) AND ${vis.sql}
      ORDER BY done_at IS NOT NULL, due_at IS NULL, due_at, created`).bind(since, me.email, ...vis.args).all()).results.map(remOut);
    const names = Object.fromEntries((await db.prepare('SELECT email, name FROM users').all()).results.map((u) => [u.email, u.name]));
    return json({ folders: folders.map(folderOut), notes, reminders, names, now });
  }

  // ----- folders -----
  if (seg[0] === 'folders') {
    if (m === 'POST' && seg.length === 1) {
      const b = await readJson(request);
      const name = clip(String(b.name || '').trim(), 80);
      if (!name) return json({ error: 'Give the folder a name.' }, 400);
      const id = crypto.randomUUID();
      const sort = ((await db.prepare('SELECT MAX(sort) AS s FROM folders WHERE owner = ?').bind(me.email).first()) || {}).s || 0;
      await db.prepare('INSERT INTO folders (id, owner, name, shared, color, sort, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(id, me.email, name, b.shared ? 1 : 0, color(b.color), sort + 1, now, now).run();
      return json({ folder: folderOut(await db.prepare('SELECT * FROM folders WHERE id = ?').bind(id).first()) });
    }
    const f = await db.prepare('SELECT * FROM folders WHERE id = ?').bind(seg[1] || '').first();
    if (!f || (f.owner !== me.email && !f.shared)) return json({ error: 'Folder not found' }, 404);
    if (m === 'PATCH') {
      const b = await readJson(request);
      const isOwner = f.owner === me.email;
      if ('shared' in b && !isOwner) return json({ error: 'Only ' + 'the folder owner can change sharing.' }, 403);
      const name = 'name' in b ? clip(String(b.name || '').trim(), 80) || f.name : f.name;
      await db.prepare('UPDATE folders SET name = ?, shared = ?, color = ?, updated = ? WHERE id = ?')
        .bind(name, 'shared' in b ? (b.shared ? 1 : 0) : f.shared, 'color' in b ? color(b.color) : f.color, now, f.id).run();
      // Unsharing hands the other people's items in it back to the owner so nothing vanishes from the folder.
      if ('shared' in b && !b.shared && f.shared) {
        await db.batch([db.prepare('UPDATE notes SET owner = ? WHERE folder_id = ?').bind(f.owner, f.id), db.prepare('UPDATE reminders SET owner = ? WHERE folder_id = ?').bind(f.owner, f.id)]);
      }
      return json({ folder: folderOut(await db.prepare('SELECT * FROM folders WHERE id = ?').bind(f.id).first()) });
    }
    if (m === 'DELETE') {
      if (f.owner !== me.email) return json({ error: 'Only the folder owner can delete it.' }, 403);
      // Contents go to Recently Deleted (restorable for 30 days, they come back with no folder).
      await db.batch([
        db.prepare('UPDATE notes SET deleted_at = ?, folder_id = NULL WHERE folder_id = ? AND deleted_at IS NULL').bind(now, f.id),
        db.prepare('UPDATE notes SET folder_id = NULL WHERE folder_id = ?').bind(f.id),
        db.prepare('UPDATE reminders SET deleted_at = ?, folder_id = NULL WHERE folder_id = ? AND deleted_at IS NULL').bind(now, f.id),
        db.prepare('UPDATE reminders SET folder_id = NULL WHERE folder_id = ?').bind(f.id),
        db.prepare('DELETE FROM folders WHERE id = ?').bind(f.id),
      ]);
      return json({ ok: true });
    }
  }

  // ----- notes -----
  if (seg[0] === 'notes') {
    if (m === 'POST' && seg.length === 1) {
      const b = await readJson(request, MAX_BODY + 5000);
      const folder = await usableFolder(db, me, b.folder_id);
      const id = crypto.randomUUID();
      const blocks = cleanBlocks(b.body);
      const title = clip(String(b.title || ''), 300);
      await db.prepare('INSERT INTO notes (id, owner, folder_id, title, body, text, tags, pinned, created, updated, edited_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(id, me.email, folder, title, JSON.stringify(blocks), noteText(title, blocks), tagsOf(title, blocks), b.pinned ? 1 : 0, now, now, me.email).run();
      return json({ note: noteFull(await db.prepare('SELECT * FROM notes WHERE id = ?').bind(id).first()) });
    }
    const n = await db.prepare('SELECT * FROM notes WHERE id = ?').bind(seg[1] || '').first();
    if (!n || !(await canSee(db, me, n))) return json({ error: 'Note not found' }, 404);
    if (m === 'GET') return json({ note: noteFull(n) });
    if (m === 'POST' && seg[2] === 'restore') {
      await db.prepare('UPDATE notes SET deleted_at = NULL, updated = ? WHERE id = ?').bind(now, n.id).run();
      return json({ ok: true });
    }
    if (m === 'PATCH') {
      const b = await readJson(request, MAX_BODY + 5000);
      if (n.deleted_at) return json({ error: 'This note was deleted.' }, 409);
      // Someone else (or another device) saved since this copy was loaded → let the app reload instead of overwriting.
      if (b.base && n.updated > b.base && n.edited_by !== me.email) return json({ error: 'changed', note: noteFull(n) }, 409);
      let folder = n.folder_id, owner = n.owner;
      if ('folder_id' in b) {
        folder = await usableFolder(db, me, b.folder_id);
        if (folder !== n.folder_id) owner = await ownerAfterMove(db, me, n.owner, folder);
      }
      const title = 'title' in b ? clip(String(b.title || ''), 300) : n.title;
      const blocks = 'body' in b ? cleanBlocks(b.body) : JSON.parse(n.body || '[]');
      const bodyJson = JSON.stringify(blocks);
      if (bodyJson.length > MAX_BODY) return json({ error: 'This note is too long.' }, 413);
      const touched = 'title' in b || 'body' in b || 'folder_id' in b;
      await db.prepare('UPDATE notes SET title = ?, body = ?, text = ?, tags = ?, folder_id = ?, owner = ?, pinned = ?, updated = ?, edited_by = ? WHERE id = ?')
        .bind(title, bodyJson, noteText(title, blocks), tagsOf(title, blocks), folder, owner, 'pinned' in b ? (b.pinned ? 1 : 0) : n.pinned,
          touched ? now : n.updated, touched ? me.email : n.edited_by, n.id).run();
      // Checked a checklist line that is also a reminder → complete the reminder (and the reverse).
      if ('body' in b) await syncChecksToReminders(db, me, blocks, now);
      if ('folder_id' in b) await db.prepare('UPDATE reminders SET folder_id = ?, owner = ? WHERE note_id = ? AND deleted_at IS NULL').bind(folder, owner, n.id).run();
      return json({ note: noteFull(await db.prepare('SELECT * FROM notes WHERE id = ?').bind(n.id).first()) });
    }
    if (m === 'DELETE') {
      if (url.searchParams.get('purge') === '1') {
        if (!n.deleted_at) return json({ error: 'Delete it first.' }, 400);
        await db.prepare('DELETE FROM notes WHERE id = ?').bind(n.id).run();
      } else {
        await db.prepare('UPDATE notes SET deleted_at = ? WHERE id = ?').bind(now, n.id).run();
      }
      return json({ ok: true });
    }
  }

  // ----- reminders -----
  if (seg[0] === 'reminders') {
    if (m === 'POST' && seg.length === 1) {
      const b = await readJson(request);
      const r = await remFields(db, me, b, null);
      if (!r.title) return json({ error: 'Give the reminder a title.' }, 400);
      const id = crypto.randomUUID();
      let note = null;
      if (b.note_id) {
        note = await db.prepare('SELECT * FROM notes WHERE id = ?').bind(b.note_id).first();
        if (!note || !(await canSee(db, me, note))) note = null;
      }
      // A reminder made from a note lives in the note's folder unless a folder was chosen.
      if (note && !('folder_id' in b)) r.folder_id = note.folder_id;
      await db.prepare(`INSERT INTO reminders (id, owner, folder_id, note_id, title, notes, due_at, all_day, repeat, every, repeat_end, tz, flagged, priority, tags, created, updated, edited_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(id, me.email, r.folder_id, note ? note.id : null, r.title, r.notes, r.due_at, r.all_day, r.repeat, r.every, r.repeat_end, r.tz, r.flagged, r.priority, r.tags, now, now, me.email).run();
      // Link a checklist line (block index) to the new reminder.
      if (note && Number.isInteger(b.block)) {
        const blocks = JSON.parse(note.body || '[]');
        if (blocks[b.block] && blocks[b.block].t === 'check') {
          blocks[b.block].r = id;
          await db.prepare('UPDATE notes SET body = ?, updated = ?, edited_by = ? WHERE id = ?').bind(JSON.stringify(blocks), now, me.email, note.id).run();
        }
      }
      return json({ reminder: remOut(await db.prepare('SELECT * FROM reminders WHERE id = ?').bind(id).first()) });
    }
    const x = await db.prepare('SELECT * FROM reminders WHERE id = ?').bind(seg[1] || '').first();
    if (!x || !(await canSee(db, me, x))) return json({ error: 'Reminder not found' }, 404);
    if (m === 'GET') return json({ reminder: remOut(x) });
    if (m === 'POST' && seg[2] === 'restore') {
      await db.prepare('UPDATE reminders SET deleted_at = NULL, updated = ? WHERE id = ?').bind(now, x.id).run();
      return json({ ok: true });
    }
    if (m === 'PATCH') {
      const b = await readJson(request);
      const r = await remFields(db, me, b, x);
      let owner = x.owner;
      if (r.folder_id !== x.folder_id) owner = await ownerAfterMove(db, me, x.owner, r.folder_id);
      let done = x.done_at, notified = x.notified_at;
      if ('due_at' in b && r.due_at !== x.due_at) notified = null;
      if ('done' in b) {
        if (b.done && r.repeat && Number.isFinite(b.next_due) && b.next_due > 0 && !(r.repeat_end && b.next_due > r.repeat_end)) {
          // Repeating: completing it moves it to the next occurrence (the app works that out in the person's own time zone).
          r.due_at = Math.round(b.next_due); done = null; notified = null;
        } else {
          done = b.done ? now : null;
          if (!b.done && x.due_at && x.due_at > now) notified = null;
        }
      }
      await db.prepare(`UPDATE reminders SET title = ?, notes = ?, folder_id = ?, owner = ?, due_at = ?, all_day = ?, repeat = ?, every = ?, repeat_end = ?, tz = ?,
        flagged = ?, priority = ?, tags = ?, done_at = ?, notified_at = ?, updated = ?, edited_by = ? WHERE id = ?`)
        .bind(r.title || x.title, r.notes, r.folder_id, owner, r.due_at, r.all_day, r.repeat, r.every, r.repeat_end, r.tz, r.flagged, r.priority, r.tags,
          done, notified, now, me.email, x.id).run();
      if ('done' in b && x.note_id) await setNoteCheck(db, me, x.note_id, x.id, !!done, now);
      return json({ reminder: remOut(await db.prepare('SELECT * FROM reminders WHERE id = ?').bind(x.id).first()) });
    }
    if (m === 'DELETE') {
      if (url.searchParams.get('purge') === '1') {
        if (!x.deleted_at) return json({ error: 'Delete it first.' }, 400);
        await db.prepare('DELETE FROM reminders WHERE id = ?').bind(x.id).run();
      } else {
        await db.prepare('UPDATE reminders SET deleted_at = ? WHERE id = ?').bind(now, x.id).run();
        if (x.note_id) await unlinkNoteCheck(db, x.note_id, x.id, now);
      }
      return json({ ok: true });
    }
  }

  if (path === '/api/search' && m === 'GET') {
    const q = String(url.searchParams.get('q') || '').trim().slice(0, 100);
    if (!q) return json({ notes: [], reminders: [] });
    const like = '%' + q.replace(/[\\%_]/g, (c) => '\\' + c) + '%';
    const vis = visibleSql(await sharedFolderIds(db));
    const notes = (await db.prepare(`SELECT id, owner, folder_id, title, text, tags, pinned, created, updated, edited_by, body FROM notes
      WHERE deleted_at IS NULL AND text LIKE ? ESCAPE '\\' AND ${vis.sql} ORDER BY updated DESC LIMIT 60`).bind(like, me.email, ...vis.args).all()).results.map((r) => {
      const meta = noteMeta(r);
      const i = r.text.toLowerCase().indexOf(q.toLowerCase());
      meta.hit = i >= 0 ? r.text.slice(Math.max(0, i - 40), i + q.length + 80).replace(/\s+/g, ' ') : '';
      return meta;
    });
    const reminders = (await db.prepare(`SELECT * FROM reminders WHERE deleted_at IS NULL AND (title LIKE ? ESCAPE '\\' OR notes LIKE ? ESCAPE '\\') AND ${vis.sql}
      ORDER BY done_at IS NOT NULL, due_at LIMIT 60`).bind(like, like, me.email, ...vis.args).all()).results.map(remOut);
    return json({ notes, reminders });
  }

  if (path === '/api/trash' && m === 'GET') {
    const vis = visibleSql(await sharedFolderIds(db));
    const notes = (await db.prepare(`SELECT id, owner, folder_id, title, substr(text, 1, 400) AS text, tags, pinned, created, updated, edited_by, body, deleted_at FROM notes
      WHERE deleted_at IS NOT NULL AND owner = ? ORDER BY deleted_at DESC`).bind(me.email).all()).results.map((r) => ({ ...noteMeta(r), deleted_at: r.deleted_at }));
    const reminders = (await db.prepare('SELECT * FROM reminders WHERE deleted_at IS NOT NULL AND owner = ? ORDER BY deleted_at DESC').bind(me.email).all()).results.map(remOut);
    void vis;
    return json({ notes, reminders, days: TRASH_DAYS });
  }

  // ----- push -----
  if (path === '/api/push/subscribe' && m === 'POST') {
    const b = await readJson(request);
    const ep = String(b.endpoint || '');
    if (!/^https:\/\//.test(ep) || !b.keys || !b.keys.p256dh || !b.keys.auth) return json({ error: 'Bad subscription' }, 400);
    await db.prepare(`INSERT INTO push_subs (endpoint, email, p256dh, auth, label, created) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(endpoint) DO UPDATE SET email = excluded.email, p256dh = excluded.p256dh, auth = excluded.auth, label = excluded.label`)
      .bind(ep, me.email, String(b.keys.p256dh), String(b.keys.auth), clip(String(b.label || ''), 60), now).run();
    return json({ ok: true });
  }
  if (path === '/api/push/unsubscribe' && m === 'POST') {
    const b = await readJson(request);
    if (b.endpoint) await db.prepare('DELETE FROM push_subs WHERE endpoint = ? AND email = ?').bind(String(b.endpoint), me.email).run();
    else await db.prepare('DELETE FROM push_subs WHERE email = ?').bind(me.email).run();
    return json({ ok: true });
  }
  if (path === '/api/push/test' && m === 'POST') {
    const subs = (await db.prepare('SELECT * FROM push_subs WHERE email = ?').bind(me.email).all()).results;
    if (!subs.length) return json({ error: 'No devices are signed up for notifications yet.' }, 400);
    const res = await pushAll(env, subs, { title: 'Notes', body: 'Notifications are working on this device.', tag: 'test', url: '/' });
    return json(res);
  }

  // ----- import (Apple Notes / Reminders export, see tools/) -----
  if (path === '/api/import' && m === 'POST') {
    const b = await readJson(request, MAX_IMPORT);
    const r = await importData(env, me.email, b);
    return json(r);
  }

  // ----- people (admin) -----
  if (seg[0] === 'admin') {
    if (!me.admin) return json({ error: 'Only an admin can do this.' }, 403);
    return await adminApi(request, env, seg, m, me);
  }

  return json({ error: 'Not found' }, 404);
}

// ---------- access rules ----------
async function sharedFolderIds(db) {
  return (await db.prepare('SELECT id FROM folders WHERE shared = 1').all()).results.map((r) => r.id);
}
function visibleSql(shared) {
  if (!shared.length) return { sql: 'owner = ?', args: [] };
  return { sql: `(owner = ? OR folder_id IN (${shared.map(() => '?').join(',')}))`, args: shared };
}
async function canSee(db, me, row) {
  if (row.owner === me.email) return true;
  if (!row.folder_id) return false;
  const f = await db.prepare('SELECT shared FROM folders WHERE id = ?').bind(row.folder_id).first();
  return !!(f && f.shared);
}
// A folder id the person may put things in (own folder or a shared one), or null for "no folder".
async function usableFolder(db, me, id) {
  if (!id) return null;
  const f = await db.prepare('SELECT owner, shared FROM folders WHERE id = ?').bind(String(id)).first();
  if (!f || (f.owner !== me.email && !f.shared)) throw httpError(400, 'That folder is not available.');
  return String(id);
}
// Moving something out of a shared folder into one of my own folders makes it mine.
async function ownerAfterMove(db, me, owner, folder) {
  if (owner === me.email) return owner;
  if (!folder) return me.email;
  const f = await db.prepare('SELECT shared FROM folders WHERE id = ?').bind(folder).first();
  return f && f.shared ? owner : me.email;
}

// ---------- notes ----------
const BLOCK_TYPES = new Set(['p', 'h', 'li', 'check']);
function cleanBlocks(body) {
  let a = body;
  if (typeof a === 'string') { try { a = JSON.parse(a); } catch (_) { a = String(body).split('\n').map((x) => ({ t: 'p', x })); } }
  if (!Array.isArray(a)) a = [];
  const out = [];
  for (const b of a.slice(0, 5000)) {
    if (!b || typeof b !== 'object') continue;
    const blk = { t: BLOCK_TYPES.has(b.t) ? b.t : 'p', x: clip(String(b.x == null ? '' : b.x).replace(/\r/g, ''), 20000) };
    if (blk.t === 'check') { if (b.d) blk.d = true; if (b.r && typeof b.r === 'string') blk.r = b.r.slice(0, 40); }
    out.push(blk);
  }
  return out;
}
function noteText(title, blocks) {
  return [title, ...blocks.map((b) => b.x)].join('\n').slice(0, 200000);
}
function tagsOf(title, blocks) {
  const set = new Set();
  const re = /(^|[\s(])#([\p{L}\p{N}_-]{1,40})/gu;
  for (const s of [title, ...blocks.map((b) => b.x)]) { let mm; while ((mm = re.exec(s))) set.add(mm[2].toLowerCase()); }
  return set.size ? ' ' + [...set].slice(0, 30).join(' ') + ' ' : '';
}
function noteMeta(r) {
  let blocks = [];
  try { blocks = JSON.parse(r.body || '[]'); } catch (_) {}
  const checks = blocks.filter((b) => b.t === 'check');
  const lines = blocks.map((b) => b.x).filter((x) => x && x.trim());
  return {
    id: r.id, owner: r.owner, folder_id: r.folder_id, title: r.title, snippet: lines.join(' ').replace(/\s+/g, ' ').slice(0, 160),
    tags: (r.tags || '').trim() ? r.tags.trim().split(' ') : [], pinned: !!r.pinned, created: r.created, updated: r.updated, edited_by: r.edited_by,
    checks: checks.length ? [checks.filter((b) => b.d).length, checks.length] : null,
  };
}
function noteFull(r) {
  let body = [];
  try { body = JSON.parse(r.body || '[]'); } catch (_) {}
  return { ...noteMeta(r), body, deleted_at: r.deleted_at };
}
async function syncChecksToReminders(db, me, blocks, now) {
  const linked = blocks.filter((b) => b.t === 'check' && b.r);
  if (!linked.length) return;
  const rows = (await db.prepare(`SELECT id, done_at, repeat FROM reminders WHERE id IN (${linked.map(() => '?').join(',')}) AND deleted_at IS NULL`)
    .bind(...linked.map((b) => b.r)).all()).results;
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
  const stmts = [];
  for (const b of linked) {
    const r = byId[b.r];
    if (!r || r.repeat) continue; // repeating reminders are completed from the reminder itself
    if (!!b.d !== !!r.done_at) stmts.push(db.prepare('UPDATE reminders SET done_at = ?, updated = ?, edited_by = ? WHERE id = ?').bind(b.d ? now : null, now, me.email, r.id));
  }
  if (stmts.length) await db.batch(stmts);
}
async function setNoteCheck(db, me, noteId, remId, done, now) {
  const n = await db.prepare('SELECT id, body FROM notes WHERE id = ?').bind(noteId).first();
  if (!n) return;
  const blocks = JSON.parse(n.body || '[]');
  let changed = false;
  for (const b of blocks) if (b.r === remId && !!b.d !== done) { if (done) b.d = true; else delete b.d; changed = true; }
  if (changed) await db.prepare('UPDATE notes SET body = ?, updated = ?, edited_by = ? WHERE id = ?').bind(JSON.stringify(blocks), now, me.email, n.id).run();
}
async function unlinkNoteCheck(db, noteId, remId, now) {
  const n = await db.prepare('SELECT id, body FROM notes WHERE id = ?').bind(noteId).first();
  if (!n) return;
  const blocks = JSON.parse(n.body || '[]');
  let changed = false;
  for (const b of blocks) if (b.r === remId) { delete b.r; changed = true; }
  if (changed) await db.prepare('UPDATE notes SET body = ?, updated = ? WHERE id = ?').bind(JSON.stringify(blocks), now, n.id).run();
}

// ---------- reminders ----------
const REPEATS = new Set(['', 'daily', 'weekdays', 'weekly', 'monthly', 'yearly']);
async function remFields(db, me, b, x) {
  const has = (k) => k in b;
  const cur = x || { title: '', notes: '', folder_id: null, due_at: null, all_day: 0, repeat: '', every: 1, repeat_end: null, tz: me.tz, flagged: 0, priority: 0 };
  const num = (v) => (v === null || v === '' || v === undefined ? null : Number.isFinite(Number(v)) ? Math.round(Number(v)) : null);
  const title = has('title') ? clip(String(b.title || '').trim(), 500) : cur.title;
  const notes = has('notes') ? clip(String(b.notes || ''), 20000) : cur.notes;
  const r = {
    title, notes,
    folder_id: has('folder_id') ? await usableFolder(db, me, b.folder_id) : cur.folder_id,
    due_at: has('due_at') ? num(b.due_at) : cur.due_at,
    all_day: has('all_day') ? (b.all_day ? 1 : 0) : cur.all_day,
    repeat: has('repeat') ? (REPEATS.has(b.repeat) ? b.repeat : '') : cur.repeat,
    every: has('every') ? Math.min(Math.max(num(b.every) || 1, 1), 365) : cur.every,
    repeat_end: has('repeat_end') ? num(b.repeat_end) : cur.repeat_end,
    tz: has('tz') && validTz(b.tz) ? b.tz : cur.tz || me.tz,
    flagged: has('flagged') ? (b.flagged ? 1 : 0) : cur.flagged,
    priority: has('priority') ? Math.min(Math.max(num(b.priority) || 0, 0), 3) : cur.priority,
  };
  if (!r.due_at) { r.repeat = ''; r.all_day = 0; }
  r.tags = tagsOf(title, [{ x: notes }]);
  return r;
}
function remOut(r) {
  return {
    id: r.id, owner: r.owner, folder_id: r.folder_id, note_id: r.note_id, title: r.title, notes: r.notes, due_at: r.due_at, all_day: !!r.all_day,
    repeat: r.repeat, every: r.every, repeat_end: r.repeat_end, tz: r.tz, flagged: !!r.flagged, priority: r.priority,
    tags: (r.tags || '').trim() ? r.tags.trim().split(' ') : [], done_at: r.done_at, created: r.created, updated: r.updated, edited_by: r.edited_by,
    deleted_at: r.deleted_at, notified: !!r.notified_at,
  };
}

// ---------- cron: due reminders → push ----------
async function sendDue(env) {
  const db = env.DB;
  const now = Date.now();
  const due = (await db.prepare(`SELECT r.id, r.owner, r.title, r.notes, r.due_at, r.all_day, r.note_id FROM reminders r
    WHERE r.done_at IS NULL AND r.deleted_at IS NULL AND r.notified_at IS NULL AND r.due_at IS NOT NULL AND r.due_at <= ? AND r.due_at > ?
    ORDER BY r.due_at LIMIT 40`).bind(now + 30e3, now - 2 * 864e5).all()).results;
  if (!due.length) return { due: 0 };
  // Mark first so an overlapping run can't send twice.
  await db.batch(due.map((r) => db.prepare('UPDATE reminders SET notified_at = ? WHERE id = ? AND notified_at IS NULL').bind(now, r.id)));
  const owners = [...new Set(due.map((r) => r.owner))];
  const subs = (await db.prepare(`SELECT * FROM push_subs WHERE email IN (${owners.map(() => '?').join(',')})`).bind(...owners).all()).results;
  let sent = 0, failed = 0;
  for (const r of due) {
    const mine = subs.filter((s) => s.email === r.owner);
    if (!mine.length) continue;
    const res = await pushAll(env, mine, { title: r.title, body: r.notes ? r.notes.slice(0, 160) : 'Reminder', tag: 'r-' + r.id, url: '/#r=' + r.id });
    sent += res.sent; failed += res.failed;
  }
  return { due: due.length, sent, failed };
}
async function pushAll(env, subs, payload) {
  let sent = 0, failed = 0, gone = 0;
  const errors = [];
  for (const s of subs) {
    try {
      const r = await sendPush(env, s, payload);
      if (r.status === 404 || r.status === 410) { gone++; await env.DB.prepare('DELETE FROM push_subs WHERE endpoint = ?').bind(s.endpoint).run(); continue; }
      if (r.ok) { sent++; await env.DB.prepare('UPDATE push_subs SET last_ok = ? WHERE endpoint = ?').bind(Date.now(), s.endpoint).run(); }
      else { failed++; errors.push(r.status + ' ' + (await r.text()).slice(0, 200)); }
    } catch (e) { failed++; errors.push(String(e && e.message)); }
  }
  if (errors.length) console.log('push errors', JSON.stringify(errors));
  return { sent, failed, gone, errors };
}
async function emptyTrash(env) {
  const cut = Date.now() - TRASH_DAYS * 864e5;
  await env.DB.batch([
    env.DB.prepare('DELETE FROM notes WHERE deleted_at IS NOT NULL AND deleted_at < ?').bind(cut),
    env.DB.prepare('DELETE FROM reminders WHERE deleted_at IS NOT NULL AND deleted_at < ?').bind(cut),
  ]);
}

// ---------- Web Push (RFC 8291 aes128gcm + RFC 8292 VAPID), WebCrypto only ----------
export async function sendPush(env, sub, payloadObj) {
  if (!env.VAPID_PUBLIC || !env.VAPID_PRIVATE_JWK) throw new Error('push keys not configured');
  const body = await encryptPush(sub, new TextEncoder().encode(JSON.stringify(payloadObj)));
  const jwt = await vapidJwt(env, new URL(sub.endpoint).origin);
  return fetch(sub.endpoint, {
    method: 'POST',
    headers: { TTL: '86400', Urgency: 'high', 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', Authorization: `vapid t=${jwt}, k=${env.VAPID_PUBLIC}` },
    body,
  });
}
export async function encryptPush(sub, payload) {
  const uaPub = unb64(sub.p256dh);
  const authSecret = unb64(sub.auth);
  const eph = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const ephPub = new Uint8Array(await crypto.subtle.exportKey('raw', eph.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, eph.privateKey, 256));
  const enc = (s) => new TextEncoder().encode(s);
  const prkKey = await hmac(authSecret, ecdh);
  const ikm = await hmac(prkKey, cat(enc('WebPush: info\0'), uaPub, ephPub, new Uint8Array([1])));
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, cat(enc('Content-Encoding: aes128gcm\0'), new Uint8Array([1])))).slice(0, 16);
  const nonce = (await hmac(prk, cat(enc('Content-Encoding: nonce\0'), new Uint8Array([1])))).slice(0, 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, cat(payload, new Uint8Array([2]))));
  const head = new Uint8Array(21);
  head.set(salt, 0);
  new DataView(head.buffer).setUint32(16, 4096);
  head[20] = ephPub.length;
  return cat(head, ephPub, ct);
}
async function hmac(keyBytes, data) {
  const k = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, data));
}
let vapidKey = null;
async function vapidJwt(env, aud) {
  if (!vapidKey) {
    const jwk = typeof env.VAPID_PRIVATE_JWK === 'string' ? JSON.parse(env.VAPID_PRIVATE_JWK) : env.VAPID_PRIVATE_JWK;
    vapidKey = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, d: jwk.d, ext: true }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  }
  const enc = (o) => b64(new TextEncoder().encode(JSON.stringify(o)));
  const unsigned = enc({ typ: 'JWT', alg: 'ES256' }) + '.' + enc({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: PUSH_SUB });
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, vapidKey, new TextEncoder().encode(unsigned)));
  return unsigned + '.' + b64(sig);
}
function cat(...arrs) {
  const out = new Uint8Array(arrs.reduce((n, a) => n + a.length, 0));
  let o = 0;
  for (const a of arrs) { out.set(a, o); o += a.length; }
  return out;
}
function b64(bytes) {
  let s = '';
  for (const c of bytes) s += String.fromCharCode(c);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function unb64(s) {
  s = String(s).replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}

// ---------- import ----------
// Accepts { folders: [{ name, notes: [{ title, html | text, created, updated }], reminders: [{ title, notes, due, all_day, done, flagged, priority }] }] }.
// Folders are matched by name (created if missing). Notes already imported (same title + created time) are skipped.
export async function importData(env, email, data) {
  const db = env.DB;
  const now = Date.now();
  const folders = Array.isArray(data && data.folders) ? data.folders.slice(0, 200) : [];
  const existing = (await db.prepare('SELECT id, name FROM folders WHERE owner = ?').bind(email).all()).results;
  const byName = new Map(existing.map((f) => [f.name.toLowerCase(), f.id]));
  const seen = new Set((await db.prepare("SELECT title || '|' || created AS k FROM notes WHERE owner = ? AND source = 'apple'").bind(email).all()).results.map((r) => r.k));
  const seenR = new Set((await db.prepare("SELECT title || '|' || created AS k FROM reminders WHERE owner = ? AND source = 'apple'").bind(email).all()).results.map((r) => r.k));
  let nNotes = 0, nRem = 0, nFolders = 0, skipped = 0;
  let sort = ((await db.prepare('SELECT MAX(sort) AS s FROM folders WHERE owner = ?').bind(email).first()) || {}).s || 0;
  for (const f of folders) {
    const name = clip(String(f.name || 'Imported').trim(), 80) || 'Imported';
    let fid = byName.get(name.toLowerCase());
    if (!fid) {
      fid = crypto.randomUUID();
      await db.prepare('INSERT INTO folders (id, owner, name, shared, color, sort, created, updated) VALUES (?, ?, ?, 0, ?, ?, ?, ?)').bind(fid, email, name, color(f.color), ++sort, now, now).run();
      byName.set(name.toLowerCase(), fid); nFolders++;
    }
    const stmts = [];
    for (const n of (f.notes || []).slice(0, 5000)) {
      const blocks = n.blocks ? cleanBlocks(n.blocks) : n.html ? htmlToBlocks(String(n.html)) : cleanBlocks(String(n.text || ''));
      let title = clip(String(n.title || '').trim(), 300);
      // Apple puts the title in the first line of the body too.
      if (blocks.length && title && blocks[0].x.trim() === title) blocks.shift();
      while (blocks.length && !blocks[0].x.trim() && blocks[0].t !== 'check') blocks.shift();
      if (!title) title = (blocks.find((b) => b.x.trim()) || { x: 'Untitled' }).x.slice(0, 120);
      const created = toMs(n.created) || now, updated = toMs(n.updated) || created;
      if (seen.has(title + '|' + created)) { skipped++; continue; }
      seen.add(title + '|' + created);
      const bj = JSON.stringify(blocks);
      if (bj.length > MAX_BODY) { skipped++; continue; }
      stmts.push(db.prepare(`INSERT INTO notes (id, owner, folder_id, title, body, text, tags, pinned, created, updated, edited_by, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'apple')`)
        .bind(crypto.randomUUID(), email, fid, title, bj, noteText(title, blocks), tagsOf(title, blocks), n.pinned ? 1 : 0, created, updated, email));
      nNotes++;
    }
    for (const r of (f.reminders || []).slice(0, 5000)) {
      const title = clip(String(r.title || '').trim(), 500);
      if (!title) continue;
      const created = toMs(r.created) || now;
      if (seenR.has(title + '|' + created)) { skipped++; continue; }
      seenR.add(title + '|' + created);
      const due = toMs(r.due);
      const done = r.done ? toMs(r.done_at) || now : null;
      stmts.push(db.prepare(`INSERT INTO reminders (id, owner, folder_id, title, notes, due_at, all_day, tz, flagged, priority, tags, done_at, notified_at, created, updated, edited_by, source)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'apple')`)
        .bind(crypto.randomUUID(), email, fid, title, clip(String(r.notes || ''), 20000), due, due && r.all_day ? 1 : 0, validTz(r.tz) ? r.tz : 'America/Chicago',
          r.flagged ? 1 : 0, Math.min(Math.max(Number(r.priority) || 0, 0), 3), tagsOf(title, [{ x: String(r.notes || '') }]), done,
          due && due < now ? now : null, created, created, email));
      nRem++;
    }
    for (let i = 0; i < stmts.length; i += 50) await db.batch(stmts.slice(i, i + 50));
  }
  return { folders: nFolders, notes: nNotes, reminders: nRem, skipped };
}
function toMs(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return v < 1e11 ? v * 1000 : v;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}
// Apple Notes HTML (from AppleScript `body`) → blocks. Handles div/p/br lines, h1-h3, ul/ol items, checklists.
export function htmlToBlocks(h) {
  h = h.replace(/\r/g, '').replace(/<(script|style)[\s\S]*?<\/\1>/gi, '');
  const out = [];
  const push = (t, x, d) => { const b = { t, x: decodeHtml(x).replace(/ /g, ' ').replace(/[ \t]+$/g, '') }; if (d) b.d = true; out.push(b); };
  // Mark structure with sentinels, then strip remaining tags.
  let s = h
    .replace(/<(div|p)[^>]*>\s*(<br\s*\/?>)?\s*<\/\1>/gi, '\n\u0001B\n')
    .replace(/<li[^>]*class="[^"]*\bchecked\b[^"]*"[^>]*>/gi, '\n\u0001C1')
    .replace(/<ul[^>]*class="[^"]*checklist[^"]*"[^>]*>([\s\S]*?)<\/ul>/gi, (m0, inner) => inner.replace(/<li(?![^>]*\bchecked\b)[^>]*>/gi, '\n\u0001C0'))
    .replace(/<li[^>]*>/gi, '\n\u0001L')
    .replace(/<h[1-3][^>]*>/gi, '\n\u0001H')
    .replace(/<\/(h[1-6]|li|div|p|tr|ul|ol)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<(div|p|tr|ul|ol)[^>]*>/gi, '\n')
    .replace(/<img[^>]*>/gi, '[image]')
    .replace(/<[^>]+>/g, '');
  const lines = s.split('\n');
  let blank = 0;
  for (let line of lines) {
    let t = 'p', d = false;
    if (line.startsWith('\u0001C1')) { t = 'check'; d = true; line = line.slice(3); }
    else if (line.startsWith('\u0001C0')) { t = 'check'; line = line.slice(3); }
    else if (line.startsWith('\u0001L')) { t = 'li'; line = line.slice(2); }
    else if (line.startsWith('\u0001H')) { t = 'h'; line = line.slice(2); }
    else if (line.startsWith('\u0001B')) { if (++blank > 1 || !out.length) continue; push('p', ''); continue; }
    line = line.replace(/\u0001\w?\d?/g, '');
    if (!line.trim() && t === 'p') continue; // structural line breaks, not real blank lines
    blank = 0;
    push(t, line, d);
  }
  while (out.length && !out[out.length - 1].x.trim() && out[out.length - 1].t === 'p') out.pop();
  return out;
}
function decodeHtml(s) {
  return s.replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16))).replace(/&amp;/g, '&');
}

// ---------- people (admin) ----------
async function cfApi(env, method, path, body) {
  if (!env.CF_API_TOKEN) throw new Error('not-configured');
  const r = await fetch('https://api.cloudflare.com/client/v4' + path, {
    method, headers: { authorization: 'Bearer ' + env.CF_API_TOKEN, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.success === false) throw new Error((j.errors && j.errors[0] && j.errors[0].message) || ('HTTP ' + r.status));
  return j.result;
}
async function setAccess(env, email, allow) {
  const pol = await cfApi(env, 'GET', `/accounts/${env.CF_ACCOUNT_ID}/access/policies/${env.ACCESS_POLICY_ID}`);
  const emails = (pol.include || []).filter((r) => r.email && r.email.email).map((r) => r.email.email.toLowerCase());
  if (emails.includes(email) === allow) return;
  const include = allow ? [...(pol.include || []), { email: { email } }] : (pol.include || []).filter((r) => !(r.email && String(r.email.email).toLowerCase() === email));
  if (!include.length) throw new Error('refusing to leave the sign-in policy empty');
  const body = { name: pol.name, decision: pol.decision, include, exclude: pol.exclude || [], require: pol.require || [] };
  for (const k of ['session_duration', 'approval_required', 'approval_groups', 'isolation_required', 'purpose_justification_required', 'purpose_justification_prompt', 'mfa_config', 'connection_rules'])
    if (pol[k] !== undefined && pol[k] !== null) body[k] = pol[k];
  await cfApi(env, 'PUT', `/accounts/${env.CF_ACCOUNT_ID}/access/policies/${env.ACCESS_POLICY_ID}`, body);
}
async function adminApi(request, env, seg, m, me) {
  const db = env.DB;
  if (seg[1] === 'people' && m === 'GET') {
    const people = (await db.prepare(`SELECT u.email, u.name, u.admin, u.created,
      (SELECT COUNT(*) FROM notes n WHERE n.owner = u.email AND n.deleted_at IS NULL) AS notes,
      (SELECT COUNT(*) FROM reminders r WHERE r.owner = u.email AND r.deleted_at IS NULL AND r.done_at IS NULL) AS reminders,
      (SELECT COUNT(*) FROM push_subs p WHERE p.email = u.email) AS devices FROM users u ORDER BY u.created`).all()).results;
    return json({ people, canEditSignIn: !!env.CF_API_TOKEN });
  }
  if (seg[1] === 'people' && m === 'POST') {
    const b = await readJson(request);
    const email = String(b.email || '').trim().toLowerCase();
    const name = clip(String(b.name || '').trim(), 60);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !name) return json({ error: 'Enter a name and a valid Google email.' }, 400);
    await db.prepare('INSERT INTO users (email, name, admin) VALUES (?, ?, 0) ON CONFLICT(email) DO UPDATE SET name = excluded.name').bind(email, name).run();
    let signIn = 'not-configured';
    if (env.CF_API_TOKEN) { try { await setAccess(env, email, true); signIn = 'added'; } catch (e) { signIn = 'error: ' + e.message; } }
    return json({ ok: true, signIn });
  }
  if (seg[1] === 'people' && m === 'DELETE') {
    const email = decodeURIComponent(seg[2] || '').toLowerCase();
    if (email === me.email) return json({ error: "You can't remove yourself." }, 400);
    await db.batch([db.prepare('DELETE FROM users WHERE email = ?').bind(email), db.prepare('DELETE FROM push_subs WHERE email = ?').bind(email)]);
    let signIn = 'not-configured';
    if (env.CF_API_TOKEN) { try { await setAccess(env, email, false); signIn = 'removed'; } catch (e) { signIn = 'error: ' + e.message; } }
    return json({ ok: true, signIn });
  }
  return json({ error: 'Not found' }, 404);
}

// ---------- helpers ----------
const COLORS = ['blue', 'red', 'orange', 'yellow', 'green', 'teal', 'purple', 'pink', 'brown', 'gray'];
const color = (c) => (COLORS.includes(c) ? c : 'blue');
function folderOut(f) { return { id: f.id, owner: f.owner, owner_name: f.owner_name, name: f.name, shared: !!f.shared, color: f.color, sort: f.sort, created: f.created }; }
function validTz(tz) { try { if (!tz || typeof tz !== 'string') return false; new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch (_) { return false; } }
function clip(s, n) { return s.length > n ? s.slice(0, n) : s; }
function httpError(status, message) { const e = new Error(message); e.status = status; return e; }
function cookie(request, name) {
  const mm = (request.headers.get('cookie') || '').match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'));
  return mm ? mm[1] : '';
}
async function readJson(request, max = 50000) {
  const t = await request.text();
  if (t.length > max) throw httpError(413, 'Too large');
  try { return JSON.parse(t || '{}'); } catch (_) { throw httpError(400, 'Bad JSON'); }
}
const SEC = { 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store' };
const json = (o, s) => new Response(JSON.stringify(o), { status: s || 200, headers: { 'content-type': 'application/json', ...SEC } });
const text = (b, s) => new Response(b, { status: s || 200, headers: { 'content-type': 'text/plain; charset=utf-8', ...SEC } });
