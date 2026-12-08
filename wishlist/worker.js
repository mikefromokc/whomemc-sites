// Wishlist — family wish lists with price tracking. One Cloudflare Worker + D1 (binding DB).
//
// Who's who: Cloudflare Access sits in front of wishlist.whomemc.com. The Worker verifies the Access
// JWT (vars ACCESS_TEAM + ACCESS_AUD) and only lets in emails listed in the `users` table.
// Each person has one list. Every item is either:
//   kind = 'self' – something I'm buying myself (price tracking, target price)
//   kind = 'gift' – a gift idea; family can claim it / mark it purchased. The owner never sees claims.
// Prices: an hourly cron re-reads each item's own product page (each item about twice a day) and records the price.
// Alerts: when a price hits the owner's target (or drops 10%+), the owner gets one email per run, but only owners with
// users.alerts = 1 (and the address must be a verified Email Routing destination). Sent from alerts@whomemc.com.
//
// Local dev: `npx wrangler dev` with DEV_EMAIL in .dev.vars signs you in as that person. Never set DEV_EMAIL on the deployed Worker.

const PAGE_TITLE = 'Wishlist';
const SITE_URL = 'https://wishlist.whomemc.com';
const ALERT_FROM = { email: 'alerts@whomemc.com', name: 'Wishlist' };
const CHECK_EVERY_HOURS = 11;   // an item is due again after this long (cron runs hourly → about twice a day)
const CHECKS_PER_RUN = 4;       // keep each run small for the Workers free plan
const DROP_ALERT = 0.10;        // also alert on a 10%+ drop vs. the last recorded price
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
const BROWSER_HEADERS = { 'user-agent': UA, accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'accept-language': 'en-US,en;q=0.9', 'upgrade-insecure-requests': '1' };
// Bot-check / block pages (Shopify "Verifying your connection...", Cloudflare "Just a moment", Amazon captcha, Akamai/PerimeterX/Incapsula).
const BLOCK_TITLE = /verifying your connection|just a moment|attention required|access denied|robot check|are you a (human|robot)|captcha|pardon our interruption|request unsuccessful|security check|forbidden|page not found|sorry/i;
const BLOCK_BODY = /validateCaptcha|px-captcha|cf-chl|challenge-platform|_Incapsula_Resource|Verifying your connection|enter the characters you see below/i;
function looksBlocked(status, html, title) {
  if ([401, 403, 429, 503].includes(status)) return true;
  if (BLOCK_TITLE.test(title || '')) return true;
  return html.length < 80000 && BLOCK_BODY.test(html);
}
const isAmazon = (u) => /(^|\.)amazon\.|(^|\/\/)a\.co\//i.test(u);
// Amazon: the buy-box price, not the first price anywhere on the page (that can be another product's).
function amazonPrice(h) {
  const ids = ['corePrice_feature_div', 'corePriceDisplay_desktop_feature_div', 'apex_desktop', 'apex_offerDisplay_desktop', 'price_inside_buybox', 'newBuyBoxPrice', 'tp_price_block_total_price_ww'];
  for (const id of ids) {
    const i = h.indexOf('id="' + id + '"');
    if (i < 0) continue;
    const m = h.slice(i, i + 8000).match(/class="a-offscreen">\s*\$([0-9,]+\.[0-9]{2})\s*</);
    if (m) return Number(m[1].replace(/,/g, ''));
  }
  return null;
}
// Shopify stores: /products/<handle>.js is JSON with prices in cents (works when the HTML page is behind a bot check).
async function fallbackPrice(origUrl, finalUrl) {
  for (const raw of [finalUrl, origUrl]) {
    let x; try { x = new URL(raw); } catch (_) { continue; }
    const m = x.pathname.match(/\/products\/([^/?#]+)/);
    if (!m) continue;
    try {
      const r = await fetch(`${x.origin}/products/${m[1]}.js`, { headers: { 'user-agent': UA, accept: 'application/json' } });
      if (!r.ok) continue;
      const j = await r.json();
      const vid = x.searchParams.get('variant');
      const vs = j.variants || [];
      const v = (vid && vs.find((v) => String(v.id) === vid)) || vs.find((v) => v.available) || vs[0];
      const cents = v ? v.price : j.price;
      if (cents > 0) return { price: Math.round(cents) / 100, source: vid ? 'shopify variant' : 'shopify product', title: j.title || '' };
    } catch (_) {}
  }
  return null;
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(checkPrices(env, { limit: CHECKS_PER_RUN }).then((r) => console.log('price check', JSON.stringify(r))));
    // Once a day (00:xx UTC = early evening Central): email each person the new gift ideas others added.
    if (new Date(event.scheduledTime || Date.now()).getUTCHours() === 0) ctx.waitUntil(sendDigests(env).then((r) => console.log('digest', JSON.stringify(r))));
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/robots.txt') return text('User-agent: *\nDisallow: /\n');
    if (url.pathname === '/manifest.webmanifest') return new Response(MANIFEST, { headers: { 'content-type': 'application/manifest+json' } });

    const auth = { why: '' };
    let me;
    try { me = await whoAmI(request, env, url, auth); } catch (e) { auth.why = 'error: ' + (e && e.message); console.log('auth error', e && e.stack); }
    if (!me) {
      const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
      const msg = auth.email
        ? `You're signed in as <b>${esc(auth.email)}</b>, which isn't on the family list. Ask Michael to add it.`
        : `This family wishlist is private. Sign in with an email that's on the family list.`;
      console.log('denied', auth.why, auth.email || '');
      return html(page('Not signed in', `<main class="wrap"><h1 style="display:flex;align-items:center;gap:10px"><img src="/icon.svg" alt="" width="30" height="30" style="border-radius:8px">Wishlist</h1><p>${msg}</p><p class="meta">Reason: ${esc(auth.why || 'unknown')}</p></main>`), 403);
    }

    try {
      if (url.pathname.startsWith('/api/')) return await api(request, env, url, me);
      if (url.pathname === '/' || url.pathname === '/add' || url.pathname === '/index.html') return html(page(PAGE_TITLE, APP_HTML));
      return text('Not found', 404);
    } catch (e) {
      console.log('error', e && e.stack);
      return json({ error: 'Something went wrong' }, 500);
    }
  },
};

// ---------- auth ----------
async function whoAmI(request, env, url, auth) {
  let email = '';
  if (env.DEV_EMAIL) { // only ever set in a local .dev.vars file, never in the dashboard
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
  const row = await env.DB.prepare('SELECT email, name, admin FROM users WHERE email = ?').bind(email).first();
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
function b64url(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}
async function verifyAccessJwt(token, env, auth) {
  const parts = token.split('.');
  if (parts.length !== 3) { auth.why = 'token-malformed'; return null; }
  const header = JSON.parse(new TextDecoder().decode(b64url(parts[0])));
  const claims = JSON.parse(new TextDecoder().decode(b64url(parts[1])));
  const keys = await accessKeys(env.ACCESS_TEAM);
  const jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) { auth.why = 'signing-key-not-found (' + keys.length + ' keys)'; return null; }
  const { kty, n, e } = jwk; // import only the RSA fields; extra JWK fields can make importKey fail
  const key = await crypto.subtle.importKey('jwk', { kty, n, e, alg: 'RS256', ext: true }, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64url(parts[2]), new TextEncoder().encode(parts[0] + '.' + parts[1]));
  if (!ok) { auth.why = 'bad-signature'; return null; }
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(env.ACCESS_AUD)) { auth.why = 'wrong-audience'; return null; }
  if (claims.exp && claims.exp * 1000 < Date.now()) { auth.why = 'token-expired'; return null; }
  if (claims.iss && claims.iss.replace(/\/$/, '') !== `https://${env.ACCESS_TEAM}.cloudflareaccess.com`) { auth.why = 'wrong-issuer: ' + claims.iss; return null; }
  return claims;
}

// ---------- API ----------
async function api(request, env, url, me) {
  const db = env.DB;
  const m = request.method;
  const path = url.pathname.replace(/\/+$/, '');
  if (m !== 'GET') {
    const origin = request.headers.get('Origin');
    if (origin && origin !== url.origin) return json({ error: 'bad origin' }, 403);
  }

  if (path === '/api/me' && m === 'GET') {
    const users = (await db.prepare('SELECT email, name FROM users ORDER BY created_at, name').all()).results;
    return json({ me: { email: me.email, name: me.name, admin: !!me.admin }, users });
  }

  if (path.startsWith('/api/admin/')) {
    if (!me.admin) return json({ error: 'Only the family admin can do this.' }, 403);
    return await adminApi(request, env, path, m, me);
  }

  if (path === '/api/check' && m === 'POST') {
    const r = await checkPrices(env, { owner: me.email, limit: 8, force: true });
    return json(r);
  }

  if (path === '/api/preview' && m === 'POST') {
    const body = await readJson(request);
    return json(await previewUrl(body.url));
  }

  if (path === '/api/items' && m === 'GET') {
    const owner = (url.searchParams.get('owner') || me.email).toLowerCase();
    const mine = owner === me.email;
    // Others only see gift ideas; claims are hidden from the list owner.
    const rows = (await db.prepare(
      `SELECT i.*, c.claimer, c.status AS claim_status, u.name AS claimer_name, w.email AS watching, e.name AS edited_name
         FROM items i LEFT JOIN claims c ON c.item_id = i.id LEFT JOIN users u ON u.email = c.claimer
         LEFT JOIN watches w ON w.item_id = i.id AND w.email = ? LEFT JOIN users e ON e.email = i.edited_by
        WHERE i.owner = ? ${mine ? '' : "AND i.kind = 'gift'"} AND i.status != 'archived'
        ORDER BY (i.status = 'bought'), i.created_at DESC`).bind(me.email, owner).all()).results;
    const ids = rows.map((r) => r.id);
    const hist = await historyFor(db, ids);
    const items = rows.map((r) => {
      const it = publicItem(r, hist[r.id]);
      if (!mine && r.claimer) it.claim = { status: r.claim_status, byMe: r.claimer === me.email, name: r.claimer_name };
      return it;
    });
    return json({ owner, mine, items });
  }

  if (path === '/api/claims' && m === 'GET') {
    const rows = (await db.prepare(
      `SELECT i.*, c.status AS claim_status, u.name AS owner_name, w.email AS watching, e.name AS edited_name
         FROM claims c JOIN items i ON i.id = c.item_id JOIN users u ON u.email = i.owner
         LEFT JOIN watches w ON w.item_id = i.id AND w.email = c.claimer LEFT JOIN users e ON e.email = i.edited_by
        WHERE c.claimer = ? AND i.status != 'archived' ORDER BY u.name, i.created_at`).bind(me.email).all()).results;
    const hist = await historyFor(db, rows.map((r) => r.id));
    return json({ items: rows.map((r) => ({ ...publicItem(r, hist[r.id]), ownerName: r.owner_name, claim: { status: r.claim_status, byMe: true } })) });
  }

  if (path === '/api/items' && m === 'POST') {
    const b = await readJson(request);
    const f = cleanFields(b);
    if (!f.title && f.url) {
      const p = await previewUrl(f.url);
      f.title = p.title; f.image = f.image || p.image; f.store = f.store || p.store;
      if (f.listed_price == null && p.price != null) f.listed_price = p.price;
    }
    if (!f.title) return json({ error: 'Give it a name or a link.' }, 400);
    const r = await db.prepare(
      `INSERT INTO items (owner, kind, url, title, image, store, notes, target_price, listed_price, priority, auto_title)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`)
      .bind(me.email, f.kind || 'self', f.url || null, f.title, f.image || null, f.store || null, f.notes || null,
        f.target_price ?? null, f.listed_price ?? null, f.priority || 2, autoTitle(b, f)).first();
    if (f.listed_price != null) {
      await db.prepare('INSERT INTO prices (item_id, price, store, url, note) VALUES (?, ?, ?, ?, ?)')
        .bind(r.id, f.listed_price, f.store || null, f.url || null, 'price when added').run();
    }
    return json({ ok: true, id: r.id });
  }

  const im = path.match(/^\/api\/items\/(\d+)(\/claim|\/check|\/watch)?$/);
  if (im) {
    const id = Number(im[1]);
    const item = await db.prepare('SELECT * FROM items WHERE id = ?').bind(id).first();
    if (!item || item.status === 'archived') return json({ error: 'Not found' }, 404);
    const mine = item.owner === me.email;
    const canView = mine || item.kind === 'gift'; // other people's private items stay private

    if (!im[2] && m === 'GET') {
      if (!canView) return json({ error: 'Not found' }, 404);
      return json(await itemDetail(db, item, me));
    }
    if (im[2] === '/check') {
      if (!canView) return json({ error: 'Not found' }, 404);
      if (m !== 'POST') return json({ error: 'method not allowed' }, 405);
      if (!item.url) return json({ error: 'This item has no link to check.' }, 400);
      const r = await checkPrices(env, { id, limit: 1, force: true });
      const fresh = await db.prepare('SELECT * FROM items WHERE id = ?').bind(id).first();
      return json({ ...(await itemDetail(db, fresh, me)), check: r.items[0] || null, alerts: r.alerts });
    }

    if (im[2] === '/watch') {
      if (m !== 'POST') return json({ error: 'method not allowed' }, 405);
      if (mine || item.kind !== 'gift') return json({ error: 'You can watch gift ideas on someone else\'s list.' }, 400);
      const b = await readJson(request);
      if (b.on === false) await db.prepare('DELETE FROM watches WHERE item_id = ? AND email = ?').bind(id, me.email).run();
      else await db.prepare('INSERT OR IGNORE INTO watches (item_id, email) VALUES (?, ?)').bind(id, me.email).run();
      return json({ ok: true, watching: b.on !== false });
    }

    if (im[2] === '/claim') { // claim
      if (m !== 'POST') return json({ error: 'method not allowed' }, 405);
      if (mine || item.kind !== 'gift') return json({ error: 'You can only claim gift ideas on someone else\'s list.' }, 400);
      const b = await readJson(request);
      const existing = await db.prepare('SELECT * FROM claims WHERE item_id = ?').bind(id).first();
      if (existing && existing.claimer !== me.email) return json({ error: 'Someone else already claimed this.' }, 409);
      if (b.status === 'none') await db.prepare('DELETE FROM claims WHERE item_id = ?').bind(id).run();
      else if (b.status === 'claimed' || b.status === 'purchased') {
        await db.prepare(`INSERT INTO claims (item_id, claimer, status) VALUES (?, ?, ?)
          ON CONFLICT(item_id) DO UPDATE SET status = excluded.status`).bind(id, me.email, b.status).run();
        if (b.status === 'claimed') await db.prepare('INSERT OR IGNORE INTO watches (item_id, email) VALUES (?, ?)').bind(id, me.email).run();
      } else return json({ error: 'bad status' }, 400);
      return json({ ok: true });
    }

    if (m === 'PATCH') {
      if (!mine && item.kind !== 'gift') return json({ error: 'Not found' }, 404);
      const body = await readJson(request);
      const f = cleanFields(body);
      // Family members may fix a gift idea's details (wrong model, better link); only the owner changes the rest.
      const allowed = mine ? ['kind', 'url', 'title', 'image', 'store', 'notes', 'target_price', 'listed_price', 'priority', 'status']
                           : ['url', 'title', 'image', 'store', 'notes', 'listed_price'];
      const sets = [], vals = [];
      for (const k of allowed) {
        if (k in f) { sets.push(`${k} = ?`); vals.push(f[k] === '' ? null : f[k]); }
      }
      if (!sets.length) return json({ ok: true });
      const newLink = 'url' in f && (f.url || null) !== (item.url || null);
      if (newLink) {
        // New link (different product, size or color): start price tracking fresh so the old prices don't mix in.
        sets.push('best_price = NULL', 'best_store = NULL', 'best_url = NULL', 'last_checked = NULL', 'alerted_price = NULL', 'check_note = NULL');
      }
      if ('title' in f) { sets.push('auto_title = ?'); vals.push(autoTitle(body, f) ?? (f.title === item.title ? item.auto_title : null)); }
      if (!mine) { sets.push('edited_by = ?', "edited_at = datetime('now')"); vals.push(me.email); }
      sets.push("updated_at = datetime('now')");
      await db.prepare(`UPDATE items SET ${sets.join(', ')} WHERE id = ?`).bind(...vals, id).run();
      let checked = null;
      if (newLink) {
        await db.prepare('DELETE FROM prices WHERE item_id = ?').bind(id).run();
        if (f.listed_price != null) {
          await db.prepare('INSERT INTO prices (item_id, price, store, url, note) VALUES (?, ?, ?, ?, ?)').bind(id, f.listed_price, f.store || null, f.url || null, 'price when link changed').run();
        }
        if (f.url) { const r = await checkPrices(env, { id, limit: 1, force: true }); checked = r.items[0] || null; }
      }
      return json({ ok: true, newLink, checked });
    }
    if (!mine) return json({ error: 'Only the list owner can change this.' }, 403);
    if (m === 'DELETE') {
      await db.batch([
        db.prepare('DELETE FROM prices WHERE item_id = ?').bind(id),
        db.prepare('DELETE FROM claims WHERE item_id = ?').bind(id),
        db.prepare('DELETE FROM items WHERE id = ?').bind(id),
      ]);
      return json({ ok: true });
    }
  }
  return json({ error: 'Not found' }, 404);
}

// The title is "automatic" (kept in sync with the store page) when it is exactly what the page said.
// Anything typed by hand (e.g. "Get the 2-pack") is kept as-is by later price checks.
function autoTitle(body, f) {
  const a = String(body.autoTitle || '').trim();
  return a && f.title && a === f.title ? f.title : null;
}

async function itemDetail(db, item, me) {
  const hist = (await db.prepare('SELECT price, store, url, note, checked_at FROM prices WHERE item_id = ? ORDER BY checked_at, id').bind(item.id).all()).results;
  // One row per store: its latest price, when we saw it, and its lowest price seen.
  const by = new Map();
  for (const h of hist) {
    const key = String(h.store || 'Unknown').toLowerCase();
    const cur = by.get(key) || { store: h.store || 'Unknown', low: h.price };
    cur.price = h.price; cur.url = h.url || cur.url; cur.at = h.checked_at; cur.low = Math.min(cur.low, h.price);
    cur.own = cur.own || (!!item.url && h.url === item.url);
    by.set(key, cur);
  }
  const stores = [...by.values()].sort((a, b) => a.price - b.price);
  const out = publicItem(item, hist.map((h) => ({ price: h.price, store: h.store, url: h.url, checked_at: h.checked_at })));
  out.history = hist.map((h) => ({ p: h.price, s: h.store, u: h.url, t: h.checked_at, n: h.note }));
  out.stores = stores;
  out.lowest = hist.length ? hist.reduce((a, b) => (b.price < a.price ? b : a)) : null;
  out.mine = item.owner === me.email;
  out.watching = !!(await db.prepare('SELECT 1 FROM watches WHERE item_id = ? AND email = ?').bind(item.id, me.email).first());
  if (item.edited_by) { const e = await db.prepare('SELECT name FROM users WHERE email = ?').bind(item.edited_by).first(); out.editedBy = e && e.name; }
  if (!out.mine) { const o = await db.prepare('SELECT name FROM users WHERE email = ?').bind(item.owner).first(); out.ownerName = o && o.name; }
  return out;
}

async function historyFor(db, ids) {
  const out = {};
  if (!ids.length) return out;
  const q = `SELECT item_id, price, store, url, checked_at FROM prices WHERE item_id IN (${ids.map(() => '?').join(',')}) ORDER BY checked_at`;
  for (const r of (await db.prepare(q).bind(...ids).all()).results) (out[r.item_id] ||= []).push(r);
  return out;
}

function publicItem(r, hist) {
  return {
    id: r.id, owner: r.owner, kind: r.kind, url: r.url, title: r.title, image: r.image, store: r.store, notes: r.notes,
    target: r.target_price, listed: r.listed_price, priority: r.priority, status: r.status,
    best: r.best_price, bestStore: r.best_store, bestUrl: r.best_url, checked: r.last_checked, created: r.created_at, note: r.check_note,
    watching: !!r.watching, editedBy: r.edited_name || null, titleAuto: r.auto_title != null && r.auto_title === r.title,
    history: (hist || []).slice(-30).map((h) => ({ p: h.price, s: h.store, u: h.url, t: h.checked_at })),
  };
}

function cleanFields(b) {
  const f = {};
  const s = (v, n) => String(v ?? '').trim().slice(0, n);
  const money = (v) => { if (v === '' || v == null) return null; const n = Number(String(v).replace(/[^0-9.]/g, '')); return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : null; };
  if ('kind' in b) f.kind = b.kind === 'gift' ? 'gift' : 'self';
  if ('url' in b) { const u = s(b.url, 2000); f.url = /^https?:\/\//i.test(u) ? u : ''; if (f.url && !('store' in b)) f.store = storeName(f.url); }
  if ('title' in b) f.title = s(b.title, 300);
  if ('image' in b) { const u = s(b.image, 2000); f.image = /^https:\/\//i.test(u) ? u : ''; }
  if ('store' in b) f.store = s(b.store, 80);
  if ('notes' in b) f.notes = s(b.notes, 1000);
  if ('target' in b) f.target_price = money(b.target);
  if ('listed' in b) f.listed_price = money(b.listed);
  if ('priority' in b) f.priority = Math.min(3, Math.max(1, Number(b.priority) || 2));
  if ('status' in b) f.status = ['active', 'bought'].includes(b.status) ? b.status : 'active';
  return f;
}

// ---------- link preview (title, image, price) ----------
const STORES = { 'amazon.': 'Amazon', 'walmart.': 'Walmart', 'target.': 'Target', 'bestbuy.': 'Best Buy', 'apple.': 'Apple', 'costco.': 'Costco',
  'homedepot.': 'Home Depot', 'lowes.': "Lowe's", 'ebay.': 'eBay', 'etsy.': 'Etsy', 'kohls.': "Kohl's", 'academy.': 'Academy', 'rei.': 'REI',
  'bhphotovideo.': 'B&H', 'newegg.': 'Newegg', 'hobbylobby.': 'Hobby Lobby', 'samsclub.': "Sam's Club", 'dickssportinggoods.': "Dick's", 'nike.': 'Nike' };
function hostBase(u) {
  try { const h = new URL(u).hostname.replace(/^www\./, ''); return h.split('.').slice(-2, -1)[0] || h; } catch (_) { return ''; }
}
function isKnownStore(u) {
  try {
    const h = new URL(u).hostname.replace(/^www\./, '');
    return h === 'store.ui.com' || h === 'ui.com' || Object.keys(STORES).some((k) => h.includes(k));
  } catch (_) { return false; }
}
function storeName(u) {
  try {
    const h = new URL(u).hostname.replace(/^www\./, '');
    if (h === 'store.ui.com' || h === 'ui.com') return 'Ubiquiti';
    if (h.endsWith('.myshopify.com')) return h.split('.')[0].replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
    for (const k in STORES) if (h.includes(k)) return STORES[k];
    const base = h.split('.').slice(-2, -1)[0] || h;
    return base.charAt(0).toUpperCase() + base.slice(1);
  } catch (_) { return ''; }
}
function titleFromUrl(u) {
  try {
    const p = new URL(u).pathname.split('/').filter(Boolean);
    const dp = p.findIndex((x) => x === 'dp' || x === 'gp' || x === 'ip' || x === 'p' || x === 'site');
    const cand = (dp > 0 ? p[dp - 1] : p.sort((a, b) => b.length - a.length)[0]) || '';
    if (!/[a-z].*-.*[a-z]/i.test(cand)) return '';
    return decodeURIComponent(cand).replace(/[-_]+/g, ' ').replace(/\.\w+$/, '').trim().slice(0, 200);
  } catch (_) { return ''; }
}
function decodeEntities(s) {
  return String(s || '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&#x27;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).replace(/\s+/g, ' ').trim();
}
function absUrl(img, base) {
  img = decodeEntities(String(img || '').trim());
  if (!img) return '';
  if (img.startsWith('//')) img = 'https:' + img;
  try { const u = new URL(img, base); if (u.protocol === 'http:') u.protocol = 'https:'; return u.protocol === 'https:' ? u.href : ''; } catch (_) { return ''; }
}
function jsonLdBlocks(h) {
  const out = [];
  for (const m of h.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const j = JSON.parse(m[1].trim());
      (function walk(x) { if (Array.isArray(x)) x.forEach(walk); else if (x && typeof x === 'object') { out.push(x); if (x['@graph']) walk(x['@graph']); } })(j);
    } catch (_) {}
  }
  return out;
}
function cleanTitle(title, site, host) {
  let t = String(title || '').replace(/^Amazon\.com\s*:\s*/i, '');
  // Drop a trailing " | Store Name" / " - Store Name" when it matches the store or the domain.
  const norm = (x) => String(x || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const m = t.match(/^(.*\S)\s+[|\u2013\u2014-]\s+([^|\u2013\u2014]+)$/);
  if (m && m[1].length > 3 && [norm(site), norm(host)].includes(norm(m[2]))) t = m[1];
  const names = [site, 'Amazon.com', 'Walmart.com', 'Target', 'Best Buy', 'Ubiquiti Store United States', 'Ubiquiti Store'].filter(Boolean);
  for (const n of names) {
    const esc = n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    t = t.replace(new RegExp('\\s*[|:\u2013\u2014-]\\s*' + esc + '.*$', 'i'), '');
  }
  // Many stores append " | Category" (e.g. "Evolution Polo Shirt | Men's Polo Shirts"): keep the product part.
  const parts = t.split(/\s+\|\s+/);
  if (parts.length > 1 && parts[0].length >= 8) t = parts[0];
  return t.replace(/[\s|:\u2013\u2014-]+$/, '').trim().slice(0, 300);
}
function collectOffers(ld) {
  const out = [];
  const add = (o, base) => {
    if (!o || typeof o !== 'object') return;
    if (Array.isArray(o)) { o.forEach((x) => add(x, base)); return; }
    if (o.offers) { add(o.offers, { ...base, ...o }); }
    const pr = o.price ?? (o.priceSpecification && (Array.isArray(o.priceSpecification) ? o.priceSpecification[0] : o.priceSpecification).price);
    const n = Number(String(pr ?? '').replace(/[^0-9.]/g, ''));
    if (Number.isFinite(n) && n > 0 && !/AggregateOffer/i.test(o['@type'] || '')) {
      out.push({ price: Math.round(n * 100) / 100, sku: String(o.sku || base.sku || ''), url: String(o.url || base.url || ''),
        color: String(base.color || o.color || ''), size: String(base.size || o.size || ''), avail: String(o.availability || '') });
    }
  };
  for (const x of ld) {
    const t = [].concat(x['@type'] || []).join(' ');
    if (!/product/i.test(t)) continue;
    if (x.offers) add(x.offers, { sku: x.sku, url: x.url, color: x.color, size: x.size });
    for (const v of [].concat(x.hasVariant || [])) add(v.offers || [], { sku: v.sku, url: v.url, color: v.color, size: v.size });
  }
  return out;
}
function modePrice(list) {
  if (!list.length) return null;
  const count = new Map();
  for (const p of list) count.set(p, (count.get(p) || 0) + 1);
  let best = null, bc = 0;
  for (const [p, c] of count) if (c > bc || (c === bc && p > best)) { best = p; bc = c; } // ties: the higher (regular) price
  return best;
}
function pickOffer(offers, pageUrl, origUrl) {
  if (!offers.length) return null;
  const distinct = [...new Set(offers.map((o) => o.price))];
  if (distinct.length === 1) return { price: distinct[0], why: 'product data' };
  // Match the exact variant from the link: skuId / sku / variant / variantId, then color (+ size).
  const params = new URLSearchParams();
  for (const u of [origUrl, pageUrl]) { try { new URL(u).searchParams.forEach((v, k) => params.set(k.toLowerCase(), v)); } catch (_) {} }
  const ids = ['skuid', 'sku', 'variant', 'variantid', 'pid', 'th'].map((k) => params.get(k)).filter(Boolean);
  for (const id of ids) {
    const m = offers.find((o) => o.sku === id || (o.url && o.url.includes(id)));
    if (m) return { price: m.price, why: 'exact variant' };
  }
  const color = params.get('color'), size = params.get('sz') || params.get('size');
  if (color) {
    const lc = color.toLowerCase();
    const byColor = offers.filter((o) => o.color.toLowerCase() === lc || (o.url && o.url.toLowerCase().includes('color=' + lc)));
    if (byColor.length) {
      const bySize = size ? byColor.filter((o) => o.size.toLowerCase() === size.toLowerCase()) : [];
      return { price: (bySize[0] || byColor[0]).price, why: 'matching color' };
    }
  }
  return { price: modePrice(offers.map((o) => o.price)), why: 'most common of ' + offers.length + ' offers' };
}
async function previewUrl(raw) {
  const u = String(raw || '').trim();
  if (!/^https?:\/\//i.test(u)) return { error: 'Not a link' };
  const out = { url: u, store: storeName(u), title: '', image: '', price: null };
  try {
    const ctl = AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined;
    const r = await fetch(u, { headers: BROWSER_HEADERS, redirect: 'follow', signal: ctl });
    out.url = r.url || u;
    out.store = storeName(out.url);
    const h = (await r.text()).slice(0, 1500000);
    out.status = r.status;
    const rawTitle = decodeEntities((h.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '');
    if (looksBlocked(r.status, h, rawTitle)) {
      out.blocked = true;
      out.blockReason = r.status !== 200 ? 'http ' + r.status : rawTitle.trim().slice(0, 60) || 'challenge page';
      const fb = await fallbackPrice(u, out.url);
      if (fb) { out.price = fb.price; out.priceSource = fb.source; out.title = fb.title && !BLOCK_TITLE.test(fb.title) ? cleanTitle(fb.title, out.store, hostBase(out.url)) : ''; out.blocked = false; }
      if (!out.title) out.title = titleFromUrl(out.url) || titleFromUrl(u);
      return out;
    }
    const meta = (name) => {
      for (const tag of h.match(/<meta\b[^>]*>/gi) || []) {
        const key = tag.match(/\b(?:property|name|itemprop)\s*=\s*["']([^"']+)["']/i);
        if (!key || key[1].toLowerCase() !== name) continue;
        const c = tag.match(/\bcontent\s*=\s*["']([^"']*)["']/i);
        if (c && c[1].trim()) return decodeEntities(c[1]);
      }
      return '';
    };
    const ld = jsonLdBlocks(h);
    const product = ld.find((x) => /product/i.test([].concat(x['@type'] || []).join(' '))) || null;
    // Prefer the site's own name, unless we already know the store (Amazon, Ubiquiti, ...).
    const site = meta('og:site_name').replace(/\s+(United States|US|USA)$/i, '');
    if (!isKnownStore(out.url) && site && site.length <= 40 && !/^(home|shop|store)$/i.test(site)) out.store = site;

    let title = meta('og:title') || meta('twitter:title') || (product && product.name) || '';
    if (!title) {
      const t = h.match(/id=["']productTitle["'][^>]*>([\s\S]*?)<\/span>/i) || h.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
      title = t ? decodeEntities(t[1]) : '';
    }
    if (BLOCK_TITLE.test(title) || /^[\w.\s'-]{0,20}\.(com|net)$/i.test(title) || title.toLowerCase() === out.store.toLowerCase()) title = '';
    const suffix = title.match(/\s[|\u2013\u2014-]\s+([^|\u2013\u2014]{2,40})$/);
    const norm = (x) => String(x || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    if (suffix && !site && !isKnownStore(out.url) && norm(suffix[1]) === norm(hostBase(out.url))) out.store = suffix[1].trim();
    out.title = cleanTitle(title, out.store, hostBase(out.url));

    const ldImg = (x) => { const i = x && x.image; const f = Array.isArray(i) ? i[0] : i; return typeof f === 'string' ? f : (f && (f.url || f.contentUrl)) || ''; };
    const cands = [meta('og:image:secure_url'), meta('og:image'), meta('og:image:url'), meta('twitter:image'), meta('twitter:image:src'), ldImg(product),
      ...ld.map(ldImg), ((h.match(/<link[^>]+rel=["']image_src["'][^>]+href=["']([^"']+)/i) || [])[1] || ''),
      ((h.match(/"hiRes":"(https:[^"]+)"/) || [])[1] || ''), ((h.match(/id=["']landingImage["'][^>]+src=["'](https:[^"']+)/i) || [])[1] || '')];
    for (const c of cands) { const a = absUrl(c, out.url); if (a && !/favicon|logo|sprite|placeholder/i.test(a)) { out.image = a; break; } }

    // Price, most specific first: page meta tag → the offer for the exact variant in the link → a single offer →
    // the most common offer price (not the first: product data often lists sale prices for other colors/sizes).
    const num = (v) => { const n = Number(String(v ?? '').replace(/[^0-9.]/g, '')); return Number.isFinite(n) && n > 0 && n < 100000 ? Math.round(n * 100) / 100 : null; };
    let price = null, source = '';
    const amazon = isAmazon(out.url) || isAmazon(u);
    if (amazon) { const ap = amazonPrice(h); if (ap) { price = ap; source = 'amazon buy box'; } }
    const metaPrice = num(meta('product:price:amount') || meta('og:price:amount') || meta('price'));
    if (!price && metaPrice) { price = metaPrice; source = 'meta'; }
    if (!price) {
      const offers = collectOffers(ld);
      const pick = pickOffer(offers, out.url, u);
      if (pick) { price = pick.price; source = pick.why; }
      out.candidates = offers.slice(0, 12).map((o) => ({ p: o.price, sku: o.sku || undefined, c: o.color || undefined, s: o.size || undefined }));
    }
    if (!price && !amazon) {
      const hits = [...h.matchAll(/"price"\s*:\s*"?([0-9]+(?:\.[0-9]{1,2})?)/g)].slice(0, 300).map((m) => num(m[1])).filter(Boolean);
      const md = modePrice(hits);
      if (md) { price = md; source = hits.length > 1 ? 'page data (most common of ' + hits.length + ')' : 'page data'; }
    }
    if (!price && !amazon) { const a = h.match(/class=["']a-offscreen["']>\$([0-9,]+\.[0-9]{2})</); if (a) { price = num(a[1]); source = 'amazon price block'; } }
    if (price) { out.price = price; out.priceSource = source; }
  } catch (e) { out.fetchError = true; }
  if (!out.title) out.title = titleFromUrl(out.url) || titleFromUrl(u);
  return out;
}

// ---------- family admin ----------
// Adding someone = a row in `users` (their list + who's allowed in) + their email in the Access policy (so they can sign in)
// + an Email Routing destination address (so alert emails can reach them; they tap a verification link once).
// The Cloudflare parts need the CF_API_TOKEN secret (Access: Policies Write + Email Routing Addresses Write).
async function cfApi(env, method, path, body) {
  if (!env.CF_API_TOKEN) throw new Error('not-configured');
  const r = await fetch('https://api.cloudflare.com/client/v4' + path, {
    method, headers: { authorization: 'Bearer ' + env.CF_API_TOKEN, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.success === false) throw new Error((j.errors && j.errors[0] && j.errors[0].message) || ('HTTP ' + r.status));
  return j.result;
}
async function accessEmails(env) {
  const pol = await cfApi(env, 'GET', `/accounts/${env.CF_ACCOUNT_ID}/access/policies/${env.ACCESS_POLICY_ID}`);
  return { pol, emails: (pol.include || []).filter((r) => r.email && r.email.email).map((r) => r.email.email.toLowerCase()) };
}
async function setAccess(env, email, allow) {
  const { pol, emails } = await accessEmails(env);
  const has = emails.includes(email);
  if (has === allow) return allow ? 'already allowed' : 'already removed';
  const include = allow ? [...(pol.include || []), { email: { email } }]
    : (pol.include || []).filter((r) => !(r.email && String(r.email.email).toLowerCase() === email));
  if (!include.length) throw new Error('refusing to leave the sign-in policy empty');
  // PUT replaces the whole policy, so carry every other setting over unchanged.
  const body = { name: pol.name, decision: pol.decision, include, exclude: pol.exclude || [], require: pol.require || [] };
  for (const k of ['session_duration', 'approval_required', 'approval_groups', 'isolation_required', 'purpose_justification_required',
    'purpose_justification_prompt', 'mfa_config', 'connection_rules']) if (pol[k] !== undefined && pol[k] !== null) body[k] = pol[k];
  await cfApi(env, 'PUT', `/accounts/${env.CF_ACCOUNT_ID}/access/policies/${env.ACCESS_POLICY_ID}`, body);
  return allow ? 'allowed' : 'removed';
}
async function emailAddresses(env) {
  const list = await cfApi(env, 'GET', `/accounts/${env.CF_ACCOUNT_ID}/email/routing/addresses?per_page=50`);
  return list || [];
}
async function addEmailAddress(env, email) {
  const list = await emailAddresses(env);
  const found = list.find((a) => String(a.email).toLowerCase() === email);
  if (found) return found.verified ? 'verified' : 'waiting for verification';
  await cfApi(env, 'POST', `/accounts/${env.CF_ACCOUNT_ID}/email/routing/addresses`, { email });
  return 'verification email sent';
}

async function adminApi(request, env, path, m, me) {
  const db = env.DB;
  const configured = !!(env.CF_API_TOKEN && env.CF_ACCOUNT_ID && env.ACCESS_POLICY_ID);
  const cleanEmail = (e) => String(e || '').trim().toLowerCase();
  const validEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) && e.length <= 200;

  if (path === '/api/admin/people' && m === 'GET') {
    const people = (await db.prepare(`SELECT u.email, u.name, u.alerts, u.admin, u.created_at,
        (SELECT COUNT(*) FROM items i WHERE i.owner = u.email AND i.status != 'archived') AS items
        FROM users u ORDER BY u.created_at, u.name`).all()).results;
    let access = null, addresses = null, error = null;
    if (configured) {
      try { access = (await accessEmails(env)).emails; } catch (e) { error = 'Sign-in policy: ' + e.message; }
      try { addresses = await emailAddresses(env); } catch (e) { error = (error ? error + ' · ' : '') + 'Email addresses: ' + e.message; }
    }
    for (const p of people) {
      p.canSignIn = access ? access.includes(p.email) : null;
      const a = addresses && addresses.find((x) => String(x.email).toLowerCase() === p.email);
      p.emailStatus = !addresses ? null : !a ? 'not added' : a.verified ? 'verified' : 'waiting';
      p.me = p.email === me.email;
    }
    return json({ people, configured, error });
  }

  if (path === '/api/admin/people' && m === 'POST') {
    const b = await readJson(request);
    const email = cleanEmail(b.email), name = String(b.name || '').trim().slice(0, 40);
    if (!validEmail(email)) return json({ error: 'That doesn’t look like an email address.' }, 400);
    if (!name) return json({ error: 'Give them a name (it’s their tab name).' }, 400);
    const exists = await db.prepare('SELECT 1 FROM users WHERE email = ?').bind(email).first();
    if (exists) return json({ error: 'That email is already on the family list.' }, 409);
    await db.prepare("INSERT INTO users (email, name, alerts, last_digest) VALUES (?, ?, ?, datetime('now'))").bind(email, name, b.alerts === false ? 0 : 1).run();
    const steps = { list: 'added' };
    if (configured) {
      try { steps.signIn = await setAccess(env, email, true); } catch (e) { steps.signIn = 'failed: ' + e.message; }
      if (b.alerts !== false) { try { steps.email = await addEmailAddress(env, email); } catch (e) { steps.email = 'failed: ' + e.message; } }
    } else { steps.signIn = 'not connected'; }
    return json({ ok: true, steps });
  }

  const pm = path.match(/^\/api\/admin\/people\/([^/]+)(\/resend)?$/);
  if (pm) {
    const email = cleanEmail(decodeURIComponent(pm[1]));
    const person = await db.prepare('SELECT * FROM users WHERE email = ?').bind(email).first();
    if (!person) return json({ error: 'Not found' }, 404);

    if (pm[2] === '/resend' && m === 'POST') {
      if (!configured) return json({ error: 'Connect Cloudflare first (see the setup box).' }, 400);
      const list = await emailAddresses(env);
      const a = list.find((x) => String(x.email).toLowerCase() === email);
      if (a && a.verified) return json({ ok: true, status: 'already verified' });
      if (a) await cfApi(env, 'DELETE', `/accounts/${env.CF_ACCOUNT_ID}/email/routing/addresses/${a.id || a.tag}`);
      await cfApi(env, 'POST', `/accounts/${env.CF_ACCOUNT_ID}/email/routing/addresses`, { email });
      return json({ ok: true, status: 'verification email sent' });
    }

    if (m === 'PATCH') {
      const b = await readJson(request);
      const sets = [], vals = [], steps = {};
      if ('name' in b) { const n = String(b.name || '').trim().slice(0, 40); if (!n) return json({ error: 'Name can’t be empty.' }, 400); sets.push('name = ?'); vals.push(n); }
      if ('admin' in b) { if (person.email === me.email && !b.admin) return json({ error: 'You can’t remove your own admin access.' }, 400); sets.push('admin = ?'); vals.push(b.admin ? 1 : 0); }
      if ('alerts' in b) {
        sets.push('alerts = ?'); vals.push(b.alerts ? 1 : 0);
        if (b.alerts && configured) { try { steps.email = await addEmailAddress(env, email); } catch (e) { steps.email = 'failed: ' + e.message; } }
      }
      if ('signIn' in b) {
        if (person.email === me.email && !b.signIn) return json({ error: 'You can’t remove your own sign-in.' }, 400);
        if (!configured) return json({ error: 'Connect Cloudflare first (see the setup box).' }, 400);
        try { steps.signIn = await setAccess(env, email, !!b.signIn); } catch (e) { steps.signIn = 'failed: ' + e.message; }
      }
      if (sets.length) await db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE email = ?`).bind(...vals, email).run();
      return json({ ok: true, steps });
    }

    if (m === 'DELETE') {
      if (person.email === me.email) return json({ error: 'You can’t remove yourself.' }, 400);
      const steps = {};
      if (configured) { try { steps.signIn = await setAccess(env, email, false); } catch (e) { steps.signIn = 'failed: ' + e.message; } }
      // Their items stay in the database (hidden); adding the same email back brings their list back.
      await db.batch([
        db.prepare('DELETE FROM claims WHERE claimer = ?').bind(email),
        db.prepare('DELETE FROM watches WHERE email = ?').bind(email),
        db.prepare('DELETE FROM users WHERE email = ?').bind(email),
      ]);
      return json({ ok: true, steps });
    }
  }
  return json({ error: 'Not found' }, 404);
}

// ---------- price checks + email alerts ----------
async function checkPrices(env, { owner = null, id = null, limit = CHECKS_PER_RUN, force = false } = {}) {
  const db = env.DB;
  const due = force ? '' : `AND (last_checked IS NULL OR last_checked < datetime('now', '-${CHECK_EVERY_HOURS} hours'))`;
  const rows = (await db.prepare(
    `SELECT i.*, u.name AS owner_name, u.alerts AS owner_alerts FROM items i JOIN users u ON u.email = i.owner
      WHERE i.status = 'active' AND i.url IS NOT NULL ${owner ? 'AND i.owner = ?' : ''} ${id ? 'AND i.id = ?' : ''} ${due}
      ORDER BY i.last_checked IS NOT NULL, i.last_checked LIMIT ${Number(limit) || 4}`).bind(...(owner ? [owner] : []), ...(id ? [id] : [])).all()).results;
  const result = { checked: 0, priced: 0, alerts: 0, items: [] };
  const alertsByOwner = {};
  for (const it of rows) {
    result.checked++;
    let p = null;
    try { p = await previewUrl(it.url); } catch (_) {}
    const price = p && p.price;
    const store = (p && p.store) || it.store;
    await refreshDetails(db, it, p);
    if (!price) {
      const note = !p || p.fetchError || p.blocked ? 'blocked' : 'no-price';
      await db.prepare(`UPDATE items SET last_checked = datetime('now'), check_note = ? WHERE id = ?`).bind(note, it.id).run();
      console.log('no price', it.id, p && p.status, (p && (p.blockReason || (p.fetchError ? 'fetch error' : ''))) || note);
      result.items.push({ id: it.id, price: null, note, status: p && p.status, reason: p && p.blockReason });
      continue;
    }
    result.priced++;
    const last = await db.prepare('SELECT price, checked_at FROM prices WHERE item_id = ? ORDER BY checked_at DESC, id DESC LIMIT 1').bind(it.id).first();
    const prevLow = (await db.prepare('SELECT MIN(price) AS m FROM prices WHERE item_id = ?').bind(it.id).first() || {}).m;
    // Keep history small: record when the price changed or the last record is older than ~20 hours.
    const stale = !last || (Date.now() - Date.parse(last.checked_at.replace(' ', 'T') + 'Z')) > 20 * 3600e3;
    if (!last || last.price !== price || stale) {
      await db.prepare('INSERT INTO prices (item_id, price, store, url, note) VALUES (?, ?, ?, ?, ?)').bind(it.id, price, store, it.url, 'auto check' + (p.priceSource ? ': ' + p.priceSource : '')).run();
    }
    // Best price = today's store price, unless another store was cheaper within the last 7 days.
    const other = await db.prepare(`SELECT price, store, url FROM prices WHERE item_id = ? AND checked_at > datetime('now','-7 days')
      AND url IS NOT NULL AND url != ? ORDER BY price LIMIT 1`).bind(it.id, it.url).first();
    const best = other && other.price < price ? other : { price, store, url: it.url };
    await db.prepare(`UPDATE items SET best_price = ?, best_store = ?, best_url = ?, last_checked = datetime('now'), check_note = 'ok' WHERE id = ?`)
      .bind(best.price, best.store, best.url, it.id).run();
    result.items.push({ id: it.id, price, status: p.status, source: p.priceSource });

    // Alert rules
    const hitTarget = it.target_price != null && price <= it.target_price;
    const dropped = last && last.price > 0 && price <= last.price * (1 - DROP_ALERT);
    const already = it.alerted_price != null && price >= it.alerted_price;
    if ((hitTarget || dropped) && !already) {
      if (it.owner_alerts) (alertsByOwner[it.owner] ||= { name: it.owner_name, items: [] }).items.push({ it, price, store, was: last && last.price, hitTarget, dropped });
      await db.prepare('UPDATE items SET alerted_price = ? WHERE id = ?').bind(price, it.id).run();
    } else if (it.alerted_price != null && it.target_price != null && price > it.target_price) {
      await db.prepare('UPDATE items SET alerted_price = NULL WHERE id = ?').bind(it.id).run(); // re-arm once it goes back up
    }

    // Watchers of a gift idea (people shopping for the owner): alert on a 10%+ drop or a new low.
    if (it.kind === 'gift') {
      const newLow = prevLow != null && price < prevLow * 0.97;
      if (dropped || newLow) {
        const ws = (await db.prepare(`SELECT w.email, w.alerted_price, u.alerts FROM watches w JOIN users u ON u.email = w.email
          WHERE w.item_id = ? AND w.email != ?`).bind(it.id, it.owner).all()).results;
        for (const w of ws) {
          if (w.alerted_price != null && price >= w.alerted_price) continue;
          if (w.alerts) (alertsByOwner[w.email] ||= { items: [] }).items.push({ it, price, store, was: (last && last.price) || prevLow, forName: it.owner_name });
          await db.prepare('UPDATE watches SET alerted_price = ? WHERE item_id = ? AND email = ?').bind(price, it.id, w.email).run();
        }
      }
    }
  }
  for (const [email, a] of Object.entries(alertsByOwner)) {
    try { await sendAlert(env, email, a); result.alerts += a.items.length; } catch (e) { console.log('alert email failed', e && (e.code || e.message)); result.emailError = e && (e.code || e.message); }
  }
  return result;
}

// Keep picture, store name and (automatic) title in sync with the store page.
async function refreshDetails(db, it, p) {
  if (!p || p.fetchError || p.blocked) return;   // a bot-check page must never overwrite the item's details
  if (p.title && BLOCK_TITLE.test(p.title)) p.title = '';
  const sets = [], vals = [];
  if (p.image && p.image !== it.image) { sets.push('image = ?'); vals.push(p.image); }
  if (p.store && p.store !== it.store) { sets.push('store = ?'); vals.push(p.store); }
  const titleIsAuto = it.auto_title != null && it.title === it.auto_title;
  if (titleIsAuto && p.title && p.title !== it.title) { sets.push('title = ?', 'auto_title = ?'); vals.push(p.title, p.title); }
  if (!sets.length) return;
  await db.prepare(`UPDATE items SET ${sets.join(', ')} WHERE id = ?`).bind(...vals, it.id).run();
  if (p.image) it.image = p.image; if (titleIsAuto && p.title) it.title = p.title; // so alert emails show the fresh details
}

async function sendAlert(env, to, a) {
  if (!env.EMAIL) throw new Error('no EMAIL binding');
  const money = (n) => '$' + Number(n).toLocaleString('en-US', { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 });
  const esc = (x) => String(x ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const line = (x) => `${x.it.title}${x.forName ? ` (gift idea for ${x.forName})` : ''}: ${money(x.price)} at ${x.store || 'the store'}` +
    (x.hitTarget ? ` (your target: ${money(x.it.target_price)})` : '') + (x.was && x.was > x.price ? ` (was ${money(x.was)})` : '');
  const subject = a.items.length === 1 ? `Price drop: ${a.items[0].it.title.slice(0, 60)} is ${money(a.items[0].price)}` : `${a.items.length} price drops on your wishlist`;
  const text = a.items.map((x) => '• ' + line(x) + '\n  ' + x.it.url).join('\n\n') + `\n\nOpen your list: ${SITE_URL}`;
  const html = `<div style="font:15px/1.5 -apple-system,system-ui,sans-serif;color:#1d1d1f;max-width:560px">` +
    a.items.map((x) => `<table role="presentation" style="margin:0 0 16px;border-collapse:collapse"><tr>` +
      (x.it.image ? `<td style="padding-right:12px;vertical-align:top"><img src="${esc(x.it.image)}" width="72" height="72" style="object-fit:contain;border-radius:8px;background:#f2f0ed" alt=""></td>` : '') +
      `<td style="vertical-align:top"><a href="${esc(x.it.url)}" style="color:#1d1d1f;font-weight:600;text-decoration:none">${esc(x.it.title)}</a><br>` +
      (x.forName ? `<span style="color:#6e6e73;font-size:13px">Gift idea for ${esc(x.forName)}</span><br>` : '') +
      `<span style="font-size:18px;font-weight:700;color:#2e8b57">${money(x.price)}</span> at ${esc(x.store || 'the store')}` +
      (x.was && x.was > x.price ? ` <s style="color:#6e6e73">${money(x.was)}</s>` : '') +
      (x.hitTarget ? `<br><span style="color:#2e8b57">Under your ${money(x.it.target_price)} target</span>` : '') +
      `</td></tr></table>`).join('') +
    `<p><a href="${SITE_URL}" style="color:#c0392b">Open your wishlist</a></p></div>`;
  await env.EMAIL.send({ from: ALERT_FROM, to, subject, text, html });
}

async function sendDigests(env) {
  const db = env.DB;
  const users = (await db.prepare('SELECT email, name, last_digest FROM users WHERE alerts = 1').all()).results;
  const out = { sent: 0 };
  for (const u of users) {
    const since = u.last_digest || '1970-01-01';
    const items = (await db.prepare(`SELECT i.id, i.title, i.url, i.image, i.best_price, i.listed_price, i.store, o.name AS owner_name
        FROM items i JOIN users o ON o.email = i.owner
       WHERE i.kind = 'gift' AND i.status = 'active' AND i.owner != ? AND i.created_at > ? ORDER BY o.name, i.created_at`).bind(u.email, since).all()).results;
    await db.prepare("UPDATE users SET last_digest = datetime('now') WHERE email = ?").bind(u.email).run();
    if (!items.length || !env.EMAIL) continue;
    const money = (n) => (n == null ? '' : '$' + Number(n).toLocaleString('en-US', { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 }));
    const esc = (x) => String(x ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const names = [...new Set(items.map((i) => i.owner_name))];
    const subject = items.length === 1 ? `${items[0].owner_name} added a gift idea: ${items[0].title.slice(0, 50)}`
      : `New gift ideas from ${names.length === 1 ? names[0] : names.slice(0, -1).join(', ') + ' and ' + names.slice(-1)}`;
    const text = items.map((i) => `• ${i.owner_name}: ${i.title}${(i.best_price ?? i.listed_price) != null ? ' (' + money(i.best_price ?? i.listed_price) + ')' : ''}${i.url ? '\n  ' + i.url : ''}`).join('\n') +
      `\n\nSee their lists: ${SITE_URL}`;
    const html = `<div style="font:15px/1.5 -apple-system,system-ui,sans-serif;color:#1d1d1f;max-width:560px"><p>New gift ideas on the family wishlist:</p>` +
      items.map((i) => `<table role="presentation" style="margin:0 0 14px;border-collapse:collapse"><tr>` +
        (i.image ? `<td style="padding-right:12px;vertical-align:top"><img src="${esc(i.image)}" width="64" height="64" style="object-fit:contain;border-radius:8px;background:#f2f0ed" alt=""></td>` : '') +
        `<td style="vertical-align:top"><span style="color:#6e6e73;font-size:13px">${esc(i.owner_name)}</span><br>` +
        (i.url ? `<a href="${esc(i.url)}" style="color:#1d1d1f;font-weight:600;text-decoration:none">${esc(i.title)}</a>` : `<b>${esc(i.title)}</b>`) +
        ((i.best_price ?? i.listed_price) != null ? `<br>${money(i.best_price ?? i.listed_price)}${i.store ? ' at ' + esc(i.store) : ''}` : '') + `</td></tr></table>`).join('') +
      `<p><a href="${SITE_URL}" style="color:#c0392b">Open the wishlist</a> to claim one. They won't see who claimed it.</p></div>`;
    try { await env.EMAIL.send({ from: ALERT_FROM, to: u.email, subject, text, html }); out.sent++; } catch (e) { console.log('digest email failed', u.email, e && (e.code || e.message)); }
  }
  return out;
}

// ---------- helpers ----------
function cookie(request, name) {
  const m = (request.headers.get('cookie') || '').match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'));
  return m ? m[1] : '';
}
async function readJson(request) {
  const t = await request.text();
  if (t.length > 20000) throw new Error('too large');
  try { return JSON.parse(t || '{}'); } catch (_) { return {}; }
}
const SEC = { 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store' };
const json = (o, s) => new Response(JSON.stringify(o), { status: s || 200, headers: { 'content-type': 'application/json', ...SEC } });
const html = (b, s) => new Response(b, { status: s || 200, headers: { 'content-type': 'text/html; charset=utf-8', ...SEC } });
const text = (b, s) => new Response(b, { status: s || 200, headers: { 'content-type': 'text/plain; charset=utf-8', ...SEC } });

const MANIFEST = JSON.stringify({ name: 'Wishlist', short_name: 'Wishlist', start_url: '/', display: 'standalone', background_color: '#f6f4f1', theme_color: '#f6f4f1',
  icons: [{ src: '/icon-192.png', sizes: '192x192', type: 'image/png' }, { src: '/icon-512.png', sizes: '512x512', type: 'image/png' }, { src: '/icon.svg', sizes: 'any', type: 'image/svg+xml' }] });

function page(title, body) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark"><meta name="theme-color" content="#f6f4f1" media="(prefers-color-scheme: light)"><meta name="theme-color" content="#141414" media="(prefers-color-scheme: dark)"><title>${title}</title>
<script>(function(){var t='system';try{t=localStorage.getItem('theme')||'system'}catch(e){}
if(t==='light'||t==='dark'){document.documentElement.setAttribute('data-theme',t);
document.querySelectorAll('meta[name=theme-color]').forEach(function(m){m.setAttribute('content',t==='dark'?'#141414':'#f6f4f1')})}})();</script>
<link rel="icon" href="/icon.svg" type="image/svg+xml"><link rel="icon" href="/favicon-32.png" sizes="32x32" type="image/png"><link rel="apple-touch-icon" href="/apple-touch-icon.png"><link rel="manifest" href="/manifest.webmanifest">
<meta name="apple-mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-title" content="Wishlist">
<style>${CSS}</style></head><body>${body}</body></html>`;
}

const CSS = `
:root{--bg:#f6f4f1;--card:#fff;--fg:#1d1d1f;--mut:#6e6e73;--line:#e3e0db;--acc:#c0392b;--grn:#2e8b57;--amb:#b7791f;--chip:#efece8;color-scheme:light}
@media (prefers-color-scheme:dark){:root:not([data-theme=light]){--bg:#141414;--card:#1f1f21;--fg:#f2f2f2;--mut:#a1a1a6;--line:#333;--chip:#2a2a2c;--acc:#e0584a;--grn:#4cb782;color-scheme:dark}}
:root[data-theme=dark]{--bg:#141414;--card:#1f1f21;--fg:#f2f2f2;--mut:#a1a1a6;--line:#333;--chip:#2a2a2c;--acc:#e0584a;--grn:#4cb782;color-scheme:dark}
:root[data-theme=light]{color-scheme:light}
*{box-sizing:border-box}[hidden]{display:none!important}body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.45 -apple-system,system-ui,sans-serif;-webkit-text-size-adjust:100%}
.wrap{max-width:760px;margin:0 auto;padding:12px 14px calc(90px + env(safe-area-inset-bottom))}
header{position:sticky;top:0;z-index:5;background:color-mix(in srgb,var(--bg) 88%,transparent);backdrop-filter:blur(12px);-webkit-backdrop-filter:blur(12px);border-bottom:1px solid var(--line);padding-top:env(safe-area-inset-top)}
.hd{max-width:760px;margin:0 auto;padding:10px 14px 0;display:flex;align-items:center;gap:10px}.hd h1{font-size:19px;font-weight:650;letter-spacing:-.01em;margin:0;flex:1}.logo{border-radius:7px;display:block}
.iconbtn{border:1px solid var(--line);background:var(--card);color:var(--fg);border-radius:999px;width:32px;height:32px;padding:0;font-size:16px;line-height:1;cursor:pointer}
.themes{display:grid;grid-template-columns:repeat(3,1fr);gap:6px}.themes button{padding:10px 6px;font-size:14px}.themes button.on{border-color:var(--acc);background:color-mix(in srgb,var(--acc) 14%,transparent);font-weight:600}.hd .who{color:var(--mut);font-size:14px}
.tabs{max-width:760px;margin:0 auto;display:flex;gap:6px;overflow-x:auto;padding:10px 14px;scrollbar-width:none}.tabs::-webkit-scrollbar{display:none}
.tab{border:1px solid var(--line);background:var(--card);color:var(--fg);border-radius:999px;padding:7px 14px;font:inherit;font-size:14px;white-space:nowrap;cursor:pointer}
.tab.on{background:var(--fg);color:var(--bg);border-color:var(--fg)}
.bar{display:flex;gap:6px;margin:12px 0;flex-wrap:wrap}.seg{font-size:13px}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:12px;margin:10px 0;display:flex;gap:12px}
.card.bought{opacity:.55}.thumb{width:84px;height:84px;flex:none;border-radius:10px;background:var(--chip) center/contain no-repeat;display:flex;align-items:center;justify-content:center;font-size:30px}
.body{flex:1;min-width:0}.t{font-weight:600;margin:0 0 2px;overflow-wrap:anywhere}.t a{color:inherit;text-decoration:none}
.meta{color:var(--mut);font-size:13px;display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.chip{background:var(--chip);border-radius:6px;padding:1px 7px;font-size:12px;color:var(--fg)}.chip.gift{background:color-mix(in srgb,var(--acc) 18%,transparent)}.chip.self{background:color-mix(in srgb,var(--grn) 18%,transparent)}
.price{margin-top:6px;font-size:14px}.price a{color:inherit;text-decoration:underline;text-decoration-color:var(--line);text-underline-offset:2px}.price b{font-size:17px}.deal{color:var(--grn);font-weight:600}.warn{color:var(--amb)}
.notes{font-size:14px;margin-top:4px;white-space:pre-wrap}
.acts{display:flex;gap:6px;margin-top:8px;flex-wrap:wrap}
button,.btn{font:inherit;font-size:14px;border:1px solid var(--line);background:var(--card);color:var(--fg);border-radius:9px;padding:6px 11px;cursor:pointer;text-decoration:none}
button.pri{background:var(--acc);border-color:var(--acc);color:#fff}button.ok{background:var(--grn);border-color:var(--grn);color:#fff}button:disabled{opacity:.5}
.claimed{font-size:14px;margin-top:8px;color:var(--mut)}.claimed.me{color:var(--grn);font-weight:600}
.fab{position:fixed;right:18px;bottom:calc(18px + env(safe-area-inset-bottom));border-radius:999px;padding:14px 20px;font-size:16px;font-weight:600;box-shadow:0 6px 20px rgba(0,0,0,.25);z-index:6}
.empty{color:var(--mut);text-align:center;padding:40px 10px}
dialog{border:none;border-radius:16px;padding:0;width:min(560px,94vw);background:var(--card);color:var(--fg)}dialog::backdrop{background:rgba(0,0,0,.45)}
form.ed{padding:16px;display:grid;gap:10px}form.ed h2{margin:0;font-size:18px}
label{font-size:13px;color:var(--mut);display:grid;gap:4px}input,textarea,select{font:inherit;font-size:16px;padding:9px 10px;border:1px solid var(--line);border-radius:9px;background:var(--bg);color:var(--fg);width:100%}
textarea{min-height:64px;resize:vertical}.row{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.kind{display:grid;grid-template-columns:1fr 1fr;gap:6px}.kind input{display:none}.kind span{display:block;text-align:center;border:1px solid var(--line);border-radius:9px;padding:9px;cursor:pointer;color:var(--fg);font-size:14px}
.kind input:checked+span{border-color:var(--acc);background:color-mix(in srgb,var(--acc) 14%,transparent);font-weight:600}
.pv{display:flex;gap:10px;align-items:center;font-size:13px;color:var(--mut)}.pv img{width:48px;height:48px;object-fit:contain;border-radius:8px;background:var(--chip)}
.foot{display:flex;gap:8px;justify-content:flex-end}
.spark{display:block;margin-top:4px}details.hist{font-size:13px;color:var(--mut);margin-top:4px}details.hist summary{cursor:pointer}
h3.sec{font-size:14px;color:var(--mut);text-transform:uppercase;letter-spacing:.04em;margin:22px 0 4px}
.acts.slim{margin-top:6px}.acts.slim button{font-size:13px;padding:4px 9px}
.det{padding:16px;display:grid;gap:12px}.det h2{margin:0;font-size:18px;line-height:1.3}.det h2 a{color:inherit;text-decoration:none}
.dhead{display:flex;gap:12px;align-items:flex-start}.dhead .thumb{width:72px;height:72px}
.chart{width:100%;height:auto;display:block;color:var(--acc)}.chart text{fill:var(--mut);font-size:10px}
table.st{width:100%;border-collapse:collapse;font-size:14px}table.st td{padding:7px 4px;border-top:1px solid var(--line)}table.st td.r{text-align:right;white-space:nowrap}
table.st tr.best td{font-weight:600}table.st a{color:inherit}
.hlist{font-size:13px;color:var(--mut);display:grid;gap:3px;max-height:180px;overflow:auto}
h3.dsec{margin:4px 0 0;font-size:13px;color:var(--mut);text-transform:uppercase;letter-spacing:.04em}
.grid{display:block}
@media (min-width:900px){.wrap,.hd,.tabs{max-width:1240px;padding-left:24px;padding-right:24px}.wrap.narrow{max-width:760px}.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(380px,1fr));gap:12px;margin:10px 0}.grid .card{margin:0}}
.toast{position:fixed;left:50%;bottom:calc(90px + env(safe-area-inset-bottom));transform:translateX(-50%);background:var(--fg);color:var(--bg);padding:9px 16px;border-radius:999px;font-size:14px;z-index:20;opacity:0;transition:opacity .2s}.toast.on{opacity:1}
`;

const APP_HTML = `
<header><div class="hd"><img class="logo" src="/icon.svg" alt="" width="26" height="26"><h1>Wishlist</h1><span class="who" id="who"></span><button class="iconbtn" id="themeBtn" aria-label="Theme" title="Theme"><svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" style="vertical-align:-3px"><circle cx="8" cy="8" r="6.3" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M8 1.7a6.3 6.3 0 0 1 0 12.6z" fill="currentColor"/></svg></button></div><nav class="tabs" id="tabs"></nav></header>
<main class="wrap" id="main"><p class="empty">Loading…</p></main>
<button class="fab pri" id="addBtn" hidden>＋ Add</button>
<div class="toast" id="toast"></div>
<dialog id="themeDlg"><div class="det"><h2>Theme</h2><div class="themes" id="themes">
  <button data-t="system"><svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" style="vertical-align:-3px"><circle cx="8" cy="8" r="6.3" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M8 1.7a6.3 6.3 0 0 1 0 12.6z" fill="currentColor"/></svg> System</button><button data-t="light">☀︎ Light</button><button data-t="dark">☾ Dark</button></div>
  <p class="meta">System follows your phone or computer’s light/dark setting. Saved on this device.</p>
  <div class="foot"><button id="themeClose">Done</button></div></div></dialog>
<dialog id="det"><div class="det" id="detBody"></div></dialog>
<dialog id="dlg"><form class="ed" id="form" method="dialog">
  <h2 id="fTitle">Add an item</h2>
  <label>Link<input name="url" type="url" inputmode="url" placeholder="Paste a product link" autocomplete="off"></label>
  <div class="acts" id="fRefreshRow" style="margin:-4px 0 0" hidden><button type="button" id="fRefresh" style="font-size:13px;padding:4px 10px">↻ Refresh details from link</button></div>
  <div class="pv" id="pv" hidden></div>
  <label>Name<input name="title" placeholder="Fills in from the link"></label>
  <p class="meta" id="fHint" hidden></p>
  <div class="kind" id="fKind"><label><input type="radio" name="kind" value="self" checked><span>🔒 I'm buying it<br><small>Only you see it</small></span></label><label><input type="radio" name="kind" value="gift"><span>🎁 Gift idea<br><small>Family can see and claim it</small></span></label></div>
  <div class="row"><label>Price now<input name="listed" inputmode="decimal" placeholder="$"></label><label id="fTarget">Alert me under<input name="target" inputmode="decimal" placeholder="$ (optional)"></label></div>
  <label>Store<input name="store" placeholder="Auto"></label>
  <label>Notes (size, color, model…)<textarea name="notes"></textarea></label>
  <input type="hidden" name="image"><input type="hidden" name="autoTitle">
  <div class="foot"><button type="button" id="fCancel">Cancel</button><button class="pri" id="fSave" value="save">Save</button></div>
</form></dialog>
<script>${''}
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (n) => n == null ? '' : '$' + Number(n).toLocaleString('en-US', { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 });
const ago = (t) => { if (!t) return ''; const d = (Date.now() - new Date(t.replace(' ', 'T') + 'Z')) / 864e5; return d < 1 ? 'today' : d < 2 ? 'yesterday' : Math.round(d) + ' days ago'; };
let ME = null, USERS = [], VIEW = 'mine', EDIT = null, FILTER = 'all';

async function call(path, opts) {
  const r = await fetch(path, { headers: { 'content-type': 'application/json' }, ...opts, body: opts && opts.body ? JSON.stringify(opts.body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || 'Request failed');
  return j;
}
function toast(m) { const t = $('#toast'); t.textContent = m; t.classList.add('on'); clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove('on'), 2200); }

async function boot() {
  const j = await call('/api/me');
  ME = j.me; USERS = j.users;
  $('#who').textContent = ME.name;
  markTheme();
  $('#addBtn').hidden = false;
  const p = new URLSearchParams(location.search);
  const v = location.hash.slice(1);
  if (v) VIEW = v;
  tabs(); await show();
  if (location.pathname === '/add' || p.get('url')) {
    const shared = p.get('url') || (p.get('text') || '').match(/https?:\\/\\/\\S+/)?.[0] || '';
    history.replaceState(null, '', '/');
    openForm(null, { url: shared, kind: p.get('kind') === 'gift' ? 'gift' : 'self' });
  }
}
function tabs() {
  const t = [['mine', 'My list']].concat(USERS.filter((u) => u.email !== ME.email).map((u) => [u.email, u.name])).concat([['claims', 'Gift shopping']]).concat(ME.admin ? [['admin', 'Family']] : []);
  $('#tabs').innerHTML = t.map(([k, n]) => '<button class="tab' + (k === VIEW ? ' on' : '') + '" data-v="' + esc(k) + '">' + esc(n) + '</button>').join('');
}
$('#tabs').onclick = (e) => { const b = e.target.closest('.tab'); if (!b) return; VIEW = b.dataset.v; history.replaceState(null, '', VIEW === 'mine' ? '/' : '#' + VIEW); tabs(); show(); };

async function show() {
  const main = $('#main');
  try {
    $('#addBtn').hidden = VIEW === 'admin';
    main.classList.toggle('narrow', VIEW === 'admin');
    if (VIEW === 'admin') return showAdmin();
    if (VIEW === 'claims') {
      const j = await call('/api/claims');
      main.innerHTML = '<p class="meta" style="margin-top:12px">Gifts you\\'ve claimed for others. They can\\'t see this.</p>' +
        (j.items.length ? groupBy(j.items, 'ownerName').map(([n, items]) => '<h3 class="sec">For ' + esc(n) + '</h3><div class="grid">' + items.map(card).join('') + '</div>').join('')
          : '<p class="empty">Nothing claimed yet. Open someone\\'s list and tap “I\\'ll get this.”</p>');
      return;
    }
    const owner = VIEW === 'mine' ? ME.email : VIEW;
    const j = await call('/api/items?owner=' + encodeURIComponent(owner));
    const name = (USERS.find((u) => u.email === owner) || {}).name || '';
    let items = j.items;
    let head = '';
    if (j.mine) {
      head = '<div class="bar">' + [['all', 'All'], ['self', '🔒 Buying'], ['gift', '🎁 Gift ideas']].map(([k, n]) => '<button class="seg tab' + (FILTER === k ? ' on' : '') + '" data-f="' + k + '">' + n + '</button>').join('') + '</div>';
      if (FILTER !== 'all') items = items.filter((i) => i.kind === FILTER);
      head += '<p class="meta">🔒 Buying items are private to you. 🎁 Gift ideas are shared with the family. Prices are checked about twice a day. <button class="seg" id="checkNow" style="font-size:12px;padding:3px 9px">Check now</button></p>';
    } else {
      head = '<p class="meta" style="margin-top:12px">' + esc(name) + '\\'s gift ideas. Claim one so nobody doubles up. ' + esc(name) + ' won\\'t see who claimed what.</p>';
    }
    const active = items.filter((i) => i.status !== 'bought'), bought = items.filter((i) => i.status === 'bought');
    main.innerHTML = head + (active.length ? '<div class="grid">' + active.map(card).join('') + '</div>' : '<p class="empty">' + (j.mine ? 'Your list is empty. Tap ＋ Add and paste a link.' : 'No gift ideas here yet.') + '</p>') +
      (bought.length ? '<h3 class="sec">Bought</h3><div class="grid">' + bought.map(card).join('') + '</div>' : '');
  } catch (e) { main.innerHTML = '<p class="empty">' + esc(e.message) + '</p>'; }
}
function groupBy(a, k) { const m = new Map(); for (const x of a) { if (!m.has(x[k])) m.set(x[k], []); m.get(x[k]).push(x); } return [...m]; }

function spark(h) {
  const pts = h.filter((x) => x.p > 0); if (pts.length < 2) return '';
  const w = 140, ht = 28, ps = pts.map((x) => x.p), lo = Math.min(...ps), hi = Math.max(...ps), r = hi - lo || 1;
  const d = pts.map((x, i) => (i ? 'L' : 'M') + (i * w / (pts.length - 1)).toFixed(1) + ' ' + (ht - 3 - (x.p - lo) / r * (ht - 6)).toFixed(1)).join(' ');
  return '<svg class="spark" width="' + w + '" height="' + ht + '" viewBox="0 0 ' + w + ' ' + ht + '"><path d="' + d + '" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg>';
}

function card(i) {
  const mine = i.owner === ME.email;
  const now = i.best ?? i.listed;
  let price = '';
  if (now != null) {
    const lowest = i.history.length ? Math.min(...i.history.map((h) => h.p)) : now;
    price = '<div class="price">' + (i.best != null ? 'Best found <b>' + money(i.best) + '</b>' + (i.bestStore ? ' at ' + (i.bestUrl ? '<a href="' + esc(i.bestUrl) + '" target="_blank" rel="noopener">' + esc(i.bestStore) + '</a>' : esc(i.bestStore)) : '') : 'Listed <b>' + money(i.listed) + '</b>');
    if (i.target != null && now <= i.target) price += ' <span class="deal">· under your ' + money(i.target) + ' target!</span>';
    else if (i.target != null) price += ' <span class="meta">· target ' + money(i.target) + '</span>';
    if (i.history.length > 1 && now <= lowest) price += ' <span class="deal">· lowest yet</span>';
    price += '</div>';
    if (i.checked) price += '<div class="meta">Checked ' + ago(i.checked) + (i.note === 'blocked' ? ' · store blocked the last check' : '') + '</div>';
  } else if (i.target != null) price = '<div class="price meta">Target ' + money(i.target) + ' · price not checked yet</div>';
  const nStores = new Set(i.history.map((h) => String(h.s || '').toLowerCase())).size;
  const hist = '<div class="acts slim"><button data-a="detail" data-id="' + i.id + '">Prices' + (i.history.length ? ' &amp; history' : '') + (nStores > 1 ? ' · ' + nStores + ' stores' : '') + '</button>' +
    (i.url && i.status !== 'bought' ? '<button data-a="check" data-id="' + i.id + '">↻ Check price</button>' : '') + '</div>';
  let acts = '';
  if (mine) {
    acts = '<div class="acts"><button data-a="edit" data-id="' + i.id + '">Edit</button>' +
      (i.status === 'bought' ? '<button data-a="unbuy" data-id="' + i.id + '">Move back</button>' : '<button data-a="bought" data-id="' + i.id + '">' + (i.kind === 'gift' ? 'Got it' : 'Bought it') + '</button>') +
      '<button data-a="del" data-id="' + i.id + '">Delete</button></div>';
  } else if (i.kind === 'gift') {
    const c = i.claim;
    if (!c) acts = '<div class="acts"><button class="pri" data-a="claim" data-id="' + i.id + '">I’ll get this</button><button data-a="purchased" data-id="' + i.id + '">I bought this</button></div>';
    else if (c.byMe) acts = '<div class="claimed me">' + (c.status === 'purchased' ? '✓ You bought this' : '✓ You claimed this') + '</div><div class="acts">' +
      (c.status === 'purchased' ? '' : '<button class="ok" data-a="purchased" data-id="' + i.id + '">Mark purchased</button>') + '<button data-a="unclaim" data-id="' + i.id + '">Unclaim</button></div>';
    else acts = '<div class="claimed">' + (c.status === 'purchased' ? 'Already bought by ' : 'Claimed by ') + esc(c.name || 'someone') + '</div>';
    acts += '<div class="acts slim">' + (i.watching ? '<button data-a="unwatch" data-id="' + i.id + '">★ Watching price</button>' : '<button data-a="watch" data-id="' + i.id + '">☆ Watch price</button>') +
      '<button data-a="edit" data-id="' + i.id + '">✎ Fix details</button></div>';
  }
  const img = i.image ? ' style="background-image:url(&quot;' + esc(i.image) + '&quot;)"' : '';
  const title = i.url ? '<a href="' + esc(i.url) + '" target="_blank" rel="noopener">' + esc(i.title) + '</a>' : esc(i.title);
  return '<article class="card' + (i.status === 'bought' ? ' bought' : '') + '"><div class="thumb"' + img + '>' + (i.image ? '' : (i.kind === 'gift' ? '🎁' : '🛒')) + '</div><div class="body">' +
    '<p class="t">' + title + '</p><div class="meta">' + (mine ? '<span class="chip ' + i.kind + '" title="' + (i.kind === 'gift' ? 'Your family can see this' : 'Only you can see this') + '">' + (i.kind === 'gift' ? '🎁 Gift idea · shared' : '🔒 Buying · private') + '</span>' : '') +
    (i.store ? '<span>' + esc(i.store) + '</span>' : '') + (i.ownerName ? '<span>for ' + esc(i.ownerName) + '</span>' : '') +
    (i.editedBy ? '<span>✎ updated by ' + esc(i.editedBy === ME.name ? 'you' : i.editedBy) + '</span>' : '') + '</div>' +
    price + hist + (i.notes ? '<div class="notes">' + esc(i.notes) + '</div>' : '') + acts + '</div></article>';
}

function chart(hist) {
  // Best (lowest) price seen each day, across all stores.
  const days = new Map();
  for (const h of hist) { const d = String(h.t).slice(0, 10); if (!days.has(d) || h.p < days.get(d)) days.set(d, h.p); }
  const pts = [...days].map(([d, p]) => ({ d, p }));
  if (pts.length < 2) return '<p class="meta">The chart fills in as prices are checked (about twice a day).</p>';
  const W = 320, H = 130, L = 40, R = 8, T = 10, B = 22;
  const ps = pts.map((x) => x.p), lo = Math.min(...ps), hi = Math.max(...ps), span = hi - lo || hi * 0.1 || 1;
  const t0 = Date.parse(pts[0].d), t1 = Date.parse(pts[pts.length - 1].d), tspan = t1 - t0 || 1;
  const X = (d) => L + (Date.parse(d) - t0) / tspan * (W - L - R), Y = (p) => T + (1 - (p - lo + span * 0.1) / (span * 1.2)) * (H - T - B);
  // step line: a price holds until it changes
  let dpath = 'M' + X(pts[0].d).toFixed(1) + ' ' + Y(pts[0].p).toFixed(1);
  for (let k = 1; k < pts.length; k++) dpath += ' H' + X(pts[k].d).toFixed(1) + ' V' + Y(pts[k].p).toFixed(1);
  const fmt = (d) => new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  return '<svg class="chart" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="Price history">' +
    '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + Y(hi).toFixed(1) + '" y2="' + Y(hi).toFixed(1) + '" stroke="var(--line)"/>' +
    '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + Y(lo).toFixed(1) + '" y2="' + Y(lo).toFixed(1) + '" stroke="var(--line)"/>' +
    '<text x="' + (L - 4) + '" y="' + (Y(hi) + 3).toFixed(1) + '" text-anchor="end">' + money(hi) + '</text>' +
    '<text x="' + (L - 4) + '" y="' + (Y(lo) + 3).toFixed(1) + '" text-anchor="end">' + money(lo) + '</text>' +
    '<path d="' + dpath + '" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round"/>' +
    pts.map((x) => '<circle cx="' + X(x.d).toFixed(1) + '" cy="' + Y(x.p).toFixed(1) + '" r="2.6" fill="currentColor"/>').join('') +
    '<text x="' + L + '" y="' + (H - 6) + '">' + fmt(pts[0].d) + '</text>' +
    '<text x="' + (W - R) + '" y="' + (H - 6) + '" text-anchor="end">' + fmt(pts[pts.length - 1].d) + '</text></svg>';
}

let DETAIL = null;
async function openDetail(id, data) {
  const det = $('#det'), body = $('#detBody');
  if (!data) { body.innerHTML = '<p class="meta">Loading…</p>'; if (!det.open) det.showModal(); }
  try { data = data || await call('/api/items/' + id); } catch (e) { body.innerHTML = '<p class="meta">' + esc(e.message) + '</p><div class="foot"><button data-x="close">Close</button></div>'; return; }
  DETAIL = data;
  const i = data;
  const img = i.image ? ' style="background-image:url(&quot;' + esc(i.image) + '&quot;)"' : '';
  const best = i.stores.length ? i.stores[0] : null;
  const rows = i.stores.map((s, k) => '<tr class="' + (k === 0 && i.stores.length > 1 ? 'best' : '') + '"><td>' + (s.url ? '<a href="' + esc(s.url) + '" target="_blank" rel="noopener">' + esc(s.store) + '</a>' : esc(s.store)) +
    (s.own ? ' <span class="meta" style="display:inline">· your link</span>' : '') + '</td><td class="r">' + money(s.price) + '</td><td class="r meta" style="display:table-cell">' + ago(s.at) + '</td></tr>').join('');
  body.innerHTML =
    '<div class="dhead"><div class="thumb"' + img + '>' + (i.image ? '' : (i.kind === 'gift' ? '🎁' : '🛒')) + '</div><div style="flex:1;min-width:0">' +
      '<h2>' + (i.url ? '<a href="' + esc(i.url) + '" target="_blank" rel="noopener">' + esc(i.title) + '</a>' : esc(i.title)) + '</h2>' +
      '<div class="price">' + (best ? 'Best now <b>' + money(best.price) + '</b> at ' + esc(best.store) : (i.listed != null ? 'Listed <b>' + money(i.listed) + '</b>' : 'No price yet')) +
      (i.target != null ? ' <span class="' + (best && best.price <= i.target ? 'deal' : 'meta') + '" style="display:inline">· target ' + money(i.target) + '</span>' : '') + '</div>' +
      (i.lowest ? '<div class="meta">Lowest seen ' + money(i.lowest.price) + (i.lowest.store ? ' at ' + esc(i.lowest.store) : '') + ' · ' + ago(i.lowest.checked_at) + '</div>' : '') +
      (i.checked ? '<div class="meta">Last checked ' + ago(i.checked) + (i.note === 'blocked' ? ' · store blocked the check' : '') + '</div>' : '') +
    '</div></div>' +
    (i.url ? '<div class="acts" style="margin:0"><button class="pri" data-x="check">↻ Check price now</button></div>' : '') +
    '<h3 class="dsec">Price history</h3>' + chart(i.history) +
    '<h3 class="dsec">Prices by store</h3>' + (rows ? '<table class="st">' + rows + '</table>' : '<p class="meta">No prices yet.</p>') +
    '<p class="meta">Your link is checked about twice a day. Other stores are searched once a day.</p>' +
    (i.history.length ? '<details><summary class="meta" style="display:list-item;cursor:pointer">All checks (' + i.history.length + ')</summary><div class="hlist">' +
      i.history.slice().reverse().map((h) => '<div>' + money(h.p) + (h.s ? ' · ' + esc(h.s) : '') + ' · ' + ago(h.t) + '</div>').join('') + '</div></details>' : '') +
    '<div class="foot"><button data-x="close">Close</button></div>';
}
$('#detBody').onclick = async (e) => {
  const b = e.target.closest('button[data-x]'); if (!b) return;
  if (b.dataset.x === 'close') { $('#det').close(); return; }
  if (b.dataset.x === 'check' && DETAIL) {
    b.disabled = true; b.textContent = 'Checking…';
    try {
      const r = await call('/api/items/' + DETAIL.id + '/check', { method: 'POST' });
      toast(r.check && r.check.price != null ? 'Checked: ' + money(r.check.price) : 'Couldn’t read a price from the store page');
      openDetail(DETAIL.id, r); show();
    } catch (err) { toast(err.message); b.disabled = false; b.textContent = '↻ Check price now'; }
  }
};
$('#det').addEventListener('click', (e) => { if (e.target.id === 'det') $('#det').close(); });

function currentTheme() { try { return localStorage.getItem('theme') || 'system'; } catch (e) { return 'system'; } }
function applyTheme(t) {
  try { if (t === 'system') localStorage.removeItem('theme'); else localStorage.setItem('theme', t); } catch (e) {}
  const root = document.documentElement;
  if (t === 'light' || t === 'dark') root.setAttribute('data-theme', t); else root.removeAttribute('data-theme');
  const dark = t === 'dark' || (t === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.querySelectorAll('meta[name=theme-color]').forEach((m) => m.setAttribute('content', dark ? '#141414' : '#f6f4f1'));
  markTheme();
}
function markTheme() { const t = currentTheme(); document.querySelectorAll('#themes button').forEach((b) => b.classList.toggle('on', b.dataset.t === t)); }
$('#themeBtn').onclick = () => { markTheme(); $('#themeDlg').showModal(); };
$('#themeClose').onclick = () => $('#themeDlg').close();
$('#themes').onclick = (e) => { const b = e.target.closest('button[data-t]'); if (b) applyTheme(b.dataset.t); };
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { if (currentTheme() === 'system') applyTheme('system'); });

// ---------- Family (admin) ----------
async function showAdmin() {
  const main = $('#main');
  const j = await call('/api/admin/people');
  const badge = (ok, yes, no, wait) => ok === null || ok === undefined ? '' : '<span class="chip ' + (ok === true ? 'self' : ok === 'wait' ? '' : 'gift') + '">' + (ok === true ? yes : ok === 'wait' ? wait : no) + '</span>';
  const setup = j.configured ? '' :
    '<div class="card" style="display:block"><p class="t">Connect Cloudflare (one time)</p><div class="notes">' +
    'Until this is set up, adding someone here creates their list, but you still have to add their email to the Wishlist sign-in policy in Cloudflare yourself.</div>' +
    '<ol class="notes" style="padding-left:20px;margin:8px 0">' +
    '<li>In Cloudflare, open <b>My Profile → API Tokens → Create Token → Custom token</b>.</li>' +
    '<li>Name it “Wishlist admin”. Add two permissions, both under <b>Account</b>: <b>Access: Policies — Edit</b> and <b>Email Routing Addresses — Edit</b>. Limit it to your account.</li>' +
    '<li>Create it and copy the token.</li>' +
    '<li>Open <b>Workers → wishlist → Settings → Variables and Secrets</b>, add a <b>Secret</b> named <b>CF_API_TOKEN</b>, paste the token, and deploy.</li></ol>' +
    '<div class="meta">Then reload this page.</div></div>';
  const rows = j.people.map((p) => {
    const sign = p.canSignIn === null ? null : p.canSignIn;
    const mail = !p.alerts ? null : p.emailStatus === 'verified' ? true : p.emailStatus === 'waiting' ? 'wait' : p.emailStatus === null ? null : false;
    return '<article class="card" style="display:block"><div style="display:flex;gap:8px;align-items:baseline;flex-wrap:wrap">' +
      '<p class="t" style="margin:0">' + esc(p.name) + (p.me ? ' <span class="meta" style="display:inline">(you)</span>' : '') + '</p>' +
      (p.admin ? '<span class="chip">Admin</span>' : '') + '</div>' +
      '<div class="meta">' + esc(p.email) + ' · ' + p.items + ' item' + (p.items === 1 ? '' : 's') + '</div>' +
      '<div class="meta" style="margin-top:6px">' + badge(sign, '✓ Can sign in', '✗ Can’t sign in yet') +
        (p.alerts ? badge(mail, '✓ Email alerts', '✗ Alerts email not added', '… Waiting for them to verify email') : '<span class="chip">Email alerts off</span>') + '</div>' +
      '<div class="acts slim">' +
        '<button data-ad="rename" data-e="' + esc(p.email) + '" data-n="' + esc(p.name) + '">Rename</button>' +
        '<button data-ad="' + (p.alerts ? 'alertsOff' : 'alertsOn') + '" data-e="' + esc(p.email) + '">' + (p.alerts ? 'Turn alerts off' : 'Turn alerts on') + '</button>' +
        (mail === 'wait' || mail === false ? '<button data-ad="resend" data-e="' + esc(p.email) + '">Resend verification</button>' : '') +
        (sign === false && !p.me ? '<button data-ad="allow" data-e="' + esc(p.email) + '">Let them sign in</button>' : '') +
        (!p.me ? '<button data-ad="' + (p.admin ? 'unadmin' : 'admin') + '" data-e="' + esc(p.email) + '">' + (p.admin ? 'Remove admin' : 'Make admin') + '</button>' : '') +
        (!p.me ? '<button data-ad="remove" data-e="' + esc(p.email) + '" data-n="' + esc(p.name) + '">Remove</button>' : '') +
      '</div></article>';
  }).join('');
  main.innerHTML = '<h3 class="sec">Add someone</h3>' +
    '<form class="card" id="addPerson" style="display:grid;gap:8px"><div class="row"><label>Name<input name="name" placeholder="Grandma" autocomplete="off"></label>' +
    '<label>Email<input name="email" type="email" inputmode="email" placeholder="name@example.com" autocomplete="off"></label></div>' +
    '<label style="display:flex;gap:8px;align-items:center;color:var(--fg)"><input type="checkbox" name="alerts" checked style="width:auto"> Send them price alert emails</label>' +
    '<div class="foot"><button class="pri">Add to the family</button></div>' +
    '<div class="meta">They sign in at wishlist.whomemc.com with this email and a one-time code. They’ll get one email from Cloudflare to verify alerts.</div></form>' +
    setup + (j.error ? '<p class="meta" style="color:var(--acc)">' + esc(j.error) + '</p>' : '') +
    '<h3 class="sec">Family</h3>' + rows;
  $('#addPerson').onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target, btn = f.querySelector('button.pri'); btn.disabled = true;
    try {
      const r = await call('/api/admin/people', { method: 'POST', body: { name: f.name.value, email: f.email.value, alerts: f.alerts.checked } });
      toast('Added. Sign-in: ' + (r.steps.signIn || '-') + (r.steps.email ? ' · Email: ' + r.steps.email : ''));
      await refreshUsers(); showAdmin();
    } catch (err) { toast(err.message); btn.disabled = false; }
  };
}
async function refreshUsers() { const j = await call('/api/me'); ME = j.me; USERS = j.users; tabs(); }
async function adminAction(b) {
  const e = b.dataset.e, a = b.dataset.ad, url = '/api/admin/people/' + encodeURIComponent(e);
  if (a === 'rename') { const n = prompt('New name for ' + b.dataset.n, b.dataset.n); if (!n) return; await call(url, { method: 'PATCH', body: { name: n } }); toast('Renamed'); await refreshUsers(); }
  if (a === 'alertsOn' || a === 'alertsOff') { const r = await call(url, { method: 'PATCH', body: { alerts: a === 'alertsOn' } }); toast(a === 'alertsOn' ? 'Alerts on' + (r.steps.email ? ' · ' + r.steps.email : '') : 'Alerts off'); }
  if (a === 'resend') { const r = await call(url + '/resend', { method: 'POST' }); toast(r.status); }
  if (a === 'allow') { const r = await call(url, { method: 'PATCH', body: { signIn: true } }); toast('Sign-in: ' + r.steps.signIn); }
  if (a === 'admin' || a === 'unadmin') { await call(url, { method: 'PATCH', body: { admin: a === 'admin' } }); toast(a === 'admin' ? 'Now an admin' : 'Admin removed'); }
  if (a === 'remove') {
    if (!confirm('Remove ' + b.dataset.n + '? They won’t be able to sign in and their tab disappears. Their items are kept, so adding the same email later brings their list back.')) return;
    const r = await call(url, { method: 'DELETE' }); toast('Removed' + (r.steps.signIn ? ' · sign-in ' + r.steps.signIn : '')); await refreshUsers();
  }
}

let CACHE = {};
$('#main').onclick = async (e) => {
  const f = e.target.closest('[data-f]'); if (f) { FILTER = f.dataset.f; return show(); }
  const ad = e.target.closest('button[data-ad]');
  if (ad) { ad.disabled = true; try { await adminAction(ad); } catch (err) { toast(err.message); } return show(); }
  if (e.target.id === 'checkNow') {
    e.target.disabled = true; e.target.textContent = 'Checking…';
    try { const r = await call('/api/check', { method: 'POST' }); toast('Checked ' + r.checked + ' item' + (r.checked === 1 ? '' : 's') + (r.alerts ? ' · ' + r.alerts + ' alert email sent' : '')); }
    catch (err) { toast(err.message); }
    return show();
  }
  const b = e.target.closest('button[data-a]'); if (!b) return;
  const id = b.dataset.id, a = b.dataset.a;
  b.disabled = true;
  try {
    if (a === 'detail') { b.disabled = false; return openDetail(id); }
    if (a === 'check') {
      b.textContent = 'Checking…';
      const r = await call('/api/items/' + id + '/check', { method: 'POST' });
      toast(r.check && r.check.price != null ? 'Now ' + money(r.check.price) + ' at ' + (r.store || 'the store') : 'Couldn’t read a price from the store page');
    }
    if (a === 'edit') { openForm(await call('/api/items/' + id)); b.disabled = false; return; }
    if (a === 'watch' || a === 'unwatch') { await call('/api/items/' + id + '/watch', { method: 'POST', body: { on: a === 'watch' } }); toast(a === 'watch' ? 'Watching. You’ll get an email if the price drops.' : 'Stopped watching'); }
    if (a === 'del') { if (!confirm('Delete this item?')) { b.disabled = false; return; } await call('/api/items/' + id, { method: 'DELETE' }); toast('Deleted'); }
    if (a === 'bought') { await call('/api/items/' + id, { method: 'PATCH', body: { status: 'bought' } }); toast('Marked bought'); }
    if (a === 'unbuy') await call('/api/items/' + id, { method: 'PATCH', body: { status: 'active' } });
    if (a === 'claim') { await call('/api/items/' + id + '/claim', { method: 'POST', body: { status: 'claimed' } }); toast('Claimed. It\\'s on your gift shopping list.'); }
    if (a === 'purchased') { await call('/api/items/' + id + '/claim', { method: 'POST', body: { status: 'purchased' } }); toast('Marked purchased'); }
    if (a === 'unclaim') await call('/api/items/' + id + '/claim', { method: 'POST', body: { status: 'none' } });
  } catch (err) { toast(err.message); }
  show();
};

const form = $('#form'), dlg = $('#dlg');
function openForm(item, preset) {
  EDIT = item || null;
  form.reset(); form.image.value = ''; pvFor = ''; $('#pv').hidden = true;
  const other = !!(item && item.mine === false);
  $('#fTitle').textContent = other ? 'Fix details' : (item ? 'Edit item' : 'Add an item');
  $('#fKind').hidden = other; $('#fTarget').hidden = other;
  $('#fHint').hidden = !other;
  if (other) $('#fHint').textContent = 'Fix the name, model, link or notes on ' + (item.ownerName || 'their') + '’s gift idea. It will show “updated by ' + ME.name + '.” Claims stay hidden from them.';
  const v = item ? { url: item.url, title: item.title, kind: item.kind, listed: item.listed, target: item.target, store: item.store, notes: item.notes, image: item.image } : (preset || {});
  for (const [k, val] of Object.entries(v)) { if (k === 'kind') form.kind.value = val || 'self'; else if (form[k] && val != null) form[k].value = val; }
  form.autoTitle.value = item && item.titleAuto ? item.title : '';
  if (item) pvFor = item.url || ''; // don't re-read the link just for opening the form
  $('#fRefreshRow').hidden = !item;
  if (!item && VIEW === 'mine' && FILTER === 'gift' && !(preset && preset.kind)) form.kind.value = 'gift';
  dlg.showModal();
  if (!item && v.url) preview(); else if (!item) setTimeout(() => form.url.focus(), 50);
}
$('#addBtn').onclick = () => openForm(null);
$('#fCancel').onclick = () => dlg.close();
let pvTimer, pvFor = '';
form.url.addEventListener('input', () => { clearTimeout(pvTimer); pvTimer = setTimeout(preview, 500); });
$('#fRefresh').onclick = () => { pvFor = ''; preview(true); };
async function preview(force) {
  const u = form.url.value.trim();
  if (!/^https?:\\/\\//.test(u) || u === pvFor) return;
  pvFor = u;
  // Editing and the link changed (or Refresh was tapped): replace name, price, store and picture with the new product's.
  const overwrite = !!EDIT && (force === true || u !== (EDIT.url || ''));
  if (!EDIT || overwrite) form.image.value = '';
  const pv = $('#pv'); pv.hidden = false; pv.textContent = 'Looking up the link…';
  try {
    const p = await call('/api/preview', { method: 'POST', body: { url: u } });
    if (u !== form.url.value.trim()) return;
    if (p.title && (overwrite || !form.title.value)) form.title.value = p.title;
    if (p.price != null && (overwrite || !form.listed.value)) form.listed.value = p.price;
    if (p.store && (overwrite || !form.store.value)) form.store.value = p.store;
    form.image.value = p.image || (overwrite ? '' : form.image.value);
    form.autoTitle.value = p.title || '';
    pv.innerHTML = (p.image ? '<img src="' + esc(p.image) + '" alt="">' : '') + '<span>' + (p.title ? 'Found it' + (p.price != null ? ' · ' + money(p.price) : '') + '. Check the name and price.' : 'Couldn\\'t read that page. Type a name and price and the price check will fill in the rest.') + '</span>';
  } catch (e) { pv.textContent = 'Couldn\\'t look that up. Fill in the name yourself.'; }
}
form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = Object.fromEntries(new FormData(form));
  const btn = $('#fSave'); btn.disabled = true;
  try {
    let r = null;
    if (EDIT) r = await call('/api/items/' + EDIT.id, { method: 'PATCH', body: fd });
    else await call('/api/items', { method: 'POST', body: fd });
    dlg.close(); toast(!EDIT ? 'Added' : r && r.newLink ? (r.checked && r.checked.price != null ? 'Saved · new link checked: ' + money(r.checked.price) : 'Saved · new link') : 'Saved');
    if (!EDIT && VIEW !== 'mine') { VIEW = 'mine'; history.replaceState(null, '', '/'); tabs(); }
    show();
  } catch (err) { toast(err.message); }
  btn.disabled = false;
});
boot().catch((e) => { $('#main').innerHTML = '<p class="empty">' + esc(e.message) + '</p>'; });
</script>`;
