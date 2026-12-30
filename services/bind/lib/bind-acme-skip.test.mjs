import { describe, expect, it } from "vitest";
import {
  assertSkippedAcmeHostsAreOff,
  matchSkipAcmeHosts,
  probeSkippedAcmeHost,
  sshFailureMeansHostOff,
} from "./bind-acme-skip.mjs";

const declared = [
  { systemId: "vm-nginx-a", packageId: "nginx", user: "hdc", host: "192.0.2.30" },
  { systemId: "vm-nginx-waf-b", packageId: "nginx-waf", user: "hdc", host: "192.0.2.21" },
];

describe("bind acme skip", () => {
  it("accepts only connect-stage failures and refuses failures after connect", () => {
    const connect = (reason) => ({
      status: 255,
      stderr: `ssh: connect to host 192.0.2.21 port 22: ${reason}\n`,
    });
    expect(sshFailureMeansHostOff(connect("Connection timed out"))).toBe(true);
    expect(sshFailureMeansHostOff(connect("Connection refused"))).toBe(true);
    expect(sshFailureMeansHostOff(connect("No route to host"))).toBe(true);
    expect(sshFailureMeansHostOff(connect("Network is unreachable"))).toBe(true);
    expect(
      sshFailureMeansHostOff({
        status: 255,
        stderr: "Connection timed out during banner exchange\n",
      }),
    ).toBe(false);
    expect(
      sshFailureMeansHostOff({
        status: 255,
        stderr: "kex_exchange_identification: read: Connection reset by peer\n",
      }),
    ).toBe(false);
    expect(
      sshFailureMeansHostOff({
        status: null,
        error: { code: "ETIMEDOUT", message: "spawnSync ssh ETIMEDOUT" },
      }),
    ).toBe(false);
    expect(sshFailureMeansHostOff({ status: 255, stderr: "Permission denied (publickey)." })).toBe(false);
    expect(sshFailureMeansHostOff({ status: 255, stderr: "Host key verification failed." })).toBe(false);
  });

  it("refuses a spawn timeout with a clear message", () => {
    const host = { systemId: "vm-nginx-waf-b", user: "hdc", host: "192.0.2.21" };
    const spawn = () => ({
      status: null,
      stderr: "",
      error: { code: "ETIMEDOUT", message: "spawnSync ssh ETIMEDOUT" },
    });
    expect(probeSkippedAcmeHost(host, spawn)).toMatchObject({ off: false, hung: true });
    expect(() => assertSkippedAcmeHostsAreOff([host], spawn)).toThrow(
      /SSH check timed out before a connect result/,
    );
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
