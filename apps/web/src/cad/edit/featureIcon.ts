import {
  BoxIcon,
  CircleIcon,
  DiamondIcon,
  type LucideIcon,
  PencilIcon,
  Repeat2Icon,
  SquareRoundCornerIcon,
  VariableIcon,
} from "lucide-react";

const FEATURE_ICONS: Readonly<Record<string, LucideIcon>> = {
  newSketch: PencilIcon,
  extrude: BoxIcon,
  hole: CircleIcon,
  fillet: SquareRoundCornerIcon,
  chamfer: DiamondIcon,
  linearPattern: Repeat2Icon,
  circularPattern: Repeat2Icon,
  assignVariable: VariableIcon,
};

export const featureIcon = (type: string) => FEATURE_ICONS[type] ?? BoxIcon;
