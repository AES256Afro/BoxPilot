import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useEffect, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ShellHostProvider, TopBarSlotProvider } from "../shell/TopBarSlot";
import { drawSlowly, onceDrawn } from "../testDrawn";
import {
  Button, Checkbox, CodeBlock, EmptyState, Field, JobProgress, KeyValue, Notice, PageHeader, Panel, Progress, SearchField, SecretInput, Segmented, Select, Sheet,
  Switch, Table, Tabs, Tag, TextInput, Textarea, Toolbar, saveFile, useUrlParam,
} from ".";

/*
 * The console's page kit (M33.8): each component's names, states and keyboard, as assistive
 * technology meets them. The looks are checked in the gallery's screenshots.
 */

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); window.history.replaceState(null, "", "/"); });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("PageHeader", () => {
  it("names the page in the shell's bar after the server, and puts the verdict and facts first", () => {
    const slot = document.createElement("div");
    document.body.appendChild(slot);
    render(
      <TopBarSlotProvider value={slot}>
        <ShellHostProvider value="homebox">
          <main><PageHeader title="Services" status={{ status: "danger", label: "2 failed" }} meta={<><b>142</b> units</>} actions={<button type="button">Read again</button>} /></main>
        </ShellHostProvider>
      </TopBarSlotProvider>,
    );
    const heading = screen.getByRole("heading", { level: 1, name: "Services" });
    expect(slot.contains(heading)).toBe(true);
    expect(heading.closest(".cc-crumb")?.querySelector(".cc-crumb__host")?.textContent).toBe("homebox");
    const main = screen.getByRole("main");
    expect(within(main).getByText("2 failed").closest(".ui-chip")?.getAttribute("data-status")).toBe("danger");
    expect(main.querySelector(".ui-page-header__meta")?.textContent).toBe("142 units");
    expect(within(main).getByRole("button", { name: "Read again" })).toBeTruthy();
    slot.remove();
  });

  it("keeps what the page is for behind a toggle, and draws the name in place without a shell", () => {
    render(<PageHeader title="Logs" about="Any journal, unit or container." />);
    expect(screen.getByRole("heading", { level: 1, name: "Logs" }).closest(".cc-crumb")?.querySelector(".cc-crumb__host")?.textContent).toBe("boxpilot");
    const toggle = screen.getByRole("button", { name: "About Logs" });
    const about = document.getElementById(toggle.getAttribute("aria-controls") ?? "");
    expect(about?.hidden).toBe(true);
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(about?.hidden).toBe(false);
  });
});

describe("Panel", () => {
  it("is a region named by its title, with its count in the heading, facts, a body and a footer", () => {
    render(<Panel title="Alerts" count={{ status: "warning", label: "2" }} meta="each opens its page" footer="read 1m ago"><p>rows</p></Panel>);
    const region = screen.getByRole("region", { name: "Alerts" });
    expect(within(region).getByRole("heading", { level: 2 }).textContent).toBe("Alerts, 2");
    expect(region.querySelector(".ui-panel__count")?.getAttribute("data-status")).toBe("warning");
    expect(within(region).getByText("each opens its page")).toBeTruthy();
    expect(within(region).getByText("read 1m ago").tagName).toBe("FOOTER");
    cleanup();
    render(<Panel title="Units" count={12} level={3} padded label="Units, 12 of 214"><p>rows</p></Panel>);
    expect(screen.getByRole("heading", { level: 3, name: "Units, 12" })).toBeTruthy();
    // A label names the region when the title alone would not do (Repair's "Critical, 2").
    expect(screen.getByRole("region", { name: "Units, 12 of 214" }).classList.contains("ui-panel--padded")).toBe(true);
  });
});

