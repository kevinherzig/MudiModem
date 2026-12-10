-- Isolation test for get_toggles / set_toggle (custom toggles, Config tab).
-- Run on the box (needs lua + lua-cjson):
--   lua test/backend-toggles.test.lua                       (installed plugin)
--   MM_PLUGIN=src/rpc/mudimodem lua test/backend-toggles.test.lua
--
-- Loads the plugin with ngx + oui.ubus stubbed and
-- points the toggles file, state dir and helper at a temp dir. The helper is a
-- fake that records its argv and answers "status" from a per-id state file.

local cjson = require "cjson"
local T = os.tmpname()
os.remove(T)
os.execute("mkdir -p " .. T .. "/state")
local FILE = T .. "/toggles.json"
local BIN = T .. "/fake-toggle"
local ARGS = T .. "/args.log"

-- Fake helper: `<id> status` prints the content of $T/<id>.st (default off);
-- `<id> on|off` appends "<id> <action>" to args.log.
local fb = assert(io.open(BIN, "w"))
fb:write("#!/bin/sh\n",
  'if [ "$2" = status ]; then cat "' .. T .. '/$1.st" 2>/dev/null || echo off; exit 0; fi\n',
  'echo "$1 $2" >> "' .. ARGS .. '"\n')
fb:close()
os.execute("chmod +x " .. BIN)

-- The plugin reads these through os.getenv on every call.
local env = { MUDIMODEM_TOGGLES_FILE = FILE, MUDIMODEM_TOGGLE_BIN = BIN,
              MUDIMODEM_TOGGLE_STATE = T .. "/state" }
local real_getenv = os.getenv
os.getenv = function(k) return env[k] or real_getenv(k) end

package.loaded["oui.ubus"] = { call = function() return nil, "unused" end }
ngx = {
  socket = { tcp = function()
    return { settimeout = function() end, connect = function() end }
  end },
  re = { match = function() end, gmatch = function() end, find = function() end },
  log = function() end, ERR = 0, WARN = 1, NOTICE = 2, INFO = 3,
  var = {}, req = {}, ctx = {}, say = function() end, print = function() end,
  exit = function() end, HTTP_OK = 200,
  timer = { at = function() end },
  config = { ngx_lua_version = 10025, subsystem = "http", debug = false },
  worker = { id = function() return 0 end, count = function() return 4 end },
  now = function() return os.time() end, time = function() return os.time() end,
}

local ok, M = pcall(dofile, real_getenv("MM_PLUGIN") or "/usr/lib/oui-httpd/rpc/mudimodem")
assert(ok, "backend failed to load: " .. tostring(M))
assert(type(M.get_toggles) == "function", "get_toggles missing")
assert(type(M.set_toggle) == "function", "set_toggle missing")

local function write(body)
  local f = assert(io.open(FILE, "w")); f:write(body); f:close()
end
local function read(p)
  local f = io.open(p, "r"); if not f then return nil end
  local s = f:read("*a"); f:close(); return s
end
local function sleep_for_spawn()
  -- set_toggle backgrounds the helper; give it a moment to write args.log.
  for _ = 1, 20 do
    if read(ARGS) then return end
    os.execute("sleep 0.1")
  end
end

-- 1. Missing file: not configured, no error, empty list.
local r = M.get_toggles({})
assert(r.configured == false, "missing file => configured false")
assert(r.error == nil, "missing file is not an error")
local s = M.set_toggle({ id = "xray", state = "on" })
assert(s.ok == false and s.error == "unknown toggle", "set on missing file: " .. tostring(s.error))

-- 2. Broken / invalid files are errors, never a partial list.
local bad = {
  ["not json"]          = "{\"toggles\":[",
  ["no array"]          = '{"nope":1}',
  ["bad id"]            = '{"toggles":[{"id":"a b","on":"x","off":"y"}]}',
  ["quote id"]          = '{"toggles":[{"id":"a\'b","on":"x","off":"y"}]}',
  ["long id"]           = '{"toggles":[{"id":"' .. string.rep("a", 33) .. '","on":"x","off":"y"}]}',
  ["dup id"]            = '{"toggles":[{"id":"a","on":"x","off":"y"},{"id":"a","on":"x","off":"y"}]}',
  ["no off"]            = '{"toggles":[{"id":"a","on":"x"}]}',
  ["empty on"]          = '{"toggles":[{"id":"a","on":" ","off":"y"}]}',
  ["status not string"] = '{"toggles":[{"id":"a","on":"x","off":"y","status":5}]}',
  ["multiline"]         = '{"toggles":[{"id":"a","on":"x\\nrm -rf /","off":"y"}]}',
  ["detail not string"] = '{"toggles":[{"id":"a","on":"x","off":"y","detail":5}]}',
  ["multiline detail"]  = '{"toggles":[{"id":"a","on":"x","off":"y","detail":"x\\nrm -rf /"}]}',
  ["too many"]          = '{"toggles":[' .. string.rep('{"id":"a","on":"x","off":"y"},', 8)
                            .. '{"id":"z","on":"x","off":"y"}]}',
}
for name, body in pairs(bad) do
  write(body)
  local g = M.get_toggles({})
  assert(g.configured == true, name .. ": configured true")
  assert(type(g.error) == "string" and g.error:find("toggles.json:", 1, true), name .. ": error expected")
  assert(g.toggles == cjson.empty_array, name .. ": no toggles on a broken file (encodes as [])")
  local st = M.set_toggle({ id = "a", state = "on" })
  assert(st.ok == false, name .. ": set_toggle must refuse")
end
assert(read(ARGS) == nil, "helper must never run for a broken file")

