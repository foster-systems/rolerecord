# Host RoleRecord yourself

RoleRecord is open source and charges no fee to host it yourself; you pay
Cloudflare for your own account (Workers Paid). Hosting by RoleRecord at
rolerecord.com is an optional extra.

RoleRecord's server is one Cloudflare Worker: an MCP connector behind OAuth,
with one Durable Object per person holding that person's own SQLite database,
in the EU jurisdiction. These steps take a fresh Cloudflare account to an
assistant that saves and reads your career record on your own server. A
self-hosted server has no trial, no payment and no deletion of unpaid accounts.

The code is under the AGPL-3.0 or later ([LICENSE](../LICENSE)): if you run a changed
version for others, offer them its source.

## What you need

- Node 22 or newer, and git.
- A Cloudflare account on Workers Paid, with R2 turned on (dashboard → R2).
- A domain on that account, or none: the Worker can answer on `workers.dev`.

## 1. Build

```bash
git clone https://github.com/foster-systems/rolerecord.git
cd rolerecord
npm ci
npm run build
cd packages/worker
npx wrangler login
```

Every `wrangler` command below runs in `packages/worker`.

## 2. Create the storage

```bash
npx wrangler kv namespace create OAUTH_KV
npx wrangler r2 bucket create rolerecord-dumps -J eu
```

The KV namespace holds OAuth clients and tokens; the bucket holds the copies
the admin `dump` command takes. Note the KV namespace's id.

## 3. Configure the Worker

Edit `packages/worker/wrangler.jsonc`:

- `name`: your Worker's name, such as `rolerecord`.
- `routes`: your host, `[{ "pattern": "career.example.com", "custom_domain": true }]`.
  Without a domain, delete `routes` and set `"workers_dev": true`; the host is
  then `<name>.<your-subdomain>.workers.dev`.
- `kv_namespaces`: the id from step 2.
- `r2_buckets`: `bucket_name` is your bucket, `rolerecord-dumps`.
- `vars`: `MAIL_ORIGIN` is `https://<host>`. Unless you set up sign-in by
  email with Turnstile (step 4), `TURNSTILE_CHECK` is `"off"` and
  `TURNSTILE_SITE_KEY` is `""`.
- Delete the `env` block: it is rolerecord.com's staging.

The rest works as it is on a new account.

## 4. Set the secrets

`ADMIN_SECRET` guards the operator routes, `/admin/*`. Make one, keep it, and
paste it when asked:

```bash
openssl rand -hex 32
npx wrangler secret put ADMIN_SECRET
```

That is all a server with access codes needs. Leave the rest unset:
`STRIPE_API_KEY` (unset, the server is self-hosted: no trial, no payment),
`RESEND_WEBHOOK_SECRET` (rolerecord.com's support mail) and `EMAIL_HASH_KEY`
(only accounts made before addresses were kept need it).

**Sign-in by email**, optional: people sign in with a six-digit code sent by
mail, and the first sign-in creates the account, with no enrolment. It needs:

- `RESEND_API_KEY`, a [Resend](https://resend.com) API key that can send from
  your domain, as a secret, and `SIGN_IN_FROM` in `vars`, the sender address.
- A bot check: a Turnstile widget listing your Worker's hostname, its secret key
  as the secret `TURNSTILE_SECRET`, its site key as `TURNSTILE_SITE_KEY` and
  `TURNSTILE_CHECK` `"on"`; or
  `TURNSTILE_CHECK` `"off"`. Per-address and per-network limits apply either way.

## 5. Deploy and check

```bash
npx wrangler deploy
npx wrangler r2 bucket lifecycle set rolerecord-dumps --file r2-lifecycle.json -J eu -y
curl -s https://<host>/healthz
```

The lifecycle rule deletes each copy in the bucket after 7 days. `/healthz`
must answer `"ok":true` and `"jurisdiction":"eu"`.

## 6. Enrol yourself

From the repository's root, with the admin secret pasted at the prompt:

```bash
read -rs ADMIN_SECRET && export ADMIN_SECRET
ROLERECORD_ORIGIN=https://<host> node scripts/admin.mjs enrol "Your name"
```

It prints the account's id and its access code, `glg_…`, once; the server
keeps only its hash, so store the code like a password. `node scripts/admin.mjs`
alone lists the other commands, such as `list` and `delete <tenantId>`.

## 7. Connect your assistant

1. In claude.ai: **Customize → Connectors → Add custom connector**, URL
   `https://<host>/mcp`, name **RoleRecord**, **Connect**. Another client
   connects only if its sign-in callback is one `consent.ts`
   `redirectAllowed` takes: Claude's, Cursor's or one on your own machine.
2. On the page that opens, click **Have an access code?**, paste the code,
   **Connect**, then **Continue to your assistant**.
3. Add the skill as an upload, not the plugin, whose connector is
   rolerecord.com's: in Claude, **Customize → Skills**, **+**, **Create skill**, **Upload a skill**, with
   `rolerecord.zip` from this repository's release `skill`.
4. In a new conversation, say "RoleRecord".

## Try it locally

After step 1, the server runs on your machine, in `packages/worker`:

```bash
printf 'ADMIN_SECRET=%s\n' "$(openssl rand -hex 32)" > .env
npx wrangler dev --local --local-upstream localhost:8787
```

`http://localhost:8787/healthz` answers, and step 6 works with
`ROLERECORD_ORIGIN=http://localhost:8787` and the secret from `.env`. An assistant
in the cloud cannot reach it, so connect one after deploying.

## Update

Pull, then `npm ci`, `npm run build` and `npx wrangler deploy`. Secrets and
data stay.
