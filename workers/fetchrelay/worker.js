// ═══════════════════════════════════════════════════════════════════════════
// FETCHRELAY v1.0
// ═══════════════════════════════════════════════════════════════════════════
// London-placed fetch relay. Other Workers call it through a service binding;
// it fetches an allow-listed URL from a UK data centre and passes the answer
// back. Placement (Settings > Placement > Azure UK South) is what puts it in
// the UK; no public URL should exist (workers.dev disabled).
//
// Call:    env.RELAY.fetch('https://relay.internal/?url=<encoded https URL>')
// Returns: upstream status + body, plus X-Relay-Where (placement + data centre)
// ═══════════════════════════════════════════════════════════════════════════

const ALLOWED_HOSTS = ['example.gov.uk'];
const TIMEOUT_MS = 120000;

const UA_SPOOF = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const BROWSER_HEADERS = {
    'User-Agent': UA_SPOOF,
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language': 'en-GB,en;q=0.9',
    'Upgrade-Insecure-Requests': '1',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'none',
    'Sec-Fetch-User': '?1'
};

export default {
    async fetch(request) {
        if (request.method !== 'GET') return plain(405, 'FetchRelay: GET only');
        const target = new URL(request.url).searchParams.get('url');
        if (!target) return plain(400, 'FetchRelay: missing ?url=');
        let t;
        try { t = new URL(target); } catch (e) { return plain(400, 'FetchRelay: bad url'); }
        if (t.protocol !== 'https:' || !ALLOWED_HOSTS.includes(t.hostname)) return plain(403, 'FetchRelay: host not allowed');
        // Per-request ceiling (ms): caller passes ?t=240000 etc. Clamped 10s-300s; default unchanged.
        const reqMs = Math.min(300000, Math.max(10000, parseInt(new URL(request.url).searchParams.get('t'), 10) || TIMEOUT_MS));

        const where = await whereAmI(request);
        try {
            const up = await fetch(t.toString(), { headers: BROWSER_HEADERS, signal: AbortSignal.timeout(reqMs) });
            return new Response(up.body, {
                status: up.status,
                headers: {
                    'Content-Type': up.headers.get('Content-Type') || 'application/octet-stream',
                    ...(/pdf/i.test(up.headers.get('Content-Type') || '') && up.headers.get('Content-Length') && !up.headers.get('Content-Encoding') ? { 'Content-Length': up.headers.get('Content-Length') } : {}),
                    'X-Relay-Where': where
                }
            });
        } catch (e) {
            const why = e.name === 'TimeoutError' ? 'timeout after ' + Math.round(reqMs / 1000) + 's' : (e.message || String(e));
            return new Response('FetchRelay: upstream failed — ' + why, { status: 502, headers: { 'Content-Type': 'text/plain;charset=UTF-8', 'X-Relay-Where': where } });
        }
    }
};

function plain(status, msg) {
    return new Response(msg, { status, headers: { 'Content-Type': 'text/plain;charset=UTF-8' } });
}

// Where did this run? placement header (if present) + the data centre/country
// that Cloudflare reports for this Worker's outbound requests.
async function whereAmI(request) {
    const parts = [];
    const p = request.headers.get('cf-placement');
    if (p) parts.push('placement=' + p);
    try {
        const tr = await (await fetch('https://cloudflare.com/cdn-cgi/trace', { signal: AbortSignal.timeout(5000) })).text();
        parts.push('egress=' + ((tr.match(/^colo=(.*)$/m) || [])[1] || '?') + '/' + ((tr.match(/^loc=(.*)$/m) || [])[1] || '?'));
    } catch (e) { parts.push('egress=unknown'); }
    return parts.join('; ');
}