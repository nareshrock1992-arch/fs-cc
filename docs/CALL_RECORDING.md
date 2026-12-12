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
| Nightly clean-up | in the backend, after 02:00 server time (`services/recordingCleanup.js`) |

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
   `/opt/freeswitch/var/lib/freeswitch/recordings`). The backend user must be able to read
   `<folder>/cc` and delete files in it. In Docker this folder must be mounted into the
   backend container (next release batch, fs-cp). Restart the backend.
2. **Notice files.** `CC_HOURS_DIR` must be set (already used by business hours). Typed
   notices need `PIPER_URL` (already used by queue announcements). A recorded notice is a
   file in `<sounds_dir>/cc/` on the FreeSWITCH server, e.g. `recording_notice.wav`.
3. **Dialplan, once per queue extension** — after `cc_hours.lua`, before `answer` / `callcenter`:

   ```xml
   <action application="lua"        data="cc_hours.lua support@default"/>
   <action application="lua"        data="cc_consent.lua support@default"/>
   <action application="answer"/>
   <action application="callcenter" data="support@default"/>
   ```

   Copy `freeswitch/scripts/cc_consent.lua` to FreeSWITCH's scripts folder. `cc_hours.lua`
   is not changed (fs-enrs also loads it).
4. **Turn it on:** Queues → the queue → recording on (+ notice) → Save → "Apply to
   FreeSWITCH". This reloads the queue in FreeSWITCH (live-call configuration: needs the
   owner's OK on the lab; a queue with callers waiting is reloaded on a later export).
5. **Supervisors:** Users → supervisor → queues whose recordings they may play.
6. **Keep period:** Settings → recordings: 1–3650 days (default 90) or keep forever.
7. **Prove it once on the lab:** make one queue call, answer, talk, hang up. Check that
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
Tickets live in the memory of one backend (same as the phone relay tickets).

## Clean-up

Checks every hour, runs once per day after 02:00 server time; a PostgreSQL advisory lock
(key 7842924) makes sure only one backend runs it. Keep forever = nothing is deleted.
Legal hold = never deleted. Only regular `.wav` files inside `<FS_RECORDING_DIR>/cc` are
deleted; a file that is already gone marks the row deleted; an error on one file does not
stop the run. One `RECORDINGS_PURGED` Activity Log line per run (count and bytes); the last
run shows on the settings page.

## System health

Row "Call recording": off when no queue records; red when queues record but
`FS_RECORDING_DIR` is not set; amber when `<FS_RECORDING_DIR>/cc` cannot be read or a typed
notice has no sound file yet (needs `CC_HOURS_DIR` + voice service). Disk space of the
recordings folder was already checked.
