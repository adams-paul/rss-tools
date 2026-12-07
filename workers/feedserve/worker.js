// ═══════════════════════════════════════════════════════════════════════════
// FEEDSERVE WORKER v1.6
// ═══════════════════════════════════════════════════════════════════════════
// Changes in v1.3:
//   - buildLandingPage(): removed border-radius from subscribe box.
//   - resolveDisplayConfig(): all proxy boolean display fields now default on.
// RETAINED FEATURES:
//   - Landing Page and Widget rendering engines.
//   - Fallback rendering configurations.
//   - Admin endpoints for Configs.
// ═══════════════════════════════════════════════════════════════════════════

const FEEDGATE_BASE_URL = "https://feedgate.your-subdomain.workers.dev";
const CLICKCOUNT_BASE_URL = "https://clickcount.your-subdomain.workers.dev";
const ONE_YEAR_IN_SECONDS = 31536000;

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, {
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, PUT, DELETE, HEAD, OPTIONS",
          "Access-Control-Allow-Headers": "Cache-Control, Pragma, Content-Type, X-FeedServe-Secret",
          "Access-Control-Max-Age": "86400",
        },
      });
    }

    const url = new URL(request.url);

    // ── Admin API Routes ──
    if (url.pathname.startsWith("/api/")) {
      const corsHeaders = {
        "Access-Control-Allow-Origin": "*",
        "Content-Type": "application/json"
      };

      if (!env.ADMIN_KEY || request.headers.get("X-FeedServe-Secret") !== env.ADMIN_KEY) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers: corsHeaders });
      }

      const path = url.pathname.replace("/api/", "");
      const parts = path.split("/");

      if (request.method === "GET" && path === "config") {
        return new Response(JSON.stringify({ feedgateBase: FEEDGATE_BASE_URL }), { headers: corsHeaders });
      }

      if (path === "settings/allowed-domains") {
        if (request.method === "GET") {
          const raw = await env.FEEDGATE_KV.get("settings:allowed_domains");
          return new Response(JSON.stringify({ domains: safeParse(raw, []) }), { headers: corsHeaders });
        }
        if (request.method === "PUT") {
          let body;
          try { body = await request.json(); } catch (e) {
            return new Response(JSON.stringify({ error: "Invalid JSON Payload" }), { status: 400, headers: corsHeaders });
          }
          const domains = Array.isArray(body.domains) ? body.domains.map(d => d.trim()).filter(Boolean) : [];
          await env.FEEDGATE_KV.put("settings:allowed_domains", JSON.stringify(domains));
          return new Response(JSON.stringify({ success: true }), { headers: corsHeaders });
        }
      }

      if (request.method === "GET" && path === "gates") {
        const list = await env.FEEDGATE_KV.list({ prefix: "gate:" });
        const result = await Promise.all(list.keys.map(async (k) => {
          const slug = k.name.substring(5);
          const gateRaw = await env.FEEDGATE_KV.get(k.name);
          const gate = safeParse(gateRaw, {});
          const serveRaw = await env.FEEDGATE_KV.get("serve:" + slug);
          return {
            slug,
            feedTitle: gate?.proxy?.title || slug,
            hasServeConfig: !!serveRaw,
            legacyProxy: gate?.proxy || {},
            legacyWidget: gate?.widget || {}
          };
        }));
        return new Response(JSON.stringify(result), { headers: corsHeaders });
      }

      if (request.method === "GET" && path === "feeds") {
        const list = await env.FEEDGATE_KV.list({ prefix: "serve:" });
        const result = await Promise.all(list.keys.map(async (k) => {
          const slug = k.name.substring(6);
          const serveRaw = await env.FEEDGATE_KV.get(k.name);
          const serve = safeParse(serveRaw, {});
          return { slug, title: serve.title || slug };
        }));
        return new Response(JSON.stringify(result), { headers: corsHeaders });
      }

      if (parts[0] === "feeds" && parts[1]) {
        const slug = parts[1];

        // Push Items Data API
        if (parts[2] === "items" && request.method === "PUT") {
          try {
            const body = await request.json();
            let ttl = ONE_YEAR_IN_SECONDS;
            if (body._ttl && typeof body._ttl === "number") ttl = Math.max(60, body._ttl);
            await env.FEEDGATE_KV.put("items:" + slug, JSON.stringify(body), { expirationTtl: ttl });
            return new Response(JSON.stringify({ success: true, ttl }), { headers: corsHeaders });
          } catch (e) {
            return new Response(JSON.stringify({ error: "Invalid JSON Payload" }), { status: 400, headers: corsHeaders });
          }
        }

        // Config API
        if (request.method === "GET") {
          const serveRaw = await env.FEEDGATE_KV.get("serve:" + slug);
          if (!serveRaw) return new Response(`No FeedServe config for slug: ${slug}`, { status: 404, headers: { "Access-Control-Allow-Origin": "*", "Content-Type": "text/plain" } });
          return new Response(serveRaw, { headers: corsHeaders });
        }
        if (request.method === "PUT") {
          let body;
          try { body = await request.json(); } catch (e) {
            return new Response(JSON.stringify({ error: "Invalid JSON Payload" }), { status: 400, headers: corsHeaders });
          }
          if (!body.sourceSlug) body.sourceSlug = slug;
          await env.FEEDGATE_KV.put("serve:" + slug, JSON.stringify(body));
          return new Response(JSON.stringify({ success: true }), { headers: corsHeaders });
        }
        if (request.method === "DELETE") {
          await env.FEEDGATE_KV.delete("serve:" + slug);
          return new Response(JSON.stringify({ success: true }), { headers: corsHeaders });
        }
      }

      return new Response("Not Found", { status: 404, headers: { "Access-Control-Allow-Origin": "*", "Content-Type": "text/plain" } });
    }

    // ── Public Display Routes ──
    const slug = url.pathname.substring(1);
    const mode = url.searchParams.get("mode");
    const format = url.searchParams.get("format");

    if (!slug) return new Response("FeedServe v1.6 Active.", { status: 200 });

    const gateRaw = await env.FEEDGATE_KV.get("gate:" + slug);
    const gate = safeParse(gateRaw, null);
    const serveRaw = await env.FEEDGATE_KV.get("serve:" + slug);
    const serveConfig = safeParse(serveRaw, null);

    const sourceSlug = serveConfig?.sourceSlug || slug;
    let itemData = null;
    const itemsRaw = await env.FEEDGATE_KV.get("items:" + sourceSlug, { cacheTtl: 30 });


    if (itemsRaw) {
      itemData = safeParse(itemsRaw, null);
    } else if (serveConfig?.sourceJsonUrl) {
      // Fallback path — currently unused by any live serve: config, kept for feeds sourced outside FeedGate
      try {
        const res = await fetch(serveConfig.sourceJsonUrl, { headers: { 'Accept': 'application/feed+json, application/json' } });
        if (res.ok) itemData = await res.json();
        else console.error(`FeedServe: sourceJsonUrl fetch failed for ${slug}: HTTP ${res.status}`);
      } catch (e) { console.error(`FeedServe: sourceJsonUrl fetch error for ${slug}:`, e); }
    }

    itemData = itemData || { items: [] };

    if (format === "json") {
      const allowedRaw = await env.FEEDGATE_KV.get("settings:allowed_domains");
      const allowedDomains = safeParse(allowedRaw, []);
      const origin = request.headers.get("Origin");

      if (allowedDomains.length > 0 && origin) {
        const isAllowed = allowedDomains.some(d => origin === d || origin === d.replace(/\/+$/, ""));
        if (!isAllowed) {
          return new Response(JSON.stringify({ error: "Origin not allowed" }), {
            status: 403,
            headers: { "Content-Type": "application/json" }
          });
        }
      }

      const trackedItems = (itemData.items || []).map(it => {
        const dest = it.url || it.link || "";
        return dest ? { ...it, original_url: dest, url: trackedLink(dest, it.title), link: trackedLink(dest, it.title) } : it;
      });
      const trackedItemData = { ...itemData, items: trackedItems };

      const corsOrigin = (allowedDomains.length > 0 && origin) ? origin : "*";
      return new Response(JSON.stringify(trackedItemData), {
        headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": corsOrigin }
      });
    }

    if (format === "rss") {
      if (!gate && !serveConfig) {
        return new Response("Not Found", { status: 404, headers: { "Content-Type": "text/plain" } });
      }
      const rssConfig = resolveDisplayConfig(serveConfig, gate, url);
      const selfUrl = `${url.origin}/${slug}?format=rss`;
      return new Response(buildRss(itemData.items, rssConfig, slug, selfUrl), {
        headers: {
          "Content-Type": "application/rss+xml;charset=UTF-8",
          "Access-Control-Allow-Origin": "*",
          "Cache-Control": "public, max-age=60"
        }
      });
    }

    if (!gate && !serveConfig) {
      return new Response("Not Found", { status: 404, headers: { "Content-Type": "text/plain" } });
    }

    const displayConfig = resolveDisplayConfig(serveConfig, gate, url);

    if (mode === "widget") {
      return serveResponse(buildWidget(itemData.items, displayConfig), "html");
    }

    const userAgent = request.headers.get("User-Agent") || "";
    const acceptHeader = request.headers.get("Accept") || "";
    const isRealBrowser = userAgent.includes("Mozilla") && acceptHeader.includes("text/html");

    if (isRealBrowser) {
      return serveResponse(buildLandingPage(itemData.items, displayConfig, slug, `${url.origin}/${slug}`), "html");
    }

    return Response.redirect(`${FEEDGATE_BASE_URL}/${slug}`, 302);
  }
};

