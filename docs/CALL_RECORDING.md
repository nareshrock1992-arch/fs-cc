# Call recording and playback (M5)

Admins turn recording on per queue. Callers can hear a short notice first. Admins and
the supervisors assigned to the queue play recordings in Call History; admins can also
download them and put them on legal hold. Old recordings are deleted every night.
Every listen, download, hold, setting change and clean-up is in the Activity Log.

Brief and API contract: `FS-ENGINEERING/feature-briefs/m5-call-recording.md`.

## How it works

| Part | Where |
|---|---|
| Queue setting `recordingEnabled` (default off), notice text / file | `queues` columns (migration 024), Queues API |
| FreeSWITCH writes the file | `record-template` = `$${recordings_dir}/cc/${uuid}.wav` in `callcenter.conf.xml` (portal export) |
| Notice before the queue | `freeswitch/scripts/cc_consent.lua`, reads `<CC_HOURS_DIR>/<queue>.rec` |
| Recording row (size, length, sha256) | backend, after hang-up and on `RECORD_STOP` (`services/recordingService.js`) |
| Play / download / hold / keep period / supervisor queues | `/api/recordings/*`, `/api/settings/recording`, `/api/users/:id/queues` |
| Nightly clean-up | in the backend, after 02:00 server local time (`services/recordingCleanup.js`) |
| Notice for moved callers | `cc_hours.lua` (closed → other queue) and `cc_overflow.lua` ("queue" action) run `cc_consent.lua <target> moved`; system setting `recording_notice_on_move` (default on) |

- With the switch **off**, the queue's exported XML is exactly as before (a manual
  "Record calls to" template keeps working). With the switch **on**, the portal template
  replaces the manual one.
- Format: WAV, 8 kHz mono, both voices in one file, about 1 MB per talk minute.
- The file path is only ever taken from the database and checked to stay inside
  `FS_RECORDING_DIR/cc` (no `..`, no symlinks, regular `.wav` only). It is never sent to
  the browser.

## Setup (owner steps)

1. **Recordings folder for the portal.** Set `FS_RECORDING_DIR` in the backend `.env` to
   FreeSWITCH's recordings folder as the portal server sees it (lab:
   `/opt/freeswitch/var/lib/freeswitch/recordings`). In Docker this folder must be mounted
   into the backend container (next release batch, fs-cp). Restart the backend.
2. **Create `<recordings_dir>/cc` before turning recording on.** FreeSWITCH does not create
   it, and a missing folder makes the recording fail silently. It must be writable by the
   FreeSWITCH user (it writes the files) and readable + writable by the backend user (it
   reads them and the nightly clean-up deletes them). Example for the lab (run by the owner,
   adjust the users/group to the server):

   ```sh
   sudo install -d -m 2770 -o freeswitch -g freeswitch /opt/freeswitch/var/lib/freeswitch/recordings/cc
   sudo usermod -aG freeswitch <backend user>      # then restart the backend
   ```

   Files FreeSWITCH writes must be group-readable/deletable (group-writable folder, setgid
   bit so new files keep the group). Check once: `ls -l <recordings_dir>/cc` after a test call.
3. **Notice files.** `CC_HOURS_DIR` must be set (already used by business hours). Typed
   notices need `PIPER_URL` (already used by queue announcements). A recorded notice is a
   file in `<sounds_dir>/cc/` on the FreeSWITCH server, e.g. `recording_notice.wav`.
