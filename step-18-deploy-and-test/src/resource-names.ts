import { env } from "cloudflare:workers";

// The names of this environment's queues and Workflow (step 18, DEPLOYMENT.md).
//
// Dev, staging and production each have their own queues, and the queue()
// handler picks a consumer by the queue's exact name. With the names fixed in
// the code, only one environment could work: the others would drop every
// message as "unknown". So wrangler.jsonc gives each environment a
// RESOURCE_PREFIX, and every name is built from it here, in one place.
//
// The names in wrangler.jsonc must match these. test/environments.test.ts
// checks that they do, for all three environments.

// Only these three. A missing or mistyped prefix stops the Worker from
// starting, so the deploy fails instead of messages being lost later.
export const RESOURCE_PREFIXES = {
  dev: "learn-mcp-step-18-dev",
  staging: "learn-mcp-step-18-staging",
  production: "learn-mcp-step-18",
} as const;

export function resourceNames(prefix: string) {
  if (!(Object.values(RESOURCE_PREFIXES) as string[]).includes(prefix)) {
    throw new Error("RESOURCE_PREFIX is missing or unknown: set it in this environment's vars in wrangler.jsonc.");
  }
  return {
    importQueue: `${prefix}-order-imports`,
    importDeadLetterQueue: `${prefix}-order-imports-dlq`,
    eventsQueue: `${prefix}-events`,
    eventsDeadLetterQueue: `${prefix}-events-dlq`,
    auditQueue: `${prefix}-audit`,
    auditDeadLetterQueue: `${prefix}-audit-dlq`,
    reportWorkflow: `${prefix}-generate-sales-report`,
  };
}

export const RESOURCES = resourceNames(env.RESOURCE_PREFIX);
