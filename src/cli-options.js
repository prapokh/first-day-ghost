const durationPattern = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/i;
const unitMs = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 };

export function parseDuration(value, { allowZero = false, option = "duration" } = {}) {
  const match = durationPattern.exec(String(value));
  if (!match) throw new Error(`Invalid --${option} '${value}'. Use a positive duration such as 2m, 30s, or 6h.`);
  const durationMs = Number(match[1]) * unitMs[match[2].toLowerCase()];
  if (!Number.isSafeInteger(durationMs) || durationMs < (allowZero ? 0 : 1)) {
    throw new Error(`Invalid --${option} '${value}'. Duration must be ${allowZero ? "non-negative" : "positive"} and within the safe integer range.`);
  }
  return durationMs;
}

export function parseMaxCycles(value) {
  const maxCycles = Number(value);
  if (!Number.isSafeInteger(maxCycles) || maxCycles < 1) {
    throw new Error(`Invalid --max-cycles '${value}'. Use a positive integer.`);
  }
  return maxCycles;
}

export function optionValue(args, option, fallback) {
  const index = args.indexOf(option);
  if (index < 0) return fallback;
  const value = args[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`Missing value for ${option}.`);
  return value;
}
