// Euchre page: table, your turns, computer turns, score history (kept in this browser).
(() => {
  const E = window.Euchre;
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch { return false; } },
    del(k) { try { localStorage.removeItem(k); } catch {} },
  };
  const K = { hist: 'euchre.history.v1', set: 'euchre.settings.v1', cur: 'euchre.current.v1', dev: 'euchre.device.v1' };
  // Online backup of finished games (also lets Michael see how games are going).
  function deviceId() {
    let id = store.get(K.dev, '');
    if (!id) {
      id = (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + '-' + Math.random().toString(36).slice(2));
      store.set(K.dev, id);
    }
    return id;
  }
  function syncScores() {
    try {
      fetch('/api/sync', {
        method: 'POST', headers: { 'content-type': 'application/json' }, keepalive: true,
        body: JSON.stringify({ device: deviceId(), name: settings.name || '', history: store.get(K.hist, []) }),
      }).catch(() => {});
    } catch {}
  }
  const DEFAULTS = { name: '', stick: true, loners: true, speed: 'normal' };
  let settings = { ...DEFAULTS, ...store.get(K.set, {}) };
  const SPEED = { slow: 1.7, normal: 1, fast: 0.5 };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms * (SPEED[settings.speed] || 1)));
  const names = () => [settings.name.trim() || 'You', 'Left', 'Partner', 'Right'];
  const sym = (s) => E.SYM[s] + '︎';
  const suitHTML = (s) => `<span style="color:${E.isRed(s) ? 'var(--red)' : 'var(--ink)'}">${sym(s)}</span> ${E.SUIT_NAME[s]}`;
  const isYou = (p) => p === 0;
  const verb = (p, you, them) => (isYou(p) ? you : them);

  let game = null;   // { score:[us,them], dealer, stats, started }
  let H = null;      // current hand
  let center = 'empty';

  // ---------- drawing ----------
  function cardEl(c) {
    const d = document.createElement('div');
    d.className = 'card' + (E.isRed(c.s) ? ' red' : '');
    const rk = E.RANK_NAME[c.r], sy = sym(c.s);
    const mid = c.r >= 11 && c.r <= 13 ? `<div class="face">${rk}<i>${sy}</i></div>` : `<div class="pip">${sy}</div>`;
    d.innerHTML = `<div class="corner">${rk}<i>${sy}</i></div>${mid}`;
    d.setAttribute('aria-label', E.cardName(c));
    return d;
  }
  function chips(p) {
    let s = '';
    if (H && H.dealer === p) s += '<span class="chip">Dealer</span>';
    if (H && H.trump && H.maker === p) s += `<span class="chip maker">${H.alone ? 'Going alone' : 'Called trump'}</span>`;
    if (H && H.sittingOut === p) s += '<span class="chip">Sitting out</span>';
    return s;
  }
  function renderSeats() {
    const N = names();
    for (const p of [1, 2, 3]) {
      const el = $('seat' + p);
      el.querySelector('.name').innerHTML = esc(N[p]) + (p === 2 ? '' : ' <span class="muted" style="color:#cfe">(opponent)</span>') + chips(p);
      el.classList.toggle('out', !!H && H.sittingOut === p);
      const backs = el.querySelector('.backs');
      backs.innerHTML = '';
      const n = H ? H.hands[p].length : 0;
      for (let i = 0; i < n; i++) { const b = document.createElement('div'); b.className = 'back'; backs.appendChild(b); }
    }
    $('myname').innerHTML = esc(N[0]) + chips(0);
  }
  function bubble(p, text) {
    const el = p === 0 ? $('mybubble') : $('seat' + p).querySelector('.bubble');
    el.innerHTML = text ? `<span>${text}</span>` : '';
  }
  function clearBubbles() { for (const p of [0, 1, 2, 3]) bubble(p, ''); }

  function renderInfo() {
    const N = names();
    if (!H) { $('info').innerHTML = ''; $('tricks').innerHTML = ''; return; }
    if (H.trump) {
      const left = { s: E.sameColor(H.trump), r: 11 };
      $('info').innerHTML = `Trump: <span class="trump">${suitHTML(H.trump)}</span> &nbsp;called by ${esc(N[H.maker])}${H.alone ? ' (alone)' : ''}
        <div class="muted" style="color:#d7eadf">The J${sym(left.s)} counts as a ${E.SUIT_NAME[H.trump].slice(0, -1).toLowerCase()} this hand</div>`;
      $('tricks').innerHTML = `Tricks this hand: <b>Us ${H.tricks[0]}</b> &nbsp;·&nbsp; <b>Them ${H.tricks[1]}</b>`;
    } else {
      $('info').innerHTML = H.round === 1 ? 'Choosing trump…' : 'Choosing trump (round two)…';
      $('tricks').innerHTML = '';
    }
  }
  function renderCenter(winner) {
    const t = $('trick');
    t.innerHTML = '';
    if (!H) return;
    if (center === 'up' || center === 'down') {
      const mid = document.createElement('div');
      mid.className = 'mid';
      const c = cardEl(H.up);
      if (center === 'down') c.style.opacity = '.35';
      mid.appendChild(c);
      const cap = document.createElement('div');
      cap.style.marginTop = '.4rem';
      cap.textContent = center === 'up' ? 'Turned up' : 'Turned down';
      mid.appendChild(cap);
      t.appendChild(mid);
      return;
    }
    if (center === 'trick') {
      for (const x of H.trick) {
        const s = document.createElement('div');
        s.className = 'slot s' + x.p + (winner === x.p ? ' win' : '');
        s.appendChild(cardEl(x.c));
        t.appendChild(s);
      }
    }
  }
  function sortHand(hand) {
    const t = H && H.trump;
    let order = ['S', 'H', 'C', 'D'];
    if (t) { const i = order.indexOf(t); order = order.slice(i).concat(order.slice(0, i)); }
    const v = (c) => (t ? E.power(c, t, E.effSuit(c, t)) : c.r);
    return hand.slice().sort((a, b) => {
      const d = order.indexOf(E.effSuit(a, t)) - order.indexOf(E.effSuit(b, t));
      return d || v(b) - v(a);
    });
  }
  function renderHand(legal, onPick) {
    const h = $('hand');
    h.innerHTML = '';
    h.classList.toggle('picking', !!legal);
    h.style.paddingBottom = H && H.trump ? '1.5em' : '0';
    if (!H) return;
    for (const c of sortHand(H.hands[0])) {
      const el = cardEl(c);
      if (H.trump && E.isTrump(c, H.trump)) el.classList.add('trumpcard');
      if (H.sittingOut === 0) el.style.opacity = '.45';
      if (legal && legal.includes(c)) {
        el.classList.add('legal');
        el.tabIndex = 0;
        el.setAttribute('role', 'button');
        el.onclick = () => onPick(c);
        el.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onPick(c); } };
      }
      h.appendChild(el);
    }
  }
  function renderScore() {
    $('scoreUs').textContent = game ? game.score[0] : 0;
    $('scoreThem').textContent = game ? game.score[1] : 0;
  }
  function renderAll(winner) { renderSeats(); renderInfo(); renderCenter(winner); renderHand(); renderScore(); }

  // ---------- prompts ----------
  function say(html) { $('msg').innerHTML = html; $('actions').innerHTML = ''; }
  function ask(html, buttons, opts = {}) {
    return new Promise((res) => {
      $('msg').innerHTML = html;
      const a = $('actions');
      a.innerHTML = '';
      let cb = null;
      if (opts.alone) {
        const l = document.createElement('label');
        l.innerHTML = '<input type="checkbox"> Go alone';
        cb = l.querySelector('input');
        a.appendChild(l);
      }
      for (const b of buttons) {
        const el = document.createElement('button');
        el.innerHTML = b.label;
        if (b.primary) el.className = 'primary';
        el.onclick = () => { a.innerHTML = ''; res(opts.alone ? { value: b.value, alone: !!(cb && cb.checked) } : b.value); };
        a.appendChild(el);
      }
    });
  }
  function pick(legal) {
    return new Promise((res) => renderHand(legal, (c) => { renderHand(); res(c); }));
  }

  // ---------- your turns ----------
  const human = {
    async order(p, H) {
      const N = names(), u = H.up, suit = E.SUIT_NAME[u.s];
      const msg = H.dealer === 0
        ? `Your turn. Pick up the <b>${E.cardName(u)}</b> and make ${suit} trump?`
        : `Your turn. Order up the <b>${E.cardName(u)}</b>? ${esc(N[H.dealer])} picks it up and ${suit} become trump.`;
      const r = await ask(msg, [
        { label: H.dealer === 0 ? 'Pick it up' : 'Order it up', value: true, primary: true },
        { label: 'Pass', value: false },
      ], { alone: settings.loners });
      return { order: r.value, alone: r.value && r.alone };
    },
    async call(p, H, must) {
      const suits = E.SUITS.filter((s) => s !== H.up.s);
      const buttons = suits.map((s) => ({ label: suitHTML(s), value: s }));
      if (!must) buttons.push({ label: 'Pass', value: null });
      const msg = must
        ? `Everyone passed to you, and the dealer has to choose (stick the dealer). <b>Name trump.</b>`
        : `Your turn. Name a trump suit, or pass. (${E.SUIT_NAME[H.up.s]} was turned down.)`;
      const r = await ask(msg, buttons, { alone: settings.loners });
      return { suit: r.value, alone: !!r.value && r.alone };
    },
    async discard(p, H) {
      say(`You picked up the <b>${E.cardName(H.up)}</b>. Click a card to discard.`);
      return pick(H.hands[0]);
    },
    async play(p, H) {
      const led = H.trick.length ? E.effSuit(H.trick[0].c, H.trump) : null;
      const legal = E.legalCards(H.hands[0], led, H.trump);
      let msg = led ? 'Your turn. Click a card to play.' : 'Your lead. Click any card to play.';
      if (led && legal.length < H.hands[0].length) msg = `Your turn. You must follow suit: play a ${led === H.trump ? 'trump' : E.SUIT_NAME[led].slice(0, -1).toLowerCase()}.`;
      say(msg);
      return pick(legal);
    },
  };

  // ---------- computer turns + screen events ----------
  const io = {
    get stick() { return settings.stick; },
    async order(p, H) {
      if (isYou(p)) return human.order(p, H);
      await sleep(650);
      const d = E.AI.order(p, H);
      return { order: d.order, alone: settings.loners && d.alone };
    },
    async call(p, H, must) {
      if (isYou(p)) return human.call(p, H, must);
      await sleep(650);
      const d = E.AI.call(p, H, must);
      return { suit: d.suit, alone: settings.loners && d.alone };
    },
    async discard(p, H) {
      if (isYou(p)) return human.discard(p, H);
      await sleep(500);
      return E.AI.discard(p, H);
    },
    async play(p, H) {
      if (isYou(p)) return human.play(p, H);
      say(`${esc(names()[p])} is playing…`);
      await sleep(750);
      return E.AI.play(p, H);
    },
    async event(type, d) {
      const N = names();
      H = d.H;
      switch (type) {
        case 'deal':
          clearBubbles(); center = 'up'; renderAll();
          say(`${esc(N[H.dealer])} ${verb(H.dealer, 'deal', 'deals')}. The <b>${E.cardName(H.up)}</b> is turned up.`);
          await sleep(900);
          break;
        case 'bid': {
          let text;
          if (d.round === 1) text = d.order ? (d.p === H.dealer ? 'I’ll pick it up' : 'Order it up') + (d.alone ? ' — alone!' : '') : 'Pass';
          else text = d.suit ? `${sym(d.suit)} ${E.SUIT_NAME[d.suit]}` + (d.alone ? ' — alone!' : '') : 'Pass';
          bubble(d.p, text);
          renderSeats();
          if (!isYou(d.p)) await sleep(800);
          break;
        }
        case 'pickup':
          center = 'empty'; renderAll();
          if (!isYou(H.dealer)) { say(`${esc(N[H.dealer])} picks up the <b>${E.cardName(H.up)}</b>.`); await sleep(900); }
          break;
        case 'noPickup':
          center = 'empty'; renderAll();
          say(`${esc(N[H.maker])} ${verb(H.maker, 'are', 'is')} going alone, so ${esc(N[H.dealer])} ${verb(H.dealer, 'sit', 'sits')} out and the card stays in the kitty.`);
          await sleep(1500);
          break;
        case 'discarded':
          renderAll();
          break;
        case 'turnDown':
          center = 'down'; clearBubbles(); renderAll();
          say(`Everyone passed. The ${E.cardName(H.up)} is turned down. Round two: anyone can name a different suit.`);
          await sleep(1300);
          break;
        case 'allPass':
          say('Everyone passed again. Shuffling and dealing a new hand…');
          await sleep(1600);
          break;
        case 'trumpSet':
          clearBubbles(); center = 'trick'; renderAll();
          say(`${esc(N[H.maker])} called <b>${suitHTML(H.trump)}</b>${H.alone ? ` and ${verb(H.maker, 'are', 'is')} going alone` : ''}.`);
          await sleep(1300);
          break;
        case 'play':
          renderSeats(); renderCenter(); renderHand();
          break;
        case 'trick':
          renderCenter(d.w); renderInfo();
          say(`${esc(N[d.w])} ${verb(d.w, 'take', 'takes')} the trick.`);
          await sleep(1600);
          H.trick = []; renderCenter();
          break;
      }
    },
  };

  // ---------- the game ----------
  function newGame() {
    return { score: [0, 0], dealer: Math.floor(Math.random() * 4), started: new Date().toISOString(),
      stats: { hands: 0, euchresFor: 0, euchredUs: 0, loners: 0, marches: 0 } };
  }
  function handSummary(r) {
    const N = names(), H = r.H, mt = E.team(H.maker), n = H.tricks[mt];
    const caller = esc(N[H.maker]);
    const pts = (x) => `${x} point${x === 1 ? '' : 's'}`;
    if (mt === 0) {
      if (r.euchre) return `Euchred! ${caller} called it but your team took only ${n} trick${n === 1 ? '' : 's'}. They get ${pts(2)}.`;
      if (r.march) return `All 5 tricks${H.alone ? ' alone' : ''}! Your team gets ${pts(r.pts)}.`;
      return `${caller} called it and your team took ${n} tricks. Your team gets ${pts(1)}.`;
    }
    if (r.euchre) return `You euchred them! They took only ${n} trick${n === 1 ? '' : 's'}. Your team gets ${pts(2)}.`;
    if (r.march) return `They took all 5 tricks${H.alone ? ' alone' : ''}. They get ${pts(r.pts)}.`;
    return `They made it with ${n} tricks. They get ${pts(1)}.`;
  }

  async function runGame() {
    renderScore();
    while (game.score[0] < 10 && game.score[1] < 10) {
      store.set(K.cur, game);
      const r = await E.playHand(game.dealer, io);
      if (!r.redeal) {
        game.score[r.team] += r.pts;
        const s = game.stats, mt = E.team(r.H.maker);
        s.hands++;
        if (r.euchre && r.team === 0) s.euchresFor++;
        if (r.euchre && r.team === 1) s.euchredUs++;
        if (mt === 0 && r.H.alone && !r.euchre) s.loners++;
        if (mt === 0 && r.march) s.marches++;
        renderScore();
        const over = game.score[0] >= 10 || game.score[1] >= 10;
        game.dealer = (game.dealer + 1) % 4;
        store.set(K.cur, game);
        await ask(handSummary(r), [{ label: over ? 'See the final score' : 'Deal the next hand', value: 1, primary: true }]);
      } else {
        game.dealer = (game.dealer + 1) % 4;
      }
    }
    finishGame();
  }

  function finishGame() {
    const won = game.score[0] >= 10;
    const rec = { date: new Date().toISOString(), us: game.score[0], them: game.score[1], won, ...game.stats };
    const hist = store.get(K.hist, []);
    hist.push(rec);
    const saved = store.set(K.hist, hist);
    store.del(K.cur);
    syncScores();
    const st = summarize(hist);
    say(won ? 'You won!' : 'They won this one.');
    modal(`<h2>${won ? '🎉 You won!' : 'They won this time'}</h2>
      <p style="font-size:1.3rem">Final score: <b>Us ${rec.us}</b> to <b>Them ${rec.them}</b></p>
      <p>Your record: <b>${st.wins} win${st.wins === 1 ? '' : 's'}</b>, <b>${st.losses} loss${st.losses === 1 ? '' : 'es'}</b>${st.streak ? ` · ${st.streak}` : ''}</p>
      ${saved ? '' : '<p class="lost">This browser would not save the score.</p>'}`,
      [{ label: 'Score history', value: 'hist' }, { label: 'Play again', value: 'again', primary: true }])
      .then((v) => { if (v === 'hist') showHistory(true); else startNew(); });
  }

  function startNew() {
    game = newGame();
    H = null;
    renderAll();
    runGame().catch(fail);
  }
  function fail(e) {
    console.error(e);
    say('Something went wrong. <button onclick="location.reload()">Reload</button>');
  }

  // ---------- history ----------
  function summarize(hist) {
    const wins = hist.filter((g) => g.won).length, losses = hist.length - wins;
    let cur = 0, best = 0, run = 0;
    for (const g of hist) { run = g.won ? run + 1 : 0; best = Math.max(best, run); }
    const last = hist[hist.length - 1];
    if (last) { const w = last.won; for (let i = hist.length - 1; i >= 0 && hist[i].won === w; i--) cur++; }
    const streak = last ? `${cur} ${last.won ? 'win' : 'loss'}${cur === 1 ? '' : last.won ? 's' : 'es'} in a row` : '';
    const sum = (k) => hist.reduce((a, g) => a + (g[k] || 0), 0);
    return { wins, losses, games: hist.length, pct: hist.length ? Math.round((100 * wins) / hist.length) : 0, best, streak,
      euchresFor: sum('euchresFor'), euchredUs: sum('euchredUs'), loners: sum('loners') };
  }
  function fmtDate(iso) {
    const d = new Date(iso);
    return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }) + ', ' +
      d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  }
  function showHistory(thenNew) {
    const hist = store.get(K.hist, []);
    const s = summarize(hist);
    const rows = hist.slice().reverse().map((g) => `<tr><td>${fmtDate(g.date)}</td>
      <td class="${g.won ? 'won' : 'lost'}">${g.won ? 'Won' : 'Lost'}</td><td>${g.us}–${g.them}</td><td>${g.hands || ''}</td></tr>`).join('');
    const html = `<h2>Score history</h2>
      <div class="stats">
        <div><b>${s.games}</b>Games</div><div><b>${s.wins}</b>Wins</div><div><b>${s.losses}</b>Losses</div>
        <div><b>${s.pct}%</b>Win rate</div><div><b>${s.best}</b>Best streak</div>
        <div><b>${s.euchresFor}</b>Times you euchred them</div><div><b>${s.euchredUs}</b>Times euchred</div><div><b>${s.loners}</b>Loners made</div>
      </div>
      ${s.streak ? `<p>Right now: <b>${s.streak}</b></p>` : ''}
      ${hist.length ? `<div class="histwrap"><table class="hist"><thead><tr><th>Date</th><th>Result</th><th>Score</th><th>Hands</th></tr></thead><tbody>${rows}</tbody></table></div>`
        : '<p>No finished games yet. Games show up here when one team reaches 10 points.</p>'}
      <p class="muted">Scores are saved in this web browser and backed up online.</p>`;
    modal(html, [
      { label: 'Save a backup', value: 'backup' },
      { label: 'Restore a backup', value: 'restore' },
      ...(hist.length ? [{ label: 'Clear history', value: 'clear' }] : []),
      { label: thenNew ? 'Play again' : 'Close', value: 'close', primary: true },
    ]).then(async (v) => {
      if (v === 'backup') { downloadBackup(); showHistory(thenNew); }
      else if (v === 'restore') { await restoreBackup(); showHistory(thenNew); }
      else if (v === 'clear') {
        const ok = await modal('<h2>Clear all score history?</h2><p>This erases every saved game on this computer. It can’t be undone unless you saved a backup.</p>',
          [{ label: 'Keep my history', value: false, primary: true }, { label: 'Erase it', value: true }]);
        if (ok) store.set(K.hist, []);
        showHistory(thenNew);
      } else if (thenNew) startNew();
    });
  }
  function downloadBackup() {
    const data = JSON.stringify({ app: 'euchre', version: 1, saved: new Date().toISOString(), history: store.get(K.hist, []) }, null, 1);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([data], { type: 'application/json' }));
    a.download = `euchre-scores-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }
  function restoreBackup() {
    return new Promise((res) => {
      const inp = document.createElement('input');
      inp.type = 'file'; inp.accept = '.json,application/json';
      let picked = false;
      inp.onchange = async () => {
        picked = true;
        try {
          const j = JSON.parse(await inp.files[0].text());
          const incoming = (j.history || []).filter((g) => g && g.date && typeof g.us === 'number');
          const hist = store.get(K.hist, []);
          const seen = new Set(hist.map((g) => g.date));
          for (const g of incoming) if (!seen.has(g.date)) hist.push(g);
          hist.sort((a, b) => a.date.localeCompare(b.date));
          store.set(K.hist, hist);
          syncScores();
        } catch (e) { alert('That file is not a euchre backup.'); }
        res();
      };
      inp.click();
      window.addEventListener('focus', () => setTimeout(() => { if (!picked) res(); }, 1000), { once: true });
    });
  }

  // ---------- dialogs ----------
  let closeCurrent = null;
  function modal(html, buttons) {
    if (closeCurrent) closeCurrent(undefined);
    return new Promise((res) => {
      const d = $('dlg');
      $('dlgBody').innerHTML = html + '<div class="btns"></div>';
      const bw = $('dlgBody').querySelector('.btns');
      let done = false;
      const finish = (v) => { if (done) return; done = true; closeCurrent = null; if (d.open) d.close(); res(v); };
      closeCurrent = finish;
      for (const b of buttons) {
        const el = document.createElement('button');
        el.textContent = b.label;
        if (b.primary) el.className = 'primary';
        el.onclick = () => finish(b.value);
        bw.appendChild(el);
      }
      d.oncancel = (e) => { e.preventDefault(); finish(buttons[buttons.length - 1].value); };
      if (!d.open) d.showModal();
      const p = bw.querySelector('.primary');
      if (p) p.focus();
    });
  }

  function showSettings() {
    const html = `<h2>Settings</h2>
      <div class="setrow"><span>Your name</span><input type="text" id="setName" maxlength="20" value="${esc(settings.name)}" placeholder="You"></div>
      <div class="setrow"><span>Stick the dealer<br><span class="muted">If everyone passes twice, the dealer must name trump.</span></span><input type="checkbox" id="setStick" ${settings.stick ? 'checked' : ''}></div>
      <div class="setrow"><span>Allow going alone</span><input type="checkbox" id="setLoners" ${settings.loners ? 'checked' : ''}></div>
      <div class="setrow"><span>Game speed</span><select id="setSpeed">
        <option value="slow" ${settings.speed === 'slow' ? 'selected' : ''}>Slow</option>
        <option value="normal" ${settings.speed === 'normal' ? 'selected' : ''}>Normal</option>
        <option value="fast" ${settings.speed === 'fast' ? 'selected' : ''}>Fast</option></select></div>`;
    const read = () => ({ name: $('setName').value.trim(), stick: $('setStick').checked, loners: $('setLoners').checked, speed: $('setSpeed').value });
    modal(html, [{ label: 'Cancel', value: false }, { label: 'Save', value: true, primary: true }]).then((ok) => {
      const vals = ok && $('setName') ? read() : null;
      if (vals) { settings = { ...settings, ...vals }; store.set(K.set, settings); renderSeats(); renderInfo(); syncScores(); }
    });
  }

  function showRules() {
    modal(`<h2>How to play</h2><div class="rules">
      <p>You and <b>Partner</b> play against <b>Left</b> and <b>Right</b>. First team to <b>10 points</b> wins.</p>
      <p><b>Choosing trump:</b> one card is turned up. Going around the table, each player can order it up (the dealer picks it up and that suit is trump) or pass. If everyone passes, the card is turned down and each player may name a different suit.</p>
      <p><b>Bowers:</b> the Jack of trump is the highest card (right bower). The other Jack of the same color is second highest (left bower) and counts as trump. Trump cards in your hand are marked TRUMP.</p>
      <p><b>Playing:</b> follow the suit that was led if you can. Highest trump wins the trick, otherwise the highest card of the suit led.</p>
      <p><b>Scoring:</b> the team that chose trump gets 1 point for 3 or 4 tricks and 2 points for all 5. If they don't take 3, they're <b>euchred</b> and the other team gets 2. Going alone and taking all 5 is worth 4.</p></div>`,
      [{ label: 'Got it', value: 1, primary: true }]);
  }

  async function confirmNew() {
    const inProgress = game && (game.score[0] || game.score[1] || H);
    if (inProgress) {
      const ok = await modal('<h2>Start a new game?</h2><p>The game you’re playing now won’t be saved to your history.</p>',
        [{ label: 'Keep playing', value: false, primary: true }, { label: 'Start over', value: true }]);
      if (!ok) return;
    }
    store.del(K.cur);
    try { sessionStorage.setItem('euchre.autostart', '1'); } catch {}
    location.reload();
  }

  $('btnHistory').onclick = () => showHistory(false);
  $('btnSettings').onclick = showSettings;
  $('btnRules').onclick = showRules;
  $('btnNew').onclick = confirmNew;

  // ---------- start ----------
  async function boot() {
    renderAll();
    syncScores();
    let auto = false;
    try { auto = sessionStorage.getItem('euchre.autostart') === '1'; sessionStorage.removeItem('euchre.autostart'); } catch {}
    if (auto) return startNew();
    const cur = store.get(K.cur, null);
    if (cur && cur.score && (cur.score[0] || cur.score[1])) {
      const v = await modal(`<h2>Welcome back${settings.name ? ', ' + esc(settings.name) : ''}!</h2>
        <p style="font-size:1.2rem">You have a game going: <b>Us ${cur.score[0]}</b>, <b>Them ${cur.score[1]}</b>.</p>`,
        [{ label: 'Start a new game', value: 'new' }, { label: 'Keep playing', value: 'resume', primary: true }]);
      if (v === 'resume') { game = cur; renderScore(); return runGame().catch(fail); }
      return startNew();
    }
    const s = summarize(store.get(K.hist, []));
    const first = !s.games && !settings.name;
    const v = await modal(`<h2>${first ? 'Welcome to Euchre!' : `Welcome back${settings.name ? ', ' + esc(settings.name) : ''}!`}</h2>
      <p>You and your computer partner play against two computer opponents. First to 10 wins.</p>
      ${s.games ? `<p>Your record: <b>${s.wins} win${s.wins === 1 ? '' : 's'}</b>, <b>${s.losses} loss${s.losses === 1 ? '' : 'es'}</b>.</p>` : ''}
      ${first ? '<div class="setrow"><span>Your name (optional)</span><input type="text" id="firstName" maxlength="20" placeholder="You"></div>' : ''}`,
      [{ label: 'How to play', value: 'rules' }, { label: 'Deal the cards', value: 'go', primary: true }]);
    const nameEl = $('firstName');
    if (nameEl && nameEl.value.trim()) { settings.name = nameEl.value.trim(); store.set(K.set, settings); syncScores(); }
    if (v === 'rules') { await new Promise((r) => { showRules(); $('dlg').addEventListener('close', r, { once: true }); }); }
    startNew();
  }
  boot();
})();