// ── Rendering Configuration Resolver ───────────────────────────────────────

function resolveDisplayConfig(serveConfig, gate, url) {
  const p = url.searchParams;
  const isServe = !!serveConfig;

  const base = serveConfig || {
    title: gate?.proxy?.title || "",
    description: gate?.proxy?.description || "",
    website: gate?.proxy?.website || "",
    proxy: gate?.proxy || {},
    widget: gate?.widget || {}
  };

  const pb = base.proxy || {};
  const wb = base.widget || {};

  const parseLen = (val) => (val === null || val === undefined || val === "" || isNaN(parseInt(val, 10))) ? null : parseInt(val, 10);
  const getBool = (key, def) => p.has(key) ? p.get(key) === "true" : def;
  const getInt = (key, def) => { if (!p.has(key) || p.get(key) === "") return def; const n = parseInt(p.get(key), 10); return isNaN(n) ? def : n; };
  const getStr = (key, def) => p.has(key) ? p.get(key) : def;

  let btns = Array.isArray(wb.btns) ? wb.btns : [];
  if (p.has("btns")) {
    try {
      const parsedBtns = JSON.parse(p.get("btns"));
      if (Array.isArray(parsedBtns)) btns = parsedBtns;
    } catch (e) { console.error("FeedServe: invalid btns query param", e); }
  }

  return {
    title: base.title || "FeedGate",
    description: base.description || "",
    website: base.website || "",
    proxy: {
      maxItems: parseLen(pb.maxItems) ?? 20,
      maxTitleLen: parseLen(pb.maxTitleLen),
      showDate: pb.showDate !== false,
      showAuthor: pb.showAuthor !== false,
      showSource: pb.showSource !== false,
      showDesc: pb.showDesc !== false,
      descLen: parseLen(pb.descLen) ?? (isServe ? 120 : null),
      descHtml: pb.descHtml !== false,
      showContent: pb.showContent !== false,
      contLen: parseLen(pb.contLen) ?? (isServe ? 240 : null),
      contHtml: pb.contHtml !== false,
      site: getStr("site", pb.site || ""),
      noStyle: getBool("nostyle", !!pb.noStyle)
    },
    widget: {
      maxItems: getInt("maxItems", parseLen(wb.maxItems) ?? 100),
      maxTitleLen: getInt("maxTitleLen", parseLen(wb.maxTitleLen)),
      font: getStr("font", wb.font || "Verdana"),
      bg: getStr("bg", wb.bg || "grey"),
      newTab: p.has("newtab") ? p.get("newtab") !== "false" : (wb.newTab !== false),
      site: getStr("site", wb.site || ""),
      showSearch: getBool("showSearch", !!wb.showSearch),
      showSources: getBool("showSources", !!wb.showSources),
      showDate: getBool("showDate", wb.showDate !== false),
      showAuthor: getBool("showAuthor", wb.showAuthor !== false),
      showSource: getBool("showSource", !!wb.showSource),
      showDesc: getBool("showDesc", wb.showDesc !== false),
      descLen: getInt("descLen", parseLen(wb.descLen) ?? (isServe ? 240 : null)),
      descHtml: getBool("descHtml", !!wb.descHtml),
      showContent: getBool("showContent", !!wb.showContent),
      contLen: getInt("contLen", parseLen(wb.contLen) ?? (isServe ? 240 : null)),
      contHtml: getBool("contHtml", !!wb.contHtml),
      btns: btns
    }
  };
}

