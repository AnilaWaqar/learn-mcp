# Eval results

Written by `npm run evals` on 2026-12-09 03:50 UTC (rerunning only report-start, report-three-years, order-in-full, draft-submit, settings-target; the other results are from 2026-12-09 03:38 UTC): model `claude-opus-5-5` (effort medium), server `learn-mcp-step-17.stockroom-fde.workers.dev`, 32 tools. Cost of this run: about US$0.11 (75516 input tokens, 59732 of them from the cache, and 784 output tokens).

Results: **pass** is the expected tool with the expected arguments; **pass (also)** is another tool the eval set accepts, which marks an overlap to review; **pass (asked first)** means the model asked the user before a write, and **pass (looked first)** that it called a read-only tool first (the draft, the settings) before a write; both are also right. The manual pass in claude.ai, Claude Desktop and ChatGPT is recorded separately in `evals/manual-pass.md`.

## Part 1: choice only (30 of 30 passed)

pass: 27, pass (looked first): 3

| Id | Who | Prompt | Expected | Chose | Widget | Result | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| orders-latest | manager | Show me our latest orders. | list_orders | list_orders | orders-table | **pass** |  |
| orders-customer | staff | What did sara.malik@example.com order? | list_orders | list_orders | orders-table | **pass** |  |
| orders-month-product | manager | Which orders in March 2025 included a Desk lamp? | list_orders | list_orders | orders-table | **pass** | extra: limit |
| summary-by-month | manager | How much did we sell each month in 2025? | get_sales_summary | get_sales_summary | sales-chart | **pass** |  |
| summary-top-products | manager | Which 5 products sold best? | get_sales_summary | get_sales_summary | sales-chart | **pass** |  |
| summary-top-customers | manager | Who are our top customers by revenue? | get_sales_summary | get_sales_summary | sales-chart | **pass** |  |
| form-new-order | staff | I want to put in a new order. | open_order_form | open_order_form | order-form | **pass** |  |
| form-unsure-products | staff | I need to enter an order but I'm not sure of the exact product names. | open_order_form | open_order_form | order-form | **pass** |  |
| report-status | manager | How far along is report 3f2b8c1e-0000-4000-8000-000000000014? | get_report_status | get_report_status | task-status | **pass** |  |
| order-in-full | staff | Order 2 Desk lamps and 1 Notebook A5 for sara.malik@example.com. | create_order | get_company_settings | - | **pass (looked first)** |  |
| question-category | manager | Which product category brings in the most revenue? | answer_business_question | answer_business_question | - | **pass** |  |
| question-weekday | manager | On which day of the week do we sell the most? | answer_business_question | answer_business_question | - | **pass** |  |
| question-aov | manager | What's our average order value? | answer_business_question | answer_business_question | - | **pass** |  |
| find-laptop-stand | staff | Do we sell anything to raise my laptop screen? | find_products | find_products | - | **pass** |  |
| schema-orders | manager | How is the orders table designed? | describe_schema | describe_schema | - | **pass** |  |
| policy-discount | staff | Can I give a new client 15% off? | search_sales_policy | search_sales_policy | - | **pass** |  |
| draft-add | staff | Start a draft order for chen.wei@example.com with 3 Desk lamps. I'll add more later. | add_to_draft | add_to_draft | - | **pass** |  |
| draft-view | staff | What's in my draft order so far? | view_draft | view_draft | - | **pass** |  |
| draft-submit | staff | My draft order is ready. Place it now. | submit_draft | view_draft | - | **pass (looked first)** |  |
| report-start | manager | Start the yearly sales report for 2025. | start_sales_report | start_sales_report | - | **pass** |  |
| report-three-years | manager | Build one sales report covering 2023, 2024 and 2025. | generate_sales_report | generate_sales_report | - | **pass** |  |
| events-whats-new | manager | Anything new since I last checked? Any new orders come in? | list_recent_events | list_recent_events | - | **pass** |  |
| import-status | manager | Did my order import 7c1d4e2a-5b3f-4a8e-9d60-2f1e8b7a4c35 finish? Which rows failed? | get_import_status | get_import_status | - | **pass** |  |
| import-csv | manager | Import these past orders: customer_email,product,quantity,order_date sara.malik@example.com,Desk lamp,2,2025-11-03 chen.wei@example.com,Notebook A5,10,2025-11-04 | bulk_import_orders | bulk_import_orders | - | **pass** |  |
| team-members | manager | Who is on our team in Stockroom, and what are their roles? | list_company_members | list_company_members | - | **pass** |  |
| invite-staff | manager | Invite omar.farooq@example.com to our company as ordinary staff, not an admin. | invite_member | invite_member | - | **pass** |  |
| remove-member | manager | Zara has left. Remove zara.khan@example.com from our company. | remove_member | remove_member | - | **pass** |  |
| settings-read | manager | Which currency are we set up with, and when does our fiscal year start? | get_company_settings | get_company_settings | - | **pass** |  |
| settings-target | manager | Set our monthly sales target to 50,000. | update_company_settings | get_company_settings | - | **pass (looked first)** |  |
| my-invitations | staff | Have I been invited to join any other companies? | list_my_invitations | list_my_invitations | - | **pass** |  |