describe("Field and the text controls", () => {
  it("gives the control its label, hint and error, and marks it invalid", () => {
    render(<Field label="Hostname" hint="Letters, digits and hyphens" error="Too long" required><TextInput value="x" onChange={() => undefined} /></Field>);
    const input = screen.getByRole("textbox", { name: /Hostname/ });
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.hasAttribute("required")).toBe(true);
    const described = (input.getAttribute("aria-describedby") ?? "").split(" ").map((id) => document.getElementById(id)?.textContent);
    expect(described).toEqual(["Too long", "Letters, digits and hyphens"]);
  });

  it("reports each change's value, in a textarea too", () => {
    const onValueChange = vi.fn();
    render(<><Field label="Note"><Textarea value="" onValueChange={onValueChange} /></Field><TextInput aria-label="Path" mono value="" onValueChange={onValueChange} /></>);
    fireEvent.change(screen.getByRole("textbox", { name: "Note" }), { target: { value: "hello" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Path" }), { target: { value: "/srv" } });
    expect(onValueChange.mock.calls).toEqual([["hello"], ["/srv"]]);
    expect(screen.getByRole("textbox", { name: "Path" }).classList.contains("ui-input--mono")).toBe(true);
  });

  it("masks a secret until asked, and never offers it to autofill or spell-check", () => {
    const { container } = render(<Field label="API token"><SecretInput value="s3cr3t" onChange={() => undefined} /></Field>);
    const input = container.querySelector("input") as HTMLInputElement;
    expect(screen.getByLabelText("API token")).toBe(input);
    expect(input.type).toBe("password");
    expect(input.getAttribute("autocomplete")).toBe("off");
    expect(input.getAttribute("spellcheck")).toBe("false");
    const reveal = screen.getByRole("button", { name: "Show" });
    expect(reveal.getAttribute("aria-controls")).toBe(input.id);
    fireEvent.click(reveal);
    expect(input.type).toBe("text");
    fireEvent.click(screen.getByRole("button", { name: "Hide" }));
    expect(input.type).toBe("password");
  });
});

describe("Select", () => {
  it("is the browser's own select with the field's label and a placeholder", () => {
    const onValueChange = vi.fn();
    render(<Field label="Since"><Select value="" placeholder="Any time" onValueChange={onValueChange} options={[{ value: "1h", label: "Last hour" }, { value: "1d", label: "Last day" }]} /></Field>);
    const select = screen.getByRole("combobox", { name: "Since" });
    expect(within(select).getAllByRole("option").map((option) => option.textContent)).toEqual(["Any time", "Last hour", "Last day"]);
    fireEvent.change(select, { target: { value: "1d" } });
    expect(onValueChange).toHaveBeenCalledWith("1d");
  });
});

describe("Switch and Checkbox", () => {
  it("says on or off, flips with a click on it or its label, and reads its tier", () => {
    function Harness() {
      const [on, setOn] = useState(false);
      return <Switch label="Automatic security updates" description="Installs them overnight" risk="medium" checked={on} onChange={setOn} />;
    }
    render(<Harness />);
    const control = screen.getByRole("switch", { name: "Automatic security updates" });
    expect(control.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(control);
    expect(control.getAttribute("aria-checked")).toBe("true");
    expect(control.textContent).toContain("On");
    const described = (control.getAttribute("aria-describedby") ?? "").split(" ").map((id) => document.getElementById(id)?.textContent);
    expect(described).toEqual(["Installs them overnight", "Medium risk: shows a preview and asks you to confirm."]);
    expect(screen.getByText("Med").closest(".ui-risk")).not.toBeNull();
  });

  it("is a real checkbox under the drawn box, with a mixed state", () => {
    const onChange = vi.fn();
    render(<><Checkbox label="Include volumes" description="Named volumes too" onChange={onChange} /><Checkbox label="All apps" indeterminate /></>);
    const box = screen.getByRole("checkbox", { name: "Include volumes" });
    fireEvent.click(box);
    expect(onChange).toHaveBeenCalledWith(true);
    expect(document.getElementById(box.getAttribute("aria-describedby") ?? "")?.textContent).toBe("Named volumes too");
    expect((screen.getByRole("checkbox", { name: "All apps" }) as HTMLInputElement).indeterminate).toBe(true);
  });
});

describe("Segmented", () => {
  it("is a radio group: arrow keys move the choice, and only the chosen one is a tab stop", () => {
    function Harness() {
      const [value, setValue] = useState<"common" | "failed" | "all">("common");
      return <Segmented label="Which units" value={value} onChange={setValue} options={[{ value: "common", label: "Common", count: 12 }, { value: "failed", label: "Failed", count: 1 }, { value: "all", label: "All" }]} />;
    }
    render(<Harness />);
    const group = screen.getByRole("radiogroup", { name: "Which units" });
    const common = within(group).getByRole("radio", { name: "Common 12" });
    expect(common.getAttribute("aria-checked")).toBe("true");
    expect(within(group).getAllByRole("radio").map((radio) => radio.tabIndex)).toEqual([0, -1, -1]);
    common.focus();
    fireEvent.keyDown(common, { key: "ArrowRight" });
    expect(within(group).getByRole("radio", { name: "Failed 1" }).getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(within(group).getByRole("radio", { name: "Failed 1" }));
  });
});

describe("Tabs", () => {
  it("marks the strip while tabs sit past its right edge, and clears the mark once scrolled to the end (audit V2.3)", () => {
    const width = (element: Element, client: number, scroll: number) => {
      Object.defineProperty(element, "clientWidth", { configurable: true, value: client });
      Object.defineProperty(element, "scrollWidth", { configurable: true, value: scroll });
    };
    const many = ["One", "Two", "Three", "Four", "Five"].map((label) => ({ id: label.toLowerCase(), label }));
    const { rerender } = render(<Tabs label="Many" tabs={many}>{(id) => <p>{id}</p>}</Tabs>);
    const list = screen.getByRole("tablist", { name: "Many" });
    expect(list.hasAttribute("data-more")).toBe(false);
    width(list, 300, 520);
    fireEvent.scroll(list);
    expect(list.hasAttribute("data-more")).toBe(true);
    list.scrollLeft = 220;
    fireEvent.scroll(list);
    expect(list.hasAttribute("data-more")).toBe(false);
    rerender(<Tabs label="Many" tabs={many.slice(0, 2)}>{(id) => <p>{id}</p>}</Tabs>);
    width(list, 300, 300);
    list.scrollLeft = 0;
    fireEvent.scroll(list);
    expect(list.hasAttribute("data-more")).toBe(false);
  });

  const tabs = [{ id: "disks", label: "Disks", count: 3 }, { id: "shares", label: "Shares", status: "warning" as const, statusLabel: "1 needs a look" }, { id: "swap", label: "Swap" }];

  it("follows the ARIA tabs pattern: one tab stop, arrows and Home and End, a named panel", () => {
    render(<Tabs label="Storage" tabs={tabs}>{(id) => <p>{id} panel</p>}</Tabs>);
    const list = screen.getByRole("tablist", { name: "Storage" });
    const disks = within(list).getByRole("tab", { name: "Disks 3" });
    expect(disks.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tabpanel", { name: "Disks 3" }).textContent).toBe("disks panel");
    disks.focus();
    fireEvent.keyDown(disks, { key: "End" });
    expect(document.activeElement).toBe(within(list).getByRole("tab", { name: "Swap" }));
    expect(screen.getByRole("tabpanel").textContent).toBe("swap panel");
    fireEvent.keyDown(document.activeElement as Element, { key: "ArrowRight" });
    expect(screen.getByRole("tabpanel").textContent).toBe("disks panel");
    expect(within(list).getByRole("tab", { name: "Shares, 1 needs a look" })).toBeTruthy();
  });

  it("keeps the open tab in the address when asked, and opens the one the address names", () => {
    window.history.replaceState(null, "", "/?view=storage&tab=shares");
    render(<Tabs label="Storage" tabs={tabs} urlParam="tab">{(id) => <p>{id} panel</p>}</Tabs>);
    expect(screen.getByRole("tabpanel").textContent).toBe("shares panel");
    fireEvent.click(screen.getByRole("tab", { name: "Swap" }));
    expect(window.location.search).toBe("?view=storage&tab=swap");
    fireEvent.click(screen.getByRole("tab", { name: "Disks 3" }));
    expect(window.location.search).toBe("?view=storage");
  });

  it("ignores a tab the address names that does not exist", () => {
    window.history.replaceState(null, "", "/?tab=nothing");
    function Probe() { const [value] = useUrlParam("tab", ["a", "b"] as const, "a"); return <p>{value}</p>; }
    render(<Probe />);
    expect(screen.getByText("a")).toBeTruthy();
  });
});

describe("KeyValue, Notice, EmptyState, Tag", () => {
  it("lists facts as label and value pairs, with a status's mark", () => {
    render(<KeyValue layout="strip" items={[{ id: "ufw", label: "UFW", value: "active", status: "good" }, { id: "rules", label: "Rules", value: "10", mono: true }]} />);
    const terms = screen.getAllByRole("term").map((term) => term.textContent);
    const values = screen.getAllByRole("definition").map((value) => value.textContent);
    expect(terms).toEqual(["UFW", "Rules"]);
    expect(values).toEqual(["active", "10"]);
    expect(screen.getByText("active").closest(".ui-kv__item")?.getAttribute("data-status")).toBe("good");
  });

  it("announces a notice only when asked, as an alert for trouble, and can be dismissed", () => {
    const onDismiss = vi.fn();
    render(<><Notice tone="danger" live title="The journal could not be read" onDismiss={onDismiss}>Try again in a moment.</Notice><Notice tone="info" title="Quiet" /></>);
    expect(screen.getByRole("alert").textContent).toContain("The journal could not be read");
    expect(screen.queryByRole("status")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(onDismiss).toHaveBeenCalled();
  });

  it("says what is empty and offers the one action", () => {
    render(<EmptyState title="No backups yet" action={<button type="button">Back up now</button>}>Each app's first backup appears here.</EmptyState>);
    expect(screen.getByText("No backups yet")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Back up now" })).toBeTruthy();
  });

  it("says who can reach something and what a tier asks, in words", () => {
    render(<><Tag reach="lan" /><Tag reach="tailnet" /><Tag tier="high" /><Tag tone="info">ext4</Tag></>);
    expect(screen.getByText("LAN").closest(".ui-tag")?.textContent).toBe("LAN: reachable from the local network");
    expect(screen.getByText("High").closest(".ui-tag")?.textContent).toBe("High risk");
    expect(screen.getByText("High").closest(".ui-tag")?.querySelector("svg")).not.toBeNull();
    expect(screen.getByText("ext4").className).toContain("ui-tag--info");
  });
});

describe("Toolbar and SearchField", () => {
  it("groups the controls under a name, and clears the search with Escape or its button", () => {
    function Harness() {
      const [value, setValue] = useState("dock");
      return <Toolbar label="Units" search={{ value, onValueChange: setValue, label: "Filter units" }} actions={<button type="button">Read again</button>} />;
    }
    render(<Harness />);
    const group = screen.getByRole("group", { name: "Units" });
    const search = within(group).getByRole("searchbox", { name: "Filter units" }) as HTMLInputElement;
    expect(search.value).toBe("dock");
    fireEvent.keyDown(search, { key: "Escape" });
    expect(search.value).toBe("");
    fireEvent.change(search, { target: { value: "ssh" } });
    fireEvent.click(within(group).getByRole("button", { name: "Clear filter units" }));
    expect(search.value).toBe("");
  });

  it("leaves Escape alone when there is nothing to clear, so a dialog can close", () => {
    const onKeyDown = vi.fn();
    render(<div onKeyDown={onKeyDown}><SearchField label="Filter" value="" onValueChange={() => undefined} /></div>);
    fireEvent.keyDown(screen.getByRole("searchbox"), { key: "Escape" });
    expect(onKeyDown).toHaveBeenCalled();
  });
});

describe("Sheet", () => {
  it("is a modal dialog that holds focus, closes on Escape and gives focus back", async () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      return <><button type="button" onClick={() => setOpen(true)}>Open journal</button>{open && <Sheet kicker="Journal" title="docker.service" onClose={() => setOpen(false)} footer={<button type="button">Read again</button>}><p>lines</p></Sheet>}</>;
    }
    render(<Harness />);
    const opener = screen.getByRole("button", { name: "Open journal" });
    opener.focus();
    fireEvent.click(opener);
    const dialog = screen.getByRole("dialog", { name: "docker.service" });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(document.activeElement).toBe(dialog);
    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Read again" }));
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("closes on an Escape pressed the moment it is drawn, when the page opened it by itself", async () => {
    // As an app's sheet opened by a link is, once the catalog has answered.
    function Harness() {
      const [open, setOpen] = useState(false);
      useEffect(() => { const answered = setTimeout(() => setOpen(true)); return () => clearTimeout(answered); }, []);
      return open ? <Sheet title="Jellyfin" onClose={onClose}><p>facts</p></Sheet> : <p>Reading…</p>;
    }
    const onClose = vi.fn();
    drawSlowly();
    onceDrawn('[role="dialog"]', () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
    render(<Harness />);
    await screen.findByRole("dialog", { name: "Jellyfin" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("gives focus to the page's content when what opened it has gone, rather than to nothing", () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      // The opener unmounts as the sheet opens, as Storage's "Share…" does when it changes tab.
      return <main id="content" tabIndex={-1}>{open ? <Sheet title="Add a share" onClose={() => setOpen(false)}><p>form</p></Sheet> : <button type="button" onClick={() => setOpen(true)}>Share…</button>}</main>;
    }
    render(<Harness />);
    const opener = screen.getByRole("button", { name: "Share…" });
    opener.focus();
    fireEvent.click(opener);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement?.id).toBe("content");
  });

  it("closes from its button and from the backdrop, not from a press inside", () => {
    const onClose = vi.fn();
    render(<Sheet title="Share a folder" side="center" onClose={onClose}><p>form</p></Sheet>);
    fireEvent.mouseDown(screen.getByText("form"));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    fireEvent.mouseDown(document.querySelector(".ui-sheet-backdrop") as Element);
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});

describe("a sheet that is a form", () => {
  it("opens with the keyboard in its first field, and does not take it back when the page draws again", () => {
    function Harness() {
      const [name, setName] = useState("");
      const [late, setLate] = useState(false);
      return (
        <Sheet title="Add a user" onClose={() => undefined} footer={<button type="button" onClick={() => setLate(true)}>More</button>}>
          {late && <input aria-label="Earlier field" />}
          <input type="hidden" value="x" readOnly />
          <input aria-label="Switched off" disabled />
          <input aria-label="Username" value={name} onChange={(event) => setName(event.target.value)} />
          <textarea aria-label="Note" />
        </Sheet>
      );
    }
    render(<Harness />);
    const username = screen.getByRole("textbox", { name: "Username" });
    expect(document.activeElement).toBe(username);
    fireEvent.change(username, { target: { value: "alex" } });
    expect(document.activeElement).toBe(username);
    // Somewhere else by choice, then a field appears above: focus stays where it was put.
    const more = screen.getByRole("button", { name: "More" });
    more.focus();
    fireEvent.click(more);
    expect(screen.getByRole("textbox", { name: "Earlier field" })).toBeTruthy();
    expect(document.activeElement).toBe(more);
  });

  // Activity's first input is "Filter jobs": on a phone, opening it raised the keyboard over the list.
  it("leaves the keyboard down on a touch device, and in a sheet that asks to keep focus on itself", () => {
    const body = <><input aria-label="Filter jobs" type="search" /><p>Jobs</p></>;
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(pointer: coarse)", media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
    render(<Sheet title="Add a user" onClose={() => undefined}>{body}</Sheet>);
    expect(document.activeElement).toBe(screen.getByRole("dialog", { name: "Add a user" }));
    cleanup();
    vi.unstubAllGlobals();
    // A mouse and a keyboard: the first field still, unless the sheet is one that is read, not filled in.
    render(<Sheet title="Add a user" onClose={() => undefined}>{body}</Sheet>);
    expect(document.activeElement).toBe(screen.getByRole("searchbox", { name: "Filter jobs" }));
    cleanup();
    render(<Sheet title="Activity" focusFirstField={false} onClose={() => undefined}>{body}</Sheet>);
    expect(document.activeElement).toBe(screen.getByRole("dialog", { name: "Activity" }));
  });

  it("submits on Enter through its main button, and not while that button is disabled", () => {
    const onSubmit = vi.fn();
    function Harness() {
      const [port, setPort] = useState("");
      return (
        <Sheet title="Add a rule" side="center" onClose={() => undefined} onSubmit={onSubmit} footer={<><Button>Cancel</Button><Button variant="primary" type="submit" disabled={!port}>Add rule</Button></>}>
          <input aria-label="Port" value={port} onChange={(event) => setPort(event.target.value)} />
        </Sheet>
      );
    }
    render(<Harness />);
    const dialog = screen.getByRole("dialog", { name: "Add a rule" });
    const form = dialog.querySelector("form") as HTMLFormElement;
    // The body and the foot are both inside the form, so the foot's submit button is the form's.
    expect(form.contains(screen.getByRole("textbox", { name: "Port" }))).toBe(true);
    const add = within(dialog).getByRole("button", { name: "Add rule" }) as HTMLButtonElement;
    expect(add.form).toBe(form);
    fireEvent.click(add);
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole("textbox", { name: "Port" }), { target: { value: "8096" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(onSubmit).not.toHaveBeenCalled();
    // What Enter in a field does in a browser: the form is submitted.
    fireEvent.submit(form);
    expect(onSubmit).toHaveBeenCalledTimes(1);
    fireEvent.click(add);
    expect(onSubmit).toHaveBeenCalledTimes(2);
  });

  it("draws no form of its own without onSubmit, so a sheet with its own form is as it was", () => {
    render(<Sheet title="Share a folder" onClose={() => undefined} footer={<button type="submit" form="own">Share</button>}><form id="own"><input aria-label="Folder" /></form></Sheet>);
    expect(document.querySelectorAll("form").length).toBe(1);
    expect((screen.getByRole("button", { name: "Share" }) as HTMLButtonElement).form?.id).toBe("own");
  });
});

describe("Caps Lock on a secret", () => {
  const key = (capsLock: boolean) => ({ key: "a", modifierCapsLock: capsLock });

  it("says so under the field while the key is on, as the field's description, and stops when it is off or the field is left", () => {
    render(<Field label="Password" hint="Twelve characters or more."><SecretInput value="" onChange={() => undefined} /></Field>);
    const input = screen.getByLabelText("Password");
    expect(screen.queryByText("Caps Lock is on")).toBeNull();
    const before = input.getAttribute("aria-describedby");
    fireEvent.keyDown(input, key(true));
    const hint = screen.getByText("Caps Lock is on");
    expect(hint.closest(".ui-secret")).not.toBeNull();
    expect(input.getAttribute("aria-describedby")?.split(" ")).toContain(hint.id);
    // The field's own hint is still read with it.
    expect(input.getAttribute("aria-describedby")).toContain(before ?? "");
    fireEvent.keyUp(input, key(false));
    expect(screen.queryByText("Caps Lock is on")).toBeNull();
    expect(input.getAttribute("aria-describedby")).toBe(before);
    fireEvent.keyDown(input, key(true));
    expect(screen.getByText("Caps Lock is on")).toBeTruthy();
    fireEvent.blur(input);
    expect(screen.queryByText("Caps Lock is on")).toBeNull();
  });

  it("still passes the page's own key and blur handlers", () => {
    const onKeyDown = vi.fn(); const onBlur = vi.fn();
    render(<SecretInput aria-label="Token" value="" onChange={() => undefined} onKeyDown={onKeyDown} onBlur={onBlur} />);
    const input = screen.getByLabelText("Token");
    fireEvent.keyDown(input, key(true));
    fireEvent.blur(input);
    expect(onKeyDown).toHaveBeenCalledTimes(1);
    expect(onBlur).toHaveBeenCalledTimes(1);
  });
});

describe("CodeBlock and Progress", () => {
  it("shows the text exactly, names it, and copies it or says it could not", async () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    render(<CodeBlock label="Journal for docker.service" meta="2 lines">{"one\ntwo"}</CodeBlock>);
    const pre = screen.getByLabelText("Journal for docker.service");
    expect(pre.textContent).toBe("one\ntwo");
    expect(pre.tabIndex).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith("one\ntwo"));
    expect(await screen.findByRole("button", { name: "Copied" })).toBeTruthy();
    cleanup();
    vi.stubGlobal("navigator", { ...navigator, clipboard: undefined });
    render(<CodeBlock label="Output" empty="Nothing yet">{""}</CodeBlock>);
    expect(screen.getByText("Nothing yet")).toBeTruthy();
  });

  it("is a progressbar with a value, and indeterminate without one", () => {
    render(<><Progress label="Backing up Immich" value={62} detail="62%" /><Progress label="Restarting" /></>);
    const known = screen.getByRole("progressbar", { name: "Backing up Immich" });
    expect(known.getAttribute("aria-valuenow")).toBe("62");
    expect(known.getAttribute("aria-valuetext")).toBe("62%");
    const unknown = screen.getByRole("progressbar", { name: "Restarting" });
    expect(unknown.hasAttribute("aria-valuenow")).toBe(false);
  });
});

describe("JobProgress", () => {
  it("follows a job to its end, shows its newest line and its output, and says when it finished", async () => {
    // The job runs until the test finishes it, however many reads happen in between: the reads
    // come every 10 ms, and a job that finished on the second read could be done before a slow
    // runner looked at the running bar.
    let state = "applying";
    let reads = 0;
    const onDone = vi.fn();
    vi.stubGlobal("EventSource", undefined);
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url === "/api/v1/jobs/job-1") {
        reads += 1;
        return json({ job: { id: "job-1", type: "op:service.action", title: "Control a system service", state, risk: "medium", error: null, result: null, steps: [], approvals: [], createdAt: "2026-09-29T10:00:00Z", updatedAt: "2026-09-29T10:00:41Z" } });
      }
      if (url === "/api/v1/jobs/job-1/output") return json({ output: "stopping\nstarted docker\n", state });
      return json({ error: "unexpected" }, 404);
    }));
    render(<JobProgress jobId="job-1" title="Restart docker.service" onDone={onDone} pollMs={10} />);
    expect(await screen.findByText("Running")).toBeTruthy();
    expect(screen.getByRole("progressbar", { name: "Restart docker.service: Running" }).hasAttribute("aria-valuenow")).toBe(false);
    // It keeps reading while the job runs, and a running read changes nothing. Reads go one at a
    // time, so a second one starting means the first has been handled.
    const seen = reads;
    await vi.waitFor(() => expect(reads).toBeGreaterThan(seen + 1));
    expect(screen.getByRole("progressbar", { name: "Restart docker.service: Running" }).hasAttribute("aria-valuenow")).toBe(false);
    expect(onDone).not.toHaveBeenCalled();

    state = "completed";
    await vi.waitFor(() => expect(screen.getByText("Completed")).toBeTruthy());
    expect(screen.getByRole("progressbar", { name: "Restart docker.service: Completed" }).getAttribute("aria-valuenow")).toBe("100");
    expect(screen.queryByRole("progressbar", { name: "Restart docker.service: Running" })).toBeNull();
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(screen.getByText("41s")).toBeTruthy();
    await vi.waitFor(() => expect(screen.getByText("started docker")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Show output" }));
    expect(screen.getByLabelText("Output for Restart docker.service").textContent).toContain("stopping");
  });

  it("says so when the job has left the history", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ error: "Job not found" }, 404)));
    render(<JobProgress jobId="gone" title="An old backup" />);
    expect(await screen.findByText("An old backup is no longer in the job history.")).toBeTruthy();
  });
});

describe("Table, sorted", () => {
  it("sorts by a column from its header and says which way with aria-sort", () => {
    const rows = [{ name: "sdb", temp: 38 }, { name: "nvme0n1", temp: 41 }, { name: "sda", temp: null }];
    render(<Table caption="Drives" rows={rows} rowKey={(row) => row.name} columns={[
      { id: "name", header: "Drive", sortValue: (row) => row.name, cell: (row) => row.name },
      { id: "temp", header: "Temp", numeric: true, sortValue: (row) => row.temp, cell: (row) => (row.temp === null ? "—" : `${row.temp}°C`) },
    ]} />);
    const names = () => screen.getAllByRole("row").slice(1).map((row) => row.firstChild?.textContent);
    expect(names()).toEqual(["sdb", "nvme0n1", "sda"]);
    fireEvent.click(screen.getByRole("button", { name: "Temp" }));
    expect(screen.getByRole("columnheader", { name: "Temp" }).getAttribute("aria-sort")).toBe("ascending");
    expect(names()).toEqual(["sdb", "nvme0n1", "sda"]);
    fireEvent.click(screen.getByRole("button", { name: "Temp" }));
    expect(names()).toEqual(["nvme0n1", "sdb", "sda"]);
    fireEvent.click(screen.getByRole("button", { name: "Drive" }));
    expect(names()).toEqual(["nvme0n1", "sda", "sdb"]);
    expect(screen.getByRole("columnheader", { name: "Temp" }).getAttribute("aria-sort")).toBe("none");
  });
});

describe("saveFile", () => {
  it("downloads under the name given, and releases the blob only after the click has returned (code audit 8.1)", () => {
    vi.useFakeTimers();
    const created: Blob[] = [];
    const revoked: string[] = [];
    vi.stubGlobal("URL", Object.assign(Object.create(URL), { createObjectURL: (blob: Blob) => { created.push(blob); return "blob:one"; }, revokeObjectURL: (url: string) => revoked.push(url) }));
    const clicked: Array<{ href: string; download: string }> = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { clicked.push({ href: this.getAttribute("href") ?? "", download: this.download }); });
    try {
      saveFile("notes.md", "# Notes", "text/markdown");
      expect(clicked).toEqual([{ href: "blob:one", download: "notes.md" }]);
      expect(created[0].type).toBe("text/markdown");
      expect(revoked).toEqual([]);
      vi.runAllTimers();
      expect(revoked).toEqual(["blob:one"]);
    } finally {
      click.mockRestore();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});
