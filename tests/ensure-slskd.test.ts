import { test, expect, beforeEach } from "bun:test";
import { ensureSlskd, resetEnsureSlskdForTests, type EnsureDeps } from "../src/ensure-slskd";
import type { SlskdHealth } from "../src/types";

beforeEach(() => resetEnsureSlskdForTests());

const DOWN: SlskdHealth = { healthy: false, connected: false, reconnecting: false, version: null, username: null, state: null };
const UP: SlskdHealth = { healthy: true, connected: true, reconnecting: false, version: "0.26.0", username: "thingsdoer", state: "Connected, LoggedIn" };
// Working its way back — this one resolves on its own. Note username is null:
// slskd reports no account whenever it is not logged in, credentials or not.
const RECONNECTING: SlskdHealth = { healthy: true, connected: false, reconnecting: true, version: "0.26.0", username: null, state: "Disconnected" };
// Disconnected and not even trying: slskd gave up. Only a restart revives it.
const GAVE_UP: SlskdHealth = { healthy: true, connected: false, reconnecting: false, version: "0.26.0", username: null, state: "Disconnected" };

// Replays a script of probe results, repeating the last one forever.
function makeProbe(script: SlskdHealth[]) {
  let i = 0;
  return async () => script[Math.min(i++, script.length - 1)];
}

const CREDS = {
  SLSKD_BASE_URL: "http://localhost:5030",
  SLSKD_API_KEY: "abc123",
  SLSKD_BINARY: "slskd",
  SLSKD_SLSK_USERNAME: "thingsdoer",
  SLSKD_SLSK_PASSWORD: "hunter2",
};

function deps(over: Partial<EnsureDeps> = {}) {
  const spawned: Array<{ cmd: string[]; env: Record<string, string>; unrefs: number }> = [];
  let t = 0;
  const base: EnsureDeps = {
    env: { ...CREDS },
    probe: makeProbe([DOWN]),
    spawn: (cmd, env) => {
      const rec = { cmd, env, unrefs: 0 };
      spawned.push(rec);
      return { unref: () => { rec.unrefs++; } };
    },
    // Hermetic stub: honor SLSKD_BINARY without probing PATH or downloading.
    resolveBinary: async (env) => env.SLSKD_BINARY ?? "slskd",
    sleep: async () => {},
    now: () => (t += 1000),
  };
  return { d: { ...base, ...over }, spawned };
}

test("returns without spawning when slskd is already connected", async () => {
  const { d, spawned } = deps({ probe: makeProbe([UP]) });
  await ensureSlskd(d);
  expect(spawned.length).toBe(0);
});

test("spawns slskd with a role-formatted primary key, then resolves once logged in", async () => {
  const { d, spawned } = deps({ probe: makeProbe([DOWN, UP]) });
  await ensureSlskd(d);
  expect(spawned.length).toBe(1);
  expect(spawned[0].cmd).toEqual(["slskd"]);
  expect(spawned[0].env.SLSKD_API_KEY).toBe("role=Administrator;cidr=0.0.0.0/0,::/0;abc123");
});

test("detaches (unref) the spawned slskd so the short-lived CLI can exit", async () => {
  // Regression: slskd is a long-lived daemon. If the CLI keeps the child
  // referenced, bun won't exit after printing results — `search` prints its
  // JSON in ~8s, then hangs until an external timeout kills it. The launcher
  // must unref the child exactly once.
  const { d, spawned } = deps({ probe: makeProbe([DOWN, UP]) });
  await ensureSlskd(d);
  expect(spawned.length).toBe(1);
  expect(spawned[0].unrefs).toBe(1);
});

test("spawns the binary chosen by resolveBinary (e.g. an auto-downloaded path)", async () => {
  const { d, spawned } = deps({
    env: { ...CREDS, SLSKD_BINARY: undefined as unknown as string },
    probe: makeProbe([DOWN, UP]),
    resolveBinary: async () => "/home/u/.config/slskd/bin/slskd",
  });
  await ensureSlskd(d);
  expect(spawned.length).toBe(1);
  expect(spawned[0].cmd).toEqual(["/home/u/.config/slskd/bin/slskd"]);
});

test("memoizes: concurrent callers spawn slskd exactly once", async () => {
  const { d, spawned } = deps({ probe: makeProbe([DOWN, UP]) });
  await Promise.all([ensureSlskd(d), ensureSlskd(d)]);
  expect(spawned.length).toBe(1);
});

test("throws when SLSKD_API_KEY is missing", async () => {
  const { d } = deps({ env: { SLSKD_BASE_URL: "http://localhost:5030" } });
  await expect(ensureSlskd(d)).rejects.toThrow("SLSKD_API_KEY");
});

test("throws before spawning when the Soulseek username is missing", async () => {
  // A slskd launched without an account answers /health forever and never logs
  // in, so refuse to start one rather than leave a stuck daemon on the port.
  const { d, spawned } = deps({ env: { ...CREDS, SLSKD_SLSK_USERNAME: undefined as unknown as string } });
  await expect(ensureSlskd(d)).rejects.toThrow("SLSKD_SLSK_USERNAME");
  expect(spawned.length).toBe(0);
});

test("throws before spawning when the Soulseek password is missing", async () => {
  const { d, spawned } = deps({ env: { ...CREDS, SLSKD_SLSK_PASSWORD: undefined as unknown as string } });
  await expect(ensureSlskd(d)).rejects.toThrow("SLSKD_SLSK_PASSWORD");
  expect(spawned.length).toBe(0);
});

test("keeps waiting while slskd is healthy but not yet logged in", async () => {
  // The bug this fixes: readiness used to be GET /health, which the web host
  // answers before the Soulseek login completes. ensure() returned early and
  // the next search got 409 "server connection must be connected and logged in".
  const { d } = deps({ probe: makeProbe([DOWN, RECONNECTING, RECONNECTING, UP]) });
  await ensureSlskd(d);   // resolves only on the UP probe; no throw
});

test("rejects with the raw server state when the login never completes", async () => {
  const { d } = deps({ probe: makeProbe([DOWN, RECONNECTING]) });
  await expect(ensureSlskd(d)).rejects.toThrow(/Disconnected/);
});

test("reports a running slskd that has given up reconnecting, without spawning another", async () => {
  // slskd stops retrying for good after "another client logged in using the same
  // username" — observed dead for three weeks in the multica runner. Waiting out
  // the 60s timeout tells the caller nothing, and the launcher cannot restart it
  // either, because that process owns the port.
  const { d, spawned } = deps({ probe: makeProbe([GAVE_UP]) });
  await expect(ensureSlskd(d)).rejects.toThrow(/stopped trying to reconnect/);
  expect(spawned.length).toBe(0);
});

test("does not mistake a reconnecting slskd for one that gave up", async () => {
  // Both report username null. Only `reconnecting` separates them, and treating
  // a transient drop as terminal would fail a task that was about to recover.
  const { d } = deps({ probe: makeProbe([RECONNECTING, RECONNECTING, UP]) });
  await ensureSlskd(d);
});
