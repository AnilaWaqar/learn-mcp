import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { confirmationTokenInput, type Confirmer } from "./confirm";
import { safeErrorFields, toolError } from "./errors";
import { OrderRejected, createOrder, findCustomer, productPrices, type CreatedOrder } from "./sales";
import { announceEvents } from "./event-delivery";
import { tenantEnvelope, type TenantContext } from "./tenant";
import type { TenantRunner } from "./tenant-db";
import { MAX_DRAFT_LINES, MAX_LINE_QUANTITY, type Draft, type DraftRefusal, type UserStateHandle } from "./user-state";

// The draft order tools (step 11): a rep builds an order over several
// messages ("add 2 desk lamps for Sara", later "and 5 staplers"), looks at it,
// and submits it when it's ready.
//
// Where things live:
// - the draft: in the caller's own UserState Durable Object (src/user-state.ts),
//   named from the verified company and user, so it survives between messages
//   and no one else can see it. The /mcp handler itself stays stateless.
// - the customers, products, prices and the finished order: in Neon, the
//   business database, through the same tenant runner as every other tool.
//
// None of these tools takes a company, a user or a draft ID: there is one
// draft per person per company, found from the token.

// A draft line as the tools show it: priced at today's list price. The price
// can change before the draft is submitted; the order copies the price at the
// moment it's created, like create_order.
const pricedLine = z.object({
  product: z.string(),
  quantity: z.number(),
  unit_price: z.number().nullable(), // null: the product is no longer in the catalog
  line_total: z.number().nullable(),
});

const draftShape = z.object({
  customer_email: z.string().nullable(),
  customer: z.string().nullable(),
  lines: z.array(pricedLine),
  line_count: z.number(),
  estimated_total: z.number(),
  // The order the last submitted draft became, so "did it go through?" has an
  // answer even after the draft is emptied.
  last_submitted_order: z.string().nullable(),
});
type DraftView = z.infer<typeof draftShape>;

const MONEY = (value: number) => Math.round(value * 100) / 100;

// The draft with today's prices, from one read-only query.
async function priceDraft(inTenant: TenantRunner, orgId: string, draft: Draft): Promise<DraftView> {
  const prices = await inTenant((tx) => productPrices(tx, orgId, draft.lines.map((line) => line.product)));
  const lines = draft.lines.map(({ product, quantity }) => {
    const price = prices.get(product.toLowerCase())?.price ?? null;
    return { product, quantity, unit_price: price, line_total: price === null ? null : MONEY(price * quantity) };
  });
  return {
    customer_email: draft.customerEmail,
    customer: draft.customerName,
    lines,
    line_count: lines.length,
    estimated_total: MONEY(lines.reduce((sum, line) => sum + (line.line_total ?? 0), 0)),
    last_submitted_order: draft.lastOrderId,
  };
}

function describeDraft(view: DraftView, pricesAvailable: boolean): string {
  if (view.line_count === 0) {
    return view.last_submitted_order
      ? `Your draft is empty. The last draft you submitted became order ${view.last_submitted_order}.`
      : "Your draft is empty.";
  }
  if (!pricesAvailable) {
    return (
      `Draft order for ${view.customer} (${view.customer_email}), ${view.line_count} line(s):\n` +
      view.lines.map((line) => `- ${line.quantity} × ${line.product}`).join("\n")
    );
  }
  const lines = view.lines.map((line) =>
    line.unit_price === null
      ? `- ${line.quantity} × ${line.product} (no longer in the catalog: clear the draft and add the lines again without it)`
      : `- ${line.quantity} × ${line.product} at ${line.unit_price} = ${line.line_total}`,
  );
  return (
    `Draft order for ${view.customer} (${view.customer_email}), ${view.line_count} line(s), ` +
    `estimated total ${view.estimated_total} at today's prices:\n${lines.join("\n")}`
  );
}

// A refusal from the Durable Object as a tool error. A draft rule saying no
// is "refused"; a state that couldn't be opened is "state" (for the logs).
function draftRefusal(refusal: DraftRefusal) {
  return toolError(refusalText(refusal), refusal.error === "not_your_state" ? "state" : "refused");
}

