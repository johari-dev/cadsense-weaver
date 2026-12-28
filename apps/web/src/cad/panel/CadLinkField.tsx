import { LinkIcon } from "lucide-react";
import type { Ref } from "react";

import { InputGroup, InputGroupAddon, InputGroupInput } from "../../components/ui/input-group";

/** Where the user pastes the address of a tab in Onshape. */
export function CadLinkField({
  ref,
  ...props
}: {
  readonly ref?: Ref<HTMLInputElement>;
  readonly url: string;
  readonly onPaste?: (text: string) => void;
  readonly onChange: (url: string) => void;
  readonly readOnly: boolean;
  /** The id of the text that says what is wrong with it, null while nothing is. */
  readonly errorId: string | null;
  readonly label: string;
  readonly placeholder: string;
}) {
  return (
    <InputGroup className="min-w-0 flex-1">
      <InputGroupAddon>
        <LinkIcon aria-hidden />
      </InputGroupAddon>
      <InputGroupInput
        ref={ref}
        size="sm"
        type="url"
        value={props.url}
        onChange={(event) => props.onChange(event.target.value)}
        onPaste={(event) => {
          if (!props.readOnly) props.onPaste?.(event.clipboardData.getData("text/plain"));
        }}
        readOnly={props.readOnly}
        maxLength={2048}
        aria-label={props.label}
        aria-invalid={props.errorId !== null}
        aria-describedby={props.errorId ?? undefined}
        placeholder={props.placeholder}
      />
    </InputGroup>
  );
}