// ── Rendering Logic: Landing Page ───────────────────────────────────────────

function buildLandingPage(items, config, slug, selfUrl) {
  const cfg = config.proxy;
  const fullUrl = selfUrl;

  const itemsToDisplay = (items || []).slice(0, cfg.maxItems);

  const list = itemsToDisplay.length > 0 ? itemsToDisplay.map(it => {
    let displayTitle = it.title || "No Title";
    displayTitle = displayTitle.replace(/[\p{Extended_Pictographic}\u200d\ufe0f]/gu, "").replace(/\s{2,}/g, " ").trim();
    if (cfg.maxTitleLen === 0) { displayTitle = ""; }
    else if (cfg.maxTitleLen > 0) { displayTitle = displayTitle.length > cfg.maxTitleLen ? displayTitle.slice(0, cfg.maxTitleLen) + "…" : displayTitle; }

    const itLink = it.url || it.link;
    const itDesc = it.summary || it.description || "";
    const itCont = it.content_html || it.content_text || it.content || "";
    const itDate = it.date_published || it.pubDate;
    const itAuth = (it.authors && it.authors[0]?.name) ? it.authors[0].name : it.author;
    const itSrc = it._source_title || it.sourceTitle || config.title;

    let d = "";
    // Helper function to cleanly truncate at word boundaries
    const truncate = (text, limit) => {
      if (limit === 0) return "";
      if (limit === null) return text;
      let sliced = text.slice(0, limit);
      if (text.length > limit) {
        const lastSpace = sliced.lastIndexOf(" ");
        sliced = (lastSpace > 50) ? sliced.slice(0, lastSpace) + "…" : sliced + "…";
      }
      return sliced;
    };

    if (cfg.showContent && itCont) {
      const isEmail = /<!DOCTYPE|<html/gi.test(itCont);
      // ALWAYS strip to plain text first to prevent HTML slicing artifacts
      const raw = stripEmoji(stripText(itCont));
      d = truncate(raw, cfg.contLen);
    } else if (cfg.showDesc && itDesc) {
      const raw = stripEmoji(cfg.descHtml ? itDesc : stripText(itDesc));
      d = truncate(raw, cfg.descLen);
    }

    const dateObj = safeDate(itDate);
    const meta = [];
    if (cfg.showDate && dateObj) meta.push(DATE_FMT_LONG.format(dateObj));
    if (cfg.showAuthor && itAuth) meta.push(itAuth);
    if (cfg.showSource && itSrc) meta.push(itSrc);

    return `<li><h3><a href="${esc(trackedLink(itLink, displayTitle))}" target="_blank" rel="noopener noreferrer">${esc(displayTitle)}</a></h3><h4>${meta.join(' · ')}</h4><p>${d}</p></li>`;
  }).join("") : "<p>No items found.</p>";

  const defaultCss = `body{font-family:Verdana;max-width:700px;margin:40px auto;padding:0 20px}h2{font-size:1em;margin-top:32px;padding:8px 10px;background:#f0f0f0}ul{padding-left:1.2em;margin-top:20px;list-style:none}li{margin-bottom:1.5em}h3{margin:0;font-size:1em}h4{color:#666;font-weight:normal;margin:2px 0}.sub-note{font-size:0.9em}.sub-box{background:#f0f0f0;padding:15px;display:flex;align-items:center;gap:10px}.sub-box code{flex-grow:1;word-break:break-all}`;

  const styleBlock = cfg.noStyle ? "" : (cfg.site ? `<link rel="stylesheet" href="${esc(cfg.site.replace(/\/+$/, ""))}/style.css">` : `<style>${defaultCss}</style>`);

  return `<!DOCTYPE html><html><head><meta charset="UTF-8">${styleBlock}</head><body><h1>${esc(config.title)}</h1><p>${esc(config.description)}</p>${config.website ? `<p><a href="${esc(trackedLink(config.website, config.title))}" target="_blank" rel="noopener noreferrer">${esc(config.website)}</a></p>` : ''}<h2 class="section-heading">Subscribe</h2><p class="sub-note">Bookmark this page or copy this URL into your RSS reader <a href="${esc(trackedLink('https://pauladams.neocities.org/articles/wtf-is-an-rss-feed', 'RSS explainer link'))}" target="_blank" rel="noopener noreferrer">(?)</a></p><div class="sub-box"><code>${fullUrl}</code><button onclick="navigator.clipboard.writeText('${fullUrl}');this.textContent='Copied!'">Copy</button></div><h2 class="section-heading">Recent posts</h2><ul>${list}</ul></body></html>`;
}

