-- Repeatable pane resizing.
--
-- Prefix + Ctrl-HJKL resizes by 5%; the same keys repeat without prefix for a
-- short window, like tmux `repeat-time 1000`.

local pane_utils = require("pane_utils")

local RESIZE_STEP = 5
-- Config actions have no rex.after timer; os.time gives a 1-2s window.
local RESIZE_REPEAT_SECONDS = 1
local resize_repeat_until = 0

local function arm_repeat()
	resize_repeat_until = os.time() + RESIZE_REPEAT_SECONDS
end

local function cancel()
	resize_repeat_until = 0
end

local function first_block(node)
	if not node then
		return nil
	end

	if node.block_id then
		return node.block_id
	end

	if node.split then
		return first_block(node.split.before) or first_block(node.split.after)
	end

	return nil
end

local function find_block_path(node, block_id, ancestors)
	if not node then
		return nil
	end

	if node.block_id == block_id then
		return ancestors
	end

	if not node.split then
		return nil
	end

	local before_path = {}

	for i, entry in ipairs(ancestors or {}) do
		before_path[i] = entry
	end

	before_path[#before_path + 1] = { side = "before" }
	local found = find_block_path(node.split.before, block_id, before_path)

	if found then
		return found
	end

	local after_path = {}

	for i, entry in ipairs(ancestors or {}) do
		after_path[i] = entry
	end

	after_path[#after_path + 1] = { side = "after" }
	return find_block_path(node.split.after, block_id, after_path)
end

local function resize_pane(direction)
	local view = rex.session.view({})

	if not view then
		return
	end

	local window = pane_utils.active_window(view)

	if not window then
		return
	end

	local layout

	for _, layer in ipairs(window.layers or {}) do
		if layer.kind == "tiled" and layer.layout then
			layout = layer.layout
			break
		end

		if not layout and layer.layout then
			layout = layer.layout
		end
	end

	local block_id = window.focused_block_id

	if not layout or not block_id then
		return
	end

	local path = find_block_path(layout, block_id, {})

	if not path then
		return
	end

	local want = (direction == "left" or direction == "right") and "horizontal" or "vertical"
	local split

	for i = #path, 1, -1 do
		local node = layout

		for j = 1, i - 1 do
			node = path[j].side == "before" and node.split.before or node.split.after
		end

		if node.split and node.split.direction == want then
			split = node.split
			break
		end
	end

	if not split then
		return
	end

	local before_id = first_block(split.before)
	local after_id = first_block(split.after)

	if not before_id or not after_id then
		return
	end

	local delta = (direction == "left" or direction == "up") and -(RESIZE_STEP / 100) or (RESIZE_STEP / 100)
	local ratio = math.max(0.01, math.min(0.99, split.ratio + delta))
	rex.session.resize_pane({
		direction = split.direction,
		before_block_id = before_id,
		after_block_id = after_id,
		ratio = ratio,
	})
end

local function repeat_resize(direction)
	arm_repeat()
	resize_pane(direction)
end

local function try_repeat(direction)
	if os.time() > resize_repeat_until then
		return false
	end

	repeat_resize(direction)
	return true
end

return {
	action = {
		name = "pane_resize_repeat",
		title = "Resize Pane (Repeatable)",
		description = "Resize by 5%; repeat Ctrl-HJKL in any direction without prefix for one second.",
		args = { direction = "string" },
		run = function(_ctx, args)
			repeat_resize(args.direction)
		end,
	},
	try_repeat = try_repeat,
	cancel = cancel,
}