4. **Dialplan, once per queue extension** — after `cc_hours.lua`, before `answer` / `callcenter`,
   with `cc_overflow.lua` right after `callcenter`:

   ```xml
   <action application="lua"        data="cc_hours.lua support@default"/>
   <action application="lua"        data="cc_consent.lua support@default"/>
   <action application="answer"/>
   <action application="callcenter" data="support@default"/>
   <action application="lua"        data="cc_overflow.lua support@default"/>
   ```

   Copy `cc_consent.lua`, `cc_hours.lua` and `cc_overflow.lua` from `freeswitch/scripts/`
   to FreeSWITCH's scripts folder (all three must be the same version). `cc_hours.lua` only
   changed in the "closed → other queue" branch; the functions fs-enrs loads from it
   (library mode) are unchanged.

   **Callers moved into a recording queue** (closed hours → other queue, nobody answered →
   other queue) hear the TARGET queue's notice before they enter it, once per call: if the
   caller already heard a notice on this call, it is not played again. Admin switch on the
   Call recording page: "Also play the notice when a caller is moved here …" (default on;
   stored as `recording_notice_on_move`, written as `on_move=1|0` into each `.rec` file).
   Any error there = the caller still goes into the other queue.
5. **Turn it on:** Queues → the queue → recording on (+ notice) → Save → "Apply to
   FreeSWITCH". This reloads the queue in FreeSWITCH (live-call configuration: needs the
   owner's OK on the lab; a queue with callers waiting is reloaded on a later export).
6. **Supervisors:** Users → supervisor → queues whose recordings they may play.
7. **Keep period:** Settings → recordings: 1–3650 days (default 90) or keep forever.
8. **Prove it once on the lab:** make one queue call, answer, talk, hang up. Check that
   `<FS_RECORDING_DIR>/cc/<uuid>.wav` exists and a play button shows in Call History.
   The backend looks for the caller channel uuid first and the queue member uuid second,
   so either file name works; which one FreeSWITCH uses is still to be confirmed.

## Kill switches

| What | How | Effect |
|---|---|---|
| Notice | FreeSWITCH global `CC_CONSENT_ENFORCE=false` | no notice, calls go straight to the queue (next call, no reload) |
| Recording of a queue | switch off + Apply to FreeSWITCH | no new files; old recordings stay playable |
| Everything in the portal | unset `FS_RECORDING_DIR`, restart | no rows, no playing, no clean-up (files stay) |

`cc_consent.lua` fails open: no file, bad file, missing sound or any error = the call goes
on to the queue with no delay. It never logs caller numbers.

## Access

| User | Play | Download | Legal hold | Settings / supervisor queues |
|---|---|---|---|---|
| Admin | all queues | yes | yes | yes |
| Supervisor | assigned queues only | no | no | no |
| Agent token | refused (403, as for every staff API) | | | |

Not allowed and not found both answer **404**. A recording can be played only after the
call has ended.

**Play tickets.** `<audio>` cannot send the sign-in token, so the page first asks
`POST /api/recordings/<call>/ticket` and plays the returned `url`. A stream ticket must be
first used within 60 s; it then stays valid for the listen window (recording length + 10
minutes, at most 4 hours) for Range requests (seeking) on that call and user. Access is
checked again on every request. `RECORDING_PLAYED` is logged once per ticket. Download
tickets are single-use, 60 s, admins only; the answer carries `X-Content-SHA256`.
Tickets live in the memory of one backend (same as the phone relay tickets). Tickets are
blanked in the server's request log (`?t=[redacted]`).

## Clean-up

Checks every hour, runs once per day after **02:00 server local time** — the time zone of the
backend process (`TZ`), not the business time zone. Docker containers usually run in UTC, so
there it is 02:00 UTC unless `TZ` is set for the backend. `GET /api/settings/recording`
returns `serverTimeZone` and the settings page shows it. A PostgreSQL advisory lock
(key 7842924) makes sure only one backend runs it; if the lock cannot be given back, that
database connection is closed instead of being reused. Keep forever = nothing is deleted.
Legal hold = never deleted. Only regular `.wav` files inside `<FS_RECORDING_DIR>/cc` are
deleted; a file that is already gone marks the row deleted; an error on one file does not
stop the run. One `RECORDINGS_PURGED` Activity Log line per run (count and bytes); the last
run shows on the settings page.

