import type { AlbumFile, DownloadEntry, SlskdHealth, SlskdSearchResponse, TransferPhase, TransferStatus } from "./types";

export function normalizePhase(rawState: string): TransferPhase {
  const s = rawState.toLowerCase();
  if (s.includes("succeeded")) return "succeeded";
  if (s.includes("errored") || s.includes("cancelled") || s.includes("canceled") ||
      s.includes("timedout") || s.includes("rejected")) return "failed";
  if (s.includes("inprogress")) return "in_progress";
  return "queued";
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// Tunables for riding out a Soulseek reconnect; injectable so tests don't wait.
export interface SlskdClientOptions {
  sleep?: (ms: number) => Promise<void>;
  reconnectAttempts?: number;
  reconnectPollMs?: number;
}

export class SlskdClient {
  private sleep: (ms: number) => Promise<void>;
  private reconnectAttempts: number;
  private reconnectPollMs: number;

  constructor(private baseUrl: string, private apiKey: string, opts: SlskdClientOptions = {}) {
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.sleep = opts.sleep ?? sleep;
    this.reconnectAttempts = opts.reconnectAttempts ?? 15;
    this.reconnectPollMs = opts.reconnectPollMs ?? 1_000;
  }

  private send(path: string, init: RequestInit): Promise<Response> {
    return fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: {
        "X-Api-Key": this.apiKey,
        "Content-Type": "application/json",
        ...(init.headers ?? {}),
      },
    });
  }

  /**
   * Makes an authenticated request to slskd. Suppresses 404 (returns the response)
   * so polling callers can check res.ok; callers MUST check res.ok before using the body.
   *
   * A 409 means slskd is momentarily off the Soulseek network — the server closes
   * the connection every few hours and slskd re-logs-in within seconds. Since a
   * search or a download-monitor loop can straddle that window, wait for the login
   * and replay the request once. Rejected requests never reached the network, so
   * replaying a POST cannot double-enqueue.
   */
  private async req(path: string, init: RequestInit = {}, retryOnDisconnect = true): Promise<Response> {
    let res = await this.send(path, init);
    if (res.status === 409 && retryOnDisconnect && (await this.waitForReconnect())) {
      res = await this.send(path, init);
    }
    if (!res.ok && res.status !== 404) {
      throw new Error(`slskd ${init.method ?? "GET"} ${path} -> ${res.status} ${await res.text()}`);
    }
    return res;
  }

  // Polls until slskd reports itself logged in again. Returns false if it doesn't.
  private async waitForReconnect(): Promise<boolean> {
    for (let i = 0; i < this.reconnectAttempts; i++) {
      if ((await this.health()).connected) return true;
      await this.sleep(this.reconnectPollMs);
    }
    return false;
  }

  /**
   * Reports both liveness and Soulseek connectedness. These are NOT the same:
   * /health only says the web host is up, so a slskd started without Soulseek
   * credentials answers it happily while never logging in. `username` is the
   * account slskd is logged in as — null when it has none, which is the
   * signature of that credential-less daemon.
   */
  async health(): Promise<SlskdHealth> {
    let healthy = false;
    try {
      // /health is a public, unauthenticated endpoint; intentionally bypass req() and API key.
      const h = await fetch(`${this.baseUrl}/health`);
      healthy = h.ok;
    } catch { healthy = false; }
    const down = { healthy, connected: false, reconnecting: false, version: null, username: null, state: null };
    try {
      // retryOnDisconnect=false: this IS the connectivity probe, so it must not
      // recurse back into waitForReconnect.
      const a = await this.req("/api/v0/application", {}, false);
      if (!a.ok) return down;
      const body: any = await a.json();
      const state: string = body?.server?.state ?? "";
      const srv = body?.server ?? {};
      return {
        healthy,
        connected: /connected/i.test(state) && !/disconnected/i.test(state),
        reconnecting: !!(srv.isConnecting || srv.isTransitioning || body?.pendingReconnect),
        version: body?.version ?? null,
        username: body?.user?.username || null,
        state: state || null,
      };
    } catch {
      return down;
    }
  }

  async searchAndCollect(
    query: string,
    opts: { timeoutMs?: number; minResponses?: number; pollMs?: number } = {},
  ): Promise<SlskdSearchResponse[]> {
    const timeoutMs = opts.timeoutMs ?? 8000;
    const minResponses = opts.minResponses ?? 5;
    const pollMs = opts.pollMs ?? 500;

    const id = crypto.randomUUID();
    const createRes = await this.req("/api/v0/searches", {
      method: "POST",
      body: JSON.stringify({ id, searchText: query }),
    });
    let searchId = id;
    try {
      const body: any = await createRes.json();
      if (body?.id) searchId = body.id;
    } catch { /* slskd returned a non-JSON/empty body; use the client-generated id */ }

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await sleep(pollMs);
      const stateRes = await this.req(`/api/v0/searches/${searchId}`);
      if (stateRes.ok) {
        const st: any = await stateRes.json();
        const count = st?.responseCount ?? 0;
        if (st?.isComplete || count >= minResponses) break;
      }
    }

    const res = await this.req(`/api/v0/searches/${searchId}/responses`);
    if (!res.ok) return [];
    const raw: any[] = await res.json();
    return raw.map((r) => ({
      username: r.username,
      hasFreeUploadSlot: !!r.hasFreeUploadSlot,
      queueLength: r.queueLength ?? 0,
      uploadSpeed: r.uploadSpeed ?? 0,
      files: (r.files ?? []).map((f: any) => ({
        filename: f.filename,
        size: f.size,
        bitRate: f.bitRate ?? null,
        length: f.length ?? null,
        bitDepth: f.bitDepth ?? null,
        sampleRate: f.sampleRate ?? null,
        isVariableBitRate: f.isVariableBitRate ?? null,
        extension: f.extension ?? null,
      })),
    }));
  }

  async enqueue(username: string, filename: string, size: number): Promise<string> {
    await this.req(`/api/v0/transfers/downloads/${encodeURIComponent(username)}`, {
      method: "POST",
      body: JSON.stringify([{ filename, size }]),
    });
    // slskd's enqueue response doesn't include the transfer id; look it up with retry
    // to allow async registration, and disambiguate by matching both filename and size.
    const terminalRe = /succeeded|errored|cancelled|canceled|timedout|rejected/i;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) await sleep(500);
      const res = await this.req(`/api/v0/transfers/downloads/${encodeURIComponent(username)}`);
      if (!res.ok) continue;
      const body: any = await res.json();
      const files = (body?.directories ?? []).flatMap((d: any) => d.files ?? []);
      const matches = files.filter((f: any) => f.filename === filename && f.size === size);
      if (matches.length > 0) {
        // Prefer a non-terminal entry; fall back to the first match if all are terminal.
        const active = matches.find((f: any) => !terminalRe.test(f.state ?? ""));
        const match = active ?? matches[0];
        if (match?.id) return match.id;
      }
    }
    throw new Error(`enqueued file not found in downloads list: ${filename}`);
  }

  async transferStatus(username: string, id: string): Promise<TransferStatus> {
    const res = await this.req(`/api/v0/transfers/downloads/${encodeURIComponent(username)}/${id}`);
    if (!res.ok) throw new Error(`transfer ${id} not found`);
    const t: any = await res.json();
    const size = t.size ?? 0;
    const bytes = t.bytesTransferred ?? t.bytesReceived ?? 0;
    return {
      id: t.id,
      phase: normalizePhase(t.state ?? ""),
      rawState: t.state ?? "",
      size,
      bytesTransferred: bytes,
      percentComplete: size > 0 ? Math.round((bytes / size) * 100) : 0,
      averageSpeed: t.averageSpeed ?? 0,
    };
  }

  // Every download slskd tracks for `username`, flattened across directories.
  async listDownloads(username: string): Promise<DownloadEntry[]> {
    const res = await this.req(`/api/v0/transfers/downloads/${encodeURIComponent(username)}`);
    if (!res.ok) return [];
    const body: any = await res.json();
    return (body?.directories ?? []).flatMap((d: any) => d.files ?? []).map((t: any) => ({
      id: t.id,
      filename: t.filename,
      size: t.size ?? 0,
      state: t.state ?? "",
      bytesTransferred: t.bytesTransferred ?? t.bytesReceived ?? 0,
      averageSpeed: t.averageSpeed ?? 0,
    }));
  }

  /**
   * Enqueues several files from one peer in a single request (an album folder).
   * Returns how many of them slskd lists as non-terminal transfers afterwards,
   * retrying briefly because slskd registers them asynchronously.
   */
  async enqueueMany(username: string, files: AlbumFile[]): Promise<number> {
    await this.req(`/api/v0/transfers/downloads/${encodeURIComponent(username)}`, {
      method: "POST",
      body: JSON.stringify(files.map((f) => ({ filename: f.filename, size: f.size }))),
    });
    const wanted = new Set(files.map((f) => `${f.filename}\u0000${f.size}`));
    let registered = 0;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) await sleep(500);
      const seen = new Set(
        (await this.listDownloads(username))
          .filter((e) => normalizePhase(e.state) !== "failed" && normalizePhase(e.state) !== "succeeded")
          .map((e) => `${e.filename}\u0000${e.size}`)
          .filter((k) => wanted.has(k)),
      );
      registered = seen.size;
      if (registered >= wanted.size) break;
    }
    return registered;
  }

  async cancel(username: string, id: string, remove = true): Promise<void> {
    await this.req(`/api/v0/transfers/downloads/${encodeURIComponent(username)}/${id}?remove=${remove}`, {
      method: "DELETE",
    });
  }
}
