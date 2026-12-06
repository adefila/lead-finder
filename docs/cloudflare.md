# Lead Finder on Cloudflare

Lead Finder runs as the Cloudflare Worker `lead-finder` (leads.adefilasamuel.com and notes.adefilasamuel.com). Vercel is no longer used for it.

## Pause and resume sending

Run these in the `lead-finder` folder:

```bash
echo true  | npx wrangler secret put MAIL_PAUSED --name lead-finder   # pause
echo false | npx wrangler secret put MAIL_PAUSED --name lead-finder   # resume
```

Takes effect within a few seconds. While paused, no new emails and no follow-ups go out. Replies are still checked, lead searches keep running, and the queue waits. The dashboard shows it as paused.

Without a terminal: Cloudflare dashboard > Workers & Pages > lead-finder > Settings > Variables and secrets > MAIL_PAUSED > Edit, set the value to `true` (or `false`), then Deploy.

`MAIL_PAUSED` is a secret on purpose. A deploy never resets it. (A plain value in `wrangler.jsonc` would be reset by every deploy.)

## The daily B2B run (replaces the old daily search)

`/api/b2b-daily` runs at 07:30 UTC. It finds AI companies in the news for a raise (Google News) or a Launch HN post, reads each one's website, keeps only a finding whose quote is really on the page (a headline that does not say what they sell or who for, with a ready replacement line), writes the email from it and leaves up to 8 a day in To contact (nothing is sent). Sites that are not about AI (fewer than 2 mentions), findings about buttons, forms or links, repeated or letter-spaced quotes are dropped. The model comes from `src/lib/ai.ts`: Gemini if `GEMINI_API_KEY` works, else Cloudflare Workers AI (the `AI` binding in wrangler.jsonc, `@cf/openai/gpt-oss-120b`, free allowance of 10,000 neurons a day, no key), else Claude. A provider that is refused is skipped automatically; Gemini's key currently returns 402 (the Google project has no prepaid credit), so Workers AI answers. Settings, as plain vars or secrets: `B2B_DAILY_CAP` (8), `B2B_MIN_CONFIDENCE` (55), `B2B_AUDIT_BUDGET` (40 sites read a day), `B2B_PAUSED=true` to stop it, `WORKERS_MODEL` to change the free model.

Every company looked at is marked as seen for a year (so a rejected one is not read again), except one whose audit failed because the AI failed; three AI failures in a row stop the run. Try it without saving: call `/api/b2b-daily?dry=1&limit=8` with the timer secret (it shows the drafts, the skip reasons and why a provider was skipped). If a run marked a day's companies without producing drafts, `?reset=1` takes back that day's marks first.

## Pause and resume finding new leads

```bash
echo true  | npx wrangler secret put FIND_PAUSED --name lead-finder   # no new leads come in
echo false | npx wrangler secret put FIND_PAUSED --name lead-finder   # new leads come in again
```

While paused, the 07:00 timer (`/api/cron`) does nothing. Sending, follow-ups (Baton ones too, which use templates), reply checks and the 12:00 email finder all go on. The 07:00 timer was also taken off the Worker on 3 Dec 2026 (so nothing even calls the route); a deploy puts it back from `wrangler.jsonc`, and `FIND_PAUSED` then keeps it paused. To resume: set `FIND_PAUSED` to false, and add the cron `0 7 * * *` back (a deploy does that).

To stop the timers completely instead: Workers & Pages > lead-finder > Settings > Triggers > Cron Triggers, delete them. The next deploy puts them back, because they are in `wrangler.jsonc`.

## The timers (in `cloudflare-worker.ts`, set in `wrangler.jsonc`)

| When (UTC) | Route | What it does |
|---|---|---|
| every 15 minutes | `/api/outbox` | checks replies, sends at most one email (a follow-up first, then a new one) |
| 07:00 | `/api/cron` | finds new leads |
| 12:00 | `/api/find-emails` | looks for their email addresses |

Limits: `MAIL_DAILY_LIMIT` (new emails a day), `MAIL_WEEKLY_LIMIT`, `MAIL_FOLLOWUP_DAILY_LIMIT`. They are Worker secrets, so change them in the dashboard or with `wrangler secret put`.

## Deploy

```bash
NEXT_PUBLIC_SUPABASE_URL=https://jfuryksdphcebropwofe.supabase.co npx opennextjs-cloudflare build
npx wrangler deploy
```

Nothing deploys from GitHub. Run the build from the project folder, never from inside `.open-next` (Windows cannot delete a folder a shell is standing in). Secrets stay on the Worker across deploys.

## Notes

- nodemailer must stay on 7.x. Version 10 cannot open mail connections on Workers.
- The dashboard has no protection if `DASHBOARD_PASSWORD` is missing, so never remove that secret.
- The dashboard password and the timer secret are in `C:\Users\HP\Backups\2026-11-25\lead-finder-new-secrets.txt` (not in git).

## Baton mailbox

Baton prospects send from their own Zoho mailbox. `BATON_MAIL_PROVIDER`, `BATON_MAIL_FROM_ADDRESS` and `BATON_MAIL_FROM_NAME` are plain values in `wrangler.jsonc`. The login and password must be Worker **secrets** (type Secret, not Text): `BATON_MAIL_USER`, `BATON_MAIL_PASSWORD`, and `BATON_MAIL_REGION` if the Zoho address ends in .eu, .in, .com.au or .jp. A plain Text variable added in the dashboard is erased by the next `wrangler deploy`; a Secret is not. `/api/baton-test` checks the login without sending.
