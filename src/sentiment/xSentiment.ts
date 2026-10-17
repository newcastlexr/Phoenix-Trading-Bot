import { config } from "../config.js";
import { logger } from "../logger.js";

export type SentimentReading = "bullish" | "bearish" | "neutral" | "unavailable";

/**
 * Stub. The original rules say the agent "can scan X.com for sentiment" --
 * that needs the X API (paid tiers for meaningful search volume) or a
 * third-party aggregator, neither of which is wired in here. With no
 * X_API_BEARER_TOKEN set, this always returns "unavailable" and the rest
 * of the bot treats that as "don't let sentiment veto an otherwise valid
 * RSI/Fib signal" -- see main.ts. Fill in getSentiment() with a real call
 * once you've picked a data source.
 */
export async function getSentiment(query: string): Promise<SentimentReading> {
  if (!config.sentiment.enabled) {
    return "unavailable";
  }

  logger.warn("X sentiment module has no implementation wired in yet", { query });
  return "unavailable";
}
