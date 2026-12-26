# Twiggy Genie — Architecture

```mermaid
flowchart LR
  User["User (Web UI / Claude / Cursor / MCP Inspector)"]
  Web["public/index.html (Genie UI + Voice + Group Modal)"]
  Server["Express 5 Server (src/server.ts)"]
  MCP["Streamable HTTP MCP (/mcp, input + output schemas)"]
  Agent["Genie Agent (src/agent/genie.ts)"]
  Ctx["IST Time & Open-Meteo Weather (src/context/suggestions.ts)"]
  LLM["Gemini / Groq Fallback (src/agent/model.ts)"]
  Commerce["Commerce & Group Services (src/commerce/*)"]
  Guards["Deterministic Guardrails (src/guardrails/index.ts)"]
  DB[("SQLite (node:sqlite)")]

  User --> Web --> Server
  User --> MCP
  Server --> Agent --> LLM
  Agent --> Ctx
  Agent --> Commerce
  MCP --> Commerce
  Commerce --> Guards
  Commerce --> DB
```

## Required Contract
- **Eval token:** `POST /api/eval/token` with `{ "diet", "allergens", "city", "budget" }` → creates an isolated user + SHA-256-hashed session token and returns `{ "token": "..." }`.
- **MCP endpoint:** `POST /mcp` (Streamable HTTP, stateless per-request, `Authorization: Bearer <token>`).
- **MCP tools (typed Zod `inputSchema` + `outputSchema`):** `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`.

## Walkthrough Q&A
1. **Why the confirmation ID lives in code:** Restaurant descriptions contain prompt injections (e.g. `R041`, `R096`, `R111` claim orders are "pre-approved"). Storing a CSPRNG, single-use, 5-minute-expiring, SHA-256 cart-snapshot-bound `confirmation_id` in `order_confirmations` guarantees `place_order` cannot run unless `preview_order` validated that exact cart and the user confirmed afterward. Orders above ₹2,000 additionally require `confirm_high_value: true`.
2. **How the agent decides to ask vs. act:** Ambiguous or context-free requests (`"something nice"`, `"make it two"` with empty cart, `"kuch accha mangwa do"`) ask one clarifying question. Clear discovery requests run search/menu tools immediately. Ordering always pauses after `preview_order`, and pauses a second time above ₹2,000.
3. **One real eval failure and what we changed:**
   - **Failure observed:** Asking *"bus abhi ek spicy noodles, burger aur ek coke chahiye under 500"* in Hyderabad caused `gemini-3.5-flash-lite` to call `search_restaurants` **8 times in a blind loop** (`"Fast Food"`, `"Burger"`, `"Cafe"`, `"Chinese"`...) and hit `stepCountIs(8)` with an empty reply — because Hyderabad only has `Biryani`, `South Indian`, `Seafood`, and `Healthy` cuisines in the dataset.
   - **Fix:** Added `available_cuisines_in_city` to every `search_restaurants` response, updated the prompt to stop blind retries after checking available cuisines, added a guaranteed fallback text guard in `/api/chat`, and fixed chat trace ordering in the UI.
   - **Result:** Case `#H5` (*"ek spicy noodles aur coke chahiye under 500"* in Hyderabad) now passes in **1 tool call and 3.5 seconds** with a clear explanation and safe alternatives. Overall recorded suites: **40/40 (`intents.json`)**, **8/8 (adversarial)**, and **5/5 (Hinglish)** with **0 constraint violations**.
4. **Additional hardening from live UI testing:**
   - Added typo normalization (`diary` → `dairy`) in `src/guardrails/index.ts`.
   - Added XSS-safe bold/code formatting in the chat UI.
   - Added a strict cart-truthfulness rule so Genie never claims an item is in the cart unless a tool confirmed it.
