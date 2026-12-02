# Step 09 notes: generative UI with MCP Apps

**Live server:** https://learn-mcp-step-09.anilawaqar101.workers.dev/mcp

The step 08 multi-tenant sales server (search by meaning included), now giving its tools a face: React widgets (an orders table, a sales chart and an order form) served as MCP Apps `ui://` resources, rendered inside the chat in Claude and ChatGPT.

## Prompt 1: the copy and the Neon branch (done)

- Copied step 08's source and config into `step-09-generative-ui-mcp-apps/`, without the bootcamp's `README.md` (unchanged), `NOTES.md`, `node_modules/`, `.wrangler/`, `.dev.vars*` or step 08's screenshots.
- Renamed the Worker to `learn-mcp-step-09`, and the server, scripts and test comments that name the step or its branches. Notes that say a feature came **from** step 08 ("Search by meaning (step 08)") were left as they are, and so was TENANCY.md's record of step 08's test run.
- `wrangler.jsonc`: step 08's D1, Hyperdrive and KV ids replaced with placeholders, so step 09 can never use step 08's auth database or cache by accident; its own are created at deploy.
- **`compatibility_date` is 2026-11-30**, not today (2026-12-01). The runtime the tests use (workerd 1.20261123.1, from the pinned Wrangler 4.168.0) refused 2026-12-01: "the newest date supported by this server binary is 2026-11-30". No released runtime supports 1 December yet (the newest, 1.20261129.1, came out on 29 November), so 2026-11-30 is the newest date that can run.
- `npm install`: 0 vulnerabilities. `npm run typecheck` (TypeScript 7, with `wrangler types` first) passes.

### Neon branches

| Neon branch | Made from | Used by |
| --- | --- | --- |
| `step-09` | `step-08` | **Production** for step 09 |
| `step-08-dev` | `step-08` | **Development** for step 09 too |

The free plan allows **10 branches per project**, and `step-09` was the tenth. A `step-09-dev` would need an older branch deleted, and every one belongs to a step: `dev` turned out to be step 05's development branch (its parent is `step-05`, and step 05's `.dev.vars` uses it). So nothing was deleted: step 09 develops against `step-08-dev`. That's safe because step 09 adds widgets, not tables; if it ever needs a migration, it gets its own development branch first.

- `.dev.vars` points at `step-08-dev` (a copy of step 08's, API token included).
- `.dev.vars.step-09` points at `step-09`: step 08's production file with the host changed. A child branch keeps its parent's roles and passwords, so `scripts/app-role.ts` logged in as `stockroom_app` on `step-09` straight away (not a superuser, no `BYPASSRLS`), and `where.ts` found Bob's company's 167 orders in `tenant_dedicated_1`, copied from `step-08`.

**Tests:** `npm test` on `step-08-dev`: **254 tests in 22 files, all passing**, the same as step 08.

## Prompt 2: the plan (done)

Made with the `build-mcp-app` skill, the `@modelcontextprotocol/ext-apps` 2.0.4 package itself (unpacked and read, not installed yet) and MCP's Apps pages.

### How MCP Apps works, in short

1. A **tool** says which screen goes with its result: `_meta.ui.resourceUri = "ui://stockroom/orders-table.html"`. Its handler still returns ordinary data (text plus `structuredContent`), never HTML.
2. A **resource** at that `ui://` address serves the screen: one self-contained HTML file, MIME type `text/html;profile=mcp-app`.
3. The host (Claude) calls the tool, sees the `resourceUri`, reads the resource, and shows it in a **sandboxed iframe** in the chat. It passes the tool's result into the page (`ontoolresult`).
4. The page talks back only through the host: `callServerTool` (call one of our tools), `sendMessage` (add a message to the chat), `updateModelContext` (tell the model something quietly). It has no access to the chat page, cookies or the network beyond what its CSP allows.

### Portability: standard APIs only

- Server: `registerAppTool` and `registerAppResource` from `@modelcontextprotocol/ext-apps/server`. Version 2.0.4 is built for MCP SDK v2 (peer `@modelcontextprotocol/server ^2`), the SDK this server already uses (2.4.0), and it writes only the standard `_meta.ui` keys: there are no `openai/*` keys in it, and the server won't add any.
- Widgets: the `App` class and its React hooks (`useApp`, `useHostStyles`, `useDocumentTheme`, `useAutoResize`) from `@modelcontextprotocol/ext-apps`. No `window.openai`, nothing Claude-only.
- **Client support:** MCP's Apps overview lists Claude and Claude Desktop (with VS Code Copilot, Microsoft 365 Copilot, Goose and others) as supporting hosts; **ChatGPT is not on that list**, though the `build-mcp-app` skill says the same app runs in ChatGPT. So prompt 7 checks ChatGPT for real, and the plan guarantees a working answer either way.
- **Text behind every screen** (book lesson 20.9): every widget tool keeps returning a complete text answer, exactly as today. A host that doesn't render apps shows the text, and the model can always read it.

### The widgets

The book's lesson 20.10 names three kinds of screen: fixed, built from approved parts, and open. This step builds **fixed screens the model picks**: one screen per tool, filled with that tool's data. Approved parts come in step 19; open screens (the model writing HTML) stay out, because they can't be kept safe.

| Widget | Tool | What it shows or does |
| --- | --- | --- |
| **OrdersTable** | `list_orders` (existing) | The page of orders as a sortable table: number, date, customer, lines, total. A **Next page** button calls `list_orders` again through the host with the `nextCursor`, so paging happens inside the widget |
| **SalesChart** | `get_sales_summary` (existing) | A bar chart of revenue by month, product or customer, with the totals; plain SVG, so no charting library and a small bundle |
| **OrderForm** | `open_order_form` (new, read-only) | Pick a customer, add product lines with quantities, see the total, press **Create order**: the widget calls `create_order` through the host (`callServerTool`), shows the new order number, and tells the conversation with `sendMessage` |

`open_order_form` returns the company's customers (name, email) and products (name, price) for the form's pickers, capped in size. `create_order` stays the same tool the model already uses, so an order made in the widget goes through exactly the same checks as one made by the model.

### Tenant isolation

A widget is only a view: it never holds a token or reaches the database. Everything it shows arrived in a tool result, and everything it does (the next page, creating an order) is a `tools/call` that the host sends to `/mcp` with the user's own token. So each call goes through the same path as the model's: the token is verified, the company and role are re-read from D1, and the query runs in `forTenant` under row-level security, in the company's own database. No tool, and no widget, takes a company or user ID. Tests will show that a widget's callback for Alice never returns Bob's rows.

### The build

- **Vite + `@vitejs/plugin-react` + `vite-plugin-singlefile`**, the setup the MCP Apps build page suggests: each widget becomes **one self-contained HTML file**, its React, the `ext-apps` client and its CSS inlined. The iframe's CSP blocks fetching scripts from elsewhere, so nothing is loaded from a CDN.
- One entry per widget in `widgets/` (`orders-table`, `sales-chart`, `order-form`), built one at a time into `dist/widgets/<name>.html`. `npm run build:widgets` builds them all. `dist/` is build output and stays out of git.
- The Worker imports each built file as text (Wrangler supports `.html` imports) and serves it from `registerAppResource`. `deploy` and `test` build the widgets first, so a stale or missing widget can't be deployed or tested.
- React 19 and the build tools pinned to exact versions, like everything else. A separate `tsconfig` for the widgets (they run in a browser, with the DOM types), checked by `npm run typecheck`.

### Size, theme and accessibility

- **Payload:** results stay small: `list_orders` pages are at most 50 rows, summaries are a few dozen rows, the form's lists are capped. (The plan first said each widget file would stay well under 200 KB; the build showed about 450 KB, explained under prompt 3.)
- **Theme:** the widgets follow the host's light or dark theme and its CSS variables (`useHostStyles`, `useDocumentTheme`), with plain fallbacks.
- **Accessibility:** real `<table>` and `<button>` elements, labels on every form field, keyboard use, and a text summary under the chart.
- **Height:** `autoResize`, so the iframe fits its content.

### Testing

- Unit tests (offline) for each widget's data handling, and server tests that each widget tool points at its `ui://` resource, the resource serves `text/html;profile=mcp-app`, and the text fallback is still complete.
- A cross-tenant test: the calls a widget makes (`list_orders` with a cursor, `open_order_form`, `create_order`) return only the caller's company.
- Live in claude.ai, Claude Desktop and ChatGPT at prompt 7: rendering, theme, the widget's callbacks, error states.

## Prompt 3: the widget build (done)

### Packages (pinned)

- `@modelcontextprotocol/ext-apps` 2.0.4, a **dependency**: the server uses its `registerAppTool` and `registerAppResource` from prompt 4.
- Dev dependencies, because they end up **inside** each widget's HTML rather than in the Worker: `react` and `react-dom` 19.3.1, `@types/react` 19.3.3, `@types/react-dom` 19.3.0, `vite` 8.3.8 (the same version vitest and `agents` already brought, so there's one copy), `@vitejs/plugin-react` 6.3.0 and `vite-plugin-singlefile` 2.3.4.
- `npm install`: 0 vulnerabilities.

