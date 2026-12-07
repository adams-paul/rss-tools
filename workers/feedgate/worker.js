// ═══════════════════════════════════════════════════════════════════════════
// FEEDGATE WORKER v7.9.4
// ═══════════════════════════════════════════════════════════════════════════
// Changes in v7.9.4:
//   - Summaries gate rebuild reuses the previous items list and fetches only
//     new webhook arrivals (was: re-read every stored summary each turn).
//     MAX_WEBHOOK_ITEMS 100 → 30.
// Changes in v7.9.3:
//   - Push-on-arrival: webhook summaries are forwarded to FeedPost immediately
//     when they land. Hourly sweep becomes retry-only. Summaries carry a
//     "pushed" stamp so the sweep never double-pushes.
// Changes in v7.9.2:
//   - Webhook summaries deduped by unique arrival ID instead of article link.
//     Re-summarised articles now post; each summary still posts exactly once.
//     RSS/news items unchanged (still deduped by link).
// Changes in v7.9
// Now tolerates whitespace/line breaks between the tag and the CDATA markers
// Changes in v7.8:
// fixed new feed old item cap, webhook budget, increasted lock ttl
// Changes in v7.6:
//   - scheduled() rewritten to process gates in a controllable order
//     (cron_order in KV), chunked to stay under the free-tier subrequest
//     cap, with a KV lock to prevent overlapping runs.
// Changes in v7.5
// Adding a feed to an existing gate now adds only one old item.
// Items from feeds with no <title> on items will then show the channel name instead.
// Changes in v7.4:
//   - checkRule() replaced \b regex word boundary logic with a manual loop-based
//     word-boundary check using indexOf and character inspections.
//   - buildRss() wraps dateObj.toUTCString() in try/catch with fallback.
// RETAINED FEATURES:
//   - Restored try/catch around dateObj.toISOString() in the items:slug JSON
//     export.
//   - Image extraction now checks the type= attribute on media:content /
//     media:thumbnail / enclosure tags and rejects obviously non-image URLs
//     (video/audio extensions, YouTube/Vimeo/Dailymotion links) before
//     falling through to <img> tags in description/content.
//   - imageUrl extraction and propagation to RSS <media:content> output and
//     the items:slug JSON export.
//   - Display layer removal (handled by FeedServe).
//   - Webhook ingest logic and master weighting.
// ═══════════════════════════════════════════════════════════════════════════

const FETCH_TIMEOUT_MS = 3000;
const MAX_WEBHOOK_ITEMS = 30;
const MAX_SEEN_ITEMS = 300;
const UA_SPOOF = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

