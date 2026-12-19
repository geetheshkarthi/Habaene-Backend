/**
 * Exchange rates for charging in the shopper's currency. The catalogue is priced in EUR.
 * The rate is always looked up here, never taken from the browser.
 */

const SUPPORTED = new Set(
  "GBP USD CAD AUD NZD CHF INR JPY KRW CNY HKD SGD AED SAR ILS TRY ZAR EGP NGN MXN BRL ARS CLP DKK SEK NOK ISK PLN CZK HUF RON BGN".split(" "),
);
/** Currencies Stripe counts in whole units. */
const ZERO_DECIMAL = new Set(["JPY", "KRW", "CLP"]);
/** Currencies Stripe counts in hundredths but only accepts in whole units. */
const WHOLE_UNITS = new Set(["ISK", "HUF"]);

let cache: { at: number; rates: Record<string, number> } | null = null;

// Same sources, in the same order, as the storefront uses to display prices.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const SOURCES: Array<[string, (json: any) => Record<string, number> | undefined]> = [
  [
    "https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/eur.json",
    (json) => json.eur && Object.fromEntries(Object.entries(json.eur as Record<string, number>).map(([k, v]) => [k.toUpperCase(), v])),
  ],
  ["https://open.er-api.com/v6/latest/EUR", (json) => json.rates],
];

async function refresh() {
  for (const [url, read] of SOURCES) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
      const rates = res.ok ? read(await res.json()) : undefined;
      if (rates) {
        cache = { at: Date.now(), rates };
        return;
      }
    } catch {
      // Try the next source; failing that, keep the last good rates.
    }
  }
}

/** Units of `currency` per euro, or null when it cannot be charged (the order then stays in EUR). */
export async function getRate(currency: string): Promise<number | null> {
  if (!SUPPORTED.has(currency)) return null;
  if (!cache || Date.now() - cache.at > 12 * 3600 * 1000) await refresh();
  const rate = cache?.rates[currency];
  return rate && rate > 0 ? rate : null;
}

/** A EUR amount in the smallest unit Stripe expects for `currency`. */
export function toMinor(eur: number, currency: string, rate: number): number {
  if (ZERO_DECIMAL.has(currency)) return Math.round(eur * rate);
  if (WHOLE_UNITS.has(currency)) return Math.round(eur * rate) * 100;
  return Math.round(eur * rate * 100);
}

export const fromMinor = (minor: number, currency: string) => (ZERO_DECIMAL.has(currency) ? minor : minor / 100);
