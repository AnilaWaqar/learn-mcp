// The transactional outbox (step 15, migration 0016): writing events in the
// same transaction as the change that caused them, and reading them back for
// delivery, events/poll and list_recent_events.
//
// Every function takes a Tx from the tenant router, so row-level security
// keeps it to one company, in the shared or a dedicated database alike.
import type { Tx } from "./db";
import {
  EVENT_NAMES,
  ORDER_CREATED,
  orderCreatedData,
  orderCreatedEventId,
  THRESHOLD_REACHED,
  thresholdEventId,
  thresholdReachedData,
  type EventName,
  type EventOccurrence,
} from "./events";

// ---------------------------------------------------------------------------
// Writing (inside createOrder's transaction)

export interface OrderForEvents {
  order_id: string;
  order_date: string; // YYYY-MM-DD
  customer: string;
  total: number;
}

// Writes order.created for a new order and, if this order took the month to
// the company's monthly sales target, sales.threshold_reached. Called by
// createOrder (src/sales.ts) as its last step, so the three ways an order is
// made (create_order, submit_draft and a bulk import) all write their events,
// and nothing is written if the order rolls back.
//
// The caller already holds the company's order lock (pg_advisory_xact_lock on
// orders:<orgId>), so picking the next org_seq can't race, and events commit
// in org_seq order.
export async function writeOrderEvents(tx: Tx, orgId: string, order: OrderForEvents): Promise<string[]> {
  const [settings] = await tx<{ currency: string; monthly_sales_target: number | null }[]>`
    SELECT currency, monthly_sales_target::float8 AS monthly_sales_target
    FROM public.company_settings
    WHERE org_id = ${orgId}`;
  const currency = settings?.currency ?? null;
  const written: string[] = [];

  const orderEventId = orderCreatedEventId(order.order_id);
  if (await insertEvent(tx, orgId, orderEventId, ORDER_CREATED, orderCreatedData({ ...order, currency }))) {
    written.push(orderEventId);
  }

  const target = settings?.monthly_sales_target ?? null;
  if (target !== null && currency !== null) {
    const month = order.order_date.slice(0, 7);
    // The month's total, this order included (it's in the same transaction).
    const [row] = await tx<{ total: number }[]>`
      SELECT coalesce(sum(round(oi.quantity * oi.unit_price, 2)), 0)::float8 AS total
      FROM public.orders AS o
      JOIN public.order_items AS oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = ${orgId}
        AND o.order_date >= ${`${month}-01`}::date
        AND o.order_date < (${`${month}-01`}::date + interval '1 month')`;
    const total = Math.round((row?.total ?? 0) * 100) / 100;
    if (total >= target) {
      // The same id for every later order this month: ON CONFLICT keeps only
      // the first, so the event fires once per month and target.
      const id = thresholdEventId(month, target);
      if (await insertEvent(tx, orgId, id, THRESHOLD_REACHED, thresholdReachedData(month, target, total, currency))) {
        written.push(id);
      }
    }
  }
  return written;
}

// Inserts one event with the company's next number. Returns false if an event
// with the same id already exists (nothing is written).
async function insertEvent(tx: Tx, orgId: string, eventId: string, name: EventName, data: object): Promise<boolean> {
  const rows = await tx`
    INSERT INTO public.event_outbox (org_id, org_seq, event_id, name, data)
    SELECT ${orgId},
           coalesce((SELECT max(org_seq) FROM public.event_outbox WHERE org_id = ${orgId}), 0) + 1,
           ${eventId}, ${name}, ${tx.json(data as Parameters<typeof tx.json>[0])}
    ON CONFLICT (org_id, event_id) DO NOTHING
    RETURNING org_seq`;
  return rows.length > 0;
}

// ---------------------------------------------------------------------------
// Reading

interface OutboxRow {
  org_seq: string; // bigint comes back as text
  event_id: string;
  name: EventName;
  data: Record<string, unknown>;
  occurred_at: string;
}

export interface StoredEvent {
  seq: number;
  occurrence: EventOccurrence; // with cursor = this event's position
}

function toStored(row: OutboxRow): StoredEvent {
  const seq = Number(row.org_seq);
  return {
    seq,
    occurrence: {
      eventId: row.event_id,
      name: row.name,
      timestamp: new Date(row.occurred_at).toISOString(),
      data: row.data,
      cursor: String(seq),
    },
  };
}

// The company's newest event number (0 if it has none): "now" for a client
// that starts with a null cursor.
export async function latestSeq(tx: Tx, orgId: string): Promise<number> {
  const [row] = await tx<{ seq: string }[]>`
    SELECT coalesce(max(org_seq), 0)::text AS seq FROM public.event_outbox WHERE org_id = ${orgId}`;
  return Number(row?.seq ?? 0);
}

export interface ReadOptions {
  after: number; // the cursor: events with a higher number
  names: readonly EventName[];
  limit: number;
  minTotal?: number; // order.created's filter
  notBefore?: Date; // maxAgeMs's floor
}

