// The agent as a service: keeps the index current, answers what the account's own devices
// ask of this machine (through the server, which passes it on and reads none of it), runs
// the sessions it's asked to, and carries the machine's mods' traffic to the server. It
// runs with an API token and the account's key, and without both it only waits for them:
// everything it sends is sealed with that key, and there is no other way for it to send.
import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { Store } from './store.mjs'
import { Indexer } from './indexer.mjs'
import { Lanes } from './lanes.mjs'
import { Transcript } from './transcript.mjs'
import { Host, HostError, CARRY_MAX, expandHome, findClaude, findGitBash, sessionEnv, taskCmd, taskXml, taskFile } from './host.mjs'
import { Cswap } from './cswap.mjs'
import { seal, open, openAll, isSealed, isSealedWhole, joined, keysFromText, contentKey, sealBytes, openBytes, isSealedBytes, UNOPENED, readOrder, takeOrder, orderMemory, devicesMemory, OrderRefused, WIRE, mayStart, allowedOn, pluginDigest } from './seal.mjs'
import { pluginRelease, pluginFiles, installedPlugins } from './verify.mjs'
import { historyRows } from './rows.mjs'
import { find as findFile, read as readFile, place as placeFile, write as writeFile, digest, FileError, fileRoots, tempRoots, sessionRoot, FILE_MAX } from './files.mjs'
import { takeFromPlugin } from './agent.mjs'

// How recently a session has to have been active for a file to be opened from its folder, or taken into it, as its own
const SESSION_FOLDER_DAYS = 90

export const VERSION = '6.2.18'

// Something that is waited for no longer than it is given. `start` is handed a signal, which says stop at `ms`; and
// whoever waits stops waiting `stuckMs` after that, whether or not it has ended. The second is what holds: a request
// has been seen never to end and never to be given up (two agents, 2026-10-08 and 09: each went on saying hello for
// hours after the answer to a poll that it never asked again), and waiting on such a one was for ever.
export function ended(start, ms, stuckMs = STUCK_MS) {
  const stop = new AbortController()
  let told = null
  let late = null
  const given = new Promise((_, no) => {
    told = setTimeout(() => stop.abort(Object.assign(new Error(`no answer in ${ms / 1000} s`), { name: 'TimeoutError' })), ms)
    late = setTimeout(() => no(Object.assign(new Error(`it did not end ${stuckMs / 1000} s after it was told to stop`), { name: 'StuckError' })), ms + stuckMs)
  })
  const whole = Promise.resolve().then(() => start(stop.signal))
  // (given up, it may still end one day, either way: nobody is waiting, and nothing is to be said of it)
  whole.catch(() => {})
  return Promise.race([whole, given]).finally(() => (clearTimeout(told), clearTimeout(late)))
}

// A chat as words, oldest first, for a session that is to take it as what was said
// before: who spoke, what they said, and what was run. The rows are the ones a chat
// window draws. The end of it is what matters most, so one too long for a prompt
// loses its beginning.
const CHAT_TEXT_MAX = 180_000
export function chatText(rows, max = CHAT_TEXT_MAX) {
  const parts = []
  for (const r of rows) {
    const text = typeof r?.text === 'string' ? r.text.trim() : ''
    if (!text) continue
    if (r.role === 'user') parts.push('User: ' + text)
    else if (r.role === 'assistant') parts.push('Assistant: ' + text)
    else if (r.role === 'tool') parts.push(`[Assistant used ${typeof r.tool === 'string' && r.tool ? r.tool : 'a tool'}: ${text.slice(0, 600)}]`)
    else if (r.role === 'result' || r.role === 'output') parts.push(`[Result: ${text.slice(0, 1200)}]`)
  }
  const all = parts.join('\n\n')
  return all.length > max ? '[The beginning of the conversation is left out.]\n\n' + all.slice(-max) : all
}

// What a session that starts from another's words is told first
const HANDOFF_LEAD = 'You are taking over work from another Claude Code session. The handoff document that session wrote for you follows. Start from there: read it, then carry on with the work where it left off.'
const CHAT_LEAD =
  'What follows is the conversation so far of another Claude Code session, which this session continues. Its transcript could not be brought over whole, so this is what its chat window showed. Take it as what you and the user have said and done until now. Do nothing with it yet: answer only with one short line saying that you have it, and wait for what the user asks next.'

// A page of a transcript (session.read) is one answer, sealed whole, which goes to the server in one request: what is in
// front of the server takes 5 MB, and the rows of a page come to PAGE_BYTES at the most as JSON, which sealed is 4 MB.
// So a page is as many of the lines asked for as come to that, from the one it is to have on: fewer where what was said in
// them is long. A line that comes to more alone (a prompt of megabytes pasted in) is the one place what was said is cut,
// and says how much was left out. What tools took and gave is cut at TOOL_MAX, as the plugin cuts it.
const PAGE_BYTES = 3_000_000
const TOOL_MAX = 8000
const jsonBytes = (value) => Buffer.byteLength(JSON.stringify(value))
// The lines [from, to) that go in one page, read with `rowsOf` (a line's rows): `anchor`, then those after it as far as
// `to`, then those before it as far as `from`, while they fit. Gives { rows, from, to }.
export function pageOf(rowsOf, from, to, anchor, budget = PAGE_BYTES) {
  if (to <= from) return { rows: [], from, to }
  const first = fitted(rowsOf(anchor), budget)
  let used = jsonBytes(first)
  const [ahead, behind] = [[], []]
  let hi = anchor + 1
  for (; hi < to; hi++) {
    const rows = rowsOf(hi)
    const n = jsonBytes(rows)
    if (used + n > budget) break
    ahead.push(rows)
    used += n
  }
  let lo = anchor
  for (; lo > from; lo--) {
    const rows = rowsOf(lo - 1)
    const n = jsonBytes(rows)
    if (used + n > budget) break
    behind.unshift(rows)
    used += n
  }
  return { rows: [...behind, first, ...ahead].flat(), from: lo, to: hi }
}
// A line's rows that come to more than a page alone: the words of each that has its share and more cut to that share
function fitted(rows, budget) {
  if (jsonBytes(rows) <= budget) return rows
  const share = Math.floor((budget - 4096) / Math.max(1, rows.length))
  return rows.map((r) => (typeof r.text === 'string' && jsonBytes(r.text) > share ? { ...r, text: cutTo(r.text, share) } : r))
}
// A text cut to come to `bytes` at the most as JSON in UTF-8, saying how much was left out
export function cutTo(text, bytes) {
  const cut = (n) => {
    // (not between the two halves of a character)
    const at = n > 0 && /[\ud800-\udbff]/.test(text[n - 1]) ? n - 1 : n
    return text.slice(0, at) + `… [${text.length - at} more]`
  }
  let [lo, hi] = [0, text.length]
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (jsonBytes(cut(mid)) <= bytes) lo = mid
    else hi = mid - 1
  }
  return cut(lo)
}

// A transcript goes to another machine in pieces small enough for any proxy on the way
const CARRY_PART = 2 * 1024 * 1024
const CARRY_MS = 10 * 60_000
const FILES_HELD = 4 // files held at once for their later pieces (see file.read)
const WRITE_ASKED_MS = 5 * 60_000 // how long after it was asked a file is still written: what was held back on its way is not written later

// A file's bytes, sealed and opened as seal.mjs seals and opens bytes (`MCS1 | iv | ciphertext | tag`, AES-256-GCM
// under the account's key), by this machine's own AES. seal.mjs is written to run anywhere, in plain JavaScript, and
// takes a second for every few megabytes, in which the agent hears nothing and the sessions it runs wait: a file of
// 16 MB held it still for a quarter of a minute on a busy machine. This takes it in a blink. `key`: the key's 32 bytes.
function sealFile(bytes, key) {
  const iv = crypto.randomBytes(12)
  const c = crypto.createCipheriv('aes-256-gcm', key, iv)
  c.setAAD(WIRE.bytesAad)
  return Buffer.concat([Buffer.from(WIRE.bytes), iv, c.update(bytes), c.final(), c.getAuthTag()])
}
function openFile(packed, key) {
  if (!isSealedBytes(packed)) return null
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', key, packed.subarray(4, 16))
    d.setAAD(WIRE.bytesAad)
    d.setAuthTag(packed.subarray(packed.length - 16))
    return Buffer.concat([d.update(packed.subarray(16, packed.length - 16)), d.final()])
  } catch {
    return null
  }
}

// Whether anything in what arrived is still sealed: this machine has no key for it, or not the right one
const unopened = (value, depth = 0) => (typeof value === 'string' ? isSealed(value) || value === UNOPENED : !!value && typeof value === 'object' && depth < 8 && Object.values(value).some((v) => unopened(v, depth + 1)))
const NO_KEY = 'what arrived is sealed, and this machine does not have the key that opens it: start a new Claude Code session on it, and connect it with the code its plugin shows'