export default {
    async fetch(request, env, ctx) {
        if (request.method === "OPTIONS") {
            return new Response(null, {
                headers: {
                    "Access-Control-Allow-Origin": "*",
                    "Access-Control-Allow-Methods": "GET, HEAD, POST, PUT, OPTIONS",
                    "Access-Control-Allow-Headers": "Cache-Control, Pragma, Content-Type",
                    "Access-Control-Max-Age": "86400",
                },
            });
        }

        const url = new URL(request.url);
        const path = url.pathname.substring(1);

        // Remember this worker's real hostname so cron can build fake requests
        // with it — processGate's same-host KV shortcut for nested gates only
        // works when request.url carries the real workers.dev host.
        if (url.hostname.includes("workers.dev")) {
            await env.FEEDGATE_KV.put("settings:base_host", url.hostname);
        }

        if (!path || path === "") {
            return new Response("FeedGate v7.9.4 Active.", { status: 200 });
        }

        if (request.method === "POST" || request.method === "PUT") {
            return handleWebhook(request, env, path);
        }

        const raw = await env.FEEDGATE_KV.get("gate:" + path);
        if (!raw) return new Response("Gate Not Found: " + path, { status: 404 });
        const gate = JSON.parse(raw);

        const isHardRefresh = request.headers.get("Cache-Control") === "no-cache" || request.headers.get("Pragma") === "no-cache";

        return processGate(request, env, ctx, gate, isHardRefresh);
    },

    async scheduled(event, env, ctx) {
        const LOCK_TTL_SECONDS = 180;
        const SUBREQUEST_BUDGET = 40;

        const lockRaw = await env.FEEDGATE_KV.get("cron_lock");
        if (lockRaw) return; // a previous run is still in progress

        await env.FEEDGATE_KV.put("cron_lock", "1", { expirationTtl: LOCK_TTL_SECONDS });

        try {
            const list = await env.FEEDGATE_KV.list({ prefix: "gate:" });
            const realSlugs = new Set(list.keys.map(k => k.name.substring(5)));
            if (realSlugs.size === 0) return;
            const realHost = (await env.FEEDGATE_KV.get("settings:base_host")) || "https://internal";
            const orderRaw = await env.FEEDGATE_KV.get("cron_order");
            let order = orderRaw ? JSON.parse(orderRaw) : [];

            order = order.filter(slug => realSlugs.has(slug));
            for (const slug of realSlugs) {
                if (!order.includes(slug)) order.push(slug);
            }
            const orderSerialised = JSON.stringify(order);
            if (orderRaw !== orderSerialised) {
                await env.FEEDGATE_KV.put("cron_order", orderSerialised);
            }

            const n = order.length;
            let cursorRaw = await env.FEEDGATE_KV.get("cron_cursor");
            let i = cursorRaw ? (parseInt(cursorRaw) % n) : 0;

            const toProcess = [];
            let subrequestTotal = 0;

            for (let visited = 0; visited < n; visited++) {
                const slug = order[i];
                const gateRaw = await env.FEEDGATE_KV.get("gate:" + slug);
                const gate = gateRaw ? JSON.parse(gateRaw) : null;
                const sourceCount = gate ? (gate.sources || []).filter(s => s.url && s.url.startsWith('http')).length : 0;
                const webhookCost = gate ? (gate.outputWebhooks?.length || 0) * 3 : 0;
                // KV ops count as subrequests too — without ~10/gate overhead the
                // estimate undercounts and tail sources die on "Too many subrequests".
                const gateCost = sourceCount + webhookCost + 10;

                if (toProcess.length > 0 && subrequestTotal + gateCost > SUBREQUEST_BUDGET) break;

                toProcess.push(slug);
                subrequestTotal += gateCost;
                i = (i + 1) % n;
            }

            for (const slug of toProcess) {
                await processSlugOutput(slug, env, ctx, realHost);
            }

            await env.FEEDGATE_KV.put("cron_cursor", String(i));
        } finally {
            await env.FEEDGATE_KV.delete("cron_lock");
        }
    }
};

async function processSlugOutput(slug, env, ctx, realHost) {
    const raw = await env.FEEDGATE_KV.get("gate:" + slug);
    if (!raw) return;
    const gate = JSON.parse(raw);
    const hasWebhooks = gate.outputWebhooks && gate.outputWebhooks.length > 0;

    // Always regenerate the items:<slug> JSON on cron, even for gates with
    // no outputWebhooks — FeedServe reads that key to render pages, and
    // without this it goes stale (7-day TTL) then empty.
    // processGate derives gateId and the same-host nested-source shortcut
    // from request.url — it must carry the real hostname, not "internal".
    const fakeRequest = new Request(`https://${realHost}/${slug}`);
    await processGate(fakeRequest, env, ctx, gate, false);
    if (!hasWebhooks) return; // nothing to push — refresh above was the job
    const items = await env.FEEDGATE_KV.get("items:" + slug);
    if (!items) return;
    const itemsJson = JSON.parse(items);

    const seenKey = "webhook_seen:" + slug;
    const seenRaw = await env.FEEDGATE_KV.get(seenKey);
    const isFirstRun = !seenRaw;
    let seen = seenRaw ? JSON.parse(seenRaw) : [];
    const seenSet = new Set(seen);

    const makeGuid = (it) => it.webhookId || it.link || (it.title + "|" + (it.description || "").slice(0, 100));

    const newItems = itemsJson.items.filter(it => !it.pushed && !seenSet.has(makeGuid(it)));

    for (const it of itemsJson.items) {
        const guid = makeGuid(it);
        if (!seenSet.has(guid)) { seen.push(guid); seenSet.add(guid); }
    }
    seen = seen.slice(-MAX_SEEN_ITEMS);
    await env.FEEDGATE_KV.put(seenKey, JSON.stringify(seen));

    if (isFirstRun) return;

    for (const it of newItems) {
        await pushItemToWebhooks(gate, slug, it, env);
    }
}

