import { describe, expect, it } from "vitest";
import { locate } from "../../src/tee-proxy/locate.js";

const HASH = "27be6abe".padEnd(64, "0");

function fakeFetch(routes: Record<string, unknown>): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!(url in routes)) return new Response("not found", { status: 404 });
    return Response.json(routes[url]);
  }) as typeof fetch;
}

describe("locate", () => {
  it("reads host_ipv4 and the port mapped to 8443 from the CRN executions list", async () => {
    const fetch = fakeFetch({
      [`https://sched.test/api/v0/allocation/${HASH}`]: {
        vm_hash: HASH,
        node: { node_id: "685ad7a7c344", url: "https://crn.example.org" },
        vm_ipv6: "2001:db8::1",
      },
      "https://crn.example.org/v2/about/executions/list": {
        ["f".repeat(64)]: { networking: { host_ipv4: "10.0.0.1", mapped_ports: { "8443": { host: 1, tcp: true } } } },
        [HASH]: {
          networking: {
            host_ipv4: "173.234.75.194",
            ipv6: "2001:db8::1",
            mapped_ports: { "22": { host: 24001, tcp: true }, "8443": { host: 24079, tcp: true, udp: false } },
          },
          running: true,
        },
      },
    });
    await expect(locate(HASH, { scheduler: "https://sched.test", fetch })).resolves.toEqual({
      host: "173.234.75.194",
      port: 24079,
    });
  });

  it("fails when the scheduler has no allocation", async () => {
    const fetch = fakeFetch({});
    await expect(locate(HASH, { scheduler: "https://sched.test", fetch })).rejects.toThrow(/not allocated/);
  });

  it("fails when the CRN does not list the execution", async () => {
    const fetch = fakeFetch({
      [`https://sched.test/api/v0/allocation/${HASH}`]: { node: { url: "https://crn.example.org/" } },
      "https://crn.example.org/v2/about/executions/list": {},
    });
    await expect(locate(HASH, { scheduler: "https://sched.test", fetch })).rejects.toThrow(/no mapped port/);
  });
});
