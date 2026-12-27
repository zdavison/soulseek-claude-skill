import { test, expect } from "bun:test";
import { runCli, parseOpts, type ClientLike, type CliDeps } from "../src/cli";

// Minimal fake client implementing only what the CLI uses (mirrors the old
// mcp-handlers fake — same fixtures so ranking behaviour stays covered).
function fakeClient(over: any = {}): ClientLike {
  return {
    searchAndCollect: async () => [
      { username: "alice", hasFreeUploadSlot: true, queueLength: 0, uploadSpeed: 500000,
        files: [{ filename: "a.flac", size: 28000000, bitRate: null, length: 245 }] },
      { username: "bob", hasFreeUploadSlot: false, queueLength: 3, uploadSpeed: 1000,
        files: [{ filename: "b.mp3", size: 9800000, bitRate: 320, length: 245 }] },
    ],
    enqueue: async () => "tid-9",
    transferStatus: async () => ({ id: "tid-9", phase: "succeeded", rawState: "Completed, Succeeded",
      size: 100, bytesTransferred: 100, percentComplete: 100, averageSpeed: 5 }),
    cancel: async () => undefined,
    health: async () => ({ healthy: true, connected: true, version: "1.0.0" }),
    ...over,
  } as any;
}

class FailError extends Error {}

function deps(over: Partial<CliDeps> = {}): { d: CliDeps; out: unknown[]; raw: string[]; order: string[] } {
  const out: unknown[] = [];
  const raw: string[] = [];
  const order: string[] = [];
  const d: CliDeps = {
    client: fakeClient(),
    ensure: async () => { order.push("ensure"); },
    readStdin: async () => "",
    write: (data) => { out.push(data); },
    writeRaw: (text) => { raw.push(text); },
    fail: (msg) => { throw new FailError(msg); },
    ...over,
  };
  return { d, out, raw, order };
}

test("parseOpts reads --key value pairs", () => {
  expect(parseOpts(["--query", "hi there", "--policy", "lossless-only"]))
    .toEqual({ query: "hi there", policy: "lossless-only" });
});

test("search returns ranked candidates, flac first", async () => {
  const { d, out } = deps();
  await runCli(["search", "--query", "x", "--policy", "lossless-first"], d);
  expect((out[0] as any).candidates[0].format).toBe("flac");
  expect((out[0] as any).candidates[0].username).toBe("alice");
});

test("search defaults policy to lossless-first", async () => {
  const { d, out } = deps();
  await runCli(["search", "--query", "x"], d);
  expect((out[0] as any).candidates[0].format).toBe("flac");
});

test("search emits only the trimmed 6-field candidate shape", async () => {
  const { d, out } = deps();
  await runCli(["search", "--query", "x"], d);
  const c = (out[0] as any).candidates[0];
  expect(Object.keys(c).sort()).toEqual(
    ["bitRate", "filename", "format", "reason", "size", "username"],
  );
  // Dropped ranking-internal fields must not leak into the emitted candidate.
  for (const k of ["lossless", "lengthSeconds", "hasFreeUploadSlot", "queueLength",
    "uploadSpeed", "score", "suspectFake"]) {
    expect(c).not.toHaveProperty(k);
  }
});

test("search caps candidates at the default limit of 8", async () => {
  const files = Array.from({ length: 20 }, (_, i) => ({
    filename: `t${i}.flac`, size: 27_000_000 + i, bitRate: null, length: 240,
  }));
  const { d, out } = deps({
    client: fakeClient({
      searchAndCollect: async () => [
        { username: "peer", hasFreeUploadSlot: true, queueLength: 0, uploadSpeed: 1000, files },
      ],
    }),
  });
  await runCli(["search", "--query", "x"], d);
  expect((out[0] as any).candidates.length).toBe(8);
});

test("search requires --query", async () => {
  const { d } = deps();
  await expect(runCli(["search"], d)).rejects.toThrow("--query is required");
});

test("download reads candidate JSON from stdin and returns transferId", async () => {
  const { d, out } = deps({
    readStdin: async () => JSON.stringify({ username: "alice", filename: "a.flac", size: 28000000 }),
  });
  await runCli(["download"], d);
  expect(out[0]).toEqual({ transferId: "tid-9" });
});

test("download accepts a full trimmed candidate emitted by search", async () => {
  // Feed exactly what `search` emits (the 6-field shape) straight into download.
  const trimmed = { username: "alice", filename: "a, b.flac", size: 28000000,
    format: "flac", bitRate: null, reason: "flac (lossless); plausible" };
  const { d, out } = deps({ readStdin: async () => JSON.stringify(trimmed) });
  await runCli(["download"], d);
  expect(out[0]).toEqual({ transferId: "tid-9" });
});