async function pushItemToWebhooks(gate, slug, it, env) {
    const payload = {
        title: it.title || "",
        link: it.link || "",
        text: it.description || it.content || "",
        source: gate?.proxy?.title || slug,
        imageUrl: it.imageUrl || ""
    };
    let allOk = true;
    for (const wh of gate.outputWebhooks || []) {
        if (!wh.url) continue;
        const whUrl = wh.url + (wh.secret ? (wh.url.includes('?') ? '&' : '?') + `secret=${encodeURIComponent(wh.secret)}` : "");
        try {
            const isFeedPost = env.FEEDPOST && whUrl.includes("feedpost");
            const whRes = isFeedPost
                ? await env.FEEDPOST.fetch(new Request(whUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) }))
                : await fetch(whUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
            const whBodyText = await whRes.text();
            console.log(`Webhook push to ${wh.name || whUrl}: HTTP ${whRes.status} — Body: ${whBodyText.slice(0, 300)}`);
            if (whRes.status >= 400) allOk = false;
        } catch (e) {
            console.log(`Webhook push FAILED to ${wh.name || whUrl}: ${e.message}`);
            allOk = false;
        }
    }
    return allOk;
}

// ── Webhook Handler ─────────────────────────────────────────────────────────

async function handleWebhook(request, env, gateId) {
    const url = new URL(request.url);
    const secret = url.searchParams.get("secret");
    if (!env.WEBHOOK_SECRET || secret !== env.WEBHOOK_SECRET) {
        return new Response("Unauthorised", { status: 401 });
    }

    const gateRaw = await env.FEEDGATE_KV.get("gate:" + gateId);
    if (!gateRaw) return new Response("Gate Not Found", { status: 404 });
    const gate = JSON.parse(gateRaw);

    let payload;
    try { payload = await request.json(); }
    catch (e) { return new Response("Invalid JSON", { status: 400 }); }

    const now = Date.now();
    const bodyText = payload.text || payload.summary || payload.description || "";

    const item = {
        webhookId: String(now),
        title: (payload.title || bodyText.slice(0, 80) || "New item").trim(),
        description: bodyText,
        content: bodyText,
        imageUrl: payload.imageUrl || "",
        link: payload.link || payload.url || "",
        pubDate: new Date(now).toUTCString(),
        sourceTitle: payload.source || "Webhook",
        isWebhook: true
    };

    const indexKey = "webhook_index:" + gateId;
    const itemKey = "webhook_item:" + gateId + ":" + now;

    const rawIndex = await env.FEEDGATE_KV.get(indexKey);
    let index = rawIndex ? JSON.parse(rawIndex) : [];
    index.unshift(itemKey);
    const trimmed = index.slice(0, MAX_WEBHOOK_ITEMS);

    item.pushed = true;
    await env.FEEDGATE_KV.put(itemKey, JSON.stringify(item));
    await env.FEEDGATE_KV.put(indexKey, JSON.stringify(trimmed));

    if (gate.outputWebhooks && gate.outputWebhooks.length > 0) {
        const ok = await pushItemToWebhooks(gate, gateId, item, env);
        if (!ok) {
            item.pushed = false;
            await env.FEEDGATE_KV.put(itemKey, JSON.stringify(item));
        }
    }

    return new Response("OK", { status: 200 });
}

// ── Gate Processing Logic ───────────────────────────────────────────────────

