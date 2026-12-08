# Postfinch

A self-hosted email admin console and webmail that runs entirely on **your Cloudflare account**.

- **Receiving:** Cloudflare Email Routing → this Worker (`email` handler) → D1 (metadata) + KV (raw RFC822 + attachments)
- **Sending:** the SMTP submission server **you** connect (Resend, Postmark, Mailgun, SendGrid, Fastmail, SES, Brevo, any standard SMTP)
- **Admin console:** Google Workspace Admin–style — domains, users, mailboxes, aliases, sending providers, activity
- **Webmail:** Gmail/Workspace–style inbox with folders, search, reader, star/archive/trash and compose

There are **no user, domain or mailbox limits in the app**. You can create as many as your Cloudflare plan allows.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/charlzthegtagdev/postfinch)

**One-click deploy:** Cloudflare forks this repository into your GitHub account, provisions the D1 database and
KV namespace, builds the SPA, deploys the Worker and connects Workers Builds to the new repository so later pushes
redeploy automatically. Once it finishes, open the Worker URL and complete onboarding with your Cloudflare API
token.

---

## How it works

```
inbound    sender ──MX(25)──▶ Cloudflare Email Routing ──▶ Worker.email()
                                                            │
                                              D1: messages, mailboxes
                                              KV: .eml + attachments
                                                            │
outbound   Compose ──▶ Worker ──SMTP 465/587──▶ your provider ──▶ recipient
```

**Apex domains** use one catch-all rule pointing at the Worker, so adding a mailbox requires no DNS or API changes.
**Subdomains** have no catch-all in Cloudflare, so Postfinch creates one literal routing rule per address.

The app creates these records itself through the Cloudflare API:

| Call | What it does |
| --- | --- |
| `POST /zones/{id}/email/routing/dns` | Enables Email Routing, adds and locks the MX + SPF records |
| `PUT /zones/{id}/email/routing/rules/catch_all` | Routes every apex address to the Worker |
| `POST /zones/{id}/dns_records` | Adds MX (`route1/2/3.mx.cloudflare.net`) + SPF TXT for a subdomain |
| `POST /zones/{id}/email/routing/rules` | Per-address Worker rule (subdomains, aliases) |
| `DELETE /zones/{id}/email/routing/rules/{rule}` | Cleans up when you delete a mailbox |

---

## Local development

```bash
npm install
npm run build        # builds the SPA into dist/client
npm run start        # wrangler dev on http://127.0.0.1:8787
```

Open the URL and create the owner account. `.dev.vars` contains a **development-only** `SECRET_KEY`; generate your own
for production (`openssl rand -hex 32`).

Local data lives in `.wrangler/state` (SQLite + KV emulation). No Cloudflare account is needed to try the UI.

### Try receiving without DNS

After creating a domain row and a mailbox (see below), or on a deployed instance with a real domain:

```bash
curl -X POST http://127.0.0.1:8787/api/dev/inbound \
  -H "Content-Type: application/json" \
  -b cookies.txt \
  -d '{"mailbox":"hello@example.com","from":"ada@example.net","fromName":"Ada","subject":"Hello","text":"First message"}'
```

You need a session cookie (`-b cookies.txt`), so sign in first. To get a domain row without a Cloudflare token in local
dev, insert one directly into the local database:

```bash
npx wrangler d1 execute postfinch --local --command \
  "INSERT INTO domains (id,name,kind,status,routing_enabled,created_at,updated_at) VALUES ('dom_local','example.com','apex','active',1,'2026-01-01','2026-01-01')"
```

Then create a mailbox in the admin console and call `/api/dev/inbound`.

---

## Deploy to your Cloudflare account

### One-click

Press the **Deploy to Cloudflare** button at the top of this page. Cloudflare reads `wrangler.jsonc`, creates the
`postfinch` D1 database and `postfinch-files` KV namespace in your account, writes their real IDs into your fork,
then runs `npm run build` and `npm run deploy` through Workers Builds.

