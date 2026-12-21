-- Private embedded editor only. Never sourced by the user's normal Neovim.
local channel = ...
local api = vim.api
local buffer = api.nvim_get_current_buf()
local generation = 0
local pending
local flush_lines

vim.o.exrc = false
vim.o.modeline = false
vim.o.swapfile = false
vim.o.undofile = false
vim.o.backup = false
vim.o.writebackup = false
vim.o.shadafile = 'NONE'
vim.o.clipboard = ''
vim.o.mouse = ''
vim.o.termguicolors = true
vim.o.laststatus = 0
vim.o.showtabline = 0
vim.o.showmode = false
vim.o.showcmd = false
vim.o.ruler = false
vim.o.cmdheight = 1
vim.o.shortmess = 'filnxtToOFc'
vim.o.timeoutlen = 300
vim.o.ttimeoutlen = 10
vim.o.hlsearch = false
vim.o.incsearch = true
vim.o.background = 'dark'
vim.wo.number = false
vim.wo.relativenumber = false
vim.wo.signcolumn = 'no'
vim.wo.foldcolumn = '0'
vim.wo.wrap = true
vim.wo.linebreak = true
vim.wo.breakindent = true
vim.wo.fillchars = 'eob: '
vim.bo[buffer].buftype = 'nofile'
vim.bo[buffer].bufhidden = 'hide'
vim.bo[buffer].filetype = 'markdown'
api.nvim_buf_set_name(buffer, 'pi://prompt')
-- Transparent defaults let Pi's terminal/theme remain the background owner.
api.nvim_set_hl(0, 'Normal', { bg = 'NONE', fg = 'NONE' })
api.nvim_set_hl(0, 'EndOfBuffer', { bg = 'NONE', fg = 'NONE' })
api.nvim_set_hl(0, 'Visual', { reverse = true })

local function snapshot()
  if flush_lines then flush_lines() end
  return {
    lines = api.nvim_buf_get_lines(buffer, 0, -1, false),
    cursor = api.nvim_win_get_cursor(0),
    mode = api.nvim_get_mode().mode,
    generation = generation,
  }
end

