---
name: soulseek
description: Use when the user wants to find and download a song, track, album, or specific file from Soulseek — e.g. "grab the FLAC of X", "download <song> via soulseek", "get me the highest quality version of <track>". Drives a local slskd instance directly over its REST API (via a small bun CLI, no MCP server), ranks results by audio quality, downloads the best track or whole album folder, and monitors it to completion with fallback.
---

# Soulseek: find & download the highest-quality track (direct-drive, no MCP)

You drive slskd directly with a bun CLI over Bash — there are no `soulseek_*` MCP
tools and nothing to register. slskd is lazy-launched by the CLI on first use.

Set the CLI path once at the start of the task (adjust if the skill lives elsewhere):

```bash
SS="bun $SOULSEEK_DIR/src/cli.ts"   # e.g. SOULSEEK_DIR=$HOME/.soulseek-skill
```

Every command prints one line of JSON to stdout. Parse it with `jq`.

**JSON is the machine format; TOON is only for reading.** All commands emit JSON so
the `jq`-driven steps below keep working (counting candidates, piping `candidates[0]`
into `download`). When you need to *view or reason over* candidates, don't dump the raw
JSON into context — render it as a compact TOON table with the `toon` command:

```bash
$SS toon < /tmp/ss.json            # whole payload
jq '.candidates' /tmp/ss.json | $SS toon   # just the candidate list
```

`toon` is pure formatting (no slskd needed) — it JSON-in, TOON-out, at the last moment.

### TOON primer

TOON is a token-lean tabular encoding. A header line `name[N]{f1<TAB>f2<TAB>...}:`
declares the field order and record count `N`; the indented lines beneath are records,
one per line, with **TAB-separated** values in that declared order. A single object is
just `key: value` lines. Example (search output, tabs shown as spaces here):

```
candidates[8]{username  filename  size  format  bitRate  reason}:
  alice  Artist - Title.flac  28451200  flac  null  flac (lossless); implied 912kbps — plausible; free slot
  bob    Artist - Title.mp3    9800000  mp3   320   mp3; 320kbps; no free slot
  ...
```

## Preflight

1. Run `$SS health`. Every command already waits up to 60s for slskd to log in to
   the Soulseek network, so a `.connected` of `false` is a settled answer — do not
   retry, and do not proceed to search. Report the `.error` field verbatim and stop.

   The three failures it reports:

   - `SLSKD_API_KEY is required` — the CLI never talked to slskd.
   - `SLSKD_SLSK_USERNAME` / `SLSKD_SLSK_PASSWORD is required` — the launcher refuses
     to start an account-less slskd, because it would hold the port and never connect.
   - `slskd at <url> is disconnected from Soulseek and has stopped trying to reconnect` —
     slskd gives up for good once another client logs in with the same Soulseek
     account. It must be restarted by hand; this CLI cannot replace a process it
     does not own.

   All three come from the environment (`SLSKD_API_KEY`, `SLSKD_SLSK_USERNAME`,
   `SLSKD_SLSK_PASSWORD`). One Soulseek account supports one client: a second slskd
   logging in as the same user evicts the first.

## Workflow (per requested track)

