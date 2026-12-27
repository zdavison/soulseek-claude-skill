import { test, expect } from "bun:test";
import {
  aggregateAlbumStatus, albumFolderOf, folderEntries, groupFolders, isAlbumExtra,
  pickAlbums, rankAlbums, tokenMatch,
} from "../src/album";
import type { DownloadEntry, SlskdFile, SlskdSearchResponse } from "../src/types";

function resp(over: Partial<SlskdSearchResponse> & { files: any[] }): SlskdSearchResponse {
  return { username: "peer", hasFreeUploadSlot: true, queueLength: 0, uploadSpeed: 1000, ...over };
}

// n tracks under `dir`. FLAC defaults to a plausible 16-bit size (~900kbps).
function tracks(dir: string, n: number, ext = "flac", over: Partial<SlskdFile> = {}): SlskdFile[] {
  return Array.from({ length: n }, (_, i) => ({
    filename: `${dir}\\${String(i + 1).padStart(2, "0")} - Track ${i + 1}.${ext}`,
    size: ext === "mp3" ? 9_600_000 : 27_000_000,
    bitRate: ext === "mp3" ? 320 : null,
    length: 240,
    ...over,
  }));
}

const Q = { artist: "Radiohead", album: "In Rainbows" };
const DIR = "Music\\Radiohead\\2007 - In Rainbows";

// ---- grouping ----------------------------------------------------------------

test("albumFolderOf uses the parent dir, folding disc subfolders into the album", () => {
  expect(albumFolderOf("A\\B\\01.flac")).toBe("A\\B");
  expect(albumFolderOf("A\\B\\CD1\\01.flac")).toBe("A\\B");
  expect(albumFolderOf("A\\B\\Disc 2\\01.flac")).toBe("A\\B");
  expect(albumFolderOf("a/b/01.flac")).toBe("a/b");
});

test("isAlbumExtra keeps cover art and cue/log, not other clutter", () => {
  expect(isAlbumExtra("X\\cover.jpg")).toBe(true);
  expect(isAlbumExtra("X\\Folder.PNG")).toBe(true);
  expect(isAlbumExtra("X\\album.cue")).toBe(true);
  expect(isAlbumExtra("X\\rip.log")).toBe(true);
  expect(isAlbumExtra("X\\info.nfo")).toBe(false);
  expect(isAlbumExtra("X\\playlist.m3u")).toBe(false);
  expect(isAlbumExtra("X\\booklet-page3.jpg")).toBe(false);
});

test("groupFolders groups by (username, folder) and drops artwork-only folders", () => {
  const r = [
    resp({ username: "alice", files: [
      ...tracks(DIR, 3),
      { filename: `${DIR}\\cover.jpg`, size: 100_000 },
      { filename: `${DIR}\\notes.nfo`, size: 1_000 },
      { filename: "Music\\Other\\cover.jpg", size: 100_000 },
    ]}),
    resp({ username: "bob", files: tracks(DIR, 2) }),
  ];
  const groups = groupFolders(r);
  expect(groups).toHaveLength(2);
  const alice = groups.find((g) => g.username === "alice")!;
  expect(alice.folder).toBe(DIR);
  expect(alice.audio).toHaveLength(3);
  expect(alice.extras.map((f) => f.filename)).toEqual([`${DIR}\\cover.jpg`]);
});

test("groupFolders merges multi-disc subfolders into one album", () => {
  const groups = groupFolders([resp({ files: [...tracks(`${DIR}\\CD1`, 3), ...tracks(`${DIR}\\CD2`, 3)] })]);
  expect(groups).toHaveLength(1);
  expect(groups[0].audio).toHaveLength(6);
});

test("tokenMatch ignores case, punctuation and accents", () => {
  expect(tokenMatch("In Rainbows", "2007 - in_rainbows [FLAC]")).toBe(1);
  expect(tokenMatch("Björk", "Bjork - Homogenic")).toBe(1);
  expect(tokenMatch("In Rainbows", "OK Computer")).toBe(0);
});

// ---- ranking -------------------------------------------------------------------

test("lossless album ranks above an mp3 copy of the same album", () => {
  const out = pickAlbums([
    resp({ username: "mp3", files: tracks(DIR, 10, "mp3") }),
    resp({ username: "flac", files: tracks(DIR, 10) }),
  ], Q, "lossless-first");
  expect(out[0].username).toBe("flac");
  expect(out[0].format).toBe("flac");
  expect(out[1].format).toBe("mp3");
});

