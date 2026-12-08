import { useEffect, useState, useSyncExternalStore } from "react";
import { LookThumb } from "../../looks/LookThumb";
import { ACCENTS, DENSITIES, LOOKS, LOOK_SCOPES, STATUS_PALETTES, TEXT_SIZES, WALLPAPERS, lookById, type LookId } from "../../looks/looks";
import { useLook } from "../../looks/useLook";
import { Button, Segmented, Switch } from "../../ui";
import { handleRadioKeys } from "../../ui/radio";
import { useTheme } from "../../useTheme";
import { SIGNIN_STYLES, setSigninStyle, useSigninStyle } from "../signin/signinStyle";

/*
 * Settings → Appearance (M41): which look the whole interface is drawn in, and its small choices,
 * as docs/design-directions/05-looks.html drew it (settings). Picking a look applies it at once;
 * Keep this look or Go back, the way a display change is confirmed. Kept in this browser, like
 * light and dark, so a phone and a wall screen can each have their own.
 */

function useResolvedDark(): boolean {
  const { appearance } = useTheme();
  const query = typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia("(prefers-color-scheme: dark)") : null;
  const [deviceDark, setDeviceDark] = useState(query?.matches ?? true);
  useEffect(() => {
    if (!query) return undefined;
    const listener = () => setDeviceDark(query.matches);
    query.addEventListener("change", listener);
    return () => query.removeEventListener("change", listener);
  }, [query]);
  return appearance === "dark" || (appearance === "system" && deviceDark);
}

const modeWords = { both: "light and dark", light: "light only", dark: "dark only" } as const;

/*
 * The look before the one on trial, kept outside the panel: a look that goes around differently
 * redraws Settings (the sidebar lists the sections, or the tabs come back), and Keep this look and
 * Go back must still be there after it.
 */
let onTrialFrom: LookId | null = null;
const trialListeners = new Set<() => void>();
const setTrialFrom = (look: LookId | null) => { onTrialFrom = look; for (const listener of trialListeners) listener(); };
const subscribeTrial = (listener: () => void) => { trialListeners.add(listener); return () => { trialListeners.delete(listener); }; };
function useTrialFrom(): [LookId | null, (look: LookId | null) => void] {
  return [useSyncExternalStore(subscribeTrial, () => onTrialFrom, () => null), setTrialFrom];
}

// Each wallpaper as it looks in the scheme on screen: the --wall-* values in looks.css and styles.css.
const wall = (sea: string, sun: string, start: string, end: string) => `radial-gradient(80% 100% at 10% 0%, ${sea}, transparent 65%), radial-gradient(70% 90% at 100% 0%, ${sun}, transparent 62%), linear-gradient(160deg, ${start}, ${end})`;
const wallpaperPictures: Record<"light" | "dark", Record<(typeof WALLPAPERS)[number]["id"], string>> = {
  light: {
    sea: wall("rgba(150,200,222,.8)", "rgba(250,190,150,.75)", "#e4eef5", "#f6ece2"),
    dusk: wall("rgba(196,176,232,.75)", "rgba(246,176,150,.7)", "#e9e2f1", "#f5e4df"),
    meadow: wall("rgba(168,210,170,.75)", "rgba(246,214,150,.7)", "#e1ecdb", "#f4e8cf"),
    plain: "linear-gradient(160deg, #e8ecef, #e2e7eb)",
  },
  dark: {
    sea: wall("rgba(30,110,108,.8)", "rgba(210,108,44,.55)", "#193240", "#161e2c"),
    dusk: wall("rgba(92,70,150,.65)", "rgba(190,90,70,.42)", "#1f2940", "#33243f"),
    meadow: wall("rgba(40,110,70,.62)", "rgba(170,130,40,.4)", "#182a22", "#262618"),
    plain: "linear-gradient(160deg, #1b232b, #161d24)",
  },
};

