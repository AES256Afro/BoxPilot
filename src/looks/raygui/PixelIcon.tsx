import type { SVGProps } from "react";
import { iconPaths, type PixelIconName } from "./iconPaths";

/** One of raygui's 16 x 16 icons, in the text color. Decoration: what it marks is always said in words too. */
export function PixelIcon({ name, ...props }: { name: PixelIconName } & Omit<SVGProps<SVGSVGElement>, "children" | "name">) {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor" shapeRendering="crispEdges" aria-hidden="true" focusable="false" {...props}>
      <path d={iconPaths[name]} />
    </svg>
  );
}
