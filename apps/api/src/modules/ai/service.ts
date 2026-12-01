// The shared AI layer's settings: which providers to call, in what order, and the token and spend
// caps that keep them within a free tier. No route calls a provider at the moment: typed entry was
// removed (2026-12-01), and receipt scanning (paused, docs/plans/receipt-scanning.md) will use this.

import type { LlmProvider } from './provider';

export type AiProviderSetup = {
  provider: LlmProvider;
  /** The model for text-only requests. */
  textModel: string;
  /** Tokens per UTC day after which this provider is skipped: stays under a free tier's limit. */
  dailyTokens?: number;
  /** US dollars per million tokens, for ai_requests.cost_micros. Free tiers leave it out. */
  price?: { input: number; output: number };
};

export type AiConfig = {
  /** The kill switch: off, no provider is called. */
  enabled: boolean;
  /** Tried in order; the next one only after the previous failed (Blueprint 8.8). */
  providers: AiProviderSetup[];
  /** Per provider call (Blueprint 8.8: 8 seconds). */
  timeoutMs: number;
  /** Spend per UTC day, in US dollar micros, after which no provider is called. */
  dailyBudgetMicros?: number;
};

export const AI_OFF: AiConfig = { enabled: false, providers: [], timeoutMs: 8000 };

/** What a call cost, in US dollar micros (ai_requests.cost_micros); 0 on a free tier. */
export function costOf(
  setup: AiProviderSetup,
  usage: { inputTokens: number; outputTokens: number },
) {
  if (!setup.price) return 0;
  // Dollars per million tokens is the same number as dollar micros per token.
  return Math.round(
    usage.inputTokens * setup.price.input + usage.outputTokens * setup.price.output,
  );
}

/** Midnight UTC: both providers' daily limits reset then. */
export function startOfUtcDay(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}