-- 3. Valid file: names, states, commands never returned.
write([[{"toggles":[
  {"id":"xray","name":"Xray tunnel","on":"/usr/sbin/xray-on","off":"/usr/sbin/xray-off",
   "status":"ip link show tun0","timeout":30},
  {"id":"plain","on":"true","off":"true"}
]}]])
local f = assert(io.open(T .. "/xray.st", "w")); f:write("on\n"); f:close()
r = M.get_toggles({})
assert(r.configured == true and r.error == nil, "valid file")
assert(#r.toggles == 2, "two toggles")
assert(r.toggles[1].id == "xray" and r.toggles[1].name == "Xray tunnel", "name kept")
assert(r.toggles[1].state == "on", "status from helper: " .. tostring(r.toggles[1].state))
assert(r.toggles[2].name == "plain", "name defaults to id")
assert(r.toggles[2].state == "unknown", "no status command => unknown")
local cjson = require "cjson"
local enc = cjson.encode(r)
assert(not enc:find("xray%-on") and not enc:find("ip link"), "commands must not be returned")

-- 4. set_toggle argument validation.
for _, a in ipairs({
  { id = "xray", state = "toggle" }, { id = "xray" }, { id = "x y", state = "on" },
  { id = "x;reboot", state = "on" }, { id = 5, state = "on" }, { id = "nope", state = "on" },
}) do
  local st = M.set_toggle(a)
  assert(st.ok == false and st.error, "must refuse " .. cjson.encode(a))
end
assert(read(ARGS) == nil, "helper must not run for refused calls")

-- 5. Busy lock refuses and reports switching.
os.execute("mkdir -p " .. T .. "/state/xray.lock.d")
r = M.get_toggles({})
assert(r.toggles[1].busy == true and r.toggles[1].state == "switching", "lock => switching")
local st = M.set_toggle({ id = "xray", state = "off" })
assert(st.ok == false and st.error == "already switching", "busy => refused")
os.execute("rmdir " .. T .. "/state/xray.lock.d")

-- 6. A valid call clears the old result and launches the helper with id + state.
f = assert(io.open(T .. "/state/xray.json", "w"))
f:write('{"ok":false,"action":"on","rc":1,"timed_out":false,"finished_at":1,"output":"old"}')
f:close()
r = M.get_toggles({})
assert(r.toggles[1].last and r.toggles[1].last.ok == false and r.toggles[1].last.output == "old",
  "last result exposed")
st = M.set_toggle({ id = "xray", state = "off" })
assert(st.ok == true and st.started == true, "valid set_toggle starts")
assert(read(T .. "/state/xray.json") == nil, "stale result removed before launch")
sleep_for_spawn()
assert((read(ARGS) or ""):find("xray off", 1, true), "helper got 'xray off', got: " .. tostring(read(ARGS)))

-- 7. Optional detail: read from <state>/<id>.detail, only while on, a stale or
--    missing file starts a detached "<id> detail" refresh; the command is never
--    returned and get_toggles never waits for it.
write([[{"toggles":[
  {"id":"xray","on":"/usr/sbin/xray-on","off":"/usr/sbin/xray-off",
   "status":"ip link show tun0","detail":"curl -s https://ifconfig.me"},
  {"id":"plain","on":"true","off":"true"}
]}]])
local DET = T .. "/state/xray.detail"
local function put_detail(age, text)
  local fd = assert(io.open(DET, "w")); fd:write((os.time() - age) .. " " .. text .. "\n"); fd:close()
end
local function spawned_detail()
  for _ = 1, 20 do
    if (read(ARGS) or ""):find("xray detail", 1, true) then return true end
    os.execute("sleep 0.1")
  end
  return false
end
os.remove(ARGS)
put_detail(5, "198.51.100.4")
r = M.get_toggles({})
assert(r.toggles[1].detail == "198.51.100.4", "fresh detail returned: " .. tostring(r.toggles[1].detail))
assert(r.toggles[2].detail == cjson.null, "entry without detail => null")
assert(r.toggles[1].has_detail == true and r.toggles[2].has_detail == false,
  "has_detail flags which entries the page re-polls")
assert(not cjson.encode(r):find("ifconfig", 1, true), "detail command must not be returned")
os.execute("sleep 1")
assert(not (read(ARGS) or ""):find("detail", 1, true), "fresh detail must not start a refresh")

put_detail(120, "198.51.100.4")
r = M.get_toggles({})
assert(r.toggles[1].detail == "198.51.100.4", "stale detail still shown while refreshing")
assert(spawned_detail(), "stale detail must start a refresh, got: " .. tostring(read(ARGS)))

os.remove(ARGS); os.remove(DET)
r = M.get_toggles({})
assert(r.toggles[1].detail == cjson.null, "no file yet => null")
assert(spawned_detail(), "missing detail must start a refresh")

os.remove(ARGS)
put_detail(0, "")
r = M.get_toggles({})
assert(r.toggles[1].detail == cjson.null, "empty text => null")

put_detail(0, "a\7b")
r = M.get_toggles({})
assert(r.toggles[1].detail == "ab", "control chars stripped: " .. tostring(r.toggles[1].detail))

os.remove(ARGS)
f = assert(io.open(T .. "/xray.st", "w")); f:write("off\n"); f:close()
put_detail(120, "198.51.100.4")
r = M.get_toggles({})
assert(r.toggles[1].state == "off" and r.toggles[1].detail == cjson.null, "off => no detail")
os.execute("sleep 1")
assert(not (read(ARGS) or ""):find("detail", 1, true), "off must not start a refresh")

os.execute("mkdir -p " .. T .. "/state/xray.lock.d")
r = M.get_toggles({})
assert(r.toggles[1].state == "switching" and r.toggles[1].detail == cjson.null, "switching => no detail")
os.execute("rmdir " .. T .. "/state/xray.lock.d")

os.execute("rm -rf " .. T)
print("backend-toggles OK")
