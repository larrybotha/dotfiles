-- Programs where C-[hjkl] should pass through to the terminal instead of navigating.
-- These programs handle C-[hjkl] themselves (e.g. lazygit uses C-j/C-k for commit list).
-- The match is against the buffer name, so the program name must appear in the
-- term:// buffer path (e.g. term:///path/lazygit matches "lazygit").
local passthrough_programs = { "lazygit" }

local directions = {
	h = { pane = "left", vim = "Left" },
	j = { pane = "down", vim = "Down" },
	k = { pane = "up", vim = "Up" },
	l = { pane = "right", vim = "Right" },
}

local function is_passthrough(bufname)
	for _, name in ipairs(passthrough_programs) do
		if bufname:find(name, 1, true) then
			return true
		end
	end

	return false
end

--- Forward navigation to Rex when wincmd could not move.
---@param direction string Rex focus direction (left/right/up/down)
local function focus_rex_pane(direction)
	local block = vim.env.REX_BLOCK

	if not block or block == "" or (vim.env.TMUX or "") ~= "" then
		return
	end

	local ok, proc = pcall(vim.system, { "rex", "focus", direction, "-s", block }, { text = true })
	if ok then
		proc:wait()
	end
end

--- Navigate to an adjacent Neovim split, tmux pane, or Rex pane.
---@param key string Direction key (h/j/k/l)
local function navigate_or_passthrough(key)
	local direction = directions[key]

	return function()
		if is_passthrough(vim.api.nvim_buf_get_name(0)) then
			-- Send raw key to the terminal program via its pty channel.
			-- nvim_feedkeys doesn't reliably reach terminal programs from t-mode callbacks.
			local chan = vim.bo.channel
			if chan and chan > 0 then
				-- Ctrl+letter = ASCII(letter) - 96 (e.g. C-h = 104-96 = 8)
				vim.api.nvim_chan_send(chan, string.char(string.byte(key) - 96))
			end
			return
		end

		-- Exit terminal mode first so navigation lands in normal mode.
		if vim.api.nvim_get_mode().mode == "t" then
			vim.cmd("stopinsert")
		end

		local win = vim.api.nvim_get_current_win()
		vim.cmd("TmuxNavigate" .. direction.vim)

		if vim.api.nvim_get_current_win() == win then
			focus_rex_pane(direction.pane)
		end
	end
end

return {
	{
		"christoomey/vim-tmux-navigator",
		cmd = {
			"TmuxNavigateLeft",
			"TmuxNavigateDown",
			"TmuxNavigateUp",
			"TmuxNavigateRight",
			"TmuxNavigatePrevious",
			"TmuxNavigatorProcessList",
		},
		init = function()
			-- Prevent plugin from setting its own (conflicting) tnoremaps.
			-- The plugin's tnoremap sends <C-w>: to escape terminal mode, but in Neovim
			-- <C-w> in t-mode is handled by a built-in terminal command handler, not as a
			-- regular keymap. When a <tnoremap <expr>> returns <C-w> as a key code, Neovim
			-- may send it to the pty as raw byte 0x17 instead of processing it through the
			-- built-in handler. The shell then interprets C-w (delete word) / C-u (kill line),
			-- and the literal command text (e.g. "TmuxNavigateLeft") ends up typed at the
			-- prompt. This affects all Neovim terminal types (:terminal, snacks, toggleterm, etc.).
			vim.g.tmux_navigator_no_mappings = 1

			for key in pairs(directions) do
				vim.keymap.set({ "n", "t" }, "<C-" .. key .. ">", navigate_or_passthrough(key))
			end
			vim.keymap.set({ "n", "t" }, "<C-\\>", "<cmd>TmuxNavigatePrevious<cr>")
		end,
	},
}
