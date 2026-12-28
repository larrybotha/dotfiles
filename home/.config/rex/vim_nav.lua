-- Vim-style pane navigation.
--
-- Bare Ctrl-HJKL passes through to programs that use it (same passthrough set
-- as tmux.conf), otherwise moves pane focus. Repeat-resize keys are owned by
-- pane_resize and only consulted when the repeat window is active.

local pane_resize = require("pane_resize")

local TERMINAL = "com.superlogical.terminal"
local NAV_WRAP = false

local passthrough_programs = {
	["vim"] = true,
	["nvim"] = true,
	["fzf"] = true,
	["lazygit"] = true,
	["opencode"] = true,
	-- tmux is the inner dispatcher when present; it decides whether to send the
	-- key to an editor or move its own pane.
	["tmux"] = true,
}

local control_keys = {
	["ctrl+h"] = 8,
	["ctrl+j"] = 10,
	["ctrl+k"] = 11,
	["ctrl+l"] = 12,
}

local function basename(path)
	return path and path:match("([^/\\]+)$") or nil
end

local function should_passthrough(proc)
	local fg = proc and proc.foreground

	if not fg then
		return false
	end

	for _, value in pairs({ fg.name, basename(fg.argv0), basename(fg.script) }) do
		if passthrough_programs[value:lower()] then
			return true
		end
	end

	return false
end

return {
	action = {
		name = "vim_pane_nav",
		title = "Vim Pane Navigation",
		description = "Pass Ctrl-HJKL to vim-like programs; otherwise move pane focus.",
		args = { direction = "string", key = "string" },
		run = function(_ctx, args)
			local proc = rex.block.call(TERMINAL, "process", {})

			if should_passthrough(proc) then
				-- Passthrough consumers own the key; never let repeat-resize shadow them.
				pane_resize.cancel()
				local code = control_keys[args.key]

				if code then
					rex.block.call(TERMINAL, "write", { data = string.char(code) })
				end

				return
			end

			if pane_resize.try_repeat(args.direction) then
				return
			end

			rex.session.focus_direction({ direction = args.direction, wrap = NAV_WRAP })
		end,
	},
}
