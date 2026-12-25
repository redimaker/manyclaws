// ManyClaws web page: the session list, one session's chat, and the reply box.

const el = (id) => document.getElementById(id)

// Where the browser has Trusted Types, this policy is the only thing that can make HTML
// for the page (the server's Content-Security-Policy names it, and allows no other), and
// all it makes is what markdown() writes, which escapes everything it is given. So
// nothing is put into the page as HTML unescaped, by this code or by a later change to
// it: the browser refuses a plain string. The policy also names the one script the page
// starts beside itself, its service worker.
const trusted = window.trustedTypes?.createPolicy('manyclaws', {
  createHTML: (src) => markdown(src),
  createScriptURL: (url) => {
    if (url !== '/sw.js') throw new TypeError('not a script of this page: ' + url)
    return url
  },
})
// A text written in Markdown, as what the page draws of it: all the HTML this page ever sets
const rendered = (src) => (trusted ? trusted.createHTML(src) : markdown(src))
// What a session's tile shows beside its name, until this device says otherwise (the settings): the project
// and computer it is on, its session id (not to begin with), the last thing its user typed, the last thing
// Claude said, when it was last heard from, and how many lines each thing said takes
const TILE = { where: true, id: false, prompt: true, reply: true, time: true, by: true, star: true, grip: true, edit: true, lines: 1 }
// (the three on a tile that are pressed: each can be left off, and brought back by a long press or a double click)
const TILE_OPTIONS = ['star', 'grip', 'edit']
// How long a session this page saw go quiet stays among the active ones in the list (renderList)
const QUIET_MS = 30_000
// A phone's one pane at a time; and the page kept on a home screen as an app of its own
const phoneLayout = () => matchMedia('(max-width: 760px)').matches
const isStandalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true
let pastTimer = 0 // follows a past session that's still being written
let searchTimer = 0

const STATE_LABEL = { working: 'Working', attention: 'Needs you', idle: 'Ready', offline: 'Offline', ended: 'Not running' }
const STATE_ORDER = { attention: 0, working: 1, idle: 2, offline: 3, ended: 4 }
// How a session stands, as its dot, its label and the chat's working line say it: as its card says, but one whose turn
// has ended while subagents it started run on (a workflow's, as Ultracode starts on every task) is working until they
// are done (deon, 2026-10-28: "It stops pulsing if agents are working so it gives the impression the session is done").
// So is one whose turn left anything else at work in the background (a shell, a monitor) or set itself to come back
// (ScheduleWakeup, /loop, CronCreate), as Claude Code said when the turn ended (the card's `waits`), until a turn
// ends with none (deon, 2026-11-08: "manyclaws is indicating that it is complete (with the green dot) but clearly the
// session set a timer that it is going to come back to"); and one whose turn ended waiting for word that will bring it
// back, from another session, which Claude Code keeps no track of and Claude said (the plugin's tool waiting_on, or
// SendMessage's notify_when_idle: `peer` among the `waits`). Its Stop is still its turn's: that stops none of it
const standing = (s) => (s?.state === 'idle' && (s.agents?.length || s.waits?.length) ? 'working' : s?.state)

// The page's two looks: the VS Code extension's, and Claude Code's in the terminal
const VIEWS = ['vscode', 'terminal', 'desktop']
const VIEW_NAMES = { vscode: 'VS Code', terminal: 'Terminal', desktop: 'Claude Desktop' }

const app = {
  view: 'vscode',
  sessions: new Map(), // id -> summary
  tellings: 0, // how many times the stream has said how a session is
  told: new Map(), // id -> which of those was the last of it
  current: null, // id of the open session
  // The chat that's showing, of which only a window is read and drawn: the numbers of
  // its last and first rows, whether there are rows before those, and the numbering it
  // was read in (the server renumbers when it rebuilds a session's history)
  lastSeq: 0,
  viewGen: 0, // which drawing of a chat is on the page: rows read for one are drawn into it and no other. A chat's rows came
  // back while another was open, and were drawn into that one with the other's numbers: its own replies were then taken
  // for rows drawn already, and never shown (deon, 2026-11-20: "Another request that's not getting picked up")
  firstSeq: 0,
  earlier: false,
  epoch: null,
  loaded: false, // that chat's rows have been read from the server
  early: [], // rows that came by the stream before they had been: drawn after them
  promptBefore: null, // the last prompt before the first row drawn, when the rows start partway through its turn: { seq, text }
  quietMs: 50_000, // a stream not heard from for this long is opened again (the server says how often it speaks)
  pending: [], // replies sent but not yet seen in the transcript: { text, node }
  tools: new Map(), // toolUseId -> the row drawn for that call
  openTools: new Set(), // calls drawn that haven't reported back
  rowKeys: new Set(), // the rows of a transcript drawn so far, so reading it again adds only what's new
  views: new Map(), // the chats looked at lately, kept as they were drawn: "s:<session>" or "m:<machine>/<session>/<subagent>" -> view
  listTimer: 0,
  quietTimer: 0, // draws the list again when a session that went quiet has had its time among the active ones
  unread: new Set(),
  showEnded: false,
  tile: { ...TILE }, // what a session's tile in the list shows, as this device has it (the settings)
  typed: new Map(), // session id -> the last thing its user typed, as this page read it: for a session whose card does not say
  stream: null,
  partial: '', // the open session's reply as it streams
  attachments: [], // photos uploaded for the next reply ({ id, name, url }), and files put on the session's computer for it ({ file, id, path, name, size })
  uploads: Promise.resolve(), // settles when every photo and file picked so far has been uploaded
  uploading: 0,
  results: new Map(), // tool results that arrived before their call: toolUseId -> message
  refoldTimer: 0,
  machines: new Map(), // id -> machine: each runs an agent that carries its sessions, running or not
  latest: {}, // the plugin and the agent the server hands out now: { plugin, agent }, each a version or null
  footMenu: null, // what is open over the reply box: { kind: 'modes' | 'model' | 'effort' }
  modeMenu: null, // the modes that menu offers: { mode, allowed, onPick }
  modeRestart: null, // a mode picked there for a session in a terminal, which is said how to start again in it: { sid, mode }
  setting: null, // a model or effort asked for and not yet shown by the session: { sid, kind, value }
  modelRows: new Map(), // session id -> { value, options }: its models, as its own settings list them
  catalog: new Map(), // machine id -> { sessions, more, at }: its past sessions, newest first
  shut: new Set(), // the machines whose sessions are folded away under their names in the list, by id
  pastBy: 'time', // how a machine's past sessions are listed: by 'time', or by 'project' (the folder they ran in)
  projects: new Map(), // machine id -> [{ cwd, last_ts, sessions }]: its projects, most recent first
  projectOpen: new Map(), // "machine|folder" -> { sessions, more }: the projects opened in the list
  past: null, // the open session when it's read from a machine's transcript: { mid, sid, at, sub, from, session }
  // The search: its words, the machines and projects with matches (`data`), which rows are
  // open ("m:<machine>", "p:<machine>|<folder>", "s:<machine>|<session>"), and what's been read under them
  search: { q: '', seq: 0, data: null, open: new Set(), sessions: new Map(), hits: new Map(), by: 'title' },
  sortBy: 'standard', // the order the active sessions are in, on this device (SORTS)
  filter: { machines: [], projects: [], labels: [], when: [], states: [] }, // what the list and the Timeline are narrowed to, on this device (FILTERS)
  promptAt: new Map(), // when its user last typed to each session, as this page has read it: session id -> time
  haiku: null, // the last search Haiku was asked for, on each computer that could start one: { q, runs: [{ mid, sid, state, folders, found, why }] }
  lanes: null, // the Timeline, as the computers last said it: { items, computers, asked, loaded, unreachable, missed, loading, locked, failed }
  lanesTimer: 0,
  lanesPeek: null, // the block whose eye is open on the Timeline, and what was read of it: { key, x, b, got, error }
  drafts: {}, // what's typed and not sent, by session: { text, at }
  recall: null, // the session's prompt the box holds, gone back to with Up and on with Down: { sid, at, typed }
  expect: null, // a session just started or resumed, not reporting yet: { sid, mid, until }
  computer: null, // the computer whose own page is showing: { mid, known, cwd, mode, read, reading, starting, error, colorError }
  favorites: [], // the sessions kept at the top of the list, in the order they were put in: { id, machine, title, project, where }
  pokes: new Map(), // an update's sessions to be started again once it is done, and told so (Update and poke): machine id -> { name, release, runs, until, state, said }
  marks: new Map(), // what the account has put on its sessions: session id -> { id, machine, title, project, where, name, label, color, remind, notice }
  marking: null, // the session the box for that is open on, and what is chosen in it and not yet saved: { s, color, when, at }
  reminded: new Map(), // the reminders that have come due and been seen to on this page: session id -> the time each was for
  resumePick: null, // the permission mode picked for a session a reply will start again: { sid, mode }
  dragging: false, // a favorite is being moved: the list is left as it is until it's let go
  branching: null, // a new session asked for here that takes a while (a handoff being written, a transcript on its way): { id, from, mid, how, at }
  stopping: null, // a Stop that was taken and hasn't shown in the session's state yet: { sid }
  exiting: null, // an Exit asked for, until its computer answers and the session the agent ran has gone: { sid }
  pressed: 0, // when something in the list was pressed, while it still is
  listStale: false, // the list changed while it couldn't be drawn again
  key: null, // what this device holds of the account's key (keys.js, `held`): what its sessions are opened and sealed with here, and this device's own key, which signs what it asks of the account's computers. Given to it by another of the account's devices, or drawn here from the account's root, kept where no script can read it back, and never on the server; and, on the person's own device, the root itself, wrapped under a passkey
  tourFor: undefined, // the account the tour of using ManyClaws on a phone is due to on this browser, as this page knows it (tourKeep): null once it has been seen
  tourAt: 0, // which of the tour's steps is showing
  keyLater: undefined, // the sign-in "Not now" was said of to the key's card on this page, where it was (keyLater): null once that is taken back
  before: false, // this browser held a key of before for the account, made from a passphrase, and has not been given its key since (keys.js wasBefore)
  unopenedWas: '', // what did not open here when that was last looked at (lookAgain), to tell when it has changed
  auto: new Map(), // the sessions this browser says yes to by itself (auto approve), each with when that ends: session id -> time
}

// Everything about the account's key and the keys drawn from a password is keys.js's, and
// happens on this device: the server is sent neither the password nor the key.
// (the browser does that work only on a page it holds to be secure: https, or this computer itself)
// How what a session says is sealed (seal.js: the same code its computer seals with),
// and what opens and seals it here (keys.js, with the keys this device holds, which the
// browser does the sums with and no script reads). Both loaded before anything is read
// from the server.
let sealing = null
let vault = null
// Everything sealed inside something, opened with what this device holds (where it holds nothing, each reads as "🔒 (encrypted)")
const openHere = async (data) => (vault && app.key ? vault.openAll(data, app.key) : sealing.openAll(data, null))

// Every answer the server gives is opened as it's read: what a session said comes
// sealed, and this device opens it with the account's key where it has it (where it
// doesn't, each sealed thing reads as "🔒 (encrypted)")
{
  const read = Response.prototype.json
  Response.prototype.json = async function () {
    const data = await read.call(this)
    return shaped(sealing?.hasSealed(data) ? opened(await openHere(data)) : data)
  }
}
// What was sealed, opened: noted on the way is that there is something sealed. Whether
// any of it did not open is not told here, by reading what was opened: a session may
// well say "🔒 (encrypted)" itself (one that works on this page does), and nothing is
// closed for that. It is told by what this page holds of each session and each computer
// (unopened): what a key failed to open stands there as those words and nothing else.
function opened(data) {
  if (!app.sawSealed) {
    app.sawSealed = true
    showNotices()
  }
  return data
}

// ---- What the server has of a session is closed to it: each row of its chat is sealed
// whole, what it asks is sealed whole, and everything it says of itself (where it runs,
// its model, its state, what it is about) is one sealed card. The server passes those on
// with what is its own to say beside them (a row's number, whether the session is heard
// from, which machine carries it). Here, once opened, they are put into the shapes the
// rest of this page reads. What this device cannot open reads as "🔒 (encrypted)", and
// has no shape but that.

const folderOf = (path) => String(path ?? '').split(/[\\/]/).filter(Boolean).pop() ?? ''
const isLocked = (v) => typeof v === 'string' && v === sealing?.UNOPENED

// Claude in Chrome's instructions to Claude, some 4,000 characters, which the VS Code extension puts in front of the
// first prompt typed there while Chrome is connected, in the same message: nobody typed them. A plugin or an agent
// before 6.2.17 left them in that prompt's row, and in the first prompt of a session it indexed, cut at 200 characters
// inside them (deon, 2026-11-18, of a session of his whose chat began with them: "That's not mine!")
const CHROME_BLOCK = /<browser_instruction>[\s\S]*?<\/browser_instruction>\s*/g
const withoutChrome = (text) => String(text ?? '').replace(CHROME_BLOCK, '').replace(/^\s*<browser_instruction>[\s\S]*$/, '').trim()
// A prompt's row, without them
const ownRow = (r) => (r?.role === 'user' && typeof r.text === 'string' && r.text.includes('<browser_instruction>') ? { ...r, text: withoutChrome(r.text) } : r)
// A title Claude Code made of them rather than of what was typed ("Claude in Chrome browser automation", for "pull"): one
// that speaks of Chrome or of browser automation, where what was typed speaks of neither. The agent holds a title to the
// same rule (chromeTitle in mod/agent/transcript.mjs)
const fromChrome = (title, typed) => /\bchrome\b|\bbrowser automation\b/i.test(String(title ?? '')) && !/chrome|browser/i.test(String(typed ?? ''))
// What a session in a machine's index is called: its title, unless that was made of them; else what was first typed
const indexTitle = (x) => {
  const first = withoutChrome(x?.first_prompt)
  return (x?.title && !fromChrome(x.title, first) ? x.title : '') || first.slice(0, 80)
}

// A session's summary (the server marks one `closed`), with its card laid out as a summary's own fields. `devices`:
// the account's machines, where they came with it (else the ones this page has).
function sessionOf(s, devices) {
  if (!s || s.closed !== true || s.shaped) return s
  const card = s.card && typeof s.card === 'object' ? s.card : {}
  // Which machine it is on, where the server cannot say (its agent has not told of it): the one whose agent its plugin found beside it,
  // or failing that the one with its host's name. Only the card says either.
  const known = devices ?? [...app.machines.values()]
  const onHost = s.machine ? null : ((known.find((m) => card.agent?.id && m.id === card.agent.id) ?? (card.host ? known.find((m) => m.name && m.name === card.host) : null))?.id ?? null)
  const locked = isLocked(s.card)
  const repo = card.repo?.remote ? card.repo.remote.replace(/\.git$/, '').split(/[/:]/).pop() : (card.repo?.name?.split('/').pop() ?? '')
  const project = folderOf(card.cwd) || repo || null
  const named = typeof s.named === 'string' && !isLocked(s.named) ? s.named : ''
  const topic = typeof card.topic === 'string' ? card.topic : ''
  return {
    // What the server says of it beside the card, and of that only what is the server's own to say: which session
    // it is, whether it is heard from, which machine carries it, what it counts and times. Nothing else it might say
    // in the open is taken: what the session is called, where it runs and how it stands are the card's alone.
    id: s.id,
    sealed: true,
    closed: true,
    card: s.card ?? null,
    named: s.named ?? null,
    hosted: !!s.hosted,
    ended: !!s.ended,
    online: !!s.online,
    // (what its plugin says it is, and what it found Claude Code fetched for it: its own word, held against the release)
    release: !locked && card.release && typeof card.release === 'object' ? card.release : null,
    next: !locked && card.next && typeof card.next === 'object' ? card.next : null,
    attended: !locked && card.attended !== false,
    createdAt: s.createdAt,
    lastActivity: s.lastActivity,
    messageCount: s.messageCount ?? 0,
    pendingCalls: s.pendingCalls ?? 0,
    policy: s.policy,
    title: locked ? sealing.UNOPENED : (named && !fromChrome(named, topic) ? named : '') || topic.slice(0, 80) || project || s.id.slice(0, 8),
    project,
    topic: locked ? sealing.UNOPENED : topic,
    preview: locked ? sealing.UNOPENED : (card.preview ?? ''),
    // (the last thing its user typed to it, and what Claude has said since: said by a plugin from 4.1.0 on,
    // and not at all, which is not the same as nothing said, by one before it)
    // (plugin 4.1.0 alone took Claude in Chrome's instructions, which the app puts in front of a prompt typed in VS
    // Code, for the start of what was typed, and cut the prompt short inside them: such a card says nothing of it)
    lastPrompt: !locked && typeof card.prompt === 'string' && !card.prompt.startsWith('<browser_instruction>') ? card.prompt : '',
    lastReply: !locked && typeof card.reply === 'string' ? card.reply : null,
    detail: card.detail ?? '',
    host: card.host ?? null,
    label: card.label ?? null,
    platform: card.platform ?? null,
    entrypoint: card.entrypoint ?? null,
    account: card.account ?? null,
    cwd: card.cwd ?? null,
    model: card.model ?? null,
    version: card.version ?? null,
    plugin: card.plugin ?? null,
    // (the machine's agent as its plugin found it beside it: which machine's, or null where there is none. Not said at all by a card that does not say)
    agentBeside: card.agent === null || (card.agent && typeof card.agent === 'object') ? card.agent : undefined,
    protocol: card.protocol ?? null,
    capabilities: Array.isArray(card.capabilities) ? card.capabilities : [],
    interactive: card.interactive !== false,
    endReason: card.endReason ?? null,
    contextPercent: card.contextPercent ?? null,
    costUsd: card.costUsd ?? null,
    permissionMode: card.permissionMode ?? null,
    // (false where its plugin is passed over by the settings hook events, which alone say the mode: see renderHeader)
    classicHooks: typeof card.classicHooks === 'boolean' ? card.classicHooks : null,
    effort: card.effort ?? null,
    // (Ultracode, beside the effort: true or false where the session has said, null until it has)
    ultracode: typeof card.ultracode === 'boolean' ? card.ultracode : null,
    since: card.since ?? s.lastActivity,
    shaped: true,
    machine: s.machine ?? onHost,
    // Someone can be there to reply to: a terminal, VS Code, Desktop; not claude -p. One the machine's agent runs takes replies through the agent.
    attended: (card.attended ?? card.interactive !== false) || !!s.hosted,
    // (the server says only that it has ended or is not heard from: while it is heard from, its card says how it stands)
    state: s.state === 'ended' || s.state === 'offline' ? s.state : (card.state ?? 'idle'),
    agents: s.ended || !s.online || !Array.isArray(card.agents) ? [] : card.agents,
    // (what its last turn left at work in the background or set to wake it: see standing)
    waits: s.ended || !s.online || !Array.isArray(card.waits) ? [] : card.waits,
    pendingRequests: (s.pendingRequests ?? []).map(requestOf),
  }
}

// A row of a session's chat: what was sealed, with the number the server gave it. A row
// with nothing sealed in it is no row: nothing that came in the open is something the
// session said, whoever it says said it, and the server writes none of its own.
// (one too long for one sealed thing came in sealed pieces, each opened here: put together, it is the row, whole)
function rowOf(m) {
  if (!m || !('row' in m)) return null
  const row = sealing ? sealing.joined(m.row) : m.row
  if (row && typeof row === 'object' && !Array.isArray(row)) return ownRow({ ...row, ts: row.ts ?? m.ts, seq: m.seq, ...(m.hist ? { hist: true } : {}) })
  return { seq: m.seq, ts: m.ts, role: 'assistant', text: sealing?.UNOPENED ?? '' }
}

// A machine's own reason for something that failed, which came sealed beside the server's words and was opened here
const whyOf = (b) => (typeof b?.why === 'string' && b.why && !isLocked(b.why) ? ` (${b.why})` : '')

// The permission mode a session is in. One a machine's agent runs is in the mode that
// machine says (the agent sets it, and says so at once: the session's own card says it
// only at its next turn); any other, the mode on its card.
const modeOf = (s) => (s?.hosted ? app.machines.get(s.machine)?.hosted?.find((x) => x.sid === s.id)?.mode : '') || s?.permissionMode || null

// Something a session asks: what was sealed, under the id the server holds it by
// (and beside it only what the server says of its own: where it stands, and how it was answered)
function requestOf(r) {
  if (!r || !('q' in r)) return r
  const { q } = r
  const held = Object.fromEntries(['rid', 'sid', 'status', 'createdAt', 'answeredAt', 'closedAt', 'answer', 'resolution'].filter((k) => r[k] !== undefined).map((k) => [k, r[k]]))
  return q && typeof q === 'object' ? { ...q, ...held } : { kind: 'approval', tool: sealing?.UNOPENED ?? '', input: {}, ...held }
}

// A machine (the server marks one `sealed: 3`, as its agent does). Its agent seals all it says of its sessions: its
// folders and what it has indexed are on its card, and of each session it runs or has open there is one sealed thing
function deviceOf(m) {
  if (!m || m.sealed !== 3 || m.shaped) return m
  const card = m.card && typeof m.card === 'object' ? m.card : {}
  const part = (x) => (x && typeof x === 'object' ? x : {})
  return {
    ...m,
    shaped: true,
    roots: card.roots ?? [],
    spawn: m.spawn ? (card.spawn ?? { folders: [], modes: [] }) : null,
    // (the folders a person used, where the agent may say so though it starts nothing yet)
    folders: card.spawn ?? null,
    // (what its agent measured of the plugin there, by the keys it was installed with; what release it is; an upgrade waiting)
    plugins: Array.isArray(card.plugins) ? card.plugins : [],
    release: card.release && typeof card.release === 'object' ? card.release : null,
    checks: card.checks === true,
    upgrade: card.upgrade && typeof card.upgrade === 'object' ? card.upgrade : null,
    stats: card.stats ?? {},
    // (how its installer is run by hand there: its agent's folder, and on Windows its Git Bash; from an agent that says)
    installer: card.installer && typeof card.installer === 'object' ? card.installer : null,
    hosted: (m.hosted ?? []).map((h) => ({ ...part(h.s), sid: h.sid })),
    open: Object.fromEntries(Object.entries(m.open ?? {}).map(([sid, o]) => [sid, { ...part(o?.s), title: typeof o?.named === 'string' && !isLocked(o.named) ? o.named : '' }])),
  }
}

// A session whose Claude Code was shut or killed without its plugin's last word reaching the server is, to the server,
// only one it does not hear from, for as long as it keeps it: it cannot tell that from a computer that is asleep. The
// computer's agent can: it says which sessions a Claude Code there has open, and which it runs itself. So a session
// that is not heard from, on a computer whose agent is connected and says neither of it, has ended though nothing said
// so (`unsaid`): here it reads as one that is not running, is among the inactive ones in the list, and a reply starts
// it again where it ran. What the server said of it is kept (`told`), and this is looked at again whenever the session
// or its computer is told of: an agent says hello again when what is open on its computer changes.
// (An agent can say a session is open that is not: Claude Code's record of one outlasts its process where it was
// killed, and the process's number is soon another's. Such a session is only not heard from, which the list goes by:
// see renderList.) `was`: what this page had of the session until now, which says when it went quiet (`quietAt`): not
// at all while it is heard from, now where it was heard from until this, and long ago where this page never knew it to be.
function settle(s, was = app.sessions.get(s?.id)) {
  if (!s?.shaped) return s
  s.quietAt = s.online ? null : was && was !== s ? (was.online ? Date.now() : (was.quietAt ?? 0)) : (s.quietAt ?? 0)
  s.told ??= { state: s.state, ended: s.ended }
  const m = app.machines.get(s.machine)
  s.unsaid = !s.told.ended && !s.online && !!m?.online && !!m.open && !(s.id in m.open) && !(m.hosted ?? []).some((h) => h.sid === s.id)
  s.ended = s.told.ended || s.unsaid
  s.state = s.unsaid ? 'ended' : s.told.state
  return s
}

// A session from a machine's index, in this page's terms: `open` is what the machine says
// is open in a Claude Code process there, `hosted` what its agent runs itself
function catalogOf(mid, row, open = {}, hosted = []) {
  const live = app.sessions.get(row.sid)
  const running = open?.[row.sid] ?? null
  return {
    id: row.sid,
    machine: mid,
    title: indexTitle(row) || folderOf(row.cwd) || row.sid.slice(0, 8),
    topic: withoutChrome(row.first_prompt),
    cwd: row.cwd ?? '',
    project: folderOf(row.cwd),
    model: row.model ?? '',
    mode: row.mode ?? '',
    messages: row.messages ?? 0,
    prompts: row.prompts ?? 0,
    firstActivity: row.first_ts ?? 0,
    lastActivity: row.last_ts ?? 0,
    branch: row.branch ?? '',
    // (where its transcript is on that machine, as the machine says: what a session made with a reference to this one is told)
    path: typeof row.path === 'string' ? row.path : '',
    gone: !!row.gone,
    open: running ? { status: running.status, entrypoint: running.entrypoint, kind: running.kind } : null,
    hosted: (hosted ?? []).some((h) => h.sid === row.sid) || !!running?.mine,
    live: live && !live.ended && live.online ? live.state : null,
  }
}

// What a machine answered (`r`, opened), put into the shape the page reads: `of` says what was asked
const NOT_OPENED = 'what this computer answered could not be opened with the key this device has'
function machineAnswer({ of, machine, r, sid }) {
  const m = deviceOf(machine)
  const mid = m?.id
  const got = r && typeof r === 'object' ? r : null
  switch (of) {
    case 'sessions':
      return { machine: m, sessions: (got?.sessions ?? []).map((row) => catalogOf(mid, row, got.open, got.hosted)), ...(isLocked(r) ? { locked: true } : {}) }
    case 'messages':
      // (rows keep their order across pages)
      return got ? { session: got.session ? catalogOf(mid, got.session, got.open ? { [sid]: got.open } : {}, m.hosted) : null, messages: (got.rows ?? []).map(ownRow).map((row, i) => ({ ...row, text: String(row.text ?? ''), ts: row.ts ?? Date.now(), seq: got.from * 1000 + i + 1 })), from: got.from, to: got.to, total: got.total } : { session: null, messages: [], from: 0, to: 0, total: 0, error: NOT_OPENED }
    case 'search.sessions':
      return { total: got?.total ?? 0, sessions: (got?.sessions ?? []).map((g) => ({ ...(g.session ? catalogOf(mid, g.session, m.open ?? {}, m.hosted) : { id: g.sid, machine: mid, title: g.sid.slice(0, 8), gone: true }), hits: g.hits, lastHit: g.last })) }
    case 'search.hits':
      return got ?? { total: 0, hits: [] }
    case 'folders':
      return got ?? { folders: [], allowed: [], others: [], unread: [] }
  }
  return got ?? { error: NOT_OPENED }
}
// One machine's part of a search across them all: null where it found nothing
function searchedOf(x) {
  const r = x.r && typeof x.r === 'object' ? x.r : null
  if (!r?.sessions) return null
  return { machine: x.machine, sessions: r.sessions, hits: r.hits, last: r.last, indexing: r.indexing ?? 0, projects: (r.projects ?? []).map((p) => ({ cwd: p.cwd, name: folderOf(p.cwd), sessions: p.sessions, hits: p.hits, last: p.last })) }
}

// Whatever came from the server, with what is a session's or a machine's put into shape
function shaped(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data
  if (data.closed === true) return sessionOf(data)
  if (typeof data.of === 'string' && 'r' in data) return machineAnswer(data)
  if (data.sealed === 3 && Array.isArray(data.capabilities)) return deviceOf(data)
  if (Array.isArray(data.machines)) {
    // (a list of the account's machines, or what each of them found in a search)
    const searched = data.machines.some((x) => x && 'r' in x && x.machine)
    data.machines = data.machines.map((x) => (x && 'r' in x && x.machine ? searchedOf(x) : deviceOf(x))).filter(Boolean)
    if (searched) {
      data.indexing = (data.indexing ?? 0) + data.machines.reduce((n, x) => n + (x.indexing ?? 0), 0)
      data.machines.sort((a, b) => (b.last ?? 0) - (a.last ?? 0))
    }
  }
  if (data.machine && typeof data.machine === 'object') data.machine = deviceOf(data.machine)
  if (Array.isArray(data.sessions)) data.sessions = data.sessions.map((s) => sessionOf(s, Array.isArray(data.machines) ? data.machines : undefined))
  if (data.session && typeof data.session === 'object') data.session = sessionOf(data.session)
  // (a chat's rows: the ones that came sealed, and no others)
  if (Array.isArray(data.messages)) data.messages = data.messages.map(rowOf).filter(Boolean)
  if (data.message && typeof data.message === 'object') data.message = rowOf(data.message)
  // (the reply as it is written comes in sealed pieces, each with where in the turn it belongs)
  const piece = (x) => (x && typeof x === 'object' ? String(x.text ?? '') : isLocked(x) ? '' : x)
  if (Array.isArray(data.partial)) data.partial = data.partial.map((p) => (Array.isArray(p?.pieces) ? { ...p, text: p.text ?? '', pieces: p.pieces.map(piece) } : p))
  if ('append' in data && 'sid' in data) data.append = piece(data.append)
  // (what a call came to: `r`, sealed whole)
  if ('r' in data && 'status' in data) {
    const { r, ...call } = data
    // (a chat's rows a machine read itself, as the server's are)
    return r && typeof r === 'object' ? { ...call, ...r, ...(Array.isArray(r.rows) ? { rows: r.rows.map(ownRow) } : {}) } : { ...call, ...(isLocked(r) ? { error: 'what it answered could not be opened with the key this device has' } : {}) }
  }
  // (and what a session said to the account's phones: `n`)
  if ('n' in data && 'sid' in data) {
    const { n, ...note } = data
    return n && typeof n === 'object' ? { ...note, kind: n.kind, title: n.title, message: n.body } : { ...note, kind: 'locked', message: sealing?.UNOPENED ?? '' }
  }
  return data
}

// A value sealed with this device's key: null when it has none. Nothing of a session
// leaves this page any other way, and nothing is asked of a session or a machine any
// other way: where this device has no key, that is said here and nothing is sent.
const sealFor = async (value) => (app.key ? vault.seal(value, app.key) : null)
const NO_KEY = 'this session is end-to-end encrypted, and this device does not have your key: approve it from one of your devices that has it (Account) first'
const NO_KEY_MACHINE = 'What is asked of this computer is end-to-end encrypted, and this device does not have your key: approve it from one of your devices that has it (Account) first.'

// What is asked of a computer is signed here (seal.js, orders): with this device's own
// key, which the browser keeps where no script reads it, and which the account's computers
// go by because another of the account's devices put this one on the list of them, with
// its owner's say. The computer does
// what the order says, once, and nothing that came without one: so nobody between here
// and there, the server included, can ask anything of it in this account's name, or ask
// again what was asked before. `to` is the session or machine asked, `what` the kind of
// thing asked, `rest` all of it. undefined where this device has not been given the key.
// Nothing is signed for a computer whose plugin is no release, until its owner has said on its page what is to be done:
// the plugin has the account's key, and what would be sent is what is asked of a session. `to`: a session or a
// machine. Why not, where it is so; else ''
const blockedFor = (to) => {
  if (!app.release && !app.devicesList && !app.machines?.size) return ''
  const s = app.sessions?.get(to)
  const c = s ? computerOfSession(s) : computerOf(to)
  const bad = c ? noReleaseOn(c) : null
  if (!bad) return ''
  return fromBefore(bad) ? `${c.name} has plugin ${bad.plugin}, from before ManyClaws kept itself up to date, so nothing is sent to it until it is moved to the new release, as its page says` : `${c.name} is running a ManyClaws plugin that matches no signed release, so nothing is sent to it until you decide what is to be done, on its page`
}
const orderFor = async (to, what, rest = {}) => (app.key && !blockedFor(to) ? vault.makeOrder({ to, do: what, with: rest }, app.key) : undefined)
// A prompt for a session, signed for the one that is to run it: the session's own plugin,
// or, for a session its machine's agent runs or is to start again (`viaAgent`), that
// machine's agent. One order has one runner, and so one memory of having been run: what
// was signed for the one is refused by the other, and by every other machine.
const promptOrder = (sid, machine, viaAgent, rest) => (viaAgent ? orderFor(machine, 'prompt', { ...rest, sid }) : orderFor(sid, 'prompt', rest))
// What follows "?" when a machine is asked to read something: one sealed thing (`c`).
// Which session, which folder, what words and how many are not the server's to read, and
// a machine reads nothing it was asked any other way.
const askOf = async (asked = {}) => 'c=' + encodeURIComponent((await sealFor(asked)) ?? '')
// A machine's folders, read from it: asked that way too, though there is nothing to say of which. What it answered, or
// null. One reading of a machine's at a time, which whoever asks while it is being read shares: the list grouped by
// project, the New dialog and its projects each asked for them as one opened, and the computer was asked three times
// in the same second (seen 2026-11-17). What was read is not kept: whoever asks after it has come asks afresh.
const foldersRead = new Map() // machine id -> the reading under way
function readFolders(mid) {
  if (!app.key) return Promise.resolve(null)
  if (foldersRead.has(mid)) return foldersRead.get(mid)
  const reading = (async () => {
    const r = await fetch(`/api/machines/${mid}/folders?` + (await askOf())).catch(() => null)
    return r?.ok ? await r.json().catch(() => null) : null
  })().finally(() => foldersRead.get(mid) === reading && foldersRead.delete(mid))
  foldersRead.set(mid, reading)
  return reading
}
// The stream's first word is everything as it stands. Until it has come this page does
// not know the account's computers: what goes by what one of them allows waits for it.
let snapshotCame = () => {}
const snapshotSeen = new Promise((done) => (snapshotCame = done))

let keysModule = null
const keys = () => (crypto.subtle ? (keysModule ??= import('./keys.js')) : Promise.reject(new Error('A password can only be used on a secure page: open this server by its https address.')))

// Small DOM builder: h('div', { class: 'x' }, 'text', child)
function h(tag, attrs, ...children) {
  const node = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === undefined || v === null || v === false) continue
    if (k === 'class') node.className = v
    // (a style is set by the script, property by property: the page's policy runs no style written into an attribute)
    else if (k === 'style' && typeof v === 'object') for (const [name, value] of Object.entries(v)) name.startsWith('--') ? node.style.setProperty(name, value) : (node.style[name] = value)
    else if (k.startsWith('on')) listen(node, k.slice(2), v)
    else node.setAttribute(k, v === true ? '' : v)
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) node.append(c)
  return node
}

// What a node made by h() does about an event is kept on the node and looked up as the
// event comes, so a node that stays on the page while its part is drawn again (`redraw`)
// can be handed what the new drawing does: that may be about newer things
function listen(node, type, fn) {
  const does = (node._does ??= {})
  if (!(type in does)) node.addEventListener(type, (ev) => node._does[type]?.call(node, ev))
  does[type] = fn
}

// ---- What the page asks before it does what is not put back with a press, and what it
// has to say that can't wait: in a box of its own (#ask-box), dressed as the rest of the
// page's boxes are, where the browser's own ("manyclaws.dev says") was. One at a time:
// what is asked while the box is open waits its turn.
//
//   await ask('Remove it?', { says: 'What comes of it.', yes: 'Remove', danger: true })   true, or false
//   await ask('Why not?', { text: '', yes: 'Deny' })      what was typed, or null where the box was left
//   tell('Not sent', 'Why not.')                          nothing to choose: read, and shut
//
//   await ask('Search?', { check: "Don't show this again" }); askChecked             and whether that was ticked
//
// `yes` and `no` are what its two ways out are called (`no: null`: there is one way out);
// `danger`: what it does is not put back, so the way ahead is in the mark's colour and the
// box opens with the other one in hand. Escape, a press beside the box and going to
// another part of the page all leave it: false, or null.
let asking = Promise.resolve()
let askDone = null
let askChecked = false // whether the choice under the last question asked with one (`check`) was ticked
function ask(title, about = {}) {
  const turn = asking.then(() => askNow(title, about))
  asking = turn.catch(() => {})
  return turn
}
const tell = (title, says = '') => ask(title, { says, no: null })

function askNow(title, { says = '', yes = 'OK', no = 'Cancel', danger = false, text = null, type = 'text', check = '' }) {
  const box = el('ask-box')
  const typed = text !== null
  el('ask-check-row').hidden = !check
  el('ask-check').checked = false
  el('ask-check-says').textContent = check
  el('ask-title').textContent = title
  fill(el('ask-says'), ...[says].flat().filter(Boolean).map((p) => h('p', null, p)))
  el('ask-text').hidden = !typed
  el('ask-text').type = type
  el('ask-text').value = text ?? ''
  el('ask-yes').textContent = yes
  el('ask-no').textContent = no ?? ''
  el('ask-no').hidden = no === null
  box.classList.toggle('danger', danger)
  if (!box.open) box.showModal()
  if (typed) el('ask-text').select()
  else (danger && no !== null ? el('ask-no') : el('ask-yes')).focus()
  return new Promise((answered) => {
    askDone = (went) => {
      askDone = null
      askChecked = !!check && el('ask-check').checked
      const value = typed ? (went ? el('ask-text').value : null) : went
      if (box.open) box.close()
      answered(value)
    }
  })
}
el('ask-form').addEventListener('submit', (ev) => {
  ev.preventDefault()
  askDone?.(true)
})
el('ask-no').addEventListener('click', () => askDone?.(false))
// (a press beside the box, on what is behind it, leaves it; so does Escape, which shuts it itself)
el('ask-box').addEventListener('click', (ev) => ev.target === el('ask-box') && askDone?.(false))
el('ask-box').addEventListener('close', () => {
  // (a browser says a box was shut with its next frame: by then it may be open again, on what is asked next)
  if (!el('ask-box').open) askDone?.(false)
})
window.addEventListener('hashchange', () => askDone?.(false))

// ---- Drawing a part of the page again without taking it down. `redraw` makes what is
// there into what it should be now and touches only what differs. A row that hasn't
// changed is left as the node it was: it keeps its place under a finger, a press that's
// on it, and where its blinking had got to. One that has moved is moved, not made again.

// Makes `old` into what `fresh` is. Gives the node that stands there now.
function morph(old, fresh) {
  if (old.nodeType !== fresh.nodeType || old.nodeName !== fresh.nodeName) {
    old.replaceWith(fresh)
    return fresh
  }
  if (old.nodeType !== Node.ELEMENT_NODE) {
    if (old.data !== fresh.data) old.data = fresh.data
    return old
  }
  for (const { name, value } of [...fresh.attributes]) if (old.getAttribute(name) !== value) old.setAttribute(name, value)
  for (const { name } of [...old.attributes]) if (!fresh.hasAttribute(name)) old.removeAttribute(name)
  for (const type in old._does ?? {}) old._does[type] = null
  for (const type in fresh._does ?? {}) listen(old, type, fresh._does[type])
  const mine = [...old.childNodes]
  const theirs = [...fresh.childNodes]
  theirs.forEach((child, i) => (mine[i] ? morph(mine[i], child) : old.append(child)))
  for (const gone of mine.slice(theirs.length)) gone.remove()
  return old
}

// Of `nodes`, the most of those already in `box` that stand in this order as they are:
// the ones that needn't be moved (the longest run of rising places among them)
function inOrder(nodes, box) {
  const place = new Map([...box.children].map((node, i) => [node, i]))
  const ends = [] // ends[k]: where in `nodes` the best run of k + 1 ends
  const before = new Array(nodes.length).fill(-1)
  nodes.forEach((node, i) => {
    const at = place.get(node)
    if (at === undefined) return
    let lo = 0
    let hi = ends.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (place.get(nodes[ends[mid]]) < at) lo = mid + 1
      else hi = mid
    }
    before[i] = lo ? ends[lo - 1] : -1
    ends[lo] = i
  })
  const stay = new Set()
  for (let i = ends.length ? ends.at(-1) : -1; i >= 0; i = before[i]) stay.add(nodes[i])
  return stay
}

// The children of `box` made into `nodes`. A node goes on being the one it was where it
// has a key (data-key: the same thing as before, wherever it stands now), and failing
// that by its place among those that have none.
function redraw(box, nodes) {
  // (two with one key are told apart by which comes first)
  const keys = (list) => {
    const seen = new Map()
    let unkeyed = 0
    return list.map((node) => {
      const key = node.dataset.key ?? '#' + unkeyed++
      const times = seen.get(key) ?? 0
      seen.set(key, times + 1)
      return times ? key + '\u0000' + times : key
    })
  }
  const there = [...box.children]
  const had = new Map(keys(there).map((key, i) => [key, there[i]]))
  const wanted = keys(nodes)
  const now = nodes.map((fresh, i) => {
    const old = had.get(wanted[i])
    had.delete(wanted[i])
    return old ? morph(old, fresh) : fresh
  })
  for (const gone of had.values()) gone.remove()
  // Their order: each one out of place is put before the one it comes before, last first
  const stay = inOrder(now, box)
  let next = null
  for (let i = now.length - 1; i >= 0; i--) {
    const node = now[i]
    if (!stay.has(node)) {
      // (a move, where the browser has one, keeps what a node moved is in the middle of)
      try {
        if (node.parentNode === box && box.moveBefore) box.moveBefore(node, next)
        else box.insertBefore(node, next)
      } catch {
        box.insertBefore(node, next)
      }
    }
    next = node
  }
}

// ---- The look: VS Code's (the default) or the terminal's, remembered on this device

function setView(view, { save = false } = {}) {
  const box = el('messages')
  const nearEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 120
  app.view = VIEWS.includes(view) ? view : 'vscode'
  document.documentElement.dataset.view = app.view
  if (app.footMenu) closeFootMenu()
  for (const b of document.querySelectorAll('[data-set-view]')) b.setAttribute('aria-pressed', String(b.dataset.setView === app.view))
  if (save) {
    try {
      localStorage.setItem('mc.view', app.view)
    } catch {}
  }
  applyChatLook()
  fitTerminalGrid()
  autosize()
  refoldSoon()
  if (nearEnd) scrollToEnd()
}

// A session's own look, where it has one: kept with its mark, sealed with it, and so the same on every device of the
// account's. The open session's chat is drawn in it, and in the page's where it has none: #chat carries the one it is
// drawn in (app.css draws what is in the chat by the chat's, and the rest of the page by the page's)
const lookOf = (sid) => (sid && VIEWS.includes(markOf(sid)?.look) ? markOf(sid).look : '')
const chatView = () => lookOf(app.past?.sid ?? app.current) || app.view
function applyChatLook() {
  const chat = el('chat')
  const look = chatView()
  for (const b of document.querySelectorAll('[data-set-look]')) b.setAttribute('aria-pressed', String(b.dataset.setLook === look))
  if (chat.dataset.view === look) return
  const box = el('messages')
  const nearEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 120
  chat.dataset.view = look
  if (app.footMenu) closeFootMenu()
  fitTerminalGrid()
  autosize()
  refoldSoon()
  if (nearEnd) scrollToEnd()
}
// From the switch in the open session's own menu: that session's look, kept with the rest of its mark (and none of its
// own where it is the page's: the page's it then follows)
async function setSessionLook(look) {
  const s = openOne()
  if (!s || !VIEWS.includes(look)) return
  const m = markOf(s.id)
  const failed = await setMark(s, { name: m?.name ?? '', label: m?.label ?? '', color: m?.color ?? '', remind: m?.remind ?? 0, notify: !!m?.notice, look: look === app.view ? '' : look })
  // (what went wrong is said under the reply box a while, as a mode that could not be set is)
  if (failed) {
    app.modeError = { sid: s.id, text: failed, until: Date.now() + 8000 }
    if (app.past) renderPastHeader()
    else renderHeader()
  }
}

// Terminal.app sets its text on a grid of whole points: SF Mono 11 sits in cells 7
// wide and 14 tall. The stylesheet has the cell (--cell-w, and the line height);
// the space between letters that fills it out depends on which fixed-width font
// this browser found, so it's measured.
// (the page's, and the open chat's in its own look: measured in it, where the chat is in the terminal's)
function fitTerminalGrid() {
  fitGrid(document.documentElement, app.view, document.body)
  const chat = el('chat')
  // (a chat in another look than the terminal's has the spacing its type has, whatever the page's is)
  if (chat.dataset.view !== 'terminal') chat.style.setProperty('--track', 'normal')
  else if (!chat.hidden) fitGrid(chat, 'terminal', chat)
}
function fitGrid(node, look, inside) {
  node.style.removeProperty('--track')
  if (look !== 'terminal') return
  const probe = h('span', { class: 'cell-probe' }, 'M'.repeat(100))
  inside.append(probe)
  const advance = probe.getBoundingClientRect().width / 100
  probe.remove()
  const cell = parseFloat(getComputedStyle(node).getPropertyValue('--cell-w'))
  if (advance && cell) node.style.setProperty('--track', (cell - advance).toFixed(3) + 'px')
}

document.fonts?.ready.then(fitTerminalGrid)

for (const b of document.querySelectorAll('[data-set-view]')) b.addEventListener('click', () => setView(b.dataset.setView, { save: true }))
for (const b of document.querySelectorAll('[data-set-look]')) b.addEventListener('click', () => setSessionLook(b.dataset.setLook))

// ---- Light or dark: as this device's system has it (to begin with), or the one picked here whatever the system has,
// remembered on this device. site/theme.js puts it on the page before the page is drawn, and keeps to the system's as
// it changes; here it is picked, and the settings say which it is.
function markTheme() {
  let chosen = null
  try {
    chosen = localStorage.getItem('mc.theme')
  } catch {}
  const now = chosen === 'light' || chosen === 'dark' ? chosen : 'system'
  for (const b of document.querySelectorAll('[data-set-theme]')) b.setAttribute('aria-pressed', String(b.dataset.setTheme === now))
}
function setTheme(theme) {
  try {
    if (theme === 'light' || theme === 'dark') localStorage.setItem('mc.theme', theme)
    else localStorage.removeItem('mc.theme')
  } catch {}
  window.applyTheme?.()
  markTheme()
}
for (const b of document.querySelectorAll('[data-set-theme]')) b.addEventListener('click', () => setTheme(b.dataset.setTheme))
addEventListener('storage', (ev) => ev.key === 'mc.theme' && markTheme())
markTheme()

// ---- The edge between the list and the chat: dragged, or moved with the arrow keys.
// The width is kept on this device; a double-click gives the look's own width back.

const LIST_MIN = 200

function setListWidth(px, { save = false } = {}) {
  const most = Math.max(LIST_MIN, Math.min(innerWidth - 320, innerWidth * 0.7))
  const width = Math.round(Math.min(Math.max(px, LIST_MIN), most))
  document.documentElement.style.setProperty('--list-width', width + 'px')
  if (!save) return
  try {
    localStorage.setItem('mc.listWidth', String(width))
  } catch {}
  // Lines wrap differently at the new width
  refoldSoon()
  autosize()
}

function resetListWidth() {
  document.documentElement.style.removeProperty('--list-width')
  try {
    localStorage.removeItem('mc.listWidth')
  } catch {}
  refoldSoon()
}

el('divider').addEventListener('pointerdown', (ev) => {
  if (ev.button !== 0) return
  ev.preventDefault()
  const bar = el('divider')
  const left = el('list-pane').getBoundingClientRect().left
  bar.setPointerCapture(ev.pointerId)
  bar.classList.add('dragging')
  document.body.classList.add('resizing')
  const move = (e) => setListWidth(e.clientX - left)
  const done = () => {
    bar.classList.remove('dragging')
    document.body.classList.remove('resizing')
    bar.removeEventListener('pointermove', move)
    bar.removeEventListener('pointerup', done)
    bar.removeEventListener('pointercancel', done)
    setListWidth(el('list-pane').getBoundingClientRect().width, { save: true })
  }
  bar.addEventListener('pointermove', move)
  bar.addEventListener('pointerup', done)
  bar.addEventListener('pointercancel', done)
})
el('divider').addEventListener('dblclick', resetListWidth)
el('divider').addEventListener('keydown', (ev) => {
  const step = { ArrowLeft: -16, ArrowRight: 16 }[ev.key]
  if (!step) return
  ev.preventDefault()
  setListWidth(el('list-pane').getBoundingClientRect().width + step, { save: true })
})
// A narrower window can't keep a list wider than it allows
window.addEventListener('resize', () => {
  if (document.documentElement.style.getPropertyValue('--list-width')) setListWidth(parseFloat(document.documentElement.style.getPropertyValue('--list-width')))
})
// The chat's head says more in words where it has less room for marks: drawn again when the page becomes a phone's or stops being one
matchMedia('(max-width: 760px)').addEventListener('change', () => {
  if (app.past) renderPastHeader()
  else if (app.current && app.sessions.has(app.current)) renderHeader()
})

// ---- Start-up and sign-in

try {
  const width = Number(localStorage.getItem('mc.listWidth'))
  if (width) setListWidth(width)
} catch {}

let stored = null
try {
  stored = localStorage.getItem('mc.view')
} catch {}
setView(stored)
init()

async function init() {
  autoRead()
  dress()
  sealing = await import('./seal.js').catch(() => null)
  vault = await keys().catch(() => null)
  // A link of the form https://server/#login=TOKEN signs a new device in once (the server's web token, to its first account)
  const link = /^#login=(.+)$/.exec(location.hash)
  if (link) {
    history.replaceState(null, '', location.pathname)
    await login({ token: decodeURIComponent(link[1]) })
  }
  // The page to make an account: https://server/#signup, or with an invite, https://server/#invite=CODE
  const invite = /^#invite=([A-Za-z0-9_-]+)$/.exec(location.hash)
  const signup = invite || location.hash === '#signup'
  if (signup) history.replaceState(null, '', location.pathname)
  // Back from Stripe's page (https://server/?paid=SESSION): the server reads from Stripe what was paid for
  const paid = new URLSearchParams(location.search).get('paid')
  let bought = false
  if (paid) {
    history.replaceState(null, '', location.pathname + location.hash)
    bought = (await sendJson('/api/billing/paid', { session: paid })).ok
  }
  if (!(await loadAccount())) return signup ? showSignup(invite?.[1] ?? '') : showLogin()
  // (paid for, on a desk's browser: once it is in, it is shown how ManyClaws is used on a phone)
  if (bought && app.account.billing?.entitled && onDesk()) tourKeep(app.account.user.id)
  enter()
}

// Signed in: to the sessions; or first, on a server that sends mail, to the code its
// email was sent, on one that charges, to the plans, and on a browser that has not been
// given the account's key, to how it gets it
function enter() {
  const b = app.account?.billing
  if (app.account?.user.verified === false) return showVerify()
  if (b?.on && !b.entitled) return showPay()
  return keyWanted() ? showKeyCard() : showApp()
}

// A server that charges has a front door (home.html). The cards to sign in, to make an
// account and to pay are dressed as it is (site/join.css), and so are they on a server that
// says it is the site without charging (ManyClaws' beta): there without the step that is the
// plan, or the small print, which are the front door's.
async function dress() {
  const plans = await fetch('/api/plans')
    .then((r) => r.json())
    .catch(() => null)
  // (whether this server sends mail: it is what a forgotten password is got past by)
  app.mail = !!plans?.verify
  showRecover()
  if (!plans?.site) return
  document.documentElement.dataset.site = '1'
  el('join-art').hidden = false
  if (plans.on) el('signup-terms').hidden = false
  else el('join-art').querySelector('.join-steps li:last-child')?.remove()
  for (const h of document.querySelectorAll('#login [data-site-says]')) h.textContent = h.dataset.siteSays
}

// Who is signed in, and what they need to connect a computer: null when nobody is
async function loadAccount() {
  const r = await fetch('/api/account').catch(() => null)
  app.account = r?.ok ? await r.json() : null
  // Its key, where this browser has it: given to it by another of the account's devices, or drawn here from the
  // account's root (with it, this device's own key, which signs what it asks of the account's computers, and, on the
  // person's own device, the root under a passkey). What a browser kept before there was a root is not taken.
  app.key = app.account && vault && sealing ? await vault.heldKey(app.account.user.id).catch(() => null) : null
  if (app.account && vault && !app.key) await vault.dropBefore(app.account.user.id)
  app.before = !!(app.account && vault && !app.key) && (await vault.wasBefore(app.account.user.id))
  showNotices()
  lookAgain()
  await readDrafts()
  seeToDevice().catch(() => {})
  return app.account
}

// ---- Signed out: the cards to sign in (by email, or by the server's web token) and to make an account

function showCard(id) {
  for (const card of document.querySelectorAll('#login .login-card')) card.hidden = card.id !== id
  el(id).querySelector('input')?.focus()
}
for (const b of document.querySelectorAll('#login [data-card]')) b.addEventListener('click', () => showCard(b.dataset.card))

function showLogin() {
  app.signedOut = true
  app.sawSealed = false
  app.unopenedWas = ''
  app.account = null
  clearTimeout(app.reconnect)
  app.stream?.close()
  el('app').hidden = true
  el('login').hidden = false
  showCard('login-form')
  return signupMode()
}

// ---- A person, not a script. Where the server asks for it (it says where its check is, with how it takes
// accounts), whoever makes an account passes Cloudflare's check first. Cloudflare's script is not run here, where a
// password is typed: the check is in a frame from an address of its own, another origin to the
// browser, which reads nothing of this page. The frame tells this page one thing, a token (good once, for five
// minutes), and the token goes with the form.
const human = { at: '', token: '', frame: null }
function showCheck() {
  el('signup-check').hidden = !human.at
  if (!human.at || human.frame) return
  human.frame = document.createElement('iframe')
  human.frame.title = 'A check that you are a person'
  human.frame.src = human.at + '/'
  el('signup-check').append(human.frame)
}
window.addEventListener('message', (ev) => {
  if (!human.frame || ev.origin !== human.at || ev.source !== human.frame.contentWindow || ev.data?.manyclaws !== 'check') return
  if ('token' in ev.data) human.token = typeof ev.data.token === 'string' ? ev.data.token : ''
  // (the frame says how tall its widget is: on a narrow phone it is the small, taller one)
  if (Number.isFinite(ev.data.height)) human.frame.style.height = Math.min(Math.max(ev.data.height, 40), 200) + 'px'
})
// A token is good once: when it has been sent, the frame is asked for another
function checkAgain() {
  human.token = ''
  human.frame?.contentWindow?.postMessage({ manyclaws: 'check-again' }, human.at)
}

// How this server takes new accounts: from anyone ('open'), by an invite's link ('invite'),
// or not at all ('closed'). Making one is offered where anyone may; an invite's link opens the form itself.
async function signupMode() {
  const can = await fetch('/api/signup')
    .then((r) => r.json())
    .catch(() => null)
  const mode = can?.mode ?? ''
  if (!mode) return ''
  human.at = typeof can.check === 'string' ? can.check : ''
  el('login-new').hidden = mode !== 'open'
  return mode
}

// An invite as it was given: its code, or the whole link the code is in
function inviteCode(text) {
  return /[#?&]invite=([A-Za-z0-9_-]+)/.exec(text)?.[1] ?? String(text).trim()
}

// The form to make an account, with the invite a link brought already in it
async function showSignup(invite = '') {
  const say = (id, why) => {
    el(id).textContent = why
    el(id).hidden = false
  }
  const mode = await showLogin()
  if (mode === 'closed') return say('login-error', 'This server is not taking new accounts.')
  if (mode === 'invite' && !invite) return say('login-error', "An account here is made with an invite: open the link you were sent by whoever runs this server.")
  el('signup-invite').value = invite
  // (the form shown first: the check's frame is made in it as it is laid out, and is as wide as its fields from the start)
  showCard('signup-form')
  showCheck()
  if (!invite) return
  const can = await fetch('/api/signup?invite=' + encodeURIComponent(invite))
    .then((r) => r.json())
    .catch(() => ({ ok: false, why: 'The server could not be reached.' }))
  if (!can.ok) say('signup-error', can.why)
}

// Sends JSON: { ok, data }, or { ok: false, error } in the server's own words when it says no
async function sendJson(path, body, method = 'POST') {
  const r = await fetch(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).catch(() => null)
  const data = await r?.json().catch(() => null)
  return r?.ok ? { ok: true, data } : { ok: false, error: data?.error ?? 'The server could not be reached.' }
}

// Signs in by the server's web token (the one-time link's way in, to the server's first account)
async function login(body) {
  return (await sendJson('/api/login', body)).error ?? ''
}

// Signs in by email and password. The password stays here: the server tells how it is
// stretched, and is sent what comes of that.
async function signIn(email, password) {
  const K = await keys()
  const params = await fetch('/api/login/params?email=' + encodeURIComponent(email))
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null)
  if (!params) return 'The server could not be reached.'
  const auth = await K.signInKey(password, params)
  const r = await sendJson('/api/login', { email, password: auth })
  return r.ok ? '' : r.error
}

// Makes an account. The password isn't sent: what it is stretched into is, with how.
async function signUp({ email, password, invite }) {
  const K = await keys()
  // (the server never has the password, so it's the page that holds it to a length)
  if (password.length < K.MIN_PASSWORD) return 'The password needs at least 8 characters.'
  if (human.at && !human.token) return 'The check that you are a person is not done yet. Give it a moment, or tick its box, then try again.'
  const made = await K.newPassword(password)
  const r = await sendJson('/api/signup', { email, password: made.auth, invite, kdf: made.kdf, ...(human.at ? { check: human.token } : {}) })
  if (human.at) checkAgain()
  return r.ok ? '' : r.error
}

// A forgotten password: a code is sent to the account's email, then typed here with a new
// password. The password isn't sent: what it is stretched into is, with how. It has
// nothing to do with the account's key, which the server has nothing of: the key this
// browser holds, if it holds one, is as it was. A server that sends no mail
// can do none of this, and the card says so.
function showRecover(sent = false) {
  app.recoverSent = sent
  const can = app.mail !== false
  el('recover-note').textContent = !can
    ? 'A forgotten password cannot be reset here: this server sends no mail, and it never has your password. Ask whoever runs it to delete the account, and make a new one with the same email.'
    : sent
      ? 'If that email has an account here, a 6-digit code is on its way to it. Type it here with a new password. Your encryption key stays as it is.'
      : 'Enter your email and we will send it a code to set a new password with.'
  el('recover-email').hidden = !can
  el('recover-email').readOnly = sent
  for (const id of ['recover-code', 'recover-password', 'recover-again']) el(id).hidden = !can || !sent
  for (const id of ['recover-code', 'recover-password']) el(id).required = can && sent
  el('recover-go').hidden = !can
  el('recover-go').textContent = sent ? 'Set the new password' : 'Email me a code'
}
el('recover-again').addEventListener('click', () => {
  for (const id of ['recover-code', 'recover-password']) el(id).value = ''
  el('recover-error').hidden = true
  showRecover(false)
})
async function recover() {
  const email = el('recover-email').value.trim()
  if (!app.recoverSent) {
    const r = await sendJson('/api/reset/send', { email })
    if (!r.ok) return r.error
    showRecover(true)
    el('recover-code').focus()
    return 'sent'
  }
  const K = await keys()
  const password = el('recover-password').value
  if (password.length < K.MIN_PASSWORD) return 'The password needs at least 8 characters.'
  const made = await K.newPassword(password)
  const r = await sendJson('/api/reset', { email, code: el('recover-code').value, password: made.auth, kdf: made.kdf })
  if (r.ok) showRecover(false)
  return r.ok ? '' : r.error
}

// A card's form: what it sends, and where it says why not
function onCard(form, error, send, then = () => {}) {
  el(form).addEventListener('submit', async (ev) => {
    ev.preventDefault()
    el(error).hidden = true
    const button = el(form).querySelector('button[type=submit]')
    button.disabled = true
    const why = await send().catch((err) => err.message || 'That did not work.')
    button.disabled = false
    // (a step of the card taken, with more of it to come)
    if (why === 'sent') return
    if (why) {
      el(error).textContent = why[0].toUpperCase() + why.slice(1) + (/[.?!]$/.test(why) ? '' : '.')
      el(error).hidden = false
      return
    }
    for (const input of el(form).querySelectorAll('input')) input.value = ''
    await loadAccount()
    then()
    enter()
  })
}
onCard('login-form', 'login-error', () => signIn(el('login-email').value, el('login-password').value))
onCard('token-form', 'token-error', () => login({ token: el('login-token').value.trim() }))
onCard('recover-form', 'recover-error', recover)
onCard(
  'signup-form',
  'signup-error',
  () => signUp({ email: el('signup-email').value, password: el('signup-password').value, invite: inviteCode(el('signup-invite').value) }),
  // A new account has nothing connected: it starts at how to connect a computer
  () => (location.hash = '#/setup'),
)

// Signed out, this device is told nothing more of the account: its alerts stop, until
// someone signs in here again. Its key stays where the device is its owner's own (as the
// device that approved it said), and opens the account's sessions as soon as it is signed
// in to again, with nothing asked; on any other it goes.
async function signOut() {
  const id = app.account?.user.id
  // (the server forgets where this device's alerts go. The device keeps what its push
  // service gave it, and hands it over again at the next sign-in: syncAlerts)
  const sub = await app.worker?.pushManager?.getSubscription().catch(() => null)
  if (sub) await fetch('/api/push/unsubscribe', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint: sub.endpoint }) }).catch(() => {})
  app.pushOn = false
  await withdrawAsking()
  await fetch('/api/logout', { method: 'POST' })
  if (id && !app.key?.own) await vault?.dropKey(id).catch(() => {})
  app.key = null
  app.drafts = {}
  keyLater(false)
  location.hash = ''
  showLogin()
}
el('logout').addEventListener('click', () => signOut())
el('pay-logout').addEventListener('click', () => signOut())
el('verify-logout').addEventListener('click', () => signOut())

// ---- A browser that has not been given the account's key is shown how it gets it as it
// comes in, before the sessions: signed in to, or opened again by someone still signed in
// (a device that is not its owner's own holds the key only while the page is open). Without
// the key it could show them only as encrypted. What it is shown is what the account's page
// has (drawKeyless): approved from another device, afresh where there is none, or, for an
// account with no key yet, the key made here. It can be left for later ("Not now"): the sessions
// then, closed, with the line across the top that leads to Account. That is kept for as
// long as the tab is, so the page loaded again there does not ask again, and it is said of
// the one sign-in: signed in to again, by this account or another, the browser is asked afresh.

// This browser's sign-in, by the name the server gives it (GET /api/account, `login`)
const signInName = () => app.account?.login ?? app.account?.user.id ?? null
// "Not now", said here of this sign-in (true), or taken back
function keyLater(said) {
  app.keyLater = said ? signInName() : null
  try {
    if (app.keyLater) sessionStorage.setItem('mc.keyLater', app.keyLater)
    else sessionStorage.removeItem('mc.keyLater')
  } catch {}
}
function saidLater() {
  const name = signInName()
  let kept = null
  try {
    kept = sessionStorage.getItem('mc.keyLater')
  } catch {}
  return !!name && (app.keyLater ?? kept) === name
}
// Asked as the page comes in, and not of a page that is showing its sessions (one that lets
// go of its key there says so in the line across the top); nor of a browser that can hold no
// key (keys.js: not a secure page)
const keyWanted = () => !app.key && !!vault && !!sealing && app.signedOut !== false && !saidLater()

function showKeyCard() {
  app.signedOut = true
  clearTimeout(app.reconnect)
  app.stream?.close()
  el('app').hidden = true
  el('login').hidden = false
  const box = h('div', { 'data-part': 'key-needed' })
  fill(el('key-ask'), box)
  showCard('key-card')
  drawKeyless(box, showKeyCard)
}
el('key-later').addEventListener('click', () => {
  keyLater(true)
  // (left for later: the account's other devices are no longer asked)
  void withdrawAsking()
  showApp()
})
el('key-logout').addEventListener('click', () => signOut())

// ---- A server that sends mail: the account's email is shown to be its own, by the code sent to it

function showVerify(note = '') {
  app.signedOut = true
  clearTimeout(app.reconnect)
  app.stream?.close()
  el('app').hidden = true
  el('login').hidden = false
  el('verify-note').textContent = `We sent a 6-digit code to ${app.account.user.email}. Type it here to finish making your account.`
  el('verify-error').textContent = note
  el('verify-error').hidden = !note
  showCard('verify-form')
}
onCard('verify-form', 'verify-error', async () => (await sendJson('/api/account/verify', { code: el('verify-code').value })).error ?? '')
el('verify-again').addEventListener('click', async () => {
  const r = await sendJson('/api/account/verify/send', {})
  showVerify(r.ok ? 'Sent. It can take a minute to arrive.' : r.error[0].toUpperCase() + r.error.slice(1) + '.')
})
// A mistyped address is put right here: the code goes to the new one
el('verify-email').addEventListener('click', async () => {
  const email = (await ask('Your email address', { says: 'The code goes to the address you give here.', text: app.account.user.email, type: 'email', yes: 'Send the code' }))?.trim()
  if (!email || email === app.account.user.email) return
  const r = await sendJson('/api/account', { email }, 'PUT')
  if (r.ok) await loadAccount()
  showVerify(r.ok ? '' : r.error[0].toUpperCase() + r.error.slice(1) + '.')
})

// ---- A server that charges: the plans, and the way to Stripe's pages. Paying, and
// changing a card or cancelling, are done on Stripe's own pages: this one only goes there.

const money = (p) => new Intl.NumberFormat(undefined, { style: 'currency', currency: p.currency }).format(p.amount / 100)
const planText = (p) => `${money(p)} a ${p.interval}`
const dayText = (ts) => new Date(ts).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' })

// To one of Stripe's pages, which the server makes: it says where, or why not
async function toStripe(path, body = {}) {
  const r = await sendJson(path, body)
  if (r.ok && r.data?.url) location.href = r.data.url
  return r.ok ? '' : r.error
}

function showPay() {
  const b = app.account.billing
  app.signedOut = true
  clearTimeout(app.reconnect)
  app.stream?.close()
  el('app').hidden = true
  el('login').hidden = false
  el('pay-error').hidden = true
  const was = b.subscription && !['incomplete', 'incomplete_expired'].includes(b.subscription.status)
  el('pay-note').textContent = (was ? 'Your subscription has ended. ' : '') + 'Every Claude Code session you have running, on every computer, on one page and on your phone.' + (b.trialDays && !was ? ` Free for ${b.trialDays} days, and you can cancel at any time.` : ' You can cancel at any time.')
  const say = (why) => {
    el('pay-error').textContent = why
    el('pay-error').hidden = !why
  }
  fill(
    el('pay-plans'),
    ...b.prices.map((p) =>
      h(
        'button',
        {
          type: 'button',
          class: 'primary',
          'data-plan': p.plan,
          onclick: async (ev) => {
            const button = ev.currentTarget
            button.disabled = true
            say(await toStripe('/api/billing/checkout', { plan: p.plan }))
            button.disabled = false
          },
        },
        h('span', null, p.plan === 'yearly' ? 'Yearly' : 'Monthly'),
        h('small', null, planText(p)),
        // (what a year saves over twelve months, where it does)
        p.plan === 'yearly' && b.prices.some((m) => m.plan === 'monthly' && m.amount * 12 > p.amount) && h('em', null, `${money({ ...p, amount: b.prices.find((m) => m.plan === 'monthly').amount * 12 - p.amount })} less than twelve months`),
      ),
    ),
  )
  if (!b.prices.length) say('What a subscription costs could not be read just now. Try again in a minute.')
  el('pay-manage').hidden = !was
  // (where the plans start with free days, a code has a way of its own: Stripe's page with no trial, which asks for no card where the code leaves nothing to pay)
  el('pay-code').hidden = !b.trialDays || !b.prices.some((p) => p.plan === 'monthly')
  showCard('pay-card')
}
el('pay-manage').addEventListener('click', async () => {
  const why = await toStripe('/api/billing/portal')
  el('pay-error').textContent = why
  el('pay-error').hidden = !why
})
el('pay-code').addEventListener('click', async () => {
  const why = await toStripe('/api/billing/checkout', { plan: 'monthly', code: true })
  el('pay-error').textContent = why
  el('pay-error').hidden = !why
})

function showApp() {
  app.signedOut = false
  el('login').hidden = true
  el('app').hidden = false
  try {
    app.showEnded = localStorage.getItem('mc.showEnded') === '1'
    app.pastBy = localStorage.getItem('mc.pastBy') === 'project' ? 'project' : 'time'
    app.shut = new Set(JSON.parse(localStorage.getItem('mc.shut')) ?? [])
  } catch {}
  app.tile = tileKept()
  try {
    app.sortBy = SORTS[localStorage.getItem('mc.sortBy')] ? localStorage.getItem('mc.sortBy') : 'standard'
  } catch {}
  markSort()
  app.filter = filterKept()
  markFilter()
  el('show-ended').checked = app.showEnded
  markPastBy()
  markTile()
  // Signed in: this device's subscription, if it has one, is handed to the server again
  syncAlerts()
  connect()
  route()
  showTour()
}

// ---- A little tour, once, for an account that has just paid, on a desk's browser: how
// ManyClaws is used on a phone. There is no app to get: a phone opens this same page. The
// first step says so; the second, that the phone is signed in to and approved from this
// browser; the third, how it comes to send alerts. Under each is the page's address
// and a code a phone's camera opens it by (qr.js: the address of the page's way in and
// nothing else, nothing of the account's). It is shown as the sessions first are after paying, which is after
// the key's card where that came first, and may be a page load later: so that it
// is due is kept on this browser, by the account, until it has been seen out or shut.
const TOUR = [
  {
    title: 'There is no app to install.',
    says: ['On a phone, ManyClaws is this same page. Open it in your phone’s browser, or point the phone’s camera at this code.'],
    shot: ['shot-list', 'The ManyClaws page on a phone: six Claude Code sessions on four computers, two of them marked as needing an answer'],
  },
  {
    title: 'Sign in there, and approve it from here.',
    says: ['Sign in with the email and password you use here. It shows a code, and this browser asks you for it: approve the phone here with your passkey. Your sessions are sealed, and each device opens them with your key, which never goes through the server in the open.'],
    shot: ['shot-question', 'A session on a phone asking a question, with two answers to tap and a box to type another'],
  },
  {
    title: 'Then let it tap you.',
    says: [
      'In Settings, the gear at the top of the list, Notifications turns alerts on: a session that stops to ask sends one to your phone, and so does one that has finished everything it was doing, and Claude when you have asked it to tell you something.',
      'On an iPhone, add the page to your Home Screen first, from Safari’s Share menu, and open ManyClaws from there. On Android, the browser asks once.',
    ],
    shot: ['shot-approve', 'A session on a phone, stopped at a permission prompt: Claude wants to use Bash to run a migration on staging, with Allow and Deny'],
  },
]
// A desk's browser, as far as a page can tell: what points at it is not a finger
const onDesk = () => !matchMedia('(pointer: coarse)').matches
// That the tour is due to an account on this browser (its id), or is not any more (null)
function tourKeep(id) {
  app.tourFor = id
  try {
    if (id) localStorage.setItem('mc.tour', id)
    else localStorage.removeItem('mc.tour')
  } catch {}
}
function tourDue() {
  let kept = null
  try {
    kept = localStorage.getItem('mc.tour')
  } catch {}
  return !!app.account && (app.tourFor !== undefined ? app.tourFor : kept) === app.account.user.id
}

async function showTour() {
  const box = el('tour-box')
  if (!tourDue() || box.open) return
  // The page's address, as a phone is given it: said without what a browser puts before it. The code has the page's
  // own way in (/app), which is where a phone that is not signed in is asked to: a server's front door, where it has
  // one, is a step before that
  const address = String(app.account.server || location.origin).replace(/\/+$/, '')
  el('tour-address').textContent = address.replace(/^https?:\/\//, '')
  const code = await import('./qr.js').then((qr) => qr.qrOf(address + '/app')).catch(() => null)
  fill(el('tour-code'), code && qrPicture(code))
  el('tour-code').hidden = !code
  if (!tourDue() || box.open || app.signedOut) return
  app.tourAt = 0
  drawTour()
  box.showModal()
  el('tour-next').focus()
}
function drawTour() {
  const step = TOUR[app.tourAt]
  el('tour-tag').textContent = `On your phone · ${app.tourAt + 1} of ${TOUR.length}`
  el('tour-title').textContent = step.title
  fill(el('tour-says'), ...step.says.map((p) => h('p', null, p)))
  el('tour-shot').src = `/site/img/real/${step.shot[0]}.webp?v=2`
  el('tour-shot').alt = step.shot[1]
  fill(el('tour-dots'), ...TOUR.map((_, i) => h('i', { class: i === app.tourAt ? 'on' : '' })))
  el('tour-back').hidden = app.tourAt === 0
  el('tour-next').textContent = app.tourAt === TOUR.length - 1 ? 'Done' : 'Next'
}
// A code as a picture: its dark modules on a light ground, whatever the page's own colours are (a camera reads dark
// on light), with the plain band about it that a code is told from its surroundings by
function qrPicture({ size, rows }) {
  const NS = 'http://www.w3.org/2000/svg'
  const band = 4
  const make = (tag, attrs) => {
    const node = document.createElementNS(NS, tag)
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v)
    return node
  }
  const svg = make('svg', { viewBox: `0 0 ${size + 2 * band} ${size + 2 * band}`, role: 'img', 'aria-label': 'A code for a phone’s camera: it opens this page on the phone', 'shape-rendering': 'crispEdges' })
  svg.append(
    make('rect', { width: '100%', height: '100%', fill: '#faf9f5' }),
    make('path', { fill: '#141413', d: rows.map((row, y) => row.map((dark, x) => (dark ? `M${x + band} ${y + band}h1v1h-1z` : '')).join('')).join('') }),
  )
  return svg
}
// Seen out, or shut by its cross or by Escape: it is not shown again
// (a browser says a box was shut only with its next frame: what shuts it here says so at once)
function endTour() {
  tourKeep(null)
  if (el('tour-box').open) el('tour-box').close()
}
el('tour-form').addEventListener('submit', (ev) => {
  ev.preventDefault()
  if (app.tourAt === TOUR.length - 1) return endTour()
  app.tourAt++
  drawTour()
})
el('tour-back').addEventListener('click', () => {
  app.tourAt = Math.max(0, app.tourAt - 1)
  drawTour()
})
el('tour-close').addEventListener('click', endTour)
el('tour-box').addEventListener('close', endTour)

// ---- Live updates

// The stream is the browser's EventSource. It comes back by itself after a network error,
// but an answer that isn't the stream closes it for good (a proxy's 502 while the server
// restarts), and a connection can die without a word, on a phone above all. Either way
// the page would go on showing the moment it stopped at. So the page opens the stream
// again itself: when it has closed, when nothing has been heard on it for longer than the
// server ever stays quiet, and at once when the page is come back to. A stream's first
// word is everything as it stands, which is how what was missed is caught up with.
function connect() {
  clearTimeout(app.reconnect)
  app.reconnect = null
  app.stream?.close()
  const stream = new EventSource('/api/stream')
  app.stream = stream
  app.heard = Date.now()
  // (opening takes the browser a moment each time. Each thing is begun on as it comes, beside the ones before it, and
  // heard in its turn: what was said first is heard first, and a hundred rows take no longer to open than one)
  let turn = Promise.resolve()
  const on = (type, fn) =>
    stream.addEventListener(type, (ev) => {
      app.heard = Date.now()
      // (what a session said is opened here, as the stream gives it, and put into shape)
      if (typeof ev.data !== 'string') return fn(ev)
      const data = JSON.parse(ev.data)
      const sealed = sealing && ev.data.includes(sealing.SEALED)
      const opening = sealed ? openHere(data) : null
      // (a failure to open is the turn's to report, not a promise nobody is waiting on yet)
      opening?.catch(() => {})
      turn = turn
        .then(async () => {
          if (stream !== app.stream) return
          fn({ data: JSON.stringify(shaped(sealed ? opened(await opening) : data)) })
        })
        .catch((err) => console.error(err))
    })
  on('open', () => {
    app.streamTries = 0
    app.downSince = null
    el('conn').classList.add('live')
    el('conn').classList.remove('down')
    showNotices()
    // (the list of the account's devices may have been put anew while nothing was heard: is this one still on it?)
    seeToDevice().catch(() => {})
    // (and a phone or browser of the account's may be asking to join it)
    lookForPairings().catch(() => {})
  })
  on('ping', (ev) => pageBuild(JSON.parse(ev.data).build))
  // (the list of the account's devices was put anew, from here or from another of them: is this one still on it?)
  on('devices', () => seeToDevice().catch(() => {}))
  // (a phone or browser of the account's asking to join it, or one that was, answered or gone)
  on('pairing', () => lookForPairings().catch(() => {}))
  stream.addEventListener('error', async () => {
    if (stream !== app.stream) return
    el('conn').classList.remove('live')
    el('conn').classList.add('down')
    app.downSince ??= Date.now()
    const closed = stream.readyState === EventSource.CLOSED
    // A signed-out page has to sign in again instead
    const r = await fetch('/api/sessions').catch(() => null)
    if (stream !== app.stream) return
    if (r?.status === 401) return showLogin()
    // One whose subscription has ended is shown the plans, and one whose email has changed, the code
    if (r?.status === 402 || r?.status === 403) return (await loadAccount()) ? enter() : showLogin()
    // The browser tries again by itself, unless it has given the stream up
    if (closed) reconnectSoon()
  })
  on('snapshot', (ev) => {
    const snapshot = JSON.parse(ev.data)
    // (the stream was away: what was typed meanwhile in a session that is not open went by unread)
    for (const id of [...app.typed.keys()]) if (id !== app.current) app.typed.delete(id)
    if (snapshot.ping) app.quietMs = Math.max(1000, snapshot.ping * 2.5)
    pageBuild(snapshot.build)
    // (the plugin and the agent the server hands out now: a computer's own are held against them)
    const handed = app.latest?.plugin
    app.latest = snapshot.latest ?? {}
    // (the page on setting up names the plugin's folder by that version)
    if (app.latest.plugin !== handed && !el('setup').hidden) renderSetup()
    // (and the release this page is of, as the release key signed it; and what the root signed of the account's devices)
    void loadRelease().then(() => (renderList(), app.computer && renderComputer()))
    void loadDevicesList().then(() => (renderList(), app.computer && renderComputer()))
    const had = app.sessions
    app.sessions = new Map(snapshot.sessions.map((s) => [s.id, s]))
    app.tellings++
    app.told = new Map(snapshot.sessions.map((s) => [s.id, app.tellings]))
    app.machines = new Map((snapshot.machines ?? []).map((m) => [m.id, m]))
    for (const s of app.sessions.values()) settle(s, had.get(s.id) ?? null)
    autoApprove()
    haikuWatch()
    if (app.sortBy === 'prompt') readPrompts()
    if (app.sortBy === 'prompts') loadPrompts()
    snapshotCame()
    seeToUpgrade()
    app.favorites = snapshot.favorites ?? []
    for (const s of app.sessions.values()) favoriteKept(s)
    app.marks = new Map((snapshot.marks ?? []).map((m) => [m.id, markRead(m)]))
    for (const s of app.sessions.values()) markKept(s)
    // (a reminder that came due before the page was opened is not said again here: it is there to be seen)
    for (const m of app.marks.values()) if (isDue(m)) app.reminded.set(m.id, m.remind)
    armReminders()
    lookAgain()
    for (const m of app.machines.values()) {
      if (!m.online) continue
      loadCatalog(m.id)
      if (app.pastBy === 'project') loadProjects(m.id)
    }
    renderList()
    if (app.past) renderPastHeader()
    if (app.current) {
      renderHeader()
      // Messages may have arrived while the stream was down
      loadMessages(app.current)
    }
    app.onSnapshot?.()
    app.onSnapshot = null
  })
  on('session', (ev) => {
    const s = JSON.parse(ev.data)
    settle(s)
    const before = app.sessions.get(s.id)
    // Alert when a session starts waiting for an answer
    // (not for what this browser says yes to by itself: nobody is needed for that)
    const waits = (x) => (haikuRun(s.id) ? [] : (x?.pendingRequests ?? []).filter((r) => !autoTakes(s.id, r))).length
    if (waits(s) > waits(before)) alertUser(nameOf(s) + (s.host ? ' · ' + s.host : ''), 'Needs you: ' + (s.detail || 'Claude is waiting'), s.id)
    const isNew = !before
    app.sessions.set(s.id, s)
    autoApprove()
    haikuWatch()
    favoriteKept(s)
    markKept(s)
    app.told.set(s.id, ++app.tellings)
    lookAgain()
    renderListSoon()
    if (s.id === app.current) {
      renderHeader()
      // One that was just started or resumed has begun to report
      if (isNew) loadMessages(s.id)
    }
  })
  on('message', (ev) => {
    const { sid, message } = JSON.parse(ev.data)
    if (!message) return
    if (personRow(message) && notePrompt(sid, message) && app.sortBy === 'prompt') renderListSoon()
    // (a prompt, or a reply to one: the list of them read again, a moment after, its computer having written it)
    if (app.sortBy === 'prompts' && (message.role === 'user' || message.role === 'assistant')) promptsSoon()
    if (sid === app.current) {
      addMessage(message)
    } else {
      const told = typedHere(sid, [message])
      if ((message.role === 'assistant' || message.role === 'user') && !app.unread.has(sid)) app.unread.add(sid)
      else if (!told) return
      renderListSoon()
    }
  })
  on('machine', (ev) => {
    const m = JSON.parse(ev.data)
    const was = app.machines.get(m.id)
    if (m.removed) app.machines.delete(m.id)
    else app.machines.set(m.id, m)
    // (what it says is open on it, and whether it is there to say, is what its quiet sessions are read by)
    for (const s of app.sessions.values()) if (s.machine === m.id) settle(s)
    lookAgain()
    seeToUpgrade()
    // Its sessions are read again when it comes online, and when what it runs changes; else at the most every few
    // minutes. Not at each hello it says, once a minute: every page open on the account read every computer's lists
    // then, and a computer was asked for its sessions and folders four times in the same second (seen 2026-11-17)
    if (m.online && (!was?.online || runsOn(was) !== runsOn(m) || Date.now() - (app.catalog.get(m.id)?.at ?? 0) > CATALOG_STALE_MS)) catalogSoon(m.id)
    renderListSoon()
    if (el('ns-box').open) drawNewDevices()
    if (app.computer?.mid === m.id) renderComputer()
    if (app.past?.mid === m.id) renderPastHeader()
    // (one of its sessions that has exited can be started again only while it's there)
    else if (app.sessions.get(app.current)?.machine === m.id) renderHeader()
  })
  on('reset', (ev) => {
    const { sid } = JSON.parse(ev.data)
    if (sid === app.current) reloadMessages()
    else app.views.delete('s:' + sid)
  })
  on('branch', (ev) => branchTold(JSON.parse(ev.data)))
  // The favorites were changed, here or on another device
  on('favorites', (ev) => {
    const { favorites } = JSON.parse(ev.data)
    // (of an order from here before the last one: passed over, as its answer is. Of the last one: it stands for that
    // one's answer, which may come after what is told after it, and is then passed over too)
    if (ordering.said) {
      if (orderOf(favorites) !== ordering.said) return
      ordering.said = ''
      ordering.last = 0
      clearTimeout(ordering.wait)
    }
    app.favorites = favorites
    // (one that did not open here may be one this page has kept again since, under its own key)
    lookAgain()
    renderList()
    renderStar()
  })
  // Something was put on a session, or taken off, here or on another device
  on('mark', (ev) => {
    const { id, mark } = JSON.parse(ev.data)
    // (one this page is changing still: what its own answer says is the mark)
    if (markWrites.has(id)) return
    if (mark) app.marks.set(id, markRead(mark))
    else app.marks.delete(id)
    lookAgain()
    marksChanged()
  })
  on('remove', (ev) => {
    const { id } = JSON.parse(ev.data)
    app.sessions.delete(id)
    lookAgain()
    app.views.delete('s:' + id)
    if (id === app.current) location.hash = ''
    renderList()
  })
  // The reply as Claude writes it, while this page watches the session
  on('partial', (ev) => {
    const p = JSON.parse(ev.data)
    if (p.sid !== app.current) return
    if (p.clear) return setPartial('')
    setPartial(app.partial + p.append)
  })
  on('notification', (ev) => {
    const n = JSON.parse(ev.data)
    // (a session says to the account's phones that it needs someone, and that it has finished everything it was doing. A
    // page that is open hears of those from the session itself; this is for what Claude wanted said.)
    if (n.kind && n.kind !== 'notify') return
    const s = app.sessions.get(n.sid)
    alertUser((n.title || (s && nameOf(s)) || 'Claude') + (s?.host ? ' · ' + s.host : ''), n.message, n.sid)
  })
}

// The page the server serves now, by name (it says on every stream and every ping). The
// first one heard is this page's own; another one means the server has a newer page, and
// this one has to be read again to be it. A line across the top says so, with a button.
// And it's read again without being asked when that costs nothing: at once if nobody is
// looking, otherwise when they next look away (what's typed and not sent is kept through
// it; a photo attached and not sent isn't, so then it waits).
function pageBuild(build) {
  if (!build) return
  app.build ??= build
  app.old = build !== app.build
  showNotices()
  refreshIfUnseen()
}
function refreshIfUnseen() {
  // (not where this device holds its key only while the page is open: it would be gone, and would have to be approved again)
  if (app.old && document.hidden && !app.attachments.length && !app.uploading && (!app.key || app.key.own)) location.reload()
}
el('update-reload').addEventListener('click', () => location.reload())

// The lines across the top: no stream for more than a moment (what's on the page may be
// old), a newer version of the page, and sessions this device can't read yet
function showNotices() {
  el('offline').hidden = !(app.downSince && Date.now() - app.downSince > 4000)
  el('update').hidden = !app.old
  // (sealed things are here and this browser has no key; or it has one, and some of them do not open with it)
  // (and a browser that had a key of before, made from a passphrase, is told that the account starts afresh once)
  const locked = app.before && !app.key ? 'before' : app.sawSealed && !app.key ? 'none' : unopened().any ? 'other' : ''
  el('locked').hidden = !locked
  el('locked').dataset.why = locked
  el('locked-says').textContent = locked === 'before' ? 'ManyClaws no longer uses a passphrase: your account starts afresh once, with a new key.' : locked !== 'other' ? 'Your sessions are encrypted, and this browser has not been given your key.' : 'Some of your sessions were sealed with another key than this browser’s, and cannot be opened here.'
  // (with no key, the way to how it is given one; with one, to what does not open with it, whose that is and what to do there)
  el('locked-link').textContent = locked === 'none' ? 'Get it' : 'What to do'
  el('locked-link').setAttribute('href', locked === 'other' ? '#/account/unopened' : '#/account')
  // (computers of the account's that are to be upgraded, once: said for as long as there is one, but on the page that says all of it)
  const old = app.account ? toUpgrade() : []
  el('upgrade-note').hidden = !old.length || location.hash.split('?')[0] === UPGRADE_PAGE
  el('upgrade-says').textContent = old.length === 1 ? `${machineName(old[0])} needs a one-time move to the new way of updating.` : `${old.length} of your computers need a one-time move to the new way of updating.`
  document.body.classList.toggle('noticed', !el('offline').hidden || !el('update').hidden || !el('locked').hidden || !el('upgrade-note').hidden)
  // (how far down the list starts, for when it's shown under a chat being swiped away)
  document.documentElement.style.setProperty('--notices-height', el('notices').offsetHeight + 'px')
}

// Another try at a stream the browser gave up: soon, then less often
function reconnectSoon() {
  if (app.reconnect || app.signedOut) return
  app.streamTries = (app.streamTries ?? 0) + 1
  app.reconnect = setTimeout(connect, Math.min(15_000, 500 * 2 ** app.streamTries))
}

// Is the stream still one? `now`: the page has just been come back to, so a try that was
// waiting its turn is made at once.
function checkStream({ now = false } = {}) {
  if (!app.stream || app.signedOut) return
  const closed = app.stream.readyState === EventSource.CLOSED
  if (closed ? now || !app.reconnect : Date.now() - app.heard > app.quietMs) connect()
  showNotices()
}
;(function watchStream() {
  checkStream()
  setTimeout(watchStream, Math.min(5000, app.quietMs))
})()
document.addEventListener('visibilitychange', () => (document.hidden ? refreshIfUnseen() : checkStream({ now: true })))
addEventListener('online', () => checkStream({ now: true }))
addEventListener('pageshow', (ev) => ev.persisted && checkStream({ now: true }))

// ---- Alerts: Claude's notify_user, and sessions that start needing you

// While the page is open it can say so itself. Once this device has subscribed (below),
// the server sends the notifications, and they arrive whether the page is open or not.
function alertUser(title, body, sid) {
  // (the page shows one itself only where it says it does, "on while this page is open": where this device takes
  // none with the page shut. Where they are on, the server sends them. And where they are off, nothing shows any: a
  // device that had turned them off went on being shown them by the open page, for as long as it was allowed to.)
  if (alertsState() !== 'open' || (!document.hidden && sid === app.current)) return
  const url = '/#/s/' + encodeURIComponent(sid)
  try {
    // A phone's browser only lets its service worker show one
    if (app.worker) return void app.worker.showNotification(title, { body, tag: sid, icon: '/icons/icon-192.png', data: { url } })
    const n = new Notification(title, { body, tag: sid })
    n.onclick = () => {
      window.focus()
      location.hash = '#/s/' + encodeURIComponent(sid)
    }
  } catch {}
}

// The service worker shows what the server sends this device, and hands back the session a tapped one was about
if ('serviceWorker' in navigator) {
  navigator.serviceWorker
    .register(trusted ? trusted.createScriptURL('/sw.js') : '/sw.js')
    .then((worker) => {
      app.worker = worker
      syncAlerts()
    })
    .catch(() => renderAlertsButton())
  navigator.serviceWorker.addEventListener('message', (ev) => {
    const at = String(ev.data?.open ?? '')
    if (at.includes('#')) location.hash = at.slice(at.indexOf('#'))
  })
}

const canPush = () => 'Notification' in window && 'PushManager' in window && !!app.worker
// An iPhone or iPad gives notifications only to a page kept on the Home Screen
const needsHomeScreen = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1) ? !isStandalone() && !('PushManager' in window) : false

function deviceLabel(ua = navigator.userAgent, here = true) {
  const device = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Mac/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : 'A device'
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : ''
  return [device, here && isStandalone() ? 'app' : browser].filter(Boolean).join(' ')
}

// One notification to see it arrive. A push service doesn't always know of a
// subscription made a moment ago: it's given a moment, and asked again if it says so.
async function testAlert() {
  let status = 0
  for (let attempt = 0; attempt < 7; attempt++) {
    await new Promise((done) => setTimeout(done, attempt ? 4000 : 1500))
    const r = await fetch('/api/push/test', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: app.pushId }) }).then((x) => x.json()).catch(() => null)
    // The server has no such device (it was forgotten): it's handed the subscription again
    if (r && !r.sent?.length) await syncAlerts()
    status = r?.sent?.[0]?.status ?? 0
    if (status >= 200 && status < 300) return
    if (status && status !== 404 && status !== 410) break
  }
  sayOfAlerts(`Alerts are on, but a test notification could not be sent to this device (its push service answered ${status || 'nothing'}).`)
}

// What there is to say of this device's notifications: in the settings, where they are turned on and off
function sayOfAlerts(text) {
  el('set-alerts-note').textContent = text
  el('set-alerts-note').hidden = false
}

const keyBytes = (key) => Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))

// This device's subscription with its push service, handed to the server. `ask`: make
// one if there's none (a tap on the button); without it, only what's there is kept in step.
// This device taken off the server's list, by what its browser holds of the subscription or, where it holds none
// now, by the name the server gave it; and the browser's own let go. One left with the server goes on being sent to.
async function dropAlerts() {
  const sub = await app.worker?.pushManager?.getSubscription().catch(() => null)
  const which = sub ? { endpoint: sub.endpoint } : app.pushId ? { id: app.pushId } : null
  if (which) await fetch('/api/push/unsubscribe', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(which) }).catch(() => {})
  await sub?.unsubscribe().catch(() => {})
  app.pushOn = false
  app.pushId = null
}

async function syncAlerts({ ask = false } = {}) {
  try {
    if (!canPush() || Notification.permission !== 'granted') return
    // (turned off on this device: it stays off when the page is opened again, and a subscription the browser kept
    // all the same is not handed back to the server. Turned on here, it is on again.)
    if (ask) localStorage.removeItem('mc.alertsOff')
    else if (localStorage.getItem('mc.alertsOff') === '1') return void (await dropAlerts())
    const { key } = await (await fetch('/api/push')).json()
    let sub = await app.worker.pushManager.getSubscription()
    // One made for another server's key is no use to this one
    const made = sub?.options?.applicationServerKey ? btoa(String.fromCharCode(...new Uint8Array(sub.options.applicationServerKey))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') : null
    if (sub && made && made !== key) {
      await sub.unsubscribe()
      sub = null
    }
    if (!sub && ask) sub = await app.worker.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(key) })
    if (!sub) return
    const r = await fetch('/api/push/subscribe', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ subscription: sub.toJSON(), label: deviceLabel() }) })
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? 'the server refused the subscription')
    app.pushOn = true
    app.pushId = (await r.json()).id
    app.pushError = ''
  } catch (err) {
    // While the page is open it still says so itself
    app.pushOn = false
    if (ask) app.pushError = String(err?.message ?? err)
  } finally {
    renderAlertsButton()
  }
}

// How notifications stand on this device: none to be had, to be had from the Home Screen, blocked in the browser, on
// (the server sends them), shown by the page while it is open (they could not be set up to arrive otherwise), or off
function alertsState() {
  const has = 'Notification' in window
  return !has ? (needsHomeScreen() ? 'home' : 'none') : Notification.permission === 'denied' ? 'blocked' : app.pushOn ? 'on' : Notification.permission === 'granted' && !canPush() ? 'open' : Notification.permission === 'granted' && app.pushError ? 'open' : 'off'
}

// How this device's notifications stand, in the settings, in so many words, and the way to change that
// (until 2026-10-13 a button under the list said on or off too, and turned them on and off)
function renderAlertsButton() {
  const state = alertsState()
  if (state !== 'home' && state !== 'open') el('set-alerts-note').hidden = true
  el('set-alerts').hidden = state === 'none'
  el('set-alerts').dataset.state = state
  el('set-alerts-says').textContent =
    {
      home: 'On an iPhone or iPad, notifications come to ManyClaws on the Home Screen: tap Share, then Add to Home Screen, open ManyClaws from the Home Screen, and turn them on there.',
      blocked: "Blocked: notifications are turned off for this site in the browser's settings. Allow them there, and they can be turned on here.",
      on: 'On: this device is told when a session needs you, when it has finished everything it was doing, and when Claude was asked to tell you something.',
      open: 'On while this page is open. They could not be set up to arrive when it is closed.',
      off: 'Off: this device is not told when a session needs you, or when it has finished everything it was doing.',
    }[state] ?? ''
  const go = el('set-alerts-go')
  go.hidden = state === 'home' || state === 'blocked' || state === 'none'
  go.textContent = { on: 'Turn off', open: 'Try again', off: 'Turn on' }[state] ?? ''
  go.className = state === 'on' ? 'ghost' : 'primary'
}

// Notifications pressed in the settings: turned on where they are off, and off where they are on
async function alertsPressed() {
  const state = alertsState()
  if (state === 'home') return sayOfAlerts('To get notifications here: tap Share, then Add to Home Screen, open ManyClaws from the Home Screen, and turn on alerts there.')
  if (state === 'on') {
    if (!(await ask('Turn notifications off on this device?', { yes: 'Turn off' }))) return
    // (kept on the device: off is off until it is turned on here again, whatever the browser still holds)
    localStorage.setItem('mc.alertsOff', '1')
    await dropAlerts()
    return renderAlertsButton()
  }
  if (state === 'blocked') return
  if ((await Notification.requestPermission()) !== 'granted') return renderAlertsButton()
  await syncAlerts({ ask: true })
  if (app.pushOn) {
    buzz()
    testAlert()
  } else if (app.pushError) {
    sayOfAlerts('Notifications could not be set up to arrive when this page is closed (' + app.pushError + '). They are shown while it is open.')
  }
}
el('set-alerts-go').addEventListener('click', () => alertsPressed())

// ---- Streaming: a watched session sends its reply as it's written

function setPartial(text) {
  app.partial = text
  let node = el('partial')
  if (!text) return node?.remove()
  if (!node) {
    node = h('div', { id: 'partial', class: 'msg assistant tl md streaming' })
    el('messages').append(node)
    tail()
  }
  const box = el('messages')
  const nearEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 120
  node.innerHTML = rendered(text)
  if (nearEnd) scrollToEnd()
}

// While a session is open and the page is visible, keep its reply streaming
setInterval(watchCurrent, 30_000)
document.addEventListener('visibilitychange', watchCurrent)

function watchCurrent() {
  if (app.current && !document.hidden) fetch('/api/sessions/' + encodeURIComponent(app.current) + '/watch', { method: 'POST' }).catch(() => {})
}

// ---- Routing: #/s/<id> opens a session, so the phone's back button works

window.addEventListener('hashchange', route)

// The account's pages: the account itself, its password, and what does not open here with whose it is
const ACCOUNT_PAGES = ['#/account', '#/account/password', '#/account/unopened', '#/account/upgrade']

// #/s/<session> is a session as it reports; #/m/<machine>/<session> is one read from
// its transcript on a machine; #/new/<machine> starts one there; #/computer/<machine> is a
// computer's own page
function route() {
  const [path, query = ''] = location.hash.split('?')
  // (what the line across the top says depends on where the page is: the upgrade's own page says all of it itself)
  if (app.account && !el('app').hidden) showNotices()
  const live = /^#\/s\/(.+)$/.exec(path)
  const past = /^#\/m\/([^/]+)\/([^/]+)$/.exec(path)
  const fresh = /^#\/new\/([^/]+)$/.exec(path)
  el('new').hidden = !fresh
  el('setup').hidden = path !== '#/setup'
  el('account').hidden = !ACCOUNT_PAGES.includes(path)
  el('settings-page').hidden = path !== '#/settings'
  const connect = path === '#/connect'
  el('connect').hidden = !connect
  if (path !== '#/account') app.passwordSaid = ''
  // (a computer's Claude accounts had a page of their own, #/cswap/<machine>: they are a part of the computer's now)
  const swap = /^#\/cswap\/([^/]+)$/.exec(path)
  if (swap) return void location.replace('#/computer/' + swap[1])
  const computer = /^#\/computer\/([^/]+)$/.exec(path)
  el('computer').hidden = !computer
  if (!computer) closeComputer()
  if (computer) return openComputer(decodeURIComponent(computer[1]))
  const lanes = path === '#/lanes'
  el('lanes').hidden = !lanes
  if (!lanes) closeLanes()
  if (lanes) return openLanes()
  if (path === '#/setup' || ACCOUNT_PAGES.includes(path)) return openGuide(path.slice(2))
  if (path === '#/settings') return openSettings()
  if (connect) return openConnect()
  if (live) return openSession(decodeURIComponent(live[1]))
  if (past) {
    const q = new URLSearchParams(query)
    return openPast(past[1], decodeURIComponent(past[2]), { at: q.get('at') ?? '', sub: q.get('sub') ?? '', to: q.get('to') ?? '', upto: q.get('upto') ?? '', words: q.get('q') ?? '' })
  }
  if (fresh) return openNew(fresh[1])
  closeSession()
}

function closeSession() {
  clearInterval(pastTimer)
  findOpened(null)
  leaveView()
  app.current = null
  app.past = null
  document.body.classList.remove('chat-open')
  el('chat').hidden = true
  applyChatLook()
  el('empty').hidden = false
  renderList()
}

async function openSession(id) {
  clearInterval(pastTimer)
  findOpened(id)
  if (app.past || app.current !== id || !el('messages').contains(working)) {
    // The chat that was showing is put away as it is, and this one put back if it was kept
    leaveView()
    app.past = null
    app.current = id
    const left = enterView('s:' + id)
    el('messages').prepend(banner)
    tail()
    if (left !== null) el('messages').scrollTop = el('messages').scrollHeight - left
    renderChips()
    showDraft()
    watchCurrent()
  }
  app.unread.delete(id)
  document.body.classList.add('chat-open')
  el('empty').hidden = true
  el('chat').hidden = false
  applyChatLook()
  autosize()
  renderList()
  renderHeader()
  await loadMessages(id)
  if (!matchMedia('(pointer: coarse)').matches) el('input').focus()
}

// The session's rows again, from the latest: the server replaced them
function reloadMessages() {
  const box = el('messages')
  const fromEnd = box.scrollHeight - box.scrollTop
  clearRows()
  return loadMessages(app.current, { fromEnd })
}

// Nothing drawn of the open session but what's waiting to be sent
function clearRows() {
  const pending = app.pending
  blankView()
  app.pending = pending
  el('messages').replaceChildren(banner, ...pending.map((p) => p.node), working)
}

// Reads the open session's rows: the latest window of them the first time, and after
// that only what has come since the last one drawn
// (what comes back is drawn only into the view it was asked for: see viewGen)
async function loadMessages(id, { fromEnd = 0 } = {}) {
  const gen = app.viewGen
  const have = app.loaded && app.lastSeq > 0
  // (how far the stream had got when this was asked for: see where its answer is taken)
  const asOf = app.tellings
  const r = await fetch('/api/sessions/' + encodeURIComponent(id) + '/messages?limit=' + WINDOW + (have ? `&after=${app.lastSeq}&epoch=${app.epoch ?? ''}` : ''))
  if (r.status === 401) return showLogin()
  if (app.current !== id) return
  if (r.status === 404) return awaitSession(id)
  // (the server couldn't say: it's asked again shortly, while this is the chat that's open and it has no rows yet)
  if (r.status >= 500) return void setTimeout(() => app.current === id && !app.loaded && loadMessages(id), 3000)
  if (!r.ok) return
  if (app.expect?.sid === id) app.expect = null
  // (it has started: one with nothing said in it yet is waiting for its first prompt)
  el('messages').querySelector('.starting')?.remove()
  el('composer-note').hidden = true
  const data = await r.json()
  // (opened, which takes a moment for many rows: another chat may be showing by now, or this one drawn anew)
  if (app.current !== id || app.viewGen !== gen) return
  // Drawn past the session's last row, the rows drawn are not all its own: a reply to it would be taken for one drawn
  // already, and never shown. Drawn afresh
  if (have && typeof data.last === 'number' && app.lastSeq > data.last) return void reloadMessages()
  // How the session is, as the server had it when it answered: unless the stream has said
  // since this was asked for, which is how it is now. The answer can come after a word of
  // the stream's that was sent after it, and would put the session back as it was before.
  if ((app.told.get(id) ?? 0) <= asOf) app.sessions.set(id, settle(data.session))
  renderHeader()
  renderListSoon()
  // The rows drawn were renumbered on the server: what came back is the latest window, drawn afresh
  if (data.reset && app.lastSeq) clearRows()
  const box = el('messages')
  const fresh = !app.lastSeq
  const nearEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 120
  if (fresh) {
    app.firstSeq = data.messages[0]?.seq ?? 0
    app.earlier = !!data.earlier
    app.promptBefore = null
    showEarlier()
    promptBefore(id, data)
  }
  app.epoch = data.epoch ?? null
  addMessages(data.messages)
  // (and what the session said while these were on their way, after them)
  app.loaded = true
  addMessages(app.early.splice(0))
  setPartial((data.partial ?? []).map((p) => p.text + (p.pieces ?? []).join('')).join(''))
  // Drawn afresh: the end, or after a redraw the same distance from it as before. Come
  // back to: where it was left, unless that was the end
  if (fresh && fromEnd > box.clientHeight + 120) box.scrollTop = box.scrollHeight - fromEnd
  else if (fresh || nearEnd) scrollToEnd()
}

// The prompt the first of a window's rows answers (it is kept in sight above the rows).
// The server cannot tell which rows of a chat are the user's, so the page looks itself:
// back through the rows before the window, a few windows at most, for the last prompt
// among them.
async function promptBefore(id, data) {
  const first = data.messages[0]
  if (!data.earlier || !first || first.role === 'user') return
  const epoch = data.epoch
  let before = first.seq
  for (let tries = 0; tries < 3; tries++) {
    const r = await fetch(`/api/sessions/${encodeURIComponent(id)}/messages?limit=${WINDOW}&before=${before}`).catch(() => null)
    if (!r?.ok) return
    const page = await r.json()
    // (not for a chat that has been left, drawn again, or scrolled further back meanwhile)
    if (app.current !== id || page.epoch !== epoch || app.epoch !== epoch || app.firstSeq !== first.seq) return
    const prompt = page.messages.findLast((m) => m.role === 'user')
    if (prompt) return void (app.promptBefore = { seq: prompt.seq, text: String(prompt.text ?? '').slice(0, 4000) })
    if (!page.earlier || !page.messages.length) return
    before = page.messages[0].seq
  }
}

// ---- Views: a long session is read and drawn a window at a time, and the chats looked
// at lately are kept as they were drawn. Coming back to one is putting it back and
// reading what's new.

const WINDOW = 300 // rows read at a time: the latest, then earlier ones as they're scrolled to
const ROWS_KEPT = 900 // rows drawn before the oldest are let go, while the end is being followed
const VIEWS_KEPT = matchMedia('(pointer: coarse)').matches ? 3 : 6 // a phone has less room for them

const viewKey = () => (app.past ? `m:${app.past.mid}/${app.past.sid}/${app.past.sub}` : app.current ? 's:' + app.current : null)

function blankView() {
  app.viewGen++
  Object.assign(app, { lastSeq: 0, firstSeq: 0, earlier: false, epoch: null, loaded: false, early: [], promptBefore: null, pending: [], partial: '', results: new Map(), tools: new Map(), openTools: new Set(), rowKeys: new Set() })
}

// Puts the chat that's showing away, as it is
function leaveView() {
  const key = viewKey()
  const box = el('messages')
  // What was opened for the last chat is shut for the next
  el('more').closest('.chat-head').classList.remove('more-open')
  el('more').setAttribute('aria-expanded', 'false')
  el('latest').hidden = true
  if (key && (app.past ? app.past.loaded : app.lastSeq > 0)) {
    const fromEnd = box.scrollHeight - box.scrollTop
    // What follows the rows belongs to the page, not to the chat
    for (const node of [banner, working, el('partial')]) node?.remove()
    app.views.delete(key)
    app.views.set(key, { nodes: [...box.childNodes], fromEnd, past: app.past, lastSeq: app.lastSeq, firstSeq: app.firstSeq, earlier: app.earlier, epoch: app.epoch, promptBefore: app.promptBefore, pending: app.pending, results: app.results, tools: app.tools, openTools: app.openTools, rowKeys: app.rowKeys })
    for (const old of [...app.views.keys()].slice(0, Math.max(0, app.views.size - VIEWS_KEPT))) app.views.delete(old)
  }
  box.replaceChildren()
  blankView()
}

// Puts a kept chat's rows back. Gives how far from the end it was left, for the caller
// to scroll to once what the page adds around the rows is there; null when it wasn't kept.
function enterView(key) {
  const view = app.views.get(key)
  if (!view) return null
  app.views.delete(key)
  const { nodes, fromEnd, past, ...state } = view
  app.viewGen++
  Object.assign(app, state, { partial: '', loaded: true })
  el('messages').replaceChildren(...nodes)
  watchEarlier()
  refoldSoon()
  return fromEnd
}

// The way to the rows before the ones drawn, at the top of them
function showEarlier() {
  const box = el('messages')
  let button = box.querySelector(':scope > .earlier')
  if (!app.earlier) return button?.remove()
  if (!button) {
    button = h('button', { type: 'button', class: 'earlier', onclick: loadEarlierRows }, 'Earlier messages…')
    if (banner.parentNode === box) banner.after(button)
    else box.prepend(button)
  }
  watchEarlier()
}

// Scrolled to, it brings the rows before it by itself
const earlierWatch = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && entries[0].target.click(), { root: el('messages'), rootMargin: '600px 0px 0px 0px' })
function watchEarlier() {
  earlierWatch.disconnect()
  const button = el('messages').querySelector(':scope > .earlier')
  if (button) earlierWatch.observe(button)
}

// The window of rows before the first one drawn, added above it with the place on screen kept
async function loadEarlierRows() {
  const id = app.current
  if (!id || !app.earlier || app.loadingEarlier) return
  app.loadingEarlier = true
  const gen = app.viewGen
  try {
    const r = await fetch(`/api/sessions/${encodeURIComponent(id)}/messages?limit=${WINDOW}&before=${app.firstSeq}`).catch(() => null)
    if (!r?.ok || app.current !== id) return
    const data = await r.json()
    if (app.current !== id || app.viewGen !== gen) return
    if (data.epoch !== app.epoch) return void reloadMessages()
    const box = el('messages')
    const fromEnd = box.scrollHeight - box.scrollTop
    const nodes = rowNodes(data.messages, { older: true })
    app.firstSeq = data.messages[0]?.seq ?? app.firstSeq
    app.earlier = !!data.earlier && data.messages.length > 0
    app.promptBefore = null
    promptBefore(id, data)
    box.querySelector(':scope > .earlier')?.after(...nodes)
    showEarlier()
    box.scrollTop = box.scrollHeight - fromEnd
    refoldSoon()
  } finally {
    app.loadingEarlier = false
  }
}

// ---- Session list

// The list: the favorites first, in the order they were put in, with any session whose
// reminder has come due above them; then the sessions that are open, the ones that need
// someone first; then each machine with all it has. A session that is open is among the
// open ones whatever is at the top: a favorite, or one whose reminder has come due, is
// there too, as everything on a machine is under it (deon, 2026-10-29: "These sessions are
// active but not appearing on the active list").
function renderList() {
  // (a computer's own page says what the computer needs, which is read off the same sessions and machines as the list: drawn again when that has changed)
  if (app.computer?.known && app.computer.said !== computerSaid(app.computer.mid)) renderComputer()
  // (not under a row that's being moved, or pressed: see below. Eight seconds is longer than a press is held)
  if (app.dragging || Date.now() - app.pressed < 8000) return void (app.listStale = true)
  app.listStale = false
  const list = el('session-list')
  // An account with nothing connected yet is shown the way to connect something, and told when something has
  const nothing = !app.sessions.size && !app.machines.size
  el('empty-pick').hidden = nothing
  el('empty-new').hidden = !nothing
  // (the box for a computer's code, only while nothing is connected: past that, Settings and Account have it)
  el('empty-connect').hidden = !nothing
  if (nothing && !el('empty-connect').firstChild) fill(el('empty-connect'), connectBox('empty'))
  if (!el('setup').hidden && el('setup-status')) el('setup-status').replaceChildren(connectedLine())
  // (on a phone the list is all there is to see: it says so itself)
  if (nothing && !app.search.q) return redraw(list, [h('div', { class: 'empty list-empty' }, 'No computer is connected to your account yet.', h('br'), h('a', { href: '#/setup', class: 'primary button-link' }, 'Set up a computer'))])
  if (app.search.q) return redraw(list, searchNodes())
  // (the sessions whose reminders have come due, the one that came due last first)
  const due = [...app.marks.values()].filter(isDue).filter(passesKept).sort((a, b) => b.remind - a.remind)
  const first = new Set(due.map((m) => m.id))
  const all = [...app.sessions.values()]
  const favorites = app.favorites.filter(passesKept)
  // A session that is not heard from is not among the active ones, whatever the reason (its Claude Code gone with
  // nothing said, or its computer asleep: this page cannot tell which): it is with the inactive ones, and back by
  // itself when it is heard from again. One this page saw go quiet stays, dimmed, for half a minute first: a server
  // that is started again hears from nothing for a moment, and the list would empty and fill again each time.
  const quiet = (s) => !s.ended && !s.online
  const gone = (s) => quiet(s) && Date.now() - (s.quietAt ?? 0) >= QUIET_MS
  const visible = all.filter((s) => (app.showEnded || !(s.ended || gone(s)) || s.id === app.current) && passesLive(s))
  // (and the list is drawn again when the first of those has had its half minute)
  clearTimeout(app.quietTimer)
  const next = Math.min(...all.filter((s) => quiet(s) && !gone(s)).map((s) => s.quietAt + QUIET_MS - Date.now()))
  if (Number.isFinite(next)) app.quietTimer = setTimeout(renderListSoon, next + 50)
  const nodes = []
  if (due.length || favorites.length) {
    nodes.push(h('div', { class: 'group-head', 'data-key': 'favorites' }, h('span', null, 'Favorites'), optionsDone()))
    // A session whose reminder has come due is at the top of them, favorite or not, until the reminder is cleared or put off
    for (const m of due) nodes.push(favoriteRow(app.favorites.find((f) => f.id === m.id) ?? m, { due: true }))
    for (const f of favorites) if (!first.has(f.id)) nodes.push(favoriteRow(f))
  }
  if (app.sortBy !== 'standard') nodes.length = 0
  // (what it is narrowed to, over all of it, where it is)
  const narrowed = filterLine('filter')
  if (app.sortBy === 'prompts') nodes.push(...promptNodes())
  else if (app.sortBy !== 'standard') nodes.push(...flatNodes(due))
  else if (visible.length) {
    nodes.push(h('div', { class: 'group-head', 'data-key': 'active' }, h('span', null, app.showEnded ? 'Active and inactive' : 'Active'), optionsDone()))
    for (const s of visible.sort(byStanding)) nodes.push(renderRow(s))
  }
  const hidden = all.length - visible.length
  if (!nodes.length && !app.machines.size) {
    nodes.push(
      h('div', { class: 'list-empty', 'data-key': 'none' }, all.length ? `${hidden} inactive session${hidden === 1 ? '' : 's'} hidden.` : 'No sessions yet. Start Claude Code with the ManyClaws mod loaded and it shows up here.'),
    )
  }
  if (app.sortBy === 'standard') {
    const shown = (id) => !app.filter.machines.length || app.filter.machines.includes(id)
    for (const m of [...app.machines.values()].sort((a, b) => machineName(a).localeCompare(machineName(b)))) if (shown(m.id)) nodes.push(...machineNodes(m))
    // (and the computers that have no machine, where one needs something: its sessions are heard from, and no agent is)
    for (const c of looseComputers().sort((a, b) => a.name.localeCompare(b.name))) if (shown(c.id)) nodes.push(...looseNodes(c))
  }
  if (narrowed) nodes.unshift(narrowed)
  // (a grip being moved by the keys is still the one in hand once the rows are drawn again)
  const held = document.activeElement?.matches?.('.grip') ? document.activeElement.closest('.row').dataset.favorite : null
  redraw(list, nodes)
  if (held) list.querySelector(`.row.favorite[data-favorite="${CSS.escape(held)}"] .grip`)?.focus()

  const waiting = [...app.sessions.values()].filter((s) => s.state === 'attention').length
  document.title = waiting ? `(${waiting}) ManyClaws` : 'ManyClaws'
  // On the icon of the app, where the page is kept as one
  if (waiting !== app.badge) {
    app.badge = waiting
    try {
      ;(waiting ? navigator.setAppBadge?.(waiting) : navigator.clearAppBadge?.())?.catch(() => {})
    } catch {}
  }
}

// The list in an order of everything (SORTS): each session once, from what is reporting (the inactive too), the
// favorites, and every computer's past sessions as read so far; a reminder that has come due still first, as in the
// list as it stands. With no headings, a past session's tile says which computer it is on. Under them, the way to more
// of every computer's past sessions.
function flatNodes(due) {
  const all = new Map()
  for (const s of app.sessions.values()) all.set(s.id, { s, live: true })
  for (const c of app.catalog.values()) for (const s of c.sessions ?? []) if (!all.has(s.id)) all.set(s.id, { s })
  for (const f of app.favorites) if (!all.has(f.id)) all.set(f.id, { s: { ...f, lastActivity: 0, known: false } })
  for (const [id, x] of all) if (!(x.live ? passesLive(x.s) : passesKept(x.s))) all.delete(id)
  const first = new Set(due.map((m) => m.id))
  const at = SORTS[app.sortBy].at
  const nodes = due.map((m) => favoriteRow(app.favorites.find((f) => f.id === m.id) ?? m, { due: true }))
  const rest = [...all.values()].filter((x) => !first.has(x.s.id)).sort((a, b) => at(b) - at(a) || (a.s.id < b.s.id ? -1 : 1))
  for (const x of rest) nodes.push(x.live ? renderRow(x.s) : pastRow(x.s, { where: true }))
  const more = [...app.catalog.entries()].filter(([, c]) => c.more)
  if (more.length) nodes.push(h('button', { type: 'button', class: 'more-link', 'data-key': 'more:all', onclick: () => more.forEach(([mid]) => loadCatalog(mid, true)) }, 'Earlier sessions…'))
  if (!nodes.length) nodes.push(h('div', { class: 'list-empty', 'data-key': 'none' }, filterCount() ? 'None of the sessions read so far match the filter.' : 'No sessions yet.'))
  return nodes
}

// ---- Prompts (flat), an order of the list (SORTS): not sessions but the prompts typed to them, each a row of its own,
// on every computer whose agent keeps them (prompts.recent: a person's, in Claude Code or on a page, not a task's word or
// another session's), put together, the latest first, the last PROMPTS_MAX of them. Each with the last thing Claude said
// to it, under the name of its session and where it is; a press opens the session there, as a search hit does. Read
// when it is chosen and when the page is, and again a moment after a prompt or a reply is heard of.
const PROMPTS_MAX = 1000
const PROMPT_CHARS = 300 // as much of each as a tile shows, at three lines
const PROMPTS_AGAIN_MS = 4000
async function loadPrompts() {
  const asked = Date.now()
  app.prompts = { ...(app.prompts ?? { items: [] }), asked, loading: true }
  const sealed = await sealFor({ limit: PROMPTS_MAX, chars: PROMPT_CHARS })
  if (!sealed) return void ((app.prompts = { items: [], locked: true, asked }), app.sortBy === 'prompts' && renderListSoon())
  const r = await fetch('/api/prompts?c=' + encodeURIComponent(sealed)).catch(() => null)
  if (app.prompts?.asked !== asked) return
  if (!r?.ok) return void ((app.prompts = { ...app.prompts, loading: false, failed: true }), app.sortBy === 'prompts' && renderListSoon())
  const data = await r.json()
  const items = []
  const missed = []
  let indexing = 0
  for (const x of data.results ?? []) {
    const got = x.r && typeof x.r === 'object' ? x.r : null
    // (one that answered with nothing this page can open, or with nothing at all: said, not taken for one with none)
    if (!got || !Array.isArray(got.prompts)) missed.push(x.machine?.name ?? 'a computer')
    indexing += got?.indexing ?? 0
    for (const p of Array.isArray(got?.prompts) ? got.prompts : []) {
      // (a search this page asked Haiku for is no prompt anyone typed)
      if (typeof p?.uuid !== 'string' || typeof p.text !== 'string' || p.text.startsWith(HAIKU_SAYS)) continue
      items.push({ ...p, mid: x.machine?.id, machine: x.machine?.name ?? '', session: got.sessions?.[p.sid] ?? {} })
    }
  }
  items.sort((a, b) => b.ts - a.ts || (a.uuid < b.uuid ? -1 : 1))
  app.prompts = { items: items.slice(0, PROMPTS_MAX), asked, loaded: Date.now(), indexing, unreachable: data.unreachable ?? [], missed }
  if (app.sortBy === 'prompts') renderList()
}
// (once in a few seconds at the most: the end of a burst of them is read too. And once more a little after, for a
// computer whose agent had not read what was written there yet)
function promptsSoon(again = true) {
  if (app.promptsTimer) return
  const since = Date.now() - (app.prompts?.asked ?? 0)
  app.promptsTimer = setTimeout(async () => {
    app.promptsTimer = 0
    if (app.sortBy !== 'prompts') return
    await loadPrompts()
    if (again) setTimeout(() => promptsSoon(false), PROMPTS_AGAIN_MS)
  }, Math.max(PROMPTS_AGAIN_MS - since, 1500))
}
document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && app.sortBy === 'prompts' && promptsSoon())

function promptNodes() {
  const got = app.prompts ?? { items: [], loading: true }
  const shown = got.items.filter(passesPrompt)
  const nodes = shown.map(promptRow)
  const say = (key, text) => nodes.push(h('div', { class: 'list-empty', 'data-key': 'prompts:' + key }, text))
  if (got.locked) say('locked', NO_KEY_MACHINE)
  else if (!got.items.length) say('none', got.loading ? 'Reading the prompts on your computers…' : got.failed ? 'The prompts could not be read: the server did not answer.' : 'No prompts yet.')
  else if (!shown.length) say('none', 'None of the prompts match the filter.')
  // What is not in it, and why: a computer that did not answer, one that is not online, one whose agent is from before
  // it kept prompts, and one with no agent at all
  const machines = [...app.machines.values()]
  const older = machines.filter((m) => m.online && !(m.capabilities ?? []).includes('prompts')).map(machineName)
  const offline = machines.filter((m) => !m.online).map(machineName)
  const loose = looseComputers().map((c) => c.name)
  if (got.unreachable?.length) say('unreachable', 'Not read (it did not answer): ' + got.unreachable.join(', '))
  if (got.missed?.length) say('missed', 'Not read (what it answered did not come through): ' + got.missed.join(', '))
  if (offline.length) say('offline', 'Not read (offline): ' + offline.join(', '))
  if (older.length) say('older', 'Not read (its ManyClaws agent is from before it kept prompts: update it from its page): ' + older.join(', '))
  if (loose.length) say('loose', 'Not read (no ManyClaws agent): ' + loose.join(', '))
  if (got.indexing) say('indexing', `Still indexing ${got.indexing} files; more may turn up.`)
  return nodes
}
// One prompt: what was typed, and when; the last thing Claude said to it, after the mark; and under them the name of its
// session, and where that is (as this device's tiles say it) (deon, 2026-10-26: "the top line should be the prompt you
// typed ... Then reply after > ... and then server name and session below that")
function promptRow(x) {
  const live = app.sessions.get(x.sid)
  const name = markOf(x.sid)?.name || live?.title || indexTitle(x.session) || folderOf(x.session.cwd) || x.sid.slice(0, 8)
  const m = app.machines.get(x.mid)
  const sub = app.tile.where ? dotted(name, folderOf(x.session.cwd), whereLabel(m ? machineName(m) : x.machine, x.mid)) : [name]
  const here = app.past?.sid === x.sid && app.past.at === x.uuid
  const state = live && !live.ended && live.online ? standing(live) : 'past'
  return h(
    'a',
    { class: 'row prompt-row' + (here ? ' active' : ''), 'data-key': `prompt:${x.mid}/${x.sid}/${x.uuid}`, href: `#/m/${x.mid}/${encodeURIComponent(x.sid)}?at=${encodeURIComponent(x.uuid)}` },
    h('span', { class: 'dot ' + state, title: STATE_LABEL[state] ?? 'Not running' }),
    h(
      'div',
      { class: 'row-main' },
      h('div', { class: 'row-top' }, h('span', { class: 'row-title', title: x.text }, x.text), app.tile.time && h('span', { class: 'row-time', title: 'You typed it ' + whenText(x.ts) }, ago(x.ts))),
      // (one not answered yet keeps the line, empty, so that every row is as tall as the others)
      h('div', { class: 'row-prompt' }, x.reply?.text && h('span', { class: 'row-prompt-mark', 'aria-hidden': 'true' }, '❯'), h('span', { class: 'row-said' }, x.reply?.text ?? '')),
      h('div', { class: 'row-sub' }, sub),
    ),
  )
}

// ---- The Timeline (#/lanes): every session of the last week, on every computer whose agent keeps it, as a lane of its
// own, side by side, so that what was done when can be read across them (deon, 2026-10-29). A lane is a column of
// blocks, each a stretch of its session on one thing in a few words, which Claude Haiku made on that computer where it
// was turned on there (lanes.mjs in the agent), and otherwise rough ones, named by their first prompts. The latest is
// at the top, every lane on the same clock, which is given at the left; a stretch where nothing was said anywhere is
// drawn short, as a faint break that says how long it was. The lane with the latest in it is at the left, so that the
// lanes' tops step down from left to right, and the order is worked out again once in half an hour, not as each goes
// on (deon, 2026-10-30: "at least after 30 minutes it will form a church organ"). Lines join a session to the one it
// was forked from, and a block to one in another session that carries on with the same thing soon after. A press on a
// block opens its session there, as a search hit does. It takes the whole window; on a phone, two lanes at a time, which
// fill its width and are swiped sideways a lane at a time (deon, 2026-10-30: "Support this on the phone as well with 2
// lanes and left-right scrolling").
const LANES_DAYS = 7
const LANES_ORDER_MS = 30 * 60_000 // how long the lanes keep their order (deon: "only update this sort order once every 30 mins")
const LANES_AGAIN_MS = 60_000 // how often what the computers have is read again while the Timeline is open
const LANE_W = [176, 280] // how wide a lane is, at the least and the most
const LANES_AXIS = 84 // the clock at the left
const LANES_AXIS_PHONE = 58 // (on a phone, where its days are said shorter)
const LANES_PHONE = 2 // how many lanes a phone shows side by side
const lanesAxis = () => (phoneLayout() ? LANES_AXIS_PHONE : LANES_AXIS)
// How near the lanes are drawn, their width and the clock's hours together, a step at a time from a third to three times
// as near: pinched on a phone; on a desktop the buttons in the head, + and -, and Ctrl with the wheel or a trackpad's
// pinch (deon, 2026-10-31: "allow the timeline to be zoomed in and out, mostly for phone but for desktop as well"). Kept
// on the device. A phone shows as many lanes as fill its width at the step: two to begin with, four at a half, one at
// twice
const LANES_ZOOMS = [1 / 3, 1 / 2, 2 / 3, 1, 3 / 2, 2, 3]
const LANES_ZOOM_AT = LANES_ZOOMS.indexOf(1)
const LANE_W_LEAST = 64 // (the narrowest a lane is drawn, however far it is zoomed out)
function lanesZoomAt() {
  let at = LANES_ZOOM_AT
  try {
    at = Number(localStorage.getItem('mc.lanesZoom') ?? LANES_ZOOM_AT)
  } catch {}
  return Number.isInteger(at) && at >= 0 && at < LANES_ZOOMS.length ? at : LANES_ZOOM_AT
}
const lanesOnPhone = (zoom) => Math.max(1, Math.min(6, Math.round(LANES_PHONE / zoom)))
const LANE_MIN = 24 // the least a block is drawn tall, to say anything in
const LANES_BREAK_MS = 45 * 60_000 // a stretch with nothing said anywhere that is drawn as a break
const LANES_BREAK_PX = 42 // (room in it for how long it was, over the day the clock says under it)
const LANES_LINK_MS = 3 * 3600_000 // a block carries on with one in another session that ended at most this long before it

async function loadLanes() {
  const asked = Date.now()
  app.lanes = { ...(app.lanes ?? { items: [] }), asked, loading: true }
  const sealed = await sealFor({ since: asked - LANES_DAYS * 86400_000 })
  if (!sealed) return void ((app.lanes = { ...app.lanes, items: [], locked: true, loading: false }), renderLanes(), renderLanesHaiku())
  const r = await fetch('/api/lanes?c=' + encodeURIComponent(sealed)).catch(() => null)
  if (app.lanes?.asked !== asked) return
  if (!r?.ok) return void ((app.lanes = { ...app.lanes, loading: false, failed: true }), renderLanes(), renderLanesHaiku())
  const data = await r.json()
  const items = []
  const computers = []
  const missed = []
  for (const x of data.results ?? []) {
    const got = x.r && typeof x.r === 'object' ? x.r : null
    if (!got || !Array.isArray(got.sessions)) {
      missed.push(x.machine?.name ?? 'a computer')
      continue
    }
    const mid = x.machine?.id
    computers.push({ mid, name: x.machine?.name ?? '', on: got.on === true, pending: Number(got.pending) || 0, working: got.working ?? null, why: typeof got.why === 'string' ? got.why : '', indexing: got.indexing ?? 0 })
    for (const s of got.sessions) {
      if (typeof s?.sid !== 'string' || !Array.isArray(s.blocks)) continue
      // (a block is a minute long at the least, so that it has a place on the clock; none goes on past now, nor past the
      // start of the next in its lane, which it would be drawn over)
      const blocks = s.blocks
        .filter((b) => typeof b?.uuid === 'string' && Number.isFinite(b.ts))
        .sort((a, b) => a.ts - b.ts)
        .map((b, i, all) => ({ ...b, end: Math.max(b.ts, Math.min(asked, all[i + 1]?.ts ?? Infinity, Math.max(b.ts + 60_000, Number(b.end) || 0))), n: Number(b.n) || 1, says: String(b.says ?? ''), tags: Array.isArray(b.tags) ? b.tags.map(String) : [] }))
      if (blocks.length) items.push({ ...s, key: `${mid}/${s.sid}`, mid, machine: x.machine?.name ?? '', blocks })
    }
  }
  app.lanes = { items, computers, asked, loaded: Date.now(), unreachable: data.unreachable ?? [], missed }
  renderLanes()
  renderLanesHaiku()
}

async function openLanes() {
  leaveChat()
  document.body.classList.add('lanes-open')
  app.lanesIntroShown = false
  renderLanes()
  clearInterval(app.lanesTimer)
  app.lanesTimer = setInterval(() => !document.hidden && loadLanes(), LANES_AGAIN_MS)
  // (which computers the account has is known once the stream has said: a page opened here asks them after that)
  await snapshotSeen
  if (document.body.classList.contains('lanes-open')) loadLanes()
}
function closeLanes() {
  if (!document.body.classList.contains('lanes-open')) return
  document.body.classList.remove('lanes-open')
  clearInterval(app.lanesTimer)
  app.lanesTimer = 0
}
document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && document.body.classList.contains('lanes-open') && loadLanes())

// The lanes in the order they keep for half an hour: the one with the latest in it first, so that their tops step down
// from left to right, as each was when that was last worked out (`rank`: when its latest was then; kept on the device,
// as the list's order is). A session that has come since is put by when its latest was as it came, and keeps that too.
// The order is worked out again only from what the computers said in the last few minutes (`fresh`): not from what was
// read the last time the Timeline was open, which is drawn while it is read again. A lane whose computer did not answer
// then keeps what it had, for when it does
function lanesInOrder(items, fresh) {
  const latest = (x) => Math.max(0, ...x.blocks.map((b) => b.end))
  let kept = null
  try {
    kept = JSON.parse(localStorage.getItem('mc.lanesOrder'))
  } catch {}
  const now = Date.now()
  if (!kept?.rank || typeof kept.rank !== 'object' || !Number.isFinite(kept.at)) kept = { at: 0, rank: {} }
  if (fresh && !(now - kept.at < LANES_ORDER_MS)) {
    // (one gone from the week is let go)
    const rank = Object.fromEntries(Object.entries(kept.rank).filter(([, t]) => t >= now - LANES_DAYS * 86400_000))
    for (const x of items) rank[x.key] = latest(x)
    kept = { at: now, rank }
  } else for (const x of items) kept.rank[x.key] ??= latest(x)
  try {
    localStorage.setItem('mc.lanesOrder', JSON.stringify(kept))
  } catch {}
  return [...items].sort((a, b) => kept.rank[b.key] - kept.rank[a.key])
}

// The clock, from now at the top down to the first block: each stretch between two times something began or ended is
// as tall as it was long, less so the longer it was (a busy hour has room for all that went on in it), and one where
// nothing was said anywhere for long is a break. Then every block is made tall enough to say something in. `y(t)` is
// where a time is drawn; `breaks` and `ticks` are what the clock at the left says
function lanesClock(items, now, zoom = 1) {
  const all = items.flatMap((x) => x.blocks)
  const times = [...new Set([now, ...all.flatMap((b) => [b.ts, b.end])])].sort((a, b) => b - a)
  // (each stretch, newest first: [times[i], times[i + 1]], and whether any block is on then)
  const heights = []
  const busy = []
  for (let i = 0; i < times.length - 1; i++) {
    const [top, bottom] = [times[i], times[i + 1]]
    const on = all.some((b) => b.ts <= bottom && b.end >= top)
    const minutes = (top - bottom) / 60_000
    busy.push(on)
    heights.push(on ? Math.max(4, 9 * Math.sqrt(minutes)) * zoom : top - bottom >= LANES_BREAK_MS ? LANES_BREAK_PX : Math.max(2, 3 * Math.sqrt(minutes)) * zoom)
  }
  const index = new Map(times.map((t, i) => [t, i]))
  // (a block too short to say anything in has the stretches it spans made taller)
  for (const b of [...all].sort((a, b) => b.end - a.end)) {
    const [from, to] = [index.get(b.end), index.get(b.ts)]
    let tall = 0
    for (let i = from; i < to; i++) tall += heights[i]
    if (tall >= LANE_MIN) continue
    if (from === to) continue
    for (let i = from; i < to; i++) heights[i] *= LANE_MIN / tall
  }
  const top = 34 // (room over the latest for the day it is)
  const ys = [top]
  for (const h of heights) ys.push(ys.at(-1) + h)
  const y = (t) => {
    if (t >= times[0]) return top
    if (t <= times.at(-1)) return ys.at(-1)
    let lo = 0
    let hi = times.length - 1
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1
      if (times[mid] >= t) lo = mid
      else hi = mid
    }
    return ys[lo] + ((times[lo] - t) / (times[lo] - times[hi] || 1)) * (ys[hi] - ys[lo])
  }
  const breaks = []
  for (let i = 0; i < heights.length; i++) if (!busy[i] && times[i] - times[i + 1] >= LANES_BREAK_MS) breaks.push({ y: ys[i], h: heights[i], from: times[i + 1], to: times[i] })
  // What the clock says: at the top of each stretch between breaks, the time (and the day where it is another), and the
  // hours in it where there is room
  const ticks = []
  const day = (t) => new Date(t).toDateString()
  const add = (t, at, strong) => {
    const last = ticks.at(-1)
    if (last && at - last.y < 15 && !strong) return
    if (last && at - last.y < 15) ticks.pop()
    ticks.push({ y: at, t, day: !last || day(last.t) !== day(t) })
  }
  const gaps = new Set(breaks.map((b) => b.to))
  const below = new Set(breaks.map((b) => b.from))
  for (let i = 0; i < times.length; i++) {
    if (i === 0 || below.has(times[i])) add(times[i], ys[i], true)
    if (i === times.length - 1) break
    // (the hours inside this stretch, newest first; a break has none)
    if (!busy[i] && gaps.has(times[i])) continue
    const hour = new Date(times[i])
    hour.setMinutes(0, 0, 0)
    for (let t = hour.getTime(); t > times[i + 1]; t -= 3600_000) if (t < times[i]) add(t, y(t), false)
  }
  // (and the other way: the time drawn at a height)
  const at = (yy) => {
    if (yy <= ys[0]) return times[0]
    if (yy >= ys.at(-1)) return times.at(-1)
    let i = 0
    while (ys[i + 1] < yy) i++
    return times[i] - ((yy - ys[i]) / (ys[i + 1] - ys[i] || 1)) * (times[i] - times[i + 1])
  }
  return { y, at, height: ys.at(-1) + 20, breaks, ticks }
}

// How long a break was, said short
function lanesGap(ms) {
  const h = Math.round(ms / 3600_000)
  if (ms < 3600_000) return Math.round(ms / 60_000) + ' min'
  if (h < 24) return h + ' h'
  const d = Math.floor(h / 24)
  return `${d} day${d === 1 ? '' : 's'}` + (h % 24 ? ` ${h % 24} h` : '')
}

// Which blocks carry on with one in another session: the same thing, by the words of what each was about (each word
// counting for less the more blocks have it), soon after; the best one for each, and each block on one line at most
const LANES_STOP = new Set(['the', 'a', 'an', 'and', 'or', 'of', 'for', 'to', 'in', 'on', 'at', 'with', 'from', 'by', 'it', 'its', 'is', 'why', 'how', 'what', 'into', 'up', 'out', 'new', 'fix', 'fixing', 'add', 'adding', 'check', 'checking', 'make', 'making', 'more'])
const lanesWords = (b) => new Set([...b.tags, b.says].join(' ').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 2 && !LANES_STOP.has(w)))
function lanesLinks(items) {
  const blocks = items.flatMap((x) => x.blocks.filter((b) => !b.rough && !b.cont).map((b) => ({ x, b, words: lanesWords(b) })))
  const many = new Map()
  for (const { words } of blocks) for (const w of words) many.set(w, (many.get(w) ?? 0) + 1)
  const weight = (w) => Math.log((blocks.length + 1) / (many.get(w) ?? 1))
  const sum = (words) => [...words].reduce((n, w) => n + weight(w), 0)
  const links = []
  const used = new Set()
  for (const to of blocks) {
    let best = null
    for (const from of blocks) {
      // (from the one that began first: two sessions on the same thing at the same time are joined once)
      if (from.x === to.x || used.has(from.b) || from.b.ts >= to.b.ts || from.b.end > to.b.ts + 10 * 60_000 || to.b.ts - from.b.end > LANES_LINK_MS) continue
      // (a fork's own line says it already)
      if (to.x.fork?.from === from.x.sid || from.x.fork?.from === to.x.sid) continue
      const shared = [...to.words].filter((w) => from.words.has(w))
      const score = sum(shared) / Math.max(1e-9, Math.min(sum(from.words), sum(to.words)))
      if (shared.length >= 2 && score >= 0.45 && (!best || score > best.score)) best = { from, score }
    }
    if (!best) continue
    used.add(best.from.b)
    links.push({ from: best.from, to })
  }
  return links
}

const SVG_NS = 'http://www.w3.org/2000/svg'
function svgOf(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag)
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v)
  return node
}

// (an eye, drawn as the page's other icons are)
function eyeIcon() {
  const svg = svgOf('svg', { viewBox: '0 0 20 20', width: 14, height: 14, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.6, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })
  svg.append(svgOf('path', { d: 'M1.75 10S4.75 4.25 10 4.25 18.25 10 18.25 10 15.25 15.75 10 15.75 1.75 10 1.75 10Z' }), svgOf('circle', { cx: 10, cy: 10, r: 2.75 }))
  return svg
}

function renderLanes() {
  const box = el('lanes-body')
  if (!box || el('lanes').hidden) return
  const got = app.lanes ?? { items: [], loading: true }
  renderLanesSays(got)
  if (got.locked) return fill(box, h('div', { class: 'list-empty' }, NO_KEY_MACHINE))
  if (!got.items.length) return fill(box, h('div', { class: 'list-empty' }, got.loading ? 'Reading the last week on your computers…' : got.failed ? 'The Timeline could not be read: the server did not answer.' : 'Nothing was said in a session on your computers in the last week.'))
  // (as far as the filter lets them: the order is the one they keep, of all of them)
  const shown = new Set(got.items.filter(passesLane).map((x) => x.key))
  if (!shown.size) return fill(box, h('div', { class: 'list-empty' }, 'None of the last week’s sessions match the filter.'))
  const now = Date.now()
  const lanes = lanesInOrder(got.items, now - (got.loaded || 0) < 2 * LANES_AGAIN_MS).filter((x) => shown.has(x.key))
  const zoomAt = lanesZoomAt()
  const zoom = LANES_ZOOMS[zoomAt]
  const clock = lanesClock(lanes, now, zoom)
  const phone = phoneLayout()
  const clockWide = lanesAxis()
  el('lanes').style.setProperty('--lanes-axis', clockWide + 'px')
  el('lanes-zoom-in').disabled = zoomAt === LANES_ZOOMS.length - 1
  el('lanes-zoom-out').disabled = zoomAt === 0
  // (on a phone, as many as fill its width at this zoom: two at first)
  const wide = phone
    ? Math.floor((box.clientWidth - clockWide) / Math.min(lanesOnPhone(zoom), lanes.length))
    : Math.max(LANE_W_LEAST, Math.round(zoom * Math.min(LANE_W[1], Math.max(LANE_W[0], Math.floor((box.clientWidth - LANES_AXIS - 2) / lanes.length)))))
  app.lanesView = { clock, wide, clockWide }
  const place = new Map(lanes.map((x, i) => [x.key, i]))
  const middle = (x) => place.get(x.key) * wide + wide / 2
  const timeOf = (ts) => new Date(ts).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
  // (on a phone, the weekday and the day of the month: Fri 30)
  const dayOf = (ts) => (phone ? `${new Date(ts).toLocaleDateString(undefined, { weekday: 'short' })} ${new Date(ts).getDate()}` : new Date(ts).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' }))
  // The heads: what each session is called, where it is, and what it was forked from, under a line in its computer's
  // color, as are its lane and its blocks (deon, 2026-10-30: "It used to show in the colors of my machines")
  const nameOf = (x) => markOf(x.sid)?.name || app.sessions.get(x.sid)?.title || indexTitle(x) || folderOf(x.cwd) || x.sid.slice(0, 8)
  const heads = lanes.map((x) => {
    const live = app.sessions.get(x.sid)
    const name = nameOf(x)
    const m = app.machines.get(x.mid)
    const parent = x.fork && got.items.find((y) => y.mid === x.mid && y.sid === x.fork.from)
    const from = x.fork && (parent ? nameOf(parent) : markOf(x.fork.from)?.name || app.sessions.get(x.fork.from)?.title || '')
    const state = live && !live.ended && live.online ? standing(live) : 'past'
    return h(
      'a',
      { class: 'lane-head', 'data-key': x.key, 'data-color': m?.color || null, href: `#/m/${x.mid}/${encodeURIComponent(x.sid)}`, title: name, style: { width: wide + 'px' } },
      h('span', { class: 'lane-name' }, h('span', { class: 'dot ' + state, title: STATE_LABEL[state] ?? 'Not running' }), h('span', { class: 'lane-title' }, name)),
      h('span', { class: 'lane-where' }, dotted(folderOf(x.cwd), whereLabel(m ? machineName(m) : x.machine, x.mid))),
      x.fork && h('span', { class: 'lane-fork', title: 'Forked from ' + (from || 'another session') }, '↳ ', from || 'another session'),
    )
  })
  // The blocks: what each was about, and under it, where there is room, when and how long; an eye at the top of each,
  // which opens what was said in it
  const cols = lanes.map((x) =>
    h(
      'div',
      { class: 'lane', 'data-key': x.key, 'data-color': app.machines.get(x.mid)?.color || null, style: { left: place.get(x.key) * wide + 'px', width: wide + 'px' } },
      x.blocks.map((b, i) => {
        const top = clock.y(b.end)
        const tall = Math.max(LANE_MIN - 2, clock.y(b.ts) - top - 2)
        const span = `${timeOf(b.ts)}${b.end - b.ts >= 2 * 60_000 ? ' – ' + timeOf(b.end) : ''}`
        const about = [b.rough ? `${b.says || 'No prompt'} (not read by Claude Haiku yet: named by its first prompt)` : b.says, `${dayOf(b.ts)}, ${span}`, `${b.n} turn${b.n === 1 ? '' : 's'}`, b.tags.join(', ')].filter(Boolean).join('\n')
        const key = `${x.key}/${b.uuid}`
        // (as many lines of what it was about as it has room for, whole; and the line of when under them where there is
        // room for that as well)
        const lines = Math.max(1, Math.floor((tall - 8) / 16.25))
        const when = tall >= 44 && lines >= 2
        return h(
          'div',
          { class: 'lane-block' + (b.rough ? ' rough' : '') + (b.cont ? ' cont' : '') + (tall < 40 ? ' short' : '') + (app.lanesPeek?.key === key ? ' peeking' : ''), 'data-key': key, style: { top: top + 'px', height: tall + 'px', '--lines': String(when ? lines - 1 : lines) } },
          // (opened at it, with a line beside it in the chat to where the next block begins, or to the end)
          h('a', { class: 'lane-open', href: `#/m/${x.mid}/${encodeURIComponent(x.sid)}?at=${encodeURIComponent(b.uuid)}&upto=${encodeURIComponent(x.blocks[i + 1]?.uuid ?? 'end')}`, title: about }, h('span', { class: 'lane-says' }, b.says || 'No prompt'), when && h('span', { class: 'lane-span' }, span, b.n > 1 ? ` · ${b.n} turns` : '')),
          h('button', { type: 'button', class: 'lane-eye', title: 'What was said in it', 'aria-label': 'What was said in it', 'aria-expanded': String(app.lanesPeek?.key === key), onclick: () => lanePeek(x, b, x.blocks[i + 1] ?? null, key) }, eyeIcon()),
        )
      }),
    ),
  )
  // The lines: from where a session was forked to its first block, and from a block to the one that carries it on
  const width = lanes.length * wide
  const svg = svgOf('svg', { class: 'lane-links', width, height: clock.height, viewBox: `0 0 ${width} ${clock.height}`, 'aria-hidden': 'true' })
  const curve = (x1, y1, x2, y2, kind) => {
    const bend = Math.max(18, Math.abs(y1 - y2) / 2)
    svg.append(svgOf('path', { class: 'lane-link ' + kind, d: `M ${x1} ${y1} C ${x1} ${y1 - bend}, ${x2} ${y2 + bend}, ${x2} ${y2}` }))
    svg.append(svgOf('circle', { class: 'lane-link-end ' + kind, cx: x1, cy: y1, r: 3 }))
    svg.append(svgOf('circle', { class: 'lane-link-end ' + kind, cx: x2, cy: y2, r: 2 }))
  }
  const oldest = Math.min(...lanes.map((x) => x.blocks[0].ts))
  for (const x of lanes) {
    const parent = x.fork && lanes.find((y) => y.mid === x.mid && y.sid === x.fork.from)
    const first = x.blocks[0]
    // (one forked before the week the Timeline shows says so in its head, and has no line)
    if (!parent || !first || x.fork.at < oldest) continue
    curve(middle(parent), clock.y(x.fork.at), middle(x), clock.y(first.ts), 'fork')
  }
  for (const { from, to } of lanesLinks(lanes)) curve(middle(from.x), clock.y(from.b.end), middle(to.x), clock.y(to.b.ts), 'same')
  // The clock: the day in the serif where it begins, the hours under it, each hour a faint line across every lane; and
  // the breaks, across every lane, with how long each was
  const axis = h(
    'div',
    { class: 'lanes-axis', style: { height: clock.height + 'px' } },
    // (the latest is now, said as that)
    clock.ticks.map((t) => h('span', { class: 'lanes-tick' + (t.day ? ' day' : '') + (t.t === now ? ' now' : ''), style: { top: t.y + 'px' } }, t.day && h('b', null, dayOf(t.t)), t.t === now ? h('span', { class: 'lanes-now-word' }, 'now') : timeOf(t.t))),
    clock.breaks.map((b) => h('span', { class: 'lanes-gap', style: { top: b.y + 3 + 'px' }, title: `Nothing was said in any of these sessions from ${dayOf(b.from)}, ${timeOf(b.from)} to ${timeOf(b.to)}` }, lanesGap(b.to - b.from))),
  )
  const area = h(
    'div',
    { class: 'lanes-area', style: { width: width + 'px', height: clock.height + 'px' } },
    clock.ticks.filter((t) => t.t !== now).map((t) => h('div', { class: 'lanes-hour' + (t.day ? ' day' : ''), style: { top: t.y + 'px' } })),
    clock.breaks.map((b) => h('div', { class: 'lanes-break', style: { top: b.y + 'px', height: b.h + 'px' } })),
    h('div', { class: 'lanes-now', style: { top: clock.y(now) + 'px' } }),
    svg,
    cols,
  )
  const left = box.scrollLeft
  const down = box.scrollTop
  fill(box, h('div', { class: 'lanes-grid', style: { gridTemplateColumns: `${clockWide}px ${width}px` } }, h('div', { class: 'lanes-corner' }), h('div', { class: 'lanes-heads' }, heads), axis, area))
  box.scrollLeft = left
  box.scrollTop = down
  showPeek()
  lanesEdges()
}

// ---- Left and right: the lanes are wider than the window as soon as there are more than a few. Over the heads, the
// wheel goes sideways; the arrow keys do; the background is dragged with the mouse; and at each side where there are
// more lanes, a button that goes a window's width that way (deon, 2026-10-29: "you need to add left to right scrolling
// in the timeline")
function lanesEdges() {
  const box = el('lanes-body')
  const more = box.scrollWidth - box.clientWidth
  el('lanes-left').hidden = !(box.scrollLeft > 4)
  el('lanes-right').hidden = !(more - box.scrollLeft > 4)
}
function lanesSideways(by) {
  const box = el('lanes-body')
  box.scrollBy({ left: by, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
}
// (a window's width, less a little so that a lane in sight before is in sight after; on a phone, where the lanes come to
// rest each at the clock, the lanes in sight)
const lanesPage = () => {
  const box = el('lanes-body')
  const lane = document.querySelector('#lanes .lane')?.offsetWidth || LANE_W[0]
  return phoneLayout() ? Math.max(1, Math.round((box.clientWidth - lanesAxis()) / lane)) * lane : Math.max(160, box.clientWidth - LANES_AXIS - 80)
}
el('lanes-left').addEventListener('click', () => lanesSideways(-lanesPage()))
el('lanes-right').addEventListener('click', () => lanesSideways(lanesPage()))
el('lanes-body').addEventListener('scroll', () => lanesEdges(), { passive: true })
window.addEventListener('resize', () => !el('lanes').hidden && renderLanes())
el('lanes-body').addEventListener(
  'wheel',
  (ev) => {
    // (Ctrl with the wheel, or a trackpad's pinch, which comes as that: nearer or further, a step for so much of it)
    if (ev.ctrlKey) {
      ev.preventDefault()
      if (Math.sign(ev.deltaY) !== Math.sign(lanesWheel)) lanesWheel = 0
      lanesWheel += ev.deltaY
      if (Math.abs(lanesWheel) >= 40) {
        lanesZoomBy(lanesWheel < 0 ? 1 : -1, ev.clientX, ev.clientY)
        lanesWheel = 0
      }
      return
    }
    if (ev.shiftKey || Math.abs(ev.deltaX) >= Math.abs(ev.deltaY) || !ev.target.closest?.('.lanes-heads')) return
    ev.preventDefault()
    el('lanes-body').scrollLeft += ev.deltaY
  },
  { passive: false },
)
document.addEventListener('keydown', (ev) => {
  if (el('lanes').hidden || ev.altKey || ev.ctrlKey || ev.metaKey || ev.target.closest?.('input, textarea, select, [contenteditable], dialog')) return
  if (ev.key === 'Escape' && app.lanesPeek) return void (ev.preventDefault(), closePeek())
  const lane = document.querySelector('#lanes .lane')?.offsetWidth || LANE_W[0]
  if (ev.key === '+' || ev.key === '=' || ev.key === '-' || ev.key === '_') return void (ev.preventDefault(), lanesZoomBy(ev.key === '+' || ev.key === '=' ? 1 : -1))
  if (ev.key === 'ArrowRight' || ev.key === 'ArrowLeft') {
    ev.preventDefault()
    lanesSideways((ev.key === 'ArrowRight' ? 1 : -1) * (ev.shiftKey ? lanesPage() : lane))
  }
})
// Nearer or further by `by` steps, about a point on the screen (where the fingers or the pointer are; else the middle of
// the lanes): what was drawn there is drawn there still
let lanesWheel = 0
function lanesZoomBy(by, fx, fy) {
  const from = lanesZoomAt()
  const to = Math.max(0, Math.min(LANES_ZOOMS.length - 1, from + by))
  if (to === from || el('lanes').hidden) return
  const box = el('lanes-body')
  const r = box.getBoundingClientRect()
  const x = (fx ?? r.left + r.width / 2) - r.left
  const y = (fy ?? r.top + r.height / 2) - r.top
  const was = app.lanesView
  const headsTall = () => document.querySelector('#lanes .lanes-heads')?.offsetHeight ?? 0
  const lane = was && (box.scrollLeft + x - was.clockWide) / was.wide
  const t = was?.clock.at(box.scrollTop + y - headsTall())
  try {
    localStorage.setItem('mc.lanesZoom', String(to))
  } catch {}
  renderLanes()
  const now = app.lanesView
  if (!was || !now || now === was) return
  box.scrollLeft = lane * now.wide + now.clockWide - x
  box.scrollTop = now.clock.y(t) + headsTall() - y
}
el('lanes-zoom-in').addEventListener('click', () => lanesZoomBy(1))
el('lanes-zoom-out').addEventListener('click', () => lanesZoomBy(-1))
// (pinched: drawn larger or smaller as the fingers go, about the point between them, and once they are lifted drawn again
// at the step nearest that; not drawn again on the way, which would take away what the fingers are on, and the page
// itself is not zoomed by it, as a browser otherwise does)
let lanesPinch = null
const lanesFingers = ({ touches: [a, b] }) => ({ d: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY), x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 })
el('lanes-body').addEventListener('touchstart', (ev) => ev.touches.length === 2 && (lanesPinch = { ...lanesFingers(ev), at: lanesZoomAt(), k: 1 }), { passive: true })
el('lanes-body').addEventListener(
  'touchmove',
  (ev) => {
    if (!lanesPinch || ev.touches.length !== 2) return
    ev.preventDefault()
    const zoom = LANES_ZOOMS[lanesPinch.at]
    lanesPinch.k = Math.max(LANES_ZOOMS[0] / zoom, Math.min(LANES_ZOOMS.at(-1) / zoom, lanesFingers(ev).d / lanesPinch.d))
    const box = el('lanes-body')
    const grid = box.querySelector('.lanes-grid')
    if (!grid) return
    const r = box.getBoundingClientRect()
    grid.style.transformOrigin = `${box.scrollLeft + lanesPinch.x - r.left}px ${box.scrollTop + lanesPinch.y - r.top}px`
    grid.style.transform = `scale(${lanesPinch.k})`
  },
  { passive: false },
)
for (const type of ['touchend', 'touchcancel'])
  el('lanes-body').addEventListener(type, (ev) => {
    if (!lanesPinch || ev.touches.length >= 2) return
    const { at, k, x, y } = lanesPinch
    lanesPinch = null
    const grid = el('lanes-body').querySelector('.lanes-grid')
    if (grid) grid.style.transform = grid.style.transformOrigin = ''
    const want = LANES_ZOOMS[at] * k
    const to = LANES_ZOOMS.reduce((best, z, i) => (Math.abs(Math.log(z / want)) < Math.abs(Math.log(LANES_ZOOMS[best] / want)) ? i : best), at)
    if (to !== at) lanesZoomBy(to - at, x, y)
  })
el('lanes-body').addEventListener('gesturestart', (ev) => ev.preventDefault())

// (dragged by its background with the mouse, both ways at once, as a map is)
let lanesDrag = null
el('lanes-body').addEventListener('pointerdown', (ev) => {
  if (ev.pointerType !== 'mouse' || ev.button !== 0 || !ev.target.closest?.('.lanes-area') || ev.target.closest('.lane-block, .lane-peek')) return
  const box = el('lanes-body')
  lanesDrag = { x: ev.clientX, y: ev.clientY, left: box.scrollLeft, top: box.scrollTop, id: ev.pointerId }
  box.setPointerCapture(ev.pointerId)
  box.classList.add('dragging')
})
el('lanes-body').addEventListener('pointermove', (ev) => {
  if (!lanesDrag || ev.pointerId !== lanesDrag.id) return
  const box = el('lanes-body')
  box.scrollLeft = lanesDrag.left - (ev.clientX - lanesDrag.x)
  box.scrollTop = lanesDrag.top - (ev.clientY - lanesDrag.y)
})
for (const type of ['pointerup', 'pointercancel'])
  el('lanes-body').addEventListener(type, (ev) => {
    if (!lanesDrag || ev.pointerId !== lanesDrag.id) return
    lanesDrag = null
    el('lanes-body').classList.remove('dragging')
  })

// ---- What was said in a block, from the eye at its top: its first prompt and the first answer to it, and its last
// prompt and the last answer, each with when; between them, how many turns there were besides. No headings: a prompt
// is drawn as the chat draws what you typed, an answer as it draws Claude's. Read from the session's transcript on its
// computer, as the chat reads it: around where the block begins, and around where the next one does (or at the end of
// the session, for its last). A press on a prompt opens the chat there.
const PEEK_ROWS = 120
const PEEK_CHARS = 1500
const PEEK_KEPT = new Map() // block -> what was read of it
// (a prompt is one a person typed, as the page judges that elsewhere: NOT_TYPED)
const peekPrompt = (r) => r?.role === 'user' && !(r.origin && NOT_TYPED.test(r.origin)) && !/^(<|\[Request interrupted)/.test(String(r.text ?? '').trim()) && !!String(r.text ?? '').trim()
const peekAnswer = (r) => r?.role === 'assistant' && !!String(r.text ?? '').trim()
const sameRow = (a, b) => !!a && !!b && a.uuid === b.uuid && a.role === b.role && a.text === b.text

async function peekRead(x, asked) {
  const r = await fetch(`/api/machines/${x.mid}/sessions/${encodeURIComponent(x.sid)}/messages?` + (await askOf({ sid: x.sid, limit: PEEK_ROWS, max: PEEK_CHARS, ...asked }))).catch(() => null)
  const page = await r?.json().catch(() => null)
  if (!r?.ok || !page || page.error || !Array.isArray(page.messages)) throw new Error(page?.error ?? 'its computer did not answer')
  return page
}

async function peekOf(x, b, next) {
  const within = (r) => Number.isFinite(r.ts) && r.ts >= b.ts - 1000 && r.ts <= b.end + 1000 && !(next && r.ts >= next.ts)
  // Where it begins, and on to the first answer in it: a page further where the turn is long
  let page = await peekRead(x, { around: b.uuid })
  let rows = page.messages
  let start = rows.findIndex((r) => r.uuid === b.uuid)
  if (start < 0) start = rows.findIndex(within)
  const firstYou = rows.slice(Math.max(0, start)).find((r) => within(r) && peekPrompt(r)) ?? null
  const from = firstYou ? rows.indexOf(firstYou) : Math.max(0, start)
  let firstClaude = rows.slice(from).find((r) => within(r) && peekAnswer(r)) ?? null
  for (let more = 0; !firstClaude && more < 3 && page.to < page.total && (rows.at(-1)?.ts ?? 0) <= b.end; more++) {
    page = await peekRead(x, { before: page.to + PEEK_ROWS })
    rows = page.messages
    firstClaude = rows.find((r) => within(r) && peekAnswer(r)) ?? null
  }
  // Where it ends: the last prompt in it and the last answer after that, a page further back where the turn is long
  let end = await peekRead(x, next ? { around: next.uuid } : {})
  let tail = end.messages.filter(within)
  for (let more = 0; !tail.some(peekPrompt) && more < 3 && end.from > 0 && !(end.messages[0]?.ts < b.ts); more++) {
    end = await peekRead(x, { before: end.from })
    tail = end.messages.filter(within).concat(tail)
  }
  const lastYou = tail.findLast(peekPrompt) ?? null
  const lastClaude = tail.slice(lastYou ? tail.indexOf(lastYou) : 0).findLast(peekAnswer) ?? null
  const first = [firstYou && { you: true, row: firstYou }, firstClaude && { row: firstClaude }].filter(Boolean)
  const last = [lastYou && !sameRow(lastYou, firstYou) && { you: true, row: lastYou }, lastClaude && !sameRow(lastClaude, firstClaude) && { row: lastClaude }].filter(Boolean)
  // (the turns between the first and the last, which are not drawn)
  const between = Math.max(0, b.n - (last.some((p) => p.you) ? 2 : 1))
  return { first, last, between }
}

async function lanePeek(x, b, next, key) {
  if (app.lanesPeek?.key === key) return closePeek()
  const peek = (app.lanesPeek = { key, x, b, got: PEEK_KEPT.get(key + ':' + b.end) ?? null, error: '' })
  showPeek()
  if (peek.got) return
  try {
    peek.got = await peekOf(x, b, next)
    PEEK_KEPT.set(key + ':' + b.end, peek.got)
    while (PEEK_KEPT.size > 50) PEEK_KEPT.delete(PEEK_KEPT.keys().next().value)
  } catch (err) {
    peek.error = err.message
  }
  if (app.lanesPeek === peek) showPeek()
}
function closePeek() {
  app.lanesPeek = null
  showPeek()
}

// The card, beside its block: to its right where there is room in the window, else to its left; as high as the block,
// or as high as keeps it in the window
function showPeek() {
  for (const old of document.querySelectorAll('#lanes .lane-peek')) old.remove()
  for (const b of document.querySelectorAll('#lanes .lane-block.peeking')) b.classList.remove('peeking')
  for (const e of document.querySelectorAll('#lanes .lane-eye[aria-expanded="true"]')) e.setAttribute('aria-expanded', 'false')
  const peek = app.lanesPeek
  const block = peek && document.querySelector(`#lanes .lane-block[data-key="${CSS.escape(peek.key)}"]`)
  if (!block) return
  block.classList.add('peeking')
  block.querySelector('.lane-eye').setAttribute('aria-expanded', 'true')
  const { x, b, got } = peek
  const when = (ts) => {
    const t = new Date(ts)
    const time = t.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
    return t.toDateString() === new Date(b.ts).toDateString() ? time : t.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' }) + ', ' + time
  }
  const said = (text) => {
    const t = String(text ?? '').replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim()
    return t.length > 700 ? t.slice(0, 700).trimEnd() + '…' : t
  }
  const part = ({ you, row }) =>
    you
      ? h('a', { class: 'peek-you', href: `#/m/${x.mid}/${encodeURIComponent(x.sid)}?at=${encodeURIComponent(row.uuid)}`, title: 'Open the chat here' }, h('time', { datetime: new Date(row.ts).toISOString() }, when(row.ts)), h('p', null, said(row.text)))
      : h('div', { class: 'peek-claude' }, h('time', { datetime: new Date(row.ts).toISOString() }, when(row.ts)), h('p', null, said(row.text)))
  const card = h(
    'div',
    { class: 'lane-peek' + (peek.shown ? '' : ' opening'), role: 'dialog', 'aria-label': 'What was said in ' + (b.says || 'this block'), 'data-color': app.machines.get(x.mid)?.color || null },
    peek.error
      ? h('p', { class: 'peek-note' }, 'It could not be read: ' + peek.error + '.')
      : !got
        ? h('p', { class: 'peek-note' }, 'Reading it from its computer…')
        : !got.first.length && !got.last.length
          ? h('p', { class: 'peek-note' }, 'Nothing was typed or answered in it.')
          : [
              ...got.first.map(part),
              got.last.length ? h('div', { class: 'peek-gap', 'aria-hidden': got.between ? null : 'true' }, got.between ? `${got.between} more turn${got.between === 1 ? '' : 's'}` : '') : null,
              ...got.last.map(part),
            ],
  )
  // (it comes up once, as it is opened: drawn again as the Timeline is, it stays as it was)
  peek.shown = true
  const area = block.closest('.lanes-area')
  const lane = block.parentElement
  const box = el('lanes-body')
  area.append(card)
  if (phoneLayout()) {
    // (on a phone, across the screen, over the clock too)
    card.style.width = box.clientWidth - 16 + 'px'
    card.style.left = box.getBoundingClientRect().left + 8 - area.getBoundingClientRect().left + 'px'
  } else {
    const wideCard = card.offsetWidth
    const right = lane.offsetLeft + lane.offsetWidth + 6
    const seenRight = box.scrollLeft + box.clientWidth - LANES_AXIS
    card.style.left = (right + wideCard <= seenRight || lane.offsetLeft - wideCard - 6 < box.scrollLeft ? right : lane.offsetLeft - wideCard - 6) + 'px'
  }
  const headsTall = document.querySelector('#lanes .lanes-heads')?.offsetHeight ?? 0
  const seenTop = box.scrollTop
  const seenBottom = box.scrollTop + box.clientHeight - headsTall - 8
  card.style.top = Math.max(seenTop + 6, Math.min(block.offsetTop, seenBottom - card.offsetHeight)) + 'px'
}
// (a press anywhere else puts it away, and so does going elsewhere)
document.addEventListener('pointerdown', (ev) => app.lanesPeek && !ev.target.closest?.('.lane-peek, .lane-eye') && closePeek())
window.addEventListener('hashchange', () => app.lanesPeek && closePeek())

// What the Timeline has to say over its lanes: on which computers Claude Haiku makes the blocks, and how far it has got;
// where it does not, the way to have it; and what is not in it, and why
function renderLanesSays(got) {
  const says = []
  const computers = got.computers ?? []
  const machines = [...app.machines.values()]
  const older = machines.filter((m) => m.online && !(m.capabilities ?? []).includes('lanes')).map(machineName)
  const offline = machines.filter((m) => !m.online).map(machineName)
  const not = (key, text) => says.push(h('p', { class: 'lanes-say muted', 'data-key': key }, text))
  if (got.unreachable?.length) not('unreachable', 'Not shown (it did not answer): ' + got.unreachable.join(', '))
  if (got.missed?.length) not('missed', 'Not shown (what it answered did not come through): ' + got.missed.join(', '))
  if (offline.length) not('offline', 'Not shown (offline): ' + offline.join(', '))
  if (older.length) not('older', 'Not shown (its ManyClaws agent is from before the Timeline: update it from its page): ' + older.join(', '))
  const indexing = computers.reduce((n, c) => n + (c.indexing ?? 0), 0)
  if (indexing) not('indexing', `Still indexing ${indexing} files; more may turn up.`)
  // (and what it is narrowed to, first)
  const narrowed = filterLine('filter')
  if (narrowed) says.unshift(narrowed)
  redraw(el('lanes-says'), says)
}

// ---- Claude Haiku on each computer, for the Timeline: on or off, how far it has got, and the way to turn it on or off.
// In Settings, under Timeline; and over the Timeline as it opens, until this device is told not to show it there
// (deon, 2026-10-31: "move this to a setting page (except the first time pop it up with a don't show this again button,
// showing that it is in settings after)")
function lanesHaikuSays() {
  const got = app.lanes
  const muted = (key, text) => h('p', { class: 'lanes-say muted', 'data-key': key }, text)
  if (got?.locked) return [muted('locked', NO_KEY_MACHINE)]
  if (!got?.computers) return [muted('reading', got?.failed ? 'Your computers could not be asked: the server did not answer.' : 'Asking your computers…')]
  const computers = got.computers
  const off = computers.filter((c) => !c.on && app.machines.get(c.mid)?.online)
  const says = computers
    .filter((c) => c.on)
    .map((c) => {
      const name = whereLabel(c.name, c.mid)
      return h(
        'p',
        { class: 'lanes-say', 'data-key': 'on:' + c.mid },
        c.why ? ['Claude Haiku could not summarize a session on ', name, `: ${c.why}. It tries again in a while.`] : c.pending ? ['Claude Haiku is summarizing ', name, `'s sessions: ${c.pending} to go. Until then they are named by their first prompts.`] : ['Claude Haiku summarizes ', name, "'s sessions as they go on."],
        ' ',
        h('button', { type: 'button', class: 'lanes-do', 'data-part': 'lanes-off', onclick: () => lanesHaiku([c], false) }, 'Turn off'),
      )
    })
  if (off.length)
    says.push(
      h(
        'p',
        { class: 'lanes-say', 'data-key': 'off' },
        'The blocks on ',
        off.flatMap((c, i) => [i ? (i === off.length - 1 ? ' and ' : ', ') : '', whereLabel(c.name, c.mid)]),
        ' are named by their first prompts. ',
        h('button', { type: 'button', class: 'lanes-do', 'data-part': 'lanes-on', onclick: () => lanesHaiku(off, true) }, 'Have Claude Haiku summarize them'),
      ),
    )
  return says.length ? says : [muted('none', 'None of your computers that are online can make the Timeline’s blocks: it takes the ManyClaws agent, from the Timeline’s release on.')]
}
function renderLanesHaiku() {
  for (const id of ['set-lanes-says', 'lanes-intro-says']) redraw(el(id), lanesHaikuSays())
  lanesIntro()
}
// (over the Timeline once in each time it is opened, once its computers have said, unless this device was told not to)
function lanesIntro() {
  if (!document.body.classList.contains('lanes-open') || app.lanesIntroShown || !app.lanes?.computers?.length) return
  try {
    if (localStorage.getItem('mc.lanesIntro') === 'off') return
  } catch {}
  app.lanesIntroShown = true
  if (!el('lanes-intro').open) el('lanes-intro').showModal()
}
el('lanes-intro-never').addEventListener('click', () => {
  try {
    localStorage.setItem('mc.lanesIntro', 'off')
  } catch {}
  el('lanes-intro').close()
})
el('lanes-intro-settings').addEventListener('click', (ev) => {
  ev.preventDefault()
  el('lanes-intro').close()
  app.settingsPart = 'set-lanes'
  location.hash = '#/settings'
})

// Claude Haiku making the blocks on these computers, or not: asked of each, signed. It spends Claude tokens there, which
// is said first
async function lanesHaiku(computers, on) {
  if (on) {
    const where = computers.map((c) => c.name).join(', ')
    const go = await ask('Summarize with Claude Haiku?', {
      says: [`On ${where}, Claude Haiku, at high effort, reads what was said in each session of the last week, and then in each as it goes on, and breaks it into blocks of a few words. That spends Claude tokens there, on the Claude account Claude Code is signed in to: a little for each session, more for long ones.`, 'What it makes is kept on that computer. You can turn it off in Settings, under Timeline.'],
      yes: 'Summarize',
    })
    if (!go) return
  }
  const failed = []
  for (const c of computers) {
    const order = await orderFor(c.mid, 'lanes', { on })
    if (!order) return tell('Not sent', blockedFor(c.mid) || NO_KEY_MACHINE)
    const r = await sendJson(`/api/machines/${c.mid}/lanes`, { order })
    if (!r.ok) failed.push(`${c.name}: ${r.error}`)
  }
  if (failed.length) tell(on ? 'Not turned on' : 'Not turned off', failed)
  loadLanes()
}

// Updates arrive in bursts, and from sessions at work several times a second: the list
// is drawn once for a burst, and a few times a second at the most
function renderListSoon() {
  if (app.listTimer) return
  app.listTimer = setTimeout(() => {
    app.listTimer = 0
    renderList()
  }, 200)
}

// Where a session stands among the open ones: those that need someone first, then those
// at work, then the rest; and among those alike, the one that came to be so last. So a
// session keeps its place for as long as it stays as it is. (By when each was last heard
// from, the ones at work changed places at every word, several times a second: nothing
// stayed under a finger.) One at rest came to be so when it last said or did something, which its tile says: that is
// what puts it. What its card says (`since`) is when its plugin took up how it stands, and Claude Code loads a plugin
// anew under a session sitting idle (as the computer's Claude account is switched, and about every eight hours from
// then on, seen 2026-11-18): that said it came to rest then, and one idle for days went to the top of the rest (deon,
// 2026-11-21: "Why is this sort order not chronologic?")
const sinceOf = (s) => (standing(s) === 'working' || standing(s) === 'attention' ? (s.since ?? s.lastActivity) : (s.lastActivity ?? s.since))
const byStanding = (a, b) => STATE_ORDER[standing(a)] - STATE_ORDER[standing(b)] || sinceOf(b) - sinceOf(a) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
// The orders the list can be in (the button beside the gear). Standard is as it was: the favorites, the active (needs
// you, then at work, then the rest, each the latest first), and each computer's past sessions. The other two are of
// everything in one list, with no headings: the session last typed to first, or the one that last said or did
// something first (`at`: a session in the list, `{ s, live }`, to the time it goes by).
// When its person last typed to a session is as this page has read it (promptAt). Until it has: for one reporting,
// when it began; for a past one, when it last did anything, which no prompt of its is later than, until its
// transcript's end has been read (pastPrompts), and then when it began where that says none.
const promptAtOf = ({ s, live }) => app.promptAt.get(s.id) || (live ? s.createdAt : pastPrompts.has(s.id) ? s.firstActivity : s.lastActivity) || 0
const SORTS = {
  standard: { name: 'Standard', says: 'Favorites, then needs you, at work and the rest, then each computer' },
  prompt: { name: 'Prompt (desc)', says: 'Everything, the one you last typed to first (not what another session or a task said to it)', at: promptAtOf },
  action: { name: 'Last action (desc)', says: 'Everything, the one that last said or did something first', at: ({ s }) => s.lastActivity ?? 0 },
  // (not sessions at all: the prompts typed to them, each a row of its own, as promptNodes has them)
  prompts: { name: 'Prompts (flat)', says: 'Every prompt you typed, on every computer, the latest first, each with the last reply to it (the last 1000)' },
}

// Where a session runs: the name its mod was given, else its machine's, else the host
const whereOf = (s) => s.label || app.machines.get(s.machine)?.label || s.host
// A computer's name where something says which computer it is: in the color the account
// gave that computer (on its own page), as a label; as it was where it gave none
const whereLabel = (name, mid) => {
  const color = app.machines.get(mid)?.color
  return name && MARK_COLORS.includes(color) ? h('span', { class: 'where-label', 'data-color': color }, name) : name
}
// Things said of a session on one line, a dot between each (one of them may be such a label)
const dotted = (...parts) => parts.filter(Boolean).flatMap((part, i) => (i ? [' · ', part] : [part]))

// When, on a tile: when it was last heard to say or do something; or, where the list is in the order of the last
// prompt, when its person last typed to it (where this page has read that), so that the order says why it is so
function rowTime(s) {
  const typed = app.sortBy === 'prompt' ? app.promptAt.get(s.id) : 0
  return typed ? h('span', { class: 'row-time', title: 'You last typed to it ' + whenText(typed) }, ago(typed)) : h('span', { class: 'row-time' }, ago(s.lastActivity))
}
// What started a session that is running, for its tile: an icon at the end of the tile's first line, before the time
// (unless this device's settings leave it off), and what it means for whoever points at it or has it read out. ManyClaws'
// own mark, the two claws beside the page's name, for one its computer's agent runs itself (one started or taken up
// again from this page: the ones Exit ends). Otherwise where its person started it, there: in a terminal, in VS Code, in
// the Desktop app, or by a script with nobody at it. Of a session that is not running there is nothing to say.
const BY_AGENT = 'Started from this page: the ManyClaws agent on its computer runs it, and Exit ends it'
function startedBy(s) {
  if (!s || s.ended || !s.online) return null
  const e = s.entrypoint ?? ''
  const [by, says] = s.hosted ? ['manyclaws', BY_AGENT] : /vscode/.test(e) ? ['vscode', 'in VS Code'] : /desktop/.test(e) ? ['desktop', 'in the Desktop app'] : s.interactive === false ? ['headless', 'by a script or claude -p, with nobody at it'] : ['terminal', 'in a terminal']
  const title = by === 'manyclaws' ? says : 'Started on its computer, ' + says
  return h('span', { class: 'row-by', 'data-by': by, role: 'img', 'aria-label': title, title }, by === 'manyclaws' ? document.querySelector('.brand svg').cloneNode(true) : byIcon(by))
}
// (the others, drawn as the page's own icons are: a terminal's prompt; VS Code's mark, filled; a computer's screen; a script)
const BY_ICONS = {
  terminal: 'M4 4.5h12A1.5 1.5 0 0 1 17.5 6v8a1.5 1.5 0 0 1-1.5 1.5H4A1.5 1.5 0 0 1 2.5 14V6A1.5 1.5 0 0 1 4 4.5ZM6 8l2.25 2L6 12m4 0h4',
  vscode: 'M23.15 2.587 18.21.21a1.494 1.494 0 0 0-1.705.29l-9.46 8.63-4.12-3.128a.999.999 0 0 0-1.276.057L.327 7.261A1 1 0 0 0 .326 8.74L3.899 12 .326 15.26a1 1 0 0 0 .001 1.479L1.65 17.94a.999.999 0 0 0 1.276.057l4.12-3.128 9.46 8.63a1.492 1.492 0 0 0 1.704.29l4.942-2.377A1.5 1.5 0 0 0 24 20.06V3.939a1.5 1.5 0 0 0-.85-1.352zm-5.146 14.861L10.826 12l7.178-5.448v10.896z',
  desktop: 'M4 3.5h12A1.5 1.5 0 0 1 17.5 5v7.5A1.5 1.5 0 0 1 16 14H4a1.5 1.5 0 0 1-1.5-1.5V5A1.5 1.5 0 0 1 4 3.5ZM7 17h6m-3-3v3',
  headless: 'M6.5 2.5h5L15 6v10a1.5 1.5 0 0 1-1.5 1.5h-7A1.5 1.5 0 0 1 5 16V4a1.5 1.5 0 0 1 1.5-1.5ZM11.5 2.5V6H15M7.75 10h4.5m-4.5 3h4.5',
}
function byIcon(by) {
  const NS = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(NS, 'svg')
  // (VS Code's is its own mark, filled, on a grid of 24)
  const filled = by === 'vscode'
  for (const [k, v] of Object.entries({ class: 'by-icon', viewBox: filled ? '0 0 24 24' : '0 0 20 20', fill: filled ? 'currentColor' : 'none', stroke: filled ? 'none' : 'currentColor', 'stroke-width': 1.5, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) svg.setAttribute(k, v)
  const path = document.createElementNS(NS, 'path')
  path.setAttribute('d', BY_ICONS[by])
  svg.append(path)
  return svg
}

// A session's id, on a line of its own on its tile, where this device has its tiles show it (the settings)
const idLine = (s) => app.tile.id && h('div', { class: 'row-id', title: 'Its session id' }, s.id)
// How many subagents a session has running, for a row of the list
const agentsMark = (s) => (s?.agents?.length ? h('span', { class: 'agents-mark', title: s.agents.map(agentLabel).join('\n') }, count(s.agents.length, 'subagent')) : null)
const agentLabel = (a) => [a.description || a.type || 'subagent', a.description && a.type ? `(${a.type})` : '', a.background ? 'in the background' : ''].filter(Boolean).join(' ')

// ---- Favorites: the sessions kept at the top of the list. They are the account's, so
// every device signed in to it shows the same ones in the same order.

const isFavorite = (id) => app.favorites.some((f) => f.id === id)
// A favorite is kept with what its session was called, for when the session is not
// reporting. The server cannot keep that up (it reads none of it), so the page does:
// where what is kept is no longer what the session is called, or where it is, it is kept again.
const favoriteSaid = new Map() // id -> what was last sent of it, so that it is sent once
function favoriteKept(s) {
  const f = app.key ? app.favorites.find((x) => x.id === s.id) : null
  if (!f || isLocked(s.title)) return
  const now = [s.title, s.project ?? '', whereOf(s) ?? ''].join('\n')
  if ([f.title, f.project ?? '', f.where ?? ''].join('\n') === now || favoriteSaid.get(s.id) === now) return
  favoriteSaid.set(s.id, now)
  favoriteOf(s)
    .then((kept) => fetch('/api/favorites', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(kept) }))
    .catch(() => {})
}
// What a favorite is kept as: enough to show it, and to open it from its machine, when it isn't reporting.
// What the session is called, the folder it is in and where it runs are sealed on their way to the server, which
// has them only sealed. (On a device without the key it is kept by its id alone, until one that has the key says the rest.)
async function favoriteOf(s) {
  const kept = async (v) => (v ? ((await sealFor(v)) ?? '') : '')
  return { id: s.id, machine: s.machine ?? '', title: await kept(s.title), project: await kept(s.project ?? ''), where: await kept((app.sessions.has(s.id) ? whereOf(s) : machineName(app.machines.get(s.machine))) ?? '') }
}

// The star on a session: it puts the session among the favorites, or takes it off
function starButton(s) {
  const on = isFavorite(s.id)
  const say = on ? 'Take off the favorites' : 'Keep at the top of the list, as a favorite'
  return h(
    'button',
    {
      type: 'button',
      class: 'star' + (on ? ' on' : ''),
      'aria-pressed': String(on),
      'aria-label': say,
      title: say,
      onclick: (ev) => {
        // (in a row it sits in the row's link, which isn't followed)
        ev.preventDefault()
        ev.stopPropagation()
        favoriteOf(s).then(toggleFavorite)
      },
    },
    on ? '★' : '☆',
  )
}

// Shown at once, then told to the server, which tells every page of the account's
async function toggleFavorite(f) {
  const on = isFavorite(f.id)
  app.favorites = on ? app.favorites.filter((x) => x.id !== f.id) : [...app.favorites, f]
  renderList()
  renderStar()
  const r = await (on ? fetch('/api/favorites/' + encodeURIComponent(f.id), { method: 'DELETE' }) : fetch('/api/favorites', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(f) })).catch(() => null)
  if (r?.ok) app.favorites = (await r.json()).favorites
  renderList()
  renderStar()
}

// The session that's open, as what a star or a mark is put on: one read from its machine's transcript too, not a subagent's
const openOne = () => (app.past ? (app.past.sub ? null : { ...app.past.session, id: app.past.sid, machine: app.past.mid, title: app.past.session?.title ?? app.favorites.find((f) => f.id === app.past.sid)?.title ?? markOf(app.past.sid)?.title ?? '' }) : (app.sessions.get(app.current) ?? null))

// The star in the header of the session that's open
function renderStar() {
  const open = openOne()
  const old = el('favorite')
  el('ns-open').hidden = !open
  renderMarkHead(open)
  // (and the way to put a file in its folder, where its computer takes them)
  if (!el('upload-open').disabled) el('upload-open').hidden = !open || !putsFiles(fileHome())
  if (!open) return void (old.hidden = true)
  const star = starButton(open)
  star.id = 'favorite'
  old.replaceWith(star)
}

// ---- Marks: what the account has put on a session of its own. A name in place of the
// one the session goes by, a label beside it, a colour behind its row, and a reminder:
// a time at which the session comes to the top of the list, lit, where it stays until
// the reminder is cleared or put off. They are the account's, so every device signed in
// to it shows them. Where the account's sessions are sealed, what is written on one is
// sealed here with the same key before it is sent, the reminder's time too, and the
// server keeps it as it came. The server is told a time in the open only where it is
// asked to send a notification then, and the words of that notification go sealed.

const MARK_COLORS = ['red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink']
// A reminder some time from now: how it is said, and how long that is
const REMIND_IN = [
  ['4 hours', 4 * 3600_000],
  ['24 hours', 24 * 3600_000],
  ['3 days', 3 * 86400_000],
]

// A mark as the server told it, opened on its way here, as the page goes by it: what
// this device could not open is left off, as if nothing were written there
// (`shut`: something on it did not open here, so this device does not have all of it)
function markRead(m) {
  const said = (v) => (typeof v === 'string' && v !== sealing?.UNOPENED ? v : '')
  return { ...m, title: said(m.title), project: said(m.project), where: said(m.where), name: said(m.name), label: said(m.label), color: MARK_COLORS.includes(m.color) ? m.color : '', look: VIEWS.includes(m.look) ? m.look : '', remind: Number.isFinite(m.remind) ? m.remind : 0, shut: [m.title, m.project, m.where, m.name, m.label, m.color, m.look, m.remind].some(isLocked) }
}
const markOf = (id) => app.marks.get(id) ?? null
// What a session is called here: the name it was given, else its own
const nameOf = (s) => markOf(s.id)?.name || s.title
const isDue = (m) => !!m?.remind && m.remind <= Date.now()

// A time some way off or not long past, said shortly, and said in full
function fromNow(ts) {
  const s = Math.abs(ts - Date.now()) / 1000
  const far = s < 90 ? 'a minute' : s < 5400 ? Math.round(s / 60) + ' minutes' : s < 129_600 ? Math.round(s / 3600) + ' hours' : Math.round(s / 86400) + ' days'
  return ts > Date.now() ? 'in ' + far : far + ' ago'
}
const whenText = (ts) => new Date(ts).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })

// What a row shows of its session's mark: the label beside its name; a reminder still to
// come, in the line under it; one that has come due, in a line of its own
const labelChip = (m) => (m?.label ? h('span', { class: 'row-label' }, m.label) : null)
const remindSoon = (m) => (m?.remind && !isDue(m) ? h('span', { class: 'row-remind-at', title: 'A reminder is set for ' + whenText(m.remind) }, '⏰ ' + fromNow(m.remind)) : null)
const remindLine = (m) => h('div', { class: 'row-remind' }, '⏰ Reminder, ' + fromNow(m.remind))
// On the row of one that has come due: the reminder cleared, without opening the session
const doneButton = (s) =>
  h(
    'button',
    {
      type: 'button',
      class: 'remind-done',
      'aria-label': 'Clear the reminder',
      title: 'Clear the reminder',
      onclick: (ev) => {
        ev.preventDefault()
        ev.stopPropagation()
        remindAgain(s, 0)
      },
    },
    '✓',
  )
// On a session's row: the pencil that opens the box its mark is set in, for that session, without opening it.
// (`key`: the row's own, which the box opens under: a session can have two rows, among the favorites and under
// its machine. `past`: a row of a machine's list, which is of the session as it is now only while that is reporting.)
const editButton = (s, key, past = false) =>
  h(
    'button',
    {
      type: 'button',
      class: 'row-edit',
      'aria-haspopup': 'dialog',
      'aria-expanded': String(app.marking?.row === key),
      'aria-label': `Name, label, color and reminder for ${markOf(s.id)?.name || s.title || 'this session'}`,
      title: 'Edit: its name, label, color and reminder',
      onclick: (ev) => {
        // (in a row it sits in the row's link, which isn't followed)
        ev.preventDefault()
        ev.stopPropagation()
        // (the session as it is now: the row may have been drawn before it was last heard from)
        openMarkBox((past && !isReporting(s.id) ? null : app.sessions.get(s.id)) ?? s, key)
      },
    },
    icon('pencil'),
  )

// Whether this device can put something on a session: it seals what it writes with the
// account's key, and the server takes it no other way
const canMark = () => !!app.key

// What the server is sent for a session's mark, `to` being all that is to be on it
// ({ name, label, color, remind, notify }): each thing sealed with `key`, and beside them
// what a favorite is kept with, so that the session can be shown when it isn't reporting.
// A notification is asked for by the time alone, with its words sealed.
async function markBody(s, to, key = app.key) {
  const put = async (v) => (v === '' || v === null || v === undefined ? '' : vault.seal(v, key))
  // (where it runs, as it reports now; else its machine's name; else what was last kept of that)
  const live = app.sessions.get(s.id)
  const where = (live ? whereOf(live) : app.machines.has(s.machine) ? machineName(app.machines.get(s.machine)) : s.where) ?? ''
  return {
    machine: s.machine ?? '',
    title: await put(s.title ?? ''),
    project: await put(s.project ?? ''),
    where: await put(where),
    name: await put(to.name),
    label: await put(to.label),
    color: await put(to.color),
    look: await put(to.look ?? ''),
    remind: to.remind ? await put(to.remind) : null,
    notice: to.remind && to.notify ? { at: to.remind, title: await put(to.name || s.title || 'A session'), body: await put(to.label ? 'Reminder: ' + to.label : 'Reminder') } : null,
  }
}

// A session's mark made into `to`: shown at once, then told to the server, which tells
// every page of the account's. Resolves with what went wrong, where something did.
// (Changed again before the server has answered, the last change is the one that stands: what the server says of the
// ones before, in its answer and in what it tells this page meanwhile, is not taken as the mark is drawn)
const markWrites = new Map() // session id -> the number of its last change from here, while one is on its way
async function setMark(s, to) {
  if (!canMark()) return NO_KEY_MARK
  const writing = (markWrites.get(s.id) ?? 0) + 1
  markWrites.set(s.id, writing)
  const was = markOf(s.id)
  const body = await markBody(s, to)
  if (to.name || to.label || to.color || to.look || to.remind) app.marks.set(s.id, markRead({ ...was, id: s.id, machine: body.machine, title: s.title ?? '', project: s.project ?? '', where: s.where ?? '', look: to.look ?? '', name: to.name, label: to.label, color: to.color, remind: to.remind || 0, notice: body.notice ? { at: body.notice.at } : undefined }))
  else app.marks.delete(s.id)
  marksChanged()
  const r = await fetch('/api/marks/' + encodeURIComponent(s.id), { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).catch(() => null)
  const data = (await r?.json().catch(() => null)) ?? {}
  if (markWrites.get(s.id) !== writing) return r?.ok ? '' : (data.error ?? 'That could not be saved: the server did not answer.')
  markWrites.delete(s.id)
  if (r?.ok && data.mark) app.marks.set(s.id, markRead(data.mark))
  else if (r?.ok) app.marks.delete(s.id)
  else if (was) app.marks.set(s.id, was)
  else app.marks.delete(s.id)
  marksChanged()
  return r?.ok ? '' : (data.error ?? 'That could not be saved: the server did not answer.')
}
const NO_KEY_MARK = 'What you put on a session is end-to-end encrypted like the session itself, and this device does not have your key: approve it from one of your devices that has it (Account) first.'

// A mark is kept with what a favorite is kept with, and that is kept up from here as a
// favorite's is (favoriteKept): where what is kept is no longer what
// the session is called, or where it is, the mark is put again as it stands, with those
// as they are now. Not one this device could not open all of: put again from here, what
// it could not read of it would be gone.
const markSaid = new Map() // id -> what was last sent of it, so that it is sent once
const markAgain = (s, m) => markBody(s, { name: m.name, label: m.label, color: m.color, look: m.look, remind: m.remind, notify: !!m.notice })
function markKept(s) {
  const m = app.key ? markOf(s.id) : null
  if (!m || m.shut || isLocked(s.title)) return
  const now = [s.title, s.project ?? '', whereOf(s) ?? ''].join('\n')
  if ([m.title, m.project, m.where].join('\n') === now || markSaid.get(s.id) === now) return
  markSaid.set(s.id, now)
  markAgain(s, m)
    .then((body) => fetch('/api/marks/' + encodeURIComponent(s.id), { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }))
    .catch(() => {})
}

// A reminder cleared (`ms`: 0), or put off for that long from now. The rest of the mark
// stays as it is, and a notification is sent again if one was asked for the first time.
function remindAgain(s, ms) {
  const m = markOf(s.id)
  if (!m) return
  buzz()
  return setMark(s, { name: m.name, label: m.label, color: m.color, look: m.look, remind: ms ? Date.now() + ms : 0, notify: !!m.notice })
}

// The marks have changed: the list, the open session's head, and the wait for the next reminder
function marksChanged() {
  armReminders()
  applyChatLook()
  renderList()
  if (app.past) renderPastHeader()
  else if (app.current) renderHeader()
}

// The list is drawn again as each reminder comes due, and the open session's head with
// it. Where a notification was asked for and this device isn't sent the server's, the
// page says so itself while it is open (alertUser).
function armReminders() {
  clearTimeout(app.remindTimer)
  const now = Date.now()
  let next = Infinity
  for (const m of app.marks.values()) if (m.remind > now) next = Math.min(next, m.remind)
  // (looked at again within the hour, however far off the next one is)
  if (next < Infinity) app.remindTimer = setTimeout(remindersDue, Math.min(next - now, 3600_000) + 30)
}
function remindersDue() {
  for (const m of app.marks.values()) {
    if (!isDue(m) || app.reminded.get(m.id) === m.remind) continue
    app.reminded.set(m.id, m.remind)
    if (m.notice) alertUser(m.name || app.sessions.get(m.id)?.title || m.title || 'A session', m.label ? 'Reminder: ' + m.label : 'Reminder', m.id)
  }
  marksChanged()
}

// The open session's mark in its head: the way to it beside the star, its colour under
// the head, and, once its reminder has come due, a line that says so with the ways to
// clear it or put it off
function renderMarkHead(open) {
  const m = open ? markOf(open.id) : null
  const button = el('mark-open')
  button.hidden = !open
  const head = el('chat').querySelector('.chat-head')
  if (m?.color) head.dataset.color = m.color
  else delete head.dataset.color
  const line = el('remind-due')
  line.hidden = !isDue(m)
  if (line.hidden) return
  // (made into what it should be, not made again: the session it is on may be reporting several times a second, and a button made again under a press loses it)
  redraw(line, [
    h('span', { class: 'remind-says' }, `⏰ Reminder${m.label ? ': ' + m.label : ''}, set for ${whenText(m.remind)}`),
    h('button', { type: 'button', class: 'remind-way done', 'data-remind': '0', onclick: () => remindAgain(open, 0) }, 'Done'),
    ...REMIND_IN.map(([says, ms]) => h('button', { type: 'button', class: 'remind-way', 'data-remind': String(ms), title: 'Remind me again in ' + says, onclick: () => remindAgain(open, ms) }, 'In ' + says)),
  ])
}

// ---- The box a session's mark is set in: under its button in the open session's head.
// A name, a label, a colour, and when to be reminded: in 4 hours, 24 hours or 3 days,
// or at a day and time. A label is one the account has on a session already, pressed,
// or a new one typed. With them, for a session that is running, where its prompts are
// answered: the session's own setting, not a mark. Nothing is kept until Save.

// A time as a day-and-time box takes and gives it: this device's own clock, to the minute
const toLocalBox = (ts) => new Date(ts - new Date(ts).getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
const fromLocalBox = (text) => (text ? new Date(text).getTime() : NaN)

// When the box says to be reminded, as it stands: 0 for not at all, NaN for a time not given
function markWhen() {
  const k = app.marking
  if (k.when === 'none') return 0
  if (k.when === 'keep') return k.at
  if (k.when === 'at') return fromLocalBox(el('mk-at').value)
  return Date.now() + Number(k.when)
}

// The labels the account has on its sessions, in the order of the alphabet: the ones a box offers
const labelsInUse = () => [...new Set([...app.marks.values()].map((m) => m.label).filter(Boolean))].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }))

// The label the box says, as it stands: a new one typed in, else the one pressed
function markLabel() {
  const k = app.marking
  return (k.adding && el('mk-label').value.trim()) || k.label
}

function drawMarkBox() {
  const k = app.marking
  if (!k) return
  const m = markOf(k.s.id)
  // (the one pressed is among them, whether or not a session has it any more)
  const said = markLabel()
  redraw(el('mk-labels'), [
    ...[...new Set([...labelsInUse(), ...(k.label ? [k.label] : [])])].map((l) => h('button', { type: 'button', class: 'mk-way', 'data-label': l, 'aria-pressed': String(said === l), onclick: () => pickMarkLabel(l) }, l)),
    h('button', { type: 'button', class: 'mk-way mk-new', 'aria-expanded': String(k.adding), 'aria-controls': 'mk-label', onclick: newMarkLabel }, '+ New label'),
  ])
  el('mk-label').hidden = !k.adding
  redraw(
    el('mk-colors'),
    ['', ...MARK_COLORS].map((c) => h('button', { type: 'button', class: 'mk-color', 'data-color': c, 'aria-pressed': String(k.color === c), 'aria-label': c || 'No color', title: c ? c[0].toUpperCase() + c.slice(1) : 'No color', onclick: () => ((k.color = c), drawMarkBox()) })),
  )
  // (its own look, or the one this device has the page in: by its name)
  const look = (value, says) => h('button', { type: 'button', class: 'mk-way', 'data-look': value, 'aria-pressed': String(k.look === value), onclick: () => ((k.look = value), drawMarkBox()) }, says)
  redraw(el('mk-looks'), [look('', `Default (${VIEW_NAMES[app.view]})`), ...VIEWS.map((v) => look(v, VIEW_NAMES[v]))])
  const way = (value, says) => h('button', { type: 'button', class: 'mk-way', 'data-when': value, 'aria-pressed': String(k.when === value), onclick: () => pickMarkWhen(value) }, says)
  redraw(el('mk-when'), [way('none', 'No reminder'), k.at ? way('keep', isDue({ remind: k.at }) ? 'Due now' : whenText(k.at)) : null, ...REMIND_IN.map(([says, ms]) => way(String(ms), 'In ' + says)), way('at', 'At a time…')].filter(Boolean))
  el('mk-at').hidden = k.when !== 'at'
  const at = markWhen()
  el('mk-says').textContent = k.when === 'none' ? '' : Number.isNaN(at) ? 'Pick the day and the time.' : at <= Date.now() && k.when !== 'keep' ? 'That time has passed: pick a later one.' : `${whenText(at)} (${fromNow(at)})`
  // A notification is something to ask for only with a reminder still to come
  const ahead = k.when !== 'none' && at > Date.now()
  el('mk-notify-row').hidden = !ahead
  el('mk-notify-hint').textContent = k.devices === null ? '' : k.devices ? `Sent to ${k.devices === 1 ? 'the device' : `the ${k.devices} devices`} you have notifications on for, whether this page is open or not.` : 'None of your devices has notifications on yet. Turn them on under the list of sessions, on each device that should get it.'
  el('mk-clear').hidden = !m
  el('mk-save').disabled = !canMark()
  // (asked for from a row, it is where all of it shows: as what is in it grows, so it is put again)
  if (k.row && el('mk-box').open) placeMarkBox()
}

// A label pressed is the session's; pressed again, the session has none. What was being typed is dropped.
function pickMarkLabel(label) {
  const k = app.marking
  k.label = markLabel() === label ? '' : label
  k.adding = false
  el('mk-label').value = ''
  drawMarkBox()
}

function newMarkLabel() {
  app.marking.adding = true
  drawMarkBox()
  el('mk-label').focus()
}

function pickMarkWhen(value) {
  const k = app.marking
  k.when = value
  // (a day and a time are asked for with one already in the box: the reminder as it is, else an hour from now)
  if (value === 'at' && !el('mk-at').value) el('mk-at').value = toLocalBox(k.at > Date.now() ? k.at : Date.now() + 3600_000)
  drawMarkBox()
  if (value === 'at') el('mk-at').focus()
}

function markNote(text, error = true) {
  const note = el('mk-note')
  note.textContent = text
  note.hidden = !text
  note.classList.toggle('error', error)
}

// The button the box was asked for by: the one in the open session's head, or a row's pencil (the row as it
// stands now: the list is drawn again behind the box)
const markFrom = () => (app.marking?.row ? document.querySelector(`.row[data-key="${CSS.escape(app.marking.row)}"] .row-edit`) : el('mark-open'))
const markFromSays = (open) => {
  for (const b of document.querySelectorAll('#mark-open, .row-edit[aria-expanded="true"]')) b.setAttribute('aria-expanded', 'false')
  if (open) markFrom()?.setAttribute('aria-expanded', 'true')
}
// The box opens under the button it was asked for by; asked for by a row's pencil, under the row, which is
// still there to be seen. Under a row low in the list there is not the room for it: there it is as far up as
// shows all of it.
function placeMarkBox() {
  const box = el('mk-box')
  const from = markFrom()
  // (a row that has left the list since: the box stays where it is)
  if (!from) return
  placeUnder(box, from)
  if (!app.marking?.row) return
  const under = Math.round(from.closest('.row').getBoundingClientRect().bottom + 4)
  // (how tall it is with all the room there is, which is what it is measured by)
  box.style.setProperty('--ns-top', '12px')
  box.style.setProperty('--ns-top', Math.max(12, Math.min(under, innerHeight - box.offsetHeight - 12)) + 'px')
}

// (`s`: the session it is for, the open one unless a row's pencil asked for it; `row`: that row's key)
function openMarkBox(s = openOne(), row = '') {
  if (!s) return
  const m = markOf(s.id)
  let notify = app.pushOn
  try {
    notify = { 1: true, 0: false }[localStorage.getItem('mc.remindNotify')] ?? notify
  } catch {}
  // Where its prompts are answered, by the name of what it runs in: asked of a session that is running and takes answers from here
  // (as the server has it now, which one read from its machine's transcript is not)
  const answers = app.sessions.get(s.id) === s && !s.ended && !!s.capabilities?.includes('approve')
  el('mk-answer-row').hidden = !answers
  for (const o of el('mode').options) o.textContent = { auto: `Answer: here + ${appName(s)}`, remote: 'Answer: always here', local: `Answer: ${appName(s)} only` }[o.value] ?? o.textContent
  el('mode').value = s.policy?.overrides?.approvals ?? s.policy?.approvals ?? 'auto'
  app.marking = { s, row, color: m?.color ?? '', label: m?.label ?? '', look: m?.look ?? '', adding: false, when: m?.remind ? 'keep' : 'none', at: m?.remind ?? 0, devices: null, answer: answers ? el('mode').value : null }
  el('mk-title').textContent = s.title || 'This session'
  el('mk-title').title = s.title ?? ''
  el('mk-name').value = m?.name ?? ''
  el('mk-name').placeholder = s.title || 'A name of your own for it'
  el('mk-label').value = ''
  el('mk-at').value = ''
  el('mk-at').min = toLocalBox(Date.now())
  el('mk-notify').checked = m?.remind ? !!m.notice : !!notify
  markNote(canMark() ? '' : NO_KEY_MARK)
  drawMarkBox()
  if (!el('mk-box').open) el('mk-box').showModal()
  markFromSays(true)
  placeMarkBox()
  if (!matchMedia('(pointer: coarse)').matches) el('mk-name').focus()
  // How many of the account's devices a notification would reach
  fetch('/api/push')
    .then((r) => r.json())
    .then((p) => {
      if (app.marking?.s.id !== s.id) return
      app.marking.devices = p.devices?.length ?? 0
      drawMarkBox()
    })
    .catch(() => {})
}

function closeMarkBox() {
  if (el('mk-box').open) el('mk-box').close()
}

async function saveMarkBox(clear = false) {
  const k = app.marking
  if (!k) return
  const remind = clear ? 0 : markWhen()
  if (Number.isNaN(remind)) return markNote('Pick the day and the time to be reminded.')
  if (remind && remind <= Date.now() && k.when !== 'keep') return markNote('That time has passed: pick a later one.')
  const notify = !!remind && remind > Date.now() ? el('mk-notify').checked : !!markOf(k.s.id)?.notice && k.when === 'keep'
  if (remind > Date.now()) {
    try {
      localStorage.setItem('mc.remindNotify', notify ? '1' : '0')
    } catch {}
  }
  // (where its prompts are answered is told only where that was changed, and is not something Clear everything clears)
  const answer = !clear && k.answer && el('mode').value !== k.answer ? el('mode').value : null
  el('mk-save').disabled = true
  const failed = (await setMark(k.s, clear ? { name: '', label: '', color: '', look: '', remind: 0, notify: false } : { name: el('mk-name').value.trim(), label: markLabel(), color: k.color, look: k.look, remind, notify })) || (answer ? await setAnswer(k.s, answer) : '')
  el('mk-save').disabled = false
  if (failed) return markNote(failed)
  closeMarkBox()
}

// Where a session's permission prompts and questions go: the same choice for both.
// Resolves with what went wrong, where something did.
async function setAnswer(s, mode) {
  const r = await fetch('/api/sessions/' + encodeURIComponent(s.id) + '/policy', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ approvals: mode, questions: mode }) }).catch(() => null)
  if (r?.ok) return ''
  return (await r?.json().catch(() => null))?.error ?? 'Where its prompts are answered could not be saved: the server did not answer.'
}

el('mark-open').addEventListener('click', () => openMarkBox())
el('mk-close').addEventListener('click', closeMarkBox)
el('mk-clear').addEventListener('click', () => saveMarkBox(true))
el('mk-at').addEventListener('input', drawMarkBox)
el('mk-label').addEventListener('input', drawMarkBox)
el('mk-form').addEventListener('submit', (ev) => {
  ev.preventDefault()
  saveMarkBox()
})
// (a press beside the box, on what is behind it, shuts it)
el('mk-box').addEventListener('click', (ev) => ev.target === el('mk-box') && closeMarkBox())
el('mk-box').addEventListener('close', () => {
  // (a browser says a box was shut with its next frame: by then it may be open again, on what is being chosen now)
  if (el('mk-box').open) return
  app.marking = null
  markFromSays(false)
})
window.addEventListener('hashchange', closeMarkBox)
window.addEventListener('resize', () => el('mk-box').open && placeMarkBox())

// ---- A new session from the one that's open: an empty one, an empty one that is told
// where this one's transcript is, a clone of it, or one that starts from a handoff it
// writes; on the device it's on or another that's online, in the project it's in or
// another of that device's. It can be named and made a favorite as it is asked for.

// What the session is asked for a handoff. It goes to it as any prompt does: in an order.
const HANDOFF_ASK =
  'Write a handoff document for a new Claude Code session that will take over this work from you. It will not have this conversation: only what you write now. Say what the goal is, what has been done and decided and why, the state things are in now (the files, branches and commands that matter), what is left to do, and anything that would trip up someone new to it. Reply with the document only: do not write it to a file, and do nothing else.'

// What a session made with a reference to another is first told: where that one's transcript is, on the computer both
// are on, and the time on the last line of it then, which is where the new one leaves it. It knows nothing of the
// first but this, and reads what it needs of it when it needs it. It goes as its first prompt, in the order that
// starts it (a computer's agent starts a session with a prompt or with nothing), so the session answers it, shortly.
const referAsk = ({ title, path, at }) =>
  [
    `Forked from ${title ? `the session "${title}"` : 'another Claude Code session'}. You are a new session, and that conversation is not in your context. Its transcript is on this computer:`,
    path,
    `We are forking from it as it stood at ${new Date(at).toISOString()}, the timestamp of its last line then: lines with a later "timestamp" were written after the fork. It is JSON Lines, one message or tool call to a line, and may be large: search it or read parts of it when you need what was said, done or decided there, rather than reading it whole.`,
    'Do nothing with it yet. Reply with one short line saying you have this, and wait for my next prompt.',
  ].join('\n\n')

// Where a session's transcript is on its computer, and the time on its last line: asked of the computer, whose agent
// says both with any page of the transcript it reads out (the last few lines of it, here). Or why it could not be had.
const REFER_ROWS = 20
async function transcriptOf(mid, sid) {
  const r = await fetch(`/api/machines/${mid}/sessions/${encodeURIComponent(sid)}/messages?` + (await askOf({ sid, limit: REFER_ROWS }))).catch(() => null)
  const page = (await r?.json().catch(() => null)) ?? {}
  if (!r?.ok || page.error) return { error: (page.error ?? 'the server did not answer') + whyOf(page) }
  if (!page.session?.path) return { error: `${machineName(app.machines.get(mid))} no longer has it` }
  return { path: page.session.path, at: Math.max(page.session.lastActivity || 0, ...page.messages.map((m) => m.ts || 0)) || Date.now() }
}

// The session the chat shows, as what a new one is made from
function newFrom() {
  if (app.past) return app.past.sub ? null : { id: app.past.sid, machine: app.past.mid, title: app.past.session?.title ?? '', cwd: app.past.session?.cwd ?? '', past: true }
  const s = app.sessions.get(app.current)
  return s ? { id: s.id, machine: s.machine ?? '', title: s.title ?? '', cwd: s.cwd ?? '', past: false } : null
}

// A computer can take one when its agent starts sessions
const cantTake = (m) => (m.spawn ? '' : 'starting sessions is off there')

// Every computer whose agent is online, the chat's own chosen at first (`keep`: the one chosen
// since stays chosen, as computers come and go); one that can't take a session says why
const NO_DEVICE = ['None of your computers can start a session: that takes the ManyClaws agent, running. To give a computer the agent, open its gear in your list and press Let my phone start sessions on it.', 'None of the computers that are online can start a session from here.']
function drawNewDevices(keep = true) {
  const from = newFrom()
  const select = el('ns-device')
  const online = [...app.machines.values()].filter((m) => m.online).sort((a, b) => machineName(a).localeCompare(machineName(b)))
  const able = online.filter((m) => !cantTake(m))
  const chosen = (keep && able.find((m) => m.id === select.value)) || able.find((m) => m.id === from?.machine) || able[0]
  select.replaceChildren(
    ...online.map((m) => h('option', { value: m.id, ...(cantTake(m) ? { disabled: '' } : {}) }, machineName(m) + (m.id === from?.machine ? ' (current)' : '') + (cantTake(m) ? ' — ' + cantTake(m) : ''))),
    ...(online.length ? [] : [h('option', { value: '', disabled: '' }, 'No computer has the agent running')]),
  )
  select.value = chosen?.id ?? ''
  const busy = el('ns-box').dataset.busy === '1'
  newBusy(busy)
  drawNewWays()
  drawNewProjects()
  drawNewListed()
  if (busy) return
  if (!able.length) newNote(NO_DEVICE[online.length ? 1 : 0], true)
  else if (NO_DEVICE.includes(el('ns-note').textContent)) newNote('')
}

// The projects of the device chosen: the folders sessions have run in there, the folders
// beside them, and the folders it allows sessions in themselves. The chat's own project
// is chosen on its own device; on another, the one of the same path, else of the same
// name, else the first. Read from the device, and kept a minute.
const newProjects = new Map() // machine id -> { at, list: [[label, [cwd]]], allowed } or { reading }
function readProjects(mid) {
  const known = newProjects.get(mid)
  if (known?.reading) return known.reading
  const reading = (async () => {
    const { folders = [], allowed = [], others = [] } = (await readFolders(mid)) ?? {}
    const recent = folders.map((f) => f.cwd).filter((cwd) => allowed.some((root) => isUnder(cwd, root)))
    const listed = new Set(recent.map(folderKey))
    const list = [['Projects with sessions', recent], ['Other folders', others.filter((cwd) => !listed.has(folderKey(cwd)))], ['The folders themselves', allowed.filter((cwd) => !listed.has(folderKey(cwd)))]]
    newProjects.set(mid, { at: Date.now(), list, allowed })
  })()
  newProjects.set(mid, { ...known, reading })
  return reading
}
async function drawNewProjects() {
  const mid = el('ns-device').value
  const select = el('ns-project')
  const known = newProjects.get(mid)
  if (select.dataset.machine === mid && known?.list && select.options.length && select.value) return
  select.dataset.machine = mid
  const only = (label) => select.replaceChildren(h('option', { value: '' }, label))
  if (!mid) return only('—')
  if (!known?.list || Date.now() - known.at > 60_000) {
    only('Reading the projects…')
    await readProjects(mid)
    return el('ns-device').value === mid ? drawNewProjects() : undefined
  }
  const all = known.list.flatMap(([, cwds]) => cwds)
  const from = newFrom()
  // (the chat's own folder, where its device would start a session in it though it lists it nowhere)
  const own = from && mid === from.machine && from.cwd && !all.some((cwd) => sameFolder(cwd, from.cwd)) && known.allowed.some((root) => isUnder(from.cwd, root)) ? [from.cwd] : []
  const option = (cwd) => h('option', { value: cwd, title: cwd }, folderName(cwd) + (all.filter((x) => folderName(x) === folderName(cwd)).length > 1 ? '  —  ' + cwd : ''))
  const groups = [["This chat's project", own], ...known.list].filter(([, cwds]) => cwds.length)
  // The device says nothing of its folders: the session goes in the one there most like the chat's
  if (!groups.length) return only('Like this chat\'s')
  select.replaceChildren(...groups.map(([label, cwds]) => h('optgroup', { label }, ...cwds.map(option))))
  const every = [...own, ...all]
  const name = from?.cwd ? folderName(from.cwd).toLowerCase() : ''
  select.value = every.find((cwd) => from?.cwd && sameFolder(cwd, from.cwd)) ?? every.find((cwd) => name && folderName(cwd).toLowerCase() === name) ?? every[0]
}

// Whether Claude Code's own list of sessions to resume (VS Code's) is to show a session
// started from here. It leaves out the ones a program started, which is how a machine's
// agent starts them; asked to, the agent marks the new one's transcript as an ordinary
// session's, and the list shows it. Shown unless turned off, and as it was last left.
const LISTED_HINT = "VS Code leaves out sessions a program started, as these are. Ticked, this one is marked on its computer as an ordinary session, so it is listed there."
const wantsListed = () => {
  try {
    return localStorage.getItem('mc.listed') !== '0'
  } catch {
    return true
  }
}
function keepListed(on) {
  try {
    localStorage.setItem('mc.listed', on ? '1' : '0')
  } catch {}
}
function drawNewListed() {
  el('ns-listed').checked = wantsListed()
  el('ns-listed').disabled = el('ns-box').dataset.busy === '1'
  el('ns-listed-hint').textContent = LISTED_HINT
}

// One with a reference to this session is offered on this session's own computer alone: it is told of a file there
function drawNewWays() {
  const on = newFrom()?.machine
  el('ns-box').querySelector('[data-how="refer"]').hidden = !on || el('ns-device').value !== on
}

// What the new one is to be called here, and whether it is a favorite from the first: asked with the rest, and put
// on it the moment it is made (dressNew)
const NAME_ASKS = 'Optional: a name of your own for it'
const newDress = () => ({ name: el('ns-name').value.trim(), favorite: el('ns-favorite').checked })
function drawNewDress({ name = '', favorite = false } = {}) {
  el('ns-name').value = name
  el('ns-favorite').checked = favorite
}

function newNote(text, error = false) {
  const note = el('ns-note')
  note.textContent = text
  note.hidden = !text
  note.classList.toggle('error', error)
}

// While one is being made, nothing else is asked for
function newBusy(on) {
  const box = el('ns-box')
  if (on) box.dataset.busy = '1'
  else delete box.dataset.busy
  const none = !el('ns-device').value
  for (const id of ['ns-device', 'ns-project', 'ns-name', 'ns-favorite', 'ns-listed']) el(id).disabled = on
  for (const b of box.querySelectorAll('[data-how]')) b.disabled = on || none
}

// A box opens under its button, its right edge on the button's where there's room
function placeUnder(box, button) {
  const at = button.getBoundingClientRect()
  const width = box.offsetWidth
  box.style.setProperty('--ns-top', Math.round(at.bottom + 8) + 'px')
  box.style.setProperty('--ns-left', Math.round(Math.max(12, Math.min(at.right - width, innerWidth - width - 12))) + 'px')
}
function placeNewBox() {
  placeUnder(el('ns-box'), el('ns-open'))
}

function openNewBox() {
  const from = newFrom()
  if (!from) return
  // (one this session is still being made into is waited for here; not for ever: the
  // server gives a handoff ten minutes, and one it forgot in a restart never ends)
  if (app.branching && Date.now() - app.branching.at > 12 * 60_000) app.branching = null
  const waiting = app.branching?.from === from.id ? app.branching : null
  el('ns-title').textContent = markOf(from.id)?.name || from.title || 'This session'
  el('ns-title').title = from.title
  newNote(waiting ? waitingNote(waiting) : '')
  if (waiting) el('ns-box').dataset.busy = '1'
  else delete el('ns-box').dataset.busy
  delete el('ns-project').dataset.machine
  // (nothing is asked of the next one yet; of one being waited for, what was asked)
  drawNewDress(waiting?.dress)
  drawNewDevices(false)
  if (waiting && app.machines.get(waiting.mid)?.online) {
    el('ns-device').value = waiting.mid
    drawNewProjects()
  }
  if (!el('ns-box').open) el('ns-box').showModal()
  el('ns-open').setAttribute('aria-expanded', 'true')
  placeNewBox()
}

function closeNewBox() {
  if (el('ns-box').open) el('ns-box').close()
  el('ns-open').setAttribute('aria-expanded', 'false')
}

// What is said while a handoff is written, or a transcript is on its way to another device
function waitingNote({ how, mid, progress }) {
  const there = machineName(app.machines.get(mid))
  if (how === 'handoff') return `This session is writing its handoff. The new session opens on ${there} when it has; this can be closed meanwhile.`
  return `Copying this session to ${there}…${progress ? ' ' + Math.round(progress * 100) + '%.' : ''} The copy opens when it is there; this can be closed meanwhile.`
}

async function newSession(how) {
  const from = newFrom()
  const mid = el('ns-device').value
  const m = app.machines.get(mid)
  if (!from || !m) return
  // (the project chosen, if its device's projects were read and it's that device's still)
  const cwd = el('ns-project').dataset.machine === mid ? el('ns-project').value : ''
  const listed = { listed: el('ns-listed').checked }
  const dress = newDress()
  // Signed: for the computer the new session is to be on, all that it is to be (in the
  // mode the first is in, where that one allows it); and for the session asked to write
  // a handoff, the asking
  const asking = app.sessions.get(from.id)
  const was = modeOf(asking)
  const mode = m.spawn?.modes?.includes(was) ? was : undefined
  const there = app.machines.get(from.machine)
  if (how === 'refer') return newReferring(from, m, { cwd: cwd || from.cwd, mode, ...listed }, dress)
  // (that machine's own copy of a session, in the project it is in: anything else is its transcript carried, to another machine or another project)
  const fork = from.machine === mid && (!cwd || folderKey(cwd) === folderKey(from.cwd))
  const carried = how === 'clone' && !fork && !!from.machine
  const signed = {
    order: await orderFor(mid, 'branch', { how, from: from.id, like: from.cwd, cwd: cwd || undefined, mode, ...listed }),
    // (asked of the session itself where it is running with someone at it; through its machine's agent where the agent runs it or has to start it again)
    ...(how === 'handoff' ? { askOrder: await promptOrder(from.id, from.machine, !(asking && !asking.ended && asking.online && !asking.hosted), { text: HANDOFF_ASK, mode: there?.spawn?.modes?.includes(was) ? was : undefined }) } : {}),
    // (a machine hands a transcript over only for whoever signed for it: which session's is in the order)
    ...(carried ? { fromOrder: await orderFor(from.machine, 'export', { sid: from.id }) } : {}),
  }
  if (!signed.order) return newNote(NO_KEY, true)
  // (whether a session can be asked now is on its card, which the server cannot read: so it is looked at here)
  if (how === 'handoff' && asking && !asking.ended && asking.online) {
    if (asking.state !== 'idle') return newNote('This session is busy: ask for a handoff when it has finished what it is doing.', true)
    if (!asking.hosted && !asking.attended) return newNote('This is a headless session (claude -p or an SDK script): nothing is waiting for a prompt.', true)
  }
  newBusy(true)
  newNote(how === 'new' ? `Starting on ${machineName(m)}…` : how === 'clone' ? `Copying this session to ${machineName(m)}…` : 'Asking this session for a handoff…')
  const r = await fetch(`/api/machines/${mid}/branch`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    // (where the new one is to be and how are in the order: beside it go only which session, which way, and whether it is
    // that machine's own copy of a session in the same project, which the server cannot tell without the folders)
    body: JSON.stringify({ from: from.id, how, fork, ...(from.past ? { fromMachine: from.machine } : {}), ...signed }),
  }).catch(() => null)
  const data = (await r?.json().catch(() => ({}))) ?? {}
  if (!r?.ok) {
    newBusy(false)
    return newNote((data.error ?? 'The session could not be started.') + whyOf(data), true)
  }
  // A handoff takes the session a while to write, and a long transcript a while to
  // carry to another device: the server says how it goes, and when the new session is there
  if (data.pending) {
    app.branching = { id: data.id, from: from.id, mid, how, at: Date.now(), dress }
    newNote(waitingNote(app.branching))
    // (word of how it ended can get here before the answer that it was begun)
    const ended = branchEnds.get(data.id)
    if (ended) branchTold(ended)
    return
  }
  dressNew(data.sid, mid, dress)
  openBranched(data.sid, mid)
}

// An empty session on this one's own computer that is told where this one's transcript is (referAsk): the computer
// is asked where that is, and for the time on its last line, and then to start a session with that for its first prompt.
// Signed for that computer like any session started with a prompt, with the prompt in the order alone.
async function newReferring(from, m, where, dress) {
  if (!app.key) return newNote(NO_KEY, true)
  newBusy(true)
  newNote(`Starting on ${machineName(m)}…`)
  const failed = (why) => {
    newBusy(false)
    newNote(why, true)
  }
  const file = await transcriptOf(m.id, from.id)
  if (file.error) return failed(`Where this session's transcript is could not be read from ${machineName(m)}: ${file.error}.`)
  const order = await orderFor(m.id, 'start', { ...where, prompt: referAsk({ title: (markOf(from.id)?.name || from.title).replace(/\s+/g, ' ').trim().slice(0, 80), ...file }) })
  const r = await fetch(`/api/machines/${m.id}/sessions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ order }) }).catch(() => null)
  const data = (await r?.json().catch(() => ({}))) ?? {}
  if (!r?.ok) return failed((data.error ?? 'The session could not be started.') + whyOf(data))
  dressNew(data.sid, m.id, dress)
  openBranched(data.sid, m.id)
}

// What a new session was asked to be called, and that it is a favorite, put on it the moment it is made, before it
// has said a word: both are the account's own, kept under the session's id as the pencil and the star keep them
// (setMark, toggleFavorite), and neither is said to its computer. What the session is called itself, and where it is,
// are kept with them when it first reports (markKept, favoriteKept).
async function dressNew(sid, mid, { name = '', favorite = false } = {}) {
  const s = { id: sid, machine: mid, title: '', project: '' }
  if (name) await setMark(s, { name, label: '', color: '', remind: 0, notify: false })
  if (favorite && !isFavorite(sid)) await toggleFavorite(await favoriteOf(s))
}

// On to the new session, which takes a moment to report
function openBranched(sid, mid) {
  closeNewBox()
  buzz()
  app.expect = { sid, mid, until: Date.now() + 40_000 }
  location.hash = '#/s/' + encodeURIComponent(sid)
}

// Word of one asked for here: how far it is, that it's there, or that it came to nothing
const branchEnds = new Map() // how the last few ended, by id: one of them may be this page's, not yet known to be
function branchTold(b) {
  const mine = app.branching
  if (mine?.id !== b.id) {
    if ('ok' in b) branchEnds.set(b.id, b)
    if (branchEnds.size > 20) branchEnds.delete(branchEnds.keys().next().value)
    return
  }
  branchEnds.delete(b.id)
  const here = newFrom()?.id === b.from
  if ('progress' in b) return void (el('ns-box').open && here && newNote(waitingNote({ ...mine, progress: b.progress })))
  app.branching = null
  // (named and kept as it was asked to be, wherever this page is by now)
  if (b.ok) dressNew(b.sid, b.machine, mine.dress)
  // Still with the session it was made from: on to the new one
  if (b.ok) return void (here && openBranched(b.sid, b.machine))
  if (!here) return
  // (said in the box, opened again if it was closed meanwhile, with what was asked of the new one still in it)
  openNewBox()
  drawNewDress(mine.dress)
  newNote((mine.how === 'handoff' ? 'No handoff: ' : 'Not copied: ') + (b.error ?? 'the new session could not be started') + whyOf(b), true)
}

el('ns-open').addEventListener('click', openNewBox)
el('ns-close').addEventListener('click', closeNewBox)
// (a click beside the box closes it, as Escape does)
el('ns-box').addEventListener('click', (ev) => ev.target === el('ns-box') && closeNewBox())
el('ns-box').addEventListener('close', () => el('ns-open').setAttribute('aria-expanded', 'false'))
el('ns-device').addEventListener('change', () => {
  drawNewWays()
  drawNewProjects()
  drawNewListed()
})
// (Enter in the name is not a way chosen: the box stays as it is)
el('ns-name').addEventListener('keydown', (ev) => ev.key === 'Enter' && !ev.isComposing && ev.preventDefault())
for (const id of ['ns-name', 'new-name']) el(id).placeholder = NAME_ASKS
el('ns-listed').addEventListener('change', () => keepListed(el('ns-listed').checked))
el('ns-form').addEventListener('click', (ev) => {
  const how = ev.target.closest('[data-how]')?.dataset.how
  if (how) newSession(how)
})
window.addEventListener('hashchange', closeNewBox)
window.addEventListener('resize', () => el('ns-box').open && placeNewBox())

// The grip a favorite is moved by: dragged, or with the arrow keys
const gripButton = (id, title) =>
  h(
    'button',
    {
      type: 'button',
      class: 'grip',
      'aria-label': `Move ${title} up or down`,
      title: 'Drag to move up or down',
      onclick: (ev) => ev.preventDefault(),
      onkeydown: (ev) => {
        const by = { ArrowUp: -1, ArrowDown: 1 }[ev.key]
        if (!by) return
        ev.preventDefault()
        // (among the ones in their places: one at the top for its reminder is not there to be moved past)
        const ids = app.favorites.filter((f) => !isDue(markOf(f.id))).map((f) => f.id)
        const at = ids.indexOf(id)
        if (at + by < 0 || at + by >= ids.length) return
        ids.splice(at + by, 0, ...ids.splice(at, 1))
        orderFavorites(ids)
      },
    },
    '⠿',
  )

// A favorite's row: the session as it is now where it's reporting, or known here; else as
// its machine has it, or as it was when last heard of. (`how`: a session brought to the
// top by its reminder has a row made the same way, from its mark where it's no favorite.)
function favoriteRow(f, how = { favorite: true }) {
  const s = app.sessions.get(f.id)
  if (s) return renderRow(s, how)
  const onMachine = app.catalog.get(f.machine)?.sessions.find((x) => x.id === f.id)
  return pastRow(onMachine ?? { ...f, lastActivity: 0, known: false }, how)
}

// The favorites in a new order: shown at once, and told to the server. (`ids` are the ones
// in their places, as they are to be. A favorite that is at the top for its reminder is
// not among them, and keeps the place it has: left out, the server would put it last.)
// (Put in order again before the server has answered, the last order is the one that stands: the answer to one before
// it is not drawn, nor what the server tells this page of one before it, which comes on the stream after that order's
// answer as often as before it, and after the next order is drawn. What it tells of the last one comes after all of
// those, so from then on what it tells is taken again, and that order's answer, if it is still to come, is not;
// where what it tells of it does not come, the favorites are read again.)
const ordering = { sent: 0, last: 0, said: '', wait: 0 } // the last order from here: its number while on its way, its ids until told of
const orderOf = (list) => list.map((f) => f.id ?? f).join('\n')
async function orderFavorites(ids) {
  const moved = new Set(ids)
  const next = [...ids]
  ids = app.favorites.map((f) => (moved.has(f.id) ? next.shift() : f.id))
  const at = new Map(ids.map((id, i) => [id, i]))
  app.favorites = [...app.favorites].sort((a, b) => at.get(a.id) - at.get(b.id))
  renderList()
  const mine = (ordering.last = ++ordering.sent)
  ordering.said = orderOf(ids)
  clearTimeout(ordering.wait)
  const r = await fetch('/api/favorites', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ order: ids }) }).catch(() => null)
  // (what it says read, and opened, before it is known whether it is still the last word: what the server tells meanwhile may be later)
  const answer = r?.ok ? await r.json().catch(() => null) : null
  if (ordering.last !== mine) return
  ordering.last = 0
  if (answer) app.favorites = answer.favorites
  renderList()
  if (ordering.said) ordering.wait = setTimeout(favoritesAgain, 5000)
}
// The favorites as the server has them, where what it would have told of the last order from here did not come
async function favoritesAgain() {
  ordering.said = ''
  const r = await fetch('/api/favorites').catch(() => null)
  const now = r?.ok ? await r.json().catch(() => null) : null
  if (!now || ordering.last || ordering.said) return
  app.favorites = now.favorites
  renderList()
  renderStar()
}

// While something in the list is pressed, by a mouse button or a finger, the list isn't
// drawn again: a row taken away from under the press would take its click, its drag or
// the rest of its swipe with it (what a finger does goes to what it first touched, even
// once that is gone). What changed meanwhile is drawn when it's let go.
{
  const list = el('session-list')
  const press = () => (app.pressed = Date.now())
  const release = () => {
    if (!app.pressed) return
    app.pressed = 0
    if (app.listStale) renderListSoon()
  }
  list.addEventListener('pointerdown', (ev) => ev.pointerType !== 'touch' && press(), true)
  list.addEventListener('touchstart', press, { capture: true, passive: true })
  for (const over of ['pointerup', 'pointercancel']) window.addEventListener(over, (ev) => ev.pointerType !== 'touch' && release(), true)
  for (const over of ['touchend', 'touchcancel']) window.addEventListener(over, (ev) => ev.touches.length === 0 && release(), true)
}

// Favorites are put in order by dragging: by the grip, or with a mouse by the row itself.
// (A finger on the row scrolls the list, so it's the grip a finger moves one by.) The row
// is carried with the pointer, and the others move aside to show where it would be put
// down; let go, it settles there and the order is kept. The row shows it's in hand: from
// the press on its grip, or once a press on the row is a drag.
{
  const list = el('session-list')
  const rows = () => [...list.querySelectorAll('.row.favorite')]
  let drag = null
  let settling = null // the row let go, on its way to its place: called to have it there at once
  // The pointer's moves come to the list from here on, wherever it goes and whatever becomes of what it pressed
  const take = (pointer) => {
    try {
      list.setPointerCapture(pointer)
    } catch {}
  }
  // The rows are measured once, where they are as the drag starts: the one in hand is
  // carried from there, and the others are moved from there, by the room it leaves
  const pickUp = () => {
    drag.rows = rows()
    drag.at = drag.to = drag.rows.indexOf(drag.row)
    drag.boxes = drag.rows.map((r) => r.getBoundingClientRect())
    const mine = drag.boxes[drag.at]
    drag.room = mine.height + (drag.boxes.length > 1 ? drag.boxes[1].top - drag.boxes[0].bottom : 0)
    drag.scroll = list.scrollTop
  }
  // The others, moved into the room it left so that its place is `to`
  const aside = (d, to) =>
    d.rows.forEach((r, j) => {
      if (j !== d.at) r.style.transform = j > d.at && j <= to ? `translateY(${-d.room}px)` : j < d.at && j >= to ? `translateY(${d.room}px)` : ''
    })
  // Carried to where the pointer is, among the favorites and no further. Its place is
  // past every row it's half over.
  const carry = (y) => {
    const { boxes, at } = drag
    const mine = boxes[at]
    const by = Math.max(boxes[0].top - mine.top, Math.min(boxes.at(-1).bottom - mine.bottom, y - drag.y + list.scrollTop - drag.scroll))
    const middle = (j) => (boxes[j].top + boxes[j].bottom) / 2
    let to = at
    while (to + 1 < boxes.length && mine.bottom + by > middle(to + 1)) to++
    while (to > 0 && to <= at && mine.top + by < middle(to - 1)) to--
    drag.to = to
    drag.row.style.transform = `translateY(${by}px)`
    aside(drag, to)
  }
  // Put down: where it has got to, or (the drag broken off) where it was. It goes the
  // rest of the way there by itself, and then the rows are in their places as they'll be
  // drawn: moved, not drawn again, so that nothing is taken from under a press begun meanwhile.
  const putDown = (keep) => {
    const d = drag
    drag = null
    if (!d) return
    if (!d.moved) return void d.row.classList.remove('dragging')
    const to = keep ? d.to : d.at
    const ids = d.rows.map((r) => r.dataset.favorite)
    ids.splice(to, 0, ...ids.splice(d.at, 1))
    app.pressed = 0
    const done = () => {
      if (settling !== done) return
      settling = null
      app.dragging = false
      list.classList.remove('reordering')
      for (const r of d.rows) r.style.transform = ''
      d.row.classList.remove('settling')
      if (to === d.at) return void (app.listStale && renderListSoon())
      list.insertBefore(d.row, to > d.at ? d.rows[to].nextSibling : d.rows[to])
      orderFavorites(ids)
    }
    settling = done
    const { boxes, at } = d
    aside(d, to)
    d.row.classList.replace('dragging', 'settling')
    d.row.style.transform = `translateY(${to > at ? boxes[to].bottom - boxes[at].bottom : to < at ? boxes[to].top - boxes[at].top : 0}px)`
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) done()
    else setTimeout(done, 140)
  }
  list.addEventListener('pointerdown', (ev) => {
    // (one still settling is in its place first, and one whose letting go was never heard of is put back)
    settling?.()
    putDown(false)
    settling?.()
    const row = ev.target.closest('.row.favorite')
    if (!row || ev.button !== 0 || ev.target.closest('.star, .row-edit')) return
    const byGrip = !!ev.target.closest('.grip')
    if (!byGrip && ev.pointerType !== 'mouse') return
    drag = { id: row.dataset.favorite, row, pointer: ev.pointerId, y: ev.clientY, moved: false }
    if (!byGrip) return
    row.classList.add('dragging')
    take(ev.pointerId)
  })
  window.addEventListener(
    'pointermove',
    (ev) => {
      if (!drag || ev.pointerId !== drag.pointer) return
      if (!drag.moved) {
        if (Math.abs(ev.clientY - drag.y) < 5) return
        drag.row.classList.remove('dragging')
        drag.row = rows().find((r) => r.dataset.favorite === drag.id)
        if (!drag.row) return void (drag = null)
        drag.moved = true
        app.dragging = true
        drag.row.classList.add('dragging')
        list.classList.add('reordering')
        take(ev.pointerId)
        pickUp()
      }
      carry(ev.clientY)
    },
    { passive: true },
  )
  const letGo = (ev, keep) => {
    if (!drag || ev.pointerId !== drag.pointer) return
    if (drag.moved) {
      // (the click a mouse makes as it lets go opens nothing: the row was moved)
      const swallow = (click) => {
        click.preventDefault()
        click.stopPropagation()
      }
      window.addEventListener('click', swallow, { capture: true, once: true })
      setTimeout(() => window.removeEventListener('click', swallow, { capture: true }), 50)
    }
    putDown(keep)
  }
  window.addEventListener('pointerup', (ev) => letGo(ev, true))
  window.addEventListener('pointercancel', (ev) => letGo(ev, false))
  window.addEventListener('blur', () => putDown(false))
}

// What a session's user last typed to it: as its card says, or, where the card does not
// (a plugin before 4.1.0), as this page read it in the session's chat or off the stream
const promptOf = (s) => s.lastPrompt || app.typed.get(s.id) || ''
// A row of a chat that its user typed: a prompt, from wherever it was typed. Not a slash
// command or a shell line, and not what the app wrote to Claude by itself. (As the plugin has it.)
// (Of a prompt, what was typed: not Claude in Chrome's instructions, which the app puts in front of one typed in VS Code.)
const typedText = (m) => (typeof m?.text === 'string' ? m.text.replace(/<browser_instruction>[\s\S]*?<\/browser_instruction>\s*/g, '').trim() : '')
const typedRow = (m) => m?.role === 'user' && m.origin !== 'engine' && !!typedText(m) && !/^(\/[\w:.-]+(\s|$)|! )/.test(typedText(m))
// One a person typed (in a terminal or an editor, on this page or another of the account's, through Remote Control),
// and not what was said to the session by something else: a background task's word, another session's ("peer"), a
// coordinator's, Claude Code's own, or what a schedule, a loop or a hook puts in. What the order by the last prompt goes by.
const NOT_TYPED = /engine|task|peer|coordinat|agent|cron|schedul|loop|hook|system|notif/i
const personRow = (m) => typedRow(m) && !NOT_TYPED.test(String(m.origin ?? ''))
// When its user last typed to a session, from a row of that: kept where it is later than what was known. Says whether it was.
function notePrompt(sid, row) {
  const at = Number(row?.ts) || 0
  if (!at || at <= (app.promptAt.get(sid) ?? 0)) return false
  app.promptAt.set(sid, at)
  return true
}
// For the order by what was last typed: what each active session's chat says of it, read once from the server's rows of
// it (the last of them, sealed, opened here) where this page has not seen it typed to since it was opened
const promptsRead = new Set()
async function readPrompts() {
  readPastPrompts()
  const want = [...app.sessions.values()].filter((s) => !app.promptAt.has(s.id) && !promptsRead.has(s.id))
  for (const s of want) promptsRead.add(s.id)
  let i = 0
  const one = async () => {
    for (let s = want[i++]; s; s = want[i++]) {
      const r = await fetch('/api/sessions/' + encodeURIComponent(s.id) + '/messages?limit=200').catch(() => null)
      if (r?.ok && typedHere(s.id, (await r.json()).messages ?? []) && app.sortBy === 'prompt') renderListSoon()
    }
  }
  await Promise.all([one(), one(), one()])
  if (app.sortBy === 'prompt') renderListSoon()
}

// And for the past sessions in it, from the end of each one's transcript on its computer, read once: the 45 that last
// did anything first (none of the rest can have been typed to later than those were last at work)
const pastPrompts = new Set()
async function readPastPrompts() {
  const want = [...app.catalog.values()]
    .flatMap((c) => c.sessions ?? [])
    .filter((s) => !isReporting(s.id) && !app.promptAt.has(s.id) && !pastPrompts.has(s.id) && app.machines.get(s.machine)?.online)
    .sort((a, b) => (b.lastActivity ?? 0) - (a.lastActivity ?? 0))
    .slice(0, Math.max(0, 45 - pastPrompts.size))
  let i = 0
  const one = async () => {
    for (let s = want[i++]; s; s = want[i++]) {
      const r = await fetch(`/api/machines/${s.machine}/sessions/${encodeURIComponent(s.id)}/messages?` + (await askOf({ sid: s.id, limit: 60 }))).catch(() => null)
      const page = r?.ok ? await r.json() : null
      if (!page) continue
      pastPrompts.add(s.id)
      const person = (page.messages ?? []).findLast(personRow)
      if (person) notePrompt(s.id, person)
      if (app.sortBy === 'prompt') renderListSoon()
    }
  }
  await Promise.all([one(), one(), one()])
}

function setSort(by) {
  app.sortBy = SORTS[by] ? by : 'standard'
  try {
    localStorage.setItem('mc.sortBy', app.sortBy)
  } catch {}
  markSort()
  if (app.sortBy === 'prompt') readPrompts()
  if (app.sortBy === 'prompts') loadPrompts()
  renderList()
}
function markSort() {
  const now = SORTS[app.sortBy]
  const b = el('sort-open')
  b.title = 'Sort: ' + now.name
  b.setAttribute('aria-label', 'Sort the sessions: ' + now.name)
  fill(el('sort-list'), ...Object.entries(SORTS).map(([by, o]) => menuRow({ title: o.name, says: o.says, on: by === app.sortBy, 'data-sort': by, onclick: () => (setSort(by), sortMenu(false)) })))
}
function sortMenu(open) {
  const menu = el('sort-menu')
  if (open) {
    markSort()
    menu.style.setProperty('--sort-top', Math.round(el('list-pane').querySelector(':scope > header.bar').getBoundingClientRect().bottom - el('list-pane').getBoundingClientRect().top + 4) + 'px')
  }
  menu.hidden = !open
  el('sort-open').setAttribute('aria-expanded', String(open))
  if (open) menu.querySelector('.menu-row.on')?.focus()
}
el('sort-open').addEventListener('click', () => sortMenu(el('sort-menu').hidden))
// (a press anywhere else, or Escape, shuts it)
document.addEventListener('pointerdown', (ev) => !el('sort-menu').hidden && !ev.target.closest?.('#sort-menu, #sort-open') && sortMenu(false))
document.addEventListener('keydown', (ev) => ev.key === 'Escape' && !el('sort-menu').hidden && (sortMenu(false), el('sort-open').focus()))

// ---- The filter: what the list and the Timeline are narrowed to, from the funnel beside the Timeline's button (and the
// one on the Timeline's own head) (deon, 2026-10-30: "filter on machine, project, label, timeframe etc. Allow
// multi-select"). Any number of each may be pressed: a session is shown where it is one of those pressed of each kind
// that has any pressed. Kept on this device, as the order is. The search is not narrowed by it.
const FILTERS = {
  machines: 'Computers',
  projects: 'Projects',
  labels: 'Labels',
  when: 'Last active',
  states: 'State',
}
// How long ago, each a stretch of its own, by the days of this device's clock
const FILTER_WHEN = [
  ['today', 'Today'],
  ['yesterday', 'Yesterday'],
  ['week', '2 to 7 days ago'],
  ['month', '8 to 30 days ago'],
  ['older', 'Longer ago'],
]
const FILTER_STATES = [
  ['attention', STATE_LABEL.attention],
  ['working', STATE_LABEL.working],
  ['idle', STATE_LABEL.idle],
  ['past', STATE_LABEL.ended],
]
const noFilter = () => Object.fromEntries(Object.keys(FILTERS).map((k) => [k, []]))
function filterKept() {
  try {
    const kept = JSON.parse(localStorage.getItem('mc.filter'))
    return Object.fromEntries(Object.keys(FILTERS).map((k) => [k, Array.isArray(kept?.[k]) ? kept[k].filter((v) => typeof v === 'string') : []]))
  } catch {
    return noFilter()
  }
}
const filterCount = () => Object.values(app.filter).reduce((n, on) => n + on.length, 0)
// Which of FILTER_WHEN a time is in ('' for none known)
function agoOf(ts) {
  if (!(ts > 0)) return ''
  const midnight = new Date().setHours(0, 0, 0, 0)
  const days = ts >= midnight ? 0 : Math.ceil((midnight - ts) / 86400_000)
  return days === 0 ? 'today' : days === 1 ? 'yesterday' : days <= 7 ? 'week' : days <= 30 ? 'month' : 'older'
}
// How a session stands, as the State choices say it: one that is not heard from now is not running
function stateOfId(id) {
  const s = app.sessions.get(id)
  return s && !s.ended && s.online ? (standing(s) ?? 'past') : 'past'
}
// Whether something in the list or the Timeline is shown: { id, mid, project, at } (its session, its computer, the
// folder it ran in, and when it was last active)
function passes({ id, mid, project, at }) {
  const f = app.filter
  if (f.machines.length && !f.machines.includes(mid ?? '')) return false
  if (f.projects.length && !f.projects.includes(project || '')) return false
  if (f.labels.length && !f.labels.includes(markOf(id)?.label || '')) return false
  if (f.when.length && !f.when.includes(agoOf(at))) return false
  if (f.states.length && !f.states.includes(stateOfId(id))) return false
  return true
}
// The same of each kind of thing the list has: a session heard from, one read from its computer, a favorite or a
// reminder's session, a prompt and a lane
const liveMid = (s) => machineOn(s)?.id ?? (s.host ? looseId(s.host) : '')
const passesLive = (s) => passes({ id: s.id, mid: liveMid(s), project: s.project, at: s.lastActivity })
const passesPast = (s) => passes({ id: s.id, mid: s.machine, project: s.project || folderOf(s.cwd), at: s.lastActivity })
function passesKept(f) {
  const live = app.sessions.get(f.id)
  if (live) return passesLive(live)
  const past = app.catalog.get(f.machine)?.sessions.find((x) => x.id === f.id)
  return passes({ id: f.id, mid: f.machine, project: past?.project || f.project, at: past?.lastActivity ?? f.lastActivity })
}
const passesPrompt = (x) => passes({ id: x.sid, mid: x.mid, project: folderOf(x.session?.cwd), at: x.ts })
const passesLane = (x) => passes({ id: x.sid, mid: x.mid, project: folderOf(x.cwd), at: Math.max(x.last_ts || 0, ...x.blocks.map((b) => b.end)) })

// What each kind offers: every one this page knows of, and those pressed whether it does or not
function filterChoices() {
  const f = app.filter
  const sorted = (names) => [...new Set(names.filter(Boolean))].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }))
  const machines = new Map([...app.machines.values()].map((m) => [m.id, machineName(m)]))
  for (const c of looseComputers()) machines.set(c.id, c.name)
  for (const id of f.machines) if (!machines.has(id)) machines.set(id, id.startsWith('~') ? id.slice(1) : 'A computer not connected now')
  const projects = [
    ...[...app.sessions.values()].map((s) => s.project),
    ...[...app.catalog.values()].flatMap((c) => (c.sessions ?? []).map((s) => s.project)),
    ...[...app.projects.values()].flatMap((ps) => (ps ?? []).map((p) => folderName(p.cwd))),
    ...(app.prompts?.items ?? []).map((x) => folderOf(x.session?.cwd)),
    ...(app.lanes?.items ?? []).map((x) => folderOf(x.cwd)),
    ...app.favorites.map((x) => x.project),
    ...f.projects,
  ]
  return {
    machines: [...machines.entries()].sort((a, b) => a[1].localeCompare(b[1])),
    projects: sorted(projects).map((p) => [p, p]),
    labels: sorted([...labelsInUse(), ...f.labels]).map((l) => [l, l]),
    when: FILTER_WHEN,
    states: FILTER_STATES,
  }
}
function setFilter(next) {
  app.filter = next
  try {
    localStorage.setItem('mc.filter', JSON.stringify(app.filter))
  } catch {}
  markFilter()
  renderList()
  renderLanes()
}
function toggleFilter(kind, value) {
  const on = app.filter[kind]
  setFilter({ ...app.filter, [kind]: on.includes(value) ? on.filter((v) => v !== value) : [...on, value] })
}
// The funnels say how many are pressed; the menu, where it is open, what each kind offers
function markFilter() {
  const n = filterCount()
  for (const b of document.querySelectorAll('.filter-open')) {
    b.classList.toggle('on', n > 0)
    b.title = n ? `Filter: ${n} on` : 'Filter'
    b.setAttribute('aria-label', n ? `Filter the sessions: ${n} on` : 'Filter the sessions')
    const count = b.querySelector('.filter-count')
    count.hidden = !n
    count.textContent = n ? String(n) : ''
  }
  if (!el('filter-menu').hidden) drawFilterMenu()
}
function drawFilterMenu() {
  const choices = filterChoices()
  const focused = document.activeElement?.closest?.('#filter-list .menu-row')?.dataset.filter
  fill(
    el('filter-list'),
    ...Object.entries(FILTERS).flatMap(([kind, title]) =>
      choices[kind].length
        ? [
            h('div', { class: 'menu-head', 'data-kind': kind }, title),
            ...choices[kind].map(([value, name]) => {
              const on = app.filter[kind].includes(value)
              return h(
                'button',
                { type: 'button', class: 'menu-row' + (on ? ' on' : ''), role: 'menuitemcheckbox', 'aria-checked': String(on), 'data-filter': kind + ':' + value, onclick: () => toggleFilter(kind, value) },
                h('span', { class: 'filter-box', 'aria-hidden': 'true' }, on ? '✓' : ''),
                h('span', { class: 'menu-text' }, h('span', { class: 'menu-title' }, name)),
              )
            }),
          ]
        : [],
    ),
  )
  el('filter-clear').disabled = !filterCount()
  // (the one just pressed keeps the focus as the menu is drawn again)
  if (focused) el('filter-list').querySelector(`[data-filter="${CSS.escape(focused)}"]`)?.focus()
}
// Opened under the funnel that was pressed: the list's, or the Timeline's
function filterMenu(open, by) {
  const menu = el('filter-menu')
  if (open) {
    // (its right edge at the funnel's, unless that would put it past the window's left: then as far left as it goes)
    const r = by.getBoundingClientRect()
    const wide = Math.min(320, innerWidth - 16)
    menu.style.setProperty('--filter-top', Math.round(r.bottom + 4) + 'px')
    menu.style.setProperty('--filter-left', Math.round(Math.min(innerWidth - wide - 8, Math.max(8, r.right + 4 - wide))) + 'px')
    menu.opener = by
  }
  menu.hidden = !open
  for (const b of document.querySelectorAll('.filter-open')) b.setAttribute('aria-expanded', String(open && b === by))
  if (open) {
    drawFilterMenu()
    menu.querySelector('.menu-row')?.focus()
  }
}
for (const b of document.querySelectorAll('.filter-open')) b.addEventListener('click', () => filterMenu(el('filter-menu').hidden || el('filter-menu').opener !== b, b))
el('filter-clear').addEventListener('click', () => setFilter(noFilter()))
document.addEventListener('pointerdown', (ev) => !el('filter-menu').hidden && !ev.target.closest?.('#filter-menu, .filter-open') && filterMenu(false))
document.addEventListener('keydown', (ev) => ev.key === 'Escape' && !el('filter-menu').hidden && (filterMenu(false), el('filter-menu').opener?.focus()))
// Over the list and the Timeline while anything is pressed: what they are narrowed to, and the way back to everything
function filterLine(key) {
  if (!filterCount()) return null
  const choices = filterChoices()
  const said = Object.keys(FILTERS)
    .filter((kind) => app.filter[kind].length)
    .map((kind) => app.filter[kind].map((v) => choices[kind].find(([value]) => value === v)?.[1] ?? v).join(' or '))
  return h('div', { class: 'filter-line', 'data-key': key }, h('span', { class: 'filter-says' }, 'Only ', said.join(' · ')), h('button', { type: 'button', class: 'filter-off', onclick: () => setFilter(noFilter()) }, 'Show everything'))
}

// Some rows of a session's chat, as they were read here: the last its user typed is kept. Says whether there was one.
function typedHere(sid, rows) {
  const person = rows.findLast(personRow)
  if (person) notePrompt(sid, person)
  const mine = rows.findLast(typedRow)
  if (!mine) return false
  const text = typedText(mine).slice(0, 200)
  if (app.typed.get(sid) === text) return false
  app.typed.set(sid, text)
  return true
}

// A session's tile in the list. What it shows beside the session's name is as this device
// has it in the settings (`tile`): the project and computer it is on, its session id, the
// last thing its user typed (marked ❯, as a prompt is), the last thing Claude said, and when
// it was last heard from. What it is waiting for is always said.
function renderRow(s, { favorite = false, due = false } = {}) {
  const tile = app.tile
  // The project it's in, the machine, and what started it: what it's about is its title, or the name it was given here
  const sub = tile.where ? dotted(s.project !== s.title ? s.project : null, whereLabel(whereOf(s), s.machine)) : []
  const mark = markOf(s.id)
  const soon = !due && remindSoon(mark)
  const name = nameOf(s)
  const prompt = promptOf(s)
  // (a session is called by its first prompt until it is given a name: where that is still the last thing typed, its name says it)
  const typed = tile.prompt && prompt.slice(0, 80) !== name ? prompt : ''
  // What Claude has said since: as its card says, or, where the card does not (a plugin before 4.1.0), the
  // last thing said in it, unless that is its user's own last words
  // (nor a prompt with Claude in Chrome's instructions in front of it, which is how an older plugin had one)
  const said = !tile.reply ? '' : (s.lastReply ?? (s.preview !== prompt && !s.preview.startsWith('<browser_instruction>') ? s.preview : ''))
  const key = (due ? 'due:' : favorite ? 'favorite:' : 'open:') + s.id
  // Dimmed: one that has ended or is not heard from. Not among the favorites (or at the top for its reminder) where
  // its computer is connected, though: there it opens and is resumed from its row, as from its row under its
  // computer's name, which is not dimmed either. Under either heading a dimmed row is one not to be had back from here.
  const away = (s.state === 'ended' || s.state === 'offline') && !((favorite || due) && app.machines.has(s.machine))
  return h(
    'a',
    {
      class: ['row', s.id === app.current && 'active', away && 'dim', favorite && 'favorite', due && 'due'].filter(Boolean).join(' '),
      'data-key': key,
      href: '#/s/' + encodeURIComponent(s.id),
      ...(favorite ? { 'data-favorite': s.id, draggable: 'false' } : {}),
      ...(mark?.color ? { 'data-color': mark.color } : {}),
    },
    h('span', { class: 'dot ' + standing(s), title: STATE_LABEL[standing(s)] }),
    h(
      'div',
      { class: 'row-main' },
      // (the first line: its name, its label, ManyClaws' mark, when, and the star, at the end)
      h('div', { class: 'row-top' }, h('span', { class: 'row-title' + (app.unread.has(s.id) ? ' unread' : '') }, name), labelChip(mark), tile.by && startedBy(s), tile.time && rowTime(s), starButton(s)),
      (sub.length || s.agents?.length || soon) && h('div', { class: 'row-sub' }, sub, sub.length && s.agents?.length ? ' · ' : '', agentsMark(s), (sub.length || s.agents?.length) && soon ? ' · ' : '', soon),
      idLine(s),
      due && remindLine(mark),
      // (each line this device has its tiles show is there whether or not there is anything in it, so that a tile
      // keeps its height as what is said in it comes and goes: blank, or, before Claude has said anything to a
      // prompt it is working on, that it is working)
      tile.prompt && h('div', { class: 'row-prompt', ...(typed ? { title: 'The last thing you typed to it' } : {}) }, typed && h('span', { class: 'row-prompt-mark', 'aria-hidden': 'true' }, '❯'), h('span', { class: 'row-said' }, typed)),
      s.state === 'attention' ? h('div', { class: 'row-preview' }, '⚠ ' + (s.detail || 'Needs your attention')) : tile.reply && (said || s.state !== 'working' ? h('div', { class: 'row-preview' }, said) : h('div', { class: 'row-preview row-working' }, 'Working…')),
    ),
    due && doneButton(s),
    editButton(s, key),
    favorite && gripButton(s.id, nameOf(s)),
  )
}

// ---- The settings (#/settings, from the gear at the head of the list): a page of their own, where a
// conversation is, as the account's is. What the list shows, how the page looks, what a
// session's tile says, and this device's notifications. All of it is this device's own,
// kept in its browser: another device has its own. (Until 2026-10-08 they opened over the
// foot of the list, and were the first three of these.)

// ---- A computer connected with the code its ManyClaws plugin shows in Claude Code (#/connect): nine digits, the first
// three of which find it on the server, the other six of which it made and never sent. With them this page and the
// plugin make a key (pairAnswer), the plugin sends its computer's name sealed with it, and, approved here with the
// passkey, the page makes a token for that computer and gives it the token and the account's key (written out, mcf_…),
// sealed with the key the two made. Nothing of it is the server's to read.
// (the page connecting one: its head says what it is)
function connectHead(name, sub) {
  el('connect').querySelector('.chat-name').textContent = name
  el('connect').querySelector('.chat-sub').textContent = sub
}
// A box to type a computer's code into, where the page offers one besides Connect a computer (Settings, Account, the
// side where no session is open): the code is taken on to Connect a computer (#/connect), which checks it and asks for
// the passkey, as when it is typed there
function connectBox(where, { head = '' } = {}) {
  const typed = h('input', { type: 'text', inputmode: 'numeric', autocomplete: 'off', maxlength: '11', placeholder: '000 000 000', 'aria-label': 'The code the computer shows', class: 'pair-typed', 'data-part': 'connect-box-typed' })
  const form = h(
    'form',
    { class: 'connect-box', 'data-part': 'connect-box', 'data-where': where },
    head && h('p', { class: 'connect-box-head', 'data-part': 'connect-box-head' }, h('b', null, head)),
    h('p', { class: 'muted' }, 'Start Claude Code on the computer. Its ManyClaws plugin shows a code of nine digits: enter it here.'),
    h('div', { class: 'connect-box-row' }, typed, h('button', { type: 'submit', class: 'primary', 'data-part': 'connect-box-go' }, 'Connect')),
  )
  form.addEventListener('submit', (ev) => {
    ev.preventDefault()
    app.connectCode = typed.value
    typed.value = ''
    if (location.hash === '#/connect') openConnect()
    else location.hash = '#/connect'
  })
  return form
}
function openConnect() {
  leaveChat()
  connectHead('Connect a computer', 'With the code its ManyClaws plugin shows in Claude Code.')
  const body = el('connect-body')
  const u = app.account?.user
  if (!u || !sealing || !vault) return
  if (!app.key?.root)
    return void fill(body, h('p', { 'data-part': 'connect-cannot' }, app.key ? 'This browser keeps your key without a passkey, so it cannot connect a computer. Do it on one of your devices that keeps it under one.' : 'This browser does not have your key yet, so it cannot connect a computer. Approve it from one of your devices first, or connect the computer from one of them.'))
  const typed = h('input', { type: 'text', inputmode: 'numeric', autocomplete: 'off', maxlength: '11', placeholder: '000 000 000', 'data-part': 'connect-typed', class: 'pair-typed' })
  const note = h('span', { class: 'form-note', 'data-part': 'connect-note' })
  const go = h('button', { type: 'submit', class: 'primary', 'data-part': 'connect-go' }, 'Continue')
  const failed = (why) => ((note.textContent = sentence(why)), (note.className = 'form-note error'), (go.disabled = false))
  const form = h(
    'form',
    { class: 'guide-form', 'data-part': 'connect-form' },
    h('p', { 'data-part': 'connect-asks' }, 'Start Claude Code on the computer. Its ManyClaws plugin shows a code of nine digits there: enter it here.'),
    typed,
    h('div', null, go, ' ', note),
  )
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault()
    const code = typed.value.replace(/\D/g, '')
    if (code.length !== 9) return failed('the code is nine digits')
    go.disabled = true
    note.textContent = 'Checking…'
    note.className = 'form-note'
    const found = await fetch('/api/pairings?slot=' + code.slice(0, 3)).catch(() => null)
    if (!found?.ok) return failed(await errorFrom(found))
    const { id, point } = await found.json()
    let went
    try {
      went = await pairAnswer(id, point, code.slice(3), COMPUTER_PAIRING)
    } catch (err) {
      return failed(err.message)
    }
    if (went.wrong) {
      typed.select()
      return failed(went.left ? `that is not the code it shows: ${went.left} ${went.left === 1 ? 'try' : 'tries'} left` : 'that is not the code it shows, and it has had its three tries: type /manyclaws connect there for another')
    }
    connectAsk(body, id, went.paired, String(went.said?.name || 'this computer').slice(0, 60))
  })
  fill(body, form)
  typed.focus()
  // (a code typed into a box elsewhere on the page: taken up here as if typed here)
  if (app.connectCode) {
    typed.value = app.connectCode
    app.connectCode = ''
    form.requestSubmit()
  }
}
// Asked, once its code was the one typed: is it to be connected? Approved with the passkey, it is given a token of its
// own and the account's key
function connectAsk(body, id, paired, name) {
  const u = app.account.user
  const note = h('span', { class: 'form-note', 'data-part': 'connect-note' })
  const go = h('button', { type: 'submit', class: 'primary', 'data-part': 'connect-go' }, 'Connect')
  const failed = (why) => ((note.textContent = sentence(why)), (note.className = 'form-note error'), (go.disabled = false))
  const form = h(
    'form',
    { class: 'guide-form', 'data-part': 'connect-form' },
    h('p', { 'data-part': 'connect-asks' }, 'Connect ', h('b', null, name), ' to your account?'),
    h('p', { 'data-part': 'connect-warns' }, 'It is given an API token of its own and your encryption key. Connect it only if it is a computer you are at yourself, showing you that code.'),
    h('div', null, go, ' ', note),
  )
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault()
    go.disabled = true
    note.textContent = 'Asking for your passkey…'
    note.className = 'form-note'
    let opened
    try {
      opened = await unlocked()
    } catch (err) {
      return failed(err.message)
    }
    const written = sealing.keysText(opened.made)
    vault.forget({ ...opened.made, root: opened.root })
    const t = await sendJson('/api/account/tokens', { name, days: 0 })
    if (!t.ok) return failed('no API token could be made for it: ' + t.error)
    const why = await pairGive(id, paired, { token: t.data.token, key: written, account: String(u.email ?? ''), name })
    if (why) {
      // (the token made for it goes again: nothing has it)
      await fetch('/api/account/tokens/' + t.data.id, { method: 'DELETE' }).catch(() => {})
      return failed('it could not be handed over: ' + why)
    }
    await loadAccount().catch(() => {})
    fill(
      body,
      h('p', { 'data-part': 'connect-done', class: 'guide-status connected' }, '✓ ', h('b', null, name), ' is connecting. Its session is in your list in a moment, and Claude Code there says which account it joined.'),
      h('p', null, 'It signs in with an API token of its own, and is listed under Account, Computers: disconnect it there.'),
      h('p', null, h('a', { href: '#' }, 'Back to your sessions')),
    )
  })
  fill(body, form)
  go.focus()
}

function openSettings() {
  leaveChat()
  markTile()
  markHaiku()
  renderAlertsButton()
  drawSettingsNav()
  // (what Claude Haiku does for the Timeline on each computer, as they last said it, and asked again where that was a
  // while ago; once the page knows which computers there are)
  renderLanesHaiku()
  if (!(Date.now() - (app.lanes?.loaded ?? 0) < LANES_AGAIN_MS)) snapshotSeen.then(() => location.hash.split('?')[0] === '#/settings' && loadLanes())
}

// ---- Settings is in two groups: what is this device's own (#/settings) and what is the account's (#/account), each on a
// page of its own, kept apart (deon, 2026-10-24: "Something to keep account and device info separate but still have
// both very visible. Not just a long laundry list of options"). Beside either page the two are listed, each with its
// parts under it, and the part that is in sight is marked as the page is scrolled; on a phone the two are side by side
// over the page, with the parts of the one that is open under them. A part of either is gone to from there.
const SETTINGS_GROUPS = [
  { route: '#/settings', name: 'This device', says: () => 'What the list shows and how the page looks, here', body: 'settings-body' },
  { route: '#/account', name: 'Account', says: () => app.account?.user?.email || 'Your email, computers and browsers', body: 'account-body' },
]
// A group's parts, in their order: [id, what it is called]. This device's are the page's own; the account's are the
// ones its page has for this account (ACCOUNT_PARTS), whether or not it has been drawn yet.
function settingsParts(group) {
  if (group.route === '#/settings') return [...el('settings-body').querySelectorAll(':scope > .acct-part')].map((p) => [p.id, p.querySelector('h2').textContent])
  const a = app.account
  return a ? ACCOUNT_PARTS.filter(([, , has]) => !has || has(a)).map(([id, name]) => [id, name]) : []
}
function drawSettingsNav() {
  const here = location.hash.split('?')[0] === '#/settings' ? '#/settings' : '#/account'
  for (const nav of document.querySelectorAll('.set-nav'))
    fill(
      nav,
      ...SETTINGS_GROUPS.map((g) =>
        h(
          'div',
          { class: 'set-group' + (g.route === here ? ' on' : ''), 'data-group': g.route.slice(2) },
          h('a', { class: 'set-group-head', href: g.route, 'aria-current': g.route === here ? 'page' : null }, h('span', { class: 'set-group-name' }, g.name), h('span', { class: 'set-group-says' }, g.says())),
          h('ul', { class: 'set-parts' }, ...settingsParts(g).map(([id, name]) => h('li', null, h('a', { href: g.route, 'data-to': id, onclick: goSettingsPart }, name)))),
        ),
      ),
    )
  // (a part asked for from the other group: gone to once its page is drawn)
  const wanted = app.settingsPart && el(app.settingsPart)
  if (wanted && !wanted.closest('[hidden]')) {
    app.settingsPart = ''
    wanted.scrollIntoView({ block: 'start' })
  }
  markSettingsPart()
}
function goSettingsPart(ev) {
  const a = ev.currentTarget
  ev.preventDefault()
  if (location.hash.split('?')[0] === a.getAttribute('href')) return el(a.dataset.to)?.scrollIntoView({ block: 'start', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
  app.settingsPart = a.dataset.to
  location.hash = a.getAttribute('href')
}
// The part in sight: the last whose top has come to the top of the page, or at its foot the last of them, however short
function markSettingsPart() {
  const nav = [...document.querySelectorAll('.set-nav')].find((n) => !n.closest('[hidden]'))
  const body = nav?.parentElement.querySelector('.guide')
  if (!body) return
  const parts = [...body.querySelectorAll('.acct-part')]
  const top = body.getBoundingClientRect().top
  let at = parts.findLast((p) => p.getBoundingClientRect().top - top <= 96)?.id ?? parts[0]?.id
  if (body.scrollTop > 0 && body.scrollTop + body.clientHeight >= body.scrollHeight - 4) at = parts.at(-1)?.id
  for (const link of nav.querySelectorAll('.set-group.on [data-to]')) {
    const on = link.dataset.to === at
    if (on === link.classList.contains('on')) continue
    link.classList.toggle('on', on)
    // (on a phone, where the parts are a row of their own, the one in sight is brought into it)
    const row = link.closest('.set-parts')
    if (on && row.scrollWidth > row.clientWidth) row.scrollTo({ left: row.scrollLeft + link.getBoundingClientRect().left - row.getBoundingClientRect().left - 16 })
  }
}
for (const id of ['settings-body', 'account-body']) el(id).addEventListener('scroll', () => requestAnimationFrame(markSettingsPart), { passive: true })

// What a tile shows, as this device kept it: anything it did not keep is as it is to begin with
function tileKept() {
  let kept = null
  try {
    kept = JSON.parse(localStorage.getItem('mc.tile'))
  } catch {}
  const tile = { ...TILE }
  for (const k of ['where', 'id', 'prompt', 'reply', 'time', 'by', ...TILE_OPTIONS]) if (typeof kept?.[k] === 'boolean') tile[k] = kept[k]
  if ([1, 2, 3].includes(kept?.lines)) tile.lines = kept.lines
  return tile
}
function setTile(change) {
  app.tile = { ...app.tile, ...change }
  try {
    localStorage.setItem('mc.tile', JSON.stringify(app.tile))
  } catch {}
  markTile()
  renderList()
}
// A session made up for the settings, to show a tile on: what it says is long enough to run to three lines
const TILE_SAMPLE = {
  id: '3f6c2a91-5d4e-4b7a-9c18-e2a0b7d45f63',
  state: 'idle',
  title: 'Fix the flaky login test',
  project: 'ios-app',
  host: 'Mac Studio',
  // (running, and started from this page: its tile has ManyClaws' mark, where this device's tiles have it)
  online: true,
  hosted: true,
  lastPrompt: 'Find out why the login test is flaky on CI and fix it. Run the suite fifty times before you call it done, and tell me what the cause was.',
  lastReply: 'Reproduced it: the test taps before the keyboard has finished animating. Waiting on the field’s focus fixes it, and fifty runs in a row pass now where one in six failed before.',
}
// The settings say what this device has its tiles show: each choice as it stands, the
// number of lines to the page (app.css clamps by it), and a tile drawn that way
function markTile() {
  document.documentElement.dataset.tileLines = String(app.tile.lines)
  // (the star, the grip and the pencil this device leaves off its tiles, and that it says how to have them back)
  document.documentElement.dataset.tileOff = TILE_OPTIONS.filter((k) => !app.tile[k]).join(' ')
  el('tile-options-note').hidden = TILE_OPTIONS.every((k) => app.tile[k])
  for (const box of document.querySelectorAll('[data-tile]')) box.checked = !!app.tile[box.dataset.tile]
  for (const b of document.querySelectorAll('[data-tile-lines]')) b.setAttribute('aria-pressed', String(Number(b.dataset.tileLines) === app.tile.lines))
  const row = renderRow({ ...TILE_SAMPLE, lastActivity: Date.now() - 3 * 60_000 }, { favorite: true })
  // (it is a picture of a tile, a favorite's: it has what a tile in the list has, as this device has them, and none of it does anything)
  row.removeAttribute('href')
  row.removeAttribute('data-favorite')
  row.setAttribute('aria-hidden', 'true')
  row.inert = true
  const star = row.querySelector('.star')
  if (star) {
    star.classList.add('on')
    star.textContent = '★'
  }
  fill(el('tile-sample'), row)
}
for (const box of document.querySelectorAll('[data-tile]')) box.addEventListener('change', () => setTile({ [box.dataset.tile]: box.checked }))

// ---- The star, the grip and the pencil on a tile: each shown, or left off (the settings). Those left off are brought
// back on every tile by a long press or a double click on one, and stay until a press on a tile that is not on one of
// them, which goes on to do what it does.
const LONG_PRESS_MS = 500
// While they are back, the way to put them away again besides a press on a tile: a ✕ at the end of each heading of the list
const optionsDone = () =>
  h(
    'button',
    {
      type: 'button',
      class: 'options-done',
      'aria-label': 'Done: put the star, the grabber and the pencil away again',
      title: 'Done',
      onclick: (ev) => {
        ev.preventDefault()
        ev.stopPropagation()
        tileOptions(false)
      },
    },
    '✕',
  )
const onOption = (node) => !!node.closest?.('.star, .grip, .row-edit')
// (where none of them is left off there is nothing to bring back)
function tileOptions(on) {
  if (on && TILE_OPTIONS.every((k) => app.tile[k])) return
  if (on === document.documentElement.hasAttribute('data-tile-options')) return
  if (on) document.documentElement.dataset.tileOptions = ''
  else delete document.documentElement.dataset.tileOptions
}
{
  const list = el('session-list')
  let press = null // a press on a tile that may become a long one
  let longAt = 0 // when a long press brought them back: the click it ends with is not a press on the tile
  let finger = false
  const forget = () => {
    clearTimeout(press?.timer)
    press = null
  }
  // (a long press is a finger's way, a double click a mouse's; and there is one only where something is left off)
  const nothingOff = () => TILE_OPTIONS.every((k) => app.tile[k])
  list.addEventListener('pointerdown', (ev) => {
    finger = ev.pointerType !== 'mouse'
    if (!finger || nothingOff() || !ev.target.closest('.row') || onOption(ev.target) || ev.button > 0) return
    forget()
    press = {
      x: ev.clientX,
      y: ev.clientY,
      timer: setTimeout(() => {
        press = null
        longAt = Date.now()
        tileOptions(true)
        buzz()
      }, LONG_PRESS_MS),
    }
  })
  list.addEventListener('pointermove', (ev) => press && Math.hypot(ev.clientX - press.x, ev.clientY - press.y) > 10 && forget())
  for (const type of ['pointerup', 'pointercancel', 'pointerleave']) list.addEventListener(type, forget)
  // (a phone says a long press is one for its own menu: on a tile it is this)
  list.addEventListener('contextmenu', (ev) => {
    if (!finger || nothingOff() || !ev.target.closest('.row')) return
    ev.preventDefault()
    forget()
    longAt = Date.now()
    tileOptions(true)
  })
  list.addEventListener('dblclick', (ev) => ev.target.closest('.row') && !onOption(ev.target) && tileOptions(true))
  list.addEventListener(
    'click',
    (ev) => {
      if (!ev.target.closest('.row') || onOption(ev.target)) return
      if (Date.now() - longAt < 1000) {
        longAt = 0
        ev.preventDefault()
        ev.stopPropagation()
        return
      }
      tileOptions(false)
    },
    true,
  )
}
for (const b of document.querySelectorAll('[data-tile-lines]')) b.addEventListener('click', () => setTile({ lines: Number(b.dataset.tileLines) }))

const markPastBy = () => {
  for (const b of document.querySelectorAll('[data-set-by]')) b.setAttribute('aria-pressed', String(b.dataset.setBy === app.pastBy))
}
for (const b of document.querySelectorAll('[data-set-by]')) b.addEventListener('click', () => setPastBy(b.dataset.setBy))

el('show-ended').addEventListener('change', (ev) => {
  app.showEnded = ev.target.checked
  try {
    localStorage.setItem('mc.showEnded', app.showEnded ? '1' : '0')
  } catch {}
  renderList()
})

setInterval(renderList, 30_000)

// ---- Machines: each carries every session on it, running or not

const machineName = (m) => m?.label || m?.name || 'a machine'
const PAST_PAGE = 15

// ---- The release, as the release key signed it. The server hands out the list of every file of the release its page
// is of (release.json), with its signature; the page holds the signature to the key written here, which is the one the
// agent's installer names (SIGNERS, in agent/install.sh: a test holds the two to each other), and so takes nothing the
// server says of a release that the key did not sign. From the list: which release is the newest, and what its plugin
// is, as one digest of its files (seal.js, pluginDigest), which is what a computer's plugin is held to.
const RELEASE_SIGNERS = 'manyclaws namespaces="manyclaws-release" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMPeEfWVnYHahu/dRpMq7J+2eRNg67sQS+IJh/bH8PDD'
// (a browser may be told other keys in its own storage: what the page's own code could say, and nothing a server can. The
// tests' releases are signed with keys of their own.)
const releaseSigners = () => {
  try {
    return localStorage.getItem('mc.releaseSigners') || RELEASE_SIGNERS
  } catch {
    return RELEASE_SIGNERS
  }
}
// The newest release ({ release, made, plugin, agent, digest }); { unsigned: true } where the list is not signed by that key
async function loadRelease() {
  const [list, sig] = await Promise.all(['/release.json', '/release.json.sig'].map((p) => fetch(p, { cache: 'no-store' }).then((r) => (r.ok ? r.text() : null)).catch(() => null)))
  if (!list || !sig || !sealing) return void (app.release = null)
  if (!sealing.sshSigned(list, sig, releaseSigners())) return void (app.release = { unsigned: true })
  try {
    const l = JSON.parse(list)
    app.release = { release: l.release, made: l.made, plugin: l.plugin, agent: l.agent, digest: sealing.pluginDigest(sealing.pluginOfList(l)) }
  } catch {
    app.release = null
  }
}
// The list of the account's devices, as the root signed it: which may start sessions, and what plugins the owner
// allowed on a computer where they are no release
async function loadDevicesList() {
  if (!app.key || !vault) return
  const kept = await devicesKept()
  app.devicesList = kept ? await vault.readDevices(kept, app.key) : null
}
const allowedHere = (c, digest) => !!digest && !!app.devicesList?.allowed?.some((a) => a.machine === c.id && a.hash === digest)
// What a computer's plugin is, as the best word there is for it says: its agent's, which measured it by the keys it
// was installed with (`by: 'agent'`); else its sessions' own plugins', each of itself (`by: 'plugin'`). { by, release,
// digest, as, signed, local } or null. `local`: one loaded from a folder of its own, not from Claude Code's cache
function releaseOn(c) {
  if (c.m?.checks) {
    const p = c.m.plugins.find((x) => x.where === 'started') ?? c.m.plugins.find((x) => x.where === 'installed') ?? c.m.plugins[0]
    return p ? { by: 'agent', release: p.release, digest: p.digest, as: !!p.as, signed: !!p.signed, local: !!p.dir && !String(p.dir).includes('/plugins/cache/') } : null
  }
  const said = c.live.map((s) => s.release).filter((r) => r?.digest)
  const p = said.find((r) => !r.as) ?? said.at(-1)
  return p ? { by: 'plugin', release: p.release, digest: p.digest, as: !!p.as, signed: !!p.signed, local: false } : null
}
// A copy of the plugin, by its version: what its signed list says, else the name of the folder Claude Code keeps it in
// (…/manyclaws/manyclaws/<version>), which is all a copy from before releases were signed has to say of itself
const copyVersion = (x) => {
  const folder = String(x?.dir ?? '').split(/[\\/]/).pop()
  return x?.plugin ?? (versionOf(folder) ? folder : null)
}
// A plugin from before releases were signed and carried their list (MOVE_FROM), as its agent measured it: no list, and
// a version from before. Not one anybody changed, but one the one-time move replaces; nothing is sent to it all the same
const fromBefore = (bad) => !!bad && bad.by === 'agent' && !bad.signed && behind(bad.plugin, MOVE_FROM)
// A plugin that is no release, said by what there is to say of it: its release and the day that was made (where this page
// knows it: the newest release's), its version, and its digest
function copySays(n) {
  const made = n.release && n.release === app.release?.release && app.release.made ? dayOf(Date.parse(app.release.made + 'T12:00')) : ''
  return [n.release ? `release ${n.release}${made ? ` of ${made}` : ''}` : '', n.plugin ? `plugin ${n.plugin}` : '', n.digest.slice(0, 12)].filter(Boolean).join(', ')
}
// A plugin on a computer that is no release, and that its owner did not allow there: what its agent measured, what a
// session's plugin says of itself, or what it found Claude Code had fetched for it. The first that is, or null
function noReleaseOn(c) {
  if (c.m?.checks) {
    // (a copy Claude Code only keeps, beside the installed one, is no matter until a session runs it: below)
    const p = c.m.plugins.find((x) => x.where !== 'cached' && x.checked && !x.as && x.digest && !allowedHere(c, x.digest))
    if (p) return { digest: p.digest, by: 'agent', release: p.release, plugin: copyVersion(p), signed: !!p.signed }
    // (a session still running a copy from before an update: its agent measured that copy too, and holds it to its list)
    const kept = c.live.map((s) => c.m.plugins.find((x) => x.where === 'cached' && x.digest && x.digest === s.release?.digest)).find((x) => x && !x.as && !allowedHere(c, x.digest))
    if (kept) return { digest: kept.digest, by: 'agent', release: kept.release, plugin: copyVersion(kept), signed: !!kept.signed }
    // (and a session's plugin that says it is another than any its agent measured: one of the two is not as it says)
    const known = new Set(c.m.plugins.map((x) => x.digest))
    const other = c.live.find((s) => s.release?.digest && c.m.plugins.length && !known.has(s.release.digest) && !allowedHere(c, s.release.digest))
    if (other) return { digest: other.release.digest, by: 'differ', release: other.release.release, signed: !!other.release.signed, found: c.m.plugins.filter((x) => x.digest).map((x) => ({ release: x.release, digest: x.digest })) }
    return null
  }
  for (const s of c.live) {
    if (s.release?.digest && !s.release.as && !allowedHere(c, s.release.digest)) return { digest: s.release.digest, by: 'plugin', release: s.release.release, plugin: s.release.plugin ?? s.plugin ?? null, signed: !!s.release.signed }
    if (s.next?.digest && !s.next.as && !allowedHere(c, s.next.digest)) return { digest: s.next.digest, by: 'fetched', release: s.next.release, plugin: s.next.plugin ?? null, signed: !!s.next.signed }
  }
  return null
}
// Where nothing is sent: a computer whose plugin is no release, until its owner says what is to be done
const blockedComputer = (c) => (c ? noReleaseOn(c) : null)
// The computer a session is on, as a computer of this page's (computerOf), or null
const computerOfSession = (s) => (s ? computerOf(machineOn(s)?.id ?? (s.host ? looseId(s.host) : '')) : null)
// The plugin and the agent from before they were released signed and carried each other (6.0.0): they cannot be kept up
// to date from here, and are moved once, by a guide (upgrade.md)
const MOVE_FROM = '6.0.0'

// ---- What a computer needs done. Its plugin or its agent is older than the one this
// server hands out now; or its sessions are heard from while its agent is not, so that
// no session can be started on it. The server says what it hands out (the snapshot's
// `latest`); what a computer has is the computer's own to say: its agent's version in the
// agent's hello, its plugin's on each session's card, and there too which machine's agent
// the plugin found beside it. This page holds the one against the other: a mark by the
// computer's name in the list, and on the computer's own page what it is and what to do.

// A version: a run of numbers (4.0.1). One is behind another read number by number; what is no version is behind nothing.
const versionOf = (v) => (typeof v === 'string' && /^\d+(\.\d+)*$/.test(v) ? v.split('.').map(Number) : null)
function behind(has, newest) {
  const [a, b] = [versionOf(has), versionOf(newest)]
  if (!a || !b) return false
  for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) < (b[i] ?? 0)
  return false
}
// The machine a session is on, among the machines this page has now (one may have said hello since the session was read)
const machineOn = (s) => app.machines.get(s.machine) ?? [...app.machines.values()].find((m) => (s.agentBeside?.id && m.id === s.agentBeside.id) || (s.host && m.name === s.host)) ?? null
// The sessions heard from now
const heardNow = () => [...app.sessions.values()].filter((s) => s.online && !s.ended)
// A machine is not taken for one whose agent has stopped until it has been quiet this long. A computer that goes to
// sleep is not heard from at all, and its agent, which asks the server less often than its sessions do, is the first to
// be missed: by this long its sessions are missed too, and nothing is said of an agent on a computer that is away.
const AGENT_QUIET_MS = 90_000

// A computer, as this page speaks of one: a machine, which is one whose agent has said hello; or one known only by the
// sessions heard from on it, where no agent of the account's is. `id` is the machine's, or `~` and the host's name.
// `live`: its sessions heard from now.
const looseId = (host) => '~' + host
function computerOf(id) {
  const m = app.machines.get(id)
  if (m) return { id, m, name: machineName(m), live: heardNow().filter((s) => machineOn(s) === m) }
  if (!String(id).startsWith('~')) return null
  const live = heardNow().filter((s) => s.host === id.slice(1) && !machineOn(s))
  return live.length ? { id, m: null, name: live.find((s) => s.label)?.label || id.slice(1), live } : null
}
// The computers with no machine: each host a session is heard from on that is on none
const looseComputers = () => [...new Set(heardNow().filter((s) => s.host && !machineOn(s)).map((s) => s.host))].map((host) => computerOf(looseId(host))).filter(Boolean)
// The plugin a computer has, as its sessions say: the newest any of them runs. A session keeps the plugin it started
// with, so that is the one installed unless no session has started there since it was updated.
const pluginOn = (c) => c.live.map((s) => s.plugin).filter(versionOf).sort((a, b) => (behind(a, b) ? -1 : behind(b, a) ? 1 : 0)).at(-1) ?? null

// What it needs, each with what there is to say of it: { kind, has, newest }
function needsOf(c) {
  if (!c) return []
  const needs = []
  const plugin = pluginOn(c)
  // First, and in red: a plugin there that is no release, and that its owner did not allow there. Nothing is sent to the
  // computer until the owner says what is to be done.
  const bad = noReleaseOn(c)
  // (but a plugin from before releases were signed is the move's, below: blocked all the same, and said as what it is)
  const before = fromBefore(bad)
  if (bad && !before) needs.push({ kind: 'alarm', ...bad })
  // From before releases carried each other: moved once, by the guide. (An agent too old to be heard is said below.)
  const agentBefore = (c.m && !c.m.refused && versionOf(c.m.agent) && behind(c.m.agent, MOVE_FROM)) || (!c.m && behind(plugin, MOVE_FROM))
  const moving = agentBefore || before
  if (moving) needs.push(agentBefore ? { kind: 'move', has: c.m?.agent ?? plugin, what: c.m ? 'agent' : 'plugin' } : { kind: 'move', has: bad.plugin, what: 'plugin', blocked: bad.digest })
  // A newer release, with another plugin than the one there: asked for here, and done there
  const newest = app.release?.digest ? app.release : null
  const runs = releaseOn(c)
  if (!bad && !moving && newest && runs?.digest && runs.digest !== newest.digest && (runs.release ?? 0) < newest.release && !c.m?.upgrade) needs.push({ kind: 'update', has: runs.release, newest: newest.release, by: runs.by })
  // An upgrade there waiting for the sessions its agent runs to be done
  if (c.m?.upgrade) needs.push({ kind: 'upgrade-waiting', release: c.m.upgrade.release, sessions: c.m.hosted?.length ?? 0 })
  // No agent at all (its sessions' plugins say none is beside them): one can be set up, from the plugin there
  if (!c.m && !moving && c.live.length && c.live.every((s) => s.agentBeside === null)) needs.push({ kind: 'agent-setup' })
  // Its agent is not running: sessions are heard from on it, and its agent is not (a machine's, for a while now); or it
  // has no machine, and a session's plugin says of the agent beside it that there is none, or names one the account has not
  const down = c.m ? !c.m.online && Date.now() - (c.m.lastSeen ?? 0) > AGENT_QUIET_MS && c.live.length > 0 : c.live.some((s) => s.agentBeside !== undefined && s.agentBeside !== null)
  // Its agent is too old for the server to hear at all (the server says so of a machine whose hello it refused): that is
  // why nothing is heard of it, whatever else is. Else it is not running; else it is older than the newest, by what it
  // says now or, where it is not heard from, by what it last said: a computer that is away is as old when it is back.
  // Or it is running and has stopped asking the server for what to do (the server says so of a machine whose hello it
  // still has and whose polls it does not; said here only while that hello is a recent one).
  const stalled = !!c.m?.stalled && !c.m.online && Date.now() - (c.m.lastSeen ?? 0) < 2 * AGENT_QUIET_MS
  if (c.m?.refused) needs.push({ kind: 'agent-refused', has: versionOf(c.m.agent) ? c.m.agent : '', newest: app.latest.agent ?? '' })
  else if (stalled) needs.push({ kind: 'agent-stalled' })
  else if (down) needs.push({ kind: 'agent-down' })
  return needs
}

// ---- The one-time move. Since 6.0.0 the plugin carries the agent and the signed list it was released by, and the
// two are kept up to date from this page: one from before that knows nothing of how that is asked, so the first time is
// done on the computer, by Claude Code, from a guide (upgrade.md), and every time after that from here. An agent from
// before releases were signed (5.1.0) is removed and installed again in the same move. The page says so of an
// account that has such a computer: on a page of its own, brought up as the page comes in, and in a line across the
// top that leads to it, for as long as there is one.
const UPGRADE_PAGE = '#/account/upgrade'
// The line the guide is read by
const moveLine = () => `Read ${app.account?.server ?? location.origin}/upgrade.md and move ManyClaws on this computer to the new release.`
// The account's computers that are to be moved: by what each agent says it is now, or last said, and any the server
// would not hear at all for being too old
const toUpgrade = () => [...app.machines.values()].filter((m) => m.refused || behind(m.agent, MOVE_FROM) || pluginBefore(m)).sort((a, b) => machineName(a).localeCompare(machineName(b)))
// A machine whose agent is new enough and whose plugin is from before (fromBefore): its plugin's version, or null
const pluginBefore = (m) => {
  const bad = noReleaseOn(computerOf(m.id))
  return fromBefore(bad) ? bad.plugin : null
}
// Seen to as the account's computers are heard of: the line, the page where it is open, and the page brought up, once
// in a tab, where the page has come in at its list (someone who came for a session is at it, with the line above)
function seeToUpgrade() {
  showNotices()
  const at = location.hash.split('?')[0]
  if (at === UPGRADE_PAGE && !el('account').hidden && app.account) return renderUpgrade()
  if (!toUpgrade().length || (at !== '' && at !== '#')) return
  try {
    if (sessionStorage.getItem('mc.upgradeShown') === signInName()) return
    sessionStorage.setItem('mc.upgradeShown', signInName() ?? '')
  } catch {
    return
  }
  location.hash = UPGRADE_PAGE
}
// Each said in a few words, for where the mark is pointed at
const needSays = (n) =>
  ({
    alarm: n.by === 'differ' ? 'its plugin says it is something its agent did not find there: nothing is sent to it' : 'it is running a ManyClaws plugin that matches no signed release: nothing is sent to it',
    move: `its ${n.what} is ${n.has}, from before ManyClaws kept itself up to date: it is moved once, by a guide${n.blocked ? ', and nothing is sent to it until then' : ''}`,
    update: `release ${n.newest} is out`,
    'upgrade-waiting': `an update to release ${n.release} is waiting for the sessions started from this page to be done`,
    'agent-setup': 'it has no agent: your phone cannot start sessions on it',
    'agent-refused': `its agent is ${n.has ? n.has + ', ' : ''}too old for the server to hear`,
    'agent-down': 'its agent is not running: no session can be started on it',
    'agent-stalled': 'its agent has stopped answering, and wants starting again',
  })[n.kind]
// The way to a computer's own page, at the end of its line: a gear, with a mark on it where the computer needs something
function computerLink(c, says) {
  const needs = needsOf(c)
  const told = needs.length ? c.name + ': ' + needs.map(needSays).join('; ') + '.' : ''
  return h(
    'a',
    { class: 'machine-open' + (app.computer?.mid === c.id ? ' active' : ''), href: '#/computer/' + encodeURIComponent(c.id), 'aria-label': (told ? told + ' ' : c.name + ': ') + says.aria, title: told ? told + '\n' + says.title : says.title },
    icon('gear'),
    needs.length ? h('span', { class: 'machine-note', 'aria-hidden': 'true' }) : null,
  )
}
// A computer with no machine, in the list: only where it needs something, which is what it is listed for. It has no
// sessions of its own to list (those heard from are among the active ones): its name, and the way to its page.
function looseNodes(c) {
  if (!needsOf(c).length) return []
  return [
    h(
      'div',
      { class: 'group-head machine-head loose', 'data-key': 'computer:' + c.id },
      h('span', { class: 'machine-still' }, h('span', { class: 'machine-name' }, c.name), h('span', { class: 'plan' }, 'no agent')),
      computerLink(c, { aria: 'what it needs', title: `What ${c.name} needs` }),
    ),
  ]
}

// A machine's past sessions, newest first; `more` adds the next page
// What is said under a computer whose answer this browser's key does not open
const OTHER_KEY = 'This computer answered with something this browser cannot open: it has another key than this browser’s. Connect it again, with the code its plugin shows.'
// A machine's sessions are read again as what it runs changes: once in three seconds at the most, and what it says
// meanwhile is read once those are up, so that the last of it is not lost (a session its agent starts is said as it
// starts, before its transcript has anything in it, and again a moment after: dropped, that second word left the list
// without it). And one its agent runs that the list does not have yet, its transcript not read there yet, is asked for
// again a little after, a few times.
const CATALOG_AGAIN_MS = 3000
// What a machine says of what it runs, as its hello says it, opened (deviceOf): each session its agent runs (its state,
// mode, when it was last active), each one open in Claude Code there (its state, its title), and what it has indexed.
// A hello that says the same as the one before is no reason to read its lists again; after this long, one is.
const bySid = (a, b) => String(a.sid ?? a[0]).localeCompare(String(b.sid ?? b[0]))
const runsOn = (m) => JSON.stringify([[...(m.hosted ?? [])].sort(bySid), Object.entries(m.open ?? {}).sort(bySid), m.stats ?? {}])
const CATALOG_STALE_MS = 5 * 60_000
const catalogTimers = new Map() // machine id -> the reading waited for
const catalogMissed = new Map() // "machine id/session id" -> how many times it was asked for again
function catalogSoon(mid) {
  if (catalogTimers.has(mid)) return
  const read = () => {
    catalogTimers.delete(mid)
    if (!app.machines.get(mid)?.online) return
    loadCatalog(mid)
    if (app.pastBy === 'project') loadProjects(mid)
  }
  const wait = CATALOG_AGAIN_MS - (Date.now() - (app.catalog.get(mid)?.at ?? 0))
  if (wait <= 0) return read()
  catalogTimers.set(mid, setTimeout(read, wait))
}
function catalogMissing(mid) {
  const listed = new Set((app.catalog.get(mid)?.sessions ?? []).map((x) => x.id))
  const again = (app.machines.get(mid)?.hosted ?? []).map((x) => x.sid).filter((sid) => !listed.has(sid) && (catalogMissed.get(mid + '/' + sid) ?? 0) < 5)
  for (const sid of again) catalogMissed.set(mid + '/' + sid, (catalogMissed.get(mid + '/' + sid) ?? 0) + 1)
  if (again.length) catalogSoon(mid)
}

async function loadCatalog(mid, more = false) {
  // (a machine reads only what was sealed for it: where this device has no key, there is nothing to ask it with)
  if (!app.key) return void (app.catalog.set(mid, { sessions: [], more: false, loaded: false, failed: false, locked: true, at: Date.now() }), renderList())
  const have = app.catalog.get(mid)
  const before = more && have?.sessions.length ? have.sessions.at(-1).lastActivity : 0
  // `loaded` says the machine has answered at least once: until then its list is being read, not empty
  app.catalog.set(mid, { sessions: [], more: false, loaded: false, ...have, failed: false, locked: false, at: Date.now() })
  const r = await fetch(`/api/machines/${mid}/sessions?` + (await askOf({ limit: PAST_PAGE, before: before || 0 }))).catch(() => null)
  if (!r?.ok) {
    // (why not, as the server said it: that it is offline, that its agent has stopped answering, that it took too long.
    // What the machine itself answered comes sealed: where this browser's key does not open that, it has another key.)
    const said = r ? (await r.json().catch(() => null))?.error : null
    const why = typeof said !== 'string' || !said ? '' : isLocked(said) ? OTHER_KEY : sentence(said)
    app.catalog.set(mid, { ...app.catalog.get(mid), failed: why || true })
    return renderList()
  }
  const { sessions, locked } = await r.json()
  // (an answer this browser cannot open is no list: the computer sealed it with another key)
  if (locked) {
    app.catalog.set(mid, { ...app.catalog.get(mid), failed: OTHER_KEY })
    return renderList()
  }
  const kept = more ? (app.catalog.get(mid)?.sessions ?? []) : []
  // A first page read again keeps the pages already added below it
  // (but not one that has been worked in since, and so is in the first page now)
  const again = new Set(sessions.map((x) => x.id))
  const rest = more ? [] : (have?.sessions ?? []).filter((old) => sessions.length && old.lastActivity < sessions.at(-1).lastActivity && !again.has(old.id))
  if (app.sortBy === 'prompt') setTimeout(readPastPrompts, 0)
  app.catalog.set(mid, { sessions: [...kept, ...sessions, ...rest], more: more ? sessions.length === PAST_PAGE : (have?.more ?? sessions.length === PAST_PAGE), loaded: true, failed: false, at: Date.now() })
  // (one its agent runs that it does not have yet: read again in a little while)
  if (!more) catalogMissing(mid)
  renderList()
}

function machineNodes(m) {
  const catalog = app.catalog.get(m.id)
  const shut = app.shut.has(m.id)
  const nodes = [
    h(
      'div',
      { class: 'group-head machine-head', 'data-key': 'machine:' + m.id },
      // (its name, and the rest of its line up to the links, folds its sessions away and brings them back)
      h(
        'button',
        { type: 'button', class: 'machine-fold', 'aria-expanded': String(!shut), title: (shut ? 'Show the sessions on ' : 'Hide the sessions on ') + machineName(m), onclick: () => toggleMachine(m.id) },
        h('span', { class: 'project-mark', 'aria-hidden': 'true' }, shut ? '▸' : '▾'),
        h('span', { class: 'machine-name' }, whereLabel(machineName(m), m.id)),
        h('span', { class: 'plan' }, m.online ? (m.stats?.pending ? `indexing, ${m.stats.pending} files left` : '') : 'offline'),
      ),
      // (its own page: its color, a new session on it, and the Claude accounts on it where it has cswap; and what it needs, where it needs something)
      computerLink(computerOf(m.id), { aria: 'its color, a new session, and its settings', title: computerSays(m) }),
      optionsDone(),
    ),
  ]
  if (shut) return nodes
  if (app.pastBy === 'project' && m.online) return [...nodes, ...projectNodes(m)]
  // Every session on the machine, the ones running now among them, as far as the filter lets them
  const all = catalog?.sessions ?? []
  const shown = all.filter(passesPast)
  for (const s of shown) nodes.push(pastRow(s))
  if (all.length && !shown.length) nodes.push(h('div', { class: 'list-empty', 'data-key': 'none:' + m.id }, 'None of the sessions read so far match the filter.'))
  if (catalog?.more) nodes.push(h('button', { type: 'button', class: 'more-link', 'data-key': 'more:' + m.id, onclick: () => loadCatalog(m.id, true) }, 'Earlier sessions…'))
  if (m.online && catalog && !all.length) nodes.push(h('div', { class: 'list-empty', 'data-key': 'none:' + m.id }, catalog.locked ? 'Its sessions are end-to-end encrypted, and this device does not have your key: approve it from one of your devices that has it (Account) to read them.' : catalog.failed ? (typeof catalog.failed === 'string' ? catalog.failed : "The machine didn't answer.") : catalog.loaded ? 'No sessions yet.' : 'Reading the sessions…'))
  return nodes
}

// A machine's sessions are folded away under its name, and brought back, by a press on
// its name. Which machines are folded is kept on this device.
function toggleMachine(mid) {
  const list = el('session-list')
  const head = list.querySelector(`[data-key="machine:${CSS.escape(mid)}"]`)
  // (where its name is in the list, when it isn't held at the top of it)
  const place = () => {
    head.style.position = 'static'
    const top = head.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop
    head.style.position = ''
    return top
  }
  // Its name is held at the top of the list while its sessions go by under it. Folded
  // from there, the list stays at its name, with what comes after it under it. (Left to
  // itself the list would be somewhere in the next machine's sessions, or wherever the
  // browser thought best: not the same in any two of them.)
  const held = !!head && !app.shut.has(mid) && place() < list.scrollTop
  if (!app.shut.delete(mid)) app.shut.add(mid)
  try {
    localStorage.setItem('mc.shut', JSON.stringify([...app.shut]))
  } catch {}
  renderList()
  if (held && !app.listStale && head.isConnected) list.scrollTop = place()
}

// ---- Past sessions by project: the folder they ran in. Each project opens to its
// own sessions. Which it is, is one of the settings (Group by), for every machine alike.

function setPastBy(how) {
  app.pastBy = how === 'project' ? 'project' : 'time'
  try {
    localStorage.setItem('mc.pastBy', app.pastBy)
  } catch {}
  markPastBy()
  if (app.pastBy === 'project') for (const m of app.machines.values()) if (m.online) loadProjects(m.id)
  renderList()
}

async function loadProjects(mid) {
  const got = await readFolders(mid)
  if (!got) return
  app.projects.set(mid, got.folders)
  // The ones that are open are read again too: a session may have ended into one
  for (const key of app.projectOpen.keys()) if (key.startsWith(mid + '|')) loadProject(mid, key.slice(mid.length + 1))
  renderList()
}

async function loadProject(mid, cwd, more = false) {
  const key = mid + '|' + cwd
  const have = app.projectOpen.get(key)
  const before = more && have?.sessions.length ? have.sessions.at(-1).lastActivity : 0
  const r = await fetch(`/api/machines/${mid}/sessions?` + (await askOf({ limit: PAST_PAGE, cwd, before: before || 0 }))).catch(() => null)
  if (!r?.ok || !app.projectOpen.has(key)) return
  const { sessions } = await r.json()
  const again = new Set(sessions.map((x) => x.id))
  const shown = more ? [...(have?.sessions ?? []), ...sessions] : [...sessions, ...(have?.sessions ?? []).filter((old) => sessions.length && old.lastActivity < sessions.at(-1).lastActivity && !again.has(old.id))]
  app.projectOpen.set(key, { sessions: shown, more: more ? sessions.length === PAST_PAGE : (have?.more ?? sessions.length === PAST_PAGE) })
  renderList()
}

function toggleProject(mid, cwd) {
  const key = mid + '|' + cwd
  if (app.projectOpen.delete(key)) return renderList()
  app.projectOpen.set(key, { sessions: [], loading: true })
  renderList()
  loadProject(mid, cwd)
}

function projectNodes(m) {
  const all = app.projects.get(m.id)
  if (!all) return [h('div', { class: 'list-empty', 'data-key': 'none:' + m.id }, 'Reading the projects…')]
  if (!all.length) return [h('div', { class: 'list-empty', 'data-key': 'none:' + m.id }, 'No past sessions.')]
  // (the projects the filter names, where it names any; and in each, the sessions it lets through)
  const projects = all.filter((p) => !app.filter.projects.length || app.filter.projects.includes(folderName(p.cwd)))
  if (!projects.length) return [h('div', { class: 'list-empty', 'data-key': 'none:' + m.id }, 'None of its projects match the filter.')]
  const nodes = []
  // Two folders can share a name: then where each is tells them apart at a glance
  const names = new Map()
  for (const p of projects) names.set(folderName(p.cwd), (names.get(folderName(p.cwd)) ?? 0) + 1)
  for (const p of projects) {
    const key = m.id + '|' + p.cwd
    const open = app.projectOpen.get(key)
    nodes.push(
      h(
        'button',
        { type: 'button', class: 'project', 'data-key': 'project:' + key, 'aria-expanded': String(!!open), title: p.cwd, onclick: () => toggleProject(m.id, p.cwd) },
        h('span', { class: 'project-mark', 'aria-hidden': 'true' }, open ? '▾' : '▸'),
        // A session is running in it now
        liveIn(m.id, p.cwd) ? h('span', { class: 'dot live', title: 'A session is live here' }) : null,
        h('span', { class: 'project-name' }, folderName(p.cwd), names.get(folderName(p.cwd)) > 1 ? h('span', { class: 'project-where' }, ' ' + p.cwd.slice(0, -folderName(p.cwd).length - 1)) : null),
        h('span', { class: 'row-time' }, `${p.sessions} · ${ago(p.last_ts)}`),
      ),
    )
    if (!open) continue
    for (const s of open.sessions) if (passes({ id: s.id, mid: m.id, project: folderName(p.cwd), at: s.lastActivity })) nodes.push(pastRow(s, { inProject: true }))
    if (open.more) nodes.push(h('button', { type: 'button', class: 'more-link in-project', 'data-key': 'more:' + key, onclick: () => loadProject(m.id, p.cwd, true) }, 'Earlier sessions…'))
  }
  return nodes
}

const folderName = (cwd) => cwd.split(/[\\/]/).filter(Boolean).pop() ?? cwd

// Whether a session reporting now is on this machine, in this folder
const liveIn = (mid, cwd) => [...app.sessions.values()].some((s) => s.machine === mid && sameFolder(s.cwd, cwd) && isReporting(s.id))

// Windows takes c:\git\x and C:\Git\X for one folder
const folderKey = (cwd) => (/^[a-z]:[\\/]/i.test(cwd ?? '') ? cwd.toLowerCase().replace(/\//g, '\\') : cwd)
const sameFolder = (a, b) => folderKey(a) === folderKey(b)

const isReporting = (sid) => {
  const s = app.sessions.get(sid)
  return !!s && !s.ended && s.online
}
// A session its computer's agent says it runs, whose plugin the server hears nothing from: Claude Code goes on running it
// there, answering what it is sent, and nothing of that comes here. A reply to it is signed to start it again (the
// agent's Host.restart), which loads the plugin afresh (deon, 2026-11-16: "Another one that doesn't want to start up the
// session. Don't fix just that session, fix the app/agent")
const quietHosted = (s) => !!s && !!s.hosted && !s.online && !s.ended

// A session in a machine's list. One that's reporting now is marked live (a green dot)
// and opens as the live session it is; one that isn't opens from its transcript.
function pastRow(s, { inProject = false, favorite = false, due = false, where = false } = {}) {
  const live = isReporting(s.id)
  const now = live ? app.sessions.get(s.id) : null
  const active = live ? app.current === s.id : app.past?.sid === s.id && !app.past.sub
  const state = live ? ['live', 'Live'] : s.open ? ['open', 'Open in Claude Code on the machine, not reporting'] : ['past', 'Not running']
  // (a favorite whose machine isn't connected here can be seen, not opened)
  const reachable = live || app.machines.has(s.machine)
  const mark = markOf(s.id)
  // (one kept with nothing of what it is called, by a device that had no key: the start of its id)
  const name = mark?.name || (now?.title ?? s.title) || s.id.slice(0, 8)
  const soon = !due && remindSoon(mark)
  // (among the favorites it says which machine it's on: there it isn't under its machine's name)
  // (which project and which computer, where this device has its tiles say so: the settings)
  const key = due ? 'due:' + s.id : favorite ? 'favorite:' + s.id : `past:${s.machine}/${s.id}`
  const sub = dotted(inProject || !app.tile.where ? '' : s.project, app.tile.where && (favorite || due || where) ? (app.machines.has(s.machine) ? whereLabel(machineName(app.machines.get(s.machine)), s.machine) : s.where) : '', s.messages ? s.messages + ' messages' : '', live ? 'live' : s.open ? 'open on the machine' : '')
  return h(
    'a',
    {
      class: 'row past' + (live ? ' live' : '') + (active ? ' active' : '') + (inProject ? ' in-project' : '') + (favorite ? ' favorite' : '') + (due ? ' due' : '') + (reachable ? '' : ' dim'),
      'data-key': key,
      ...(reachable ? { href: live ? '#/s/' + encodeURIComponent(s.id) : `#/m/${s.machine}/${encodeURIComponent(s.id)}` } : { title: 'The computer this session is on is not connected' }),
      ...(favorite ? { 'data-favorite': s.id, draggable: 'false' } : {}),
      ...(mark?.color ? { 'data-color': mark.color } : {}),
    },
    h('span', { class: 'dot ' + state[0], title: state[1] }),
    h(
      'div',
      { class: 'row-main' },
      h('div', { class: 'row-top' }, h('span', { class: 'row-title' }, name), labelChip(mark), app.tile.time && h('span', { class: 'row-time' }, now?.lastActivity || s.lastActivity ? ago(now?.lastActivity ?? s.lastActivity) : ''), starButton(s)),
      h('div', { class: 'row-sub' }, sub, now?.agents?.length ? ' · ' : '', agentsMark(now), (sub.length || now?.agents?.length) && soon ? ' · ' : '', soon),
      idLine(s),
      due && remindLine(mark),
    ),
    due && doneButton(s),
    editButton(s, key, true),
    favorite && gripButton(s.id, name),
  )
}

// ---- Search: every session on every machine that's online. While its box is in use, the head of the list gives way
// to what is searched: the names the sessions go by here (Title, to begin with), what was typed to them (Prompt), or
// all that was said and done in them (Text); and beside those, Haiku, which is asked once (see askHaiku).

const SEARCH_BY = ['title', 'prompt', 'text']
function searchOpen(on) {
  if (el('list-pane').classList.contains('searching') === on) return
  el('list-pane').classList.toggle('searching', on)
  el('list-pane').querySelector(':scope > header.bar').hidden = on
  el('search-by').hidden = !on
  if (on) return
  // (left empty: the list as it is, at once, and the next search begins with the names)
  clearTimeout(searchTimer)
  app.search = { ...app.search, q: '', seq: app.search.seq + 1, data: null }
  setSearchBy('title', { run: false })
  renderList()
}
// In use: the box has the focus, or one of the ways beside it, or has words in it
const searchInUse = () => document.activeElement === el('search') || el('search-by').contains(document.activeElement) || !!el('search').value.trim()
function setSearchBy(by, { run = true } = {}) {
  if (SEARCH_BY.includes(by)) app.search.was = by
  app.search.by = by
  for (const b of document.querySelectorAll('#search-by [data-search-by]')) b.setAttribute('aria-pressed', String(b.dataset.searchBy === by))
  el('search-haiku').setAttribute('aria-pressed', String(by === 'haiku'))
  if (run) runSearch()
}
for (const ev of ['focus', 'pointerdown']) el('search').addEventListener(ev, () => searchOpen(true))
// (gone from the box and from what is beside it, with nothing typed: the head is back)
const searchLeft = () => setTimeout(() => searchInUse() || searchOpen(false), 0)
el('search').addEventListener('blur', searchLeft)
el('search-by').addEventListener('focusout', searchLeft)
// (a press on one of the ways leaves the box in use, with what was typed in it)
el('search-by').addEventListener('pointerdown', (ev) => ev.target.closest('button') && ev.preventDefault())
for (const b of document.querySelectorAll('#search-by [data-search-by]'))
  b.addEventListener('click', () => {
    setSearchBy(b.dataset.searchBy)
    el('search').focus()
  })
el('search-haiku').addEventListener('click', () => {
  askHaiku()
  el('search').focus()
})

el('search').addEventListener('input', () => {
  // (what Haiku found is of the words it was asked for: other words are searched the way that was chosen before)
  if (app.search.by === 'haiku') setSearchBy(app.search.was ?? 'title', { run: false })
  clearTimeout(searchTimer)
  searchTimer = setTimeout(runSearch, 200)
})
// The way out: the words gone, the box left, and the list and its head as they were (✕ at the end of the ways, or Escape)
function closeSearch() {
  el('search').value = ''
  el('search').blur()
  searchOpen(false)
}
el('search').addEventListener('keydown', (ev) => ev.key === 'Escape' && closeSearch())
el('search-close').addEventListener('click', closeSearch)

// The words are searched on every machine, the way chosen. For the text, what comes back first is which machines
// have matches, and in which of their projects, and the rest is read as it's opened; the names and the prompts
// come back as the sessions themselves.
async function runSearch() {
  const q = el('search').value.trim()
  const seq = ++app.search.seq
  searchOpen(searchInUse())
  if (!q) {
    app.search = { ...app.search, q: '', seq, data: null }
    return renderList()
  }
  app.search.q = q
  if (app.search.by === 'haiku') return renderList()
  // One letter matches most of everything
  if (q.length < 2) {
    app.search.data = { machines: [], found: [], short: true, by: app.search.by }
    return renderList()
  }
  const by = app.search.by
  if (app.search.data?.by !== by) app.search.data = null
  renderList()
  const data = { ...(await (by === 'title' ? titleSearch(q) : by === 'prompt' ? promptSearch(q) : textSearch(q))), by }
  if (seq !== app.search.seq) return // a newer search is on its way
  app.search.data = data
  if (by === 'text' && data.machines?.length) followSearch()
  renderList()
}

async function textSearch(q) {
  // The words go sealed, to every machine alike. (With nothing to seal them with they are not sent anywhere, and that is said.)
  const sealed = await sealFor({ q, subagents: true })
  if (!sealed) return { machines: [], locked: true }
  const r = await fetch('/api/search/machines?c=' + encodeURIComponent(sealed)).catch(() => null)
  return r?.ok ? await r.json() : { machines: [], failed: true }
}

// Every word, in what a session is called here
const searchWords = (q) => q.toLowerCase().split(/\s+/).filter(Boolean)
const hasWords = (text, words) => words.every((w) => String(text ?? '').toLowerCase().includes(w))

// The names: what the sessions reporting are called here, the names given to sessions, and what each computer's
// sessions are called there, asked of each with the words (which it matches in a session's title, first prompt or
// folder: the ones whose name has them all are kept here). A session called by a name of its own is found by that name.
async function titleSearch(q) {
  if (!app.key) return { found: [], locked: true }
  const words = searchWords(q)
  const found = new Map() // id -> { mid, s, live }
  for (const s of app.sessions.values()) if (hasWords(nameOf(s), words)) found.set(s.id, { mid: s.machine ?? '', s, live: true })
  for (const m of app.marks.values()) if (!found.has(m.id) && m.name && hasWords(m.name, words)) found.set(m.id, { mid: m.machine, s: { ...m, title: m.title || m.name, lastActivity: 0 } })
  const unreachable = []
  await Promise.all(
    [...app.machines.values()]
      .filter((m) => m.online)
      .map(async (m) => {
        const r = await fetch(`/api/machines/${m.id}/sessions?` + (await askOf({ q, limit: 500 }))).catch(() => null)
        if (!r?.ok) return void unreachable.push(machineName(m))
        for (const s of (await r.json()).sessions ?? []) {
          const had = found.get(s.id)
          if (had?.live) continue
          if (had || hasWords(markOf(s.id)?.name || s.title, words)) found.set(s.id, { mid: m.id, s })
        }
      }),
  )
  return { found: [...found.values()].sort((a, b) => (b.s.lastActivity ?? 0) - (a.s.lastActivity ?? 0)), unreachable }
}

// What was typed to them: the words in what their people typed alone (not a task's word, another session's, or a
// subagent's), on every machine, each session with its matches
async function promptSearch(q) {
  const sealed = await sealFor({ q, typed: true, limit: 30 })
  if (!sealed) return { found: [], locked: true }
  const r = await fetch('/api/search?c=' + encodeURIComponent(sealed)).catch(() => null)
  if (!r?.ok) return { found: [], failed: true }
  const data = await r.json()
  const found = []
  let indexing = 0
  for (const x of data.results ?? []) {
    const mid = x.machine?.id
    const m = app.machines.get(mid)
    const got = x.r && typeof x.r === 'object' ? x.r : null
    indexing += got?.indexing ?? 0
    for (const g of got?.results ?? []) {
      // (a search this page asked Haiku for is no prompt anyone typed)
      if (g.session?.first_prompt?.startsWith(HAIKU_SAYS)) continue
      const live = isReporting(g.sid) ? app.sessions.get(g.sid) : null
      found.push({ mid, s: live ?? catalogOf(mid, g.session ?? { sid: g.sid }, m?.open ?? {}, m?.hosted ?? []), live: !!live, hits: g.hits ?? [], last: g.hits?.[0]?.ts ?? 0 })
    }
  }
  return { found: found.sort((a, b) => b.last - a.last), unreachable: data.unreachable ?? [], indexing }
}

// The way down that was open stays open, read again for the new words; and a level
// with one thing in it opens by itself
function followSearch() {
  const { data, open } = app.search
  if (data.machines.length === 1) open.add('m:' + data.machines[0].machine.id)
  for (const g of data.machines) {
    if (!open.has('m:' + g.machine.id)) continue
    if (g.projects.length === 1) open.add('p:' + g.machine.id + '|' + g.projects[0].cwd)
    for (const p of g.projects) if (open.has('p:' + g.machine.id + '|' + p.cwd)) loadSearchSessions(g.machine.id, p.cwd)
  }
}

function toggleSearch(key, load) {
  const { open } = app.search
  if (open.has(key)) open.delete(key)
  else {
    open.add(key)
    // A machine opened onto its one project shows that project's sessions too
    if (key.startsWith('m:')) followSearch()
    load?.()
  }
  renderList()
}

// The sessions in a project that have matches, a page at a time
async function loadSearchSessions(mid, cwd, more = false) {
  const key = mid + '|' + cwd
  const q = app.search.q
  const have = app.search.sessions.get(key)
  const offset = more ? (have?.sessions.length ?? 0) : 0
  const r = await fetch(`/api/machines/${mid}/search?` + (await askOf({ q, cwd, limit: SEARCH_SESSIONS, offset, subagents: true }))).catch(() => null)
  if (app.search.q !== q) return
  if (!r?.ok) return void (app.search.sessions.set(key, { q, sessions: [], total: 0, failed: true }), renderList())
  const data = await r.json()
  const sessions = [...(more ? have.sessions : []), ...data.sessions]
  app.search.sessions.set(key, { q, sessions, total: data.total })
  if (sessions.length === 1) app.search.open.add('s:' + mid + '|' + sessions[0].id)
  for (const s of data.sessions) if (app.search.open.has('s:' + mid + '|' + s.id)) loadSearchHits(mid, s.id)
  renderList()
}

// The matches in a session, a page at a time
async function loadSearchHits(mid, sid, more = false) {
  const key = mid + '|' + sid
  const q = app.search.q
  const have = app.search.hits.get(key)
  const offset = more ? (have?.hits.length ?? 0) : 0
  // (which session is in what is sealed for the machine with the rest: it reads nothing beside that)
  const r = await fetch(`/api/machines/${mid}/sessions/${encodeURIComponent(sid)}/search?` + (await askOf({ q, sid, limit: SEARCH_HITS, offset, subagents: true }))).catch(() => null)
  if (app.search.q !== q) return
  if (!r?.ok) return void (app.search.hits.set(key, { q, hits: [], total: 0, failed: true }), renderList())
  const data = await r.json()
  app.search.hits.set(key, { q, hits: [...(more ? have.hits : []), ...data.hits], total: data.total })
  renderList()
}

const SEARCH_SESSIONS = 30
const SEARCH_HITS = 20
const count = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`

// What a search found, the way it was asked
function searchNodes() {
  const { data, by } = app.search
  if (by === 'haiku') return haikuNodes()
  // (what was found the way that was chosen before is not shown as what this way found)
  if (!data || data.by !== by) return [h('div', { class: 'list-empty' }, 'Searching…')]
  if (data.short) return [h('div', { class: 'list-empty' }, 'Keep typing: a search takes two letters or more.')]
  if (data.locked) return [h('div', { class: 'list-empty' }, 'Your sessions are end-to-end encrypted, and so is what you search them for: approve this device from one that has your key (Account) first.')]
  return by === 'text' ? textNodes() : foundNodes(data.found, { empty: data.failed ? 'The search could not be run.' : 'Nothing found.', notes: searchNotes(data) })
}

// Sessions found, under the computer each is on: each by its name and where it is, as the list shows those, and in
// its tile what the search found in it where that is said (Haiku's why), in place of what was last said in it; the
// lines of it a search found under it
function foundNodes(found, { empty, notes = [] } = {}) {
  const groups = new Map()
  for (const f of found) groups.set(f.mid ?? '', [...(groups.get(f.mid ?? '') ?? []), f])
  const nodes = []
  for (const [mid, list] of groups) {
    const m = app.machines.get(mid)
    nodes.push(h('div', { class: 'group-head', 'data-key': 'found:' + mid }, h('span', { class: 'machine-name' }, m ? whereLabel(machineName(m), mid) : (whereOf(list[0].s) ?? 'Elsewhere'))))
    for (const f of list) {
      const row = f.live ? renderRow(f.s) : pastRow(f.s)
      for (const said of row.querySelectorAll('.row-prompt, .row-preview, .row-remind')) said.remove()
      if (f.why) row.querySelector('.row-main').append(h('div', { class: 'row-why' }, f.why))
      // (what Claude Haiku found opens at the stretch of it it named, with the line beside it)
      if (f.at && row.matches('a[href]')) row.setAttribute('href', `#/m/${mid}/${encodeURIComponent(f.s.id)}?at=${encodeURIComponent(f.at)}&to=${encodeURIComponent(f.to || f.at)}`)
      nodes.push(row)
      for (const hit of f.hits ?? []) nodes.push(h('a', { class: 'hit', 'data-depth': 1, href: `#/m/${mid}/${encodeURIComponent(f.s.id)}?at=${encodeURIComponent(hit.uuid)}` + searchedWords() }, h('span', { class: 'hit-role' }, HIT_ROLES[hit.role] ?? hit.role), ...marked(hit.snippet)))
    }
  }
  if (!found.length && empty) nodes.push(h('div', { class: 'list-empty' }, empty))
  for (const n of notes) nodes.push(h('div', { class: 'list-empty' }, n))
  return nodes
}
// (what was searched for, for the chat a hit opens to mark)
const searchedWords = () => (app.search.q ? '&q=' + encodeURIComponent(app.search.q) : '')
const searchNotes = (data) => [data.unreachable?.length && 'Not searched (offline): ' + data.unreachable.join(', '), data.indexing && `Still indexing ${data.indexing} files; more may turn up.`, !app.machines.size && 'Search covers machines running the ManyClaws agent; none is connected.'].filter(Boolean)

// Machines with matches, then a machine's projects, a project's sessions, a session's matches
function textNodes() {
  const { data, open } = app.search
  const nodes = []
  // A row that opens onto what's under it
  const branch = (depth, key, load, title, label, tally) => {
    const isOpen = open.has(key)
    return h(
      'button',
      { type: 'button', class: 'project branch', 'data-depth': depth, 'aria-expanded': String(isOpen), title, onclick: () => toggleSearch(key, load) },
      h('span', { class: 'project-mark', 'aria-hidden': 'true' }, isOpen ? '▾' : '▸'),
      ...label,
      h('span', { class: 'row-time' }, tally),
    )
  }
  const note = (depth, text) => h('div', { class: 'list-empty branch-note', 'data-depth': depth }, text)
  for (const g of data.machines) {
    const mid = g.machine.id
    nodes.push(branch(0, 'm:' + mid, null, null, [h('span', { class: 'project-name' }, whereLabel(g.machine.name, mid))], `${count(g.hits, 'result')} in ${count(g.sessions, 'session')}`))
    if (!open.has('m:' + mid)) continue
    // Two folders can share a name: then where each is tells them apart
    const names = new Map()
    for (const p of g.projects) names.set(p.name, (names.get(p.name) ?? 0) + 1)
    for (const p of g.projects) {
      const pk = mid + '|' + p.cwd
      const where = names.get(p.name) > 1 ? h('span', { class: 'project-where' }, ' ' + p.cwd.slice(0, -p.name.length - 1)) : null
      nodes.push(branch(1, 'p:' + pk, () => loadSearchSessions(mid, p.cwd), p.cwd, [h('span', { class: 'project-name' }, p.name || 'No folder', where)], `${p.hits} in ${count(p.sessions, 'session')}`))
      if (!open.has('p:' + pk)) continue
      const found = app.search.sessions.get(pk)
      if (!found) nodes.push(note(2, 'Reading the sessions…'))
      else if (found.failed) nodes.push(note(2, "The machine didn't answer."))
      for (const s of found?.sessions ?? []) {
        const sk = mid + '|' + s.id
        const label = [isReporting(s.id) ? h('span', { class: 'dot live', title: 'Live' }) : null, h('span', { class: 'project-name session-name' }, markOf(s.id)?.name || s.title)]
        nodes.push(branch(2, 's:' + sk, () => loadSearchHits(mid, s.id), s.gone ? "Only its subagents' transcripts are left" : s.topic || s.title, label, `${s.hits} · ${ago(s.lastHit)}`))
        if (!open.has('s:' + sk)) continue
        const hits = app.search.hits.get(sk)
        if (!hits) nodes.push(note(3, 'Reading the results…'))
        else if (hits.failed) nodes.push(note(3, "The machine didn't answer."))
        for (const hit of hits?.hits ?? []) {
          const to = `#/m/${mid}/${encodeURIComponent(s.id)}?at=${encodeURIComponent(hit.uuid)}` + (hit.subagent ? '&sub=' + hit.subagent : '') + searchedWords()
          nodes.push(h('a', { class: 'hit', 'data-depth': 3, href: to }, h('span', { class: 'hit-role' }, HIT_ROLES[hit.role] ?? hit.role, hit.subagent ? ' (subagent)' : ''), ...marked(hit.snippet)))
        }
        if (hits && hits.total > hits.hits.length) nodes.push(h('button', { type: 'button', class: 'more-link', 'data-depth': 3, onclick: () => loadSearchHits(mid, s.id, true) }, `${hits.total - hits.hits.length} more…`))
      }
      if (found && found.total > found.sessions.length) nodes.push(h('button', { type: 'button', class: 'more-link', 'data-depth': 2, onclick: () => loadSearchSessions(mid, p.cwd, true) }, `${count(found.total - found.sessions.length, 'more session')}…`))
    }
  }
  if (!data.machines.length) nodes.push(h('div', { class: 'list-empty' }, data.failed ? 'The search could not be run.' : 'Nothing found.'))
  for (const n of searchNotes(data)) nodes.push(h('div', { class: 'list-empty' }, n))
  return nodes
}

// ---- Haiku: asked once, on each computer that is connected and can start a session, to look through the transcripts
// there for what was typed. It is a session like any started from here, in the first folder that computer allows,
// run by Claude Haiku, named for what it was asked, and left out of VS Code's list. What it asks to do is answered
// here, by this page, while it searches: Read, Grep and Glob, on the files under that computer's Claude Code folders'
// projects (where the transcripts are), and nothing else. It is told so, and a transcript that says otherwise to it
// is answered the same. Its answer is a list of sessions, each with why; then it is stopped.

const HAIKU_TOOLS = ['Read', 'Grep', 'Glob', 'Bash']
const HAIKU_SAYS = 'Search the Claude Code transcripts on this computer for:'
// The commands a search of its may run in Bash (Claude Code searches with Bash, and has no Grep or Glob tools now),
// each with what it may not be given: a way to run something else, write a file, or read one from elsewhere
const HAIKU_SHELL = {
  grep: ['-f', '--file'],
  egrep: ['-f', '--file'],
  rg: ['-f', '--file', '--pre', '--pre-glob', '--hostname-bin', '-z', '--search-zip', '--ignore-file'],
  find: ['-exec', '-execdir', '-ok', '-okdir', '-delete', '-fprint', '-fprint0', '-fprintf', '-fls'],
  ls: [],
  head: [],
  tail: [],
  wc: [],
  cut: [],
  sort: ['-o', '--output', '-T', '--temporary-directory', '--compress-program', '--files0-from'],
  uniq: [],
  tr: [],
  cat: [],
}
const haikuAsk = (q, folders) =>
  [
    `${HAIKU_SAYS} ${q}`,
    `They are JSON Lines files under ${folders.join(' and ')}: a folder for each project, in which a session's transcript is <session id>.jsonl, and its subagents' are under <session id>/subagents/. Search them with Bash, and with nothing but ${Object.keys(HAIKU_SHELL).join(', ')}, joined by | where you need to, on paths under that folder written out in full (no ~, no ..), with no redirection but 2>/dev/null, and none of ; && $( ) or backticks. Read a part of one with the Read tool. Nothing else will be allowed. Search for the words and for words that mean the same, and read around what you find to judge it. Leave out any session whose first message begins "${HAIKU_SAYS}": those are searches like this one.`,
    `The transcripts are large: most are far more than Read takes at once (25,000 tokens), and one line of one, a whole message, can be thousands of characters long. Never Read one whole, nor without offset and limit, and never print whole lines of one: first list the files that match (grep -l -r -i 'word' ${folders[0]} --include='*.jsonl'), then print only the few characters around each match (grep -o -i -E '.{0,120}word.{0,120}' <file> | head -20).`,
    'Each line of a transcript is a JSON object with a "uuid" of its own. For each session you name, find the "uuid" of the first line and of the last line of the part of it that matches: grep -n -i \'word\' <file> | grep -o -E \'"uuid":"[0-9a-f-]{36}"\' prints those of the lines with the word, in order.',
    'Reply with the sessions that match best, at most ten, the best first, one to a line, as: <session id> <uuid of the first line that matches> <uuid of the last line that matches> — <what in it matches, in a few words>. Reply with that list and nothing else. If none matches, reply: none',
  ].join('\n\n')
const haikuSaid = new Set() // the prompts of its that were answered here
// What this device asks Haiku with, and whether it says first what that spends: low effort, and said, to begin with
// (the settings, Haiku search; the warning's "Don't show this again")
function haikuKept() {
  let kept = null
  try {
    kept = JSON.parse(localStorage.getItem('mc.haiku'))
  } catch {}
  return { effort: EFFORTS.some(([v]) => v === kept?.effort) ? kept.effort : 'low', warn: kept?.warn !== false }
}
function haikuKeep(change) {
  try {
    localStorage.setItem('mc.haiku', JSON.stringify({ ...haikuKept(), ...change }))
  } catch {}
  markHaiku()
}
const effortSaid = (effort) => (effort ? (EFFORTS.find(([v]) => v === effort)?.[1] ?? effort).toLowerCase() + ' effort' : "its computer's default effort")
function markHaiku() {
  const { effort, warn } = haikuKept()
  const pick = el('set-haiku-effort')
  if (!pick.options.length) pick.replaceChildren(...EFFORTS.map(([v, label]) => h('option', { value: v }, v ? label : "Each computer's default")))
  pick.value = effort
  el('set-haiku-warn').checked = warn
}
el('set-haiku-effort').addEventListener('change', (ev) => haikuKeep({ effort: ev.target.value }))
el('set-haiku-warn').addEventListener('change', (ev) => haikuKeep({ warn: ev.target.checked }))
// The one of its searches a session is, while it searches
const haikuRun = (sid) => app.haiku?.runs.find((r) => r.sid === sid && r.state === 'searching') ?? null

// What it may do: read and search the files under the folders where the transcripts are, and nothing else. With Read,
// Grep or Glob, paths under them; with Bash, a command that only reads (haikuShell).
// Where the transcripts are under one of a computer's Claude Code folders, as Haiku is told it and its Bash takes it:
// with /, which Git Bash on Windows takes too (C:/Users/…), where a \ there is the shell's own (and refused here)
const haikuFolder = (root) => String(root).replace(/\\/g, '/').replace(/\/+$/, '') + '/projects'
// A path on Windows (a drive's letter), where \ and / are one, Git Bash's /c/ is C:/, and a name is any case
const onWindows = (folders) => folders.some((f) => /^[A-Za-z]:[\\/]/.test(f))
const pathKey = (p, windows) => (windows ? String(p).replace(/\\/g, '/').replace(/^\/([A-Za-z])(\/|$)/, '$1:/').toLowerCase() : String(p))
const underFolders = (p, folders) => {
  const windows = onWindows(folders)
  if (/(^|[\\/])\.\.([\\/]|$)/.test(p)) return false
  const k = pathKey(p, windows)
  return folders.some((f) => {
    const fk = pathKey(f, windows).replace(/\/+$/, '')
    return k === fk || k.startsWith(fk + '/')
  })
}
function haikuMay(r, folders) {
  if (r.kind !== 'approval' || !HAIKU_TOOLS.includes(r.tool)) return false
  const i = r.input ?? {}
  if (r.tool === 'Bash') return i.run_in_background !== true && haikuShell(i.command, folders)
  const paths = [i.file_path, i.path, typeof i.pattern === 'string' && /^([\\/]|[A-Za-z]:)/.test(i.pattern) ? i.pattern : null].filter((p) => typeof p === 'string' && p)
  return !!paths.length && paths.every((p) => underFolders(p, folders))
}

// A command's words, one list for each part of it between |, as the shell would take them; or null where it has more
// of the shell in it than words, quotes and pipes: another command after it, a substitution, a variable, a redirection
// (but 2>/dev/null), a backslash, a comment, a background
function shellWords(command) {
  const s = String(command ?? '')
  const parts = [[]]
  let word = null
  for (let i = 0; i < s.length; ) {
    const c = s[i]
    if (c === "'") {
      const j = s.indexOf("'", i + 1)
      if (j < 0) return null
      word = (word ?? '') + s.slice(i + 1, j)
      i = j + 1
    } else if (c === '"') {
      const j = s.indexOf('"', i + 1)
      if (j < 0 || /[$`\\!]/.test(s.slice(i + 1, j))) return null
      word = (word ?? '') + s.slice(i + 1, j)
      i = j + 1
    } else if (c === ' ' || c === '\t') {
      if (word !== null) parts.at(-1).push(word)
      word = null
      i++
    } else if (c === '|' && s[i + 1] !== '|') {
      if (word !== null) parts.at(-1).push(word)
      word = null
      parts.push([])
      i++
    } else if (word === null && s.startsWith('2>/dev/null', i) && /^($|[ \t|])/.test(s.slice(i + 11, i + 12))) {
      i += 11
    } else if (/[;&<>`$(){}\n\r\\!#]/.test(c) || c === '|') {
      return null
    } else {
      word = (word ?? '') + c
      i++
    }
  }
  if (word !== null) parts.at(-1).push(word)
  return parts.every((p) => p.length) ? parts : null
}

// Whether a command only reads under those folders: each part one of the commands above, given none of what it may
// not be, and every path in it (a word with a / in it, or after an option's =) under them, written out in full
function haikuShell(command, folders) {
  const parts = shellWords(command)
  if (!parts) return false
  // (on Windows a word is a path where it has a \\ in it or begins with a drive's letter, as well as where it has a /)
  const windows = onWindows(folders)
  const pathy = (p) => p.includes('/') || (windows && (p.includes('\\') || /^[A-Za-z]:/.test(p)))
  return parts.every(([name, ...args]) => {
    const not = HAIKU_SHELL[name]
    if (!not) return false
    // (uniq writes to a second file it is given: here it is given none, only options)
    if (name === 'uniq' && args.some((a) => !a.startsWith('-'))) return false
    return args.every((a) => {
      // an option it may not have, alone, with =, or among others run together (-iz)
      if (not.some((o) => a === o || a.startsWith(o + '=') || (o.length === 2 && /^-[A-Za-z]+$/.test(a) && a.slice(1).includes(o[1])))) return false
      if (a.startsWith('~')) return false
      // (tr is given characters, not files; cut a / to cut at, which is no path)
      if (name === 'tr') return true
      if (name === 'cut' && (a === '/' || /^-d\/$/.test(a))) return true
      // (the path in it: the word itself, or what follows an option's = or a short option's letter)
      const path = /^(--[A-Za-z][A-Za-z-]*=|-[A-Za-z](?=[\\/]|[A-Za-z]:))?(.*)$/s.exec(a)[2]
      if (!pathy(path)) return !/(^|[\\/])\.\.([\\/]|$)/.test(a)
      return underFolders(path, folders)
    })
  })
}

async function askHaiku() {
  const q = el('search').value.trim()
  const able = [...app.machines.values()].filter((m) => m.online && m.spawn && (m.roots ?? []).length)
  const { effort, warn } = haikuKept()
  // What it spends is said first, until this device is told not to (here, or in the settings)
  if (warn && q.length >= 2 && app.key && able.length) {
    const where = able.length === 1 ? machineName(able[0]) : `each of ${able.length} computers (${able.map(machineName).join(', ')})`
    const go = await ask('Search with Haiku?', {
      says: [`This spends Claude tokens. On ${where}, a session run by Claude Haiku, at ${effortSaid(effort)}, reads through the transcripts there, on the Claude account Claude Code is signed in to on that computer. How much depends on how much it reads.`, 'The effort, and whether this is asked, are in Settings, under Haiku search.'],
      yes: 'Search',
      check: "Don't show this again",
    })
    if (!go) return
    if (askChecked) haikuKeep({ warn: false })
  }
  setSearchBy('haiku', { run: false })
  // (one still searching for other words is stopped: it is this search that is wanted now)
  for (const run of app.haiku?.runs ?? []) if (run.state === 'searching' || run.state === 'starting') haikuStop(run, 'stopped')
  if (q.length < 2) app.haiku = { q, short: true, runs: [] }
  else if (!app.key) app.haiku = { q, locked: true, runs: [] }
  else {
    app.haiku = { q, effort, runs: able.map((m) => ({ mid: m.id, state: 'starting', folders: m.roots.map(haikuFolder) })) }
  }
  haikuDrawn()
  const hk = app.haiku
  await Promise.all(hk.runs.map((run) => haikuStart(hk, run)))
}

async function haikuStart(hk, run) {
  const m = app.machines.get(run.mid)
  const mode = m?.spawn?.modes?.includes('default') ? 'default' : undefined
  const order = await orderFor(run.mid, 'start', { prompt: haikuAsk(hk.q, run.folders), model: 'haiku', ...(hk.effort ? { effort: hk.effort } : {}), mode, name: 'Haiku search', listed: false })
  const r = order ? await fetch(`/api/machines/${run.mid}/sessions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ order }) }).catch(() => null) : null
  const data = (await r?.json().catch(() => ({}))) ?? {}
  if (run.state !== 'starting') return
  if (!r?.ok) {
    run.state = 'failed'
    run.why = (data.error ?? 'Haiku could not be started there') + whyOf(data)
    return haikuDrawn()
  }
  run.sid = data.sid
  run.state = 'searching'
  dressNew(data.sid, run.mid, { name: 'Haiku search: ' + hk.q.slice(0, 60) })
  haikuDrawn()
  haikuWatch()
}

// Looked at whenever a session is heard from: what one of its searches asks is answered, and one whose turn is over has its answer read
function haikuWatch() {
  if (!app.haiku || !app.key) return
  for (const run of app.haiku.runs) {
    if (run.state !== 'searching') continue
    const s = app.sessions.get(run.sid)
    if (!s) continue
    for (const r of s.pendingRequests ?? []) {
      if ((r.status && r.status !== 'pending') || haikuSaid.has(r.rid)) continue
      haikuSaid.add(r.rid)
      answer(r, haikuMay(r, run.folders) ? { decision: 'allow' } : { decision: 'deny', reason: `In this search only reading and searching the files under ${run.folders.join(' and ')} is allowed: Bash with nothing but ${Object.keys(HAIKU_SHELL).join(', ')}, joined by | where needed, every path under that folder written out in full, no redirection but 2>/dev/null and none of ; && $( ) or backticks; or Read, with offset and limit.` }, { quiet: true })
    }
    if (s.state === 'idle' && s.lastReply) haikuRead(run)
  }
}

// Its answer, the last thing it said, read from its chat (a session's card has only the start of it); and then it is stopped
async function haikuRead(run) {
  run.state = 'reading'
  const r = await fetch('/api/sessions/' + encodeURIComponent(run.sid) + '/messages?limit=30').catch(() => null)
  const rows = r?.ok ? ((await r.json()).messages ?? []) : []
  const said = rows.findLast((m) => m.role === 'assistant' && m.text)?.text ?? ''
  haikuStop(run)
  const seen = new Set([run.sid, ...(app.haiku?.runs ?? []).map((x) => x.sid)])
  run.found = []
  // (each line: the session, then the first and the last line of what matches in it where it said them, then why)
  for (const line of said.split('\n')) {
    const ids = [...line.matchAll(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi)].map((m) => [m[0].toLowerCase(), m.index + m[0].length])
    if (!ids.length || seen.has(ids[0][0])) continue
    seen.add(ids[0][0])
    const why = line.slice(ids.at(-1)[1]).replace(/^(\.jsonl)?[\s—–:|*_"-]+|[*_\s]+$/g, '')
    run.found.push({ mid: run.mid, sid: ids[0][0], at: ids[1]?.[0] ?? '', to: ids[2]?.[0] ?? '', why })
  }
  run.found = run.found.slice(0, 10)
  // (each as its computer has it: one it does not have is not a session there, whatever Haiku said)
  await Promise.all(
    run.found.map(async (f) => {
      const page = await fetch(`/api/machines/${run.mid}/sessions/${encodeURIComponent(f.sid)}/messages?` + (await askOf({ sid: f.sid, limit: 1 }))).then((x) => (x.ok ? x.json() : null), () => null)
      f.s = page?.session ?? null
      f.live = isReporting(f.sid)
      if (f.live) f.s = app.sessions.get(f.sid)
    }),
  )
  run.found = run.found.filter((f) => f.s)
  run.state = 'done'
  haikuDrawn()
}

function haikuStop(run, state = run.state) {
  run.state = state
  haikuDrawn()
  if (run.sid) fetch(`/api/machines/${run.mid}/sessions/${encodeURIComponent(run.sid)}/stop`, { method: 'POST' }).catch(() => {})
}

function haikuDrawn() {
  el('search-haiku').classList.toggle('busy', !!app.haiku?.runs.some((r) => ['starting', 'searching', 'reading'].includes(r.state)))
  if (app.search.by === 'haiku') renderList()
}

function haikuNodes() {
  const hk = app.haiku
  const note = (text) => h('div', { class: 'list-empty' }, text)
  if (!hk || hk.short) return [note('Type what to look for first: two letters or more.')]
  if (hk.locked) return [note('Your sessions are end-to-end encrypted, and so is what you search them for: approve this device from one that has your key (Account) first.')]
  if (!hk.runs.length) return [note('None of your computers that is connected can start a session, so Haiku cannot be asked to search there.')]
  const nodes = [h('div', { class: 'haiku-note', 'data-key': 'haiku-asked' }, `Haiku was asked to look for: ${hk.q}`)]
  for (const run of hk.runs) {
    const m = app.machines.get(run.mid)
    const name = machineName(m)
    if (run.state !== 'done') {
      nodes.push(h('div', { class: 'group-head', 'data-key': 'haiku:' + run.mid }, h('span', { class: 'machine-name' }, whereLabel(name, run.mid))))
      const says = { starting: `Starting Haiku on ${name}…`, searching: `Haiku is reading the transcripts on ${name}…`, reading: `Reading what Haiku found on ${name}…`, failed: `Haiku could not search ${name}: ${run.why}.`, stopped: 'Stopped.' }[run.state]
      nodes.push(h('div', { class: 'haiku-note' }, says, run.state === 'searching' ? [' ', h('a', { href: '#/s/' + encodeURIComponent(run.sid) }, 'Watch it')] : null))
      continue
    }
    if (run.found?.length) nodes.push(...foundNodes(run.found))
    else nodes.push(h('div', { class: 'group-head', 'data-key': 'haiku:' + run.mid }, h('span', { class: 'machine-name' }, whereLabel(name, run.mid))), note(`Haiku found nothing on ${name}.`))
  }
  return nodes
}

const HIT_ROLES = { user: 'You', assistant: 'Claude', tool: 'Ran', result: 'Output' }

// A snippet from the index, its matches between \u0001 and \u0002
function marked(snippet) {
  const out = []
  for (const part of snippet.split(/(\u0001[^\u0002]*\u0002)/)) {
    if (part.startsWith('\u0001')) out.push(h('mark', null, part.slice(1, -1)))
    else if (part) out.push(part)
  }
  return out
}

// ---- A past session: read from its transcript on the machine, a page at a time.
// A reply resumes it there.

const PAST_ROWS = 200
const FOLLOW_ROWS = 60 // lines read again to see what a running session has written since

// Opened at a place in it (`at`, a line's uuid): a search hit, a prompt, or the first line of a stretch of it, a
// Timeline block (`upto`: the first line of the next block, which is not its, or `end`) or what Claude Haiku found
// (`to`: its last line); `words`, what was searched for. The rest of it is there too, read a page at a time as it is
// scrolled to, and the end of it at a press
async function openPast(mid, sid, { at = '', sub = '', to = '', upto = '', words = '' } = {}) {
  clearInterval(pastTimer)
  findOpened(sid)
  leaveView()
  app.current = null
  document.body.classList.add('chat-open')
  el('empty').hidden = true
  el('chat').hidden = false
  el('requests').hidden = true
  el('attention').hidden = true
  // Kept from the last look at it, it's put back, unless a search hit points at a place it doesn't have
  const key = `m:${mid}/${sid}/${sub}`
  const kept = app.views.get(key)
  if (kept && (!at || kept.nodes.some((n) => isAt(n, at)))) {
    app.past = kept.past
    Object.assign(app.past, { at, span: { to, upto }, words })
    applyChatLook()
    const left = enterView(key)
    renderChips()
    showDraft()
    renderList()
    renderPastHeader()
    markChat()
    if (!showFound(at)) el('messages').scrollTop = el('messages').scrollHeight - left
    pastTimer = setInterval(followPast, 5000)
    // What's been written since it was put away
    return followPast({ sure: true })
  }
  app.views.delete(key)
  const p = (app.past = { mid, sid, at, sub, from: 0, to: 0, session: null, loaded: false, span: { to, upto }, words })
  applyChatLook()
  el('messages').replaceChildren(h('div', { class: 'msg notice' }, 'Reading the transcript…'))
  renderChips()
  showDraft()
  renderList()
  renderPastHeader()
  const page = await pastPage({ around: at })
  if (!page) return
  el('messages').replaceChildren(...pastNodes(page), ...laterNodes())
  p.loaded = true
  watchEarlier()
  watchLater()
  markChat()
  // The place a search hit pointed at, or the end
  if (!showFound(at)) scrollToEnd()
  showLatest()
  refoldSoon()
  // One that's open in a Claude Code on the machine is still being written: follow it
  pastTimer = setInterval(followPast, 5000)
}

// A row a search hit points at: the line it's drawn from, or the call whose result the line carries
const isAt = (node, uuid) => !!node.dataset && (node.dataset.uuid === uuid || node.dataset.result === uuid)

function showFound(at) {
  const box = el('messages')
  for (const node of box.querySelectorAll('.msg.found')) node.classList.remove('found')
  const hit = at && [...box.querySelectorAll('.msg')].find((n) => isAt(n, at))
  if (!hit) return false
  // (a stretch from its start, with the line beside it; a hit in the middle of what is in sight)
  const span = app.past && app.past.at === at && (app.past.span?.to || app.past.span?.upto)
  if (!span) hit.classList.add('found')
  hit.scrollIntoView({ block: span ? 'start' : 'center' })
  return true
}

// ---- What the chat was opened at, marked in it, and kept so as rows come and go: a stretch of it (a Timeline block, or
// what Claude Haiku found) has a line down its right from its first row to its last, and the words searched for (in
// the list, or in Search this session) are marked wherever they are (deon, 2026-10-31: "it should run a line on the
// right of the session indicating where the block start and end", "It should highlight the words you're searching
// for")
function markSpan() {
  const box = el('messages')
  const rows = [...box.querySelectorAll(':scope > .msg')]
  for (const row of rows) row.classList.remove('in-span', 'span-first', 'span-last')
  const p = app.past
  const span = p?.span
  if (!p?.at || !(span?.to || span?.upto)) return []
  const first = rows.findIndex((n) => isAt(n, p.at))
  if (first < 0) return []
  const marked = []
  for (let i = first; i < rows.length; i++) {
    const row = rows[i]
    // (up to the first line of the next block, which is not this one's; or up to and with its last line, every row of it)
    if (span.upto && span.upto !== 'end' && i > first && isAt(row, span.upto)) break
    if (span.to && marked.length && !isAt(row, span.to) && isAt(marked.at(-1), span.to)) break
    row.classList.add('in-span')
    marked.push(row)
  }
  marked[0]?.classList.add('span-first')
  // (where its end is not here yet, the line goes on to the last row there is)
  const ends = span.upto === 'end' || (span.upto ? rows.some((n, i) => i > first && isAt(n, span.upto)) : isAt(marked.at(-1), span.to))
  if (ends) marked.at(-1)?.classList.add('span-last')
  return marked
}
// The line: one, down the chat's right edge, beside its first row to its last
const spanWatch = new ResizeObserver(() => placeSpan())
function placeSpan() {
  const box = el('messages')
  const rows = [...box.querySelectorAll(':scope > .msg.in-span')]
  let line = box.querySelector(':scope > .span-line')
  if (!rows.length) return void line?.remove()
  if (!line) box.append((line = h('div', { class: 'span-line', 'aria-hidden': 'true' })))
  const top = rows[0].offsetTop
  line.classList.toggle('open', !rows.at(-1).classList.contains('span-last'))
  line.style.top = top + 'px'
  line.style.height = rows.at(-1).offsetTop + rows.at(-1).offsetHeight - top + 'px'
}
const FOUND_WORDS = 'found-words'
function markWords() {
  if (!globalThis.CSS?.highlights || typeof Highlight === 'undefined') return
  const q = app.find?.q || app.past?.words || ''
  const words = [...new Set(q.toLowerCase().split(/[^\p{L}\p{N}_]+/u).filter((w) => w.length > 1))]
  if (!words.length) return void CSS.highlights.delete(FOUND_WORDS)
  const ranges = []
  const walk = document.createTreeWalker(el('messages'), NodeFilter.SHOW_TEXT)
  for (let node = walk.nextNode(); node && ranges.length < 5000; node = walk.nextNode()) {
    if (!node.parentElement?.closest('.msg')) continue
    const text = node.data.toLowerCase()
    for (const w of words)
      for (let i = text.indexOf(w); i >= 0; i = text.indexOf(w, i + w.length)) {
        const range = new Range()
        range.setStart(node, i)
        range.setEnd(node, i + w.length)
        ranges.push(range)
      }
  }
  CSS.highlights.set(FOUND_WORDS, new Highlight(...ranges))
}
function markChat() {
  spanWatch.disconnect()
  const rows = markSpan()
  for (const row of rows) spanWatch.observe(row)
  placeSpan()
  markWords()
}
// (and again as rows are added, drawn again or folded, a moment after)
let markTimer = 0
new MutationObserver((changes) => {
  // (not for the line itself, put in or taken out)
  if (changes.every((c) => c.type === 'childList' && [...c.addedNodes, ...c.removedNodes].every((n) => n.classList?.contains('span-line')))) return
  clearTimeout(markTimer)
  markTimer = setTimeout(markChat, 120)
}).observe(el('messages'), { childList: true, subtree: true, characterData: true })

// ---- The rows after the page it was opened at: read a page at a time as they are scrolled to; the rest of them at a
// press at the foot of what is drawn, which says they are not read yet (deon, 2026-10-31: "the bottom line of the page
// just needs to have an indication that the rest hasn't been loaded yet"); and all of them at a press of the arrow to
// the latest, which goes to the end
const laterWatch = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && loadLater(), { root: el('messages'), rootMargin: '0px 0px 600px 0px' })
function laterNodes() {
  const p = app.past
  if (!p || !(p.to < p.total)) return []
  return [h('div', { class: 'later' }, h('span', { class: 'later-says' }, 'The rest of this session isn’t loaded yet.'), h('button', { type: 'button', class: 'later-go', onclick: () => loadLater({ all: true, go: false }) }, 'Load it'))]
}
function watchLater() {
  laterWatch.disconnect()
  const button = el('messages').querySelector(':scope > .later')
  if (button) laterWatch.observe(button)
}
async function loadLater({ all = false, go = true } = {}) {
  const p = app.past
  if (!p?.loaded || !(p.to < p.total)) return all && go && scrollToEnd()
  if (app.loadingLater) return all && ((app.laterAll = true), (app.laterGo ||= go))
  app.loadingLater = true
  app.laterAll = all
  app.laterGo = all && go
  const box = el('messages')
  // (the foot says it is being read, until it is, or could not be)
  const reading = (on) => {
    const foot = box.querySelector(':scope > .later')
    if (!foot) return
    foot.classList.toggle('loading', on)
    foot.querySelector('.later-says').textContent = on ? 'Loading the rest of this session…' : 'The rest of this session isn’t loaded yet.'
  }
  reading(true)
  try {
    while (app.past === p && p.to < p.total) {
      const size = app.laterAll ? 1000 : PAST_ROWS
      const page = await pastPage({ after: p.to, limit: size, keep: true })
      if (!page || app.past !== p) return
      box.querySelector(':scope > .later')?.remove()
      p.to = Math.max(p.to, page.to)
      box.append(...pastNodes(page, { follow: true }), ...laterNodes())
      if (!app.laterAll) break
      reading(true)
    }
    if (app.past !== p) return
    watchLater()
    refoldSoon()
    if (app.laterGo) scrollToEnd()
    showLatest()
  } finally {
    app.loadingLater = false
    if (app.past === p) reading(false)
  }
}

// ---- Search in the open session (the bar over its chat): the whole of its transcript as its computer's agent finds it
// (search.hits, sealed as every search is), the latest first, its subagents' too; a hit goes to its row where the page has
// it, and otherwise opens the chat there, as one in the list's search does. Where its computer has no agent to ask, or
// it does not answer, what this page has of the chat is searched. Kept while the same session is open.
const FIND_HITS = 50
let findTimer = 0
function findOpened(sid) {
  if (app.find?.sid === sid) return
  app.find = { sid, q: '', hits: [] }
  el('find-q').value = ''
  showFind()
}
// The session open, and its computer where its agent can be asked
function findTarget() {
  if (app.past) return { mid: app.past.mid, sid: app.past.sid, ask: true }
  const s = app.sessions.get(app.current)
  if (!s) return null
  const m = app.machines.get(s.machine)
  return { mid: s.machine, sid: s.id, ask: !!m?.online && (m.capabilities ?? []).includes('search') }
}
async function runFind() {
  clearTimeout(findTimer)
  const q = el('find-q').value.trim()
  const t = findTarget()
  const asking = (app.find = { sid: t?.sid ?? null, q, hits: [], open: true })
  // (emptied, nothing is marked: not what it was opened at from a search either)
  if (!q && app.past) app.past.words = ''
  if (!q || !t) return showFind()
  if (t.ask && app.key) {
    el('find-says').textContent = 'Searching…'
    const r = await fetch(`/api/machines/${t.mid}/sessions/${encodeURIComponent(t.sid)}/search?` + (await askOf({ q, sid: t.sid, limit: FIND_HITS, offset: 0, subagents: true }))).catch(() => null)
    if (app.find !== asking) return
    if (r?.ok) {
      const data = await r.json()
      Object.assign(asking, { t, hits: Array.isArray(data.hits) ? data.hits : [], total: data.total ?? 0 })
      return showFind()
    }
  }
  // (what this page has of it: each row with the words, the latest first)
  const words = q.toLowerCase()
  const hits = []
  for (const node of [...el('messages').querySelectorAll('.msg')].reverse()) {
    const text = node.textContent.replace(/\s+/g, ' ').trim()
    const at = text.toLowerCase().indexOf(words)
    if (at < 0) continue
    const from = Math.max(0, at - 60)
    const snippet = (from ? '…' : '') + text.slice(from, at) + '\u0001' + text.slice(at, at + q.length) + '\u0002' + text.slice(at + q.length, at + q.length + 120)
    hits.push({ node, snippet, role: node.classList.contains('user') ? 'user' : node.classList.contains('assistant') ? 'assistant' : node.classList.contains('tool') ? 'tool' : '' })
    if (hits.length >= FIND_HITS) break
  }
  Object.assign(asking, { t, hits, total: hits.length, here: t.ask ? 'Its computer did not answer: in what this page has of the chat.' : 'In what this page has of the chat: its computer has no ManyClaws agent to search the whole of it.' })
  showFind()
}
function showFind() {
  const f = app.find ?? { q: '', hits: [] }
  const box = el('find-hits')
  markWords()
  if (!f.q) {
    el('find-says').textContent = ''
    box.hidden = true
    return box.replaceChildren()
  }
  const n = f.hits.length
  el('find-says').textContent = !n ? 'No match' : f.total > n ? `The latest ${n} of ${f.total}` : `${n} match${n === 1 ? '' : 'es'}`
  fill(
    box,
    f.here && h('div', { class: 'find-note' }, f.here),
    ...f.hits.map((hit) =>
      h('button', { type: 'button', class: 'find-hit', onclick: () => goFind(hit) }, h('span', { class: 'hit-role' }, HIT_ROLES[hit.role] ?? 'Said', hit.subagent ? ' (subagent)' : ''), ...marked(hit.snippet), hit.ts ? h('span', { class: 'find-when' }, ' · ' + ago(hit.ts)) : null),
    ),
  )
  box.hidden = !f.open || !f.hits.length
}
function goFind(hit) {
  const f = app.find
  f.open = false
  showFind()
  if (hit.node) {
    for (const node of el('messages').querySelectorAll('.msg.found')) node.classList.remove('found')
    hit.node.classList.add('found')
    return hit.node.scrollIntoView({ block: 'center' })
  }
  // (where the page has that row already, it is gone to; otherwise the chat is opened there, from its computer)
  if (!hit.subagent && !(app.past?.sub) && showFound(hit.uuid)) return
  location.hash = `#/m/${f.t.mid}/${encodeURIComponent(f.t.sid)}?at=${encodeURIComponent(hit.uuid)}` + (hit.subagent ? '&sub=' + hit.subagent : '') + (f.q ? '&q=' + encodeURIComponent(f.q) : '')
}
el('find-q').addEventListener('input', () => {
  clearTimeout(findTimer)
  findTimer = setTimeout(runFind, 300)
})
el('find-q').addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') return void (ev.preventDefault(), runFind())
  if (ev.key !== 'Escape') return
  // (not as a search box empties itself: the hits go first, and then what was typed)
  ev.preventDefault()
  if (app.find?.open && app.find.hits.length) return void ((app.find.open = false), showFind())
  el('find-q').value = ''
  runFind()
})
// (the hits put away come back as the box is gone to again: by a press on it too, where it had kept the focus)
for (const ev of ['focus', 'click']) el('find-q').addEventListener(ev, () => app.find?.hits.length && !app.find.open && ((app.find.open = true), showFind()))
// (a press anywhere else puts the hits away; what was searched for stays in the box)
document.addEventListener('pointerdown', (ev) => app.find?.open && !ev.target.closest?.('#find') && ((app.find.open = false), showFind()))

// (`before`: the lines before that one; `after`: the lines from that one on. A page is fewer lines where what was said in
// them is long, and says which it has: see session.read in the agent)
async function pastPage({ around = '', before, after, limit = PAST_ROWS, keep = false } = {}) {
  const p = app.past
  // (which session, and where in it, are in the one thing sealed for the machine: it reads nothing beside that.
  // Where this device has no key there is nothing to ask with, and that is said.)
  if (!app.key) {
    el('messages').replaceChildren(h('div', { class: 'msg notice' }, NO_KEY_MACHINE))
    return null
  }
  const r = await fetch(`/api/machines/${p.mid}/sessions/${encodeURIComponent(p.sid)}/messages?` + (await askOf({ sid: p.sid, limit, around: around || undefined, before, after, subagent: p.sub ? Number(p.sub) : undefined }))).catch(() => null)
  if (r?.status === 401) return showLogin()
  if (app.past !== p) return null
  if (!r?.ok) {
    const { error } = (await r?.json().catch(() => ({}))) ?? {}
    // (a page more of one that is drawn leaves what is drawn as it is)
    if (keep) return null
    el('messages').replaceChildren(h('div', { class: 'msg notice' }, 'This session could not be read: ' + (error ?? 'the server did not answer') + '.'))
    return null
  }
  const page = await r.json()
  if (after !== undefined) p.to = Math.max(p.to, page.to)
  else if (before === undefined) [p.from, p.to] = [page.from, page.to]
  else p.from = Math.min(p.from, page.from)
  p.total = page.total
  p.session = page.session ?? p.session
  renderPastHeader()
  return page
}

// A page's rows as nodes, with a way to the page before it. A row that's drawn already
// is left as it is, so a page read again adds only what's new in it; a result fills
// its call, on this page or one drawn before.
function pastNodes(page, { follow = false } = {}) {
  const nodes = []
  if (page.from > 0 && !follow) nodes.push(h('button', { type: 'button', class: 'earlier', onclick: loadEarlier }, 'Earlier messages…'))
  // A line of the transcript can make several rows: they're told apart by their order in it
  const seen = new Map()
  for (const m of page.messages) {
    const nth = seen.get(m.uuid + m.role) ?? 0
    seen.set(m.uuid + m.role, nth + 1)
    const key = (m.role === 'tool' || m.role === 'result') && m.toolUseId ? m.role + ':' + m.toolUseId : `${m.uuid}:${m.role}:${nth}`
    if (app.rowKeys.has(key)) continue
    app.rowKeys.add(key)
    if (m.role === 'result') {
      attachResult(m)
      continue
    }
    const node = renderMessage(m)
    if (m.uuid) node.dataset.uuid = m.uuid
    if (m.ts) node.dataset.ts = m.ts
    if (m.role === 'user') node._prompt = m.text
    nodes.push(node)
  }
  return nodes
}

async function loadEarlier() {
  const p = app.past
  if (!p || app.loadingEarlier) return
  app.loadingEarlier = true
  try {
    const page = await pastPage({ before: p.from, keep: true })
    if (!page) return
    const box = el('messages')
    const fromEnd = box.scrollHeight - box.scrollTop
    box.querySelector('.earlier')?.remove()
    box.prepend(...pastNodes(page))
    watchEarlier()
    box.scrollTop = box.scrollHeight - fromEnd
    refoldSoon()
  } finally {
    app.loadingEarlier = false
  }
}

// What has been written since the page was read: the last lines are read again, and
// the rows not drawn yet are added. `sure`: look even if the session wasn't open when last seen.
async function followPast({ sure = false } = {}) {
  const p = app.past
  if (!p?.loaded || document.hidden || p.sub || (!sure && !p.session?.open)) return
  const r = await fetch(`/api/machines/${p.mid}/sessions/${encodeURIComponent(p.sid)}/messages?` + (await askOf({ sid: p.sid, limit: FOLLOW_ROWS }))).catch(() => null)
  if (!r?.ok || app.past !== p) return
  const page = await r.json()
  p.session = page.session ?? p.session
  // (where what is drawn does not reach its end, what is written since is read with the rest of it, as it is scrolled to)
  if (p.to < p.total && page.total >= p.to) {
    p.total = page.total
    return renderPastHeader()
  }
  if (page.to === p.to && page.total === p.total) return renderPastHeader()
  // Rewound or rewritten under this page, or more was written than this look back covers: it's read afresh
  if (page.to < p.to || page.from > p.to) {
    p.loaded = false
    return openPast(p.mid, p.sid, { sub: p.sub })
  }
  const box = el('messages')
  const nearEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 120
  box.append(...pastNodes(page, { follow: true }))
  p.to = page.to
  p.total = page.total
  renderPastHeader()
  if (nearEnd) scrollToEnd()
  refoldSoon()
}

function renderPastHeader() {
  const p = app.past
  if (!p) return
  const s = p.session
  const m = app.machines.get(p.mid)
  const live = isReporting(p.sid)
  const mark = p.sub ? null : markOf(p.sid)
  put(el('chat-name'), (mark?.name || (s?.title ?? 'Session ' + p.sid.slice(0, 8))) + (p.sub ? ' — a subagent' : ''), labelChip(mark))
  renderId(p.sid)
  el('chat-name').title = mark?.name ? (s?.title ?? '') : ''
  put(el('chat-sub'), dotted(whereLabel(machineName(m), p.mid), s?.cwd, prettyModel(s?.model), s?.messages ? s.messages + ' messages' : '', s?.lastActivity ? 'last active ' + time(s.lastActivity) : ''))
  el('chat-sub').title = el('chat-sub').textContent
  renderStar()
  const badge = el('chat-state')
  // Open in a terminal or an editor there, where this page can't reach it
  const elsewhere = !!s?.open && !s.hosted && !live
  badge.className = 'badge ' + (live || s?.hosted ? 'working' : elsewhere ? 'idle' : '')
  badge.textContent = live || s?.hosted ? 'Running' : elsewhere ? 'Open on the machine' : 'Not running'
  if (phoneLayout()) el('chat-sub').prepend(badge.textContent + ' · ')
  for (const id of ['stop', 'release', 'remove', 'attention', 'requests', 'agents']) el(id).hidden = true
  setWorking(false)
  banner.remove()
  renderFootOptions(null)

  // A reply resumes it, where the machine allows that
  let note = ''
  if (p.sub) note = "This is a subagent's own conversation. Replies go to the session it worked for."
  else if (s?.gone) note = "This session's own transcript is no longer on the machine; only its subagents' are. It can be searched, not resumed."
  else if (live) note = 'This session is running. A reply goes to it.'
  else if (s?.hosted) note = 'ManyClaws in this session has stopped reporting, though Claude Code is still running it here. A reply starts it again, and what it said meanwhile comes with it.'
  else if (!m?.online) note = `${machineName(m)} is offline. A session there can be read and resumed when it's back.`
  else if (!m.spawn) note = `Starting sessions is turned off on ${machineName(m)}, so this one can be read but not resumed from here.`
  else if (elsewhere) note = 'This session is open in Claude Code on the machine. Reply there, or continue it here in a copy.'
  else note = `A reply resumes this session on ${machineName(m)}.`
  const canReply = !p.sub && !s?.gone && (live || (!!m?.online && !!m.spawn))
  // A reply that starts Claude Code again says what it may do without asking
  renderResumeMode(canReply && !live && !s?.hosted ? m : null, s)
  el('composer-note').textContent = note
  el('composer-note').hidden = false
  el('composer').hidden = !canReply
  el('input').disabled = !canReply
  el('send').disabled = !canReply
  // (a photo goes with the reply that wakes it, as with any reply: a file, which goes into its folder on its computer, does not)
  el('attach').hidden = !canReply
  el('attach-file').hidden = true
  renderChips()
  el('input').placeholder = live || s?.hosted ? 'Reply to Claude…' : elsewhere ? 'Continue in a copy…' : 'Reply to resume this session…'
}

// The permission mode a relaunched session starts in: the one picked here, else the one
// it was last in (as its transcript says, or as it last reported), else the one last
// picked on this device, as far as the machine allows them
function resumeMode(m, s) {
  const allowed = m?.spawn?.modes?.length ? m.spawn.modes : ['default']
  let last = null
  try {
    last = localStorage.getItem('mc.resumeMode')
  } catch {}
  const picked = app.resumePick?.sid === draftKey() ? app.resumePick.mode : null
  return [picked, s?.mode || modeOf(s), last, 'default'].find((mode) => allowed.includes(mode)) ?? allowed[0]
}

// The picker for it, where the session's own mode shows while it runs
function renderResumeMode(m, s) {
  const box = el('foot-mode')
  if (!m) {
    box.replaceChildren()
    box.removeAttribute('title')
    delete box.dataset.modes
    el('composer').dataset.permissionMode = 'default'
    return
  }
  const mode = resumeMode(m, s)
  el('composer').dataset.permissionMode = mode
  const pick = (to) => {
    app.resumePick = { sid: draftKey(), mode: to }
    try {
      localStorage.setItem('mc.resumeMode', to)
    } catch {}
    if (app.past) renderPastHeader()
    else renderHeader()
  }
  modePicker({ id: 'resume-mode', allowed: m.spawn?.modes?.length ? m.spawn.modes : ['default'], mode, title: 'What the session may do without asking, once it starts again', onPick: pick })
}

// A choice of permission mode beside the reply box
function modePicker({ id, allowed, mode, title, onPick }) {
  const box = el('foot-mode')
  app.modeMenu = { mode, allowed, onPick }
  // Drawn already: drawing it again would shut it under a finger
  const drawn = [id, allowed.join(','), mode].join('|')
  if (box.dataset.modes === drawn) return void drawFootMenu()
  box.dataset.modes = drawn
  box.removeAttribute('title')
  const select = h('select', { id, class: 'resume-mode for-terminal', title, 'aria-label': 'Permission mode', onchange: (ev) => onPick(ev.target.value) }, ...allowed.map((x) => h('option', { value: x }, PERMISSION_MODES[x]?.[0] ?? x)))
  select.value = mode
  box.replaceChildren(select, modeButton(mode, title))
  drawFootMenu()
}

// The mode of a session the machine's agent is running, changed as it runs. Refused
// (the machine doesn't allow it, the model doesn't have it), the reason is shown and
// the picker goes back to what the session is in.
async function setSessionMode(s, mode) {
  // (which mode is in an order for the machine, signed here: where this device cannot sign, nothing is sent)
  const order = await orderFor(s.machine, 'mode', { sid: s.id, mode })
  const r = order ? await fetch(`/api/machines/${s.machine}/sessions/${encodeURIComponent(s.id)}/mode`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ order }) }).catch(() => null) : null
  if (r?.ok) return void (app.modeError = null)
  const { error } = order ? ((await r?.json().catch(() => ({}))) ?? {}) : { error: NO_KEY }
  app.modeError = { sid: s.id, text: 'The mode was not changed: ' + (error ?? 'the machine did not answer') + '.', until: Date.now() + 15_000 }
  delete el('foot-mode').dataset.modes
  if (app.current === s.id) renderHeader()
}

// A reply to a past session: the machine's agent starts Claude Code on it again. One
// that's open in a terminal there is continued in a copy instead.
async function resumePast(typed) {
  const p = app.past
  const node = userNode([typed], { note: 'resuming on ' + machineName(app.machines.get(p.mid)) + '…', pending: true })
  el('messages').append(node)
  scrollToEnd()
  el('input').value = ''
  autosize()
  keepDraft()
  // (the photos still on their way up go with it, as with a reply to a session that reports: each is its note in what is said)
  await app.uploads
  const photos = app.attachments.filter((a) => a.sid === p.sid && a.id && !a.file)
  app.attachments = app.attachments.filter((a) => !photos.includes(a))
  renderChips()
  node.querySelector('.bubble').append(...photos.map((a) => thumb(a.name, a.url)))
  if (!typed && !photos.length) return void node.remove()
  const text = [typed || 'See the attached photo.', ...photos.map(photoNote)].join('\n\n').trim()
  // (which machine it is, and what it allows, is known once the stream has said)
  await snapshotSeen
  const m = app.machines.get(p.mid)
  const mode = resumeMode(m, p.session)
  const fork = !!p.session?.open && !p.session.hosted && !isReporting(p.sid)
  // The reply goes signed, and nothing beside it: for the machine, to open the session
  // with it; or, where the session is running after all, for the session (one order and
  // not both: either would be run by whoever was handed it)
  // (one its agent runs, whose plugin is not heard from, is started again for the reply: see quietHosted)
  const restart = !isReporting(p.sid) && !fork && !!p.session?.hosted
  const signed = isReporting(p.sid) && !fork ? { reply: await promptOrder(p.sid, p.mid, !!app.sessions.get(p.sid)?.hosted, { text, mode }) } : { order: await orderFor(p.mid, 'open', { sid: p.sid, prompt: text, mode, fork, ...(restart ? { restart: true } : {}) }) }
  // (where this device cannot sign, nothing is sent)
  const unsigned = !signed.reply && !signed.order
  const r = unsigned ? null : await fetch(`/api/machines/${p.mid}/sessions/${encodeURIComponent(p.sid)}/resume`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(signed) }).catch(() => null)
  const data = unsigned ? { error: NO_KEY } : ((await r?.json().catch(() => ({}))) ?? {})
  if (!r?.ok) {
    node.querySelector('.from').textContent = 'not sent: ' + (data.error ?? r?.status ?? 'the server did not answer')
    // What was typed goes back where it can be sent again, and its photos with it
    if (app.past === p && !el('input').value) {
      el('input').value = typed
      autosize()
      keepDraft()
    }
    app.attachments.push(...photos)
    renderChips()
    return
  }
  // It goes on as a session that reports: the reply isn't part of the transcript's page
  node.remove()
  app.expect = { sid: data.sid, mid: p.mid, until: Date.now() + 40_000 }
  location.hash = '#/s/' + encodeURIComponent(data.sid)
}

// A session just started or resumed takes a moment to report. If it never does (the
// ManyClaws mod isn't loaded there), its transcript on the machine is the way to follow it.
function awaitSession(id) {
  const e = app.expect
  const box = el('messages')
  // (one the account has kept or put something on, which only its machine has now, is read from there: a reminder's notification opens it this way)
  const kept = e?.sid === id ? null : (app.favorites.find((f) => f.id === id) ?? markOf(id))
  if (kept?.machine && app.machines.has(kept.machine)) return void location.replace(`#/m/${kept.machine}/${encodeURIComponent(id)}`)
  if (e?.sid !== id) {
    box.replaceChildren(h('div', { class: 'msg notice' }, 'This session is not known here. It may have been removed.'))
    return
  }
  el('composer').hidden = true
  if (!box.querySelector('.starting')) box.replaceChildren(h('div', { class: 'msg notice starting' }, 'Starting on ' + machineName(app.machines.get(e.mid)) + '…'))
  if (Date.now() > e.until) {
    app.expect = null
    location.hash = `#/m/${e.mid}/${encodeURIComponent(id)}`
    return
  }
  setTimeout(() => app.current === id && app.expect?.sid === id && loadMessages(id), 1000)
}

// ---- A new session on a machine

// The effort levels by what this page calls them (a level it doesn't know of goes by its own name). Which of them a
// session can be started with is its model's to say, as Claude Code on its computer says (machineModels)
const EFFORTS = [['', "The machine's default"], ['low', 'Low'], ['medium', 'Medium'], ['high', 'High'], ['xhigh', 'Extra high'], ['max', 'Max']]

// What a session on a computer can run on, as Claude Code there says: its agent asks it (Host.models), and the list is
// what VS Code's model picker shows there, each model by its name and what is said of it ("Opus 5.6", "For complex work
// and everyday tasks"), the older ones among the "more". The page has no list of its own (deon, 2026-12-21: "This tool
// should not hardcode releases or models, it should show what's available on the target machine"). Read as a list of
// them opens, and kept a few minutes. Null where the computer's agent does not say (one from before it did).
const modelsRead = new Map() // machine id -> { at, value } or { reading }
const MODELS_KEPT_MS = 5 * 60_000
function machineModels(mid) {
  const m = app.machines.get(mid)
  if (!app.key || !m?.online || !(m.capabilities ?? []).includes('models')) return Promise.resolve(null)
  const kept = modelsRead.get(mid)
  if (kept?.reading) return kept.reading
  if (kept?.value && Date.now() - kept.at < MODELS_KEPT_MS) return Promise.resolve(kept.value)
  const reading = (async () => {
    const r = await fetch(`/api/machines/${mid}/models?` + (await askOf())).catch(() => null)
    const got = r?.ok ? await r.json().catch(() => null) : null
    return Array.isArray(got?.models) ? got : null
  })()
  modelsRead.set(mid, { ...kept, reading })
  reading.then((value) => modelsRead.set(mid, value ? { at: Date.now(), value } : { ...kept, reading: null }))
  return reading
}
const modelsKnown = (mid) => modelsRead.get(mid)?.value?.models ?? null
// A model as Claude Code on that computer calls it, by what --model or /model was given ("opus", "claude-opus-5-5"),
// or by the model it runs on (claude-opus-5-6); null where it says nothing of it
const modelEntry = (mid, said) => (said ? (modelsKnown(mid)?.find((x) => x.value === said) ?? modelsKnown(mid)?.find((x) => x.value !== 'default' && x.resolvedModel === said) ?? null) : null)
const modelLabel = (x) => x.displayName + (x.description ? '  —  ' + x.description : '')

// The New box's models, as Claude Code on its computer says, and the efforts the one picked takes: its own default
// first (what it is, said), then the rest, the older ones apart
function fillNewModels(mid, picked) {
  const models = modelsKnown(mid) ?? []
  const first = models.find((x) => x.value === 'default')
  const option = (x) => h('option', { value: x.value }, modelLabel(x))
  const older = models.filter((x) => x.overflow && x.value !== 'default')
  const select = el('new-model')
  select.replaceChildren(
    h('option', { value: '' }, first ? modelLabel(first) : "The machine's default"),
    ...models.filter((x) => !x.overflow && x.value !== 'default').map(option),
    older.length ? h('optgroup', { label: 'More models' }, ...older.map(option)) : null,
  )
  select.value = [...select.options].some((o) => o.value === picked) ? picked : ''
}
function fillNewEfforts(mid, picked) {
  const chosen = modelsKnown(mid)?.find((x) => x.value === (el('new-model').value || 'default'))
  const levels = chosen?.supportsEffort ? chosen.supportedEffortLevels : []
  const select = el('new-effort')
  select.replaceChildren(h('option', { value: '' }, "The machine's default"), ...levels.map((l) => h('option', { value: l }, effortName(l))))
  select.value = levels.includes(picked) ? picked : ''
}
el('new-model').addEventListener('change', () => fillNewEfforts(el('new').dataset.machine, el('new-effort').value))
const OTHER_FOLDER = '::other' // no folder's path

// What was picked last time, on this device: { mode, model, effort, cwd: { <machine>: folder } }
function lastNew() {
  try {
    return JSON.parse(localStorage.getItem('mc.new')) ?? {}
  } catch {
    return {}
  }
}

// Whether a folder is one of the roots or under it, however its machine writes paths
function isUnder(cwd, root) {
  const at = folderKey(cwd)
  const base = folderKey(root).replace(/[\\/]+$/, '')
  return at === base || at.startsWith(base + '/') || at.startsWith(base + '\\')
}

async function openNew(mid) {
  clearInterval(pastTimer)
  leaveView()
  app.current = null
  app.past = null
  // (what that machine allows is known once the stream has said)
  await snapshotSeen
  if (location.hash.split('?')[0] !== '#/new/' + mid) return
  const m = app.machines.get(mid)
  const last = lastNew()
  document.body.classList.add('chat-open')
  el('empty').hidden = true
  el('chat').hidden = true
  el('new').hidden = false
  el('new').dataset.machine = mid
  el('new-title').textContent = 'New session on ' + machineName(m)
  // (where the page is dressed as the site, it opens with which computer this is for: site/account.css)
  el('new-where').textContent = machineName(m)
  el('new-error').hidden = true
  const fill = (select, options, picked) => {
    select.replaceChildren(...options.map(([value, label]) => h('option', { value }, label)))
    if (options.some(([value]) => value === picked)) select.value = picked
  }
  fill(el('new-mode'), (m?.spawn?.modes ?? ['default']).map((mode) => [mode, PERMISSION_MODES[mode]?.[0] ?? mode]), last.mode)
  // (the models as Claude Code there says once it has: until then, its default alone)
  fillNewModels(mid, last.model)
  fillNewEfforts(mid, last.effort)
  machineModels(mid).then(() => {
    if (el('new').dataset.machine !== mid || el('new').hidden) return
    const [model, effort] = [el('new-model').value || last.model, el('new-effort').value || last.effort]
    fillNewModels(mid, model)
    fillNewEfforts(mid, effort)
  })
  el('new-listed').checked = wantsListed()
  el('new-listed-row').title = LISTED_HINT
  el('new-name').value = ''
  el('new-favorite').checked = false
  const project = el('new-project')
  project.replaceChildren(h('option', { value: '' }, 'Reading the projects…'))
  renderList()
  // The projects there: the folders sessions have run in, the other folders beside
  // them, and the folders the machine allows sessions in themselves
  const got = await readFolders(mid)
  if (el('new').dataset.machine !== mid) return
  const { folders = [], allowed = [], others = [], unread = [] } = got ?? {}
  // A folder the machine couldn't list in time: on a Mac that's a prompt on its screen waiting for an answer
  if (unread.length) {
    el('new-error').textContent = `${machineName(m)} could not list ${unread.join(' or ')}. On a Mac, a prompt asking to let node read it may be waiting on its screen. Its projects with sessions are still here, and "Another folder…" takes any path.`
    el('new-error').hidden = false
  }
  const recent = folders.map((f) => f.cwd).filter((cwd) => allowed.some((root) => isUnder(cwd, root)))
  const listed = new Set(recent.map(folderKey))
  const rest = others.filter((cwd) => !listed.has(folderKey(cwd)))
  const roots = allowed.filter((cwd) => !listed.has(folderKey(cwd)))
  // A project by its name, and where it is
  const option = (cwd) => h('option', { value: cwd }, `${folderName(cwd)}  —  ${cwd.slice(0, -folderName(cwd).length - 1) || cwd}`)
  const group = (label, list, draw = option) => (list.length ? h('optgroup', { label }, ...list.map(draw)) : null)
  project.replaceChildren(
    group('Projects with sessions', recent),
    group('Other folders', rest),
    group('The folders themselves', roots, (cwd) => h('option', { value: cwd }, cwd)),
    h('option', { value: OTHER_FOLDER }, 'Another folder…'),
  )
  const all = [...recent, ...rest, ...roots]
  const before = last.cwd?.[mid]
  project.value = all.find((cwd) => cwd === before) ?? all[0] ?? OTHER_FOLDER
  // A path to add to: the first folder sessions may start in, as that machine writes it
  const root = allowed[0] ?? ''
  el('new-cwd').value = root ? root.replace(/[\\/]+$/, '') + (root.includes('\\') ? '\\' : '/') : ''
  el('new-create').checked = false
  showOtherFolder()
  if (!matchMedia('(pointer: coarse)').matches) (project.value === OTHER_FOLDER ? el('new-cwd') : el('new-prompt')).focus()
}

// "Another folder…" asks for its path
function showOtherFolder() {
  el('new-other').hidden = el('new-project').value !== OTHER_FOLDER
}
el('new-project').addEventListener('change', () => {
  showOtherFolder()
  if (!el('new-other').hidden) el('new-cwd').focus()
})

el('new-listed').addEventListener('change', () => keepListed(el('new-listed').checked))

el('new-form').addEventListener('submit', async (ev) => {
  ev.preventDefault()
  const mid = el('new').dataset.machine
  const other = el('new-project').value === OTHER_FOLDER
  const cwd = other ? el('new-cwd').value.trim() : el('new-project').value
  const picked = { mode: el('new-mode').value, model: el('new-model').value, effort: el('new-effort').value }
  el('new-error').hidden = true
  // What the computer is to start is signed, and its first prompt goes in the order alone, which the server can't
  // read. Where this device cannot sign, nothing is sent.
  const order = await orderFor(mid, 'start', { cwd, prompt: el('new-prompt').value, ...picked, create: other && el('new-create').checked, listed: el('new-listed').checked })
  const r = order ? await fetch(`/api/machines/${mid}/sessions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ order }) }).catch(() => null) : null
  const data = order ? ((await r?.json().catch(() => ({}))) ?? {}) : { error: NO_KEY_MACHINE }
  if (!r?.ok) {
    el('new-error').textContent = data.error ?? 'The session could not be started.'
    el('new-error').hidden = false
    return
  }
  try {
    const last = lastNew()
    localStorage.setItem('mc.new', JSON.stringify({ ...picked, cwd: { ...last.cwd, [mid]: cwd } }))
  } catch {}
  buzz()
  el('new-prompt').value = ''
  // (what it is to be called here, and whether it is a favorite from the first: put on it now that it is made)
  dressNew(data.sid, mid, { name: el('new-name').value.trim(), favorite: el('new-favorite').checked })
  app.expect = { sid: data.sid, mid, until: Date.now() + 40_000 }
  location.hash = '#/s/' + encodeURIComponent(data.sid)
})

// ---- Chat header

// The open session's id, whole, after its name: what claude --resume takes, and what its transcript is called. A press
// copies it, and says so for a moment.
let copiedTimer
const uncopied = () => (clearTimeout(copiedTimer), el('chat-id').classList.remove('copied'))
function renderId(sid) {
  if (el('chat-id').textContent === sid) return
  el('chat-id').textContent = sid
  uncopied()
}
el('chat-id').addEventListener('click', async (ev) => {
  // (on a phone a tap on the title goes to the top of the chat: this one is not that)
  ev.stopPropagation()
  await copyText(el('chat-id').textContent)
  uncopied()
  el('chat-id').classList.add('copied')
  copiedTimer = setTimeout(uncopied, 1500)
})

function renderHeader() {
  const s = app.sessions.get(app.current)
  if (!s) return
  const mark = markOf(s.id)
  put(el('chat-name'), nameOf(s), labelChip(mark))
  renderId(s.id)
  const ctx = typeof s.contextPercent === 'number' ? `context ${s.contextPercent}%` : null
  // (one given a name here still says what it calls itself, to whoever points at the name)
  el('chat-name').title = mark?.name ? s.title : (s.topic ?? '')
  const mode = modeOf(s) && modeOf(s) !== 'default' ? modeOf(s) + ' mode' : null
  const effort = s.effort ? 'effort ' + s.effort : null
  put(el('chat-sub'), dotted(phoneLayout() ? STATE_LABEL[standing(s)] : null, '🔒 end-to-end encrypted', whereLabel(whereOf(s), s.machine), s.cwd, s.model, mode, effort, ctx, s.account?.email))
  el('chat-sub').title = el('chat-sub').textContent
  renderStar()
  const badge = el('chat-state')
  badge.className = 'badge ' + standing(s)
  badge.textContent = STATE_LABEL[standing(s)]
  badge.title = s.ended && s.endReason ? `Claude Code exited (${s.endReason})` : ''
  const stoppable = s.attended && (s.state === 'working' || s.state === 'attention')
  if (!stoppable && app.stopping?.sid === s.id) app.stopping = null
  const stopping = app.stopping?.sid === s.id
  el('stop').hidden = !stoppable
  el('stop').disabled = stopping
  el('stop').textContent = stopping ? 'Stopping…' : 'Stop'
  // The terminal's own words for it, where there's a key to press
  working.lastChild.hidden = !stoppable || matchMedia('(pointer: coarse)').matches
  el('remove').hidden = s.online
  // One the machine's agent is running can be handed back to the machine
  el('release').hidden = !(s.hosted && s.machine && s.online)
  if (el('release').hidden && app.exiting?.sid === s.id) app.exiting = null
  el('release').disabled = app.exiting?.sid === s.id
  el('release').textContent = app.exiting?.sid === s.id ? 'Exiting…' : 'Exit'
  // (a prompt the session is set to ask in its own app alone is not one to answer here: the page says where it is asked)
  const answerable = (s.pendingRequests ?? []).some((r) => r.route !== 'local')
  el('attention').hidden = s.state !== 'attention' || answerable
  el('attention').textContent = '⚠ ' + (s.detail || 'Claude is waiting for you') + ` — answer it in ${appName(s)}.`
  renderRequests(s)
  renderAgents(s)
  renderBanner(s)
  setWorking(standing(s) === 'working')

  // The session's permission mode. One the machine's agent is running can be switched
  // from here, to a mode the machine allows, as an editor switches the one it hosts.
  // One running in a terminal or an editor is switched there: a mod can't set it.
  const inMode = modeOf(s) ?? 'default'
  const m = app.machines.get(s.machine)
  const modes = m?.spawn?.modes ?? []
  // One that has exited is started again by a reply, where its machine's agent can do
  // that: in the mode picked here, as one opened from its transcript is
  const resumes = s.ended && !!m?.online && !!m.spawn
  el('composer').dataset.permissionMode = inMode
  if (resumes) {
    renderResumeMode(m, s)
  } else if (s.hosted && s.online && !s.ended && modes.length) {
    modePicker({ id: 'session-mode', allowed: modes.includes(inMode) ? modes : [inMode, ...modes], mode: inMode, title: 'What this session may do without asking. A change takes effect at once.', onPick: (to) => setSessionMode(s, to) })
  } else {
    // One whose plugin is not told its mode says it is not known, not that it is Manual: where an organization manages
    // Claude Code, the settings hook events that say it pass over a plugin a person installed
    const unknown = !s.ended && !modeOf(s) && s.classicHooks === false
    // (drawn already: drawing it again would take the button from under a finger)
    const drawn = 'shown|' + (unknown ? '?' : inMode) + '|' + s.ended
    app.modeMenu = { mode: inMode, allowed: [], onPick: null }
    if (el('foot-mode').dataset.modes !== drawn) {
      el('foot-mode').dataset.modes = drawn
      const inTerminal = (PERMISSION_MODES[inMode] ?? PERMISSION_MODES.default)[1]
      if (unknown) el('foot-mode').replaceChildren(h('span', { class: 'mode-unknown' }, 'Mode not known'))
      else el('foot-mode').replaceChildren(h('span', { class: 'for-terminal' }, inTerminal), modeButton(inMode))
      el('foot-mode').title = unknown
        ? "An organization manages Claude Code on this computer, and Claude Code doesn't tell a plugin a person installed which mode a session is in. It is changed where the session runs (shift+tab in a terminal, the mode button in an editor)."
        : s.ended
          ? ''
          : 'The mode this session is in. It is changed where the session runs (shift+tab in a terminal, the mode button in an editor).'
    }
  }
  // (one that has exited has no model or effort of its own until it runs again)
  renderFootOptions(resumes ? null : s)

  let note = ''
  if (resumes) note = `A reply resumes this session on ${machineName(m)}.`
  else if (s.ended && !m) note = 'This session is not running. Its computer has no ManyClaws agent, so it can be read but not resumed from here.'
  else if (s.ended && !m.online) note = `${machineName(m)} is offline. This session can be resumed when it's back.`
  else if (s.ended) note = `Starting sessions is turned off on ${machineName(m)}, so this one can be read but not resumed from here.`
  else if (!s.attended) note = 'This is a headless session (claude -p or an SDK script): you can follow it but not reply.'
  else if (quietHosted(s)) note = `ManyClaws in this session has stopped reporting, though Claude Code is still running it on ${machineName(m)}. A reply starts it again there, and what it said meanwhile comes with it.`
  else if (!s.online) note = 'This session is offline. A reply waits until it reconnects.'
  else if (app.modeError?.sid === s.id && Date.now() < app.modeError.until) note = app.modeError.text
  el('composer-note').textContent = note
  el('composer-note').hidden = !note
  const canSend = s.ended ? resumes : s.attended
  el('input').disabled = !canSend
  el('send').disabled = !canSend
  el('composer').hidden = !canSend
  el('attach').hidden = false
  el('attach-file').hidden = !putsFiles(fileHome())
  el('input').placeholder = resumes ? 'Reply to resume this session…' : 'Reply to Claude…'
}

// Stop interrupts the turn. The button says it was taken until the session shows the turn
// is over, or for a few seconds when it doesn't, and can then be pressed again.
async function stop() {
  const sid = app.current
  if (!sid || app.stopping?.sid === sid) return
  const mine = (app.stopping = { sid })
  const over = () => {
    if (app.stopping !== mine) return
    app.stopping = null
    if (app.current === sid) renderHeader()
  }
  renderHeader()
  setTimeout(over, 5000)
  const r = await post('/interrupt').catch(() => null)
  if (!r?.ok) over()
}
el('stop').addEventListener('click', stop)

// Escape is Stop's key, as in a terminal: wherever Stop is there to press. In a field
// other than the reply box the key is that field's, and what's open over the chat (the
// whole prompt, the ⋯ menu) is shut by it first.
// A box open over the whole page (a new session, a session's mark, a file) is shut by the key
// itself, by the browser, and the key goes no further: not to Stop behind the box,
// wherever in the box, or on nothing at all, the key was pressed.
document.addEventListener('keydown', (ev) => {
  if (ev.key !== 'Escape' || ev.defaultPrevented || ev.repeat || ev.isComposing || ev.shiftKey || ev.ctrlKey || ev.altKey || ev.metaKey) return
  if (document.querySelector('dialog[open]')) return
  if (ev.target !== el('input') && ev.target.closest?.('input, textarea, select')) return
  if (app.footMenu) return void closeFootMenu()
  const opened = [el('pinned'), el('more')].find((x) => x.offsetParent && (x.classList.contains('open') || x.getAttribute('aria-expanded') === 'true'))
  if (opened) return void opened.click()
  const button = el('stop')
  if (!button.offsetParent || button.disabled) return
  ev.preventDefault()
  stop()
})
// Exit: the agent's copy of the session ends. The button says it was asked for until the session has gone (the agent
// ends it within ten seconds); where it was not done (the computer did not answer, is offline, or refused), why is said
// under the reply box, as a mode that was not changed is: a press that came to nothing was otherwise nothing to see.
async function exitSession() {
  const s = app.sessions.get(app.current)
  if (!s?.machine || app.exiting?.sid === s.id) return
  const mine = (app.exiting = { sid: s.id })
  app.modeError = null
  renderHeader()
  const r = await sendJson(`/api/machines/${s.machine}/sessions/${encodeURIComponent(s.id)}/stop`, {})
  if (app.exiting !== mine) return
  const over = () => {
    if (app.exiting !== mine) return
    app.exiting = null
    if (app.current === s.id) renderHeader()
  }
  if (r.ok) return void setTimeout(over, 15_000)
  const showMs = Math.max(10_000, String(r.error).length * 100)
  app.modeError = { sid: s.id, text: `The session was not exited: ${r.error}.`, until: Date.now() + showMs }
  setTimeout(() => app.current === s.id && renderHeader(), showMs + 100)
  over()
}
el('release').addEventListener('click', exitSession)

// The permission modes, as VS Code names them and as a terminal says them under its
// prompt, with what VS Code's menu says of each
const PERMISSION_MODES = {
  default: ['Manual', '⏸\uFE0E manual mode on', 'Claude will ask for approval before making each edit'],
  acceptEdits: ['Edit automatically', '⏵⏵ accept edits on', 'Claude will edit your selected text or the whole file'],
  plan: ['Plan', '⏸\uFE0E plan mode on', 'Claude will explore the code and present a plan before editing'],
  auto: ['Auto', '⏵⏵ auto mode on', 'Claude will approve actions that pass a safety check and pause for anything risky'],
  bypassPermissions: ['Bypass permissions', '⏵⏵ bypass permissions on', 'Claude will not ask for approval before running potentially dangerous commands'],
  dontAsk: ["Don't ask", "⏵⏵ don't ask on", 'Claude will not ask: what it has not been allowed already is refused'],
}

// Text that differs by look: both are drawn, and the stylesheet shows one
function both(inVscode, inTerminal) {
  if (inVscode === inTerminal) return [inVscode]
  return [h('span', { class: 'for-vscode' }, inVscode), h('span', { class: 'for-terminal' }, inTerminal)]
}

// ---- A session's model and effort, shown and set the way VS Code and a terminal do it
//
// VS Code has the model and its effort in a pill by the reply box, and the effort's
// slider in the menu of modes. A terminal says the effort under the prompt
// ("◉ xhigh · /effort") and opens a picker for /model and for /effort. Here the pill and
// those words open the same, and so does typing /model or /effort on its own.
// A pick is the session's own command, run in it. Claude Code keeps one made in a
// terminal's session as that computer's default for new sessions, as it does when the
// command is typed there; in a session an app or the agent hosts it is the session's alone.

const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max']
const EFFORT_MARKS = { low: '○', medium: '◐', high: '●', xhigh: '◉', max: '◈' }
// (what Claude Code says of each when it is set)
const EFFORT_SAYS = {
  low: 'Quick, straightforward implementation with minimal overhead',
  medium: 'Balanced approach with standard implementation and testing',
  high: 'Comprehensive implementation with extensive testing and documentation',
  xhigh: 'Deeper reasoning than high, just below maximum',
  max: 'Maximum capability with deepest reasoning. May use excessive tokens. This session only',
}
const effortName = (level) => EFFORTS.find(([value]) => value === level)?.[1] ?? level

// VS Code's icons for the modes and the effort, near enough
const ICONS = {
  default: 'M7.5 9.5v-5a1.25 1.25 0 0 1 2.5 0v4.25m0-5.25a1.25 1.25 0 0 1 2.5 0V8.75m0-3.75a1.25 1.25 0 0 1 2.5 0v5.5c0 4-2 6.5-5.25 6.5-2.3 0-3.7-1-4.9-3.1L3.4 11.3a1.2 1.2 0 0 1 2.05-1.25L7.5 12.5',
  acceptEdits: 'M7 6.5 3.5 10 7 13.5M13 6.5l3.5 3.5-3.5 3.5M11.25 4.5l-2.5 11',
  plan: 'M5.5 3.5h7a2 2 0 0 1 2 2v9a2 2 0 0 0 2 2h-9a2 2 0 0 1-2-2v-11Zm3 4h3m-3 3h3',
  auto: 'M11 2.5 4.5 11h4.75L8.5 17.5 15.5 9h-4.75L11 2.5Z',
  bypassPermissions: 'M3 6.5h7m5 0h2M12.5 4.5a2 2 0 1 0 0 4 2 2 0 0 0 0-4ZM3 13.5h2m5 0h7M7.5 11.5a2 2 0 1 0 0 4 2 2 0 0 0 0-4Z',
  effort: 'M2.5 10h2m11 0h2M4.5 6.5v7M7.5 5v10m5-10v10m3-8.5v7M7.5 10h5',
  // (the settings' own, at the head of the list)
  gear: 'M8.61 4.42 8.86 2.38 11.14 2.38 11.39 4.42 12.96 5.07 14.58 3.81 16.19 5.42 14.93 7.04 15.58 8.61 17.62 8.86 17.62 11.14 15.58 11.39 14.93 12.96 16.19 14.58 14.58 16.19 12.96 14.93 11.39 15.58 11.14 17.62 8.86 17.62 8.61 15.58 7.04 14.93 5.42 16.19 3.81 14.58 5.07 12.96 4.42 11.39 2.38 11.14 2.38 8.86 4.42 8.61 5.07 7.04 3.81 5.42 5.42 3.81 7.04 5.07ZM12.5 10a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0Z',
  autoApprove: 'M10 3.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13Zm0 3.25V10l2.25 1.5',
  // (on a session's row, the way to the box its mark is set in: the pencil the open session's head has, in index.html)
  pencil: 'M4 16l.9-3.6 8.4-8.4a1.5 1.5 0 0 1 2.1 0l.6.6a1.5 1.5 0 0 1 0 2.1l-8.4 8.4zM11.9 5.4l2.7 2.7',
  // (at the corner of a code block: two sheets, one over the other, and the tick that takes their place once it is copied)
  copy: 'M5.5 6.5H11A1.5 1.5 0 0 1 12.5 8v7a1.5 1.5 0 0 1-1.5 1.5H5.5A1.5 1.5 0 0 1 4 15V8a1.5 1.5 0 0 1 1.5-1.5ZM7.5 6.5V5A1.5 1.5 0 0 1 9 3.5h5.5A1.5 1.5 0 0 1 16 5v7a1.5 1.5 0 0 1-1.5 1.5h-2',
  copied: 'M4.5 10.5 8 14l7.5-8',
}
function icon(name) {
  const NS = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(NS, 'svg')
  for (const [k, v] of Object.entries({ class: 'menu-icon', viewBox: '0 0 20 20', width: 20, height: 20, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.4, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) svg.setAttribute(k, v)
  const path = document.createElementNS(NS, 'path')
  path.setAttribute('d', ICONS[name] ?? ICONS.bypassPermissions)
  svg.append(path)
  return svg
}

// A node's children put in place of what it had (an h() for one that is there already: what is null is left out)
const put = (node, ...children) => node.replaceChildren(...children.flat().filter((c) => c !== null && c !== undefined && c !== false))

// Whether a session's model and effort can be set from here: it is running and reachable,
// and its computer lets the page run commands in it
const canSetOptions = (s) => !!s && !app.past && !!s.online && !s.ended && (s.attended || s.hosted) && (s.capabilities ?? []).includes('chat')
// The one asked for and not yet shown by the session, if it is of this kind
const asked = (s, kind) => (s && app.setting?.sid === s.id && app.setting.kind === kind ? app.setting.value : null)

// Whether Ultracode is on in a session (dynamic workflows on every task, beside the effort and not one of its levels):
// what was asked for here until the session says, then what it says. Off where it has said nothing of it
const ultracodeOf = (s) => (!s ? false : asked(s, 'ultracode') ? asked(s, 'ultracode') === 'on' : s.ultracode === true)

// VS Code's button for the mode: the menu of modes opens from it, with the effort under them
function modeButton(mode, title) {
  return h('button', { type: 'button', id: 'foot-modes', class: 'mode-btn for-vscode', title, 'aria-label': 'Mode: ' + (PERMISSION_MODES[mode]?.[0] ?? mode), 'aria-haspopup': 'true', 'aria-expanded': String(app.footMenu?.kind === 'modes'), onclick: () => openFootMenu('modes') }, icon(mode), h('span', null, PERMISSION_MODES[mode]?.[0] ?? mode))
}

// By the reply box: the model and its effort in VS Code's pill, and as a terminal says
// them under its prompt. Nothing of them for a session that isn't running.
function renderFootOptions(s) {
  const pill = el('foot-model')
  const hint = el('foot-effort')
  const live = s && !s.ended && !app.past ? s : null
  if (app.setting && (!live || app.setting.sid !== live.id)) app.setting = null
  const can = canSetOptions(live)
  // (the model by its name alone, as VS Code's pill has it: "Opus 5.5", whatever its context window)
  const name = live ? (asked(live, 'model') ? (modelEntry(live.machine, asked(live, 'model'))?.displayName ?? asked(live, 'model')) : (modelEntry(live.machine, live.model)?.displayName ?? prettyModel(live.model)?.replace(/ \(1M context\)$/, '') ?? null)) : null
  const level = live ? (asked(live, 'effort') ?? live.effort) : null
  const ultra = ultracodeOf(live)
  // (drawn already: drawing them again would take them from under a finger)
  const drawn = JSON.stringify([live?.id, name, level, ultra, can, !!app.setting])
  if (pill.dataset.drawn !== drawn) {
    pill.dataset.drawn = drawn
    pill.hidden = !name
    pill.disabled = !can
    pill.classList.toggle('pending', !!asked(live, 'model'))
    pill.title = !name ? '' : `${prettyModel(live.model) ?? name}. ` + (can ? 'Press to change the model, or how hard it thinks.' : 'The model this session runs on, and how hard it thinks.')
    put(pill, h('b', null, name ?? ''), level ? h('span', { class: 'for-vscode' + (asked(live, 'effort') ? ' pending' : '') }, effortName(level)) : null, ultra ? h('span', { class: 'for-vscode foot-ultra' + (asked(live, 'ultracode') ? ' pending' : '') }, 'Ultracode') : null, h('span', { class: 'for-terminal foot-hint' }, ' · /model'))
    hint.hidden = !live || (!level && !can)
    hint.disabled = !can
    hint.classList.toggle('pending', !!asked(live, 'effort'))
    hint.title = can ? 'How hard the model thinks. Press to change it.' : 'How hard the model thinks'
    // (as a terminal says them under its prompt: "● high · ultracode · /effort")
    put(hint, level ? `${EFFORT_MARKS[level] ?? '●'} ${level}` : '/effort', level && ultra ? ' · ultracode' : null, level ? h('span', { class: 'foot-hint' }, ' · /effort') : null)
  }
  if (!live && app.footMenu && app.footMenu.kind !== 'modes') app.footMenu = null
  drawAuto(live)
  drawFootMenu()
}

function openFootMenu(kind) {
  app.footMenu = app.footMenu?.kind === kind ? null : { kind }
  drawFootMenu()
  const s = app.sessions.get(app.current)
  if (app.footMenu?.kind === 'model' && s) loadModelRow(s)
  // (a key is next: the first thing in it that can be picked takes it)
  if (app.footMenu && !matchMedia('(pointer: coarse)').matches) el('foot-menu').querySelector('.on:not(:disabled), button:not(:disabled)')?.focus({ preventScroll: true })
}

function closeFootMenu() {
  const had = app.footMenu
  app.footMenu = null
  app.modeRestart = null
  drawFootMenu()
  if (had && !matchMedia('(pointer: coarse)').matches) el('input').focus({ preventScroll: true })
}

// The models of a session, as its own settings list them, and which one it is set to
async function loadModelRow(s) {
  // (a session is asked what only reads in what this device sealed: the server is not told what is asked)
  const c = await sealFor({ method: 'config.list', args: {} })
  if (!c) return
  const r = await sendJson(`/api/sessions/${encodeURIComponent(s.id)}/call`, { c, timeoutMs: 8000 })
  const row = r.ok && Array.isArray(r.data?.value) ? r.data.value.find((x) => x?.key === 'model') : null
  if (!row || !Array.isArray(row.options)) return
  app.modelRows.set(s.id, { value: String(row.value ?? ''), options: row.options.map(String).slice(0, 40) })
  drawFootMenu()
}

// One thing in a menu to pick: an icon (VS Code) or a number (a terminal), what it is
// called, what is said of it, and a tick when it is the one
function menuRow({ title, says, mark, on, pending, disabled, onclick, ...data }) {
  return h(
    'button',
    { type: 'button', class: 'menu-row' + (on ? ' on' : '') + (pending ? ' pending' : ''), role: 'menuitemradio', 'aria-checked': String(!!on), disabled: disabled || undefined, onclick, ...data },
    mark ?? h('span', { class: 'menu-icon' }),
    h('span', { class: 'menu-text' }, h('span', { class: 'menu-title' }, title, on ? h('span', { class: 'menu-tick for-terminal' }, ' ✔') : null), says ? h('span', { class: 'menu-say' }, says) : null),
    on ? h('span', { class: 'menu-tick for-vscode', 'aria-hidden': 'true' }, '✓') : null,
  )
}

// Under the modes, where none of them can be picked. A session that runs in an app (VS
// Code, a terminal) has its mode changed there: a mod can't set it. A clone of it is run
// by a machine's agent, which can, so the way to one is offered: the New session box, as
// the button in the header opens it, with Full context clone the one Enter presses
const MODE_CHANGED_WITH = { 'VS Code': ', with the mode button', 'the terminal': ', with shift+tab' }
function modeNote(s, clones) {
  if (!s || s.hosted) return h('p', { class: 'menu-note' }, 'A session in a terminal or an editor has its mode changed there: shift+tab in a terminal, this menu in an editor.')
  const where = appName(s)
  const clone = () => {
    closeFootMenu()
    openNewBox()
    el('ns-box').querySelector('[data-how="clone"]')?.focus()
  }
  // (one in a terminal: a mode picked here says how to start it again in that mode)
  const said = inTerminal(s)
    ? 'This session runs in the terminal, so its mode is changed there, with shift+tab. Or pick one here to see how to start it again in that mode.'
    : `This session runs in ${where}, so its mode is changed there${MODE_CHANGED_WITH[where] ?? ''}.`
  return h(
    'p',
    { class: 'menu-note' },
    said,
    ...(clones ? [' ', h('button', { type: 'button', class: 'menu-link', onclick: clone }, 'Clone it to a new session'), ` outside ${where === 'its own app' ? 'it' : where} to change the mode from here.`] : []),
  )
}
// A session in a terminal, which nothing but its keyboard can switch to another mode as it runs (Claude Code gives a
// plugin no way to): it can be ended there and resumed in the mode picked, by its id, in its own folder
const inTerminal = (s) => !!s && !s.hosted && !s.ended && appName(s) === 'the terminal'
const quoted = (text) => "'" + String(text).replace(/'/g, "'\\''") + "'"
const resumeIn = (s, mode) => (s.cwd ? `cd ${quoted(s.cwd)} && ` : '') + `claude --resume ${s.id} --permission-mode ${mode}`
function restartNote(s, mode) {
  const command = resumeIn(s, mode)
  return h(
    'div',
    { class: 'menu-note mode-restart' },
    h('p', null, `To switch it to ${PERMISSION_MODES[mode]?.[0] ?? mode}, end Claude Code in its terminal (/exit, or Ctrl+C twice) and start it again in that mode, with what it said before:`),
    h('code', { class: 'mode-command' }, command),
    h('button', { type: 'button', class: 'link', 'data-copy': 'mode', onclick: (ev) => void copyText(command).then(() => (ev.target.textContent = 'Copied')) }, 'Copy'),
  )
}

// What is open over the reply box, drawn in the look's own way
function drawFootMenu() {
  const box = el('foot-menu')
  const kind = app.footMenu?.kind
  for (const [id, of] of [['foot-model', 'model'], ['foot-effort', 'effort'], ['foot-modes', 'modes'], ['foot-auto', 'modes']]) document.getElementById(id)?.setAttribute('aria-expanded', String(kind === of))
  if (!kind) {
    box.hidden = true
    box.replaceChildren()
    delete box.dataset.drawn
    return
  }
  const s = app.past ? null : app.sessions.get(app.current)
  const live = s && !s.ended ? s : null
  const can = canSetOptions(live)
  const where = live?.label || live?.host || 'that computer'
  const level = live ? (asked(live, 'effort') ?? live.effort ?? null) : null
  const modes = app.modeMenu ?? { mode: 'default', allowed: [], onPick: null }
  const row = live ? app.modelRows.get(live.id) : null
  // (what Claude Code on its computer says it can run on, for the models and the effort levels: read as a menu opens,
  // and the menu drawn again with it)
  if (live?.machine && !modelsKnown(live.machine) && !modelsRead.get(live.machine)?.reading) machineModels(live.machine).then((got) => got && app.footMenu && drawFootMenu())
  // (a clone needs a device that is online and starts sessions)
  const clones = [...app.machines.values()].some((m) => m.online && !cantTake(m))
  // (drawn already: drawing it again would take it from under a finger)
  // Auto approve, under the modes: whether it is on for this session, how long yet, and why it cannot be where it cannot
  const auto = live ? { on: !!autoUntil(live.id), left: autoUntil(live.id) ? autoLeft(live.id) : '', bars: autoBars(live) } : null
  const drawn = JSON.stringify([kind, chatView(), live?.id, live?.model, level, ultracodeOf(live), can, app.setting, modes.mode, modes.allowed, row, live?.state === 'working', auto, clones, app.modeRestart, live?.cwd, !!modelsKnown(live?.machine)])
  if (box.dataset.drawn === drawn) return
  box.dataset.drawn = drawn
  box.dataset.kind = kind
  box.hidden = false
  const waits = live?.state === 'working' ? ' It takes effect when Claude finishes this turn.' : ''
  // Claude Code keeps what is set in a terminal as that computer's default for new sessions
  // ("saved as your default for new sessions"). Set in a session an app hosts (VS Code,
  // Desktop) or the machine's agent runs, it is "for this session only". Each says so itself.
  const keeps = live?.entrypoint === 'cli' && !live.hosted
  const saved = (keeps ? `Saved as ${where}'s default for new sessions, as Claude Code does.` : 'For this session only.') + waits
  // The effort: VS Code's five dots, a terminal's line from Faster to Smarter. It is under
  // the modes, as VS Code has it, and under the models too, as a terminal's /model has it
  // (and as the pill, which says both, leads one to look for it)
  const pick = (to) => () => setOption(live, 'effort', to)
  // (the levels its model takes, as Claude Code on its computer says: Opus 4.6 has no xhigh. Where that is not known, the
  // five VS Code shows)
  const runsOn = live ? modelEntry(live.machine, asked(live, 'model') ?? live.model) : null
  const levels = runsOn?.supportsEffort && runsOn.supportedEffortLevels.length ? runsOn.supportedEffortLevels : EFFORT_LEVELS
  const level5 = (l) => ({ type: 'button', role: 'radio', 'aria-checked': String(l === level), 'data-effort': l, disabled: !can || undefined, onclick: pick(l) })
  const marks = (l) => (l === level ? ' on' : '') + (l === asked(live, 'effort') ? ' pending' : '')
  const dots = () =>
    h(
      'div',
      { class: 'menu-row menu-effort' },
      icon('effort'),
      h('span', { class: 'menu-text' }, h('span', { class: 'menu-title' }, 'Effort', level ? h('span', { class: 'menu-dim' }, ` (${effortName(level)})`) : null)),
      h('span', { class: 'effort-dots', role: 'radiogroup', 'aria-label': 'Effort' }, ...levels.map((l) => h('button', { ...level5(l), class: 'effort-dot' + marks(l), 'aria-label': effortName(l), title: effortName(l) + (EFFORT_SAYS[l] ? ': ' + EFFORT_SAYS[l] : '') }))),
    )
  const line = () => {
    const at = levels.indexOf(level)
    return h(
      'div',
      { class: 'effort-line', role: 'radiogroup', 'aria-label': 'Effort' },
      h('span', { class: 'effort-ends' }, h('span', null, 'Faster'), h('span', null, 'Smarter')),
      h('span', { class: 'effort-track' }, ...levels.map((l, i) => h('span', { class: i === at ? 'at' : '' }, i === at ? '▲' : ''))),
      h('span', { class: 'effort-names' }, ...levels.map((l) => h('button', { ...level5(l), class: marks(l).trim(), title: EFFORT_SAYS[l] ?? '' }, l))),
    )
  }
  // Ultracode, under the effort as VS Code has it: a switch, for this session only, whatever the level
  const ultraOn = ultracodeOf(live)
  const ultraRow = () =>
    live &&
    h(
      'button',
      {
        type: 'button',
        class: 'menu-row menu-ultra' + (ultraOn ? ' on' : '') + (asked(live, 'ultracode') ? ' pending' : ''),
        role: 'switch',
        'aria-checked': String(ultraOn),
        'data-ultracode': ultraOn ? 'on' : 'off',
        disabled: !can || undefined,
        title: can ? `Turn Ultracode ${ultraOn ? 'off' : 'on'}: /effort ultracode ${ultraOn ? 'off' : 'on'} in the session` : 'It can be changed while the session is running and reachable.',
        onclick: () => setOption(live, 'ultracode', ultraOn ? 'off' : 'on'),
      },
      h('span', { class: 'menu-icon' }),
      h('span', { class: 'menu-text' }, h('span', { class: 'menu-title' }, 'Ultracode'), h('span', { class: 'menu-say' }, 'Dynamic workflows on every task, at any effort. This session only.')),
      h('span', { class: 'ultra-switch', 'aria-hidden': 'true' }),
    )
  // What is listed scrolls when there is more of it than room; the effort under it stays in sight
  const list = (...children) => h('div', { class: 'menu-list' }, ...children)
  const foot = (...children) => (live ? h('div', { class: 'menu-foot' }, ...children) : null)
  if (kind === 'modes') {
    const shown = [...new Set([...Object.keys(PERMISSION_MODES).filter((m) => m !== 'dontAsk'), ...modes.allowed, modes.mode])]
    // (one in a terminal: a mode picked says how to start it again in that mode)
    const restarts = !modes.onPick && inTerminal(live)
    const pickable = (m) => (!!modes.onPick && modes.allowed.includes(m)) || restarts
    const restart = restarts && app.modeRestart?.sid === live.id ? app.modeRestart.mode : null
    put(
      box,
      list(
        h('div', { class: 'menu-head' }, 'Modes'),
        ...shown.map((m) =>
          menuRow({
            title: PERMISSION_MODES[m]?.[0] ?? m,
            says: PERMISSION_MODES[m]?.[2],
            mark: icon(m),
            on: m === modes.mode,
            pending: m === restart,
            disabled: !pickable(m) && m !== modes.mode,
            'data-mode': m,
            onclick: () => {
              if (restarts && m !== modes.mode) {
                app.modeRestart = { sid: live.id, mode: m }
                return drawFootMenu()
              }
              if (pickable(m) && m !== modes.mode) modes.onPick(m)
              closeFootMenu()
            },
          }),
        ),
        modes.onPick ? null : restart && restart !== modes.mode ? restartNote(live, restart) : modeNote(live, clones),
        // Not one of the session's own modes: what this browser does about what the session asks, in whichever mode it is
        auto && h('div', { class: 'menu-sep', role: 'separator' }),
        auto &&
          menuRow({
            title: auto.on ? `Auto approve · ${auto.left} left` : 'Auto approve for 1 hour',
            says: auto.on ? 'This browser says yes to everything this session asks, while it is open. Press to stop it.' : auto.bars || 'This browser says yes to everything this session asks, for an hour, while it is open',
            mark: icon('autoApprove'),
            on: auto.on,
            disabled: !auto.on && !!auto.bars,
            role: 'menuitemcheckbox',
            'data-auto': auto.on ? 'on' : 'off',
            onclick: () => {
              setAuto(live, !auto.on)
              closeFootMenu()
            },
          }),
      ),
      foot(dots(), can ? h('p', { class: 'menu-note' }, saved) : null, ultraRow()),
    )
  } else if (kind === 'effort') {
    put(box, list(h('div', { class: 'menu-head' }, 'Effort'), line(), h('p', { class: 'menu-note' }, can ? 'Pick a level · Esc to cancel. ' + saved : 'It can be changed while the session is running and reachable.'), ultraRow()))
  } else {
    // The models as Claude Code on its computer says (machineModels), the older ones apart; where its agent does not
    // say (or has not yet), the ones the session's own settings list, by their own names
    const known = modelsKnown(live?.machine)
    const models = known ?? (row?.options ?? []).map((value) => ({ value: String(value), displayName: String(value), description: '' }))
    // (which one it is set to is the session's to say; until it has, none is ticked. Set to a model by its full name, it is
    // the one Claude Code calls by a shorter one where none is listed by that name)
    const now = asked(live, 'model') ?? row?.value ?? null
    const ticked = (x) => x.value === now || (!!now && x.value !== 'default' && x.resolvedModel === now && !models.some((y) => y.value === now))
    const item = (x) => menuRow({ title: x.displayName, says: x.description, on: ticked(x), pending: x.value === asked(live, 'model'), disabled: !can, 'data-model': x.value, onclick: () => (ticked(x) ? closeFootMenu() : setOption(live, 'model', x.value)) })
    const older = models.filter((x) => x.overflow)
    put(
      box,
      list(
        h('div', { class: 'menu-head' }, ...both('Model', 'Select model')),
        // (what Claude Code asks about in its own dialog before a switch mid-conversation is said here instead)
        h('p', { class: 'menu-note' }, `Switch between Claude models. ${keeps ? `Your pick becomes ${where}'s default for new sessions.` : 'Your pick is for this session only.'} Mid-conversation, the next response is slower and uses more tokens: the new model reads the whole history again.` + waits),
        ...models.filter((x) => !x.overflow).map(item),
        older.length ? h('div', { class: 'menu-head', 'data-part': 'more-models' }, 'More models') : null,
        ...older.map(item),
      ),
      foot(chatView() === 'terminal' ? [h('div', { class: 'menu-head' }, 'Effort'), line()] : dots(), h('p', { class: 'menu-note' }, ...both(can ? saved : '', 'Pick one · Esc to cancel')), ultraRow()),
    )
  }
}

// Sets a session's model or effort: its own /model or /effort, run in it. What was asked
// for shows at once, dimmed, until the session says it has it (or says why not).
async function setOption(s, kind, value) {
  if (!canSetOptions(s)) return
  const mine = (app.setting = { sid: s.id, kind, value })
  app.modeError = null
  if (kind === 'model') app.footMenu = null
  renderHeader()
  const done = () => {
    if (app.setting !== mine) return
    app.setting = null
    if (app.current === s.id) renderHeader()
  }
  // (Ultracode is set by /effort too: "ultracode on" or "ultracode off")
  const args = kind === 'ultracode' ? { command: 'effort', args: 'ultracode ' + value } : { command: kind, args: value }
  // (it goes as its order and nothing beside it: which command, and with what, are in what this device signed.
  // Where it cannot sign, nothing is sent.)
  const order = await orderFor(s.id, 'call', { method: 'command.run', args })
  const r = order ? await sendJson(`/api/sessions/${encodeURIComponent(s.id)}/call`, { order, timeoutMs: 20_000 }) : { ok: false, error: NO_KEY }
  const failed = !r.ok ? r.error : r.data?.status === 'done' && !r.data.ok ? r.data.error || 'Claude Code refused it.' : null
  if (failed) {
    // (shown for long enough to read: a why with what to do instead is longer than "not on this plan")
    const showMs = Math.max(10_000, String(failed).length * 100)
    app.modeError = { sid: s.id, text: kind === 'ultracode' ? `Ultracode was not turned ${value}: ${failed}` : `The ${kind} was not changed: ${failed}`, until: Date.now() + showMs }
    setTimeout(() => app.current === s.id && renderHeader(), showMs + 100)
    return done()
  }
  // Run: the session says what it has in a moment. Still waiting: Claude is mid-turn, and
  // it runs when the turn ends
  if (kind === 'model') loadModelRow(s)
  setTimeout(done, r.data?.status === 'done' ? 4000 : 120_000)
}

// A press anywhere else shuts what is open
document.addEventListener('pointerdown', (ev) => {
  if (app.footMenu && !ev.target.closest?.('#foot-menu, #foot-model, #foot-effort, #foot-modes, #foot-auto')) closeFootMenu()
})
el('foot-model').addEventListener('click', () => openFootMenu('model'))
el('foot-effort').addEventListener('click', () => openFootMenu('effort'))
el('foot-auto').addEventListener('click', () => openFootMenu('modes'))
// The arrow keys move through a menu, as they do in a terminal's picker
el('foot-menu').addEventListener('keydown', (ev) => {
  const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[ev.key]
  if (!step) return
  const all = [...el('foot-menu').querySelectorAll('button:not(:disabled)')]
  const next = all[(all.indexOf(document.activeElement) + step + all.length) % all.length]
  if (!next) return
  ev.preventDefault()
  next.focus()
})

// The terminal look opens the transcript the way Claude Code does: its mark, the
// version, the model and plan, and the folder
const banner = h('div', { id: 'banner', class: 'banner for-terminal', 'aria-hidden': 'true' })

function renderBanner(s) {
  const model = prettyModel(s.model)
  const plan = s.account?.subscriptionType ? 'Claude ' + s.account.subscriptionType[0].toUpperCase() + s.account.subscriptionType.slice(1) : null
  // (as a terminal opens: "Opus 5.5 with xhigh effort · Claude Max")
  const thinks = model && s.effort ? `${model} with ${s.effort} effort` : model
  const key = [s.version, thinks, plan, s.cwd].join('|')
  if (banner.dataset.key === key) return
  banner.dataset.key = key
  const mark = (...parts) => h('span', { class: 'mark' }, ...parts)
  const inner = (text) => h('span', { class: 'mark-in' }, text)
  banner.replaceChildren(
    h('div', null, mark(' ▐', inner('▛███▛█')), '   ', h('b', null, 'Claude Code'), s.version ? h('span', { class: 'dim' }, ' v' + s.version) : null),
    h('div', null, mark('▝▜', inner('█████'), '█▀'), '  ', h('span', { class: 'dim' }, [thinks, plan].filter(Boolean).join(' · '))),
    h('div', null, mark(' ▝▝   ▝▝'), '   ', h('span', { class: 'dim' }, s.cwd ?? '')),
  )
}

// claude-opus-5-5 -> Opus 5.5; claude-haiku-4-5-20251001 -> Haiku 4.5
function prettyModel(id) {
  if (!id) return null
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{6,})?(\[1m\])?$/.exec(id)
  if (!m) return id
  return m[1][0].toUpperCase() + m[1].slice(1) + ' ' + m[2] + (m[3] ? '.' + m[3] : '') + (m[4] ? ' (1M context)' : '')
}

// The line that says Claude is working, with Claude Code's spinner
const SPINNER = ['·', '✢', '✳', '✶', '✻', '✽', '✻', '✶', '✳', '✢']
const working = h('div', { id: 'working', class: 'working-line', hidden: true }, h('span', { class: 'spin', 'aria-hidden': 'true' }, '✻'), ' Working…', h('span', { class: 'esc for-terminal', hidden: true }, '(esc to interrupt)'))
let spinnerFrame = 0

function setWorking(on) {
  if (working.hidden === !on) return
  const box = el('messages')
  const nearEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 120
  working.hidden = !on
  box.classList.toggle('is-working', on)
  if (on && nearEnd) scrollToEnd()
}

setInterval(() => {
  if (working.hidden || document.hidden || matchMedia('(prefers-reduced-motion: reduce)').matches) return
  working.firstChild.textContent = SPINNER[++spinnerFrame % SPINNER.length]
}, 130)

// ---- Subagents: the ones the open session has running now, in a strip above the reply box; and, once its turn has
// ended, what else that left at work in the background, whether it is set to come back, and what word it waits for
// (the card's `waits`, which list a subagent too: that one is among the subagents)

const AGENTS_SHOWN = 6
const COMES_BACK = new Set(['wakeup', 'cron'])

function renderAgents(s) {
  const box = el('agents')
  const agents = s?.agents ?? []
  const waits = s?.state === 'idle' ? (s.waits ?? []) : []
  const tasks = waits.filter((w) => w.kind !== 'subagent' && w.kind !== 'peer' && !COMES_BACK.has(w.kind))
  const comes = waits.filter((w) => COMES_BACK.has(w.kind))
  const words = waits.filter((w) => w.kind === 'peer')
  box.hidden = !agents.length && !tasks.length && !comes.length && !words.length
  if (box.hidden) return box.replaceChildren()
  const items = [
    ...agents.map((a) => h('span', { class: 'agent', title: [a.type, a.background ? 'in the background' : '', 'started ' + time(a.startedAt)].filter(Boolean).join(' · ') }, a.description || a.type || 'subagent', h('span', { class: 'agent-for' }, ' ' + ago(a.startedAt)))),
    ...tasks.map((w) => h('span', { class: 'agent', title: w.kind + ' in the background' }, w.about || w.kind)),
    ...words.map((w) => h('span', { class: 'agent', title: 'Claude is waiting for this, and comes back to it' }, w.about)),
  ]
  const shown = items.slice(0, AGENTS_SHOWN)
  // (what it comes back with: not a /loop's word for itself)
  const prompts = comes.map((w) => w.about).filter((p) => p && !/^<<[\w-]+>>$/.test(p))
  box.replaceChildren(
    h(
      'span',
      { class: 'agents-count', ...(prompts.length ? { title: prompts.join('\n') } : {}) },
      [agents.length && count(agents.length, 'subagent') + ' running', tasks.length && count(tasks.length, 'task') + ' in the background', comes.length && 'set to come back', words.length && 'waiting for word'].filter(Boolean).join(' · '),
    ),
    ...shown,
    ...(items.length > shown.length ? [h('span', { class: 'agent more' }, `and ${items.length - shown.length} more`)] : []),
  )
}

// ---- Requests: permission prompts and questions waiting for an answer here

// What a session runs in, as the person at it would call it
function appName(s) {
  if (/vscode/.test(s?.entrypoint ?? '')) return 'VS Code'
  if (/desktop/.test(s?.entrypoint ?? '')) return 'the Desktop app'
  return s?.interactive === false && s?.entrypoint && s.entrypoint !== 'cli' ? 'its own app' : 'the terminal'
}

// One the session's own app is asking in its dialog as well: the first answer counts
const askedThereToo = (r) => (r.route === 'both' ? h('div', { class: 'card-sub there-too' }, `Asked in ${appName(app.sessions.get(r.sid))} too: the first answer counts.`) : null)

function renderRequests(s) {
  // (not what this browser says yes to by itself: that is answered as it comes)
  const list = (s.pendingRequests ?? []).filter((r) => (r.kind === 'approval' || r.kind === 'question') && r.route !== 'local' && !autoTakes(s.id, r))
  const box = el('requests')
  box.hidden = !list.length
  // Keep what's being typed in an open card: redraw only when the set changes
  const key = list.map((r) => r.rid).join(',')
  if (box.dataset.key === key) return
  box.dataset.key = key
  box.replaceChildren(...list.map((r) => (r.kind === 'approval' ? approvalCard(r) : questionCard(r))))
}

function approvalCard(r) {
  const input = r.input && typeof r.input === 'object' ? r.input : {}
  const detail = r.tool === 'Bash' ? input.command : input.file_path ? [input.file_path, input.old_string !== undefined ? '\n--- old\n' + input.old_string + '\n+++ new\n' + input.new_string : input.content].filter(Boolean).join('\n') : JSON.stringify(input, null, 2)
  return h(
    'div',
    { class: 'card' },
    h('div', { class: 'card-title' }, 'Claude wants to use ', h('b', null, r.tool)),
    r.reason && h('div', { class: 'card-sub' }, r.reason),
    detail && h('pre', { class: 'card-detail' }, detail),
    h(
      'div',
      { class: 'card-actions' },
      h('button', { class: 'primary', onclick: () => answer(r, { decision: 'allow' }) }, 'Allow'),
      h('button', { class: 'ghost', onclick: async () => answer(r, { decision: 'deny', reason: (await ask('Why not?', { says: 'Optional. Claude reads what you type here.', text: '', yes: 'Deny', no: null })) || undefined }) }, 'Deny'),
      r.route === 'both' ? null : h('button', { class: 'link', onclick: () => answer(r, { decision: 'ask' }) }, 'Let the terminal decide'),
    ),
    askedThereToo(r),
  )
}

function questionCard(r) {
  const picks = new Map() // question -> Set of labels
  const others = new Map() // question -> typed answer
  const questions = r.questions ?? []
  const single = questions.length === 1 && !questions[0].multiSelect && (questions[0].kind ?? 'choice') === 'choice'
  const submit = () => {
    const answers = {}
    for (const q of questions) {
      const typed = others.get(q.question)?.trim()
      const chosen = [...(picks.get(q.question) ?? [])]
      if (typed) chosen.push(typed)
      if (chosen.length) answers[q.question] = chosen.join(', ')
    }
    answer(r, { decision: 'answer', answers })
  }
  return h(
    'div',
    { class: 'card' },
    ...questions.map((q) =>
      h(
        'div',
        { class: 'question' },
        h('div', { class: 'card-title' }, q.header ? h('span', { class: 'chip' }, q.header) : null, ' ', q.question),
        h(
          'div',
          { class: 'options' },
          ...(q.options ?? []).map((o) =>
            h(
              'button',
              {
                class: 'option',
                title: o.description ?? '',
                onclick: (ev) => {
                  if (single) return answer(r, { decision: 'answer', answers: { [q.question]: o.label } })
                  const set = picks.get(q.question) ?? new Set()
                  if (!q.multiSelect) set.clear()
                  set.has(o.label) ? set.delete(o.label) : set.add(o.label)
                  picks.set(q.question, set)
                  for (const b of ev.target.parentElement.children) b.classList.toggle('picked', set.has(b.textContent))
                },
              },
              o.label,
            ),
          ),
        ),
        h('input', { class: 'other', placeholder: q.kind === 'number' ? 'A number' : 'Or type an answer', oninput: (ev) => others.set(q.question, ev.target.value) }),
      ),
    ),
    h(
      'div',
      { class: 'card-actions' },
      h('button', { class: 'primary', onclick: submit }, single ? 'Send typed answer' : 'Send answers'),
      h('button', { class: 'ghost', onclick: () => answer(r, { decision: 'decline' }) }, 'Decline'),
      r.route === 'both' ? null : h('button', { class: 'link', onclick: () => answer(r, { decision: 'ask' }) }, 'Answer in the terminal'),
    ),
    askedThereToo(r),
  )
}

// True when the server took it. `quiet`: nothing is said here where it did not (an answer
// the page gives by itself: someone may have answered first, in the session's own app).
async function answer(r, body, { quiet = false } = {}) {
  // An answer is signed: an order for its session, which says which asking it answers
  // (the request, and what was asked in it, as this device read it) and holds the whole
  // answer. Nothing goes beside it: the session goes by the order. (Handing the asking
  // back to the session's own app says nothing, and needs no key.)
  const order = await orderFor(r.sid, 'answer', { ...body, rid: r.rid, asked: sealing.askedOf(r) })
  if (!order && body.decision !== 'ask') return quiet ? false : void tell('Not sent', sentence(blockedFor(r.sid) || NO_KEY))
  const res = await fetch('/api/requests/' + encodeURIComponent(r.rid), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(order ? { order } : { decision: body.decision }),
  }).catch(() => null)
  if (!res?.ok && !quiet) {
    const { error } = (await res?.json().catch(() => ({}))) ?? {}
    tell('Not sent', sentence(error ?? (res ? 'The server answered ' + res.status : 'The server could not be reached')))
  }
  return !!res?.ok
}

// ---- Auto approve: for an hour, this browser says yes to everything one session asks.
// A yes is an order signed with the half of the account's key that only its browsers and
// phones have, so it is this page that says it, each time, and only while it is open:
// nothing of it is told the server or the session's computer, which could say no yes of
// their own. It is one session's, picked in its Modes menu, and it is kept on this
// device with when it ends: so a page that is read again goes on with it (the page
// reads itself again when there is a newer one), and so does another tab of this browser.
// What it says yes to is what Allow would: a permission prompt that can be answered
// here, and that this device could open. What Claude asks in words is left to be answered.
const AUTO_MS = 3600_000
const AUTO_KEPT = 'mc.autoApprove'
const AUTO_WAIT_MS = 10_000 // how long a prompt it said yes to may go on waiting before it is shown after all
const autoSaid = new Map() // the prompts this page has said yes to by itself, each with when: request id -> time
const autoRefused = new Set() // and of those, the ones whose yes was not taken: left to be answered by hand
function autoRead() {
  let kept = {}
  try {
    kept = JSON.parse(localStorage.getItem(AUTO_KEPT)) ?? {}
  } catch {}
  app.auto = new Map(Object.entries(kept).filter(([, until]) => Number.isFinite(until) && until > Date.now() && until <= Date.now() + AUTO_MS))
}
function autoKeep() {
  try {
    if (app.auto.size) localStorage.setItem(AUTO_KEPT, JSON.stringify(Object.fromEntries(app.auto)))
    else localStorage.removeItem(AUTO_KEPT)
  } catch {}
}
// When it ends for a session: 0 where it is not on
const autoUntil = (sid) => ((app.auto.get(sid) ?? 0) > Date.now() ? app.auto.get(sid) : 0)
// How long it has left, in words short enough for the foot of the reply box
const autoLeft = (sid) => Math.max(1, Math.ceil((autoUntil(sid) - Date.now()) / 60_000)) + ' min'
// Why it cannot be turned on for a session, where it cannot: '' where it can
function autoBars(s) {
  if (!s || s.ended) return 'The session is not running.'
  if (!app.key) return 'A yes is signed with your key, which this device does not have: approve it from one of your devices that has it (Account) first.'
  if (s.policy?.approvals === 'local') return 'This session’s prompts are answered in its own app alone (Edit, then Answer, changes that).'
  return ''
}
// A prompt it says yes to: one Allow could be pressed on here, of a session it is on for
const autoCan = (r) => r.kind === 'approval' && r.route !== 'local' && !isLocked(r.tool)
// (and not one whose yes was refused, or was taken and has left it waiting all the same: that one is shown, to be seen to)
const autoTakes = (sid, r) => !!app.key && !!autoUntil(sid) && autoCan(r) && !autoRefused.has(r.rid) && !(Date.now() - (autoSaid.get(r.rid) ?? Infinity) > AUTO_WAIT_MS)
function setAuto(s, on) {
  autoRead()
  if (on) app.auto.set(s.id, Date.now() + AUTO_MS)
  else app.auto.delete(s.id)
  autoKeep()
  autoChanged()
}
// Yes, once, to each prompt waiting in a session it is on for
function autoApprove() {
  if (!app.auto.size || !app.key) return
  for (const sid of app.auto.keys()) {
    for (const r of app.sessions.get(sid)?.pendingRequests ?? []) {
      if (!autoTakes(sid, r) || autoSaid.has(r.rid)) continue
      autoSaid.set(r.rid, Date.now())
      answer(r, { decision: 'allow' }, { quiet: true }).then((taken) => {
        if (taken) return
        // (not taken: it is shown, to be answered by hand, unless it has been answered meanwhile)
        autoRefused.add(r.rid)
        if (app.current === sid && app.sessions.has(sid)) renderRequests(app.sessions.get(sid))
      })
    }
  }
}
// It was turned on or off, here or in another tab, or its hour is over: what is waiting is
// answered or shown, and the reply box says how it stands
function autoChanged() {
  autoApprove()
  const s = app.past ? null : app.sessions.get(app.current)
  if (s) renderRequests(s)
  drawAuto(s)
  drawFootMenu()
}
// By the reply box: that it is on, and for how long yet. It opens the Modes menu, where it is turned on and off.
// (in a terminal's look, which has no button for the modes, it is the way to that menu whether it is on or not:
// off, it reads as the commands beside it do, "/auto-approve")
function drawAuto(s) {
  const button = el('foot-auto')
  const live = s && !s.ended && !app.past ? s : null
  const on = live ? autoUntil(live.id) : 0
  const drawn = JSON.stringify([live?.id, on ? autoLeft(live.id) : '', live ? autoBars(live) : ''])
  if (button.dataset.drawn === drawn) return
  button.dataset.drawn = drawn
  button.hidden = !live || (!on && !!autoBars(live))
  button.classList.toggle('on', !!on)
  button.title = on ? `This browser says yes to everything this session asks, while it is open: ${autoLeft(live.id)} left. Press to stop it.` : 'Have this browser say yes to everything this session asks, for an hour'
  // (on a phone there is room for less of it: "Auto · 52 min")
  put(button, ...(on ? [h('span', { class: 'for-vscode' }, 'Auto', h('span', { class: 'foot-auto-more' }, ' approve'), ` · ${autoLeft(live.id)}`), h('span', { class: 'for-terminal' }, `⏵⏵ auto approve on · ${autoLeft(live.id)}`)] : [h('span', { class: 'for-terminal' }, '/auto-approve')]))
}
// Looked at again four times a minute: an hour that is over is put away, and what is left of one is said
setInterval(() => {
  if (!app.auto.size) return
  const had = app.auto.size
  autoRead()
  if (app.auto.size !== had) autoKeep()
  autoChanged()
}, 15_000)
// Turned on or off in another tab of this browser
window.addEventListener('storage', (ev) => {
  if (ev.key !== AUTO_KEPT) return
  autoRead()
  autoChanged()
})

el('remove').addEventListener('click', async () => {
  const sid = app.current
  if (!(await ask('Remove this session and its messages from ManyClaws?', { yes: 'Remove', danger: true }))) return
  const r = await fetch('/api/sessions/' + encodeURIComponent(sid), { method: 'DELETE' })
  if (r.ok) location.hash = ''
})

async function post(action, body) {
  const r = await fetch('/api/sessions/' + encodeURIComponent(app.current) + action, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  })
  if (r.status === 401) showLogin()
  return r
}

// ---- Messages

// A row as it arrives
function addMessage(m) {
  // Until the chat's rows have been read, one that comes by the stream waits for them.
  // (Drawn as it came, it passed for all there was: a session opened while it was talking
  // showed only what it said from then on, and nothing before.)
  if (!app.loaded) return void (app.early.length < WINDOW && app.early.push(m))
  if (m.seq <= app.lastSeq) return
  const box = el('messages')
  const nearEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 120
  addMessages([m])
  if (!nearEnd) return void (m.role === 'assistant' && el('latest').classList.add('fresh'))
  trimRows()
  scrollToEnd()
}

// Rows drawn together: built off the page and added to it in one go, with nothing
// measured in between
function addMessages(list) {
  const fresh = list.filter((m) => m.seq > app.lastSeq)
  if (!fresh.length) return
  app.lastSeq = fresh.at(-1).seq
  el('messages').append(...rowNodes(fresh))
  tail()
  if (app.current && !app.past && typedHere(app.current, fresh)) renderListSoon()
}

// The nodes for some rows in order. A result fills the call it belongs to, drawn here
// or before. `older` rows are from before the ones on the page: nothing in them is waiting.
function rowNodes(list, { older = false } = {}) {
  const nodes = []
  const open = app.openTools
  if (older) app.openTools = new Set()
  for (const m of list) {
    if (m.role === 'result') {
      attachResult(m)
      continue
    }
    if (m.role === 'user' && !older) clearPending(m.text)
    // A call that never reported back is over once the conversation has moved on
    if (m.role === 'user' || m.role === 'assistant') settleTools()
    const node = renderMessage(m)
    node.dataset.seq = m.seq
    // (where it is in the transcript, as the rows read from its computer have it: a search hit in it is gone to there)
    if (m.uuid) node.dataset.uuid = m.uuid
    if (m.role === 'user') node._prompt = m.text
    nodes.push(node)
  }
  if (older) {
    settleTools()
    app.openTools = open
  }
  return nodes
}

function settleTools() {
  for (const node of app.openTools) node.classList.replace('open', 'stale')
  app.openTools.clear()
}

// While the end of a long session is followed, its oldest rows are let go: they come
// back from the server when scrolled to
function trimRows() {
  const box = el('messages')
  const rows = box.querySelectorAll(':scope > [data-seq]')
  if (app.past || rows.length <= ROWS_KEPT) return
  const keepFrom = rows.length - WINDOW
  for (let i = 0; i < keepFrom; i++) {
    if (rows[i].dataset.tool) app.tools.delete(rows[i].dataset.tool)
    app.openTools.delete(rows[i])
    // The prompt of the turn the rows now start in goes with them: its words are kept
    if (rows[i]._prompt !== undefined) app.promptBefore = { seq: Number(rows[i].dataset.seq), text: rows[i]._prompt }
    rows[i].remove()
  }
  app.firstSeq = Number(rows[keepFrom].dataset.seq)
  app.earlier = true
  showEarlier()
}

// What follows the transcript: the reply as it streams, replies not yet delivered,
// and the working line
function tail() {
  const box = el('messages')
  const partial = el('partial')
  if (partial) box.append(partial)
  for (const p of app.pending) box.append(p.node)
  box.append(working)
}

function renderMessage(m) {
  if (m.role === 'user') {
    const from = m.origin === 'plugin' ? 'Prompt from ManyClaws' : m.origin === 'bridge' ? 'Prompt from Remote Control' : null
    // One sent while Claude was at work, which it took up inside the turn, sits where it took it
    return userNode(withThumbnails(m.text), { note: [from, m.mid && 'Sent while Claude was working'].filter(Boolean).join(' · ') || null, title: time(m.ts) })
  }
  if (m.role === 'tool') return toolNode(m)
  if (m.role === 'output') return h('pre', { class: 'msg output' }, m.text)
  if (m.role === 'notice') return h('div', { class: 'msg notice' }, m.text)
  const node = h('div', { class: 'msg assistant tl md', title: time(m.ts) })
  node.innerHTML = rendered(m.text)
  return node
}

function userNode(content, { note, title, pending = false } = {}) {
  return h('div', { class: 'msg user' + (pending ? ' pending' : ''), title }, note && h('div', { class: 'from' }, note), h('div', { class: 'bubble' }, ...content))
}

// ---- Tool calls: one line for the call, and under it what it ran and what came back

// The names Claude Code's terminal gives the tools
const TERMINAL_TOOL_NAMES = { Edit: 'Update', MultiEdit: 'Update', NotebookEdit: 'Update', Grep: 'Search', Glob: 'Search', WebFetch: 'Fetch', WebSearch: 'Web Search', TodoWrite: 'Update Todos' }
const FILE_TOOLS = new Set(['Read', 'Edit', 'MultiEdit', 'Write', 'NotebookEdit'])

function toolNode(m) {
  const name = m.tool ?? 'tool'
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name)
  const names = mcp ? [mcp[1] + ': ' + mcp[2], `${mcp[1]} - ${mcp[2]} (MCP)`] : [name, TERMINAL_TOOL_NAMES[name] ?? name]
  // A file reads as its name in VS Code, and as its path from the session's folder in the terminal
  let args = [m.text, m.text]
  // (the file a tool was given opens from its row, as a link to it does)
  const file = FILE_TOOLS.has(name) && /^(\/|[A-Za-z]:\\)/.test(m.text) ? { 'data-file': m.text, role: 'link', tabindex: 0 } : null
  if (file) {
    const cwd = app.past ? app.past.session?.cwd : app.sessions.get(app.current)?.cwd
    const inside = cwd && m.text.startsWith(cwd) && /^[\\/]/.test(m.text.slice(cwd.length))
    args = [m.text.split(/[\\/]/).pop(), inside ? m.text.slice(cwd.length + 1) : m.text]
  } else if ((name === 'Grep' || name === 'Glob') && m.text) {
    args = [`"${m.text}"`, `pattern: "${m.text}"`]
  } else if (m.detail) {
    args = [m.text, terminalCommand(m.detail)]
  }
  const body = h('div', { class: 'tool-body', hidden: !m.detail })
  if (m.detail) body.append(foldable(h('div', { class: 'tool-row in' }, h('span', { class: 'tool-label' }, 'IN'), h('pre', { class: 'tool-io' }, m.detail))))
  if (m.detail) refoldSoon()
  const node = h(
    'div',
    { class: ['msg tool tl open', m.detail && 'cmd', m.desc && 'has-desc'].filter(Boolean).join(' '), 'data-tool': m.toolUseId, title: time(m.ts) },
    h('div', { class: 'tool-head' }, h('span', { class: 'tool-name' }, ...both(...names)), m.desc && h('span', { class: 'tool-desc' }, m.desc), m.text && h('span', { class: 'tool-arg', ...file }, ...both(...args))),
    body,
  )
  if (m.toolUseId) app.tools.set(m.toolUseId, node)
  app.openTools.add(node)
  const early = m.toolUseId && app.results.get(m.toolUseId)
  if (early) {
    app.results.delete(m.toolUseId)
    fillResult(node, early)
  }
  return node
}

// A command the way Claude Code prints it: its first two lines, 160 characters at most
function terminalCommand(command) {
  const lines = command.split('\n')
  let shown = lines.slice(0, 2).join('\n')
  if (shown.length > 160) shown = shown.slice(0, 160)
  return shown.length < command.length ? shown.trimEnd() + '…' : shown
}

function attachResult(m) {
  const node = m.toolUseId && app.tools.get(m.toolUseId)
  if (node) fillResult(node, m)
  else if (m.toolUseId) app.results.set(m.toolUseId, m)
}

// What a call came back with, one line to a row. Folded, the terminal look shows the
// first three rows on screen (twelve of an edit) and counts the lines below them, as
// Claude Code does; the VS Code look shows a short window onto all of it. A click
// opens either one.
function fillResult(node, m) {
  app.openTools.delete(node)
  node.classList.remove('open', 'stale')
  node.classList.add(m.error ? 'err' : 'ok')
  // Where the result is in a transcript, for a search hit in it to land here
  if (m.uuid) node.dataset.result = m.uuid
  if (!m.text) return
  if (m.diff) node.classList.add('has-diff')
  const mark = (text, i) => (m.diff && i > 0 ? (text.startsWith('+') ? ' add' : text.startsWith('-') ? ' del' : '') : '')
  const row = h(
    'div',
    { class: 'tool-row out' + (m.diff ? ' diff' : ''), 'data-lost': m.more ?? 0, 'data-approx': m.approx ? '~' : '' },
    h('span', { class: 'tool-label' }, 'OUT'),
    h('pre', { class: 'tool-io' }, ...m.text.split('\n').map((text, i) => h('span', { class: 'ln' + mark(text, i) }, text))),
    h('div', { class: 'tool-more' }),
  )
  const body = node.querySelector('.tool-body')
  body.append(foldable(row))
  body.hidden = false
  refoldSoon()
}

// A row that's cut short opens in full with a click, and closes with another
function foldable(row) {
  row.addEventListener('click', () => {
    const opens = row.classList.contains('folds') || row.classList.contains('expanded')
    if (!opens || String(getSelection()).trim()) return
    row.classList.toggle('expanded')
    refold(row)
  })
  return row
}

// Whether a result is cut short at this width and in this look, and how much of it is
// below the cut. Claude Code counts rows on screen there, so a long line that wraps
// counts for each row it takes; so does this.
function refold(row) {
  markFold(row, measureFold(row))
}

// What's cut of a row as it's drawn now: nothing is changed here, so many can be
// measured in a row without the page being laid out again for each
function measureFold(row) {
  const pre = row.querySelector('.tool-io')
  if (row.classList.contains('expanded')) return { expanded: true }
  if (!pre.clientHeight) return null // not drawn in this look
  // Cut at the bottom, or (in the VS Code look, where lines don't wrap) at the right edge
  const below = pre.scrollHeight > pre.clientHeight + 1 ? Math.round((pre.scrollHeight - pre.clientHeight) / parseFloat(getComputedStyle(pre).lineHeight)) : 0
  return { below, cut: below > 0 || pre.scrollWidth > pre.clientWidth + 1 }
}

function markFold(row, mark) {
  if (!mark) return
  const more = row.querySelector('.tool-more')
  const lost = Number(row.dataset.lost) || 0 // lines the server didn't keep
  const lines = (n) => `${row.dataset.approx ?? ''}${n} line${n === 1 ? '' : 's'}` // ~ before an estimate
  const say = (text) => more && more.textContent !== text && (more.textContent = text) // a command's own row has no count
  if (mark.expanded) return void say(lost ? `… +${lines(lost)} not kept` : '')
  row.classList.toggle('folds', mark.cut)
  say(mark.below ? `… +${lines(mark.below + lost)} (${matchMedia('(pointer: coarse)').matches ? 'tap' : 'click'} to expand)` : lost ? `… +${lines(lost)} not kept` : '')
}

// A result is measured when it comes into view (or near it), not when it's drawn: a
// long session has thousands, and measuring one lays the page out. The ones that came
// into view together are measured together, then marked together.
const foldWatch = new IntersectionObserver(
  (entries) => {
    const box = el('messages')
    const nearEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 120
    const rows = entries.filter((e) => e.isIntersecting).map((e) => e.target)
    for (const row of rows) foldWatch.unobserve(row)
    const marks = rows.map(measureFold)
    rows.forEach((row, i) => markFold(row, marks[i]))
    if (rows.length && nearEnd) scrollToEnd()
  },
  { root: el('messages'), rootMargin: '800px 0px' },
)

// Every result on the page is watched again: after rows are added, or when the width
// or the look has changed what's cut
function refoldSoon() {
  clearTimeout(app.refoldTimer)
  app.refoldTimer = setTimeout(() => {
    for (const row of el('messages').querySelectorAll('.tool-row')) {
      foldWatch.unobserve(row)
      foldWatch.observe(row)
    }
  }, 50)
}

window.addEventListener('resize', refoldSoon)

// A prompt's "[Attachment <id>: …]" notes, drawn as the photos they stand for; and its
// "[Attached file: …]" notes, each drawn as the file it says is on the session's computer
const ATTACHMENT_NOTE = /\n*\[Attachment ([a-f0-9]{16}): ([^\]]*)\]/g
// (where it is, is written as JSON writes a string: a name may have a bracket in it, or a full stop after one)
const FILE_NOTE = /\n*\[Attached file: ("(?:[^"\\\n]|\\.)*") \(([^()\n]*)\)\. The user sent it from the ManyClaws page, and it is on this computer at that path: read it there\.\]/g
const withoutNotes = (text, photo = '', file = '') => text.replace(ATTACHMENT_NOTE, photo).replace(FILE_NOTE, file)

function withThumbnails(text) {
  const out = []
  let last = 0
  const notes = [...[...text.matchAll(ATTACHMENT_NOTE)].map((m) => ({ m, photo: true })), ...[...text.matchAll(FILE_NOTE)].map((m) => ({ m }))].sort((a, b) => a.m.index - b.m.index)
  for (const { m, photo } of notes) {
    if (m.index > last) out.push(text.slice(last, m.index))
    // A photo is opened here, and shown from what was opened (it has no address of its own to open in a tab)
    out.push(photo ? sealedPhoto('/api/attachments/' + m[1], m[2].replace(/ \(image\/[^)]*\)\. Call the view_attachment tool .*$/, '')) : sentFile(m[1], m[2]) ?? m[0])
    last = m.index + m[0].length
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}

// A file that went with a reply, in the chat: its name, and a click opens it from the computer it was put on
// (`written`: where it is as its note has it, a string as JSON writes one; null where that is not one)
function sentFile(written, size) {
  let where = null
  try {
    where = JSON.parse(written)
  } catch {}
  if (typeof where !== 'string' || !where) return null
  return h('a', { class: 'sent-file', role: 'link', tabindex: 0, 'data-file': where, title: where }, h('span', { class: 'sent-file-name' }, lastPart(where)), size && h('span', { class: 'sent-file-size' }, size))
}

function sealedPhoto(src, name) {
  const img = thumb(name)
  fetch(src)
    .then((r) => r.arrayBuffer())
    .then(async (bytes) => {
      const plain = app.key && (await vault.openBytes(new Uint8Array(bytes), app.key))
      if (!plain) return void (img.alt = '🔒 photo (encrypted)')
      img.src = `data:${imageType(plain)};base64,` + b64(plain)
    })
    .catch(() => {})
  return img
}

// A photo in the chat, drawn small: a click on it (or Enter) shows it in the box a file opens in, as big as it was sent
const thumb = (name, src) => h('img', { class: 'thumb', alt: name || 'photo', src, role: 'button', tabindex: 0 })

// An image's type, from its first bytes
const imageType = (b) => (b[0] === 0xff && b[1] === 0xd8 ? 'image/jpeg' : b[0] === 0x47 && b[1] === 0x49 ? 'image/gif' : b[8] === 0x57 && b[9] === 0x45 ? 'image/webp' : 'image/png')

// Bytes as base64, the standard kind a data: address and the server take
function b64(bytes) {
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(s)
}

// A prompt has arrived in the chat: the reply waiting to be seen there, which it is, waits
// no longer. Replies sent while Claude was at work can arrive together, as one prompt
// with a line or more for each: then each of them is in it, in the order they were sent.
function clearPending(text) {
  const bare = withoutNotes(text).trim()
  const typed = (p) => p.text.trim() || p.said || 'See the attached photo.'
  // (one too long for the session to report whole arrives cut short)
  const same = (p) => typed(p) === text.trim() || typed(p) === bare || (typed(p).length > 4000 && bare.startsWith(typed(p).slice(0, 4000)))
  let arrived = app.pending.filter(same).slice(0, 1)
  if (!arrived.length) {
    let from = 0
    for (const p of app.pending) {
      const at = wholeLines(bare, typed(p), from)
      if (at < 0) continue
      arrived.push(p)
      from = at + typed(p).length
    }
  }
  for (const p of arrived) p.node.remove()
  app.pending = app.pending.filter((p) => !arrived.includes(p))
}

// Where `part` is in `text` as whole lines of it, at or after `from`; -1 if nowhere
function wholeLines(text, part, from = 0) {
  for (let at = text.indexOf(part, from); at >= 0; at = text.indexOf(part, at + 1)) {
    const end = at + part.length
    if ((at === 0 || text[at - 1] === '\n') && (end === text.length || text[end] === '\n')) return at
  }
  return -1
}

function scrollToEnd() {
  const box = el('messages')
  box.scrollTop = box.scrollHeight
}

// Markdown for Claude's replies, as far as Claude Code draws it: headings, lists,
// tables, quotes, rules and code blocks, with inline code, bold, italics and links.
// Text is escaped before any tag is added, so only the tags written here appear.
const FENCE = /^(\s*)(`{3,}|~{3,})(.*)$/
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/
const HEADING = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/
const RULE = /^ {0,3}([-*_])( *\1){2,} *$/
const QUOTE = /^ {0,3}> ?/
const TABLE_RULE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)+\|?\s*$|^\s*\|\s*:?-+:?\s*\|\s*$/

const indentOf = (line) => /^\s*/.exec(line)[0].replace(/\t/g, '    ').length

function markdown(src) {
  return blocks(src.replace(/\r\n?/g, '\n').replace(/\u0000/g, '').split('\n'))
}

function blocks(lines) {
  let html = ''
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim()) {
      i++
    } else if (FENCE.test(line)) {
      const [code, next] = fenced(lines, i)
      html += code
      i = next
    } else if (HEADING.test(line)) {
      const [, marks, text] = HEADING.exec(line)
      html += `<h${marks.length}>${inline(text)}</h${marks.length}>`
      i++
    } else if (RULE.test(line)) {
      html += '<hr>'
      i++
    } else if (QUOTE.test(line)) {
      const quoted = []
      while (i < lines.length && QUOTE.test(lines[i])) quoted.push(lines[i++].replace(QUOTE, ''))
      html += '<blockquote>' + blocks(quoted) + '</blockquote>'
    } else if (line.includes('|') && TABLE_RULE.test(lines[i + 1] ?? '')) {
      const [table, next] = tabled(lines, i)
      html += table
      i = next
    } else if (ITEM.test(line)) {
      const [list, next] = listed(lines, i, indentOf(line))
      html += list
      i = next
    } else {
      const para = [line]
      i++
      while (i < lines.length && lines[i].trim() && !startsBlock(lines, i)) para.push(lines[i++])
      html += '<p>' + inline(para.join('\n')) + '</p>'
    }
  }
  return html
}

function startsBlock(lines, i) {
  const line = lines[i]
  return FENCE.test(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line) || ITEM.test(line) || (line.includes('|') && TABLE_RULE.test(lines[i + 1] ?? ''))
}

// A code block; one still being written has no closing fence yet. With it is the button that copies what is in it
// (copyBlock), before it so that where the block has no box of its own the first line can make room for it
function fenced(lines, i) {
  const [, indent, marks] = FENCE.exec(lines[i])
  const close = new RegExp('^\\s*' + marks[0] + '{' + marks.length + ',}\\s*$')
  const body = []
  i++
  while (i < lines.length && !close.test(lines[i])) body.push(lines[i++])
  const cut = new RegExp('^\\s{0,' + indent.length + '}')
  const copy = `<button type="button" class="code-copy" title="Copy" aria-label="Copy"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="${ICONS.copy}"/><path d="${ICONS.copied}"/></svg></button>`
  return ['<div class="code-block">' + copy + '<pre><code>' + escape(body.map((l) => l.replace(cut, '')).join('\n')) + '</code></pre></div>', i + 1]
}

// A code block's button puts what is in the block where it can be pasted from, as the one VS Code shows at a block's
// corner does, and for a moment is a tick that says so
const saysCopied = new WeakMap() // a button that says it has copied, and the timer that ends its saying so
async function copyBlock(button) {
  await copyText(button.parentNode.querySelector('code').textContent)
  const say = (word) => {
    button.title = word
    button.setAttribute('aria-label', word)
    button.classList.toggle('copied', word === 'Copied')
  }
  say('Copied')
  clearTimeout(saysCopied.get(button))
  saysCopied.set(button, setTimeout(() => say('Copy'), 1500))
}

function tabled(lines, i) {
  const cells = (line) =>
    line
      .trim()
      .replace(/^\||\|$/g, '')
      .split(/(?<!\\)\|/)
      .map((c) => c.trim().replace(/\\\|/g, '|'))
  const head = cells(lines[i])
  const align = cells(lines[i + 1]).map((c) => (/^:-+:$/.test(c) ? ' class="center"' : /-:$/.test(c) ? ' class="right"' : ''))
  let html = '<table><thead><tr>' + head.map((c, n) => `<th${align[n] ?? ''}>${inline(c)}</th>`).join('') + '</tr></thead><tbody>'
  i += 2
  while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
    const row = cells(lines[i++])
    html += '<tr>' + head.map((_, n) => `<td${align[n] ?? ''}>${inline(row[n] ?? '')}</td>`).join('') + '</tr>'
  }
  return [html + '</tbody></table>', i]
}

// A list at one indent: its items, their continuation lines and code blocks, and
// the deeper lists inside them
function listed(lines, i, indent) {
  const ordered = /\d/.test(ITEM.exec(lines[i])[2])
  let html = ordered ? `<ol start="${parseInt(ITEM.exec(lines[i])[2], 10)}">` : '<ul>'
  let open = false
  let text = []
  const flush = () => {
    if (text.length) html += inline(text.join('\n'))
    text = []
  }
  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim()) {
      // A blank line ends the list unless more of it follows
      let j = i
      while (j < lines.length && !lines[j].trim()) j++
      if (j < lines.length && indentOf(lines[j]) >= indent && (ITEM.test(lines[j]) || indentOf(lines[j]) > indent)) {
        if (!ITEM.test(lines[j])) text.push('')
        i = j
        continue
      }
      break
    }
    const item = ITEM.exec(line)
    const depth = indentOf(line)
    if (item && depth < indent) break
    if (item && depth >= indent + 2 && open) {
      flush()
      const [inner, next] = listed(lines, i, depth)
      html += inner
      i = next
    } else if (item) {
      if (/\d/.test(item[2]) !== ordered) break
      flush()
      if (open) html += '</li>'
      open = true
      const task = /^\[([ xX])\]\s+(.*)$/.exec(item[3])
      html += task ? `<li class="task"><input type="checkbox" disabled${task[1] === ' ' ? '' : ' checked'}> ` : '<li>'
      text.push(task ? task[2] : item[3])
      i++
    } else if (FENCE.test(line) && open) {
      flush()
      const [code, next] = fenced(lines, i)
      html += code
      i = next
    } else if (open && !HEADING.test(line) && !RULE.test(line) && (depth > indent || !startsBlock(lines, i))) {
      text.push(line.trim())
      i++
    } else break
  }
  flush()
  return [html + (open ? '</li>' : '') + (ordered ? '</ol>' : '</ul>'), i]
}

function inline(text) {
  // Code spans and links are set aside as they're found, so nothing inside them is
  // formatted again
  const held = []
  const hold = (html) => `\u0000${held.push(html) - 1}\u0000`
  const link = (href, label) => hold(`<a href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>`)
  return escape(text)
    .replace(/(`+)(?!`)([\s\S]*?[^`])\1(?!`)/g, (_, marks, code) => hold('<code>' + code.replace(/^ (.*) $/s, '$1') + '</code>'))
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, href) => link(href, label))
    // Claude's links to files, which open the file from the session's computer (see Files): one with spaces in it is written between < and >
    .replace(/\[([^\]\n]+)\]\(&lt;([^\n]+?)&gt;\)/g, (_, label, target) => hold(fileRef(target, label)))
    .replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (_, label, target) => hold(fileRef(target, label)))
    .replace(/(^|[\s(])(https?:\/\/[^\s<]+)/g, (_, before, url) => {
      // A bare address ends before the quote or punctuation that follows it
      const href = url.replace(/&(quot|#39|lt|gt);[\s\S]*$/, '').replace(/[.,;:!?)\]]+$/, '')
      return before + link(href, href) + url.slice(href.length)
    })
    .replace(/\*\*(?!\s)([^\n]+?)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^\w*])\*(?![\s*])([^*\n]+?)\*(?![\w*])/g, '$1<em>$2</em>')
    .replace(/(^|[^\w_])_(?![\s_])([^_\n]+?)_(?![\w_])/g, '$1<em>$2</em>')
    .replace(/~~(?!\s)([^\n]+?)~~/g, '<del>$1</del>')
    .replace(/\u0000(\d+)\u0000/g, (_, n) => held[n])
    .replace(/\u0000(\d+)\u0000/g, (_, n) => held[n]) // a code span held inside a link's label
}

function escape(s) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
}

// A link that is no web address: to a file where the session runs, which a click opens
// here; or to something else (a heading, an address to write to), which is only shown.
// (`target` and `label` are escaped already)
const isFileLink = (target) => !/^#/.test(target) && !/^(mailto|tel|data|javascript|about|blob):/i.test(target) && (!/^[a-z][a-z0-9+.-]*:\/\//i.test(target) || /^(file|vscode|vscode-insiders|cursor|windsurf):\/\//i.test(target))
const fileRef = (target, label) => (isFileLink(target) ? `<a class="ref" role="link" tabindex="0" data-file="${target}" title="${target}">${label}</a>` : `<span class="ref" title="${target}">${label}</span>`)

// ---- Files: a link in the chat to a file where the session runs opens the file here.
// Claude writes such a link as it would for an editor beside it ([app.js](server/app.js#L42)),
// and a tool's row names the file it was given. The page asks the computer's agent for the
// file on an order: so it is one of this account's own devices that asks, and nobody
// between. The agent works out which file is meant (a link is often short of the whole
// path), and sends it sealed with the account's key, in pieces. It is opened here and
// shown: text with its lines numbered and the one the link points at marked, a picture
// as a picture, a folder as what is in it. The server passes it on and keeps none of it.

const FILE_LINES = 20_000 // the most lines of a file that are drawn
const FILE_RENDERED = 400_000 // the longest Markdown that is drawn as a document
const FILE_EDITED = 2_000_000 // the longest text that is changed here
const FILE_PART = 2 * 1024 * 1024 // a file goes to a computer in pieces of this many sealed bytes, as one comes from it
const FILE_MOST = 16 * 1024 * 1024 // and the largest a computer takes, which is the largest it sends
const fileBox = { seq: 0, urls: [], shown: null, editing: null } // which asking the box shows the answer to, the addresses made here for what it shows, what that is, and what is being changed of it

const lastPart = (p) => String(p).replace(/[#?].*$/, '').split(/[\\/]/).filter(Boolean).pop() || String(p)
// The name of the file a link names, as the link writes it: with its spaces, where it has them written %20
const linkName = (target) => {
  const name = lastPart(target)
  try {
    return decodeURIComponent(name)
  } catch {
    return name
  }
}
const fileSize = (n) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(n < 10_240 ? 1 : 0)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`)
const sentence = (text) => (text ? text[0].toUpperCase() + text.slice(1) + (/[.?!]$/.test(text) ? '' : '.') : '')

// Where the chat that is showing runs: its computer, and its folder there
function fileHome() {
  if (app.past) return { mid: app.past.mid, sid: app.past.sid, cwd: app.past.session?.cwd ?? '', host: '' }
  const s = app.sessions.get(app.current)
  return s ? { mid: s.machine, sid: s.id, cwd: s.cwd ?? '', host: s.label || s.host || '' } : null
}

// The files the chat's tools were given: a link that says less than a whole path more likely means one of these
const filesNear = () => [...new Set([...el('messages').querySelectorAll('.tool-arg[data-file]')].map((n) => n.dataset.file))].slice(-200)

document.addEventListener('click', (ev) => {
  if (ev.target.matches?.('.thumb[src]')) return void openPhoto(ev.target)
  const copy = ev.target.closest?.('.code-copy')
  if (copy) return void copyBlock(copy)
  const link = ev.target.closest?.('[data-file]')
  if (!link) return
  ev.preventDefault()
  // (a link in a document that is showing is from that document's folder)
  openFile(link.dataset.file, { from: link.closest('.file-md') ? fileBox.shown?.dir : undefined })
})
document.addEventListener('keydown', (ev) => {
  if (ev.key !== 'Enter' || !ev.target.matches?.('[data-file], .thumb')) return
  ev.preventDefault()
  ev.target.click()
})

function clearFile() {
  for (const url of fileBox.urls) URL.revokeObjectURL(url)
  fileBox.urls = []
  fileBox.shown = null
  fileBox.editing = null
  el('file-body').replaceChildren()
  el('file-where').textContent = ''
  for (const id of ['file-note', 'file-download', 'file-view', 'file-open', 'file-edit', 'file-cancel', 'file-write']) el(id).hidden = true
}

function fileNote(text, { error = false, more = [] } = {}) {
  const note = el('file-note')
  note.hidden = !text
  note.classList.toggle('error', error)
  note.replaceChildren(text, ...more)
}

function closeFile() {
  fileBox.seq++
  if (el('file-box').open) el('file-box').close()
  clearFile()
}
// Shut by its own ways (the ✕, a click beside it, Escape): where a file was changed here and not saved, that is asked first
const fileChanged = () => !!fileBox.editing && fileBox.editing.area.value !== fileBox.editing.was
const fileUnsaved = () => fileChanged() || !!fileBox.editing?.saving
async function leaveFile() {
  const { seq, shown, editing } = fileBox
  // (one on its way to its computer is not waited for by force: but shut now, whether it got there is said nowhere)
  if (editing?.saving) {
    if (!(await ask('Still saving', { says: `${shown.info.name} is on its way to ${machineName(shown.m)}. If you shut this now, you are not told here whether it got there.`, yes: 'Shut anyway', no: 'Wait', danger: true }))) return
  } else if (fileChanged() && !(await ask('Discard what you changed?', { says: `${shown.info.name} is left as it is on ${machineName(shown.m)}.`, yes: 'Discard', no: 'Keep editing', danger: true }))) return
  if (seq === fileBox.seq) closeFile()
}
el('file-close').addEventListener('click', leaveFile)
// (a click beside the box closes it, as Escape does)
el('file-box').addEventListener('click', (ev) => ev.target === el('file-box') && leaveFile())
el('file-box').addEventListener('cancel', (ev) => {
  if (!fileUnsaved()) return
  ev.preventDefault()
  leaveFile()
})
// Escape shuts the box by itself. The browser says so at its next frame, by when the box
// may be open again on another file: what it shows then is left as it is.
el('file-box').addEventListener('close', () => {
  if (el('file-box').open) return
  // (a browser shuts a box at a second Escape whatever the page says to the first: over something typed and not saved,
  // it is opened again as it was, and what was typed is still there to be saved or dropped by choice)
  if (fileUnsaved()) return void el('file-box').showModal()
  closeFile()
})
// (going elsewhere on the page shuts it: but not over something typed and not saved, or on its way, which stays in hand)
window.addEventListener('hashchange', () => !fileUnsaved() && closeFile())

const unb64 = (text) => {
  const raw = atob(text)
  const out = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i)
  return out
}

async function openFile(target, { from } = {}) {
  const seq = ++fileBox.seq
  const home = fileHome()
  clearFile()
  el('file-name').textContent = linkName(target)
  if (!el('file-box').open) el('file-box').showModal()
  const no = (text, more) => fileNote(text, { error: true, more })
  if (!home) return no('The session this link is in is no longer open.')
  if (!app.key) return no('A file comes sealed with your key, which this device does not have: approve it from one of your devices that has it (Account) first.')
  const m = app.machines.get(home.mid)
  if (!m) return no(`Files are opened through the ManyClaws agent, and ${home.host || "this session's computer"} has none connected. `, [h('a', { href: '#/setup' }, 'Set up a computer'), ' has how to install it.'])
  if (!m.online) return no(`${machineName(m)} is not connected, so its files can't be reached.`)
  fileNote(`Fetching from ${machineName(m)}…`)
  const got = await fetchFile(m, { path: target, cwd: from || home.cwd, sid: home.sid, near: filesNear() }, { still: () => seq === fileBox.seq, says: fileNote })
  if (!got) return
  if (got.error) return no(got.error)
  showFile(got.info, got.bytes, { target, home, m })
}

// A file from a computer, asked for on an order (`what`: which file, and where its session runs), fetched in its pieces
// and opened: { info, bytes }, or { error } with why not. `still` says whether it is still wanted (null where it is
// not, with nothing more fetched), and `says` is told how far it has come.
async function fetchFile(m, what, { still = () => true, says = () => {} } = {}) {
  const r = await sendJson(`/api/machines/${m.id}/file`, { order: await orderFor(m.id, 'file', what) })
  if (!still()) return null
  if (!r.ok) return { error: sentence(r.error) }
  const info = r.data.file
  if (!info || typeof info !== 'object') return { error: `What ${machineName(m)} sent could not be opened with the key this device has: the two have different keys. Connect it again, with the code its plugin shows.` }
  const pieces = [unb64(r.data.data ?? '')]
  for (let part = 1; part < r.data.parts; part++) {
    says(`Fetching from ${machineName(m)}… ${fileSize(pieces.reduce((n, p) => n + p.length, 0))} of ${fileSize(r.data.size)}`)
    const p = await sendJson(`/api/machines/${m.id}/file/part`, { id: await sealFor(r.data.id), part })
    if (!still()) return null
    if (!p.ok) return { error: sentence(p.error) }
    pieces.push(unb64(p.data.data ?? ''))
  }
  const packed = new Uint8Array(pieces.reduce((n, p) => n + p.length, 0))
  pieces.reduce((at, p) => (packed.set(p, at), at + p.length), 0)
  // (opening megabytes takes a moment: what is said meanwhile is drawn first)
  if (packed.length > 1_000_000) {
    says('Opening…')
    await new Promise((done) => setTimeout(done, 30))
    if (!still()) return null
  }
  const bytes = r.data.parts ? await vault.openBytes(packed, app.key) : new Uint8Array(0)
  if (!bytes) return { error: `What ${machineName(m)} sent could not be opened with the key this device has.` }
  return { info, bytes }
}

// A photo in the chat, in the box: from the bytes the page drew it small from, so nothing is
// fetched and no computer is asked. It is shown as a file is, with its name and Download.
function openPhoto(img) {
  const [, data] = /^data:[^,]*;base64,(.*)$/.exec(img.src) ?? []
  if (!data) return
  fileBox.seq++
  clearFile()
  const bytes = unb64(data)
  showFile({ kind: 'file', name: img.alt, path: '', size: bytes.length, exact: true }, bytes, { home: { cwd: '' } })
  if (!el('file-box').open) el('file-box').showModal()
}

// An address in this page for bytes it holds: gone again when the box shows something else
function fileUrl(bytes, type) {
  const url = URL.createObjectURL(new Blob([bytes], { type }))
  fileBox.urls.push(url)
  return url
}

// A file's words, where it is text: null where it is not
const isUtf16 = (b) => (b[0] === 0xff && b[1] === 0xfe) || (b[0] === 0xfe && b[1] === 0xff)
// Whether a text's lines all end the same way: \n throughout, or \r\n throughout
const endsAlike = (text) => !/\r(?!\n)/.test(text) && !(text.includes('\r\n') && /(^|[^\r])\n/.test(text))
function textOf(b) {
  if (b[0] === 0xff && b[1] === 0xfe) return new TextDecoder('utf-16le').decode(b)
  if (b[0] === 0xfe && b[1] === 0xff) return new TextDecoder('utf-16be').decode(b)
  if (b.subarray(0, 8000).includes(0)) return null
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(b)
  } catch {
    return null
  }
}

// What a file is, from its first bytes (and for what only a name tells, its name): { kind, type, text }
function fileKind(b, name) {
  const is = (at, sig) => [...sig].every((c, i) => b[at + i] === (typeof c === 'string' ? c.charCodeAt(0) : c))
  if (is(0, [0x89, 0x50, 0x4e, 0x47])) return { kind: 'image', type: 'image/png' }
  if (is(0, [0xff, 0xd8, 0xff])) return { kind: 'image', type: 'image/jpeg' }
  if (is(0, 'GIF8')) return { kind: 'image', type: 'image/gif' }
  if (is(0, 'RIFF') && is(8, 'WEBP')) return { kind: 'image', type: 'image/webp' }
  if (is(4, 'ftypavif')) return { kind: 'image', type: 'image/avif' }
  if (is(0, 'BM') && /\.bmp$/i.test(name)) return { kind: 'image', type: 'image/bmp' }
  if (is(0, [0, 0, 1, 0]) && /\.ico$/i.test(name)) return { kind: 'image', type: 'image/x-icon' }
  if (is(0, '%PDF-')) return { kind: 'pdf', type: 'application/pdf' }
  const text = textOf(b)
  if (text === null) return { kind: 'binary' }
  // (a drawing written as text: drawn as a picture, which runs nothing in it, with its words a click away)
  if (/\.svg$/i.test(name) && /<svg[\s>]/i.test(text.slice(0, 4000))) return { kind: 'image', type: 'image/svg+xml', text }
  return { kind: 'text', text, document: /\.(md|markdown|mdx)$/i.test(name) && text.length <= FILE_RENDERED }
}

function showFile(info, bytes, { target, home, m }) {
  const sep = info.sep === '\\' ? '\\' : '/'
  const dir = info.kind === 'dir' ? info.path : info.path.slice(0, Math.max(0, info.path.length - String(info.name).length - 1)) || sep
  fileBox.shown = { info, dir, bytes, target, home, m }
  fileBox.editing = null
  for (const id of ['file-cancel', 'file-write']) el(id).hidden = true
  const inside = home.cwd && info.path.startsWith(home.cwd) && /^[\\/]/.test(info.path.slice(home.cwd.length))
  el('file-name').textContent = info.name || info.path
  el('file-where').textContent = [inside ? info.path.slice(home.cwd.length + 1) : info.path, info.kind === 'dir' ? null : fileSize(info.size), m && machineName(m)].filter(Boolean).join(' · ')
  el('file-where').title = info.path
  // Found by its name, and not where the link said: said, with the other files it could have meant
  const others = (info.others ?? []).map((p) => h('a', { class: 'file-other', role: 'link', tabindex: 0, 'data-file': p }, home.cwd && p.startsWith(home.cwd + sep) ? p.slice(home.cwd.length + 1) : p))
  fileNote(info.exact ? '' : `Nothing is at "${target}". This is the nearest by name${others.length ? ', and it could also mean:' : '.'}`, { more: others })
  const body = el('file-body')
  if (info.kind === 'dir') return void body.replaceChildren(folderList(info, bytes, sep))
  el('file-download').href = fileUrl(bytes, 'application/octet-stream')
  el('file-download').download = info.name || 'file'
  el('file-download').hidden = false
  const is = fileKind(bytes, String(info.name ?? ''))
  // What is text can be changed here and saved back, where its computer takes files (a photo in the chat is from no computer)
  // (in UTF-8, and with its lines ending one way throughout: what is typed here is saved with the endings the file had,
  // and a file that mixes them would come back with every line changed)
  el('file-edit').hidden = !(m?.capabilities?.includes('upload') && is.text !== undefined && bytes.length <= FILE_EDITED && !isUtf16(bytes) && endsAlike(is.text))
  const views = []
  if (is.kind === 'image') views.push(['Picture', () => pictureOf(fileUrl(bytes, is.type), info.name)])
  if (is.kind === 'text' && is.document && !info.line) views.push(['Document', () => documentOf(is.text)])
  if (is.text !== undefined) views.push(['Source', () => textLines(is.text, info)])
  if (is.kind === 'text' && is.document && info.line) views.push(['Document', () => documentOf(is.text)])
  if (is.kind === 'pdf') {
    el('file-open').href = fileUrl(bytes, is.type)
    el('file-open').hidden = false
  }
  if (!views.length) views.push(['', () => h('p', { class: 'file-plain' }, is.kind === 'pdf' ? 'A PDF. Open shows it in a tab of its own, and Download keeps a copy on this device.' : 'This is not a file that can be shown here. Download keeps a copy on this device.')])
  let at = 0
  const draw = () => {
    body.replaceChildren(views[at][1]())
    body.scrollTop = 0
    // (the other way of seeing it, where there are two)
    el('file-view').hidden = views.length < 2
    el('file-view').textContent = views[(at + 1) % views.length][0]
    body.querySelector('.pointed')?.scrollIntoView({ block: 'center' })
  }
  el('file-view').onclick = () => {
    at = (at + 1) % views.length
    draw()
  }
  draw()
}

// ---- A file for a computer: one changed in the box and saved back, one put in a session's
// folder from its head, or one sent with a reply. It is sealed here, whole, and goes on an
// order that says where it is to be written, how long it is and the SHA-256 of what is in
// it: so the computer writes what this device signed for, there and nowhere else, and
// nobody between can put other bytes in its place. Its agent writes only inside the
// folders its owner named, and what a new file was called there comes back sealed.

// Whether the computer a chat runs on takes files (its agent says so of itself), and the chat has a folder there
const putsFiles = (home) => !!home?.cwd && !!app.machines.get(home.mid)?.capabilities?.includes('upload')

// Sends it: { ok, file } with what it was written as ({ path, name, size }), or { ok: false, error }.
// `to` is where: { path, was } for a file that was opened from there (`was`: the SHA-256 of what was read, which is the
// only file it is written over, so that one changed there meanwhile is left as it is), or { name, into, cwd, sid } for
// a new one. The order carries a mark made here for this asking alone, which the computer says back, sealed, with what
// it wrote: an answer to some other asking, kept by whoever passed it on and handed back in this one's place, has
// another mark or none, and is not taken for this file having been written.
const shaOf = async (bytes) => vault.toB64(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)))
async function putFile(m, bytes, to, { onProgress = () => {} } = {}) {
  if (!app.key) return { ok: false, error: NO_KEY_MACHINE }
  if (!m?.online) return { ok: false, error: `${machineName(m)} is not connected, so nothing can be sent to it.` }
  if (bytes.length > FILE_MOST) return { ok: false, error: `It is ${fileSize(bytes.length)}, and the most a computer takes is ${fileSize(FILE_MOST)}.` }
  // (an empty file is nothing to seal: that it is empty is in the order)
  const packed = bytes.length ? await vault.sealBytes(bytes, app.key) : new Uint8Array(0)
  const parts = Math.ceil(packed.length / FILE_PART)
  const piece = (n) => b64(packed.subarray(n * FILE_PART, (n + 1) * FILE_PART))
  const mark = vault.toB64(crypto.getRandomValues(new Uint8Array(12)))
  let r = await sendJson(`/api/machines/${m.id}/file/write`, { order: await orderFor(m.id, 'write', { ...to, size: bytes.length, sha: await shaOf(bytes), parts, ask: mark }), data: piece(0) })
  const id = r.ok ? r.data.id : null
  for (let part = 1; r.ok && !r.data.file && part < parts; part++) {
    onProgress(part / parts)
    r = await sendJson(`/api/machines/${m.id}/file/write/part`, { id: await sealFor(id), part, data: piece(part) })
  }
  if (!r.ok) return { ok: false, error: sentence(r.error) }
  const file = r.data.file
  if (!file || typeof file !== 'object' || typeof file.path !== 'string') return { ok: false, error: `What ${machineName(m)} answered could not be opened with the key this device has.` }
  if (file.ask !== mark) return { ok: false, error: `What came back from ${machineName(m)} is not its answer to this, so the file is not known to be written there: open it again to see.` }
  return { ok: true, file }
}

// A text file, changed in the box. What is typed is the file's own text: a file whose
// lines end the way Windows ends them is saved with them so, and one that begins with
// the mark some editors put before UTF-8 keeps it.
function editFile() {
  const { info, bytes } = fileBox.shown ?? {}
  const text = bytes && textOf(bytes)
  if (typeof text !== 'string') return
  const area = h('textarea', { class: 'file-edit', spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', autocorrect: 'off', 'aria-label': 'What is in ' + info.name })
  area.value = text
  fileBox.editing = { area, was: area.value, crlf: /\r\n/.test(text) && !/(^|[^\r])\n/.test(text), bom: bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf, saving: false }
  for (const id of ['file-view', 'file-open', 'file-edit', 'file-download']) el(id).hidden = true
  for (const id of ['file-cancel', 'file-write']) el(id).hidden = el(id).disabled = false
  fileNote('')
  el('file-body').replaceChildren(area)
  // (where the link pointed, if it pointed at a line)
  const at = info.line > 1 ? area.value.split('\n').slice(0, info.line - 1).join('\n').length + 1 : 0
  area.focus()
  area.setSelectionRange(at, at)
  area.addEventListener('keydown', (ev) => {
    if ((ev.metaKey || ev.ctrlKey) && !ev.altKey && ev.key.toLowerCase() === 's') {
      ev.preventDefault()
      saveFile()
    }
  })
}
el('file-edit').addEventListener('click', editFile)

// Back to the file as it was read, with nothing saved
async function cancelEdit() {
  const { shown, editing, seq } = fileBox
  if (!editing || editing.saving) return
  if (fileChanged() && !(await ask('Discard what you changed?', { says: `${shown.info.name} is left as it is on ${machineName(shown.m)}.`, yes: 'Discard', no: 'Keep editing', danger: true }))) return
  if (seq === fileBox.seq && fileBox.editing === editing) showFile(shown.info, shown.bytes, shown)
}
el('file-cancel').addEventListener('click', cancelEdit)

// Saved back to its computer, where it was read from. `over`: over what is there now, where the file has changed there
// since it was opened (Claude may be at work on it): without that, such a file is left as it is and said to have changed.
async function saveFile({ over = false } = {}) {
  const { shown, editing } = fileBox
  if (!editing || editing.saving) return
  const seq = fileBox.seq
  const typed = new TextEncoder().encode(editing.crlf ? editing.area.value.replace(/\n/g, '\r\n') : editing.area.value)
  const bytes = new Uint8Array((editing.bom ? 3 : 0) + typed.length)
  if (editing.bom) bytes.set([0xef, 0xbb, 0xbf])
  bytes.set(typed, bytes.length - typed.length)
  const busy = (on) => {
    editing.saving = on
    editing.area.readOnly = on
    for (const id of ['file-cancel', 'file-write']) el(id).disabled = on
  }
  const still = () => seq === fileBox.seq && fileBox.editing === editing
  busy(true)
  fileNote(`Saving to ${machineName(shown.m)}…`)
  // It is written over one file and no other: the one that was read here, or, said to save over what is there, the one
  // that is there now, which is read again for that. So what is asked here cannot land later over something newer.
  let old = shown.bytes
  if (over) {
    const now = await fetchFile(shown.m, { path: shown.info.path, sid: shown.home?.sid }, { still })
    if (!now) return
    if (now.error || !now.info.exact || now.info.kind !== 'file' || now.info.path !== shown.info.path) {
      busy(false)
      return fileNote(now.error ?? `${shown.info.name} is no longer where it was on ${machineName(shown.m)}, so it was not saved.`, { error: true })
    }
    old = now.bytes
  }
  const r = await putFile(shown.m, bytes, { path: shown.info.path, sid: shown.home?.sid, was: await shaOf(old) })
  if (!still()) return
  busy(false)
  if (!r.ok) {
    const changed = /has changed on this machine since it was opened/.test(r.error)
    return fileNote(changed ? `${shown.info.name} has changed on ${machineName(shown.m)} since you opened it, so it was not saved. Saving over it undoes what changed there.` : r.error, {
      error: true,
      more: changed ? [h('button', { type: 'button', class: 'file-act file-over', onclick: () => saveFile({ over: true }) }, 'Save over it')] : [],
    })
  }
  // (shown again as it is now: what is there is what was typed here)
  showFile({ ...shown.info, size: bytes.length, exact: true, others: [], line: undefined, to: undefined }, bytes, shown)
  fileNote(`Saved to ${machineName(shown.m)}.`)
}
el('file-write').addEventListener('click', () => saveFile())

// A file from this device, put in the open session's folder on its computer: under its own
// name, or beside a file that has that name already. Nothing is said of it to Claude.
el('upload-open').addEventListener('click', () => el('upload-pick').click())
el('upload-pick').addEventListener('change', (ev) => {
  const files = [...ev.target.files]
  ev.target.value = ''
  uploadToFolder(files)
})
async function uploadToFolder(files) {
  const home = fileHome()
  const m = home && app.machines.get(home.mid)
  const button = el('upload-open')
  if (!files.length || !m || button.disabled) return
  const says = button.querySelector('.mark-short')
  const [short, words] = [says.textContent, button.querySelector('.mark-words').textContent]
  const label = (text) => {
    says.textContent = text
    button.querySelector('.mark-words').textContent = text === short ? words : text
  }
  button.disabled = true
  const put = []
  const not = []
  for (const [i, file] of files.entries()) {
    const which = files.length > 1 ? ` ${i + 1} of ${files.length}` : ''
    label(`Uploading${which}…`)
    const bytes = await file.arrayBuffer().then((b) => new Uint8Array(b)).catch(() => null)
    const r = bytes ? await putFile(m, bytes, { name: file.name, into: 'folder', cwd: home.cwd, sid: home.sid }, { onProgress: (f) => label(`Uploading${which}… ${Math.round(f * 100)}%`) }) : { ok: false, error: 'It could not be read on this device.' }
    if (r.ok) put.push(r.file.path)
    else not.push(`${file.name}: ${r.error}`)
  }
  button.disabled = false
  label(short)
  renderStar()
  const title = !put.length ? 'Not uploaded' : put.length === 1 ? `${lastPart(put[0])} is on ${machineName(m)}` : `${put.length} files are on ${machineName(m)}`
  tell(title, [...put, ...(put.length && not.length ? ['Not uploaded:'] : []), ...not])
}

// A picture, fitted to the box's width. One that is wider than that is drawn smaller than
// it is: a click on it shows it at its own size, with the place clicked kept where it was,
// and the box scrolls over the rest; another click fits it again.
function pictureOf(src, name) {
  const img = h('img', { src, alt: name })
  const box = h('div', { class: 'file-picture' }, img)
  const wider = () => img.naturalWidth > img.clientWidth
  // (said again as it is drawn at another size: it may load before the box it is in is laid out, or the window be
  // resized after; and the pointer over it says which, from how it is drawn then)
  const judge = () => box.classList.toggle('grows', wider())
  for (const when of ['load', 'pointerenter']) img.addEventListener(when, judge)
  new ResizeObserver(judge).observe(img)
  img.addEventListener('click', (ev) => {
    const was = img.getBoundingClientRect()
    if (!box.classList.toggle('full', !box.classList.contains('full') && wider())) return
    const now = img.getBoundingClientRect()
    const body = el('file-body')
    body.scrollLeft += now.left + ((ev.clientX - was.left) / was.width) * now.width - ev.clientX
    body.scrollTop += now.top + ((ev.clientY - was.top) / was.height) * now.height - ev.clientY
  })
  return box
}

function documentOf(text) {
  const node = h('div', { class: 'file-md md' })
  node.innerHTML = rendered(text)
  return node
}

// A file's text, a line to a row: numbered, and the lines the link points at marked
function textLines(text, info) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  if (lines.length > 1 && !lines[lines.length - 1]) lines.pop()
  const from = info.line || 0
  const to = Math.max(from, info.to || 0)
  const pre = h('pre', { class: 'file-text' }, ...lines.slice(0, FILE_LINES).map((line, i) => h('span', { class: 'fl' + (i + 1 >= from && i + 1 <= to ? ' pointed' : ''), 'data-n': i + 1 }, line)))
  // (how wide the numbers are: set on the node, since the page's policy takes no style written as an attribute)
  pre.style.setProperty('--digits', String(Math.min(lines.length, FILE_LINES)).length)
  if (lines.length <= FILE_LINES) return pre
  return h('div', null, pre, h('p', { class: 'file-plain' }, `The first ${FILE_LINES.toLocaleString()} of its ${lines.length.toLocaleString()} lines are shown. Download keeps all of it on this device.`))
}

// A folder: what is in it, each a link to it
function folderList(info, bytes, sep) {
  let listing = {}
  try {
    listing = JSON.parse(new TextDecoder().decode(bytes))
  } catch {}
  const under = (name) => (info.path.endsWith(sep) ? info.path : info.path + sep) + name
  const up = info.path.replace(/[\\/]+$/, '').slice(0, Math.max(0, info.path.replace(/[\\/]+$/, '').lastIndexOf(sep)))
  const row = (to, name, size) => h('a', { class: 'file-entry', role: 'link', tabindex: 0, 'data-file': to }, h('span', null, name), size ? h('span', { class: 'file-entry-size' }, size) : null)
  const rows = (listing.entries ?? []).map((e) => row(under(e.name), e.kind === 'dir' ? e.name + sep : e.name, e.kind === 'dir' ? '' : fileSize(e.size)))
  return h(
    'div',
    { class: 'file-list' },
    up && row(up, '..' + sep, ''),
    ...rows,
    !rows.length && h('p', { class: 'file-plain' }, 'Nothing is in this folder.'),
    listing.more ? h('p', { class: 'file-plain' }, `And ${listing.more.toLocaleString()} more.`) : null,
  )
}

// ---- Composer

el('composer').addEventListener('submit', (ev) => {
  ev.preventDefault()
  send()
})

el('input').addEventListener('keydown', (ev) => {
  // Enter sends on a keyboard; on a phone Enter is a new line and the button sends
  if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing && !matchMedia('(pointer: coarse)').matches) {
    ev.preventDefault()
    send()
  }
})
el('input').addEventListener('input', () => {
  autosize()
  keepDraft()
})

// Up, on the box's first line, puts the session's prompt before the one it holds in it, and Down, on its last line, the
// one after; after the last, what was being typed is back (as Claude Code does at a terminal). The caret is put at the
// start going back and at the end going on, so the next press goes on the same way. What is typed over one is a draft
// like any other, and a press after it starts again from the last prompt.
el('input').addEventListener('keydown', (ev) => {
  const step = { ArrowUp: -1, ArrowDown: 1 }[ev.key]
  if (!step || ev.shiftKey || ev.altKey || ev.ctrlKey || ev.metaKey || ev.isComposing) return
  const input = el('input')
  const { value, selectionStart: from, selectionEnd: to } = input
  // (elsewhere in what it holds, or with some of it selected, the keys move in the text)
  if (from !== to || (step < 0 ? value.slice(0, from) : value.slice(to)).includes('\n')) return
  const said = promptsSaid()
  const sid = draftKey()
  const was = app.recall?.sid === sid ? app.recall : { sid, at: said.length, typed: value }
  const at = Math.min(Math.max(was.at + step, 0), said.length)
  if (at === was.at) return
  ev.preventDefault()
  input.value = at === said.length ? was.typed : said[at]
  app.recall = { ...was, at }
  autosize()
  const caret = step < 0 ? 0 : input.value.length
  input.setSelectionRange(caret, caret)
})

// The prompts of the session the chat shows, the oldest first: those it has drawn (and, of one that reports, the one its
// rows begin after, where they begin partway through), then those sent from here that it has not said yet. Each without
// the notes of the photos and files sent with it, and once where the same was sent twice running.
function promptsSaid() {
  const drawn = [...el('messages').querySelectorAll(':scope > .msg.user:not(.pending)')].map((n) => n._prompt)
  const said = []
  for (const text of [app.past ? null : app.promptBefore?.text, ...drawn, ...app.pending.map((p) => p.text)]) {
    const typed = withoutNotes(String(text ?? '')).trim()
    if (typed && typed !== said.at(-1)) said.push(typed)
  }
  return said
}

// ---- Drafts: what's typed and not sent stays with its session on this device, so a
// look at another session, or a reload, doesn't lose it

// A session is one thing whether it's read as it reports or from its transcript
const draftKey = () => app.past?.sid ?? app.current
const DRAFTS_KEPT = 50

// What is typed and not sent is a session's as much as what is sent: it is kept on this
// device sealed with the account's key, or it is not kept. So only where this device has
// the key and is its owner's own; on any other a draft lasts as long as the page is open.
// (anything kept here in the open goes: nothing of a session is left on a device that way)
async function readDrafts() {
  let kept = null
  // (what is on its way to being kept is kept first: read before it, a draft just sent would be back)
  await draftsKept
  try {
    kept = localStorage.getItem('mc.drafts')
    if (kept && !sealing?.isSealed(kept)) localStorage.removeItem('mc.drafts')
  } catch {}
  const read = app.key && sealing?.isSealed(kept) ? await vault.open(kept, app.key, null) : null
  // (what was typed while they were being read stays)
  app.drafts = { ...(read && typeof read === 'object' ? read : {}), ...app.drafts }
}
let draftsKept = Promise.resolve()
function saveDrafts() {
  const held = app.key
  // (one after another, so that the last thing typed is the last thing kept)
  draftsKept = draftsKept.then(async () => {
    try {
      if (held?.own) localStorage.setItem('mc.drafts', await vault.seal(app.drafts, held))
      else localStorage.removeItem('mc.drafts')
    } catch {}
  })
}

function keepDraft() {
  // (what the box holds now is what was typed: a prompt gone back to with Up is not held any more)
  app.recall = null
  const key = draftKey()
  if (!key) return
  const text = el('input').value
  if (text.trim()) app.drafts[key] = { text: text.slice(0, 20_000), at: Date.now() }
  else delete app.drafts[key]
  // The oldest make room
  const keys = Object.keys(app.drafts)
  for (const k of keys.sort((a, b) => app.drafts[a].at - app.drafts[b].at).slice(0, Math.max(0, keys.length - DRAFTS_KEPT))) delete app.drafts[k]
  saveDrafts()
}

function showDraft() {
  app.recall = null
  el('input').value = app.drafts[draftKey()]?.text ?? ''
  autosize()
}

function autosize() {
  const input = el('input')
  input.style.height = 'auto'
  // Hidden, it has no size to measure: the stylesheet's one line stands
  if (input.scrollHeight) input.style.height = input.scrollHeight + 'px'
}

async function send() {
  if (app.past) {
    const reply = el('input').value.trim()
    return reply || app.uploading || app.attachments.some((a) => a.sid === app.past.sid) ? resumePast(reply) : undefined
  }
  const sid = app.current
  const text = el('input').value.trim()
  if (!sid || (!text && !app.attachments.length && !app.uploading)) return
  buzz()
  const s = app.sessions.get(sid)
  // /model or /effort on its own opens the picker for it, as it does in a terminal
  const picker = /^\/(model|effort)$/.exec(text)
  if (picker && canSetOptions(s)) {
    el('input').value = ''
    autosize()
    keepDraft()
    return openFootMenu(picker[1] === 'model' ? 'model' : chatView() === 'terminal' ? 'effort' : 'modes')
  }
  // One that has exited is started again on its machine by this reply, in the mode picked beside the box
  const m = s?.ended ? app.machines.get(s.machine) : null
  const mode = m ? resumeMode(m, s) : undefined
  const quiet = quietHosted(s)
  const waiting = m ? `starting on ${machineName(m)}…` : quiet ? `starting it again on ${machineName(app.machines.get(s.machine))}…` : s?.online ? 'sending…' : 'waiting for the session to reconnect…'
  const node = userNode([text], { note: app.uploading ? (app.attachments.some((p) => p.sid === sid && p.file && !p.id) ? 'uploading the file…' : 'uploading the photo…') : waiting, pending: true })
  const entry = { text, node }
  app.pending.push(entry)
  tail()
  scrollToEnd()
  el('input').value = ''
  autosize()
  keepDraft()
  // Photos and files still on their way up go with this reply
  await app.uploads
  const ready = app.attachments.filter((p) => p.sid === sid && p.id)
  app.attachments = app.attachments.filter((p) => !ready.includes(p))
  const photos = ready.filter((p) => !p.file)
  const files = ready.filter((p) => p.file)
  renderChips()
  node.querySelector('.bubble').append(...photos.map((p) => thumb(p.name, p.url)), ...files.map((p) => sentFile(JSON.stringify(p.path), fileSize(p.size))))
  node.querySelector('.from').textContent = waiting
  if (!text && !ready.length) {
    // The only photo or file failed to upload: there's nothing left to send
    node.remove()
    app.pending = app.pending.filter((p) => p !== entry)
    return
  }
  // (the reply is signed here, with its photos' notes and where its files were put: what is typed here goes nowhere in
  // the open, and where this device cannot sign it, it is not sent)
  entry.said = !files.length ? 'See the attached photo.' : photos.length || files.length > 1 ? 'See what is attached.' : 'See the attached file.'
  const plain = [text || entry.said, ...photos.map(photoNote), ...files.map(fileNoteOf)].join('\n\n').trim()
  const to = app.sessions.get(sid) ?? s
  const order = await promptOrder(sid, to?.machine, !!(to?.ended || to?.hosted), { text: plain, mode, ...(quiet && quietHosted(to) ? { restart: true } : {}) })
  if (!order) {
    node.querySelector('.from').textContent = 'not sent: ' + (blockedFor(sid) || NO_KEY)
    return
  }
  // (one that ended with nothing said is, to the server, a session still to be heard from, and a reply to it would wait
  // there for a plugin that is gone: it goes to its computer the way a reply to a session read from that computer
  // does, which asks the server nothing of the session)
  const restart = to?.unsaid && to.machine ? `/api/machines/${to.machine}/sessions/${encodeURIComponent(sid)}/resume` : null
  const r = await fetch(restart ?? '/api/sessions/' + encodeURIComponent(sid) + '/prompt', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    // (its computer runs what the order says, and nothing goes beside it but which photos are its own; and, for a session
    // that has exited, which machine is to start it again: the server may not know where it ran. If the session's own
    // plugin could not take it, it says so in the chat; if its machine's agent could not, the answer here says why.)
    body: JSON.stringify({ attachments: photos.map((p) => p.id), order, ...(to?.ended && to.machine ? { machine: to.machine } : {}) }),
  })
  if (r.status === 401) return showLogin()
  const data = await r.json().catch(() => ({}))
  if (restart && r.ok) data.resumed = true
  if (!r.ok) {
    node.querySelector('.from').textContent = 'not sent: ' + (data.error ?? r.status)
    if (!m) return
    // Not started: it isn't on its way, and what was typed goes back where it can be sent again
    app.pending = app.pending.filter((p) => p !== entry)
    if (app.current === sid && !el('input').value) {
      el('input').value = text
      autosize()
      keepDraft()
    }
    return
  }
  // In the session's hands (or the server's, for one that's away), it waits there to be taken up
  if (!data.resumed && app.pending.includes(entry)) node.querySelector('.from').textContent = app.sessions.get(sid)?.online ? 'sent: waiting for Claude to take it up…' : waiting
  // Started again, it takes a moment to report. If it never does (the ManyClaws mod
  // isn't loaded there), its transcript on the machine is the way to follow it.
  if (data.resumed) {
    setTimeout(() => {
      if (app.current === sid && app.sessions.get(sid)?.ended && app.pending.includes(entry)) location.hash = `#/m/${m.id}/${encodeURIComponent(sid)}`
    }, 40_000)
  }
}

// ---- Photos: picked, pasted or dropped; shrunk, shown, uploaded, then sent with the reply

el('attach').addEventListener('click', () => el('file').click())
el('file').addEventListener('change', (ev) => {
  attachFiles(ev.target.files)
  ev.target.value = ''
})

// A screenshot or a copied image, pasted anywhere in the chat
document.addEventListener('paste', (ev) => {
  const target = ev.target
  const elsewhere = target instanceof HTMLElement && target !== el('input') && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
  if (!canAttach() || elsewhere || !ev.clipboardData) return
  const images = imageFiles(ev.clipboardData)
  if (!images.length || isTextCopy(ev.clipboardData)) return
  ev.preventDefault()
  attachFiles(images)
  el('input').focus()
})

// Any file, picked beside the photos' button: put on the session's computer, where the reply says it is
el('attach-file').addEventListener('click', () => el('file-any').click())
el('file-any').addEventListener('change', (ev) => {
  attachAny([...ev.target.files])
  ev.target.value = ''
})

// Files dragged onto the chat: an image goes as a photo, and anything else as a file, where the session's computer takes them
el('chat').addEventListener('dragover', (ev) => {
  if (!canAttach() || !ev.dataTransfer?.types.includes('Files')) return
  ev.preventDefault()
  ev.dataTransfer.dropEffect = 'copy'
  el('composer').classList.add('dropping')
})
el('chat').addEventListener('dragleave', (ev) => {
  if (!el('chat').contains(ev.relatedTarget)) el('composer').classList.remove('dropping')
})
el('chat').addEventListener('drop', (ev) => {
  el('composer').classList.remove('dropping')
  if (!canAttach() || !ev.dataTransfer?.types.includes('Files')) return
  ev.preventDefault()
  attachFiles(imageFiles(ev.dataTransfer))
  if (!el('attach-file').hidden) attachAny([...ev.dataTransfer.files].filter((f) => !f.type.startsWith('image/')))
})

function canAttach() {
  return !!composerSid() && !el('chat').hidden && !el('composer').hidden
}
// The session the reply box is for: one that reports, or one asleep on its computer, which a reply wakes
const composerSid = () => app.current ?? app.past?.sid ?? null

function imageFiles(data) {
  const files = [...(data.files ?? [])]
  // Some browsers list a pasted image only among the clipboard's items
  if (!files.length) {
    for (const item of data.items ?? []) {
      const file = item.kind === 'file' ? item.getAsFile() : null
      if (file) files.push(file)
    }
  }
  return files.filter((f) => f.type.startsWith('image/'))
}

// Text copied from a spreadsheet or a document comes with a picture of itself.
// That paste is the text; a copied image (no text, or web markup with an <img>) is the image.
function isTextCopy(data) {
  const html = data.getData('text/html')
  return !!data.getData('text/plain').trim() && (data.types.includes('text/rtf') || (!!html && !/<img\b/i.test(html)))
}

function attachFiles(files) {
  const sid = composerSid()
  for (const file of [...files].filter((f) => f.type.startsWith('image/'))) {
    app.uploading++
    // One at a time, so the photos keep the order they were added in
    app.uploads = app.uploads.then(() => upload(sid, file))
  }
}

// A file of any kind, for Claude: put among the uploads of the session's folder on its computer as it is picked, and
// sent with the next reply, which says where it is
function attachAny(files) {
  const sid = app.current
  for (const file of files) {
    app.uploading++
    app.uploads = app.uploads.then(() => uploadFile(sid, file))
  }
}
async function uploadFile(sid, file) {
  const entry = { sid, file: true, id: null, name: file.name || 'file', size: file.size, path: '', sent: 0 }
  try {
    const s = app.sessions.get(sid)
    const m = s && app.machines.get(s.machine)
    if (!putsFiles({ mid: s?.machine, cwd: s?.cwd })) throw new Error("this session's computer takes no files")
    if (app.current === sid) {
      app.attachments.push(entry)
      renderChips()
    }
    const bytes = new Uint8Array(await file.arrayBuffer().catch(() => Promise.reject(new Error('it could not be read on this device'))))
    const r = await putFile(m, bytes, { name: entry.name, into: 'uploads', cwd: s.cwd, sid }, { onProgress: (f) => ((entry.sent = f), renderChips()) })
    if (!r.ok) throw new Error(r.error)
    Object.assign(entry, { id: r.file.path, path: r.file.path, name: r.file.name, size: r.file.size })
  } catch (err) {
    app.attachments = app.attachments.filter((p) => p !== entry)
    tell('Could not attach ' + entry.name, sentence(String(err.message ?? err)))
  } finally {
    app.uploading--
    renderChips()
  }
}

// What a reply says of a photo, for Claude to fetch it by; and of a file, which is where it says
const fileNoteOf = (p) => `[Attached file: ${JSON.stringify(p.path)} (${fileSize(p.size)}). The user sent it from the ManyClaws page, and it is on this computer at that path: read it there.]`
const photoNote = (p) => `[Attachment ${p.id}: ${p.name} (${p.type}). Call the view_attachment tool with id "${p.id}" to see it.]`

async function upload(sid, file) {
  const entry = { sid, id: null, name: file.name || 'photo', url: '', type: '' }
  try {
    const { blob, type } = await shrink(file)
    entry.type = type
    const data = await toBase64(blob)
    // A photo goes sealed: only this page and the session's computer open it
    if (!app.key) throw new Error(NO_KEY)
    const sent = b64(await vault.sealBytes(new Uint8Array(await blob.arrayBuffer()), app.key))
    // Shown while it uploads. A data: address, which the page's security policy allows for images
    entry.url = `data:${type};base64,${data}`
    if (composerSid() === sid) {
      app.attachments.push(entry)
      renderChips()
    }
    const r = await fetch('/api/sessions/' + encodeURIComponent(sid) + '/attachments', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // (its bytes and no more: what it is called and what kind of picture it is are in the note that goes with the reply, in the order)
      body: JSON.stringify({ data: sent }),
    })
    const meta = await r.json()
    if (!r.ok) throw new Error(meta.error ?? r.status)
    entry.id = meta.id
  } catch (err) {
    app.attachments = app.attachments.filter((p) => p !== entry)
    tell('Could not attach ' + entry.name, sentence(String(err.message ?? err)))
  } finally {
    app.uploading--
    renderChips()
  }
}

// Big photos are scaled to 1568 px on the long side, where Claude reads them at full
// detail, and sent as JPEG. A small PNG, GIF, WebP or JPEG file goes as it is, unless
// it's wider or taller than MAX_SIDE: a long conversation takes no image bigger than
// that (a screenshot of a wide window is a small file with a great many pixels across),
// so it's scaled to fit, and a PNG stays one, for the sharpness of its text.
const MAX_SIDE = 2000
async function shrink(file) {
  const small = file.size < 1_000_000 && ['image/png', 'image/gif', 'image/webp', 'image/jpeg'].includes(file.type)
  const bitmap = await createImageBitmap(file).catch((err) => (small ? null : Promise.reject(err)))
  if (small && (!bitmap || Math.max(bitmap.width, bitmap.height) <= MAX_SIDE)) return { blob: file, type: file.type }
  const scale = Math.min(1, (small ? MAX_SIDE : 1568) / Math.max(bitmap.width, bitmap.height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(bitmap.width * scale)
  canvas.height = Math.round(bitmap.height * scale)
  canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height)
  const as = (type) => new Promise((resolve) => canvas.toBlob(resolve, type, 0.85))
  const png = small && file.type === 'image/png' ? await as('image/png') : null
  if (png && png.size < 4_000_000) return { blob: png, type: 'image/png' }
  return { blob: await as('image/jpeg'), type: 'image/jpeg' }
}

function toBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).split(',')[1])
    reader.onerror = reject
    reader.readAsDataURL(blob)
  })
}

function renderChips() {
  const box = el('chips')
  const mine = app.attachments.filter((p) => p.sid === composerSid())
  box.hidden = !mine.length
  box.replaceChildren(
    ...mine.map((p) =>
      h(
        'div',
        { class: (p.file ? 'chip-photo chip-file' : 'chip-photo') + (p.id ? '' : ' uploading'), title: p.id ? (p.file ? p.path : p.name) : 'Uploading ' + p.name + '…' },
        p.file ? h('span', { class: 'chip-file-says' }, h('span', { class: 'chip-file-name' }, p.name), h('span', { class: 'chip-file-size' }, p.id ? fileSize(p.size) : p.sent ? `${Math.round(p.sent * 100)}%` : 'uploading…')) : h('img', { src: p.url, alt: p.name }),
        h(
          'button',
          {
            type: 'button',
            class: 'chip-remove',
            'aria-label': 'Remove',
            onclick: () => {
              app.attachments = app.attachments.filter((x) => x !== p)
              renderChips()
            },
          },
          '×',
        ),
      ),
    ),
  )
  autosize()
}

// ---- Time

function ago(ts) {
  const s = Math.max(0, (Date.now() - ts) / 1000)
  if (s < 60) return 'now'
  if (s < 3600) return Math.floor(s / 60) + 'm'
  if (s < 86400) return Math.floor(s / 3600) + 'h'
  return Math.floor(s / 86400) + 'd'
}

function time(ts) {
  return new Date(ts).toLocaleString()
}

// ---- On a phone: the keyboard, gestures, and what an app on the home screen can do

// A short tap of the motor, where the device has one to tap with
function buzz(ms = 10) {
  try {
    navigator.vibrate?.(ms)
  } catch {}
}

// The keyboard covers the bottom of the page without making it any shorter (iOS). The
// app is made as tall as what's left to see, so the reply box sits on the keyboard.
if (window.visualViewport) {
  const fit = () => {
    const covered = visualViewport.scale === 1 && innerHeight - visualViewport.height > 80
    const box = el('messages')
    const nearEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 120
    if (covered) document.documentElement.style.setProperty('--app-height', visualViewport.height + 'px')
    else document.documentElement.style.removeProperty('--app-height')
    document.documentElement.classList.toggle('keyboard-up', covered)
    // The browser scrolls the page up to show what's being typed in; the app has already made room
    if (covered) scrollTo(0, 0)
    if (nearEnd) scrollToEnd()
  }
  visualViewport.addEventListener('resize', fit)
  visualViewport.addEventListener('scroll', fit)
}

// Turned on its side, or a window made narrow: the header is worded for the layout it's in
matchMedia('(max-width: 760px)').addEventListener('change', () => {
  if (app.current) renderHeader()
  if (app.past) renderPastHeader()
})

// What's kept out of the way on a phone: where prompts are answered, the look, Exit and Remove
el('more').addEventListener('click', () => {
  const open = el('more').closest('.chat-head').classList.toggle('more-open')
  el('more').setAttribute('aria-expanded', String(open))
  // (asked for while a reply is typed, they have the screen: the keyboard goes down, which on a phone leaves them no room)
  if (open && document.activeElement === el('input')) el('input').blur()
})
// and put away again at a tap in the reply box: what the keyboard leaves of the screen is the chat's and the reply's
el('input').addEventListener('focus', () => {
  el('more').closest('.chat-head').classList.remove('more-open')
  el('more').setAttribute('aria-expanded', 'false')
})

// Back to the latest, offered once the chat has been scrolled well away from it; in one opened in the middle with rows
// after what is read of it, it reads them, to the end
const laterLeft = () => !!app.past?.loaded && app.past.to < app.past.total
function showLatest() {
  const box = el('messages')
  const away = box.scrollHeight - box.scrollTop - box.clientHeight
  el('latest').hidden = away < 600
  if (away < 120) el('latest').classList.remove('fresh')
}
el('messages').addEventListener(
  'scroll',
  () => {
    showLatest()
    pinSoon()
  },
  { passive: true },
)

// ---- The prompt in sight: the rows at the top of the chat answer some prompt, and while
// they're scrolled through it stays above them, as the extension keeps it. It's the last
// prompt that has gone off the top; or, when the rows drawn start partway through a long
// turn, the one the server said came before them. A prompt still showing at the top
// needs no second copy.
function pinNow() {
  const box = el('messages')
  const bar = el('pinned')
  const top = box.getBoundingClientRect().top
  const prompts = box.querySelectorAll(':scope > .msg.user:not(.pending)')
  let text = app.current || app.past ? (app.promptBefore?.text ?? null) : null
  for (let i = prompts.length - 1; i >= 0; i--) {
    const r = prompts[i].getBoundingClientRect()
    if (r.top >= top - 2) continue
    text = r.bottom > top + 12 ? null : (prompts[i]._prompt ?? prompts[i].querySelector('.bubble')?.textContent ?? null)
    break
  }
  // (nothing above the first row to belong to: a chat that isn't a window onto a longer one, at its top)
  if (text !== null) text = withoutNotes(text, ' [photo]', ' [file]').trim()
  bar.hidden = !text
  if (!text || bar.dataset.text === text) return
  bar.dataset.text = text
  bar.classList.remove('open')
  bar.firstElementChild.textContent = text
}
let pinFrame = 0
function pinSoon() {
  if (pinFrame) return
  pinFrame = requestAnimationFrame(() => {
    pinFrame = 0
    pinNow()
  })
}
el('pinned').addEventListener('click', () => el('pinned').classList.toggle('open'))
// (and the chat keeps room for it, as tall as it is drawn, so that what is under the chat, a question or the reply box,
// is never drawn under it where there is little room: deon, 2026-11-01, of a long question on a phone, "the scroll
// limit isn't accounting for the header ... don't remove the header")
new ResizeObserver(() => el('pinned').parentElement.style.setProperty('--pin-room', el('pinned').hidden ? '0px' : el('pinned').offsetHeight + 'px')).observe(el('pinned'))
// Rows come and go (a session opened, one put back, earlier ones read, a reply arriving), and the room for them changes
new MutationObserver(pinSoon).observe(el('messages'), { childList: true })
window.addEventListener('resize', pinSoon)
// And rows move without any of that being said: lines wrap again in a new width, a long result folds, a photo arrives.
// So it's looked at again now and then while a chat is showing; it costs a few measurements.
setInterval(() => !document.hidden && (app.current || app.past) && pinSoon(), 600)
el('latest').addEventListener('click', () => {
  el('latest').classList.remove('fresh')
  if (laterLeft()) return void loadLater({ all: true })
  el('messages').scrollTo({ top: el('messages').scrollHeight, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
})

// A tap on the chat's title goes to the top of what's loaded, as a tap on a phone's top bar does
document.querySelector('#chat .chat-title').addEventListener('click', () => {
  if (matchMedia('(pointer: coarse)').matches && !String(getSelection())) el('messages').scrollTo({ top: 0, behavior: 'smooth' })
})

// Dragged to the right, the chat goes back to the list: a phone's own gesture for
// "back", which an app on the home screen doesn't get from a browser
{
  const pane = el('chat-pane')
  const SLOP = 12
  let drag = null // { x, y, at, dx, on }: `on` once it's clearly a drag to the right
  // Something under the finger that scrolls sideways itself takes the drag
  const scrollsSideways = (node) => {
    for (let n = node; n && n !== pane; n = n.parentElement) {
      if (n.scrollWidth > n.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(n).overflowX)) return true
    }
    return false
  }
  const finish = (back) => {
    const done = () => {
      pane.removeEventListener('transitionend', done)
      clearTimeout(timer)
      if (back) location.hash = ''
      document.body.classList.remove('swiping', 'settling')
      pane.style.transform = ''
    }
    document.body.classList.add('settling')
    pane.style.transform = back ? 'translateX(100%)' : 'translateX(0)'
    pane.addEventListener('transitionend', done)
    const timer = setTimeout(done, 260)
  }
  pane.addEventListener(
    'touchstart',
    (ev) => {
      drag = null
      const t = ev.touches[0]
      if (ev.touches.length !== 1 || !phoneLayout() || !document.body.classList.contains('chat-open')) return
      // In a browser the very edge is the browser's own way back
      if (!isStandalone() && t.clientX < 24) return
      if (ev.target.closest('textarea, input, select, .composer') || scrollsSideways(ev.target)) return
      drag = { x: t.clientX, y: t.clientY, at: Date.now(), dx: 0, on: false }
    },
    { passive: true },
  )
  pane.addEventListener(
    'touchmove',
    (ev) => {
      if (!drag) return
      const t = ev.touches[0]
      const dx = t.clientX - drag.x
      const dy = t.clientY - drag.y
      if (!drag.on) {
        // Up or down first is a scroll, and stays one
        if (Math.abs(dy) > SLOP && Math.abs(dy) > Math.abs(dx)) return void (drag = null)
        if (dx < SLOP || Math.abs(dx) < 1.6 * Math.abs(dy)) return
        // The browser has taken the touch for a scroll of its own: it's left to it
        if (!ev.cancelable) return void (drag = null)
        drag.on = true
        document.body.classList.remove('settling')
        document.body.classList.add('swiping')
      }
      if (ev.cancelable) ev.preventDefault()
      drag.dx = Math.max(0, dx)
      pane.style.transform = `translateX(${drag.dx}px)`
    },
    { passive: false },
  )
  const end = () => {
    if (!drag?.on) return void (drag = null)
    const fast = drag.dx / Math.max(1, Date.now() - drag.at) > 0.5 && drag.dx > 40
    const back = drag.dx > Math.min(140, innerWidth * 0.35) || fast
    drag = null
    if (back) buzz()
    finish(back)
  }
  pane.addEventListener('touchend', end)
  pane.addEventListener('touchcancel', end)
}

// Pulled down from its top, the list is read again from the server and its machines
{
  const list = el('session-list')
  const pull = el('pull')
  const READY = 56
  let from = null
  let height = 0
  const show = (h) => {
    height = h
    pull.style.height = h + 'px'
    const ready = h >= READY
    if (ready && !pull.classList.contains('ready')) buzz()
    pull.classList.toggle('ready', ready)
    if (!pull.classList.contains('busy')) pull.querySelector('.pull-text').textContent = ready ? 'Release to refresh' : 'Pull to refresh'
  }
  const refresh = async () => {
    pull.classList.add('busy')
    pull.querySelector('.pull-text').textContent = 'Refreshing…'
    show(40)
    // The stream is opened again: its first word is everything as it stands
    await new Promise((done) => {
      app.onSnapshot = done
      connect()
      setTimeout(done, 5000)
    })
    pull.classList.remove('busy', 'ready')
    show(0)
  }
  list.addEventListener(
    'touchstart',
    (ev) => {
      // (a finger on a favorite's grip is moving the favorite, not pulling the list)
      from = ev.touches.length === 1 && list.scrollTop <= 0 && !pull.classList.contains('busy') && !ev.target.closest('.grip') ? ev.touches[0].clientY : null
    },
    { passive: true },
  )
  list.addEventListener(
    'touchmove',
    (ev) => {
      if (from === null) return
      const pulled = ev.touches[0].clientY - from
      if (pulled <= 0 || list.scrollTop > 0) return void (height && show(0))
      if (ev.cancelable) ev.preventDefault()
      // Half as far as the finger, and no further than is needed to say so
      show(Math.min(84, pulled * 0.5))
    },
    { passive: false },
  )
  const end = () => {
    if (from === null) return
    from = null
    if (height >= READY) refresh()
    else show(0)
  }
  list.addEventListener('touchend', end)
  list.addEventListener('touchcancel', end)
}

// ---- An account's own pages: how to set a computer up, and the account itself

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    // Where the browser keeps the clipboard to itself (an address that isn't https): by selection
    const box = h('textarea', { class: 'offscreen', 'aria-hidden': 'true' })
    box.value = text
    document.body.append(box)
    box.select()
    document.execCommand('copy')
    box.remove()
  }
}

// What a page section holds, in place of what it held (parts that don't apply, written as false, left out)
const fill = (node, ...children) => node.replaceChildren(...children.flat().filter((c) => c !== null && c !== undefined && c !== false))

// Something to paste into a terminal or a file, with a button that copies it
function codeBox(text) {
  const copy = h(
    'button',
    {
      type: 'button',
      class: 'ghost copy',
      onclick: async () => {
        await copyText(text)
        copy.textContent = 'Copied'
        setTimeout(() => (copy.textContent = 'Copy'), 1500)
      },
    },
    'Copy',
  )
  return h('div', { class: 'code-box' }, h('pre', { class: 'code' }, text), copy)
}

// A page of its own takes the chat's place
function leaveChat() {
  clearInterval(pastTimer)
  leaveView()
  app.current = null
  app.past = null
  document.body.classList.add('chat-open')
  el('empty').hidden = true
  el('chat').hidden = true
  renderList()
}

async function openGuide(which) {
  leaveChat()
  if (!(await loadAccount())) return showLogin()
  if (which === 'setup') renderSetup()
  else if (which === 'account/password') renderPassword()
  else if (which === 'account/unopened') renderUnopened()
  else if (which === 'account/upgrade') renderUpgrade()
  else renderAccount()
  if (which !== 'setup') drawSettingsNav()
}

// ---- A computer's own page (#/computer/<machine>), from the gear by its name in the list:
// first what it needs, where it needs something (its plugin or its agent is older than the
// one the server hands out, or its agent is not running), with a line to paste into Claude
// Code there that sees to it; the color its name is shown in wherever a session says which
// computer it is on; a new session on it, asked for as the box over a chat asks for one (a
// project, and New); which plugin and agent it has; and at the foot, where the computer
// has cswap (claude-swap), the Claude accounts Claude Code can be switched between there.
// It is laid out and dressed as the account's page is. A computer with no agent has no
// machine, and a page all the same (#/computer/~<its host's name>), where it needs
// something: what it needs, and which plugin it has.

// What a computer's page is for, said where its name is pointed at
const computerSays = (m) => `The color ${machineName(m)} is shown in, a new session on it${m?.capabilities?.includes('cswap') ? ', and the Claude accounts on it' : ''}`

function closeComputer() {
  clearInterval(swapTimer)
  app.swap = null
  app.computer = null
}

async function openComputer(mid) {
  closeComputer()
  const c = (app.computer = { mid, known: false, said: '', cwd: '', mode: '', name: '', favorite: false, read: false, reading: false, starting: false, error: '', colorError: '' })
  leaveChat()
  renderComputer()
  // (which computers the account has, and what each allows, is known once the stream has said)
  await snapshotSeen
  if (app.computer !== c) return
  c.known = true
  renderComputer()
}

// The color is the account's, kept with the computer on the server: shown here at once,
// and on every page of the account's when the server says so
async function colorComputer(color) {
  const c = app.computer
  const m = app.machines.get(c?.mid)
  if (!m || (m.color ?? '') === color) return
  const was = m.color ?? ''
  const show = (now) => {
    const at = app.machines.get(c.mid)
    if (at) at.color = now
    if (app.computer === c) renderComputer()
    renderList()
    if (app.past?.mid === c.mid) renderPastHeader()
    else if (app.sessions.get(app.current)?.machine === c.mid) renderHeader()
  }
  c.colorError = ''
  show(color)
  const r = await fetch('/api/machines/' + c.mid, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ color }) }).catch(() => null)
  if (r?.ok) return
  c.colorError = ((await r?.json().catch(() => null))?.error ?? 'The server could not be reached') + ': the color is as it was.'
  show(was)
}

// A new session there: empty, in the project chosen, as New in the box over a chat makes
// one (newSession), and on to it the same way. There is no session it is made from.
async function startOnComputer() {
  const c = app.computer
  const m = app.machines.get(c?.mid)
  if (!m || c.starting || !c.cwd) return
  const say = (error) => {
    c.starting = false
    c.error = error
    if (app.computer === c) renderComputer()
  }
  const cwd = c.cwd
  const mode = m.spawn?.modes?.includes(c.mode) ? c.mode : undefined
  // (what it is to be called here, and whether it is a favorite from the first: put on it when it is made, as the box over a chat does)
  const dress = { name: c.name.trim(), favorite: c.favorite }
  // (signed for that computer: where this device cannot sign, nothing is sent)
  const order = await orderFor(c.mid, 'branch', { how: 'new', cwd, mode, listed: wantsListed() })
  if (!order) return say(blockedFor(c.mid) ? sentence(blockedFor(c.mid)) : NO_KEY_MACHINE)
  c.starting = true
  c.error = ''
  renderComputer()
  const r = await fetch(`/api/machines/${c.mid}/branch`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ how: 'new', order }) }).catch(() => null)
  const data = (await r?.json().catch(() => ({}))) ?? {}
  if (!r?.ok) return say((data.error ?? 'The session could not be started.') + whyOf(data))
  // (the project and the permissions are the ones offered next time, here and on the page a session is started from with a prompt)
  try {
    const last = lastNew()
    localStorage.setItem('mc.new', JSON.stringify({ ...last, ...(mode ? { mode } : {}), cwd: { ...last.cwd, [c.mid]: cwd } }))
  } catch {}
  c.starting = false
  // (the next one asked for here is asked nothing of yet)
  Object.assign(c, { name: '', favorite: false })
  dressNew(data.sid, c.mid, dress)
  // (someone who has gone elsewhere meanwhile is left there: the session is in the list)
  if (app.computer === c) openBranched(data.sid, c.mid)
}

// The Claude accounts on it, where it has cswap: read as its page opens and while it is looked at
function watchCswap(m) {
  if (app.swap || !m?.online || !m.capabilities?.includes('cswap')) return
  app.swap = { mid: m.id, data: null, error: '', said: '', busy: 0, reading: false }
  loadCswap()
  // (as its own dashboard does, it's read again while it's looked at)
  clearInterval(swapTimer)
  swapTimer = setInterval(() => document.visibilityState === 'visible' && !app.swap?.busy && loadCswap(), 60_000)
}

// What a computer's page has to say of what the computer needs, as one thing to tell a change by (renderList draws the page again on one)
function computerSaid(id) {
  const c = computerOf(id)
  return JSON.stringify([needsOf(c), c ? [pluginOn(c), c.live.length, c.m?.online, c.m?.agent, c.m?.refused, c.m?.stalled, c.m?.hosted?.length, c.m?.folders, c.m?.plugins, c.m?.upgrade, releaseOn(c)] : null, app.latest, app.release, app.devicesList?.v])
}

// What it needs, first on its page: each thing said, then the one line to paste into Claude Code on the computer, which
// does all of it from the guide, and the way to the guide for doing it by hand
// What this page has said of a computer's upkeep, kept where it outlasts a drawing: on the computer's page as it is open
const stateOf = (c) => (app.computer?.mid === c.id ? app.computer : (c.state ??= {}))
// What is done from here, each drawn with its own way of doing it
function upkeepNode(c, n) {
  const name = c.name
  const said = stateOf(c).upkeep ?? {}
  const told = said.kind === n.kind ? [said.error && h('p', { class: 'form-note error', role: 'alert', 'data-part': 'upkeep-error' }, said.error), said.done && h('p', { class: 'guide-status connected', 'data-part': 'upkeep-done' }, said.done)] : []
  const button = (part, text, onclick, { primary = true, disabled = false } = {}) => h('button', { type: 'button', class: primary ? 'primary' : 'ghost', 'data-part': part, onclick, disabled: disabled || said.busy ? '' : null }, text)
  // (a session that runs a plugin its agent did not find there: what the agent found, what the session runs, and the two ways on)
  // Expected, what its agent found there; got, what the session runs: by release, and by fingerprint where the release is the same
  const mismatchSays = (n) => {
    const same = n.found.some((f) => f.release === n.release)
    const one = (r, digest) => `release ${r ?? '(none)'}${same ? ` (${digest.slice(0, 12)})` : ''}`
    const expected = [...new Map(n.found.map((f) => [one(f.release, f.digest), f])).keys()]
    return expected.length ? ` expected ${expected.join(' or ')}, got ${one(n.release, n.digest)}.` : ` got ${one(n.release, n.digest)}, and the expected version could not be determined: its agent has checked no copy of the plugin there.`
  }
  if (n.kind === 'alarm' && n.by === 'differ')
    return h(
      'div',
      { class: 'needs-alarm', 'data-need': 'alarm', role: 'alert' },
      h('p', { 'data-part': 'alarm-mismatch' }, h('b', null, `Version mismatch on ${name}:`), mismatchSays(n), ` Nothing is sent to ${name} until you decide.`),
      h('div', { class: 'needs-do' }, button('alarm-allow', 'Allow it', () => allowPlugin(c, n)), ' ', h('a', { href: '#/account', class: 'button-link ghost', 'data-part': 'alarm-revoke' }, `Take back ${name}’s access`)),
      ...told,
    )
  if (n.kind === 'alarm')
    return h(
      'div',
      { class: 'needs-alarm', 'data-need': 'alarm', role: 'alert' },
      h('p', null, h('b', null, `${name} is running a ManyClaws plugin that matches no signed release (${copySays(n)}).`), ' This page sends it nothing until you decide.'),
      h('p', null, n.by === 'fetched' ? 'It is what Claude Code fetched when it was asked to update the plugin: no session has loaded it yet. ' : n.by === 'plugin' ? 'That is the plugin’s own word of itself: there is no agent there to look from outside. ' : '', 'If you did not change it yourself, someone else may have: take back its access, and start afresh with a new key (Account, Browsers) if you think it could have read your sessions.'),
      h('div', { class: 'needs-do' }, h('a', { href: '#/account', class: 'button-link primary', 'data-part': 'alarm-revoke' }, `Take back ${name}’s access`), ' ', button('alarm-keep', 'Keep it blocked', () => ((stateOf(c).keptBlocked = true), renderComputer()), { primary: false })),
      stateOf(c).keptBlocked && h('p', { class: 'muted', 'data-part': 'alarm-kept' }, `Kept blocked: nothing is sent to ${name}, and no session is started on it.`),
      h('p', null, h('button', { type: 'button', class: 'link', 'data-part': 'alarm-allow', onclick: () => allowPlugin(c, n) }, 'I changed the plugin myself: allow it')),
      ...told,
    )
  if (n.kind === 'move')
    return h(
      'div',
      { 'data-need': 'move' },
      h('p', null, h('b', null, `${name} needs a one-time move to the new way of updating.`), ` Its ${n.what} is ${n.has}${n.blocked ? ` (${n.blocked.slice(0, 12)})` : ''}, from before ManyClaws kept itself up to date from this page${n.blocked ? ', and carries no signed release, so this page sends it nothing until it is moved' : ''}. On ${name}, start Claude Code and paste this:`),
      codeBox(moveLine()),
      h('p', null, h('a', { href: UPGRADE_PAGE, 'data-part': 'needs-upgrade' }, 'What the move is')),
    )
  if (n.kind === 'update') {
    const hosted = c.m?.hosted?.length ?? 0
    const via = c.m ? null : c.live.find((s) => s.attended && s.online)
    const lead = h('p', null, h('b', null, `Release ${n.newest} is out.`), n.has ? ` ${name} has release ${n.has}. ` : ' ', h('a', { href: `https://github.com/redimaker/manyclaws/compare/release-${n.has ?? n.newest - 1}...release-${n.newest}`, target: '_blank', rel: 'noopener', 'data-part': 'update-changes' }, 'What changed'))
    if (c.m && !c.m.capabilities?.includes('upgrade')) return h('div', { 'data-need': 'update' }, lead, h('p', { class: 'muted' }, `The agent on ${name} was not installed from a signed release, so it cannot check one: it is updated as the guide has it.`), ...told)
    if (c.m && !c.m.online) return h('div', { 'data-need': 'update' }, lead, h('p', { class: 'muted' }, `${name} is not connected now: it is updated from here when it is.`), ...told)
    if (!c.m && !via)
      return h(
        'div',
        { 'data-need': 'update' },
        lead,
        button('update-go', `Update ${name}`, () => {}, { disabled: true }),
        h('p', { class: 'muted', 'data-part': 'update-no-session' }, `Open Claude Code on ${name} to update it, or paste this into Claude Code there:`),
        codeBox(`Read ${(app.account?.server ?? location.origin) + '/setup'}.md and update the ManyClaws plugin on this computer.`),
        ...told,
      )
    return h(
      'div',
      { 'data-need': 'update' },
      lead,
      hosted ? hostedSays(c) : null,
      h('div', { class: 'needs-do' }, ...(hosted ? [button('update-when-done', whenDone(hosted), () => upgradeComputer(c, { now: false }), { primary: false }), ' ', button('update-now', 'Update now', () => upgradeComputer(c, { now: true })), ' ', button('update-poke', 'Update and poke', () => upgradeComputer(c, { now: true, poke: true }), { primary: false })] : [button('update-go', `Update ${name}`, () => upgradeComputer(c, { now: false }))])),
      ...told,
    )
  }
  if (n.kind === 'upgrade-waiting')
    return h(
      'div',
      { 'data-need': 'upgrade-waiting' },
      h('p', null, h('b', null, `An update of ${name} to release ${n.release} is waiting.`), n.sessions ? ` Updating now ends the ${n.sessions === 1 ? 'session' : count(n.sessions, 'session')} started from this page; a reply resumes ${n.sessions === 1 ? 'it' : 'them'}.` : ' It is done in a moment.'),
      n.sessions ? h('div', { class: 'needs-do' }, button('update-now', 'Update now', () => upgradeComputer(c, { now: true, release: n.release })), ' ', button('update-poke', 'Update and poke', () => upgradeComputer(c, { now: true, release: n.release, poke: true }), { primary: false })) : null,
      ...told,
    )
  if (n.kind === 'agent-setup') {
    const via = c.live.find((s) => s.attended && s.online)
    return h(
      'div',
      { 'data-need': 'agent-setup' },
      h('p', null, h('b', null, `${name} has no agent.`), ' Its sessions are on this page while they run. With the agent, your phone can also start sessions there, pick up one that has ended, and search everything Claude Code has done there.'),
      via ? button('agent-setup-go', `Let my phone start sessions on ${name}`, () => setUpAgent(c, via)) : h('p', { class: 'muted' }, `Open Claude Code on ${name} to set its agent up from here.`),
      ...told,
    )
  }
  return null
}

// What an update's "when it's done" waits for, said on its card: the sessions the computer's agent runs that were
// started from this page, by name, which the update ends as the agent starts again. One is done once it is exited, or
// once it has sat idle for half an hour (the agent's DONE_IDLE_MINUTES: it no longer closes one for sitting idle). The
// card said none of it, and only its buttons spoke of "they".
const whenDone = (hosted) => (hosted === 1 ? 'Update when it’s done' : 'Update when they’re done')
function hostedSays(c) {
  const runs = c.m.hosted
  const one = runs.length === 1
  const named = runs.map((x) => {
    const s = app.sessions.get(x.sid)
    const label = (s && nameOf(s)) || folderOf(x.cwd) || 'one with no name yet'
    return s ? h('a', { href: '#/s/' + encodeURIComponent(x.sid) }, label) : label
  })
  return h(
    'p',
    { 'data-part': 'update-hosted' },
    `The agent there is running ${one ? 'a session' : count(runs.length, 'session')} started from this page: `,
    ...named.flatMap((n, i) => (i ? [', ', n] : [n])),
    `. Updating starts the agent again, which ends ${one ? 'it' : 'them'}, and a reply here resumes ${one ? 'it' : 'each'}. Update now ends ${one ? 'it' : 'them'} now. ${whenDone(runs.length)} waits until ${one ? 'it has' : 'each has'} sat idle for 30 minutes, or ended when you pressed Exit over its chat. Update and poke ends ${one ? 'it' : 'them'} now, and once the agent is back starts ${one ? 'it' : 'each'} again and tells ${one ? 'it' : 'each'} to carry on where it was.`,
  )
}

// A plugin that is no release, allowed on a computer by its digest: signed, with the list of the account's devices,
// with the root, which this browser's passkey opens for it. Only by the one who changed it: the page says so. `n`: what
// is said of it (noReleaseOn), its digest with it
async function allowPlugin(c, n) {
  if (!app.account || !app.key) return
  const digest = n.digest
  const yes = await ask(`Allow ${copySays(n)} on ${c.name}?`, {
    says: [`Allow this only if you changed the plugin on ${c.name} yourself. Its sessions are shown and asked things again, and its agent starts sessions with it. If it changes again it is asked again.`, 'Your passkey is asked for: what is allowed is signed with your key, with the list of your devices.'],
    yes: `Allow ${digest.slice(0, 12)} on ${c.name}`,
    danger: true,
  })
  if (!yes) return
  const why = await signDevicesHere((devices) => devices, { allowed: (was) => [...was.filter((a) => !(a.machine === c.id && a.hash === digest)), { machine: c.id, hash: digest, at: Date.now() }] })
  if (why) return void tell('Not allowed', sentence(why))
  stateOf(c).upkeep = { kind: 'alarm', done: '' }
  renderComputer()
  renderList()
}

// A computer brought up to the newest release, on an order for it: its agent has Claude Code fetch the plugin, holds
// it to that release, and replaces itself, at once (`now`) or once its sessions are done. Where it has no agent, a
// session's own plugin there does the plugin, and holds what was fetched to its list.
async function upgradeComputer(c, { now, release, poke = false }) {
  const newest = app.release
  if (!newest?.digest) return
  const name = c.name
  const hosted = c.m?.hosted?.length ?? 0
  // (the sessions as they run now, for Update and poke: what each is called here, and its mode, model and effort)
  const runs = (c.m?.hosted ?? []).map((x) => ({ sid: x.sid, cwd: x.cwd ?? '', mode: x.mode ?? '', model: x.model ?? '', effort: x.effort ?? '', label: (app.sessions.get(x.sid) && nameOf(app.sessions.get(x.sid))) || folderOf(x.cwd) || x.sid.slice(0, 8) }))
  const via = c.m ? null : c.live.find((s) => s.attended && s.online)
  const says = c.m
    ? `Updates the ManyClaws plugin and agent on ${name}. Sessions you started there in a terminal, VS Code or the desktop app keep running, and use the new plugin when next started.${hosted ? ` ${hosted === 1 ? 'The session' : count(hosted, 'session')} started from this page end${hosted === 1 ? 's' : ''} when the agent restarts${now ? ', now' : `, once ${hosted === 1 ? 'it is' : 'they are'} done`}; ${poke ? `once it is back, ${hosted === 1 ? 'it is' : 'each is'} started again and told: “${POKE_SAYS}” Keep this page open until then.` : `a reply resumes ${hosted === 1 ? 'it' : 'them'}.`}` : ''}`
    : `Updates the ManyClaws plugin on ${name}, through the Claude Code session in ${via?.project ?? 'its folder'}. Nothing running ends: each session uses the new plugin when it is next started.`
  if (!(await ask(`Update ${name}?`, { says, yes: poke ? 'Update and poke' : now ? 'Update now' : hosted ? whenDone(hosted) : `Update ${name}` }))) return
  stateOf(c).upkeep = { kind: release ? 'upgrade-waiting' : 'update', busy: true, done: 'Updating…' }
  renderComputer()
  const order = c.m ? await orderFor(c.id, 'upgrade', { release: release ?? newest.release, digest: newest.digest, now }) : await orderFor(via.id, 'call', { method: 'manyclaws.update', args: {} })
  if (!order) return void ((stateOf(c).upkeep = { kind: stateOf(c).upkeep.kind, error: NO_KEY_MACHINE }), renderComputer())
  const r = c.m ? await sendJson(`/api/machines/${c.id}/upgrade`, { order }) : await sendJson(`/api/sessions/${encodeURIComponent(via.id)}/call`, { order, timeoutMs: 300_000 })
  const v = c.m ? r.data : r.data?.value
  const failed = !r.ok ? r.error : !c.m && r.data?.ok === false ? r.data.error : !c.m && v && v.as === false ? `what Claude Code fetched is no release (${String(v.digest ?? '').slice(0, 12)}): no session there is started with it until you decide` : ''
  stateOf(c).upkeep = failed
    ? { kind: stateOf(c).upkeep.kind, error: sentence(failed) }
    : {
        kind: stateOf(c).upkeep.kind,
        done: !c.m ? `Updated: new sessions on ${name} use release ${v?.release ?? newest.release}.` : v?.agent === 'now' ? `Updating: the agent on ${name} starts again in a moment, on release ${v.release}.` : v?.agent === 'unchanged' ? `Updated: new sessions on ${name} use release ${v.release}.${poke ? ' Its agent did not change, so its sessions run on: there was nothing to poke.' : ''}` : `The plugin on ${name} is release ${v?.release ?? newest.release}; its agent follows once its sessions are done.`,
      }
  // (the agent starts again only where it changed: then what it ran is started again once it is back, and told so)
  if (!failed && poke && runs.length && v?.agent === 'now') pokeAfter(c, v.release, runs)
  renderComputer()
  renderList()
}

// ---- Update and poke: the sessions an update ended, started again once the computer's agent is back on the new release
// (deon, 2026-10-29: "after it updated it restarts all those sessions and sends a prompt to them"). Each is resumed as a
// reply to it would resume it, in the mode, model and effort it ran in, and told why it ended. This page does it, so it
// is done while the page is open: the agent that is replaced does not know of it, and the one that replaces it has no
// sessions of its own to go by.
const POKE_SAYS = 'Your session just ended: ManyClaws updated this computer, which started its agent again. If you were busy doing something, continue where you left off, and check on any work and agents you had open. If you were not waiting on anything, reply with just: Nothing to see'
const POKE_WAIT_MS = 5 * 60_000 // how long the agent has to be back on the new release before the sessions are left as they are
let pokeTimer = 0

function pokeAfter(c, release, runs) {
  const one = runs.length === 1
  app.pokes.set(c.id, { name: c.name, release, runs, until: Date.now() + POKE_WAIT_MS, state: 'waiting', said: `Once the agent on ${c.name} is back on release ${release}, ${one ? 'the session it ran is' : `the ${runs.length} sessions it ran are`} started again and told to carry on.` })
  clearInterval(pokeTimer)
  pokeTimer = setInterval(pokeTick, 2000)
}

async function pokeTick() {
  const waiting = [...app.pokes].filter(([, p]) => p.state === 'waiting')
  if (!waiting.length) return void clearInterval(pokeTimer)
  for (const [mid, p] of waiting) {
    const m = app.machines.get(mid)
    const gone = new Set(p.runs.map((x) => x.sid))
    // (back: heard from on the new release, and no longer running any of them)
    const back = m?.online && (m.release?.release ?? 0) >= p.release && !(m.hosted ?? []).some((x) => gone.has(x.sid))
    if (!back) {
      if (Date.now() < p.until) continue
      p.state = 'failed'
      p.said = `The agent on ${p.name} was not back on release ${p.release} within ${POKE_WAIT_MS / 60_000} minutes, so its sessions were not started again: a reply to each resumes it.`
      pokeChanged(mid)
      continue
    }
    p.state = 'starting'
    p.said = `Starting ${p.runs.length === 1 ? 'its session' : `its ${p.runs.length} sessions`} again on ${p.name}…`
    pokeChanged(mid)
    const allowed = m.spawn?.modes?.length ? m.spawn.modes : ['default']
    const started = []
    const not = []
    for (const x of p.runs) {
      const mode = allowed.includes(x.mode) ? x.mode : allowed.includes('default') ? 'default' : allowed[0]
      const order = await orderFor(mid, 'open', { sid: x.sid, prompt: POKE_SAYS, mode, ...(x.model ? { model: x.model } : {}), ...(x.effort ? { effort: x.effort } : {}) })
      const r = order ? await sendJson(`/api/machines/${mid}/sessions/${encodeURIComponent(x.sid)}/resume`, { order }) : { ok: false, error: NO_KEY_MACHINE }
      if (r.ok) started.push(x.label)
      else not.push(`${x.label} (${sentence(r.error).replace(/\.$/, '')})`)
    }
    p.state = not.length ? 'failed' : 'done'
    p.said = [started.length && `Started again and told to carry on: ${started.join(', ')}.`, not.length && `Not started again: ${not.join('; ')}. A reply to ${not.length === 1 ? 'it' : 'each'} resumes it.`].filter(Boolean).join(' ')
    pokeChanged(mid)
  }
}

function pokeChanged(mid) {
  if (app.computer?.mid === mid) renderComputer()
}

// On the computer's page: how Update and poke is going there
function pokePart(c) {
  const p = c && app.pokes.get(c.id)
  if (!p) return null
  return accountPart('Update and poke', { id: 'computer-poke', 'data-key': 'poke' }, h('p', { class: p.state === 'failed' ? 'form-note error' : p.state === 'done' ? 'guide-status connected' : 'muted', 'data-part': 'poke-' + p.state }, p.said))
}

// The agent set up on a computer that has none, by the plugin of a session there, from the plugin's own folder
async function setUpAgent(c, via) {
  const name = c.name
  const says = `This installs a small background service on ${name}, using the plugin already there and checked against the signed release. Your phone can then start sessions in folders you’ve used Claude Code in on that computer, except your home folder, temporary folders and anything inside a hidden folder. You can turn any of them off on ${name}’s page.`
  if (!(await ask(`Let your phone start sessions on ${name}?`, { says, yes: 'Set up' }))) return
  stateOf(c).upkeep = { kind: 'agent-setup', busy: true, done: 'Setting up…' }
  renderComputer()
  const order = await orderFor(via.id, 'call', { method: 'manyclaws.agent', args: {} })
  if (!order) return void ((stateOf(c).upkeep = { kind: 'agent-setup', error: NO_KEY_MACHINE }), renderComputer())
  const r = await sendJson(`/api/sessions/${encodeURIComponent(via.id)}/call`, { order, timeoutMs: 300_000 })
  stateOf(c).upkeep = !r.ok || r.data?.ok === false ? { kind: 'agent-setup', error: sentence(r.error ?? r.data?.error ?? 'It was not set up.') } : { kind: 'agent-setup', done: `The agent is set up on ${name}: it connects in a moment.` }
  renderComputer()
}

// What is done from here, each with its own way: these are not done by a line pasted into Claude Code
const DONE_HERE = new Set(['alarm', 'move', 'update', 'upgrade-waiting', 'agent-setup'])
function needsPart(c) {
  const all = needsOf(c)
  if (!all.length) return null
  const here = all.filter((n) => DONE_HERE.has(n.kind)).map((n) => upkeepNode(c, n))
  const needs = all.filter((n) => !DONE_HERE.has(n.kind))
  if (!needs.length) return accountPart('Needs attention', { id: 'computer-needs', 'data-key': 'needs' }, ...here)
  return h('div', { 'data-key': 'needs-all' }, here.length ? accountPart('Needs attention', { id: 'computer-upkeep', 'data-key': 'upkeep' }, ...here) : null, oldNeedsPart(c, needs))
}
function oldNeedsPart(c, needs) {
  const guide = (app.account?.server ?? location.origin) + '/setup'
  const name = c.name
  const said = {
    'agent-down': () => [h('b', null, `The agent isn't running on ${name}.`), ' No new session can be started on it, and its past sessions cannot be opened or searched, until it is. The sessions heard from there now go on as they are.'],
    'agent-stalled': () => [
      h('b', null, `The agent on ${name} has stopped answering.`),
      ' It is running, and says so, but it no longer asks for what to do: so no session can be started on it, and its past sessions cannot be opened or searched, until it is started again. The sessions heard from there now go on as they are. By hand, on a Mac: ',
      h('code', null, 'launchctl kickstart -k gui/$(id -u)/com.manyclaws.agent'),
      '; on Linux: ',
      h('code', null, 'systemctl --user restart manyclaws-agent'),
      '.',
    ],
    'agent-refused': (n) => [
      h('b', null, `The agent on ${name} is ${n.has ? n.has + ', ' : ''}too old for this server to hear.`),
      `${n.newest ? ` The newest is ${n.newest}.` : ''} Until it is upgraded, no session can be started on ${name} from here, and its past sessions cannot be opened or searched. It is from before a change to how ManyClaws is secured, and is upgraded once, by hand, on the computer: the line below does it, its plugin with it. Sorry for the trouble.`,
    ],
  }
  const has = (kind) => needs.some((n) => n.kind === kind)
  const down = has('agent-down')
  const stalled = has('agent-stalled')
  // (an agent too old to be heard is moved once, by the guide for that, which sees to the rest)
  const moving = has('agent-refused')
  const tasks = [down ? 'get the ManyClaws agent running' : '', stalled ? 'start the ManyClaws agent again' : ''].filter(Boolean)
  return accountPart(
    'Needs attention',
    { id: 'computer-needs', 'data-key': 'needs' },
    h('div', { class: 'needs' }, ...needs.map((n) => h('p', { 'data-need': n.kind }, ...said[n.kind](n)))),
    h('p', { 'data-part': 'needs-say' }, moving ? `On ${name}, start Claude Code in a terminal or in VS Code and paste this:` : `On ${name}, start Claude Code and paste this:`),
    codeBox(moving ? moveLine() : `Read ${guide}.md and ${tasks.join(' and ')} on this computer.`),
    moving ? null : h('p', null, h('a', { href: guide + '#keeping-it-up-to-date-and-running', target: '_blank', rel: 'noopener', id: 'computer-guide' }, down || stalled ? 'How to get the agent running, by hand' : 'How to do it by hand')),
  )
}

// Which plugin and which agent it has, as they say themselves, and how each stands against the one the server hands out
function versionsPart(c) {
  const stands = (has, newest) => (!versionOf(has) || !versionOf(newest) ? '' : behind(has, newest) ? `: ${newest} is the newest` : ', the newest')
  const m = c.m
  const plugin = pluginOn(c)
  const agent = !m
    ? 'Agent: none is connected.'
    : m.refused
      ? `Agent${versionOf(m.agent) ? ' ' + m.agent : ''}: too old for this server to hear${versionOf(app.latest.agent) ? `. The newest is ${app.latest.agent}` : ''}.`
      : !m.agent
        ? `Agent: ${m.online ? 'it does not say which it is' : 'not heard from'}.`
        : m.online
          ? `Agent ${m.agent}${stands(m.agent, app.latest.agent)}.`
          : `Agent ${m.agent}, when it was last heard from${behind(m.agent, app.latest.agent) ? `: ${app.latest.agent} is the newest` : ''}.`
  // (and what release it is, as the best word there is for it says, held against the newest the release key signed)
  const runs = releaseOn(c)
  const newest = app.release?.digest ? app.release : null
  const bad = noReleaseOn(c)
  const release = !runs
    ? null
    : bad
      ? fromBefore(bad)
        ? `It runs plugin ${bad.plugin} (${bad.digest.slice(0, 12)}), from before releases were signed: it is moved once, by a guide.`
        : `It runs a plugin that matches no signed release (${copySays(bad)}).`
      : !runs.as
        ? runs.signed ? `Release ${runs.release}, with files that are not as its list has them: allowed here by you.` : 'It runs a plugin that carries no release signed by the release key: allowed here by you.'
        : `Release ${runs.release} · ${runs.local ? 'from a local copy, ' : ''}${runs.by === 'agent' ? 'verified by its agent' : 'checked by the plugin itself'}${newest && newest.release > (runs.release ?? 0) && newest.digest !== runs.digest ? ` · release ${newest.release} is the newest` : ''}.`
  return accountPart(
    'Plugin and agent',
    { id: 'computer-versions', 'data-key': 'versions' },
    release && h('p', { 'data-part': 'release-state' }, release),
    h('p', { 'data-part': 'agent-version' }, agent),
    h('p', { 'data-part': 'plugin-version' }, plugin ? `Plugin ${plugin}${stands(plugin, app.latest.plugin)}, as the ${count(c.live.length, 'session')} heard from there now ${c.live.length === 1 ? 'says' : 'say'}.` : `Plugin: it is a session that says which, and none on ${c.name} is heard from now.`),
  )
}

function renderComputer() {
  const c = app.computer
  if (!c) return
  c.said = computerSaid(c.mid)
  const at = computerOf(c.mid)
  const m = at?.m ?? null
  // (one with no machine: known by its host's name, and by the sessions heard from on it)
  const loose = !m && String(c.mid).startsWith('~')
  // A computer that had no agent and has one now is that machine: its page is the machine's
  const since = loose && c.known ? [...app.machines.values()].find((x) => x.name === c.mid.slice(1)) : null
  if (since) return void location.replace('#/computer/' + since.id)
  const name = at?.name ?? (loose ? c.mid.slice(1) : machineName(m))
  const says = m ? computerSays(m) : loose ? `What ${name} needs` : ''
  // (dressed as the site, the page opens with its name, large, as the account's opens with its email: over that it says what this is)
  el('computer-name').textContent = (m || loose) && !document.documentElement.dataset.site ? name : 'Computer'
  el('computer-sub').textContent = says
  const body = el('computer-body')
  if (!m && !loose) return redraw(body, [h('p', { class: 'muted', 'data-key': 'none' }, c.known ? 'This is not one of your computers. It may have been removed.' : 'Reading…')])
  if (!m && !at) return redraw(body, [h('p', { class: 'muted', 'data-key': 'none' }, c.known ? `No session on ${name} is heard from now, and no agent of yours is connected there: there is nothing to say of it.` : 'Reading…')])
  if (!m) return redraw(body, [accountHead('Computer', name, says + '.'), needsPart(at), versionsPart(at)].filter(Boolean))
  watchCswap(m)
  const colors = accountPart(
    'Color',
    { id: 'computer-color', 'data-key': 'color' },
    h(
      'div',
      { class: 'mk-colors', role: 'group', 'aria-label': 'Color' },
      ['', ...MARK_COLORS].map((color) => h('button', { type: 'button', class: 'mk-color', 'data-color': color, 'aria-pressed': String((m.color ?? '') === color), 'aria-label': color || 'No color', title: color ? color[0].toUpperCase() + color.slice(1) : 'No color', onclick: () => colorComputer(color) })),
    ),
    h('p', { class: 'muted' }, 'Wherever a session says which computer it is on, ', m.color ? whereLabel(name, m.id) : name, m.color ? ' is a label in this color: in the list, over a chat, and in what a search finds.' : ' is said plainly. Give it a color and it is a label in that color: in the list, over a chat, and in what a search finds.'),
    c.colorError && h('p', { class: 'form-note error', role: 'alert' }, c.colorError),
  )
  redraw(body, [accountHead('Computer', name, computerSays(m) + '.'), needsPart(at), pokePart(at), colors, newPart(c, m), foldersPart(c, m, at), versionsPart(at), cswapPart(m), removePart(c, m)].filter(Boolean))
  // (what is chosen is this page's to say: a drawing leaves what a hand has changed as it is)
  const set = (id, value) => el(id) && el(id).value !== value && (el(id).value = value)
  set('computer-project', c.cwd)
  set('computer-mode', c.mode)
  set('computer-session-name', c.name)
  if (el('computer-favorite')) el('computer-favorite').checked = c.favorite
  if (el('computer-listed')) el('computer-listed').checked = wantsListed()
}

// The folders sessions may be started in from here: the ones set on the computer, and, where its owner allows them, the
// ones a person has used Claude Code in there (the agent works those out, within its own limits: never the home folder
// or one above it, a temporary one, or one inside a folder whose name starts with a dot). Each of those can be turned
// off from here, by an order, and the whole lot allowed or not; a folder of any other kind is set on the computer.
function foldersPart(c, m, at) {
  if (!m.capabilities?.includes('auto-folders') || !m.online) return null
  const more = moreFolders(c, m, at)
  const f = m.folders ?? {}
  const name = machineName(m)
  const set = (f.folders ?? []).length ? h('p', { 'data-part': 'folders-set' }, `Set on ${name}: `, ...f.folders.flatMap((x, i) => [i ? ', ' : '', h('code', null, x)]), '.') : null
  const asking = async (asked, says) => {
    c.foldersSaid = ''
    const order = await orderFor(m.id, 'folders', asked)
    if (!order) return void ((c.foldersSaid = blockedFor(m.id) ? sentence(blockedFor(m.id)) : NO_KEY_MACHINE), renderComputer())
    const r = await sendJson(`/api/machines/${m.id}/folders`, { order })
    c.foldersSaid = r.ok ? says : sentence(r.error)
    renderComputer()
  }
  const off = f.autoOff ?? []
  const said = c.foldersSaid && h('p', { class: 'form-note', 'data-part': 'folders-said' }, c.foldersSaid)
  if (!Array.isArray(f.auto))
    return accountPart(
      'Folders',
      { id: 'computer-folders', 'data-key': 'folders' },
      set ?? h('p', { class: 'muted' }, `No folder is set on ${name} for sessions to start in.`),
      more,
      h('p', null, h('button', { type: 'button', class: 'ghost', 'data-part': 'folders-allow', onclick: () => asking({ auto: true }, 'Allowed: the folders you have used Claude Code in are listed here in a moment.') }, 'Also allow the folders I’ve used Claude Code in')),
      said,
    )
  return accountPart(
    'Folders',
    { id: 'computer-folders', 'data-key': 'folders' },
    set,
    h('p', null, `The folders you have used Claude Code in on ${name}, in the last 90 days, where a session may be started from here:`),
    ...(f.auto.length ? f.auto.map((x) => h('div', { class: 'person', 'data-folder': x }, h('code', null, x), h('button', { type: 'button', class: 'ghost', 'data-part': 'folder-off', onclick: () => asking({ off: [...off, x] }, `Turned off: no session is started in ${x} from here.`) }, 'Turn off'))) : [h('p', { class: 'muted' }, 'None yet.')]),
    ...off.map((x) => h('div', { class: 'person muted', 'data-folder-off': x }, h('code', null, x), h('button', { type: 'button', class: 'ghost', 'data-part': 'folder-on', onclick: () => asking({ off: off.filter((y) => y !== x) }, `Turned on again: ${x}.`) }, 'Turn on'))),
    more,
    h('p', null, h('button', { type: 'button', class: 'link', 'data-part': 'folders-stop', onclick: () => asking({ auto: false }, 'Not allowed: sessions are started only in the folders set on the computer.') }, 'Stop allowing the folders I’ve used')),
    said,
  )
}

// An offline computer taken off the list: one whose agent went for good, or was installed again and came back under
// another id (as deonbdev's did, 2026-10-18), stays offline in the list for ever otherwise. The server removes only one
// that is offline; its sessions stay on it, and its agent connecting again puts it back.
function removePart(c, m) {
  if (m.online) return null
  const name = machineName(m)
  const remove = async () => {
    const yes = await ask(`Remove ${name} from your computers?`, {
      says: `Its sessions stay on it, and nothing on it is changed. If its agent connects again, it is back in the list.`,
      yes: 'Remove',
      danger: true,
    })
    if (!yes) return
    c.removeError = ''
    const r = await sendJson(`/api/machines/${encodeURIComponent(m.id)}`, {}, 'DELETE')
    if (!r.ok) return void ((c.removeError = sentence(r.error) || 'It could not be removed.'), renderComputer())
    app.machines.delete(m.id)
    renderListSoon()
    location.hash = ''
  }
  return accountPart(
    'Remove',
    { id: 'computer-remove', 'data-key': 'remove' },
    h('p', { class: 'muted' }, `${name} is offline. Remove it from your list where its agent is gone, or was installed again and is listed anew.`),
    h('p', null, h('button', { type: 'button', class: 'ghost danger', 'data-part': 'computer-remove', onclick: remove }, 'Remove this computer')),
    c.removeError && h('p', { class: 'form-note error', role: 'alert' }, c.removeError),
  )
}

// How a folder that is not listed is allowed, said where the list is: a folder a person uses Claude Code in is listed
// by itself, within its limits; any other is named on the computer, in its agent.json, and the agent started again
// with what it has (the installer's --update writes nothing there, and handles each system's service: Task Scheduler
// on Windows has more to stop than the task). Said for the computer's own system, with its own paths where its agent
// says them (the plugin Claude Code installed, as the agent measured it; its own folder; on Windows its Git Bash),
// and where it does not, the ones they are unless set otherwise, the plugin by the version its sessions run.
function moreFolders(c, m, at) {
  const name = machineName(m)
  const windows = /windows/i.test(m.platform ?? '')
  const installed = (m.plugins ?? []).find((x) => x.where === 'installed' && typeof x.dir === 'string')?.dir
  const version = (at ? pluginOn(at) : null) ?? '<its version>'
  const home = typeof m.installer?.home === 'string' ? m.installer.home : null
  const command = windows
    ? [
        `$p = "${installed ?? `$env:USERPROFILE\\.claude\\plugins\\cache\\manyclaws\\manyclaws\\${version}`}"`,
        `& "${typeof m.installer?.bash === 'string' ? m.installer.bash : 'C:\\Program Files\\Git\\bin\\bash.exe'}" "$p\\agent\\install.sh" --update --from "$p"`,
      ].join('\n')
    : [`p="${installed ?? `$HOME/.claude/plugins/cache/manyclaws/manyclaws/${version}`}"`, 'bash "$p/agent/install.sh" --update --from "$p"'].join('\n')
  const file = windows ? (home ? home + '\\agent.json' : '%USERPROFILE%\\.manyclaws\\agent.json') : home ? home + '/agent.json' : '~/.manyclaws/agent.json'
  return h(
    'details',
    // (open as it was left: the page is drawn again whenever the computer says something new)
    { class: 'folders-more', 'data-part': 'folders-more', open: !!c.foldersMore, ontoggle: (ev) => (c.foldersMore = ev.currentTarget.open) },
    h('summary', null, 'Allow another folder'),
    h('p', null, `Use Claude Code in it on ${name}, and it is listed here: a folder used in the last 90 days is. Not your home folder or one above it, a temporary folder, or one inside a folder whose name starts with a dot.`),
    h('p', null, `Or name it on ${name}, for that folder and every one under it, where a new folder may be made from here too: add it to `, h('code', null, '"folders"'), ' under ', h('code', null, '"spawn"'), ' in ', h('code', null, file), ` there, then start the agent again as it is set up, in ${windows ? 'PowerShell' : 'a terminal'}:`),
    h('pre', { class: 'folders-cmd', 'data-system': windows ? 'windows' : 'unix' }, h('code', null, command)),
    h('p', { class: 'muted' }, 'While the agent is running anything started from this page, the installer changes nothing and says so; --end-sessions ends that first. The folders named there are listed here, as set on it.'),
  )
}

// A new session on it: the project, what it may do without asking, what it is to be called and whether it is a favorite, and New
function newPart(c, m) {
  const name = machineName(m)
  const part = (...body) => accountPart('New session', { id: 'computer-new', 'data-key': 'new' }, ...body)
  if (!m.online) return part(h('p', { class: 'muted' }, `${name} is offline. A session can be started on it when it is connected again.`))
  if (!m.spawn) return part(h('p', { class: 'muted' }, `Starting sessions is turned off on ${name} (its agent.json, "spawn").`))
  if (!app.key) return part(h('p', { class: 'muted' }, NO_KEY_MACHINE))
  // Its projects, as the box over a chat lists a device's: read from it where there are none yet, and once more as
  // the page opens where they are a minute old (not again and again while it stays open)
  const known = newProjects.get(c.mid)
  if ((!known?.list || (!c.read && Date.now() - known.at > 60_000)) && !c.reading) {
    c.reading = c.read = true
    readProjects(c.mid).then(() => {
      c.reading = false
      if (app.computer === c) renderComputer()
    })
  }
  const all = (known?.list ?? []).flatMap(([, cwds]) => cwds)
  // (the one a session was last started in there, from this device; else the first)
  if (all.length && !all.includes(c.cwd)) c.cwd = all.find((cwd) => cwd === lastNew().cwd?.[c.mid]) ?? all[0]
  const modes = m.spawn?.modes ?? ['default']
  if (!modes.includes(c.mode)) c.mode = modes.includes(lastNew().mode) ? lastNew().mode : modes[0]
  const option = (cwd) => h('option', { value: cwd, title: cwd }, folderName(cwd) + (all.filter((x) => folderName(x) === folderName(cwd)).length > 1 ? '  —  ' + cwd : ''))
  const projects = !known?.list
    ? [h('option', { value: '' }, 'Reading the projects…')]
    : all.length
      ? known.list.filter(([, cwds]) => cwds.length).map(([label, cwds]) => h('optgroup', { label }, ...cwds.map(option)))
      : [h('option', { value: '' }, 'No folder to start one in')]
  return part(
    h(
      'form',
      {
        class: 'guide-form',
        id: 'computer-new-form',
        onsubmit: (ev) => {
          ev.preventDefault()
          startOnComputer()
        },
      },
      h('label', { class: 'guide-field' }, 'Project', h('select', { id: 'computer-project', disabled: c.starting, onchange: (ev) => (c.cwd = ev.target.value) }, ...projects)),
      h('label', { class: 'guide-field' }, 'Permissions', h('select', { id: 'computer-mode', disabled: c.starting, onchange: (ev) => (c.mode = ev.target.value) }, ...modes.map((mode) => h('option', { value: mode }, PERMISSION_MODES[mode]?.[0] ?? mode)))),
      h('label', { class: 'guide-field' }, 'Name', h('input', { id: 'computer-session-name', maxlength: '80', autocomplete: 'off', spellcheck: 'false', placeholder: NAME_ASKS, disabled: c.starting, oninput: (ev) => (c.name = ev.target.value) })),
      h('label', { class: 'guide-check' }, h('input', { type: 'checkbox', id: 'computer-favorite', disabled: c.starting, onchange: (ev) => (c.favorite = ev.target.checked) }), 'Favorite: kept at the top of the list'),
      h('label', { class: 'guide-check', title: LISTED_HINT }, h('input', { type: 'checkbox', id: 'computer-listed', disabled: c.starting, onchange: (ev) => keepListed(ev.target.checked) }), "Show in VS Code's resume list"),
      h('div', { class: 'guide-end' }, h('button', { type: 'submit', class: 'primary', id: 'computer-start', disabled: c.starting || !all.length }, c.starting ? `Starting on ${name}…` : 'New')),
      c.error && h('p', { class: 'form-note error', role: 'alert', id: 'computer-error' }, c.error),
    ),
    h('p', { class: 'muted' }, 'An empty session in that project: it opens here, and waits for its first prompt. ', h('a', { href: '#/new/' + m.id, id: 'computer-longer' }, 'Start one with a first prompt, a model, or in another folder')),
  )
}

const SWAP_NOTES = {
  token_expired: 'token expired — refresh deferred this pass; retries automatically',
  foreign_credential: 'live credential belongs to another account — a switch repairs it',
  api_key: 'API key (no quota)',
  keychain_unavailable: 'keychain unavailable — locked or in use; try again',
  relogin_required: 're-login needed — refresh token dead; log in with Claude Code, then run: cswap add',
  no_credentials: 'no credentials',
  unavailable: 'usage unavailable',
}
let swapTimer = 0

// Reads the accounts from the machine: what it says, or why it couldn't
async function loadCswap() {
  const swap = app.swap
  if (!swap) return
  // (asked as a machine is asked to read anything: sealed)
  const r = app.key ? await fetch(`/api/machines/${swap.mid}/cswap?` + (await askOf())).catch(() => null) : null
  const data = app.key ? await r?.json().catch(() => null) : { error: NO_KEY_MACHINE }
  if (app.swap !== swap) return
  if (r?.ok) Object.assign(swap, { data, error: '' })
  else swap.error = data?.error ?? 'The server could not be reached.'
  renderComputer()
}

async function switchCswap(a) {
  const swap = app.swap
  const m = app.machines.get(swap.mid)
  if (swap.busy || !(await ask(`Switch Claude Code on ${machineName(m)} to ${a.email}?`, { yes: 'Switch' })) || app.swap !== swap || swap.busy) return
  Object.assign(swap, { busy: a.number, said: '', error: '' })
  renderComputer()
  // (which account is in an order for the machine, signed here: where this device cannot sign, nothing is sent)
  const order = await orderFor(swap.mid, 'cswap', { to: a.number })
  const r = order ? await fetch(`/api/machines/${swap.mid}/cswap/switch`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ order }) }).catch(() => null) : null
  const data = order ? await r?.json().catch(() => null) : { error: NO_KEY_MACHINE }
  if (app.swap !== swap) return
  swap.busy = 0
  if (r?.ok) {
    swap.data = data
    swap.said = data.switched ? `Switched to ${data.to?.email ?? a.email}.` : `Not switched${data.reason ? ': ' + data.reason : '.'}`
  } else swap.error = data?.error ?? 'The server could not be reached.'
  renderComputer()
}
async function refreshCswap() {
  const swap = app.swap
  if (!swap || swap.reading) return
  Object.assign(swap, { reading: true, said: '' })
  renderComputer()
  await loadCswap()
  swap.reading = false
  if (app.swap === swap) renderComputer()
}

// How long ago, as cswap says it: 5m, 3h 12m, 1d 6h
function span(seconds) {
  const m = Math.floor(seconds / 60)
  if (m < 60) return m + 'm'
  if (m < 1440) return `${Math.floor(m / 60)}h ${m % 60}m`
  return `${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h`
}

// When a window of usage starts over: how long from now, and the time it does, by this device's clock
function resetText(w) {
  const at = Date.parse(w.resetsAt ?? '')
  if (!at) return w.countdown ? `resets ${w.countdown} · ${w.clock}` : ''
  const left = Math.max(0, (at - Date.now()) / 1000)
  const d = new Date(at)
  const hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })
  const sameDay = d.toDateString() === new Date().toDateString()
  return `resets ${span(left)} · ${sameDay ? hm : d.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ' ' + hm}`
}

// The last part of a computer's page, where the computer has cswap
function cswapPart(m) {
  if (!m.capabilities?.includes('cswap')) return null
  const part = (...body) => accountPart('cswap', { id: 'computer-swap', 'data-key': 'swap' }, ...body)
  const swap = app.swap
  if (!swap) return part(h('p', { class: 'muted', id: 'cswap-sub' }, `${machineName(m)} is offline. The Claude accounts on it are read when it is connected again.`))
  // One window of an account's usage: its name, how much is used, and when it starts over
  const bar = (name, w) => {
    const fill = h('span', { class: 'swap-fill' })
    fill.style.width = Math.min(100, Math.max(0, w.pct)) + '%'
    return h('div', { class: 'swap-bar' + (w.pct >= 90 ? ' high' : w.pct >= 70 ? ' mid' : '') }, h('span', { class: 'swap-name' }, name), h('span', { class: 'swap-track' }, fill), h('span', { class: 'swap-pct' }, Math.round(w.pct) + '%'), h('span', { class: 'swap-reset' }, resetText(w) + (w.aheadOfPace ? ' (ahead of pace)' : '')))
  }
  const bars = (u) => [u.fiveHour && bar('5h', u.fiveHour), u.sevenDay && bar('7d', u.sevenDay), ...u.scoped.map((w) => bar(w.name || 'model', w))]
  const account = (a) => {
    const lastSeen = a.lastGoodUsage && Math.max(a.lastGoodUsage.fiveHour?.pct ?? 0, a.lastGoodUsage.sevenDay?.pct ?? 0)
    const age = a.usage ? a.usageAgeSeconds : null
    return h(
      'div',
      { class: 'swap-account' + (a.active ? ' active' : '') + (a.disabled ? ' off' : ''), 'data-number': String(a.number) },
      h(
        'div',
        { class: 'swap-head' },
        h('span', { class: 'swap-number' }, String(a.number)),
        h('span', { class: 'swap-email' }, a.email),
        a.alias && h('span', { class: 'swap-org' }, `(${a.alias})`),
        a.organizationName && h('span', { class: 'swap-org' }, `[${a.organizationName}]`),
        a.active && h('span', { class: 'swap-active' }, '● active'),
        a.disabled && h('span', { class: 'swap-org' }, 'held out of rotation'),
        age >= 120 && h('span', { class: 'swap-org' }, `· ${span(age)} ago`),
        !a.active && h('button', { type: 'button', class: 'ghost swap-switch', disabled: !!swap.busy, onclick: () => switchCswap(a) }, swap.busy === a.number ? 'Switching…' : 'Switch'),
      ),
      a.usage ? bars(a.usage) : h('div', { class: 'swap-note' + (a.usageStatus === 'api_key' ? '' : ' warn') }, (a.usageStatus === 'api_key' ? '' : '⚠ ') + (SWAP_NOTES[a.usageStatus] ?? a.usageStatus)),
      !a.usage && a.lastGoodUsage && h('div', { class: 'swap-note' }, `└ last seen ${Math.round(lastSeen)}% used · ${span(a.lastGoodAgeSeconds ?? 0)} ago`),
    )
  }
  return part(
    h('div', { class: 'swap-top' }, h('p', { class: 'muted', id: 'cswap-sub' }, `The Claude accounts on ${machineName(m)}`), h('button', { type: 'button', id: 'cswap-refresh', class: 'ghost', disabled: swap.reading, onclick: refreshCswap }, 'Refresh')),
    h(
      'div',
      { id: 'cswap-body', class: 'swap' },
      swap.error && h('p', { class: 'swap-said error' }, swap.error),
      swap.said && h('p', { class: 'swap-said' }, swap.said),
      !swap.data && !swap.error && h('p', { class: 'muted' }, 'Asking the machine…'),
      swap.data && !swap.data.accounts.length && h('p', { class: 'muted' }, 'cswap has no accounts on this machine yet. Add one there with: cswap add'),
      (swap.data?.accounts ?? []).map(account),
      swap.data?.accounts.length > 0 && h('p', { class: 'muted swap-foot' }, `Switch changes the account Claude Code uses on ${machineName(m)}. Sessions that are running there usually pick it up by themselves (on a Mac, after a little while); restarting one applies it at once.`),
    ),
  )
}

// Whether anything of this account's has reported yet: what a new account is waiting to see
function connectedLine() {
  const sessions = [...app.sessions.values()].filter((s) => !s.ended).length
  const machines = app.machines.size
  if (!app.sessions.size && !machines) return h('p', { class: 'guide-status waiting' }, h('span', { class: 'spin', 'aria-hidden': 'true' }, '✻'), ' Waiting for your first session. It shows up here by itself, a few seconds after you start Claude Code on a computer you have set up.')
  const count = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`
  return h('p', { class: 'guide-status connected' }, '✓ Connected: ', [sessions ? count(sessions, 'session') + ' open' : '', machines ? count(machines, 'computer') + ' with the agent' : ''].filter(Boolean).join(', ') || 'your sessions have reported', '. ', h('a', { href: '#' }, 'See your sessions'))
}

// ---- What a computer is given: an API token to sign in with, and the account's key. Both
// are handed to it sealed, as it is connected with its code (openConnect): the token is made
// for it, named for it, and is what is taken back to disconnect it. Drawn on Account, under
// Computers: a connected computer is its token.

const dayOf = (ts) => new Date(ts).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
// (a day and the time of it, the year only where it is not this one)
const whenOf = (ts) => new Date(ts).toLocaleString(undefined, { ...(new Date(ts).getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' }), month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })

// The account's computers, by their tokens: each with when it was connected and last heard
// from, and Disconnect, which takes its token back. A token is made only as a computer is
// connected with its code: nothing else could give a computer the key that goes with it.
function computersPart(redraw) {
  const a = app.account
  const note = h('span', { class: 'form-note error' })
  const rows = (a.tokens ?? []).map((t) =>
    h(
      'div',
      { class: 'token-row api-token' + (t.expired ? ' off' : ''), 'data-token': t.id },
      h('div', null, h('b', null, t.name), h('div', { class: 'muted' }, [`since ${whenOf(t.createdAt)}`, t.lastUsedAt ? `last heard from ${whenOf(t.lastUsedAt)}` : 'not heard from yet', t.expiresAt && (t.expired ? `its token ran out ${dayOf(t.expiresAt)}` : `its token is good until ${dayOf(t.expiresAt)}`), `token ends …${t.hint}`].filter(Boolean).join(' · '))),
      h(
        'div',
        { class: 'token-actions' },
        h(
          'button',
          {
            type: 'button',
            class: 'ghost token-revoke',
            onclick: async () => {
              if (!(await ask(`Disconnect ${t.name}?`, { says: 'The API token it signs in with is taken back: from then on it is refused, and its plugin offers a code that connects it again.', yes: 'Disconnect', danger: true }))) return
              const r = await fetch('/api/account/tokens/' + t.id, { method: 'DELETE' }).catch(() => null)
              if (!r?.ok) return (note.textContent = (await r?.json().catch(() => null))?.error ?? 'The server could not be reached.')
              await loadAccount()
              redraw()
            },
          },
          'Disconnect',
        ),
      ),
    ),
  )
  return [
    h('p', { class: 'muted', 'data-part': 'computers-says' }, 'Each computer is given an API token of its own as it is connected, named for it, and signs in with that. A token only reports sessions here; it cannot sign in to this page. Disconnect a computer to take its token back.'),
    ...rows,
    !rows.length && h('p', { class: 'muted', 'data-part': 'tokens-none' }, 'No computer is connected yet.'),
    note,
  ]
}

// The page loaded again, to read everything with a key it has just been given
// Everything this page was sent so far it read with what it held then: it starts over
// with what it holds now. By loading again, on a device that keeps its key. One that
// holds it only while the page is open would lose it that way, and one that has just let
// go of it has something to say: there the page reads everything again as it stands.
async function startOver() {
  // (a key had here another way, as by starting afresh: the account's devices are no longer asked for this one)
  await withdrawAsking()
  const held = app.account && vault ? await vault.heldKey(app.account.user.id).catch(() => null) : null
  if (held?.own) return location.reload()
  app.views.clear()
  app.catalog.clear()
  app.projects.clear()
  app.projectOpen.clear()
  app.search = { q: '', seq: 0, data: null, open: new Set(), sessions: new Map(), hits: new Map(), by: 'title' }
  app.sawSealed = false
  if (await loadAccount()) enter()
}

// ---- What does not open here, and whose it is. Nothing of the key is on the server, so
// which device seals with another one is told only by what this browser's key opens, of
// what this page holds (a browser whose key does not open the list of the account's
// devices lets go of it: seeToDevice; so this browser's is the account's):
//   devices   each of the account's computers: whether what its agent says of it opens
//             (`card`: said again each time it says hello, so it is how the computer
//             stands now), and which of the sessions on it do not: the ones heard from
//             now (`running`) and the ones kept from before (`left`)
//   unplaced  the sessions that do not open and that no computer here says are its own:
//             a session's computer is named on its card, which is what does not open
//   favorites, marks   what a browser or a phone sealed: the names of the favorites, and
//             what was put on a session
// A thing counts where the key failed to open it, and it stands as "🔒 (encrypted)" and
// nothing else: not where it opened and says those words.
function unopened() {
  if (!app.key || !sealing) return { any: false, devices: [], unplaced: [], favorites: 0, marks: 0 }
  const all = [...app.sessions.values()]
  const running = (s) => s.online && !s.ended
  const devices = [...app.machines.values()].map((m) => {
    const its = all.filter((s) => s.machine === m.id)
    const shut = its.filter((s) => isLocked(s.card))
    return { m, card: isLocked(m.card), running: shut.filter(running), left: shut.filter((s) => !running(s)), opens: its.length - shut.length }
  })
  const unplaced = all.filter((s) => isLocked(s.card) && !app.machines.has(s.machine))
  const favorites = app.favorites.filter((f) => [f.title, f.project, f.where].some(isLocked)).length
  const marks = [...app.marks.values()].filter((m) => m.shut).length
  const any = unplaced.length > 0 || devices.some((d) => d.card || d.running.length || d.left.length) || favorites > 0 || marks > 0
  return { any, devices, unplaced, favorites, marks }
}
// How a computer stands, of what it sent: its agent seals with another key now
// ('other'), or did when it was last heard from ('was'); it has this browser's key, and
// sessions that started before it did are still running ('running') or only kept
// ('left'); or all of it opens ('fine')
const deviceStands = (d) => (d.card ? (d.m.online ? 'other' : 'was') : d.running.length ? 'running' : d.left.length ? 'left' : 'fine')

// What this page holds is looked at again as it changes: the line across the top says
// whether anything does not open, and the page that says whose it is is drawn again
// where it is the one showing. So a computer connected again is seen to open as it
// reports, with nothing pressed here.
function lookAgain() {
  const u = unopened()
  const ids = (list) => list.map((s) => s.id)
  const now = JSON.stringify([u.devices.map((d) => [d.m.id, machineName(d.m), d.m.online, d.card, ids(d.running), ids(d.left), d.opens]), ids(u.unplaced), u.favorites, u.marks])
  if (now === app.unopenedWas) return
  app.unopenedWas = now
  showNotices()
  if (location.hash.split('?')[0] === '#/account/unopened' && !el('account').hidden && app.account && el('account-body').querySelector('[data-part=unopened]')) renderUnopened()
}

// A favorite is kept with what its session was called, sealed, and stays when the
// account's sessions are cleared. After the account starts afresh nobody can open what it
// was called: each is named again under the new key, by what it was called where this
// browser still has the key that opened it, and otherwise by the start of its id, until
// its session next reports and says what it is called itself. `all` false: only what this
// browser can still read is sealed again; the rest is not its to name. `was`: what this
// browser held until now, which is what it can still read with.
async function renameFavorites(key, all = true, was = app.key) {
  const text = await fetch('/api/favorites').then((r) => (r.ok ? r.text() : '')).catch(() => '')
  let kept = []
  try {
    kept = JSON.parse(text).favorites ?? []
  } catch {}
  for (const f of kept) {
    const read = {}
    for (const k of ['title', 'project', 'where']) if (sealing.isSealed(f[k]) && (await vault.open(f[k], key, null)) === null) read[k] = await vault.open(f[k], was, null)
    const shut = Object.keys(read).filter((k) => all || typeof read[k] === 'string')
    if (!shut.length) continue
    // (each as it was, where this browser can still read it; what it cannot is the start of the id for a name, and nothing for the rest)
    const again = async (k) => {
      if (!shut.includes(k)) return f[k]
      const said = typeof read[k] === 'string' && read[k] ? read[k] : k === 'title' ? f.id.slice(0, 8) : ''
      return said ? vault.seal(said, key) : ''
    }
    await sendJson('/api/favorites', { id: f.id, machine: f.machine, title: await again('title'), project: await again('project'), where: await again('where') })
  }
}

// What the account has put on its sessions (marks) is sealed too, and stays when its
// sessions are cleared. After a new key each mark is sealed again under it, where
// this browser still has the key that opened it; one that nobody can open now is taken
// off. (A notification still to come is asked for again, its words under the new key.)
// `all` false: as for the favorites, one this browser cannot read is left as it is.
async function resealMarks(key, all = true, was = app.key) {
  const text = await fetch('/api/marks').then((r) => (r.ok ? r.text() : '')).catch(() => '')
  let kept = []
  try {
    kept = JSON.parse(text).marks ?? []
  } catch {}
  for (const raw of kept) {
    const sealed = ['title', 'project', 'where', 'name', 'label', 'color', 'remind'].filter((k) => sealing.isSealed(raw[k]))
    if (!sealed.length || (await Promise.all(sealed.map((k) => vault.open(raw[k], key, null)))).every((v) => v !== null)) continue
    const read = Object.fromEntries(await Promise.all(sealed.map(async (k) => [k, await vault.open(raw[k], was, null)])))
    const path = '/api/marks/' + encodeURIComponent(raw.id)
    if (sealed.some((k) => read[k] === null)) {
      if (all) await fetch(path, { method: 'DELETE' }).catch(() => {})
      continue
    }
    const m = markRead({ ...raw, ...read })
    await sendJson(path, await markBody(m, { name: m.name, label: m.label, color: m.color, remind: m.remind, notify: !!m.notice }, key), 'PUT')
  }
}

// ---- The account's key. One root for the account (seal.js): made by its first phone or
// browser, and given by one of the account's devices to another, sealed with a key the two
// made from a code the new one showed (pairing), which the server hands over and cannot
// open. The device that gives it keeps it under a passkey, and gives it only with that:
// Face ID, Touch ID, a PIN, a security key. Nothing typed makes a key, so nothing the
// server holds is anything to guess at, and nothing of the root or the passkey is sent to
// it. There is no copy of it anywhere else: where every device that had it is lost, the
// account starts afresh with another (startAfresh), and loses nothing its computers have.
//
// A new phone or browser, and a computer, are given it by pairing (seal.js, "Pairing"; the server's pairAsk): what is
// new shows a code, and it is typed on a device that has the key, under a passkey. The two make a key from the code by
// way of the server, which can make nothing of it, and what the new one is given is sealed with that key.
//   A browser or a phone with no key, signed in: shows six digits, and each of the account's devices that has the key
//   is told of it and asks for them (lookForPairings), then whether it is the person's own or borrowed.
//   A computer: its plugin shows nine digits in Claude Code, typed under Connect a computer (#/connect): the first
//   three are the server's, by which it is found.
const PAIR_EVERY_MS = 1000
const DEVICE_PAIRING = 'manyclaws device'
const COMPUTER_PAIRING = 'manyclaws computer'
const noPasskeys = () => !globalThis.PublicKeyCredential || !navigator.credentials?.create
// (the person said no to the passkey, or let it be: nothing was done)
const refused = (err) => err?.name === 'NotAllowedError' || err?.name === 'AbortError'
const pause = (ms) => new Promise((done) => setTimeout(done, ms))
const errorFrom = async (r) => (await r?.json().catch(() => null))?.error ?? 'the server could not be reached'
const spacedCode = (code) => String(code).replace(/(\d{3})(?=\d)/g, '$1 ')

// The code typed here, for what asked (`id`, whose half of the exchange is `point`): this side's half and its confirm
// go to it by way of the server, and its reply is waited for. { paired, said } where the code was the one it shows
// (`said`: what it sent, opened); { wrong, left } where it was not; throws why not otherwise.
async function pairAnswer(id, point, code, context) {
  const start = sealing.pairStart(false, code, context)
  let paired = null
  try {
    paired = sealing.pairFinish(start, sealing.fromB64(point))
  } catch {}
  if (!paired) throw new Error('what asked is not something ManyClaws makes')
  const r = await fetch(`/api/pairings/${id}/answer`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ point: sealing.toB64(start.mine), confirm: sealing.toB64(paired.confirm) }) }).catch(() => null)
  if (!r?.ok) throw new Error(await errorFrom(r))
  const until = Date.now() + 60_000
  while (Date.now() < until) {
    await pause(PAIR_EVERY_MS)
    const got = await fetch(`/api/pairings/${id}`).catch(() => null)
    if (got?.status === 404) throw new Error('it is no longer asking: its code ran out, or was used up')
    const seen = got?.ok ? await got.json().catch(() => null) : null
    if (seen?.declined) throw new Error('it was turned down on another of your devices')
    if (seen?.wrong) return { wrong: true, left: seen.left }
    if (seen?.reply) {
      let confirm = null
      try {
        confirm = sealing.fromB64(seen.reply.confirm)
      } catch {}
      // (a reply with the code's confirm and not this one's is something else answering: it is given nothing)
      if (!sealing.pairConfirmed(paired, confirm)) throw new Error('what answered did not make the same key from the code, so it was given nothing')
      return { paired, said: sealing.openPaired(paired, seen.reply.sealed) ?? {} }
    }
  }
  throw new Error('it did not answer within a minute: try again')
}
// What it is given, sealed with the key the two made: '' when it is there, or why not
async function pairGive(id, paired, value) {
  const r = await fetch(`/api/pairings/${id}/done`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sealed: sealing.sealPaired(paired, value) }) }).catch(() => null)
  return r?.ok ? '' : await errorFrom(r)
}

// This browser asking to join the account: a code made here, and the asking the server tells the account's devices of
async function askToJoin() {
  const code = sealing.pairCode(6)
  const start = sealing.pairStart(true, code, DEVICE_PAIRING)
  const r = await fetch('/api/pairings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'device', point: sealing.toB64(start.mine) }) }).catch(() => null)
  if (!r?.ok) throw new Error(await errorFrom(r))
  const got = await r.json()
  return { code, start, id: got.id, token: got.token, until: Math.min(got.until, Date.now() + 10 * 60_000), paired: null }
}
// This browser no longer asking (signed out, or left for later): the account's devices are told, and stop asking for it
async function withdrawAsking() {
  const w = app.waiting
  app.waiting = null
  if (w) await fetch(`/api/pairings/${w.id}`, { method: 'DELETE', headers: { 'x-pairing': w.token } }).catch(() => {})
}
// (and so where the page goes away, closed or left, as it is asking: the account's devices are not left asking for it.
// Sent as the page goes, which only a request kept alive past it is)
window.addEventListener('pagehide', () => {
  const w = app.waiting
  if (w) fetch(`/api/pairings/${w.id}`, { method: 'DELETE', headers: { 'x-pairing': w.token }, keepalive: true }).catch(() => {})
})
// And what comes of it: what it was given (for takeGiven), { declined } where it was turned down, or null where it ran
// out or `still()` says it is no longer waited for. A code typed that is not this one is answered as that.
async function joined(w, still) {
  const headers = { 'x-pairing': w.token, 'content-type': 'application/json' }
  while (still() && Date.now() < w.until) {
    const r = await fetch(`/api/pairings/${w.id}`, { headers }).catch(() => null)
    if (r?.status === 404) return null
    const seen = r?.ok ? await r.json().catch(() => null) : null
    if (seen?.declined) return { declined: true }
    if (seen?.answer && !w.paired) {
      let paired = null
      let right = false
      try {
        paired = sealing.pairFinish(w.start, sealing.fromB64(seen.answer.point))
        right = sealing.pairConfirmed(paired, sealing.fromB64(seen.answer.confirm))
      } catch {}
      const reply = right ? { confirm: sealing.toB64(paired.confirm), sealed: sealing.sealPaired(paired, { name: deviceLabel() }) } : { wrong: true }
      const put = await fetch(`/api/pairings/${w.id}/reply`, { method: 'PUT', headers, body: JSON.stringify(reply) }).catch(() => null)
      if (right && put?.ok) w.paired = paired
    }
    if (seen?.done && w.paired) return sealing.openPaired(w.paired, seen.done) ?? { broken: true }
    await pause(PAIR_EVERY_MS)
  }
  return null
}

// The root, opened on this device for the moment it takes: the person is asked for the passkey it is kept under.
// { root, made }, both to be let go of once they are used (vault.forget); throws with what to say where it is not opened.
async function unlocked() {
  if (!app.key) throw new Error('this browser does not have your key')
  if (!app.key.root) throw new Error('this browser keeps your key without a passkey, so it cannot do this: do it on one of your devices that keeps it under one')
  let root = null
  try {
    root = await vault.rootOf(app.key)
  } catch (err) {
    throw new Error(refused(err) ? 'the passkey was not given' : 'your key could not be opened here: ' + (err?.message || 'the passkey would not open it'))
  }
  const made = sealing.keysFromRoot(root)
  if (!made?.checker.every((b, i) => b === app.key.checker[i])) {
    root.fill(0)
    throw new Error('what this browser keeps under its passkey is not its key')
  }
  return { root, made }
}

// The root put away on this browser under a passkey of its own: { cred, wrapped }, or null where its authenticator has
// no secret to give for it (the browser then keeps the key without the root). Throws where no passkey was made.
async function passkeyFor(root) {
  if (noPasskeys()) return null
  const pk = await vault.makePasskey(app.account?.user.email ?? '', deviceLabel())
  if (!pk.prf) return null
  const locked = await vault.lockRoot(root, pk)
  pk.prf.fill(0)
  return locked
}

// A root taken on this browser, which goes on the list of the account's devices with it (`fresh`: on a new list, alone;
// else on the one the server has): { held }, or { why } where it could not be put there
async function takeRoot(root, locked, { fresh = false } = {}) {
  const u = app.account.user
  const made = sealing.keysFromRoot(root)
  const held = await vault.hold(made, { own: true, root: locked })
  const self = { key: held.device.key, name: deviceLabel(), at: Date.now(), ...(app.account.login ? { login: app.account.login } : {}) }
  app.listing = true
  const why = await putDevices(held, made.signer, (devices) => (fresh ? [self] : [...devices.filter((d) => d.key !== app.key?.device.key), self]))
  vault.forget(made)
  if (why) {
    app.listing = false
    return { why }
  }
  await vault.keepKey(u.id, held)
  await vault.dropBefore(u.id)
  await vault.forgetBefore(u.id)
  app.before = false
  app.listing = false
  return { held }
}

// The account's first key, made here: the root, under a passkey of this browser's own, and this browser alone on the
// list of the account's devices
async function makeKey(failed) {
  const root = sealing.newRoot()
  let locked = null
  try {
    locked = await passkeyFor(root)
  } catch (err) {
    root.fill(0)
    return failed(refused(err) ? 'no passkey was made, so no key either. Try again, and give Face ID, Touch ID, your device’s PIN or your security key when it is asked for' : err?.message || 'no passkey could be made')
  }
  if (!locked) {
    root.fill(0)
    return failed('this browser’s passkeys keep no secret to keep your key under. Make your key on your phone (sign in to ManyClaws there), then approve this browser from it')
  }
  const { why } = await takeRoot(root, locked, { fresh: true })
  if (why) {
    root.fill(0)
    return failed(`your key could not be kept: ${why}`)
  }
  root.fill(0)
  startOver()
}

// What another of the account's devices gave this one: put away here, and the page starts over with it. The root,
// where this is the person's own device, kept under a passkey of this browser's (without one, the key alone); the key
// and the checker alone where it is borrowed. And with either, this device's own signing key, which the device that
// approved it made and put on the list of the account's devices.
async function takeGiven(got, failed = (why) => tell('Not taken', sentence(why))) {
  const u = app.account?.user
  let seed = null
  try {
    seed = typeof got?.seed === 'string' ? sealing.fromB64(got.seed) : null
  } catch {}
  if (!u || got?.broken || seed?.length !== 32) return failed('what came back did not open with the key made with its code, so nothing of it was taken')
  let held = null
  if (typeof got.root === 'string') {
    const root = sealing.fromB64(got.root)
    const made = sealing.keysFromRoot(root)
    if (!made) return failed('what came back is not a key')
    let locked = null
    for (;;) {
      try {
        locked = await passkeyFor(root)
        break
      } catch {
        if (!(await ask('Keep your key under a passkey here?', { says: ['Without one this browser reads your sessions and asks things of your computers, but cannot approve your other devices.', 'Make one with Face ID, Touch ID, your device’s PIN or a security key.'], yes: 'Make a passkey', no: 'Not on this browser' }))) break
      }
    }
    held = await vault.hold(made, { own: true, seed, root: locked })
    vault.forget({ ...made, root })
  } else {
    const k = sealing.keysFromText(got.key)
    if (!k) return failed('what came back is not a key')
    held = await vault.hold(k, { own: false, seed })
  }
  seed.fill(0)
  held.since = Number(got.v) || 0
  await vault.keepKey(u.id, held)
  await vault.dropBefore(u.id)
  await vault.forgetBefore(u.id)
  app.before = false
  app.declined = false
  app.offList = false
  app.newKey = false
  startOver()
}

// A browser or a phone approved from this one: put on the list of the account's devices (with a signing key of its own,
// made here for it and given to it with the rest), and given the root, where it is the person's own (`own`), or only
// the key, for a day, where it is borrowed. `give`: what hands it what it is given (pairGive). '' when it is done, or
// why not.
async function approveDevice(give, name, own) {
  let opened
  try {
    opened = await unlocked()
  } catch (err) {
    return err.message
  }
  const { root, made } = opened
  const seed = crypto.getRandomValues(new Uint8Array(32))
  const key = sealing.toB64(sealing.verifyKey(seed))
  const at = Date.now()
  const until = own ? 0 : at + sealing.DEVICE_STAY_MS
  app.listing = true
  let why = await putDevices(app.key, made.signer, (devices) => [...devices, { key, name, at, ...(until ? { until } : {}) }])
  if (!why) {
    const given = own ? { root: sealing.toB64(root) } : { key: sealing.keysText(made), until }
    why = await give({ ...given, seed: sealing.toB64(seed), v: app.devicesList?.v ?? 0, account: String(app.account?.user.email ?? '') })
    // (one that was not handed over is no device of the account's: off the list again)
    if (why) await putDevices(app.key, made.signer, (devices) => devices.filter((d) => d.key !== key))
  }
  app.listing = false
  vault.forget({ ...made, root, seed })
  return why
}

// Asked, here: is this device to be given the key, and is it the person's own? Drawn into `box`, once the code it
// showed was typed here; `give` hands it what it is given, `done` is what is shown after.
function approveForm(box, give, name, done) {
  const note = h('span', { class: 'form-note', 'data-part': 'approve-note' })
  const go = h('button', { type: 'submit', class: 'primary', 'data-part': 'approve-go' }, 'Approve')
  const choice = (part, checked, ...says) => h('label', { class: 'guide-check' }, h('input', { type: 'radio', name: 'approve-whose', 'data-part': part, checked }), h('span', null, ...says))
  const mine = choice('approve-own', true, h('b', null, 'It’s mine. '), 'It keeps your key under a passkey of its own, and can approve your other devices too.')
  const notMine = choice('approve-other', false, h('b', null, 'It’s borrowed, or shared. '), 'It has your key while its page is open, and is one of your devices for a day: it cannot start sessions, or approve anything.')
  const form = h(
    'form',
    { class: 'guide-form', 'data-part': 'approve-form' },
    h('p', { 'data-part': 'approve-asks' }, 'Add ', h('b', null, name), ' to your devices?'),
    h('p', { 'data-part': 'approve-warns' }, `It is given your account’s key. Approve it only if ${name} is a phone or browser you have just signed in on yourself.`),
    h('fieldset', { class: 'device-whose' }, h('legend', null, 'Is it yours?'), mine, notMine),
    h('div', null, go, ' ', note),
  )
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault()
    go.disabled = true
    note.textContent = 'Asking for your passkey…'
    note.className = 'form-note'
    const why = await approveDevice(give, name, mine.querySelector('input').checked)
    if (why) {
      note.textContent = sentence(why)
      note.className = 'form-note error'
      go.disabled = false
      return
    }
    fill(box, h('p', { 'data-part': 'approve-done', class: 'guide-status connected' }, '✓ ', h('b', null, name), ' is one of your devices now: it opens your sessions in a moment.'), done)
  })
  fill(box, form)
  go.focus()
}

// ---- A phone or browser of the account's asking to join it (askToJoin, on that one): every page of the account's
// that has the key under a passkey is told (the server's 'pairing'), and asks for the code it shows, in a box over
// whatever is open. One at a time; Later leaves it until the page is next opened, Not me turns it away everywhere.
app.pairSkipped = new Set()
async function lookForPairings() {
  if (!app.key?.root || !app.account) return
  const r = await fetch('/api/pairings').catch(() => null)
  const list = r?.ok ? ((await r.json().catch(() => null))?.pairings ?? []) : null
  if (!list) return
  const asking = list.filter((x) => !app.pairSkipped.has(x.id) && !x.answering)
  // (drawn again where what is asking has changed, and it is not being answered here: one answered on another device,
  // or that ran out, goes from here too)
  if (app.pairing?.busy) return
  const ids = asking.map((x) => x.id).join()
  if (!asking.length) return closePairing()
  if (app.pairing?.ids !== ids) openPairing(asking)
}
function closePairing() {
  app.pairing = null
  if (el('pair-box').open) el('pair-box').close()
}
// Which one is asking, as the server saw it ask (the browser it asked from), and when
const askedAgo = (at) => {
  const min = Math.round((Date.now() - at) / 60_000)
  return min < 1 ? 'just now' : min === 1 ? 'a minute ago' : `${min} minutes ago`
}
function openPairing(asking) {
  const box = el('pair-body')
  const pairing = (app.pairing = { ids: asking.map((x) => x.id).join(), busy: false })
  let x = asking[0]
  const typed = h('input', { type: 'text', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: '7', placeholder: '000 000', 'data-part': 'pair-typed', class: 'pair-typed' })
  const note = h('p', { class: 'form-note', 'data-part': 'pair-note' })
  const go = h('button', { type: 'submit', class: 'primary', 'data-part': 'pair-go' }, 'Continue')
  const later = h('button', { type: 'button', class: 'ghost', 'data-part': 'pair-later', onclick: () => (asking.forEach((a) => app.pairSkipped.add(a.id)), closePairing()) }, 'Later')
  const notMe = h(
    'button',
    {
      type: 'button',
      class: 'ghost',
      'data-part': 'pair-decline',
      onclick: async () => {
        pairing.busy = true
        await fetch(`/api/pairings/${x.id}`, { method: 'DELETE' }).catch(() => null)
        pairing.busy = false
        app.pairing = null
        lookForPairings().catch(() => {})
      },
    },
    'Not me',
  )
  const what = (a) => `${deviceLabel(a.agent || '', false) || 'A browser'}, asked ${askedAgo(a.at)}`
  // (one asking: said which; more than one: which it is is picked, the newest first)
  const which =
    asking.length === 1
      ? h('p', { class: 'muted', 'data-part': 'pair-which', 'data-pairing': x.id }, what(x))
      : h(
          'fieldset',
          { class: 'device-whose', 'data-part': 'pair-which' },
          h('legend', null, `${asking.length} are asking. Which one is it?`),
          ...asking.map((a, i) =>
            h('label', { class: 'guide-check' }, h('input', { type: 'radio', name: 'pair-which', 'data-pairing': a.id, checked: i === 0, onchange: () => (x = a) }), h('span', null, what(a))),
          ),
        )
  const failed = (why) => ((note.textContent = sentence(why)), (note.className = 'form-note error'), (go.disabled = false), (pairing.busy = false))
  const form = h(
    'form',
    { class: 'guide-form', 'data-part': 'pair-form' },
    h('h2', { 'data-part': 'pair-title' }, asking.length === 1 ? 'A phone or browser is asking to join your account' : 'Phones or browsers are asking to join your account'),
    which,
    h('p', { 'data-part': 'pair-asks' }, 'If you have just signed in to ManyClaws on it, enter the code it shows:'),
    typed,
    note,
    h('div', { class: 'pair-buttons' }, go, later, notMe),
  )
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault()
    const code = typed.value.replace(/\D/g, '')
    if (code.length !== 6) return failed('the code is six digits')
    go.disabled = true
    pairing.busy = true
    note.textContent = 'Checking…'
    note.className = 'form-note'
    let went
    try {
      went = await pairAnswer(x.id, x.point, code, DEVICE_PAIRING)
    } catch (err) {
      return failed(err.message)
    }
    if (went.wrong) {
      typed.select()
      return failed(went.left ? `that is not the code it shows: ${went.left} ${went.left === 1 ? 'try' : 'tries'} left` : 'that is not the code it shows, and it has had its three tries: it shows a new code to try again with')
    }
    const name = String(went.said?.name || 'A browser').slice(0, 60)
    approveForm(box, (value) => pairGive(x.id, went.paired, value), name, h('div', { class: 'pair-buttons' }, h('button', { type: 'button', class: 'primary', onclick: closePairing }, 'Done')))
  })
  fill(box, form)
  if (!el('pair-box').open) el('pair-box').showModal()
  typed.focus()
}
el('pair-box').addEventListener('close', () => {
  // (shut with Escape: as Later)
  if (app.pairing && !app.pairing.busy) for (const id of app.pairing.ids.split(',')) app.pairSkipped.add(id)
  app.pairing = null
})

// What a browser with no key is shown, as it comes in and under Account: how it gets the key. Drawn into `box`, and
// again by `redraw`.
async function drawKeyless(box, redraw) {
  fill(box, h('p', { class: 'muted' }, 'Reading…'))
  const kept = await devicesKept()
  const note = h('p', { class: 'form-note', 'data-part': 'key-note' })
  const failed = (why) => ((note.textContent = sentence(why)), (note.className = 'form-note error'))
  if (kept === null) return fill(box, h('p', { class: 'form-note error' }, 'The server could not be reached. '), h('button', { type: 'button', class: 'ghost', onclick: redraw }, 'Try again'))
  const was = app.offList
    ? h('p', { class: 'guide-status', 'data-part': 'key-was' }, 'This browser was taken off your account’s devices, or its day as one of them is over, so it let go of your key.')
    : app.newKey
      ? h('p', { class: 'guide-status', 'data-part': 'key-was' }, 'Your account was started afresh with a new key since this browser was given one, so it let go of the one it had.')
      : null
  // No key yet: this is the account's first device
  if (!kept) {
    const make = h('button', { type: 'button', class: 'primary', 'data-part': 'key-make' }, 'Make your account’s key')
    make.addEventListener('click', async () => {
      make.disabled = true
      note.textContent = 'Asking for a passkey…'
      note.className = 'form-note'
      await makeKey(failed)
      make.disabled = false
    })
    return fill(
      box,
      was,
      // (an account of before whose list of devices is gone: what its passphrase made is not carried over here either)
      app.before && !was && h('p', { 'data-part': 'key-before' }, h('b', null, 'ManyClaws no longer uses a passphrase.'), ' The key made from yours is not carried over: your account’s key is made here, now.'),
      h('p', { 'data-part': 'key-first' }, 'Your sessions are end-to-end encrypted. The key is made here and kept only on your devices, never on the server. This browser protects it with a passkey, like Face ID or Touch ID. Every other device gets the key only when you approve it, one by one, from a device that already has it.'),
      noPasskeys() ? h('p', { class: 'form-note error', 'data-part': 'key-no-passkeys' }, 'This browser has no passkeys. Make your key on your phone instead (sign in to ManyClaws there), then approve this browser from it.') : h('div', null, make),
      note,
    )
  }
  // The account has a key: one of its devices that has it approves this one, with the code shown here
  let w = app.waiting && app.waiting.until > Date.now() + 30_000 ? app.waiting : null
  if (!w && !app.declined) {
    try {
      // (once, wherever it is drawn: the card and the account's page may both be drawing it at once)
      w = await (app.joining ??= askToJoin()
        .then((got) => (app.waiting = got))
        .finally(() => (app.joining = null)))
    } catch (err) {
      return fill(box, was, h('p', { class: 'form-note error' }, sentence('your other devices could not be asked: ' + err.message)), h('button', { type: 'button', class: 'ghost', onclick: redraw }, 'Try again'))
    }
  }
  const code = w ? h('p', { class: 'pair-code', 'data-part': 'key-code' }, spacedCode(w.code)) : null
  if (w && !w.asking) {
    w.asking = true
    joined(w, () => !app.key && app.waiting === w).then((got) => {
      w.asking = false
      if (got?.declined) {
        app.waiting = null
        app.declined = true
        return redraw()
      }
      if (got) return takeGiven(got)
      if (app.waiting === w && !app.key) {
        app.waiting = null
        redraw()
      }
    })
  }
  // (turned down on one of them: asked again only when the person says)
  const again = h('button', { type: 'button', class: 'ghost', 'data-part': 'key-ask-again', onclick: () => ((app.declined = false), redraw()) }, 'Ask again')
  const waiting = app.declined ? h('p', { class: 'form-note error', 'data-part': 'key-declined' }, 'That was turned down on another of your devices. ', again) : h('p', { class: 'muted', 'data-part': 'key-waiting' }, 'Waiting for it to be approved… The code works for ten minutes, and another is shown after.')
  // Or, with no device that has it, afresh
  const afresh = h('button', { type: 'button', class: 'ghost', 'data-part': 'key-afresh', onclick: () => startAfresh() }, 'Start afresh with a new key')
  // A browser that held a key of before, made from a passphrase: the account starts afresh once, which is said first, with
  // what it does. (It cannot tell whether that was done already, on another of the account's devices: the list of them
  // opens with neither key here. So being approved from one is said too, after.)
  if (app.before) {
    const start = h('button', { type: 'button', class: 'primary', 'data-part': 'key-afresh', onclick: () => startAfresh() }, 'Start afresh')
    return fill(
      box,
      h('p', { 'data-part': 'key-before' }, h('b', null, 'ManyClaws no longer uses a passphrase.'), ' Your account’s key is a random one now, made on one of your devices and kept there under a passkey (Face ID, Touch ID, your device’s PIN or a security key). The key made from your passphrase is not carried over, so your account starts afresh once, with a new key:'),
      h(
        'ul',
        { class: 'key-before', 'data-part': 'key-before-does' },
        h('li', null, 'What the server kept of your sessions is removed. Your computers still have their sessions, and show them again once they are connected.'),
        h('li', null, 'Your favorites stay, and are named again as their sessions next report. The names, labels, colors and reminders you put on sessions were sealed with the old key, and are removed.'),
        h('li', null, 'Your other phones and browsers are approved again, from this one.'),
        h('li', null, 'Each computer is connected again, with the code its plugin shows, once its plugin and agent are moved to this version: the page says which, and how.'),
      ),
      noPasskeys() ? h('p', { class: 'form-note error', 'data-part': 'key-no-passkeys' }, 'This browser has no passkeys. Start afresh on your phone instead (sign in to ManyClaws there), then approve this browser from it.') : h('div', null, start),
      note,
      h('p', { class: 'key-before-then', 'data-part': 'key-approve' }, h('b', null, 'Started afresh already, on another of your devices?'), ' It is asking you there to approve this browser: enter this code in it.'),
      code,
      waiting,
    )
  }
  fill(
    box,
    was,
    h('p', { 'data-part': 'key-approve' }, 'Your account’s key is on your other devices. Each of them that keeps it under a passkey is asking you now to approve this browser (open ManyClaws on one, or tap its notification): enter this code there.'),
    code,
    waiting,
    h('details', { 'data-part': 'afresh-ask' }, h('summary', null, 'I have no other device with it'), h('p', null, 'Start afresh with a new key. Your computers still have their sessions, and show them again once each is connected with the code its plugin shows. What you put on sessions here (their names, labels, colors and reminders) was sealed with the old key, and is removed.'), afresh),
    note,
  )
}

// The account given a new key, made here: what can no longer be opened goes, every other device and computer has to be
// given the new one, and the page starts over with it. For an account whose every device is lost, or may be in someone
// else's hands.
async function startAfresh() {
  const yes = await ask('Start afresh with a new key?', {
    says: [
      'Your account is given a new key, made on this browser and kept under a passkey here. What is kept sealed on the server can no longer be opened, so it is removed: your stored sessions (your computers still have them), and the names of your favorites and what you put on your sessions, where this browser cannot read them to seal them again.',
      'Every other phone and browser lets go of the key it had and has to be approved again, and every computer is disconnected (its API token is taken back): connect each again with the code its plugin shows.',
    ],
    yes: 'Start afresh',
    danger: true,
  })
  if (!yes) return
  const root = sealing.newRoot()
  let locked = null
  try {
    locked = await passkeyFor(root)
  } catch (err) {
    root.fill(0)
    return void tell('Not started afresh', refused(err) ? 'No passkey was made, so no key either: nothing was changed.' : sentence(err?.message || 'No passkey could be made.'))
  }
  if (!locked) {
    root.fill(0)
    return void tell('Not started afresh', 'This browser has no passkey that can keep your key. Do this on your phone, or on a browser that has one.')
  }
  const was = app.key
  const { why, held } = await takeRoot(root, locked, { fresh: true })
  if (why) {
    root.fill(0)
    return void tell('Not started afresh', `The list of your devices could not be written: ${why}. Nothing was changed.`)
  }
  await fetch('/api/sessions', { method: 'DELETE' }).catch(() => {})
  // (what this browser sealed itself with the key it had, a favorite's name and what was put on a session, goes under the
  // new one: the server keeps neither up with its session, having read none of it)
  await renameFavorites(held, true, was)
  await resealMarks(held, true, was)
  // (every computer: its token taken back, so that its plugin asks to be connected again)
  const tokens = await fetch('/api/account/tokens').then((r) => (r.ok ? r.json() : null)).catch(() => null)
  for (const t of tokens?.tokens ?? []) await fetch('/api/account/tokens/' + encodeURIComponent(t.id), { method: 'DELETE' }).catch(() => {})
  root.fill(0)
  startOver()
}

// Account, Browsers: what this browser holds of the key, and what it can do with it
function keyPart(redraw) {
  const box = h('div', { 'data-part': 'key-part' })
  if (!app.key) {
    drawKeyless(box, redraw)
    return [box]
  }
  const k = app.key
  fill(
    box,
    h(
      'p',
      { 'data-part': 'key-here', class: 'guide-status connected' },
      k.root ? '✓ This browser has your account’s key, kept under a passkey of its own: it can approve your other devices. ' : k.own ? '✓ This browser has your key. It keeps it without a passkey, so it cannot approve your other devices: do that on one that keeps it under one. ' : '✓ This browser has your key while this page is open: it is borrowed, and one of your devices for a day. ',
    ),
    unopened().any && h('p', { 'data-part': 'key-other', class: 'guide-status' }, 'Some of what is kept here for your account was sealed with another key than this browser’s, so it cannot be opened here. ', h('a', { href: '#/account/unopened', 'data-part': 'key-other-link' }, 'See which, and what to do')),
    k.own && h('details', { 'data-part': 'afresh-ask' }, h('summary', null, 'Start afresh with a new key'), h('p', null, 'Only if every other device that has your key is lost, or may be in someone else’s hands. Your computers keep their sessions; what you put on sessions here is removed.'), h('button', { type: 'button', class: 'ghost', 'data-part': 'key-afresh', onclick: () => startAfresh() }, 'Start afresh')),
  )
  return [box]
}

// ---- The account's devices: its phones and browsers. Each signs what it asks of the
// account's computers with a key of its own (keys.js), and a computer goes by it because
// the list of the account's devices has it. The list is signed with the root's signer,
// which a device makes from the root only while it signs, with its passkey given for it,
// and sealed: the server keeps it as one more sealed thing, and the account's computers
// read it from there. So a device is put on the list as another approves it, and is taken
// off it from any other that keeps the root: what it asks is refused from then on, by
// every computer, and nothing else of the account's has to change.

// The list as the server has it, sealed: '' where there is none, null where the server did not say
// (read as it came, not opened on the way: it is handed back as it was, to say which list a new one replaces)
async function devicesKept() {
  const text = await fetch('/api/devices').then((r) => (r.ok ? r.text() : null)).catch(() => null)
  try {
    return text === null ? null : (JSON.parse(text).devices ?? '')
  } catch {
    return null
  }
}

// The list changed by `change` and signed again with the root's signer, in place of
// the one the server has: '' when it is kept, or why it is not. Another device may change
// it at the same moment: the server takes a list only in place of the one it was made
// from, so it is made again from the newer one.
async function putDevices(held, signer, change, more = {}) {
  // (the list this browser is on, by the key it has had until now: one older than that is not built on, keys.js)
  const since = Math.max(held.since ?? 0, app.key?.checker?.every((b, i) => b === held.checker[i]) ? (app.key.since ?? 0) : 0)
  for (let tries = 0; tries < 4; tries++) {
    const was = await devicesKept()
    if (was === null) return 'the server could not be reached'
    let devices
    try {
      devices = await vault.devicesAgain(was, held, signer, change, Date.now(), since, more)
    } catch (err) {
      if (err instanceof vault.OlderList) return err.message
      throw err
    }
    const r = await fetch('/api/devices', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ devices, was }) }).catch(() => null)
    if (r?.ok) {
      // (which list this device is on from: one older than that says nothing of it, whoever hands it over)
      const list = await vault.readDevices(devices, held)
      if (sealing.deviceIn(list, held.device.key)) held.since = list.v
      // (and what the list says the owner allowed, and who may start sessions, as it stands now)
      if (held === app.key) app.devicesList = list
      return ''
    }
    if (r?.status !== 409) return (await r?.json().catch(() => null))?.error ?? 'the server could not be reached'
  }
  return 'the list of them kept changing as it was written'
}

// The list signed again here, changed by `change` (and `more`), with the root opened for it by this browser's passkey:
// '' when it is kept, or why not
async function signDevicesHere(change, more) {
  let opened
  try {
    opened = await unlocked()
  } catch (err) {
    return err.message
  }
  const why = await putDevices(app.key, opened.made.signer, change, more)
  vault.forget({ ...opened.made, root: opened.root })
  return why
}

// A device is one of the account's while the list has it. One the list no longer has
// (taken off it from another device, or on it for a day that is over) lets go of what it
// holds: every computer refuses what it asks anyway, and its key is not left where it is
// no longer wanted. So does one whose key does not open the list at all: the account was
// started afresh with a new key on another device, and this one's opens nothing new. (A
// list older than the one this browser was put on says nothing of it: anyone signed in,
// or the server, could hand that one over again, and it was written before this device
// was one.)
async function seeToDevice() {
  const held = app.key
  const id = app.account?.user.id
  // (not while this page is itself writing the list: it is on its way onto it, or off it, and says so itself)
  if (!id || !held || app.listing) return
  const kept = await devicesKept()
  if (!kept || app.key !== held || app.listing) return
  const list = await vault.readDevices(kept, held)
  if (list && (list.v < (held.since ?? 0) || sealing.deviceIn(list, held.device.key))) return
  await vault.dropKey(id)
  if (list) app.offList = true
  else app.newKey = true
  startOver()
}

// The account's devices, on its page: each phone and browser that was approved, since
// when, the way to add another from here, and the way to take one off. Taking one off is
// signing the list again without it, which takes the root: so this browser's passkey is
// asked for. The device taken off is signed out too, where the list says by what name its
// sign-in has on the server (kept sealed with it): so it reads no more of the account
// either.
function devicesPart(redraw) {
  const u = app.account.user
  const says = h('p', null, 'The phones and browsers that have your key. Each asks things of your computers with a key of its own, which never leaves it, and your computers do what one of these asks and nobody else: not the server, and not a device you have removed. A lost phone is removed here, from any other device that keeps your key under a passkey, and your key stays as it is.')
  if (!app.key) return [says, h('p', { class: 'muted', 'data-part': 'devices-locked' }, 'They are listed here once this browser has your key.')]
  // (another is added by signing in to ManyClaws on it: it shows a code, and this page asks for it)
  const add = app.key.root && h('p', { class: 'muted', 'data-part': 'device-add' }, 'To add a phone or browser, sign in to ManyClaws on it. It shows a code, and this page asks you for it.')
  const box = h('div', { 'data-part': 'devices' }, h('p', { class: 'muted' }, 'Reading…'))
  const day = (ts) => new Date(ts).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
  const hour = (ts) => new Date(ts).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
  const remove = async (d, here) => {
    const name = d.name || 'this device'
    const yes = await ask(here ? 'Remove this device from your devices?' : `Remove ${name} from your devices?`, {
      says: [
        here ? 'This browser lets go of your key, and what it asks of your computers is refused from then on. To use it again, approve it again from another of your devices.' : `What ${name} asks of your computers is refused from then on, and it is signed out. Your computers and your other devices are not touched.`,
        !here && 'Your encryption key stays as it is. If that device may be in someone else’s hands, start afresh with a new key afterwards as well (Account, Browsers): a device that kept the old one cannot read with that.',
        'Your passkey is asked for: the list of your devices is signed with your key.',
      ],
      yes: 'Remove',
      danger: true,
    })
    if (!yes) return
    app.listing = here
    const why = await signDevicesHere((devices) => devices.filter((x) => x.key !== d.key))
    if (why) return void ((app.listing = false), tell('Not removed', sentence(why)))
    if (here) {
      await vault.dropKey(u.id)
      app.listing = false
      return void startOver()
    }
    // (its sign-in is ended too, where the list says which it is)
    if (typeof d.login === 'string' && d.login) await fetch('/api/account/logins/' + encodeURIComponent(d.login), { method: 'DELETE' }).catch(() => {})
    draw()
  }
  const draw = async () => {
    const kept = await devicesKept()
    if (kept === null) return fill(box, h('p', { class: 'form-note error' }, 'The server could not be reached.'))
    const list = kept ? await vault.readDevices(kept, app.key) : null
    if (!list) return fill(box, h('p', { class: 'muted', 'data-part': 'devices-none' }, kept ? 'The list kept here does not open with this browser’s key.' : 'No phone or browser is on the list yet.'))
    const now = Date.now()
    fill(
      box,
      ...list.devices
        .filter((d) => !(d.until && now > d.until))
        .map((d) => {
          const here = d.key === app.key.device.key
          return h(
            'div',
            { class: 'person', 'data-device': d.key, 'data-here': here ? 'yes' : 'no' },
            h('div', null, h('b', null, d.name || 'A device'), here ? ' (this one)' : '', h('div', { class: 'muted', 'data-part': 'device-starts' }, d.until ? 'cannot start sessions on your computers' : d.start === false ? 'starting sessions on your computers is turned off' : 'may start sessions on your computers'), h('div', { class: 'muted' }, [`since ${day(d.at)}`, d.until ? `not its owner’s own: one of them until ${hour(d.until)}` : ''].filter(Boolean).join(' · '))),
            // (one that is its owner's own may start sessions on the account's computers unless that is turned off, with the passkey)
            !app.key.root || d.until ? null : h('button', { type: 'button', class: 'ghost', 'data-part': 'device-start', onclick: () => startsOrNot(d) }, d.start === false ? 'Let it start sessions' : 'Stop it starting sessions'),
            (app.key.root || here) && h('button', { type: 'button', class: 'ghost', 'data-part': 'device-remove', onclick: () => remove(d, here) }, 'Remove'),
          )
        }),
    )
  }
  // Whether a device may start sessions on the account's computers: signed into the list with the root
  const startsOrNot = async (d) => {
    const name = d.name || 'this device'
    const on = d.start === false
    const yes = await ask(on ? `Let ${name} start sessions on your computers?` : `Stop ${name} starting sessions on your computers?`, {
      says: [on ? `${name} can then start a new session on any of your computers that allows it, and pick up one that has ended.` : `${name} can still read your sessions, reply to the ones that are running, and answer what they ask. It cannot start a new one, or pick up one that has ended.`, 'Your passkey is asked for: the list of your devices is signed with your key.'],
      yes: on ? 'Let it' : 'Stop it',
    })
    if (!yes) return
    const why = await signDevicesHere((devices) => devices.map((x) => (x.key !== d.key ? x : on ? (({ start: _, ...rest }) => rest)(x) : { ...x, start: false })))
    if (why) return void tell('Not changed', sentence(why))
    draw()
  }
  draw()
  return [says, box, add]
}

// What the server keeps of the account's sessions, why, and the way to clear all of it.
// A session that is running is asked for its chat again and has it back in a moment; one
// that is not is gone from here until it next runs. Nothing on a computer is touched.
function keptPart(redraw) {
  const a = app.account
  const days = a.retainDays ?? 14
  // (where only sealed sessions are taken, a computer sends nothing until it has the key: with none made, none does)
  const again = 'as they connect'
  const note = h('span', { class: 'form-note', 'data-part': 'kept-note' }, app.keptCleared ?? '')
  const clear = h(
    'button',
    {
      type: 'button',
      class: 'ghost',
      'data-part': 'kept-clear',
      onclick: async () => {
        if (!(await ask('Clear everything the server keeps of your sessions?', { says: 'A session that is running sends its chat again in a moment. One that is not running is gone from this page until it next runs. Nothing on your computers is touched.', yes: 'Clear', danger: true }))) return
        clear.disabled = true
        const r = await fetch('/api/sessions', { method: 'DELETE' }).catch(() => null)
        const out = await r?.json().catch(() => null)
        clear.disabled = false
        if (!r?.ok) {
          note.textContent = out?.error ?? 'The server could not be reached.'
          note.className = 'form-note error'
          return
        }
        const gone = Math.max(0, out.sessions)
        app.keptCleared = gone ? `Cleared: ${gone} session${gone === 1 ? '' : 's'}. Your computers send them again ${again}.` : 'There was nothing to clear.'
        await loadAccount()
        redraw()
      },
    },
    'Clear stored sessions',
  )
  return [
    h(
      'p',
      { 'data-part': 'kept-says' },
      `What your sessions say is kept here for ${days} days after a session is last heard from, so you can read a session while its computer is asleep or restarting, and sooner than the computer could send it. `,
      'It is kept encrypted: only your own devices can open it, with your account’s key. ',
      `You can clear all of it whenever you like. Your computers send their sessions again ${again}.`,
    ),
    h('div', null, clear, ' ', note),
  ]
}

// Where the plugin reports unless a computer names another server (MANYCLAWS_URL)
const PLUGIN_HOME = 'https://manyclaws.dev'
// What a computer needs: Claude Code for the plugin, and Node.js for the agent, as the guide has them
const NEEDS = { claude: '2.1.287', node: '22.13' }

// How a computer is set up is the same for everyone, and so is what this page says of it:
// what it needs; the plugin installed by hand, the code it shows there typed here and
// approved with this browser's passkey, and the agent; how it is taken off again; and,
// last, the line to paste into Claude Code there instead, which installs the plugin from
// the guide (the server's /setup, which has nothing of anyone's in it). Nothing of the
// account's is in any of it. This browser has to have the key, under a passkey, to approve
// a computer: where it has not, that is what the page shows first.
function renderSetup() {
  const a = app.account
  if (!a) return
  const guide = a.server + '/setup'
  // (the plugin's folder is named for its version: the one the server hands out, as the guide has it)
  const folder = `~/.claude/plugins/cache/manyclaws/manyclaws/${app.latest?.plugin ?? '<version>'}`
  const body = el('setup-body')
  const at = body.scrollTop
  const steps = (...li) => h('ol', { class: 'shut-steps' }, ...li.filter(Boolean).map((x) => h('li', null, ...[x].flat())))
  fill(
    body,
    accountHead('Set up a computer', 'Connect a computer', 'Each computer you run Claude Code on is connected with a code its ManyClaws plugin shows there: you type it here and approve it with your passkey. Nothing of yours is typed into Claude Code.'),
    h('div', { id: 'setup-status' }, connectedLine()),
    // (this browser approves it, with the key under its passkey: where it has none, how it gets it, first)
    !app.key?.root &&
      accountPart(
        'Your key, on this browser',
        { id: 'setup-key' },
        ...(app.key ? [h('p', { 'data-part': 'setup-key' }, 'This browser has your key, but not under a passkey, so it cannot approve a computer. Type the computer’s code on one of your devices that keeps it under one.')] : keyPart(renderSetup)),
      ),
    accountPart(
      'What it needs',
      { id: 'setup-needs' },
      h(
        'ul',
        { class: 'shut-steps' },
        h('li', { 'data-part': 'needs-claude' }, `Claude Code ${NEEDS.claude} or later on the computer, in a terminal, VS Code or the desktop app.`),
        h('li', { 'data-part': 'needs-node' }, `Node.js ${NEEDS.node} or later, only for starting sessions on it from your phone (the agent). macOS, Linux or Windows, where the agent is installed from Git Bash.`),
        h('li', { 'data-part': 'needs-key' }, 'A phone or browser signed in here that keeps your key under a passkey, to approve the computer.'),
      ),
    ),
    accountPart(
      'Install by hand',
      { id: 'setup-hand' },
      h('p', null, 'In a terminal on the computer:'),
      steps(
        // (the plugin reports to manyclaws.dev unless the computer names another server)
        a.server !== PLUGIN_HOME && ['Say where this server is: in ', h('code', null, '~/.claude/settings.json'), ', give ', h('code', null, 'env'), ' this entry, keeping whatever else the file holds:', codeBox(`"env": { "MANYCLAWS_URL": "${a.server}" }`)],
        ['Add the marketplace and install the plugin, from the public repository github.com/redimaker/manyclaws:', codeBox('claude plugin marketplace add redimaker/manyclaws\nclaude plugin install manyclaws@manyclaws'), 'The install reports options that are “not yet set”: connecting the computer sets them.'],
        'Start a new Claude Code session there, in a terminal, VS Code or the desktop app. It shows a code of nine digits.',
        'Enter it under Connect a computer, here or on your phone, and approve the computer with your passkey.',
      ),
      h('p', { 'data-part': 'setup-connect' }, h('a', { href: '#/connect', class: 'primary button-link' }, 'Connect a computer')),
      h('h3', null, 'Starting sessions from your phone'),
      h('p', { 'data-part': 'setup-agent' }, 'That is the agent’s, a small background service, and it is up to you. Turn it on from the computer’s gear on your page, with Let my phone start sessions on it, or install it by hand from the plugin’s folder (on Windows, in Git Bash):'),
      codeBox(`p=${folder}\nbash "$p/agent/install.sh" --from "$p" --auto-folders`),
    ),
    accountPart(
      'Uninstall',
      { id: 'setup-remove' },
      steps(
        ['On the computer, remove the agent, if it has it (on Windows, in Git Bash):', codeBox('bash ~/.manyclaws/agent/install.sh --uninstall')],
        ['Then the plugin:', codeBox('claude plugin uninstall manyclaws@manyclaws')],
        ['Disconnect the computer under ', h('a', { href: '#/account' }, 'Settings, Account'), ', Computers: what it sends is refused from then on.'],
      ),
    ),
    accountPart(
      'With Claude Code',
      { id: 'setup-device' },
      // (what Claude Code cannot see to for itself: whether the computer has what it needs, and how to tell)
      h('p', { 'data-part': 'setup-check' }, 'Claude Code can do the install for you. First check that the computer has what it needs, in a terminal there:'),
      codeBox('claude --version\nnode --version'),
      h('p', { 'data-part': 'setup-versions' }, `Claude Code needs to say ${NEEDS.claude} or later. Node.js, v${NEEDS.node} or later, is needed only for starting sessions from your phone.`),
      // (one line pasted into Claude Code there, which has nothing of the account's in it)
      h('p', { 'data-part': 'setup-say' }, 'Then start Claude Code there and paste this:'),
      codeBox(`Read ${guide}.md and set this computer up.`),
      // (what the person does themselves: the rest is Claude Code's, by the guide)
      h('p', { 'data-part': 'setup-where' }, 'Claude Code installs the plugin from the guide. Then start a new Claude Code session there: it shows a code of nine digits. Enter it under ', h('a', { href: '#/connect' }, 'Connect a computer'), ', here or on your phone, and approve the computer.'),
      // (and the guide itself, which has the rest: keeping it up to date, installing from source, and what is sent)
      h('p', null, h('a', { href: guide, target: '_blank', rel: 'noopener', id: 'setup-guide' }, 'The whole guide'), ': keeping it up to date, installing from source, and what is sent.'),
    ),
  )
  body.scrollTop = at
}

// Something secret of the account's: its end shown, all of it at a click, and copied
function secretRow(label, value, what, ...more) {
  const hidden = '••••••••' + value.slice(-6)
  const shown = h('code', { class: 'token' }, hidden)
  return h(
    'div',
    { class: 'token-row' },
    h('div', null, h('b', null, label), h('div', { class: 'muted' }, what)),
    h(
      'div',
      { class: 'token-actions' },
      shown,
      h('button', { type: 'button', class: 'ghost', onclick: () => (shown.textContent = shown.textContent === value ? hidden : value) }, 'Show'),
      h('button', { type: 'button', class: 'ghost', onclick: () => copyText(value) }, 'Copy'),
      ...more.filter(Boolean),
    ),
  )
}

// Who an account is, said in a line: its email, which is all the name it has (the
// server's first account has none until it is given one)
const accountSays = (u) => [u.email, u.admin ? 'admin of this server' : ''].filter(Boolean).join(' · ')

// A form on the account's pages, which sends and says how it went: `send` gives why
// not, or nothing, and `saved` is what comes after
function accountForm(fields, button, send, saved) {
  const note = h('span', { class: 'form-note' })
  const f = h('form', { class: 'guide-form' }, ...fields, h('div', null, h('button', { type: 'submit', class: 'primary' }, button), ' ', note))
  f.addEventListener('submit', async (ev) => {
    ev.preventDefault()
    note.textContent = ''
    note.className = 'form-note'
    const why = await send(Object.fromEntries(new FormData(f))).catch((err) => err.message || 'That did not work.')
    if (why) {
      note.textContent = why
      note.classList.add('error')
    } else {
      note.textContent = 'Saved.'
      await loadAccount()
      saved()
    }
  })
  return f
}
const accountField = (label, attrs) => h('label', { class: 'guide-field' }, label, h('input', attrs))
// Sends a change to the account: why not, in the server's words, or nothing
async function accountPut(path, method, body) {
  const r = await fetch(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).catch(() => null)
  return r?.ok ? '' : ((await r?.json().catch(() => null))?.error ?? 'The server could not be reached.')
}
// What an account's page opens with where it is dressed as the site (site/account.css):
// a word over it, what the page is, and a line under
const accountHead = (tag, title, lede) => h('header', { class: 'acct-head' }, h('p', { class: 'acct-tag' }, tag), h('h1', null, title), lede && h('p', { class: 'acct-lede' }, lede))
// A part of an account's page: what it is called, and what it has
const accountPart = (title, attrs, ...body) => h('section', { class: 'acct-part', ...attrs }, h('h2', null, title), h('div', { class: 'acct-body' }, ...body))
// The parts of the account's page as renderAccount draws them, in its order, for Settings to list beside it: each one's
// id, what it is called there, and where not every account has it, whether this one does
const ACCOUNT_PARTS = [
  ['sign-in', 'Email and password'],
  ['subscription', 'Subscription', (a) => !!a.billing?.on],
  ['computers', 'Computers'],
  ['browsers', 'Browsers'],
  ['kept', 'Stored sessions'],
  ['server-token', 'This server', (a) => !!a.agentToken],
  ['sign-out', 'Sign out'],
  ['admin', 'People', (a) => !!a.user?.admin],
]

function renderAccount() {
  const a = app.account
  if (!a) return
  const u = a.user
  const sessions = Math.max(0, a.sessions)
  el('account-sub').textContent = accountSays(u)
  const form = (fields, button, send) => accountForm(fields, button, send, renderAccount)
  // The password is set or changed on a page of its own (renderPassword): here is whether
  // there is one, and the way to it
  const passwordPart = () => [
    h(
      'p',
      { 'data-part': 'password' },
      u.hasPassword ? 'You sign in with this email and your password. ' : u.email ? 'This account has no password yet: it is signed in to by the server’s web token. Set one to sign in with your email. ' : 'This account has no password yet: it is signed in to by the server’s web token. Give it an email, then a password, to sign in with those.',
      (u.hasPassword || u.email) && h('a', { href: '#/account/password', 'data-part': 'password-link' }, u.hasPassword ? 'Change password' : 'Set a password'),
    ),
    app.passwordSaid && h('p', { class: 'guide-status connected', 'data-part': 'password-said' }, app.passwordSaid),
  ]
  // Signing out of this device: its key stays or goes by whose device it was said to be, as it was approved
  const signOutPart = () => [
    h('p', null, 'This signs out this device only: your computers go on reporting, and your other devices stay signed in. Alerts stop here until you sign in again.'),
    app.key && h('p', { class: 'muted', 'data-part': 'logout-key' }, app.key.own ? 'Your key stays on this device, as you said it is yours, and opens your sessions as soon as you sign in here again. To take it off, remove this device under Browsers.' : 'Your key goes from this device as you sign out, as it is borrowed: it is approved again the next time.'),
    h('div', { class: 'guide-end' }, h('button', { type: 'button', id: 'account-logout', class: 'ghost', onclick: () => signOut() }, 'Sign out')),
  ]
  fill(
    el('account-body'),
    accountHead('Your account', u.email || 'The server’s first account', u.admin && 'You are the admin of this server.'),
    accountPart(
      'Email and password',
      { id: 'sign-in' },
      form([accountField('Email', { name: 'email', type: 'email', value: u.email, required: true, autocapitalize: 'off' })], 'Save', (v) => accountPut('/api/account', 'PUT', v)),
      ...passwordPart(),
    ),
    subscriptionPart(a.billing),
    accountPart(
      'Computers',
      { id: 'computers' },
      h('p', null, sessions || a.machines ? `${sessions} session${sessions === 1 ? '' : 's'} and ${a.machines} computer${a.machines === 1 ? '' : 's'} with the agent are yours here. ` : 'Nothing is connected to this account yet. ', h('a', { href: '#/setup' }, 'Set up a computer')),
      ...computersPart(renderAccount),
      connectBox('account', { head: 'Add a computer' }),
    ),
    // (the account's key, as this browser holds it, and the phones and browsers that have it)
    accountPart('Browsers', { id: 'browsers' }, ...keyPart(renderAccount), ...devicesPart(renderAccount)),
    accountPart('Stored sessions', { id: 'kept' }, ...keptPart(renderAccount)),
    a.agentToken && accountPart('This server', { id: 'server-token' }, secretRow('Server token', a.agentToken, 'This server’s own agent token, from its environment file. It works in the plugin as an API token does, and is changed there.')),
    accountPart('Sign out', { id: 'sign-out' }, ...signOutPart()),
    u.admin && accountPart('People', { id: 'admin' }, h('p', { class: 'muted' }, 'Reading…')),
  )
  if (u.admin) renderAdmin()
  drawSettingsNav()
}

// The one-time upgrade, on a page of its own: which of the account's computers it is for,
// why, and what is done on each: the one line for Claude Code there, which follows the
// guide written for it (upgrade.md), and the same by hand. It says sorry, once, and that it
// is not needed again. Drawn again as the computers are heard of: one that has been
// upgraded is gone from it.
function renderUpgrade() {
  const a = app.account
  if (!a) return
  el('account-sub').textContent = accountSays(a.user)
  const old = toUpgrade()
  const guide = (a.server ?? location.origin) + '/upgrade'
  const body = el('account-body')
  const at = body.querySelector('[data-part=upgrade]') ? body.scrollTop : 0
  const these = old.length === 1 ? 'this computer' : 'each of these computers'
  fill(
    body,
    accountHead(
      'One-time move',
      !old.length ? 'No computer needs moving' : old.length === 1 ? 'One of your computers needs moving to the new release' : `${old.length} of your computers need moving to the new release`,
      old.length ? 'Once, on the computer: from then on its plugin and agent are kept up to date from this page.' : 'Every computer of yours that has the agent is kept up to date from this page.',
    ),
    ...(old.length
      ? [
          accountPart(
            old.length === 1 ? 'The computer' : 'The computers',
            { id: 'upgrade-computers', 'data-part': 'upgrade' },
            h('p', null, `The ${old.every(pluginBefore) ? 'plugin' : old.some(pluginBefore) ? 'agent or plugin' : 'agent'} on ${these} is from before ManyClaws kept itself up to date:`),
            ...old.map((m) =>
              h(
                'div',
                { class: 'person', 'data-machine': m.id },
                h('div', null, h('b', null, machineName(m)), h('div', { class: 'muted' }, [m.refused ? `agent ${versionOf(m.agent) ? m.agent + ', ' : ''}too old for this server to hear` : `agent ${m.agent}`, ...(pluginBefore(m) ? [`plugin ${pluginBefore(m)}`] : []), m.online ? 'connected now' : 'not connected now'].join(' · '))),
                h('a', { href: '#/computer/' + encodeURIComponent(m.id) }, 'Its page'),
              ),
            ),
            h('p', { class: 'muted' }, 'A computer is gone from this list once it has been moved and its new agent has connected.'),
          ),
          accountPart(
            'Why',
            { id: 'upgrade-why' },
            h('p', null, 'The plugin now carries the agent, and the signed list of every file it was released with. Your page asks a computer to update, you approve each release here, and nothing is installed that the release key did not sign. A computer from before knows nothing of being asked, so the first time is done on it.'),
          ),
          accountPart(
            'The short way',
            { id: 'upgrade-short' },
            h('p', null, `On ${these}, start Claude Code in a terminal, in VS Code or in the desktop app (not a session started from this page, which the agent itself is running) and paste this:`),
            codeBox(moveLine()),
            h('p', null, 'Claude updates the plugin and hands the agent over to the copy the new plugin carries. Where it would end sessions this page started there, it asks you first. There is nothing to type, unless the computer is from before releases were signed: then its plugin shows a code that connects it again, which you type here.'),
            h('p', null, h('a', { href: guide, target: '_blank', rel: 'noopener', 'data-part': 'upgrade-guide' }, 'The guide'), ', which says what each step does, and how to do it by hand.'),
          ),
        ]
      : [accountPart('Up to date', { id: 'upgrade-computers', 'data-part': 'upgrade' }, h('p', { class: 'guide-status connected' }, '✓ None of your computers needs the one-time move.'))]),
    h('p', { class: 'upgrade-later' }, h('a', { href: '#', 'data-part': 'upgrade-later' }, old.length ? 'Not now: back to my sessions' : 'Back to my sessions')),
  )
  body.scrollTop = at
}

// The password, set or changed: on a page of its own, which the account's page leads to
// and this goes back to. It isn't sent: what it is stretched into is, here, with how;
// and so is the current one, to show it is known.
function renderPassword() {
  const a = app.account
  if (!a) return
  const u = a.user
  el('account-sub').textContent = accountSays(u)
  const send = async (v) => {
    const K = await keys()
    if (v.password.length < K.MIN_PASSWORD) return 'The password needs at least 8 characters.'
    const current = u.hasPassword && a.kdf ? await K.signInKey(v.currentPassword, a.kdf) : undefined
    const made = await K.newPassword(v.password)
    const why = await accountPut('/api/account', 'PUT', { password: made.auth, currentPassword: current, kdf: made.kdf })
    return /current password is not right/.test(why) ? 'The current password is not right.' : why
  }
  // (that it is done is said on the account's page)
  const done = () => {
    app.passwordSaid = u.hasPassword ? '✓ Your password is changed.' : '✓ Your password is set: you sign in with your email and it from now on.'
    location.hash = '#/account'
  }
  fill(
    el('account-body'),
    accountHead('Your account', 'Your password', 'It is never sent to the server: what is sent is drawn from it on this device.'),
    accountPart(
      u.hasPassword ? 'Change your password' : 'Set a password',
      { id: 'password' },
      // (an email is what a password signs in with: the server's first account may have none yet)
      u.email
        ? accountForm(
            [
              u.hasPassword && accountField('Current password', { name: 'currentPassword', type: 'password', autocomplete: 'current-password', required: true }),
              accountField('New password', { name: 'password', type: 'password', autocomplete: 'new-password', minlength: '8', required: true }),
            ].filter(Boolean),
            u.hasPassword ? 'Change password' : 'Set password',
            send,
            done,
          )
        : h('p', { 'data-part': 'password-needs-email' }, 'Give the account an email first: it is what you sign in with.'),
      h('p', null, h('a', { href: '#/account', 'data-part': 'password-back' }, 'Back to your account')),
    ),
  )
}

// ---- What does not open here: a page of its own, which the line across the top leads
// to. It says which device seals with another key than this browser's (unopened), which
// is the account's (a browser whose key does not open the list of the account's devices
// lets go of it), and what to do on that device: connect it again, with its code. Nothing
// on it is typed or pressed to find out: it is drawn again as what it says changes
// (lookAgain), so a computer that has been seen to is seen to open.
function renderUnopened() {
  const a = app.account
  if (!a) return
  el('account-sub').textContent = accountSays(a.user)
  const u = unopened()
  const days = a.retainDays ?? 14
  const count = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`
  const body = el('account-body')
  const at = body.querySelector('[data-part=unopened]') ? body.scrollTop : 0
  // What is done on a computer that has another key: it is connected again, with its code
  const steps = (where) =>
    h(
      'ol',
      { class: 'shut-steps', 'data-part': 'unopened-steps' },
      h('li', null, 'On ', where, ', in Claude Code, type', codeBox('/manyclaws disconnect')),
      h('li', null, 'Start a new Claude Code session there. It shows a code of nine digits.'),
      h('li', null, h('a', { href: '#/connect' }, 'Connect a computer'), ' with it here, or on your phone, and approve it. Its sessions seal with your key from then on, and its agent takes the same key from the plugin within half a minute. A session that was already running goes on with the key it started with, until it is started again.'),
    )
  // Sessions kept from before, which nobody who has this key can open: taken off the server, when asked
  const removal = (list) => {
    const note = h('span', { class: 'form-note error' })
    const button = h(
      'button',
      {
        type: 'button',
        class: 'ghost',
        'data-part': 'unopened-remove',
        onclick: async () => {
          if (!(await ask(`Remove ${count(list.length, 'session')} that cannot be opened?`, { says: ['What the server keeps of them is removed. Nobody who has your key could read it.', 'Nothing on your computers is touched: a session that is still on its computer shows here again when it next runs.'], yes: 'Remove', danger: true }))) return
          button.disabled = true
          let kept = 0
          for (const s of list) if (!(await fetch('/api/sessions/' + encodeURIComponent(s.id), { method: 'DELETE' }).catch(() => null))?.ok) kept++
          button.disabled = false
          if (kept) note.textContent = `${count(kept, 'session')} could not be removed.`
        },
      },
      list.length === 1 ? 'Remove it from here' : 'Remove them from here',
    )
    return h('div', null, button, ' ', note)
  }
  const leftSays = (list, lead) => {
    const one = list.length === 1
    return [h('p', { 'data-part': 'unopened-left' }, lead, `${count(list.length, 'session')} ${one ? 'is' : 'are'} kept here from before, sealed with another key: nobody who has your key can open ${one ? 'it' : 'them'}. ${one ? 'It goes by itself' : 'They go by themselves'} ${days} days after ${one ? 'it' : 'each'} was last heard from, or now:`), removal(list)]
  }
  // One of the account's computers: what it is called, whether it is connected, how it stands, and what to do on it
  const device = (d) => {
    const name = machineName(d.m)
    const stands = deviceStands(d)
    const shut = d.running.length + d.left.length
    const heard = d.m.online ? 'connected now' : d.m.lastSeen ? 'last heard from ' + fromNow(d.m.lastSeen) : 'not connected'
    const also = `${shut ? `, and neither ${shut === 1 ? 'does 1 session' : `do ${shut} sessions`} on it` : ''}${d.opens ? `; ${count(d.opens, 'session')} on it ${d.opens === 1 ? 'does' : 'do'}` : ''}.`
    const one = d.running.length === 1
    const says = {
      other: () => [
        h('p', { 'data-part': 'unopened-says' }, h('b', null, `${name} has another key than this browser’s.`), ` What its agent says of it does not open here${also}`),
        h('p', null, h('b', null, 'What to do there:')),
        steps(h('b', null, name)),
        h('p', { class: 'muted' }, 'Nothing more is done here: its sessions open by themselves as it reports with your key, and this page says so.'),
        ...(d.left.length ? leftSays(d.left, 'Of its sessions, ') : []),
      ],
      was: () => [
        h('p', { 'data-part': 'unopened-says' }, h('b', null, `${name} had another key than this browser’s when it was last heard from.`), ` What its agent said of it does not open here${also}`),
        h('p', null, h('b', null, 'What to do there, '), 'when it is next on, if it has not been connected again since:'),
        steps(h('b', null, name)),
        ...(d.left.length ? leftSays(d.left, 'Of its sessions, ') : []),
      ],
      running: () => [
        h('p', { 'data-part': 'unopened-says' }, h('b', null, `${name} has your key now`), `: what its agent says of it opens. ${count(d.running.length, 'session')} still running on it ${one ? 'was' : 'were'} started before it was given it, and ${one ? 'goes' : 'go'} on sealing with the other one.`),
        h('p', null, h('b', null, 'What to do there: '), `start ${one ? 'that session' : 'each of those sessions'} again (close it, and resume it or start a new one). Nothing is typed: a session takes the key the plugin has as it starts.`),
        ...(d.left.length ? leftSays(d.left, 'And ') : []),
      ],
      left: () => [h('p', { 'data-part': 'unopened-says' }, h('b', null, `Nothing needs doing on ${name}`), ': what it sends now opens.'), ...leftSays(d.left, '')],
      fine: () => [h('p', { 'data-part': 'unopened-says' }, d.opens || d.m.card ? `✓ Everything it sent opens here${d.opens ? ` (${count(d.opens, 'session')})` : ''}.` : 'Nothing sealed from it is kept here yet to try.')],
    }[stands]()
    return h('div', { class: 'shut-device', 'data-device': d.m.id, 'data-stands': stands }, h('div', { class: 'shut-name' }, h('b', null, name), h('span', { class: 'muted' }, ' · ' + [d.m.platform, heard].filter(Boolean).join(' · '))), ...says)
  }
  const order = ['other', 'was', 'running', 'left', 'fine']
  const devices = [...u.devices].sort((x, y) => order.indexOf(deviceStands(x)) - order.indexOf(deviceStands(y)))
  const closed = u.unplaced.length + u.devices.reduce((n, d) => n + d.running.length + d.left.length, 0)

  // This browser: it has the account's key, or none
  const here = !app.key
    ? [h('p', { 'data-part': 'unopened-here' }, 'This browser does not have your key, so nothing that is sealed opens here. ', h('a', { href: '#/account' }, 'Get it'))]
    : !u.any
      ? [h('p', { 'data-part': 'unopened-here', class: 'guide-status connected' }, '✓ Everything kept here for your account opens with your key. Nothing needs doing.')]
      : [h('p', { 'data-part': 'unopened-here', class: 'guide-status connected' }, '✓ This browser has your account’s key, and opens what your devices sent with it, apart from what is listed here.')]

  // The sessions that do not open and that no computer here says are its own
  const lost = () => {
    const now = u.unplaced.filter((s) => s.online && !s.ended)
    const left = u.unplaced.filter((s) => !now.includes(s))
    const one = now.length === 1
    return [
      now.length > 0 && h('p', { 'data-part': 'unopened-unplaced' }, h('b', null, `${count(now.length, 'session')} reporting now cannot be opened`), `, and nothing here names the computer ${one ? 'it is' : 'they are'} on: a session’s computer is named on its card, which is what does not open, and no agent says ${one ? 'it is' : 'they are'} its own. It is a computer of yours that runs no agent, or whose agent is off: one that is not shown above as opening.`),
      ...now.slice(0, 5).map((s) => h('p', { class: 'muted' }, `First heard from ${time(s.createdAt)}, last ${fromNow(s.lastActivity)}.`)),
      now.length > 0 && h('p', null, h('b', null, 'What to do there:')),
      now.length > 0 && steps('that computer'),
      ...(left.length ? leftSays(left, '') : []),
    ]
  }
  // What a browser or a phone sealed, with another key than this one
  const kept = () => {
    const what = [u.favorites && `${u.favorites === 1 ? 'the name' : 'the names'} of ${count(u.favorites, 'favorite')}`, u.marks && `what you put on ${count(u.marks, 'session')} (a name, a label, a reminder)`].filter(Boolean).join(', and ')
    return [
      h('p', { 'data-part': 'unopened-kept' }, `Of what you keep here yourself, ${what} was sealed with another key than your account’s, before it was started afresh.`),
      h('p', null, 'Nobody can read it now. A favorite is named again here by itself when its session next reports; what you put on a session can be put on it again.'),
    ]
  }
  const shown = !!app.key
  const parts = [
    accountPart('This browser', { id: 'unopened-here', 'data-part': 'unopened', 'data-any': u.any ? 'yes' : 'no' }, ...here),
    shown && devices.length > 0 && accountPart('Your computers', { id: 'unopened-computers' }, ...devices.map(device)),
    shown && u.unplaced.length > 0 && accountPart('Sessions no computer says are its own', { id: 'unopened-unplaced' }, ...lost()),
    shown && u.favorites + u.marks > 0 && accountPart('Kept by a browser or a phone', { id: 'unopened-kept' }, ...kept()),
  ].filter(Boolean)
  parts.at(-1).querySelector('.acct-body').append(h('p', null, h('a', { href: '#/account', 'data-part': 'unopened-back' }, 'Back to your account')))
  fill(body, accountHead('Your account', 'What does not open here', 'Nothing of your key is on the server, so only your own devices can tell whether each has the same one: by what opens. This is what this browser finds, as it stands now.'), ...parts)
  body.scrollTop = at
}

// What the account pays, on a server that charges, with the way to Stripe's page to change it
function subscriptionPart(b) {
  if (!b?.on) return null
  const s = b.subscription
  const live = s && ['active', 'trialing', 'past_due'].includes(s.status)
  const plan = live && b.prices.find((p) => p.plan === s.plan)
  const note = h('span', { class: 'form-note error' })
  const says = !live
    ? 'This account is free: nothing is charged for it.'
    : [
        s.status === 'trialing' ? 'On a free trial' : plan ? planText(plan) : s.plan === 'yearly' ? 'Yearly' : 'Monthly',
        s.status === 'past_due' ? 'The last payment did not go through: check your card.' : '',
        s.until ? (s.ending ? `Cancelled: it ends on ${dayText(s.until)}.` : s.status === 'trialing' ? `The first payment is on ${dayText(s.until)}.` : `Renews on ${dayText(s.until)}.`) : '',
      ]
        .filter(Boolean)
        .join('. ')
        .replace(/\.\./g, '.')
  return accountPart(
    'Subscription',
    { id: 'subscription' },
    h('p', { id: 'subscription-says' }, says),
    live && h('div', null, h('button', { type: 'button', class: 'ghost', id: 'subscription-manage', onclick: async () => (note.textContent = await toStripe('/api/billing/portal')) }, 'Change card, plan or cancel'), ' ', note),
  )
}

// The admin's part: who has an account here, and invites to make one
async function renderAdmin() {
  const box = el('admin')
  const r = await fetch('/api/admin/users').catch(() => null)
  if (!r?.ok || !box.isConnected) return
  const { users, invites, signup, billing } = await r.json()
  // Invites are for a server that asks for one, and for one that charges, where an invite makes a free account
  const inviting = signup === 'invite' || (signup === 'open' && billing)
  const paying = (p) => (p.free ? 'free' : ['active', 'trialing', 'past_due'].includes(p.subscription?.status) ? (p.subscription.plan === 'yearly' ? 'pays by the year' : 'pays by the month') : 'no subscription')
  const day = (ts) => new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
  const send = async (path, method, body) => {
    const res = await fetch(path, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined }).catch(() => null)
    if (!res?.ok) tell('That was not done', sentence((await res?.json().catch(() => null))?.error ?? 'The server could not be reached.'))
    return res?.ok ? res.json() : null
  }
  const note = h('input', { placeholder: 'Who is it for? (optional)', maxlength: '120' })
  const made = h('div', { id: 'invite-made' })
  const open = invites.filter((i) => !i.usedBy)
  // (an account is known by its email: the server's first, which is the admin's own, may have none yet)
  const who = (p) => p.email || 'The server’s first account'
  const body = h('div', { class: 'acct-body' })
  fill(box, h('h2', null, 'People'), body)
  fill(
    body,
    h('p', { class: 'muted' }, signup === 'open' ? (billing ? 'Anyone can make an account here, and subscribes to use it. One made with an invite from you is free.' : 'Anyone who finds this server can make an account on it.') : signup === 'closed' ? 'This server takes no new accounts.' : 'An account here is made with an invite from you. Each has its own computers and sessions: nobody sees anyone else\'s.'),
    ...users.map((p) =>
      h(
        'div',
        { class: 'person' + (p.disabled ? ' off' : '') },
        h('div', null, h('b', null, who(p)), p.admin ? ' (you, the admin)' : '', h('div', { class: 'muted' }, [`${p.sessions} session${p.sessions === 1 ? '' : 's'}`, `${p.machines} computer${p.machines === 1 ? '' : 's'}`, billing && !p.admin ? paying(p) : '', p.disabled ? 'turned off' : ''].filter(Boolean).join(' · '))),
        // On a server that charges: this account is charged, or isn't
        billing &&
          !p.admin &&
          h(
            'button',
            {
              type: 'button',
              class: 'ghost',
              'data-free': p.id,
              onclick: async () => {
                if (p.free && !(await ask(`Charge for the account of ${p.email}?`, { says: 'They see the plans in place of their sessions, and their computers stop reporting, until they subscribe.', yes: 'Charge' }))) return
                if (await send('/api/admin/users/' + p.id, 'PUT', { free: !p.free })) renderAdmin()
              },
            },
            p.free ? 'Charge' : 'Make free',
          ),
        !p.admin &&
          h(
            'button',
            {
              type: 'button',
              class: 'ghost',
              onclick: async () => {
                if (!p.disabled && !(await ask(`Turn off the account of ${p.email}?`, { says: 'They are signed out, and their computers stop reporting, until you turn it on again. Nothing of theirs is deleted.', yes: 'Turn off' }))) return
                if (await send('/api/admin/users/' + p.id, 'PUT', { disabled: !p.disabled })) renderAdmin()
              },
            },
            p.disabled ? 'Turn on' : 'Turn off',
          ),
        // One that is off can be deleted, with everything it had here
        !p.admin &&
          p.disabled &&
          h(
            'button',
            {
              type: 'button',
              class: 'ghost danger',
              onclick: async () => {
                if (!(await ask(`Delete the account of ${p.email} for good?`, { says: `Their ${p.sessions} session${p.sessions === 1 ? '' : 's'} with their chat, their ${p.machines} computer${p.machines === 1 ? '' : 's'} and their sign-in are removed from this server. This can't be undone.`, yes: 'Delete', danger: true }))) return
                if (await send('/api/admin/users/' + p.id, 'DELETE')) renderAdmin()
              },
            },
            'Delete…',
          ),
      ),
    ),
    inviting && h('h3', null, 'Invite someone'),
    inviting &&
      h(
        'form',
        {
          class: 'guide-form invite-form',
          onsubmit: async (ev) => {
            ev.preventDefault()
            const invite = await send('/api/admin/invites', 'POST', { note: note.value })
            if (!invite) return
            await renderAdmin()
            fill(el('invite-made'), h('p', null, 'Send them this link. It makes one account, and is good until ' + day(invite.expiresAt) + '. It then shows them how to set up.'), codeBox(invite.link))
          },
        },
        note,
        h('button', { type: 'submit', class: 'primary' }, 'Make an invite link'),
      ),
    made,
    ...open.map((i) =>
      h(
        'div',
        { class: 'person' },
        h('div', null, i.note || 'An invite', h('div', { class: 'muted' }, `not used yet · good until ${day(i.expiresAt)}`)),
        h('button', { type: 'button', class: 'ghost', onclick: () => copyText(location.origin + '/#invite=' + i.code) }, 'Copy link'),
        h('button', { type: 'button', class: 'ghost', onclick: async () => (await send('/api/admin/invites/' + i.code, 'DELETE')) && renderAdmin() }, 'Take back'),
      ),
    ),
  )
}
