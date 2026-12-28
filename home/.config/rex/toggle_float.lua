local LABEL = "float"
local SHELL = "com.superlogical.terminal.shell"
local BOUNDS = { 0.1, 0.1, 0.8, 0.8 }

local function active_window(view)
	for _, window in ipairs(view.windows or {}) do
		if window.window_id == view.active_window_id then
			return window
		end
	end
end

local function float_layer(window)
	for _, layer in ipairs(window.layers or {}) do
		if layer.kind == "floating" then
			for _, block in ipairs(layer.blocks or {}) do
				if block.label == LABEL then
					return layer
				end
			end
		end
	end
end

rex.action({
	name = "toggle_float",
	title = "Toggle floating pane",
	run = function(ctx)
		local session_id = ctx.session_id
		local view = assert(rex.session.view({ session_id = session_id }))
		local window = assert(active_window(view), "no active window")

		local layer = float_layer(window)
		if layer then
			return assert(rex.session.close_layer({
				session_id = session_id,
				layer_id = layer.layer_id,
			}))
		end

		return assert(rex.session.new_layer({
			session_id = session_id,
			bounds = BOUNDS,
			focus = true,
			layout = {
				block = {
					flavor = SHELL,
					label = LABEL,
					options = { exit = { on_completion = true } },
				},
			},
		}))
	end,
})

rex.bind("ctrl+s>shift+8", "toggle_float")
