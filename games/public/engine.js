// Euchre rules and computer players. No page code here, so it can be tested on its own.
(function (root) {
  const SUITS = ['S', 'H', 'C', 'D'];
  const SYM = { S: '♠', H: '♥', D: '♦', C: '♣' };
  const SUIT_NAME = { S: 'Spades', H: 'Hearts', D: 'Diamonds', C: 'Clubs' };
  const RANK_NAME = { 9: '9', 10: '10', 11: 'J', 12: 'Q', 13: 'K', 14: 'A' };
  const RANK_LONG = { 9: 'Nine', 10: 'Ten', 11: 'Jack', 12: 'Queen', 13: 'King', 14: 'Ace' };
  const TRUMP_VALUE = { 14: 2, 13: 1.6, 12: 1.3, 10: 1.1, 9: 1 };

  const sameColor = (s) => ({ S: 'C', C: 'S', H: 'D', D: 'H' }[s]);
  const team = (p) => p % 2;            // 0 = you + partner, 1 = opponents
  const partnerOf = (p) => (p + 2) % 4;
  const isRed = (s) => s === 'H' || s === 'D';

  function newDeck() {
    const d = [];
    for (const s of SUITS) for (let r = 9; r <= 14; r++) d.push({ s, r, id: s + r });
    return d;
  }
  function shuffle(a) {
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  const isRight = (c, t) => c.r === 11 && c.s === t;
  const isLeft = (c, t) => c.r === 11 && c.s === sameColor(t);
  const effSuit = (c, t) => (t && isLeft(c, t) ? t : c.s);
  const isTrump = (c, t) => effSuit(c, t) === t;

  function power(c, t, led) {
    if (isRight(c, t)) return 200;
    if (isLeft(c, t)) return 199;
    if (c.s === t) return 100 + c.r;
    if (effSuit(c, t) === led) return c.r;
    return 0;
  }
  function legalCards(hand, led, t) {
    if (!led) return hand.slice();
    const f = hand.filter((c) => effSuit(c, t) === led);
    return f.length ? f : hand.slice();
  }
  function trickWinner(plays, t) {
    const led = effSuit(plays[0].c, t);
    let best = plays[0];
    for (const x of plays) if (power(x.c, t, led) > power(best.c, t, led)) best = x;
    return best.p;
  }
  // Points for a finished hand.
  function scoreHand(makerTeam, makerTricks, alone) {
    if (makerTricks >= 3) {
      if (makerTricks === 5) return { team: makerTeam, pts: alone ? 4 : 2, march: true };
      return { team: makerTeam, pts: 1 };
    }
    return { team: 1 - makerTeam, pts: 2, euchre: true };
  }

  function cardName(c) { return RANK_LONG[c.r] + ' of ' + SUIT_NAME[c.s]; }

  // ---------- Computer players ----------
  function handStrength(hand, t) {
    let s = 0, trumps = 0, right = false;
    const held = new Set();
    for (const c of hand) {
      if (isTrump(c, t)) {
        trumps++;
        if (isRight(c, t)) { s += 3; right = true; }
        else if (isLeft(c, t)) s += 2.5;
        else s += TRUMP_VALUE[c.r];
      } else {
        held.add(c.s);
        if (c.r === 14) s += 1;
        else if (c.r === 13) s += 0.3;
      }
    }
    const voids = SUITS.filter((x) => x !== t && !held.has(x)).length;
    if (trumps >= 2) s += 0.6 * voids;
    return { s, trumps, right };
  }

  function bestDiscard(hand, t) {
    const off = hand.filter((c) => !isTrump(c, t));
    if (!off.length) {
      return hand.slice().sort((a, b) => power(a, t, null) - power(b, t, null))[0];
    }
    const count = (s) => off.filter((c) => c.s === s).length;
    const key = (c) => (c.r === 14 ? 100 : 0) + (count(c.s) === 1 ? 0 : 20) + c.r;
    return off.slice().sort((a, b) => key(a) - key(b))[0];
  }

  // Round 1: order up the turned card? Returns {order, alone}.
  function aiOrder(hand, up, p, dealer) {
    const t = up.s;
    let h = hand;
    if (p === dealer) {
      const h2 = hand.concat([up]);
      const d = bestDiscard(h2, t);
      h = h2.filter((c) => c !== d);
    }
    let { s, trumps, right } = handStrength(h, t);
    const upv = isRight(up, t) ? 3 : TRUMP_VALUE[up.r];
    if (p !== dealer) s += team(p) === team(dealer) ? upv * 0.6 : -upv * 0.6;
    const order = s >= 6.2 && trumps >= 2;
    const alone = order && s >= 9.5 && trumps >= 3 && right && !(p !== dealer && team(p) === team(dealer));
    return { order, alone };
  }

  // Round 2: name a suit? Returns {suit|null, alone}.
  function aiCall(hand, turned, p, dealer, mustCall) {
    let best = null;
    for (const t of SUITS) {
      if (t === turned) continue;
      const e = handStrength(hand, t);
      if (!best || e.s > best.s) best = { t, ...e };
    }
    if ((best.s >= 6 && best.trumps >= 2) || mustCall) {
      return { suit: best.t, alone: best.s >= 9.5 && best.trumps >= 3 && best.right };
    }
    return { suit: null, alone: false };
  }

  // Is card c the highest card left that could beat it in its suit (or trump)?
  function isBoss(c, t, unseen) {
    const s = effSuit(c, t);
    const pc = power(c, t, s);
    return !unseen.some((u) => effSuit(u, t) === s && power(u, t, s) > pc);
  }
  function lowest(cards, t) {
    const v = (c) => (isTrump(c, t) ? 300 + power(c, t, null) : c.r === 14 ? 50 : c.r);
    return cards.slice().sort((a, b) => v(a) - v(b))[0];
  }

  // ctx: {hand, plays:[{p,c}], t, p, makerTeam, unseen, active}
  function aiPlay(ctx) {
    const { hand, plays, t, p, makerTeam, unseen, active } = ctx;
    const led = plays.length ? effSuit(plays[0].c, t) : null;
    const legal = legalCards(hand, led, t);
    if (legal.length === 1) return legal[0];
    const myTrumps = hand.filter((c) => isTrump(c, t)).sort((a, b) => power(b, t, null) - power(a, t, null));
    const offAces = hand.filter((c) => !isTrump(c, t) && c.r === 14);

    if (!plays.length) {
      if (team(p) === makerTeam && myTrumps.length && isBoss(myTrumps[0], t, unseen)) {
        const trumpsOut = unseen.some((u) => isTrump(u, t));
        if (trumpsOut) return myTrumps[0];
      }
      if (offAces.length) return offAces[0];
      const off = hand.filter((c) => !isTrump(c, t));
      if (team(p) === makerTeam && myTrumps.length >= 2 && !off.length) return myTrumps[0];
      if (off.length) {
        const boss = off.filter((c) => isBoss(c, t, unseen));
        if (boss.length) return boss[0];
        return lowest(off, t);
      }
      return myTrumps[0];
    }

    const winP = trickWinner(plays, t);
    const winC = plays.find((x) => x.p === winP).c;
    const wp = power(winC, t, led);
    const last = plays.length === active - 1;
    const low = lowest(legal, t);
    const winners = legal.filter((c) => power(c, t, led) > wp).sort((a, b) => power(a, t, led) - power(b, t, led));

    if (winP === partnerOf(p)) {
      if (last) return low;
      const trickHasTrump = plays.some((x) => isTrump(x.c, t));
      if (isBoss(winC, t, unseen) && (isTrump(winC, t) || !trickHasTrump)) return low;
      // Partner might get beaten: take it with a sure winner if we have one while following suit.
      const sure = winners.filter((c) => effSuit(c, t) === led && isBoss(c, t, unseen));
      return sure.length ? sure[0] : low;
    }
    if (winners.length) {
      if (last) return winners[0];
      const boss = winners.filter((c) => isBoss(c, t, unseen));
      return boss.length ? boss[0] : winners[0];
    }
    return low;
  }

  function unseenFor(p, H) {
    const known = new Set(H.played.map((c) => c.id).concat(H.hands[p].map((c) => c.id)));
    if (p === H.dealer && H.discarded) known.add(H.discarded.id);
    return newDeck().filter((c) => !known.has(c.id));
  }

  // Computer decisions for any seat.
  const AI = {
    order: (p, H) => aiOrder(H.hands[p], H.up, p, H.dealer),
    call: (p, H, must) => aiCall(H.hands[p], H.up.s, p, H.dealer, must),
    discard: (p, H) => bestDiscard(H.hands[p], H.trump),
    play: (p, H) => aiPlay({
      hand: H.hands[p], plays: H.trick, t: H.trump, p, makerTeam: team(H.maker),
      unseen: unseenFor(p, H), active: H.alone ? 3 : 4,
    }),
  };

  // Plays one hand. io supplies decisions (order, call, discard, play), an async event(type, data)
  // hook for the screen, and stick (stick-the-dealer on/off).
  async function playHand(dealer, io) {
    const deck = shuffle(newDeck());
    const hands = [[], [], [], []];
    for (let i = 0; i < 20; i++) hands[(dealer + 1 + i) % 4].push(deck[i]);
    const up = deck[20];
    const H = { dealer, hands, up, trump: null, maker: null, alone: false, sittingOut: null,
      tricks: [0, 0], played: [], trick: [], round: 1, discarded: null, lastTrick: null };
    await io.event('deal', { H });

    for (let i = 1; i <= 4 && !H.trump; i++) {
      const p = (dealer + i) % 4;
      const d = await io.order(p, H);
      await io.event('bid', { H, p, round: 1, order: d.order, alone: d.alone });
      if (d.order) { H.trump = up.s; H.maker = p; H.alone = !!d.alone; }
    }
    if (H.trump) {
      if (H.alone && partnerOf(H.maker) === dealer) {
        await io.event('noPickup', { H });
      } else {
        hands[dealer].push(up);
        await io.event('pickup', { H });
        const disc = await io.discard(dealer, H);
        const idx = hands[dealer].indexOf(disc);
        if (idx < 0) throw new Error('bad discard');
        hands[dealer].splice(idx, 1);
        H.discarded = disc;
        await io.event('discarded', { H });
      }
    } else {
      H.round = 2;
      await io.event('turnDown', { H });
      for (let i = 1; i <= 4 && !H.trump; i++) {
        const p = (dealer + i) % 4;
        const must = !!io.stick && p === dealer;
        const d = await io.call(p, H, must);
        if (d.suit === up.s) throw new Error('cannot call turned-down suit');
        await io.event('bid', { H, p, round: 2, suit: d.suit, alone: d.alone });
        if (d.suit) { H.trump = d.suit; H.maker = p; H.alone = !!d.alone; }
      }
      if (!H.trump) { await io.event('allPass', { H }); return { redeal: true, H }; }
    }
    if (H.alone) H.sittingOut = partnerOf(H.maker);
    await io.event('trumpSet', { H });

    const active = H.alone ? 3 : 4;
    let leader = (dealer + 1) % 4;
    if (leader === H.sittingOut) leader = (leader + 1) % 4;
    for (let n = 0; n < 5; n++) {
      H.trick = [];
      let p = leader;
      while (H.trick.length < active) {
        if (p === H.sittingOut) { p = (p + 1) % 4; continue; }
        const led = H.trick.length ? effSuit(H.trick[0].c, H.trump) : null;
        const c = await io.play(p, H);
        if (!legalCards(hands[p], led, H.trump).includes(c)) throw new Error('illegal play');
        hands[p].splice(hands[p].indexOf(c), 1);
        H.trick.push({ p, c });
        H.played.push(c);
        await io.event('play', { H, p, c });
        p = (p + 1) % 4;
      }
      const w = trickWinner(H.trick, H.trump);
      H.tricks[team(w)]++;
      H.lastTrick = { plays: H.trick.slice(), winner: w };
      await io.event('trick', { H, w });
      leader = w;
    }
    const res = scoreHand(team(H.maker), H.tricks[team(H.maker)], H.alone);
    return { ...res, H };
  }

  const api = {
    playHand, AI, unseenFor,
    SUITS, SYM, SUIT_NAME, RANK_NAME, RANK_LONG, sameColor, team, partnerOf, isRed,
    newDeck, shuffle, isRight, isLeft, effSuit, isTrump, power, legalCards, trickWinner,
    scoreHand, cardName, handStrength, bestDiscard, aiOrder, aiCall, aiPlay, isBoss,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Euchre = api;
})(this);
