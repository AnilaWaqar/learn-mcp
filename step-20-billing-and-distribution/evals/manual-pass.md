# Manual pass (step 19)

The step 19 evaluation is 20 prompts, run by hand in Claude and ChatGPT against step 19's deployed server. Its results came along with the copy, as the baseline: [dashboard-results.md](dashboard-results.md), built from what was seen in step 19. To run it again on this step's server (`https://learn-mcp-step-20.learn-mcp-step-20.workers.dev/mcp`), record the new runs over them with the steps below.

| File | What it holds |
| --- | --- |
| `dashboard.json` | The 20 prompts: what the user says, the expected tool, its screen and, for `show_dashboard`, the panel kinds it must include |
| `dashboard-results.json` | What was seen for each prompt in each client |
| `dashboard-results.md` | The scored tables, rebuilt by `npm run evals:dashboard` |
| `../scripts/dashboard-score.ts` | The scoring rule, the same for both clients (tested in `../test/dashboard-evals.test.ts`) |

## How to run it

1. **Connect.** Sign in as a user whose company has the demo data (2025).
   - **Claude:** in claude.ai, Settings → Connectors, add the server URL.
   - **ChatGPT:** add it as a custom MCP server in ChatGPT Plugins, then use **Refresh tools** so the two new tools appear.
2. **Start fresh.** Begin a new chat for each prompt, so earlier answers don't steer the model.
3. **Ask.** Paste the prompt exactly. If the client asks to approve a tool or a skill, approve it.
4. **Record what you saw** in `dashboard-results.json`, under the client:
   - `tool`: the first Stockroom tool it called;
   - `panels`: the panel kinds, for `show_dashboard`;
   - `screen`: whether the screen appeared;
   - `note`: anything odd.

   Also note the app and date under `runs`.
5. **Score.** Run `npm run evals:dashboard` to rebuild the tables. `--todo` lists the prompts still to run.
6. **Screenshots.** For the submission, save two prompts that produced two different screens: `claude.png` and `chatgpt.png` in the step folder, with anything private cropped out. For example, `dash-quarter` (the dashboard) and `forecast-quarter` (the sales chart with estimate bars).

None of the 20 prompts changes data: every expected tool is read-only.

Step 18's cross-client results are in `../../step-18-deploy-and-test/TEST-PLAN.md`.
