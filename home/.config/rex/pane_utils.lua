-- Shared helpers for pane/window layout.

local M = {}

function M.active_window(view)
	for _, window in ipairs(view.windows or {}) do
		if window.window_id == view.active_window_id then
			return window
		end
	end

	return nil
end

return M
