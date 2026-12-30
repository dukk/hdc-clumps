import { describe, expect, it } from "vitest";
import { matchSkipAcmeHosts, sshFailureMeansHostOff } from "./bind-acme-skip.mjs";

const declared = [
  { systemId: "vm-nginx-a", packageId: "nginx", user: "hdc", host: "192.0.2.30" },
  { systemId: "vm-nginx-waf-b", packageId: "nginx-waf", user: "hdc", host: "192.0.2.21" },
];

describe("bind acme skip", () => {
  it("treats only timeout, refused, and no route as off", () => {
    expect(sshFailureMeansHostOff({ status: 255, stderr: "Connection timed out" })).toBe(true);
    expect(sshFailureMeansHostOff({ status: 255, stderr: "Connection refused" })).toBe(true);
    expect(sshFailureMeansHostOff({ status: 255, stderr: "No route to host" })).toBe(true);
    expect(sshFailureMeansHostOff({ status: 255, stderr: "Permission denied (publickey)." })).toBe(false);
    expect(sshFailureMeansHostOff({ status: 255, stderr: "Host key verification failed." })).toBe(false);
  });

  it("rejects an unknown id, an ambiguous id, and skipping every host", () => {
    expect(matchSkipAcmeHosts(["vm-missing"], declared).ok).toBe(false);
    const ambiguous = matchSkipAcmeHosts(["vm-nginx-a"], [
      ...declared,
      { systemId: "vm-nginx-a", packageId: "nginx-waf", user: "hdc", host: "192.0.2.31" },
    ]);
    expect(ambiguous.errors.join(" ")).toContain("more than one");
    expect(matchSkipAcmeHosts(["vm-nginx-a", "vm-nginx-waf-b"], declared).errors.join(" ")).toContain(
      "cannot skip every ACME host",
    );
  });
});
