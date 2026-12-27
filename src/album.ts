// Album / EP support: group search results into (peer, folder) candidates,
// rank them as whole albums, and aggregate per-file transfer states into one
// album-level phase.
import {
  DEFAULT_SEARCH_LIMIT, LOSSLESS, SUSPECT_FAKE_PENALTY,
  classifyFormat, impliedKbps, losslessSanity, tierScore,
} from "./pick-best";
import { attemptDirectory, attemptOf, baseName, inFolder, parentDir } from "./album-attempt";
import { normalizePhase } from "./slskd-client";
import type {
  AlbumCandidate, AlbumFile, AlbumStatus, DownloadEntry, Format, Policy,
  SlskdFile, SlskdSearchResponse,
} from "./types";

// ---- paths ----------------------------------------------------------------

// "CD1", "Disc 2", "disk-3": a per-disc subfolder of a multi-disc album.
const DISC_DIR_RE = /^(cd|disc|disk)\s*[-_]?\s*\d+\b/i;

// The album folder a file belongs to: its parent directory, or the
// grandparent when the parent is a per-disc subfolder.
export function albumFolderOf(filename: string): string {
  const dir = parentDir(filename);
  if (dir && DISC_DIR_RE.test(baseName(dir))) {
    const up = parentDir(dir);
    if (up) return up;
  }
  return dir;
}

// ---- file roles -----------------------------------------------------------

export function isAudio(filename: string): boolean {
  return classifyFormat(filename) !== "other";
}

const ART_RE = /\.(jpe?g|png)$/i;
const ART_NAME_RE = /cover|folder|front|album ?art/i;
const SIDECAR_RE = /\.(cue|log)$/i;

// Non-audio files worth fetching with an album: cover art and rip sidecars.
export function isAlbumExtra(filename: string): boolean {
  const base = baseName(filename);
  return (ART_RE.test(base) && ART_NAME_RE.test(base)) || SIDECAR_RE.test(base);
}

// ---- grouping -------------------------------------------------------------

export interface FolderGroup {
  username: string;
  folder: string;
  hasFreeUploadSlot: boolean;
  queueLength: number;
  uploadSpeed: number;
  audio: SlskdFile[];
  extras: SlskdFile[];
}

// Group every response's files by (username, album folder). Files that are
// neither audio nor album extras are dropped here; folders with no audio are
// dropped too (an artwork-only folder is not an album).
export function groupFolders(responses: SlskdSearchResponse[]): FolderGroup[] {
  const groups = new Map<string, FolderGroup>();
  for (const r of responses) {
    for (const f of r.files) {
      const audio = isAudio(f.filename);
      if (!audio && !isAlbumExtra(f.filename)) continue;
      const folder = albumFolderOf(f.filename);
      const key = `${r.username}\u0000${folder}`;
      let g = groups.get(key);
      if (!g) {
        g = {
          username: r.username, folder,
          hasFreeUploadSlot: r.hasFreeUploadSlot, queueLength: r.queueLength, uploadSpeed: r.uploadSpeed,
          audio: [], extras: [],
        };
        groups.set(key, g);
      }
      // A peer can answer twice with overlapping files; keep one copy.
      const list = audio ? g.audio : g.extras;
      if (!list.some((x) => x.filename === f.filename)) list.push(f);
    }
  }
  return [...groups.values()].filter((g) => g.audio.length > 0);
}

// ---- name matching --------------------------------------------------------

