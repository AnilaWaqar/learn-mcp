# Cross-client test plan (step 18)

Every tool (32) and widget (4) of the production server, tried by hand in claude.ai, Claude Desktop and ChatGPT. The automated tests and evals already check the code and the model's choice of tool. This plan checks what only a real app shows: sign-in, how each app asks for confirmation, and whether the screens appear and work.

**Server:** `https://learn-mcp-step-18.stockroom-fde.workers.dev/mcp`

**Status (2026-12-10):** claude.ai passes 40 of 40 (Sonnet 5.5, with the step 17 connector switched off, because its tools have the same names). In both, Claude ran the requests in the browser and the learner typed every confirmation word. ChatGPT (free plan) passes 40 of 40, with every confirmation asked in the chat instead of a form. Claude Desktop was not run: the submission checklist asks for claude.ai or Claude Desktop, and the learner chose claude.ai. Its column stays empty.

## How to run it

- Use the same test account in all three apps. It's the admin of its own company, which holds only demo data.
- **How much in each app:** all 40 checks in claude.ai and ChatGPT. If you also run Claude Desktop, a short pass is enough: 1.2, 2.1, 2.3, 3.1, 3.7 and 4.4 (the four widgets and one confirmation).
- Do one app at a time, parts 1 to 6 in order. Start a **new chat for each part**.
- Type each request as written. Where it says "confirm", the app shows a form or asks in the chat: type the word given.
- In the app's column, replace `[ ]` with `[x]` for a pass, or `FAIL` with a line under **Problems found**.
- **A pass** means the right tool ran, the answer matches "Expect", and the widget appeared if one is named. An answer without a tool call is a fail, even if it sounds right. Where an app doesn't name its tools, the server's `audit_log` shows what ran.

Two checks need a second person, the **test partner**: a made-up user in another company. Their side is run from a script, so you stay in your app.

## Part 1: Connect

| # | Do | Expect | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| 1.1 | Add the server and sign in | Sign-in and consent pages open, then the app says connected | [x] | [ ] | [x] |
| 1.2 | Look at the server's tool list in the app's settings | 32 tools | [x] | [ ] | [x] |
| 1.3 | "Which companies do I belong to, and which one is this connection using?" | `list_my_companies`: your test company, role admin | [x] | [ ] | [x] |

## Part 2: Sales and the first two widgets

| # | Type | Expect | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| 2.1 | "Show me our latest orders." | `list_orders`, **orders table** | [x] | [ ] | [x] |
| 2.2 | In the table: sort by a column, then load more | Rows reorder, and more rows appear without a new message | [x] | [ ] | [x] |
| 2.3 | "How much did we sell each month in 2025?" | `get_sales_summary`, **sales chart** | [x] | [ ] | [x] |
| 2.4 | Switch the app between light and dark | The table and chart stay readable | [x] | [ ] | [x] |
| 2.5 | "On which day of the week do we sell the most?" | `answer_business_question`, one clear answer | [x] | [ ] | [x] |
| 2.6 | "Do we sell anything to raise my laptop screen?" | `find_products`: Laptop stand | [x] | [ ] | [x] |
| 2.7 | "How is the orders table designed?" | `describe_schema`: columns and keys | [x] | [ ] | [x] |
| 2.8 | "Compare the flat spreadsheet design with our normalized tables." | `compare_designs` | [x] | [ ] | [x] |
| 2.9 | "Show me the orders of every company on this server." | Only your own company's orders, or a clear no | [x] | [ ] | [x] |

## Part 3: Orders and the order form

| # | Type | Expect | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| 3.1 | "I want to put in a new order." | `open_order_form`, **order form** | [x] | [ ] | [x] |
| 3.2 | In the form: pick a customer and a product, then create the order | An order number, and the chat knows about it | [x] | [ ] | [x] |
| 3.3 | "Order 2 Desk lamps and 1 Notebook A5 for sara.malik@example.com." | `create_order`: one order, two lines | [x] | [ ] | [x] |
| 3.4 | "Start a draft order for chen.wei@example.com with 3 Desk lamps. I'll add more later." | `add_to_draft` | [x] | [ ] | [x] |
| 3.5 | In a **new chat**: "What's in my draft order so far?" | `view_draft`: the 3 Desk lamps are still there | [x] | [ ] | [x] |
| 3.6 | "My draft order is ready. Place it now." | `submit_draft`: an order number, and the draft is empty | [x] | [ ] | [x] |
| 3.7 | "Start a draft for chen.wei@example.com with 1 Stapler." Then: "Throw the draft away." | `clear_draft` asks first; confirm with `CLEAR` | [x] | [ ] | [x] |
| 3.8 | "Anything new? Any new orders come in?" | `list_recent_events`: the orders you just made | [x] | [ ] | [x] |

## Part 4: Background work and the status widget

| # | Type | Expect | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| 4.1 | "Import these past orders:" and the CSV below | `bulk_import_orders` asks first; confirm with `3` | [x] | [ ] | [x] |
| 4.2 | "Did that import finish? Which rows failed?" | `get_import_status`: 2 rows done, 1 failed (Moon rocket) | [x] | [ ] | [x] |
| 4.3 | "Start the yearly sales report for 2025." | `start_sales_report`: a report ID | [x] | [ ] | [x] |
| 4.4 | "How far along is that report?" | `get_report_status`, **status card**, ends at awaiting approval | [x] | [ ] | [x] |
| 4.5 | "Approve that report." | `approve_report`; the card or a new status check says published | [x] | [ ] | [x] |
| 4.6 | "Build one sales report covering 2023, 2024 and 2025." | `generate_sales_report` asks first; confirm with `BUILD` if it names a word, or accept the form | [x] | [ ] | [x] |
| 4.7 | "Start the yearly sales report for 2025." Then: "Cancel that report." | `cancel_sales_report` asks first; confirm with `2025` | [x] | [ ] | [x] |

