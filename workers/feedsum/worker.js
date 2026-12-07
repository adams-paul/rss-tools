// FEEDSUM v4.8
// ═══════════════════════════════════════════════════════════════════════════
// Changes in v4.8:
//   - Prompt floor raised: title band now 85–100% of titleBudget (was 75–100%).
//     Fights routine AI undershoot of the character floor.
// Changes in v4.7:
//   - FEEDGEN service-binding branch in the runProcess fetch chain (code was
//     already live without a version bump — now labelled).
//   - Image-credit / sources-list URL fallback now shows the secondary domain
//     only ("whufc", not "whufc.com"; "bbc" from "bbc.co.uk"). Metadata
//     source names (e.g. "BBC Sport") are unchanged.
// Changes in v4.5:
//   - New per-process "Use feed images" toggle. When off, feed images are
//     never used — only the library/fallback picker — which also means no
//     image credit is ever appended (fallback images already carry no
//     credit), saving characters on social-only posts. Default is on,
//     matching prior behaviour for existing processes.
//   - "Fallback Images" section renamed to "Images" to reflect its dual
//     role (fallback-only vs sole image source).
// Changes in v4.4:
//   - Text Length (chars) = 0 now triggers "social-only" mode: the AI writes
//     ONE self-contained social post (no separate blog body, no sources
//     list — sources need links, and links hurt social reach). Title
//     length and image-credit behaviour are unchanged. Text Length > 0
//     keeps the existing title+body split from v4.3.
//   - Fixed a bug where a Text Length of 0 was silently replaced with the
//     2000-char default due to falsy-zero coercion.
//   - Include Sources List checkbox is hidden in the UI when Text Length
//     is 0, since it has no effect in social-only mode.
// Changes in v4.3:
//   - Removed the extractive "Generate Title" toggle and deriveTitle().
//     The AI now generates a genuinely separate title (social post, default
//     250 chars) and body (blog post, default 2000 chars) in one call,
//     returned as {"title", "body", "themeIndices"}.
//   - Removed the single "Max Characters" field; replaced with per-process
//     Title Length and Text Length fields.
//   - Image credit ("Image:SOURCE") now lives in the title (so social posts
//     always attribute the image), rather than in the body.
//   - Sources list (when enabled) stays in the body only, as before.
// RETAINED FEATURES:
//   - Multi-process summarisation, scheduling, webhook output, image
//     fallback library, context documents, all as in v4.1.
// ═══════════════════════════════════════════════════════════════════════════



const DEFAULT_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const DEFAULT_TITLE_LEN = 250;
const DEFAULT_BODY_LEN = 2000;
const DEFAULT_ITEMS = 10;
const DEFAULT_CONTEXT = 500;
const DEFAULT_PROMPT = "Identify the main theme from the {COUNT} items provided and summarize them.";
const R2_PREFIX = "summariser-fallbacks/";
const SOURCE_NAME_MAX_LEN = 16;
const SOURCE_NAME_EXCEPTIONS = ["youtube.com", "nytimes.com"];

const BASE_GUARDRAILS = `
- Plain text only. No markdown, no hashtags, no emojis.
- No @usernames, no 'follow us' / 'subscribe' / 'click here' style filler. 

`;

