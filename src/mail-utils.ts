import type { Address, Email } from "postal-mime";

export function formatAddress(address: Address | undefined): string {
  if (!address) return "";
  if (address.group) return address.group.map((item) => formatAddress(item)).filter(Boolean).join(", ");
  if (!address.address) return "";
  return address.name ? `${address.name} <${address.address}>` : address.address;
}

export function formatAddresses(addresses: Address[] | undefined): string[] {
  return (addresses ?? []).flatMap((address) => {
    if (address.group) return address.group.map((item) => formatAddress(item));
    return [formatAddress(address)];
  }).filter(Boolean);
}

export function extractAddress(value: string): string {
  const match = value.match(/<([^<>]+)>/);
  return (match?.[1] ?? value).trim().toLowerCase();
}

export function parseMessageIds(value: string | undefined): string[] {
  if (!value) return [];
  const bracketed = [...value.matchAll(/<[^<>\s]+@[^<>\s]+>/g)].map((match) => match[0]);
  if (bracketed.length) return [...new Set(bracketed)];
  return value.split(/\s+/).map((item) => item.trim()).filter((item) => item.includes("@")).map((item) => item.startsWith("<") ? item : `<${item}>`);
}

export function normalizeSubject(subject: string | undefined): string {
  let value = (subject ?? "").trim().toLowerCase();
  for (;;) {
    const next = value.replace(/^(re|fwd?|aw|sv)\s*:\s*/i, "").trim();
    if (next === value) break;
    value = next;
  }
  return value;
}

export function stripHtml(html: string): string {
  return html
    .replace(/<\s*br\s*\/?\s*>/gi, "\n")
    .replace(/<\/\s*(p|div|li|tr|h[1-6])\s*>/gi, "\n")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'");
}

export function bodyText(parsed: Email): string {
  return parsed.text ?? (parsed.html ? stripHtml(parsed.html) : "");
}

export function extractReplyText(text: string): string {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const kept: string[] = [];
  for (const line of lines) {
    if (/^On .+ wrote:\s*$/.test(line)) break;
    if (/^-+\s*Original Message\s*-+$/i.test(line.trim())) break;
    if (/^From:\s.+\n?/i.test(line) && kept.length > 0) break;
    if (!line.trimStart().startsWith(">")) kept.push(line);
  }
  return kept.join("\n").trimEnd();
}

export function previewText(text: string, maxLength = 160): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  return normalized.length > maxLength ? `${normalized.slice(0, maxLength - 1)}…` : normalized;
}

export function headersObject(headers: Array<{ key: string; value: string }>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const header of headers) {
    if (header.key === "authentication-results") continue;
    result[header.key] = result[header.key] ? `${result[header.key]}, ${header.value}` : header.value;
  }
  return result;
}

export function authenticationResults(headers: Array<{ key: string; value: string }>): Record<string, string> {
  const value = headers.find((header) => header.key === "authentication-results")?.value;
  if (!value) return {};
  const result: Record<string, string> = {};
  const spf = value.match(/\bspf=(pass|fail|none|neutral|softfail|temperror|permerror)\b/i)?.[1]?.toLowerCase();
  const dkim = value.match(/\bdkim=(pass|fail|none|neutral|softfail|temperror|permerror)\b/i)?.[1]?.toLowerCase();
  const dmarc = value.match(/\bdmarc=(pass|fail|none|neutral|softfail|temperror|permerror)\b/i)?.[1]?.toLowerCase();
  const spfDomain = value.match(/\bsmtp\.mailfrom=([^\s;]+)/i)?.[1];
  const dkimDomain = value.match(/\bheader\.d=([^\s;]+)/i)?.[1];
  const dmarcDomain = value.match(/\bheader\.from=([^\s;]+)/i)?.[1];
  if (spf) result.spf = spf;
  if (dkim) result.dkim = dkim;
  if (dmarc) result.dmarc = dmarc;
  if (spfDomain) result.spf_domain = spfDomain;
  if (dkimDomain) result.dkim_domain = dkimDomain;
  if (dmarcDomain) result.dmarc_domain = dmarcDomain;
  return result;
}

export function messageIdOrFallback(value: string | undefined): string {
  if (value?.includes("@")) return value.startsWith("<") ? value : `<${value}>`;
  return `<${crypto.randomUUID()}@generated.openagentmail.local>`;
}

export function validIsoDate(value: string | undefined, fallback: string): string {
  if (!value) return fallback;
  const time = Date.parse(value);
  return Number.isNaN(time) ? fallback : new Date(time).toISOString();
}
