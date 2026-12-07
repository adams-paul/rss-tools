// ═══════════════════════════════════════════════════════════════════════════
// CLICKCOUNT WORKER v1.1
// ═══════════════════════════════════════════════════════════════════════════
// Changes in v1.1:
//   - Admin UI is now served directly by this Worker (GET /) instead of a
//     separate static page on GitHub/Cloudflare Pages. Single-file
//     deployment: paste this into a Worker and you're done.
// Standalone click-counting redirector for links FeedServe's JSON output
// generates. Splits counts into "human" and "bot" using User-Agent
// filtering (link-preview crawlers, known bots, common HTTP client
// libraries). Not bulletproof -- User-Agents are spoofable -- but filters
// the common case of chat-app/social link-preview fetches.
//
// Bindings required:
//   FEEDGATE_KV -- KV Namespace binding (shared with FeedGate/FeedServe)
//   ADMIN_KEY   -- Secret (authenticates the Admin UI)
// ═══════════════════════════════════════════════════════════════════════════

const BOT_UA_PATTERNS = [
    "slackbot", "discordbot", "facebookexternalhit", "twitterbot", "telegrambot",
    "whatsapp", "linkedinbot", "pinterest", "redditbot", "skypeuripreview",
    "vkshare", "w3c_validator", "googlebot", "bingbot", "yandexbot",
    "duckduckbot", "baiduspider", "applebot", "ahrefsbot", "semrushbot",
    "mj12bot", "bytespider", "gptbot", "ccbot", "claudebot", "curl", "wget",
    "python-requests", "go-http-client", "node-fetch", "postmanruntime",
    "headlesschrome", "phantomjs"
];

function isBot(userAgent) {
    const ua = (userAgent || "").toLowerCase();
    if (!ua) return true; // no User-Agent at all -- treat as bot
    return BOT_UA_PATTERNS.some(p => ua.includes(p));
}

// Strips common tracking params and a trailing slash before hashing, so the
// same destination with different tracking tags counts as one link. The
// actual redirect always uses the untouched original URL -- normalization
// only affects the counting key.
function normalizeUrl(raw) {
    try {
        const u = new URL(raw);
        ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content", "fbclid", "gclid"]
            .forEach(p => u.searchParams.delete(p));
        let s = u.toString();
        if (s.endsWith("/") && u.pathname !== "/") s = s.slice(0, -1);
        return s;
    } catch (e) {
        return raw;
    }
}

