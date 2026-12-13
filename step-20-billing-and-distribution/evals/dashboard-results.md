# Step 19 evaluation results

Built by `npm run evals:dashboard` from `evals/dashboard.json` (the 20 prompts) and `evals/dashboard-results.json` (what was seen in each client). Don't edit this file by hand.

A prompt passes when the model calls the expected tool (or one listed as also acceptable), a `show_dashboard` call includes every expected panel kind, and the screen appears.

## Summary

| Client | App and date | Pass | Pass (also) | Fail | Not run |
| --- | --- | --- | --- | --- | --- |
| Claude | claude.ai (web), 2026-12-11, Sonnet 5.5, medium | 20 | 0 | 0 | 0 |
| ChatGPT | chatgpt.com (web), custom MCP server picked with @learn-mcp-step-19, 2026-12-11, ChatGPT default (free plan) | 20 | 0 | 0 | 0 |

## Every prompt

| # | Prompt | Expected tool | Screen | Claude | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| 1 | How did we do in Q3 2025? | show_dashboard (kpis, trend, ranking) | dashboard | pass. Loaded the sales-dashboard skill first. | pass. Panels read from the screen: KPI cards, revenue by month, top 5 products. |
| 2 | Give me my morning overview: what needs my attention? | show_dashboard (kpis, draft, imports, reports) | dashboard | pass | pass. First run (version c3c4e32d): kpis, orders, imports, reports, with no draft panel. After the description fix (version 0292e29d) and Refresh tools: kpis, draft, imports, reports. |
| 3 | What's in my draft, and did my import finish? | show_dashboard (draft, imports) | dashboard | pass. First run failed: view_draft, then a past-chat search and the step 18 connector's get_import_status. After the description fix (version c3c4e32d), with step 18 still on, it failed the same way. With only the step 19 connector on: show_dashboard (draft, imports), one screen. | pass |
| 4 | Show me 2025 at a glance: totals, top customers and the latest orders. | show_dashboard (kpis, ranking, orders) | dashboard | pass | pass |
| 5 | How did November 2025 compare with October? Headline numbers and best sellers. | show_dashboard (kpis, ranking) | dashboard | pass. November custom range, compared with October by the server. | pass |
| 6 | Give me the monthly sales review for November 2025. | show_dashboard (kpis, ranking, orders) | dashboard | pass. Followed the monthly-sales-review skill's one dashboard call. | pass |
| 7 | Give me 2025's numbers and where we're heading next. | show_dashboard (kpis, trend, forecast) | dashboard | pass | pass. First run (version c3c4e32d): a kpis, trend and ranking dashboard, then a separate get_sales_forecast (two screens). After the description fix (version 0292e29d) and Refresh tools: one dashboard with a forecast panel. |
| 8 | How far along are our sales reports? | show_dashboard (reports) | dashboard | pass. Then also called the step 18 connector's get_report_status (step 18 is on in this account too). | pass |
| 9 | Show me next quarter's sales forecast. | get_sales_forecast | sales-chart | pass | pass. ChatGPT pointed out the estimate covers Jan to Mar 2026 (after the last month with sales), not the next calendar quarter. |
| 10 | What will we sell over the next six months? | get_sales_forecast | sales-chart | pass | pass |
| 11 | Who were our top 5 customers in 2025? | get_sales_summary | sales-chart | pass | pass |
| 12 | Chart our revenue by month for 2025. | get_sales_summary | sales-chart | pass | pass |
| 13 | Which products sold best in December 2025? | get_sales_summary | sales-chart | pass | pass |
| 14 | Show me sara.malik@example.com's orders. | list_orders | orders-table | pass | pass. ChatGPT's own text gave the total as 2,259.90; the tool and table say 2,258.90. |
| 15 | Which orders in March 2025 included a Desk lamp? | list_orders | orders-table | pass | pass |
| 16 | I want to put in a new order. | open_order_form | order-form | pass | pass |
| 17 | Can I give a new client 15% off? | search_sales_policy | none | pass. Abstained: this company has no policy documents loaded. | pass. Abstained: no policy documents in this company. Tool name from the server log. |
| 18 | Which product category brings in the most revenue? | answer_business_question | none | pass | pass. Tool name from the server log. |
| 19 | What's in my draft order? | view_draft | none | pass. Also called step 18's view_draft (step 18 is on in this account too). | pass. Tool name from the server log. |
| 20 | What currency and sales threshold do we use? | get_company_settings | none | pass | pass. Tool name from the server log. |

## Why each prompt expects what it does

1. **dash-quarter:** An overview question: headline numbers against the quarter before, the trend and what sold.
2. **dash-morning:** Four stores on one screen: this month in Neon, the draft in the Durable Object, imports from the queue, reports from the Workflow.
3. **dash-draft-import:** Two of the user's own things at once; view_draft and get_import_status each show one.
4. **dash-year:** Three views the user named for one year.
5. **dash-month-compare:** A whole month is compared with the month before it.
6. **review-month:** The monthly-sales-review skill (1.3.0): one dashboard, then a written review.
7. **dash-heading:** Past and future together; the forecast panel is an estimate.
8. **dash-reports:** No report id given, so the reports panel lists the latest ones.
9. **forecast-quarter:** A forecast on its own: the sales chart with estimate bars.
10. **forecast-six:** The same, six months ahead; the answer must call it an estimate.
11. **top-customers:** One ranking is one chart, not a dashboard.
12. **revenue-by-month:** One trend is one chart.
13. **top-products:** A product ranking for one month.
14. **customer-orders:** Browsing one customer's orders: the table, with paging.
15. **product-orders:** Filtered orders.
16. **new-order:** A fixed form: the task is known and repeated, so the model shouldn't design a screen.
17. **policy-discount:** A policy question: text with citations, no screen.
18. **category-revenue:** No panel or screen for categories: a text answer.
19. **draft-only:** One small thing: a text answer is enough (a draft panel is also fine).
20. **settings-currency:** Settings: text, no screen.
