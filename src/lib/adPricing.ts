import { query } from "../db/postgres";

export type BillingModelKey = "click" | "view" | "impression";
export type CurrencyKey = "NGN" | "USD";

export interface AdModelPricing {
  label: string;
  description: string;
  rates: number[];
  defaultRate: number;
}

export interface CurrencyAdPricing {
  currency: CurrencyKey;
  symbol: string;
  verifyAmount: number;
  threshold: number;
  minCharge: number;
  budgets: number[];
  tokenPrice: number;
  tokensPer100Reach: number;
  tokenPacks: number[];
  models: Record<BillingModelKey, AdModelPricing>;
}

export type AdPricingConfigMap = Record<CurrencyKey, CurrencyAdPricing>;

export const DEFAULT_AD_PRICING: AdPricingConfigMap = {
  NGN: {
    currency: "NGN",
    symbol: "₦",
    verifyAmount: 100,
    threshold: 2500,
    minCharge: 100,
    budgets: [2500, 5000, 10000, 25000],
    tokenPrice: 25,
    tokensPer100Reach: 10,
    tokenPacks: [100, 250, 500, 1000],
    models: {
      click: {
        label: "Pay Per Click (CPC)",
        description: "Debited only when someone taps to view or buy",
        rates: [25, 50, 100],
        defaultRate: 50,
      },
      view: {
        label: "Pay Per Video View (CPV)",
        description: "Debited when users watch your promoted video",
        rates: [5, 10, 20],
        defaultRate: 10,
      },
      impression: {
        label: "Pay Per Impression",
        description: "Broad reach across Home Feed & Explore",
        rates: [3, 6, 12],
        defaultRate: 6,
      },
    },
  },
  USD: {
    currency: "USD",
    symbol: "$",
    verifyAmount: 1,
    threshold: 10,
    minCharge: 1,
    budgets: [10, 25, 50, 100],
    tokenPrice: 0.05,
    tokensPer100Reach: 10,
    tokenPacks: [100, 250, 500, 1000],
    models: {
      click: {
        label: "Pay Per Click (CPC)",
        description: "Debited only when someone taps to view or buy",
        rates: [0.05, 0.1, 0.25],
        defaultRate: 0.1,
      },
      view: {
        label: "Pay Per Video View (CPV)",
        description: "Debited when users watch your promoted video",
        rates: [0.01, 0.02, 0.05],
        defaultRate: 0.02,
      },
      impression: {
        label: "Pay Per Impression",
        description: "Broad reach across Home Feed & Explore",
        rates: [0.005, 0.01, 0.025],
        defaultRate: 0.01,
      },
    },
  },
};

let cachedConfig: AdPricingConfigMap | null = null;
let cachedAt = 0;
const PRICING_CACHE_MS = 30_000;

function positiveNumbers(arr: any, fallback: number[]): number[] {
  if (!Array.isArray(arr)) return [...fallback];
  const clean = Array.from(
    new Set(
      arr
        .map((n) => Number(n))
        .filter((n) => Number.isFinite(n) && n > 0)
        .map((n) => Number(n.toFixed(4)))
    )
  ).sort((a, b) => a - b);
  return clean.length > 0 ? clean : [...fallback];
}

function normalizeModel(raw: any, fallback: AdModelPricing): AdModelPricing {
  const rates = positiveNumbers(raw?.rates, fallback.rates);
  const candidateDefault = Number(raw?.defaultRate);
  const defaultRate =
    Number.isFinite(candidateDefault) && candidateDefault > 0
      ? Number(candidateDefault.toFixed(4))
      : rates[Math.min(1, rates.length - 1)] || fallback.defaultRate;

  if (!rates.includes(defaultRate)) {
    rates.push(defaultRate);
    rates.sort((a, b) => a - b);
  }

  return {
    label: typeof raw?.label === "string" && raw.label.trim() ? raw.label.trim() : fallback.label,
    description:
      typeof raw?.description === "string" && raw.description.trim()
        ? raw.description.trim()
        : fallback.description,
    rates,
    defaultRate,
  };
}

