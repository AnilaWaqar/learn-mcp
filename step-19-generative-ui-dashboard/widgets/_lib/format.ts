// Number formatting every library component shares, so a revenue figure looks
// the same in a KPI card, a chart and a table. The user's own locale decides
// the separators; the currency code, when a tool sends one, goes in front.

export const money = new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const whole = new Intl.NumberFormat();

// A tool result's numbers can arrive as strings (Postgres numeric), so read
// them defensively: anything that isn't a number counts as 0.
export const num = (value: unknown): number => (typeof value === "number" ? value : Number(value) || 0);

export function formatMoney(value: number, currency?: string | null): string {
  return currency ? `${currency} ${money.format(value)}` : money.format(value);
}

// "+12.5%" style change, or null when there is nothing to compare with.
export function percentChange(current: number, previous: number): number | null {
  if (previous === 0) return null;
  return ((current - previous) / previous) * 100;
}

export function shorten(text: string, max = 24): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