test("16-bit FLAC beats 24-bit hi-res FLAC, which still beats mp3", () => {
  const out = rankAlbums([
    resp({ username: "mp3", files: tracks(DIR, 10, "mp3") }),
    resp({ username: "hires", files: tracks(DIR, 10, "flac", { bitDepth: 24, sampleRate: 96000, size: 100_000_000 }) }),
    resp({ username: "cd", files: tracks(DIR, 10, "flac", { bitDepth: 16, sampleRate: 44100 }) }),
  ], Q, "lossless-first");
  expect(out.map((a) => a.username)).toEqual(["cd", "hires", "mp3"]);
  expect(out[1].hiRes).toBe(true);
  expect(out[0].reason).toContain("16-bit/44.1kHz");
});

test("hi-res is inferred from implied bitrate when bit depth is not reported", () => {
  const out = rankAlbums([
    resp({ username: "hires", files: tracks(DIR, 10, "flac", { size: 90_000_000 }) }), // ~3000kbps
  ], Q, "lossless-first");
  expect(out[0].hiRes).toBe(true);
});

test("a complete album beats an incomplete one", () => {
  const out = pickAlbums([
    resp({ username: "half", files: tracks(DIR, 5) }),
    resp({ username: "full", files: tracks(DIR, 10) }),
  ], Q, "lossless-first");
  expect(out[0].username).toBe("full");
  expect(out[0].reason).toContain("10 tracks (complete)");
  expect(out[1].reason).toContain("5/10 tracks");
});

test("folder name matching the album beats an unrelated folder", () => {
  const out = pickAlbums([
    resp({ username: "misc", files: tracks("Music\\Random Downloads", 10) }),
    resp({ username: "match", files: tracks(DIR, 10) }),
  ], Q, "lossless-first");
  expect(out[0].username).toBe("match");
  expect(out[1].reason).toContain("does not match album");
});

test("consistent format beats a mixed folder", () => {
  const out = rankAlbums([
    resp({ username: "mixed", files: [...tracks(DIR, 5), ...tracks(DIR, 5, "mp3").map((f, i) => ({ ...f, filename: `${DIR}\\x${i}.mp3` }))] }),
    resp({ username: "clean", files: tracks(DIR, 10) }),
  ], Q, "best-available");
  expect(out[0].username).toBe("clean");
  expect(out[1].format).toBe("mixed");
  expect(out[1].losslessShare).toBe(0.5);
});

test("free slot / short queue wins between otherwise-equal folders", () => {
  const out = pickAlbums([
    resp({ username: "busy", hasFreeUploadSlot: false, queueLength: 10, files: tracks(DIR, 10) }),
    resp({ username: "free", files: tracks(DIR, 10) }),
  ], Q, "lossless-first");
  expect(out[0].username).toBe("free");
});

test("a mostly-fake lossless folder is dropped", () => {
  const out = pickAlbums([
    resp({ username: "fake", files: tracks(DIR, 10, "flac", { size: 3_000_000 }) }), // ~100kbps
    resp({ username: "real", files: tracks(DIR, 10) }),
  ], Q, "lossless-first");
  expect(out.map((a) => a.username)).toEqual(["real"]);
});

test("lossless-only drops folders that are not entirely lossless", () => {
  const out = pickAlbums([
    resp({ username: "mp3", files: tracks(DIR, 10, "mp3") }),
    resp({ username: "mixed", files: [...tracks(DIR, 9), ...tracks(`${DIR}`, 1, "mp3").map((f) => ({ ...f, filename: `${DIR}\\bonus.mp3` }))] }),
    resp({ username: "flac", files: tracks(DIR, 10) }),
  ], Q, "lossless-only");
  expect(out.map((a) => a.username)).toEqual(["flac"]);
});

test("candidates carry the download file list incl. extras, and counts/sizes", () => {
  const out = pickAlbums([resp({ files: [
    ...tracks(DIR, 3),
    { filename: `${DIR}\\cover.jpg`, size: 100_000 },
    { filename: `${DIR}\\album.cue`, size: 2_000 },
    { filename: `${DIR}\\notes.nfo`, size: 1_000 },
  ]})], Q, "lossless-first");
  const c = out[0];
  expect(Object.keys(c).sort()).toEqual(
    ["audioCount", "fileCount", "files", "folder", "format", "reason", "totalSize", "username"],
  );
  expect(c.audioCount).toBe(3);
  expect(c.fileCount).toBe(5);
  expect(c.totalSize).toBe(3 * 27_000_000 + 102_000);
  expect(c.files.map((f) => f.filename)).not.toContain(`${DIR}\\notes.nfo`);
  expect(c.reason).toContain("+cover, cue");
});