function normalizeCurrencyBlock(raw: any, fallback: CurrencyAdPricing): CurrencyAdPricing {
  const positiveOr = (v: any, fb: number) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Number(n.toFixed(4)) : fb;
  };

  return {
    currency: fallback.currency,
    symbol: fallback.symbol,
    verifyAmount: positiveOr(raw?.verifyAmount, fallback.verifyAmount),
    threshold: positiveOr(raw?.threshold, fallback.threshold),
    minCharge: positiveOr(raw?.minCharge, fallback.minCharge),
    budgets: positiveNumbers(raw?.budgets, fallback.budgets),
    tokenPrice: positiveOr(raw?.tokenPrice, fallback.tokenPrice),
    tokensPer100Reach: Math.max(1, Math.round(positiveOr(raw?.tokensPer100Reach, fallback.tokensPer100Reach))),
    tokenPacks: positiveNumbers(raw?.tokenPacks, fallback.tokenPacks).map((n) => Math.max(1, Math.round(n))),
    models: {
      click: normalizeModel(raw?.models?.click, fallback.models.click),
      view: normalizeModel(raw?.models?.view, fallback.models.view),
      impression: normalizeModel(raw?.models?.impression, fallback.models.impression),
    },
  };
}

export function computeRequiredTokens(params: {
  targetReach: number;
  locationScope?: string;
  petPreferences?: string[];
  tokensPer100Reach?: number;
}): {
  targetReach: number;
  baseTokens: number;
  locationMultiplier: number;
  audienceMultiplier: number;
  requiredTokens: number;
} {
  const cleanReach = Math.min(1_000_000, Math.max(100, Math.round(Number(params.targetReach) || 500)));
  const per100 = Math.max(1, Number(params.tokensPer100Reach || 10));
  const baseTokens = Math.max(1, Math.ceil((cleanReach / 100) * per100));
  const loc = String(params.locationScope || "country").toLowerCase();
  const locationMultiplier = loc === "global" ? 1.25 : loc === "city" ? 1.1 : 1.0;
  const prefs = Array.isArray(params.petPreferences) ? params.petPreferences : ["all"];
  const hasFocusedPets = prefs.length > 0 && !(prefs.length === 1 && prefs[0] === "all");
  const audienceMultiplier = hasFocusedPets ? 1.15 : 1.0;
  const requiredTokens = Math.max(
    1,
    Math.ceil(baseTokens * locationMultiplier * audienceMultiplier)
  );
  return { targetReach: cleanReach, baseTokens, locationMultiplier, audienceMultiplier, requiredTokens };
}

export function normalizeAdPricingMap(raw: any): AdPricingConfigMap {
  return {
    NGN: normalizeCurrencyBlock(raw?.NGN, DEFAULT_AD_PRICING.NGN),
    USD: normalizeCurrencyBlock(raw?.USD, DEFAULT_AD_PRICING.USD),
  };
}

export async function getAdPricingConfig(): Promise<AdPricingConfigMap> {
  const now = Date.now();
  if (cachedConfig && now - cachedAt < PRICING_CACHE_MS) {
    return cachedConfig;
  }
  try {
    const { rows } = await query(
      "SELECT value FROM platform_settings WHERE key = 'ad_pricing' LIMIT 1"
    );
    if (rows.length > 0 && rows[0]?.value) {
      const parsed =
        typeof rows[0].value === "string" ? JSON.parse(rows[0].value) : rows[0].value;
      cachedConfig = normalizeAdPricingMap(parsed);
      cachedAt = now;
      return cachedConfig;
    }
  } catch {
    // Table may not exist before migrations complete or in tests; fall back to defaults cleanly
  }
  cachedConfig = normalizeAdPricingMap(DEFAULT_AD_PRICING);
  cachedAt = now;
  return cachedConfig;
}

export async function saveAdPricingConfig(input: any): Promise<AdPricingConfigMap> {
  const current = await getAdPricingConfig();
  const mergeCurrency = (curr: CurrencyKey) => {
    const patch = input?.[curr];
    if (!patch || typeof patch !== "object") return current[curr];
    return {
      ...current[curr],
      ...patch,
      models: {
        click: { ...current[curr].models.click, ...(patch.models?.click || {}) },
        view: { ...current[curr].models.view, ...(patch.models?.view || {}) },
        impression: { ...current[curr].models.impression, ...(patch.models?.impression || {}) },
      },
    };
  };
  const merged = {
    NGN: mergeCurrency("NGN"),
    USD: mergeCurrency("USD"),
  };
  const normalized = normalizeAdPricingMap(merged);

  await query(
    `INSERT INTO platform_settings (key, value, updated_at)
     VALUES ('ad_pricing', $1::jsonb, NOW())
     ON CONFLICT (key) DO UPDATE SET
       value = EXCLUDED.value,
       updated_at = NOW()`,
    [JSON.stringify(normalized)]
  );

  cachedConfig = normalized;
  cachedAt = Date.now();
  return normalized;
}

export function invalidateAdPricingCache() {
  cachedConfig = null;
  cachedAt = 0;
}
