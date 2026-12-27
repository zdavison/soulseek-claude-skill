import { test, expect, afterEach } from "bun:test";
import { SlskdClient } from "../src/slskd-client";
import { runCli, type CliDeps } from "../src/cli";
import { planAttempt } from "../src/album-attempt";
import { aggregateAlbumStatus } from "../src/album";
import { fakeSlskd, type FakeSearch } from "./fake-slskd";

let fake: ReturnType<typeof fakeSlskd>;
afterEach(() => fake?.stop());

const FOLDER = "Music\\Boards\\Album";
const peer = (username: string, folder = FOLDER) => ({
  username, hasFreeUploadSlot: true, queueLength: 0, uploadSpeed: 1000,
  files: ["01 - A.flac", "02 - B.flac"].map((f) => ({ filename: `${folder}\\${f}`, size: 27_000_000, length: 240 })),
});
const FAST = { timeoutMs: 2000, pollMs: 1 };
const start = (s?: FakeSearch) => { fake = fakeSlskd(s); return new SlskdClient(fake.url, "k"); };

async function cli(client: SlskdClient, argv: string[], stdin: unknown = ""): Promise<any> {
  let out: any;
  const d: CliDeps = {
    client, ensure: async () => {}, readStdin: async () => JSON.stringify(stdin),
    write: (x) => { out = x; }, writeRaw: () => {}, fail: (m) => { throw new Error(m); },
  };
  await runCli(argv, d);
  return out;
}

// ---- search ----------------------------------------------------------------

test("search waits for the stored responses, not for responseCount or isComplete", async () => {
  // responseCount is non-zero from the first poll and /responses stays [] until
  // two polls after isComplete — reading at either signal would report nothing.
  const c = start({ results: [peer("alice")], completeAfterPolls: 5, finalizeAfterPolls: 2 });
  expect((await c.searchAndCollect("q", FAST)).map((r) => r.username)).toEqual(["alice"]);
  expect(fake.requests.some((r) => r.startsWith("PUT"))).toBe(false);
});

for (const argv of [["search", "--query", "Boards Album"], ["album-search", "--artist", "Boards", "--album", "Album"]]) {
  test(`${argv[0]} returns candidates from a slskd that is empty until complete`, async () => {
    const c = start({ results: [peer("alice")], completeAfterPolls: 2, finalizeAfterPolls: 1 });
    expect((await cli(c, argv)).candidates[0].username).toBe("alice");
  });
}

test("a search still running at the deadline is stopped and its results are returned", async () => {
  const c = start({ results: [peer("alice")], finalizeAfterPolls: 2 });
  const out = await c.searchAndCollect("q", { timeoutMs: 20, pollMs: 1 });
  expect(out.map((r) => r.username)).toEqual(["alice"]);
  expect(fake.requests.filter((r) => r.startsWith("PUT"))).toEqual(["PUT /api/v0/searches/s1"]);
});

test("a search that never finishes is an error, not an empty list", async () => {
  const c = start({ results: [peer("alice")], stoppable: false });
  await expect(c.searchAndCollect("q", { timeoutMs: 10, stopGraceMs: 10, pollMs: 1 })).rejects.toThrow("did not finish in time");
});

test("a completed search whose responses are never stored is an error", async () => {
  const c = start({ results: [peer("alice")], completeAfterPolls: 1, finalizeAfterPolls: Infinity });
  await expect(c.searchAndCollect("q", { timeoutMs: 10, stopGraceMs: 10, pollMs: 1 })).rejects.toThrow("1 responses reported");
});

test("a finished search with no results is an empty list", async () => {
  const c = start({ results: [], completeAfterPolls: 2, finalizeAfterPolls: 1 });
  expect(await c.searchAndCollect("q", FAST)).toEqual([]);
});

test("a search slskd reports as errored is not an empty list", async () => {
  const c = start({ results: [], completeAfterPolls: 1, endState: "Completed, Errored" });
  await expect(c.searchAndCollect("q", FAST)).rejects.toThrow("Errored");
});

// ---- album attempts --------------------------------------------------------

