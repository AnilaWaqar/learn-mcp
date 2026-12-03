// UserState: one Durable Object per signed-in person in a company (step 11).
//
// The /mcp handler stays stateless: it builds a fresh server for every
// request and remembers nothing. State that must survive between tool calls,
// and must be exact, lives here instead: a draft order built over several
// messages (prompt 4) and a per-user rate limit (prompt 5).
//
// Why a Durable Object: every request for one name reaches the SAME object,
// which runs in one place and handles one thing at a time. While it waits on
// its own storage, other requests wait too (the "input gate"), so two calls at
// the same moment can't both read an old value. Workers KV can be a minute
// out of date, and Neon is the business database, not a place for drafts and
// counters (AGENTS.md, "Pick the store or runtime by the job").
//
// The object can be put to sleep (hibernated or evicted) whenever it has no
// requests, and then everything in its memory is gone. So nothing is kept in
// class fields: all state is in its SQLite storage, which stays.
import { DurableObject } from "cloudflare:workers";
import { tenantObjectName, type TenantContext } from "./tenant";

// Who the object belongs to: the company and the person, both from the
// verified token (src/tenant.ts). Never from tool input.
export interface Owner {
  orgId: string;
  userId: string;
}

// What a method returns when the caller isn't the object's owner. With names
// built by tenantObjectName that can't happen; this is the second lock on the
// door, in case a name is ever built some other way. It's a result, not a
// thrown error, so it crosses RPC cleanly and the tool can turn it into a
// clear message.
export const NOT_YOUR_STATE = { ok: false, error: "not_your_state" } as const;
export type NotYourState = typeof NOT_YOUR_STATE;

// The same limits as create_order, so a draft that fits here always fits the
// order it becomes.
export const MAX_DRAFT_LINES = 20;
export const MAX_LINE_QUANTITY = 1000;
// How long a submit may take before another submit is allowed. Long enough for
// one Neon transaction; short enough that a submit that died halfway doesn't
// lock the draft for long.
export const SUBMIT_LEASE_MS = 60_000;
// A draft nobody has touched for this long is cleared by the object's alarm
// (prompt 6): a rep who started an order yesterday and never came back.
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

// The per-user rate limit (prompt 5): at most this many write-tool calls in
// any 60 seconds, per person per company. Reads aren't limited.
export const WRITE_LIMIT = 20;
export const WRITE_WINDOW_MS = 60_000;

export type WriteSlot =
  | { ok: true; remaining: number } // allowed, and counted
  | { ok: false; error: "rate_limited"; retryAfterSeconds: number } // not allowed, not counted
  | NotYourState;

export interface DraftLine {
  product: string; // the product's name as the catalog spells it
  quantity: number;
}

export interface Draft {
  customerEmail: string | null;
  customerName: string | null;
  lines: DraftLine[]; // in the order they were first added
  updatedAt: number | null; // ms since 1970; null when there's no draft
  lastOrderId: string | null; // the order the last submitted draft became
}

// Why a draft change was refused. Each one is a plain result (not a thrown
// error), so it crosses RPC cleanly and the tool turns it into a message the
// model can act on.
export type DraftRefusal =
  | NotYourState
  | { ok: false; error: "no_customer" } // the first line needs a customer
  | { ok: false; error: "different_customer"; customerEmail: string } // the draft is for someone else
  | { ok: false; error: "too_many_lines" }
  | { ok: false; error: "quantity_too_large"; quantity: number } // what the line would add up to
  | { ok: false; error: "submitting" } // a submit is in progress
  | { ok: false; error: "empty"; lastOrderId: string | null }; // nothing to submit