For a whole album or EP, use the [Album / EP workflow](#album--ep-workflow) instead.

1. **Parse intent.** Extract artist + title. Determine the quality policy:
   - "lossless only" / "FLAC only" → `lossless-only`
   - "any quality" / "just get it" / "whatever" → `best-available`
   - otherwise → `lossless-first` (default)

2. **Search.** Returns `{ candidates: [...] }`, best-first, capped at the top **8**.
   Each candidate carries `{ username, filename, size, format, bitRate, reason }`.
   ```bash
   $SS search --query "Artist Title" --policy lossless-first > /tmp/ss.json
   jq '.candidates | length' /tmp/ss.json     # machine step: keep on JSON
   ```
   To eyeball the list, render TOON instead of dumping JSON into context:
   ```bash
   jq '.candidates' /tmp/ss.json | $SS toon
   ```
   A search usually takes 2–20s and at most about a minute, because slskd only hands
   over results once the search is finished; allow the command 3 minutes (that also
   covers slskd's first login). If it **exits with an error**, that is not "nothing
   found": search again once, then report the error.
   If `.candidates` is empty, the search did finish, with nothing usable:
   - `lossless-only`: tell the user no lossless copy was found; ask whether to retry as `lossless-first`.
   - otherwise: broaden once (drop featured artists, remove punctuation, try "title artist") and search again.

3. **Pick.** Take `candidates[0]`. Tell the user what you chose and why using its
   `.format`, `.bitRate`, and `.reason`. Keep the rest of the list for fallback.
   ```bash
   jq '.candidates[0]' /tmp/ss.json | $SS toon   # view the chosen candidate
   ```

4. **Download.** Pipe the chosen candidate straight in; keep the returned `transferId`.
   ```bash
   jq -c '.candidates[0] | {username, filename, size}' /tmp/ss.json | $SS download
   ```

5. **Monitor loop.** Poll every ~5–10s:
   ```bash
   $SS status --username "<username>" --transferId "<transferId>"
   ```
   - `.phase == "succeeded"` → done. Go to step 6.
   - `.phase == "failed"` → `$SS cancel --username <u> --transferId <id>`, then fall back.
   - `.phase == "in_progress"` but `.bytesTransferred` unchanged across ~6 consecutive
     polls (~60s) → treat as stalled: `cancel`, then fall back.
   - `.phase == "queued"` and still queued after ~90s with no progress → `cancel`, then fall back.
   - **Fallback:** move to the next candidate, `download` it, repeat the loop.
     Never retry the same `username` you just abandoned. Cap at 5 candidates total.

6. **Verify & report.** On success, report the file (it lands under `~/Music/soulseek/`),
   its format/bitrate, and how many fallbacks it took. If all candidates are
   exhausted without success, report failure clearly and list what was tried.

## Album / EP workflow

Use this when the user asks for an album or EP ("get me the album X", "grab the
Y EP in FLAC"). Same policies as single tracks; the unit is a whole **folder** on
one peer instead of one file.

1. **Parse intent.** Extract artist + album/EP title and the quality policy (as above).
   Lossless here means 16-bit/44.1–48kHz FLAC; the ranker deliberately penalizes
   24-bit hi-res folders (several times the size for no audible gain in this
   library), but still prefers them over lossy copies.

2. **Search.** Results are grouped by `(username, folder)` and ranked as album
   candidates, best-first, capped at **8**. Each candidate carries
   `{ username, folder, fileCount, audioCount, format, totalSize, reason, files }`.
   `files` is the full download list: the audio plus cover art and `.cue`/`.log`
   (other clutter such as `.nfo`/`.m3u` is skipped). Multi-disc `CD1`/`Disc 2`
   subfolders are folded into their album folder.
   ```bash
   $SS album-search --artist "Artist" --album "Album" --policy lossless-first > /tmp/ssa.json
   jq '.candidates | length' /tmp/ssa.json
   jq '[.candidates[] | del(.files)]' /tmp/ssa.json | $SS toon   # view without the file lists
   ```
   `.reason` explains the rank: format, lossless share (`10/10 lossless`),
   completeness (`10 tracks (complete)` or `7/10 tracks`, relative to the
   fullest matching folder), bit depth / hi-res, whether the folder name matches
   the album, free slot, queue, and extras (`+cover, cue, log`). Folders that are
   mostly fake lossless are dropped, as with single tracks.
   Timing and errors are as for `search` above: an error is not an empty result.
   If `.candidates` is empty, broaden once (drop "Deluxe"/"Remastered"/year,
   punctuation, or try just the album title with the artist) and search again.

3. **Pick.** Take `candidates[0]`. Tell the user the folder, format, track count
   and size you chose and why. Keep the rest for fallback.

4. **Download.** Pipe the whole candidate (it carries `files`) into `album-download`;
   every file is enqueued as one download attempt:
   ```bash
   jq -c '.candidates[0]' /tmp/ssa.json | $SS album-download
   # -> { username, folder, directory, enqueued, registered, failures }
   ```
   `directory` is the local folder of this attempt, under slskd's downloads
   directory: `<album folder> [<8-digit id>]`. Every attempt gets a new one, so two
   peers' copies never mix, nor do they mix with a folder that was already there.
   `failures` lists rejected extras (cover/cue/log); mention them, nothing more.
   If the command exits with an error (peer offline, a track rejected), nothing is
   left queued: fall back. The exception is an error that mentions slskd 0.26.0 —
   another peer won't help if slskd is too old, so stop and report it.

5. **Monitor loop.** Poll every ~10s with the candidate's `username` and `folder`:
   ```bash
   $SS album-status --username "<username>" --folder "<folder>"
   # -> { directory, phase, total, succeeded, failed, inProgress, queued, size, bytesTransferred, percentComplete, averageSpeed, failedFiles }
   ```
   - `phase == "succeeded"` → done (every file arrived). Go to step 6.
   - `phase == "partial"` → everything finished but some files failed. If only
     extras (cover/cue/log) failed, accept it and say so; if tracks failed,
     `album-cancel` and fall back.
   - `phase == "failed"` → `album-cancel`, then fall back.
   - `phase == "in_progress"` but `bytesTransferred` unchanged across ~9 polls
     (~90s) → stalled: `album-cancel`, then fall back.
   - `phase == "queued"` with no progress after ~2 minutes → `album-cancel`, then fall back.
   ```bash
   $SS album-cancel --username "<username>" --folder "<folder>"   # -> { cancelled: n, leftovers: [directory] }
   ```
   `album-cancel` cancels and removes the folder's unfinished transfers. It never
   deletes files: tracks that already finished stay in the abandoned attempt's own
   folder, listed in `leftovers`. Keep that list for the report, and do not delete
   those folders yourself unless the user asks.
   - **Fallback:** move to the next folder candidate (skip any from the `username`
     you just abandoned), `album-download` it, repeat the loop. Cap at **3** folder
     candidates total — albums are big, so don't churn through the whole list.

6. **Verify & report.** On success, report the album folder
   (`~/Music/soulseek/<directory>`, with `directory` from `album-status`), format, track count, total size, and how many fallbacks it
   took. If you had to settle for an incomplete folder, mixed formats, hi-res or a
   lossy copy, say so explicitly. Name any `leftovers` folders from abandoned
   attempts as incomplete copies the user can delete. If all 3 candidates fail, list what was tried.

## Guardrails

- Download only what the user asked for. Whole albums/EPs are fine when the user asks for an
  album or EP — use the album workflow. Never grab a discography or several albums unless asked.
- Honor `lossless-only` as a hard requirement — never silently substitute a lossy file.
- If you had to settle for lower quality than requested, say so explicitly.
- Don't retry a peer that just failed/stalled.
- `search` already drops fake-lossless files (a "FLAC" whose implied bitrate is below
  the sanity floor) and notes suspicious ones in `.reason` (e.g. "suspiciously low,
  penalized") — trust that; don't second-guess a candidate the ranker already vetted.
