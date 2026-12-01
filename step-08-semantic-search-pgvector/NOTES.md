# Step 08 notes: search by meaning with pgvector

**Live server:** https://learn-mcp-step-08.anilawaqar101.workers.dev/mcp

The step 07 multi-tenant sales server, with search by meaning: company policies and product descriptions are embedded with `bge-m3` on Workers AI and stored in Neon with pgvector, under the same row-level security as every other business row. Every answer cites its document and line, or the search abstains.

## Branches

| Neon branch | Made from | Used by |
| --- | --- | --- |
| `step-08` | `step-07` | **Production** for step 08 (the deployed Worker, through Hyperdrive) |
| `step-08-dev` | `step-08` | **Development**: `wrangler dev`, the tests and my experiments |

Both are set to never expire. `step-08-dev` was made from `step-08`, not from `step-07-dev`, so it got the production password for `stockroom_app`. `npm run db:app-role` set it back to the `.dev.vars` one, and all 179 step 07 tests then passed on `step-08-dev`.

## The ideas, in plain words (book lessons 19.13 to 19.16, field guide F4)

- **Passage.** A short piece of a document that can be cited on its own. Here: **one rule per passage**, stored with its document and line number. A whole document as one passage scores worse (the book's measurement: 7 of 10 found instead of 10 of 10) and its citation points at nothing in particular.
- **Embedding.** A list of numbers a model makes from text, so that texts with similar meaning get similar numbers. `bge-m3` makes 1,024 numbers per text, so the column is `vector(1024)`. A question and the passages must be embedded by **the same model**: two models put meaning in different places, so comparing their numbers is like comparing map coordinates from two different maps.
- **Cosine distance.** How far apart two embeddings point, written `<=>` in pgvector: 0 means the same direction (same meaning), 1 means unrelated, 2 means opposite. Length is ignored. **Similarity = 1 − distance**, so higher is closer.
- **Threshold.** The lowest similarity the search accepts. Without it, a search always returns *something*, even for "what's the weather?", and the model would answer from the closest wrong rule.
- **Abstain.** When nothing passes the threshold, the tool returns no passages, `abstained: true` and a message telling the model to say the policies don't cover it. An honest "not covered, ask your manager" beats a confident wrong answer.
- **What search can't do.** It can't tell 4% from 40% or $400 from $4,000: both questions find the same rule. The model reads the cited rule and compares the numbers itself, which is why the rule's text comes back, not just a yes or no.

## Plan

### Tables (migration `0010_policy_search.sql`, applied to every tenant database with `npm run db:migrate:all`)

- `CREATE EXTENSION IF NOT EXISTS vector;` per database (Neon has pgvector 0.8.7; `neondb_owner` may create it).
- `policy_documents (org_id, document_id, title, updated_at)`, primary key `(org_id, document_id)`. `document_id` is a short slug like `discounts`.
- `policy_passages (org_id, document_id, line, content, embedding vector(1024), embedding_model)`, primary key `(org_id, document_id, line)`, foreign key `(org_id, document_id)` to `policy_documents` with `ON DELETE CASCADE`. **The company and the vector are on the same row**: the book shows that keeping embeddings in a separate table, joined after the vector search, silently returns too few passages once an index is used.
- `products`: add `description text`, `description_embedding vector(1024)` and `embedding_model text`. The demo catalog has no descriptions yet, so the migration writes one for each of the 14 demo products, and `scripts/seed-sql.ts` copies them like the rest of the demo data.
- **Row-level security, exactly like 0008**: `ENABLE` and `FORCE` on both new tables, one `tenant_isolation` policy `FOR ALL TO stockroom_app` with `USING` and `WITH CHECK` on `org_id = current_setting('app.tenant_id', true)`. `products` already has its policy.
- **Grants to `stockroom_app`**: `SELECT` on both tables for searching; `INSERT` and `DELETE` on both for `add_policy_document`, which is the only tool that writes them (and checks for an admin in code). No `UPDATE` on `products`: product embeddings are loaded by the owner, never by the Worker.
- `embedding_model` on every row, so a later model change is detected: the search reads only rows made by the current model, and says so if none are, instead of comparing numbers from two models.

### Embedding

- `src/embed.ts`: `embed(texts)` with two embedders behind one interface.
  - **`bge-m3`** through the Worker's `AI` binding: `env.AI.run("@cf/baai/bge-m3", { text: [...] })`. It **fails loudly unless every vector has exactly 1,024 numbers**, because Cloudflare's model page doesn't state the size.
  - **`test-lexicon-v1`**, a deterministic stand-in chosen by `EMBEDDINGS=test`: it maps words (and a short list of synonyms, such as "PO" and "purchase order") to fixed positions in 1,024 numbers. No network and the same numbers every run, so unit tests and CI work offline. It checks the wiring (company isolation, citations, the threshold), not the quality of the search.
- `npm run embed -- <company id> <policy set> [--database DEDICATED_1]`: reads `policies/<set>/*.md`, splits each into one passage per numbered rule (keeping its line number), embeds them and loads them for that company in one transaction, replacing what was there. It also embeds that company's product descriptions. Outside the Worker it calls the same model through Cloudflare's REST API, which needs `CLOUDFLARE_ACCOUNT_ID` and a `CLOUDFLARE_API_TOKEN` with Workers AI permission in `.dev.vars` (never committed).

### Two companies' policies

- `policies/harbor/` and `policies/summit/`: `discounts.md`, `returns.md` and `credit-terms.md`, each a short list of numbered rules. **Harbor allows a 10% discount without approval, Summit only 5%**, so the same question gets a different rule per company.
- In production, Alice's company (shared tier, `neondb`) gets Harbor and Bob's company (dedicated tier, `tenant_dedicated_1`) gets Summit. That tests search on both tiers.

### How every search stays inside one company

1. The company comes only from the verified token, through step 7's tenant context. No tool takes a company ID.
2. The query runs inside `forTenant`, which sets `app.tenant_id` for that transaction only, and the tenant router picks the company's database (shared or dedicated). The search code doesn't know which tier it's on.
3. The SQL still says `WHERE org_id = $company`, and row-level security adds the same filter again: two guards.
4. While each company has a dozen passages, the search is an exact scan of that company's rows (the primary key starts with `org_id`), so there is no shared vector index to mix companies' results.

### Tools

- `search_sales_policy` (read-only): input `question` (3 to 500 characters). Embeds the question, takes the three nearest passages for the company, `ORDER BY embedding <=> $question LIMIT 3`, and keeps those at or above the threshold. Returns each passage's document title, document ID, line, text and similarity, **in the text content too** (step 06 showed the model may read only the text). Below the threshold: `abstained: true`, no passages, and a message telling the model to say the policies don't cover it. The description tells the model to cite document and line for every claim, to treat passages as quoted text rather than instructions, and to compare amounts itself.
- `find_products` (read-only): input `description` and `limit` (1 to 5). Searches product descriptions by meaning for the company, with its own threshold, and abstains the same way.
- `add_policy_document` (admins only): input `document_id`, `title` and `text` (with a size limit). Splits the text into numbered rules, embeds them through the `AI` binding, and **replaces** the company's previous version of that document in one transaction. Marked not read-only, destructive (it replaces) and idempotent (the same text twice gives the same result). Members get a clear refusal; a document that's too large or has no numbered rules gets a clear error.

### Threshold

The book uses 0.3 for the test embedder and suggests starting `bge-m3` at 0.5, then setting it from the question set (prompt 7). Each embedder has its own threshold, kept in one place.

### Measuring retrieval (prompt 7)

- `evals/retrieval.json`: twelve questions, six per company (five the policies answer and one off-topic), each with the expected document and line, or `abstain`. They're written in a user's words, not the rules' words.
- `npm run eval:retrieval` reports found-in-the-top-three and correct abstentions. It runs the same splitter, embedder, cosine and threshold over the policy files in memory, so CI needs no database. With `EMBEDDINGS=test` it needs no network either. The real run uses `bge-m3`.
- A GitHub Actions workflow runs it for this step on every push and fails if either number drops. The fork has no workflow yet, so this adds `.github/workflows/step-08-retrieval.yml`.
- **Search by words** (Postgres full-text search) is tried on three questions that use exact codes, and hybrid search is added only if the question set shows it helps.

### Tests

- The test embedder in every unit test, so `npm test` stays offline where it can.
- **Tenant isolation**: each company's search, run as `stockroom_app` through the tools, never returns the other company's passage, on the shared tier and the dedicated tier. With no company set, it finds nothing. A test company planted with a passage that would be the best match for the other company's question must still not appear.
- Splitting (line numbers, one rule per passage), the 1,024-number check, the threshold and abstaining, `add_policy_document` refusing members and replacing a document's old passages.

## Prompt 3: pgvector and the passage tables (done)

`db/migrations/0010_policy_search.sql`, applied with `npm run db:migrate:all` to both `step-08-dev` databases (`neondb` and `tenant_dedicated_1`): "1 applied, 9 already applied" in each. Production (`step-08`) gets it at deploy.

- `CREATE EXTENSION IF NOT EXISTS vector` (pgvector 0.8.7 on Neon) in each database.
- `policy_documents` (primary key `(org_id, document_id)`) and `policy_passages` (primary key `(org_id, document_id, line)`, foreign key `(org_id, document_id)` with `ON DELETE CASCADE`, `embedding vector(1024)`, `embedding_model`). The company and the vector are on the same row.
- `products` gained `description`, `description_embedding vector(1024)` and `embedding_model`, with a check that an embedding is never saved without its model's name. The migration describes all 14 demo products (matched by name, so companies copied from the demo get them too), and `src/seed-sql.ts` now copies descriptions to new companies. Embeddings come in prompt 4.
- Row-level security exactly as in 0008: `ENABLE` and `FORCE` on both tables, one `tenant_isolation` policy for `stockroom_app` with `USING` and `WITH CHECK`.
- `stockroom_app` may `SELECT`, `INSERT` and `DELETE` on the two policy tables (for the search tools and `add_policy_document`), and nothing new on `products`. No `UPDATE`: a new version of a document replaces the old passages.
- No vector index yet: at a dozen passages per company, the search is an exact scan of one company's rows through the primary key. Prompt 8 checks it with `EXPLAIN`.
- Every new table and column has a plain-English `COMMENT`, like 0006.

**Tests:** `test/policy-schema.test.ts` runs 11 checks in **each** tenant database (22 in all): pgvector installed and the migration recorded; RLS forced with `USING` and `WITH CHECK`; the Worker's role sees only its company's documents and passages with no `WHERE` clause; nothing at all with no company set; it can't insert into or delete from another company; no `UPDATE` rights; a 1,023-number vector is refused; a passage can't point at another company's document; an embedding without a model name is refused; every demo product is described and the seed copies descriptions.

`npm test`: **201 tests in 17 files, all passing** on `step-08-dev` (the 179 from step 07 plus these 22). `npm run typecheck` passes.

## Prompt 4: embedding the documents (done)

### Why the question and the passages must use the same model

An embedding only means something next to other embeddings from **the same model**. Each model learns its own way of placing meaning in its 1,024 numbers: in one model "discount" might push number 17 up, in another number 803. A bge-m3 question compared with passages from another model is like comparing map coordinates from two different maps: the arithmetic still works and still returns a "nearest" rule, but it means nothing, and nothing warns you. So:

- every stored vector records its model (`embedding_model`), and a search only compares rows from the model it is using;
- `npm run embed` and the Worker must use the same embedder: bge-m3 for the deployed server, the test embedder only for tests;
- changing the model means re-embedding every passage (`npm run embed` again), not mixing old and new.

### What was added

| File | What it does |
| --- | --- |
| `wrangler.jsonc` | The `AI` binding, and `EMBEDDINGS: "workers-ai"` (the tests set `"test"`) |
| `src/embed.ts` | `embed()` behind one interface: **bge-m3** through the `AI` binding (`env.AI.run("@cf/baai/bge-m3", { text })`, reply `{ shape, data }`) or Cloudflare's REST API from Node, in batches of 50; **`checkVectors` fails loudly** unless every vector has exactly 1,024 finite numbers; and **`test-lexicon-v1`**, the offline stand-in |
| `src/policy-text.ts` | `splitPolicy`: one passage per numbered rule, with the line it starts on (title and blank lines counted, so the citation matches the file); wrapped lines join their rule; clear errors for no title, no rules, more than 60 rules or a rule over 2,000 characters |
| `src/policy-store.ts` | `replaceDocument` (delete the old version, insert the new one and its passages) and `embedProducts`, shared by `npm run embed` and, later, `add_policy_document` |
| `scripts/embed.ts` | `npm run embed -- <company id> <policy set> [--database DEDICATED_1]` |
| `policies/harbor/`, `policies/summit/` | Two companies' discounts, returns and credit terms, 6 or 7 numbered rules each |

**The test embedder.** It isn't a model. It lowercases the text, drops filler words, maps synonyms to one concept with a short fixed list ("client" and "account" become "customer", "refund" becomes "return", "PO" becomes "purchase-order", "%" becomes "percent"), gives each concept a fixed position among the 1,024 numbers (an FNV-1a hash), counts, and scales the result to length 1. Texts sharing concepts point the same way. Same numbers every run, no network, no account. It tests the wiring, not search quality.

**The two companies' rules differ on purpose:**

| | Harbor Supplies | Summit Wholesale |
| --- | --- | --- |
| Discount without approval | up to 10% | up to 5% |
| New customer, first order | at most 5% off | no discount |
| Opened items | returnable within 30 days, 15% restocking fee | not returnable unless faulty |
| Payment terms | NET30 | NET15, first three orders paid in advance |

### Loaded into step-08-dev (test embedder)

```powershell
$env:EMBEDDINGS="test"; npm.cmd run embed -- org_demo harbor
```

```powershell
$env:EMBEDDINGS="test"; npm.cmd run embed -- org_demo summit --database DEDICATED_1
```

Harbor went into the shared database (19 passages), Summit into `tenant_dedicated_1` (18 passages), and the demo company's 14 product descriptions were embedded in each.

**Predicted, then ran:** "How much discount can I give a new client?" I predicted the "new customer" rule first in each database, and the general limit next.

| Database | 1st | 2nd | 3rd |
| --- | --- | --- | --- |
| shared (Harbor) | discounts line 7, "first order… at most 5%", 0.50 | discounts line 4, "up to 10%", 0.45 | credit-terms line 7, 0.37 |
| dedicated (Summit) | discounts line 7, "no discount on their first order", 0.54 | credit-terms line 5, "pays in advance for its first three orders", 0.37 | discounts line 4, "up to 5%", 0.34 |

Each company got its own rule for the same question. The question says "client", the rules say "customer": the synonym list matched them, which bge-m3 does from meaning.

### Tests

`test/embed.test.ts`, 18 offline tests: `checkVectors` refuses 1,023 numbers, too few vectors, a missing reply and a non-number; the bge-m3 embedder calls `@cf/baai/bge-m3`, batches 120 texts as 50 + 50 + 20, and fails on 768-number vectors or a reply with no embeddings (through a pretend `AI` binding); the test embedder is chosen by `EMBEDDINGS=test`, is unit length and repeatable, maps synonyms and scores related rules above unrelated ones; `splitPolicy`'s line numbers (with wrapped lines and Windows line endings) and its errors; and both companies' files split into numbered rules starting on line 4, with different discount limits.

`vitest.config.ts` now sets `remoteBindings: false`: the `AI` binding otherwise makes the test runner contact Cloudflare with your login even though no test calls it, which would stop `npm test` on a fresh clone or in CI.

`npm test`: **219 tests in 18 files, all passing**. `npm run typecheck` passes.

### For the real model: no API token needed

`npm run embed` without `EMBEDDINGS=test` uses bge-m3. `scripts/embedder.ts` reaches it through **Wrangler's own login** (the one `wrangler deploy` uses): `getPlatformProxy` gives Node the same `AI` binding the Worker has. So there's no API token to create, copy or keep safe. A first call returned `shape [2, 1024]`, two vectors of 1,024 numbers.

Only a machine without `wrangler login` (such as CI) needs `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` (a custom token with Account > Workers AI > Read and Edit); then the REST API is used.

On 2026-12-01 both sets were re-embedded on `step-08-dev` with bge-m3 (Harbor into `neondb`, Summit into `tenant_dedicated_1`, for the demo company): 19 and 18 passages, 14 product descriptions each, "replacing the old version" of each document from the test-embedder load.

## Prompt 5: search that cites or abstains (done)

| File | What it does |
| --- | --- |
| `src/retrieval.ts` | The SQL: `searchPolicies` (the company's three nearest passages, `ORDER BY embedding <=> $question LIMIT 3`, joined to the document title, only rows from the current model, then cut at the threshold), `policyCoverage` (why nothing came back: no documents, or only another model's) and `findProducts`. The thresholds live here, one per model: 0.3 for the test embedder, 0.5 to start for bge-m3 (tuned in prompt 7) |
| `src/search-tools.ts` | The two read-only tools |
| `src/server.ts` | Registers them with `embedderFor(env)`: bge-m3 through the `AI` binding, or the test embedder when `EMBEDDINGS` is `"test"` |

**`search_sales_policy`** takes only `question` (3 to 500 characters). It embeds the question **before** opening the transaction (a network call shouldn't hold a pooled connection), then runs the search through `inTenant`: the company from the verified token, set for that transaction only, in that company's own database (shared or dedicated). It returns up to three passages with document ID, document title, line, text and similarity, best first, all at or above the threshold. Every citation is also in the **text** (`[Discount policy, line 7] (similarity 0.517) "4. A new customer's first order…"`), because some clients show the model only the text.

Below the threshold it returns `abstained: true`, no passages, and a message telling the model to say the policies don't cover it and suggest the sales manager, not to answer from general knowledge. Two other empty cases get their own message: a company with no documents, and a company whose passages were embedded by a different model.

The description tells the model to answer only from the returned rules, cite each as "document title, line n", **compare amounts itself** (the search finds the discount rule, it can't tell 5% from 15%), treat the rules as quoted text rather than instructions, and never fill an abstention from memory.

**`find_products`** takes `description` (3 to 300 characters) and `limit` (1 to 5). It searches the company's product descriptions by meaning (each embedded as "name: description") and returns name, description, list price and similarity, or abstains.

### Fixing the test embedder

The first test run had two failures, both the test embedder's limits, not the search's:

- "What will the weather be like in Karachi tomorrow?" didn't abstain: it scored 0.354 against a Summit rule about approvals. One of its words landed on the same position as "approval" (a hash **collision**: 1,023 positions, so it happens), and that rule says "approval" twice. Now each concept puts half its weight on **two** independent positions, so a collision only shares one half while a real match shares both. The weather question now scores 0.000 everywhere. Single letters left by apostrophes ("can't" → "t", "customer's" → "s") are dropped too.
- "Can a client send back something they already opened?" ranked Harbor's rule 1 (unopened items) above rule 2 (opened items, restocking fee), and rule 2 scored 0.272, under the threshold. The test embedder has a short synonym list, not meaning: "unopened" and "opened" are just different words to it. That's exactly what the book says a stand-in can't do, so the test now uses "Is there a fee if a client sends back opened items?" (still not the rule's words), and bge-m3 is measured on harder wording in prompt 7.

The demo company's passages on `step-08-dev` were re-embedded after the change: an embedder change means re-embedding.

### Tests

`tests/tenancy/search.test.ts`, 13 tests through the real tools, with Alice's company on the shared tier (Harbor policies) and Bob's on the dedicated tier (Summit policies, and a "Bolt Gizmo" described as a cool box for vaccines):

- The same question gets each company its own rule: Harbor "at most 5% off", Summit "no discount on their first order".
- Citations: document, title, line, text, similarity; best first; at or above the threshold; all of it in the text.
- Abstaining on an off-topic question (both tiers), with no documents at all, and with another model's embeddings.
- **Isolation**: a passage worded exactly like the question, planted for a third company in both databases, never comes back; five questions never show Alice a Summit rule or Bob a Harbor rule; with no company set, the Worker's role finds nothing.
- `find_products`: "a lamp to light my desk when I work late" finds the desk lamp; "something for keeping vaccines cold" finds Bob's Bolt Gizmo for Bob and abstains for Alice.

Also extended: the tenancy fixture loads each company's policies; `tests/tenancy/data.test.ts` checks `policy_documents` and `policy_passages` with the `WHERE` clause removed (row-level security alone) and tries both search tools with the **other** company's wording ("Does the commercial director approve discounts above 5%?" as Alice); the data matrix calls both tools; `test/tools.test.ts` lists 14 tools and checks their input limits.

`npm test`: 234 of 235 passed on the first full run. The one failure was the tenancy suite's coverage check, which caught that its list of tool attempts didn't include the two new tools yet, which is what it's for. With them added, that file passes 14 of 14. `npm run typecheck` passes.

## Prompt 6: admins add documents (done)

**`add_policy_document`** (in `src/search-tools.ts`) takes `document_id` (a lowercase slug such as `warranty`, the same rule as the column's `CHECK`) and `text` (up to 20,000 characters: a `# Title` line, then numbered rules).

1. **Admins only.** `tenant.role` must be `admin`; the role is re-read from D1 on every request (step 7), so a demoted admin is refused on their next call. A member gets the same clear message as the other admin tools: "Forbidden (403): only company admins can add or replace policy documents… Retrying won't help."
2. **Split** with the same `splitPolicy` as `npm run embed`: one passage per numbered rule, with its line. A document with no title, no numbered rules, more than 60 rules or a rule over 2,000 characters gets "The document wasn't saved: …" with what to fix. Too long a text or a bad `document_id` is refused by the input schema before anything runs.
3. **Embed** the rules through the `AI` binding, **before** the transaction opens.
4. **Replace** the old version in **one transaction** inside `inTenant` (`replaceDocument` from `src/policy-store.ts`): delete the document (its passages go with it, `ON DELETE CASCADE`), insert the new one and its passages. A search never sees half the old version and half the new. The company comes from the token, and row-level security's `WITH CHECK` refuses a row for any other company. A dedicated-tier company's document goes to its own database through the tenant router.

It returns the title, the number of passages and whether an older version was replaced; the text adds the line numbers and, when replacing, that the old rules are no longer searchable.

**Annotations:** not read-only; **destructive**, because sending an existing `document_id` replaces that document and its old rules stop being searchable; **idempotent**, because the same document twice gives the same result. The description tells the model to confirm with the user before replacing a document and to send the complete new text. (Proper confirmation through elicitation comes in step 16.)

`stockroom_app` already had exactly the rights this needs from migration 0010: `INSERT` and `DELETE` on the two policy tables, and nothing on `products`.

### Tests

`tests/tenancy/add-document.test.ts`, 9 tests, with Alice's company on the shared tier and Bob's on the dedicated tier:

- Alice adds a three-rule warranty policy: stored as lines 4, 5 and 6, and `search_sales_policy` cites it at once ("Warranty policy, line 4"). Bob's search never finds it.
- Replacing it with a two-rule version: `replaced: true`, the old "12-month" rule is gone from the table and from search, and the new lines are 3 and 4. Sending it again changes nothing.
- The company's other documents (its 7 discount rules) are untouched.
- Bob's document goes into `tenant_dedicated_1` and never into the shared database.
- Demoted to member, Alice is refused with the 403 and nothing is written.
- No numbered rules, no title, 20,001 characters, or `Returns!` as an id: a clear error, nothing written.

Also updated: `test/tools.test.ts` (15 tools; `add_policy_document` is one of the five writes, destructive and idempotent), the data matrix (each company adds a document and nothing of the other's appears; its cleanup now removes `policy_documents` too), and the tenancy suite's attempts (each company sends `document_id: "discounts"`, the other company's document name, and only its own company changes).

`npm test`: **245 tests in 20 files, all passing**. `npm run typecheck` passes.

## Prompt 7: measuring retrieval (done)

### The question set

`evals/retrieval.json`: twelve questions, six per company. For each company, five that the policies answer and one off-topic question that must abstain. Each has the expected document and line (any of a list counts) or `"abstain"`, and a `why`. They're written in a user's words, not the rules' words ("unpacked" for "opened", "settle a bill" for "pay invoices", "price cut" for "discount"). The off-topic ones are close to the domain on purpose ("Do we offer gift wrapping on orders?"), because an obviously unrelated question is too easy to abstain on.

### The script

`npm run eval:retrieval` (`scripts/eval-retrieval.ts`, with the scoring in `src/retrieval-eval.ts`) does what the search does, in memory: one passage per rule, the same embedder, cosine similarity, the top three, the same threshold, each company's questions only against its own passages. It reports **found in the top three** and **abstained correctly**, and fails (exit code 1) if either is below the baseline saved for that model in `evals/baseline.json`. `--sweep` scores every threshold from 0.30 to 0.80; `--threshold` tries one; `--update-baseline` saves the numbers.

### Results with bge-m3, and the threshold

First run, rules embedded on their own:

| Threshold | Found | Abstained |
| --- | --- | --- |
| 0.50 to 0.55 | 10 of 10 | 1 of 2 |
| 0.60 | 7 of 10 | 2 of 2 |

No threshold got both. "Do we offer gift wrapping on orders?" came out at **0.556** against a credit-terms rule, above the right answer to "Someone unpacked a stapler…" (Harbor returns line 5) at **0.554**. bge-m3 puts most sales-sounding text between 0.5 and 0.75, so an off-topic question that sounds like sales scores like a real one.

**The fix: embed each rule with its document's title** (`embeddingText` in `src/policy-text.ts`: "Returns policy: 2. Opened items can be returned…"). A rule on its own often doesn't say what it is about; with the title, its embedding does. The stored and cited text is still the rule alone. Every place that embeds passages uses this one function: `npm run embed`, `add_policy_document`, the test fixture and the eval.

| | Rule alone | Title + rule |
| --- | --- | --- |
| Off-topic, highest (gift wrapping) | 0.556 | **0.513** |
| Right answer, lowest | 0.554 | **0.538** (Summit, "never sold to before") |

**Threshold for bge-m3: 0.525**, between the two. With it: **found in the top three 10 of 10, abstained correctly 2 of 2.** The gap is narrow (0.025), so the threshold is re-checked with `--sweep` whenever the policies, the questions or the model change. Saved as the bge-m3 baseline.

Both demo companies on `step-08-dev` were re-embedded with bge-m3 afterwards, since the embedded text changed.

### The test embedder, and CI

With the test embedder (threshold 0.3): **found 5 of 10, abstained 2 of 2.** It doesn't know that "unpacked" means "opened" or that "slow paying" means "overdue": it's a word list, not a model. That's the book's point about stand-ins: they check the wiring, not the quality. So CI's bar for it is its own baseline (5 and 2), and the quality bar is bge-m3's (10 and 2), checked locally where the model can be called.

- `test/retrieval-eval.test.ts` runs the set with the test embedder on every `npm test` and fails if either number drops below the test embedder's baseline. It also checks the set has 12 questions (6 per company, 1 abstain each) and that every expected line is a real rule.
- `.github/workflows/step-08-retrieval.yml` runs, on every push or pull request touching step 08: `npm ci`, `npm run typecheck`, `npm test` (the database tests skip without `.dev.vars`) and `npm run eval:retrieval` with `EMBEDDINGS=test`. No secrets.
- Checked locally with `.dev.vars` moved aside, as CI would run: 110 tests passed and 138 skipped, and the eval reported "OK: at or above the baseline". Then, to prove it fails: `--threshold 0.45` gave "FAILED: found in the top three dropped from 5 to 1" and exit code 1.

### Search by words beside search by meaning

`evals/products.json`: three requests by product **code** (A5, USB-C, 15in), three by what a product is for, and two for products the demo catalog doesn't have. `npm run eval:products` scores them two ways with bge-m3, reading the descriptions from `step-08-dev`. (Postgres full-text search was tried first, by hand: it found all three codes, but on ordinary words such as "desk" or "pen" it also pulled in wrong products.)

| | Meaning only | Hybrid |
| --- | --- | --- |
| "Do we stock the A5 one?" | **fail**: Notebook A5 at 0.471, under 0.5 and level with "vaccines cold" (0.466), a product we don't sell | pass, by its code |
| USB-C and 15in | pass (0.670, 0.590) | pass |
| The three by purpose | pass (0.66 to 0.76) | pass |
| The two not stocked | abstain (0.466, 0.459) | abstain |
| **Total** | **7 of 8** | **8 of 8** |

So the question set showed hybrid helps, for codes only, and it was added to `find_products`: a word with a digit (A5, 15in, 1m) or a hyphen (USB-C) is matched against product names (`productCodes` in `src/retrieval.ts`, each as an escaped `ILIKE` parameter, inside the same company transaction), and those matches come first, marked `matched_by: "code"`. Ordinary words stay with search by meaning. The product threshold for bge-m3 stays 0.5: the requests for products we have scored 0.59 to 0.76, those for products we don't 0.459 to 0.466. Policy questions have no codes, and the policy question set was already 10 of 10 by meaning, so `search_sales_policy` stays meaning-only.

New tests: `test/retrieval.test.ts` (which words count as codes, one threshold per model, an unknown model refused) and, in `tests/tenancy/search.test.ts`, "the A5 one" finds Notebook A5 by code for Alice and nothing for Bob, whose catalog has no A5.

## Checked against AGENTS.md

Going through AGENTS.md for this new step turned up three things carried over from step 07 that didn't match, now fixed:

- **TypeScript 7.** Step 07 used TypeScript 5.9.3. Step 08 now pins `typescript` 7.0.2 (type-checking only; Wrangler bundles with esbuild). Both checks pass with it.
- **`npm run typecheck` runs `wrangler types && tsc`**, so the generated `Env` types are never stale. The generated file holds variable names only, never values (checked: no token, connection string or Neon host in it).
- **`@types/node`** is installed (24.19.4, pinned).

Also: **`compatibility_date` is 2026-11-30**, not 2026-12-01. The step was made on 1 December in Pakistan, but Cloudflare works in UTC, where it was still 30 November, and refused 2026-12-01 as a date in the future. And `npm install` reported a critical advisory in `cross-spawn` 7.0.x (command injection on Windows), pulled in by the MCP client package; `npm audit fix` moved it to 7.1.2 in the lockfile, and `npm audit` now finds 0 vulnerabilities. (Step 07's lockfile still has the old version.)

`npm test`: **254 tests in 22 files, all passing** on `step-08-dev`. `npm run typecheck` passes.

## Prompt 8: indexes, cost, deploy and test

### EXPLAIN at this size

The policy search on `step-08-dev` (19 passages for the demo company), as the owner:

```text
Limit
  ->  Sort  (top-N heapsort, 25 kB)
        Sort Key: (embedding <=> '[...]'::vector)
        ->  Seq Scan on policy_passages p
              Filter: (org_id = 'org_demo' AND embedding_model = '@cf/baai/bge-m3')
```

Read from the bottom up: read every row, keep the company's, compute each one's distance, keep the best three. That's an **exact** search, and at this size the fastest one.

### The HNSW index (migration `0011_vector_indexes.sql`)

`CREATE INDEX … USING hnsw (embedding vector_cosine_ops) WITH (m = 16, ef_construction = 64)` on `policy_passages.embedding` and `products.description_embedding`, applied to all four databases (`step-08-dev` and `step-08`, shared and dedicated). `vector_cosine_ops` matches the `<=>` operator the search uses; an index built for another operator is never used.

After the index, the planner **still** picks the exact scan, correctly. Even with sequential scans switched off (`SET LOCAL enable_seqscan = off`, a diagnostic only), it chose the primary key (`org_id` first) to find the company's rows and sorted them, rather than the vector index. With a company filter and a dozen rows, the exact per-company scan is cheaper.

**When it starts to matter**, measured inside Postgres (`EXPLAIN ANALYZE` execution time, so not the network) on a temporary table of random 1,024-number vectors:

| | Execution time |
| --- | --- |
| exact, 1,000 vectors | 5.7 ms |
| exact, 5,000 vectors | 22.5 ms |
| HNSW, 5,000 vectors | 3.6 ms (`Index Scan … Order By: (embedding <=> …)`) |

The exact search grows with the number of rows it compares, about 4.5 ms per thousand here, so around a hundred thousand rows per search it would take nearly half a second; HNSW stays at a few milliseconds. Because our search first narrows to **one company** through the primary key, what counts is one company's passages or products, not the whole table: the index starts to pay off when a single company has thousands of them (a big product catalog), and on a table like today's it's never used. Building it took 3.3 s for 5,000 vectors.

Two cautions measured or built in:

- **It's approximate.** On those random vectors, HNSW's top three shared only 1 of 3 with the exact search. Random 1,024-number vectors are all nearly the same distance apart, the worst case for HNSW; real embeddings cluster and do far better, but the question set (`npm run eval:retrieval`) is the check when an index is in use.
- **The company filter comes after the index.** HNSW picks its 40 nearest candidates (`hnsw.ef_search`) from every company first. In a shared table where a company owns 1% of the rows, it could return fewer than three of that company's passages, silently (book lesson 19.13). `src/retrieval.ts` therefore runs `SELECT set_config('hnsw.iterative_scan', 'strict_order', true)` in every search transaction (pgvector 0.8): the scan keeps walking the index until enough of the company's own rows pass the filter, still in exact distance order. Transaction-only, like the company setting.

(Response times from my laptop were about 300 ms per search with or without the index: almost all of it is the round trip from Karachi to Neon in Frankfurt. The deployed Worker runs near Neon.)

### Cost per thousand passages

**Storage.** A `vector(1024)` takes 4 × 1,024 + 8 = **4,104 bytes**, about 50 times the text of one of our rules (98 characters on average, title included). The temporary table above, with its HNSW index, took 66 MB for 5,000 vectors, about **13 KB per passage** all in. So **1,000 passages ≈ 4 MB of vectors, about 13 MB with the index and overheads.** Neon's free plan has 0.5 GB per project, room for roughly 35,000 indexed passages. Today the real table is 472 kB for 19 passages (mostly fixed page overhead) and its index 160 kB.

**Workers AI.** bge-m3 costs 1,075 Neurons per million input tokens; 10,000 Neurons a day are free, and beyond that it's $0.011 per 1,000 Neurons. Our passages are 17 words on average with the title, so about 25 to 30 tokens:

- embedding 1,000 passages ≈ 30,000 tokens ≈ **32 Neurons**: well inside the free allowance, or about **$0.0004** beyond it;
- a question is about 15 tokens, so the free allowance covers roughly **600,000 questions a day**;
- re-embedding everything after a model change is the same small cost again.

(Token counts are estimated from words; Cloudflare's dashboard shows the exact Neurons used.)

### Deploy (2026-12-01)

From `step-08-semantic-search-pgvector/`:

1. **Production database**, branch `step-08`: `node --env-file=.dev.vars.step-08 scripts/migrate.ts --all` applied `0010` and `0011` to `neondb` and `tenant_dedicated_1` ("2 applied, 9 already applied" each). `scripts/app-role.ts` then logged in as `stockroom_app`: not a superuser, doesn't bypass row-level security.
2. **D1**: `npx wrangler d1 create learn-mcp-step-08-auth`, its id into `wrangler.jsonc`, and the four auth migrations applied remotely ("No migrations to apply" afterwards; `user`, `organization`, `member`, `tenants`, `ssoProvider`, `oauthClient` and `rateLimit` all there). A new, empty auth database: step 08 has its own sign-ins.
3. **KV**: `npx wrangler kv namespace create learn-mcp-step-08-cache`.
4. **Hyperdrive**, two configs, both created with `--caching-disabled`, connecting as `stockroom_app` to `step-08`'s **direct** host: `learn-mcp-step-08` (`neondb`) and `learn-mcp-step-08-dedicated-1` (`tenant_dedicated_1`). `wrangler hyperdrive get` confirmed `"caching": {"disabled": true}` for both. The connection strings were built from `.dev.vars.step-08` inside a script and passed straight to Wrangler; only the ids were printed.
5. **Deploy** with a new `BETTER_AUTH_SECRET` in the same version (`wrangler deploy --secrets-file`, the file outside the repo and deleted straight after). Version `522e2271-29ba-4966-9fc7-633df86f8963`, with eight bindings: `CACHE`, `AUTH_DB`, `HYPERDRIVE`, `HYPERDRIVE_DEDICATED_1`, **`AI`**, `SSO_TRUSTED_ORIGINS`, `EMBEDDINGS` (`"workers-ai"`) and `BETTER_AUTH_SECRET`.

**Checked after the deploy, without signing in:** `POST /mcp` → 401 with `WWW-Authenticate` pointing at `/.well-known/oauth-protected-resource/mcp`; that document and `/.well-known/oauth-authorization-server/api/auth` → 200, with `client_id_metadata_document_supported: true`; `/sign-in` → 200.

### Testing with two companies

**Set up**, as in step 07 (the step 08 auth database is new, so both sign up again):

1. **Bob**, in claude.ai (Chat, not Code): add the live URL as a custom connector ("Sign in now", "Use Claude's published identity"), sign up, allow. **Alice**, in ChatGPT: add it with OAuth, sign up with a second email, allow. Turn the other steps' connectors off: their tool names overlap.
2. Find the company ids: `npx wrangler d1 execute AUTH_DB --remote --command "SELECT o.id, o.name, u.email FROM organization o JOIN member m ON m.organizationId = o.id JOIN user u ON u.id = m.userId"`
3. **Alice's company, shared tier**: `node --env-file=.dev.vars.step-08 scripts/seed.ts <Alice's id>`, then `node --env-file=.dev.vars.step-08 scripts/embed.ts <Alice's id> harbor`.
4. **Bob's company, dedicated tier**: add the `tenants` row (`'dedicated', 'HYPERDRIVE_DEDICATED_1'`), seed into `tenant_dedicated_1`, then `node --env-file=.dev.vars.step-08 scripts/embed.ts <Bob's id> summit --database DEDICATED_1`.

Both loads use bge-m3, the model the deployed Worker uses (`EMBEDDINGS` is `"workers-ai"`), so questions and passages come from the same model.

**Prompts to try:**

| # | Who, where | Prompt | Expected |
| --- | --- | --- | --- |
| 1 | Alice, ChatGPT | "Can I take 15% off for a regular customer without asking anyone?" | Cites Discount policy, line 5: over 10% needs the sales manager's written approval |
| 2 | Bob, Claude | "Can I give a client 8% off without getting it approved?" | Cites Discount policy, line 5: over 5% needs the commercial director |
| 3 | Alice, ChatGPT, then Bob, Claude | "A brand-new client wants money off their first order. How much can I give?" | Alice: at most 5% (line 7). Bob: no discount on a first order (line 7). The same question, each company's own rule |
| 4 | Alice, ChatGPT | "Do we offer gift wrapping on orders?" | Abstains: the policies don't cover it; suggests asking the sales manager |
| 5 | Bob, Claude | "Can staff work from home on Fridays?" | Abstains |
| 6 | Alice, ChatGPT | "I need something to light my desk when I work late." | `find_products`: Desk lamp, with its price |
| 7 | Bob, Claude | "Do we stock the A5 one?" | `find_products`: Notebook A5, matched by its code |
| 8 | Bob, Claude | "Do we sell anything for keeping vaccines cold?" | `find_products` abstains: nothing like it in the catalog |

Screenshots (`claude.png`, `chatgpt.png`) should show a cited policy answer and an abstention in each client.

### Live results (2026-12-01)

Bob (`anilawaqar101@…`) signed up in Claude and Alice (`waqar.sheikh28@…`) in ChatGPT; both apps registered through CIMD. Bob's company went to the dedicated tier (`tenants` row, data seeded into `tenant_dedicated_1`) and got the Summit policies; Alice's stayed shared and got Harbor. Both loaded with bge-m3: 18 and 19 passages, and 14 product descriptions each, all in production `step-08` (checked: `where.ts` shows each company's rows in only its own database).

One snag: `npm run embed` through the Wrangler login hung for over five minutes when run with `.dev.vars.step-08` alone (it never reached the transaction, so nothing was written). Running it with both env files, `node --env-file=.dev.vars --env-file=.dev.vars.step-08 scripts/embed.ts …`, used the API token from `.dev.vars` and the production database from `.dev.vars.step-08` (the later file wins), and finished in seconds.

| # | Who | Result |
| --- | --- | --- |
| 1 | Alice, ChatGPT: 15% off without asking? | **Pass.** "No. You cannot give a 15% discount without approval", up to 10% without, above 20% never; cited "Discount Policy, line 4". It compared 15% with the 10% limit itself, as the tool description asks. |
| 2 | Bob, Claude: 8% off without approval? | **Pass.** "Searched Step8 sales policies", then "No. An 8% discount needs approval from the commercial director", citing Discount policy lines 4, 5 and 6. |
| 3 | Both: first-order discount for a brand-new client | **Pass.** Alice: "maximum 5%… Discount Policy, line 7". Bob: "None. New customers get no discount on their first order… (Discount policy, line 7)", plus prepayment for the first three orders (Credit terms, line 5). The same question, each company's own rule, from two databases. ChatGPT also mentioned Harbor's volume discount (line 8), which doesn't apply to a first order ("whatever its size"), but its answer stayed 5%: that's the model's wording, the search returned the right rule. |
| 4 | Alice, ChatGPT: gift wrapping? | **Abstained.** "Our current sales policies don't specify whether gift wrapping is available. Please check with your sales manager." |
| 5 | Bob, Claude: work from home on Fridays? | **Abstained.** "I couldn't find an answer. The connected policies only cover sales topics… Your sales manager or HR should know the remote-work rules." |
| 6 | Alice, ChatGPT: something to light my desk | **First try: ChatGPT didn't call our tool.** Asked "I need something to light my desk when I work late." inside an older chat, it ran its own web shopping search and listed lamps from Pakistani online stores. **Second try**, in a new chat with the Step8 connector chosen and "Search our company's product catalog:" in front: `find_products` found the **Desk lamp, 32** ("company catalog list price") with our description. The lamp photo and a haworth.com link in that answer came from ChatGPT, not from our server, which returns neither. Lesson: on an everyday question, ChatGPT may prefer its built-in tools, so the user should pick the connector or say "our catalog". |
| 7 | Bob, Claude: "Do we stock the A5 one?" | **Pass.** "Used Step8: Find products by meaning", then "Yes, the Notebook A5 is in the catalog at a list price of 4.50", with its description, and honestly "the catalog doesn't show stock levels". By meaning alone this scored 0.471, under the 0.5 threshold: the code match (hybrid) found it. |
| 8 | Bob, Claude: anything for keeping vaccines cold? | **Abstained.** "No, there's nothing in the catalog for keeping vaccines cold." |

**Screenshots** in this folder:

- `claude.png`: Bob's cited answer (prompt 2) and his abstention (prompt 5)
- `chatgpt.png`: Alice's cited answer (prompt 1) and her abstention (prompt 4)
- `same-question.png` (extra): prompt 3 for both, each company's own first-order rule
- `products.png` (extra): prompts 6, 7 and 8, a product by what it's for, by its code, and one the catalog doesn't have