Files live in Workers KV, which is part of the Workers Free plan and needs no payment method. The free allowance
is 1 GB stored, 100,000 reads and 1,000 writes/deletes per day; every stored raw message, attachment and profile
picture costs one write. Messages are also kept in D1, so a message whose raw copy could not be stored still shows
its text. If the daily KV limit is reached, new raw copies and attachments are skipped until the limit resets.

Keep the default Worker name (`postfinch`), or change `WORKER_NAME` in `wrangler.jsonc` to match whichever name you
pick before the build runs — Postfinch creates Email Routing rules against `WORKER_NAME`, so a Worker named something
else would receive no mail. The deploy preflight fails loudly on that mismatch rather than deploying a silent
black hole.

### From your terminal

```bash
npx wrangler login

# 1. Database (the Deploy to Cloudflare button does this for you).
#    The KV namespace needs no command: the first `wrangler deploy` creates it
#    and writes its id into wrangler.jsonc.
npx wrangler d1 create postfinch

# 2. Paste the database_id printed by step 1 into wrangler.jsonc,
#    replacing the id already in the file.
#    Keep "name" and "WORKER_NAME" identical — Email Routing rules point at WORKER_NAME.

# 3. Optional: keep the encryption key outside the database
#    Skip this — Postfinch generates an install key on first use.
# npx wrangler secret put SECRET_KEY

# 4. Deploy (the SPA build runs automatically via `build.command`)
npm run deploy
```

`npm run deploy` checks the config first, then builds and uploads — a few seconds once you are logged
in. If the Cloudflare dashboard shows a deploy stuck at **Queued**, that is a Git build waiting for a
build slot, not a hung CLI deploy.

### Deploying from GitHub (Workers Builds)

The `build.command` in `wrangler.jsonc` builds `dist/client`, so a Git-connected Worker needs no extra
build step: set the deploy command to `npx wrangler deploy` and leave the build command empty (or set
it to `npm run build`). The first build takes 1–3 minutes because it runs a fresh `npm ci`. `dist/` is
gitignored, so a Git build without `build.command` uploads a Worker with no assets.

Connect the repository that actually contains `worker/` and `client/`, and name the Cloudflare project
`postfinch`: Workers Builds deploys to the connected Worker's name, so a differently named project
deploys a different Worker than the one `WORKER_NAME` (and therefore Email Routing) points at.

**Already running an older install?** The Worker name is what Email Routing rules point at. If your live
Worker has a different name, either keep this file's `name`/`WORKER_NAME` equal to that old name, or after
deploying as `postfinch` update the catch-all and per-address Email Routing rules in the Cloudflare
dashboard to point at the new Worker. The database and KV namespace ids above keep your existing data.

Node and npm are pinned — `.nvmrc` sets Node, and `packageManager` in `package.json` pins the npm that
wrote `package-lock.json`. The build image defaults to npm 10, which fails `npm ci` on a lockfile from a
newer npm, so keep those two in step if you upgrade npm locally.

Open `https://<worker>.<your-subdomain>.workers.dev` and complete the three onboarding steps:

1. **Cloudflare API token** — verified against your zones and stored encrypted. The owner account cannot be created until this step succeeds.
2. **Recovery safe word** — hashed with PBKDF2; used with your email to reset a forgotten password.
3. **Owner account** — name, email and password.

Only then does the mail app open. Add domains from **Admin console → Domains**.

The database schema is created automatically on the first API request — there is no migration step.

> Optional: mount the Worker on a custom hostname (Workers → Settings → Domains & Routes). Cookies are marked `Secure`
> automatically on HTTPS.

---

## Create the Cloudflare API token

The token lets Postfinch enable Email Routing and write the routing/DNS records. You only need it for domains you add.
The exact scopes, what each one is used for, and how to verify or rotate the token are in
[docs/cloudflare-api-token.md](docs/cloudflare-api-token.md).

