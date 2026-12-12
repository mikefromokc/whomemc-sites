# whomemc-sites

Cloudflare Workers behind tech.whomemc.com, deals.whomemc.com, euchre.whomemc.com, wishlist.whomemc.com and notes.whomemc.com. Each folder is one single-file Worker.

- `tech/` – Apple Tech News (RSS reader, 7-day history in KV, hourly cron)
- `deals/` – Deals (Slickdeals, DealNews and more), with likes, hides, a watchlist and a "For you" tab
- `euchre/` – Euchre against the computer (static files in `euchre/public`, no server code). Score history, settings and a
  game in progress are saved in the player's browser (localStorage), with backup/restore to a file in the Score history window.
  Finished games are also synced to KV (`SCORES`) via `POST /api/sync`; view them at https://euchre.whomemc.com/scores
  (password = the `SCORES_PASSWORD` secret on the euchre Worker).
- `wishlist/` – Family wishlist with price tracking (D1 database `wishlist`, binding `DB`). Each person has one list; items are
  either "I'm buying it" (price tracking + target price) or "Gift idea" (family can claim / mark purchased; the owner never sees claims).
  Private: behind Cloudflare Access. The Worker verifies the Access JWT using the `ACCESS_TEAM` and `ACCESS_AUD` vars in `wishlist/wrangler.jsonc` and
  only admits emails in the `users` table (add a person: `INSERT INTO users (email, name) VALUES ('x@y.com', 'Name')`).
  Prices: an hourly cron re-reads each item's own product page (each item about every 11 hours, 4 per run) and writes `prices`
  and `items.best_*`. Alerts email the owner when a price hits their target or drops 10%+, only for users with `users.alerts = 1`
  (the address must be a verified Email Routing destination). A weekly Claude task can add prices from other stores to `prices`.
  Family can "Watch price" on someone else's gift idea (table `watches`; claiming watches automatically) and get emailed on a
  10%+ drop or new low, and can "Fix details" (name, link, notes, price) on gift ideas; that sets `items.edited_by`.
  Once a day (the 00:xx UTC cron run) each user with alerts on gets one email listing new gift ideas others added (`users.last_digest`).
  Family page (admins only, `users.admin = 1`): add, rename and remove people, turn alerts on/off, make admins. With the
  `CF_API_TOKEN` secret (Account: Access: Policies Edit + Email Routing Addresses Edit) it also updates the Wishlist Access
  policy (`ACCESS_POLICY_ID`) and adds Email Routing destination addresses; without it, add sign-ins in the dashboard.
  Add from iPhone: open `https://wishlist.whomemc.com/add?url=<link>` (e.g. from a share-sheet Shortcut). Add `&kind=gift` for a gift idea.
- `notes/` – **Retired Dec 12, 2026**: notes.whomemc.com was shut down (Worker, domain, DNS, Access apps, D1 database and Workers Builds trigger all deleted). Code kept here for reference only; pushes no longer deploy it. Was: Notes + Reminders in one app (D1 database `notes`, binding `DB`; schema in `notes/schema.sql`). The app is static
  (`notes/public`: index.html, app.js, app.css, sw.js); `worker.js` is the `/api/*` JSON API plus an every-minute cron.
  Private: Cloudflare Access app "notes" with **Google sign-in only**; the Worker verifies the Access JWT (`ACCESS_TEAM`, `ACCESS_AUD`)
  and only admits emails in the `users` table. Add a person on the People section of Settings (admins), or
  `INSERT INTO users (email, name) VALUES ('x@gmail.com', 'Name')` and add the email to the "Notes" Access policy (`ACCESS_POLICY_ID`).
  Folders hold notes and reminders; a folder with `shared = 1` is visible to and editable by everyone. Notes are blocks
  (text, heading, bullet, checklist) with #tags; a checklist line can become a reminder and checking either checks both.
  Reminders: dates/times, repeat (daily, weekdays, weekly, monthly, yearly, every N), flag, priority. Alerts are Web Push
  (iPhone: Add to Home Screen, then Settings → Notifications). Keys: var `VAPID_PUBLIC` + secret `VAPID_PRIVATE_JWK`.
  Import from Apple: run `osascript -l JavaScript notes/tools/export-apple.js > apple-export.json` on the Mac and upload the
  file in Settings → Import (or POST it to `/api/import`). The script is also served at /export-apple.js (copy of notes/tools/export-apple.js) for people without repo access; re-importing skips what's already there.

Tech, deals and euchre are public (no login). Picks on the deals site are saved in the visitor's browser. If Cloudflare Access is ever put in front of
deals.whomemc.com, the picks also sync to the signed-in person's account (KV namespace `PREFS`) automatically.

Deploys run automatically from Cloudflare Workers Builds on every push to `main`. Each Worker's build root directory is `tech`, `deals`, `euchre`, `wishlist` or `notes`,
and the deploy command is `npx wrangler deploy --keep-vars`.
