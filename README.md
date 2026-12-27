# pipedream-migration-kit

Zero-dependency **Node 22 TypeScript** CLI to audit exported **Pipedream Workflows JSON** archives and generate starter migration skeletons for **n8n** and **Cloudflare Workers**.

> **Why this exists:** Pipedream permanently shut down **Workflows and String on December 17, 2026** (accelerated from the original March 2027 sunset following the early-December security event). The official export tool at `https://connect.pipedream.com/@/workflows-export` stays open until **April 30, 2027**, after which credentials, OAuth tokens, Data Stores, File Store files, and event history are deleted. _Pipedream Connect and MCP are unaffected._
>
> Exported JSON blueprints **exclude OAuth tokens, secrets, environment variables, Data Stores, and File Store contents**, and neither n8n nor Make imports them natively. This toolkit surfaces every missing gap and generates honest, credential-free migration skeletons so you can cut over fast.

## Features

- **Static Gap Auditor (`audit`)**: Parses single `workflow.json` files or unpacked `project-export/2026.01` directories (including `manifest.json` warnings, truncated flags, `skipped_never_deployed` items, and `deployments` branches). Reports:
  - Triggers (`http`, `timer`/cron, `source` app polling, `email`, `form`)
  - Code steps (Node.js / Python) including sibling `./<step>/entry.js` lookup for `workflow/2022.04` layouts
  - `process.env.*` / `os.environ.*` / `os.getenv()` references
  - OAuth / connected accounts (`authProvisionId`, `this.<app>.$auth`)
  - Data Stores (`storeId`, `this.<store>.get/set/...`) and legacy `$.service.db`
  - Pipedream-only helpers (`$.flow.*`, `$.respond`, `$.files`, `$.send.*`)
  - External webhook & API URLs
  - Potential hardcoded secrets (masked — plaintext values are never printed)
  - Risk score (`0–100`), level (`LOW` / `MEDIUM` / `HIGH` / `CRITICAL`), and suggested package tier
- **n8n Skeleton Generator (`to-n8n`)**: Converts HTTP webhooks, schedules/cron, HTTP actions, and Code steps into valid importable n8n workflow JSON (`nodes`, `connections`, `pinData`, `active: false`). Automatically adds explicit **TODO Sticky Notes** for missing OAuth accounts, Data Stores, `$.flow`, File Store, Python runner notes, and disabled deployment branches. **Never fabricates credentials.**
- **Cloudflare Workers Skeleton Generator (`to-worker`)**: Emits `index.ts`, `wrangler.toml`, `.dev.vars.example`, and `MIGRATION.md` with `fetch()` / `scheduled()` cron handlers, KV/D1 Data Store mapping guidance, R2 notes for `$.files`, and compatibility classification.
- **One-Shot Bundle (`migrate`)**: Writes `audit-report.json`, `audit-report.md`, `n8n/*.n8n.json`, and `workers/*/` in one command.
- **Zero external dependencies**: Runs directly on Node `>=22.6.0` using native TypeScript type-stripping.

## Quick Start

```bash
git clone https://github.com/victorjones2027/pipedream-migration-kit.git
cd pipedream-migration-kit

# 1. Audit an unpacked Pipedream export directory (or a single workflow.json)
node src/cli.ts audit --input ./examples --format markdown

# 2. Generate n8n JSON skeletons only
node src/cli.ts to-n8n --input ./examples --out ./out/n8n-only

# 3. Generate Cloudflare Workers TypeScript skeletons only
node src/cli.ts to-worker --input ./examples/webhook-stripe-crm.json --out ./out/worker-only

# 4. Run full audit + n8n + Cloudflare Workers generation
node src/cli.ts migrate --input ./examples --out ./out/full-migration

# 5. Run the unit & integration test suite
npm test
```

> **Tip:** Pass `--fail-on-critical` with `audit` to exit with status `2` in CI when any workflow scores `CRITICAL`.

> **Note on `workflow.yaml`:** Because this tool has zero runtime dependencies, it parses JSON directly. Export JSON from `https://connect.pipedream.com/@/workflows-export` before **April 30, 2027** (or convert legacy GitHub-synced YAML to JSON first).

