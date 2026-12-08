import { useEffect, useId, useState, type ReactNode } from "react";
import { describePortConflict, freePortAfter, type PortConflict } from "../../portConflict";
import { inspectOperation } from "../../operations";
import { Button, Checkbox, Field, Notice, SecretInput, Select, Sheet, Tag, TextInput, riskOf } from "../../ui";
import { compactValues, initialValues, installTier, runRead, withHostTimezone } from "./appState";
import type { LiveState, Manifest, Values } from "./types";

/*
 * Installing an app, or changing its settings (M33.11): a form in a sheet, a section for each kind
 * of setting the manifest asks for. The server prechecks it (ports in use, required settings)
 * before the operation is staged, and the approval dialog runs it as before. The ports are checked
 * once as the form opens too, so a taken one is said on its own box, with the next free one a press
 * away, before anything else is filled in.
 */

interface Precheck { ok?: boolean; errors?: string[]; conflicts?: PortConflict[]; error?: string; listeners?: unknown }
/** A taken port, on the box that asked for it. */
interface FieldConflict { conflict: PortConflict; free: number | null }

export interface ConfigSheetProps {
  manifest: Manifest;
  live: LiveState | null;
  mode: "install" | "reconfigure";
  csrfToken: string;
  /** What to send, and the whole form as it was filled in (to put back if the job does not complete). */
  onSubmit: (values: Values, form: Values) => void;
  onCancel: () => void;
  /** The form as it was last filled in, when its approval was cancelled or its job failed. */
  seed?: Values;
  /** An installed app's name by id, to say who holds a port that is taken. */
  appNameFor?: (id: string) => string | null;
  /** The ids of installed apps that run models (Ollama), for a setting whose choices are their models. */
  modelRunnerApps?: string[];
  /** Settings only: move a folder's data onto another drive (M64), for someone who may. */
  onMoveData?: (volumeId: string) => void;
}

/** The port a box holds, or null while it is empty or not a port. */
function portNumber(text: string): number | null {
  const trimmed = text.trim();
  if (!/^\d{1,5}$/.test(trimmed)) return null;
  const port = Number(trimmed);
  return port >= 1 && port <= 65535 ? port : null;
}

function Section({ title, children, hint }: { title: string; children: ReactNode; hint?: ReactNode }) {
  return (
    <fieldset className="catalog-form__section">
      <legend className="catalog-form__legend">{title}</legend>
      {hint && <p className="catalog-form__hint">{hint}</p>}
      <div className="catalog-form__fields">{children}</div>
    </fieldset>
  );
}