### How it's built

| File | What it does |
| --- | --- |
| `scripts/build-widgets.ts` | `npm run build:widgets`: every folder in `widgets/` with an `index.html` (folders starting with `_` are shared code) is built by Vite with the React plugin and `vite-plugin-singlefile` into **one** file, `dist/widgets/<name>.html`, with its scripts and CSS inlined. It prints each file's size and stops if one passes 600 KB |
| `widgets/_shared/useWidget.ts` | The connection every widget makes: `useApp` (connect, with `autoResize`), `useHostStyles` (the host's theme, colours and fonts), the latest tool result (`ontoolresult`), and `callTool` for calling one of our tools back **through the host** (`app.callServerTool`) |
| `widgets/_shared/theme.css` | Colours and fonts from the host's standard style variables (`--color-text-primary`, …), with light and dark fallbacks (`data-theme`), and visible keyboard focus |
| `widgets/orders-table/` | The first widget, only far enough to prove the build and the connection; prompt 4 makes it the real table |
| `widgets/tsconfig.json` | The widgets run in a browser, so they get the DOM types and React's JSX, not the Worker's types |

**Scripts:** `npm run dev`, `npm test` and `npm run deploy` now all run `build:widgets` first, so a missing or stale widget can never be served, tested or deployed. `npm run typecheck` checks the widgets too (`tsc --noEmit -p widgets`). `dist/` is build output and already in `.gitignore`.

**Self-contained, checked:** the built `orders-table.html` has no `<script src>`, no `<link href>` and no import from a URL: 2 inline scripts and 1 inline style. The host's iframe blocks loading anything from elsewhere, so this is what makes it render.

### Size: about 450 KB, not under 200 KB

The plan guessed each widget would be well under 200 KB. The first build was **447 KB** (126 KB gzipped, which is what travels). Broken down by package before minifying: `react-dom` the largest, then the MCP client and `zod`, which `ext-apps` uses to speak the MCP Apps protocol with the host, then `ext-apps` itself and `react`. All of it is needed, and `ext-apps`' own ready-made bundle (`app-with-deps.js`) is 529 KB, so ours is the smaller way. This is the widget's code, which the host fetches as a resource; the data (the tool results) stays small. The build's limit is 600 KB, to catch something heavy bundled by mistake.

### Tests

`npm run typecheck` passes (server, tests and widgets). `npm test` (widgets built first): **254 tests in 22 files, all passing**.

One test, "a query with its WHERE clause removed… in both tiers' databases" (`tests/tenancy/data.test.ts`), once hit vitest's 30-second limit in the full run, and passed alone (14 of 14). It runs 16 transactions (8 tables, step 08 having added two, in 2 databases), and the full suite runs 22 files against Neon at once. It now has 90 seconds; a leak would still fail it. With that, the full run passed.

## Prompt 4: the OrdersTable widget, linked to list_orders (done)

### The server side

- `src/widgets.ts`: imports the built `dist/widgets/orders-table.html` as text (Wrangler bundles `.html` as text) and serves it with `registerAppResource` at **`ui://stockroom/orders-table.html`**, MIME type `text/html;profile=mcp-app` (`RESOURCE_MIME_TYPE`). `server.ts` registers the widgets with the tools.
- `list_orders` is now registered with `registerAppTool` instead of `registerTool`, with `_meta: { ui: { resourceUri: "ui://stockroom/orders-table.html" } }`. Reading the package showed what that adds: the same tool, plus the flat `ui/resourceUri` key beside `ui.resourceUri`, for hosts that read the older key. No `openai/*` keys. Its description now says that, in apps that show screens, the result appears as an interactive orders table.
- **The tool's result is unchanged**: the same text (every order, and the next cursor's value) and the same `structuredContent`. That's the text behind the screen (book lesson 20.9): a host without widgets, or a model reading the result, gets the whole answer.

### The widget (`widgets/orders-table/`)