local function replace(text, next_generation, reset_mode)
  local inserting = api.nvim_get_mode().mode:sub(1, 1) == 'i'
  if flush_lines then flush_lines() end
  generation = next_generation or generation
  local lines = vim.split(text, '\n', { plain = true })
  local undo = vim.bo[buffer].undolevels
  vim.bo[buffer].undolevels = -1
  api.nvim_buf_set_lines(buffer, 0, -1, false, lines)
  vim.bo[buffer].undolevels = undo
  if reset_mode then
    api.nvim_win_set_cursor(0, { 1, 0 })
    vim.cmd('startinsert')
  elseif inserting then
    api.nvim_win_set_cursor(0, { #lines, #(lines[#lines] or '') })
    vim.cmd('startinsert!')
  else
    api.nvim_win_set_cursor(0, { 1, 0 })
  end
end

-- Coalesce input-loop changes before copying/sending text. A printable burst
-- must not serialize an ever-growing full line once for every character.
local dirty
local lines_scheduled = false
flush_lines = function()
  if not dirty then return end
  local change = dirty
  dirty = nil
  vim.rpcnotify(channel, 'pi_input_lines', change.generation, change.first, change.old_last,
    api.nvim_buf_get_lines(buffer, change.first, change.new_last, false))
end
api.nvim_buf_attach(buffer, false, {
  on_lines = function(_, _, _, first, old_last, new_last)
    if dirty then
      dirty.old_last = dirty.old_last + math.max(0, old_last - dirty.new_last)
      dirty.new_last = math.max(dirty.new_last, old_last) + new_last - old_last
      dirty.first = math.min(dirty.first, first)
    else
      dirty = { first = first, old_last = old_last, new_last = new_last, generation = generation }
    end
    if not lines_scheduled then
      lines_scheduled = true
      vim.schedule(function()
        lines_scheduled = false
        flush_lines()
      end)
    end
  end,
})

api.nvim_create_autocmd({ 'CursorMoved', 'CursorMovedI', 'ModeChanged' }, {
  callback = function()
    if api.nvim_get_current_buf() == buffer then
      vim.rpcnotify(channel, 'pi_input_cursor', generation, api.nvim_win_get_cursor(0))
    end
  end,
})

api.nvim_create_autocmd('InsertEnter', {
  buffer = buffer,
  callback = function()
    -- Clear only the displayed message, retaining :messages for diagnostics.
    api.nvim_echo({}, false, {})
    vim.cmd('redraw')
  end,
})

local function send(follow_up)
  local state = snapshot()
  if state.mode:sub(1, 1) == 'c' then
    error('Finish or cancel the Neovim command/search before sending')
  end
  local text = table.concat(state.lines, '\n')
  if text:match('^%s*$') then return end
  replace('', generation, true)
  flush_lines()
  vim.rpcnotify(channel, 'pi_input_submit', text, follow_up)
end

_G.pi_input = {
  prepare = function(action)
    if type(action) ~= 'table' or type(action.id) ~= 'number' then
      error('Malformed Pi editor action')
    end
    local kinds = { replace = true, paste = true, snapshot = true, submit = true, apply = true }
    if not kinds[action.kind] then error('Unknown Pi editor action: ' .. tostring(action.kind)) end
    if pending then error('An editor action is already pending') end
    pending = action
  end,
}

-- A mapped sentinel is processed by Neovim's input loop, AFTER preceding keys.
-- RPC replies to nvim_input alone do not provide this ordering guarantee.
vim.keymap.set({ 'n', 'i', 'x', 's', 'o', 'c' }, '<F35>', function()
  local action = pending
  pending = nil
  if not action then return end
  local ok, result = pcall(function()
    if api.nvim_get_current_buf() ~= buffer then
      error('The managed prompt buffer is no longer active; restart nvim-input')
    end
    if action.kind == 'replace' then
      replace(action.text, action.generation)
    elseif action.kind == 'paste' then
      api.nvim_paste(action.text, false, -1)
    elseif action.kind == 'submit' then
      send(action.followUp == true)
    elseif action.kind == 'apply' then
      flush_lines()
      generation = action.generation
      api.nvim_buf_set_lines(buffer, 0, -1, false, action.lines)
      api.nvim_win_set_cursor(0, action.cursor)
    elseif action.kind ~= 'snapshot' then
      error('Unknown Pi editor action: ' .. tostring(action.kind))
    end
    return snapshot()
  end)
  vim.rpcnotify(channel, 'pi_input_result', action.id, ok, ok and result or tostring(result))
end, { silent = true, desc = 'Pi ordered editor action' })

api.nvim_create_user_command('PiSend', function() send(false) end, {})
-- Buffer-local, exact command-line alias: :w sends; searches, arguments and
-- other buffers retain native behavior. Keep buftype=nofile to prevent writes.
vim.cmd([[cnoreabbrev <buffer> <expr> w getcmdtype() == ':' && getcmdline() ==# 'w' ? 'PiSend' : 'w']])
api.nvim_create_user_command('PiFollowUp', function() send(true) end, {})
api.nvim_create_user_command('PiAbort', function()
  vim.rpcnotify(channel, 'pi_input_abort')
end, {})

api.nvim_create_autocmd({ 'BufEnter', 'WinNew' }, {
  callback = function()
    if api.nvim_get_current_buf() ~= buffer or #api.nvim_list_wins() > 1 then
      vim.rpcnotify(channel, 'pi_input_failure',
        'The inline editor supports one prompt buffer/window; standard Pi editor restored')
    end
  end,
})

-- Start in insert mode, so the user can type a prompt at once.
vim.cmd('startinsert')
return { buffer = buffer }