1. Cloudflare dashboard → **My Profile → API Tokens → Create Token**
2. Choose **Create Custom Token**
3. Name it e.g. `postfinch`
4. **Permissions:**

   | Scope | Resource | Level |
   | --- | --- | --- |
   | Zone | Zone | Read |
   | Zone | DNS | Edit |
   | Zone | Email Routing Rules | Edit |
   | Zone | Zone Settings | Edit |

5. **Zone Resources:** *Include → All zones* (or pick the specific zones)
6. Create, copy the token, and paste it in **Admin console → Domains → API token** (or **Settings**)
7. Postfinch verifies it by listing your zones, encrypts it with AES-GCM (using `SECRET_KEY` if set, otherwise the install key it generated), and stores it in D1

The token is never returned to the browser — only a `••••abcd` hint.

You can also set it as a Worker secret instead of storing it in the app:

```bash
npx wrangler secret put CF_API_TOKEN
```

The `CF_API_TOKEN` secret wins over a token saved in the dashboard.

**Requirements for each domain:** it must be an **active zone in the Cloudflare account the token can see**. Email
Routing is what answers on port 25 for that domain.

---

## Adding a domain or subdomain

**Admin console → Domains → Connect domain** → pick a zone → optionally type a subdomain → Connect.

- Apex (`example.com`): routing enabled, MX/SPF added, catch-all set to this Worker.
- Subdomain (`mail.example.com`): MX/SPF added on the subdomain, then one literal Worker rule per mailbox/alias.

### Importing a domain by name

**Domains → Connect domain** also has an import box: type a domain Postfinch did not provision and it is checked
over DNS instead of the API. It still has to be an **active zone on Cloudflare** (nameservers
`*.ns.cloudflare.com`) with Email Routing enabled. Cloudflare's MX edge rejects mail for any domain it has no
routing entry for with `550 5.1.1 Domain does not exist`, so MX records pointing at
`route1.mx.cloudflare.net` from another DNS host — a registrar's DNS, or the domain sitting in a different
Cloudflare account — cannot deliver mail. Postfinch stores such a domain as `error` with that reason instead of
reporting it as receiving mail. Move the nameservers to Cloudflare and press **Retry** to finish.

Cloudflare's dashboard flow also has an **Email Routing → Settings → Subdomains** entry. Cloudflare's public API for
Email Routing does not expose that subdomain-registration call, so if Cloudflare refuses to create a rule on a brand-new
subdomain, add the subdomain once in the dashboard (it writes the same records Postfinch already created) and press
**Retry** in Postfinch. Nothing else is needed.

Deleting a domain in Postfinch removes its mailboxes, aliases and stored mail, but leaves Email Routing enabled in
Cloudflare (turn it off in the dashboard if you are done with the domain).

### Why the token is mandatory

First-run onboarding will not create the owner account until a Cloudflare API token has been verified, because receiving
mail depends on Email Routing being provisioned. There is no tokenless setup path. If you remove the token later, existing
routing keeps delivering mail, but new domains, subdomains and subdomain mailboxes cannot be provisioned.

---

## Sending through your SMTP provider

**Admin console → Sending → Connect provider.** Presets fill in the host for common providers:

| Provider | Host | Port | Username | Password |
| --- | --- | --- | --- | --- |
| Resend | `smtp.resend.com` | 465 | `resend` | API key |
| Postmark | `smtp.postmarkapp.com` | 587 | Server API token | Server API token |
| Mailgun | `smtp.mailgun.org` | 587 | SMTP user | SMTP password |
| SendGrid | `smtp.sendgrid.net` | 587 | `apikey` | API key |
| Fastmail | `smtp.fastmail.com` | 465 | your address | app password |
| Amazon SES | `email-smtp.<region>.amazonaws.com` | 465 | SMTP user | SMTP password |
| Brevo | `smtp-relay.brevo.com` | 587 | SMTP user | SMTP key |
| Maileroo | `smtp.maileroo.com` | 465 | your full address | SMTP password |

