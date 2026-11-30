# whomemc-sites

Cloudflare Workers behind tech.whomemc.com, deals.whomemc.com and euchre.whomemc.com. Each folder is one single-file Worker.

- `tech/` – Apple Tech News (RSS reader, 7-day history in KV, hourly cron)
- `deals/` – Deals (Slickdeals, DealNews and more), with likes, hides, a watchlist and a "For you" tab
- `euchre/` – Euchre against the computer (static files in `euchre/public`, no server code). Score history, settings and a
  game in progress are saved in the player's browser (localStorage), with backup/restore to a file in the Score history window.
  Finished games are also synced to KV (`SCORES`) via `POST /api/sync`; view them at https://euchre.whomemc.com/scores
  (password = the `SCORES_PASSWORD` secret on the euchre Worker).

Both sites are public (no login). Picks on the deals site are saved in the visitor's browser. If Cloudflare Access is ever put in front of
deals.whomemc.com, the picks also sync to the signed-in person's account (KV namespace `PREFS`) automatically.

Deploys run automatically from Cloudflare Workers Builds on every push to `main`. Each Worker's build root directory is `tech`, `deals` or `euchre`,
and the deploy command is `npx wrangler deploy --keep-vars`.