async function processGate(request, env, ctx, gate, refresh) {
    try {
        const gateId = new URL(request.url).pathname.substring(1);

        const rssSources = (gate.sources || []).filter(s => s.url.startsWith('http'));
        const webhookConfigs = (gate.sources || []).filter(s => !s.url.startsWith('http'));

        // Free-tier workers allow only 6 simultaneously open connections. With
        // 11+ sources fetched at once, the runtime cancels the stalled ones —
        // always the slow feedgen (worker-to-worker) connections — logging
        // "A stalled HTTP response was canceled", swallowed by allSettled.
        // Fetch in batches of 5 to stay under the cap.
        const rssResults = [];
        for (let i = 0; i < rssSources.length; i += 5) {
            const batch = rssSources.slice(i, i + 5);
            rssResults.push(...await Promise.allSettled(batch.map(s => fetchSource(s.url, request, env, refresh))));
        }
        let feedData = rssResults.map((res, i) => {
            const src = rssSources[i];
            const weight = parseInt(src.weight) || 1;
            if (res.status !== 'fulfilled') {
                console.log(`[gate:${gateId}] SOURCE FAIL: ${src.url} — ${res.reason && res.reason.message}`);
                return { items: [], weight, url: src.url };
            }
            const items = parseItems(res.value, src.url);
            console.log(`[gate:${gateId}] source ok: ${src.url} → ${items.length} item(s)`);
            return { items, weight, url: src.url };
        });

        // First-seen cap: limit new RSS sources to 1 item on their first appearance
        const seenSourcesKey = "source_first_seen:" + gateId;
        const seenSourcesRaw = await env.FEEDGATE_KV.get(seenSourcesKey);
        const isFirstSourceRun = !seenSourcesRaw;
        const seenSources = new Set(seenSourcesRaw ? JSON.parse(seenSourcesRaw) : []);
        let seenSourcesChanged = false;
        for (const f of feedData) {
            if (!seenSources.has(f.url)) {
                if (!isFirstSourceRun) f.items = f.items.slice(0, 1);
                seenSources.add(f.url);
                seenSourcesChanged = true;
            }
        }
        if (seenSourcesChanged) {
            await env.FEEDGATE_KV.put(seenSourcesKey, JSON.stringify([...seenSources]));
        }

        const webhookRawIndex = await env.FEEDGATE_KV.get("webhook_index:" + gateId);
        if (webhookRawIndex) {
            const webhookIndex = JSON.parse(webhookRawIndex);
            // Reuse webhook items already carried in the previous items JSON and
            // fetch only arrivals it doesn't have — turn cost stays flat no matter
            // how long the stored list grows.
            const existingRaw = await env.FEEDGATE_KV.get("items:" + gateId);
            const existingItems = existingRaw ? (JSON.parse(existingRaw).items || []) : [];
            const liveKeys = new Set(webhookIndex);
            const reused = existingItems.filter(it => it.webhookId && liveKeys.has("webhook_item:" + gateId + ":" + it.webhookId));
            const reusedIds = new Set(reused.map(it => it.webhookId));
            const newKeys = webhookIndex.filter(k => !reusedIds.has(k.split(":").pop()));
            const newItemsRaw = await Promise.all(newKeys.map(k => env.FEEDGATE_KV.get(k)));
            const fetched = newItemsRaw.filter(Boolean).map(v => {
                const it = JSON.parse(v);
                it.dateObj = new Date(it.pubDate);
                return it;
            });
            const webhookItems = reused.map(it => {
                it.dateObj = new Date(it.pubDate);
                return it;
            }).concat(fetched);

            const groups = webhookItems.reduce((acc, it) => {
                const name = it.sourceTitle;
                if (!acc[name]) {
                    const config = webhookConfigs.find(c => c.url.toLowerCase() === name.toLowerCase());
                    acc[name] = {
                        items: [],
                        weight: config ? parseInt(config.weight) : 1,
                        url: "webhook:" + name
                    };
                }
                acc[name].items.push(it);
                return acc;
            }, {});

            Object.values(groups).forEach(group => feedData.push(group));
        }

        let ageLimit = parseInt(gate?.ageLimit);
        if (isNaN(ageLimit)) {
            ageLimit = parseInt(gate?.proxy?.ageLimit) || 0;
        }

        if (ageLimit && ageLimit > 0) {
            const cutoff = Date.now() - (ageLimit * 24 * 60 * 60 * 1000);
            feedData.forEach(f => { f.items = f.items.filter(it => it.dateObj.getTime() > cutoff); });
        }

        feedData.forEach(f => {
            const beforeFilter = f.items.length;
            f.items = f.items.filter(item => {
                let incPass = true;
                if (gate.rulesInclude?.length) {
                    incPass = checkRule(item, gate.rulesInclude[0]);
                    for (let i = 1; i < gate.rulesInclude.length; i++) {
                        const m = checkRule(item, gate.rulesInclude[i]);
                        if (gate.rulesInclude[i].logic === 'Or') incPass = incPass || m;
                        else incPass = incPass && m;
                    }
                }
                let excFail = false;
                if (gate.rulesExclude?.length) {
                    excFail = checkRule(item, gate.rulesExclude[0]);
                    for (let i = 1; i < gate.rulesExclude.length; i++) {
                        const m = checkRule(item, gate.rulesExclude[i]);
                        if (gate.rulesExclude[i].logic === 'Or') excFail = excFail || m;
                        else excFail = excFail && m;
                    }
                }
                return incPass && !excFail;
            });
            if (beforeFilter !== f.items.length) console.log(`[gate:${gateId}] filter: ${f.url} ${beforeFilter} → ${f.items.length} kept`);
        });
        let totalSlots = parseInt(gate?.maxItems);
        if (isNaN(totalSlots)) {
            totalSlots = parseInt(gate?.proxy?.maxItems) || 20;
        }
        totalSlots = totalSlots || 20;

        let finalItems = [];
        let scores = feedData.map(() => 0);
        const totalWeight = feedData.reduce((sum, f) => sum + f.weight, 0);

        for (let s = 0; s < totalSlots; s++) {
            let bestIdx = -1;
            for (let i = 0; i < feedData.length; i++) {
                if (feedData[i].items.length > 0) {
                    scores[i] += feedData[i].weight;
                    if (bestIdx === -1 || scores[i] > scores[bestIdx]) bestIdx = i;
                }
            }
            if (bestIdx === -1) break;
            finalItems.push(feedData[bestIdx].items.shift());
            if (totalWeight > 0) scores[bestIdx] -= totalWeight;
        }

        finalItems.sort((a, b) => b.dateObj - a.dateObj);

        // JSON Item Export (for FeedServe). Writes only when content changed —
        // saves ~1 write per gate per hourly tick on quiet days.
        if (gateId) {
            try {
                const itemsJson = {
                    slug: gateId,
                    generatedAt: new Date().toISOString(),
                    title: gate?.proxy?.title || gate?.widget?.title || gateId,
                    items: finalItems.map(it => {
                        let pubDateIso;
                        try { pubDateIso = it.dateObj.toISOString(); }
                        catch (e) { pubDateIso = new Date().toISOString(); }
                        return {
                            webhookId: it.webhookId || "",
                            pushed: it.pushed || false,
                            title: it.title,
                            link: it.link,
                            pubDate: pubDateIso,
                            description: it.description || "",
                            content: it.content,
                            author: it.author || "",
                            sourceTitle: it.sourceTitle,
                            sourceUrl: it.sourceUrl || it.link,
                            imageUrl: it.imageUrl || ""
                        };
                    })
                };
                // generatedAt changes every build, so compare without it
                const { generatedAt, ...comparable } = itemsJson;
                const serialised = JSON.stringify(comparable);
                const existing = await env.FEEDGATE_KV.get("items:" + gateId);
                const existingComparable = existing ? JSON.stringify(JSON.parse(existing).items) : "";
                if (JSON.stringify(comparable.items) !== existingComparable || !existing) {
                    await env.FEEDGATE_KV.put("items:" + gateId, JSON.stringify(itemsJson), { expirationTtl: 604800 });
                }
            } catch (e) { }
        }

        const body = buildRss(gate?.proxy?.title || "FeedGate", finalItems, request.url);
        return serveResponse(body);
    } catch (e) { return new Response("Error: " + e.message, { status: 500 }); }
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function serveResponse(body) {
    return new Response(body, {
        headers: {
            "Access-Control-Allow-Origin": "*",
            "Cache-Control": "public, max-age=60",
            "Access-Control-Allow-Headers": "Cache-Control, Pragma",
            "Content-Type": "application/rss+xml;charset=UTF-8"
        }
    });
}

function extractRootDomain(url) {
    try {
        const hostname = new URL(url).hostname.toLowerCase();
        const parts = hostname.split('.').filter(p => p !== 'www');
        if (parts.length <= 2) return parts.join('.');
        const isTwoPartTld = parts[parts.length - 2].length <= 3;
        return isTwoPartTld ? parts.slice(-3).join('.') : parts.slice(-2).join('.');
    } catch (e) { return "News Source"; }
}

function decodeEntities(s) {
    if (!s) return "";
    return s.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n))
        .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
        .replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>').replace(/&apos;/g, "'").replace(/&nbsp;/g, ' ');
}