export default function AppearancePanel() {
  const choice = useLook();
  const { appearance, setAppearance, appearances } = useTheme();
  const dark = useResolvedDark();
  // The look before the last one picked here, while the new one is on trial.
  const [previous, setPrevious] = useTrialFrom();
  const current = lookById(choice.look);
  const signinStyle = useSigninStyle();

  const pick = (look: LookId) => {
    if (look === choice.look) return;
    setPrevious(previous ?? choice.look);
    choice.update({ look });
  };

  return (
    <section className="settings-appearance" aria-labelledby="settings-appearance-title">
      <h2 id="settings-appearance-title" className="settings-appearance__title">Appearance</h2>
      <p className="settings-appearance__lead">How BoxPilot looks on every page. Kept in this browser, like light and dark.</p>

      <div className="settings-appearance__label"><span>Look</span><span>{LOOKS.length} looks</span></div>
      <div className="settings-looks" role="radiogroup" aria-label="Look" onKeyDown={(event) => handleRadioKeys(event, (next) => pick(next as LookId))}>
        {LOOKS.map((look) => (
          <button
            key={look.id}
            type="button"
            role="radio"
            aria-checked={look.id === choice.look}
            tabIndex={look.id === choice.look ? 0 : -1}
            data-value={look.id}
            className="settings-look"
            title={look.about}
            onClick={() => pick(look.id)}
          >
            <LookThumb look={look.id} dark={dark} className="settings-look__picture" />
            <span className="settings-look__name">{look.name}</span>
            <span className="settings-look__caption">{look.caption}</span>
          </button>
        ))}
        <div className="settings-look settings-look--soon" aria-hidden="true">
          <span className="settings-look__picture settings-look__picture--soon">+</span>
          <span className="settings-look__name">More later</span>
          <span className="settings-look__caption">Or make your own</span>
        </div>
      </div>

      <div className="settings-appearance__now" role="status">
        <span>Selected: <b>{current.name}</b> · {modeWords[current.modes]} · {choice.scope === "all" ? "every page" : "every page but Home"}</span>
        {previous !== null && <>
          <Button variant="primary" className="settings-appearance__keep" onClick={() => setPrevious(null)}>Keep this look</Button>
          <Button variant="ghost" onClick={() => { choice.update({ look: previous }); setPrevious(null); }}>Go back</Button>
        </>}
      </div>

      <div className="settings-appearance__rows">
        <div className="settings-appearance__row">
          <b>Light or dark</b>
          <small>{current.modes === "both" ? "Follows this device unless you choose." : `${current.name} is ${modeWords[current.modes]}.`}</small>
          <Segmented label="Light or dark" options={appearances.map((option) => ({ value: option.id, label: option.label }))} value={appearance} onChange={setAppearance} />
        </div>
        <div className="settings-appearance__row">
          <b>Where it applies</b>
          <small>Or keep today's Launcher on Home only.</small>
          <Segmented label="Where the look applies" options={LOOK_SCOPES.map((option) => ({ value: option.id, label: option.label }))} value={choice.scope} onChange={(scope) => choice.update({ scope })} />
        </div>
        <div className="settings-appearance__row">
          <b>Accent</b>
          <small>{current.personal ? "Buttons, selection and measured values." : `${current.name} keeps its own colours.`}</small>
          <div className="settings-swatches" role="radiogroup" aria-label="Accent" onKeyDown={(event) => handleRadioKeys(event, (next) => choice.update({ accent: next as typeof choice.accent }))}>
            {ACCENTS.map((accent) => (
              <button key={accent.id} type="button" role="radio" aria-checked={choice.accent === accent.id} aria-label={accent.label} tabIndex={choice.accent === accent.id ? 0 : -1} data-value={accent.id} className="settings-swatch" style={{ background: accent.swatch }} onClick={() => choice.update({ accent: accent.id })} />
            ))}
          </div>
        </div>
        <div className="settings-appearance__row">
          <b>Density</b>
          <small>Compact fits more rows on a page.</small>
          <Segmented label="Density" options={DENSITIES.map((option) => ({ value: option.id, label: option.label }))} value={choice.density} onChange={(density) => choice.update({ density })} />
        </div>
        <div className="settings-appearance__row">
          <b>Wallpaper</b>
          <small>{current.personal ? "Behind the glass." : `Used by Home + Ops and the Launcher.`}</small>
          <div className="settings-swatches" role="radiogroup" aria-label="Wallpaper" onKeyDown={(event) => handleRadioKeys(event, (next) => choice.update({ wallpaper: next as typeof choice.wallpaper }))}>
            {WALLPAPERS.map((wallpaper) => (
              <button key={wallpaper.id} type="button" role="radio" aria-checked={choice.wallpaper === wallpaper.id} aria-label={wallpaper.label} tabIndex={choice.wallpaper === wallpaper.id ? 0 : -1} data-value={wallpaper.id} className="settings-wallpaper" style={{ background: wallpaperPictures[dark ? "dark" : "light"][wallpaper.id] }} onClick={() => choice.update({ wallpaper: wallpaper.id })} />
            ))}
          </div>
        </div>
        <div className="settings-appearance__row">
          <b>Reduce transparency</b>
          <small>Solid panels instead of glass.</small>
          <Switch label="Reduce transparency" checked={choice.solid} onChange={(solid) => choice.update({ solid })} className="settings-appearance__switch" />
        </div>
        <div className="settings-appearance__row">
          <b>Text size</b>
          <small>Text and everything around it grow together, in every look.</small>
          <Segmented label="Text size" options={TEXT_SIZES.map((option) => ({ value: option.id, label: option.label }))} value={choice.textSize} onChange={(textSize) => choice.update({ textSize })} />
        </div>
        <div className="settings-appearance__row">
          <b>Stronger contrast</b>
          <small>Darker secondary text, firmer borders and solid panels. On by itself when this device asks for more contrast.</small>
          <Switch label="Stronger contrast" checked={choice.contrast} onChange={(contrast) => choice.update({ contrast })} className="settings-appearance__switch" />
        </div>
        <div className="settings-appearance__row">
          <b>Status colours</b>
          <small>{choice.look === "eink" ? "E-Ink keeps its greys and tells statuses apart by shape." : "Colour-blind safe shows good in blue instead of green. Warning and danger keep their marks' shapes."}</small>
          <Segmented label="Status colours" options={STATUS_PALETTES.map((option) => ({ value: option.id, label: option.label }))} value={choice.palette} onChange={(palette) => choice.update({ palette })} />
        </div>
        <div className="settings-appearance__row">
          <b>Sign-in screen</b>
          <small>What this browser shows before you sign in.</small>
          <Segmented label="Sign-in screen" options={SIGNIN_STYLES.map((option) => ({ value: option.id, label: option.label }))} value={signinStyle} onChange={setSigninStyle} />
        </div>
      </div>
    </section>
  );
}
