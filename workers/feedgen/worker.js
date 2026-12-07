// ════════════════════════════════════════════════════════════════════════════
// FEEDGEN WORKER (Generic Examples)
// ════════════════════════════════════════════════════════════════════════════
// Custom RSS generator for Cloudflare Workers.
// Converts custom sites, APIs, and upstream feeds into valid RSS 2.0 XML.
// ════════════════════════════════════════════════════════════════════════════

const UA_SPOOF = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const MAX_ITEMS = 20;

export default {
    async scheduled(controller, env, ctx) {
        // Example cron trigger (e.g. daily cache warming)
    },
    async fetch(request, env, ctx) {
        if (request.method === 'OPTIONS') {
            return new Response(null, {
                headers: {
                    'Access-Control-Allow-Origin': '*',
                    'Access-Control-Allow-Methods': 'GET, OPTIONS',
                }
            });
        }

        const url = new URL(request.url);
        const path = url.pathname.substring(1);

        // 1. Cached Upstream Feed Proxy
        if (path === 'cached-feed') {
            try {
                const cacheKey = 'upstream_feed:xml';
                if (env.CACHE_KV) {
                    const cached = await env.CACHE_KV.get(cacheKey);
                    if (cached) return serveRss(cached);
                }
                const res = await fetch('https://example.com/feed.xml', {
                    headers: { 'User-Agent': UA_SPOOF }
                });
                if (!res.ok) throw new Error('HTTP ' + res.status);
                const xml = await res.text();
                if (env.CACHE_KV) {
                    await env.CACHE_KV.put(cacheKey, xml, { expirationTtl: 3600 });
                }
                return serveRss(xml);
            } catch (err) {
                return errResponse(err);
            }
        }

        // 2. eBay Search to RSS (Item of the Day / Rolling Queue)
        if (path === 'ebay-feed') {
            try {
                return serveRss(await scrapeEbaySearch(env, 'Vintage collectables'));
            } catch (err) {
                return errResponse(err);
            }
        }

        // 3. Apify Dataset to RSS
        if (path === 'dataset-feed') {
            try {
                return serveRss(await scrapeApifyDataset('Example Updates', 'YOUR_ACTOR_TASK_ID', env.APIFY_TOKEN));
            } catch (err) {
                return errResponse(err);
            }
        }

        // 4. Privacy policy route (Required for eBay Developer App certification)
        if (path === 'privacy') {
            return new Response(
                `This application accesses the eBay Browse API using application credentials only.\nIt does not process or persist personal user data.`,
                { status: 200, headers: { 'Content-Type': 'text/plain;charset=UTF-8' } }
            );
        }

        return new Response('FeedGen Active.\nEndpoints:\n  /cached-feed\n  /ebay-feed\n  /dataset-feed\n  /privacy', {
            status: 200,
            headers: { 'Content-Type': 'text/plain' }
        });
    },
};

// ─── EBAY SEARCH SCRAPER ───────────────────────────────────────────────────

async function getEbayToken(env) {
    const creds = btoa(`${env.EBAY_CLIENT_ID}:${env.EBAY_CLIENT_SECRET}`);
    const res = await fetch('https://api.ebay.com/identity/v1/oauth2/token', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'Authorization': 'Basic ' + creds
        },
        body: 'grant_type=client_credentials&scope=https://api.ebay.com/oauth/api_scope'
    });
    if (!res.ok) throw new Error('eBay OAuth failed: HTTP ' + res.status);
    const data = await res.json();
    return data.access_token;
}

async function scrapeEbaySearch(env, query) {
    const token = await getEbayToken(env);
    const searchUrl = `https://api.ebay.com/buy/browse/v1/item_summary/search?q=${encodeURIComponent(query)}&limit=10&sort=newlyListed`;
    const res = await fetch(searchUrl, {
        headers: { 'Authorization': 'Bearer ' + token, 'Accept-Encoding': 'gzip' }
    });
    if (!res.ok) throw new Error('eBay Browse API error: HTTP ' + res.status);

    const data = await res.json();
    const listings = data.itemSummaries || [];
    const items = listings.map(item => ({
        title: item.title + ' #Ad',
        link: item.itemWebUrl || '',
        pubDate: new Date().toUTCString(),
        image: item.image?.imageUrl || '',
        description: `${item.price ? item.price.value + ' ' + item.price.currency : ''} - ${item.condition || ''}`
    }));

    return buildRss('eBay Search Feed', 'https://www.ebay.com', `Search results for ${query}`, items);
}

// ─── APIFY DATASET SCRAPER ────────────────────────────────────────────────

async function scrapeApifyDataset(feedTitle, taskId, apifyToken) {
    if (!apifyToken) throw new Error('Missing APIFY_TOKEN');
    const targetUrl = `https://api.apify.com/v2/actor-tasks/${taskId}/runs/last/dataset/items?token=${apifyToken}`;
    const res = await fetch(targetUrl);
    if (!res.ok) throw new Error('HTTP ' + res.status + ' fetching from Apify');

    const dataset = await res.json();
    const items = (Array.isArray(dataset) ? dataset : []).slice(0, MAX_ITEMS).map(item => ({
        title: (item.text || item.title || 'Update').substring(0, 60),
        link: item.url || item.link || '',
        pubDate: new Date(item.timestamp || Date.now()).toUTCString(),
        image: item.imageUrl || '',
        description: item.text || item.summary || ''
    }));

    return buildRss(feedTitle, 'https://example.com', `Feed generated via Apify`, items);
}

// ─── UTILITIES ─────────────────────────────────────────────────────────────

function buildRss(title, link, description, items) {
    const itemXml = items.map(it => {
        const mediaTag = it.image ? `<media:content url="${esc(it.image)}" medium="image"/>` : '';
        const descContent = it.description || it.title;
        return `<item><title>${esc(it.title)}</title><link>${esc(it.link)}</link>${it.pubDate ? `<pubDate>${it.pubDate}</pubDate>` : ''}<guid isPermaLink="false">${esc(it.link)}</guid><description><![CDATA[${descContent}]]></description>${mediaTag}</item>`;
    }).join('');

    return `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/"><channel><title>${esc(title)}</title><link>${esc(link)}</link><description>${esc(description)}</description>${itemXml}</channel></rss>`;
}

function serveRss(xml) {
    return new Response(xml, {
        headers: {
            'Content-Type': 'application/rss+xml;charset=UTF-8',
            'Cache-Control': 'public, max-age=300',
            'Access-Control-Allow-Origin': '*'
        }
    });
}

function errResponse(err) {
    return new Response('Error generating feed: ' + err.message, { status: 500, headers: { 'Content-Type': 'text/plain' } });
}

function esc(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}