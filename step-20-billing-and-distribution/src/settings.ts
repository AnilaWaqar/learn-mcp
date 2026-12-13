// Each company's own settings (book lesson 19.11, migration 0009): stored in
// Neon under row-level security, and cached in Workers KV.
//
// The cache: KV is fast and close to the Worker, but a change can take up to
// a minute to reach other locations. Settings change rarely, so that's fine,
// and the key starts with the company (tenantKey), so one company's cached
// settings can never be served to another. Every update deletes the key, so
// the next read goes back to Neon.
import type { Tx } from "./db";
import { tenantKey, type TenantContext } from "./tenant";
import type { TenantRunner } from "./tenant-db";

export interface CompanySettings {
  currency: string; // ISO 4217, e.g. USD
  fiscalYearStartMonth: number; // 1 = January
  salesThreshold: number; // an order at or above this is a large sale
  // The monthly sales total that fires sales.threshold_reached (step 15);
  // null means that event is off for the company.
  monthlySalesTarget: number | null;
  updatedAt: string; // ISO 8601
}

export type SettingsChange = Partial<
  Pick<CompanySettings, "currency" | "fiscalYearStartMonth" | "salesThreshold" | "monthlySalesTarget">
>;

// An hour: long enough to save most reads, short enough that a missed delete
// (a failed request between the write and the delete) heals itself.
const CACHE_SECONDS = 3600;

export function settingsKey(tenant: Pick<TenantContext, "orgId">): string {
  return tenantKey(tenant, "settings");
}

async function readRow(tx: Tx, orgId: string): Promise<CompanySettings | null> {
  // Filtered twice, like every query in this server: by the WHERE below, and
  // by row-level security, which would still hold if the WHERE were forgotten.
  const [row] = await tx`
    SELECT currency, fiscal_year_start_month, sales_threshold::float8 AS sales_threshold,
           monthly_sales_target::float8 AS monthly_sales_target,
           to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at
      FROM public.company_settings
     WHERE org_id = ${orgId}`;
  if (!row) return null;
  return {
    currency: String(row.currency),
    fiscalYearStartMonth: Number(row.fiscal_year_start_month),
    salesThreshold: Number(row.sales_threshold),
    monthlySalesTarget: row.monthly_sales_target === null ? null : Number(row.monthly_sales_target),
    updatedAt: String(row.updated_at),
  };
}

export async function getSettings(
  kv: KVNamespace,
  inTenant: TenantRunner,
  tenant: Pick<TenantContext, "orgId">,
): Promise<{ settings: CompanySettings | null; source: "cache" | "database" }> {
  const cached = await kv.get<CompanySettings>(settingsKey(tenant), "json");
  // A copy cached before step 15 has no monthlySalesTarget: read it as off.
  if (cached) return { settings: { ...cached, monthlySalesTarget: cached.monthlySalesTarget ?? null }, source: "cache" };
  const settings = await inTenant((tx) => readRow(tx, tenant.orgId));
  // Only real settings are cached, so a company that sets them up later is
  // seen at once.
  if (settings) await kv.put(settingsKey(tenant), JSON.stringify(settings), { expirationTtl: CACHE_SECONDS });
  return { settings, source: "database" };
}

// A change the model sent that can't be saved: shown to it as a tool error.
export class SettingsRejected extends Error {}

export async function updateSettings(
  kv: KVNamespace,
  inTenant: TenantRunner,
  tenant: Pick<TenantContext, "orgId" | "userId">,
  change: SettingsChange,
): Promise<CompanySettings> {
  const saved = await inTenant(async (tx) => {
    const current = await readRow(tx, tenant.orgId);
    // Only the values that were sent replace the saved ones: a field left out
    // arrives as undefined, and spreading it would wipe the saved value.
    const sent = Object.fromEntries(Object.entries(change).filter(([, value]) => value !== undefined));
    const next: SettingsChange = { ...current, ...sent };
    if (next.currency === undefined || next.fiscalYearStartMonth === undefined || next.salesThreshold === undefined) {
      throw new SettingsRejected(
        "Your company has no settings yet, so the first update must set all three: currency, " +
          "fiscal_year_start_month and sales_threshold.",
      );
    }
    // org_id comes from the tenant (the verified token); RLS's WITH CHECK
    // refuses any other value anyway.
    await tx`
      INSERT INTO public.company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, monthly_sales_target, updated_by)
      VALUES (${tenant.orgId}, ${next.currency}, ${next.fiscalYearStartMonth}, ${next.salesThreshold},
              ${next.monthlySalesTarget ?? null}, ${tenant.userId})
      ON CONFLICT (org_id) DO UPDATE SET
        currency = EXCLUDED.currency,
        fiscal_year_start_month = EXCLUDED.fiscal_year_start_month,
        sales_threshold = EXCLUDED.sales_threshold,
        monthly_sales_target = EXCLUDED.monthly_sales_target,
        updated_by = EXCLUDED.updated_by,
        updated_at = now()`;
    return readRow(tx, tenant.orgId);
  });
  // After the commit, so no other reader can cache the old row again in between
  // (one that read before the commit could; the hour-long expiry heals that).
  await kv.delete(settingsKey(tenant));
  return saved!;
}
