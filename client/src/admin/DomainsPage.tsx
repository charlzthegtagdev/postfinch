import { useCallback, useEffect, useState, type FormEvent } from "react";
import { apiDelete, apiGet, apiPatch, apiPost, apiPut } from "../api";
import { relativeTime } from "../format";
import { Icon } from "../icons";
import { Badge, Button, CopyButton, EmptyState, Field, IconButton, InlineError, Modal, Spinner, useToast } from "../ui";
import type { CfZone, Domain, Mailbox, Settings } from "../types";

export function DomainsPage() {
  const toast = useToast();
  const [domains, setDomains] = useState<Domain[] | null>(null);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [mailboxes, setMailboxes] = useState<Mailbox[]>([]);
  const [error, setError] = useState("");
  const [tokenOpen, setTokenOpen] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [zones, setZones] = useState<CfZone[] | null>(null);
  const [zoneId, setZoneId] = useState("");
  const [subdomain, setSubdomain] = useState("");
  const [importName, setImportName] = useState("");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [modalError, setModalError] = useState("");
  const [expanded, setExpanded] = useState<string | null>(null);
  const [working, setWorking] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [domainData, settingsData, mailboxData] = await Promise.all([
        apiGet<{ domains: Domain[] }>("/api/domains"),
        apiGet<Settings>("/api/settings"),
        apiGet<{ mailboxes: Mailbox[] }>("/api/mailboxes"),
      ]);
      setDomains(domainData.domains);
      setSettings(settingsData);
      setMailboxes(mailboxData.mailboxes);
      setError("");
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : "Could not load domains");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const loadZones = useCallback(async () => {
    setZones(null);
    setModalError("");
    try {
      const data = await apiGet<{ zones: CfZone[] }>("/api/cf/zones");
      setZones(data.zones);
      const first = data.zones.find((zone) => !zone.alreadyAdded);
      if (first) setZoneId(first.id);
    } catch (problem) {
      setZones([]);
      setModalError(problem instanceof Error ? problem.message : "Could not list zones");
    }
  }, []);

  function startAdd() {
    setAddOpen(true);
    setSubdomain("");
    setModalError("");
    if (settings?.cf.configured) {
      void loadZones();
    } else {
      setTokenOpen(true);
      setAddOpen(false);
    }
  }

  async function saveToken() {
    setBusy(true);
    setModalError("");
    try {
      const data = await apiPut<{ zones: number }>("/api/settings/cf-token", { token });
      toast(`Token verified — ${data.zones} zones visible`, "success");
      setToken("");
      setTokenOpen(false);
      await load();
      setAddOpen(true);
      await loadZones();
    } catch (problem) {
      setModalError(problem instanceof Error ? problem.message : "Cloudflare rejected that token");
    } finally {
      setBusy(false);
    }
  }

  async function addDomain() {
    if (!zoneId) return;
    setBusy(true);
    setModalError("");
    try {
      await apiPost<{ domain: Domain }>("/api/domains", { zoneId, subdomain });
      toast("Domain connected — Email Routing is on", "success");
      setAddOpen(false);
      setSubdomain("");
      await load();
    } catch (problem) {
      setModalError(problem instanceof Error ? problem.message : "Cloudflare provisioning failed");
      await load();
    } finally {
      setBusy(false);
    }
  }

  async function importDomain() {
    if (!importName.trim()) return;
    setBusy(true);
    setModalError("");
    try {
      const data = await apiPost<{ domain: Domain }>("/api/domains/import", { name: importName });
      setImportName("");
      if (data.domain.routing_enabled) {
        toast(`${data.domain.name} verified — Email Routing is receiving mail`, "success");
        setAddOpen(false);
      } else {
        // Keep the dialog open: the DNS problem is the reason the check exists.
        setModalError(
          data.domain.cf_error ?? `${data.domain.name} added — point its MX records at Cloudflare Email Routing`,
        );
      }
      await load();
    } catch (problem) {
      setModalError(problem instanceof Error ? problem.message : "Could not import that domain");
    } finally {
      setBusy(false);
    }
  }

  async function act(domain: Domain, action: "verify" | "retry" | "toggle" | "delete") {
    setWorking(domain.id);
    try {
      if (action === "verify") {
        await apiPost(`/api/domains/${domain.id}/verify`);
        toast("DNS checked", "success");
      } else if (action === "retry") {
        await apiPost(`/api/domains/${domain.id}/retry`);
        toast("Provisioning retried", "success");
      } else if (action === "toggle") {
        await apiPatch(`/api/domains/${domain.id}`, { status: domain.status === "disabled" ? "active" : "disabled" });
        toast(domain.status === "disabled" ? "Domain enabled" : "Domain disabled", "success");
      } else {
        if (
          !window.confirm(
            `Remove ${domain.name} and delete its mailboxes and stored mail from Postfinch? Email Routing stays enabled in Cloudflare.`,
          )
        ) {
          return;
        }
        await apiDelete(`/api/domains/${domain.id}`);
        toast("Domain removed", "success");
      }
      await load();
    } catch (problem) {
      toast(problem instanceof Error ? problem.message : "Action failed", "error");
      await load();
    } finally {
      setWorking(null);
    }
  }

  async function setCatchAll(domain: Domain, mailboxId: string) {
    try {
      await apiPatch(`/api/domains/${domain.id}`, { catchAllMailboxId: mailboxId || null });
      toast("Catch-all updated", "success");
      await load();
    } catch (problem) {
      toast(problem instanceof Error ? problem.message : "Could not update the catch-all", "error");
    }
  }

  const selectedZone = zones?.find((zone) => zone.id === zoneId);
  const previewAddress = selectedZone ? (subdomain ? `${subdomain.replace(/\.+$/, "")}.${selectedZone.name}` : selectedZone.name) : "";

  return (
    <>
      <div className="page-head">
        <div>
          <h1 className="page-title">Domains</h1>
          <p className="page-sub">
            Domains must be active zones in your Cloudflare account. Postfinch enables Email Routing, writes the MX/SPF
            records and routes every address to your Worker — including subdomains.
          </p>
        </div>
        <div className="page-actions">
          <Button variant="secondary" icon="shield" onClick={() => setTokenOpen(true)}>
            API token
          </Button>
          <Button variant="primary" icon="plus" onClick={startAdd}>
            Connect domain
          </Button>
        </div>
      </div>

      <InlineError>{error}</InlineError>

      {settings && !settings.cf.configured ? (
        <div className="notice" style={{ marginBottom: 18 }}>
          <Icon name="alert" size={18} />
          <span>
            Connect a Cloudflare API token to add domains. Create a scoped token with Zone → Read, DNS → Edit, Email
            Routing Rules → Edit and Zone Settings → Edit at{" "}
            <a href="https://dash.cloudflare.com/profile/api-tokens" target="_blank" rel="noreferrer">
              Cloudflare → API Tokens
            </a>
            .
          </span>
        </div>
      ) : null}

      {!domains ? (
        <div className="page-loading">
          <Spinner large />
        </div>
      ) : domains.length === 0 ? (
        <section className="panel">
          <EmptyState
            icon="globe"
            title="No domains yet"
            description="Pick a zone from your Cloudflare account. Postfinch turns on Email Routing and points it at this Worker — no manual DNS editing."
            action={
              <Button variant="primary" icon="plus" onClick={startAdd}>
                Connect your first domain
              </Button>
            }
          />
        </section>
      ) : (
        domains.map((domain) => {
          const domainMailboxes = mailboxes.filter((mailbox) => mailbox.domain_id === domain.id);
          const isOpen = expanded === domain.id;
          return (
            <div className="domain-card" key={domain.id}>
              <div className="domain-head">
                <span className="msg-avatar" style={{ width: 34, height: 34, fontSize: 12 }}>
                  <Icon name="globe" size={17} />
                </span>
                <div>
                  <div className="name">{domain.name}</div>
                  <div className="sub" style={{ fontSize: 12 }}>
                    {domain.kind === "subdomain" ? `Subdomain of ${domain.parent_zone}` : "Apex domain"}
                  </div>
                </div>
                <Badge tone={domain.kind === "subdomain" ? "blue" : "neutral"}>
                  {domain.kind === "subdomain" ? "Subdomain" : "Apex"}
                </Badge>
                <Badge
                  tone={
                    domain.status === "active"
                      ? "green"
                      : domain.status === "error"
                        ? "red"
                        : domain.status === "disabled"
                          ? "neutral"
                          : "amber"
                  }
                >
                  {domain.status}
                </Badge>
                <span className="spacer" />
                <Button
                  variant="secondary"
                  size="sm"
                  icon="refresh"
                  loading={working === domain.id}
                  onClick={() => void act(domain, domain.status === "error" ? "retry" : "verify")}
                >
                  {domain.status === "error" ? "Retry" : "Verify DNS"}
                </Button>
                <Button variant="ghost" size="sm" onClick={() => setExpanded(isOpen ? null : domain.id)}>
                  {isOpen ? "Hide records" : "DNS records"}
                </Button>
                <IconButton
                  icon={domain.status === "disabled" ? "check" : "close"}
                  label={domain.status === "disabled" ? "Enable domain" : "Disable domain"}
                  onClick={() => void act(domain, "toggle")}
                />
                <IconButton icon="trash" label="Remove domain" onClick={() => void act(domain, "delete")} />
              </div>

              <div className="domain-meta">
                <span>{domainMailboxes.length} mailboxes</span>
                <span>{domain.routing_enabled ? "Email Routing enabled" : "Routing not enabled yet"}</span>
                <span>Zone {domain.zone_id || "—"}</span>
                <span>Added {relativeTime(domain.created_at)}</span>
              </div>

              {domain.cf_error ? <div className="domain-error">{domain.cf_error}</div> : null}

              {domain.kind === "apex" ? (
                <div className="domain-meta" style={{ paddingTop: 0 }}>
                  <label className="row" style={{ gap: 8, fontSize: 12, color: "var(--muted)" }}>
                    Catch-all mailbox
                    <select
                      value={domain.catch_all_mailbox_id ?? ""}
                      onChange={(event) => void setCatchAll(domain, event.target.value)}
                      style={{ padding: "4px 8px", borderRadius: 6, border: "1px solid var(--border-strong)" }}
                    >
                      <option value="">Off — unknown addresses are rejected</option>
                      {domainMailboxes.map((mailbox) => (
                        <option key={mailbox.id} value={mailbox.id}>
                          {mailbox.local_part}@{domain.name}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
              ) : (
                <div className="domain-meta" style={{ paddingTop: 0 }}>
                  <span>
                    Subdomains have no catch-all: each mailbox and alias gets its own worker rule, created automatically.
                  </span>
                </div>
              )}

              {isOpen ? (
                <div className="domain-dns">
                  <h4>
                    <Icon name="globe" size={14} /> Records managed by Cloudflare Email Routing
                  </h4>
                  {domain.dns.length === 0 ? (
                    <p className="muted" style={{ fontSize: 12 }}>
                      No records reported yet. Press Verify DNS after Cloudflare finishes provisioning.
                    </p>
                  ) : (
                    <table className="mini-table">
                      <thead>
                        <tr>
                          <th>Type</th>
                          <th>Name</th>
                          <th>Value</th>
                          <th>Priority</th>
                        </tr>
                      </thead>
                      <tbody>
                        {domain.dns.map((record, index) => (
                          <tr key={`${record.type}-${record.name}-${index}`}>
                            <td>
                              <span className="code">{record.type}</span>
                            </td>
                            <td className="dns-value">{record.name}</td>
                            <td className="dns-value">
                              {record.content}
                              <CopyButton value={record.content} label="Copy" />
                            </td>
                            <td className="dns-value">{record.priority ?? "—"}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                  <p className="muted" style={{ fontSize: 11.5, marginTop: 10, lineHeight: 1.6 }}>
                    These records are added and locked by Cloudflare when Email Routing is enabled. Mail from outside
                    Cloudflare is accepted on port 25 by Cloudflare&apos;s MX servers, then handed to this Worker.
                  </p>
                </div>
              ) : null}
            </div>
          );
        })
      )}

      <Modal
        open={tokenOpen}
        title="Cloudflare API token"
        description="Postfinch stores this encrypted in D1. It only needs access to the zones you want to add."
        onClose={() => setTokenOpen(false)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setTokenOpen(false)}>
              Cancel
            </Button>
            <Button variant="primary" loading={busy} onClick={() => void saveToken()}>
              Verify and save
            </Button>
          </>
        }
      >
        <InlineError>{modalError}</InlineError>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void saveToken();
          }}
        >
          <Field label="API token">
            <input value={token} onChange={(event) => setToken(event.target.value)} placeholder="Paste the token" autoComplete="off" />
          </Field>
        </form>
        <div className="stack">
          <p className="muted" style={{ fontSize: 13, lineHeight: 1.6 }}>
            Create the token at{" "}
            <a href="https://dash.cloudflare.com/profile/api-tokens" target="_blank" rel="noreferrer">
              Cloudflare → My Profile → API Tokens → Create Token
            </a>{" "}
            and add these permissions:
          </p>
          <ol className="help-list">
            <li>
              <strong>Zone</strong> → Zone → <em>Read</em>
            </li>
            <li>
              <strong>Zone</strong> → DNS → <em>Edit</em>
            </li>
            <li>
              <strong>Zone</strong> → Email Routing Rules → <em>Edit</em>
            </li>
            <li>
              <strong>Zone</strong> → Zone Settings → <em>Edit</em>
            </li>
          </ol>
          <p className="muted" style={{ fontSize: 12, lineHeight: 1.6 }}>
            Zone Resources: include the zones you want to add (or all zones). Your domains must already be active zones on
            Cloudflare — that is what lets Email Routing answer for them.
          </p>
        </div>
      </Modal>

      <Modal
        open={addOpen}
        title="Connect a domain"
        description="Postfinch calls the Cloudflare API and sets everything up for you."
        onClose={() => setAddOpen(false)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setAddOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              loading={busy}
              disabled={!zoneId}
              onClick={() => void addDomain()}
            >
              Connect domain
            </Button>
          </>
        }
      >
        <InlineError>{modalError}</InlineError>
        <div className="import-domain">
          <div>
            <strong>Domain already on Cloudflare?</strong>
            <p className="muted" style={{ fontSize: 12, margin: "2px 0 0" }}>
              Already set up in the Email Routing dashboard, or in another Cloudflare account? Add it by name —
              Postfinch reads its nameservers and MX records instead of using the API. The domain still has to be an
              active zone on Cloudflare: MX records pointing at Cloudflare from another DNS host make every message
              bounce with 550 5.1.1.
            </p>
          </div>
          <div className="import-domain-row">
            <input
              placeholder="example.com"
              value={importName}
              onChange={(event) => setImportName(event.target.value)}
            />
            <Button variant="secondary" loading={busy} disabled={!importName.trim()} onClick={() => void importDomain()}>
              Import
            </Button>
          </div>
        </div>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void addDomain();
          }}
        >
          <Field label="Cloudflare zone">
            {zones === null ? (
              <div className="row" style={{ padding: "10px 0" }}>
                <Spinner /> <span className="muted">Loading zones from Cloudflare…</span>
              </div>
            ) : zones.length === 0 ? (
              <p className="muted" style={{ fontSize: 13 }}>
                No zones returned. Check the token permissions and that the domain is on this Cloudflare account.
              </p>
            ) : (
              <select value={zoneId} onChange={(event) => setZoneId(event.target.value)}>
                {zones.map((zone) => (
                  <option key={zone.id} value={zone.id} disabled={zone.alreadyAdded}>
                    {zone.name}
                    {zone.alreadyAdded ? " (already added)" : ""}
                    {zone.account ? ` · ${zone.account}` : ""}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <Field
            label="Subdomain (optional)"
            hint="Leave blank for the apex domain. Example: mail → mail.example.com. Postfinch adds the MX/SPF records on the subdomain and creates a routing rule for each address."
          >
            <input
              value={subdomain}
              onChange={(event) => setSubdomain(event.target.value)}
              placeholder="mail"
              autoComplete="off"
            />
          </Field>
        </form>
        {previewAddress ? (
          <div className="notice">
            <Icon name="mail" size={18} />
            <span>
              Mail to <strong>@{previewAddress}</strong> will be delivered to this Worker.{" "}
              {subdomain ? "Subdomain rules are created per address." : "A catch-all rule covers every address."}
            </span>
          </div>
        ) : null}
      </Modal>
    </>
  );
}

