import { test, expect, mock, afterEach } from "bun:test";
import { SlskdClient, normalizePhase } from "../src/slskd-client";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

function mockFetch(routes: Record<string, () => Response>) {
  globalThis.fetch = mock(async (input: any, init?: any) => {
    const url = typeof input === "string" ? input : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    // Prefer "METHOD substring" keys; fall back to plain substring keys.
    for (const key of Object.keys(routes)) {
      const sp = key.indexOf(" ");
      if (sp > 0 && /^[A-Z]+$/.test(key.slice(0, sp))) {
        const [m, sub] = [key.slice(0, sp), key.slice(sp + 1)];
        if (m === method && url.includes(sub)) return routes[key]();
      } else if (url.includes(key)) {
        return routes[key]();
      }
    }
    return new Response("not found", { status: 404 });
  }) as any;
}

test("normalizePhase maps slskd flag strings", () => {
  expect(normalizePhase("Completed, Succeeded")).toBe("succeeded");
  expect(normalizePhase("InProgress")).toBe("in_progress");
  expect(normalizePhase("Queued, Remotely")).toBe("queued");
  expect(normalizePhase("Completed, Errored")).toBe("failed");
  expect(normalizePhase("Completed, Cancelled")).toBe("failed");
  expect(normalizePhase("Completed, TimedOut")).toBe("failed");
  expect(normalizePhase("Completed, Rejected")).toBe("failed");
});

test("health reports connected from /api/v0/application", async () => {
  mockFetch({
    "/health": () => new Response("Healthy", { status: 200 }),
    "/api/v0/application": () =>
      Response.json({ version: "0.21.0", server: { state: "Connected, LoggedIn" } }),
  });
  const c = new SlskdClient("http://localhost:5030", "k");
  const h = await c.health();
  expect(h.healthy).toBe(true);
  expect(h.connected).toBe(true);
  expect(h.version).toBe("0.21.0");
});

test("searchAndCollect creates search, polls, returns responses", async () => {
  let polls = 0;
  mockFetch({
    "/api/v0/searches/abc/responses": () =>
      Response.json([{ username: "u", hasFreeUploadSlot: true, queueLength: 0, uploadSpeed: 1, files: [] }]),
    "/api/v0/searches/abc": () => {
      polls++;
      return Response.json({ id: "abc", isComplete: polls >= 2, responseCount: polls });
    },
    "/api/v0/searches": () => Response.json({ id: "abc" }),
  });
  const c = new SlskdClient("http://localhost:5030", "k");
  const out = await c.searchAndCollect("query", { timeoutMs: 2000, minResponses: 1, pollMs: 1 });
  expect(out).toHaveLength(1);
  expect(out[0].username).toBe("u");
});

test("enqueue posts files and looks up the transfer id", async () => {
  let posted = false;
  mockFetch({
    "POST /api/v0/transfers/downloads/peer": () => { posted = true; return new Response(null, { status: 201 }); },
    "GET /api/v0/transfers/downloads/peer": () =>
      Response.json({
        username: "peer",
        directories: [{ files: [{ id: "tid-1", filename: "Song.flac", size: 100 }] }],
      }),
  });
  const c = new SlskdClient("http://localhost:5030", "k");
  const id = await c.enqueue("peer", "Song.flac", 100);
  expect(posted).toBe(true);
  expect(id).toBe("tid-1");
});

test("transferStatus computes percentComplete", async () => {
  mockFetch({
    "/api/v0/transfers/downloads/peer/tid-1": () =>
      Response.json({ id: "tid-1", state: "InProgress", size: 100, bytesTransferred: 25, averageSpeed: 10 }),
  });
  const c = new SlskdClient("http://localhost:5030", "k");
  const s = await c.transferStatus("peer", "tid-1");
  expect(s.phase).toBe("in_progress");
  expect(s.percentComplete).toBe(25);
});