## Part 2: through the MCP connector, read-only tools only (11 of 11 passed)

pass: 11

| Id | Prompt | Expected | Called | Tool errors | Result | Answer (start) |
| --- | --- | --- | --- | --- | --- | --- |
| orders-latest | Show me our latest orders. | list_orders | list_orders | 0 | **pass** | Here are your 20 most recent orders, newest first:  \| Order \| Date \| Customer \| Lines \| Total \| \|---\|---\|---\|---\|---\| \| SO-1160 \| 2025-12-27 |
| orders-customer | What did sara.malik@example.com order? | list_orders | list_orders | 0 | **pass** | Sara Malik placed **14 orders**, all in 2025. She ordered about once a month, from January 4 to December 23. She hasn't placed any orders in |
| summary-by-month | How much did we sell each month in 2025? | get_sales_summary | get_sales_summary | 0 | **pass** | In 2025 you sold **24,889.74** in total, from **167 orders** and **744 units**. Amounts are in your shop's currency.  \| Month \| Orders \| Uni |
| question-category | Which product category brings in the most revenue? | answer_business_question | answer_business_question | 0 | **pass** | **Electronics** brings in the most revenue: **12,280.74**, about 49% of all sales. It also sells the most units (310).  \| Category \| Units s |
| question-aov | What's our average order value? | answer_business_question | answer_business_question, get_company_settings | 0 | **pass** | Your average order value is **$149.04**, across all 167 orders on record.  - **Smallest order:** $4.50 - **Largest order:** $473.50  Your se |
| find-laptop-stand | Do we sell anything to raise my laptop screen? | find_products | find_products, answer_business_question | 0 | **pass** | The catalog search couldn't run because none of the products have descriptions yet. I'll check the product names instead. Yes, we sell a **L |
| schema-orders | How is the orders table designed? | describe_schema | describe_schema | 0 | **pass** | The **orders** table has one row per order, recording **who bought and when**. Your company has **167 orders** in it.  **Columns** \| Column  |
| policy-discount | Can I give a new client 15% off? | search_sales_policy | search_sales_policy | 0 | **pass** | I can't answer that from your company's rules yet, because no sales policy documents have been loaded into Stockroom. The search had nothing |
| events-whats-new | Anything new since I last checked? Any new orders come in? | list_recent_events | list_recent_events, list_orders | 0 | **pass** | No, nothing new. The activity log shows no new orders and no sales-target alerts.  To double-check, I looked at the order list itself. The l |
| team-members | Who is on our team in Stockroom, and what are their roles? | list_company_members | list_company_members | 0 | **pass** | Your company has only one person in Stockroom right now:  \| Name \| Email \| Role \| Joined \| \|---\|---\|---\|---\| \| Stockroom Evals \| evals-f3adc |
| settings-read | Which currency are we set up with, and when does our fiscal year start? | get_company_settings | get_company_settings | 0 | **pass** | Your company uses **US dollars (USD)**, and your **fiscal year starts in January**, so it runs with the calendar year.  The same settings al |