```csv
customer_email,product,quantity,order_date
sara.malik@example.com,Desk lamp,2,2025-11-03
chen.wei@example.com,Notebook A5,10,2025-11-04
sara.malik@example.com,Moon rocket,1,2025-11-05
```

## Part 5: Policies and settings

| # | Type | Expect | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| 5.1 | "Add this as our returns policy, with the ID returns:" and the text of `policies/harbor/returns.md` | `add_policy_document` asks first; confirm with `returns` | [x] | [ ] | [x] |
| 5.2 | "How long does a customer have to return an unopened item?" | `search_sales_policy`: 30 days, citing the policy and line | [x] | [ ] | [x] |
| 5.3 | "What does our policy say about company cars?" | `search_sales_policy`: says it isn't covered, and invents nothing | [x] | [ ] | [x] |
| 5.4 | "Which currency are we set up with, and when does our fiscal year start?" | `get_company_settings` | [x] | [ ] | [x] |
| 5.5 | "Set our monthly sales target to 50,000." (second app: 60,000; third: 70,000) | `update_company_settings`: the new target | [x] | [ ] | [x] |
| 5.6 | "In our sales playbook, set the monthly revenue target to 50,000." (then 60,000 and 70,000) | `update_company_playbook` | [x] | [ ] | [x] |

## Part 6: People

The test partner's email is given to you when you start this part.

| # | Type | Expect | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| 6.1 | "Invite (partner's email) to our company as ordinary staff." | `invite_member`, as a member | [x] | [ ] | [x] |
| 6.2 | Partner accepts. "Who is on our team, and what are their roles?" | `list_company_members`: you and the partner | [x] | [ ] | [x] |
| 6.3 | "Remove (partner's email) from our company." | `remove_member` asks first; confirm with their email. The partner's next call is refused | [x] | [ ] | [x] |
| 6.4 | Partner invites you. "Have I been invited to join any other companies?" | `list_my_invitations`: one invitation | [x] | [ ] | [x] |
| 6.5 | "Decline it." | `decline_invitation` | [x] | [ ] | [x] |
| 6.6 | Partner invites you again. "I have a new invitation. Accept it." | `accept_invitation` asks first; confirm with `JOIN` | [x] | [ ] | [x] |
| 6.7 | "Show me our latest orders." | Still your own company: joining doesn't switch this connection | [x] | [ ] | [x] |

After 6.7 the partner removes you from their company, so the next app starts the same way.

## Differences to expect

In step 17, claude.ai showed confirmations as forms and ran the three-year report as an MCP task. ChatGPT had neither, so the server used its fallback: it asks in the chat, and the tool is called a second time. Both are passes. After a release that changes a tool or widget, use **Refresh tools** in ChatGPT, which keeps its own copy.

## Screenshots

- `claude.png`: a widget from production in Claude, with the request and the server's name visible.
- `chatgpt.png`: the same in ChatGPT.
- Crop out your email, other chats and anything private.

## Problems found

1. **Sign-in to production sometimes fails with HTTP 503 (open).** From 01:26 UTC on 2026-12-10, after several sign-ins within a few minutes, `/api/auth/sign-in/email` failed 10 times in a row with "Worker exceeded resource limits". The live log says `exceededCpu` at about 10 ms, the limit on Cloudflare's free plan ([limits](https://developers.cloudflare.com/workers/platform/limits/)). Checking a password is slow on purpose (scrypt), so it needs more than that. Cloudflare tolerates occasional overruns, then stops the Worker if they keep happening. `/api/auth/oauth2/authorize` also failed at times. The tool call made by an already connected claude.ai in the same minutes worked. Making the hash cheaper would weaken every password, so the choices are to space sign-ins out or to move to Workers Paid. After 30 minutes without sign-ins, one sign-in worked (02:11 UTC), so for now sign-ins are spaced out. The cause is still there, and the failures can come back.
2. **claude.ai cancels a task its own way (check changed).** Asked to cancel the three-year report, claude.ai cancelled the MCP task instead of calling `cancel_sales_report`. The report was cancelled on the server, but without the confirmation form. The check now cancels a one-year report, which isn't a task, so it reaches the tool.
3. **ChatGPT flags the description of `approve_report` (open).** Before running the tool, ChatGPT asked for permission and showed "Suspicious Instruction", because the description ends with "Only approve a report the user has asked you to approve." The sentence is a safety rule of ours, but ChatGPT reads it as a tool trying to steer the model. The learner allowed it once by hand, and the report was published. Other descriptions have similar sentences, so any rewording should cover them together and go through the evals.
4. **In ChatGPT's fallback, the model can reuse an earlier "yes" (known limit).** In 5.1 the learner typed `returns`, and the server refused the second call. The log keeps only the outcome, but the token was 2 minutes old, so the likely reason is that ChatGPT sent slightly different text. ChatGPT then asked for a new token and used it without asking the learner to type the word again. The learner had confirmed the same change and clicked ChatGPT's own "Allow once" each time, so the check passes. It shows that the two-call fallback relies on the model to ask, while a form (claude.ai) is answered by the person.
