import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { requireAuth } from "../auth";
import {
  CloudflareError,
  createLiteralRule,
  deleteRoutingRule,
  enableRouting,
  getRoutingDns,
  getZone,
  listDnsRecords,
  listZones,
  provisionSubdomainDns,
  isTokenRejected,
  resolveCfToken,
  setCatchAllToWorker,
  TOKEN_REJECTED_MESSAGE,
} from "../cloudflare";
import { deleteFiles } from "../storage";
import { checkInboundDns, EMPTY_INBOUND_CHECK, type InboundDnsCheck } from "../dnsCheck";
import { encryptSecret, hashPassword } from "../crypto";
import { deleteSetting, getSetting, logActivity, putSetting } from "../db";
import { decryptStoredSecret, getAppSecret } from "../secrets";
import { securityForPort, testSmtp, validateSmtpPort } from "../smtp";
import {
  clampString,
  isEmail,
  normalizeAddress,
  nowIso,
  randomId,
  splitAddress,
  toInt,
} from "../utils";
import type {
  ActivityRow,
  AliasRow,
  DomainRow,
  Env,
  MailboxRow,
  SmtpRow,
  UserRow,
} from "../types";

type App = { Bindings: Env; Variables: { user: UserRow } };

export const adminRoutes = new Hono<App>();

adminRoutes.use("*", requireAuth);
adminRoutes.use("*", async (c, next) => {
  if (c.get("user").role === "member") {
    throw new HTTPException(403, { message: "Admin access is required" });
  }
  await next();
});

interface MailboxListRow extends MailboxRow {
  domain_name: string;
  user_email: string | null;
  used_bytes: number;
  message_count: number;
}

interface DomainListRow extends DomainRow {
  mailbox_count: number;
}

async function workerNameFor(env: Env): Promise<string> {
  const stored = await getSetting(env.DB, "worker_name");
  return (stored || env.WORKER_NAME || "postfinch").trim();
}

/** Imported domains have no zone here, so DNS is all there is to go on. */
function inboundStatus(check: InboundDnsCheck): "active" | "connecting" | "error" {
  if (check.ok) return "active";
  // Nameservers outside Cloudflare can never deliver: say so instead of "connecting".
  return check.cloudflareDns ? "connecting" : "error";
}

/** Stores the result of a DNS check for a domain that has no zone in this account. */
async function applyInboundDns(
  env: Env,
  domainId: string,
  check: InboundDnsCheck,
  dnsError: string | null,
): Promise<DomainRow> {
  await env.DB.prepare(
    "UPDATE domains SET routing_enabled = ?, status = ?, dns_records = ?, cf_error = ?, updated_at = ? WHERE id = ?",
  )
    .bind(
      check.ok ? 1 : 0,
      inboundStatus(check),
      JSON.stringify(check.records),
      check.ok ? null : (dnsError ?? check.problem),
      nowIso(),
      domainId,
    )
    .run();
  return (await env.DB.prepare("SELECT * FROM domains WHERE id = ?").bind(domainId).first<DomainRow>())!;
}

function parseDns(domain: DomainRow) {
  if (!domain.dns_records) return [];
  try {
    return JSON.parse(domain.dns_records) as { type: string; name: string; content: string; priority?: number }[];
  } catch {
    return [];
  }
}

function domainPayload(domain: DomainRow & { mailbox_count?: number }) {
  const { dns_records, ...rest } = domain;
  return { ...rest, dns: parseDns(domain) };
}