async function hashKey(s) {
    const data = new TextEncoder().encode(s);
    const digest = await crypto.subtle.digest("SHA-256", data);
    return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

function safeParse(raw, fallback) {
    if (!raw) return fallback;
    try { return JSON.parse(raw); } catch (e) { return fallback; }
}

function jsonResponse(obj, status) {
    return new Response(JSON.stringify(obj), {
        status: status || 200,
        headers: { "Content-Type": "application/json" }
    });
}

export default {
    async fetch(request, env) {
        const url = new URL(request.url);

        // ── Redirect + count ──
        if (url.pathname === "/r") {
            const dest = url.searchParams.get("u");
            if (!dest) return new Response("Missing u param", { status: 400 });

            let destUrl;
            try { destUrl = new URL(dest); } catch (e) { return new Response("Invalid URL", { status: 400 }); }
            if (destUrl.protocol !== "http:" && destUrl.protocol !== "https:") {
                return new Response("Invalid URL scheme", { status: 400 });
            }

            const title = url.searchParams.get("t") || "";
            const normalized = normalizeUrl(dest);
            const key = "click:" + await hashKey(normalized);
            const bot = isBot(request.headers.get("User-Agent") || "");

            const existing = safeParse(await env.FEEDGATE_KV.get(key), null) || { url: dest, title: "", human: 0, bot: 0 };
            if (!existing.title && title) existing.title = title;
            if (bot) existing.bot = (existing.bot || 0) + 1;
            else existing.human = (existing.human || 0) + 1;

            await env.FEEDGATE_KV.put(key, JSON.stringify(existing));

            return Response.redirect(dest, 302);
        }

        // ── Admin API ──
        if (url.pathname.startsWith("/api/")) {
            if (!env.ADMIN_KEY || request.headers.get("X-ClickCount-Secret") !== env.ADMIN_KEY) {
                return jsonResponse({ error: "Unauthorized" }, 401);
            }

            if (url.pathname === "/api/counts" && request.method === "GET") {
                const list = await env.FEEDGATE_KV.list({ prefix: "click:" });
                const results = await Promise.all(list.keys.map(async k => {
                    const rec = safeParse(await env.FEEDGATE_KV.get(k.name), null);
                    if (!rec) return null;
                    const human = rec.human || 0, bot = rec.bot || 0;
                    return { url: rec.url, title: rec.title || "", human, bot, total: human + bot };
                }));
                const clean = results.filter(Boolean).sort((a, b) => b.total - a.total);
                return jsonResponse(clean);
            }

            return jsonResponse({ error: "Not Found" }, 404);
        }

        // ── Admin UI ──
        return new Response(renderUI(), { headers: { "Content-Type": "text/html;charset=UTF-8" } });
    }
};

function renderUI() {
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>ClickCount Admin</title>
<style>
  body {
    background: white;
    color: black;
    font-family: Verdana, sans-serif;
    max-width: 900px;
    margin: 40px auto;
    padding: 0 20px;
  }
  h1 { font-size: 1.2em; }
  h2 {
    font-size: 1em;
    margin-top: 32px;
    padding: 8px 10px;
    background: #f0f0f0;
  }
  label {
    display: block;
    margin-top: 16px;
    font-size: 0.9em;
    font-weight: bold;
  }
  input[type="password"] {
    width: 100%;
    padding: 6px;
    margin-top: 4px;
    font-family: Verdana, sans-serif;
    font-size: 0.9em;
    box-sizing: border-box;
    border: 1px solid #ccc;
  }
  button {
    padding: 8px 14px;
    font-family: Verdana, sans-serif;
    cursor: pointer;
    border: 1px solid #ccc;
    background: #eee;
    border-radius: 0;
  }
  button:hover { background: #e0e0e0; }
  .buttons {
    margin-top: 20px;
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
    align-items: center;
  }
  .btn-link {
    font-size: 0.8em;
    color: #666;
    border: none;
    background: none;
    text-decoration: underline;
    padding: 0;
  }
  .note {
    font-size: 0.8em;
    color: #555;
    margin-top: 4px;
  }
  table {
    width: 100%;
    border-collapse: collapse;
    margin-top: 10px;
    font-size: 0.85em;
  }
  th, td {
    text-align: left;
    padding: 8px;
    border-bottom: 1px solid #eee;
    word-break: break-word;
  }
  th { background: #f0f0f0; }
  td.num { text-align: right; white-space: nowrap; }
  a { color: #000; }
</style>
</head>
<body>

<h1>ClickCount Admin</h1>

<div id="loginView">
  <label>Admin Key</label>
  <input type="password" id="loginKey" onkeydown="if(event.key==='Enter')connect()">
  <div class="buttons"><button onclick="connect()">Connect</button></div>
  <p id="loginMsg" class="note" style="display:none;color:red">Incorrect key.</p>
</div>

<div id="mainView" style="display:none">
  <button class="btn-link" onclick="logout()">[Disconnect]</button>
  <div class="buttons">
    <button onclick="load()">Refresh</button>
  </div>

  <h2>Click Counts</h2>
  <p class="note">Sorted by total clicks, highest first. Bot counts are filtered by User-Agent and are approximate.</p>
  <div id="tableWrap">Loading...</div>
</div>

<script>
  let KEY = "";

  async function req(path) {
    const r = await fetch(path, { headers: { "X-ClickCount-Secret": KEY } });
    if (!r.ok) {
      if (r.status === 401) { logout(); throw new Error("Unauthorized"); }
      throw new Error("HTTP " + r.status);
    }
    return r.json();
  }

  async function connect() {
    KEY = document.getElementById("loginKey").value.trim();
    try {
      await req("/api/counts");
      localStorage.setItem("cc_key", KEY);
      document.getElementById("loginView").style.display = "none";
      document.getElementById("mainView").style.display = "block";
      load();
    } catch (e) {
      document.getElementById("loginMsg").style.display = "block";
    }
  }

  function logout() {
    localStorage.removeItem("cc_key");
    location.reload();
  }

  function esc(s) {
    return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  async function load() {
    const wrap = document.getElementById("tableWrap");
    wrap.innerText = "Loading...";
    try {
      const rows = await req("/api/counts");
      if (!rows.length) {
        wrap.innerHTML = '<p class="note">No clicks recorded yet.</p>';
        return;
      }
      const body = rows.map(r => \`<tr>
        <td>\${esc(r.title) || '<span class="note">(no title captured)</span>'}</td>
        <td><a href="\${esc(r.url)}" target="_blank" rel="noopener noreferrer">\${esc(r.url)}</a></td>
        <td class="num">\${r.human}</td>
        <td class="num">\${r.bot}</td>
        <td class="num"><strong>\${r.total}</strong></td>
      </tr>\`).join("");
      wrap.innerHTML = \`<table>
        <thead><tr><th>Title</th><th>Item URL</th><th>Human Clicks</th><th>Bot Clicks</th><th>Total</th></tr></thead>
        <tbody>\${body}</tbody>
      </table>\`;
    } catch (e) {
      wrap.innerHTML = '<p class="note">Failed to load counts.</p>';
    }
  }

  window.onload = () => {
    const saved = localStorage.getItem("cc_key");
    if (saved) {
      document.getElementById("loginKey").value = saved;
      connect();
    }
  };
</script>

</body>
</html>`;
}