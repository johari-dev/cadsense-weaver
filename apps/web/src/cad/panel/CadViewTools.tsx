import { T, useGT, useMessages, msg } from "gt-react";
import { MaximizeIcon, Rotate3dIcon, RulerIcon, UngroupIcon } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";

import { Button } from "../../components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../../components/ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "../../components/ui/popover";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { cn } from "../../lib/utils";
import { ModelAnchor } from "../edit/ModelAnchor";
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
  readonly onMeasure: (measuring: boolean) => void;
  /** From 0, assembled, to 1. */
  readonly exploded: number;
  readonly onExplode: (amount: number) => void;
}) {
  const { viewer, measuring, exploded } = props;
  const gt = useGT();
  const m = useMessages();
  const disabled = viewer === null;
  const apart = exploded > 0 ? gt`Pull parts apart, on` : gt`Pull parts apart`;
  return (
    <>
      <SharedTooltipTrigger
        label={gt`Measure`}
        render={
          <Button
            size="icon-xs"
            variant="ghost-muted"
            disabled={disabled}
            aria-label={gt`Measure`}
            aria-pressed={measuring}
            data-pressed={measuring ? "" : undefined}
            onClick={() => props.onMeasure(!measuring)}
          >
            <RulerIcon aria-hidden />
          </Button>
        }
      />
      <Popover>
        <SharedTooltipTrigger
          label={gt`Pull parts apart`}
          render={
            <PopoverTrigger
              disabled={disabled}
              render={
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={apart}
                  data-pressed={exploded > 0 ? "" : undefined}
                />
              }
            >
              <UngroupIcon aria-hidden />
            </PopoverTrigger>
          }
        />
        <PopoverPopup side="top" padding="compact" width="sm">
          <label className="flex items-center gap-2 text-xs">
            <T>Pull parts apart</T>
            <input
              type="range"
              min={0}
              max={1}
              step={0.01}
              value={exploded}
              onChange={(event) => props.onExplode(Number(event.currentTarget.value))}
              className="min-w-0 flex-1 accent-primary"
            />
          </label>
        </PopoverPopup>
      </Popover>
      <Menu>
        <SharedTooltipTrigger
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
        <MenuPopup side="top" align="center">
          <MenuItem onClick={() => viewer?.setView("fit")}>
            <MaximizeIcon aria-hidden />
            <T>Fit to panel</T>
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

/** Mount it while a model is live. The viewer forgets the amount whenever it shows another model. */
export function CadExplode(props: { readonly viewer: CadViewer; readonly amount: number }) {
  const { viewer, amount } = props;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drives the viewer, which lives outside React
  useEffect(() => viewer.setExplode(amount), [viewer, amount]);
  return null;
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
  readonly apart: boolean;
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
      {measurement === null ? null : props.apart ? (
        // The viewer says where a spot was before the parts were pulled apart, so do not point at it.
        <div className="absolute inset-x-2.5 bottom-24 flex justify-center">
          <MeasuredValues values={values} />
        </div>
      ) : (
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
    <ModelAnchor viewer={props.viewer} pick={pick} passive>
      {props.children}
    </ModelAnchor>
  );
}

function useMeasuredValues(measurement: CadMeasurement | null, unit: keyof typeof UNITS) {
  const gt = useGT();
  const { meters, digits } = UNITS[unit];
  const format = new Intl.NumberFormat(useFormattingLocale(), { maximumFractionDigits: digits });
  if (measurement === null) return [];
  const length = (value: number) => `${format.format(value / meters)} ${unit}`;
  const { distance, centerDistance, radius, area } = measurement;
  const values: ReadonlyArray<readonly [label: string, value: string | null]> = [
    [gt`Distance`, distance && length(distance.value)],
    [gt`Between centers`, centerDistance === null ? null : length(centerDistance)],
    [gt`Radius`, radius === null ? null : length(radius)],
    [gt`Length`, measurement.length === null ? null : length(measurement.length)],
    [gt`Area`, area === null ? null : `${format.format(area / meters ** 2)} ${unit}²`],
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
