// The mod's pure helpers
import { expect, test } from 'claude-code/testing'
import { parseCapabilities, mergePolicy, DEFAULT_POLICY, commandRefusal, effortRefusal, cacheTtlOf, HOUR_CACHE_MS, SHORT_CACHE_MS, parseSlash, cap, normalizeBlocks, isAttended, settingSaid, settingRefused, colorless, took, photoNotes, photoFileName, newestThatFit } from '../hooks/lib.js'
import { summarizeInput, messageRows } from '../hooks/rows.js'

test('capabilities: default, all, additions and exact lists', async () => {
  expect([...parseCapabilities('')].sort()).toEqual(['approve', 'chat', 'core', 'inspect', 'message', 'notify', 'upkeep'])
  expect([...parseCapabilities('default')].sort()).toEqual(['approve', 'chat', 'core', 'inspect', 'message', 'notify', 'upkeep'])
  expect(parseCapabilities('all').has('exec')).toBe(true)
  const plus = parseCapabilities('+files,+exec,-message')
  expect(plus.has('files')).toBe(true)
  expect(plus.has('exec')).toBe(true)
  expect(plus.has('message')).toBe(false)
  expect(plus.has('chat')).toBe(true)
  expect([...parseCapabilities('inspect chat')].sort()).toEqual(['chat', 'core', 'inspect'])
})

test('policy: merged, unknown keys dropped, bad values reset', async () => {
  // (tools and commands are none of a server's to add: dropped like anything else the mod does not know)
  const p = mergePolicy(DEFAULT_POLICY, { approvals: 'remote', bogus: 1, tools: [{ name: 'run_this' }], commands: [{ name: 'now' }], maxField: 5, questions: 'sometimes', stream: true })
  expect(p.approvals).toBe('remote')
  expect(p.questions).toBe('local')
  expect(p.maxField).toBe(200)
  expect(p.stream).toBe(true)
  expect((p as Record<string, unknown>).bogus).toBeUndefined()
  expect((p as Record<string, unknown>).tools).toBeUndefined()
  expect((p as Record<string, unknown>).commands).toBeUndefined()
})

test('slash commands: parsed, and panel commands refused', async () => {
  expect(parseSlash('/model sonnet')).toEqual({ command: 'model', args: 'sonnet' })
  expect(parseSlash('hello')).toBe(null)
  expect(commandRefusal('context', '', undefined)).toBe('')
  expect(commandRefusal('model', 'sonnet', undefined)).toBe('')
  expect(commandRefusal('model', '', { name: 'model', source: 'builtin' })).toMatch(/opens a picker/)
  expect(commandRefusal('status', '', { name: 'status', source: 'builtin' })).toMatch(/opens a panel/)
  expect(commandRefusal('my-skill', '', { name: 'my-skill', source: 'plugin' })).toBe('')
  expect(commandRefusal('nope', '', undefined)).toMatch(/no \/nope command/)
})

test("a change of effort a terminal would stop to ask about: after a reply, while its cache is warm, to another level, and not answered there since", async () => {
  const at = 1_000_000
  const asks = (more: any) => effortRefusal({ level: 'max', current: 'high', lastReplyAt: at, ttlMs: HOUR_CACHE_MS, setSinceReply: false, now: at + 1000, ...more })
  expect(asks({})).toMatch(/^mid-conversation, Claude Code asks about it in the terminal first, .* or here in 60 minutes, /)
  // (no reply in this process yet; the cache gone cold, an hour on or five minutes on; the level it has; one answered there)
  expect(asks({ lastReplyAt: 0 })).toBe('')
  expect(asks({ now: at + HOUR_CACHE_MS })).toBe('')
  expect(asks({ now: at + HOUR_CACHE_MS - 30_000 })).toMatch(/here in 1 minute, /)
  expect(asks({ ttlMs: SHORT_CACHE_MS, now: at + SHORT_CACHE_MS })).toBe('')
  expect(asks({ ttlMs: SHORT_CACHE_MS })).toMatch(/here in 5 minutes, /)
  expect(asks({ level: 'HIGH' })).toBe('')
  expect(asks({ level: 'auto', current: null })).toBe('')
  expect(asks({ level: 'auto' })).not.toBe('')
  expect(asks({ setSinceReply: true })).toBe('')
  // How long a reply's cache stays warm is what it wrote its cache for; one that wrote none keeps what was known
  expect(cacheTtlOf({ cache_creation: { ephemeral_1h_input_tokens: 5, ephemeral_5m_input_tokens: 0 } }, SHORT_CACHE_MS)).toBe(HOUR_CACHE_MS)
  expect(cacheTtlOf({ cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 5 } })).toBe(SHORT_CACHE_MS)
  expect(cacheTtlOf({ cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 } }, SHORT_CACHE_MS)).toBe(SHORT_CACHE_MS)
  expect(cacheTtlOf(null)).toBe(HOUR_CACHE_MS)
})

