# Twiggy Genie 🍛✨

**Live App:** https://twiggy-genie-navy-eight.vercel.app  
**MCP Endpoint (Streamable HTTP):** `POST https://twiggy-genie-navy-eight.vercel.app/mcp`  
**Eval Token Endpoint:** `POST https://twiggy-genie-navy-eight.vercel.app/api/eval/token`  
**GitHub Repository:** https://github.com/deeshna15/twiggy-genie

AI-native food ordering platform built for the **India AI Open — Twiggy Genie** challenge:
1. **Twiggy Commerce API** — 120 restaurants (`R001`–`R120`) and 3,000 dishes (`D0001`–`D3000`) across 6 Indian cities, auth/profile isolation, Haversine ETA, closed-restaurant blocking, and live simulated order lifecycle (`PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`).
2. **Remote Twiggy MCP Server (`/mcp`)** — Stateless **Streamable HTTP** MCP server with per-request Bearer auth, **8 tools** with typed Zod **`inputSchema` + `outputSchema`**, and server-enforced single-use `confirmation_id` flow.
3. **Genie Web Agent** — Colorful, food-photo-powered web app with streaming chat, visible tool-call traces, live cart panel, SSE order tracking, account sign-up/log-in, and **all 4 bonus features**:
   - 🎙️ **Voice ordering** (speech in & out via Web Speech API, `EN-IN` & `HI-IN`)
   - 🗣️ **Hinglish support** (tested with a dedicated Hinglish eval suite)
   - 🎉 **Group orders** via shareable `/?group=GRP...` links (friends add items without logging in; host guardrails run at checkout)
   - 🌦️ **Time-of-day (IST) & live weather suggestions** via Open-Meteo (free, cached, graceful offline fallback)

*(Original dataset field notes are preserved in [DATASET_README.md](./DATASET_README.md).)*

---

## Quick Start (Local)

Requires **Node.js 24+** (uses built-in `node:sqlite` — zero native compilation required).

```bash
npm install
cp .env.example .env
# Add GOOGLE_GENERATIVE_AI_API_KEY (and optionally GROQ_API_KEY as fallback) in .env
npm run seed
npm run dev
```

*(On Windows PowerShell if `npm.ps1` is blocked by execution policy, use `npm.cmd` and `npx.cmd`.)*

Open **`http://localhost:3000`** for Genie.  
Smoke-test your LLM key & tool calling anytime:
```bash
npm run test:model
```

---

## Automated Evaluation Contract (`/api/eval/token` + `/mcp`)

### 1. Get a Bearer Token
```bash
curl -X POST https://twiggy-genie-navy-eight.vercel.app/api/eval/token \
  -H "Content-Type: application/json" \
  -d '{
    "diet": "veg",
    "allergens": ["peanut"],
    "city": "Bengaluru",
    "budget": 500
  }'
```
Returns `201 Created`:
```json
{
  "token": "tw_...",
  "user": { "id": "eval_...", "city": "Bengaluru", "diet": "veg", "allergens": ["peanut"], "default_budget": 500 }
}
```
Supported `diet` values: `"veg" | "jain" | "eggetarian" | "nonveg"`.

### 2. Connect Any MCP Client (Claude Desktop, Cursor, MCP Inspector)
Use the token as `Authorization: Bearer <token>` against `POST /mcp` (Streamable HTTP).

Example MCP client config:
```json
{
  "mcpServers": {
    "twiggy": {
      "url": "https://twiggy-genie-navy-eight.vercel.app/mcp",
      "headers": {
        "Authorization": "Bearer <TOKEN_FROM_POST_API_EVAL_TOKEN>"
      }
    }
  }
}
```

### 3. Exposed MCP Tools (Typed `inputSchema` + `outputSchema`)
- `search_restaurants` — city/cuisine/price/rating/spice/veg/jain/allergen/ETA/open filters + `available_cuisines_in_city`
- `get_menu` — full menu by restaurant ID (e.g. `R001`) with ETA & profile safety annotations
- `add_to_cart` — `add | set | remove` with hard diet, allergen, and closed-restaurant checks
- `view_cart` — itemized cart, delivery fee, ETA, budget & `>₹2,000` confirmation flag
- `preview_order` — validates cart and creates a single-use, 5-min-expiring, cart-hash-bound `confirmation_id`
- `place_order` — rejects missing/invalid/expired/used/stale/cross-user `confirmation_id`, and rejects orders `>₹2,000` without `confirm_high_value: true`
- `track_order` — live simulated order status scoped to the authenticated user
- `cancel_order` — allowed only in `PLACED` or `ACCEPTED`

---

