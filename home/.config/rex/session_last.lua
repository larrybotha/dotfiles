rex.action({
	name = "session_last",
	title = "Last Session",
	run = function(ctx)
		assert(ctx.client_id and ctx.session_id)

		local r, err = rex.call("focus_history.reverse", { not_session_id = ctx.session_id })

		if err then
			error(err, 0)
		end

		if not (r and r.reversed and r.session_id) then
			return { changed = false }
		end

		rex.client.queue("session.select", { session_id = r.session_id, window_id = r.window_id })

		return {
			changed = true,
			session_id = r.session_id,
			window_id = r.window_id,
			block_id = r.block_id,
		}
	end,
})

rex.bind("ctrl+s>shift+l", "session_last")

return {}
