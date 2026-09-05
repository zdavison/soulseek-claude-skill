// Lazy-launch a local slskd on demand. Memoized: the first caller spawns slskd
// (if not already up) and every caller awaits the same readiness promise.
// Dependencies are injected so this is unit-testable without a real slskd,
// binary, or network.
//
// Readiness means LOGGED IN TO SOULSEEK, not "the web host answers". slskd
// serves GET /health as soon as its ASP.NET host is up, long before (or without
// ever) logging in to the Soulseek network. Gating on /health let `search` run
// against a disconnected daemon, which slskd rejects with
// 409 "server connection must be connected and logged in".

import { SlskdClient } from "./slskd-client";
import { resolveSlskdBinaryDefault } from "./slskd-binary";
import type { SlskdHealth } from "./types";

// A detachable handle over the spawned child — just enough of Bun.Subprocess for
// the launcher to unref() it. Returning this (rather than void) keeps the detach
// decision in the injectable, unit-testable code path.
export interface SpawnedProcess {
  unref: () => void;
}

export interface EnsureDeps {
  env: Record<string, string | undefined>;
  // Liveness + connectedness in one call (see SlskdClient.health).
  probe: (baseUrl: string) => Promise<SlskdHealth>;
  spawn: (cmd: string[], env: Record<string, string>) => SpawnedProcess;
  // Resolves a runnable slskd binary path: SLSKD_BINARY override, else a slskd
  // on PATH, else a cached/auto-downloaded release (see slskd-binary.ts). This
  // is what lets the native launch work in a sandbox with no slskd preinstalled.
  resolveBinary: (env: Record<string, string | undefined>) => Promise<string>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

const READY_TIMEOUT_MS = 60_000;
const POLL_MS = 1_000;

const defaultDeps: EnsureDeps = {
  env: process.env,
  probe: (baseUrl) => new SlskdClient(baseUrl, process.env.SLSKD_API_KEY ?? "").health(),
  spawn: (cmd, env) =>
    Bun.spawn(cmd, { env, stdout: "ignore", stderr: "ignore", stdin: "ignore" }),
  resolveBinary: (env) => resolveSlskdBinaryDefault(env),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => Date.now(),
};

let readiness: Promise<void> | null = null;

export function resetEnsureSlskdForTests(): void {
  readiness = null;
}

export function ensureSlskd(deps: Partial<EnsureDeps> = {}): Promise<void> {
  const d: EnsureDeps = { ...defaultDeps, ...deps };
  if (!readiness) {
    readiness = launch(d).catch((err) => {
      readiness = null;
      throw err;
    });
  }
  return readiness;
}

async function launch(d: EnsureDeps): Promise<void> {
  const baseUrl = (d.env.SLSKD_BASE_URL ?? "http://localhost:5030").replace(/\/$/, "");
  const first = await probeQuietly(d, baseUrl);
  if (first.connected) return;

  // Something already owns the port. We cannot restart it, so either wait for
  // its login or explain why waiting is pointless.
  if (first.healthy) {
    if (!first.reconnecting) throw gaveUpError(baseUrl, first);
    return waitForLogin(d, baseUrl);
  }

  const bareKey = requireEnv(d.env, "SLSKD_API_KEY", "to launch slskd");
  // Refuse to start an account-less slskd. It would answer /health forever,
  // never log in, and — because it holds the port — poison every later task in
  // this pod, which is exactly the stuck-Disconnected daemon this guards against.
  requireEnv(d.env, "SLSKD_SLSK_USERNAME", "to log in to the Soulseek network");
  requireEnv(d.env, "SLSKD_SLSK_PASSWORD", "to log in to the Soulseek network");
  const binary = await d.resolveBinary(d.env);

  const childEnv = stringEnv(d.env);
  childEnv.SLSKD_API_KEY = `role=Administrator;cidr=0.0.0.0/0,::/0;${bareKey}`;
  // slskd is a long-lived daemon meant to outlive this short-lived CLI process.
  // Detach it so bun's event loop doesn't stay alive waiting on the child —
  // otherwise `bun cli.ts search` prints its JSON result then hangs until an
  // external timeout kills it, which reads as "soulseek search is really slow".
  const child = d.spawn([binary], childEnv);
  child.unref();

  return waitForLogin(d, baseUrl);
}

// Polls until slskd reports Connected+LoggedIn. Deliberately does NOT apply the
// gave-up check here: a slskd that is still starting reports "not connecting"
// for a moment before its first login attempt begins.
async function waitForLogin(d: EnsureDeps, baseUrl: string): Promise<void> {
  const deadline = d.now() + READY_TIMEOUT_MS;
  let last: SlskdHealth | null = null;
  while (d.now() < deadline) {
    await d.sleep(POLL_MS);
    last = await probeQuietly(d, baseUrl);
    if (last.connected) return;
  }
  throw new Error(
    `slskd did not connect to the Soulseek network within ${READY_TIMEOUT_MS / 1000}s ` +
    `(${describe(baseUrl, last)}). Check the Soulseek credentials and slskd's own log.`,
  );
}

// slskd abandons the connection for good after the Soulseek server kicks it —
// "another client logged in using the same username" — and then sits there
// disconnected, not connecting, no reconnect pending. Waiting is pointless and
// this process cannot restart it either, since that one owns the port.
function gaveUpError(baseUrl: string, h: SlskdHealth): Error {
  return new Error(
    `slskd at ${baseUrl} is disconnected from Soulseek and has stopped trying to reconnect ` +
    `(${describe(baseUrl, h)}). It gives up permanently once another client logs in with the ` +
    `same Soulseek account. Restart slskd, and make sure nothing else uses that account.`,
  );
}

function describe(baseUrl: string, h: SlskdHealth | null): string {
  if (!h) return `${baseUrl} unreachable`;
  return `healthy: ${h.healthy}, server state: ${h.state ?? "unknown"}, account: ${h.username ?? "none"}`;
}

async function probeQuietly(d: EnsureDeps, baseUrl: string): Promise<SlskdHealth> {
  try {
    return await d.probe(baseUrl);
  } catch {
    return { healthy: false, connected: false, reconnecting: false, version: null, username: null, state: null };
  }
}

function requireEnv(env: Record<string, string | undefined>, key: string, why: string): string {
  const v = env[key];
  if (!v) throw new Error(`${key} is required ${why}`);
  return v;
}

function stringEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined) out[k] = v;
  return out;
}