test('cap bounds strings, arrays, depth and odd values', async () => {
  expect(cap('x'.repeat(20), 10)).toBe('xxxxxxxxxx… [10 more]')
  expect((cap(Array.from({ length: 600 }, (_, i) => i)) as unknown[]).length).toBe(501)
  let deep: Record<string, unknown> = {}
  const root = deep
  for (let i = 0; i < 12; i++) deep = deep.next = {}
  expect(JSON.stringify(cap(root))).toMatch(/\[…\]/)
  expect(cap({ f: () => 1, n: 1 })).toEqual({ n: 1 })
})

test('message blocks are normalized', async () => {
  const blocks = normalizeBlocks([
    { type: 'text', text: 'hi' },
    { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } },
    { type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'out' }], is_error: false },
    { type: 'thinking', thinking: 'hmm' },
    { type: 'image', source: { media_type: 'image/png' } },
  ])
  expect(blocks).toEqual([
    { type: 'text', text: 'hi' },
    { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } },
    { type: 'tool_result', tool_use_id: 't1', is_error: false, text: 'out' },
    { type: 'thinking', text: 'hmm' },
    { type: 'image', mediaType: 'image/png' },
  ])
  expect(normalizeBlocks('plain')).toEqual([{ type: 'text', text: 'plain' }])
  expect(summarizeInput({ command: 'ls -la\nmore' })).toBe('ls -la')
})

// (deon, 2026-12-09, of a reply that ended "… [5129 more]": "There should never be a limit on the response size")
test('the words of a prompt, a reply or a command\'s output are not cut at the field limit, which is for what tools take and give', async () => {
  const long = 'Herons stand in the shallows. '.repeat(40_000) // 1,200,000 characters
  const blocks = normalizeBlocks([{ type: 'text', text: long }, { type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: long }] }], 8000)
  expect(blocks[0].text).toBe(long)
  expect((blocks[1] as any).text).toBe(long.slice(0, 8000) + `… [${long.length - 8000} more]`)
  expect(messageRows({ uuid: 'a1', door: 'response', blocks }).map((r: any) => [r.role, r.text.length])).toEqual([['assistant', 1_200_000]])
  expect(messageRows({ uuid: 'u1', door: 'prompt', blocks: normalizeBlocks(long, 8000) })[0].text).toBe(long.trim())
  const output = '<local-command-stdout>' + long + '</local-command-stdout>'
  expect(messageRows({ uuid: 'c1', door: 'command', blocks: normalizeBlocks(output, 8000) })[0].text).toBe(long.trim())
})

// (the chat sent as it stood is its newest rows that come to sixteen megabytes: HISTORY_BYTES in register.js)
test('the newest rows that fit: by their size as JSON in UTF-8, the last one always', async () => {
  const rows = ['aaaa', '鷺鷺', 'b', 'cc'].map((text) => ({ text }))
  // (each as JSON: {"text":"…"} is 11 bytes and the text's own)
  expect(newestThatFit(rows, 1000).map((r) => r.text)).toEqual(['aaaa', '鷺鷺', 'b', 'cc'])
  expect(newestThatFit(rows, 12 + 13 + 17).map((r) => r.text)).toEqual(['鷺鷺', 'b', 'cc'])
  expect(newestThatFit(rows, 12 + 13 + 16).map((r) => r.text)).toEqual(['b', 'cc'])
  expect(newestThatFit(rows, 1).map((r) => r.text)).toEqual(['cc'])
  expect(newestThatFit([], 10)).toEqual([])
})