Rules that matter:

- **Port 25 is blocked** for outbound connections on Cloudflare Workers. Use `465` (implicit TLS) or `587` (STARTTLS).
  Postfinch derives the TLS mode from the port and refuses port 25 when saving.
- The **From address must be verified with your provider**, and the domain needs the provider's SPF/DKIM records for
  good deliverability. Those records belong to the provider, not to Postfinch.
- **Test login** performs the full handshake (EHLO → STARTTLS → AUTH) and stores the provider status.
- SMTP submission uses the Workers TCP sockets API (`cloudflare:sockets`). If your plan or account blocks outbound TCP,
  the test reports the failure explicitly; receiving is unaffected.
- Passwords are encrypted with AES-GCM. Rotating `SECRET_KEY` makes stored provider passwords unreadable — re-enter
  them (and the API token) after a rotation.

---

## Auto-reply

**Admin console → Settings → Auto-reply.** One instance-wide reply, sent through your default SMTP account:

- at most once per sender per mailbox every 24 hours (`auto_replies` table),
- skipped for automated mail (`Auto-Submitted`, `Precedence: bulk/list`), mailing lists (`List-Id`, `List-Unsubscribe`)
  and mail sent from the mailbox itself,
- sent from the mailbox address with `Auto-Submitted: auto-replied`, so other servers do not answer it back.

Leave the subject blank to reply with `Re: <original subject>`. If your provider rejects the mailbox address as a sender,
verify that domain with the provider or use an address it allows.

The instance reply above is the fallback. Each account can write its own instead: click your avatar (top right) →
**Settings** → **Auto-reply**. A mailbox owner's message wins for mail to the mailboxes they own; shared mailboxes
with no owner keep using the instance reply. Both obey the same 24-hour per-sender cooldown, automated-mail skips and
`Auto-Submitted: auto-replied` header.

## Forgot password

The sign-in screen has **Forgot your password?** — email, recovery safe word and a new password. The safe word is compared
case-insensitively, all sessions are revoked after a reset, and ten failed attempts per email in 15 minutes are refused.
There is no email-based reset, because Postfinch can recover without a sending provider.

## Mailbox behaviour

- **Apex domains:** one catch-all rule covers every address. You can point the catch-all at a specific mailbox in the
  domain card, or turn it off so unknown addresses are rejected.
- **Every mailbox** is an inbox with unlimited storage unless you set a quota (the quota is shown as usage, not
  enforced by Cloudflare).
- **Creating a user** on a connected domain creates their inbox in the same step (you can turn this off).
- **Aliases** deliver to a real mailbox; on subdomains a Worker rule is created for the alias too.
- Unknown recipients are rejected at SMTP time by the Worker (`message.setReject`), so senders get a bounce.

---

## Data and security

- Passwords: PBKDF2-SHA256, 100,000 iterations (the WebCrypto cap in Workers), per-user salt.
- Recovery safe word: only a PBKDF2 hash of the normalized phrase is stored; it is never returned to the browser.
- Sessions: random 256-bit token in an `HttpOnly`, `SameSite=Lax` cookie; only its SHA-256 hash is stored in D1.
- SMTP passwords and the Cloudflare token: AES-GCM at rest. The key comes from `SECRET_KEY` when set, otherwise
  from a random install key generated on first use and stored in D1. Setting `SECRET_KEY` keeps the key material out
  of the database; leaving it unset means anyone who can read the D1 contents can decrypt those secrets. Adding
  `SECRET_KEY` later still reads secrets encrypted with the install key, so it is safe to set one after onboarding.
- Mutating API calls reject cross-origin `Origin` headers (CSRF guard).
- KV values are private; attachments and raw `.eml` files are streamed through authenticated endpoints.
- HTML email is rendered in a `sandbox=""` iframe (scripts and same-origin access blocked).