test("download rejects malformed stdin", async () => {
  const { d } = deps({ readStdin: async () => "{ not json" });
  await expect(runCli(["download"], d)).rejects.toThrow("not valid JSON");
});

test("download rejects a candidate missing fields", async () => {
  const { d } = deps({ readStdin: async () => JSON.stringify({ username: "alice" }) });
  await expect(runCli(["download"], d)).rejects.toThrow("username");
});

test("status passes through normalized status", async () => {
  const { d, out } = deps();
  await runCli(["status", "--username", "alice", "--transferId", "tid-9"], d);
  expect((out[0] as any).phase).toBe("succeeded");
  expect((out[0] as any).percentComplete).toBe(100);
});

test("cancel cancels with remove=true and reports cancelled", async () => {
  const calls: any[] = [];
  const { d, out } = deps({ client: fakeClient({ cancel: async (...args: any[]) => { calls.push(args); } }) });
  await runCli(["cancel", "--username", "alice", "--transferId", "tid-9"], d);
  expect(out[0]).toEqual({ cancelled: true });
  expect(calls[0]).toEqual(["alice", "tid-9", true]);
});

test("health passes through client.health", async () => {
  const { d, out } = deps({
    client: fakeClient({ health: async () => ({ healthy: true, connected: true, version: "1.2.3" }) }),
  });
  await runCli(["health"], d);
  expect(out[0]).toEqual({ healthy: true, connected: true, version: "1.2.3" });
});

test("ensure runs before the command talks to slskd", async () => {
  const order: string[] = [];
  const { d } = deps({
    ensure: async () => { order.push("ensure"); },
    client: fakeClient({
      health: async () => { order.push("health"); return { healthy: true, connected: true, version: "1" }; },
    }),
  });
  await runCli(["health"], d);
  expect(order).toEqual(["ensure", "health"]);
});

test("toon renders JSON from stdin as a TOON table (raw, not JSON)", async () => {
  const payload = { candidates: [
    { username: "u", filename: "a, b.flac", size: 123, format: "flac", bitRate: null, reason: "x" },
  ]};
  const { d, out, raw } = deps({ readStdin: async () => JSON.stringify(payload) });
  await runCli(["toon"], d);
  expect(out).toHaveLength(0);              // did NOT go through JSON write
  expect(raw).toHaveLength(1);
  // Tab-delimited header declaring field order + count, then a record row.
  expect(raw[0]).toContain("candidates[1\t]{username\tfilename\tsize\tformat\tbitRate\treason}:");
  expect(raw[0]).toContain("u\ta, b.flac\t123\tflac\tnull\tx");
});

test("toon does not require slskd (no ensure)", async () => {
  const { d, order } = deps({ readStdin: async () => JSON.stringify({ a: 1 }) });
  await runCli(["toon"], d);
  expect(order).not.toContain("ensure");
});

test("toon rejects empty stdin", async () => {
  const { d } = deps({ readStdin: async () => "" });
  await expect(runCli(["toon"], d)).rejects.toThrow("toon reads JSON on stdin");
});

test("unknown command fails with usage", async () => {
  const { d } = deps();
  await expect(runCli(["nope"], d)).rejects.toThrow("unknown command");
});

test("health reports a failed ensure as JSON instead of exiting", async () => {
  // health is the diagnostic command: when slskd is up but stuck Disconnected,
  // ensure() now rejects. Dying with exit 1 would leave the caller nothing to
  // parse, so health reports the reason alongside whatever slskd still says.
  const { d, out } = deps({
    ensure: async () => { throw new Error("slskd is running at http://localhost:5030 but is not logged in to Soulseek"); },
    client: fakeClient({
      health: async () => ({ healthy: true, connected: false, version: "0.26.0", username: null, state: "Disconnected" }),
    }),
  });
  await runCli(["health"], d);
  expect(out[0]).toEqual({
    healthy: true, connected: false, version: "0.26.0", username: null, state: "Disconnected",
    error: "slskd is running at http://localhost:5030 but is not logged in to Soulseek",
  });
});

// ---- albums ----------------------------------------------------------------

const ALBUM = "Music\\Artist\\Album";
function albumClient(over: any = {}): ClientLike {
  return fakeClient({
    searchAndCollect: async () => [
      { username: "alice", hasFreeUploadSlot: true, queueLength: 0, uploadSpeed: 500000, files: [
        { filename: `${ALBUM}\\01 - A.flac`, size: 27000000, length: 240 },
        { filename: `${ALBUM}\\02 - B.flac`, size: 27000000, length: 240 },
        { filename: `${ALBUM}\\cover.jpg`, size: 100000 },
      ]},
      { username: "bob", hasFreeUploadSlot: true, queueLength: 0, uploadSpeed: 500000, files: [
        { filename: `${ALBUM}\\01 - A.mp3`, size: 9600000, bitRate: 320, length: 240 },
        { filename: `${ALBUM}\\02 - B.mp3`, size: 9600000, bitRate: 320, length: 240 },
      ]},
    ],
    ...over,
  });
}