// ── Rendering Logic: Widget ────────────────────────────────────────────────

function buildWidget(items, config) {
  const cfg = config.widget;
  const linkTarget = cfg.newTab ? 'target="_blank" rel="noopener noreferrer"' : 'target="_top"';
  const YOUR_SITE = cfg.site;

  const itemsToDisplay = (items || []).slice(0, cfg.maxItems);

  const list = itemsToDisplay.length > 0 ? itemsToDisplay.map(it => {
    let displayTitle = it.title || "No Title";
    displayTitle = displayTitle.replace(/[\p{Extended_Pictographic}\u200d\ufe0f]/gu, "").replace(/\s{2,}/g, " ").trim();
    if (cfg.maxTitleLen === 0) { displayTitle = ""; }
    else if (cfg.maxTitleLen > 0) { displayTitle = displayTitle.length > cfg.maxTitleLen ? displayTitle.slice(0, cfg.maxTitleLen) + "…" : displayTitle; }

    const itLink = it.url || it.link;
    const itDesc = it.summary || it.description || "";
    const itCont = it.content_html || it.content_text || it.content || "";
    const itDate = it.date_published || it.pubDate;
    const itAuth = (it.authors && it.authors[0]?.name) ? it.authors[0].name : it.author;
    const itSrc = it._source_title || it.sourceTitle || config.title || "Feed";
    const itSrcUrl = it._source_url || it.sourceUrl || itLink;

    let d = "";
    if (cfg.showContent && itCont) {
      if (cfg.contLen !== 0) {
        const isEmail = /<!DOCTYPE|<html/gi.test(itCont);
        const raw = (cfg.contHtml && !isEmail) ? itCont : stripText(itCont);
        d = (cfg.contLen === null || raw.length <= cfg.contLen) ? raw : raw.slice(0, cfg.contLen) + "…";
      }
    } else if (cfg.showDesc && itDesc) {
      if (cfg.descLen !== 0) {
        const raw = cfg.descHtml ? itDesc : stripText(itDesc);
        d = (cfg.descLen === null || raw.length <= cfg.descLen) ? raw : raw.slice(0, cfg.descLen) + "…";
      }
    }

    const dateObj = safeDate(itDate);
    const meta = [];
    if (cfg.showDate && dateObj) meta.push(DATE_FMT_SHORT.format(dateObj));
    if (cfg.showAuthor && itAuth) meta.push(itAuth);
    if (cfg.showSource && itSrc) meta.push(itSrc);

    const sp = (it.title + " " + itDesc + " " + itCont).toLowerCase();
    return `<li class="rss-item" data-source="${esc(itSrc)}" data-url="${esc(itSrcUrl)}" data-search="${esc(sp)}" data-title="${esc(it.title)}"><a href="${esc(itLink)}" ${linkTarget} class="rss-title">${esc(displayTitle)}</a><small class="meta">${meta.join(' · ')}</small><div class="detail">${d}</div></li>`;
  }).join("") : "<li>No items found.</li>";

  const controlCss = `ul{padding-left:1.5em;list-style-type:disc}li::marker{color:#888}.meta{color:#666;margin-left:8px;font-size:0.8em}.detail{font-size:0.9em;color:#333;margin-top:2px}.controls{display:flex;flex-direction:column;gap:8px;margin-bottom:15px;border-bottom:1px solid #ddd;padding-bottom:10px}input{padding:5px;border:1px solid #ccc;border-radius:4px;font-family:inherit}.tool-btn{padding:4px 8px;background:#eee;border:1px solid #ccc;border-radius:4px;cursor:pointer;font-size:0.8em;align-self:flex-start}.btn-active{background:#333;color:white}#sourceMenu{display:none;background:#fff;border:1px solid #ccc;padding:10px;margin-top:5px;border-radius:4px}`;
  const bodyCss = YOUR_SITE ? "" : `body{font-family:${cfg.font};margin:0;padding:10px;${cfg.bg === 'grey' ? 'background:#f9f9f9;' : ''}font-size:0.9em;overflow-y:auto}a{text-decoration:none;color:#0000ee}a:visited{color:#551a8b}`;
  const styleBlock = YOUR_SITE ? `<link rel="stylesheet" href="${YOUR_SITE}/style.css"><style>${controlCss}</style>` : `<style>${bodyCss}${controlCss}</style>`;

  const js = `function update(){const s=document.getElementById('searchBar')?.value.toLowerCase()||"";const c=Array.from(document.querySelectorAll('.src-chk:checked')).map(x=>x.value);const a=document.querySelector('.btn-active');const k=a?a.dataset.keys.split(',').map(x=>x.trim().toLowerCase()).filter(Boolean):null;const m=a?a.dataset.mode:null;document.querySelectorAll('.rss-item').forEach(el=>{const t=el.dataset.title.toLowerCase();const search=el.dataset.search;const u=el.dataset.url.toLowerCase();const sm=!c.length||c.includes(el.dataset.source);const qm=!s||search.includes(s);let bm=true;if(k&&k.length){const r=(x)=>new RegExp('\\\\b'+x+'\\\\b','i');if(m==='url')bm=k.some(x=>u.includes(x));else if(m==='title')bm=k.some(x=>r(x).test(t));else if(m==='both')bm=k.some(x=>{const reg=r(x);return reg.test(t)||reg.test(search);});else bm=k.some(x=>r(x).test(search));}el.style.display=(sm&&qm&&bm)?'list-item':'none';})}function setFilter(btn,keys,mode){const w=btn.classList.contains('btn-active');document.querySelectorAll('.btn-filter').forEach(b=>b.classList.remove('btn-active'));if(!w){btn.classList.add('btn-active');btn.dataset.keys=keys;btn.dataset.mode=mode;}update();}document.getElementById('searchBar')?.addEventListener('input',update);`;

  const btns = cfg.btns || [];
  const sources = [...new Set((items || []).map(it => it._source_title || it.sourceTitle || config.title || "Feed"))];

  return `<!DOCTYPE html><html><head><meta charset="UTF-8">${styleBlock}</head><body><div class="controls">
    ${cfg.showSearch ? '<input type="text" id="searchBar" placeholder="Search...">' : ''}
    <div style="display:flex;gap:5px;flex-wrap:wrap">
      ${cfg.showSources ? '<button class="tool-btn" onclick="document.getElementById(\'sourceMenu\').style.display=document.getElementById(\'sourceMenu\').style.display===\'block\'?\'none\':\'block\'">Sources</button>' : ''}
      ${btns.map(b => `<button class="tool-btn btn-filter" onclick="setFilter(this,'${jsEsc(b.keys)}','${jsEsc(b.type)}')">${esc(b.label)}</button>`).join("")}
    </div>
    <div id="sourceMenu">${sources.map(s => `<div style="font-size:0.85em;display:flex;align-items:center"><input type="checkbox" class="src-chk" value="${esc(s)}" onclick="update()" checked style="margin-right:8px">${esc(s)}</div>`).join("")}</div>
  </div><ul>${list}</ul><script>${js}</script></body></html>`;
}

