import { Fragment, useRef, type ReactNode } from "react";
import { cx } from "./types";
import { useFit } from "./useFit";

export interface DockItem {
  id: string;
  /** The area's name, read out in full. */
  label: string;
  /** The word shown under the icon, when the full name is too long for it ("VMs"). */
  short?: string;
  /** What is drawn: an icon, or the area's two-letter mark from the navigation. */
  icon: ReactNode;
  /** A count waiting in that area (14 updates). */
  badge?: number | string;
  /** Read after the count: "14 waiting". */
  badgeLabel?: string;
  current?: boolean;
  /** Starts a new group: a thin rule is drawn before it. */
  separatorBefore?: boolean;
  /**
   * How much room the item needs to be shown, for a page whose dock cannot fit everything: 1 always,
   * 2 not on a phone, 3 only on a wide screen, "overflow" only when something else is hidden (the
   * button that shows the rest). The page's stylesheet decides the widths; without it all show.
   */
  priority?: 1 | 2 | 3 | "overflow";
}

export interface DockProps {
  items: DockItem[];
  onSelect: (id: string) => void;
  /** The navigation's name for assistive technology. */
  label?: string;
  /** Drawn before the items, such as the rail's logo (M33.7). Decoration: give it aria-hidden. */
  lead?: ReactNode;
  className?: string;
  /**
   * A row that must never run out sideways: when it would, data-fit on the nav says "2" (hide the
   * priority 3 items and show "overflow") and then "1" (hide priority 2 as well), for the page's
   * stylesheet to apply. "column" is the same for a dock stood on its side, measured by its
   * height, with two steps before those: "compact" and "tight", the items drawn closer.
   */
  fit?: boolean | "column";
}

const fitLevels = ["2", "1"] as const;
const columnLevels = ["compact", "tight", "2", "1"] as const;
const noLevels = [] as const;

/**
 * The admin areas as a row of buttons, as on the Launcher's home screen, each with its name under
 * its icon so none has to be guessed. Each button is read by its full name and its count. The
 * page's styles may stand it on its side as a rail (Ops), where the name shows on hover and focus.
 */
export function Dock({ items, onSelect, label = "Admin areas", lead, className, fit = false }: DockProps) {
  const nav = useRef<HTMLElement>(null);
  const list = useRef<HTMLUListElement>(null);
  useFit(nav, list, fit === "column" ? columnLevels : fit ? fitLevels : noLevels, items.map((item) => `${item.id}:${item.badge ?? ""}`).join(" "), fit === "column" ? "y" : "x");
  return (
    <nav ref={nav} className={cx("ui-dock", className)} aria-label={label}>
      {lead}
      <ul ref={list}>
        {items.map((item) => {
          const counted = item.badge !== undefined && item.badge !== "";
          const name = counted ? `${item.label}, ${item.badge} ${item.badgeLabel ?? "waiting"}` : item.label;
          const priority = item.priority === undefined ? undefined : String(item.priority);
          return (
            <Fragment key={item.id}>
              {item.separatorBefore && <li className="ui-dock__separator" data-priority={priority} data-before={item.id} aria-hidden="true" />}
              <li data-priority={priority} data-area={item.id}>
                <button type="button" className="ui-dock__item" aria-current={item.current ? "page" : undefined} onClick={() => onSelect(item.id)}>
                  <span className="ui-dock__icon" aria-hidden="true">
                    {item.icon}
                    {counted && <span className="ui-dock__badge">{item.badge}</span>}
                  </span>
                  <span className="ui-dock__label" aria-hidden="true">{item.short ?? item.label}</span>
                  <span className="ui-visually-hidden">{name}</span>
                </button>
              </li>
            </Fragment>
          );
        })}
      </ul>
    </nav>
  );
}