async function fetchSource(urlStr, request, env, refresh) {
    const target = new URL(urlStr.includes('freshrss') ? urlStr.replace('a=normal', 'a=rss') : urlStr);
    const worker = new URL(request.url);
    if (target.host === worker.host) {
        const slug = target.pathname.substring(1);
        const cached = await env.FEEDGATE_KV.get("items:" + slug);
        if (cached) {
            const parsed = JSON.parse(cached);
            const mappedItems = parsed.items.map(it => ({ ...it, dateObj: new Date(it.pubDate) }));
            return buildRss(parsed.title || slug, mappedItems, urlStr);
        }
    }
    // Internal FeedGen feeds may do per-article enrichment (KV reads + occasional
    // fetches) and legitimately take longer than a plain external feed — give
    // same-account sources a generous timeout, keep the 3s cap for the outside web.
    const isInternal = urlStr.includes("your-subdomain.workers.dev");
    const timeoutMs = isInternal ? 20000 : FETCH_TIMEOUT_MS;
    const init = { headers: { 'User-Agent': UA_SPOOF }, signal: AbortSignal.timeout(timeoutMs) };
    // Service binding (if bound) is the reliable path for same-account
    // worker-to-worker fetches; public-URL fetch is the fallback.
    const res = (isInternal && env.FEEDGEN)
        ? await env.FEEDGEN.fetch(new Request(urlStr, init))
        : await fetch(urlStr, init);
    if (!res.ok) throw new Error("HTTP " + res.status + " on " + urlStr);
    return res.text();
}