// What the agent sends of this machine's sessions is sealed with the account's key
// (seal.mjs), and sealed whole: nothing of a session's messages, or of how they are made
// up, or of where and how it runs, is the server's to read. So of what
// a call comes to (`r`), and of what the machine says of the sessions it runs and has
// open, the server is given one sealed thing. Beside it, in the open, is only what the
// server passes a thing on by: a session's id, a transcript's pieces on their way to
// another machine, and how many there are. The rows of a transcript are made here
// (rows.mjs), as a session's plugin makes its own. What comes in sealed from the page (a
// prompt, a search, which folder) is opened here, and what is read here is read as the
// page sealed it and no other way (see `asked`).
const OPEN_ANSWER = {
  'session.start': ['sid'],
  'session.resume': ['sid'],
  'session.seed': ['sid'],
  'session.import': ['sid'],
  'session.send': ['sid'],
  'session.stop': ['sid'],
  'session.mode': ['sid'],
  'session.export': ['id', 'parts', 'sealed'],
  'session.export.part': ['data'],
  'session.import.part': ['part'],
  // (a file is sealed where it is read: what it is, its name for its later pieces, and its bytes)
  'file.read': ['id', 'file', 'size', 'parts', 'data'],
  'file.part': ['data'],
  // (and one written here says what it was written as, sealed; or, of one that comes in pieces, which piece is next)
  'file.write': ['id', 'file', 'part'],
  'file.write.part': ['file', 'part'],
}
// What a call came to, for the server: what it passes on by, and the rest sealed whole
function closed(method, value, key) {
  const open = Object.fromEntries((OPEN_ANSWER[method] ?? []).filter((k) => value?.[k] !== undefined).map((k) => [k, value[k]]))
  // (a transcript's piece, or a file's, is its own sealed bytes: there is nothing beside it to seal)
  if (method.endsWith('.part') || method === 'file.read' || method === 'file.write') return open
  return { ...open, r: seal(value ?? null, key) }
}
// What this machine takes as it came, in the open, and of it these and nothing else: a
// piece of a transcript on its way from here or to here (which carrying it is of,
// and which piece: the carrying itself was signed for), and what only stops a session.
const PLAIN = {
  'session.export.part': ['id', 'part'],
  'session.import.part': ['id', 'part', 'data'],
  'session.stop': ['sid'],
}
const UNSEALED_ASK = 'this machine reads what it is asked only where the asking came sealed with your key, and this did not: open your key on the device you are asking from (Account)'
// What the relay answers anything that is not a ManyClaws plugin's, sealed (see the relay)
const UNSEALED_RELAY = 'this machine carries to the server only what the ManyClaws plugin sealed with your key, and this was not that: in Claude Code, /plugin update manyclaws@manyclaws'
const SCAN_MS = 10_000 // how often the disk is checked for new and changed transcripts
const FROM_PLUGIN_MS = 3000 // how often the agent looks for what the plugin left for it
const HELLO_MS = 60_000
const POLL_WAIT_S = 25
// How long a poll is given: what the server holds it for, and a little. The server always answers within its hold, so one
// with no answer by then had it lost on the way, and is asked again at once (seen 2026-11-17 on deon's MacBook: a poll's
// connection sat quiet while the server held it, and the answer it then carried, a reply to send, never came; given 40 s,
// the agent asked again after the server had given the page up on it, and the page said the computer did not answer).
const POLL_MS = (POLL_WAIT_S + 3) * 1000
// What an answer to a call is given each time it is sent: a big one, all of its time once (a transcript's piece, a file's);
// any other a while, and sent again on another connection if it goes unheard (the same day: answers sent on a
// connection that had gone quiet were never heard of)
const ANSWER_MS = 10_000
const ANSWER_LARGE = 256 * 1024 // one longer than this is given more each time
const ANSWER_LARGE_MS = 30_000
const ANSWER_BIG_MS = 180_000
const STUCK_MS = 5_000 // how long after a request is told to stop it is waited for no longer
const DEVICES_MS = 2000 // the list of the account's devices is not asked for again sooner than this after it was
const DEVICES_EVERY_MS = 5 * 60_000 // and it is read this often with no order to go by: a device taken off it is seen to be, while the list without it is still what the server hands over
const OPEN_TRANSCRIPTS = 16 // sessions kept ready to read

