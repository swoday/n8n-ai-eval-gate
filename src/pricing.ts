export interface ModelPrice {
  inputPer1MTokensUsd: number;
  outputPer1MTokensUsd: number;
  label: string;
}

export const PRICING_NOTE =
  "mock (synthetic rate table, $0 real spend; no live model calls)";

export const MODEL_PRICES: Readonly<Record<string, ModelPrice>> = {
  "mock-support-v1": {
    inputPer1MTokensUsd: 0.1,
    outputPer1MTokensUsd: 0.4,
    label: PRICING_NOTE,
  },
  "mock-default": {
    inputPer1MTokensUsd: 0.1,
    outputPer1MTokensUsd: 0.4,
    label: PRICING_NOTE,
  },
};

export function getModelPrice(model: string | null | undefined): ModelPrice {
  if (model && Object.prototype.hasOwnProperty.call(MODEL_PRICES, model)) {
    return MODEL_PRICES[model];
  }
  return MODEL_PRICES["mock-default"];
}

export function calculateCostUsd(
  model: string | null | undefined,
  inputTokens: number,
  outputTokens: number,
): number {
  const price = getModelPrice(model);
  const raw =
    (Math.max(0, inputTokens) / 1_000_000) * price.inputPer1MTokensUsd +
    (Math.max(0, outputTokens) / 1_000_000) * price.outputPer1MTokensUsd;
  return Math.round(raw * 1e8) / 1e8;
}