function checkRule(item, rule) {
    const map = {
        title: item.title,
        text: (item.title + " " + item.description + " " + item.content),
        author: item.author,
        url: item.sourceUrl || item.link
    };
    const key = (rule.key || "").trim();
    let pattern = key.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
    if (!pattern) return true;

    const text = map[rule.target] || "";
    const rx = new RegExp(pattern, "i");
    if (!rx.test(text)) return false;

    // Manual word-boundary check for title/text targets
    if (rule.target === 'title' || rule.target === 'text') {
        const lowerText = text.toLowerCase();
        const lowerKey = key.toLowerCase();
        let pos = lowerText.indexOf(lowerKey);
        while (pos !== -1) {
            const before = pos > 0 ? text.charAt(pos - 1) : "";
            const after = pos + key.length < text.length ? text.charAt(pos + key.length) : "";
            if (!/\w/.test(before) && !/\w/.test(after)) return true;
            pos = lowerText.indexOf(lowerKey, pos + 1);
        }
        return false;
    }
    return true;
}

function parseItems(xml, sourceUrl) {
    const matches = [...xml.matchAll(/<(item|entry)>([\s\S]*?)<\/(item|entry)>/gi)];
    const feedTitle = (xml.match(/<title[^>]*>\s*(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?\s*<\/title>/i) || [])[1]?.replace(/<[^>]*>/g, "").trim() || "Source";
    return matches.map(m => {
        const b = m[2];
        const rawT = (b.match(/<title[^>]*>\s*(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?\s*<\/title>/i) || [])[1] || feedTitle;
        let l = (b.match(/<link>([^<]+)<\/link>/i) || b.match(/<link[^>]+href="([^"]+)"/i) || [])[1]?.trim() || "#";
        try { l = new URL(l, sourceUrl).href; } catch (e) { }
        const d = b.match(/<(pubDate|updated|published)>(.*?)<\/(pubDate|updated|published)>/i);
        // Aggressively strip CDATA artifacts and trailing whitespace from descriptions
        const rawDesc = ((b.match(/<(description|summary)[^>]*>\s*(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?\s*<\/(description|summary)>/i) || [])[2] || "").replace(/\]\]>/g, "").trim();

        // Aggressively strip CDATA artifacts from content
        const rawContMatch = b.match(/<content:encoded>\s*(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?\s*<\/content:encoded>/i) || b.match(/<content[^>]*>\s*(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?\s*<\/content>/i);
        const rawCont = (rawContMatch ? rawContMatch[1] : "").replace(/\]\]>/g, "").trim();

        let img = "";
        const mediaRe = /<(?:media:content|media:thumbnail|enclosure)([^>]*)>/gi;
        let mm;
        while ((mm = mediaRe.exec(b)) !== null) {
            const attrs = mm[1];
            const urlMatch = attrs.match(/url=["']([^"']+)["']/i);
            if (!urlMatch) continue;
            const candidate = urlMatch[1];
            const typeMatch = attrs.match(/type=["']([^"']+)["']/i);
            if (typeMatch && !typeMatch[1].toLowerCase().startsWith("image")) continue;
            if (/\.(mp4|m4v|mov|webm|m3u8|avi|mkv|flv|mp3|m4a|wav|ogg)(?:\?.*)?$/i.test(candidate)) continue;
            if (/(?:youtube\.com|youtu\.be|vimeo\.com|dailymotion\.com)/i.test(candidate)) continue;
            img = candidate;
            break;
        }
        if (!img) {
            const inDesc = rawDesc.match(/<img[^>]+src=["']([^"']+)["']/i) || rawCont.match(/<img[^>]+src=["']([^"']+)["']/i);
            if (inDesc) img = inDesc[1];
        }

        let authMatch = b.match(/<(dc:creator|author)[^>]*>\s*(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?\s*<\/(dc:creator|author)>/i);
        let author = "";
        if (authMatch && authMatch[2]) {
            author = decodeEntities(authMatch[2].replace(/<[^>]*>/g, "").trim());
            if (author.toLowerCase().includes("author") || author.toLowerCase().includes("dc:creator")) author = "";
        }
        // Use [^<]* to prevent capturing nested HTML tags in the source element
        const isrc = b.match(/<source[^>]*>\s*(?:<!\[CDATA\[)?([^<]*?)(?:\]\]>)?\s*<\/source>/i);
        let resolvedSource = isrc ? decodeEntities(isrc[1]).trim() : (feedTitle || "");

        // Aggressively reject corrupted source titles containing HTML or CDATA artifacts
        const lowerSource = resolvedSource.toLowerCase();
        if (!resolvedSource || lowerSource === "source" || lowerSource === "unknown source" || resolvedSource.includes("<") || resolvedSource.includes("]]>")) {
            resolvedSource = extractRootDomain(sourceUrl);
        }
        return {
            title: decodeEntities(rawT.replace(/<[^>]*>/g, "")),
            link: l,
            pubDate: d ? d[2] : "",
            dateObj: d ? new Date(d[2]) : new Date(),
            description: decodeEntities(rawDesc),
            content: decodeEntities(rawCont),
            imageUrl: img,
            author: author,
            sourceTitle: resolvedSource,
            sourceUrl: sourceUrl
        };
    });
}

function esc(s) { return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;"); }

function buildRss(title, items, url) {
    const itemXml = items.map(it => {
        // Fallback to content if description is empty, and strip CDATA artifacts
        const rawDesc = it.description || it.content || "";
        const safeDesc = rawDesc.replace(/<!\[CDATA\[/gi, "").replace(/\]\]>/gi, "");

        // Sanitize sourceTitle to prevent HTML/CDATA injection from propagating
        let safeSourceTitle = (it.sourceTitle || "").replace(/<[^>]*>/g, "").replace(/\]\]>/g, "").trim();
        if (!safeSourceTitle || safeSourceTitle.toLowerCase() === "source") {
            safeSourceTitle = it.sourceUrl ? extractRootDomain(it.sourceUrl) : "Source";
        }

        const mediaTag = it.imageUrl ? `<media:content url="${esc(it.imageUrl)}" medium="image"/>` : "";
        let pubDateStr;
        try { pubDateStr = it.dateObj.toUTCString(); } catch (e) { pubDateStr = new Date().toUTCString(); }

        return `<item><title>${esc(it.title)}</title><link>${esc(it.link)}</link><pubDate>${pubDateStr}</pubDate><guid isPermaLink="false">${esc(it.link + it.title)}</guid><description><![CDATA[${safeDesc}]]></description><source url="${esc(it.sourceUrl || it.link)}">${esc(safeSourceTitle)}</source>${mediaTag}</item>`;
    }).join("");
    return `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/"><channel><title>${esc(title)}</title><link>${esc(url)}</link><description>FeedGate v7.9.4 Merged Feed</description>${itemXml}</channel></rss>`;
}