test("transferStatus falls back to bytesReceived when bytesTransferred is absent", async () => {
  mockFetch({
    "/api/v0/transfers/downloads/peer/tid-2": () =>
      Response.json({ id: "tid-2", state: "InProgress", size: 100, bytesReceived: 25, averageSpeed: 10 }),
  });
  const c = new SlskdClient("http://localhost:5030", "k");
  const s = await c.transferStatus("peer", "tid-2");
  expect(s.phase).toBe("in_progress");
  expect(s.percentComplete).toBe(25);
});

test("health returns connected:false for state 'Disconnected'", async () => {
  mockFetch({
    "/health": () => new Response("Healthy", { status: 200 }),
    "/api/v0/application": () =>
      Response.json({ version: "0.21.0", server: { state: "Disconnected" } }),
  });
  const c = new SlskdClient("http://localhost:5030", "k");
  const h = await c.health();
  expect(h.healthy).toBe(true);
  expect(h.connected).toBe(false);
});

test("enqueue disambiguates by size when multiple files share the same filename", async () => {
  let posted = false;
  mockFetch({
    "POST /api/v0/transfers/downloads/peer": () => { posted = true; return new Response(null, { status: 201 }); },
    "GET /api/v0/transfers/downloads/peer": () =>
      Response.json({
        username: "peer",
        directories: [{
          files: [
            { id: "tid-wrong", filename: "Song.flac", size: 999, state: "Queued" },
            { id: "tid-right", filename: "Song.flac", size: 100, state: "Queued" },
          ],
        }],
      }),
  });
  const c = new SlskdClient("http://localhost:5030", "k");
  const id = await c.enqueue("peer", "Song.flac", 100);
  expect(posted).toBe(true);
  expect(id).toBe("tid-right");
});

test("health reports the logged-in username and the raw server state", () => {
  mockFetch({
    "/health": () => new Response("Healthy", { status: 200 }),
    "/api/v0/application": () =>
      Response.json({ version: "0.25.1", server: { state: "Connected, LoggedIn" }, user: { username: "thingsdoer" } }),
  });
  const c = new SlskdClient("http://localhost:5030", "k");
  return c.health().then((h) => {
    expect(h.username).toBe("thingsdoer");
    expect(h.state).toBe("Connected, LoggedIn");
  });
});

test("health reports username null when slskd is running with no Soulseek account", () => {
  // The credential-less daemon: web host is up, but slskd never logged in
  // because it was started without SLSKD_SLSK_USERNAME / SLSKD_SLSK_PASSWORD.
  mockFetch({
    "/health": () => new Response("Healthy", { status: 200 }),
    "/api/v0/application": () =>
      Response.json({ version: "0.25.1", server: { state: "Disconnected" }, user: { username: "" } }),
  });
  const c = new SlskdClient("http://localhost:5030", "k");
  return c.health().then((h) => {
    expect(h.username).toBeNull();
    expect(h.connected).toBe(false);
  });
});

// slskd drops and re-establishes its Soulseek connection on its own — the server
// closes it every few hours and slskd is back within seconds. Any request made in
// that window is rejected with 409 "server connection must be connected and logged
// in". ensureSlskd only checks at command start, so a long search or a download
// monitor loop can straddle a drop; the client rides it out.
test("retries a 409 once slskd is back on the Soulseek network", async () => {
  let deletes = 0;
  let apps = 0;
  mockFetch({
    "DELETE /api/v0/transfers/downloads": () => {
      deletes++;
      return deletes === 1
        ? new Response("server connection must be connected and logged in", { status: 409 })
        : new Response(null, { status: 204 });
    },
    "/api/v0/application": () => {
      apps++;
      return Response.json({
        version: "0.26.0",
        user: { username: "thingsdoer" },
        server: { state: apps === 1 ? "Disconnected" : "Connected, LoggedIn" },
      });
    },
    "/health": () => new Response("Healthy", { status: 200 }),
  });
  const c = new SlskdClient("http://localhost:5030", "k", { sleep: async () => {} });
  await c.cancel("alice", "tid-9");
  expect(deletes).toBe(2);
});

