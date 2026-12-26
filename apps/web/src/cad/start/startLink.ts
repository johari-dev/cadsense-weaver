import { useRouter } from "@tanstack/react-router";

declare module "@tanstack/react-router" {
  interface HistoryState {
    /** For `/new`: opens at once, as if it had been pasted there. Gone again after that. */
    readonly startLink?: string;
  }
}

/** As long as the server takes. */
const MAX_LENGTH = 2048;

/**
 * The text as a link to an Onshape document, also of a company's own address, about which the first screen has
 * something to say. Null for anything else, such as a path or a page that only has the name in it.
 */
export const asOnshapeLink = (text: string) => {
  const link = text.trim();
  if (link.length > MAX_LENGTH || /\s/.test(link)) return null;
  // As the server reads it. Anything else in front would make a link of a path.
  const isBare = /^[\w.-]+\.onshape\.com\//i.test(link);
  if (!isBare && !/^https?:\/\//i.test(link)) return null;
  const address = URL.parse(isBare ? `https://${link}` : link);
  return address?.hostname.endsWith(".onshape.com") && address.pathname.startsWith("/documents/")
    ? link
    : null;
};

/** The links to Onshape documents in a longer text, without what stands around them in a sentence. */
export const onshapeLinksIn = (text: string) =>
  /onshape\.com\//i.test(text)
    ? text.split(/[\s<>"'`()[\]]+/).flatMap((word) => {
        const link = word.slice(Math.max(0, word.search(/https?:\/\//i)));
        return asOnshapeLink(link.replace(/[.,;:!?]+$/, "")) ?? [];
      })
    : [];

/** Opens a link on the first screen, from anywhere else in the app. */
export function useOpenStartLink() {
  const router = useRouter();
  return (startLink: string) =>
    router.navigate({
      to: "/new",
      state: { startLink },
      // Takes the place of one that has not got there yet, or going back would open that one.
      replace: router.history.location.state.startLink !== undefined,
    });
}
