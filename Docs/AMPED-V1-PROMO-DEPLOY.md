# AMPED-V1-PROMO — production deploy runbook (release 1, promotion-first)

Owner-facing steps to put `release/amped-v1-promo` on
`https://ampedupmusicpromo.co.uk`. Everything here is run by the owner on
their own machine, already authenticated to the Amped Up Cloudflare account.
Nothing in this repo deploys anything by itself, and no step below is run by
CI or by the development Worker.

**What release 1 is.** The site promotes artists and gigs. It sells nothing
through Amped Up: the site-level checkout switch (`AMPED_CHECKOUT_ENABLED`)
is **off** in production, so every gig shows its listed external ticket seller
(or "promotion only"), no SumUp call is possible, and the checkout API
answers plainly that tickets come from the seller named on the gig page.
Ticket questions go to one address, `TICKET_INFO_EMAIL`
(currently `tickets@ampedupmusicpromo.co.uk`, defined once in
`src/lib/site.ts` — change it there and everywhere it is shown follows).

Configuration lives in `wrangler.jsonc` → `env.production`. Two values are
deliberate `TODO-OWNER` placeholders until steps 2 and 3 are done; the
migration CLI refuses to run while they are placeholders.

---

## 1. Log in

```sh
npx wrangler login
```

A browser opens; approve the default scopes. Verify with
`npx wrangler whoami` and confirm the account is the one that owns the
`ampedupmusicpromo.co.uk` zone.

## 2. Create the production D1 database

```sh
npx wrangler d1 create ampedup-production
```

Wrangler prints a block like:

```json
{
  "d1_database": {
    "database_name": "ampedup-production",
    "database_id": "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
  }
}
```

Paste the `database_id` over
`TODO-OWNER-paste-production-d1-database-id` in `wrangler.jsonc` →
`env.production.d1_databases[0].database_id`. A database id is configuration,
not a secret (the same one for staging is already in the file) — it names a
resource that still requires an authenticated account to reach.

Production gets its **own** database. Never point two environments at one.

## 3. Create the production R2 bucket

```sh
npx wrangler r2 bucket create ampedup-music-media-production
```

The name matches `env.production.r2_buckets[0]` in `wrangler.jsonc`. If you
create a differently named bucket instead, edit the config to match. The
bucket stays private: images are only ever served through `/media/<id>`, and
there is no r2.dev URL.

## 4. Apply the migrations — with the repo's runner, never wrangler's

```sh
npm run db:migrate:production          # = node src/db/production-cli.ts migrate
node src/db/production-cli.ts inspect  # must list every migration as applied
```

**Never run `wrangler d1 migrations apply` against this repo.** The repo
runner (`src/db/migrations.ts`) keeps its own `schema_migrations` ledger;
wrangler's command keeps a different one (`d1_migrations`) and would apply
the same files a second time.

`src/db/production-cli.ts` is hard-locked to `--env production` the same way
`staging-cli.ts` is locked to staging, and it refuses to contact Cloudflare
while the `TODO-OWNER` placeholder from step 2 is still in `wrangler.jsonc`.

One known limitation, inherited from the staging tool: each statement runs as
its own `wrangler d1 execute --command`, so a batch is not atomic. If a
migration fails halfway, the ledger was not written for it and re-running is
usually fine. If the schema is left half-migrated, the supported remedy for
an empty production database is: delete and recreate the D1 (step 2), paste
the new id, and re-run. Do not hand-edit migration SQL to "get past" a
failure — stop and report it.

Seeding is optional and promotional: `node src/db/production-cli.ts` accepts
no seed command on purpose. Real gigs come from the admin.

## 5. Secrets — release 1 has none

There is nothing to set. Checkout is switched off, so no SumUp credentials
exist, and no email transport is configured, so nothing sends mail. The
Worker starts clean and fails closed on all of it.

For **release 2** (when production checkout is certified on staging first),
the names are set with `wrangler secret put <NAME> --env production` and
never appear in this file or in git:

| Secret | Purpose |
| --- | --- |
| `SUMUP_API_KEY` | SumUp checkout API |
| `SUMUP_MERCHANT_CODE` | SumUp merchant identity |
| `RESEND_API_KEY` | ticket/confirmation email transport |

## 6. Build and deploy

The environment is resolved **at build time**, from `CLOUDFLARE_ENV`. The
`--env` flag on `deploy` alone does *not* switch environments — that mistake
silently deploys the development bindings (verified during staging; see the
comment above `env.staging` in `wrangler.jsonc`). Both halves, in order:

```sh
CLOUDFLARE_ENV=production AMPED_ENV=production npm run build
# identical shortcut: npm run build:production

npx wrangler deploy --env production --keep-vars
```

