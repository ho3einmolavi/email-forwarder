# Email Forwarder

A small Cloudflare Worker that watches your Gmail inbox and automatically forwards
emails from chosen senders to another address. Gmail access goes through
[Composio](https://composio.dev), so you never handle Google OAuth yourself.

- Sender is a **regex** (e.g. everything from Claude and Anthropic).
- Forwards **HTML emails with their styling intact**; plain-text emails stay plain text.
- Runs on a **Cloudflare cron** (every 2 minutes by default). No server to keep alive.
- Remembers what it already forwarded, so nothing is sent twice.
- Free to run on Cloudflare's free plan.

## How it works

```
Cloudflare cron (every 2 min)
        |
        v
  Worker  --Composio-->  Gmail: fetch latest 50 inbox emails
        |                       filter: sender matches your regex
        |                       skip: already forwarded (stored in KV)
        v
  Worker  --Composio-->  Gmail: send each new match to the destination
```

The web page is only for setup (connect Gmail, set sender and destination) and for
running a manual check. The forwarding itself happens on the cron schedule.

## Project layout

| Path | Purpose |
| --- | --- |
| `src/worker.js` | The Worker: API, forwarding logic, cron handler |
| `public/index.html` | Setup page |
| `wrangler.toml` | Worker config (KV binding, cron schedule, assets) |
| `.dev.vars` | Local secrets (git-ignored) |
| `.dev.vars.example` | Template for `.dev.vars` |

## Prerequisites

- Node.js 20 or newer
- A free [Cloudflare account](https://dash.cloudflare.com/sign-up)
- A free [Composio account](https://platform.composio.dev)

## 1. Composio setup

1. Sign in at https://platform.composio.dev.
2. **API key:** go to Settings, then API Keys, and create or copy a key.
   It must have **tool execution (write)** permission. A key without it fails with
   `This API key does not have the permissions required ... tool_execution`.
3. **Auth config:** go to Auth Configs, click Create Auth Config, choose the
   **Gmail** toolkit, and pick Composio-managed auth (no Google Cloud setup needed).
   Copy its ID. It looks like `ac_xxxxxxxx`.

Menu names in the dashboard change from time to time. Look for "API Keys" and
"Auth Configs" if a label differs.

## 2. Run locally

```bash
npm install
cp .dev.vars.example .dev.vars   # then fill in the values
npm run dev
```

`.dev.vars`:

```
COMPOSIO_API_KEY=your_key
GMAIL_AUTH_CONFIG_ID=ac_xxxxxxxx
# APP_PASSWORD=optional
```

Open the URL Wrangler prints (usually http://localhost:8787). Local mode uses a
simulated KV store, so local state is separate from your deployed one.

## 3. Deploy to Cloudflare

```bash
npx wrangler login
```

Create the KV store that holds your settings and the forwarded list:

```bash
npx wrangler kv namespace create STATE
```

Paste the printed `id` into `wrangler.toml` under `[[kv_namespaces]]`.

Set the secrets (each command prompts for the value):

```bash
npx wrangler secret put COMPOSIO_API_KEY
npx wrangler secret put GMAIL_AUTH_CONFIG_ID
npx wrangler secret put APP_PASSWORD     # optional, see Security
```

Deploy:

```bash
npm run deploy
```

Wrangler prints your URL, for example `https://email-forwarder.<subdomain>.workers.dev`.
The first time, it asks you to register a `workers.dev` subdomain. A brand-new
subdomain can take 5 to 60 minutes before HTTPS works. Until then you may see
`ERR_SSL_VERSION_OR_CIPHER_MISMATCH`. The cron still runs in the meantime.

## 4. Usage

Open your Worker URL and:

1. **Connect Gmail.** Click the button, approve access in the window that opens.
   The status line shows "Gmail: connected" afterwards (reload the page).
2. **Sender regex.** The field is pre-filled with a pattern for Claude and Anthropic:
   ```
   @(.*\.)?(claude\.ai|anthropic\.com)>?$
   ```
3. **Destination email.** Where matching emails should be sent.
4. Click **Save settings**.
5. Click **Check & forward now** to test. The result lists the subjects it forwarded.

After that the cron does the work automatically. You can close the page.

### Sender regex examples

The regex is tested, case-insensitively, against the email's From value, which can
look like `Claude <no-reply@anthropic.com>`.

| Goal | Regex |
| --- | --- |
| Claude and Anthropic, incl. subdomains | `@(.*\.)?(claude\.ai\|anthropic\.com)>?$` |
| Also `claude.com` | `@(.*\.)?(claude\.(ai\|com)\|anthropic\.com)>?$` |
| One exact address | `^.*alerts@bank\.com>?$` |
| Anyone at a domain | `@bank\.com>?$` |
| Several names | `^(alerts\|noreply)@` |
| Loose match anywhere | `claude\|anthropic` |

(In the table, `\|` is only escaped for Markdown. In the field, type a plain `|`.)

Escape dots as `\.`. An unescaped `.` matches any character. If the regex is
invalid, saving returns an error.

### Behavior and limits

- Only the **latest 50 inbox emails** are checked each run. Older matches are not found.
- Emails already forwarded are remembered (the last 500 IDs) and skipped.
- The first run may forward recent emails that match, including old ones.
  To avoid that, set the regex to something that matches nothing, run a check, then
  set the real one. Or accept the first batch.
- Forwarded mail is sent from **your own Gmail account** as a new message
  with the subject `Fwd: <original subject>` and a small "Forwarded message" header.
  It is not Gmail's native forward, so attachments are not carried over.
- To change the schedule, edit `crons` in `wrangler.toml` and redeploy.
  Cron uses standard syntax, for example `*/5 * * * *` for every 5 minutes.

## Monitoring and debugging

Watch live logs, including cron runs:

```bash
npx wrangler tail
```

Common problems:

| Symptom | Cause and fix |
| --- | --- |
| `Invalid API key` (401) | Wrong or mistyped key. Copy the project API key again and re-run `wrangler secret put COMPOSIO_API_KEY`. |
| `...requires "tool_execution" write access` | The key lacks permission. Enable tool execution on the key, or create a new one. |
| Page says "not connected" | Click Connect Gmail and finish the Google consent. Make sure the key and auth config are from the same Composio project. |
| `Enter a destination email and save` | Fill in the destination and click Save settings. |
| Nothing forwarded | Check the regex against the real From address; check `wrangler tail` for errors; remember only the latest 50 emails are scanned. |
| Email arrives as plain text | The original had no HTML part, or Composio returned a different field name. Share the `wrangler tail` output to adjust. |
| HTTPS error on a new `workers.dev` URL | Certificate still being issued. Wait and retry. |

## Security

- Secrets (`COMPOSIO_API_KEY` and others) are stored as Cloudflare secrets and are
  never written to the repo. `.dev.vars` and `.env` are git-ignored.
- **The page has no login unless you set `APP_PASSWORD`.** Anyone who finds the URL
  could change the destination address and redirect your mail. Setting the secret
  adds a browser login prompt (any username, your password):
  ```bash
  npx wrangler secret put APP_PASSWORD
  ```
- Preview URLs are on by default and give the Worker extra public addresses.
  Disable them by adding `preview_urls = false` to `wrangler.toml`.
- The app is single-user (the Composio user ID is hardcoded as `demo-user`).
  Supporting several users would need a login and per-user state in KV.

## Updating and removing

- Change code or config, then run `npm run deploy` again.
- Disconnect Gmail by deleting the connected account in the Composio dashboard.
- Remove everything: `npx wrangler delete`, then delete the `STATE` KV namespace in the
  Cloudflare dashboard.
