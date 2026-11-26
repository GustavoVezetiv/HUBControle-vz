type AmountInput = string | number | undefined;

export type AmountFilters = {
  amount?: AmountInput;
  minAmount?: AmountInput;
  maxAmount?: AmountInput;
  amountCents?: number;
  minAmountCents?: number;
  maxAmountCents?: number;
};

export type AmountFilterFields = { amount: string; minAmount: string; maxAmount: string };
export const emptyAmountFilter: AmountFilterFields = { amount: "", minAmount: "", maxAmount: "" };

const maxCents = 99_999_999_999_999;
const validCents = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= maxCents;

export function parseBrlAmount(value: unknown): number | null {
  if (typeof value === "number") {
    if (!/^\d+(\.\d{1,2})?$/.test(String(value))) return null;
    const cents = Math.round(value * 100);
    return validCents(cents) ? cents : null;
  }
  if (typeof value !== "string") return null;
  const text = value.trim().replace(/^R\$\s*/i, "");
  let normalized = text;
  if (/^\d{1,3}(\.\d{3})+(,\d{1,2})?$/.test(text) || /^\d+,\d{1,2}$/.test(text)) {
    normalized = text.replace(/\./g, "").replace(",", ".");
  }
  if (!/^\d+(\.\d{1,2})?$/.test(normalized)) return null;
  const [whole, fractions = ""] = normalized.split(".");
  const cents = Number(whole) * 100 + Number(fractions.padEnd(2, "0"));
  return validCents(cents) ? cents : null;
}

type AmountRange = { min: number | null; max: number | null; error: string | null };

export function getAmountRange(filters: AmountFilters): AmountRange {
  const bounds: (number | null)[] = [];
  const invalid = { min: null, max: null, error: "Informe um valor em reais com até duas casas decimais ou um número inteiro de centavos." };
  for (const [amount, cents] of [
    [filters.amount, filters.amountCents],
    [filters.minAmount, filters.minAmountCents],
    [filters.maxAmount, filters.maxAmountCents],
  ] as const) {
    const isEmpty = amount === undefined || (typeof amount === "string" && !amount.trim());
    if (cents !== undefined && (!isEmpty || !validCents(cents))) return invalid;
    const parsed = cents ?? (isEmpty ? null : parseBrlAmount(amount));
    if (parsed === null && !isEmpty) return invalid;
    bounds.push(parsed);
  }
  const [exact, min, max] = bounds;
  if ((min !== null && max !== null && min > max) ||
      (exact !== null && ((min !== null && exact < min) || (max !== null && exact > max)))) {
    return { min: null, max: null, error: "Confira o valor exato e a ordem dos limites mínimo e máximo." };
  }
  return { min: exact ?? min, max: exact ?? max, error: null };
}

export function matchesAmountCents(cents: number | null, range: AmountRange) {
  if (range.error) return false;
  if (range.min === null && range.max === null) return true;
  return cents !== null && validCents(Math.abs(cents)) &&
    (range.min === null || Math.abs(cents) >= range.min) &&
    (range.max === null || Math.abs(cents) <= range.max);
}

export function matchesAmount(amount: number | null | undefined, range: AmountRange) {
  return matchesAmountCents(typeof amount === "number" ? Math.round(amount * 100) : null, range);
}

export const amountFilterSchema = {
  amount: { anyOf: [{ type: "number", minimum: 0, maximum: maxCents / 100 }, { type: "string" }], description: "Valor exato em reais. Aceita R$ 1.234,56." },
  minAmount: { anyOf: [{ type: "number", minimum: 0, maximum: maxCents / 100 }, { type: "string" }], description: "Valor mínimo em reais, inclusive." },
  maxAmount: { anyOf: [{ type: "number", minimum: 0, maximum: maxCents / 100 }, { type: "string" }], description: "Valor máximo em reais, inclusive." },
  amountCents: { type: "integer", minimum: 0, maximum: maxCents, description: "Valor exato em centavos." },
  minAmountCents: { type: "integer", minimum: 0, maximum: maxCents, description: "Valor mínimo em centavos, inclusive." },
  maxAmountCents: { type: "integer", minimum: 0, maximum: maxCents, description: "Valor máximo em centavos, inclusive." },
} as const;
