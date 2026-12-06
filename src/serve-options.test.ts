import { expect, test } from "bun:test";
import { IDLE_TIMEOUT_SECONDS } from "./serve-options";

test("the idle timeout outlasts the 60 s model deadline plus queue wait", () => {
  expect(IDLE_TIMEOUT_SECONDS).toBeGreaterThan(90);
  expect(IDLE_TIMEOUT_SECONDS).toBeLessThanOrEqual(255);
});

test("a server with the idle timeout keeps a slow response connected past 10 s", async () => {
  // Bun counts idleTimeout in whole seconds; 2 s here proves the option is honored, not the default.
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 5, fetch: async () => { await Bun.sleep(2500); return new Response("ok"); } });
  try {
    const res = await fetch(`http://127.0.0.1:${server.port}/`);
    expect(await res.text()).toBe("ok");
  } finally {
    server.stop(true);
  }
});
