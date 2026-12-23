/**
 * The one rule for which pages a preview tab may load: the web, a page's own blob and a blank page.
 * Chromium's own pages, such as chrome://accessibility, show the pages of every browser profile.
 * BrowserSession applies it to whole tabs and popups however a load started, and CdpRelay to frames.
 */
export const isTabPage = (address: string): boolean => {
  const parsed = URL.parse(address);
  return (
    parsed !== null &&
    (/^(?:https?|blob):$/.test(parsed.protocol) ||
      (parsed.protocol === "about:" && parsed.pathname === "blank"))
  );
};