/** Turns on routing for a domain and points mail at this Worker. */
async function provisionDomain(env: Env, domain: DomainRow, token: string): Promise<DomainRow> {
  const workerName = await workerNameFor(env);
  if (!domain.zone_id) throw new Error("This domain has no Cloudflare zone attached");

  try {
    if (domain.kind === "apex") {
      await enableRouting(token, domain.zone_id);
      await setCatchAllToWorker(token, domain.zone_id, workerName);
      const dns = await getRoutingDns(token, domain.zone_id);
      await env.DB.prepare(
        "UPDATE domains SET status = 'active', routing_enabled = 1, cf_error = NULL, dns_records = ?, updated_at = ? WHERE id = ?",
      )
        .bind(JSON.stringify(dns), nowIso(), domain.id)
        .run();
    } else {
      await provisionSubdomainDns(token, domain.zone_id, domain.name);
      const records = (await listDnsRecords(token, domain.zone_id, domain.name)).filter(
        (r) => r.type === "MX" || r.type === "TXT",
      );
      await env.DB.prepare(
        "UPDATE domains SET status = 'active', routing_enabled = 1, cf_error = NULL, dns_records = ?, updated_at = ? WHERE id = ?",
      )
        .bind(JSON.stringify(records), nowIso(), domain.id)
        .run();

      // Subdomains have no catch-all, so every existing mailbox needs a literal rule.
      const mailboxes = await env.DB.prepare("SELECT * FROM mailboxes WHERE domain_id = ?")
        .bind(domain.id)
        .all<MailboxRow>();
      for (const mailbox of mailboxes.results ?? []) {
        if (mailbox.rule_id) continue;
        try {
          const rule = await createLiteralRule(token, domain.zone_id, `${mailbox.local_part}@${domain.name}`, workerName);
          await env.DB.prepare("UPDATE mailboxes SET rule_id = ?, rule_status = 'active' WHERE id = ?")
            .bind(rule.id, mailbox.id)
            .run();
        } catch (error) {
          await env.DB.prepare("UPDATE mailboxes SET rule_status = 'error' WHERE id = ?").bind(mailbox.id).run();
        }
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await env.DB.prepare("UPDATE domains SET status = 'error', cf_error = ?, updated_at = ? WHERE id = ?")
      .bind(message.slice(0, 500), nowIso(), domain.id)
      .run();
    await logActivity(env.DB, "domain.provision_failed", `${domain.name}: ${message}`, null, "error");
    throw error;
  }

  await logActivity(
    env.DB,
    "domain.provisioned",
    `${domain.name} routes mail to worker ${workerName}`,
  );
  return (await env.DB.prepare("SELECT * FROM domains WHERE id = ?").bind(domain.id).first<DomainRow>())!;
}

/** Creates the routing rule for a new address. Apex domains rely on the catch-all. */
async function ensureRoutingRule(
  env: Env,
  domain: DomainRow,
  address: string,
): Promise<{ rule_id: string | null; rule_status: string; warning?: string }> {
  if (domain.kind !== "subdomain") {
    return { rule_id: null, rule_status: domain.routing_enabled ? "catch_all" : "pending" };
  }
  const { token } = await resolveCfToken(env);
  if (!token || !domain.zone_id) return { rule_id: null, rule_status: "pending" };
  try {
    const rule = await createLiteralRule(token, domain.zone_id, address, await workerNameFor(env));
    return { rule_id: rule.id, rule_status: "active" };
  } catch (error) {
    return {
      rule_id: null,
      rule_status: "error",
      warning: error instanceof Error ? error.message : String(error),
    };
  }
}

async function insertMailbox(
  env: Env,
  domain: DomainRow,
  localPart: string,
  name: string,
  userId: string | null,
  quotaMb: number | null,
): Promise<MailboxRow> {
  const local = localPart.toLowerCase();
  const existing = await env.DB.prepare("SELECT id FROM mailboxes WHERE domain_id = ? AND local_part = ?")
    .bind(domain.id, local)
    .first<{ id: string }>();
  if (existing) throw new HTTPException(409, { message: `${local}@${domain.name} already exists` });

  const id = randomId("mbx");
  const rule = await ensureRoutingRule(env, domain, `${local}@${domain.name}`);
  await env.DB.prepare(
    "INSERT INTO mailboxes (id, domain_id, local_part, name, user_id, quota_mb, disabled, rule_id, rule_status, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)",
  )
    .bind(id, domain.id, local, name, userId, quotaMb, rule.rule_id, rule.rule_status, nowIso())
    .run();

  if (rule.warning) {
    await logActivity(env.DB, "mailbox.rule_failed", `${local}@${domain.name}: ${rule.warning}`, null, "warn");
  }

  return (await env.DB.prepare("SELECT * FROM mailboxes WHERE id = ?").bind(id).first<MailboxRow>())!;
}

/* ------------------------------------------------------------------ overview */

adminRoutes.get("/overview", async (c) => {
  const db = c.env.DB;
  const since = new Date(Date.now() - 6 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

  const results = await db.batch([
    db.prepare("SELECT COUNT(*) AS n FROM users"),
    db.prepare("SELECT COUNT(*) AS n FROM domains WHERE status != 'disabled'"),
    db.prepare("SELECT COUNT(*) AS n FROM mailboxes WHERE disabled = 0"),
    db.prepare("SELECT COUNT(*) AS n FROM aliases"),
    db.prepare("SELECT COUNT(*) AS n FROM smtp_accounts"),
    db.prepare("SELECT COUNT(*) AS n FROM messages"),
    db.prepare("SELECT COUNT(*) AS n FROM messages WHERE direction = 'inbound' AND is_read = 0 AND is_trashed = 0"),
    db.prepare(
      "SELECT substr(received_at, 1, 10) AS day, COUNT(*) AS n FROM messages WHERE substr(received_at, 1, 10) >= ? GROUP BY day ORDER BY day",
    ).bind(since),
  ]);

  const count = (index: number): number => {
    const rows = results[index].results as { n?: number }[] | undefined;
    return Number(rows?.[0]?.n ?? 0);
  };

  const volumeRows = (results[7].results ?? []) as { day: string; n: number }[];
  const volume: { day: string; count: number }[] = [];
  for (let i = 6; i >= 0; i--) {
    const day = new Date(Date.now() - i * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    volume.push({ day, count: Number(volumeRows.find((row) => row.day === day)?.n ?? 0) });
  }

  const recent = await db
    .prepare(
      `SELECT m.id, m.from_name, m.from_addr, m.subject, m.snippet, m.received_at, m.is_read, m.direction,
              mb.local_part, d.name AS domain_name
       FROM messages m
       LEFT JOIN mailboxes mb ON mb.id = m.mailbox_id
       LEFT JOIN domains d ON d.id = mb.domain_id
       ORDER BY m.received_at DESC LIMIT 6`,
    )
    .all();

  const activity = await db.prepare("SELECT * FROM activity ORDER BY at DESC LIMIT 8").all<ActivityRow>();
  const domains = await db
    .prepare(
      `SELECT d.*, (SELECT COUNT(*) FROM mailboxes mb WHERE mb.domain_id = d.id) AS mailbox_count
       FROM domains d ORDER BY d.created_at DESC`,
    )
    .all<DomainListRow>();

  return c.json({
    counts: {
      users: count(0),
      domains: count(1),
      mailboxes: count(2),
      aliases: count(3),
      smtp: count(4),
      messages: count(5),
      unread: count(6),
    },
    volume,
    recent: recent.results ?? [],
    activity: activity.results ?? [],
    domains: (domains.results ?? []).map(domainPayload),
    workerName: await workerNameFor(c.env),
  });
});

/* ------------------------------------------------------------------- domains */

adminRoutes.get("/domains", async (c) => {
  const rows = await c.env.DB.prepare(
    `SELECT d.*, (SELECT COUNT(*) FROM mailboxes mb WHERE mb.domain_id = d.id) AS mailbox_count
     FROM domains d ORDER BY d.created_at DESC`,
  ).all<DomainListRow>();
  return c.json({ domains: (rows.results ?? []).map(domainPayload) });
});

adminRoutes.get("/cf/zones", async (c) => {
  const { token, source } = await resolveCfToken(c.env);
  if (!token) {
    return c.json(
      {
        error: "cf_token_missing",
        message: "Connect a Cloudflare API token first. It needs Zone Read, DNS Edit and Email Routing Edit.",
      },
      400,
    );
  }
  try {
    const zones = await listZones(token);
    const added = await c.env.DB.prepare("SELECT name FROM domains").all<{ name: string }>();
    const used = new Set((added.results ?? []).map((row) => row.name));
    return c.json({
      source,
      zones: zones.map((zone) => ({
        id: zone.id,
        name: zone.name,
        status: zone.status,
        account: zone.account?.name ?? null,
        alreadyAdded: used.has(zone.name),
      })),
    });
  } catch (error) {
    if (isTokenRejected(error)) {
      return c.json({ error: "cf_token_rejected", message: TOKEN_REJECTED_MESSAGE }, 400);
    }
    throw new HTTPException(502, {
      message: error instanceof Error ? error.message : "Cloudflare rejected the API token",
    });
  }
});

adminRoutes.post("/domains", async (c) => {
  const body = await c.req.json<{ zoneId?: string; subdomain?: string }>();
  const zoneId = clampString(body.zoneId, 64);
  if (!zoneId) throw new HTTPException(400, { message: "Pick a domain from your Cloudflare account" });

  const { token } = await resolveCfToken(c.env);
  if (!token) {
    throw new HTTPException(400, {
      message: "Connect a Cloudflare API token first, then add the domain again.",
    });
  }

  let zone;
  try {
    zone = await getZone(token, zoneId);
  } catch (error) {
    throw new HTTPException(502, {
      message: error instanceof Error ? error.message : "Could not read that domain from Cloudflare",
    });
  }

  const subdomain = clampString(body.subdomain, 200).trim().toLowerCase().replace(/^\.+|\.+$/g, "");
  if (subdomain && !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(subdomain)) {
    throw new HTTPException(400, { message: "That subdomain is not a valid DNS label" });
  }

  const name = subdomain ? `${subdomain}.${zone.name}` : zone.name;
  const existing = await c.env.DB.prepare("SELECT id FROM domains WHERE name = ?").bind(name).first();
  if (existing) throw new HTTPException(409, { message: `${name} is already connected` });

  const id = randomId("dom");
  await c.env.DB.prepare(
    "INSERT INTO domains (id, name, zone_id, kind, parent_zone, status, routing_enabled, zone_status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'connecting', 0, ?, ?, ?)",
  )
    .bind(id, name, zoneId, subdomain ? "subdomain" : "apex", zone.name, zone.status, nowIso(), nowIso())
    .run();

  const domain = (await c.env.DB.prepare("SELECT * FROM domains WHERE id = ?").bind(id).first<DomainRow>())!;

  try {
    const provisioned = await provisionDomain(c.env, domain, token);
    return c.json({ domain: domainPayload(provisioned) }, 201);
  } catch (error) {
    const failed = (await c.env.DB.prepare("SELECT * FROM domains WHERE id = ?").bind(id).first<DomainRow>())!;
    const message = isTokenRejected(error)
      ? TOKEN_REJECTED_MESSAGE
      : error instanceof Error
        ? error.message
        : "Cloudflare provisioning failed";
    return c.json({ error: "provision_failed", message, domain: domainPayload(failed) }, 502);
  }
});

/**
 * Import a domain Postfinch did not set up itself, by name instead of through the
 * API. Its nameservers and MX records are read over DNS: Cloudflare only accepts
 * mail for a domain that is an active zone on Cloudflare, so a domain hosted
 * elsewhere is stored with that problem shown instead of a false "active".
 */
adminRoutes.post("/domains/import", async (c) => {
  const body = await c.req.json<{ name?: string }>().catch(() => ({}) as { name?: string });
  const name = String(body.name || "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "")
    .replace(/\.$/, "");

  if (!/^(?!-)[a-z0-9-]{1,63}(\.[a-z0-9-]{1,63})+$/.test(name)) {
    throw new HTTPException(400, { message: "Enter a domain name like example.com" });
  }

  const existing = await c.env.DB.prepare("SELECT id FROM domains WHERE name = ?")
    .bind(name)
    .first<{ id: string }>();
  if (existing) throw new HTTPException(409, { message: `${name} is already added` });

  let check: InboundDnsCheck = EMPTY_INBOUND_CHECK;
  let dnsError: string | null = null;
  try {
    check = await checkInboundDns(name);
  } catch (error) {
    dnsError = error instanceof Error ? error.message : "DNS lookup failed";
  }

  const id = crypto.randomUUID();
  const now = nowIso();
  await c.env.DB.prepare(
    `INSERT INTO domains (id, name, zone_id, kind, parent_zone, status, routing_enabled, zone_status, cf_error, dns_records, created_at, updated_at)
     VALUES (?, ?, NULL, 'apex', NULL, ?, ?, 'external', ?, ?, ?, ?)`,
  )
    .bind(
      id,
      name,
      inboundStatus(check),
      check.ok ? 1 : 0,
      dnsError ?? (check.ok ? null : check.problem),
      JSON.stringify(check.records),
      now,
      now,
    )
    .run();

  const created = (await c.env.DB.prepare("SELECT * FROM domains WHERE id = ?").bind(id).first<DomainRow>())!;
  await logActivity(c.env.DB, "domain.imported", name, c.get("user").email);
  return c.json({ domain: domainPayload(created) }, 201);
});

adminRoutes.post("/domains/:id/retry", async (c) => {
  const domain = await c.env.DB.prepare("SELECT * FROM domains WHERE id = ?").bind(c.req.param("id")).first<DomainRow>();
  if (!domain) throw new HTTPException(404, { message: "Domain not found" });
  if (!domain.zone_id) {
    // Nothing to provision for an imported domain — re-check its DNS instead.
    const check = await checkInboundDns(domain.name);
    const updated = await applyInboundDns(c.env, domain.id, check, null);
    return c.json({ domain: domainPayload(updated) });
  }

  const { token } = await resolveCfToken(c.env);
  if (!token) throw new HTTPException(400, { message: "Connect a Cloudflare API token first" });
  try {
    const provisioned = await provisionDomain(c.env, domain, token);
    return c.json({ domain: domainPayload(provisioned) });
  } catch (error) {
    const failed = (await c.env.DB.prepare("SELECT * FROM domains WHERE id = ?").bind(domain.id).first<DomainRow>())!;
    const message = isTokenRejected(error)
      ? TOKEN_REJECTED_MESSAGE
      : error instanceof Error
        ? error.message
        : "Failed";
    return c.json({ error: "provision_failed", message, domain: domainPayload(failed) }, 502);
  }
});

adminRoutes.post("/domains/:id/verify", async (c) => {
  const domain = await c.env.DB.prepare("SELECT * FROM domains WHERE id = ?").bind(c.req.param("id")).first<DomainRow>();
  if (!domain) throw new HTTPException(404, { message: "Domain not found" });
  // Imported domains have no zone in our Cloudflare account: DNS is the only source of truth.
  if (!domain.zone_id) {
    const check = await checkInboundDns(domain.name);
    const updated = await applyInboundDns(c.env, domain.id, check, null);
    return c.json({ domain: domainPayload(updated) });
  }

  const { token } = await resolveCfToken(c.env);
  if (!token) throw new HTTPException(400, { message: "Connect a Cloudflare API token first" });

  try {
    const dns =
      domain.kind === "apex"
        ? await getRoutingDns(token, domain.zone_id)
        : (await listDnsRecords(token, domain.zone_id, domain.name)).filter((r) => r.type === "MX" || r.type === "TXT");
    const ready = dns.some((record) => record.type === "MX");
    await c.env.DB.prepare(
      "UPDATE domains SET routing_enabled = ?, status = ?, dns_records = ?, cf_error = NULL, updated_at = ? WHERE id = ?",
    )
      .bind(ready ? 1 : 0, ready ? "active" : "connecting", JSON.stringify(dns), nowIso(), domain.id)
      .run();
    const updated = (await c.env.DB.prepare("SELECT * FROM domains WHERE id = ?").bind(domain.id).first<DomainRow>())!;
    return c.json({ domain: domainPayload(updated) });
  } catch (error) {
    throw new HTTPException(502, {
      message: error instanceof Error ? error.message : "Could not verify DNS",
    });
  }
});

adminRoutes.patch("/domains/:id", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json<{ status?: string; catchAllMailboxId?: string | null }>();
  const domain = await c.env.DB.prepare("SELECT * FROM domains WHERE id = ?").bind(id).first<DomainRow>();
  if (!domain) throw new HTTPException(404, { message: "Domain not found" });

  if (body.status === "active" || body.status === "disabled") {
    await c.env.DB.prepare("UPDATE domains SET status = ?, updated_at = ? WHERE id = ?").bind(body.status, nowIso(), id).run();
  }
  if (body.catchAllMailboxId !== undefined) {
    const mailboxId = body.catchAllMailboxId ? String(body.catchAllMailboxId) : null;
    if (mailboxId) {
      const mailbox = await c.env.DB.prepare("SELECT id FROM mailboxes WHERE id = ? AND domain_id = ?")
        .bind(mailboxId, id)
        .first();
      if (!mailbox) throw new HTTPException(400, { message: "That mailbox is not on this domain" });
    }
    await c.env.DB.prepare("UPDATE domains SET catch_all_mailbox_id = ?, updated_at = ? WHERE id = ?")
      .bind(mailboxId, nowIso(), id)
      .run();
  }

  const updated = (await c.env.DB.prepare("SELECT * FROM domains WHERE id = ?").bind(id).first<DomainRow>())!;
  return c.json({ domain: domainPayload(updated) });
});

adminRoutes.delete("/domains/:id", async (c) => {
  const id = c.req.param("id");
  const domain = await c.env.DB.prepare("SELECT * FROM domains WHERE id = ?").bind(id).first<DomainRow>();
  if (!domain) throw new HTTPException(404, { message: "Domain not found" });

  const mailboxes = await c.env.DB.prepare("SELECT * FROM mailboxes WHERE domain_id = ?").bind(id).all<MailboxRow>();
  if (domain.kind === "subdomain" && domain.zone_id) {
    const { token } = await resolveCfToken(c.env);
    if (token) {
      for (const mailbox of mailboxes.results ?? []) {
        if (mailbox.rule_id) await deleteRoutingRule(token, domain.zone_id, mailbox.rule_id);
      }
    }
  }

  const objects = await c.env.DB.prepare(
    `SELECT m.r2_key AS msg_key, a.r2_key AS att_key
     FROM messages m LEFT JOIN attachments a ON a.message_id = m.id WHERE m.domain_id = ?`,
  )
    .bind(id)
    .all<{ msg_key: string | null; att_key: string | null }>();
  const keys = (objects.results ?? []).flatMap((row) => [row.msg_key, row.att_key]).filter((key): key is string => !!key);
  if (keys.length) await deleteFiles(c.env, keys);

  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM attachments WHERE message_id IN (SELECT id FROM messages WHERE domain_id = ?)").bind(id),
    c.env.DB.prepare("DELETE FROM messages WHERE domain_id = ?").bind(id),
    c.env.DB.prepare("DELETE FROM aliases WHERE domain_id = ?").bind(id),
    c.env.DB.prepare("DELETE FROM mailboxes WHERE domain_id = ?").bind(id),
    c.env.DB.prepare("UPDATE smtp_accounts SET domain_id = NULL WHERE domain_id = ?").bind(id),
    c.env.DB.prepare("DELETE FROM domains WHERE id = ?").bind(id),
  ]);

  await logActivity(c.env.DB, "domain.removed", `${domain.name} was removed from Postfinch`, c.get("user").email, "warn");
  return c.json({ ok: true, note: "Email Routing stays enabled in Cloudflare; turn it off there if you are done with the domain." });
});

/* ----------------------------------------------------------------- mailboxes */

adminRoutes.get("/mailboxes", async (c) => {
  const domainId = c.req.query("domainId");
  const sql = `SELECT mb.*, d.name AS domain_name, u.email AS user_email,
      (SELECT COALESCE(SUM(size), 0) FROM messages m WHERE m.mailbox_id = mb.id) AS used_bytes,
      (SELECT COUNT(*) FROM messages m WHERE m.mailbox_id = mb.id AND m.direction = 'inbound') AS message_count
    FROM mailboxes mb
    JOIN domains d ON d.id = mb.domain_id
    LEFT JOIN users u ON u.id = mb.user_id
    ${domainId ? "WHERE mb.domain_id = ?" : ""}
    ORDER BY d.name, mb.local_part`;

  const statement = domainId ? c.env.DB.prepare(sql).bind(domainId) : c.env.DB.prepare(sql);
  const rows = await statement.all<MailboxListRow>();

  const members = await c.env.DB.prepare(
    `SELECT mm.mailbox_id, u.id, u.email, u.name
     FROM mailbox_members mm JOIN users u ON u.id = mm.user_id
     ORDER BY u.email`,
  ).all<{ mailbox_id: string; id: string; email: string; name: string }>();

  const byMailbox = new Map<string, { id: string; email: string; name: string }[]>();
  for (const row of members.results ?? []) {
    const list = byMailbox.get(row.mailbox_id) ?? [];
    list.push({ id: row.id, email: row.email, name: row.name });
    byMailbox.set(row.mailbox_id, list);
  }

  return c.json({
    mailboxes: (rows.results ?? []).map((row) => ({ ...row, members: byMailbox.get(row.id) ?? [] })),
  });
});

adminRoutes.post("/mailboxes", async (c) => {
  const body = await c.req.json<{
    domainId?: string;
    localPart?: string;
    name?: string;
    quotaMb?: number | string | null;
    userId?: string | null;
    isShared?: boolean;
    memberUserIds?: string[];
  }>();

  const domain = await c.env.DB.prepare("SELECT * FROM domains WHERE id = ?")
    .bind(String(body.domainId ?? ""))
    .first<DomainRow>();
  if (!domain) throw new HTTPException(400, { message: "Pick a domain first" });

  const localPart = clampString(body.localPart, 64).trim().toLowerCase();
  if (!localPart || !/^[a-z0-9]([a-z0-9._+-]*[a-z0-9])?$/.test(localPart)) {
    throw new HTTPException(400, { message: "Use a valid address before the @ (letters, numbers, . _ + -)" });
  }

  const mailbox = await insertMailbox(
    c.env,
    domain,
    localPart,
    clampString(body.name, 120).trim() || localPart,
    body.userId ? String(body.userId) : null,
    toInt(body.quotaMb, null),
  );

  const memberIds = Array.isArray(body.memberUserIds)
    ? [...new Set(body.memberUserIds.map((value) => String(value)).filter(Boolean))].slice(0, 200)
    : [];
  if (body.isShared) {
    await c.env.DB.prepare("UPDATE mailboxes SET is_shared = 1 WHERE id = ?").bind(mailbox.id).run();
  }
  if (memberIds.length) {
    const createdAt = nowIso();
    await c.env.DB.batch(
      memberIds.map((userId) =>
        c.env.DB.prepare(
          "INSERT OR IGNORE INTO mailbox_members (mailbox_id, user_id, created_at) VALUES (?, ?, ?)",
        ).bind(mailbox.id, userId, createdAt),
      ),
    );
  }

  const created = (await c.env.DB.prepare("SELECT * FROM mailboxes WHERE id = ?").bind(mailbox.id).first<MailboxRow>())!;
  await logActivity(
    c.env.DB,
    "mailbox.created",
    `${mailbox.local_part}@${domain.name}${body.isShared ? " (shared inbox)" : ""}`,
    c.get("user").email,
  );
  return c.json({ mailbox: created }, 201);
});

adminRoutes.patch("/mailboxes/:id", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json<{
    name?: string;
    quotaMb?: number | string | null;
    disabled?: boolean;
    signature?: string;
    userId?: string | null;
    isShared?: boolean;
    memberUserIds?: string[];
  }>();

  const mailbox = await c.env.DB.prepare("SELECT * FROM mailboxes WHERE id = ?").bind(id).first<MailboxRow>();
  if (!mailbox) throw new HTTPException(404, { message: "Mailbox not found" });

  if (body.name !== undefined) {
    await c.env.DB.prepare("UPDATE mailboxes SET name = ? WHERE id = ?")
      .bind(clampString(body.name, 120).trim() || mailbox.local_part, id)
      .run();
  }
  if (body.quotaMb !== undefined) {
    await c.env.DB.prepare("UPDATE mailboxes SET quota_mb = ? WHERE id = ?").bind(toInt(body.quotaMb, null), id).run();
  }
  if (body.disabled !== undefined) {
    await c.env.DB.prepare("UPDATE mailboxes SET disabled = ? WHERE id = ?").bind(body.disabled ? 1 : 0, id).run();
  }
  if (body.signature !== undefined) {
    await c.env.DB.prepare("UPDATE mailboxes SET signature = ? WHERE id = ?")
      .bind(clampString(body.signature, 2000), id)
      .run();
  }
  if (body.userId !== undefined) {
    await c.env.DB.prepare("UPDATE mailboxes SET user_id = ? WHERE id = ?")
      .bind(body.userId ? String(body.userId) : null, id)
      .run();
  }

  if (body.isShared !== undefined) {
    await c.env.DB.prepare("UPDATE mailboxes SET is_shared = ? WHERE id = ?")
      .bind(body.isShared ? 1 : 0, id)
      .run();
  }

  if (body.memberUserIds !== undefined) {
    const memberIds = Array.isArray(body.memberUserIds)
      ? [...new Set(body.memberUserIds.map((value) => String(value)).filter(Boolean))].slice(0, 200)
      : [];

    await c.env.DB.prepare("DELETE FROM mailbox_members WHERE mailbox_id = ?").bind(id).run();
    if (memberIds.length) {
      const createdAt = nowIso();
      await c.env.DB.batch(
        memberIds.map((userId) =>
          c.env.DB.prepare(
            "INSERT OR IGNORE INTO mailbox_members (mailbox_id, user_id, created_at) VALUES (?, ?, ?)",
          ).bind(id, userId, createdAt),
        ),
      );
    }
    await logActivity(
      c.env.DB,
      "mailbox.shared",
      `${mailbox.local_part} shared with ${memberIds.length} ${memberIds.length === 1 ? "person" : "people"}`,
      c.get("user").email,
    );
  }

  const updated = (await c.env.DB.prepare("SELECT * FROM mailboxes WHERE id = ?").bind(id).first<MailboxRow>())!;
  return c.json({ mailbox: updated });
});

adminRoutes.delete("/mailboxes/:id", async (c) => {
  const id = c.req.param("id");
  const mailbox = await c.env.DB.prepare("SELECT * FROM mailboxes WHERE id = ?").bind(id).first<MailboxRow>();
  if (!mailbox) throw new HTTPException(404, { message: "Mailbox not found" });
  const domain = await c.env.DB.prepare("SELECT * FROM domains WHERE id = ?")
    .bind(mailbox.domain_id)
    .first<DomainRow>();

  if (mailbox.rule_id && domain?.zone_id) {
    const { token } = await resolveCfToken(c.env);
    if (token) await deleteRoutingRule(token, domain.zone_id, mailbox.rule_id);
  }

  const objects = await c.env.DB.prepare(
    `SELECT m.r2_key AS msg_key, a.r2_key AS att_key
     FROM messages m LEFT JOIN attachments a ON a.message_id = m.id WHERE m.mailbox_id = ?`,
  )
    .bind(id)
    .all<{ msg_key: string | null; att_key: string | null }>();
  const keys = (objects.results ?? []).flatMap((row) => [row.msg_key, row.att_key]).filter((key): key is string => !!key);
  if (keys.length) await deleteFiles(c.env, keys);

  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM attachments WHERE message_id IN (SELECT id FROM messages WHERE mailbox_id = ?)").bind(id),
    c.env.DB.prepare("DELETE FROM messages WHERE mailbox_id = ?").bind(id),
    c.env.DB.prepare("DELETE FROM aliases WHERE mailbox_id = ?").bind(id),
    c.env.DB.prepare("UPDATE domains SET catch_all_mailbox_id = NULL WHERE catch_all_mailbox_id = ?").bind(id),
    c.env.DB.prepare("DELETE FROM mailboxes WHERE id = ?").bind(id),
  ]);

  await logActivity(
    c.env.DB,
    "mailbox.deleted",
    `${mailbox.local_part}@${domain?.name ?? "domain"}`,
    c.get("user").email,
    "warn",
  );
  return c.json({ ok: true });
});

