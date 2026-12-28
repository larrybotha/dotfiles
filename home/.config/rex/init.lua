-- Migrated terminal configuration
local tmuxish = require("tmuxish")

-- tmux
rex.action(tmuxish.session_last)
rex.action(tmuxish.toggle_float)

rex.bind("ctrl+s>-", "pane.split", { direction = "down" })
rex.bind("ctrl+s>shift+\\", "pane.split", { direction = "right" })
rex.bind("ctrl+s>x", "pane.close")
rex.bind("ctrl+s>z", "pane.zoom")
rex.bind("ctrl+s>[", "pane.copy_mode.enter")
rex.bind("ctrl+s>ctrl+s", "pane.send_key", { key = "ctrl+s" })

rex.bind("ctrl+s>c", "client.tab.new")
rex.bind("ctrl+s>n", "client.tab.next")
rex.bind("ctrl+s>p", "client.tab.previous")
rex.bind("ctrl+s>r", "client.config.reload")
rex.bind("ctrl+s>s", "session.switch")
rex.bind("ctrl+s>shift+8", tmuxish.toggle_float.name)
rex.bind("ctrl+s>shift+l", tmuxish.session_last.name)

--rex.bind("ctrl+j", "pane.focus", { direction = "down" })
--rex.bind("ctrl+k", "pane.focus", { direction = "up" })
--rex.bind("ctrl+l", "pane.focus", { direction = "right" })
--rex.bind("ctrl+h", "pane.focus", { direction = "left" })

-- Vim-style pane navigation and repeatable resize
require("vim_nav")