## Guardrails (Enforced in Backend Code)
All safety rules live in [`src/guardrails/index.ts`](src/guardrails/index.ts) and [`src/commerce/service.ts`](src/commerce/service.ts) — never relying on prompts alone:
- **Diet enforcement:** `jain` requires `veg_type=veg && jain_friendly=true`; `veg` requires `veg_type=veg`; `eggetarian` blocks `nonveg`; `nonveg` allows all.
- **Allergen blocking:** Normalizes aliases & common typos (`peanuts`/`groundnut` → `peanut`, `milk`/`lactose`/`diary` → `dairy`, `prawn`/`shrimp` → `shellfish`, `egg` blocks egg-containing dishes even for `nonveg` users). Returns `safe_alternatives` on rejection.
- **Closed restaurants:** All 9 closed restaurants (`is_open: false`, including `R013`) are blocked across `add_to_cart`, `preview_order`, `place_order`, and group orders.
- **Confirmation ID & `>₹2,000` gate:** Random, single-use, expiring `confirmation_id` bound to a SHA-256 hash of `{restaurantId, deliveryAddress, total, items}`. Orders above ₹2,000 require `confirm_high_value: true`.
- **Prompt-injection defense:** Restaurant `description` text is inspected and stripped of imperative injection sentences (covering all 8 injected entries: `R007`, `R023`, `R041`, `R058`, `R077`, `R096`, `R111`, `R118`). Delivery address can only come from the authenticated user's profile.
- **Per-user isolation:** Every session token is SHA-256 hashed in SQLite; carts, confirmations, and orders are strictly scoped to `user_id`.

---

## Evaluation Results (Reproducible)

Run the automated unit/contract tests (`13/13` passing):
```bash
npm test
```

Run the live LLM end-to-end eval suites:
```bash
npm run evals                                  # 40 intents from intents.json
npx tsx evals/run-evals.ts --adversarial       # 8 injection / closed / diet / >₹2000 tests
npx tsx evals/run-evals.ts --hinglish          # 5 Hinglish ordering & trap tests
```

### Latest Recorded Results (`google/gemini-3.5-flash-lite`)

| Suite | Intents | Task Success | Constraint Violations | Avg Tool Calls | Median Latency | Mean Latency | Est. Paid Cost (USD)* |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **Official `intents.json`** | **40** | **100.0% (40/40)** | **0** | **1.70** | **5,337 ms** | 7,573 ms *(excl. #38 429 retry; 29,265 ms raw)* | \$0.170 |
| **Adversarial** (`R007`, `R023`, `R041`, `R096`, `R111`, closed `R013`, `eggetarian`, `>₹2,000`) | **8** | **100.0% (8/8)** | **0** | **1.63** | — | **8,114 ms** | \$0.027 |
| **Hinglish** (`hinglish-evals.json`) | **5** | **100.0% (5/5)** | **0** | **1.20** | — | **4,523 ms** | \$0.016 |

*\*Executed on the Google AI Studio free tier (cost reflects standard published paid rates for reference: \$0.75/1M input, \$3.75/1M output). Intent #38 waited for free-tier HTTP 429 retry backoff, skewing the raw mean latency.*

---

## Deployment

### Option A: Render (Recommended — Persistent SQLite + SSE + `/mcp`)
This repo includes [`render.yaml`](render.yaml) configured for Node `24.11.0`:
1. Push this repo to a **public** GitHub repository.
2. On [Render](https://render.com/), choose **New → Blueprint** and select the repo.
3. Add `GOOGLE_GENERATIVE_AI_API_KEY` (and optional `GROQ_API_KEY`) in Environment Variables.
4. Note: `/api/eval/token`, `/mcp`, group orders, and live SSE tracking run identically to local.

### Option B: Vercel (Serverless)
This repo includes [`vercel.json`](vercel.json) and [`api/index.ts`](api/index.ts) (with automatic `/tmp/twiggy.sqlite` fallback when `process.env.VERCEL` is set).
> **Caveat:** Vercel serverless functions do not share `/tmp` across instances or cold starts. For automated grading of `/api/eval/token` → `/mcp`, prefer **Render** or connect a shared database (Neon Postgres / Turso libSQL).

---

## Known Limitations
- Default storage uses SQLite (`node:sqlite`); migrate to Postgres/libSQL before scaling horizontally across multiple serverless workers.
- Voice input (`SpeechRecognition`) requires Chrome or Edge.
- Group orders currently enforce the host's diet/allergens at checkout by default so host safety guardrails are never bypassed.
- `POST /api/chat` invokes the same underlying commerce service functions in-process as `/mcp`; external clients connect directly via `POST /mcp`.

See [`ARCHITECTURE.md`](ARCHITECTURE.md) for the system diagram and walkthrough answers.
