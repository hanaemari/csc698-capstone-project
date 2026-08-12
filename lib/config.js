// ---------------------------------------------------------
// Numeric environment configuration
//   Invalid values fall back to the documented default and
//   emit one concise startup warning instead of crashing.
// ---------------------------------------------------------

export function numberFromEnv(
  name,
  fallback,
  { min = -Infinity, max = Infinity, integer = false } = {}
) {
  const raw = process.env[name];
  if (raw === undefined || String(raw).trim() === "") return fallback;

  const parsed = Number(raw);
  const invalid =
    !Number.isFinite(parsed) ||
    parsed < min ||
    parsed > max ||
    (integer && !Number.isInteger(parsed));

  if (invalid) {
    console.warn(
      `Invalid ${name}="${raw}" — falling back to the default ${fallback}.`
    );
    return fallback;
  }

  return parsed;
}