/* ------------------------------------------------------------------- aliases */

adminRoutes.get("/aliases", async (c) => {
  const rows = await c.env.DB.prepare(
    `SELECT a.*, d.name AS domain_name, mb.local_part AS target_local
     FROM aliases a JOIN domains d ON d.id = a.domain_id
     LEFT JOIN mailboxes mb ON mb.id = a.mailbox_id
     ORDER BY d.name, a.local_part`,
  ).all<AliasRow & { domain_name: string; target_local: string | null }>();
  return c.json({ aliases: rows.results ?? [] });
});

adminRoutes.post("/aliases", async (c) => {
  const body = await c.req.json<{ domainId?: string; localPart?: string; target?: string }>();
  const domain = await c.env.DB.prepare("SELECT * FROM domains WHERE id = ?")
    .bind(String(body.domainId ?? ""))
    .first<DomainRow>();
  if (!domain) throw new HTTPException(400, { message: "Pick a domain first" });

  const localPart = clampString(body.localPart, 64).trim().toLowerCase();
  if (!localPart || !/^[a-z0-9]([a-z0-9._+-]*[a-z0-9])?$/.test(localPart)) {
    throw new HTTPException(400, { message: "Use a valid alias before the @" });
  }

  const target = normalizeAddress(body.target);
  if (!isEmail(target)) throw new HTTPException(400, { message: "Enter a valid target address" });

  const mailbox = await c.env.DB.prepare("SELECT * FROM mailboxes WHERE domain_id = ? AND local_part = ?")
    .bind(domain.id, target.split("@")[0])
    .first<MailboxRow>();
  const sameDomain = splitAddress(target)?.domain === domain.name;

  const id = randomId("als");
  try {
    await c.env.DB.prepare("INSERT INTO aliases (id, domain_id, local_part, target, mailbox_id, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(id, domain.id, localPart, target, sameDomain ? mailbox?.id ?? null : null, nowIso())
      .run();
  } catch {
    throw new HTTPException(409, { message: `${localPart}@${domain.name} already exists` });
  }

  if (domain.kind === "subdomain") await ensureRoutingRule(c.env, domain, `${localPart}@${domain.name}`);
  await logActivity(c.env.DB, "alias.created", `${localPart}@${domain.name} → ${target}`, c.get("user").email);
  return c.json({ ok: true, id }, 201);
});

adminRoutes.delete("/aliases/:id", async (c) => {
  await c.env.DB.prepare("DELETE FROM aliases WHERE id = ?").bind(c.req.param("id")).run();
  return c.json({ ok: true });
});

/* --------------------------------------------------------------------- users */

adminRoutes.get("/users", async (c) => {
  const rows = await c.env.DB.prepare(
    `SELECT u.id, u.email, u.name, u.role, u.disabled, u.must_change_password, u.created_at, u.last_login_at,
       (SELECT COUNT(*) FROM mailboxes mb WHERE mb.user_id = u.id) AS mailbox_count
     FROM users u ORDER BY u.created_at`,
  ).all<UserRow & { mailbox_count: number }>();
  return c.json({ users: rows.results ?? [] });
});

adminRoutes.post("/users", async (c) => {
  const body = await c.req.json<{
    name?: string;
    password?: string;
    role?: string;
    domainId?: string;
    localPart?: string;
    quotaMb?: number | string | null;
    requirePasswordChange?: boolean;
  }>();

  const name = clampString(body.name, 120).trim();
  const password = String(body.password ?? "");
  const domainId = clampString(body.domainId, 64).trim();
  const localPart = clampString(body.localPart, 64).trim().toLowerCase();

  if (!name) throw new HTTPException(400, { message: "Enter a name" });
  if (password.length < 8) throw new HTTPException(400, { message: "Use at least 8 characters for the password" });
  if (!domainId) throw new HTTPException(400, { message: "Pick a verified domain for this user" });
  if (!localPart || !/^[a-z0-9]([a-z0-9._+-]*[a-z0-9])?$/.test(localPart)) {
    throw new HTTPException(400, { message: "Use a valid address before the @ (letters, numbers, . _ + -)" });
  }

  const domain = await c.env.DB.prepare("SELECT * FROM domains WHERE id = ?").bind(domainId).first<DomainRow>();
  if (!domain) throw new HTTPException(400, { message: "That domain is no longer connected" });
  if (domain.status !== "active" && !domain.routing_enabled) {
    throw new HTTPException(400, {
      message: `${domain.name} is not verified yet. Finish its DNS and Email Routing setup, then add users on it.`,
    });
  }

  const email = `${localPart}@${domain.name}`;
  if (await c.env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(email).first()) {
    throw new HTTPException(409, { message: "A user with that email already exists" });
  }

  const role = body.role === "owner" || body.role === "admin" ? body.role : "member";
  const id = randomId("usr");
  await c.env.DB.prepare(
    "INSERT INTO users (id, email, name, password_hash, role, disabled, must_change_password, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)",
  )
    .bind(id, email, name, await hashPassword(password), role, body.requirePasswordChange ? 1 : 0, nowIso())
    .run();

  // The user's address on the verified domain is their inbox.
  let mailbox: MailboxRow | null = null;
  let warning: string | undefined;
  try {
    mailbox = await insertMailbox(c.env, domain, localPart, name, id, toInt(body.quotaMb, null));
  } catch (error) {
    if (error instanceof HTTPException && error.status === 409) {
      // The address already had a mailbox: hand ownership to this user instead of failing.
      const existing = await c.env.DB.prepare("SELECT * FROM mailboxes WHERE domain_id = ? AND local_part = ?")
        .bind(domain.id, localPart)
        .first<MailboxRow>();
      if (existing) {
        await c.env.DB.prepare("UPDATE mailboxes SET user_id = ? WHERE id = ?").bind(id, existing.id).run();
        mailbox = { ...existing, user_id: id };
      } else {
        warning = error.message;
      }
    } else if (error instanceof HTTPException) {
      warning = error.message;
    } else {
      warning = error instanceof Error ? error.message : "Could not create the inbox";
    }
  }

  await logActivity(c.env.DB, "user.created", `${email} (${role})`, c.get("user").email);
  return c.json({ user: { id, email, name, role, disabled: 0 }, mailbox, warning }, 201);
});

adminRoutes.patch("/users/:id", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json<{
    name?: string;
    role?: string;
    disabled?: boolean;
    password?: string;
    requirePasswordChange?: boolean;
  }>();
  const target = await c.env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(id).first<UserRow>();
  if (!target) throw new HTTPException(404, { message: "User not found" });

  if (body.name !== undefined) {
    await c.env.DB.prepare("UPDATE users SET name = ? WHERE id = ?")
      .bind(clampString(body.name, 120).trim() || target.name, id)
      .run();
  }
  if (body.role !== undefined) {
    if (!["owner", "admin", "member"].includes(body.role)) throw new HTTPException(400, { message: "Unknown role" });
    if (id === c.get("user").id && body.role !== "owner") {
      throw new HTTPException(400, { message: "You cannot change your own owner role" });
    }
    await c.env.DB.prepare("UPDATE users SET role = ? WHERE id = ?").bind(body.role, id).run();
  }
  if (body.disabled !== undefined) {
    if (id === c.get("user").id && body.disabled) {
      throw new HTTPException(400, { message: "You cannot disable your own account" });
    }
    await c.env.DB.prepare("UPDATE users SET disabled = ? WHERE id = ?").bind(body.disabled ? 1 : 0, id).run();
    if (body.disabled) await c.env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(id).run();
  }
  if (body.password) {
    if (String(body.password).length < 8) throw new HTTPException(400, { message: "Use at least 8 characters" });
    await c.env.DB.prepare("UPDATE users SET password_hash = ? WHERE id = ?")
      .bind(await hashPassword(String(body.password)), id)
      .run();
    await c.env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(id).run();
  }

  if (body.requirePasswordChange !== undefined) {
    await c.env.DB.prepare("UPDATE users SET must_change_password = ? WHERE id = ?")
      .bind(body.requirePasswordChange ? 1 : 0, id)
      .run();
  }

  const updated = await c.env.DB.prepare("SELECT id, email, name, role, disabled, created_at FROM users WHERE id = ?")
    .bind(id)
    .first();
  return c.json({ user: updated });
});

