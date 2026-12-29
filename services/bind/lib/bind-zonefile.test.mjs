import { describe, expect, it } from "vitest";
import {
  diffCanonicalZones,
  nextSoaSerial,
  nsDelegationHidesChildren,
  parseCanonicalDump,
  parseZoneFile,
  replaceOwnerRecords,
  replaceSoaSerial,
  serialAhead,
} from "./bind-zonefile.mjs";

const SAMPLE = `$TTL 3600
$ORIGIN example.invalid.
; header comment
@ IN SOA ns.example.invalid. hostmaster.example.invalid. (
  2026010101 ; serial
  3600 ; refresh
  1800 ; retry
  604800 ; expire
  86400 ) ; minimum
@ IN NS ns.example.invalid.
ns IN A 192.0.2.2
intranet 3600 IN A 192.0.2.50
www IN A 192.0.2.81
    IN AAAA 2001:db8::81
txt 3600 IN TXT "hello; world" "more"
projects.example.invalid. 300 IN CNAME waf.example.invalid.
; keep me
other IN A 192.0.2.9
`;

describe("bind-zonefile", () => {
  it("parses relative, absolute, inherited owners, quotes, comments, and parentheses", () => {
    const parsed = parseZoneFile(SAMPLE, "example.invalid");
    expect(parsed.ttl).toBe(3600);
    expect(parsed.origin).toBe("example.invalid");
    expect(parsed.soa?.rdata).toContain("2026010101");
    expect(parsed.soa?.rdata).toContain("86400");
    const owners = parsed.records.map((r) => `${r.ownerCanon}/${r.type}`);
    expect(owners).toContain("ns/A");
    expect(owners).toContain("www/AAAA");
    expect(parsed.records.find((r) => r.type === "AAAA")?.inheritedOwner).toBe(true);
    expect(parsed.records.find((r) => r.ownerCanon === "projects")?.rdata).toMatch(/waf\.example\.invalid/);
    expect(parsed.records.find((r) => r.ownerCanon === "txt")?.rdata).toContain("hello; world");
  });

  it("refuses $INCLUDE and $GENERATE", () => {
    expect(() => parseZoneFile("$INCLUDE other.zone\n", "example.invalid")).toThrow(/\$INCLUDE/);
    expect(() => parseZoneFile("$GENERATE 1-2 $ A 192.0.2.1\n", "example.invalid")).toThrow(/\$GENERATE/);
  });

  it("replaces only the target owner and keeps comments", () => {
    const parsed = parseZoneFile(SAMPLE, "example.invalid");
    let text = replaceOwnerRecords(parsed, "projects", [
      { type: "NS", name: "projects", data: "elly.ns.cloudflare.com.", ttl: 3600 },
      { type: "NS", name: "projects", data: "rodrigo.ns.cloudflare.com.", ttl: 3600 },
    ]);
    text = replaceSoaSerial(text, "2026010101", "2026122901", "example.invalid");
    expect(text).toContain("; keep me");
    expect(text).toContain("$TTL 3600");
    expect(text).toContain("$ORIGIN example.invalid.");
    expect(text).toContain("intranet 3600 IN A 192.0.2.50");
    expect(text).toContain("other IN A 192.0.2.9");
    expect(text).toContain("elly.ns.cloudflare.com.");
    expect(text).not.toContain("CNAME waf.example.invalid.");
    const after = parseZoneFile(text, "example.invalid");
    expect(after.records.filter((r) => r.ownerCanon === "projects").map((r) => r.type)).toEqual(["NS", "NS"]);
    expect(after.records.find((r) => r.ownerCanon === "intranet")?.rdata).toBe("192.0.2.50");
    expect(after.records.find((r) => r.type === "AAAA")?.ownerCanon).toBe("www");
  });

  it("bumps serial past a live serial that is ahead of the date format", () => {
    expect(nextSoaSerial("2026010101", "2026122901")).toBe("2026122901");
    expect(nextSoaSerial("2026999901", "2026122901")).toBe("2026999902");
    expect(serialAhead(2026999902, 2026999901)).toBe(true);
  });

  it("replaces the SOA serial without changing a matching $TTL", () => {
    const live = `$TTL 3600
@ IN SOA ns.example.invalid. hostmaster.example.invalid. 3600 3600 1800 604800 86400
@ IN NS ns.example.invalid.
`;
    const text = replaceSoaSerial(live, "3600", "3601", "example.invalid");
    expect(text).toContain("$TTL 3600");
    expect(text).toContain(" 3601 ");
    expect(parseZoneFile(text, "example.invalid").soa?.rdata).toMatch(/^ns\.example\.invalid\. hostmaster\.example\.invalid\. 3601 /);
  });

  it("detects children hidden by a new NS delegation", () => {
    const parsed = parseZoneFile(
      `${SAMPLE}foo.projects IN A 192.0.2.77\n`,
      "example.invalid",
    );
    const hidden = nsDelegationHidesChildren(parsed.records, "projects", [{ type: "NS" }]);
    expect(hidden.some((r) => r.ownerCanon === "foo.projects")).toBe(true);
  });

  it("canonical diff allows only the owner and SOA serial to change", () => {
    const before = parseCanonicalDump(`
example.invalid. 3600 IN SOA ns.example.invalid. hostmaster.example.invalid. 1 3600 1800 604800 86400
intranet.example.invalid. 3600 IN A 192.0.2.50
projects.example.invalid. 300 IN CNAME waf.example.invalid.
`);
    const after = parseCanonicalDump(`
example.invalid. 3600 IN SOA ns.example.invalid. hostmaster.example.invalid. 2 3600 1800 604800 86400
intranet.example.invalid. 3600 IN A 192.0.2.50
projects.example.invalid. 3600 IN NS elly.ns.cloudflare.com.
`);
    expect(diffCanonicalZones(before, after, "example.invalid", "projects").ok).toBe(true);
    const broken = parseCanonicalDump(`
example.invalid. 3600 IN SOA ns.example.invalid. hostmaster.example.invalid. 2 3600 1800 604800 86400
intranet.example.invalid. 3600 IN A 192.0.2.99
projects.example.invalid. 3600 IN NS elly.ns.cloudflare.com.
`);
    expect(diffCanonicalZones(before, broken, "example.invalid", "projects").ok).toBe(false);
  });
});
