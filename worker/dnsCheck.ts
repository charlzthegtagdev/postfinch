/**
 * DNS checks for imported domains (added by name instead of through the API).
 *
 * Cloudflare Email Routing only accepts mail for a domain that runs on Cloudflare
 * nameservers: the routing rules live in the zone, and Cloudflare's MX edge
 * answers every recipient of a domain it has no routing entry for with
 * `550 5.1.1 Domain does not exist`. Pointing MX at route*.mx.cloudflare.net
 * from another DNS host therefore cannot work, so nameservers are checked too.
 */
export interface MxRecord {
  type: "MX";
  name: string;
  content: string;
  priority: number;
}

export interface InboundDnsCheck {
  /** Cloudflare will accept and route mail for this domain. */
  ok: boolean;
  /** Nameservers point at Cloudflare. */
  cloudflareDns: boolean;
  /** MX records point at Cloudflare Email Routing. */
  cloudflareMx: boolean;
  nameservers: string[];
  records: MxRecord[];
  /** Why mail will bounce, when it will. */
  problem: string | null;
}

export const EMPTY_INBOUND_CHECK: InboundDnsCheck = {
  ok: false,
  cloudflareDns: false,
  cloudflareMx: false,
  nameservers: [],
  records: [],
  problem: null,
};

const CLOUDFLARE_MX = /(^|\.)mx\.cloudflare\.net$/i;
const CLOUDFLARE_NS = /(^|\.)ns\.cloudflare\.com$/i;

interface DohAnswer {
  type: number;
  data: string;
}

async function lookup(name: string, type: "MX" | "NS"): Promise<DohAnswer[]> {
  const response = await fetch(
    `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=${type}`,
    { headers: { accept: "application/dns-json" } },
  );
  if (!response.ok) throw new Error(`DNS lookup failed (${response.status}). Try again in a moment.`);
  const data = (await response.json()) as { Answer?: DohAnswer[] };
  return data.Answer ?? [];
}

function describe(names: string[]): string {
  return names.length ? names.join(", ") : "no nameservers found";
}

export async function checkInboundDns(name: string): Promise<InboundDnsCheck> {
  const [nsAnswers, mxAnswers] = await Promise.all([lookup(name, "NS"), lookup(name, "MX")]);

  const nameservers = nsAnswers
    .filter((answer) => answer.type === 2)
    .map((answer) => answer.data.trim().replace(/\.$/, "").toLowerCase())
    .filter(Boolean);

  const records: MxRecord[] = mxAnswers
    .filter((answer) => answer.type === 15)
    .map((answer) => {
      const [priority, host] = answer.data.trim().split(/\s+/);
      return {
        type: "MX" as const,
        name,
        content: (host || "").replace(/\.$/, "").toLowerCase(),
        priority: Number(priority) || 10,
      };
    })
    .filter((record) => Boolean(record.content));

  const cloudflareDns = nameservers.some((ns) => CLOUDFLARE_NS.test(ns));
  const cloudflareMx = records.some((record) => CLOUDFLARE_MX.test(record.content));

  if (!cloudflareDns) {
    return {
      ok: false,
      cloudflareDns,
      cloudflareMx,
      nameservers,
      records,
      problem:
        `${name} is not on Cloudflare nameservers (${describe(nameservers)}), so Cloudflare Email Routing cannot ` +
        'deliver its mail: senders get "550 5.1.1 Domain does not exist" and every message bounces. Pointing MX at ' +
        "route1.mx.cloudflare.net from another DNS host is not enough — the domain has to be an active zone in this " +
        "Cloudflare account. Add the site in Cloudflare, change its nameservers to the pair Cloudflare gives you, " +
        "then press Retry.",
    };
  }

  if (!cloudflareMx) {
    return {
      ok: false,
      cloudflareDns,
      cloudflareMx,
      nameservers,
      records,
      problem:
        `${name} is on Cloudflare nameservers but has no Email Routing MX records ` +
        "(route1/2/3.mx.cloudflare.net) yet. Enable Email Routing for the zone, then press Retry.",
    };
  }

  return { ok: true, cloudflareDns, cloudflareMx, nameservers, records, problem: null };
}
