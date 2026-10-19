import { config } from "../config.js";
import { logger } from "../logger.js";

/**
 * Posts a message to the configured Discord webhook, if DISCORD_WEBHOOK_URL
 * is set. Fire-and-forget by design -- a webhook outage, a bad URL, or
 * Discord itself being down must never throw into the trading loop or
 * delay a cycle. Every failure here is swallowed and only logged.
 */
export async function notifyDiscord(message: string): Promise<void> {
  if (!config.discordWebhookUrl) return;
  try {
    const res = await fetch(config.discordWebhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: message }),
    });
    if (!res.ok) {
      logger.warn("Discord notification failed", { status: res.status, statusText: res.statusText });
    }
  } catch (err) {
    logger.warn("Discord notification error", { error: err instanceof Error ? err.message : String(err) });
  }
}
