import { T, useGT, useMessages, msg } from "gt-react";
import {
  ContrastIcon,
  MaximizeIcon,
  Rotate3dIcon,
  RulerIcon,
  SquareSplitHorizontalIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";

import { Button } from "../../components/ui/button";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuShortcut,
  MenuTrigger,
} from "../../components/ui/menu";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { cn } from "../../lib/utils";
import { ModelAnchor } from "../edit/ModelAnchor";
import { useClayView } from "../clayView";
import { usePanelKeys } from "../panelKeys";
import type { CadMeasurement, CadViewer, Vec3 } from "../viewer/cadViewerTypes";
import { CAD_SURFACE_CLASS } from "./surface";

const VIEWS = [
  ["isometric", msg("Isometric")],
  ["front", msg("Front")],
  ["back", msg({ context: "view of the model from behind" })`Back`],
  ["left", msg("Left")],
  ["right", msg("Right")],
  ["top", msg("Top")],
  ["bottom", msg("Bottom")],
] as const;

/** The buttons that change how the model is looked at, for the editing toolbar. */
export function CadViewTools(props: {
  readonly viewer: CadViewer | null;
  readonly measuring: boolean;
  /** False while what is drawn can turn out to have another size. Then nothing here gives numbers. */
  readonly isConfirmed?: boolean;
  readonly onMeasure: (measuring: boolean) => void;
  readonly cutting: boolean;
  readonly onCut: (cutting: boolean) => void;
}) {
  const { viewer, measuring, cutting } = props;
  const gt = useGT();
  const m = useMessages();
  const disabled = viewer === null;
  const { isConfirmed = true } = props;
  const unconfirmed = gt`Not confirmed by Onshape yet`;
  const [clay, setClay] = useClayView();
  usePanelKeys({ fit: viewer && (() => viewer.setView("fit")) });
  return (
    <>
      <SharedTooltipTrigger
        side="right"
        label={isConfirmed ? gt`Measure` : unconfirmed}
        render={
          <Button
            size="icon-xs"
            variant="ghost-muted"
            disabled={disabled || !isConfirmed}
            aria-label={gt`Measure`}
            aria-pressed={measuring}
            data-pressed={measuring ? "" : undefined}
            onClick={() => props.onMeasure(!measuring)}
          >
            <RulerIcon aria-hidden />
          </Button>
        }
      />
      <SharedTooltipTrigger
        side="right"
        label={isConfirmed ? gt`Section` : unconfirmed}
        render={
          <Button
            size="icon-xs"
            variant="ghost-muted"
            disabled={(disabled || !isConfirmed) && !cutting}
            aria-label={gt`Section`}
            aria-pressed={cutting}
            data-pressed={cutting ? "" : undefined}
            onClick={() => props.onCut(!cutting)}
          >
            <SquareSplitHorizontalIcon aria-hidden />
          </Button>
        }
      />
      <SharedTooltipTrigger
        side="right"
        label={gt`Clay view`}
        render={
          <Button
            size="icon-xs"
            variant="ghost-muted"
            disabled={disabled}
            aria-label={gt`Clay view`}
            aria-pressed={clay}
            data-pressed={clay ? "" : undefined}
            onClick={() => setClay(!clay)}
          >
            <ContrastIcon aria-hidden />
          </Button>
        }
      />
      <Menu>
        <SharedTooltipTrigger
          side="right"
          label={gt`Views`}
          render={
            <MenuTrigger
              disabled={disabled}
              render={<Button size="icon-xs" variant="ghost-muted" aria-label={gt`Views`} />}
            >
              <Rotate3dIcon aria-hidden />
            </MenuTrigger>
          }
        />
        <MenuPopup side="right" align="center">
          <MenuItem onClick={() => viewer?.setView("fit")}>
            <MaximizeIcon aria-hidden />
            <T>Fit to panel</T>
            <MenuShortcut>F</MenuShortcut>
          </MenuItem>
          <MenuSeparator />
          {VIEWS.map(([view, label]) => (
            <MenuItem key={view} onClick={() => viewer?.setView(view)}>
              {m(label)}
            </MenuItem>
          ))}
        </MenuPopup>
      </Menu>
    </>
  );
}