adminRoutes.delete("/users/:id", async (c) => {
  const id = c.req.param("id");
  if (id === c.get("user").id) throw new HTTPException(400, { message: "You cannot delete your own account" });
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE mailboxes SET user_id = NULL WHERE user_id = ?").bind(id),
    c.env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(id),
    c.env.DB.prepare("DELETE FROM users WHERE id = ?").bind(id),
  ]);
  await logActivity(c.env.DB, "user.deleted", id, c.get("user").email, "warn");
  return c.json({ ok: true });
});

/* ---------------------------------------------------------------- SMTP setup */

function smtpPayload(account: SmtpRow & { domain_name?: string | null }) {
  return {
    id: account.id,
    name: account.name,
    host: account.host,
    port: account.port,
    secure_type: account.secure_type,
    username: account.username,
    from_email: account.from_email,
    from_name: account.from_name,
    domain_id: account.domain_id,
    domain_name: account.domain_name ?? null,
    is_default: account.is_default,
    status: account.status,
    last_error: account.last_error,
    created_at: account.created_at,
    has_password: true,
  };
}

adminRoutes.get("/smtp", async (c) => {
  const rows = await c.env.DB.prepare(
    `SELECT s.*, d.name AS domain_name FROM smtp_accounts s LEFT JOIN domains d ON d.id = s.domain_id ORDER BY s.is_default DESC, s.created_at`,
  ).all<SmtpRow & { domain_name: string | null }>();
  return c.json({ accounts: (rows.results ?? []).map(smtpPayload) });
});

