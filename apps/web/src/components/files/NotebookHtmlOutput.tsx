import DOMPurify from "dompurify";
import { useEffect, useRef, useState } from "react";
import { useTheme } from "~/hooks/useTheme";
import { observeResize } from "~/lib/observeResize";

export function sanitizeNotebookHtml(source: string): string {
  const fragment = DOMPurify.sanitize(source, {
    RETURN_DOM_FRAGMENT: true,
    ALLOWED_TAGS: [
      "p",
      "h1",
      "h2",
      "h3",
      "h4",
      "h5",
      "h6",
      "div",
      "span",
      "strong",
      "b",
      "em",
      "i",
      "u",
      "s",
      "ul",
      "ol",
      "li",
      "blockquote",
      "pre",
      "code",
      "table",
      "thead",
      "tbody",
      "tr",
      "th",
      "td",
      "caption",
      "figure",
      "figcaption",
      "br",
      "hr",
      "sub",
      "sup",
      "dl",
      "dt",
      "dd",
      "img",
      "ruby",
      "rt",
      "rp",
    ],
    ADD_ATTR: (attribute, tag) => attribute === "type" && tag === "ol",
    ALLOWED_ATTR: ["src", "alt", "colspan", "rowspan", "start", "reversed", "value"],
  });
  for (const image of fragment.querySelectorAll("img")) {
    if (
      !/^data:image\/(png|jpe?g|gif|webp);base64,[a-z\d+/\t\n\f\r ]*(?:=[\t\n\f\r ]*){0,2}$/i.test(
        image.getAttribute("src") ?? "",
      )
    )
      image.remove();
  }
  const container = document.createElement("div");
  container.append(fragment);
  return container.innerHTML;
}

function documentColors() {
  const style = getComputedStyle(document.documentElement);
  return ["background", "foreground", "card", "border"].map((token) =>
    style.getPropertyValue(`--${token}`),
  );
}

/** HTML a notebook cell saved, in a sandboxed frame sized to its content. */
export default function NotebookHtmlOutput(props: {
  readonly html: string;
  readonly name: string;
  readonly estimatedHeight?: number;
}) {
  const { resolvedTheme } = useTheme();
  const [colors, setColors] = useState(documentColors);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Read the host DOM's applied theme tokens so the sandboxed document receives the current palette.
  useEffect(() => {
    // The iframe cannot inherit the host palette across its sandbox boundary.
    // oxlint-disable-next-line react/set-state-in-effect -- Read tokens after useTheme applies the selected palette.
    setColors(documentColors());
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- The appearance invalidates the palette read from the host DOM.
  }, [resolvedTheme]);
  const [height, setHeight] = useState<number>();
  const stopObserving = useRef<(() => void) | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Disconnect the iframe body's resize observer when the document unmounts.
  useEffect(() => () => stopObserving.current?.(), []);
  const html = sanitizeNotebookHtml(props.html);
  const srcDoc = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><style>:root{color-scheme:${resolvedTheme}}html{background:${colors[0]};color:${colors[1]};font:15px/1.65 system-ui,sans-serif}body{box-sizing:border-box;margin:0;padding:16px;width:100%;max-width:860px;display:flow-root;background:${colors[2]};overflow-wrap:anywhere}h1,h2,h3{line-height:1.25}img{max-width:100%;height:auto}table{border-collapse:collapse;min-width:100%;max-width:100%}td,th{border:1px solid ${colors[3]};padding:6px 12px;text-align:left}th{background:${colors[0]}}tr:nth-child(even){background:${colors[0]}}pre{white-space:pre-wrap}*{scrollbar-width:thin}</style></head><body>${html}</body></html>`;
  return (
    <iframe
      title={props.name}
      srcDoc={srcDoc}
      // Same-origin access lets the parent measure the output; scripts remain blocked.
      sandbox="allow-same-origin"
      onLoad={(event) => {
        stopObserving.current?.();
        const doc = event.currentTarget.contentDocument;
        const view = doc?.defaultView;
        if (!doc?.body || !view) return;
        const { body, documentElement: root } = doc;
        const measure = () => {
          // A classic horizontal scrollbar belongs to the frame's viewport, outside the body.
          const scrollbar = Math.max(0, view.innerHeight - root.clientHeight);
          const next = Math.ceil(body.getBoundingClientRect().height) + scrollbar;
          if (next > 0) setHeight(next);
        };
        stopObserving.current = observeResize([body, root], measure);
        measure();
      }}
      style={{ height: height ?? props.estimatedHeight ?? 0 }}
      className="block w-full border-0"
    />
  );
}
