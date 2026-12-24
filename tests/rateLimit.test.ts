import { describe, expect, it } from "vitest";

import { clientIp } from "../app/lib/rateLimit";

const from = (headers: Record<string, string>) => clientIp(new Request("https://anna.perkos.xyz/api", { headers }));

describe("the address a limit counts", () => {
  it.each([
    ["203.0.113.9:51234", "203.0.113.9"],
    ["203.0.113.9", "203.0.113.9"],
    ["203.0.113.9:51234, 10.0.0.1:80", "203.0.113.9"],
    ["[2001:db8::7]:51234", "2001:db8::7"],
    ["2001:db8::7", "2001:db8::7"],
  ])("is %s without its port", (sent, expected) => {
    expect(from({ "x-forwarded-for": sent })).toBe(expected);
    expect(from({ "x-real-ip": sent.split(",")[0]! })).toBe(expected);
  });

  it("is one shared name when the proxy sends none", () => {
    expect(from({})).toBe("unknown");
  });
});