adminRoutes.post("/smtp", async (c) => {
  const body = await c.req.json<{
    name?: string;
    host?: string;
    port?: number | string;
    username?: string;
    password?: string;
    fromEmail?: string;
    fromName?: string;
    isDefault?: boolean;
  }>();

  const host = clampString(body.host, 255).trim().toLowerCase();
  const port = toInt(body.port, 0) ?? 0;
  const username = clampString(body.username, 255).trim();
  const password = String(body.password ?? "");
  const fromEmail = normalizeAddress(body.fromEmail);

  if (!host) throw new HTTPException(400, { message: "Enter the SMTP host" });
  const portError = validateSmtpPort(port);
  if (portError) throw new HTTPException(400, { message: portError });
  if (!username) throw new HTTPException(400, { message: "Enter the SMTP username" });
  if (!password) throw new HTTPException(400, { message: "Enter the SMTP password" });
  if (!isEmail(fromEmail)) throw new HTTPException(400, { message: "Enter a valid From address" });

  const id = randomId("smtp");
  const isDefault = body.isDefault ? 1 : 0;
  if (isDefault) await c.env.DB.prepare("UPDATE smtp_accounts SET is_default = 0").run();

  const domainRow = await c.env.DB.prepare("SELECT id FROM domains WHERE name = ?")
    .bind(splitAddress(fromEmail)?.domain ?? "")
    .first<{ id: string }>();

  await c.env.DB.prepare(
    `INSERT INTO smtp_accounts (id, name, host, port, secure_type, username, password_enc, from_email, from_name, domain_id, is_default, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unverified', ?, ?)`,
  )
    .bind(
      id,
      clampString(body.name, 120).trim() || `${host}`,
      host,
      port,
      securityForPort(port),
      username,
      await encryptSecret(password, await getAppSecret(c.env)),
      fromEmail,
      clampString(body.fromName, 120).trim() || null,
      domainRow?.id ?? null,
      isDefault,
      nowIso(),
      nowIso(),
    )
    .run();

  await logActivity(c.env.DB, "smtp.created", `${fromEmail} via ${host}:${port}`, c.get("user").email);
  const row = (await c.env.DB.prepare("SELECT * FROM smtp_accounts WHERE id = ?").bind(id).first<SmtpRow>())!;
  return c.json({ account: smtpPayload(row) }, 201);
});

