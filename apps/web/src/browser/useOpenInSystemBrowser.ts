import { msg, useMessages } from "gt-react";

import { readLocalApi } from "~/localApi";

/** Opens a URL in the system browser. */
export function useOpenInSystemBrowser(): (url: string) => Promise<void> {
  const m = useMessages();
  return async (url) => {
    const api = readLocalApi();
    if (!api) throw new Error(m(msg("Link opening is unavailable.")));
    await api.shell.openExternal(url);
  };
}
