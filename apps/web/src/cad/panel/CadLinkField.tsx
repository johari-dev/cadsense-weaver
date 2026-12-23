import { useGT } from "gt-react";
import { LinkIcon } from "lucide-react";

import { InputGroup, InputGroupAddon, InputGroupInput } from "../../components/ui/input-group";

/** Where the user pastes the address of a Part Studio. */
export function CadLinkField(props: {
  readonly url: string;
  readonly onChange: (url: string) => void;
  readonly readOnly: boolean;
  /** The id of the text that says what is wrong with it, null while nothing is. */
  readonly errorId: string | null;
}) {
  const gt = useGT();
  return (
    <InputGroup className="min-w-0 flex-1">
      <InputGroupAddon>
        <LinkIcon aria-hidden />
      </InputGroupAddon>
      <InputGroupInput
        size="sm"
        type="url"
        value={props.url}
        onChange={(event) => props.onChange(event.target.value)}
        readOnly={props.readOnly}
        maxLength={2048}
        aria-label={gt`Onshape Part Studio link`}
        aria-invalid={props.errorId !== null}
        aria-describedby={props.errorId ?? undefined}
        placeholder={gt`Paste an Onshape Part Studio link`}
      />
    </InputGroup>
  );
}
