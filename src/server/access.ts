/** Network access policy: loopback and Tailscale only, plus an optional token. */
import { networkInterfaces } from "node:os";

/** Tailscale assigns addresses from 100.64.0.0/10 and fd7a:115c:a1e0::/48. */
export function isTailscaleV4(ip: string): boolean {
  const m = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(ip);
  if (!m) return false;
  return Number(m[1]) === 100 && Number(m[2]) >= 64 && Number(m[2]) <= 127;
}

export function isAllowedAddress(raw: string, extra: string[] = []): boolean {
  const ip = raw.replace(/^::ffff:/i, "").replace(/%.*$/, "").toLowerCase();
  if (ip === "::1" || ip.startsWith("127.")) return true;
  if (isTailscaleV4(ip)) return true;
  if (ip.startsWith("fd7a:115c:a1e0:")) return true;
  return extra.some((cidr) => inCidr(ip, cidr));
}

function inCidr(ip: string, cidr: string): boolean {
  const [base, bitsStr] = cidr.split("/");
  const bits = Number(bitsStr ?? 32);
  const a = v4(ip);
  const b = v4(base ?? "");
  if (a === null || b === null) return ip === base;
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (a & mask) === (b & mask);
}

function v4(ip: string): number | null {
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return ((p[0]! << 24) | (p[1]! << 16) | (p[2]! << 8) | p[3]!) >>> 0;
}

/** This machine's Tailscale IPv4 address, if it has one. */
export function tailscaleAddress(): string | undefined {
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family === "IPv4" && isTailscaleV4(a.address)) return a.address;
    }
  }
  return undefined;
}
