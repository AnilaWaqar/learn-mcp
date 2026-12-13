// The bulk import tools (step 12): bulk_import_orders is the queue's
// producer, get_import_status reads the progress back. The work itself runs
// later, in the Worker's queue consumer (src/imports.ts).
import type { CompanyUsageHandle } from "./user-state";
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { forbidden } from "./company-tools";
import { confirmationTokenInput, type Confirmer } from "./confirm";
import { safeErrorFields, toolError, withDatabase } from "./errors";
import { span } from "./observability";
import {
  CSV_COLUMNS,
  FAILURES_SHOWN,
  IMPORT_QUEUE,
  importStatus,
  MAX_CSV_CHARS,
  MAX_IMPORT_ROWS,
  parseOrdersCsv,
  findImport,
  recordImport,
  refuseImport,
  ROWS_PER_MESSAGE,
  toMessages,
  type ImportMessage,
} from "./imports";
import { tenantEnvelope, type TenantContext } from "./tenant";
import type { TenantRunner } from "./tenant-db";

const HEADER = CSV_COLUMNS.join(",");

const statusSchema = z.object({
  import_id: z.string(),
  status: z.enum(["queued", "running", "finished", "refused"]),
  finished: z.boolean(),
  total_rows: z.number(),
  done: z.number(),
  failed: z.number(),
  pending: z.number(),
  refused_reason: z.string().nullable(),
  failures: z.array(z.object({ row: z.number(), reason: z.string() })),
  failure_reasons: z.array(z.object({ reason: z.string(), rows: z.number() })),
});

