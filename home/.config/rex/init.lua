-- Migrated terminal configuration
local tmuxish = require("tmuxish")
local pane_resize = require("pane_resize")
local vim_nav = require("vim_nav")

-- tmux
rex.action(tmuxish.session_last)
rex.action(tmuxish.toggle_float)
rex.action(pane_resize.action)
rex.action(vim_nav.action)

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

-- Vim-style pane navigation and repeatable resize
rex.bind("ctrl+h", "vim_pane_nav", { direction = "left", key = "ctrl+h" })
rex.bind("ctrl+j", "vim_pane_nav", { direction = "down", key = "ctrl+j" })
rex.bind("ctrl+k", "vim_pane_nav", { direction = "up", key = "ctrl+k" })
rex.bind("ctrl+l", "vim_pane_nav", { direction = "right", key = "ctrl+l" })
rex.bind("ctrl+s>ctrl+h", "pane_resize_repeat", { direction = "left" })
rex.bind("ctrl+s>ctrl+j", "pane_resize_repeat", { direction = "down" })
rex.bind("ctrl+s>ctrl+k", "pane_resize_repeat", { direction = "up" })
rex.bind("ctrl+s>ctrl+l", "pane_resize_repeat", { direction = "right" })
