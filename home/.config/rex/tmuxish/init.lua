local dir = debug.getinfo(1, "S").source:gsub("^@", ""):match("^(.*)/")
package.path = package.path .. ";" .. dir .. "/?.lua"

local session_last = require("session_last")
local toggle_float = require("toggle_float")

return {
	session_last = session_last,
	toggle_float = toggle_float,
}