## Real Test & Audit Summary

Executed locally on **Node v22.23.5** (`npm test`):

```text
# tests 18
# suites 4
# pass 18
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 1649.8084
```

Sample output from `node src/cli.ts audit --input examples --format text`:

```text
Pipedream Migration Audit (v1.0.0)
Workflows: 2 | Highest Risk: CRITICAL | Skipped in manifest: 1
Unique Env Vars: 3 | OAuth Apps: 3 | Data Stores: 2 | External URLs: 2
Manifest Issues (2):
  ! Manifest warning for "Stripe Invoice to HubSpot & Slack": OAuth credentials and Data Store contents are excluded from export.
  ! Manifest workflow "Old Draft Experiment" status="skipped_never_deployed" (not exported).
- Stripe Invoice to HubSpot & Slack [p_stripeCrm01] -> HIGH (64/100) | 1 triggers, 4 steps | Est: $350-$400
- Hourly Order Sync Pipeline [p_cronSync02] -> CRITICAL (72/100) | 1 triggers, 3 steps | Est: $350-$400
```

Every test run checks:
- Static dependency extraction across both `workflow.json/2026.01` and sibling-file `workflow/2022.04` layouts
- Secret redaction (verifies fake tokens never leak into reports, n8n JSON, or Worker code)
- n8n node/ID uniqueness, connection graph integrity, zero fabricated credentials, and disabled branch isolation
- Generated Cloudflare Worker `index.ts` loads cleanly in Node 22 native TypeScript mode and responds on `/health`
- Full CLI `audit`, `--fail-on-critical`, `migrate`, and error-handling exit codes

## Done-For-You Emergency Migration Service (Fixed Price, Async)

Short on engineering time before the **April 30, 2027** export/deletion cutoff? I offer fixed-price, **100% async** migrations (zero meetings / zero calls):

| Package | Scope | Fixed Price | Checkout |
| --- | --- | --- | --- |
| **Production Setup Pack & Priority Support** | Deployment checklist, config review & same-day async Q&A | **$49** | [Pay via Creem →](https://www.creem.io/product/prod_wruZuMHHoLCgZgMmSAb58) |
| **Done-For-You Migration Sprint (Async PR)** | Adapter wiring, automated tests & rollback runbook (72h) | **$149** | [Pay via Creem →](https://www.creem.io/product/prod_5aRRJnZCU4jIUqDwNRQKH) |
| **Starter Migration** | 1–2 lightweight stateless HTTP/Cron + JS workflows -> n8n JSON or Cloudflare Worker | **$150–$190** | Email invoice |
| **Standard Migration** | Workflows with OAuth re-binding instructions, env mapping, HTTP/app action swaps, or single KV store | **$220–$320** | Email invoice |
| **Complex Multi-Step** | Stateful Data Stores (KV/D1), File Store (R2), Python ports, control-flow branches, multi-workflow bundle | **$350–$400** | Email invoice |

- **Deliverables:** Import-ready n8n JSON and/or deployable Cloudflare Workers TypeScript code (`wrangler.toml`, `.dev.vars.example`), step-by-step cutover & OAuth re-auth docs, plus **7-day post-delivery bugfix support**.
- **Workflow:** Completely async via email — send your sanitized export JSON (remove any real keys first) or repository link and target platform (`n8n` or `Cloudflare Workers`).
- **Payment (USD fiat only):** Creem Instant Checkout (cards / Apple Pay / Google Pay), PayPal Invoice, Payoneer, or Upwork Direct Contracts.
- **Contact:** `victorjones2027@gmail.com`

## Security Guarantees

- Runs **100% offline** — makes zero outbound network requests.
- Never stores, transmits, or fabricates OAuth tokens, API keys, or secrets.
- Masks detected secret-like literals (`sk-`, `sk_live_`, `ghp_`, `xoxb-`, `AKIA`, `Bearer`, JWTs, etc.) in reports and generated skeletons.

## License

MIT — see [LICENSE](LICENSE).
