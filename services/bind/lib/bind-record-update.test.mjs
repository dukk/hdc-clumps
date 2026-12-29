import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { buildZoneBundle } from "./bind-zones.mjs";
import { renderMasterZoneFile } from "./bind-render.mjs";
import {
  desiredRecordsForOwner,
  planOwnerUpdate,
  resolveRecordOwner,
} from "./bind-record-update.mjs";

const ns = {
  primaryNs: "bind-a.hdc.example.invalid.",
  secondaryNs: "bind-b.hdc.example.invalid.",
  primaryIp: "192.0.2.2",
  secondaryIp: "192.0.2.3",
  hostmaster: "hostmaster.hdc.example.invalid",
};

describe("bind-record-update", () => {
  it("refuses apex, wildcards, and names outside the zone", () => {
    expect(() => resolveRecordOwner("@", "example.invalid")).toThrow(/apex/);
    expect(() => resolveRecordOwner("example.invalid", "example.invalid")).toThrow(/apex/);
    expect(() => resolveRecordOwner("*.projects", "example.invalid")).toThrow(/wildcard/);
    expect(() => resolveRecordOwner("www.other.invalid", "example.invalid")).toThrow(/outside/);
    expect(resolveRecordOwner("projects.example.invalid.", "example.invalid").ownerCanon).toBe("projects");
    expect(resolveRecordOwner("foo.projects", "example.invalid").ownerCanon).toBe("foo.projects");
  });

  it("refuses an unknown zone", () => {
    expect(() =>
      desiredRecordsForOwner({
        zoneIds: ["example.invalid"],
        zoneDefinitions: { "example.invalid": { zone_type: "forward", records: [] } },
        zone: "other.invalid",
        ownerCanon: "projects",
        ns,
      }),
    ).toThrow(/unknown zone/);
  });

  it("does not bump the serial when records already match", () => {
    const live = `$TTL 3600
@ IN SOA ns.example.invalid. hostmaster.example.invalid. 9 3600 1800 604800 86400
@ IN NS ns.example.invalid.
ns IN A 192.0.2.2
projects 3600 IN NS elly.ns.cloudflare.com.
projects 3600 IN NS rodrigo.ns.cloudflare.com.
`;
    const plan = planOwnerUpdate({
      liveText: live,
      zone: "example.invalid",
      ownerCanon: "projects",
      desired: [
        { type: "NS", name: "projects", data: "elly.ns.cloudflare.com.", ttl: 3600 },
        { type: "NS", name: "projects", data: "rodrigo.ns.cloudflare.com.", ttl: 3600 },
      ],
      dateSerial: "2026122901",
    });
    expect(plan.changed).toBe(false);
    expect(plan.newSerial).toBe("9");
    expect(plan.newText).toBe(live);
  });

  it("refuses a name with no records in merged config", () => {
    expect(() =>
      desiredRecordsForOwner({
        zoneIds: ["example.invalid"],
        zoneDefinitions: {
          "example.invalid": { zone_type: "forward", records: [{ type: "A", name: "www", data: "192.0.2.8" }] },
        },
        zone: "example.invalid",
        ownerCanon: "projects",
        ns,
      }),
    ).toThrow(/no records/);
  });

  it("refuses NS when live children would be hidden", () => {
    const live = `$TTL 3600
@ IN SOA ns.example.invalid. hostmaster.example.invalid. 9 3600 1800 604800 86400
@ IN NS ns.example.invalid.
ns IN A 192.0.2.2
foo.projects IN A 192.0.2.77
`;
    expect(() =>
      planOwnerUpdate({
        liveText: live,
        zone: "example.invalid",
        ownerCanon: "projects",
        desired: [{ type: "NS", name: "projects", data: "elly.ns.cloudflare.com.", ttl: 3600 }],
      }),
    ).toThrow(/hidden/);
  });

  it("adds the external CNAME target without appending the zone name", () => {
    const live = `$TTL 3600
@ IN SOA ns.example.invalid. hostmaster.example.invalid. 9 3600 1800 604800 86400
@ IN NS ns.example.invalid.
ns IN A 192.0.2.2
projects 3600 IN CNAME waf.dukk.org.
`;
    const desired = [
      {
        type: "CNAME",
        name: "projects",
        data: "projects.dukk.org.cdn.cloudflare.net.",
        ttl: 300,
      },
    ];
    const plan = planOwnerUpdate({
      liveText: live,
      zone: "example.invalid",
      ownerCanon: "projects",
      desired,
      dateSerial: "2026122901",
    });
    expect(plan.changed).toBe(true);
    expect(plan.newText).toContain("projects.dukk.org.cdn.cloudflare.net.");
    expect(plan.newText).not.toContain("cdn.cloudflare.net.example.invalid");
    expect(plan.newText).not.toMatch(/CNAME\s+waf\.dukk\.org/);
    expect(plan.newText).toMatch(/projects\s+300\s+IN\s+CNAME\s+projects\.dukk\.org\.cdn\.cloudflare\.net\./);
  });

  it("replaces other records at the CNAME owner", () => {
    const live = `$TTL 3600
@ IN SOA ns.example.invalid. hostmaster.example.invalid. 9 3600 1800 604800 86400
@ IN NS ns.example.invalid.
ns IN A 192.0.2.2
projects 3600 IN A 192.0.2.80
projects 3600 IN AAAA 2001:db8::80
intranet 3600 IN A 192.0.2.50
`;
    const plan = planOwnerUpdate({
      liveText: live,
      zone: "example.invalid",
      ownerCanon: "projects",
      desired: [
        {
          type: "CNAME",
          name: "projects",
          data: "projects.dukk.org.cdn.cloudflare.net.",
          ttl: 300,
        },
      ],
      dateSerial: "2026122901",
    });
    expect(plan.newText).toContain("CNAME\tprojects.dukk.org.cdn.cloudflare.net.");
    expect(plan.newText).not.toContain("192.0.2.80");
    expect(plan.newText).not.toContain("2001:db8::80");
    expect(plan.newText).toContain("intranet 3600 IN A 192.0.2.50");
  });

  it("refuses a CNAME when config also has another type at the same name", () => {
    expect(() =>
      desiredRecordsForOwner({
        zoneIds: ["example.invalid"],
        zoneDefinitions: {
          "example.invalid": {
            zone_type: "forward",
            records: [
              {
                type: "CNAME",
                name: "projects",
                data: "projects.dukk.org.cdn.cloudflare.net.",
                ttl: 300,
              },
              { type: "A", name: "projects", data: "192.0.2.80", ttl: 300 },
            ],
          },
        },
        zone: "example.invalid",
        ownerCanon: "projects",
        ns,
      }),
    ).toThrow(/CNAME cannot coexist/);
  });

  it("local CNAME stops the Cloudflare fallback CNAME waf.dukk.org", () => {
    const root = mkdtempSync(join(tmpdir(), "hdc-bind-projects-cname-"));
    const cfDir = join(root, "clumps/infrastructure/cloudflare");
    mkdirSync(cfDir, { recursive: true });
    writeFileSync(
      join(cfDir, "config.json"),
      JSON.stringify({
        zones: [
          {
            name: "example.invalid",
            records: [{ type: "CNAME", name: "projects", data: "waf.dukk.org", ttl: 300 }],
          },
        ],
      }),
    );
    const zoneMap = {
      "example.invalid": {
        zone_type: "forward",
        cloudflare_fallback: { zone: "example.invalid" },
        records: [
          {
            type: "CNAME",
            name: "projects",
            data: "projects.dukk.org.cdn.cloudflare.net.",
            ttl: 300,
          },
        ],
      },
    };
    const desired = desiredRecordsForOwner({
      zoneIds: ["example.invalid"],
      zoneDefinitions: zoneMap,
      zone: "example.invalid",
      ownerCanon: "projects",
      repoRoot: root,
      ns,
    });
    expect(desired).toEqual([
      {
        type: "CNAME",
        name: "projects",
        data: "projects.dukk.org.cdn.cloudflare.net.",
        ttl: 300,
      },
    ]);
    expect(desired.some((r) => r.data.replace(/\.$/, "") === "waf.dukk.org")).toBe(false);
  });

  it("local NS records suppress the Cloudflare fallback CNAME and render below the apex", () => {
    const root = mkdtempSync(join(tmpdir(), "hdc-bind-projects-"));
    const cfDir = join(root, "clumps/infrastructure/cloudflare");
    mkdirSync(cfDir, { recursive: true });
    writeFileSync(
      join(cfDir, "config.json"),
      JSON.stringify({
        zones: [
          {
            name: "example.invalid",
            records: [{ type: "CNAME", name: "projects", data: "waf.example.invalid", ttl: 300 }],
          },
        ],
      }),
    );
    const zoneMap = {
      "example.invalid": {
        zone_type: "forward",
        cloudflare_fallback: { zone: "example.invalid" },
        records: [
          { type: "NS", name: "projects", data: "elly.ns.cloudflare.com.", ttl: 3600 },
          { type: "NS", name: "projects", data: "rodrigo.ns.cloudflare.com.", ttl: 3600 },
        ],
      },
    };
    const { bundles } = buildZoneBundle(["example.invalid"], zoneMap, ns, {
      serial: "2026122901",
      repoRoot: root,
    });
    const projects = bundles[0].records.filter((r) => r.name === "projects");
    expect(projects).toEqual([
      { type: "NS", name: "projects", data: "elly.ns.cloudflare.com.", ttl: 3600 },
      { type: "NS", name: "projects", data: "rodrigo.ns.cloudflare.com.", ttl: 3600 },
    ]);
    expect(bundles[0].records.some((r) => r.type === "CNAME" && r.name === "projects")).toBe(false);

    const rendered = renderMasterZoneFile({
      zone: "example.invalid",
      serial: "2026122901",
      ...ns,
      records: bundles[0].records,
    });
    expect(rendered).toMatch(/projects\t3600\tIN\tNS\telly\.ns\.cloudflare\.com\./);
    expect(rendered).toMatch(/projects\t3600\tIN\tNS\trodrigo\.ns\.cloudflare\.com\./);
    expect(rendered).not.toMatch(/projects\t.*CNAME/);
  });
});
