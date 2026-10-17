import winston from "winston";

/**
 * Structured decision logging per the rules: every decision gets a
 * timestamp, inputs considered, action taken, size, and one-sentence
 * reasoning, so the strategy is auditable after the fact.
 */
export const logger = winston.createLogger({
  level: "info",
  format: winston.format.combine(winston.format.timestamp(), winston.format.json()),
  transports: [
    new winston.transports.Console({
      format: winston.format.combine(
        winston.format.timestamp(),
        winston.format.printf(({ timestamp, level, message, ...meta }) => {
          const metaStr = Object.keys(meta).length ? ` ${JSON.stringify(meta)}` : "";
          return `${timestamp} [${level}] ${message}${metaStr}`;
        })
      ),
    }),
    new winston.transports.File({ filename: "trading-bot.log" }),
  ],
});

export function logDecision(entry: {
  market: string;
  action: string;
  inputs: Record<string, unknown>;
  sizeUsd?: number;
  reasoning: string;
}) {
  logger.info(`DECISION: ${entry.action} ${entry.market}`, {
    inputs: entry.inputs,
    sizeUsd: entry.sizeUsd,
    reasoning: entry.reasoning,
  });
}