// One company's events after a cursor, oldest first. Fetches one extra row to
// know whether there are more.
export async function readEvents(
  tx: Tx,
  orgId: string,
  options: ReadOptions,
): Promise<{ events: StoredEvent[]; hasMore: boolean; skippedOld: boolean }> {
  const names = options.names.length > 0 ? [...options.names] : [...EVENT_NAMES];
  const rows = await tx<OutboxRow[]>`
    SELECT org_seq::text AS org_seq, event_id, name, data, occurred_at
    FROM public.event_outbox
    WHERE org_id = ${orgId}
      AND org_seq > ${options.after}
      AND name = ANY(${names}::text[])
      AND (${options.minTotal ?? null}::numeric IS NULL
           OR name <> ${ORDER_CREATED}
           OR (data ->> 'total')::numeric >= ${options.minTotal ?? null}::numeric)
      AND (${options.notBefore?.toISOString() ?? null}::timestamptz IS NULL
           OR occurred_at >= ${options.notBefore?.toISOString() ?? null}::timestamptz)
    ORDER BY org_seq
    LIMIT ${options.limit + 1}`;
  // maxAgeMs: did the floor skip anything the cursor asked for? Then the
  // answer says truncated, as the spec asks.
  let skippedOld = false;
  if (options.notBefore) {
    const [old] = await tx`
      SELECT 1 FROM public.event_outbox
      WHERE org_id = ${orgId} AND org_seq > ${options.after} AND name = ANY(${names}::text[])
        AND occurred_at < ${options.notBefore.toISOString()}::timestamptz
      LIMIT 1`;
    skippedOld = Boolean(old);
  }
  return {
    events: rows.slice(0, options.limit).map(toStored),
    hasMore: rows.length > options.limit,
    skippedOld,
  };
}

// ---------------------------------------------------------------------------
// Delivery bookkeeping (the queue consumer)

// How long a consumer holds the rows it claimed. Longer than one delivery
// round (a few webhooks at 5 seconds each), short enough that rows a dead
// consumer held are picked up again soon.
export const CLAIM_SECONDS = 120;

// Claims up to `limit` undelivered events of this company, oldest first, so
// no other consumer delivers them at the same time. SKIP LOCKED makes two
// consumers that arrive together take different rows instead of waiting.
export async function claimUndelivered(tx: Tx, orgId: string, limit: number): Promise<StoredEvent[]> {
  const rows = await tx<OutboxRow[]>`
    UPDATE public.event_outbox AS e
    SET claimed_until = now() + make_interval(secs => ${CLAIM_SECONDS}), attempts = e.attempts + 1
    FROM (
      SELECT org_id, org_seq FROM public.event_outbox
      WHERE org_id = ${orgId} AND published_at IS NULL
        AND (claimed_until IS NULL OR claimed_until < now())
      ORDER BY org_seq
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    ) AS pick
    WHERE e.org_id = pick.org_id AND e.org_seq = pick.org_seq
    RETURNING e.org_seq::text AS org_seq, e.event_id, e.name, e.data, e.occurred_at`;
  return rows.map(toStored).sort((a, b) => a.seq - b.seq);
}

// Delivery to every subscriber finished (or was given up on).
export async function markPublished(tx: Tx, orgId: string, seqs: number[]): Promise<void> {
  if (seqs.length === 0) return;
  await tx`
    UPDATE public.event_outbox SET published_at = now(), claimed_until = NULL
    WHERE org_id = ${orgId} AND org_seq = ANY(${seqs}::bigint[])`;
}

// Some deliveries failed: let the next try claim these rows straight away.
export async function releaseClaims(tx: Tx, orgId: string, seqs: number[]): Promise<void> {
  if (seqs.length === 0) return;
  await tx`
    UPDATE public.event_outbox SET claimed_until = NULL
    WHERE org_id = ${orgId} AND org_seq = ANY(${seqs}::bigint[]) AND published_at IS NULL`;
}

// Are there events older than a minute that were never delivered? (The hourly
// sweep: their queue message was lost, or never sent.)
export async function hasStaleUndelivered(tx: Tx, orgId: string): Promise<boolean> {
  const [row] = await tx`
    SELECT 1 FROM public.event_outbox
    WHERE org_id = ${orgId} AND published_at IS NULL AND occurred_at < now() - interval '1 minute'
      AND (claimed_until IS NULL OR claimed_until < now())
    LIMIT 1`;
  return Boolean(row);
}

// The company's newest events (list_recent_events with no cursor), returned
// oldest first like every other read.
export async function readRecent(tx: Tx, orgId: string, names: readonly EventName[], limit: number): Promise<StoredEvent[]> {
  const wanted = names.length > 0 ? [...names] : [...EVENT_NAMES];
  const rows = await tx<OutboxRow[]>`
    SELECT org_seq::text AS org_seq, event_id, name, data, occurred_at
    FROM public.event_outbox
    WHERE org_id = ${orgId} AND name = ANY(${wanted}::text[])
    ORDER BY org_seq DESC
    LIMIT ${limit}`;
  return rows.reverse().map(toStored);
}