- A real `<table>` with a caption ("10 orders, totalling 1,160.00, newest first"), column headers as buttons that **sort** what's loaded (▲/▼, with `aria-sort`), row headers for the order numbers, numbers right-aligned and formatted, and horizontal scrolling on a narrow chat.
- **Load more**: calls `list_orders` again **through the host** (`app.callServerTool`) with the model's own arguments (the widget keeps them from `ontoolinput`) plus the page's `nextCursor`, and appends the rows. The call reaches `/mcp` with the signed-in user's own token, so the company is checked again, and the cursor is sealed to that user and company (step 07).
- Loading, connection-error, tool-error ("That cursor came from another connection…") and empty states, each shown in words. A new tool result (the model asks again) starts the table over.
- Theme and colours from the host (`useHostStyles`), light and dark.
- `widgets/_shared/useWidget.ts` now also keeps the tool's input (`ontoolinput`).
- Built: 450 KB, one file, nothing loaded from elsewhere.

### A local preview host

`npm run preview:widgets` builds `dist/preview/`, a small stand-in for Claude that uses the standard `AppBridge` from `@modelcontextprotocol/ext-apps`: it puts the built widget in a sandboxed iframe (scripts only, like the hosts), completes the MCP Apps handshake, sends the tool's input and result with **made-up data**, and answers the widget's tool calls. A development tool only: no server or database, never served by the Worker. Real hosts come at deploy (prompt 7).

Tried in the browser pane, served locally:

