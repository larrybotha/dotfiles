-- Migrated terminal configuration

-- tmux
rex.bind("ctrl+s>shift+\\", "pane.split", { direction = "right" })
rex.bind("ctrl+s>-", "pane.split", { direction = "down" })
rex.bind("ctrl+s>c", "client.tab.new")
rex.bind("ctrl+s>r", "client.config.reload")
rex.bind("ctrl+s>ctrl+s", "pane.send_key", { key = "ctrl+s" })
rex.bind("ctrl+s>s", "session.switch")
rex.bind("ctrl+s>z", "pane.zoom")
rex.bind("ctrl+s>[", "pane.copy_mode.enter")
rex.bind("ctrl+s>x", "pane.close")
rex.bind("ctrl+s>n", "client.tab.next")
rex.bind("ctrl+s>p", "client.tab.previous")
require("session_last")
require("toggle_float")