adminRoutes.patch("/smtp/:id", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json<{
    name?: string;
    host?: string;
    port?: number | string;
    username?: string;
    password?: string;
    fromEmail?: string;
    fromName?: string;
    isDefault?: boolean;
  }>();
  const account = await c.env.DB.prepare("SELECT * FROM smtp_accounts WHERE id = ?").bind(id).first<SmtpRow>();
  if (!account) throw new HTTPException(404, { message: "SMTP account not found" });

  const port = body.port !== undefined ? toInt(body.port, account.port) ?? account.port : account.port;
  const portError = validateSmtpPort(port);
  if (portError) throw new HTTPException(400, { message: portError });

  let passwordEnc = account.password_enc;
  if (body.password) {
    passwordEnc = await encryptSecret(String(body.password), await getAppSecret(c.env));
  }

  if (body.isDefault) await c.env.DB.prepare("UPDATE smtp_accounts SET is_default = 0").run();

  await c.env.DB.prepare(
    `UPDATE smtp_accounts SET name = ?, host = ?, port = ?, secure_type = ?, username = ?, password_enc = ?,
      from_email = ?, from_name = ?, is_default = ?, status = 'unverified', updated_at = ? WHERE id = ?`,
  )
    .bind(
      body.name !== undefined ? clampString(body.name, 120).trim() || account.name : account.name,
      body.host !== undefined ? clampString(body.host, 255).trim().toLowerCase() || account.host : account.host,
      port,
      securityForPort(port),
      body.username !== undefined ? clampString(body.username, 255).trim() || account.username : account.username,
      passwordEnc,
      body.fromEmail !== undefined ? normalizeAddress(body.fromEmail) || account.from_email : account.from_email,
      body.fromName !== undefined ? clampString(body.fromName, 120).trim() || null : account.from_name,
      body.isDefault ? 1 : account.is_default,
      nowIso(),
      id,
    )
    .run();

  const updated = (await c.env.DB.prepare("SELECT * FROM smtp_accounts WHERE id = ?").bind(id).first<SmtpRow>())!;
  return c.json({ account: smtpPayload(updated) });
});