export async function run(config, flags = {}) {
  // (launchd and systemd keep what the service prints)
  const log = (...a) => console.log([new Date().toISOString(), ...a].join(' '))
  const store = new Store(config.db)
  const indexer = new Indexer(store, config.roots, { only: config.only ?? [], skip: config.skip ?? [] })
  const machine = {
    id: config.id || (config.id = crypto.randomUUID()),
    name: os.hostname(),
    label: config.label || '',
    platform: `${os.type()} ${os.arch()}`,
  }
  let announce = () => {}
  let tokenRefused = false // the server would not take this machine's token (401): the plugin's is taken in its place
  const host = new Host(config, { store, log, onChange: () => announce(), startedFile: path.join(process.env.MANYCLAWS_HOME || path.join(os.homedir(), '.manyclaws'), 'started.json') })
  const cswap = new Cswap(config, { fail: (text) => new HostError(text) })
  // The page's Timeline: each session's last week in blocks, which Claude Haiku makes here where the account turned that on
  const lanes = new Lanes({ store, log, roots: config.roots, on: config.lanes?.on === true, claude: () => config.claude || findClaude(host.shellEnv()), env: () => sessionEnv(host.shellEnv()) })
  // What it signs in with and what it seals with. With all three it is this account's
  // machine; without one of them it says nothing to anybody, and waits (see the end).
  const server = String(config.server ?? '').replace(/\/+$/, '')
  const keys = config.key ? keysFromText(config.key) : null
  const ready = !!(server && config.token && keys)
  const sealKey = keys ? contentKey(keys.key) : null
  // Files are opened from here for the account's own devices, and only from inside the folders this machine's owner
  // lets sessions be started in, or the ones agent.json names for it (`"files": [...]`), and the temporary folders,
  // where so much of what a session makes is (tempRoots); `"files": false` opens none, those included.
  // (as those folders really are on disk: a file is one of theirs by where it really is, links followed. files.mjs)
  // (and the folders a person used, where sessions may be started in those: what they are is worked out from the index
  // now, and again as it is brought up to date)
  host.refreshAuto()
  let filesFrom, servesFiles, takesInto, takesFiles
  const refreshFileRoots = () => {
    filesFrom = config.files === false ? null : fileRoots([...(Array.isArray(config.files) ? config.files : host.startFolders()), ...tempRoots()])
    servesFiles = !!filesFrom?.length
    takesInto = config.upload === false || !servesFiles ? null : fileRoots([...host.startFolders(), ...(config.upload === true && Array.isArray(config.files) ? config.files : [])])
    takesFiles = !!takesInto?.length
  }
  refreshFileRoots()
  // And the folder of the session a file is asked for by, as this machine's index has it, beside those: a device of the
  // account's may ask that session to do anything in it already, so what is in it is opened, and a file sent to that
  // session or changed from there is taken into it. So a session run from an app this machine does not count as a
  // person's still has its project's files opened: Claude Code driven by its SDK, as T3 Code does, whose folders are not
  // ones sessions may be started in (deon, 2026-10-31: "This is in the active project I'm working in"). Not where
  // agent.json names the folders for this ("files": [...]) or turns them off; not the home folder or above it, a
  // temporary folder or one inside a folder whose name starts with a dot (host.usedFolder); and only for a session that
  // was active here in the last 90 days.
  const sessionFolder = (sid) => (Array.isArray(config.files) || config.files === false || typeof sid !== 'string' || !sid ? [] : sessionRoot(store.session(sid), { usedFolder: host.usedFolder, days: SESSION_FOLDER_DAYS }))
  // And files are taken from the account's own devices: one sent to a session's folder, or one that was opened from here
  // and is written back changed. Into the folders sessions may be started in, where those devices can have anything
  // done already by asking a session; and into the folders named only for opening files (`"files": [...]`) where the
  // machine's owner says so too, `"upload": true`: a machine set up to be read is not written to because its agent
  // was brought up to date. `"upload": false` takes none anywhere, and so does a machine that opens none.
  const ownHome = process.env.MANYCLAWS_HOME || path.join(os.homedir(), '.manyclaws')
  const transcripts = new Map() // path -> Transcript, most recently used last
  // Transcripts on their way to or from another machine, held for the minutes that takes
  const outgoing = new Map() // id -> { bytes, at }
  const incoming = new Map() // id -> { parts, size, at }
  // Files on their way here, in pieces: each was signed for before any of it was held
  const arriving = new Map() // id -> { want, parts, size, at }
  const held = (map) => {
    for (const [id, x] of map) if (Date.now() - x.at > CARRY_MS) map.delete(id)
    return map
  }

  // Every session open in a Claude Code process here, with what its transcript calls it:
  // the session's id is its transcript's file name, so the two are one thing
  const openSessions = () => {
    const open = host.open()
    for (const [sid, o] of Object.entries(open)) {
      const s = store.session(sid)
      o.title = s?.title ?? ''
      o.firstPrompt = s?.first_prompt ?? ''
    }
    return open
  }
  let announcedTitles = ''
  let announcedPlugins = ''

  // ---- The plugin on this machine, held against the release it carries. The agent was installed from a signed
  // release and kept the keys it was checked by (agent/release-signers): by those, each copy of the ManyClaws plugin
  // Claude Code installed here, and each folder a session's plugin said it was loaded from (it leaves a note here,
  // plugin-<…>.json), is the release its list says, or not; either way its digest says what it is. That is said to the
  // account's own devices, sealed, and a session the agent starts loads a plugin that is a release, or one the
  // account's owner allowed on this computer by its digest, signed with the account's root (the list of devices). An agent that
  // was not installed from a release (run from a checkout) has no keys to go by, and says so.
  const signersFile = path.join(ownHome, 'agent', 'release-signers')
  const checks = () => fs.existsSync(signersFile)
  const NOTE_MS = 7 * 86400_000
  const pluginDirs = () => {
    const out = []
    const add = (dir, where) => {
      if (dir && !out.some((o) => o.dir === dir) && fs.existsSync(path.join(dir, '.claude-plugin', 'plugin.json'))) out.push({ dir, where })
    }
    // (the one the sessions this agent starts load, where that is named on their command line; then what Claude Code installed)
    add(hostedPlugin(), 'started')
    for (const root of config.roots) for (const one of installedPlugins(root)) add(one.dir, 'installed')
    // (and every other copy Claude Code keeps beside the installed one: a session started before an update runs the copy
    // it was started with until it ends, and leaves no note where it began before this agent was here; so what it says
    // it is, is something measured here, and held to its list as any copy is)
    for (const root of config.roots)
      for (const one of installedPlugins(root)) {
        let versions = []
        try {
          versions = fs.readdirSync(path.dirname(one.dir))
        } catch {}
        for (const v of versions) add(path.join(path.dirname(one.dir), v), 'cached')
      }
    let names = []
    try {
      names = fs.readdirSync(ownHome).filter((n) => /^plugin-[0-9a-f]{16}\.json$/.test(n))
    } catch {}
    for (const name of names) {
      const file = path.join(ownHome, name)
      try {
        const note = JSON.parse(fs.readFileSync(file, 'utf8'))
        if (Date.now() - (Number(note.at) || 0) > NOTE_MS || typeof note.root !== 'string' || !fs.existsSync(note.root)) fs.rmSync(file, { force: true })
        else add(note.root, 'loaded')
      } catch {}
    }
    return out
  }
  let measured = []
  let measuredAt = 0
  const measure = ({ fresh = false } = {}) => {
    if (!fresh && Date.now() - measuredAt < 60_000) return measured
    measured = pluginDirs().map(({ dir, where }) => {
      try {
        const r = checks() ? pluginRelease(dir, signersFile) : null
        return { dir, where, checked: !!r, signed: !!r?.signed, as: !!r?.as, release: r?.release ?? null, plugin: r?.plugin ?? null, digest: r ? r.digest : pluginDigest(pluginFiles(dir)), wrong: (r?.wrong ?? []).slice(0, 20), extra: (r?.extra ?? []).slice(0, 20) }
      } catch (err) {
        return { dir, where, checked: false, signed: false, as: false, release: null, plugin: null, digest: null, error: String(err.message ?? err) }
      }
    })
    measuredAt = Date.now()
    return measured
  }
  // The release this agent was installed from, as its list says: { release, made, plugin, agent }, or null
  const agentRelease = () => {
    try {
      const { release, made, plugin, agent } = JSON.parse(fs.readFileSync(path.join(ownHome, 'agent', 'release.json'), 'utf8'))
      return { release, made, plugin, agent }
    } catch {
      return null
    }
  }
  const listOf = (dir) => {
    try {
      return { list: fs.readFileSync(path.join(dir, 'release.json'), 'utf8'), sig: fs.readFileSync(path.join(dir, 'release.json.sig'), 'utf8') }
    } catch {
      return {}
    }
  }
  // ---- An upgrade, on an order for it: the plugin as Claude Code fetches it, held against the release the order names
  // before anything of it is gone by; then, where that release has other files for the agent, this agent's own, by the
  // installer the release carries, in a job of its own: stopping the agent ends whatever the agent started, so what
  // replaces it does not run under it. That is done once every session the agent runs has exited or sat idle for half an
  // hour (host.done: those it ends), or at once where the order says so (it ends them: the page said how many). The installer puts the agent before it back where the new one does not
  // start. What is waiting to be done is kept (upgrade.json), and said, sealed.
  const upgradeFile = path.join(ownHome, 'upgrade.json')
  let waitingUpgrade = null
  try {
    const w = JSON.parse(fs.readFileSync(upgradeFile, 'utf8'))
    const mine = agentRelease()
    if (w?.dir && fs.existsSync(path.join(w.dir, 'agent', 'install.sh')) && (!mine || w.release > mine.release)) waitingUpgrade = w
    else fs.rmSync(upgradeFile, { force: true })
  } catch {}
  // Claude Code, asked something of its own (its plugin commands): { code, out }
  const runClaude = (args, ms = 180_000) =>
    new Promise((done) => {
      const claude = config.claude || findClaude(host.shellEnv())
      if (!claude) return done({ code: -1, out: 'claude was not found on this machine' })
      const p = spawn(claude, args, { env: sessionEnv(host.shellEnv()), stdio: ['ignore', 'pipe', 'pipe'] })
      let out = ''
      p.stdout.on('data', (c) => (out += c))
      p.stderr.on('data', (c) => (out += c))
      const timer = setTimeout(() => p.kill(), ms)
      p.on('error', (err) => (clearTimeout(timer), done({ code: -1, out: err.message })))
      p.on('exit', (code) => (clearTimeout(timer), done({ code, out })))
    })
  const agentFilesOf = (list) => JSON.stringify(Object.entries(list?.files ?? {}).filter(([f]) => f.startsWith('mod/agent/')))
  // A job of this user's own, apart from the agent's: launchd's on a Mac, a task of Task Scheduler's on Windows, systemd's
  // elsewhere. (MANYCLAWS_JOB_RUNNER, a program that starts what it is given on its own: what the tests run in their place.)
  const JOB = 'com.manyclaws.upgrade'
  const startJob = async (argv) => {
    const env = { MANYCLAWS_HOME: ownHome, HOME: os.homedir(), PATH: host.shellEnv().PATH ?? process.env.PATH ?? '/usr/bin:/bin', ...(process.env.MANYCLAWS_SIGNERS ? { MANYCLAWS_SIGNERS: process.env.MANYCLAWS_SIGNERS } : {}) }
    if (process.env.MANYCLAWS_JOB_RUNNER) return void spawn(process.env.MANYCLAWS_JOB_RUNNER, argv, { detached: true, stdio: 'ignore', env: { ...process.env, ...env } }).unref()
    if (process.platform === 'win32') {
      // (a task of its own, run once now: not a child of the agent's, which ending the agent's task would end with it)
      const TASK = 'ManyClaws upgrade'
      const file = path.join(ownHome, 'upgrade-task.xml')
      const cmd = path.join(ownHome, 'upgrade-run.cmd')
      const user = (spawnSync('whoami', [], { encoding: 'utf8', windowsHide: true, timeout: 30_000 }).stdout ?? '').trim()
      fs.writeFileSync(cmd, taskCmd({ argv, env, log: path.join(ownHome, 'upgrade.log') }))
      taskFile(file, taskXml({ user, cmd, description: 'ManyClaws: the agent brought up to date, once' }))
      spawnSync('schtasks', ['/delete', '/tn', TASK, '/f'], { stdio: 'ignore', windowsHide: true, timeout: 30_000 })
      for (const args of [['/create', '/tn', TASK, '/xml', file, '/f'], ['/run', '/tn', TASK]]) {
        const r = spawnSync('schtasks', args, { encoding: 'utf8', windowsHide: true, timeout: 30_000 })
        if (r.status !== 0) throw new Error('Task Scheduler would not start it: ' + String(r.stderr || r.stdout || '').trim())
      }
      return
    }
    if (process.platform === 'darwin') {
      const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      const plist = path.join(ownHome, 'upgrade.plist')
      const logFile = esc(path.join(ownHome, 'upgrade.log'))
      fs.writeFileSync(
        plist,
        `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n  <key>Label</key><string>${JOB}</string>\n  <key>ProgramArguments</key><array>${argv.map((a) => `<string>${esc(a)}</string>`).join('')}</array>\n  <key>EnvironmentVariables</key><dict>${Object.entries(env).map(([k, v]) => `<key>${esc(k)}</key><string>${esc(v)}</string>`).join('')}</dict>\n  <key>RunAtLoad</key><true/>\n  <key>StandardOutPath</key><string>${logFile}</string>\n  <key>StandardErrorPath</key><string>${logFile}</string>\n</dict></plist>\n`,
      )
      const uid = process.getuid()
      // (the one before it, done, is let go of first: launchd takes no second job by the same name)
      spawnSync('launchctl', ['bootout', `gui/${uid}/${JOB}`], { stdio: 'ignore', timeout: 30_000 })
      for (let tries = 0; ; tries++) {
        const r = spawnSync('launchctl', ['bootstrap', `gui/${uid}`, plist], { encoding: 'utf8', timeout: 30_000 })
        if (r.status === 0) return
        if (tries >= 8) throw new Error('launchd would not start it: ' + String(r.stderr ?? '').trim())
        await new Promise((done) => setTimeout(done, 300))
      }
    }
    const r = spawnSync('systemd-run', ['--user', '--collect', '--unit', `manyclaws-upgrade-${Date.now()}`, ...Object.entries(env).flatMap(([k, v]) => ['--setenv', `${k}=${v}`]), ...argv], { encoding: 'utf8', timeout: 30_000 })
    if (r.status !== 0) throw new Error('systemd would not start it: ' + String(r.stderr ?? '').trim())
  }
  const replaceAgent = async (w, { endSessions }) => {
    w.tried = Date.now()
    log(`the agent is to be replaced by release ${w.release}'s, from ${w.dir}${endSessions ? ', ending the sessions it runs' : ''}`)
    // (on Windows by Git Bash, by its full path)
    const bash = process.platform === 'win32' ? findGitBash(host.shellEnv()) : '/bin/bash'
    if (!bash) throw new Error('Git Bash was not found on this computer, and the agent is brought up to date by it (CLAUDE_CODE_GIT_BASH_PATH names it)')
    await startJob([bash, path.join(w.dir, 'agent', 'install.sh'), '--update', '--from', w.dir, '--wait-start', '60', ...(endSessions ? ['--end-sessions'] : [])])
  }
  // (waiting for its sessions to be done: tried once each has exited or sat idle for half an hour, which ends those, and
  // again a while later where it is still here)
  setInterval(() => {
    if (!waitingUpgrade || !host.done() || Date.now() - (waitingUpgrade.tried ?? 0) < 5 * 60_000) return
    replaceAgent(waitingUpgrade, { endSessions: host.hosted.size > 0 }).catch((err) => log('the agent could not be replaced:', err.message))
  }, 15_000).unref()
  async function upgrade({ release, digest, now }) {
    if (!checks()) throw new HostError('this agent was not installed from a signed release, and has no keys to hold one against: install it again, as the guide has it')
    if (!Number.isInteger(release) || release < 1 || !/^[0-9a-f]{64}$/.test(digest)) throw new HostError('the upgrade asked for did not say which release it is')
    const mine = agentRelease()
    if (mine && release < mine.release) throw new HostError(`release ${release} is older than this agent's (${mine.release}): it is not gone back to`)
    for (const args of [['plugin', 'marketplace', 'update', 'manyclaws'], ['plugin', 'update', 'manyclaws@manyclaws']]) {
      const r = await runClaude(args)
      if (r.code !== 0) throw new HostError(`claude ${args.join(' ')} did not do it: ${String(r.out).trim().split('\n').pop()?.slice(0, 300) ?? ''}`)
    }
    const installed = config.roots.flatMap((root) => installedPlugins(root))[0]
    if (!installed) throw new HostError('Claude Code has no ManyClaws plugin installed on this computer to update')
    const got = pluginRelease(installed.dir, signersFile)
    measuredAt = 0
    announce()
    if (!got.as) throw new HostError(`what Claude Code fetched ${got.signed ? `is not as release ${got.release} lists it` : 'carries no release signed by a key this computer knows'} (what it is: ${got.digest.slice(0, 12)}): nothing of it is gone by, and no session is started with it`)
    if (got.release !== release) throw new HostError(`what Claude Code fetched is release ${got.release}, not release ${release} as asked: the repository has moved on since it was asked; ask again`)
    if (got.digest !== digest) throw new HostError(`what Claude Code fetched is release ${got.release}, and its plugin is not the one that was asked for (what it is: ${got.digest.slice(0, 12)}): ask again`)
    log(`the plugin is release ${release} now (plugin ${got.plugin}), as asked`)
    let had = null
    try {
      had = JSON.parse(fs.readFileSync(path.join(ownHome, 'agent', 'release.json'), 'utf8'))
    } catch {}
    if (had && agentFilesOf(had) === agentFilesOf(got.list)) return { release, plugin: got.plugin, agent: 'unchanged' }
    const w = { dir: installed.dir, release, at: Date.now() }
    const sessions = host.hosted.size
    // (sessions that are done, each exited or idle for half an hour, are not waited for: the update ends them)
    if (now || host.done()) {
      // (once this answer is on its way: the job stops the agent)
      setTimeout(() => replaceAgent(w, { endSessions: sessions > 0 }).catch((err) => log('the agent could not be replaced:', err.message)), 1500).unref()
      return { release, plugin: got.plugin, agent: 'now', ends: sessions }
    }
    fs.writeFileSync(upgradeFile, JSON.stringify(w), { mode: 0o600 })
    waitingUpgrade = w
    announce()
    return { release, plugin: got.plugin, agent: 'when its sessions are done', sessions }
  }

  // The plugin a session this agent starts loads: one named on its command line (spawn.args), else the one installed
  const hostedPlugin = () => {
    const args = host.spawnConfig.args ?? []
    const at = args.indexOf('--plugin-dir')
    if (at >= 0 && args[at + 1]) return path.resolve(expandHome(args[at + 1]))
    for (const root of config.roots) {
      const one = installedPlugins(root)[0]
      if (one) return one.dir
    }
    return null
  }

  // ---- The index: scanned on a timer, read a slice at a time between other work

  let indexing = false
  const index = () => {
    if (indexing) return
    indexing = true
    let found = 0
    try {
      found = indexer.scan()
    } catch (err) {
      log('scan failed:', err.message)
    }
    const step = () => {
      let left = 0
      try {
        left = indexer.step()
      } catch (err) {
        log('index failed:', err.message)
        indexer.pending.shift()
        left = indexer.pending.length
      }
      if (left) return setImmediate(step)
      indexing = false
      if (found > 20) log(`indexed ${found} files; ${JSON.stringify(store.stats())}`)
      // (a folder a person has used since, or one that has gone or been left long enough, changes where sessions may start)
      if (host.refreshAuto()) {
        refreshFileRoots()
        announce()
      }
      // (and what the plugin is, looked at again every so often: one that changed is said)
      const now = JSON.stringify(measure().map(({ digest, as, signed, release }) => [digest, as, signed, release]))
      if (now !== announcedPlugins) {
        announcedPlugins = now
        announce()
      }
      // A running session's title changes as it goes: the server is told when one does
      const titles = JSON.stringify(Object.entries(openSessions()).map(([sid, o]) => [sid, o.title, o.firstPrompt]))
      if (titles !== announcedTitles) {
        announcedTitles = titles
        announce()
      }
    }
    setImmediate(step)
  }
  index()
  setInterval(index, (Number(config.scanSeconds) || SCAN_MS / 1000) * 1000).unref()

  // ---- What the server can ask for

  const transcript = (file, side) => {
    let t = transcripts.get(file)
    transcripts.delete(file)
    if (!t) t = new Transcript(file, { side })
    transcripts.set(file, t)
    if (transcripts.size > OPEN_TRANSCRIPTS) transcripts.delete(transcripts.keys().next().value)
    return t.sync()
  }

  // A file that has arrived whole (`pieces`, sealed bytes): opened, held against what its order said of it, and written
  const mb = (n) => (n / 1024 / 1024).toFixed(1)
  const pieceOf = (data, parts) => {
    const piece = Buffer.from(typeof data === 'string' ? data : '', 'base64')
    if (parts && (!piece.length || piece.length > CARRY_PART)) throw new HostError('a part of the file did not arrive')
    return parts ? piece : null
  }
  const written = async (want, pieces) => {
    const packed = Buffer.concat(pieces)
    // (a file is taken sealed, by a device that has the account's key, or not at all)
    const bytes = want.size ? openFile(packed, keys.key) : Buffer.alloc(0)
    // (its order opened with this machine's key, so bytes that do not are not what the device that signed it sealed)
    if (want.size && !isSealedBytes(packed)) throw new HostError('the file did not come sealed, so nothing was written')
    if (!bytes || bytes.length !== want.size || digest(bytes) !== want.sha) throw new HostError('what arrived is not the file that was signed for, so nothing was written')
    const made = await writeFile(want.where, bytes, { was: want.was })
    // (with the asking's own mark: an answer to another asking, kept and handed back in this one's place, is seen to be)
    return { file: seal({ ...made, sep: path.sep, ask: want.ask }, sealKey) }
  }
  // (why not, where that is to be said: what else went wrong may name what is on this machine, which is for the log here)
  const notWritten = (err) => {
    if (err instanceof HostError) return err
    if (err instanceof FileError) return new HostError(err.message)
    log('file.write failed:', err?.stack ?? err)
    return new HostError('that file could not be written')
  }

  const methods = {
    status: () => describe(),
    'sessions.list': ({ limit, before, q, cwd } = {}) => ({ sessions: store.sessions({ limit, before, q, cwd }), open: host.open(), hosted: host.list() }),
    'session.get': ({ sid } = {}) => ({ session: store.session(String(sid ?? '')) ?? null, open: host.open()[sid] ?? null }),
    // The folders sessions have run in, the ones a session may be started in, and the folders right under those
    folders: async () => ({ folders: store.folders(), allowed: host.startFolders(), ...(host.canStart() ? await host.subfolders() : { others: [], unread: [] }) }),
    search: (args = {}) => ({ results: store.search(args), indexing: indexer.pending.length }),
    // The same search as a way down: the projects with matches, the sessions in one, the matches in one
    'search.projects': (args = {}) => ({ ...store.searchProjects(args), indexing: indexer.pending.length }),
    'search.sessions': (args = {}) => store.searchSessions(args),
    'search.hits': (args = {}) => store.searchHits(args),
    // The prompts its people typed here, the latest first, each with the last reply to it: the page's Prompts (flat)
    'prompts.recent': (args = {}) => ({ ...store.recentPrompts(args), indexing: indexer.pending.length }),
    // The page's Timeline: every session of the last week (since `since`, at the most a week ago) with its blocks, each a
    // stretch of it on one thing, in a few words; and whether Claude Haiku makes them here, and how many it has still to do
    'lanes.read': (args = {}) => ({ ...lanes.read(args), indexing: indexer.pending.length }),
    // Whether it does, which is written to agent.json
    'lanes.set': ({ on } = {}) => setLanes(on === true),
    // A page of a conversation: the last `limit` lines before `before`, the first `limit` from `after` on, or around one
    // line. `subagent` (a file id from a search hit) reads a subagent's own conversation. What was said in it is whole,
    // however long (deon, 2026-12-09: "There should never be a limit on the response size"), unless `max` asks for less
    // (a look at a session, the page's peekRead); what tools took and gave is cut at `max`, or at 8000 characters. A page
    // is fewer lines where they are long: see PAGE_BYTES.
    'session.read': ({ sid, subagent, limit = 200, before, after, around, max } = {}) => {
      const file = subagent ? store.fileById(subagent) : null
      // (which session is the asking's to say: one that does not is no session here)
      const session = file ? null : store.session(String(sid ?? ''))
      const where = file?.path ?? session?.path
      if (!where) throw new HostError('no such session on this machine')
      const t = transcript(where, !!file)
      const chain = t.chain()
      const size = Math.min(Math.max(1, Number(limit) || 200), 1000)
      let to = Number.isInteger(before) ? Math.min(before, chain.length) : chain.length
      // (the line the page is to have: the last of them, the first from `after` on, or the one it is around)
      let at = -1
      if (Number.isInteger(after)) {
        at = Math.min(Math.max(0, after), chain.length)
        to = Math.min(chain.length, at + size)
      } else if (around) {
        at = chain.indexOf(around)
        if (at >= 0) to = Math.min(chain.length, at + Math.ceil(size / 2))
      }
      const from = Number.isInteger(after) ? at : Math.max(0, to - size)
      const cut = Number(max) > 0 ? Number(max) : 0
      // (its rows are made here, in an answer that is sealed whole: nobody between here and the page can make them of what they can't read)
      const page = pageOf((i) => historyRows(t.rows(i, i + 1, cut || TOOL_MAX, cut || Infinity)), from, to, at >= from && at < to ? at : to - 1)
      return { rows: page.rows, from: page.from, to: page.to, total: chain.length, session: session ?? store.remnant(file.sid) ?? null, open: host.open()[sid] ?? null }
    },
    'session.start': (args) => host.start(args ?? {}),
    'session.resume': (args) => host.resume(args ?? {}),
    // A session carried whole to another machine: its transcript, packed, and sealed with
    // the account's key, handed over a piece at a time. The server passes each piece on as
    // it is, and the other machine puts them together. One is packed only for whoever
    // signed for it (see ORDERED).
    'session.export': ({ sid } = {}) => {
      const { packed } = host.exportSession({ sid })
      const bytes = Buffer.from(sealBytes(new Uint8Array(packed), sealKey))
      const id = crypto.randomUUID()
      held(outgoing).set(id, { bytes, at: Date.now() })
      // (where it ran is the order's to say to the machine it goes to, which the page signed: it is not said here in the open)
      return { id, sealed: true, size: bytes.length, parts: Math.ceil(bytes.length / CARRY_PART) }
    },
    'session.export.part': ({ id, part } = {}) => {
      const out = held(outgoing).get(id)
      if (!out || out.file) throw new HostError('that transcript is no longer held here: start again')
      const parts = Math.ceil(out.bytes.length / CARRY_PART)
      if (!Number.isInteger(part) || part < 0 || part >= parts) throw new HostError('the transcript has no such part')
      out.at = Date.now()
      if (part === parts - 1) outgoing.delete(id)
      return { data: out.bytes.subarray(part * CARRY_PART, (part + 1) * CARRY_PART).toString('base64') }
    },
    // A file on this machine that a link in a session's chat names (files.mjs): found from
    // what the link says and where its session runs, read, and sealed whole with the
    // account's key. It leaves here no other way, and only for a device that signed for it
    // (see ORDERED). What it is and where it was found go sealed too; its size shows. The
    // first piece goes with the answer, and a file of more pieces hands the rest over as
    // a transcript's are.
    'file.read': async ({ path: target, cwd, sid, near } = {}) => {
      if (!servesFiles) throw new HostError(config.files === false ? 'opening files is turned off on this machine (agent.json, "files")' : 'this machine opens files only from the folders its owner named, and none are named: the ones sessions may be started in (the installer\'s --spawn), or others for this (--files)')
      try {
        const found = await findFile(target, { cwd: typeof cwd === 'string' && cwd ? cwd : (store.session(String(sid ?? ''))?.cwd ?? ''), near, within: [...filesFrom, ...sessionFolder(sid)] })
        const { bytes, ...listing } = await readFile(found)
        const { real, ...where } = found
        const file = seal({ ...where, name: path.basename(found.path), sep: path.sep }, sealKey)
        // (an empty file is nothing to seal: that it is empty is said with the rest of what it is)
        if (bytes && !bytes.length) return { file, size: 0, parts: 0, data: '' }
        const packed = sealFile(bytes ?? Buffer.from(JSON.stringify(listing)), keys.key)
        const id = crypto.randomUUID()
        const parts = Math.ceil(packed.length / CARRY_PART)
        if (parts > 1) {
          // (a few at most are held for their later pieces: one nobody came back for makes way for the next)
          const waiting = [...held(outgoing)].filter(([, o]) => o.file)
          for (const [old] of waiting.slice(0, Math.max(0, waiting.length - FILES_HELD + 1))) outgoing.delete(old)
          outgoing.set(id, { bytes: packed, at: Date.now(), file: true })
        }
        return { id: seal(id, sealKey), file, size: packed.length, parts, data: packed.subarray(0, CARRY_PART).toString('base64') }
      } catch (err) {
        if (err instanceof FileError) throw new HostError(err.message)
        // (what else went wrong may name what is on this machine: that is for the log here, and is not sent)
        log('file.read failed:', err.stack ?? err)
        throw new HostError('that file could not be read')
      }
    },
    'file.part': ({ id, part } = {}) => {
      const out = held(outgoing).get(id)
      if (!out?.file) throw new HostError('that file is no longer held here: open it again')
      const parts = Math.ceil(out.bytes.length / CARRY_PART)
      if (!Number.isInteger(part) || part < 1 || part >= parts) throw new HostError('the file has no such part')
      out.at = Date.now()
      if (part === parts - 1) outgoing.delete(id)
      return { data: out.bytes.subarray(part * CARRY_PART, (part + 1) * CARRY_PART).toString('base64') }
    },
    // A file written on this machine (files.mjs): one a device of the account's sends to a
    // session's folder or to that folder's uploads, or one that was opened from here and
    // comes back changed. It is taken only on an order (see ORDERED), which says where it
    // goes, how long it is and the SHA-256 of what is in it: so what is written is what
    // that device signed for, and bytes handed over in their place are not written,
    // sealed with the account's key or not. Where it is to go is settled before any of it
    // is held. Its first piece comes with the order, and one of more pieces hands the rest
    // over after, as it is asked for them.
    'file.write': async ({ path: target, name, into, cwd, sid, size, sha, was, parts, ask, data } = {}) => {
      const intoSession = config.upload === false ? [] : sessionFolder(sid)
      if (!takesFiles && !intoSession.length) throw new HostError(config.upload === false ? 'taking files is turned off on this machine (agent.json, "upload")' : 'this machine takes files only into the folders sessions may be started in (the installer\'s --spawn), and none are named; its agent.json can have them taken into the folders it opens files from as well ("upload": true)')
      if (!Number.isInteger(size) || size < 0 || typeof sha !== 'string' || sha.length > 64 || !Number.isInteger(parts)) throw new HostError('what that file is was not said')
      // (a file that was opened is written back over what was read, and over nothing else: which that was has to be said)
      if (target && (typeof was !== 'string' || !was)) throw new HostError('which file that takes the place of was not said')
      if (size > FILE_MAX) throw new HostError(`that file is too large to take: ${mb(size)} MB, and the most is ${mb(FILE_MAX)}`)
      // (sealed, it is 32 bytes longer than it is; and an empty one is nothing to seal, and comes as nothing)
      if (parts !== (size ? Math.ceil((size + 32) / CARRY_PART) : 0)) throw new HostError('what that file is was not said')
      // (`ask`: what the device that asked will know the answer to this by, said back sealed with what was written)
      const want = { size, sha, was: typeof was === 'string' ? was : undefined, parts, ask: typeof ask === 'string' && ask.length <= 64 ? ask : undefined }
      try {
        want.where = await placeFile(target ? { path: target } : { name, into }, { cwd: typeof cwd === 'string' && cwd ? cwd : (store.session(String(sid ?? ''))?.cwd ?? ''), within: [...(takesInto ?? []), ...intoSession], own: ownHome })
        const piece = pieceOf(data, parts)
        if (parts <= 1) return await written(want, piece ? [piece] : [])
        const waiting = [...held(arriving)]
        for (const [old] of waiting.slice(0, Math.max(0, waiting.length - FILES_HELD + 1))) arriving.delete(old)
        const id = crypto.randomUUID()
        arriving.set(id, { want, parts: [piece], size: piece.length, at: Date.now() })
        return { id: seal(id, sealKey), part: 1 }
      } catch (err) {
        throw notWritten(err)
      }
    },
    'file.write.part': async ({ id, part, data } = {}) => {
      const got = held(arriving).get(id)
      if (!got) throw new HostError('that file is no longer held here: send it again')
      if (part !== got.parts.length) throw new HostError('a part of the file arrived out of turn')
      const piece = pieceOf(data, got.want.parts)
      got.size += piece.length
      got.at = Date.now()
      if (got.size > got.want.size + 32) {
        arriving.delete(id)
        throw new HostError('more arrived than the file that was signed for, so nothing was written')
      }
      got.parts.push(piece)
      if (got.parts.length < got.want.parts) return { part: got.parts.length }
      arriving.delete(id)
      try {
        return await written(got.want, got.parts)
      } catch (err) {
        throw notWritten(err)
      }
    },
    'session.import.part': ({ id, part, data } = {}) => {
      if (typeof id !== 'string' || !id || id.length > 64) throw new HostError('whose part this is was not said')
      const got = held(incoming).get(id) ?? { parts: [], size: 0, at: Date.now() }
      if (part !== got.parts.length) throw new HostError('a part of the transcript arrived out of turn')
      const bytes = Buffer.from(String(data ?? ''), 'base64')
      got.size += bytes.length
      got.at = Date.now()
      incoming.delete(id)
      if (got.size > CARRY_MAX + 64) throw new HostError('the transcript is too large to carry over whole')
      got.parts.push(bytes)
      incoming.set(id, got)
      return { part }
    },
    'session.import': ({ id, like, mode, model, effort, listed } = {}) => {
      const got = held(incoming).get(id)
      incoming.delete(id)
      if (!got) throw new HostError('no transcript arrived to start from')
      const packed = Buffer.concat(got.parts)
      // (a transcript is taken sealed, by another of the account's machines, or not at all)
      if (!isSealedBytes(packed)) throw new HostError('the transcript did not come sealed, so it was not taken')
      const opened = openBytes(new Uint8Array(packed), sealKey)
      if (!opened) throw new HostError(NO_KEY)
      return host.importSession({ packed: Buffer.from(opened), like, mode, model, effort, listed })
    },
    // A new session that starts from words: a handoff another session wrote (`text`), or
    // what the server kept of a chat whose transcript can't be had (`rows`). They arrive
    // here opened, where they were sealed.
    'session.seed': ({ like, text, rows, mode, model, effort, listed } = {}) => {
      if (unopened(text) || unopened(rows)) throw new HostError(NO_KEY)
        // (a session's handoff comes as its turn ended, with how it ended: whether it is one is said here, where it can be read)
      if (text && typeof text === 'object') {
        if (text.aborted || text.reason === 'aborted') throw new HostError('the session was interrupted before it had written its handoff')
        if ((text.reason && text.reason !== 'answer') || !String(text.text ?? '').trim()) throw new HostError('the session wrote no handoff' + (text.reason && text.reason !== 'answer' ? ` (${text.reason})` : ''))
        text = String(text.text)
      }
      const said = (Array.isArray(rows) ? chatText(rows) : typeof text === 'string' ? text : '').trim()
      if (!said) throw new HostError('there is nothing to start the new session from')
      return host.start({ like, prompt: (Array.isArray(rows) ? CHAT_LEAD : HANDOFF_LEAD) + '\n\n---\n\n' + said, mode, model, effort, listed })
    },
    'session.send': (args) => host.send(args ?? {}),
    'session.stop': (args) => host.stop(args ?? {}),
    'session.mode': (args) => host.setMode(args ?? {}),
    // cswap, where the machine has it: the Claude accounts here, and a switch to one of them
    'cswap.list': () => cswap.list(),
    'cswap.switch': ({ to } = {}) => cswap.switchTo(to),
    // What the plugin here is, looked at now, for whoever asked (`nonce`: theirs, said back, so that an answer from
    // before is not taken for this one): each copy, with the list it carries where that is signed, and the agent's own
    // What a session started here can run on, as Claude Code here says (Host.models): asked and answered sealed, as any read is
    models: ({ fresh } = {}) => host.models({ fresh: fresh === true }),
    'plugin.measure': ({ nonce } = {}) => ({
      nonce: String(nonce ?? '').slice(0, 64),
      at: Date.now(),
      checks: checks(),
      release: agentRelease(),
      agentList: listOf(path.join(ownHome, 'agent')),
      plugins: measure({ fresh: true }).map((m) => ({ ...m, ...(m.signed ? listOf(m.dir) : {}) })),
    }),
    // The folders a person used, allowed or not (`auto`), and those of them turned off (`off`)
    'spawn.folders': ({ auto, off } = {}) => setFolders({ auto, off }),
    // The plugin and this agent brought up to the release asked for
    'agent.upgrade': (args) => upgrade(args ?? {}),
  }

  // The folders a person used: allowed or not, and which of them are turned off. Written to agent.json, and gone by
  // from now on
  function setFolders({ auto, off }) {
    const file = path.join(ownHome, 'agent.json')
    const kept = JSON.parse(fs.readFileSync(file, 'utf8'))
    kept.spawn = { ...(kept.spawn ?? {}) }
    if (typeof auto === 'boolean') kept.spawn.auto = auto
    if (Array.isArray(off)) kept.spawn.autoOff = [...new Set(off.map(String).filter((f) => path.isAbsolute(f)))].slice(0, 500)
    fs.writeFileSync(file, JSON.stringify(kept, null, 2) + '\n', { mode: 0o600 })
    Object.assign(host.spawnConfig, { auto: kept.spawn.auto === true, autoOff: kept.spawn.autoOff ?? [] })
    host.refreshAuto()
    refreshFileRoots()
    announce()
    log(`the folders a person used are ${host.spawnConfig.auto ? 'allowed' : 'not allowed'} for sessions started from the page (${host.autoList.length}, and ${host.spawnConfig.autoOff.length} turned off)`)
    return { auto: host.spawnConfig.auto, folders: host.autoList, off: host.spawnConfig.autoOff }
  }

  // Whether Claude Haiku makes the Timeline's blocks of this computer's sessions: written to agent.json, and gone by from now on
  function setLanes(on) {
    const file = path.join(ownHome, 'agent.json')
    let kept = {}
    try {
      kept = JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch {}
    kept.lanes = { ...(kept.lanes ?? {}), on }
    fs.writeFileSync(file, JSON.stringify(kept, null, 2) + '\n', { mode: 0o600 })
    config.lanes = kept.lanes
    if (lanes.on !== on) {
      lanes.setOn(on)
      log(on ? "Claude Haiku makes the Timeline's blocks of this computer's sessions" : "Claude Haiku no longer makes the Timeline's blocks of this computer's sessions")
    }
    return { on }
  }

  function describe() {
    const about = {
      roots: config.roots,
      // (the folders the owner listed, and the ones a person used where those are allowed, with the ones turned off)
      spawn: host.canStart() || host.spawnConfig.auto ? { folders: host.spawnConfig.enabled ? host.spawnConfig.folders : [], auto: host.spawnConfig.auto ? host.autoList : null, autoOff: host.spawnConfig.autoOff ?? [], modes: host.spawnConfig.modes } : null,
      // (what the plugin here is, and what release this agent is)
      plugins: measure().map(({ wrong, extra, ...m }) => ({ ...m, wrong: wrong?.length ?? 0, extra: extra?.length ?? 0 })),
      release: agentRelease(),
      checks: checks(),
      // (an upgrade of this agent waiting for its sessions to be done)
      upgrade: waitingUpgrade ? { release: waitingUpgrade.release, at: waitingUpgrade.at } : null,
      // (the folders a file may be opened from, and the ones a file is taken into)
      files: filesFrom ?? [],
      upload: takesInto ?? [],
      stats: { ...store.stats(), pending: indexer.pending.length, bytesLeft: Math.max(0, indexer.bytesLeft) },
      // (how its installer is run by hand here, for the page to say so exactly: this agent's folder, where agent.json is,
      // and on Windows the Git Bash that runs it, found as Claude Code finds it, or null where there is none)
      installer: { home: ownHome, bash: process.platform === 'win32' ? findGitBash(host.shellEnv()) : null },
    }
    // What the machine is called and what its agent can do are the account's to see as a
    // device of its own, and are in the open: among them that it seals all it says (2),
    // and does what it is asked on a signed order alone. Its folders, what it has indexed,
    // and everything of the sessions it runs or has open are sealed: of those the server
    // is told which sessions they are (it passes a reply on to the machine that runs
    // one), and nothing of them.
    return {
      ...machine,
      agent: VERSION,
      node: process.version,
      capabilities: ['sessions', 'search', 'prompts', 'lanes', 'measure', 'auto-folders', 'models', ...(checks() ? ['upgrade'] : []), ...(host.canStart() ? ['spawn', 'branch', 'listed'] : []), ...(config.relay?.port ? ['relay'] : []), ...(cswap.path ? ['cswap'] : []), ...(servesFiles ? ['files'] : []), ...(takesFiles ? ['upload'] : []), 'sealed', 'orders'],
      sealed: 3,
      spawn: host.canStart(),
      card: seal(about, sealKey),
      hosted: host.list().map(({ sid, ...rest }) => ({ sid, s: seal(rest, sealKey) })),
      open: Object.fromEntries(Object.entries(openSessions()).map(([sid, { title, firstPrompt, ...rest }]) => [sid, { named: seal(title || String(firstPrompt ?? '').slice(0, 80), sealKey), s: seal(rest, sealKey) }])),
    }
  }

  // ---- Orders. What acts here is done only on an order: what a person asked from a
  // phone or a browser that is one of the account's devices, signed there with that device's own key
  // (seal.mjs). Which devices those are is on the list the account's root signed, which this
  // machine reads from the server before it goes by an order (freshDevices, below), and
  // keeps: it takes a list only where it is the account's and no older than the one it
  // has, so a device taken off the list is refused from then on, whatever the server
  // hands over later.
  // It is run with what the order says, not with what came beside it, which is the
  // server's to have written. What only reads needs none, and is run with what the page
  // sealed for it and nothing else; what only stops a session needs none either (`asked`).
  // The orders run are remembered in a file, so that none is run again after a restart.
  const ordersFile = path.join(process.env.MANYCLAWS_HOME || path.join(os.homedir(), '.manyclaws'), 'orders.json')
  let ordersKept = null
  try {
    ordersKept = JSON.parse(fs.readFileSync(ordersFile, 'utf8'))
  } catch {}
  // An agent that remembers no orders (one newly installed, or installed again in an old one's place as the same
  // machine) cannot tell an order it has run from one it has not: so it runs none that was made before it started
  // remembering, which is noted with the orders and outlasts them by as long as an order may be run.
  const INSTALLED = 'remembering since'
  const fresh = !ordersKept || typeof ordersKept !== 'object'
  if (fresh) ordersKept = { [INSTALLED]: Date.now() }
  const since = Number(ordersKept[INSTALLED]) || 0
  const orders = orderMemory(ordersKept, (now) => {
    try {
      fs.writeFileSync(ordersFile, JSON.stringify(now), { mode: 0o600 })
    } catch {}
  })
  if (fresh) {
    try {
      fs.writeFileSync(ordersFile, JSON.stringify(ordersKept), { mode: 0o600 })
    } catch {}
  }
  const devicesFile = path.join(process.env.MANYCLAWS_HOME || path.join(os.homedir(), '.manyclaws'), 'devices')
  let devicesKept = null
  try {
    devicesKept = fs.readFileSync(devicesFile, 'utf8')
  } catch {}
  // (and the devices it has seen taken off that list, which are none of the account's here again whatever list has them
  // later: kept by whose list it is, so that another key's starts with none)
  const goneFile = devicesFile + '-gone.json'
  const whose = keys ? Buffer.from(keys.checker).toString('base64url') : ''
  let goneKept = []
  try {
    const was = JSON.parse(fs.readFileSync(goneFile, 'utf8'))
    if (was?.checker === whose && Array.isArray(was.gone)) goneKept = was.gone
  } catch {}
  const devices = devicesMemory(
    devicesKept,
    sealKey,
    keys?.checker,
    (now) => {
      try {
        fs.writeFileSync(devicesFile, now, { mode: 0o600 })
      } catch {}
    },
    {
      gone: goneKept,
      saveGone: (gone) => {
        log(`a device was taken off the list of your account's devices: what it asks is refused here from now on, whatever list has it later (${gone.length} taken off so far)`)
        try {
          fs.writeFileSync(goneFile, JSON.stringify({ checker: whose, gone }), { mode: 0o600 })
        } catch {}
      },
    },
  )
  let devicesRead = null // the last reading of that list from the server, or the one under way: { at, done }
  let taken = null // the order the call being answered was run on: forgotten again if it did not run after all
  const take = (order, to, does) => {
    try {
      const o = takeOrder(order, { key: sealKey, devices: devices.list, to, does, seen: orders })
      taken = o.n
      if (o.at < since) throw new OrderRefused('it was asked before the agent on this machine was installed, which cannot tell whether it was run then: ask again (if it is refused again, the clock of the device you are asking from is behind this machine\'s)')
      return o
    } catch (err) {
      if (!(err instanceof OrderRefused)) throw err
      throw new HostError(`this machine does what it is asked only when one of your devices signed it: ${err.message}`)
    }
  }
  const asks = (order) => readOrder(order, sealKey, devices.list)?.do
  // A session is started here only for one of the account's own devices that may start them (mayStart): not one that
  // was added as not its owner's own, which is one of the account's for a day, and not one its owner turned that off
  // for, signed with the account's root (Account, Browsers). A reply to a session that is running is not starting one.
  // What is said where one may not, naming the device that asked by what the list calls it, and why it may not: what is
  // refused is said as what it is (`does`: it starts a session, it is updated, it starts sessions in more folders)
  const startedBy = (o, does = 'starts a session') => {
    const d = devices.list?.devices?.find((x) => x.key === o.by)
    if (mayStart(d)) return o
    const who = d?.name ? `${d.name}, which asked,` : 'the device that asked'
    const why = !d ? 'the device that asked is not on the list of your devices this computer has' : d.until !== undefined ? `${who} was added as not your own (one of your account's devices for a day)` : `starting sessions is turned off for ${d.name || 'the device that asked'} (Account, Browsers)`
    throw new HostError(`this computer ${does} only when that is asked from one of your own devices that may start sessions, and ${why}`)
  }
  // A new session from another, on the order for it: which says how it is to be made (new,
  // clone or handoff), so that one asked for empty is not made from words instead
  const branch = (a, ...hows) => {
    const o = readOrder(a.order, sealKey, devices.list)
    if (o && o.do === 'branch' && !hows.includes(o.with.how)) throw new HostError('this machine does what it is asked only when one of your devices signed it: it was signed for something else')
    return startedBy(take(a.order, machine.id, ['branch'])).with
  }
  // And nothing is started here with a plugin that is not a release (its files as the list it carries has them, signed
  // by a key this computer was installed with), unless the account's owner allowed that plugin on this computer by its
  // digest: the plugin has the account's key, and what it would be handed here is what is asked of a session
  // (why not, or null where it may be)
  const pluginRefused = () => {
    if (!checks()) return null
    const dir = hostedPlugin()
    if (!dir || !fs.existsSync(dir)) return null
    const r = pluginRelease(dir, signersFile)
    if (r.as || allowedOn(devices.list, machine.id, r.digest)) return null
    return `the ManyClaws plugin on this computer ${r.signed ? `is not as release ${r.release} lists it` : 'carries no release signed by a key this computer knows'} (what it is: ${r.digest.slice(0, 12)}): no session is started here until it is a release again, or you allow it on your page`
  }
  host.guard = () => {
    const why = pluginRefused()
    if (!why) return
    measuredAt = 0
    announce()
    throw new HostError(why)
  }
  // What may start a session: before one is gone by with a plugin that is not a release, the list of devices is read
  // afresh, whatever was read a moment ago (what its owner allowed may be a moment old)
  const STARTS = new Set(['session.start', 'session.resume', 'session.seed', 'session.import'])
  // (what a new session is seeded with is what another of the account's computers sealed, or it is nothing: a handoff
  // sealed whole, or rows each sealed whole. A row with anything of it in the open is not one.)
  const cameSealed = (v) => (Array.isArray(v) ? v.length > 0 && v.every((row) => row && isSealedWhole(row.row)) : isSealed(v))
  // For each call that acts: what it is run with, from its order (`a` is what came, opened; `raw`, as it came).
  // Every order this agent takes is signed for this machine, and says in itself which
  // session it is about: one signed for a session's own plugin, or for another machine's
  // agent, is not taken here, so an order has one runner and that runner's memory of it.
  const ORDERED = {
    // A reply, for a session this machine runs
    // (`restart`: signed with it where the page hears nothing from the session's plugin, though this machine says it runs
    // the session: it is started again for the reply, Host.restart)
    'session.send': (a) => {
      const w = take(a.order, machine.id, ['prompt']).with
      return { sid: String(w.sid ?? ''), text: String(w.text ?? ''), restart: w.restart === true }
    },
    'session.resume': (a) => {
      const what = asks(a.order)
      // A reply to a session that has exited, which starts it again (a reply to one this machine is running goes to it)
      if (what === 'prompt') {
        const o = take(a.order, machine.id, ['prompt'])
        const w = o.with
        if (!host.hosted.has(String(w.sid ?? ''))) startedBy(o)
        return { sid: String(w.sid ?? ''), prompt: String(w.text ?? ''), mode: w.mode, restart: w.restart === true }
      }
      // One opened from its transcript: signed for this machine
      if (what === 'open') {
        const w = startedBy(take(a.order, machine.id, ['open'])).with
        return { sid: w.sid, prompt: w.prompt, mode: w.mode, model: w.model, effort: w.effort, fork: w.fork === true, restart: w.restart === true }
      }
      // A copy of one that is here
      const w = branch(a, 'clone')
      return { sid: w.from, fork: true, idle: true, mode: w.mode, listed: w.listed }
    },
    'session.start': (a) => {
      if (asks(a.order) === 'branch') {
        const w = branch(a, 'new')
        return { ...(w.cwd ? { cwd: w.cwd } : { like: w.like }), idle: true, mode: w.mode, listed: w.listed }
      }
      const w = startedBy(take(a.order, machine.id, ['start'])).with
      return { cwd: w.cwd, prompt: w.prompt, mode: w.mode, model: w.model, effort: w.effort, name: w.name, create: w.create === true, listed: w.listed }
    },
    // Which of the folders a person used sessions may be started in: allowed or not, and those turned off. Any of the
    // account's devices may narrow that; widening it is starting sessions where they could not be, which is for one
    // that may start them
    // An upgrade to a release, named with what its plugin is (its digest); `now`: the sessions this agent runs are ended
    // for it, where it has to be started again, rather than waited for
    'agent.upgrade': (a) => {
      const w = startedBy(take(a.order, machine.id, ['upgrade']), 'is updated').with
      return { release: Number(w.release), digest: String(w.digest ?? ''), now: w.now === true }
    },
    'spawn.folders': (a) => {
      const o = take(a.order, machine.id, ['folders'])
      const auto = typeof o.with.auto === 'boolean' ? o.with.auto : undefined
      const off = Array.isArray(o.with.off) ? o.with.off.map(String) : undefined
      const wider = (auto === true && !host.spawnConfig.auto) || (off && (host.spawnConfig.autoOff ?? []).some((f) => !off.includes(f)))
      if (wider) startedBy(o, 'starts sessions in more folders')
      return { auto, off }
    },
    'session.seed': (a, raw) => {
      if (!cameSealed(raw.rows ?? raw.text)) throw new HostError('what the new session was to start from did not come sealed, so it was not started')
      if (Array.isArray(a.rows) && a.rows.some((row) => unopened(row?.row))) throw new HostError(NO_KEY)
      // (each row came sealed whole, `row`: who said it, what was said and a tool's name are what was sealed there, and
      // nothing that came beside it is read. One too long for one sealed thing came in pieces, put together here)
      const rows = Array.isArray(a.rows)
        ? a.rows
            .map((row) => joined(row?.row, {}))
            .map((row) => (row && typeof row === 'object' && !Array.isArray(row) ? row : {}))
            .filter((row) => ['user', 'assistant', 'tool', 'result', 'output'].includes(row.role) && row.text)
            .map((row) => ({ role: row.role, text: row.text, ...(typeof row.tool === 'string' ? { tool: row.tool } : {}) }))
        : undefined
      const w = rows ? branch(a, 'clone') : branch(a, 'handoff')
      return { like: w.cwd || w.like, text: rows ? undefined : a.text, rows, mode: w.mode, listed: w.listed }
    },
    'session.import': (a) => {
      const w = branch(a, 'clone')
      return { id: a.id, like: w.cwd || w.like, mode: w.mode, listed: w.listed }
    },
    // A transcript is packed to leave here for whoever signed for it: which session's, the order says
    'session.export': (a) => ({ sid: String(take(a.order, machine.id, ['export']).with.sid ?? '') }),
    'session.mode': (a) => {
      const w = take(a.order, machine.id, ['mode']).with
      return { sid: String(w.sid ?? ''), mode: String(w.mode ?? '') }
    },
    'cswap.switch': (a) => ({ to: take(a.order, machine.id, ['cswap']).with.to }),
    // Claude Haiku making the Timeline's blocks here, or not. Turning it on spends the account's Claude tokens here, as
    // starting a session does: that is for a device that may start them. Any of the account's devices turns it off.
    'lanes.set': (a) => {
      const o = take(a.order, machine.id, ['lanes'])
      const on = o.with.on === true
      if (on) startedBy(o, 'has Claude Haiku read its sessions')
      return { on }
    },
    // A file is read for whoever signed for it: which file, and where its session runs, are the order's to say
    'file.read': (a) => {
      const w = take(a.order, machine.id, ['file']).with
      return { path: w.path, cwd: w.cwd, sid: w.sid, near: w.near }
    },
    // (and the rest of one is handed to whoever was told, sealed, which it is)
    'file.part': (a, raw) => {
      if (!isSealed(raw.id)) throw new HostError('which file that is did not come sealed')
      return { id: a.id, part: a.part }
    },
    // A file is written for whoever signed for it: where it goes, how long it is and what is in it (its SHA-256) are
    // the order's to say, and of what came beside the order only the bytes themselves are taken, which are held to that
    // It is written only while it is newly asked: an order is good for an hour, and one to write that was held back on
    // its way would land over whatever the file had become since.
    'file.write': (a) => {
      const o = take(a.order, machine.id, ['write'])
      if (Date.now() - o.at > WRITE_ASKED_MS) throw new HostError('this machine writes a file only where that was asked in the last five minutes, and by the clock of the device that asked this was longer ago: ask again')
      const w = o.with
      return { path: w.path, name: w.name, into: w.into, cwd: w.cwd, sid: w.sid, size: w.size, sha: w.sha, was: w.was, parts: w.parts, ask: w.ask, data: a.data }
    },
    // (and the rest of one comes from whoever was told, sealed, which it is)
    'file.write.part': (a, raw) => {
      if (!isSealed(raw.id)) throw new HostError('which file that is did not come sealed')
      return { id: a.id, part: a.part, data: a.data }
    },
  }

  // ---- The server

  const headers = { authorization: 'Bearer ' + config.token, 'content-type': 'application/json', 'x-manyclaws-machine': machine.id }
  // A request to the server, with the time it is given, and its answer's text read inside that time (a body that
  // stops half way is a request that has not ended)
  const request = (p, init = {}, ms = 30_000) => ended((signal) => fetch(server + p, { ...init, headers, signal }).then(async (r) => ({ ok: r.ok, status: r.status, text: await r.text() })), ms)
  const post = (p, body, ms = 30_000) => request(p, { method: 'POST', body: JSON.stringify(body) }, ms)
  // A call's answer, sent until the server has had it, three times at the most. Sent once, an answer whose request
  // failed on its way (a connection the server had let go of meanwhile, the network gone for a moment) was lost, and
  // whoever had asked waited for nothing: a transcript on its way to another machine never arrived for one piece of
  // it. The server takes an answer it has had already for nothing new. One that ran out of its time is sent again too,
  // on another connection (the one it went on is let go of with it), all but a big one (`big`), which had all the time
  // it is given.
  const sendAnswer = async (body, big) => {
    const text = JSON.stringify(body)
    const ms = big ? ANSWER_BIG_MS : text.length > ANSWER_LARGE ? ANSWER_LARGE_MS : ANSWER_MS
    for (let tries = 1; ; tries++) {
      try {
        return await request('/api/machine/result', { method: 'POST', body: text }, ms)
      } catch (err) {
        if (tries >= 3 || (big && err?.name === 'TimeoutError')) throw err
        if (err?.name === 'TimeoutError') log('result: ' + err.message + ': sent again')
        await new Promise((done) => setTimeout(done, 300 * tries))
      }
    }
  }

  if (ready) {
    let helloTimer = null
    announce = () => {
      clearTimeout(helloTimer)
      helloTimer = setTimeout(async () => {
        try {
          const r = await post('/api/machine/hello', { machine: describe() })
          if (!r.ok) log('hello refused:', r.status, r.text.slice(0, 400))
          // (a token the server will not take is one to be replaced by the plugin's: see takeFromPlugin)
          tokenRefused = r.status === 401
        } catch (err) {
          log('server unreachable:', err.message, err.cause?.message ?? '')
        }
        helloTimer = setTimeout(announce, HELLO_MS)
      }, 50)
    }
    announce()

    // Calls come down a long poll; each answer goes back on its own
    let cursor = 0
    // (when a poll last ended, either way, and which loop is the one polling: see the timer under the loop)
    let polled = Date.now()
    let polling = 0
    const poll = async (mine = ++polling) => {
      for (;;) {
        // (a loop that was given up for stopped, and has woken after all, leaves the polling to the one started in its place)
        if (mine !== polling) return
        try {
          const r = await request(`/api/machine/poll?machine=${machine.id}&after=${cursor}&wait=${POLL_WAIT_S}`, {}, POLL_MS)
          polled = Date.now()
          if (!r.ok) throw new Error('poll ' + r.status)
          const { commands = [], unknown } = JSON.parse(r.text)
          // The server doesn't know the machine yet, or restarted and has forgotten what
          // it runs: say hello, and give that a moment before asking again
          if (unknown) {
            announce()
            await new Promise((r) => setTimeout(r, 1000))
          }
          for (const c of Array.isArray(commands) ? commands : []) {
            // (what is not a call is passed over, and no call ends the agent: not one with no name, nor one whose answer could not be made)
            if (!c || typeof c !== 'object') continue
            if (Number.isFinite(c.seq)) cursor = Math.max(cursor, c.seq)
            answer(c).catch((err) => log('a call was not answered:', err?.stack ?? err))
          }
        } catch (err) {
          polled = Date.now()
          // One whose answer did not come in its time is asked again at once, on another connection (the one it went on
          // is let go of with it). What the answer carried is still the server's to hand over: it keeps a call until
          // this machine's next poll says it has had it, or the call's own time is up. Said in the log, as it is how often
          // a machine's connections go quiet on it.
          if (err?.name === 'TimeoutError') {
            log('poll:', err.message + ': asked again')
            continue
          }
          // (a request that did not end is said whether or not the rest is: it is what stops a machine being heard)
          if (flags.verbose || err?.name === 'StuckError') log('poll:', err.message)
          await new Promise((r) => setTimeout(r, 3000))
        }
      }
    }
    // The loop above is all that asks for this machine's calls, and nothing here can end it. Should it stop all the
    // same, for longer than three polls take, another is started in its place: without one the machine goes on
    // saying hello, so it shows as there, and answers nothing it is asked.
    setInterval(() => {
      if (Date.now() - polled < 3 * POLL_MS) return
      log(`no poll has ended in ${Math.round((Date.now() - polled) / 1000)} s: polling is started again`)
      polled = Date.now()
      poll()
    }, POLL_MS).unref()
    // What a call is run with, of what came with it (`raw`).
    // What acts: what its order says (ORDERED), with what came sealed beside it opened.
    // A piece of a transcript on its way, and what only stops: as it came (PLAIN).
    // Everything else reads, and is run with the one thing the page sealed for it (`c`:
    // which session, which folder, what words, how many) and nothing that came beside
    // it. What comes beside it is the server's to have written: read by that, a machine
    // would search its sessions for words of the server's choosing, or read one a row
    // at a time, and how long each answer came to would say what is in them. With no
    // `c`, nothing is read.
    const asked = (method, raw) => {
      const came = raw && typeof raw === 'object' ? raw : {}
      if (Object.hasOwn(ORDERED, method)) return ORDERED[method](openAll(came, sealKey), came)
      if (Object.hasOwn(PLAIN, method)) return Object.fromEntries(PLAIN[method].map((k) => [k, came[k]]))
      if (!isSealed(came.c)) throw new HostError(UNSEALED_ASK)
      const what = open(came.c, sealKey, null)
      if (!what || typeof what !== 'object' || Array.isArray(what)) throw new HostError(NO_KEY)
      return what
    }
    // The list of the account's devices, read from the server and taken where it is the account's
    const readList = async () => {
      try {
        const r = await request('/api/agent/devices', {}, 10_000)
        if (r.ok) devices.take(JSON.parse(r.text).devices)
      } catch {}
    }
    // The account's devices, as the server has them now: asked for before an order is gone by (and not again within two seconds)
    const freshDevices = async () => {
      // (orders that come together are gone by one reading, which each of them waits for)
      if (!devicesRead || Date.now() - devicesRead.at >= DEVICES_MS) devicesRead = { at: Date.now(), done: readList() }
      await devicesRead.done
    }
    // And read as the agent starts, and every so often after, with no order to go by (DEVICES_EVERY_MS). Those readings
    // are apart from the one an order waits for: an order from a browser that was approved a moment ago is
    // gone by the list as it stands then, not by one read just before the browser was on it.
    readList()
    setInterval(readList, DEVICES_EVERY_MS).unref()
    const answer = async (c) => {
      // (a call with no name is one this machine does not know)
      const method = typeof c.method === 'string' ? c.method : ''
      let body
      try {
        const fn = Object.hasOwn(methods, method) ? methods[method] : null
        if (!fn) throw new HostError('unknown method ' + method)
        if (Object.hasOwn(ORDERED, method)) await freshDevices()
        if (STARTS.has(method) && pluginRefused()) await readList()
        // (what comes in from the page is opened, and what goes back closed)
        taken = null
        const args = asked(method, c.args)
        const order = taken
        // (what did not run after all may be asked again with the order it had: the server falls back from one way of making a session to another.
        // Not an order to write a file: that is good for one try, and one that was refused, since the file had changed
        // here or what came was not the file, is not run later by whoever kept it. The page signs each try anew.)
        const value = await Promise.resolve()
          .then(() => fn(args))
          .catch((err) => {
            if (order && method !== 'file.write') orders.forget(order)
            throw err
          })
        body = { machine: machine.id, id: c.id, ok: true, value: closed(method, value, sealKey) }
      } catch (err) {
        if (!(err instanceof HostError)) log(method, 'failed:', err?.stack ?? err)
        // (why not, sealed: it may name a folder, a file or a session. That it does not know a call is said in the open: the
        // name is the server's own, and it is by this that the server says a machine's agent wants bringing up to date.)
        const why = String(err?.message ?? err)
        body = { machine: machine.id, id: c.id, ok: false, error: why.startsWith('unknown method ') ? why : seal(why, sealKey) }
      }
      // (a transcript on its way to another machine is megabytes, and so may a file be: each is given the time that takes)
      sendAnswer(body, method === 'session.export.part' || method.startsWith('file.')).catch((err) => log('result not sent:', err.message))
    }
    poll()
  } else if (config.locked) {
    // They are in the keychain, and it would not hand them over (it is locked, as it is until the account's user has
    // signed in on the machine's own screen): asked again by starting again, which whatever keeps the agent running does
    log(`this machine's API token and key are in the keychain, which did not hand them over (${config.locked}): starting again in a moment to ask again`)
    setTimeout(() => process.exit(1), 15_000)
  } else {
    const how = '(in Claude Code: /plugin, the gear beside manyclaws, then a new session). Indexing meanwhile'
    log(!server ? 'no server in agent.json: indexing only' : !config.token ? `no API token yet: waiting for the ManyClaws plugin to give this machine its token and key ${how}` : `no encryption key yet: waiting for the ManyClaws plugin to give this machine its key ${how}`)
  }

  // ---- The relay: the machine's mods talk to the agent, and the agent to the server,
  // so the machine has one connection out

  if (config.relay?.port && ready) {
    const relay = http.createServer(async (req, res) => {
      const done = (status, body) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(typeof body === 'string' ? body : JSON.stringify(body))
      }
      if (!req.url.startsWith('/api/agent/')) return done(404, { error: 'not found' })
      if (config.relay.secret && req.headers.authorization !== 'Bearer ' + config.relay.secret) return done(401, { error: 'bad relay token' })
      const chunks = []
      for await (const c of req) chunks.push(c)
      // Only what a plugin sealed is carried: nothing that says in the open what a session is, or what is said in it,
      // leaves this machine by way of its agent. What a plugin sends with a body is a batch, which says of itself that it
      // is sealed whole and each thing in it likewise, or an answer given at its terminal, which is one sealed thing.
      // What it asks with no body names a session and no more, and asking for its calls it says that it seals.
      const [where, query = ''] = req.url.split('?')
      let body = null
      try {
        body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null
      } catch {}
      const carried =
        req.method === 'GET'
          ? !chunks.length && (where !== '/api/agent/poll' || new URLSearchParams(query).get('sealed') === '3')
          : req.method === 'POST' && where === '/api/agent/events'
            ? body?.meta?.sealed === 3 && Array.isArray(body.events) && body.events.every((e) => e?.sealed === 3)
            : req.method === 'POST' && where === '/api/agent/decision' && isSealed(body?.answer?.a) && Object.keys(body.answer).length === 1
      if (!carried) return done(403, { error: UNSEALED_RELAY, code: 'unsealed' })
      const abort = new AbortController()
      res.on('close', () => abort.abort())
      try {
        const up = await fetch(server + req.url, {
          method: req.method,
          headers: { authorization: headers.authorization, 'x-manyclaws-machine': machine.id, ...(req.headers['content-type'] ? { 'content-type': req.headers['content-type'] } : {}) },
          body: chunks.length ? Buffer.concat(chunks) : undefined,
          signal: abort.signal,
        })
        done(up.status, await up.text())
      } catch (err) {
        if (!abort.signal.aborted) done(502, { error: 'the ManyClaws server is unreachable: ' + err.message })
      }
    })
    relay.listen(config.relay.port, '127.0.0.1', () => log(`relaying this machine's mods on http://127.0.0.1:${config.relay.port}`))
  }

  const stop = () => {
    lanes.stop()
    host.stopAll()
    store.close()
    process.exit(0)
  }
  // What the plugin beside this agent was given (the token, and the key written out), where
  // it leaves a note of them here: taken, and the agent stops, for what keeps it running
  // (launchd, systemd) to start it again with them. That is how a machine whose agent
  // Claude Code installed, with nothing asked, comes to sign in.
  setInterval(() => {
    let changed = []
    try {
      changed = takeFromPlugin({ tokenStands: ready && !tokenRefused })
    } catch (err) {
      log('what the plugin left could not be taken:', err.message)
    }
    if (!changed.length) return
    log(`given its ${changed.join(' and ')} by the ManyClaws plugin: starting again with ${changed.length > 1 ? 'them' : 'it'}`)
    stop()
  }, FROM_PLUGIN_MS)
  // (this timer is what keeps an agent with no token or no key running while it waits: every other one here lets the process end)
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
  log(`ManyClaws agent ${VERSION} on ${machine.name}: ${config.roots.join(', ')} -> ${server || '(no server)'}`)
  // (that it started, for the installer that replaced the one before it: which puts that one back where no word of this comes)
  try {
    fs.writeFileSync(path.join(ownHome, 'agent.started'), JSON.stringify({ version: VERSION, pid: process.pid, at: Date.now() }) + '\n', { mode: 0o600 })
  } catch {}
  for (const line of flags.said ?? []) log(line)
  // The id is kept, so the machine is the same one after a restart
  if (!flags.ephemeral) saveId(config)
}

function saveId(config) {
  const file = path.join(process.env.MANYCLAWS_HOME || path.join(os.homedir(), '.manyclaws'), 'agent.json')
  let current = {}
  try {
    current = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {}
  if (current.id === config.id) return
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({ ...current, id: config.id }, null, 2) + '\n', { mode: 0o600 })
}