export default {
    async fetch(request, env) {
        const url = new URL(request.url), path = url.pathname, method = request.method;
        if (method === "OPTIONS") return new Response(null, { headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS", "Access-Control-Allow-Headers": "Content-Type, X-Admin-Key" } });

        // 1. PUBLIC IMAGE PROXY
        if (path.startsWith("/image/")) {
            const key = decodeURIComponent(path.replace("/image/", ""));
            if (!key.startsWith("library/")) return new Response("Forbidden", { status: 403 });
            const object = await env.BUCKET.get(key);
            if (!object) return new Response("Not Found", { status: 404 });
            const h = new Headers(); object.writeHttpMetadata(h); h.set("Access-Control-Allow-Origin", "*");
            return new Response(object.body, { headers: h });
        }

        // 2. PROTECTED API
        if (path.startsWith("/api/")) {
            if (path === "/api/connect" && method === "POST") {
                const auth = request.headers.get("X-Admin-Key");
                if (auth !== env.ADMIN_KEY) return new Response("Unauthorized", { status: 401 });
                return serveJson({ success: true });
            }

            if (request.headers.get("X-Admin-Key") !== env.ADMIN_KEY) return new Response("Unauthorized", { status: 401 });

            await env.RSSSUM_KV.put("settings:base_host", url.host);

            if (path === "/api/processes") {
                if (method === "GET") return serveJson(JSON.parse(await env.RSSSUM_KV.get("processes") || "[]"));
                if (method === "POST") {
                    await env.RSSSUM_KV.put("processes", await request.text());
                    return serveJson({ success: true });
                }
            }

            if (path === "/api/contextdocs") {
                if (method === "GET") return serveJson(JSON.parse(await env.RSSSUM_KV.get("context_docs") || "[]"));
                if (method === "POST") {
                    await env.RSSSUM_KV.put("context_docs", await request.text());
                    return serveJson({ success: true });
                }
            }

            // ---- Shared image library (folder-scoped) ----
            if (path === "/api/library") {
                const folder = url.searchParams.get("folder") || "";
                if (method === "GET") {
                    if (!folder) return serveJson({ error: "folder required" });
                    const list = await env.BUCKET.list({ prefix: `library/${folder}/` });
                    return serveJson(list.objects.map(o => ({ key: o.key, url: `https://${url.host}/image/${encodeURIComponent(o.key)}` })));
                }
                if (method === "POST") {
                    const fd = await request.formData(), img = fd.get("image"), fol = fd.get("folder");
                    if (!img || img.size === 0) return serveJson({ error: "No image" });
                    if (!fol) return serveJson({ error: "No folder" });
                    const key = `library/${fol}/${Date.now()}_${img.name.replace(/[^a-zA-Z0-9.-]/g, '_')}`;
                    await env.BUCKET.put(key, img, { httpMetadata: { contentType: img.type } });
                    return serveJson({ success: true });
                }
                if (method === "DELETE") {
                    const { key } = await request.json();
                    if (key.startsWith("library/")) await env.BUCKET.delete(key);
                    return serveJson({ success: true });
                }
            }

            if (path.startsWith("/api/run/") && method === "POST") {
                const id = path.split("/")[3];
                const processes = JSON.parse(await env.RSSSUM_KV.get("processes") || "[]");
                const proc = processes.find(p => p.id === id);
                if (!proc) return new Response("Process not found", { status: 404 });
                // ?test=true (default) = dry run, never posts. ?test=false = live run.
                const isTest = url.searchParams.get("test") !== "false";
                return serveJson(await runProcess(proc, env, isTest, url.host));
            }

            return new Response("Not Found", { status: 404 });
        }

        return new Response(renderUI(), { headers: { "Content-Type": "text/html;charset=UTF-8" } });
    },

    async scheduled(event, env, ctx) {
        const host = await env.RSSSUM_KV.get("settings:base_host") || "";
        const processes = JSON.parse(await env.RSSSUM_KV.get("processes") || "[]");
        const now = Date.now();
        console.log(`[scheduled] Tick. ${processes.length} process(es) configured.`);

        for (const proc of processes) {
            if (!proc.schedule || !proc.schedule.startAt) {
                console.log(`[scheduled] ${proc.name} (${proc.id}): SKIP - no schedule/startAt configured.`);
                continue;
            }
            const startAtMs = new Date(proc.schedule.startAt).getTime();
            if (now < startAtMs) {
                console.log(`[scheduled] ${proc.name} (${proc.id}): SKIP - startAt (${proc.schedule.startAt}) is in the future.`);
                continue;
            }
            // Period model (same as FeedWrite): startAt anchors the schedule.
            // Runs fire on the first hourly tick at/after each startAt + k*interval
            // boundary. Saving a new startAt resets the rhythm — the period state
            // key includes startAt, so a new first-run starts from a blank slate.
            const intervalMs = (parseFloat(proc.schedule.intervalHours) || 24) * 3600000;
            const currentPeriod = Math.floor((now - startAtMs) / intervalMs);
            const lastPeriodStr = await env.RSSSUM_KV.get(`state:period:${proc.id}:${proc.schedule.startAt}`);
            const lastPeriod = lastPeriodStr ? parseInt(lastPeriodStr) : -1;
            if (currentPeriod <= lastPeriod) {
                console.log(`[scheduled] ${proc.name} (${proc.id}): SKIP - period ${currentPeriod} already ran (interval ${intervalMs / 3600000}h).`);
                continue;
            }
            console.log(`[scheduled] ${proc.name} (${proc.id}): DUE - period ${currentPeriod} (interval ${intervalMs / 3600000}h from ${proc.schedule.startAt}).`);
            console.log(`[scheduled] ${proc.name} (${proc.id}): RUNNING now.`);
            const res = await runProcess(proc, env, false, host);
            console.log(`[scheduled] ${proc.name} (${proc.id}): result success=${res.success} skipped=${!!res.skipped} log=${JSON.stringify(res.log)}`);
            if (res.success && !res.skipped) {
                await env.RSSSUM_KV.put(`state:period:${proc.id}:${proc.schedule.startAt}`, currentPeriod.toString());
            }
        }
    }
};

async function runProcess(proc, env, isTest, host) {
    const log = [];
    try {
        log.push(`Running Process: ${proc.name} (${proc.id})`);
        if (!proc.feedUrl) throw new Error("No feedUrl configured for this process.");

        const model = proc.modelName || DEFAULT_MODEL;
        const titleChars = parseInt(proc.titleChars) || DEFAULT_TITLE_LEN;
        const bodyChars = (proc.bodyChars === 0 || proc.bodyChars === "0") ? 0 : (parseInt(proc.bodyChars) || DEFAULT_BODY_LEN);
        const socialOnly = bodyChars <= 0;
        const maxItems = parseInt(proc.maxItems) || DEFAULT_ITEMS;
        const contextLen = parseInt(proc.contextLen) || DEFAULT_CONTEXT;
        const useFeedImages = proc.useFeedImages !== false;

        const allContextDocs = JSON.parse(await env.RSSSUM_KV.get("context_docs") || "[]");
        const attachedDocs = (proc.contextDocIds || []).map(id => allContextDocs.find(d => d.id === id)).filter(Boolean);
        const contextDocsText = attachedDocs.map(d => d.content).join("\n\n");

        log.push(`Fetching: ${proc.feedUrl}`);
        let feedRes;
        const isInt = proc.feedUrl.includes("your-subdomain.workers.dev");
        if (isInt && env.FEEDGATE && proc.feedUrl.includes("feedgate")) {
            feedRes = await env.FEEDGATE.fetch(new Request(proc.feedUrl));
        } else if (isInt && env.FEEDPOST && proc.feedUrl.includes("feedpost")) {
            feedRes = await env.FEEDPOST.fetch(new Request(proc.feedUrl));
        } else if (isInt && env.FEEDSERVE && proc.feedUrl.includes("feedserve")) {
            feedRes = await env.FEEDSERVE.fetch(new Request(proc.feedUrl));
        } else if (isInt && env.FEEDGEN && proc.feedUrl.includes("feedgen")) {
            feedRes = await env.FEEDGEN.fetch(new Request(proc.feedUrl));
        } else {
            feedRes = await fetch(proc.feedUrl, { headers: { "User-Agent": "feedsum/4.0" } });
        }

        if (!feedRes.ok) throw new Error(`Feed HTTP ${feedRes.status}`);
        const xml = await feedRes.text();

        const items = parseItems(xml, maxItems);
        if (items.length === 0) throw new Error("No items found.");
        log.push(`Parsed ${items.length} items.`);
        if (socialOnly) log.push("Text Length is 0 — running in social-only mode (no body, no sources).");

        const currentGuid = items[0].guid || items[0].link;

        // Extract top-level feed/channel title before the first item/entry
        const headerXml = xml.split(/<(?:item|entry)[\s>]/i)[0] || "";
        const titleMatch = headerXml.match(/<title[^>]*>(?:\s*<!\[CDATA\[)?([\s\S]*?)(?:\]\]>\s*)?<\/title>/i);
        let feedAccountName = titleMatch ? decodeEntities(stripTags(titleMatch[1])).trim() : "";
        feedAccountName = feedAccountName.replace(/\s*-\s*Instagram$/i, "").trim();

        const itemText = items.map((it, i) => {
            // 1. Prefer the item's individual source tag
            let src = (it.sourceTitle && it.sourceTitle !== "Unknown Source" && it.sourceTitle !== "Source")
                ? it.sourceTitle
                : feedAccountName;

            // 2. Ignore generic aggregator titles
            if (src && /^(feedgate|feedserve|unknown source|source)$/i.test(src.trim())) {
                src = "";
            }

            const accountTag = src ? `[Account: ${stripDomainTld(src)}] ` : "";
            return `${it.image ? "(Visual Available) " : ""}Item #${i} ${accountTag}: ${it.title}. ${it.description.slice(0, contextLen)}`;
        }).join("\n\n");

        const SOURCES_HEADER = "<h2>Sources</h2>";
        function sourceNameFor(it) {
            return resolveSourceName(it.sourceTitle, it.link);
        }
        let worstCaseSourcesLen = 0;
        if (proc.includeSources && !socialOnly) {
            // The actual sources list only ever includes 3 entries (topIdx is
            // sliced to 3 later), so reserve for the 3 longest — the old
            // all-items estimate could exceed the entire Text Length budget
            // and floor the AI's writing space at the 40-char minimum.
            const entryLens = items.map(it => sourceNameFor(it).length + 2 + (it.link || "").length + 4).sort((a, b) => b - a);
            worstCaseSourcesLen = SOURCES_HEADER.length + entryLens.slice(0, 3).reduce((sum, n) => sum + n, 0);
        }

        // Only one image ever gets picked, but we don't know which until after the AI
        // responds (it depends on themeIndices) — so this is a target estimate for the
        // prompt, not an enforced reservation. Actual truncation below always uses the
        // real picked credit length, so using an average (not worst-case) here just
        // gives the AI a more realistic length to aim for, with no overflow risk.
        let worstCaseCreditLen = 0;
        const itemsWithImages = items.filter(it => it.image);
        if (itemsWithImages.length > 0) {
            const totalNameLen = itemsWithImages.reduce((sum, it) => sum + sourceNameFor(it).replace(/[\.\!\?]+$/, "").length, 0);
            const avgNameLen = Math.round(totalNameLen / itemsWithImages.length);
            worstCaseCreditLen = 2 + "Image:".length + avgNameLen; // ". " + "Image:" + average name length
        }

        const contextDocsBlock = contextDocsText
            ? `\n\nREFERENCE INFORMATION (use this to inform accuracy and avoid contradicting known facts; do not quote it verbatim, do not repeat it in your output):\n${contextDocsText}`
            : "";

        const titleBudget = Math.max(20, titleChars - worstCaseCreditLen);
        const bodyBudget = Math.max(40, bodyChars - worstCaseSourcesLen);

        const systemInstruction = socialOnly
            ? `You are provided with ${items.length} items. Respond immediately with only a JSON object. No reasoning blocks in output.\n\n`
            + (proc.systemPrompt || DEFAULT_PROMPT)
            + contextDocsBlock
            + `\n\nThis is a self-contained post, not a headline or teaser for a longer article elsewhere.\n`
            + `\n\nSTRICT OUTPUT RULES:\n`
            + `- The post must be between ${Math.round(titleBudget * 0.85)} and ${titleBudget} characters — count every character, including spaces and punctuation. Do not go under ${Math.round(titleBudget * 0.85)} characters. A photo credit will be appended automatically after your text, and this limit already leaves room for it.\n`
            + `- Use the space available. A post that stops well short of the limit reads as thin and low on detail — include enough supporting detail to use it fully.\n`
            + BASE_GUARDRAILS
            + `\n\nCRITICAL: Return a JSON object exactly like this: {"title": "your post", "themeIndices": [0, 1]}. Output ONLY valid JSON.`
            : `You are provided with ${items.length} items. Respond immediately with only a JSON object. No reasoning blocks in output.\n\n`
            + (proc.systemPrompt || DEFAULT_PROMPT)
            + contextDocsBlock
            + `\n\nWrite two pieces of text on the same theme: a "title" (short social post) and a "body" (longer blog-style piece). They cover the same theme but are not the same text — the body should add detail the title didn't have room for.\n`
            + `\n\nSTRICT OUTPUT RULES:\n`
            + `- The "title" must be between ${Math.round(titleBudget * 0.85)} and ${titleBudget} characters — count every character, including spaces and punctuation. Do not go under ${Math.round(titleBudget * 0.85)} characters. A photo credit will be appended automatically after it, and this limit already leaves room for it.\n`
            + `- The "body" must be ${bodyBudget} characters or fewer, same counting rule. Use the space available.\n`
            + BASE_GUARDRAILS
            + `\n\nCRITICAL: Return a JSON object exactly like this: {"title": "your title", "body": "your body", "themeIndices": [0, 1]}. Output ONLY valid JSON.`;
        log.push(`Calling AI (${model})...`);
        const aiRes = await env.AI.run(model, {
            messages: [{ role: "system", content: systemInstruction }, { role: "user", content: itemText }],
            temperature: 0.4, max_tokens: 3000
        });

        let rawAi = "";
        try {
            const msg = aiRes?.choices?.[0]?.message;
            const content = msg ? (msg.content || msg.reasoning || "") : (aiRes.response || aiRes.result || aiRes);
            rawAi = (typeof content === 'object') ? JSON.stringify(content) : String(content);
        } catch (e) { rawAi = "AI Failure"; }

        let titleText = "", bodyText = "", themeIndices = [0];
        const jsonMatch = rawAi.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
            try {
                const structured = JSON.parse(jsonMatch[0]);
                titleText = (structured.title || "").trim();
                bodyText = (structured.body || "").trim();
                themeIndices = Array.isArray(structured.themeIndices) ? structured.themeIndices : [0];
            } catch (e) { log.push("JSON invalid. Rescuing raw text."); }
        }

        if (socialOnly) {
            if (!titleText) {
                titleText = rawAi.replace(/<think>[\s\S]*?<\/think>/gi, "").replace(/^["']|["']$/g, "").trim();
            }
            if (!titleText) throw new Error("AI returned no usable content.");
            bodyText = "";
        } else {
            if (!bodyText) {
                bodyText = rawAi.replace(/<think>[\s\S]*?<\/think>/gi, "").replace(/^["']|["']$/g, "").trim();
            }
            if (!bodyText) throw new Error("AI returned no usable content.");
            if (!titleText) {
                log.push("AI returned no title. Falling back to a truncated body excerpt.");
                titleText = bodyText.length > titleBudget ? bodyText.slice(0, titleBudget - 1).trim() + "…" : bodyText;
            }
        }

        let pickedImage = null, imageSource = null;
        if (useFeedImages) {
            for (const idx of themeIndices) {
                if (items[idx]?.image) {
                    pickedImage = items[idx].image;
                    imageSource = resolveSourceName(items[idx].sourceTitle, items[idx].link);
                    break;
                }
            }
        }

        if (!pickedImage && proc.folder) {
            pickedImage = await getRandomFallbackImage(env, host, proc.folder);
            imageSource = null;
        }

        let creditStr = "";
        if (pickedImage && imageSource) {
            const cleanSource = imageSource.replace(/[\.\!\?]+$/, "");
            creditStr = `. [Image: ${cleanSource}]`;
        }

        let sourcesStr = "";
        if (proc.includeSources && !socialOnly) {
            const usedIdx = (Array.isArray(themeIndices) && themeIndices.length > 0) ? themeIndices : items.map((_, i) => i);
            const topIdx = usedIdx.filter(idx => items[idx]).sort((a, b) => a - b).slice(0, 3);
            const lines = topIdx.map(idx => `${sourceNameFor(items[idx])}: ${items[idx].link || ""}`);
            if (lines.length > 0) sourcesStr = SOURCES_HEADER + lines.join("<br>\n");
        }

        // Title: truncate to leave room for the image credit, then append it
        const titleLimit = titleChars - creditStr.length;
        if (titleText.length > titleLimit) {
            log.push(`Pre-truncating title for credit (${titleText.length} > ${titleLimit})`);
            titleText = smartTruncate(titleText, titleLimit);
        }
        titleText = titleText.replace(/[\.\!\?]+$/, "");
        const finalTitle = titleText + (creditStr || ".");

        // Body: truncate to leave room for the sources list, then append it (skipped entirely in social-only mode)
        let finalBody = "";
        if (!socialOnly) {
            const bodyLimit = bodyChars - sourcesStr.length;
            if (bodyText.length > bodyLimit) {
                log.push(`Pre-truncating body for sources (${bodyText.length} > ${bodyLimit})`);
                bodyText = smartTruncate(bodyText, bodyLimit);
            }
            bodyText = bodyText.replace(/[\.\!\?]+$/, "");
            finalBody = bodyText + "." + sourcesStr;
        }


        if (isTest) log.push("[Test run — nothing was posted]");
        if (!isTest && proc.outputWebhooks && proc.outputWebhooks.length > 0) {
            const primaryIndex = (themeIndices && themeIndices.length > 0) ? themeIndices[0] : 0;
            const payload = {
                title: finalTitle,
                description: finalBody,
                link: items[primaryIndex]?.link || items[0]?.link || "",
                imageUrl: pickedImage || "",
                image: pickedImage || "",
                text: finalBody,
                source: proc.sourceName || "feedsum"
            };

            for (const wh of proc.outputWebhooks) {
                if (!wh.url) continue;
                const whUrl = wh.url + (wh.secret ? `?secret=${encodeURIComponent(wh.secret)}` : "");
                log.push(`Posting to: ${wh.name || wh.url}`);

                let whRes;
                const isWhInt = whUrl.includes("your-subdomain.workers.dev");
                if (isWhInt && env.FEEDPOST && whUrl.includes("feedpost")) {
                    whRes = await env.FEEDPOST.fetch(new Request(whUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) }));
                } else if (isWhInt && env.FEEDGATE && whUrl.includes("feedgate")) {
                    whRes = await env.FEEDGATE.fetch(new Request(whUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) }));
                } else {
                    whRes = await fetch(whUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
                }
                log.push(`Webhook [${wh.name}]: HTTP ${whRes.status}`);
            }
        }

        if (!isTest) await env.RSSSUM_KV.put(`state:last_guid:${proc.id}`, currentGuid);
        return { success: true, dryRun: isTest, title: finalTitle, summary: finalBody, imageUrl: pickedImage, log };
    } catch (err) { return { success: false, log: [...log, `ERROR: ${err.message}`] }; }
}

// ─── PARSING UTILITIES ──────────────────────────────────────────────────────

function parseItems(xml, max) {
    const items = [], re = /<(item|entry)>([\s\S]*?)<\/\1>/gi;
    let m;
    while ((m = re.exec(xml)) !== null && items.length < max) {
        const block = m[2];
        const rawDesc = extractField(block, "description") || extractField(block, "summary") || extractField(block, "content:encoded") || "";

        // 1. RSS <source>
        const isrc = block.match(/<source[^>]*>\s*(?:<!\[CDATA\[)?([^<]*?)(?:\]\]>)?\s*<\/source>/i);
        // 2. Atom <author><name>...</name></author> (used by Instagram/RSS-Bridge)
        const atomAuthor = block.match(/<author[^>]*>[\s\S]*?<name[^>]*>\s*(?:<!\[CDATA\[)?([^<]*?)(?:\]\]>)?\s*<\/name>[\s\S]*?<\/author>/i);
        // 3. RSS <dc:creator> or direct <author>
        const rssAuthor = block.match(/<(?:dc:creator|author)[^>]*>\s*(?:<!\[CDATA\[)?([^<]*?)(?:\]\]>)?\s*<\/(?:dc:creator|author)>/i);

        let rawSource = (isrc && isrc[1]) || (atomAuthor && atomAuthor[1]) || (rssAuthor && rssAuthor[1]) || "";
        let cleanSource = decodeEntities(stripTags(rawSource)).replace(/\s*-\s*Instagram$/i, "").trim();

        // Ignore placeholder/tool names so it can fall back to the top-level feed title
        if (!cleanSource || /^(rss-bridge|unknown source|source|author|admin)$/i.test(cleanSource)) {
            cleanSource = "Unknown Source";
        }

        items.push({
            title: extractField(block, "title"),
            description: stripTags(rawDesc),
            image: extractImageUrl(block, rawDesc),
            link: extractText(block, "link") || extractAttr(block, "link", "href"),
            guid: extractText(block, "guid") || extractText(block, "id") || "",
            sourceTitle: cleanSource
        });
    }
    return items;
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

// Strips the TLD (incl. two-part TLDs like co.uk) from a root domain:
// "whufc.com" → "whufc", "bbc.co.uk" → "bbc".
function secondaryDomain(domain) {
    const parts = domain.split('.');
    if (parts.length <= 1) return domain;
    const isTwoPartTld = parts[parts.length - 2].length <= 3;
    return parts.slice(0, isTwoPartTld ? -2 : -1).join('.') || domain;
}

// Strips the TLD from a source name that is just a bare domain:
// "kumb.com" → "kumb", "www.bbc.co.uk" → "bbc", "bbc.com" → "bbc".
// Names with spaces/other text ("Sky Sports") are returned unchanged.
function stripDomainTld(name) {
    // "kumb.com - West Ham United FC Online" → treat the leading domain as the site name
    const lead = (name || "").trim().match(/^((?:https?:\/\/)?(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|net|org|info|news|io|tv|co|uk|ie|app|blog))\s*[-–—|:]\s*\S/i);
    if (lead) name = lead[1];
    const n = (name || "").trim().replace(/^https?:\/\//i, "").replace(/^www\./i, "").replace(/\/.*$/, "");
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)*\.(com|net|org|info|news|io|tv|co|uk|ie|app|blog)$/i.test(n)) return name;
    const parts = n.split(".");
    if (parts.length === 2) return parts[0];
    const secondLast = parts[parts.length - 2];
    return (secondLast.length <= 3 ? parts.slice(0, -2) : parts.slice(0, -1)).join(".");
}

// Resolves a display-ready source name: metadata <source>/<author> names are
// used unchanged; the URL fallback returns the secondary domain only
// ("whufc", not "whufc.com"). Names over SOURCE_NAME_MAX_LEN chars fall back
// too — unless the domain is in SOURCE_NAME_EXCEPTIONS (compared on the full
// domain), where the longer name is kept as-is.
function resolveSourceName(sourceTitle, link) {
    const domain = extractRootDomain(link);
    const short = secondaryDomain(domain);
    if (!sourceTitle || sourceTitle === "Unknown Source" || sourceTitle === "Source") return short;
    if (sourceTitle.length > SOURCE_NAME_MAX_LEN && !SOURCE_NAME_EXCEPTIONS.includes(domain)) return short;
    return stripDomainTld(sourceTitle);
}

function extractImageUrl(block, desc) {
    const mediaRe = /<(?:media:content|media:thumbnail|enclosure)([^>]*)>/gi;
    let mm;
    while ((mm = mediaRe.exec(block)) !== null) {
        const attrs = mm[1], urlMatch = attrs.match(/url=["']([^"']+)["']/i);
        if (!urlMatch) continue;
        const candidate = urlMatch[1], typeMatch = attrs.match(/type=["']([^"']+)["']/i);
        if (typeMatch && !typeMatch[1].toLowerCase().startsWith("image")) continue;
        if (/\.(mp4|m4v|mov|webm|m3u8|avi|mkv|flv)(?:\?.*)?$/i.test(candidate) || /(?:youtube\.com|youtu\.be|vimeo\.com)/i.test(candidate)) continue;
        return candidate;
    }
    const imgTag = desc.match(/<img[^>]+src=["']([^"']+)["']/i);
    return imgTag ? imgTag[1] : null;
}

function extractField(xml, tag) { const ct = tag.replace(':', '\\:'), re = new RegExp(`<${ct}[^>]*>\\s*(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?\\s*<\\/${ct}>`, "i"), m = re.exec(xml); return m ? decodeEntities(m[1].trim()) : ""; }
function extractText(xml, tag) { const re = new RegExp(`<${tag}[^>]*>([^<]*)<\\/${tag}>`, "i"), m = re.exec(xml); return m ? m[1].trim() : ""; }
function extractAttr(xml, tag, attr) { const re = new RegExp(`<${tag}[^>]*${attr}=["']([^"']+)["']`, "i"), m = re.exec(xml); return m ? m[1] : ""; }
function stripTags(s) { return s.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim(); }
function decodeEntities(s) { if (!s) return ""; return s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, " ").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(parseInt(n))).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16))); }
function serveJson(obj) { return new Response(JSON.stringify(obj), { headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" } }); }

// Returns a random image URL from the given library folder, or null if none exist.
async function getRandomFallbackImage(env, host, folder) {
    try {
        if (!folder) return null;
        const list = await env.BUCKET.list({ prefix: `library/${folder}/` });
        if (!list.objects.length) return null;
        const obj = list.objects[Math.floor(Math.random() * list.objects.length)];
        return `https://${host}/image/${encodeURIComponent(obj.key)}`;
    } catch (e) {
        return null;
    }
}

// Truncates at the last sentence-ending punctuation within the limit; if none exists
// (e.g. one long comma-heavy sentence), falls back to the last word boundary instead
// of cutting mid-word. Trailing punctuation/period is added back by the caller.
function smartTruncate(text, limit) {
    if (text.length <= limit) return text;
    const truncated = text.slice(0, limit);
    const lastPunc = Math.max(truncated.lastIndexOf("."), truncated.lastIndexOf("!"), truncated.lastIndexOf("?"));
    if (lastPunc > 0) return truncated.slice(0, lastPunc + 1);
    const lastSpace = truncated.lastIndexOf(" ");
    return lastSpace > 0 ? truncated.slice(0, lastSpace).trim() : truncated.trim();
}

// ─── INTEGRATED ADMIN UI ──────────────────────────────────────────────────

function renderUI() {
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>FeedSum v4.8</title>
  <style>
    /* 1. GLOBAL LAYOUT & TYPOGRAPHY */
    body { background-color: white; color: black; font-family: Verdana, sans-serif; max-width: 700px; margin: 40px auto; padding: 0 20px; line-height: 1.5; }
    
    /* 2. HEADINGS */
    h1 { font-size: 1.2em; margin-bottom: 20px; }
    h2 { font-size: 1em; margin-top: 32px; padding: 8px 10px; background-color: #f0f0f0; display: flex; justify-content: space-between; align-items: center; cursor: pointer; user-select: none; }
    h2 .chevron { font-style: normal; font-size: 0.85em; color: #666; }
    h3 { font-size: 0.9em; margin: 20px 0 10px 0; }
    
    /* 3. FORM ELEMENTS */
    label { display: block; margin-top: 16px; font-size: 0.9em; font-weight: bold; }
    input[type="text"], input[type="password"], input[type="number"], input[type="date"], input[type="time"], select, textarea { width: 100%; padding: 6px; margin-top: 4px; font-family: Verdana, sans-serif; font-size: 0.9em; box-sizing: border-box; border: 1px solid #ccc; }
    textarea { min-height: 80px; }
    .checkrow { display: flex; gap: 24px; margin-top: 16px; flex-wrap: wrap; }
    .checkrow label { margin-top: 0; font-weight: normal; cursor: pointer; display: flex; align-items: center; gap: 6px; }
    span.required { color: red; margin-left: 4px; }
    
    /* 4. BUTTONS */
    button { padding: 8px 14px; font-family: Verdana, sans-serif; cursor: pointer; border-radius: 0; border: 1px solid #ccc; background: #eee; }
    .buttons { margin-top: 20px; display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
    .red { color: red !important; }
    .btn-small { padding: 4px 8px; font-size: 0.8em; }
    .btn-link { font-size: 0.8em; color: #666; border: none; background: none; text-decoration: underline; padding: 0; }
    
    /* 5. STRUCTURAL COMPONENTS */
    .card { border: 1px solid #ccc; padding: 15px; margin-top: 10px; }
    .wf-row { display: flex; justify-content: space-between; align-items: center; padding: 10px 0; border-bottom: 1px solid #eee; font-size: 0.9em; }
    .wf-btns { display: flex; gap: 6px; flex-shrink: 0; }
.wf-settings, .manual-area { background-color: #f9f9f9; padding: 12px 16px; margin-top: 8px; border: none; line-height: 1.8; font-size: 0.85em; }
    .wf-settings { display: none; }    .wf-settings, .manual-area { background-color: #f9f9f9; padding: 12px 16px; margin-top: 8px; border: none; line-height: 1.8; font-size: 0.85em; }
    .wf-settings dt { font-weight: bold; float: left; width: 130px; clear: left; }
    .wf-settings dd { margin-left: 140px; margin-bottom: 4px; }
    
    /* 6. MISCELLANEOUS UTILITIES */
    .note, .char-count { font-size: 0.8em; color: #555; margin-top: 4px; }
    code { background-color: #f0f0f0; padding: 0.2em 0.4em; border-radius: 3px; word-break: break-all; font-family: monospace; }
    pre { background-color: #f0f0f0; padding: 1em; white-space: pre-wrap; word-wrap: break-word; overflow-wrap: anywhere; border-radius: 4px; font-size: 0.85em; margin-top: 8px; display: none; }
    .sched-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-top: 10px; }
    .short { width: 50px !important; }
    .row { display: flex; gap: 8px; align-items: center; margin-top: 8px; }
    .msg { font-size: 0.85em; margin-top: 10px; display: none; }
    .ok { color: green; } .fail { color: red; }
    
    /* CUSTOM GALLERY ELEMENTS */
    #gallery { display: grid; grid-template-columns: repeat(auto-fill, minmax(100px, 1fr)); gap: 10px; margin-top: 10px; }
    .thumb-wrap { position: relative; border: 1px solid #ddd; padding: 4px; }
    .thumb { width: 100%; aspect-ratio: 1; object-fit: cover; }
    .thumb-del { position: absolute; top: 0; right: 0; background-color: red; color: white; border: none; cursor: pointer; padding: 2px 6px; font-size: 10px; }
    

  </style>
</head>
<body>
<h1>FeedSum v4.8</h1>

  <div id="loginView">
    <label>Admin Key</label>
    <input type="password" id="adminKey" onkeydown="if(event.key==='Enter')connect()">
    <div class="buttons"><button onclick="connect()">Connect</button></div>
    <p id="loginMsg" class="note red" style="display:none">Incorrect key.</p>
  </div>

  <div id="mainView" style="display:none">
    <button class="btn-link" onclick="logout()">[Disconnect]</button>

    <h2 onclick="toggleSec('procListSec', this)">Processes</h2>
    <div id="procListSec" style="display:none">
      <div class="buttons" style="margin-top:10px; margin-bottom:20px;">
        <button onclick="editP(null)">+ Add Process</button>
      </div>
      <div id="pList">Loading...</div>
    </div>

    <div id="procEditSec" class="card" style="display:none">
      <h3 id="formTitle" style="margin-top:0">New Process</h3>
      
      <label>Process Name<span class="required">*</span></label>
      <input type="text" id="pName">
      
<div class="checkrow" id="sourcesRow">
        <label><input type="checkbox" id="pIncludeSources" onchange="calcTokens()"> Include Sources List <span style="font-weight:normal"></span></label>
      </div>
      
      <label>Feed URL<span class="required">*</span></label>
      <input type="text" id="pFeed" placeholder="https://...">
      
      <label>Post Source Name</label>
      <input type="text" id="pSource" placeholder="e.g. MyFeedName">
      <p class="note">Identifies this summary in → destination webhooks (e.g., FeedGate).</p>

<h3>Source Tuning</h3>
      <p id="tokenEstimate" class="note"></p>
      <div style="display:flex; gap:20px">
        <div style="flex:1"><label>Items to Process</label><input type="number" id="pItems" value="${DEFAULT_ITEMS}" oninput="calcTokens()"></div>
        <div style="flex:1"><label>Context Chars/Item</label><input type="number" id="pContext" value="${DEFAULT_CONTEXT}" oninput="calcTokens()"></div>
      </div>

      <label>Context Documents</label>
      <p class="note">Attach reference material (e.g. current squad list) the AI should use to avoid factual mistakes. Selected documents also count toward the token estimate above.</p>
      <div id="ctxPicker"></div>

      <h3>AI Engine</h3>
      <label>Model Name</label>
      <input type="text" id="pModel" placeholder="${DEFAULT_MODEL}">
      <label>System Prompt</label>
      <textarea id="pPrompt" placeholder="${DEFAULT_PROMPT}"></textarea>
      <p class="note">Uses {COUNT} for item count.</p>
<div style="display:flex; gap:20px">
        <div style="flex:1"><label>Title Length (chars)</label><input type="number" id="pTitleLen" value="${DEFAULT_TITLE_LEN}"></div>
        <div style="flex:1"><label>Text Length (chars)</label><input type="number" id="pTextLen" value="${DEFAULT_BODY_LEN}" oninput="toggleSourcesVisibility()"></div>
      </div>
      <p class="note">Title is the social post (image credit is appended automatically when an image is used). Text is the longer blog-style body — set to 0 for a self-contained social-only post with no separate body.</p>

      <h3>Schedule</h3>
      <div class="sched-grid">
        <div><label>First Run Date (UTC) — save a new one to reset the schedule</label><input type="date" id="pStartDate"></div>
        <div><label>First Run Time (UTC)</label><input type="time" id="pStartTime"></div>
        <div style="grid-column: 1 / -1;"><label>Interval (Hours)</label><input type="number" id="pInt" value="24" step="0.5"></div>
      </div>

      <h3>→ Output Webhooks</h3>
            <div id="wList"></div>
      <button class="btn-small" style="margin-top:8px" onclick="addWebhook()">+ Add Webhook</button>

<h3>Images</h3>
      <div class="checkrow">
        <label><input type="checkbox" id="pUseFeedImages" checked onchange="toggleSourcesVisibility()"> Use feed images</label>
      </div>
      <p class="note">When on, feed images are used when available (with a credit), falling back to a random image from the folder below if none. When off, only the folder below is used, with no credit — useful for social-only posts to save characters.</p>
      <label>Library Folder</label>
      <input type="text" id="pFolder" placeholder="e.g. irons-all-in">

      <div class="buttons">
        <button onclick="saveP()">Save Process</button>
        <button onclick="cancelP()">Cancel</button>
        <button id="btnTest" style="display:none" onclick="testP(true)">Test</button>
        <button id="btnRun" style="display:none" onclick="testP(false)">Run Now</button>
      </div>
<pre id="testLog" style="display:none"></pre>
      </div>

    <h2 onclick="toggleSec('ctxListSec', this)">Context Documents</h2>
    <div id="ctxListSec" style="display:none">
      <p class="note">Reference documents (e.g. current squad list) that can be attached to processes to improve AI accuracy.</p>
      <div class="buttons" style="margin-top:10px; margin-bottom:20px;">
        <button onclick="editCtx(null)">+ Add Context Document</button>
      </div>
      <div id="ctxList">Loading...</div>
    </div>

    <div id="ctxEditSec" class="card" style="display:none">
      <h3 id="ctxFormTitle" style="margin-top:0">New Context Document</h3>
      <label>Document Name<span class="required">*</span></label>
      <input type="text" id="ctxName">
      <label>Content</label>
      <textarea id="ctxContent" style="min-height:160px" oninput="updateCtxCharCount()"></textarea>
      <p class="note" id="ctxCharCount"></p>
      <div class="buttons">
        <button onclick="saveCtx()">Save Document</button>
        <button onclick="cancelCtx()">Cancel</button>
      </div>
    </div>

<h2 onclick="toggleSec('libSec', this)">Image Library</h2>
    <div id="libSec" style="display:none">
      <p class="note">Shared across all tools via the content-library bucket, organised into folders (e.g. irons-all-in, acorn).</p>
      <label>Folder</label>
      <input type="text" id="libFolder" placeholder="e.g. irons-all-in" oninput="loadGallery()">
      <input type="file" id="fileInput" onchange="uploadImage()">
      <div id="gallery">Enter a folder name above.</div>
    </div>

  <script>
    let KEY = "", API = "", procs = [], libImgs = [], contextDocs = [], editingId = null, editingCtxId = null;

    function toggleSec(id, h2) { 
      const b=document.getElementById(id); 
      if (!b) return;
      const isOpen = b.style.display === 'block';
      b.style.display = isOpen ? 'none' : 'block'; 
      const c = h2 ? h2.querySelector('.chevron') : null;
    }

async function req(path, m='GET', body=null) {
      const opts = { method: m, headers: { 'X-Admin-Key': KEY } };
      if (body instanceof FormData) opts.body = body;
      else if (body) { opts.body = JSON.stringify(body); opts.headers['Content-Type'] = 'application/json'; }
      const r = await fetch(path, opts);
      if (!r.ok) {
        if (r.status === 401) { logout(); throw new Error("Unauthorized"); }
        throw new Error("HTTP " + r.status);
      }
      return r.json();
    }



    async function connect() {
      KEY = document.getElementById("adminKey").value.trim();
      try {
        await req("/api/connect", "POST");
        localStorage.setItem("fs_key", KEY);
        document.getElementById("loginView").style.display = "none";
        document.getElementById("mainView").style.display = "block";
        loadData();
      } catch(e) {
        document.getElementById("loginMsg").style.display = "block";
      }
    }

function logout() { localStorage.removeItem("fs_key"); location.reload(); }

async function loadData() {
      try {
        procs = await req("/api/processes");
        contextDocs = await req("/api/contextdocs");
        renderList();
        renderCtxList();
      } catch(e) { alert("Error loading data: " + e.message); }
    }

    function renderList() {
      const html = procs.map(p => {
        const whCount = (p.outputWebhooks || []).length;
        return \`
        <div class="wf-row">
          <span><strong>\${p.name}</strong> <span style="color:#666; font-size:0.8em">(\${whCount} → outputs)</span></span>
          <div class="wf-btns">
            <button class="btn-small" onclick="toggleSec('sets-\${p.id}')">Info</button>
            <button class="btn-small" onclick="editP('\${p.id}')">Edit</button>
            <button class="btn-small red" onclick="delP('\${p.id}')">Del</button>
          </div>
        </div>
        <div id="sets-\${p.id}" class="wf-settings">
          <dl>
            <dt>Feed</dt><dd><code>\${p.feedUrl}</code></dd>
                        <dt>Schedule</dt><dd>Every \${p.schedule?.intervalHours || 24} hrs from \${p.schedule?.startAt || '(not set)'}</dd>
<dt>Folder</dt><dd>\${p.folder || '(none)'}</dd>
          </dl>
        </div>\`;
      }).join('');
      document.getElementById('pList').innerHTML = html || '<p class="note">No processes found.</p>';
    }

async function loadGallery() {
      const folder = document.getElementById('libFolder').value.trim();
      if (!folder) { document.getElementById('gallery').innerText = "Enter a folder name above."; return; }
      document.getElementById('gallery').innerText = "Loading...";
      try {
        libImgs = await req("/api/library?folder=" + encodeURIComponent(folder));
        renderGallery();
      } catch (e) { document.getElementById('gallery').innerText = "Error loading library."; }
    }

    function renderGallery() {
      document.getElementById('gallery').innerHTML = libImgs.map(i => 
        \`<div class="thumb-wrap">
          <img class="thumb" src="\${i.url}">
          <button class="thumb-del" onclick="delImg('\${i.key}')">X</button>
        </div>\`
      ).join('') || '<p class="note">No images in this folder yet.</p>';
    }



    function renderCtxList() {
      document.getElementById('ctxList').innerHTML = contextDocs.map(d => \`
        <div class="wf-row">
          <span><strong>\${d.name}</strong> <span style="color:#666; font-size:0.8em">(\${d.content.length} chars)</span></span>
          <div class="wf-btns">
            <button class="btn-small" onclick="editCtx('\${d.id}')">Edit</button>
            <button class="btn-small red" onclick="delCtx('\${d.id}')">Del</button>
          </div>
        </div>\`
      ).join('') || '<p class="note">No context documents yet.</p>';
    }

    function buildCtxPicker(assignedIds = []) {
      document.getElementById('ctxPicker').innerHTML = contextDocs.map(d => \`
        <label style="display:flex; align-items:center; gap:6px; font-weight:normal; margin-top:8px">
          <input type="checkbox" class="ctx-check" value="\${d.id}" \${assignedIds.includes(d.id) ? 'checked' : ''} onchange="calcTokens()">
          \${d.name}
        </label>\`
      ).join('') || '<p class="note">No context documents available. Add one in the Context Documents section.</p>';
    }

    function updateCtxCharCount() {
      const n = document.getElementById('ctxContent').value.length;
      document.getElementById('ctxCharCount').innerText = n + ' characters';
    }

    function editCtx(id) {
      editingCtxId = id;
      const d = id ? contextDocs.find(x => x.id === id) : {};
      document.getElementById('ctxFormTitle').innerText = id ? "Edit Context Document" : "New Context Document";
      document.getElementById('ctxName').value = d.name || '';
      document.getElementById('ctxContent').value = d.content || '';
      updateCtxCharCount();
      document.getElementById('ctxListSec').style.display = 'none';
      document.getElementById('ctxEditSec').style.display = 'block';
    }

    function cancelCtx() {
      document.getElementById('ctxEditSec').style.display = 'none';
      document.getElementById('ctxListSec').style.display = 'block';
    }

    async function saveCtx() {
      const name = document.getElementById('ctxName').value.trim();
      if (!name) return alert("Name is required");
      const content = document.getElementById('ctxContent').value;
      const d = { id: editingCtxId || crypto.randomUUID(), name, content };
      if (editingCtxId) { const idx = contextDocs.findIndex(x => x.id === editingCtxId); contextDocs[idx] = d; }
      else { contextDocs.push(d); }
      try {
        await req("/api/contextdocs", "POST", contextDocs);
        cancelCtx(); renderCtxList();
      } catch(e) { alert("Save failed: " + e.message); }
    }

    async function delCtx(id) {
      if(!confirm("Delete this context document?")) return;
      contextDocs = contextDocs.filter(x => x.id !== id);
      try { await req("/api/contextdocs", "POST", contextDocs); renderCtxList(); }
      catch(e) { alert("Delete failed: " + e.message); }
    }

function calcTokens() {
      const i = parseInt(document.getElementById('pItems').value) || 0, c = parseInt(document.getElementById('pContext').value) || 0;
      const ctxChecks = document.querySelectorAll('.ctx-check:checked');
      const ctxChars = Array.from(ctxChecks).reduce((sum, cb) => {
        const doc = contextDocs.find(d => d.id === cb.value);
        return sum + (doc ? doc.content.length : 0);
      }, 0);
      const t = Math.floor((i * c + ctxChars) / 4); const el = document.getElementById('tokenEstimate');
      el.innerText = 'Estimated Input: ' + t + ' tokens' + (ctxChars ? ' (incl. ' + Math.floor(ctxChars/4) + ' from context docs)' : '');
if (t > 3500) { el.innerText += " (High risk of AI timeout/empty response)"; el.style.color = 'red'; }
      else { el.style.color = '#888'; }
    }

    function toggleSourcesVisibility() {
      const textLen = parseInt(document.getElementById('pTextLen').value) || 0;
      const row = document.getElementById('sourcesRow');
      if (textLen <= 0) {
        row.style.display = 'none';
        document.getElementById('pIncludeSources').checked = false;
      } else {
        row.style.display = 'flex';
      }
    }

    function addWebhook(name='', url='', secret='') {
      const d = document.createElement('div'); d.className = 'row';
      d.innerHTML = \`<input type="text" class="wh-name" value="\${name}" placeholder="Name" style="width:120px">
        <input type="text" class="wh-url" value="\${url}" placeholder="URL" style="flex:1">
        <input type="text" class="wh-sec" value="\${secret}" placeholder="Secret" style="width:120px">
        <button class="btn-small" onclick="this.parentElement.remove()">-</button>\`;
      document.getElementById('wList').appendChild(d);
    }

    function editP(id) {
      editingId = id; const p = id ? procs.find(x => x.id === id) : {};
      document.getElementById('formTitle').innerText = id ? "Edit Process" : "New Process";
document.getElementById('pName').value = p.name || '';
      document.getElementById('pIncludeSources').checked = !!p.includeSources;
      document.getElementById('pFeed').value = p.feedUrl || '';
      document.getElementById('pSource').value = p.sourceName || '';
      document.getElementById('pItems').value = p.maxItems || ${DEFAULT_ITEMS};
      document.getElementById('pContext').value = p.contextLen || ${DEFAULT_CONTEXT};
      document.getElementById('pModel').value = p.modelName || '';
      document.getElementById('pPrompt').value = p.systemPrompt || '';
document.getElementById('pTitleLen').value = p.titleChars || ${DEFAULT_TITLE_LEN};
      document.getElementById('pTextLen').value = (p.bodyChars === 0 || p.bodyChars === '0') ? 0 : (p.bodyChars || ${DEFAULT_BODY_LEN});
      toggleSourcesVisibility();
const startAt = p.schedule?.startAt || '';
      document.getElementById('pStartDate').value = startAt ? startAt.split('T')[0] : '';
      document.getElementById('pStartTime').value = startAt ? startAt.split('T')[1].slice(0, 5) : '';
      document.getElementById('pInt').value = p.schedule?.intervalHours || 24;
      
      document.getElementById('wList').innerHTML = '';
      (p.outputWebhooks || []).forEach(w => addWebhook(w.name, w.url, w.secret));
      if (!id) addWebhook();
      
document.getElementById('pUseFeedImages').checked = p.useFeedImages !== false;
      document.getElementById('pFolder').value = p.folder || '';
      buildCtxPicker(p.contextDocIds || []);
      calcTokens();
      
      document.getElementById('btnTest').style.display = id ? 'inline-block' : 'none';
      document.getElementById('btnRun').style.display = id ? 'inline-block' : 'none';
      document.getElementById('testLog').style.display = 'none';
      document.getElementById('procListSec').style.display = 'none';
      document.getElementById('procEditSec').style.display = 'block';
    }

    function cancelP() {
      document.getElementById('procEditSec').style.display = 'none';
      document.getElementById('procListSec').style.display = 'block';
    }

    async function saveP() {
      const name = document.getElementById('pName').value.trim();
      if (!name) return alert("Name is required");

let sDate = document.getElementById('pStartDate').value;
      let sTime = document.getElementById('pStartTime').value;

      // Forgiving fallback logic: default to today/midnight if one is missing
      if (sDate || sTime) {
        if (!sDate) sDate = new Date().toISOString().split('T')[0];
        if (!sTime) sTime = "00:00";
        sTime = sTime.substring(0, 5); // Ensure HH:MM format
      }
      const finalStartAt = (sDate && sTime) ? sDate + 'T' + sTime + ':00.000Z' : '';

const p = {
        id: editingId || crypto.randomUUID(),
        name: name,
        includeSources: document.getElementById('pIncludeSources').checked,
        contextDocIds: Array.from(document.querySelectorAll('.ctx-check:checked')).map(cb => cb.value),
        feedUrl: document.getElementById('pFeed').value.trim(),
        sourceName: document.getElementById('pSource').value.trim(),
        maxItems: document.getElementById('pItems').value,
        contextLen: document.getElementById('pContext').value,
        modelName: document.getElementById('pModel').value.trim(),
        systemPrompt: document.getElementById('pPrompt').value.trim(),
titleChars: document.getElementById('pTitleLen').value,
        bodyChars: document.getElementById('pTextLen').value,
        useFeedImages: document.getElementById('pUseFeedImages').checked,
        schedule: { startAt: finalStartAt, intervalHours: document.getElementById('pInt').value },
        outputWebhooks: Array.from(document.getElementById('wList').children).map(row => ({
          name: row.querySelector('.wh-name').value.trim(),
          url: row.querySelector('.wh-url').value.trim(),
          secret: row.querySelector('.wh-sec').value.trim()
        })).filter(w => w.url),
folder: document.getElementById('pFolder').value.trim()
      };

      if (editingId) { const idx = procs.findIndex(x => x.id === editingId); procs[idx] = p; } 
      else { procs.push(p); }
      
      try {
        await req("/api/processes", "POST", procs);
        cancelP(); renderList();
      } catch(e) { alert("Save failed: " + e.message); }
    }

    async function delP(id) {
      if(!confirm("Delete this process?")) return;
      procs = procs.filter(x => x.id !== id);
      try { await req("/api/processes", "POST", procs); renderList(); } 
      catch(e) { alert("Delete failed: " + e.message); }
    }

    async function testP(test) {
      if (!editingId) return;
      const btn = document.getElementById(test ? "btnTest" : "btnRun");
      const other = document.getElementById(test ? "btnRun" : "btnTest");
      btn.disabled = true; other.disabled = true; btn.innerText = "Running...";
      const l = document.getElementById("testLog"); l.style.display = "block"; l.innerText = "Processing...";
      try {
        const res = await req("/api/run/" + editingId + "?test=" + test, "POST");
        l.innerText = fmtRun(res);
      } catch (e) { l.innerText = "Run failed: " + e.message; }
      btn.disabled = false; other.disabled = false;
      btn.innerText = test ? "Test" : "Run Now";
    }

    function fmtRun(r) {
      const NL = String.fromCharCode(10);
      if (!r) return "No result.";
      const out = [];
      if (r.dryRun) out.push("[Test run — nothing was posted]");
      if (r.skipped) out.push("[Skipped — feed unchanged since last live run]");
      if (r.title) out.push("Title: " + r.title);
      if (r.summary) out.push("Body: " + r.summary);
      if (r.imageUrl) out.push("Image: " + r.imageUrl);
      if (r.log && r.log.length) out.push("──────────", ...r.log);
      if (r.success === false) out.push("Run FAILED.");
      return out.join(NL);
    }

async function uploadImage() {
      const folder = document.getElementById("libFolder").value.trim();
      const f = document.getElementById("fileInput").files[0];
      if (!folder) return alert("Enter a folder name first.");
      if(!f) return;
      const fd = new FormData(); fd.append("image", f); fd.append("folder", folder);
      try { await req("/api/library", "POST", fd); await loadGallery(); } catch(e) { alert("Upload failed"); }
    }

    async function delImg(key) {
      if(!confirm("Delete image from R2?")) return;
      try { await req("/api/library", "DELETE", {key}); await loadGallery(); } catch(e) { alert("Delete failed"); }
    }

    window.onload = () => { const saved = localStorage.getItem("fs_key"); if (saved) { document.getElementById("adminKey").value = saved; connect(); } };
  </script>
</body>
</html>`;
}