export function registerImportTools(
  server: McpServer,
  inTenant: TenantRunner,
  tenant: TenantContext,
  queue: Queue<ImportMessage>,
  confirm: Confirmer,
  usage: CompanyUsageHandle,
): void {
  server.registerTool(
    "bulk_import_orders",
    {
      title: "Import past orders from a CSV",
      description:
        "Import many past orders at once from CSV text, in the background. The first line must be the header " +
        `"${HEADER}"; each following line is ONE order of ONE product, e.g. ` +
        '"sara.malik@example.com,Desk lamp,2,2025-03-14". Customers and products must already exist (exact names; ' +
        "get_sales_summary lists them), quantity is 1 to 1000, and order_date is YYYY-MM-DD and not in the future. " +
        `At most ${MAX_IMPORT_ROWS} rows and ${MAX_CSV_CHARS} characters per call; split bigger files. ` +
        "It answers at once with an import_id while the rows are written in the background: then call " +
        "get_import_status with that id to see progress and which rows failed and why. Bad rows don't stop the " +
        "others. Only company admins can import. Imported orders can't be removed, so it asks the user to confirm " +
        "first (they type the number of rows); a client without forms gets a confirmation_token instead, and the " +
        "import starts only on the second call. Each confirmed call starts a NEW import, so never confirm the same " +
        "CSV twice; if unsure whether it started, ask the user or check get_import_status. For one new order, use " +
        "create_order instead.",
      inputSchema: z.strictObject({
        csv: z
          .string({ error: "csv must be the CSV file's text." })
          .min(1, "csv can't be empty.")
          .max(MAX_CSV_CHARS, `csv can be at most ${MAX_CSV_CHARS} characters. Split the file into smaller imports.`)
          .describe(`The CSV text, header first: ${HEADER}`),
        confirmation_token: confirmationTokenInput,
      }),
      outputSchema: z.object({
        import_id: z.string(),
        status: z.literal("queued"),
        total_rows: z.number(),
        batches: z.number(),
      }),
      annotations: {
        title: "Import past orders from a CSV",
        readOnlyHint: false,
        // It only adds orders, but they can't be taken back: confirmed first.
        destructiveHint: false,
        // Not idempotent: the same CSV twice is imported twice.
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ csv, confirmation_token }, ctx) => {
      // Checked here for a fast, clear answer, and checked AGAIN by the
      // consumer before every batch: the role may change while it runs.
      if (tenant.role !== "admin") return forbidden("import orders");
      const parsed = parseOrdersCsv(csv);
      if (!parsed.ok) return toolError(parsed.message);

      // Importing is not idempotent, so the confirmation carries a one-time
      // id (its nonce) that becomes the import_id: the same confirmation sent
      // twice finds its import already there and imports nothing more.
      const rows = parsed.rows.length;
      const gate = await confirm.gate(
        ctx,
        {
          tool: "bulk_import_orders",
          args: { csv },
          what:
            `Import ${rows} past order(s) into your company's sales records. Imported orders can't be removed ` +
            "afterwards, and they count in every report and summary.",
          word: String(rows),
          wordLabel: "the number of rows",
          wantsNonce: true,
        },
        confirmation_token,
      );
      if (!gate.ok) return gate.result;
      const importId = gate.nonce ?? crypto.randomUUID();
      const envelope = tenantEnvelope(tenant);
      const recorded = await withDatabase("bulk_import_orders", "Nothing was imported. Try again in a minute.", () =>
        inTenant(async (tx) => {
          if (await findImport(tx, tenant.orgId, importId)) {
            return toolError(
              `This confirmation was already used: it started import ${importId}. Nothing more was imported. ` +
                "Check it with get_import_status.",
            );
          }
          await recordImport(tx, tenant.orgId, envelope, importId, rows);
        }),
      );
      // withDatabase returns nothing on success, or the error to show.
      if (recorded !== undefined) return recorded;

      // Step 20: the plan it starts on, so the consumer can stop it if the
      // company cancels while it's queued.
      const snap = await usage.snapshot().catch(() => null);
      const messages = toMessages(envelope, importId, parsed.rows, snap?.ok ? snap.usage.plan : undefined);
      try {
        // At most 500 rows / 50 = 10 messages: one sendBatch (limit 100).
        await span("queue.sendBatch", { queue: IMPORT_QUEUE, messages: messages.length }, () =>
          queue.sendBatch(messages.map((body) => ({ body }))),
        );
      } catch (error) {
        console.error("bulk_import_orders: couldn't queue the rows", { requestId: tenant.requestId, ...safeErrorFields(error) });
        await inTenant((tx) => refuseImport(tx, tenant.orgId, importId, "the rows couldn't be queued")).catch(() => {});
        return toolError("The import couldn't be queued, so nothing was imported. Try again in a minute.", "queue");
      }

      const result = { import_id: importId, status: "queued" as const, total_rows: parsed.rows.length, batches: messages.length };
      const text =
        `Import ${importId} started: ${result.total_rows} rows in ${result.batches} batch(es) of up to ${ROWS_PER_MESSAGE}, ` +
        "being written in the background. Call get_import_status with this import_id to see progress and any failed rows.";
      return { content: [{ type: "text" as const, text }], structuredContent: result };
    },
  );

  server.registerTool(
    "get_import_status",
    {
      title: "Check a bulk import",
      description:
        "Show the progress of a bulk order import you started with bulk_import_orders: rows done, rows failed, rows " +
        `still waiting, whether it has finished, and the first ${FAILURES_SHOWN} failed rows with the reason for each ` +
        "(plus a count per reason). If it isn't finished, wait a few seconds and call it again. Failed rows can be " +
        "fixed and imported again as a new CSV. You only see imports you started yourself, in your own company. " +
        "It needs the import_id from this conversation. Without one ('did my import finish?'), call show_dashboard " +
        "with an imports panel, which lists your latest imports and their status; don't look for an id elsewhere.",
      inputSchema: z.strictObject({
        import_id: z
          .uuid({ error: "import_id must be the id bulk_import_orders returned, e.g. 3f2b8c1e-...." })
          .max(36, "import_id must be the id bulk_import_orders returned, e.g. 3f2b8c1e-....")
          .describe("The import_id that bulk_import_orders returned."),
      }),
      outputSchema: statusSchema,
      annotations: { title: "Check a bulk import", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ import_id }) => {
      const status = await withDatabase("get_import_status", "Try again in a minute.", () =>
        inTenant((tx) => importStatus(tx, tenant.orgId, tenant.userId, import_id)),
      );
      if (status === null) {
        return toolError(
          `No import ${import_id} that you started in this company. Check the id that bulk_import_orders returned.`,
          "not_found",
        );
      }
      if ("isError" in status) return status;

      const lines = [
        `Import ${status.import_id}: ${status.status}${status.finished ? " (finished)" : ""}. ` +
          `${status.done} of ${status.total_rows} rows imported, ${status.failed} failed, ${status.pending} still waiting.`,
      ];
      if (status.refused_reason) lines.push(`Stopped because ${status.refused_reason}.`);
      if (status.failures.length > 0) {
        lines.push(`Failed rows${status.failed > status.failures.length ? ` (first ${status.failures.length} of ${status.failed})` : ""}:`);
        for (const failure of status.failures) lines.push(`- row ${failure.row}: ${failure.reason}`);
      }
      if (!status.finished) lines.push("Not finished yet: check again in a few seconds.");
      return { content: [{ type: "text" as const, text: lines.join("\n") }], structuredContent: { ...status } };
    },
  );
}
