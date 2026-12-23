import { parseUrl } from "@t3tools/shared/url";

const OPENABLE_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

/** A document link the app may open outside itself, normalized; any other scheme stays text. */
export function externalUrl(href: string): string | undefined {
  const url = parseUrl(href);
  return url && OPENABLE_PROTOCOLS.has(url.protocol) ? url.href : undefined;
}