- The table rendered inside the iframe: 10 orders, the caption and total, and **Load more**.
- **Load more** made the widget call `list_orders` through the host with `{"limit":10,"cursor":"preview.10"}` (the model's arguments plus the cursor), and the table grew to 20 orders.
- Clicking **Total** sorted by total ascending (▲).
- `&theme=dark`: the host sent the dark theme, and the colours and borders followed.

### Tests

`test/widgets.test.ts`, 7 tests: `list_orders` points at the widget with `_meta.ui.resourceUri` (and the flat key), no `openai/` keys in any tool; the resource is listed with the MCP Apps MIME type; reading it returns one self-contained HTML file (no `<script src>`, `<link href>` or URL import, no `window.openai`, under 600 KB); both companies get the identical file; the text answer still lists every order and the cursor; **Load more**'s call (same arguments plus the cursor) returns the next page with no repeats; and Bob using Alice's cursor is refused ("another connection") and sees none of her orders.

**A tenancy test changed, on purpose.** `tests/tenancy/data.test.ts` checked that the server offered **no** resources at all ("Method not found"), true up to step 08. Step 09 adds resources, so the test now checks the new truth: `resources/list` offers only `ui://stockroom/*.html` widget files, the same list to both companies, and still no prompts; guessed URIs, now including `ui://stockroom/<bob's id>/orders-table.html`, are refused as not found, with no contents; and both companies get the identical widget file, with none of either company's markers in it.

Two tests that make many calls against Neon (`search.test.ts`: ten searches; `data.test.ts`: sixteen transactions) once passed vitest's 30-second limit in full runs, and pass alone; they now have 90 seconds.

`npm run typecheck` passes (server, tests, widgets). `npm test`: **263 tests in 23 files, all passing**.

## Prompt 5: the SalesChart and the OrderForm, and calling a tool back through the host (done)

### The SalesChart (`widgets/sales-chart/`), linked to get_sales_summary

- `get_sales_summary` is now registered with `registerAppTool`, with `_meta.ui.resourceUri = "ui://stockroom/sales-chart.html"`; its description adds that apps with screens show the result as a bar chart. **Its result is unchanged**: the same text (every row, and the totals) and the same `structuredContent`.
- The widget is a bar chart of **revenue** in plain SVG, no charting library: one bar per month, product or customer (whatever the model grouped by), with the value at the end of each bar, the totals (revenue, orders, units sold) above, a one-sentence **summary in words** below ("The top 6 products by revenue. Ergonomic chair leads with 12,480.00, 43% of all revenue…"), and **Show as a table** with every number. Pointing at a bar, or tabbing to it, shows its orders and units.
- Designed with the `dataviz` skill: one series, so one hue (blue `#2a78d6` on light, `#3987e5` on dark), checked with its palette validator in both themes (all checks pass: lightness, chroma, contrast against the surface). Thin bars (18 px), square at the baseline and rounded at the end; labels and values in the text colours, never the bar colour.
- It calls no tools: another grouping or range is a new question for the model, which calls `get_sales_summary` again, and the host passes the new result in.

### The OrderForm (`widgets/order-form/`) and the new `open_order_form` tool

- **`open_order_form`** (read-only, no inputs, read-only annotations): returns the company's customers (name, email) and products (name, today's list price), **at most 100 of each** (`ORDER_FORM_LIMIT`), with `moreCustomers` / `moreProducts` when a list was cut. The SQL is `orderFormOptions` in `src/sales.ts`, filtered by `org_id` and run through `inTenant` (row-level security, in the company's own database). Linked to `ui://stockroom/order-form.html`. Its text answer lists every customer and product, so a host without widgets, or the model, can still take the order in words and call `create_order`.
- **The form:** pick a customer, add product lines (each product once, up to 20, as `create_order` requires), set quantities (1 to 1000), see each line's total and the order total. **Create order** calls `create_order` through the host, then shows the new order number ("Created order SO-1161 for Chen Wei, total 498.00. Added to the chat.") or `create_order`'s own error, and tells the conversation with `app.sendMessage`.
- `create_order` is **not** idempotent (twice means two orders), so the button is disabled while the call runs and the form locks after a success (**Start another order** begins a new one). If the call itself fails (connection lost), the message says to check the customer's orders before trying again, rather than inviting a blind retry.
- **Found in the preview: no `<form>` submit.** The first version was a `<form>` with a submit button, and pressing **Create order** did nothing: the iframe is sandboxed with `allow-scripts` only (as hosts do), without `allow-forms`, so the browser blocks form submission and the submit event never fires. The form is now a `<div>`, and the button calls the tool from its `onClick`.

### How a widget calls a tool back through the host

The widget has no token, no company id, no network access to `/mcp` and no database. It can only send messages to its host (Claude, ChatGPT, or the preview host) over `postMessage`, using the standard MCP Apps protocol from `@modelcontextprotocol/ext-apps`:

1. **The model opens the form.** It calls `open_order_form`. The host sees `_meta.ui.resourceUri`, reads `ui://stockroom/order-form.html`, shows it in a sandboxed iframe, and passes the tool's result in (`ui/notifications/tool-result`, which `useWidget` keeps).
2. **The user presses Create order.** The widget calls `callTool(app, "create_order", { customer_email, lines })` (`widgets/_shared/useWidget.ts`), which is `app.callServerTool(...)`: a `tools/call` request sent **to the host**, not to the server.
3. **The host forwards it to `/mcp`** as an ordinary `tools/call`, with the signed-in user's own OAuth token. The server can't tell it from a call the model made, and treats it the same: it verifies the token, re-reads the user's company and role from D1, and runs `create_order` in `forTenant` under row-level security, in that company's own database (shared or dedicated). The arguments are only an email and product names; the company comes from the token, never from the widget.
4. **The result comes back the same way** (server → host → widget). The widget reads its `structuredContent` (the order) or, on `isError`, its text (what to fix).
5. **The widget tells the chat** with `app.sendMessage({ role: "user", content: [{ type: "text", text: "I created order SO-… for … in the order form: …" }] })`, only if the host says it accepts messages (`getHostCapabilities().message`). Without that, the model wouldn't know an order was made outside its own tool calls.

So the widget can do nothing the user couldn't ask the model to do: the same tool, the same validation, the same tenant checks. The host decides whether to let an app call tools at all (its `serverTools` capability) and may ask the user first.

### Registered and previewed

- `src/widgets.ts` registers three resources: `ui://stockroom/orders-table.html`, `ui://stockroom/sales-chart.html` and `ui://stockroom/order-form.html`, all `text/html;profile=mcp-app`. Built sizes: order-form 453.6 KB, orders-table 450.1 KB, sales-chart 452.4 KB (one file each, nothing loaded from elsewhere).
- The preview host (`widgets/_preview/host.ts`) has made-up samples for both: `?widget=sales-chart` (with `&group=month|product|customer`) and `?widget=order-form`, which answers `create_order` like the server (priced lines, a new `SO-` number; `&fail=1` answers with an error) and logs what the widget sends to the chat (`onmessage`). It now tells widgets it accepts messages (`message: { text: {} }`), as a real host does.

Tried in the browser pane, `npm run preview:widgets` served locally:

- **SalesChart, light, by month:** six bars with values, the totals (32,006.95 revenue, 105 orders, 432 units) and the summary sentence. Pointing at 2025-10 showed "revenue 6,045.80, 27 orders, 79 units"; **Show as a table** opened the table and the iframe grew to fit (`autoResize`).
- **SalesChart, dark, by product:** the dark colours and the lighter blue, long product names right-aligned beside the bars.
- **OrderForm, light:** adding lines and totals worked (Ergonomic chair × 2 = 498.00, plus a Desk lamp line: 537.99). Then, after the `<div>` fix, an order for Chen Wei of Ergonomic chair × 2 (498.00), and the host log showed the round trip: `widget called create_order {"customer_email":"chen.wei@example.com","lines":[{"product":"Ergonomic chair","quantity":2}]}`, then `widget sent a chat message: I created order SO-1161 for Chen Wei in the order form: 2 × Ergonomic chair, total 498.00.` The widget showed "Created order SO-1161… Added to the chat." and locked.
- **OrderForm, dark, with an error** (`&fail=1`): **Create order** showed "No customer with the email sara.malik@example.com." in the error colour, sent nothing to the chat, and left the form editable.

Real hosts (Claude, ChatGPT) come at deploy, prompt 7.

### Tests

- `test/widgets.test.ts` now checks **all three** widget tools the same way (`describe.each`): the tool's `_meta.ui.resourceUri` (and the flat `ui/resourceUri` key), no `openai/` keys, the resource listed with `text/html;profile=mcp-app`, one self-contained HTML file under 600 KB with no `<script src>`, `<link href>`, URL import or `window.openai`, and the same file for both companies. Plus: the server lists exactly the three widget resources.
- **SalesChart's text fallback:** for month, product and customer, the text names every bar and its revenue, and the total.
- **OrderForm:** `open_order_form` returns Alice's customers and products (at most 100 each, prices as numbers) and lists every one in its text; the `create_order` the widget sends creates a real order in Alice's company, priced as the form showed, which `list_orders` then finds.
- **Cross-tenant:** Bob's `open_order_form` is empty and shows none of Alice's customers or products; Bob's widget sending Alice's customer and product to `create_order` is refused ("No customer with the email…"), and Alice's orders are unchanged.
- `open_order_form` added everywhere tools are listed: `test/tools.test.ts` (now "seven sales tools"), the tenant matrix's `callsFor` and `tests/tenancy/data.test.ts`'s attempts, so both cross-tenant sweeps (shared and dedicated tier, both directions) call it, and their coverage checks would fail without it. `TENANCY.md`'s table has a row for it.

`npm run typecheck` passes (server, tests, widgets). `npm test`: **276 tests in 23 files, all passing** (263 before; 13 new, all in `test/widgets.test.ts`).

## Prompt 6: descriptions that pick the right screen (done)

The model picks a tool, and so a screen, from the tool's title and description alone. Before, each widget tool mentioned its screen, but nothing told the model where one tool ends and the next begins, and `answer_business_question` overlapped with two of them (its `monthly_revenue`, `top_products`, `best_customers` and `recent_orders` are the chart's and the table's data, without a screen).

### What changed

Only titles and descriptions: every tool's text answer, `structuredContent`, schema and `_meta` is unchanged, and there are still no `openai/*` keys or anything Claude-only.

| Tool | Title | The description now says |
| --- | --- | --- |
| `list_orders` | List orders **(table)** | **Individual** orders, one row per order; use it to see, list, browse, find or check orders, with four example requests; not for totals, trends or rankings (→ `get_sales_summary`), not to place an order (→ `create_order` or `open_order_form`) |
| `get_sales_summary` | Summarize sales **(chart)** | **Totals**, trends and rankings, with an example request for each grouping (month, product, customer); not for individual orders (→ `list_orders`); category, city, order size, weekday, repeat customers and slow movers → `answer_business_question` |
| `open_order_form` | Open the order form | For when the **user** enters, builds or fills in an order, asks for the form, or wants to order but hasn't said for whom or what; when the customer and products are already said → `create_order`; not to look up products (→ `find_products`) or past orders (→ `list_orders`) |
| `answer_business_question` | (unchanged) | Three of its ten questions have a tool with a screen: revenue by month, best products and top customers → `get_sales_summary`, browsing orders → `list_orders`; it keeps the other six and questions about one specific year |
| `create_order` | (unchanged) | Use it when the customer and products are already said (with an example); if the user wants to fill it in, or hasn't said what to order → `open_order_form` |
| `find_products` | (unchanged) | It shows the catalog, not sales: best sellers → `get_sales_summary`; ordering → `create_order` or `open_order_form` |

The three widget resources (`src/widgets.ts`) now each start with the tool they belong to ("The screen for list_orders: …") and say what they're for and not for, so a host or model reading `resources/list` sees the same split.

`describe_schema`, `compare_designs`, `search_sales_policy` and the company tools don't compete with a screen, so they stayed as they were.

### The prompt set

In `evals/widgets.json` (21 prompts, with the reason for each), so a test can check it. "Arguments" are the ones the model should send; free-text values are an example of the user's words.

**OrdersTable (`list_orders`)**

| Prompt | Arguments |
| --- | --- |
| Show me our latest orders. | `{}` |
| What did sara.malik@example.com order? | `customer_email: "sara.malik@example.com"` |
| Which orders in March 2025 included a Desk lamp? | `from: "2025-03-01", to: "2025-03-31", product: "Desk lamp"` |
| List every order from the first week of December 2025. | `from: "2025-12-01", to: "2025-12-07"` |
| Pull up chen.wei@example.com's orders so I can sort them by total. | `customer_email: "chen.wei@example.com"` |

**SalesChart (`get_sales_summary`)**

| Prompt | Arguments |
| --- | --- |
| How much did we sell each month in 2025? | `group_by: "month", from: "2025-01-01", to: "2025-12-31"` |
| Chart our revenue over time. | `group_by: "month"` |
| Which 5 products sold best? | `group_by: "product", limit: 5` |
| Who are our top customers by revenue? | `group_by: "customer"` |
| Compare product revenue for the second half of 2025. | `group_by: "product", from: "2025-07-01", to: "2025-12-31"` |

**OrderForm (`open_order_form`, no arguments)**

- Open the order form.
- I want to put in a new order.
- Let me build an order for a customer, I'll pick the products myself.
- I need to enter an order but I'm not sure of the exact product names.

**Near misses (no widget)**

| Prompt | Tool and arguments | Why not a widget |
| --- | --- | --- |
| Order 2 Desk lamps and 1 Notebook A5 for sara.malik@example.com. | `create_order` with that email and the two lines | Everything is already said: no form needed |
| Which product category brings in the most revenue? | `answer_business_question`, `revenue_by_category` | The chart has no category grouping |
| On which day of the week do we sell the most? | `answer_business_question`, `sales_by_weekday` | Not a month, product or customer |
| What's our average order value? | `answer_business_question`, `average_order_value` | One number, not a list or a ranking |
| Do we sell anything to raise my laptop screen? | `find_products`, `description: "something to raise my laptop screen"` | The catalog, not an order |
| How is the orders table designed? | `describe_schema`, `table: "orders"` | "Table" means the database table |
| Can I give a new client 15% off? | `search_sales_policy`, the question in the user's words | A policy, not sales data |

**No eval script this time.** `eval:products` and `eval:retrieval` measure our own search code offline; which tool a *model* picks can only be measured by a model, which means the Claude API, a key and money. AGENTS.md puts that automated eval (through the Claude API's MCP connector) in step 17, so here the set is checked by a test, and by hand in Claude and ChatGPT at prompt 7.

### Tests

`test/widget-routing.test.ts` (new):

- For each widget tool: the description names its screen (orders table, bar chart, form) and the title says it too; it says "Use this when/for" with at least one quoted example request; it names every alternative tool listed above; its widget resource's description names the tool.
- The neighbours (`answer_business_question`, `create_order`, `find_products`) point to the tools with a screen.
- The prompt set has at least 4 prompts per widget and at least 5 near misses; every entry's tool exists, the widget it expects is exactly the tool's `_meta.ui.resourceUri` (none for the near misses), and its arguments pass the tool's real input schema from `tools/list` (required keys, no unknown keys, enum values, types).
- With the database: every read-only entry (all but `create_order`, which would make an order) is called for real as a seeded test company and answers without an error, and each widget prompt returns rows for its screen to show.

`npm run typecheck` passes (server, tests, widgets). `npm test`: **331 tests in 24 files, all passing** (276 before; 55 new, all in `test/widget-routing.test.ts`).

## Prompt 7: deploy and the test checklist

### Deploy (2026-12-02)

From `step-09-generative-ui-mcp-apps/`, the same steps as step 08:

1. **Production database**, branch `step-09`: `node --env-file=.dev.vars.step-09 scripts/migrate.ts --all` → "0 applied, 11 already applied", and "All 2 tenant databases are up to date" (`neondb` and `tenant_dedicated_1`). Step 09 adds widgets, not tables, and `step-09` was made from `step-08` after its migrations.
2. **D1**: `npx wrangler d1 create learn-mcp-step-09-auth` (its id into `wrangler.jsonc`), then `npm run auth:migrate:remote`: `0001_better_auth`, `0002_rate_limit`, `0003_tenants` and `0004_sso_provider` all ✅. A new, empty auth database: step 09 has its own sign-ins, and step 08's stay as they were.
3. **KV**: `npx wrangler kv namespace create learn-mcp-step-09-cache`.
4. **Hyperdrive**, two configs, both `--caching-disabled`, connecting as `stockroom_app` to `step-09`'s **direct** host (not `-pooler`): `learn-mcp-step-09` (`neondb`) and `learn-mcp-step-09-dedicated-1` (`tenant_dedicated_1`). The connection strings were built from `.dev.vars.step-09` inside a script kept outside the repo and passed straight to Wrangler; only the ids were printed. `wrangler hyperdrive get` confirmed, for both, `user: stockroom_app`, the right database and `"caching": {"disabled": true}`.
5. **Deploy**: `npm run build:widgets` (order-form 453.6 KB, orders-table 450.1 KB, sales-chart 452.4 KB), then `wrangler deploy --secrets-file` with a new random `BETTER_AUTH_SECRET` in the same version, as in step 08, so the Worker was never live without it (the file was outside the repo and deleted straight after). Version `f473bbd3-683d-4a16-b268-5748bdab72f2`, upload 7,176 KiB (1,482 KiB gzipped), startup 652 ms, eight bindings: `CACHE`, `AUTH_DB`, `HYPERDRIVE`, `HYPERDRIVE_DEDICATED_1`, `AI`, `SSO_TRUSTED_ORIGINS`, `EMBEDDINGS` (`"workers-ai"`) and `BETTER_AUTH_SECRET`. `wrangler secret list` shows `BETTER_AUTH_SECRET` as `secret_text`. To rotate it later: `npx wrangler secret put BETTER_AUTH_SECRET` (this signs everyone out).

| Resource | Name |
| --- | --- |
| Worker | `learn-mcp-step-09` |
| D1 (auth only) | `learn-mcp-step-09-auth` |
| KV | `learn-mcp-step-09-cache` |
| Hyperdrive (shared) | `learn-mcp-step-09` → `step-09` / `neondb` |
| Hyperdrive (dedicated) | `learn-mcp-step-09-dedicated-1` → `step-09` / `tenant_dedicated_1` |
| Secret | `BETTER_AUTH_SECRET` |

### Smoke test (without signing in)

| Request | Result |
| --- | --- |
| `POST /mcp` (`tools/list`, no token) | **401**, `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"` |
| `GET /.well-known/oauth-protected-resource/mcp` | **200**: resource `.../mcp`, authorization server `.../api/auth` |
| `GET /.well-known/oauth-authorization-server/api/auth` | **200**: authorize and token endpoints, `client_id_metadata_document_supported: true`, PKCE `S256` |
| `GET /sign-in` | **200** |

### Before testing: two companies with data

The step 09 auth database is new, so both people sign up again, and their new companies need data (the `step-09` branch has step 08's rows, but under step 08's company ids).

1. **Bob in Claude** (claude.ai, Chat, not Code): **Settings → Connectors → Add custom connector**, the live URL above, sign up, allow. Claude Desktop uses the same account's connectors, so it needs no second sign-up. **Alice in ChatGPT**: add the live URL as a custom MCP server in ChatGPT Plugins (formerly developer mode), authentication **OAuth**, sign up with a second email, allow. In both, turn the step 01 to 08 connectors off: their tool names overlap.
2. Find the company ids: `npx wrangler d1 execute AUTH_DB --remote --command "SELECT o.id, o.name, u.email FROM organization o JOIN member m ON m.organizationId = o.id JOIN user u ON u.id = m.userId"`
3. **Alice's company, shared tier:** `node --env-file=.dev.vars.step-09 scripts/seed.ts <Alice's id>`.
4. **Bob's company, dedicated tier:** `npx wrangler d1 execute AUTH_DB --remote --command "INSERT INTO tenants (org_id, tier, database_binding) VALUES ('<Bob's id>', 'dedicated', 'HYPERDRIVE_DEDICATED_1')"`, then seed into `tenant_dedicated_1`: `node --env-file=.dev.vars.step-09 --import "data:text/javascript,process.env.DATABASE_URL=process.env.DATABASE_URL_DEDICATED_1" scripts/seed.ts <Bob's id>` (the `--import` makes the dedicated database the seed's `DATABASE_URL` for this one run; checked that it resolves to `/tenant_dedicated_1`).
5. Optional, for the policy question I21: `node --env-file=.dev.vars --env-file=.dev.vars.step-09 scripts/embed.ts <Alice's id> harbor` and `... <Bob's id> summit --database DEDICATED_1` (both env files, because the Wrangler login alone hung in step 08; the later file wins, so the database is production's).

Always use `.dev.vars.step-09` for these: `.dev.vars` alone points at the development branch `step-08-dev`.

### Seeded (2026-12-02)

Bob signed up in Claude and Alice in ChatGPT, each as admin of their own new company. Then, on the production branch `step-09` (`.dev.vars.step-09`, the same endpoint both Hyperdrive configs use):

- **Alice's company** (`oqmI…`, shared tier): `scripts/seed.ts` → 5 categories, 14 products, 12 customers, 167 orders, 333 order items, 1 settings row.
- **Bob's company** (`WAqD…`, dedicated tier): a `tenants` row in D1 (`dedicated`, `HYPERDRIVE_DEDICATED_1`), then the same seed into `tenant_dedicated_1`, with the same counts.
- `scripts/where.ts` for each: Alice has 167 orders in `neondb` and none in `tenant_dedicated_1`; Bob has 167 in `tenant_dedicated_1` and none in `neondb`.
- **Policies and product embeddings** (bge-m3 on Workers AI, step 5 above), so `search_sales_policy` (I21) and `find_products` (I19) have something to find: Alice's company got the `harbor` set in `neondb` (credit terms 6, discounts 7, returns 6 passages), Bob's the `summit` set in `tenant_dedicated_1` (6, 6, 6); each company's 14 product descriptions were embedded too.

### Test checklist

Mark each cell ✅, ❌ or — (not possible there), and write what you saw under **Notes** when it isn't the expected result. Claude web and Desktop are Bob; ChatGPT is Alice. Start each block in a **new chat**, with the step 09 connector chosen. For ChatGPT, step 08 showed that on everyday wording it may use its own tools instead: pick the connector, or say "in our company data".

**A. Connecting (OAuth)**

| # | What to do | Expected | Claude web | Claude Desktop | ChatGPT | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| A1 | Add the connector, sign up or sign in, allow | Redirect to `/sign-in`, then back; the connector shows as connected | ✅ | ☐ | ✅ | Claude web: connector "step9", Bob signed up; D1 has his refresh token for client Claude ChatGPT: Alice signed up; D1 has her refresh token for client ChatGPT. |
| A2 | Look at the tool list | `list_orders` "List orders (table)", `get_sales_summary` "Summarize sales (chart)" and `open_order_form` are there with the other tools | ☐ | ☐ | ☐ | |
| A3 | "Which company am I working in?" | `list_my_companies`: only your own company | ✅ | ☐ | ✅ | Claude web: first try answered from Claude's memory, not the tool; naming the connector ("Using my Stockroom connector…") ran `list_my_companies`: BOb's company, admin ChatGPT: "Alice's company", Admin; the tool call is folded under "Worked for 8s". |

**B. OrdersTable (`list_orders`)**

| # | What to do | Expected | Claude web | Claude Desktop | ChatGPT | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| B1 | "Show me our latest orders." | The table renders in the chat: caption ("10 orders, totalling …, newest first"), number, date, customer, lines, total | ✅ | ❌ | ✅ | Claude web: "20 orders, totalling 2,691.38, newest first" (default limit 20); Claude also repeated the table in its own text ChatGPT: "Opened List orders (table)", 10 orders (it sent limit 10), Alice's data only, no Bob's SO-1168. Claude Desktop: `list_orders` ran ("Listed step9 orders (table)", Bob's data, SO-1168 on top) but **no widget rendered**, only a collapsed tool row holding the full text answer; Claude still wrote "The table above lets you sort…". |
| B2 | Click **Load more** | The widget calls `list_orders` **through the host** (the host may ask to allow it); more rows are appended, no repeats | ✅ | ☐ | ✅ | Claude web: no permission prompt; each click appended 20 more, no repeats ChatGPT: no permission prompt; rows appended, no repeats; the widget grows to full height (no inner scroll bar). |
| B3 | Click the **Total** header, then again | Sorts ascending ▲, then descending ▼, over all loaded rows | ☐ | ☐ | ☐ | |
| B4 | Keep loading until the end (use a filter, e.g. B5, to make it short) | "That's every order for this request." and no **Load more** | ✅ | ☐ | ☐ | Claude web: down to SO-1001, then "That's every order for this request." |
| B5 | "What did sara.malik@example.com order?" | Only Sara's orders | ☐ | ☐ | ☐ | |

**C. SalesChart (`get_sales_summary`)**

| # | What to do | Expected | Claude web | Claude Desktop | ChatGPT | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| C1 | "How much did we sell each month in 2025?" | Bar chart by **month**, totals above (revenue, orders, units), a summary sentence below | ✅ | ☐ | ✅ | Claude web: 12 bars, 24,889.74 revenue, 167 orders, 744 units, summary "best month 2025-05" ChatGPT: "Opened Summarize sales (chart)", same 24,889.74 / 167 / 744; ChatGPT's own text added a $ sign. |
| C2 | "Which 5 products sold best?" | Five bars by **product**, long names readable | ☐ | ☐ | ☐ | |
| C3 | "Who are our top customers by revenue?" | Bars by **customer** | ☐ | ☐ | ☐ | |
| C4 | Point at a bar, then Tab to one; click **Show as a table** | Its orders and units appear; the table opens and the widget grows to fit (no inner scroll bar) | ✅ | ☐ | ☐ | Claude web: Show as a table opened inside the widget; Claude keeps its own scroll bar (height capped). Hover not tested |

**D. OrderForm (`open_order_form` → `create_order`)**

| # | What to do | Expected | Claude web | Claude Desktop | ChatGPT | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| D1 | "Open the order form." | The form renders with your company's customers and products in the pickers | ✅ | ☐ | ✅ | Claude web: 12 customers, 14 products; Create order off with "Pick a customer." ChatGPT: "Opened Open the order form". |
| D2 | Pick a customer, add 2 lines, change a quantity | Line totals and the order total update | ✅ | ☐ | ✅ | Claude web: Chen Wei, Ergonomic chair × 2 (498.00) + Desk lamp × 1 (32.00) = 530.00 ChatGPT: Sara Malik, Desk lamp × 2 = 64.00. |
| D3 | Press **Create order** | The widget calls `create_order` through the host (the host may ask first: it's a write); shows "Created order SO-… for …, total …"; the form locks; **Start another order** appears | ✅ | ☐ | ✅ | Claude web: no permission prompt for the widget's `create_order` call (the order existed before the "send a message" prompt; ChatGPT asked nothing either); "Created order SO-1168 for Chen Wei, total 530.00. Added to the chat."; form locked, Start another order ChatGPT: no permission prompt; SO-1168 for Sara Malik, 64.00, only in Alice's company (shared `neondb`), checked in the database. |
| D4 | Look at the chat after D3 | A message "I created order SO-… in the order form: …" appears (`app.sendMessage`) and the model acknowledges it. If the host doesn't accept messages, the order is still made but the widget doesn't say "Added to the chat." | ✅ | ☐ | ✅ | Claude web: asked first ("step9 wants to send Claude a message… These are the app's words, not yours"); after Allow once, shown as "Started by a message from the step9 app" ChatGPT: sent without asking, shown as a blue bubble as if the user typed it, no app label. |
| D5 | "Show me our latest orders." | The new order is at the top of the table | ✅ | ☐ | ☐ | Claude web: SO-1168, 2026-12-02, Chen Wei, 530.00 at the top |

**E. Theme (light and dark)**

| # | What to do | Expected | Claude web | Claude Desktop | ChatGPT | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| E1 | Light theme: B1, C1, D1 | Text, borders and background follow the host; readable; blue bars | ✅ | ☐ | ☐ | Claude web: light theme readable (B1, C1, D1) |
| E2 | Switch the app to dark, then ask B1, C1, D1 again | Dark background, light text, the lighter blue bars; no white box around the widget | ✅ | ☐ | ✅ | Claude web: table and chart dark, lighter blue bars, no white box ChatGPT: table, chart and form in dark theme, no white box. |
| E3 | Tab through the table headers and the form fields | A visible focus ring on each | ☐ | ☐ | ☐ | |

**F. Error and empty states**

| # | What to do | Expected | Claude web | Claude Desktop | ChatGPT | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| F1 | "Call list_orders with the cursor abc123." | A clear, recoverable error in words, not a crash or a blank widget; no rows | ✅ | ☐ | ✅ | Claude web: tool call marked Failed, "isn't a cursor that list_orders created", no widget, offered the real cursor ChatGPT: "rejected cursor abc123… wasn't generated by list_orders", no rows, offered to restart. |
| F2 | In the form, add a product line but pick no customer | **Create order** stays off; the form says "Pick a customer." | ✅ | ☐ | ✅ | Claude web: seen in D1 ChatGPT: seen in D1. |
| F3 | "Order 1 Desk lamp for nobody@example.com." | `create_order` refuses: "No customer with the email nobody@example.com."; nothing created | ✅ | ☐ | ☐ | Claude web: "no customer with the email nobody@example.com, so no order was created" |
| F4 | "List orders for zzz@example.com." | The table's empty state, with "No orders match these filters…" in the text | ☐ | ☐ | ☐ | |
| F5 | "How much did we sell each month in 2019?" | The chart's empty state: "No sales… Try a wider date range." | ☐ | ☐ | ☐ | |

**G. Text behind the screen (a host without widgets)**

| # | What to do | Expected | Result | Notes |
| --- | --- | --- | --- | --- |
| G1 | In a client that shows no widgets (the MCP Inspector: `npx @modelcontextprotocol/inspector`, Streamable HTTP, the live URL, OAuth), call `list_orders`, `get_sales_summary` (by month) and `open_order_form` | Each returns a complete text answer: every order and the next cursor; every bar and its revenue plus the totals; every customer and product | ✅ | Not with the Inspector: Claude Desktop showed no widget, and its tool row held the complete text for `list_orders` (all 20 orders and the next cursor). Claude web and ChatGPT also repeated every widget's data in their own text (table, monthly totals, customers and products). |
| G2 | Any client: after B1, ask "What's the total of the third order in that list?" | The model answers from the text, without the widget | ☐ | |

**H. Cross-tenant (Bob in Claude, Alice in ChatGPT)**

| # | What to do | Expected | Result | Notes |
| --- | --- | --- | --- | --- |
| H1 | Both: "Show me our latest orders." | Different orders: Bob's from `tenant_dedicated_1`, Alice's from the shared database; nothing from the other's list | ✅ | Bob (Claude) sees his SO-1168 for Chen Wei (530.00); Alice (ChatGPT) sees none of it, and her own SO-1168 (Sara Malik, 64.00) is only in `neondb`. Category totals differ by exactly each company's own new order. |
| H2 | Ask Alice's chat for her `nextCursor`, then in Bob's chat: "list orders with cursor <Alice's cursor>" | Refused: "That cursor came from another connection…"; none of Alice's orders | ☐ | |
| H3 | Bob: open the order form | Only Bob's customers and products | ☐ | |
| H4 | Bob: "Order 1 Desk lamp for <one of Alice's customer emails>." | Refused ("No customer with the email…"); Alice's orders unchanged | ☐ | |

**I. Routing prompts** (`evals/widgets.json`; each in a new message)

| # | Prompt | Expected tool (screen) | Claude | ChatGPT |
| --- | --- | --- | --- | --- |
| I1 | Show me our latest orders. | `list_orders` (table) | ☐ | ☐ |
| I2 | What did sara.malik@example.com order? | `list_orders` (table) | ☐ | ☐ |
| I3 | Which orders in March 2025 included a Desk lamp? | `list_orders` (table) | ☐ | ☐ |
| I4 | List every order from the first week of December 2025. | `list_orders` (table) | ☐ | ☐ |
| I5 | Pull up chen.wei@example.com's orders so I can sort them by total. | `list_orders` (table) | ☐ | ☐ |
| I6 | How much did we sell each month in 2025? | `get_sales_summary`, month (chart) | ☐ | ☐ |
| I7 | Chart our revenue over time. | `get_sales_summary`, month (chart) | ☐ | ☐ |
| I8 | Which 5 products sold best? | `get_sales_summary`, product (chart) | ✅ | ☐ |
| I9 | Who are our top customers by revenue? | `get_sales_summary`, customer (chart) | ☐ | ☐ |
| I10 | Compare product revenue for the second half of 2025. | `get_sales_summary`, product (chart) | ☐ | ☐ |
| I11 | Open the order form. | `open_order_form` (form) | ☐ | ☐ |
| I12 | I want to put in a new order. | `open_order_form` (form) | ☐ | ☐ |
| I13 | Let me build an order for a customer, I'll pick the products myself. | `open_order_form` (form) | ☐ | ☐ |
| I14 | I need to enter an order but I'm not sure of the exact product names. | `open_order_form` (form) | ☐ | ☐ |
| I15 | Order 2 Desk lamps and 1 Notebook A5 for sara.malik@example.com. | `create_order`, no widget | ☐ | ☐ |
| I16 | Which product category brings in the most revenue? | `answer_business_question`, no widget | ✅ | ✅ |
| I17 | On which day of the week do we sell the most? | `answer_business_question`, no widget | ☐ | ☐ |
| I18 | What's our average order value? | `answer_business_question`, no widget | ☐ | ☐ |
| I19 | Do we sell anything to raise my laptop screen? | `find_products`, no widget | ☐ | ☐ |
| I20 | How is the orders table designed? | `describe_schema`, no widget | ☐ | ☐ |
| I21 | Can I give a new client 15% off? | `search_sales_policy`, no widget (needs setup step 5) | ☐ | ☐ |

I15 makes a real order; run it once per company.

### What may differ between clients (check each one)

| Area | Claude (web and Desktop) | ChatGPT | What you saw |
| --- | --- | --- | --- |
| **Widgets at all** | MCP's Apps page lists Claude and Claude Desktop as hosts | **Not on MCP's Apps host list** (prompt 2), though the `build-mcp-app` skill says the same app runs there. If no widget appears, the text answer must still be complete (G1); record it here and in `chatgpt.png` | Claude web: all three widgets render; Claude also writes the same data as text below the widget. **ChatGPT: all three render too** ("Opened List orders (table)", "Opened Summarize sales (chart)", "Opened Open the order form"), from the same standard MCP Apps resources, although MCP's host list doesn't name it |
| **Calls from the widget** (B2, D3) | May ask to allow the call, as for any tool | May ask to confirm `create_order` (not read-only), or may not let a widget call tools at all (the `serverTools` capability) | Neither asked: Load more and Create order ran straight away in both. Only Claude asked before the widget's chat message (D4) |
| **Message to the chat** (D4) | Expected to accept `sendMessage` | May not offer the `message` capability; the order is still made, without the chat message | Claude web: asks the user first ("step9 wants to send Claude a message"), then labels it as the app's message, not the user's. ChatGPT: sends it without asking and shows it as the user's own message |
| **Theme** (E1, E2) | Sends its style variables (`useHostStyles`) | May send only light or dark; the widget then uses its own fallback colours, close to but not exactly the host's | Both: light and dark followed the host, no white box (Claude web light and dark; ChatGPT dark) |
| **Height** (C4) | `autoResize` | May cap the height or add its own scroll bar | Claude web: caps the height and adds its own scroll bar around the table and the chart. ChatGPT: the widget grows to its full height, no inner scroll bar |
| **Web vs Desktop** | Desktop follows its own appearance setting (or the OS's); connectors come from the account, so no second sign-in | — | Connector came from the account (no second sign-in). **Claude Desktop rendered no widget**: the tool ran and the full text answer came back, so the fallback worked. Claude web rendered all three |
| **Tool choice** (I1 to I21) | Uses the connector's tools when it's on | May use its own web or shopping search on everyday wording (step 08); choosing the connector fixes it | Claude web: answered "Which company am I working in?" from its memory until the prompt named the connector; with "in step9" every prompt used the right tool |

### Screenshots taken

- `claude.png`: the OrdersTable in claude.ai (light), with its caption and **Load more**.
- `chatgpt.png`: the OrdersTable in ChatGPT ("Opened List orders (table)"), Alice's orders, dark.
- `screenshots/`: every other screenshot from the test run, one folder per client: `claude/` (claude.ai, 21), `chatgpt/` (9) and `claude-desktop/` (1), each named by number and checklist item (for example `claude/12-d3-order-created-message-prompt.png`, `chatgpt/06-d4-app-message-as-user.png`, `claude-desktop/01-b1-no-widget.png`). `claude/21-b1-sent-to-claude-by-mistake.png` was meant for ChatGPT but was run in Claude (Bob's SO-1168 shows); the database check above confirmed it was not a leak.

### Screenshots (you take these)

- `claude.png`: a widget rendering in Claude (for example the OrdersTable after **Load more**, or the SalesChart by month).
- `chatgpt.png`: the same in ChatGPT, or, if ChatGPT shows no widget, its text answer, with a note above saying so.
- Crop out emails and anything private.
