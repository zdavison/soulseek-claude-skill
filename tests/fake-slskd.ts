// An in-process slskd stand-in, modelled on the 0.26.0 source, for the two
// behaviours the tests depend on:
//  - search responses are stored only when the search is finalized, slightly
//    after isComplete turns true; before that /responses is 200 []
//  - a finished download goes to the batch's destination, else to the last folder
//    of its remote path, and is renamed when that name is taken
export interface FakeSearch {
  results: any[];
  completeAfterPolls?: number;   // default: never by itself
  finalizeAfterPolls?: number;   // polls between isComplete and the stored responses
  stoppable?: boolean;           // PUT ends the search (default true)
  endState?: string;
}

export function fakeSlskd(search: FakeSearch = { results: [] }) {
  const disk = new Map<string, string>();   // relative local path -> owner
  const batches = new Map<string, any>();
  const transfers: any[] = [];
  const requests: string[] = [];
  let rejectFile = (_filename: string): boolean => false;
  let offline = false;
  let polls = 0;
  let completedAt = Infinity;
  let state = "InProgress";
  let clock = 0;

  const finalized = () => polls >= completedAt + (search.finalizeAfterPolls ?? 0);

  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const path = decodeURIComponent(new URL(req.url).pathname);
      requests.push(`${req.method} ${path}`);
      if (path === "/api/v0/searches" && req.method === "POST") return Response.json({ id: "s1", state: "Requested" });
      if (path === "/api/v0/searches/s1/responses") return Response.json(finalized() ? search.results : []);
      if (path === "/api/v0/searches/s1" && req.method === "PUT") {
        if (search.stoppable !== false) { completedAt = polls; state = "Completed, Cancelled"; }
        return new Response(null, { status: 200 });
      }
      if (path === "/api/v0/searches/s1") {
        polls++;
        if (completedAt === Infinity && polls >= (search.completeAfterPolls ?? Infinity)) {
          completedAt = polls;
          state = search.endState ?? "Completed, TimedOut";
        }
        return Response.json({
          id: "s1", state, isComplete: completedAt !== Infinity, responseCount: search.results.length,
          ...(finalized() ? { endedAt: "2026-01-01T00:00:00Z" } : {}),
        });
      }
      if (path === "/api/v0/transfers/downloads/batches" && req.method === "POST") {
        if (offline) return new Response("User appears to be offline", { status: 404 });
        const b: any = await req.json();
        batches.set(b.id, b);
        const failures: any[] = [];
        for (const f of b.files) {
          if (rejectFile(f.filename)) { failures.push({ filename: f.filename, message: "Skipped" }); continue; }
          transfers.push({ id: `t${transfers.length}`, batchId: b.id, username: b.username, filename: f.filename,
            size: f.size, state: "Queued, Remotely", requestedAt: new Date(++clock * 1000).toISOString() });
        }
        return Response.json({ batch: b, failures }, { status: failures.length ? 207 : 201 });
      }
      const m = path.match(/^\/api\/v0\/transfers\/downloads\/([^/]+)(?:\/([^/]+))?$/);
      if (m && req.method === "DELETE") {
        const i = transfers.findIndex((t) => t.id === m[2]);
        if (i >= 0) transfers.splice(i, 1);
        return new Response(null, { status: 204 });
      }
      if (m) {
        const files = transfers.filter((t) => t.username === m[1]);
        return files.length ? Response.json({ directories: [{ files }] }) : new Response(null, { status: 404 });
      }
      return new Response("not found", { status: 404 });
    },
  });

  return {
    url: `http://localhost:${server.port}`,
    disk, batches, transfers, requests,
    stop: () => server.stop(true),
    reject: (fn: (filename: string) => boolean) => { rejectFile = fn; },
    goOffline: () => { offline = true; },
    // Completes the queued transfers of `username` whose filename matches.
    finish(username: string, match = /./) {
      for (const t of transfers) {
        if (t.username !== username || !match.test(t.filename) || !t.state.startsWith("Queued")) continue;
        t.state = "Completed, Succeeded";
        const parts = t.filename.split("\\");
        const name = parts.pop();
        const dir = batches.get(t.batchId)?.options?.destination ?? parts.pop();
        const taken = disk.has(`${dir}/${name}`);
        disk.set(taken ? `${dir}/${name.replace(/(\.\w+)$/, "_639$1")}` : `${dir}/${name}`, username);
      }
    },
  };
}