// Turns a refusal from the Durable Object into a message that says what to do.
function refusalText(refusal: DraftRefusal): string {
  switch (refusal.error) {
    case "not_your_state":
      return "Your saved draft couldn't be opened for this sign-in. Sign in again, then retry.";
    case "no_customer":
      return "The draft has no customer yet. Call add_to_draft again with customer_email set to the customer's email.";
    case "different_customer":
      return (
        `This draft is for ${refusal.customerEmail}, and a draft is for one customer. Submit it (submit_draft) or ` +
        "clear it (clear_draft) first, then start a new draft for the other customer."
      );
    case "too_many_lines":
      return `A draft can have at most ${MAX_DRAFT_LINES} products. Submit this one, then start another draft for the rest.`;
    case "quantity_too_large":
      return (
        `That would make ${refusal.quantity} of this product, and a line can have at most ${MAX_LINE_QUANTITY}. ` +
        "Ask the user to confirm and split the order."
      );
    case "submitting":
      return "This draft is being submitted right now. Wait a few seconds, then call view_draft to see whether it became an order.";
    case "empty":
      return refusal.lastOrderId
        ? `There's nothing to submit: the draft is empty. The last draft you submitted became order ${refusal.lastOrderId}; don't submit again.`
        : "There's nothing to submit: the draft is empty. Add lines with add_to_draft first.";
  }
}

const DATABASE_DOWN = "The database couldn't be reached right now. Try again in a moment.";

