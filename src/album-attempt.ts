// Where an album download lands on disk.
//
// By default slskd saves a file under the last folder of its remote path, so two
// peers sharing the same album write into one local folder and slskd renames the
// second copy ("01 - x_639339587836163839.flac"). Cleaning that up afterwards
// would mean deleting files on a guess. Instead every album-download attempt gets
// a local folder of its own, "<album folder> [<attempt id>]": attempts never mix
// with each other or with files that were already there, and nothing is deleted.
//
// The attempt id is the first 8 hex digits shared by the attempt's slskd batch
// ids, so it can be read back from the `batchId` slskd reports on each transfer.
import type { AlbumFile } from "./types";

// Soulseek paths are usually Windows-style (`\`), but some clients share `/`.
function lastSep(path: string): number {
  return Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/"));
}
export function parentDir(path: string): string {
  const i = lastSep(path);
  return i < 0 ? "" : path.slice(0, i);
}
export function baseName(path: string): string {
  return path.slice(lastSep(path) + 1);
}

// True when `filename` lives under `folder` (at any depth).
export function inFolder(filename: string, folder: string): boolean {
  return filename.startsWith(folder + "\\") || filename.startsWith(folder + "/");
}

// One path segment that is valid on every OS, and short enough to leave room for
// the attempt suffix within the usual 255-byte limit.
function safeSegment(s: string): string {
  let out = "";
  let bytes = 0;
  for (const ch of s.replace(/[<>:"|?*\\/\u0000-\u001f]/g, "_").trim()) {
    bytes += Buffer.byteLength(ch);
    if (bytes > 200) break;
    out += ch;
  }
  out = out.replace(/[. ]+$/, "");   // Windows drops these; also covers "." and ".."
  return out || "_";
}

export function attemptOf(batchId: string | null | undefined): string | null {
  return batchId ? batchId.slice(0, 8).toLowerCase() : null;
}

// Local folder of an attempt, relative to slskd's downloads directory.
export function attemptDirectory(folder: string, attempt: string): string {
  return `${safeSegment(baseName(folder))} [${attempt}]`;
}

export interface AttemptPlan {
  attempt: string;
  directory: string;
  batches: { id: string; destination: string; files: AlbumFile[] }[];
}

// slskd takes one destination per batch, so split by subfolder: "CD1" and "CD2"
// stay apart inside the attempt's folder instead of colliding on "01.flac".
export function planAttempt(folder: string, files: AlbumFile[]): AttemptPlan {
  const attempt = crypto.randomUUID().slice(0, 8);
  const directory = attemptDirectory(folder, attempt);
  const byDestination = new Map<string, AlbumFile[]>();
  for (const f of files) {
    const sub = parentDir(f.filename).slice(folder.length).split(/[\\/]/).filter(Boolean).map(safeSegment);
    const destination = [directory, ...sub].join("/");
    byDestination.set(destination, [...(byDestination.get(destination) ?? []), f]);
  }
  return {
    attempt,
    directory,
    batches: [...byDestination].map(([destination, fs]) => ({
      id: attempt + crypto.randomUUID().slice(8), destination, files: fs,
    })),
  };
}
