--[[
cc_consent.lua <queue name> [moved]  —  M5: "this call may be recorded" notice before a recording queue (fs-cc).

Put it AFTER cc_hours.lua and BEFORE answer / callcenter in each queue extension:
  <action application="lua"        data="cc_hours.lua support@default"/>
  <action application="lua"        data="cc_consent.lua support@default"/>
  <action application="answer"/>
  <action application="callcenter" data="support@default"/>

fs-cc (backend/services/recordingFileService.js) writes <hours folder>/<queue>.rec for every
active queue that records calls AND has a notice:
  version=1
  queue=<queue name>
  notice=<tts_<hash>.wav | <name>.wav>
  on_move=1|0     (missing = 1)
  end=1
Typed notices (tts_*.wav, made by Piper) are in <hours folder>/sounds/, recorded ones in
<sounds_dir>/cc/. The notice is played once per call; the call is answered first if needed
(then a short pause, so the first words are not cut off).

Moved callers: cc_hours.lua ("closed -> other queue") and cc_overflow.lua ("queue" action) run
  lua cc_consent.lua <target queue> moved
right before they put the caller into the other queue. With "moved", the notice is skipped when
the file says on_move=0 (admin switch "Also play the notice when a caller is moved here").

FAIL OPEN: no file, bad file, missing sound, hung-up caller or any error -> return silently,
the dialplan continues to the queue as before (no delay).

Globals (all optional):
  CC_CONSENT_ENFORCE=false   kill switch: the script does nothing (next call, no reload)
  cc_hours_dir               hours folder; if unset: <storage_dir>/cc-hours, then
                             /opt/freeswitch/var/lib/freeswitch/cc-hours (same as cc_hours.lua)
  sounds_dir                 recorded notices are read from <sounds_dir>/cc/

Channel variable: cc_consent_played=true once the notice was played (a second run returns).
Caller numbers are never logged.
]]

local DEFAULT_DIR = "/opt/freeswitch/var/lib/freeswitch/cc-hours"
local MAX_FILE_BYTES = 4096

-- Must match recordingFileName() in backend/services/recordingFileService.js.
function cc_consent_file_name(queue)
  return (string.gsub(tostring(queue or ""), "[^A-Za-z0-9_%.@%-]", "_")) .. ".rec"
end

function cc_consent_dirs(configured, storage)
  if configured ~= nil and configured ~= "" then return { configured } end
  local list = {}
  if storage ~= nil and storage ~= "" then list[#list + 1] = storage .. "/cc-hours" end
  list[#list + 1] = DEFAULT_DIR
  return list
end

-- Pure: parse a notice file. Returns the notice file name, nil, and whether moved callers
-- hear it too (on_move, default true); or nil and a reason.
function cc_consent_parse(text)
  if type(text) ~= "string" or text == "" then return nil, "no_file" end
  local kv, ended = {}, false
  for raw in string.gmatch(text .. "\n", "([^\n]*)\n") do
    local line = string.gsub(raw, "\r$", "")
    if line ~= "" then
      if ended then return nil, "malformed" end
      local k, v = string.match(line, "^([%a_]+)=(.*)$")
      if not k then return nil, "malformed" end
      if k == "end" then
        if v ~= "1" then return nil, "malformed" end
        ended = true
      else
        kv[k] = v
      end
    end
  end
  if kv.version ~= "1" then return nil, "bad_version" end
  if not ended then return nil, "no_end" end
  local n = kv.notice or ""
  if n == "" then return nil, "no_notice" end
  if #n > 64 or not string.match(n, "^[A-Za-z0-9_%-]+%.wav$") then return nil, "bad_notice" end
  return n, nil, kv.on_move ~= "0"
end

-- Pure: where the notice sound is (typed text in <hours folder>/sounds, recorded in <sounds_dir>/cc).
function cc_consent_sound_path(name, hours_dir, sounds_dir)
  if string.match(name, "^tts_") then return hours_dir .. "/sounds/" .. name end
  return (sounds_dir or "") .. "/cc/" .. name
end

local function log(level, queue, what)
  freeswitch.consoleLog(level, string.format("[cc_consent] queue=%s %s\n", tostring(queue), tostring(what)))
end

local function file_exists(p)
  local f = io.open(p, "rb")
  if f then f:close(); return true end
  return false
end

local function main()
  local queue = argv and argv[1] or ""
  local moved = argv and argv[2] == "moved"
  if freeswitch.getGlobalVariable("CC_CONSENT_ENFORCE") == "false" then return end
  if not session or not session:ready() then return end
  if session:getVariable("cc_consent_played") == "true" then return end
  if queue == "" then return end

  local text, dir = nil, nil
  local name = cc_consent_file_name(queue)
  for _, d in ipairs(cc_consent_dirs(freeswitch.getGlobalVariable("cc_hours_dir"),
                                     freeswitch.getGlobalVariable("storage_dir"))) do
    local f = io.open(d .. "/" .. name, "rb")
    if f then
      text = f:read(MAX_FILE_BYTES); f:close(); dir = d
      break
    end
  end
  local notice, why, on_move = cc_consent_parse(text)
  if not notice then
    if why ~= "no_file" then log("WARNING", queue, "notice=" .. why .. " (call continues)") end
    return
  end
  if moved and not on_move then log("INFO", queue, "moved_caller notice_off"); return end
  local file = cc_consent_sound_path(notice, dir, freeswitch.getGlobalVariable("sounds_dir"))
  if not file_exists(file) then log("WARNING", queue, "notice_sound_missing (call continues)"); return end
  if not session:answered() then
    session:answer()
    session:sleep(300)   -- media path settles, like cc_hours.lua
  end
  if not session:ready() then return end
  session:setVariable("cc_consent_played", "true")
  session:streamFile(file)
end

if freeswitch ~= nil and not CC_CONSENT_AS_LIBRARY then
  local ok, err = pcall(main)
  if not ok then
    pcall(log, "WARNING", argv and argv[1], "error " .. string.gsub(tostring(err), "[\r\n]", " "))
  end
end