const candidate = (username: string, folder: string) => ({
  username, folder, files: peer(username, folder).files.map(({ filename, size }) => ({ filename, size })),
});
const under = (dir: string) => [...fake.disk].filter(([p]) => p.startsWith(dir + "/")).map(([p, o]) => [p.slice(dir.length + 1), o]);

test("after a fallback the album folder holds only the chosen copy; nothing else is touched", async () => {
  const c = start();
  fake.disk.set("Album/01 - A.flac", "user");   // already in the library, same folder name

  const first = await cli(c, ["album-download"], candidate("alice", "X\\Album"));
  fake.finish("alice", /01/);
  const cancelled = await cli(c, ["album-cancel", "--username", "alice", "--folder", "X\\Album"]);
  expect(cancelled).toEqual({ cancelled: 1, leftovers: [first.directory] });

  const second = await cli(c, ["album-download"], candidate("bob", "Y\\Album"));
  fake.finish("bob");
  const status = await cli(c, ["album-status", "--username", "bob", "--folder", "Y\\Album"]);
  expect(status).toMatchObject({ phase: "succeeded", total: 2, directory: second.directory });

  expect(second.directory).not.toBe(first.directory);
  expect(under(second.directory)).toEqual([["01 - A.flac", "bob"], ["02 - B.flac", "bob"]]);
  expect(under(first.directory)).toEqual([["01 - A.flac", "alice"]]);
  expect(under("Album")).toEqual([["01 - A.flac", "user"]]);
});

test("disc subfolders stay apart inside one attempt folder", async () => {
  const c = start();
  const files = ["CD1\\01.flac", "CD2\\01.flac", "cover.jpg"].map((f) => ({ filename: `X\\Album\\${f}`, size: 1 }));
  const r = await cli(c, ["album-download"], { username: "alice", folder: "X\\Album", files });
  fake.finish("alice");
  expect(under(r.directory).map(([p]) => p).sort()).toEqual(["CD1/01.flac", "CD2/01.flac", "cover.jpg"]);
  expect((await cli(c, ["album-status", "--username", "alice", "--folder", "X\\Album"])).total).toBe(3);
});

test("a rejected track cancels the attempt; a rejected extra is only reported", async () => {
  const c = start();
  const cand = candidate("alice", "X\\Album");
  cand.files.push({ filename: "X\\Album\\cover.jpg", size: 1 });
  fake.reject((f) => f.endsWith("cover.jpg"));
  expect(await cli(c, ["album-download"], cand)).toMatchObject({ enqueued: 3, registered: 2, failures: [{ message: "Skipped" }] });

  fake.transfers.length = 0;
  fake.reject((f) => f.includes("02"));
  await expect(cli(c, ["album-download"], cand)).rejects.toThrow("rejected 1 track(s)");
  expect(fake.transfers).toEqual([]);
});

test("an offline peer is an error", async () => {
  const c = start();
  fake.goOffline();
  await expect(cli(c, ["album-download"], candidate("alice", "X\\Album"))).rejects.toThrow("offline");
});

test("album status only counts the latest attempt", () => {
  const e = (id: string, file: string, state: string, batchId: string, requestedAt: string) =>
    ({ id, filename: `F\\${file}`, size: 1, state, bytesTransferred: 0, averageSpeed: 0, batchId, requestedAt });
  const st = aggregateAlbumStatus("u", "F", [
    e("1", "1.flac", "Completed, Succeeded", "aaaaaaaa-1", "2026-01-01T00:00:00Z"),
    e("2", "1.flac", "Completed, Errored", "bbbbbbbb-1", "2026-01-01T00:01:00Z"),
  ]);
  expect(st).toMatchObject({ phase: "failed", total: 1, directory: "F [bbbbbbbb]" });
});

test("attempt folder names are safe path segments", () => {
  const dir = (folder: string) => planAttempt(folder, [{ filename: `${folder}\\1.flac`, size: 1 }]).batches[0].destination;
  expect(dir("a\\What? 12\" / Mix: 1")).toMatch(/^Mix_ 1 \[[0-9a-f]{8}\]$/);
  expect(dir("C:")).toMatch(/^C_ \[/);
  expect(dir("a\\..")).toMatch(/^_ \[/);
  expect(Buffer.byteLength(dir("a\\" + "é".repeat(300)))).toBeLessThan(255);
});
