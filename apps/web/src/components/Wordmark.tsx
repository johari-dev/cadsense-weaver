import { cn } from "~/lib/utils";

export function Wordmark(props: { readonly className?: string }) {
  return (
    <span className={cn("font-medium tracking-tight whitespace-nowrap", props.className)}>
      Cadsense Weaver
    </span>
  );
}
