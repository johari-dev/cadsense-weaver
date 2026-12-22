let integerFormatter: Intl.NumberFormat | undefined;

function getIntegerFormatter(): Intl.NumberFormat {
  return (integerFormatter ??= new Intl.NumberFormat("en-US"));
}

// Clients pass their UI locale; English (and the server, which passes none) keeps en-US.
function formatLocale(locale: string | undefined): string {
  return locale === undefined || locale === "en" ? "en-US" : locale;
}

const TOKEN_SUFFIXES = ["K", "M", "B", "T"] as const;

export function formatTokens(value: number, locale?: string): string {
  if (Math.abs(Math.round(value)) < 1e3) return getIntegerFormatter().format(Math.round(value));
  let scaled = value / 1e3;
  let unit = 0;
  // Choose the unit after rounding, so 999,999 reads 1M rather than 1000K.
  while (Math.abs(Number(trim(scaled))) >= 1e3 && unit < TOKEN_SUFFIXES.length - 1) {
    scaled /= 1e3;
    unit += 1;
  }
  return `${trim(scaled, formatLocale(locale))}${TOKEN_SUFFIXES[unit]}`;
}

const tokenFormatters = new Map<string, Intl.NumberFormat>();

function tokenFormatter(locale: string, digits: number): Intl.NumberFormat {
  const key = `${locale}:${digits}`;
  let formatter = tokenFormatters.get(key);
  if (formatter === undefined) {
    formatter = new Intl.NumberFormat(locale, {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
      useGrouping: false,
    });
    tokenFormatters.set(key, formatter);
  }
  return formatter;
}

function trim(value: number, locale = "en-US"): string {
  const abs = Math.abs(value);
  const digits = abs >= 100 ? 0 : abs >= 10 ? 1 : 2;
  const fixed = value.toFixed(digits).replace(/\.0+$/, "");
  if (locale === "en-US") return fixed;
  return tokenFormatter(locale, fixed.includes(".") ? digits : 0).format(Number(fixed));
}
