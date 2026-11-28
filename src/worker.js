// Cloudflare Worker: UI + API (fetch) and the scheduled forwarder (cron trigger).
// State lives in Workers KV (binding STATE). Composio is called over its REST API.

const BASE = "https://backend.composio.dev/api";
const USER_ID = "demo-user";
const DEFAULT_SENDER = String.raw`@(.*\.)?(claude\.ai|anthropic\.com)>?$`;

const composio = async (env, path, init = {}) => {
  const r = await fetch(`${BASE}${path}`, {
    ...init,
    headers: { "x-api-key": env.COMPOSIO_API_KEY, "content-type": "application/json" },
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j?.error?.message || `Composio ${r.status}`);
  return j;
};

const execute = async (env, tool, args) => {
  const j = await composio(env, `/v3.1/tools/execute/${tool}`, {
    method: "POST",
    body: JSON.stringify({ user_id: USER_ID, arguments: args }),
  });
  if (j.successful === false) throw new Error(j.error || `${tool} failed`);
  return j.data?.response_data ?? j.data ?? {};
};

const load = async (env) => (await env.STATE.get("state", "json")) ?? { forwarded: [] };
const save = (env, d) => env.STATE.put("state", JSON.stringify(d));

// ---- email body helpers ----
const b64 = (d) => {
  const bin = atob(d.replace(/-/g, "+").replace(/_/g, "/"));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
};
const looksHtml = (t) => /<(html|body|div|table|p|span|style)[\s>]/i.test(t || "");
function findPart(part, mime) {
  if (!part) return null;
  if (part.mimeType === mime && part.body?.data) return b64(part.body.data);
  for (const p of part.parts ?? []) { const r = findPart(p, mime); if (r) return r; }
  return null;
}
async function getBody(env, m, id) {
  let html = findPart(m.payload, "text/html");
  let text = findPart(m.payload, "text/plain");
  if (!html && !text) {
    const d = await execute(env, "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", { message_id: id, format: "full" });
    html = findPart(d.payload, "text/html");
    text = findPart(d.payload, "text/plain");
    if (!html && looksHtml(d.messageText)) html = d.messageText;
    text ||= d.messageText;
  }
  const t = m.messageText ?? m.message_text ?? m.snippet ?? "";
  if (!html && looksHtml(t)) html = t;
  return html ? { html } : { text: text || t };
}

// ---- the actual job ----
async function checkAndForward(env) {
  const db = await load(env);
  db.sender ||= DEFAULT_SENDER;
  if (!db.destination) throw new Error("Enter a destination email and save");
  let re;
  try { re = new RegExp(db.sender, "i"); } catch { throw new Error(`Invalid regex: ${db.sender}`); }

  const list = await execute(env, "GMAIL_FETCH_EMAILS", { query: "in:inbox", max_results: 50, include_payload: true });
  const messages = (list.messages ?? []).filter((m) => re.test(String(m.sender ?? m.from ?? "")));

  const sent = [];
  for (const m of messages.reverse()) { // oldest first
    const id = m.messageId ?? m.message_id ?? m.id;
    if (!id || db.forwarded.includes(id)) continue;

    const b = await getBody(env, m, id);
    const header = `---------- Forwarded message ----------\nFrom: ${m.sender ?? m.from ?? ""}\nDate: ${m.messageTimestamp ?? ""}\n\n`;
    const esc = (x) => x.replace(/&/g, "&amp;").replace(/</g, "&lt;");
    const body = b.html
      ? `<div style="font:13px sans-serif;color:#555;border-bottom:1px solid #ddd;margin-bottom:12px;padding-bottom:8px">${esc(header).replace(/\n/g, "<br>")}</div>${b.html}`
      : header + b.text;

    await execute(env, "GMAIL_SEND_EMAIL", {
      recipient_email: db.destination,
      subject: `Fwd: ${m.subject ?? "(no subject)"}`,
      body,
      is_html: !!b.html,
    });
    db.forwarded.push(id);
    db.forwarded = db.forwarded.slice(-500);
    await save(env, db); // persist after each send so we never double-forward
    sent.push(m.subject ?? id);
  }
  return sent;
}

// ---- HTTP ----
const json = (o, status = 200) => Response.json(o, { status });

function authorized(req, env) {
  if (!env.APP_PASSWORD) return true;
  const [, enc = ""] = (req.headers.get("authorization") || "").split(" ");
  let dec = "";
  try { dec = atob(enc); } catch {}
  return dec.split(":").slice(1).join(":") === env.APP_PASSWORD;
}

export default {
  async fetch(req, env) {
    if (!authorized(req, env))
      return new Response("Auth required", { status: 401, headers: { "WWW-Authenticate": 'Basic realm="Email Forwarder"' } });

    const { pathname } = new URL(req.url);
    try {
      if (pathname === "/api/state") {
        const db = await load(env);
        const acc = await composio(env, `/v3/connected_accounts?user_ids=${USER_ID}&statuses=ACTIVE`).catch(() => null);
        return json({ ...db, forwarded: undefined, connected: (acc?.items?.length ?? 0) > 0 });
      }
      if (pathname === "/api/connect" && req.method === "POST") {
        const j = await composio(env, "/v3/connected_accounts/link", {
          method: "POST",
          body: JSON.stringify({ auth_config_id: env.GMAIL_AUTH_CONFIG_ID, user_id: USER_ID }),
        });
        return json({ url: j.redirect_url ?? j.redirectUrl });
      }
      if (pathname === "/api/settings" && req.method === "POST") {
        const b = await req.json();
        const sender = (b.sender || DEFAULT_SENDER).trim();
        try { new RegExp(sender); } catch { return json({ error: "sender is not a valid regex" }, 400); }
        const db = await load(env);
        await save(env, { ...db, sender, destination: (b.destination || db.destination || "").trim() });
        return json({ ok: true });
      }
      if (pathname === "/api/check" && req.method === "POST")
        return json({ forwarded: await checkAndForward(env) });
    } catch (e) {
      return json({ error: e.message }, 500);
    }
    return env.ASSETS.fetch(req);
  },

  // Cron trigger (see wrangler.toml)
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(checkAndForward(env).catch((e) => console.error(e.message)));
  },
};