adminRoutes.post("/smtp/:id/test", async (c) => {
  const id = c.req.param("id");
  const account = await c.env.DB.prepare("SELECT * FROM smtp_accounts WHERE id = ?").bind(id).first<SmtpRow>();
  if (!account) throw new HTTPException(404, { message: "SMTP account not found" });

  try {
    const password = await decryptStoredSecret(c.env, account.password_enc);
    const result = await testSmtp({
      host: account.host,
      port: account.port,
      username: account.username,
      password,
      fromEmail: account.from_email,
      fromName: account.from_name,
    });
    await c.env.DB.prepare("UPDATE smtp_accounts SET status = 'connected', last_error = NULL, updated_at = ? WHERE id = ?")
      .bind(nowIso(), id)
      .run();
    await logActivity(c.env.DB, "smtp.tested", `${account.host}:${account.port} connected`, c.get("user").email);
    return c.json({ ok: true, capabilities: result.capabilities });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await c.env.DB.prepare("UPDATE smtp_accounts SET status = 'error', last_error = ?, updated_at = ? WHERE id = ?")
      .bind(message.slice(0, 500), nowIso(), id)
      .run();
    await logActivity(c.env.DB, "smtp.test_failed", `${account.host}:${account.port}: ${message}`, c.get("user").email, "error");
    return c.json({ ok: false, message }, 502);
  }
});