test("throws the 409 when the Soulseek connection never comes back", async () => {
  let deletes = 0;
  mockFetch({
    "DELETE /api/v0/transfers/downloads": () => {
      deletes++;
      return new Response("server connection must be connected and logged in", { status: 409 });
    },
    "/api/v0/application": () =>
      Response.json({ version: "0.26.0", user: { username: "thingsdoer" }, server: { state: "Disconnected" } }),
    "/health": () => new Response("Healthy", { status: 200 }),
  });
  const c = new SlskdClient("http://localhost:5030", "k", { sleep: async () => {}, reconnectAttempts: 2 });
  await expect(c.cancel("alice", "tid-9")).rejects.toThrow("409");
  expect(deletes).toBe(1);   // one attempt, then give up — no retry storm
});

test("health reports reconnecting:false when slskd has given up on the connection", () => {
  // slskd stops retrying after "another client logged in using the same username"
  // and sits there: disconnected, not connecting, no reconnect pending. Only a
  // restart revives it, so this state must be distinguishable from a transient drop.
  mockFetch({
    "/health": () => new Response("Healthy", { status: 200 }),
    "/api/v0/application": () =>
      Response.json({
        version: "0.26.0",
        user: { username: null },
        server: { state: "Disconnected", isConnecting: false, isTransitioning: false },
        pendingReconnect: false,
      }),
  });
  const c = new SlskdClient("http://localhost:5030", "k");
  return c.health().then((h) => {
    expect(h.connected).toBe(false);
    expect(h.reconnecting).toBe(false);
  });
});

test("health reports reconnecting:true while slskd is working its way back", () => {
  mockFetch({
    "/health": () => new Response("Healthy", { status: 200 }),
    "/api/v0/application": () =>
      Response.json({
        version: "0.26.0",
        user: { username: null },
        server: { state: "Disconnected", isConnecting: true, isTransitioning: false },
        pendingReconnect: true,
      }),
  });
  const c = new SlskdClient("http://localhost:5030", "k");
  return c.health().then((h) => expect(h.reconnecting).toBe(true));
});

test("listDownloads flattens directories into normalized entries", async () => {
  mockFetch({
    "GET /api/v0/transfers/downloads/peer": () => Response.json({ username: "peer", directories: [
      { directory: "A", files: [{ id: "1", filename: "A\\1.flac", size: 10, state: "InProgress", bytesTransferred: 4, averageSpeed: 2 }] },
      { directory: "A\\CD2", files: [{ id: "2", filename: "A\\CD2\\2.flac", size: 20, state: "Queued", bytesReceived: 0 }] },
    ]}),
  });
  const c = new SlskdClient("http://localhost:5030", "k");
  const out = await c.listDownloads("peer");
  expect(out).toEqual([
    { id: "1", filename: "A\\1.flac", size: 10, state: "InProgress", bytesTransferred: 4, averageSpeed: 2 },
    { id: "2", filename: "A\\CD2\\2.flac", size: 20, state: "Queued", bytesTransferred: 0, averageSpeed: 0 },
  ]);
});

test("enqueueMany posts all files in one request and counts registered transfers", async () => {
  const posts: any[] = [];
  mockFetch({
    "POST /api/v0/transfers/downloads/peer": () => new Response(null, { status: 201 }),
    "GET /api/v0/transfers/downloads/peer": () => Response.json({ directories: [{ files: [
      { id: "1", filename: "A\\1.flac", size: 10, state: "Queued, Locally" },
      { id: "2", filename: "A\\cover.jpg", size: 5, state: "Queued, Locally" },
    ]}]}),
  });
  const inner = globalThis.fetch as any;
  globalThis.fetch = (async (input: any, init?: any) => {
    if ((init?.method ?? "GET") === "POST") posts.push(JSON.parse(init.body));
    return inner(input, init);
  }) as any;
  const c = new SlskdClient("http://localhost:5030", "k");
  const n = await c.enqueueMany("peer", [{ filename: "A\\1.flac", size: 10 }, { filename: "A\\cover.jpg", size: 5 }]);
  expect(posts).toEqual([[{ filename: "A\\1.flac", size: 10 }, { filename: "A\\cover.jpg", size: 5 }]]);
  expect(n).toBe(2);
});