test("pickAlbums caps at 8 candidates", () => {
  const r = Array.from({ length: 12 }, (_, i) => resp({ username: `u${i}`, files: tracks(DIR, 5) }));
  expect(pickAlbums(r, Q, "lossless-first")).toHaveLength(8);
});

// ---- status aggregation ------------------------------------------------------

function entry(name: string, state: string, over: Partial<DownloadEntry> = {}): DownloadEntry {
  return { id: `id-${name}-${state}`, filename: `${DIR}\\${name}`, size: 100, state,
    bytesTransferred: 0, averageSpeed: 0, ...over };
}

test("aggregate: all queued -> queued", () => {
  const s = aggregateAlbumStatus("u", DIR, [entry("a", "Queued, Remotely"), entry("b", "Requested")]);
  expect(s.phase).toBe("queued");
  expect(s.queued).toBe(2);
  expect(s.total).toBe(2);
});

test("aggregate: some moving -> in_progress with summed bytes and speed", () => {
  const s = aggregateAlbumStatus("u", DIR, [
    entry("a", "Completed, Succeeded", { bytesTransferred: 100 }),
    entry("b", "InProgress", { bytesTransferred: 50, averageSpeed: 7 }),
    entry("c", "Queued, Remotely"),
  ]);
  expect(s.phase).toBe("in_progress");
  expect([s.succeeded, s.inProgress, s.queued]).toEqual([1, 1, 1]);
  expect(s.size).toBe(300);
  expect(s.bytesTransferred).toBe(150);
  expect(s.percentComplete).toBe(50);
  expect(s.averageSpeed).toBe(7);
});

test("aggregate: one done, the rest still queued -> in_progress", () => {
  const s = aggregateAlbumStatus("u", DIR, [entry("a", "Completed, Succeeded"), entry("b", "Queued, Remotely")]);
  expect(s.phase).toBe("in_progress");
});

test("aggregate: all succeeded -> succeeded", () => {
  const s = aggregateAlbumStatus("u", DIR, [entry("a", "Completed, Succeeded"), entry("b", "Completed, Succeeded")]);
  expect(s.phase).toBe("succeeded");
  expect(s.percentComplete).toBe(100);
});

test("aggregate: all finished, none succeeded -> failed", () => {
  const s = aggregateAlbumStatus("u", DIR, [entry("a", "Completed, Errored"), entry("b", "Completed, Rejected")]);
  expect(s.phase).toBe("failed");
  expect(s.failedFiles).toEqual(["a", "b"]);
});

test("aggregate: all finished, some succeeded -> partial", () => {
  const s = aggregateAlbumStatus("u", DIR, [entry("a", "Completed, Succeeded"), entry("b", "Completed, TimedOut")]);
  expect(s.phase).toBe("partial");
  expect([s.succeeded, s.failed]).toEqual([1, 1]);
});

test("aggregate: only counts files under the folder (incl. disc subfolders)", () => {
  const s = aggregateAlbumStatus("u", DIR, [
    entry("a", "Completed, Succeeded"),
    entry("CD2\\b", "Completed, Succeeded"),
    { ...entry("x", "Queued"), filename: "Music\\Other\\x.flac" },
    { ...entry("y", "Queued"), filename: `${DIR} (Deluxe)\\y.flac` },
  ]);
  expect(s.total).toBe(2);
  expect(s.phase).toBe("succeeded");
});

test("aggregate: no matching transfers -> total 0", () => {
  expect(aggregateAlbumStatus("u", DIR, []).total).toBe(0);
});

test("folderEntries prefers the active re-enqueued entry over an old failed one", () => {
  const out = folderEntries([entry("a", "Completed, Errored"), entry("a", "Queued, Remotely")], DIR);
  expect(out).toHaveLength(1);
  expect(out[0].state).toBe("Queued, Remotely");
});

test("hi-res is inferred from a 24-96 style folder name", () => {
  const out = rankAlbums([resp({ files: tracks(`${DIR} [24-96]`, 10) })], Q, "lossless-first");
  expect(out[0].hiRes).toBe(true);
});
