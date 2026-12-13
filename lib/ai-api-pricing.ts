import type { AiUsage } from "./project-ai-usage-contract";

export const OPENAI_PRICING = "https://developers.openai.com/api/docs/pricing";
export const ANTHROPIC_PRICING = "https://platform.claude.com/docs/en/about-claude/pricing";

// Standard text API rates in USD per million tokens, including the shortest
// paid cache-write lifetime. The table quotes a fixed API equivalent.
type Rate = readonly [input: number, output: number, cacheRead: number, cacheWrite?: number];
const openai = new Map<string, Rate>([
  ["gpt-6.3-astra", [8, 40, 0.40, 10]],
  ["gpt-6.2-astra", [8, 40, 0.40, 10]],
  ["gpt-6.2-sol", [2, 10, 0.10, 2.50]],
  ["gpt-6.1-terra", [1, 5, 0.05, 1.25]],
  ["gpt-6-luna", [0.10, 0.50, 0.01, 0.125]],
  ["gpt-6-astra", [10, 50, 1, 12.50]],
  ["gpt-6.1-sol", [2, 10, 0.10, 2.50]],
  ["gpt-6-sol", [2, 10, 0.20, 2.50]],
  ["gpt-5.6-sol", [5, 30, 0.50, 6.25]],
  ["gpt-5.6-terra", [2, 12, 0.20, 2.50]],
  ["gpt-5.6-luna", [0.20, 1.20, 0.02, 0.25]],
  ["gpt-5.5", [5, 30, 0.50]],
  ["gpt-5.4", [2.50, 15, 0.25]],
  ["gpt-5.4-mini", [0.75, 4.50, 0.075]],
  ["gpt-5.4-nano", [0.20, 1.25, 0.02]],
  ["gpt-5.2", [1.75, 14, 0.175]],
  ["gpt-5.3-codex", [1.75, 14, 0.175]],
  ["gpt-5.2-codex", [1.75, 14, 0.175]],
  ["gpt-5.1", [1.25, 10, 0.125]],
  ["gpt-4.1", [2, 8, 0.50]],
  ["gpt-4.1-mini", [0.40, 1.60, 0.10]],
  ["gpt-4o", [2.50, 10, 1.25]],
  ["gpt-4o-mini", [0.15, 0.60, 0.075]],
]);

const anthropic = new Map<string, Rate>([
  ["claude-opus-5-5", [4, 20, 0.20, 5]],
  ["claude-sonnet-5-5", [2, 10, 0.10, 2.50]],
  ["claude-opus-5", [5, 25, 0.50, 6.25]],
  ["claude-opus-4-8", [5, 25, 0.50, 6.25]],
  ["claude-opus-4-7", [5, 25, 0.50, 6.25]],
  ["claude-opus-4-6", [5, 25, 0.50, 6.25]],
  ["claude-opus-4-5", [5, 25, 0.50, 6.25]],
  ["claude-opus-4-1", [15, 75, 1.50, 18.75]],
  ["claude-opus-4", [15, 75, 1.50, 18.75]],
  ["claude-sonnet-5", [2, 10, 0.20, 2.50]],
  ["claude-sonnet-4-6", [3, 15, 0.30, 3.75]],
  ["claude-sonnet-4-5", [3, 15, 0.30, 3.75]],
  ["claude-sonnet-4", [3, 15, 0.30, 3.75]],
  ["claude-haiku-4-5", [1, 5, 0.10, 1.25]],
]);

export function estimateApiUsage(provider: string, model: string | null, usage: AiUsage) {
  if (model === null) return;
  const id = model.toLowerCase().replace(/-\d{4}-\d{2}-\d{2}$|-\d{8}$/, "");
  const price = (["codex", "openai"].includes(provider) ? openai : ["claude-code", "anthropic"].includes(provider) ? anthropic : undefined)?.get(id);
  if (!price) return;

  const [input, output, cacheRead, cacheWrite = input] = price;
  const regularInput = Math.max(0, usage.input - usage.cacheRead - usage.cacheWrite);
  usage.estimatedUsd = (regularInput * input + usage.output * output +
    usage.cacheRead * cacheRead + usage.cacheWrite * cacheWrite) / 1_000_000;
  usage.pricedTokens = usage.tokens;
}
