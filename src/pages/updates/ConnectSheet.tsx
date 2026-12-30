import { useState } from "react";
import { countOf } from "../../data";
import type { PendingOperation } from "../../shell/ApproveDialog";
import { Button, Checkbox, Notice, Sheet, riskOf } from "../../ui";
import { out } from "./TokenSheet";
import type { OverviewRow } from "./everything";

/*
 * Having Cloudflare build Workers from their repositories (ADR-025), for the ones that were deployed
 * from a computer. Nothing is ticked: a Worker whose own script adds something on the way, such as a
 * passcode, would lose it.
 */

const cloudflareOnGithub = "https://github.com/apps/cloudflare-workers-and-pages/installations/new";
/** As many as one job takes (server/ops/website-updates.mjs). */
const mostAtOnce = 40;

export default function ConnectSheet({ rows, deployer, start, addToken, onClose }: { rows: OverviewRow[]; deployer: boolean; start: (operation: PendingOperation) => void; addToken: () => void; onClose: () => void }) {
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const chosen = rows.filter((row) => ticked.has(row.site!));
  const words = chosen.length === 1 ? chosen[0].name : countOf(chosen.length, "website");
  const save = () => {
    if (!chosen.length || chosen.length > mostAtOnce || !deployer) return;
    onClose();
    start({
      operationId: "website.builds.connect", title: `Have Cloudflare build ${words}`, confirmText: "connect", parameters: { sites: chosen.map((row) => ({ site: row.site!, repository: row.repository!, folder: row.folder ?? "" })) },
      preview: <span>Connects {chosen.slice(0, 6).map((row) => `${row.name} to ${row.repository}`).join(", ")}{chosen.length > 6 && ` and ${chosen.length - 6} more`}. Nothing is built now. From the next commit on, Cloudflare puts every new commit live.</span>,
    });
  };
  return (
    <Sheet title={rows.length === 1 ? `Build ${rows[0].name} from its repository` : "Build websites from their repositories"} kicker="Cloudflare Workers Builds" size="lg" focusFirstField={false} onClose={onClose} onSubmit={save} footer={<><Button onClick={onClose}>Cancel</Button><Button type="submit" variant="primary" risk={riskOf("website.builds.connect")} disabled={!deployer || !chosen.length || chosen.length > mostAtOnce}>{chosen.length ? `Connect ${chosen.length}` : "Connect"}</Button></>}>
      <div className="updates-setup">
        <p>{rows.length === 1 ? "This website was" : "These websites were"} deployed from a computer. Once connected, Cloudflare builds and deploys each new commit on the repository's default branch, and BoxPilot can deploy the newest one from here.</p>
        {!deployer && <Notice title="This needs a Cloudflare token first" action={<Button onClick={addToken}>Add a token</Button>}>The Cloudflare token BoxPilot has now can only read.</Notice>}
        <section aria-label="Which websites">
          <h3>Which websites</h3>
          <p className="updates-note">Cloudflare builds only what is in the repository. Leave out a website whose deploy adds something from your computer, such as a passcode or a file that is not committed.</p>
          {rows.map((row) => (
            <Checkbox
              key={row.site} checked={ticked.has(row.site!)} label={<>{row.name} <span className="updates-version">from {row.repository}{row.folder && `, folder ${row.folder}`}</span></>}
              onChange={(on) => setTicked((current) => { const next = new Set(current); if (on) next.add(row.site!); else next.delete(row.site!); return next; })}
              description={row.script ? <>This repository has its own deploy script, <code>{row.script}</code>. Read what it does before you connect this one.</> : undefined}
            />
          ))}
          {chosen.length > mostAtOnce && <p className="updates-note">Choose at most {mostAtOnce} at a time.</p>}
        </section>
        <section aria-label="Before you connect">
          <h3>Before you connect</h3>
          <p>Cloudflare must be allowed to read the repository. Open {out(cloudflareOnGithub, "Cloudflare's app on GitHub")}, choose your account, and add the repository under <strong>Repository access</strong>. If it is missing, BoxPilot says so on the website's row.</p>
        </section>
        <section aria-label="To undo it">
          <h3>To undo it</h3>
          <p>On the Worker's page at Cloudflare open <strong>Settings</strong>, <strong>Build</strong> and press <strong>Disconnect</strong>. An older version can be put back under <strong>Deployments</strong>.</p>
        </section>
      </div>
    </Sheet>
  );
}