export function registerDraftTools(
  server: McpServer,
  inTenant: TenantRunner,
  tenant: TenantContext,
  state: UserStateHandle,
  confirm: Confirmer,
): void {
  // -------------------------------------------------------------------------
  server.registerTool(
    "add_to_draft",
    {
      title: "Add to my draft order",
      description:
        "Add a product to the user's draft order, which is kept between messages until they submit it. Use this " +
        "when the user builds an order over several messages ('start an order for sara.malik@example.com: 2 desk " +
        "lamps', then later 'add 5 staplers'). Each call adds ONE product: call it once per product. If the product " +
        "is already in the draft, the quantities add up. The first line needs customer_email; after that it can be " +
        "left out, and a draft is always for one customer. Returns the whole draft with today's prices. Nothing is " +
        "ordered until submit_draft. For an order the user gives in full in one message, use create_order instead.",
      inputSchema: z.strictObject({
        customer_email: z
          .email({ error: "customer_email must be the customer's email address, e.g. sara.malik@example.com." })
          .max(254, "customer_email can be at most 254 characters.")
          .optional()
          .describe("The existing customer the order is for, by email. Needed for the first line only."),
        product: z
          .string({ error: "product must be the product's name, as text." })
          .trim()
          .min(1, "A product name can't be empty.")
          .max(120, "A product name can be at most 120 characters.")
          .describe("The product's exact name (case doesn't matter), e.g. 'Desk lamp'."),
        quantity: z
          .number({ error: `quantity must be a whole number from 1 to ${MAX_LINE_QUANTITY}.` })
          .int(`quantity must be a whole number from 1 to ${MAX_LINE_QUANTITY}.`)
          .min(1, "quantity must be at least 1.")
          .max(MAX_LINE_QUANTITY, `quantity can be at most ${MAX_LINE_QUANTITY}.`)
          .describe(`How many to add, 1 to ${MAX_LINE_QUANTITY}.`),
      }),
      outputSchema: draftShape,
      annotations: {
        title: "Add to my draft order",
        readOnlyHint: false,
        // It only adds to the user's own draft; nothing is replaced or removed.
        destructiveHint: false,
        // Not idempotent: calling it twice adds the quantity twice.
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ customer_email, product, quantity }) => {
      // 1. Check the customer and product exist in the caller's company, and
      //    take their names as the catalog spells them. Read-only.
      let checked: { customer: { email: string; name: string } | null; product: string };
      try {
        checked = await inTenant(async (tx) => {
          const customer = customer_email ? await findCustomer(tx, tenant.orgId, customer_email) : null;
          if (customer_email && !customer) {
            throw new OrderRejected(
              `No customer with the email ${customer_email}. Check the spelling, or use get_sales_summary ` +
                "grouped by customer to see your customers' emails.",
            );
          }
          const found = (await productPrices(tx, tenant.orgId, [product])).get(product.toLowerCase());
          if (!found) {
            throw new OrderRejected(
              `No product named "${product}". Use the exact product name; get_sales_summary grouped by product lists them.`,
            );
          }
          return { customer, product: found.name };
        });
      } catch (error) {
        if (error instanceof OrderRejected) return toolError(`${error.message} Nothing was added to the draft.`);
        console.error("add_to_draft: database error", safeErrorFields(error));
        return toolError(`${DATABASE_DOWN} Nothing was added to the draft.`, "database");
      }

      // 2. Add it in the user's own Durable Object, which applies the draft's
      //    rules (one customer, 20 lines, 1000 a line) in one step.
      const added = await state.addLine({ customer: checked.customer, product: checked.product, quantity });
      if (!added.ok) return draftRefusal(added);

      return draftResult(added.draft, `Added ${quantity} × ${checked.product}.`);
    },
  );

  // -------------------------------------------------------------------------
  server.registerTool(
    "view_draft",
    {
      title: "View my draft order",
      description:
        "Show the user's draft order: the customer, each product and quantity, and the estimated total at today's " +
        "prices. Use it when the user asks what's in their order so far, before submit_draft, or to check whether " +
        "a submit went through (an empty draft shows the order the last one became). When the same question also " +
        "asks about imports, reports or sales ('what's in my draft, and did my import finish?'), call show_dashboard " +
        "with a draft panel plus those panels instead, so the answer is one screen. Changes nothing.",
      inputSchema: z.strictObject({}),
      outputSchema: draftShape,
      annotations: {
        title: "View my draft order",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const current = await state.getDraft();
      if (!current.ok) return draftRefusal(current);
      return draftResult(current.draft, "");
    },
  );

  // -------------------------------------------------------------------------
  server.registerTool(
    "clear_draft",
    {
      title: "Clear my draft order",
      description:
        "Throw away the user's draft order: every line and its customer. Use it only when the user asks to start " +
        "over or cancel the draft, or to change the customer. Nothing in the business records changes, but the " +
        "draft can't be brought back, so a draft with lines asks the user to confirm first (they type CLEAR); a " +
        "client without forms gets a confirmation_token instead. An empty draft is cleared at once.",
      inputSchema: z.strictObject({ confirmation_token: confirmationTokenInput }),
      outputSchema: z.object({ cleared: z.boolean(), lines_removed: z.number() }),
      annotations: {
        title: "Clear my draft order",
        readOnlyHint: false,
        // It deletes the draft, which can't be brought back.
        destructiveHint: true,
        // Clearing twice leaves the same empty draft.
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ confirmation_token }, ctx) => {
      // Ask only when there is something to lose. The confirmation covers
      // THIS draft: its last change time is in the sealed arguments, so a
      // draft that changed after the user said yes isn't cleared by that yes.
      const current = await state.getDraft();
      if (!current.ok) return draftRefusal(current);
      const { draft } = current;
      if (draft.lines.length > 0) {
        const units = draft.lines.reduce((sum, line) => sum + line.quantity, 0);
        const gate = await confirm.gate(
          ctx,
          {
            tool: "clear_draft",
            args: { draft_updated_at: draft.updatedAt },
            what:
              `Throw away your draft order${draft.customerEmail ? ` for ${draft.customerEmail}` : ""}: ` +
              `${draft.lines.length} line(s), ${units} unit(s) in all. It can't be brought back.`,
            word: "CLEAR",
            wordLabel: "the word CLEAR",
          },
          confirmation_token,
        );
        if (!gate.ok) return gate.result;
      }
      const cleared = await state.clearDraft();
      if (!cleared.ok) return draftRefusal(cleared);
      const text =
        cleared.linesRemoved === 0
          ? "The draft was already empty."
          : `Cleared the draft (${cleared.linesRemoved} line(s) removed).`;
      return {
        content: [{ type: "text" as const, text }],
        structuredContent: { cleared: true, lines_removed: cleared.linesRemoved },
      };
    },
  );

  // -------------------------------------------------------------------------
  server.registerTool(
    "submit_draft",
    {
      title: "Submit my draft order",
      description:
        "Turn the user's draft order into a real sales order, dated today, at today's list prices, then empty the " +
        "draft. Use it when the user says the draft is ready ('submit it', 'place the order'). Call it once: a " +
        "second call at the same time is refused, and after a success the draft is empty, so it can't create the " +
        "order twice; if unsure whether it went through, call view_draft. If the draft's total is at or above the " +
        "company's large-sale threshold (get_company_settings), tell the user before calling it that the company's " +
        "sign-off steps apply (they're in the company-playbook skill), and confirm they have the sign-off.",
      inputSchema: z.strictObject({}),
      outputSchema: z.object({
        order_id: z.string(),
        order_date: z.string(),
        customer: z.string(),
        email: z.string(),
        lines: z.array(
          z.object({ product: z.string(), quantity: z.number(), unit_price: z.number(), line_total: z.number() }),
        ),
        total: z.number(),
        draft_cleared: z.boolean(),
      }),
      annotations: {
        title: "Submit my draft order",
        readOnlyHint: false,
        // It adds an order. The draft it empties isn't lost: it became that order.
        destructiveHint: false,
        // Not idempotent in general: a new draft submitted later is a new order.
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async () => {
      // 1. Take the lease: the draft can't change, and no second submit can
      //    start, until this one finishes or its lease runs out.
      const begun = await state.beginSubmit();
      if (!begun.ok) return draftRefusal(begun);
      const { draft, token } = begun;

      // 2. Create the order in Neon with the existing create_order logic: one
      //    transaction, all lines or none.
      let order: CreatedOrder;
      try {
        order = await inTenant((tx) => createOrder(tx, tenant.orgId, draft.customerEmail!, draft.lines));
      } catch (error) {
        // Not saved: keep the draft and drop the lease, so the user can fix it
        // or try again.
        await state.abortSubmit(token);
        if (error instanceof OrderRejected) {
          return toolError(
            `${error.message} The order was not created, and the draft is unchanged: clear it and add the lines ` +
              "again without the problem, then submit.",
          );
        }
        console.error("submit_draft: database error", safeErrorFields(error));
        return toolError(
          "The database couldn't create the order right now, and nothing was saved. The draft is unchanged; " +
            "try submit_draft again in a moment.",
          "database",
        );
      }

      // The order and its events (step 15) are committed: tell the events queue.
      await announceEvents(env.EVENTS, tenantEnvelope(tenant));

      // 3. The order is saved: only now is the draft emptied.
      const finished = await state.finishSubmit(token, order.order_id);
      if (!finished.ok) {
        // Very unlikely (the lease ran out mid-submit). The order exists;
        // say so plainly, so it isn't submitted again.
        console.error("submit_draft: draft not cleared after the order was saved", { error: finished.error });
      }
      const text =
        `Submitted the draft as order ${order.order_id} for ${order.customer} on ${order.order_date}, total ${order.total}:\n` +
        order.lines.map((l) => `- ${l.quantity} × ${l.product} at ${l.unit_price} = ${l.line_total}`).join("\n") +
        (finished.ok
          ? "\nThe draft is now empty."
          : "\nThe order is saved, but the draft couldn't be emptied: clear it with clear_draft, and don't submit it again.");
      return {
        content: [{ type: "text" as const, text }],
        structuredContent: { ...order, draft_cleared: finished.ok },
      };
    },
  );

  // The draft, priced, as a tool result. If Neon can't price it right now,
  // the draft is still shown (it lives in the Durable Object), without prices.
  async function draftResult(draft: Draft, prefix: string) {
    let view: DraftView;
    let pricesAvailable = true;
    try {
      view = await priceDraft(inTenant, tenant.orgId, draft);
    } catch (error) {
      console.error("draft pricing: database error", safeErrorFields(error));
      view = {
        customer_email: draft.customerEmail,
        customer: draft.customerName,
        lines: draft.lines.map((line) => ({ ...line, unit_price: null, line_total: null })),
        line_count: draft.lines.length,
        estimated_total: 0,
        last_submitted_order: draft.lastOrderId,
      };
      pricesAvailable = false;
      prefix = `${prefix} (Prices are unavailable right now.)`.trim();
    }
    const text = [prefix, describeDraft(view, pricesAvailable)].filter(Boolean).join("\n");
    return { content: [{ type: "text" as const, text }], structuredContent: view };
  }
}
