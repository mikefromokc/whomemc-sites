// euchre.whomemc.com — the game itself is static files in ./public (served by Workers assets).
// This Worker only handles:
//   POST /api/sync   a browser sends its finished games (backup + so Michael can see them)
//   GET  /scores     password-protected page listing every player's games
// The /scores password is the SCORES_PASSWORD secret (set in the Cloudflare dashboard).

const DEVICE = /^[A-Za-z0-9-]{8,64}$/;
const MAX_GAMES = 3000;
const TZ = 'America/Chicago';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/sync') return sync(request, env);
    if (url.pathname === '/scores' || url.pathname === '/scores/') return scores(request, env, url);
    if (url.pathname.startsWith('/api/')) return new Response('Not found', { status: 404 });
    return env.ASSETS.fetch(request);
  },
};

// ---------- sync ----------
function cleanGame(g) {
  if (!g || typeof g.date !== 'string' || isNaN(Date.parse(g.date))) return null;
  const n = (v) => (Number.isFinite(v) ? Math.max(0, Math.min(99, Math.round(v))) : 0);
  return {
    date: new Date(g.date).toISOString(), us: n(g.us), them: n(g.them), won: !!g.won, hands: n(g.hands),
    euchresFor: n(g.euchresFor), euchredUs: n(g.euchredUs), loners: n(g.loners), marches: n(g.marches),
  };
}

async function sync(request, env) {
  if (request.method !== 'POST') return json({ error: 'POST only' }, 405);
  const text = await request.text();
  if (text.length > 400000) return json({ error: 'too large' }, 413);
  let body;
  try { body = JSON.parse(text); } catch { return json({ error: 'bad json' }, 400); }
  if (!DEVICE.test(body.device || '')) return json({ error: 'bad device' }, 400);
  const name = String(body.name || '').trim().slice(0, 40) || 'Player';
  const incoming = (Array.isArray(body.history) ? body.history : []).map(cleanGame).filter(Boolean);

  const key = 'p:' + body.device;
  const prev = (await env.SCORES.get(key, 'json')) || { device: body.device, first: new Date().toISOString(), history: [] };
  const byDate = new Map(prev.history.map((g) => [g.date, g]));
  for (const g of incoming) byDate.set(g.date, g);
  const history = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date)).slice(-MAX_GAMES);
  const rec = { ...prev, name, history, lastSeen: new Date().toISOString(),
    ua: (request.headers.get('user-agent') || '').slice(0, 200) };
  await env.SCORES.put(key, JSON.stringify(rec));
  return json({ ok: true, games: history.length });
}

// ---------- scores page ----------
async function hash(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('euchre-scores:' + s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function cookie(request, name) {
  const m = (request.headers.get('cookie') || '').match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'));
  return m ? m[1] : '';
}

async function scores(request, env, url) {
  const pw = env.SCORES_PASSWORD;
  if (!pw) return page('Scores', '<h1>Almost ready</h1><p>Add a secret named <b>SCORES_PASSWORD</b> to the euchre Worker in Cloudflare (Settings → Variables and Secrets), then reload this page.</p>');
  const good = await hash(pw);

  if (request.method === 'POST') {
    const form = await request.formData();
    if (String(form.get('password') || '') === pw) {
      return new Response(null, { status: 303, headers: {
        location: '/scores',
        'set-cookie': `sk=${good}; Path=/scores; Max-Age=31536000; HttpOnly; Secure; SameSite=Lax`,
      } });
    }
    return loginPage('That password isn’t right.');
  }
  if (cookie(request, 'sk') !== good) return loginPage('');

  const list = await env.SCORES.list({ prefix: 'p:' });
  const players = (await Promise.all(list.keys.map((k) => env.SCORES.get(k.name, 'json')))).filter(Boolean)
    .sort((a, b) => (b.lastSeen || '').localeCompare(a.lastSeen || ''));

  const fmt = (iso, opts) => new Date(iso).toLocaleString('en-US', { timeZone: TZ, ...opts });
  const when = (iso) => fmt(iso, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const device = (ua) => /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' :
    /Macintosh/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows PC' : 'Browser';

  let body = '<h1>♠ Euchre scores</h1>';
  if (!players.length) body += '<p>No games synced yet. Games show up here after someone finishes a game (first to 10).</p>';
  for (const p of players) {
    const h = p.history || [];
    const wins = h.filter((g) => g.won).length;
    const today = fmt(new Date().toISOString(), { year: 'numeric', month: '2-digit', day: '2-digit' });
    const todays = h.filter((g) => fmt(g.date, { year: 'numeric', month: '2-digit', day: '2-digit' }) === today).length;
    const rows = h.slice().reverse().slice(0, 200).map((g) => `<tr><td>${when(g.date)}</td>
      <td class="${g.won ? 'w' : 'l'}">${g.won ? 'Won' : 'Lost'}</td><td>${g.us}–${g.them}</td><td>${g.hands || ''}</td></tr>`).join('');
    body += `<section><h2>${esc(p.name)} <small>${device(p.ua || '')}</small></h2>
      <div class="stats"><div><b>${h.length}</b>games</div><div><b>${wins}–${h.length - wins}</b>won–lost</div>
      <div><b>${h.length ? Math.round((100 * wins) / h.length) : 0}%</b>win rate</div><div><b>${todays}</b>today</div></div>
      <p class="muted">Last game synced: ${h.length ? when(h[h.length - 1].date) : '—'} · Last opened the game: ${p.lastSeen ? when(p.lastSeen) : '—'}</p>
      ${rows ? `<table><thead><tr><th>Finished</th><th>Result</th><th>Score</th><th>Hands</th></tr></thead><tbody>${rows}</tbody></table>` : ''}
    </section>`;
  }
  body += `<p class="muted">Times are Central. Only finished games are synced.</p>`;
  return page('Euchre scores', body);
}

function loginPage(err) {
  return page('Euchre scores', `<h1>♠ Euchre scores</h1><form method="post">
    <input type="password" name="password" placeholder="Password" autofocus autocomplete="current-password">
    <button>Show scores</button></form>${err ? `<p class="l">${err}</p>` : ''}`, 401);
}

function page(title, inner, status = 200) {
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>${title}</title><link rel="icon" href="/icon.svg"><link rel="apple-touch-icon" href="/apple-touch-icon.png">
<style>body{font:17px/1.45 system-ui,-apple-system,sans-serif;max-width:46rem;margin:0 auto;padding:1rem;color:#1b1b1b;background:#f6f7f6}
h1{margin:.3rem 0 1rem}h2{margin:0 0 .5rem}h2 small{font-size:.8rem;color:#666;font-weight:500}
section{background:#fff;border-radius:14px;padding:1rem;margin:0 0 1rem;box-shadow:0 1px 4px rgba(0,0,0,.08)}
.stats{display:grid;grid-template-columns:repeat(4,1fr);gap:.5rem;margin:.4rem 0}.stats div{background:#f1f4f2;border-radius:10px;padding:.4rem;text-align:center;font-size:.85rem}
.stats b{display:block;font-size:1.3rem}table{width:100%;border-collapse:collapse;font-size:.92rem}th,td{text-align:left;padding:.35rem .25rem;border-bottom:1px solid #eee}
.w{color:#1b7a3d;font-weight:700}.l{color:#c62828;font-weight:700}.muted{color:#666;font-size:.88rem}
input,button{font:inherit;padding:.6rem .8rem;border-radius:10px;border:1px solid #bbb}button{background:#1f6b45;color:#fff;border:0;margin-left:.4rem}</style>
</head><body>${inner}</body></html>`, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' } });
}

function json(o, status = 200) {
  return new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
}
function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