export class UserState extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // SQLite storage (the only kind the Free plan allows). `sql.exec` is
    // synchronous, so the table exists before any method runs.
    // One row: whose object this is, written the first time it's used.
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS owner (
        id         INTEGER PRIMARY KEY CHECK (id = 1),
        org_id     TEXT NOT NULL,
        user_id    TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )`);
    // The draft order (prompt 4). One row for who it's for and its state...
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS draft (
        id               INTEGER PRIMARY KEY CHECK (id = 1),
        customer_email   TEXT,
        customer_name    TEXT,
        updated_at       INTEGER,
        submit_token     TEXT,     -- set while a submit is in progress
        submitting_until INTEGER,  -- when that submit's lease runs out
        last_order_id    TEXT      -- what the last submitted draft became
      )`);
    // ...and one row per product, keyed by its lower-case name so the same
    // product is never in the draft twice.
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS draft_lines (
        product_key TEXT PRIMARY KEY,
        product     TEXT NOT NULL,
        quantity    INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND ${MAX_LINE_QUANTITY}),
        position    INTEGER NOT NULL
      )`);
    ctx.storage.sql.exec("INSERT OR IGNORE INTO draft (id) VALUES (1)");
    // The rate limit (prompt 5): one row per write-tool call in the last
    // minute, with when it happened. Older rows are deleted as we go.
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS write_calls (at INTEGER NOT NULL)");
  }

  // Every public method starts here. The first caller becomes the owner; any
  // later caller must be that same company and person. All synchronous (no
  // await), so two first calls at the same moment can't both claim it.
  // Returns false (and changes nothing) for anyone else.
  private isOwner(owner: Owner): boolean {
    if (!owner.orgId || !owner.userId) return false;
    const row = this.ctx.storage.sql
      .exec<{ org_id: string; user_id: string }>("SELECT org_id, user_id FROM owner WHERE id = 1")
      .toArray()[0];
    if (!row) {
      this.ctx.storage.sql.exec(
        "INSERT INTO owner (id, org_id, user_id, created_at) VALUES (1, ?, ?, ?)",
        owner.orgId,
        owner.userId,
        Date.now(),
      );
      return true;
    }
    return row.org_id === owner.orgId && row.user_id === owner.userId;
  }

  // Whose object this is (for tests and the dashboard check in prompt 7).
  // Public methods are called over RPC: `await stub.whoseState(owner)`.
  whoseState(owner: Owner): { ok: true; owner: Owner; createdAt: number } | NotYourState {
    if (!this.isOwner(owner)) return NOT_YOUR_STATE;
    const row = this.ctx.storage.sql
      .exec<{ org_id: string; user_id: string; created_at: number }>(
        "SELECT org_id, user_id, created_at FROM owner WHERE id = 1",
      )
      .one();
    return { ok: true, owner: { orgId: row.org_id, userId: row.user_id }, createdAt: row.created_at };
  }

  // ---------------------------------------------------------------------------
  // The rate limit (prompt 5)
  //
  // A sliding window: a write is allowed if fewer than WRITE_LIMIT writes
  // happened in the last WRITE_WINDOW_MS. Checking and counting are ONE
  // synchronous step (no await in between), and the object handles one call
  // at a time, so 25 calls arriving at the same moment get exactly 20 yeses.
  // Two Workers in two places can't both slip past, because there is only one
  // object per person: that's what makes it exact, unlike Cloudflare's
  // built-in rate-limiting binding, which counts per location.
  takeWriteSlot(owner: Owner): WriteSlot {
    if (!this.isOwner(owner)) return NOT_YOUR_STATE;
    const now = Date.now();
    const windowStart = now - WRITE_WINDOW_MS;
    this.ctx.storage.sql.exec("DELETE FROM write_calls WHERE at <= ?", windowStart);
    const { used, oldest } = this.ctx.storage.sql
      .exec<{ used: number; oldest: number | null }>("SELECT count(*) AS used, min(at) AS oldest FROM write_calls")
      .one();
    if (used >= WRITE_LIMIT) {
      // The oldest call leaves the window first; then there's room again.
      const retryAfterMs = (oldest ?? now) + WRITE_WINDOW_MS - now;
      return { ok: false, error: "rate_limited", retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)) };
    }
    this.ctx.storage.sql.exec("INSERT INTO write_calls (at) VALUES (?)", now);
    return { ok: true, remaining: WRITE_LIMIT - used - 1 };
  }

  // ---------------------------------------------------------------------------
  // The draft order (prompt 4)
  //
  // Every method below is synchronous: no await between reading the draft and
  // writing it. So each one runs as a single step, and two calls at the same
  // moment take turns; neither can work from a draft the other is changing.
  // The tool checks the customer and product against Neon BEFORE calling here,
  // and passes the names as the catalog spells them.

  private readDraft(): Draft {
    const row = this.ctx.storage.sql
      .exec<{
        customer_email: string | null;
        customer_name: string | null;
        updated_at: number | null;
        last_order_id: string | null;
      }>("SELECT customer_email, customer_name, updated_at, last_order_id FROM draft WHERE id = 1")
      .one();
    const lines = this.ctx.storage.sql
      .exec<{ product: string; quantity: number }>("SELECT product, quantity FROM draft_lines ORDER BY position")
      .toArray()
      .map(({ product, quantity }) => ({ product, quantity }));
    return {
      customerEmail: row.customer_email,
      customerName: row.customer_name,
      lines,
      updatedAt: row.updated_at,
      lastOrderId: row.last_order_id,
    };
  }

  // A submit is in progress until its lease runs out.
  private isSubmitting(now: number): boolean {
    const row = this.ctx.storage.sql
      .exec<{ submitting_until: number | null }>("SELECT submitting_until FROM draft WHERE id = 1")
      .one();
    return row.submitting_until !== null && row.submitting_until > now;
  }

  getDraft(owner: Owner): { ok: true; draft: Draft } | NotYourState {
    if (!this.isOwner(owner)) return NOT_YOUR_STATE;
    return { ok: true, draft: this.readDraft() };
  }

  // Adds `quantity` of a product. If the product is already in the draft, the
  // quantities add up; nothing already in the draft is ever replaced (to
  // start over, clear the draft). The customer is set by the first line and
  // can't change while the draft has lines.
  async addLine(
    owner: Owner,
    line: { customer: { email: string; name: string } | null; product: string; quantity: number },
  ): Promise<{ ok: true; draft: Draft } | DraftRefusal> {
    if (!this.isOwner(owner)) return NOT_YOUR_STATE;
    const now = Date.now();
    if (this.isSubmitting(now)) return { ok: false, error: "submitting" };

    const draft = this.readDraft();
    const customer = line.customer;
    if (draft.lines.length > 0 && draft.customerEmail) {
      if (customer && customer.email.toLowerCase() !== draft.customerEmail.toLowerCase()) {
        return { ok: false, error: "different_customer", customerEmail: draft.customerEmail };
      }
    } else if (!customer) {
      return { ok: false, error: "no_customer" };
    }

    const key = line.product.toLowerCase();
    const existing = draft.lines.find((l) => l.product.toLowerCase() === key);
    const quantity = (existing?.quantity ?? 0) + line.quantity;
    if (quantity > MAX_LINE_QUANTITY) return { ok: false, error: "quantity_too_large", quantity };
    if (!existing && draft.lines.length >= MAX_DRAFT_LINES) return { ok: false, error: "too_many_lines" };

    // Several writes with no await between them: saved together.
    if (customer && draft.lines.length === 0) {
      this.ctx.storage.sql.exec(
        "UPDATE draft SET customer_email = ?, customer_name = ? WHERE id = 1",
        customer.email,
        customer.name,
      );
    }
    if (existing) {
      this.ctx.storage.sql.exec("UPDATE draft_lines SET quantity = ? WHERE product_key = ?", quantity, key);
    } else {
      this.ctx.storage.sql.exec(
        "INSERT INTO draft_lines (product_key, product, quantity, position) VALUES (?, ?, ?, ?)",
        key,
        line.product,
        quantity,
        draft.lines.length,
      );
    }
    this.ctx.storage.sql.exec("UPDATE draft SET updated_at = ? WHERE id = 1", now);
    const updated = this.readDraft();
    // The clean-up alarm (prompt 6): 24 hours after this change. An object
    // has one alarm, and setting it replaces the old one, so every change
    // pushes the clean-up back. This is the only await, and it comes after
    // the draft is already read, checked and written above.
    await this.ctx.storage.setAlarm(now + DRAFT_TTL_MS);
    return { ok: true, draft: updated };
  }

  // Empties the draft. Clearing an empty draft is fine (nothing happens).
  async clearDraft(owner: Owner): Promise<{ ok: true; linesRemoved: number } | DraftRefusal> {
    if (!this.isOwner(owner)) return NOT_YOUR_STATE;
    if (this.isSubmitting(Date.now())) return { ok: false, error: "submitting" };
    const linesRemoved = this.readDraft().lines.length;
    this.emptyDraft();
    // No draft, nothing to clean up: don't wake the object for nothing.
    await this.ctx.storage.deleteAlarm();
    return { ok: true, linesRemoved };
  }

  private emptyDraft(): void {
    this.ctx.storage.sql.exec("DELETE FROM draft_lines");
    this.ctx.storage.sql.exec(
      "UPDATE draft SET customer_email = NULL, customer_name = NULL, updated_at = NULL WHERE id = 1",
    );
  }

  // Submitting is three steps, because the order is written to Neon in
  // between, outside this object:
  //   1. beginSubmit: check the draft and take a lease, so a second submit at
  //      the same moment is refused instead of creating a second order, and
  //      the draft can't change while it's being saved;
  //   2. the tool creates the order in Neon;
  //   3. finishSubmit (the order was saved: empty the draft, remember the
  //      order number) or abortSubmit (it wasn't: keep the draft, drop the
  //      lease).
  beginSubmit(owner: Owner): { ok: true; draft: Draft; token: string } | DraftRefusal {
    if (!this.isOwner(owner)) return NOT_YOUR_STATE;
    const now = Date.now();
    if (this.isSubmitting(now)) return { ok: false, error: "submitting" };
    const draft = this.readDraft();
    if (draft.lines.length === 0) return { ok: false, error: "empty", lastOrderId: draft.lastOrderId };
    if (!draft.customerEmail) return { ok: false, error: "no_customer" };
    const token = crypto.randomUUID();
    this.ctx.storage.sql.exec(
      "UPDATE draft SET submit_token = ?, submitting_until = ? WHERE id = 1",
      token,
      now + SUBMIT_LEASE_MS,
    );
    return { ok: true, draft, token };
  }

  // Only the submit holding the lease may finish it.
  private holdsLease(token: string): boolean {
    const row = this.ctx.storage.sql
      .exec<{ submit_token: string | null }>("SELECT submit_token FROM draft WHERE id = 1")
      .one();
    return row.submit_token !== null && row.submit_token === token;
  }

  // The order is saved in Neon: only now is the draft emptied.
  async finishSubmit(
    owner: Owner,
    token: string,
    orderId: string,
  ): Promise<{ ok: true } | NotYourState | { ok: false; error: "lease_lost" }> {
    if (!this.isOwner(owner)) return NOT_YOUR_STATE;
    if (!this.holdsLease(token)) return { ok: false, error: "lease_lost" };
    this.emptyDraft();
    this.ctx.storage.sql.exec(
      "UPDATE draft SET submit_token = NULL, submitting_until = NULL, last_order_id = ? WHERE id = 1",
      orderId,
    );
    await this.ctx.storage.deleteAlarm();
    return { ok: true };
  }

  // The order was NOT saved: keep the draft so the user can fix it or retry.
  abortSubmit(owner: Owner, token: string): { ok: true } | NotYourState {
    if (!this.isOwner(owner)) return NOT_YOUR_STATE;
    if (this.holdsLease(token)) {
      this.ctx.storage.sql.exec("UPDATE draft SET submit_token = NULL, submitting_until = NULL WHERE id = 1");
    }
    return { ok: true };
  }

  // ---------------------------------------------------------------------------
  // The clean-up alarm (prompt 6)
  //
  // The runtime calls this when the alarm set in addLine is due, even if no
  // request has come for a day: the object may have been asleep (hibernated or
  // evicted, its memory gone) and is woken, constructor first, just for this.
  // It's a system call, not a user's, so there's no owner to check; it only
  // ever touches this object's own storage.
  //
  // If it throws, the runtime retries it (up to 6 times, backing off from 2
  // seconds). Everything here is local SQLite work, so that's unlikely.
  async alarm(): Promise<void> {
    const now = Date.now();
    // Rate-limit rows older than the window are no use to anyone.
    this.ctx.storage.sql.exec("DELETE FROM write_calls WHERE at <= ?", now - WRITE_WINDOW_MS);

    const draft = this.readDraft();
    if (draft.lines.length === 0 || draft.updatedAt === null) return; // nothing to clean up

    // A submit in progress: never pull the draft out from under it. Look
    // again once its lease has run out.
    if (this.isSubmitting(now)) {
      await this.ctx.storage.setAlarm(now + SUBMIT_LEASE_MS);
      return;
    }

    // Changed since the alarm was set (each change moves the alarm, but check
    // anyway): not stale yet, so wait until it really is.
    const staleAt = draft.updatedAt + DRAFT_TTL_MS;
    if (staleAt > now) {
      await this.ctx.storage.setAlarm(staleAt);
      return;
    }

    // Untouched for 24 hours: clear it. No new alarm, so the object goes back
    // to sleep and isn't woken again until its owner next calls a tool.
    this.emptyDraft();
  }
}

// The ONLY way the tools reach a UserState. The name comes from the verified
// tenant through the step 7 helper (org:<orgId>:user:<userId>), so:
// - two people never share an object, and the same user ID in two companies
//   gets two objects;
// - no tool input can choose the object, because no tool takes a name, a
//   company or a user ID.
// The returned handle passes the same owner on every call, so the object can
// check it.
export function userStateFor(namespace: DurableObjectNamespace<UserState>, tenant: Pick<TenantContext, "orgId" | "userId">) {
  const owner: Owner = { orgId: tenant.orgId, userId: tenant.userId };
  const stub = namespace.getByName(tenantObjectName(tenant));
  return {
    whoseState: () => stub.whoseState(owner),
    takeWriteSlot: () => stub.takeWriteSlot(owner),
    getDraft: () => stub.getDraft(owner),
    addLine: (line: { customer: { email: string; name: string } | null; product: string; quantity: number }) =>
      stub.addLine(owner, line),
    clearDraft: () => stub.clearDraft(owner),
    beginSubmit: () => stub.beginSubmit(owner),
    finishSubmit: (token: string, orderId: string) => stub.finishSubmit(owner, token, orderId),
    abortSubmit: (token: string) => stub.abortSubmit(owner, token),
  };
}

export type UserStateHandle = ReturnType<typeof userStateFor>;