**Single-org model:** this is one admin instance, not a multi-tenant SaaS. Admins/owners see all mailboxes; members can
use webmail but cannot open the admin console. Per-user mailbox isolation and IMAP/POP access are not implemented.

---

## Scope

Included: receiving via Email Routing, webmail, unlimited users/domains/mailboxes, subdomains, aliases, catch-all,
SMTP sending, provider tests, instance auto-reply, safe-word password recovery, activity log, Cloudflare provisioning.

Not included: IMAP/POP/JMAP, calendar/contacts, outbound attachments, scheduled send, spam scoring beyond what Cloudflare
does, multi-tenant isolation, custom-domain SSL automation.

---

## API map

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/health` | Liveness |
| `GET` | `/api/auth/state` | Setup required + current user |
| `POST` | `/api/auth/onboarding/token` · `/safe-word` | First-run steps 1 and 2 (only before setup) |
| `POST` | `/api/auth/setup`, `/api/auth/login`, `/api/auth/logout` | Auth |
| `POST` | `/api/auth/recover` | Reset a password with the safe word |
| `GET` | `/api/overview` | Dashboard counters, 7-day volume, activity |
| `GET` | `/api/cf/zones` | Zones the token can see |
| `POST` | `/api/domains` | Add apex or subdomain (provisions Cloudflare) |
| `POST` | `/api/domains/:id/verify` · `/retry` | Re-check DNS / retry provisioning |
| `PATCH` | `/api/domains/:id` | Status or catch-all mailbox |
| `GET/POST/PATCH/DELETE` | `/api/mailboxes` | Mailbox CRUD |
| `GET/POST/DELETE` | `/api/aliases` | Alias CRUD |
| `GET/POST/PATCH/DELETE` | `/api/users` | Users (creates an inbox) |
| `GET/POST/PATCH/DELETE` | `/api/smtp` | Sending providers |
| `POST` | `/api/smtp/:id/test` · `/default` | Test handshake / set default |
| `GET` | `/api/messages` | Folder, mailbox and search filtering |
| `GET/PATCH/DELETE` | `/api/messages/:id` | Reader, flags, delete |
| `POST` | `/api/messages/bulk` | read · unread · star · trash · archive · delete |
| `POST` | `/api/messages/send` | Send over SMTP and store in Sent |
| `GET` | `/api/folders` | Counts + mailbox navigation |
| `GET/PUT` | `/api/settings` | Instance settings, Worker name, auto-reply |
| `PUT/DELETE` | `/api/settings/cf-token` | Store or remove the Cloudflare token |
| `POST` | `/api/dev/inbound` | Store a simulated inbound message |

---

## Troubleshooting

| Symptom | Check |
| --- | --- |
| `Connect a Cloudflare API token first` | Token missing/removed; add it under Domains → API token |
| Token rejected | Missing one of Zone Read, DNS Edit, Email Routing Rules Edit, Zone Settings Edit |
| Domain `error` after adding | The message in the red box is Cloudflare's own error; fix permissions and press Retry |
| Subdomain rules fail | Add the subdomain once in Email Routing → Settings → Subdomains, then Retry |
| Mail not arriving | Domain status active, MX/SPF present, catch-all points at the Worker, recipient mailbox exists |
| Senders bounce with `550 5.1.1 Domain does not exist` | The domain is not an active zone on Cloudflare (check its nameservers) or Email Routing is not enabled for it |
| `SMTP test failed` | Wrong port/TLS pair (465 vs 587), wrong credentials, provider requires a verified From |
| Sending works but lands in spam | Configure the provider's SPF/DKIM/DMARC for the sending domain |
| Stored token/SMTP password stops working | The install key was lost (database reset) or `SECRET_KEY` was rotated; re-enter the token and provider passwords |
| Reset password returns 401 | Safe word is case-insensitive but must match; 10 failures in 15 minutes returns 429 |
| Auto-reply not sending | Needs a default SMTP account, a saved message, and a human sender; only one reply per sender per 24h |
