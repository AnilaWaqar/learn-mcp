// A quick check that a deployed server really works (step 18):
//
//   npm run smoke                                        the deployed server
//   EVAL_SERVER_URL=https://... npm run smoke            another server
//
// It takes the path a customer's app takes: no token is refused, then sign in
// through OAuth, list the tools, and make one read call that has to reach the
// database. It changes no business data.
//
// With a second user from ANOTHER company (SMOKE_OTHER_EMAIL and
// SMOKE_OTHER_PASSWORD), it also checks on the live server that the second
// company sees none of the first one's orders. That is a spot check of the
// real deployment (its bindings, its Hyperdrive, its tokens); the cross-tenant
// suite in tests/tenancy is the thorough one.
//
// SMOKE_MIN_ORDERS is how many orders the first user's company must have at
// least (default 1), so an empty or wrong database fails.
//
// This file runs in Node, never in the Worker. It never prints a password,
// a token or an order.
import { connectEvalUser, connectFromEnv, type EvalConnection } from "./eval-connect.ts";
import { callTool, listTools, mcpFetch } from "./mcp-client.ts";

interface Order {
  order_id: string;
}

function check(ok: boolean, what: string): void {
  if (!ok) throw new Error(`FAILED: ${what}`);
  console.log(`ok  ${what}`);
}

async function orders(connection: EvalConnection): Promise<Order[]> {
  const result = await callTool(connection, "list_orders", { limit: 20 });
  if (!Array.isArray(result.orders)) throw new Error("FAILED: list_orders returned no list of orders");
  return result.orders as Order[];
}

async function main(): Promise<void> {
  const mine = await connectFromEnv();
  console.log(`Smoke test of ${new URL(mine.server).hostname}`);

  const refused = await mcpFetch({ server: mine.server, token: null }, "tools/list");
  check(refused.status === 401, "a request without a token is refused (401)");

  const tools = await listTools(mine);
  check(tools.some((tool) => tool.name === "list_orders"), `signed in through OAuth and listed ${tools.length} tools`);

  const least = Number(process.env.SMOKE_MIN_ORDERS ?? 1);
  const myOrders = await orders(mine);
  check(myOrders.length >= least, `list_orders read at least ${least} order(s) from the database`);

  const { SMOKE_OTHER_EMAIL: email, SMOKE_OTHER_PASSWORD: password, EVAL_CLIENT_ID: clientId } = process.env;
  if (!email || !password || !clientId) {
    if (process.env.SMOKE_REQUIRE_OTHER === "1") throw new Error("FAILED: SMOKE_OTHER_EMAIL and SMOKE_OTHER_PASSWORD are not set");
    console.log("--  no second user set, so the cross-company check was skipped");
    return;
  }
  const other = await connectEvalUser({ server: mine.server, clientId, email, password });
  check(other.orgId !== mine.orgId, "the second user belongs to another company");
  // The second company has no orders of its own, so anything it sees is a leak.
  check((await orders(other)).length === 0, "the second company sees none of the first company's orders");
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