// ── Rendering Logic: RSS Feed ───────────────────────────────────────────────
// Ported from FeedGate's buildRss. Works as-is against the same items:<slug>
// JSON used elsewhere in this Worker. media:content is emitted whenever an
// item carries an imageUrl (currently always empty via FeedServe's own data
// path, but the tag is here so it activates automatically once populated).

function buildRss(items, config, slug, selfUrl) {
  const cfg = config.proxy;
  const now = new Date().toUTCString();

  const itemsToDisplay = (items || []).slice(0, cfg.maxItems);

  const rssItems = itemsToDisplay.map(it => {
    let itTitle = it.title || "No Title";
    itTitle = itTitle.replace(/[\p{Extended_Pictographic}\u200d\ufe0f]/gu, "").replace(/\s{2,}/g, " ").trim();
    const itLink = it.url || it.link || "";
    const itDesc = it.summary || it.description || "";
    const itCont = it.content_html || it.content_text || it.content || "";
    const itDate = it.date_published || it.pubDate;
    const itGuid = it.id || it.guid || itLink;
    const itImage = it.imageUrl || it.image || "";

    const parsedDate = safeDate(itDate);
    const pubDate = parsedDate ? parsedDate.toUTCString() : now;
    const descSource = itCont || itDesc;

    const mediaTag = itImage ? `<media:content url="${escXml(itImage)}" medium="image"/>` : "";
    const contentTag = itCont ? `<content:encoded><![CDATA[${escCdata(itCont)}]]></content:encoded>` : "";

    return `<item><title>${escXml(itTitle)}</title><link>${escXml(itLink)}</link><guid isPermaLink="false">${escXml(itGuid)}</guid><pubDate>${pubDate}</pubDate><description><![CDATA[${escCdata(descSource)}]]></description>${contentTag}${mediaTag}</item>`;
  }).join("");

  return `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><title>${escXml(config.title)}</title><link>${escXml(config.website || selfUrl)}</link><description>${escXml(config.description)}</description><lastBuildDate>${now}</lastBuildDate><atom:link xmlns:atom="http://www.w3.org/2005/Atom" href="${escXml(selfUrl)}" rel="self" type="application/rss+xml"/>${rssItems}</channel></rss>`;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function serveResponse(body, type) {
  const h = {
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": "public, max-age=60",
    "Content-Type": type === "html" ? "text/html;charset=UTF-8" : "application/json"
  };
  if (type === "html") h["Content-Security-Policy"] = "frame-ancestors *";
  return new Response(body, { headers: h });
}

function safeParse(raw, fallback) { if (!raw) return fallback; try { return JSON.parse(raw); } catch (e) { return fallback; } }
function stripEmoji(s) { return String(s || "").replace(/[\p{Extended_Pictographic}\u200d\ufe0f]/gu, "").replace(/\s{2,}/g, " ").trim(); }
function stripText(html) { let text = String(html || "").replace(/<head[^>]*>[\s\S]*?<\/head>/gi, " ").replace(/<(script|style|title)[^>]*>[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]*>/g, " "); const marker = /in this issue/i.exec(text); if (marker) text = text.slice(marker.index); return text.replace(/\s{2,}/g, " ").trim(); }
function trackedLink(dest, title) {
  const params = new URLSearchParams({ u: dest });
  if (title) params.set("t", title);
  return `${CLICKCOUNT_BASE_URL}/r?${params.toString()}`;
}
function safeDate(d) { if (!d) return null; const dt = new Date(d); return isNaN(dt.getTime()) ? null : dt; }
const DATE_FMT_LONG = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric" });
const DATE_FMT_SHORT = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" });
function esc(s) { return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;"); }
function jsEsc(s) { return String(s || "").replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/"/g, "&quot;"); }
function escXml(s) { return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;"); }
function escCdata(s) { return String(s || "").replace(/\]\]>/g, "]]]]><![CDATA[>"); }