test("album-search searches artist+album and returns ranked folder candidates", async () => {
  let query = "";
  const { d, out } = deps({ client: albumClient({
    searchAndCollect: async (q: string) => { query = q; return albumClient().searchAndCollect(q); },
  }) });
  await runCli(["album-search", "--artist", "Artist", "--album", "Album"], d);
  expect(query).toBe("Artist Album");
  const c = (out[0] as any).candidates;
  expect(c[0]).toMatchObject({ username: "alice", folder: ALBUM, fileCount: 3, audioCount: 2, format: "flac" });
  expect(c[1].username).toBe("bob");
});

test("album-search honours lossless-only", async () => {
  const { d, out } = deps({ client: albumClient() });
  await runCli(["album-search", "--artist", "Artist", "--album", "Album", "--policy", "lossless-only"], d);
  expect((out[0] as any).candidates.map((c: any) => c.username)).toEqual(["alice"]);
});

test("album-search requires --artist and --album", async () => {
  const { d } = deps();
  await expect(runCli(["album-search", "--artist", "x"], d)).rejects.toThrow("--album");
});

test("album-download enqueues every file of the candidate in one request", async () => {
  const calls: any[] = [];
  const { d: sd, out: sout } = deps({ client: albumClient() });
  await runCli(["album-search", "--artist", "Artist", "--album", "Album"], sd);
  const cand = (sout[0] as any).candidates[0];
  const { d, out } = deps({
    readStdin: async () => JSON.stringify(cand),
    client: albumClient({ enqueueAlbum: async (...args: any[]) => {
      calls.push(args);
      return { directory: "Album [12345678]", registered: 3, failures: [] };
    } }),
  });
  await runCli(["album-download"], d);
  expect(calls).toHaveLength(1);
  expect(calls[0][0]).toBe("alice");
  expect(calls[0][2].map((f: any) => f.filename)).toEqual(cand.files.map((f: any) => f.filename));
  expect(out[0]).toEqual({ username: "alice", folder: ALBUM, directory: "Album [12345678]",
    enqueued: 3, registered: 3, failures: [] });
});

test("album-download rejects a candidate without files", async () => {
  const { d } = deps({ readStdin: async () => JSON.stringify({ username: "a", folder: "f", files: [] }) });
  await expect(runCli(["album-download"], d)).rejects.toThrow("files");
});

test("album-download rejects files outside the folder", async () => {
  const { d } = deps({ readStdin: async () =>
    JSON.stringify({ username: "a", folder: "f", files: [{ filename: "g\\1.flac", size: 1 }] }) });
  await expect(runCli(["album-download"], d)).rejects.toThrow("inside folder");
});

test("album-status aggregates the folder's transfers", async () => {
  const { d, out } = deps({ client: albumClient({ listDownloads: async () => [
    { id: "1", filename: `${ALBUM}\\01 - A.flac`, size: 100, state: "Completed, Succeeded", bytesTransferred: 100, averageSpeed: 0 },
    { id: "2", filename: `${ALBUM}\\02 - B.flac`, size: 100, state: "Completed, Errored", bytesTransferred: 10, averageSpeed: 0 },
  ] }) });
  await runCli(["album-status", "--username", "alice", "--folder", ALBUM], d);
  expect(out[0]).toMatchObject({ phase: "partial", total: 2, succeeded: 1, failed: 1 });
});

test("album-status fails when nothing is tracked for the folder", async () => {
  const { d } = deps({ client: albumClient({ listDownloads: async () => [] }) });
  await expect(runCli(["album-status", "--username", "alice", "--folder", ALBUM], d)).rejects.toThrow("no transfers");
});

test("album-cancel cancels+removes unfinished transfers in the folder only", async () => {
  const cancelled: any[] = [];
  const { d, out } = deps({ client: albumClient({
    listDownloads: async () => [
      { id: "done", filename: `${ALBUM}\\01.flac`, size: 1, state: "Completed, Succeeded", bytesTransferred: 1, averageSpeed: 0 },
      { id: "q", filename: `${ALBUM}\\02.flac`, size: 1, state: "Queued, Remotely", bytesTransferred: 0, averageSpeed: 0 },
      { id: "other", filename: "Music\\Else\\x.flac", size: 1, state: "Queued, Remotely", bytesTransferred: 0, averageSpeed: 0 },
    ],
    cancel: async (...args: any[]) => { cancelled.push(args); },
  }) });
  await runCli(["album-cancel", "--username", "alice", "--folder", ALBUM], d);
  expect(cancelled).toEqual([["alice", "q", true]]);
  expect(out[0]).toEqual({ cancelled: 1, leftovers: [] });
});
