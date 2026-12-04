-- Fixture test for mudimodem.get_radio and the flat-modem unwrap get_bands
-- shares with it (issue #10). No device, no ubus, no AT writes: oui.ubus is a
-- table of canned payloads in the two shapes this box has actually shown.
--
--   4.8     {modems={...}} and networks[].cell_info inline. No cell_info method.
--   4.10.4  flat modem, network info without cell_info, cell_info {bus,slot}
--           → signal[], sim status that may be wrapped, a bare record, or a
--           numeric string. Registration is SIM status 6, never RSRP.
--
-- Run: MM_PLUGIN=src/rpc/mudimodem lua5.1 test/backend-radio.test.lua

local EMPTY = {}
package.loaded["cjson"] = {
  empty_array = EMPTY,
  null = {},
  encode = function() return "" end,
  decode = function() error("cjson.decode is not stubbed") end,
}
package.loaded["oui.ubus"] = {
  call = function() error("ubus call before a fixture was installed") end,
}

local calls = {}
local function install(map)
  calls = {}
  package.loaded["oui.ubus"].call = function(obj, method, params)
    calls[#calls + 1] = { obj, method, params }
    local v = map[obj .. "\0" .. method]
    if type(v) == "function" then return v(params) end
    return v
  end
end

local function called(method)
  local n = 0
  for _, c in ipairs(calls) do
    if c[2] == method then n = n + 1 end
  end
  return n
end

local function call_args(method)
  for _, c in ipairs(calls) do
    if c[2] == method then return c[3] end
  end
end

local M = dofile(os.getenv("MM_PLUGIN") or "src/rpc/mudimodem")
assert(type(M.get_radio) == "function", "get_radio missing")

local function sim(slot, status, carrier, extra)
  local row = { slot = slot, status = status, carrier = carrier }
  if extra then
    for k, v in pairs(extra) do row[k] = v end
  end
  return row
end

-- ---- 4.8: wrapped modem, inline cell_info, no cell_info method ----
install({
  ["cellular.modem\0status"] = { modems = { { bus = "cpu", current_sim_slot = "1" } } },
  ["cellular.modem\0info"] = { modems = { {
    bus = "cpu", name = "RG650V-NA", type = 0,
    band = { LTE = { 2, 66 }, ["NR-NSA"] = { 71 }, ["NR-SA"] = { 71, 77 } },
  } } },
  ["cellular.sim\0info"] = { sims = { { slot = "1", mcc = "310", mnc = "260", iccid = "8901" } } },
  ["cellular.sim\0status"] = { sims = {
    sim("1", 6, "T-Mobile", { apn = "fast.t-mobile.com" }),
    sim("2", 0, nil),
  } },
  ["cellular.network\0info"] = { networks = {
    { slot = "1", bus = "cpu", cell_info = {
      id = "187461035", band = 71, mode = "NR5G-SA FDD", rsrp = "-101",
      tx_channel = "127490" } },
    { slot = "2", bus = "cpu", cell_info = { band = 66, mode = "LTE", rsrp = "-120" } },
  } },
  ["cellular.network\0status"] = { networks = {
    { slot = "1", status = 0 },
    { slot = "2", status = 2 },
  } },
  ["cellular.network\0cell_info"] = function()
    error("4.8 must not be asked for cell_info when network info already has it")
  end,
})

local r = M.get_radio({})
assert(r.registered == true, "4.8 status 6 is registered")
assert(tostring(r.modem.current_sim_slot) == "1", "4.8 slot from modems[1]")
assert(r.modem.name == "RG650V-NA", "4.8 modem name")
assert(r.sims[1].status == 6 and r.sims[1].carrier == "T-Mobile", "4.8 sim merge")
assert(r.sims[1].mcc == "310" and r.sims[1].iccid == "8901", "4.8 sim info merged onto status")
assert(r.sims[1].apn == "fast.t-mobile.com", "4.8 apn kept")
assert(r.sims[2].status == 0, "4.8 empty slot stays status 0")
assert(r.networks[1].cell_info.rsrp == "-101", "4.8 inline cell kept")
assert(r.networks[1].cell_info.id == "187461035", "4.8 cell id")
assert(r.networks[1].status == 0, "4.8 link status 0 (connected) must survive")
assert(r.networks[2].status == 2, "4.8 disconnected slot")
assert(called("cell_info") == 0, "4.8 must not call cell_info")

-- ---- 4.8 regression: searching SIM with an RSRP is NOT registered ----
install({
  ["cellular.modem\0status"] = { modems = { { bus = "cpu", current_sim_slot = "1" } } },
  ["cellular.modem\0info"] = { modems = { { bus = "cpu", type = 0 } } },
  ["cellular.sim\0info"] = { sims = {} },
  ["cellular.sim\0status"] = { sims = { sim("1", 5, "") } },
  ["cellular.network\0info"] = { networks = {
    { slot = "1", bus = "cpu", cell_info = { rsrp = "-101", band = 71, mode = "NR5G-SA" } },
  } },
  ["cellular.network\0status"] = { networks = {} },
})
r = M.get_radio({})
assert(r.registered == false, "RSRP must not count as registration when status is 5")
assert(r.networks[1].cell_info.rsrp == "-101", "the reading is still returned for the strip")

-- ---- 4.10.4: flat modem, cell_info split, string status, empty websocket-shaped info ----
local NET_410 = {
  bus = "cpu", slot = 1, network_type = 51, tac = "41", cell_id = "DF30C",
  signal = { {
    band = 71, earfcn = 126490, rsrp = -97, rsrq = -11, rssi = -70, sinr = 8,
    rsrp_level = 4,
  } },
}
install({
  ["cellular.modem\0status"] = { bus = "cpu", current_sim_slot = 1 },
  ["cellular.modem\0info"] = {
    bus = "cpu", name = "RG650V-NA", type = 0,
    band = { ["NR-SA"] = { 71, 77 } },
  },
  ["cellular.sim\0info"] = { sims = {
    { slot = 1, mcc = "310", mnc = "260", iccid = "8901" },
  } },
  -- status arrives as a numeric string, the way a later firmware may encode it
  ["cellular.sim\0status"] = { sims = {
    { slot = "1", status = "6", carrier = "T-Mobile" },
    { slot = "2", status = "0" },
  } },
  ["cellular.network\0info"] = { networks = {
    { slot = 1, bus = "cpu" },
    { slot = 2, bus = "cpu" },
  } },
  ["cellular.network\0status"] = { networks = {
    { slot = 1, status = 0 },
    { slot = 2, status = 2 },
  } },
  ["cellular.network\0cell_info"] = NET_410,
})
r = M.get_radio({})
assert(r.registered == true, "string status 6 is registered")
assert(r.sims[1].status == 6, "status coerced to a number, got " .. tostring(r.sims[1].status))
assert(r.sims[2].status == 0, "empty slot coerced")
assert(r.modem.current_sim_slot == 1, "flat modem slot")
assert(r.networks[1].cell_info.rsrp == -97, "cell_info signal[0].rsrp")
assert(r.networks[1].cell_info.id == "DF30C", "cell id comes from the parent, not signal[0]")
assert(r.networks[1].cell_info.tx_channel == 126490, "earfcn is tx_channel")
assert(r.networks[1].cell_info.band == 71, "band from signal[0]")
assert(r.networks[1].cell_info.mode == "51",
  "numeric network_type is stringified, not relabelled NR5G, got " .. tostring(r.networks[1].cell_info.mode))
assert(r.networks[1].status == 0, "link status merged onto the cell row")
assert(called("cell_info") == 1, "cell_info fetched once")
local args = call_args("cell_info")
assert(args.bus == "cpu", "cell_info bus")
assert(args.slot == 1, "cell_info slot is a number, got " .. tostring(args.slot))

-- Registered, but the 4.10 cell_info answer has an empty signal list.
-- That is still "registered" — the SIM status says so, and an empty signal
-- must not fall through to some other reading.
install({
  ["cellular.modem\0status"] = { bus = "cpu", current_sim_slot = 1 },
  ["cellular.modem\0info"] = { bus = "cpu", type = 0 },
  ["cellular.sim\0info"] = {},
  ["cellular.sim\0status"] = { sims = { { slot = 1, status = 6, carrier = "T-Mobile" } } },
  ["cellular.network\0info"] = { networks = { { slot = 1, bus = "cpu" } } },
  ["cellular.network\0status"] = {},
  ["cellular.network\0cell_info"] = { bus = "cpu", slot = 1, signal = {} },
})
r = M.get_radio({})
assert(r.registered == true, "status 6 with empty signal is registered")
assert(r.networks[1].cell_info == nil or r.networks[1].cell_info.rsrp == nil,
  "empty signal has no rsrp")

-- No SIM status at all, but a serving cell with RSRP. Not registered.
install({
  ["cellular.modem\0status"] = { bus = "cpu", current_sim_slot = 1 },
  ["cellular.modem\0info"] = { bus = "cpu" },
  ["cellular.sim\0info"] = {},
  ["cellular.sim\0status"] = {},
  ["cellular.network\0info"] = {},
  ["cellular.network\0status"] = {},
  ["cellular.network\0cell_info"] = NET_410,
})
r = M.get_radio({})
assert(r.registered == false, "RSRP alone is not registration")
assert(r.sims == EMPTY, "no sims encodes as an empty list, not an object")
assert(r.networks[1].cell_info.rsrp == -97, "cell still attached for the active slot")

-- Active slot is 2. Don't report slot 1's registration.
install({
  ["cellular.modem\0status"] = { bus = "cpu", current_sim_slot = 2 },
  ["cellular.modem\0info"] = { bus = "cpu", type = 0 },
  ["cellular.sim\0info"] = {},
  ["cellular.sim\0status"] = { sims = {
    { slot = 1, status = 6, carrier = "T-Mobile" },
    { slot = 2, status = 5, carrier = "AT&T" },
  } },
  ["cellular.network\0info"] = { networks = { { slot = 2, bus = "cpu" } } },
  ["cellular.network\0status"] = {},
  ["cellular.network\0cell_info"] = { signal = { { rsrp = -110, band = 66 } }, cell_id = "AAA" },
})
r = M.get_radio({})
assert(r.registered == false, "slot 2 is searching; slot 1's status 6 must not leak")
assert(call_args("cell_info").slot == 2, "cell_info follows the active slot")
assert(r.networks[1].cell_info.id == "AAA", "fetched cell lands on slot 2")

-- SIM status as one record, and as a slot-keyed dict — shapes `cellular.sim
-- status` might take if it stops wrapping `.sims` (not captured on hardware).
install({
  ["cellular.modem\0status"] = { current_sim_slot = "1", bus = "cpu" },
  ["cellular.modem\0info"] = { bus = "cpu", type = 0 },
  ["cellular.sim\0info"] = { slot = "1", mcc = "310", mnc = "260" },
  ["cellular.sim\0status"] = { slot = "1", status = "6", carrier = "T-Mobile" },
  ["cellular.network\0info"] = { slot = "1", bus = "cpu" },
  ["cellular.network\0status"] = { slot = "1", status = 0 },
  ["cellular.network\0cell_info"] = { signal = { { rsrp = "-90", band = 71, mode = "NR5G-SA" } } },
})
r = M.get_radio({})
assert(r.registered == true, "bare sim record registers")
assert(r.sims[1].mcc == "310" and r.sims[1].status == 6, "bare info and status merge")
assert(r.networks[1].cell_info.mode == "NR5G-SA", "string mode passes through")
assert(r.networks[1].status == 0, "bare network status")

install({
  ["cellular.modem\0status"] = { modems = { { bus = "cpu", current_sim_slot = "1" } } },
  ["cellular.modem\0info"] = {},
  ["cellular.sim\0info"] = {},
  ["cellular.sim\0status"] = { sims = { ["1"] = { status = 6, carrier = "T-Mobile" },
                                        ["2"] = { status = 0 } } },
  ["cellular.network\0info"] = { networks = { { slot = "1", bus = "cpu",
    cell_info = { rsrp = "-88", band = 41, mode = "NR5G-SA" } } } },
  ["cellular.network\0status"] = {},
})
r = M.get_radio({})
assert(r.registered == true, "slot-keyed sim dict")
assert(r.sims[1].slot == 1 and r.sims[1].status == 6, "dict key becomes slot")
assert(r.sims[2].status == 0, "second dict entry kept")
assert(called("cell_info") == 0, "inline cell still suppresses the extra call")

-- ---- get_bands reads a flat 4.10 modem the same way (slot + supported bands) ----
install({
  ["cellular.modem\0status"] = { bus = "cpu", current_sim_slot = 1 },
  ["cellular.modem\0info"] = {
    bus = "cpu", name = "RG650V-NA", type = 0,
    band = { LTE = { 2 }, ["NR-NSA"] = { 41 }, ["NR-SA"] = { 71, 77 } },
  },
  ["cellular.sim\0info"] = { sims = { { slot = 1, mcc = "310", mnc = "260" } } },
  ["modem.CPU.AT\0get_result_AT"] = function(params)
    if params.cmd == "AT+QSPN" and params.sub_id == 1 then
      return { data = '\r\n+QSPN: "T-Mobile","T-Mobile","",0,"310260"\r\n\r\nOK\r\n' }
    end
    return { data = "\r\nOK\r\n" }
  end,
})
local bands = M.get_bands({})
assert(bands.meta.slot == 1, "flat status supplies meta.slot, got " .. tostring(bands.meta.slot))
assert(bands.meta.plmn == "310260", "PLMN matched from the flat slot's SIM")
assert(bands.meta.plmn_matched == true, "plmn_matched")
assert(bands.supported.sa[1] == 71 and bands.supported.sa[2] == 77, "SA bands from the flat info")
assert(bands.meta.sub_id == 1, "sub_id")

-- Wrapped 4.8 modem still resolves through .modems[1] (the maintainer's 4.10.2
-- path, and every 4.8 unit).
install({
  ["cellular.modem\0status"] = { modems = { { bus = "cpu", current_sim_slot = "2" } } },
  ["cellular.modem\0info"] = { modems = { {
    bus = "cpu", type = 0, band = { ["NR-SA"] = { 41 } },
  } } },
  ["cellular.sim\0info"] = { sims = { { slot = "2", mcc = "310", mnc = "410" } } },
  ["modem.CPU.AT\0get_result_AT"] = function(params)
    if params.cmd == "AT+QSPN" then
      return { data = '\r\n+QSPN: "AT&T","AT&T","",0,"310410"\r\n\r\nOK\r\n' }
    end
    return { data = "\r\nOK\r\n" }
  end,
})
bands = M.get_bands({})
assert(tostring(bands.meta.slot) == "2", "wrapped modem slot")
assert(bands.meta.plmn == "310410", "wrapped modem PLMN")
assert(bands.supported.sa[1] == 41, "wrapped modem bands")

print("backend-radio OK")