**Recording turned off while calls are running.** A call that started while the switch was on
still writes `cc/<uuid>.wav` after the switch is turned off. The backend stores the row for
every known call whose file exists, whatever the switch says now, so such recordings can be
played and are cleaned up like the others.

## Storage

Where recordings are kept is a setting (CN-8, brief `FS-ENGINEERING/feature-briefs/cn8-recording-storage.md`).

| `RECORDING_STORAGE` | Meaning |
|---|---|
| `local` (default, also when unset) | `<FS_RECORDING_DIR>/cc` on the portal server's disk — exactly M5's behaviour |
| `s3` | reserved for shared storage (S3 / MinIO); **planned, not available yet** |
| anything else | an error line in the backend log at start; the backend still starts, calls are not affected, nothing is stored or played; playing answers "This recording cannot be played right now: the recording storage is not set up …" (503); System health "Recording storage" is red |

- All file work happens in one module, `backend/services/recordingStorage.js` (provider
  interface: `stat`, `openRead`, `sha256`, `remove`, `exists`, `isReadable`, `describe`).
  Recording service, API, clean-up and System health only use that interface; a source-scan
  test fails if any backend file other than `recordingStorage.js` hands a recording path to the
  file system. `recordingService.js` does not re-export the full-path helpers. The local provider keeps the M5
  path guard, opens files without following symlinks (`O_NOFOLLOW`) and serves Range requests
  from the one opened file.
- Each `call_recordings` row remembers its storage: columns `storage` (default `local`) and
  `object_key` (migration 025; for local rows `object_key` = `rel_path`). Playing and the
  clean-up ask the storage for the row's stored key (`object_key`, or `rel_path` for older rows
  without one). The local provider checks that key exactly like `rel_path` (`cc/<name>.wav`,
  resolved with realpath inside `<FS_RECORDING_DIR>/cc`, no symlinks); a bad key is refused
  (not played, not deleted). The clean-up only touches rows of the
  configured storage, and a row kept in another storage is never opened with this one, so a
  later switch does not break or delete old recordings.
- Files FreeSWITCH writes while the storage is **not** set up (unknown `RECORDING_STORAGE`) get no
  `call_recordings` row: they are not listed, not played and not cleaned up, and they stay on the
  disk in `<FS_RECORDING_DIR>/cc` until the storage is fixed. Rows are not created for them
  afterwards; remove such files by hand if they are not needed (watch the disk in System health).
- `GET /api/settings/recording` returns `storage: { name, configured, location }` (`location` is
  plain words, e.g. "this server's disk", never a path or secret). The Call recording page shows
  "Stored on: this server's disk (local)".

### Step 2 (S3) design notes

- The provider is chosen **per row** by `row.storage`, not only by the current setting: a row
  with `storage = 'local'` is read by the local provider, a row with `storage = 's3'` by the S3
  provider. Step 1 only has the local provider and answers 503 for rows of another storage.
- The S3 provider reads `object_key` only, and validates it (fixed prefix and file-name pattern,
  no `..`, no absolute keys) before any call; bucket and credentials come from env, never the row.
- After a switch to S3, local rows keep working: they are still played from the local disk and
  cleaned up by the local provider, as long as `FS_RECORDING_DIR` stays mounted. No copy or
  migration of old files is needed for the switch.

## System health

Row "Call recording": off when no queue records; red when queues record but
`FS_RECORDING_DIR` is not set or the recording storage is not set up; amber when
`<FS_RECORDING_DIR>/cc` cannot be read, a queue
records calls but has no notice ("Queue X records calls but callers are not told"), or a typed
notice has no sound file yet (needs `CC_HOURS_DIR` + voice service). Disk space of the
recordings folder was already checked.

Row "Recording storage": OK when the storage can be read ("This server's disk (local). The
recordings folder can be read."); off when `FS_RECORDING_DIR` is not set; amber when the folder
cannot be read; red when `RECORDING_STORAGE` names a storage this server does not have.