export function ConfigSheet({ manifest, live, mode, csrfToken, onSubmit, onCancel, seed, appNameFor = () => null, modelRunnerApps = [], onMoveData }: ConfigSheetProps) {
  const formId = useId();
  const foldersId = useId();
  const [values, setValues] = useState<Values>(() => seed ?? initialValues(manifest, live));
  // A port as it is being typed. Parsed at every keystroke, an emptied box got "0" put back in it
  // and the number could not be retyped; the text is held, and Save waits for a port it can read.
  const [portText, setPortText] = useState<Record<string, string>>(() => Object.fromEntries(Object.entries((seed ?? initialValues(manifest, live)).ports).map(([id, host]) => [id, String(host)])));
  // Secrets are never sent to the browser. These say which ones have a saved value, so the box can
  // read "Saved" instead of looking forgotten, and which the owner asked to clear on save.
  const savedSecrets = new Set(mode === "reconfigure" ? live?.state?.secretsSaved ?? [] : []);
  const [cleared, setCleared] = useState<string[]>([]);
  const [checking, setChecking] = useState(false);
  const [problems, setProblems] = useState<string[]>([]);
  const [taken, setTaken] = useState<Record<string, FieldConflict>>({});

  const precheck = async (send: Values, signal?: AbortSignal): Promise<{ response: Response; body: Precheck }> => {
    const response = await fetch(`/api/v1/catalog/${encodeURIComponent(manifest.id)}/precheck`, { method: "POST", signal, headers: { "Content-Type": "application/json", "X-BoxPilot-CSRF": csrfToken }, body: JSON.stringify({ values: send }) });
    return { response, body: (await response.json().catch(() => ({}))) as Precheck };
  };
  /** Each conflict goes to the box it is about (by the port's id, else by its number); the rest are returned. */
  const placeConflicts = (body: Precheck, ports: Record<string, number>): PortConflict[] => {
    const placed: Record<string, FieldConflict> = {};
    const loose: PortConflict[] = [];
    for (const conflict of Array.isArray(body.conflicts) ? body.conflicts : []) {
      const field = manifest.ports.find((port) => !port.fixed && port.id === conflict.id) ?? manifest.ports.find((port) => !port.fixed && conflict.id === undefined && ports[port.id] === conflict.port && port.protocol === conflict.protocol);
      if (!field || placed[field.id]) { loose.push(conflict); continue; }
      placed[field.id] = { conflict, free: freePortAfter(conflict, { inUse: body.listeners, alsoTaken: Object.entries(ports).filter(([id]) => id !== field.id).map(([, port]) => port) }) };
    }
    setTaken(placed);
    return loose;
  };

  // Once, as the form opens, with what it opens with. Advice: a refusal (a required setting still
  // empty) or a failure says nothing here; Continue checks again.
  useEffect(() => {
    const controller = new AbortController();
    const opened = seed ?? initialValues(manifest, live);
    precheck(compactValues(manifest, opened), controller.signal).then(({ response, body }) => { if (response.ok && !controller.signal.aborted) placeConflicts(body, opened.ports); }).catch(() => {});
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [manifest.id, csrfToken]);

  // The server's own time zone, for a time zone box still at the catalog's Etc/UTC on a first install.
  const asksTimezone = mode === "install" && !seed && manifest.env.some((entry) => entry.type === "timezone" && entry.default === "Etc/UTC" && !entry.fixed);
  useEffect(() => {
    if (!asksTimezone) return undefined;
    let active = true;
    inspectOperation<{ timezone?: string | null }>("system.settings.inspect").then(({ result }) => { if (active) setValues((current) => withHostTimezone(manifest, current, result?.timezone)); }).catch(() => {});
    return () => { active = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [asksTimezone, manifest.id]);
  // The drives and network shares already mounted on this server, offered for a folder field, so
  // attaching one to an app is a pick, not a typed path; and it needs no credentials, because the
  // drive or share was connected once under Storage.
  const [mountedFolders, setMountedFolders] = useState<string[]>([]);
  const hasConfigurableVolumes = manifest.volumes.some((volume) => volume.configurable);
  useEffect(() => {
    if (!hasConfigurableVolumes) return undefined;
    let active = true;
    const dataFolder = (folder: unknown): folder is string => typeof folder === "string" && (folder.startsWith("/mnt/") || folder.startsWith("/srv/"));
    fetch("/api/v1/storage/overview").then((response) => (response.ok ? response.json() : null)).then((report: { mounts?: Array<{ target: string }>; shares?: Array<{ mountpoint: string }>; fstab?: Array<{ mountpoint: string; managedName: string | null }> } | null) => {
      if (!active || !report) return;
      const list = [
        ...(report.shares ?? []).map((share) => share.mountpoint),
        ...(report.mounts ?? []).map((mount) => mount.target).filter(dataFolder),
        ...(report.fstab ?? []).filter((row) => row.managedName && dataFolder(row.mountpoint)).map((row) => row.mountpoint),
      ].filter(dataFolder);
      const roots = [...new Set(list)].sort();
      setMountedFolders(roots);
      // Also what is directly inside each one. Pointing an app at a subfolder is the normal case
      // (downloads into their own folder rather than the root of a 15 TB drive), and a path that
      // has to be typed is a path that gets typed wrong.
      void Promise.all(roots.slice(0, 8).map((root) => fetch("/api/v1/operations/storage.folders/run", {
        method: "POST", headers: { "Content-Type": "application/json", "X-BoxPilot-CSRF": csrfToken }, body: JSON.stringify({ parameters: { path: root } }),
      }).then((response) => (response.ok ? response.json() : null)).catch(() => null))).then((results) => {
        if (!active) return;
        const nested = results.flatMap((body: { result?: { folders?: string[] } } | null) => body?.result?.folders ?? []);
        if (nested.length) setMountedFolders([...new Set([...roots, ...nested])].sort());
      });
    }).catch(() => {});
    return () => { active = false; };
  }, [hasConfigurableVolumes, csrfToken]);

  // The models downloaded in this server's model runners, for a setting that picks one. Embedding
  // models are left out: they turn text into numbers and cannot write an answer. null while asking.
  const [installedModels, setInstalledModels] = useState<string[] | null>(null);
  const wantsModels = manifest.env.some((entry) => entry.optionsFrom === "ollama-models");
  const runnerKey = modelRunnerApps.join(",");
  useEffect(() => {
    if (!wantsModels) return undefined;
    let active = true;
    const runners = runnerKey ? runnerKey.split(",") : [];
    void Promise.all(runners.map((id) => runRead<{ models?: Array<{ name: string }> }>(csrfToken, "app.models.inspect", { id })
      .then(({ response, body }) => (response.ok ? (body.result?.models ?? []).map((model) => model.name) : []))
      .catch(() => [] as string[]))).then((lists) => {
      if (active) setInstalledModels([...new Set(lists.flat())].filter((name) => !/embed/i.test(name)).sort());
    });
    return () => { active = false; };
  }, [wantsModels, runnerKey, csrfToken]);

  const submit = async () => {
    if (badPorts.length) return;
    const compact = { ...compactValues(manifest, values, mode === "reconfigure" ? live?.state?.values : undefined), ...(cleared.length ? { clearSecrets: cleared } : {}) };
    // The precheck resolves against the catalog's defaults, so it needs unchanged required settings
    // and custom ports too. The mutation still sends only what changed from the stored values.
    const precheckValues = compactValues(manifest, values);
    setChecking(true); setProblems([]);
    try {
      const { response, body } = await precheck(precheckValues);
      if (!response.ok && !body.errors?.length) throw new Error(body.error ?? "Precheck failed");
      const conflicts = Array.isArray(body.conflicts) ? body.conflicts : [];
      // A taken port is said on its own box; what belongs to no box (a fixed port, a setting) leads the form.
      const loose = placeConflicts(body, values.ports);
      const found = [...(body.errors ?? []), ...loose.map((conflict) => describePortConflict(conflict, appNameFor))];
      if (found.length || conflicts.length) { setProblems(found); return; }
      onSubmit(compact, values);
    } catch {
      // The precheck is advice: if it cannot run, continue and let the install report the real error.
      onSubmit(compact, values);
    } finally {
      setChecking(false);
    }
  };

  const setPort = (id: string, value: string) => {
    setPortText((current) => ({ ...current, [id]: value }));
    // What was said about the old number is not about the new one.
    setTaken((current) => { if (!current[id]) return current; const { [id]: _gone, ...rest } = current; return rest; });
    const port = portNumber(value);
    if (port !== null) setValues((current) => ({ ...current, ports: { ...current.ports, [id]: port } }));
  };
  const setEnv = (name: string, value: string) => {
    setValues((current) => ({ ...current, env: { ...current.env, [name]: value } }));
    if (value) setCleared((current) => current.filter((entry) => entry !== name)); // typing a new one replaces, not clears
  };
  const setVolume = (id: string, value: string) => setValues((current) => ({ ...current, volumes: { ...current.volumes, [id]: value } }));
  const toggleSetup = (id: string, checked: boolean) => setValues((current) => ({ ...current, setup: checked ? [...new Set([...(current.setup ?? []), id])] : (current.setup ?? []).filter((entry) => entry !== id) }));

  const editablePorts = manifest.ports.filter((port) => !port.fixed);
  const badPorts = editablePorts.filter((port) => portNumber(portText[port.id] ?? String(values.ports[port.id] ?? port.host)) === null);
  const editableEnv = manifest.env.filter((entry) => !entry.fixed && !entry.generate);
  // When an app is routed through the shared VPN profile, the connection fields come from the
  // profile, so they are hidden here rather than asked for twice.
  const usingVpnProfile = Boolean(manifest.usesVpnProfile) && values.env.USE_VPN_PROFILE === "on";
  const shownEnv = editableEnv.filter((entry) => !(usingVpnProfile && entry.fromVpnProfile));
  const generated = manifest.env.filter((entry) => entry.generate);
  // A password the app signs you in with is worth choosing yourself; the rest (database passwords,
  // session secrets) nobody ever types, so those stay generated and out of the way.
  const choosable = generated.filter((entry) => entry.name === manifest.signIn?.passwordEnv);
  const generatedQuietly = generated.filter((entry) => !choosable.includes(entry));
  const editableVolumes = manifest.volumes.filter((volume) => volume.configurable);
  const networkMode = values.networkMode ?? manifest.networkModes?.[0];
  const operationId = mode === "install" ? "app.install" : "app.reconfigure";
  const nothingToAsk = (manifest.networkModes?.length ?? 0) <= 1 &&!editablePorts.length && !editableVolumes.length && !shownEnv.length && !(manifest.setup?.choices.length) && !choosable.length;

  return (
    <Sheet
      kicker={mode === "install" ? "Install" : "Settings"}
      title={manifest.name}
      onClose={onCancel}
      className="catalog-config"
      footer={<>
        {badPorts.length > 0 && <span className="catalog-form__blocker" role="status">Still needed: a port number from 1 to 65535 for {badPorts.map((port) => port.label).join(", ")}.</span>}
        <Button onClick={onCancel}>Cancel</Button>
        <Button variant="primary" type="submit" form={formId} risk={mode === "install" ? installTier(manifest) : riskOf(operationId)} disabled={checking || badPorts.length > 0}>{checking ? "Checking…" : mode === "install" ? "Continue to install" : "Apply settings"}</Button>
      </>}
    >
      <form id={formId} className="catalog-form" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        {problems.length > 0 && (
          <Notice tone="danger" live title={mode === "install" ? "Not installed yet" : "Not changed yet"}>
            <ul className="catalog-form__problems">{problems.map((problem) => <li key={problem}>{problem}</li>)}</ul>
          </Notice>
        )}
        {nothingToAsk && <p className="catalog-form__hint">{manifest.name} needs no settings: {mode === "install" ? "it installs with the catalog's defaults." : "there is nothing here to change."}</p>}
        {mode === "install" && manifest.defaultExposure === "tailnet" && (
          <p className="catalog-form__hint">Reached through Tailscale only: its web page stays on this server and Tailscale Serve publishes it on your tailnet over HTTPS, with a valid certificate. Nothing on your home network can open it. You can change that later on its Reach tab.</p>
        )}

        {(manifest.networkModes?.length ?? 0) > 1 && (
          <Section title="Network">
            <Field label="Network mode" hint={networkMode === "host"
              ? "Shares this server's network, so the app sees real client addresses. Its ports become this server's ports (the admin UI moves to port 80), and it cannot use a bundled recursive resolver."
              : "Runs behind Docker's own network. Safer isolation, but every device reaches it through one address, so per-device rules and client lists do not work."}>
              <Select value={networkMode} onValueChange={(value) => setValues((current) => ({ ...current, networkMode: value }))}
                options={(manifest.networkModes ?? []).map((option) => ({ value: option, label: option === "host" ? "Host: sees each device on your network by address and name" : "Bridge: sees your whole network as one device (the usual choice)" }))} />
            </Field>
          </Section>
        )}

        {editablePorts.length > 0 && (
          <Section title="Ports">
            {editablePorts.map((port) => (
              <Field key={port.id} label={`${port.label} port`} error={badPorts.includes(port) ? "A number from 1 to 65535." : taken[port.id] ? (
                <span className="catalog-form__taken" role="status">
                  {describePortConflict(taken[port.id].conflict, appNameFor)}
                  {taken[port.id].free !== null && <Button type="button" onClick={() => setPort(port.id, String(taken[port.id].free))}>Use {taken[port.id].free}</Button>}
                </span>
              ) : undefined} hint={`${port.containerFollowsHost ? "The app listens here" : `Container ${port.container}/${port.protocol}`} · ${port.exposure === "loopback" ? "this server only" : mode === "install" && manifest.defaultExposure === "tailnet" && port.protocol === "tcp" ? "your tailnet, over HTTPS" : "your network"}`}>
                <TextInput type="number" mono min={1} max={65535} value={portText[port.id] ?? String(values.ports[port.id] ?? port.host)} onValueChange={(value) => setPort(port.id, value)} />
              </Field>
            ))}
          </Section>
        )}

        {editableVolumes.length > 0 && (
          <Section title="Folders" hint={mountedFolders.length > 0 ? "Pick one of your mounted drives or network shares, or type a path. A mounted folder needs no credentials here: it was connected once under Storage." : undefined}>
            <datalist id={foldersId}>{mountedFolders.map((folder) => <option value={folder} key={folder} />)}</datalist>
            {editableVolumes.map((volume) => (
              <div key={volume.id} className="catalog-form__folder">
                <Field label={volume.label} hint={volume.description ?? undefined}>
                  <TextInput mono list={foldersId} value={values.volumes[volume.id] ?? ""} onValueChange={(value) => setVolume(volume.id, value)} placeholder={volume.hostPath ?? "/srv/..."} spellCheck={false} autoCapitalize="off" />
                </Field>
                {/* Typing a new path points the app at another folder; this one brings the data along. */}
                {mode === "reconfigure" && onMoveData && live?.state && !volume.path && (
                  <Button type="button" variant="ghost" aria-label={`Move ${volume.label} to another drive`} onClick={() => onMoveData(volume.id)}>Move its data to another drive…</Button>
                )}
              </div>
            ))}
          </Section>
        )}

        {shownEnv.length > 0 && (
          <Section title="Settings">
            {shownEnv.map((entry) => {
              const pickModel = entry.optionsFrom === "ollama-models";
              const modelChoices = pickModel && installedModels?.length
                ? [...new Set([...installedModels, values.env[entry.name] ?? ""].filter(Boolean))]
                : null;
              const modelHint = pickModel && installedModels !== null && !installedModels.length
                ? "No downloaded models were found in this server's Ollama apps. Type a model name, or download one from Ollama's Models tab."
                : null;
              const labels = entry.optionLabels ?? null;
              const chosen = labels?.find((option) => option.value === (values.env[entry.name] ?? "")) ?? null;
              const hint = <>{entry.description}{chosen?.hint ? <>{entry.description ? " " : ""}<strong>{chosen.label}:</strong> {chosen.hint}</> : null}{modelHint ? <>{entry.description ? " " : ""}{modelHint}</> : null}{entry.name === "USE_VPN_PROFILE" && usingVpnProfile ? <>{entry.description ? " " : ""}The VPN provider and key come from your VPN profile (set it up on the Network page). If none is saved, the install will ask you to save one first.</> : null}</>;
              const hasHint = Boolean(entry.description) || Boolean(chosen?.hint) || Boolean(modelHint) || (entry.name === "USE_VPN_PROFILE" && usingVpnProfile);
              return (
                <Field key={entry.name} label={entry.label} required={entry.required} hint={hasHint ? hint : undefined}>
                  {modelChoices
                    ? <Select value={values.env[entry.name] ?? ""} onValueChange={(value) => setEnv(entry.name, value)} options={modelChoices.map((model) => ({ value: model, label: installedModels?.includes(model) ? model : `${model} (not downloaded)` }))} />
                    : entry.options
                    ? <Select value={values.env[entry.name] ?? ""} onValueChange={(value) => setEnv(entry.name, value)} options={entry.options.map((option) => ({ value: option, label: labels?.find((named) => named.value === option)?.label ?? option }))} />
                    : entry.type === "boolean"
                      ? <Select value={values.env[entry.name] || "false"} onValueChange={(value) => setEnv(entry.name, value)} options={[{ value: "true", label: "Yes" }, { value: "false", label: "No" }]} />
                      : entry.type === "password" || entry.secret
                        ? <SavedSecret
                            entryName={entry.name} label={entry.label}
                            value={values.env[entry.name] ?? ""} onValueChange={(value) => setEnv(entry.name, value)}
                            saved={savedSecrets.has(entry.name)} clearable={!entry.required}
                            cleared={cleared.includes(entry.name)}
                            onClear={(clear) => { setCleared((current) => (clear ? [...new Set([...current, entry.name])] : current.filter((name) => name !== entry.name))); if (clear) setEnv(entry.name, ""); }}
                          />
                        : <TextInput type={entry.type === "number" ? "number" : "text"} mono={pickModel || entry.type === "path" || entry.type === "timezone"} value={values.env[entry.name] ?? ""} onValueChange={(value) => setEnv(entry.name, value)} />}
                </Field>
              );
            })}
          </Section>
        )}

        {manifest.setup && manifest.setup.choices.length > 0 && (
          <Section title={manifest.setup.title} hint={manifest.setup.note ?? undefined}>
            {manifest.setup.choices.map((choice) => (
              <Checkbox
                key={choice.id}
                label={choice.label}
                checked={(values.setup ?? []).includes(choice.id)}
                onChange={(checked) => toggleSetup(choice.id, checked)}
                description={(choice.recommended || choice.description || choice.website) ? <>
                  {choice.recommended && <Tag tone="good">recommended</Tag>}{choice.recommended && (choice.description || choice.website) ? " " : null}
                  {choice.description}
                  {choice.website && <> <a href={choice.website} target="_blank" rel="noreferrer">Learn more</a></>}
                </> : undefined}
              />
            ))}
          </Section>
        )}

        {choosable.length > 0 && (
          <Section title="Sign-in">
            {choosable.map((entry) => (
              <Field key={entry.name} label={entry.label} hint="Leave it empty to have one generated; you can see or change it from the app's sheet afterwards.">
                <SecretInput autoComplete="new-password" minLength={8} maxLength={128} value={values.env[entry.name] ?? ""} onValueChange={(value) => setEnv(entry.name, value)} placeholder={mode === "install" ? "Generate one for me" : "Unchanged"} />
              </Field>
            ))}
          </Section>
        )}

        {generatedQuietly.length > 0 && <p className="catalog-form__hint">Generated for you: {generatedQuietly.map((entry) => entry.label).join(", ")} (stored in the app's .env on the server).</p>}
        {manifest.volumes.some((volume) => volume.path) && <p className="catalog-form__hint">Data lives under <code>/var/lib/boxpilot-managed/catalog/{manifest.id}/</code> and is kept on uninstall unless you delete it explicitly.</p>}
      </form>
    </Sheet>
  );
}

/**
 * A secret setting in Settings. Its saved value never reaches the browser, so an empty box used to
 * look like a forgotten one, and owners typed keys again (a wrong one then replaced the right one).
 * Now an empty box says it is saved and kept, and an optional secret can be cleared on purpose.
 */
function SavedSecret({ entryName, label, value, onValueChange, saved, clearable, cleared, onClear }: { entryName: string; label: string; value: string; onValueChange: (value: string) => void; saved: boolean; clearable: boolean; cleared: boolean; onClear: (clear: boolean) => void }) {
  const placeholder = cleared ? "Will be cleared when you save" : saved ? "Saved · leave empty to keep" : undefined;
  return (
    <div className="catalog-secret" data-secret={entryName}>
      <SecretInput value={value} onValueChange={onValueChange} autoComplete="new-password" placeholder={placeholder} aria-label={label} />
      {saved && clearable && !value && (
        <Button type="button" variant="ghost" onClick={() => onClear(!cleared)} aria-pressed={cleared}>{cleared ? "Keep it" : "Clear"}</Button>
      )}
    </div>
  );
}