Before the deploy, sanity-check the generated config it is about to upload —
`dist/server/wrangler.json` must contain:

- `"name": "ampedup-production"`,
- the two `ampedupmusicpromo.co.uk` custom-domain routes,
- `AMPED_ENV: "production"` and `AMPED_CHECKOUT_ENABLED: "false"`,
- `"crons": []` — explicitly empty, because *omitting* `triggers` in an
  environment **inherits** the top-level five-minute cron. Release 1 has no
  production cron at all: the scheduled task only does payment
  reconciliation, reservation expiry, discrepancy detection and email
  recovery, none of which exist while checkout is off.

`--keep-vars` matters once step 7 has put the Access variables in place
outside this file; a plain deploy would delete them and the admin would fail
closed at the origin.

## 7. Cloudflare Access on the admin

Follow `Docs/AMPED-04A-ACCESS-SETUP.md`; it is written for the development
team but every step is identical for production, with the production
hostname:

- A self-hosted Access application covering `/admin`, `/admin/*`,
  `/api/admin`, `/api/admin/*` on `ampedupmusicpromo.co.uk`, with a policy
  allowing the human operators' identities.
- Then set the two **non-secret** Worker variables it describes for the
  production environment — `CF_ACCESS_TEAM_DOMAIN` and `CF_ACCESS_AUD` —
  either as the commented lines in `env.production.vars` (then redeploy per
  step 6) or with `wrangler secret put`-style dashboard config; they are
  names kept in the file as comments until real values exist.

Without Access the Worker still refuses every admin route, but the edge
should challenge first — that is the whole point of the application.

## 8. Redirect rules (Cloudflare dashboard, not Worker code)

The Worker answers on apex and `www.` so nothing 404s while DNS settles.
Canonical URLs already point at the apex; finish the shape with Redirect
Rules at the edge (Workers Rules → Redirect Rules):

1. **www → apex**, in the `ampedupmusicpromo.co.uk` zone:
   - When: `(http.host eq "www.ampedupmusicpromo.co.uk")`
   - Then: 301, target
     `concat("https://ampedupmusicpromo.co.uk", http.request.uri.path)`
     preserving the query string (dynamic expression, "Preserve query
     string" on).
2. **`.com` → `.co.uk`** — add `ampedupmusicpromo.com` as a (redirect-only)
   zone on the account, then one rule:
   - When: `(http.host eq "ampedupmusicpromo.com" or http.host eq "www.ampedupmusicpromo.com")`
   - Then: 301 to
     `concat("https://ampedupmusicpromo.co.uk", http.request.uri.path)`,
     preserving the query string. A zone-level catch-all is enough; the
     origin never serves the `.com` name.

Keep the `www.` custom-domain route in `wrangler.jsonc` as a fallback; once
rule 1 is live the edge redirect wins and the Worker never sees that host.

## 9. Smoke test (after deploy, before announcing)

- [ ] `https://ampedupmusicpromo.co.uk/` loads; gigs show.
- [ ] A gig page with an external seller shows the booking button to that
  seller **and** the line "Ticket questions:
  tickets@ampedupmusicpromo.co.uk" (mailto link).
- [ ] A gig saved in "Amped Up checkout" mode shows as promotion only — no
  buy panel, no price-from line. (This is the switch, not a bug.)
- [ ] `/tickets` lists only external-seller gigs; internal-mode gigs are
  absent, and the same ticket-questions line appears.
- [ ] `curl -s -X POST https://ampedupmusicpromo.co.uk/api/checkout/orders -d '{}'`
  returns `503` JSON with `"error":"checkout-disabled"` and the
  "sold by the ticket seller listed" message.
- [ ] `/admin` and an admin API path (e.g. `/api/admin/gigs`) challenge at
  the Cloudflare Access edge before reaching the site.
- [ ] In the admin gig form, the "Amped Up checkout (SumUp)" ticketing option
  is **not** offered; a previously internal gig shows the note that its
  saved mode is switched off and displays publicly as promotion only.
- [ ] `/contact` and `/tickets` show the ticket-info address;
  `www.ampedupmusicpromo.co.uk` and the `.com` names 301 to the apex site.

## 10. Rollback

```sh
npx wrangler deployments list --env production   # note the deployment id
npx wrangler rollback --env production           # or: rollback <deployment-id>
```

Rollback restores the previous Worker bundle only. Migrations are not rolled
back; release-1 migrations are additive on an empty database, so the safe
worse-case is redeploying the previous bundle while leaving the schema as
is. Secrets/config (`--keep-vars`) are untouched by rollback.