adminRoutes.post("/smtp/:id/default", async (c) => {
  const id = c.req.param("id");
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE smtp_accounts SET is_default = 0"),
    c.env.DB.prepare("UPDATE smtp_accounts SET is_default = 1 WHERE id = ?").bind(id),
  ]);
  return c.json({ ok: true });
});

adminRoutes.delete("/smtp/:id", async (c) => {
  await c.env.DB.prepare("DELETE FROM smtp_accounts WHERE id = ?").bind(c.req.param("id")).run();
  return c.json({ ok: true });
});

/* ------------------------------------------------------------------ settings */

adminRoutes.get("/settings", async (c) => {
  const { source, token } = await resolveCfToken(c.env);
  const tokenStored = await getSetting(c.env.DB, "cf_api_token");
  const smtp = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM smtp_accounts").first<{ n: number }>();
  return c.json({
    appName: (await getSetting(c.env.DB, "app_name")) || c.env.APP_NAME || "Postfinch",
    workerName: await workerNameFor(c.env),
    secretReady: true,
    secretSource: c.env.SECRET_KEY?.trim() ? "env" : "generated",
    cf: {
      configured: Boolean(token),
      source,
      tokenHint: token ? `••••${token.slice(-4)}` : null,
      storedInApp: Boolean(tokenStored),
    },
    autoReply: {
      enabled: (await getSetting(c.env.DB, "auto_reply_enabled")) === "1",
      subject: (await getSetting(c.env.DB, "auto_reply_subject")) ?? "",
      message: (await getSetting(c.env.DB, "auto_reply_message")) ?? "",
      sendingReady: Boolean(smtp?.n),
    },
  });
});

adminRoutes.put("/settings", async (c) => {
  const body = await c.req.json<{
    appName?: string;
    workerName?: string;
    autoReply?: { enabled?: boolean; subject?: string; message?: string };
  }>();
  if (body.appName !== undefined) {
    const name = clampString(body.appName, 60).trim();
    if (name) await putSetting(c.env.DB, "app_name", name);
  }
  if (body.workerName !== undefined) {
    const worker = clampString(body.workerName, 120).trim();
    if (!worker) throw new HTTPException(400, { message: "Worker name cannot be empty" });
    await putSetting(c.env.DB, "worker_name", worker);
  }
  if (body.autoReply !== undefined) {
    const enabled = Boolean(body.autoReply.enabled);
    const subject = clampString(body.autoReply.subject, 200).trim();
    const message = clampString(body.autoReply.message, 5000).trim();
    if (enabled && !message) {
      throw new HTTPException(400, { message: "Write the auto-reply message before enabling it" });
    }
    await putSetting(c.env.DB, "auto_reply_enabled", enabled ? "1" : "0");
    await putSetting(c.env.DB, "auto_reply_subject", subject);
    await putSetting(c.env.DB, "auto_reply_message", message);
    await logActivity(
      c.env.DB,
      "settings.auto_reply",
      enabled ? "Auto-reply enabled" : "Auto-reply disabled",
      c.get("user").email,
    );
  }
  return c.json({ ok: true, workerName: await workerNameFor(c.env) });
});

adminRoutes.put("/settings/cf-token", async (c) => {
  const body = await c.req.json<{ token?: string }>();
  const token = String(body.token ?? "").trim();
  if (!token) throw new HTTPException(400, { message: "Paste a Cloudflare API token" });

  try {
    const zones = await listZones(token);
    await putSetting(c.env.DB, "cf_api_token", await encryptSecret(token, await getAppSecret(c.env)));
    await logActivity(c.env.DB, "cf.token_saved", `Token stored (${zones.length} zones visible)`, c.get("user").email);
    return c.json({ ok: true, zones: zones.length });
  } catch (error) {
    const message = isTokenRejected(error)
      ? TOKEN_REJECTED_MESSAGE
      : error instanceof CloudflareError
        ? `${error.message}. Check that the token has Zone Read, DNS Edit and Email Routing Edit.`
        : error instanceof Error
          ? error.message
          : "Cloudflare rejected the token";
    throw new HTTPException(400, { message });
  }
});

adminRoutes.delete("/settings/cf-token", async (c) => {
  await deleteSetting(c.env.DB, "cf_api_token");
  await logActivity(c.env.DB, "cf.token_removed", "Cloudflare API token removed", c.get("user").email, "warn");
  return c.json({ ok: true });
});

/* ------------------------------------------------------------------ activity */

adminRoutes.get("/activity", async (c) => {
  const limit = Math.min(Math.max(toInt(c.req.query("limit"), 60) ?? 60, 1), 200);
  const rows = await c.env.DB.prepare("SELECT * FROM activity ORDER BY at DESC LIMIT ?").bind(limit).all<ActivityRow>();
  return c.json({ activity: rows.results ?? [] });
});