test('attended: a terminal or an app hosting the session, not claude -p or an SDK script', async () => {
  expect(isAttended(true, 'cli')).toBe(true)
  expect(isAttended(false, 'claude-vscode')).toBe(true)
  expect(isAttended(false, 'claude-desktop')).toBe(true)
  expect(isAttended(false, 'sdk-cli')).toBe(false)
  expect(isAttended(false, 'sdk-ts')).toBe(false)
  expect(isAttended(false, undefined)).toBe(true)
})

test('what /effort and /model answer is read off the transcript', async () => {
  const out = (said: string) => `<local-command-stdout>${said}</local-command-stdout>`
  expect(settingSaid(out('Set effort level to medium (saved as your default for new sessions): Balanced approach with standard implementation and testing'))).toEqual({ effort: 'medium' })
  expect(settingSaid(out('Set effort level to max (this session only): Maximum capability with deepest reasoning.'))).toEqual({ effort: 'max' })
  expect(settingSaid(out('\x1b[2mCurrent effort level: xhigh (Deeper reasoning than high, just below maximum (on supported models))\x1b[0m'))).toEqual({ effort: 'xhigh' })
  expect(settingSaid(out('Effort level: auto (currently medium)'))).toEqual({ effort: 'medium' })
  expect(settingSaid(out("Effort 'max' exceeds the cap for Sonnet 5.5 set by your settings or organization; set to 'high'"))).toEqual({ effort: 'high' })
  expect(settingSaid(out('Effort level set to auto'))).toEqual({ effort: null })
  expect(settingSaid(out('Set model to Sonnet 5.5 and saved as your default for new sessions'))).toEqual({ model: true })
  // Nothing else is taken for one: what a prompt says, another command's answer, a level it doesn't have
  expect(settingSaid('Set effort level to low')).toBe(null)
  expect(settingSaid(out('Kept model as Sonnet 5.5'))).toBe(null)
  expect(settingSaid(out('Set effort level to heroic'))).toBe(null)
  expect(settingSaid(out('Cancelled'))).toBe(null)
})

test("Ultracode is a switch beside the effort, read off what /effort ultracode answers, with the level it leaves as it was; and what /effort refuses is said as a refusal", async () => {
  const out = (said: string) => `<local-command-stdout>${said}</local-command-stdout>`
  // (as Claude Code 2.1.303 says them)
  expect(settingSaid(out('Ultracode on (this session only): dynamic workflows on every task. Effort stays high.'))).toEqual({ ultracode: true, effort: 'high' })
  expect(settingSaid(out('Ultracode off. Effort stays xhigh.'))).toEqual({ ultracode: false, effort: 'xhigh' })
  expect(settingSaid(out('\x1b[1mUltracode on\x1b[0m (this session only): dynamic workflows on every task.'))).toEqual({ ultracode: true })
  // A level set leaves it as it was: nothing is said of it
  expect(settingSaid(out('Set effort level to high (saved as your default for new sessions): Comprehensive implementation'))).toEqual({ effort: 'high' })
  // Refused where it cannot be turned on, in /effort's own words, without the list a terminal is given
  expect(settingRefused('effort', out('Ultracode needs dynamic workflows enabled (see /config). Valid options are: low, medium, high'))).toBe('Ultracode needs dynamic workflows enabled (see /config)')
  expect(settingRefused('effort', out("Ultracode isn't available on Haiku 5.5"))).toBe("Ultracode isn't available on Haiku 5.5")
  expect(settingRefused('effort', 'Invalid argument: heroic. Valid options are: low, medium')).toBe('Invalid argument: heroic')
  // What it did is no refusal, and nor is another command's answer
  expect(settingRefused('effort', out('Ultracode off. Effort stays high.'))).toBe(null)
  expect(settingRefused('model', out("Ultracode isn't available on Haiku 5.5"))).toBe(null)
})

