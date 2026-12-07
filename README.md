# RSS Tools & Publishing Pipeline

A modular, serverless content and RSS syndication pipeline built on Cloudflare Workers and Cloudflare KV/R2.

## License & Terms of Use

This project is licensed under the **PolyForm Noncommercial License 1.0.0** (see `LICENSE`).

- **Permitted:** Free to download, use, modify, and share for personal, educational, or non-profit projects.
- **Commercial use forbidden:** You may NOT use this code for commercial purposes (including monetised websites, ad-funded blogs, SaaS products, or paid tools) without explicit permission.

### Friendly Request
If you find these tools useful or deploy them yourself, I'd love to hear about it! You can contact me at [pauladams.neocities.org](https://pauladams.neocities.org/).

### AI Transparency
The architecture and code across these workers were authored and refined using AI assistants (Claude, Gemini) with human design, review, and prompt-driven verification.

### Security & Privacy Notice
1. **Webhook URLs are passwords:** When pushing data via webhooks (`.../my-gate?secret=XYZ`), the key sits in the URL itself. Treat whole webhook URLs as sensitive passwords.
2. **Make admin secrets strong:** Passwords like `ADMIN_SECRET` or `WEBHOOK_SECRET` act as the front door. Use long, random strings.
3. **Use "Secrets", not "Text", in Cloudflare:** When setting secrets in the Cloudflare Dashboard, always choose "Secret" (encrypted at rest) rather than plain "Text".
4. **Sanitise third-party RSS:** If rendering external feed items onto public HTML pages, sanitize HTML or use text escaping to protect visitors from malicious code in RSS feeds.
5. **Output privacy:** Standard RSS output URLs are unauthenticated. Anyone who knows a feed's public endpoint can read it; do not aggregate private personal data unless you add access controls.

### Cloudflare Free Tier Limits
Designed to run within Cloudflare's free tier:
- KV reads: 100,000 / day
- KV writes: 1,000 / day
- Subrequests: 50 per worker invocation

External fetches should be kept batched (<= 5) to respect simultaneous connection limits.

---

## Architecture Overview

Dedicated, single-responsibility Cloudflare Workers interconnected via high-speed Cloudflare Service Bindings:
┌───────────────┐ ┌───────────────┐ ┌───────────────┐
│ FeedGen │ ──> │ FeedGate │ ──> │ FeedServe │
│ (Generators) │ │ (Ingest/Merge)│ │ (UI/Widgets) │
└───────────────┘ └───────┬───────┘ └───────────────┘
│
▼
┌───────────────┐ ┌───────────────┐
│ FeedSum │ ──> │ FeedPost │
│ (Workers AI) │ │(Social Buffer)│
└───────────────┘ └───────────────┘
Code
### Workers in this Repository

1. **`feedgen`** -- Custom RSS generator. Scrapes endpoints, caches upstream feeds, and converts dynamic search APIs (like eBay Browse or social datasets) into clean, standard RSS 2.0 XML.
2. **`feedgate`** -- Central ingest gatekeeper and RSS merger. Accepts webhook feeds, validates authentication keys, merges multiple feeds into unified streams, and emits JSON feeds (`items:<slug>`) for frontends.
3. **`feedsum`** -- Multi-feed AI summariser powered by Cloudflare Workers AI. Scrapes source feeds via service bindings, formats context-length summaries, and routes to social post queues.
4. **`feedpost`** -- Social publishing dispatcher. Schedules and fires outbound social media updates (via Buffer or direct social APIs) and manages an R2-backed image cache.
5. **`feedserve`** -- Fast, public feed-rendering engine. Reads parsed feeds from KV and serves dynamic, responsive HTML landing pages and widgets.
6. **`feedwrite`** -- Dynamic authoring and automated prompt-based slot pipeline.
7. **`fetchrelay`** -- Regional fetch relay worker. Routes outbound requests through geo-pinned Cloudflare regions for reliable upstream scraping.
8. **`clickcount`** -- Minimal KV-backed click tracker for tracking link clicks across widgets and static sites.

## Configuration & Deployment

1. Install [Wrangler](https://developers.cloudflare.com/workers/wrangler/):
   ```bash
   npm install -g wrangler
In each workers/<name>/wrangler.jsonc file, replace placeholder strings:
YOUR_KV_NAMESPACE_ID -- your Cloudflare KV namespace ID
your-r2-bucket -- your Cloudflare R2 bucket name
Deploy each worker:
Bash
cd workers/<worker-name>
wrangler deploy