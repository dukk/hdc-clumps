import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { renderNamedLocal } from "./bind-render.mjs";
import {
  doubledPtrOwnerWarnings,
  mergeReverseRecords,
  normalizeReverseOwner,
  ptrOwnerForIp,
} from "./bind-zones.mjs";

describe("bind PTR owners", () => {
  it("writes only the labels left of a /24 reverse zone", () => {
    expect(ptrOwnerForIp("10.2.0.80", "0.2.10.in-addr.arpa")).toBe("80");
    expect(ptrOwnerForIp("10.0.9.117", "9.0.10.in-addr.arpa")).toBe("117");
    expect(ptrOwnerForIp("192.0.2.2", "2.0.192.in-addr.arpa")).toBe("2");
    expect(ptrOwnerForIp("192.0.2.2", "0.192.in-addr.arpa")).toBe("2.2");
    expect(ptrOwnerForIp("192.0.2.2", "192.in-addr.arpa")).toBe("2.2.0");
  });

  it("refuses an IP outside the reverse zone", () => {
    expect(() => ptrOwnerForIp("10.2.0.80", "0.0.10.in-addr.arpa")).toThrow(/not inside/);
  });

  it("accepts a relative owner and a fully qualified owner", () => {
    expect(normalizeReverseOwner("80", "0.2.10.in-addr.arpa")).toBe("80");
    expect(normalizeReverseOwner("80.0.2.10.in-addr.arpa.", "0.2.10.in-addr.arpa")).toBe("80");
    expect(normalizeReverseOwner("80.0.2", "0.2.10.in-addr.arpa")).toBe("80");
  });

  it("normalizes explicit PTR entries and generated PTR owners", () => {
    const merged = mergeReverseRecords(
      {
        id: "0.2.10.in-addr.arpa",
        subnet: "10.2.0.0/24",
        records: [{ type: "PTR", name: "80.0.2.10.in-addr.arpa.", data: "printer.example.invalid.", ttl: 3600 }],
      },
      [{ zone: "example.invalid", name: "host", fqdn: "host.example.invalid.", ip: "10.2.0.81", ttl: 3600 }],
    );
    expect(merged.map((r) => r.name).sort()).toEqual(["80", "81"]);
  });

  it("warns when an expanded PTR owner has more than four octet labels", () => {
    const warnings = doubledPtrOwnerWarnings(
      [{ type: "PTR", name: "80.0.2" }],
      "0.2.10.in-addr.arpa",
    );
    expect(warnings.join(" ")).toContain("80.0.2.0.2.10.in-addr.arpa");
  });

  it("includes 0.2.10.in-addr.arpa in the secondary zone list", () => {
    const text = renderNamedLocal({
      role: "secondary",
      zoneIds: ["0.0.10.in-addr.arpa", "0.2.10.in-addr.arpa"],
      primaryIp: "192.0.2.2",
      secondaryIp: "192.0.2.3",
    });
    expect(text).toContain('zone "0.0.10.in-addr.arpa"');
    expect(text).toContain('zone "0.2.10.in-addr.arpa"');
    expect(text).toContain("type slave;");
    const maintain = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "..", "maintain", "run.mjs"),
      "utf8",
    );
    expect(maintain).toContain("syncNamedLocal");
  });
});