test("a local command's answer drawn in color for a terminal is its answer on the page, however much color: the colors go before it is cut to what is sent", async () => {
  // As /context answers in 2.1.30x: a grid of colored cells, four times what a field holds with its colors
  const cell = '\x1b[38;5;244m⛁\x1b[39m '
  const said = '<local-command-stdout> \x1b[1mContext Usage\x1b[22m\n' + cell.repeat(2000) + '\n\x1b[38;5;246m└\x1b[39m init: ~20 tokens</local-command-stdout>'
  expect(said.length > 8000 * 3).toBe(true)
  // (as the plugin makes its rows: the colors dropped, then cut to a field)
  const rows = messageRows({ uuid: 'c1', door: 'command', blocks: normalizeBlocks(colorless([{ type: 'text', text: said }]), 8000) })
  expect(rows.map((r: any) => r.role)).toEqual(['output'])
  expect(rows[0].text.trim().startsWith('Context Usage\n⛁ ⛁')).toBe(true)
  expect(rows[0].text.trim().endsWith('init: ~20 tokens')).toBe(true)
  expect(/\x1b\[/.test(rows[0].text)).toBe(false)
  // (one cut short all the same, past its closing tag, is still output: what there is of it)
  const cut = messageRows({ uuid: 'c2', door: 'command', blocks: [{ type: 'text', text: '<local-command-stdout>Context Usage\nlong' }] })
  expect(cut.map((r: any) => [r.role, r.text])).toEqual([['output', 'Context Usage\nlong']])
  expect(colorless('\x1b[1mbold\x1b[22m plain')).toBe('bold plain')
})

test('what a turn took reads as the terminal says it: its length, and the tokens it wrote where any counted', () => {
  expect(took({ durationMs: 485_000, usage: { output_tokens: 8012 } })).toBe('8m 5s · ↓ 8.0k tokens')
  expect(took({ durationMs: 27_167, usage: { output_tokens: 451 } })).toBe('27s · ↓ 451 tokens')
  expect(took({ durationMs: 3_725_000, usage: { output_tokens: 120_400 } })).toBe('1h 2m · ↓ 120.4k tokens')
  // (an interrupt or an API error counts nothing: its length alone)
  expect(took({ durationMs: 90_000 })).toBe('1m 30s')
  expect(took({ durationMs: 400, usage: { output_tokens: 0 } })).toBe('0s')
  expect(took({})).toBe('')
})

test("a prompt's photo notes, read for the names of the photos' files; and what such a file is called", async () => {
  const note = (id: string, name: string, type = 'image/png') => `[Attachment ${id}: ${name} (${type}). Call the view_attachment tool with id "${id}" to see it.]`
  expect(photoNotes(`See these\n\n${note('0123456789abcdef', 'Screen Shot (2).png')}\n\n${note('fedcba9876543210', 'photo', 'image/jpeg')}`)).toEqual([
    { id: '0123456789abcdef', name: 'Screen Shot (2).png' },
    { id: 'fedcba9876543210', name: 'photo' },
  ])
  expect(photoNotes('[Attachment 0123: x.png (image/png). Call the view_attachment tool]')).toEqual([])
  expect(photoNotes('[Attached file: "/work/a.pdf" (2 KB). The user sent it from the ManyClaws page, and it is on this computer at that path: read it there.]')).toEqual([])
  expect(photoFileName('image.png', 'image/png')).toBe('image.png')
  expect(photoFileName('IMG_0042.JPEG', 'image/jpeg')).toBe('IMG_0042.JPEG')
  // (a big photo went from the page as a JPEG, under the name it had)
  expect(photoFileName('IMG_0042.HEIC', 'image/jpeg')).toBe('IMG_0042.jpg')
  expect(photoFileName('Screen Shot.png', 'image/jpeg')).toBe('Screen Shot.jpg')
  expect(photoFileName('photo', 'image/png')).toBe('photo.png')
  expect(photoFileName('notes.v2', 'image/gif')).toBe('notes.v2.gif')
  expect(photoFileName(undefined, 'image/webp')).toBe('photo.webp')
  // (nothing a path takes for a folder, a drive or more, and no name that is only dots)
  expect(photoFileName('../../etc/passwd', 'image/png')).toBe('_.._etc_passwd.png')
  expect(photoFileName('C:\\fakepath\\a?b*"c"<d>|e.png', 'image/png')).toBe('C_fakepath_a_b_c_d_e.png')
  expect(photoFileName('line\nbreak\x00.png', 'image/png')).toBe('line_break_.png')
  expect(photoFileName('..', 'image/png')).toBe('photo.png')
  expect(photoFileName(' .hidden.png ', 'image/png')).toBe('hidden.png')
  expect(photoFileName('x'.repeat(300) + '.png', 'image/png')).toBe('x'.repeat(116) + '.png')
  expect(photoFileName('y'.repeat(300), 'image/png')).toBe('y'.repeat(100) + '.png')
})