function tokens(s: string): string[] {
  return s
    .normalize("NFKD").replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

// Fraction of `wanted`'s tokens found in `haystack` (1 when `wanted` is empty).
export function tokenMatch(wanted: string, haystack: string): number {
  const w = tokens(wanted);
  if (w.length === 0) return 1;
  const h = new Set(tokens(haystack));
  return w.filter((t) => h.has(t)).length / w.length;
}

// ---- ranking --------------------------------------------------------------

export interface AlbumQuery { artist: string; album: string; }

export interface RankedAlbum extends AlbumCandidate {
  score: number;
  losslessShare: number;
  hiRes: boolean;
}

// 16-bit/44.1-48k stereo FLAC tops out well below this; above it a FLAC with
// no declared bit depth / sample rate is almost certainly hi-res.
const HIRES_IMPLIED_KBPS = 1600;
const HIRES_NAME_RE = /24[\s-]?bit|hi[\s-]?res|\b24[\s_/-]+(88|96|176|192)\b|\b(88|96|176|192)([.,]\d)?\s?khz\b/i;

function fileIsHiRes(f: SlskdFile): boolean {
  if (f.bitDepth != null || f.sampleRate != null) {
    return (f.bitDepth ?? 16) > 16 || (f.sampleRate ?? 44100) > 48000;
  }
  const kbps = impliedKbps(f);
  return kbps !== null && kbps > HIRES_IMPLIED_KBPS;
}

// Score weights. Format tier (0-1000) dominates; completeness is next because
// half an album is not an album; hi-res is penalized so a 16-bit FLAC beats a
// 24-bit one, but a hi-res FLAC still beats a 320kbps MP3.
const COMPLETENESS_WEIGHT = 600;
const ALBUM_NAME_WEIGHT = 150;
const ARTIST_NAME_WEIGHT = 50;
const HIRES_PENALTY = 250;
const MIXED_FORMAT_PENALTY = 100;

function mostCommon<T>(xs: T[]): T | undefined {
  const counts = new Map<T, number>();
  for (const x of xs) counts.set(x, (counts.get(x) ?? 0) + 1);
  let best: T | undefined;
  let n = 0;
  for (const [k, v] of counts) if (v > n) { best = k; n = v; }
  return best;
}

interface Scored { group: FolderGroup; drop: boolean; base: number; notes: string[]; albumMatch: number;
  losslessShare: number; hiRes: boolean; format: Format | "mixed"; }

function scoreFolder(g: FolderGroup, q: AlbumQuery, policy: Policy): Scored {
  const notes: string[] = [];
  const formats = g.audio.map((f) => classifyFormat(f.filename));
  const distinct = new Set(formats);
  const dominant = mostCommon(formats)!;
  const format: Format | "mixed" = distinct.size === 1 ? dominant : "mixed";

  // Fake-lossless check, file by file (same floors as single-track search).
  let tierSum = 0;
  let lossless = 0;
  let fakes = 0;
  let suspects = 0;
  let losslessClaimed = 0;
  for (let i = 0; i < g.audio.length; i++) {
    const f = g.audio[i];
    const fmt = formats[i];
    let t = tierScore(fmt, f);
    if (LOSSLESS.has(fmt)) {
      losslessClaimed++;
      const { verdict } = losslessSanity(f);
      if (verdict === "fake") { fakes++; t = 0; }
      else {
        lossless++;
        if (verdict === "suspect") { suspects++; t -= SUSPECT_FAKE_PENALTY; }
      }
    }
    tierSum += t;
  }
  const n = g.audio.length;
  const losslessShare = lossless / n;
  let drop = false;
  // Mostly-fake "lossless" folders are transcodes: drop like single tracks.
  if (losslessClaimed > 0 && fakes * 2 >= losslessClaimed) drop = true;
  if (policy === "lossless-only" && (lossless < n)) drop = true;

  notes.push(distinct.size === 1 ? dominant : `mixed formats (${[...distinct].join("+")})`);
  notes.push(`${lossless}/${n} lossless`);
  if (fakes) notes.push(`${fakes} fake-lossless file(s)`);
  if (suspects) notes.push(`${suspects} suspiciously small lossless file(s), penalized`);

  let base = tierSum / n;

  // Hi-res: too big for this library — prefer 16-bit/44.1-48k.
  const losslessFiles = g.audio.filter((_, i) => LOSSLESS.has(formats[i]));
  const hiResFiles = losslessFiles.filter(fileIsHiRes).length;
  const hiRes = losslessFiles.length > 0 &&
    (hiResFiles * 2 >= losslessFiles.length || HIRES_NAME_RE.test(g.folder));
  if (hiRes) { base -= HIRES_PENALTY; notes.push("24-bit/hi-res (large), penalized"); }
  else {
    const depth = mostCommon(losslessFiles.map((f) => f.bitDepth).filter((x) => x != null));
    const rate = mostCommon(losslessFiles.map((f) => f.sampleRate).filter((x) => x != null));
    if (depth && rate) notes.push(`${depth}-bit/${rate / 1000}kHz`);
  }

  if (distinct.size > 1) base -= MIXED_FORMAT_PENALTY;

  // Name matching: album name against the folder path; artist against the
  // folder path and file names (artist is often only in the track names).
  const albumMatch = tokenMatch(q.album, g.folder);
  const artistHay = g.folder + " " + g.audio.map((f) => baseName(f.filename)).join(" ");
  const artistMatch = tokenMatch(q.artist, artistHay);
  base += ALBUM_NAME_WEIGHT * albumMatch + ARTIST_NAME_WEIGHT * artistMatch;
  if (albumMatch < 0.5) notes.push("folder name does not match album");

  // Peer availability, same weights as single-track ranking.
  if (g.hasFreeUploadSlot) { base += 30; notes.push("free slot"); }
  else notes.push("no free slot");
  base -= Math.min(g.queueLength, 20);
  base += Math.min(g.uploadSpeed / 100_000, 10);
  if (g.queueLength > 0) notes.push(`queue ${g.queueLength}`);

  return { group: g, drop, base, notes, albumMatch, losslessShare, hiRes, format };
}

// Full ranking: group, score, apply policy, sort best-first (uncapped, keeps
// the internal score fields).
export function rankAlbums(responses: SlskdSearchResponse[], q: AlbumQuery, policy: Policy): RankedAlbum[] {
  const scored = groupFolders(responses).map((g) => scoreFolder(g, q, policy)).filter((s) => !s.drop);

  // Completeness: the expected track count is the largest audio count among
  // folders whose name matches the album (or among all folders if none do).
  const matching = scored.filter((s) => s.albumMatch >= 0.5);
  const pool = matching.length > 0 ? matching : scored;
  const expected = Math.max(1, ...pool.map((s) => s.group.audio.length));

  return scored.map((s): RankedAlbum => {
    const g = s.group;
    const n = g.audio.length;
    const ratio = Math.min(1, n / expected);
    const score = s.base + COMPLETENESS_WEIGHT * ratio;
    const notes = [...s.notes];
    notes.splice(2, 0, n >= expected ? `${n} tracks (complete)` : `${n}/${expected} tracks`);
    const extraKinds = new Set(g.extras.map((f) =>
      SIDECAR_RE.test(f.filename) ? f.filename.slice(-3).toLowerCase() : "cover"));
    if (extraKinds.size) notes.push(`+${[...extraKinds].join(", ")}`);

    const files: AlbumFile[] = [...g.audio, ...g.extras]
      .map((f) => ({ filename: f.filename, size: f.size }))
      .sort((a, b) => a.filename.localeCompare(b.filename));
    return {
      username: g.username,
      folder: g.folder,
      fileCount: files.length,
      audioCount: n,
      format: s.format,
      totalSize: files.reduce((t, f) => t + (f.size || 0), 0),
      reason: notes.join("; "),
      files,
      score,
      losslessShare: s.losslessShare,
      hiRes: s.hiRes,
    };
  }).sort((a, b) => b.score - a.score);
}

function project(a: RankedAlbum): AlbumCandidate {
  const { username, folder, fileCount, audioCount, format, totalSize, reason, files } = a;
  return { username, folder, fileCount, audioCount, format, totalSize, reason, files };
}

// The emitted top-N album candidates.
export function pickAlbums(
  responses: SlskdSearchResponse[],
  q: AlbumQuery,
  policy: Policy,
  limit: number = DEFAULT_SEARCH_LIMIT,
): AlbumCandidate[] {
  return rankAlbums(responses, q, policy).slice(0, limit).map(project);
}

// ---- status aggregation -----------------------------------------------------

// The most recent album-download attempt among `entries`, or null if none of them
// came from album-download.
export function latestAttempt(entries: DownloadEntry[]): string | null {
  let best: DownloadEntry | null = null;
  for (const e of entries) {
    if (attemptOf(e.batchId) && (!best || (e.requestedAt ?? "") > (best.requestedAt ?? ""))) best = e;
  }
  return attemptOf(best?.batchId);
}

// The entries for `folder`, one per filename, from its latest attempt only: a
// file an earlier attempt finished is in another local folder and says nothing
// about this one. Re-enqueueing a file leaves the
// old (terminal) record next to the new one, so prefer an active entry, then a
// succeeded one, then whatever is left.
export function folderEntries(entries: DownloadEntry[], folder: string): DownloadEntry[] {
  const byName = new Map<string, DownloadEntry>();
  const rank = (e: DownloadEntry): number => {
    const p = normalizePhase(e.state);
    return p === "in_progress" || p === "queued" ? 2 : p === "succeeded" ? 1 : 0;
  };
  const under = entries.filter((e) => inFolder(e.filename, folder));
  const attempt = latestAttempt(under);
  for (const e of under) {
    if (attemptOf(e.batchId) !== attempt) continue;
    const cur = byName.get(e.filename);
    if (!cur || rank(e) > rank(cur)) byName.set(e.filename, e);
  }
  return [...byName.values()];
}

export function aggregateAlbumStatus(username: string, folder: string, entries: DownloadEntry[]): AlbumStatus {
  const files = folderEntries(entries, folder);
  const c = { succeeded: 0, failed: 0, in_progress: 0, queued: 0 };
  let size = 0;
  let bytes = 0;
  let speed = 0;
  const failedFiles: string[] = [];
  for (const f of files) {
    const p = normalizePhase(f.state);
    c[p]++;
    size += f.size;
    bytes += p === "succeeded" ? f.size : f.bytesTransferred;
    if (p === "in_progress") speed += f.averageSpeed;
    if (p === "failed") failedFiles.push(baseName(f.filename));
  }
  const total = files.length;
  const active = c.queued + c.in_progress;
  let phase: AlbumStatus["phase"];
  if (total === 0) phase = "failed";
  else if (c.succeeded === total) phase = "succeeded";
  else if (active > 0) phase = c.in_progress > 0 || c.succeeded > 0 ? "in_progress" : "queued";
  else phase = c.succeeded > 0 ? "partial" : "failed";

  const attempt = latestAttempt(files);
  return {
    username, folder, directory: attempt ? attemptDirectory(folder, attempt) : null, phase, total,
    succeeded: c.succeeded, failed: c.failed, inProgress: c.in_progress, queued: c.queued,
    size, bytesTransferred: bytes,
    percentComplete: size > 0 ? Math.round((bytes / size) * 100) : 0,
    averageSpeed: speed,
    failedFiles,
  };
}