const MIDDLE = (a: Vec3, b: Vec3): Vec3 => [
  (a[0] + b[0]) / 2,
  (a[1] + b[1]) / 2,
  (a[2] + b[2]) / 2,
];

const UNITS = {
  in: { meters: 0.0254, digits: 3 },
  mm: { meters: 0.001, digits: 2 },
};

/**
 * Measures what the user clicks. Mount it while the tool is on and a model is live: the viewer drops
 * its picks with the model, and unmounting drops the numbers with them.
 */
export function CadMeasure(props: {
  readonly viewer: CadViewer;
  readonly unit: keyof typeof UNITS;
}) {
  const { viewer, unit } = props;
  const [measurement, setMeasurement] = useState<CadMeasurement | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- turns the viewer's own measuring on for as long as this is mounted
  useEffect(() => {
    const stop = viewer.onMeasure(setMeasurement);
    viewer.setMeasuring(true);
    return () => {
      stop();
      viewer.setMeasuring(false);
    };
  }, [viewer]);
  const values = useMeasuredValues(measurement, unit);
  return (
    <>
      {/* In the page before it has anything to say, or screen readers miss the first result. */}
      <p role="status" className="sr-only">
        {values.map(([label, value]) => `${label} ${value}`).join(", ")}
      </p>
      {measurement === null ? null : (
        <BesideMeasurement viewer={viewer} measurement={measurement}>
          <MeasuredValues values={values} />
        </BesideMeasurement>
      )}
    </>
  );
}

function BesideMeasurement(props: {
  readonly viewer: CadViewer;
  readonly measurement: CadMeasurement;
  readonly children: ReactNode;
}) {
  const { picks, distance } = props.measurement;
  const pick = {
    ...picks[0],
    point: distance === null ? picks[0].point : MIDDLE(distance.from, distance.to),
  };
  return (
    <ModelAnchor viewer={props.viewer} click={pick} pick={pick} passive>
      {props.children}
    </ModelAnchor>
  );
}

function useMeasuredValues(measurement: CadMeasurement | null, unit: keyof typeof UNITS) {
  const gt = useGT();
  const { meters, digits } = UNITS[unit];
  const format = new Intl.NumberFormat(useFormattingLocale(), { maximumFractionDigits: digits });
  if (measurement === null) return [];
  const least = 10 ** -digits;
  // A value too small to show is not zero, which would mean that two faces touch.
  const amount = (value: number) =>
    value > 0 && value < least / 2 ? `< ${format.format(least)}` : format.format(value);
  const length = (value: number) => `${amount(value / meters)} ${unit}`;
  const { distance, centerDistance, radius, area } = measurement;
  const values: ReadonlyArray<readonly [label: string, value: string | null]> = [
    [gt`Distance`, distance && length(distance.value)],
    [gt`Between centers`, centerDistance === null ? null : length(centerDistance)],
    [gt`Radius`, radius === null ? null : length(radius)],
    [gt`Length`, measurement.length === null ? null : length(measurement.length)],
    [gt`Area`, area === null ? null : `${amount(area / meters ** 2)} ${unit}²`],
  ];
  return values.flatMap(([label, value]) => (value === null ? [] : [[label, value] as const]));
}

const MeasuredValues = (props: { readonly values: ReturnType<typeof useMeasuredValues> }) => (
  <div
    aria-hidden
    className={cn(CAD_SURFACE_CLASS, "grid grid-cols-[auto_auto] gap-x-2 px-2 py-1 tabular-nums")}
  >
    {props.values.map(([label, value]) => (
      <div key={label} className="contents">
        <span className="text-muted-foreground">{label}</span>
        <span className="text-end">{value}</span>
      </div>
    ))}
  </div>
);
