// Sessions the agent runs itself. Started or resumed on request, they run headless
// (Claude Code's stream-json mode, the way an editor hosts it) and stay open for more
// prompts until they've sat idle for a while. With the ManyClaws mod installed they
// report to the server like any session, and their permission prompts go to the page.
import { spawn, execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { startedAsOf } from './transcript.mjs'

const MODES = ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions']
// The ones a machine allows where its owner named none: every one, bypassing permissions too (deon, 2026-10-18, as on
// 2026-10-08: "It should default to everything allowed if not specified"); a list in agent.json narrows them
export const DEFAULT_MODES = MODES
// A model and an effort level are Claude Code's to know, and to refuse (deon, 2026-12-21: "This tool should not hardcode
// releases or models, it should show what's available on the target machine"): the agent takes one that is shaped as
// one, and nothing that would be read as another option (a leading dash)
const MODEL_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._:@/[\]-]{0,199}$/
const EFFORT_SHAPE = /^[a-z][a-z0-9-]{0,31}$/
// How long what Claude Code here says it can run on is kept, where neither the program nor the account it is signed in
// to has changed (Host.models)
const MODELS_MS = 30 * 60_000
const MODELS_ASK_MS = 30_000
// How long a session sits idle before an update that waits for the sessions to be done counts it done, and ends it
// (deon, 2026-10-23: "'Update when they're done' can wait for 30 mins")
export const DONE_IDLE_MINUTES = 30
// A session started (or started again) less long ago than this, that has not finished a turn yet, is not started again
// for a reply: its plugin may not have reported yet, and the reply goes to it as it is (restart)
const RESTART_YOUNG_MS = 60_000
// What a Claude Code session tells its children about itself, which a session the agent
// starts must not take for its own. A service's environment is the account's, and the
// CLAUDE_CODE_ settings in it are the owner's choices (a Git Bash path, a token limit):
// those are passed on. An agent started from inside a session (by hand, by the tests)
// can't tell the two apart, and passes none.
const OF_A_SESSION = /^(CLAUDECODE$|CLAUDE_CODE_(ENTRYPOINT|SESSION_ID|CHILD_SESSION|SESSION_ATTENDED|MESSAGING_SOCKET|MESSAGING_TOKEN|EXECPATH|SSE_PORT)$|CLAUDE_PID$|CLAUDE_EFFORT$|CLAUDE_AGENT_SDK|AI_AGENT$|MANYCLAWS_)/
const INHERITED = /^(CLAUDECODE$|CLAUDE_CODE_|CLAUDE_PID$|CLAUDE_EFFORT$|CLAUDE_AGENT_SDK|AI_AGENT$|MANYCLAWS_)/
const insideSession = (env = process.env) => Object.keys(env).some((k) => k.toUpperCase() === 'CLAUDECODE')

// The environment a session the agent starts is given, from the one a terminal would have
export function sessionEnv(base, { inside = insideSession() } = {}) {
  const env = { ...base }
  const drop = inside ? INHERITED : OF_A_SESSION
  for (const k of Object.keys(env)) if (drop.test(k.toUpperCase())) delete env[k]
  return env
}

export class HostError extends Error {}

export class Host {
  // (`usedFolder`: the rule a folder a person used is judged by, mayBeUsedFolder; given in its place only by a test, whose
  // own folders are under one whose name starts with a dot)
  // (`startedFile`: where what it started is remembered; with none, as the tests' own hosts have, it is not written down)
  constructor(config, { store, onChange = () => {}, log = () => {}, usedFolder = mayBeUsedFolder, startedFile = null }) {
    this.config = config
    // args and env are added to every session the agent starts: a default model, say.
    // idleMinutes: how long one sits idle before it is closed (a reply resumes it). 0, as it is unless agent.json says
    // otherwise, is never: it stays open until Exit, or until room is wanted for another (deon, 2026-10-23, of the 30
    // minutes it was: "Why is it so important to want to kill a session that we think is doing nothing after 30 minutes
    // anyway?"). Closed, a session loses what Claude Code would have done next by itself (a scheduled wake-up, a monitor).
    // max: how many it runs at once, working or idle. 64 is the owner's number. At it, the one that has sat idle longest
    // is closed to make room for another; where every one is working, another is refused (see room).
    // modes: the permission modes a session may be started in or switched to. With no list
    // of its own a machine allows every one, bypassPermissions too: what a session is
    // started in is what one of the account's own devices asked, signed. A list in its
    // agent.json ("spawn": { "modes": [...] }, or the installer's --mode) is how its owner
    // narrows them, and one without bypassPermissions has no session started so that it
    // could be switched to it.
    // auto: the folders a person has used Claude Code in (autoFolders, below) are allowed too, and autoOff names the
    // ones of those that are not; folders: the ones the owner listed. A session may be started anywhere under either,
    // and a new folder made only under one the owner listed.
    this.spawnConfig = { enabled: false, folders: [], auto: false, autoOff: [], modes: DEFAULT_MODES, idleMinutes: 0, max: 64, args: [], env: {}, ...(config.spawn ?? {}) }
    this.store = store
    this.onChange = onChange
    this.log = log
    this.hosted = new Map() // sid -> { sid, proc, cwd, state, startedAt, lastActive, timer, tail }
    this.restarting = new Map() // sid -> a promise, settled once a session being started again has been (restart)
    this.env = null
    // What is checked before any session is started here (the service's: that the plugin it loads is a release, or allowed)
    this.guard = null
    // The folders a person used, as last worked out (refreshAuto)
    this.autoList = []
    this.usedFolder = usedFolder
    // The sessions this agent has started, kept across restarts: what they ran in is not a folder a person chose
    this.startedFile = startedFile
    try {
      this.started = new Set(startedFile ? JSON.parse(fs.readFileSync(startedFile, 'utf8')) : [])
    } catch {
      this.started = new Set()
    }
  }

  // What the server and the page are told about them
  list() {
    return [...this.hosted.values()].map(({ sid, cwd, state, startedAt, lastActive, proc, mode, model, effort }) => ({ sid, cwd, state, startedAt, lastActive, pid: proc.pid, mode, model, effort }))
  }

  // Every session open in a Claude Code process on this machine, the agent's own or
  // not, from the records Claude Code keeps: sid -> { pid, status, kind, entrypoint, cwd, name }
  open() {
    const out = {}
    for (const root of this.config.roots) {
      let names = []
      try {
        names = fs.readdirSync(path.join(root, 'sessions')).filter((n) => /^\d+\.json$/.test(n))
      } catch {}
      for (const name of names) {
        try {
          const r = JSON.parse(fs.readFileSync(path.join(root, 'sessions', name), 'utf8'))
          if (!r.sessionId || !alive(r.pid)) continue
          const mine = this.hosted.get(r.sessionId)?.proc.pid === r.pid // one the agent runs itself
          out[r.sessionId] = { pid: r.pid, status: r.status ?? '', kind: r.kind ?? '', entrypoint: r.entrypoint ?? '', cwd: r.cwd ?? '', name: r.name ?? '', updatedAt: r.updatedAt ?? 0, mine }
        } catch {}
      }
    }
    return out
  }

  // ---- Starting and resuming

  // `create`: the folder is made if it isn't there (a new project), inside a folder the owner listed.
  // `like`, in place of `cwd`: the folder a session ran in on another machine, for the one
  // here that is most like it. `idle`: started with nothing to do yet, waiting for its first prompt.
  // `listed`: whether Claude Code's own lists of sessions to resume are to show it (see setListing)
  start({ cwd, like, prompt, mode, model, effort, name, create = false, idle = false, listed }) {
    this.allow(mode)
    this.allowModel(model)
    this.allowEffort(effort)
    if (!idle && !String(prompt ?? '').trim()) throw new HostError('a prompt is required')
    const folder = String(cwd ?? '').trim() ? this.folder(cwd, { create: create === true }) : this.folderLike(like)
    const sid = crypto.randomUUID()
    this.launch({ sid, cwd: folder, args: ['--session-id', sid], mode, model, effort, name, prompt, listed })
    return { sid, cwd: folder }
  }

  // The folder here that a session from elsewhere would run in: the same path if this
  // machine has it and allows it, else a folder of the same name under one the owner
  // listed, else the first of those the owner listed. A session is never started outside them.
  folderLike(like) {
    const roots = [...(this.spawnConfig.enabled ? this.roots() : []), ...this.autoRoots()]
    if (!roots.length) throw new HostError('starting sessions is turned off on this machine (spawn.folders in agent.json)')
    const wanted = String(like ?? '').trim()
    if (wanted) {
      try {
        return this.folder(wanted)
      } catch {}
      // (a path from a machine of another kind: the name of its last folder is what carries over)
      const name = wanted.split(/[\\/]/).filter(Boolean).pop()
      if (name && name !== '.' && name !== '..') {
        for (const root of roots) {
          try {
            return this.folder(path.join(root, name))
          } catch {}
        }
      }
    }
    return roots[0]
  }

  // ---- A session carried from one machine to another: its transcript, whole, as Claude
  // Code wrote it, so that what the copy knows is exactly what the original knew

  // The transcript, packed small. `max`: what is too much to hold and send.
  exportSession({ sid, max = CARRY_MAX }) {
    const session = this.store.session(sid)
    if (!session?.path) throw new HostError('no such session on this machine')
    let packed
    try {
      packed = zlib.gzipSync(fs.readFileSync(session.path))
    } catch (err) {
      throw new HostError('the transcript could not be read: ' + err.message)
    }
    if (packed.length > max) throw new HostError(`the transcript is too large to carry over whole (${(packed.length / 1e6).toFixed(1)} MB packed)`)
    return { cwd: session.cwd ?? '', packed }
  }

  // A transcript from another machine, written here as a session of this one, in the
  // folder most like the one it ran in, and opened: idle, with all it knew, waiting for
  // its next prompt. Its lines are given the new session's id and folder, as Claude
  // Code would have written them had it run here.
  importSession({ packed, like, mode, model, effort, listed }) {
    this.allow(mode)
    this.allowModel(model)
    this.allowEffort(effort)
    let lines
    try {
      lines = zlib.gunzipSync(packed).toString('utf8').split('\n')
    } catch {
      throw new HostError('what arrived is not a transcript')
    }
    const folder = this.folderLike(like)
    const sid = crypto.randomUUID()
    const out = []
    let rows = 0
    for (const line of lines) {
      if (!line.trim()) continue
      let row
      try {
        row = JSON.parse(line)
      } catch {
        continue
      }
      if (!row || typeof row !== 'object') continue
      if (typeof row.sessionId === 'string') row.sessionId = sid
      if (typeof row.cwd === 'string') row.cwd = folder
      out.push(JSON.stringify(row))
      rows++
    }
    if (!rows) throw new HostError('the transcript that arrived is empty')
    // (written here, it is marked here: shown or not, whatever the one it was copied from was)
    if (typeof listed === 'boolean') out[0] = relabelled(out, listed)
    const root = this.config.roots[0] ?? path.join(os.homedir(), '.claude')
    const dir = path.join(root, 'projects', projectFolder(folder))
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, sid + '.jsonl'), out.join('\n') + '\n', { mode: 0o600 })
    this.launch({ sid, cwd: folder, root, args: ['--resume', sid], mode, model, effort, listed })
    return { sid, cwd: folder, rows }
  }

  // A reply to a session nobody has open: Claude Code is started on it again. One that
  // is open elsewhere would get a second writer, so that takes `fork`, which continues
  // in a copy under a new id.
  // (`idle`, with `fork`: the copy is opened with nothing to do yet, waiting for its first prompt)
  // (`restart`: where it is one the agent runs, it is started again for the reply, as `restart` says)
  async resume({ sid, prompt, mode, model, effort, fork = false, idle = false, listed, restart = false }) {
    this.allow(mode, { counted: false })
    this.allowModel(model)
    this.allowEffort(effort)
    if (!(fork && idle) && !String(prompt ?? '').trim()) throw new HostError('a prompt is required')
    // (one being started again takes the reply once it is)
    await this.restarting.get(sid)
    let mine = this.hosted.get(sid)
    // One that's on its way out is waited for: a reply written to it now would be lost
    if (mine?.closing) {
      await new Promise((done) => mine.proc.once('exit', done))
      mine = null
    }
    // (a reply to one it is running starts nothing, and one that has just gone left its place: neither is refused for room)
    if (mine && !fork) return this.send({ sid, text: prompt, restart })
    this.room()
    const session = this.store.session(sid)
    if (!session) throw new HostError('no such session on this machine')
    const elsewhere = this.open()[sid]
    if (elsewhere && !elsewhere.mine && !fork) throw new HostError(`this session is open in another Claude Code (pid ${elsewhere.pid}${elsewhere.entrypoint ? ', ' + elsewhere.entrypoint : ''}); reply there, or continue in a copy`)
    const folder = this.folder(session.cwd)
    const id = fork ? crypto.randomUUID() : sid
    // (a copy is shown or not as asked; a session resumed in place stays as it was)
    this.launch({ sid: id, cwd: folder, root: session.root, args: fork ? ['--resume', sid, '--fork-session', '--session-id', id] : ['--resume', sid], mode, model, effort, prompt, listed: fork ? listed : undefined })
    return { sid: id, forked: fork, cwd: folder }
  }

  // (`restart`: the page heard nothing from the session's plugin, though this machine says it runs the session, and
  // signed the reply to start it again: see restart)
  async send({ sid, text, restart = false }) {
    // (one being started again takes the reply once it is)
    await this.restarting.get(sid)
    const h = this.hosted.get(sid)
    if (!h || h.closing) throw new HostError('the agent is not running this session')
    if (!String(text ?? '').trim()) throw new HostError('a prompt is required')
    // (answered once it is started again, or in five seconds where that takes longer: one at work finishes its turn
    // first. The reply waits here for it meanwhile)
    if (restart && (h.turns > 0 || Date.now() - h.startedAt >= RESTART_YOUNG_MS)) return Promise.race([this.restart(h, text), new Promise((done) => setTimeout(() => done({ sid }), 5000).unref())])
    h.proc.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: String(text) } }) + '\n')
    this.active(h, 'working')
    return { sid }
  }

  // A session it runs whose ManyClaws plugin has stopped reporting, while Claude Code goes on running it, is started
  // again for a reply: what is said to it is answered, and nothing of that reaches the page. Seen on the Mac Studio
  // (deon, 2026-11-16: "Another one that doesn't want to start up the session. Don't fix just that session, fix the
  // app/agent"): every session the agent had running when the Claude account there was switched to a Team
  // organization's went on answering what the page sent, and its plugin never spoke to the server again; every session
  // started after it reported. Ended the way Exit ends it (one at work finishes its turn first, one idle that is still
  // there ten seconds on is killed), and resumed in place with the reply, in the mode it was in: Claude Code loads the
  // plugin afresh, and the server asks it for the chat it missed. What it ran in the background goes with it.
  restart(h, text) {
    const { sid } = h
    this.log(`${sid}: started again for a reply: the page hears nothing from its plugin (pid ${h.proc.pid}, ${h.state ?? 'state not known'})`)
    const gone = h.proc.exitCode !== null || h.proc.signalCode !== null ? Promise.resolve() : new Promise((done) => h.proc.once('exit', done))
    h.exitAskedAt = Date.now()
    this.close(h)
    const idle = h.state === 'idle'
    const killer = setTimeout(() => {
      if (idle && this.hosted.get(sid) === h) {
        this.log(`${sid}: still running ten seconds after it was to be started again: killed`)
        h.proc.kill()
      }
    }, 10_000)
    let mode
    try {
      if (h.mode) this.allowMode(h.mode)
      mode = h.mode || undefined
    } catch {}
    const again = gone.then(() => {
      clearTimeout(killer)
      this.restarting.delete(sid)
      // (Exit, asked for meanwhile, stands: it is not started again)
      if (h.stopped) return { sid }
      try {
        this.launch({ sid, cwd: h.cwd, root: h.root, args: ['--resume', sid], mode, model: h.model || undefined, effort: h.effort || undefined, prompt: text, listed: h.listed })
      } catch (err) {
        this.log(`${sid}: could not be started again: ${err.message}`)
        throw err
      }
      return { sid }
    })
    this.restarting.set(sid, again.catch(() => {}))
    return again
  }

  // A running session's permission mode is changed the way an editor changes it: a
  // control request down the session's input, answered on its output
  setMode({ sid, mode }) {
    const h = this.hosted.get(sid)
    if (!h || h.closing) throw new HostError('the agent is not running this session')
    this.allowMode(mode)
    if (!mode) throw new HostError('a permission mode is required')
    const id = crypto.randomUUID()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        h.asked.delete(id)
        reject(new HostError('Claude Code did not answer'))
      }, 15_000)
      h.asked.set(id, (response) => {
        clearTimeout(timer)
        if (response?.subtype !== 'success') return reject(new HostError(String(response?.error ?? 'Claude Code refused the change')))
        h.mode = mode
        this.onChange()
        resolve({ sid, mode })
      })
      h.proc.stdin.write(JSON.stringify({ type: 'control_request', request_id: id, request: { subtype: 'set_permission_mode', mode } }) + '\n')
    })
  }

  stop({ sid }) {
    const h = this.hosted.get(sid)
    if (!h) {
      this.log(`${sid}: Exit asked for, and the agent is not running it`)
      throw new HostError('the agent is not running this session')
    }
    // (said, with how long it takes to go: VS Code that opens it meanwhile finds it still open)
    h.exitAskedAt = Date.now()
    h.stopped = true
    this.log(`${sid}: Exit asked for (pid ${h.proc.pid}, ${h.state ?? 'state not known'}): its input is ended`)
    this.close(h)
    setTimeout(() => {
      if (this.hosted.get(sid) !== h) return
      this.log(`${sid}: still running ten seconds after Exit was asked for: killed`)
      h.proc.kill()
    }, 10_000).unref()
    return { sid }
  }

  // With nothing more to read, it finishes what it's doing and exits
  close(h) {
    h.closing = true
    h.proc.stdin.end()
  }

  stopAll() {
    for (const h of this.hosted.values()) h.proc.kill()
  }

  // ---- The rules

  // (`counted`: whether room for one more is looked for here, or by the caller once it knows a session is to be started)
  allow(mode, { counted = true } = {}) {
    if (!this.canStart()) throw new HostError('starting sessions is turned off on this machine (spawn.enabled in agent.json)')
    if (counted) this.room()
    this.allowMode(mode)
  }

  // Room for one more session: under the most it runs, or one of them idle, which is closed to make it once another is
  // started (makeRoom). Refused only where every one is working. The machine is said by name: the page shows the refusal
  // beside whichever device is chosen there, which need not be the one that refused.
  room() {
    const c = this.spawnConfig
    if (this.running().length >= c.max && !this.longestIdle()) throw new HostError(`${this.config.label || os.hostname()} is already running ${c.max} sessions for ManyClaws, every one of them working: the most it runs at once (spawn.max in its agent.json)`)
  }

  // The sessions it runs that are not on their way out
  running() {
    return [...this.hosted.values()].filter((h) => !h.closing)
  }

  // Of those, the one that has sat idle longest, if any is idle
  longestIdle() {
    return this.running()
      .filter((h) => h.state === 'idle')
      .sort((a, b) => (a.idleSince ?? 0) - (b.idleSince ?? 0))[0]
  }

  // At the most it runs, the one that has sat idle longest is closed for one about to start: a reply resumes it
  makeRoom() {
    if (this.running().length < this.spawnConfig.max) return
    const h = this.longestIdle()
    if (!h) return
    this.log(`${h.sid}: closed to make room for another, idle since ${new Date(h.idleSince ?? h.lastActive).toISOString()} (spawn.max ${this.spawnConfig.max})`)
    this.close(h)
  }

  // Whether every session it runs is done, as an update that waits for them has it: sat idle for `minutes` (none is
  // closed for being idle, so an update would otherwise wait for ever). One on its way out is waited for: it goes in a
  // moment, and the update then has nothing of it to end
  done(minutes = DONE_IDLE_MINUTES) {
    return [...this.hosted.values()].every((h) => !h.closing && h.state === 'idle' && Date.now() - (h.idleSince ?? Date.now()) >= minutes * 60_000)
  }

  allowEffort(effort) {
    if (effort && !EFFORT_SHAPE.test(String(effort))) throw new HostError(`${String(effort).slice(0, 40)} is not an effort level`)
  }

  allowModel(model) {
    if (model && !MODEL_SHAPE.test(String(model))) throw new HostError(`${String(model).slice(0, 40)} is not a model`)
  }

  // ---- What a session started here can run on

  // The models, as Claude Code here says (deon, 2026-12-21: "This tool should not hardcode releases or models, it should
  // show what's available on the target machine"): its answer to a client's \`initialize\`, the list VS Code's model
  // picker shows, which the account, the settings and its organization's policy make. Asked of a Claude Code started for
  // that alone, as a session started from the page is (the same program, environment, settings and arguments), with
  // the hooks and the plugins off (the ManyClaws plugin would otherwise take it for a session and report it) and nothing
  // of it kept; it reads no prompt and asks the model nothing. Kept MODELS_MS, and asked again sooner where the program or
  // the account it is signed in to has changed. { models: [{ value (what --model takes), resolvedModel, displayName,
  // description, overflow (among the older ones), supportsEffort, supportedEffortLevels }], claudeCode (its version) }
  async models({ fresh = false } = {}) {
    const claude = this.claude()
    if (!claude) throw new HostError('claude was not found on this machine; set "claude" in agent.json')
    const env = sessionEnv(this.shellEnv())
    Object.assign(env, this.spawnConfig.env)
    const dir = env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')
    const key = [claude, fileStamp(claude), signedInAs(env.CLAUDE_CONFIG_DIR ? path.join(dir, '.claude.json') : path.join(os.homedir(), '.claude.json'))].join('\n')
    const kept = this.modelsKept
    if (!fresh && kept && kept.key === key && Date.now() - kept.at < MODELS_MS) return kept.value
    if (!this.modelsAsked || this.modelsAsked.key !== key) {
      // (with what the owner adds to every session, a default model among it: but no plugin loaded from a folder, which
      // the settings can't turn off)
      const spawnConfig = { ...this.spawnConfig, args: withoutPluginDirs(this.spawnConfig.args ?? []) }
      const asked = askModels(claude, sessionArgs(spawnConfig, { args: ['--no-session-persistence', '--settings', JSON.stringify(quietSettings(dir))] }), env)
        .then((value) => {
          this.modelsKept = { key, at: Date.now(), value }
          this.log(`models: ${value.models.length} from Claude Code ${value.claudeCode || '(no version said)'}`)
          return value
        })
        .finally(() => this.modelsAsked === pending && (this.modelsAsked = null))
      const pending = { key, asked }
      this.modelsAsked = pending
    }
    return this.modelsAsked.asked
  }

  allowMode(mode) {
    if (mode && (!MODES.includes(mode) || !this.spawnConfig.modes.includes(mode))) throw new HostError(`permission mode ${mode} is not allowed on this machine`)
  }

  // The folders the machine's owner listed, as they really are on disk
  roots() {
    return this.spawnConfig.folders
      .map((f) => {
        try {
          return fs.realpathSync(path.resolve(expandHome(f)))
        } catch {
          return null
        }
      })
      .filter(Boolean)
  }

  inside(real, roots = this.roots()) {
    return roots.some((f) => sameCase(real) === sameCase(f) || sameCase(real).startsWith(sameCase(f) + path.sep))
  }
  // The folders a person used, where those are allowed (spawn.auto), as they really are on disk
  autoRoots() {
    return this.spawnConfig.auto ? this.autoList : []
  }
  // Whether a session may be started here at all: the owner listed a folder, or allowed the ones they used
  canStart() {
    return !!(this.spawnConfig.enabled && this.spawnConfig.folders.length) || this.autoRoots().length > 0
  }
  // Every folder a session may be started in: the owner's, then the ones they used
  startFolders() {
    return [...(this.spawnConfig.enabled ? this.spawnConfig.folders : []), ...this.autoRoots().filter((f) => !this.inside(f))]
  }

  // The folder a session may run in: one that exists, under a folder the machine's owner
  // listed or one they used (where those are allowed). `create`: one that isn't there yet
  // is made first, if where it would be is under a folder the owner listed (judged by the
  // nearest folder that does exist, links followed): never under one that was only used.
  folder(cwd, { create = false } = {}) {
    const wanted = path.resolve(expandHome(String(cwd ?? '')))
    if (create && String(cwd ?? '').trim() && !fs.existsSync(wanted)) {
      let nearest = wanted
      while (!fs.existsSync(nearest) && path.dirname(nearest) !== nearest) nearest = path.dirname(nearest)
      if (!this.inside(fs.realpathSync(nearest))) throw new HostError(`${wanted} is outside the folders this machine allows new ones to be made in (spawn.folders in agent.json): a folder is made only under one its owner listed`)
      fs.mkdirSync(wanted, { recursive: true })
      this.log(`made the folder ${wanted}`)
    }
    let real
    try {
      real = fs.realpathSync(wanted)
      if (!String(cwd ?? '').trim() || !fs.statSync(real).isDirectory()) throw new Error()
    } catch {
      throw new HostError(`${cwd || 'the folder'} is not a folder on this machine`)
    }
    if (!this.inside(real) && !this.inside(real, this.autoRoots())) throw new HostError(`${real} is outside the folders this machine allows (spawn.folders in agent.json)`)
    return real
  }

  // ---- The folders a person used. Where its owner allows it (spawn.auto), a session may be
  // started in a folder a person has used Claude Code in here: one a session started at a
  // terminal, in an editor or in the desktop app ran in, not one a program started (its
  // transcript says sdk-…) or this agent did; judged by how it was started, so that one
  // the agent has woken since, from the page, still counts. Never the home folder or one above it, a
  // folder for what is temporary, or one inside a folder whose name starts with a dot
  // (~/.claude, ~/.ssh, ~/.manyclaws); only one that is there now, used in the last 90
  // days, and not one the owner turned off (spawn.autoOff). Worked out again as the index
  // is brought up to date: true where the list changed.
  refreshAuto({ now = Date.now() } = {}) {
    const off = new Set((this.spawnConfig.autoOff ?? []).map((f) => sameCase(realOr(path.resolve(expandHome(f))))))
    const out = []
    // (how a recent session was started, where the index has nothing of it yet, first)
    this.store?.fillStartedAs?.(now - AUTO_DAYS * 86400_000, startedAsOf)
    for (const { cwd } of this.store?.peopleFolders?.(now - AUTO_DAYS * 86400_000) ?? []) {
      let real
      try {
        real = fs.realpathSync(cwd)
        if (!fs.statSync(real).isDirectory()) continue
      } catch {
        continue
      }
      if (!this.usedFolder(real) || off.has(sameCase(real)) || out.some((f) => sameCase(f) === sameCase(real))) continue
      out.push(real)
    }
    out.sort((a, b) => a.localeCompare(b))
    const changed = JSON.stringify(out) !== JSON.stringify(this.autoList)
    this.autoList = out
    return changed
  }

  // A session this agent started, as a new one or a copy, remembered (the last few thousand): not one it woke
  remember(sid) {
    this.started.add(sid)
    if (this.started.size > 5000) this.started.delete(this.started.values().next().value)
    if (!this.startedFile) return
    try {
      fs.writeFileSync(this.startedFile, JSON.stringify([...this.started]), { mode: 0o600 })
    } catch {}
  }

  // The folders right under the ones the owner listed: projects a session could be
  // started in, whether or not one ever was. `unread` names the listed folders that
  // didn't answer in time.
  //
  // Read off the main thread and given only so long. macOS holds a service's first
  // read of some folders (an external disk, Documents) until someone answers a prompt on
  // the screen; read the plain way, the whole agent waited with it, and was offline.
  async subfolders({ limit = 500, waitMs = 2000 } = {}) {
    const roots = this.spawnConfig.enabled ? this.roots() : []
    const lists = await Promise.all(roots.map((root) => this.listing(root, waitMs)))
    const others = []
    lists.forEach((entries, i) => {
      for (const e of entries ?? []) if (e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules') others.push(path.join(roots[i], e.name))
    })
    // (and the folders a person used, where those are allowed: each one, as it is)
    for (const f of this.autoRoots()) if (!others.includes(f) && !roots.includes(f)) others.push(f)
    return { others: others.sort((a, b) => a.localeCompare(b)).slice(0, limit), unread: roots.filter((_, i) => lists[i] === null) }
  }

  // A folder's entries, or null if it hasn't answered in `waitMs`. One read of a folder
  // at a time: each one held takes a thread the agent's name lookups need too.
  listing(dir, waitMs) {
    this.reading ??= new Map()
    let read = this.reading.get(dir)
    if (!read) {
      read = fs.promises
        .readdir(dir, { withFileTypes: true })
        .catch(() => [])
        .finally(() => this.reading.delete(dir))
      this.reading.set(dir, read)
    }
    let timer
    return Promise.race([read, new Promise((done) => (timer = setTimeout(() => done(null), waitMs)))]).finally(() => clearTimeout(timer))
  }

  // ---- The process

  launch({ sid, cwd, root, args, mode, model, effort, name, prompt, listed }) {
    this.guard?.()
    const claude = this.claude()
    if (!claude) throw new HostError('claude was not found on this machine; set "claude" in agent.json')
    const env = sessionEnv(this.shellEnv())
    Object.assign(env, this.spawnConfig.env)
    if (root && path.resolve(root) !== path.join(os.homedir(), '.claude')) env.CLAUDE_CONFIG_DIR = root
    const argv = sessionArgs(this.spawnConfig, { args, mode, model, effort, name })
    this.makeRoom()
    const proc = spawn(claude, argv, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    // (one that could not be started at all, the program not there or not to be run, has no process, and Node says
    // nothing of its exit: it is refused, and not kept as one running and working that nothing can end)
    if (proc.pid === undefined) {
      proc.on('error', () => {})
      throw new HostError(`Claude Code could not be started from ${claude}`)
    }
    // (one started with nothing to do is idle from the first)
    const waiting = !String(prompt ?? '').trim()
    const h = { sid, proc, cwd, root, mode: mode ?? '', model: model ?? '', effort: effort ?? '', state: 'working', turn: 'working', turns: 0, background: 0, startedAt: Date.now(), lastActive: Date.now(), idleSince: null, timer: null, tail: '', asked: new Map(), listed: typeof listed === 'boolean' ? listed : undefined }
    this.hosted.set(sid, h)
    // (one it starts, as a new session or a copy: not one it wakes, which whoever started it started)
    if (args.includes('--session-id')) this.remember(sid)
    this.log(`started ${sid} in ${cwd} (pid ${proc.pid})`)
    let buffered = ''
    proc.stdout.on('data', (chunk) => {
      buffered += chunk
      let nl
      while ((nl = buffered.indexOf('\n')) >= 0) {
        const line = buffered.slice(0, nl)
        buffered = buffered.slice(nl + 1)
        let msg
        try {
          msg = JSON.parse(line)
        } catch {
          continue
        }
        // An answer to something the agent asked of it
        if (msg.type === 'control_response') {
          const answer = h.asked.get(msg.response?.request_id)
          h.asked.delete(msg.response?.request_id)
          answer?.(msg.response)
          continue
        }
        // The mode it's in, as it says at the start and whenever that changes
        if (msg.type === 'system' && typeof msg.permissionMode === 'string' && msg.permissionMode !== h.mode) {
          h.mode = msg.permissionMode
          this.onChange()
        }
        // What it runs in the background (a workflow, a subagent, a command), listed whole whenever that changes. What
        // Claude Code runs there of its own accord (`ambient`) it does not wait for itself, and neither does the agent
        if (msg.type === 'system' && msg.subtype === 'background_tasks_changed' && Array.isArray(msg.tasks)) {
          h.background = msg.tasks.filter((t) => t && !t.ambient).length
          this.active(h)
        }
        // A turn ends with a result; until the next prompt the session is idle
        if (msg.type === 'result') {
          h.turns++
          this.active(h, 'idle')
        }
        // (what a subagent says, one in the background too, is not the session's own turn)
        else if ((msg.type === 'assistant' || msg.type === 'user') && !msg.parent_tool_use_id) this.active(h, 'working')
        // (by its first reply its transcript is written, and can be marked)
        if (msg.type === 'assistant' || msg.type === 'result') this.mark(h)
      }
    })
    proc.stderr.on('data', (chunk) => (h.tail = (h.tail + chunk).slice(-2000)))
    proc.on('error', (err) => (h.tail += '\n' + err.message))
    proc.on('exit', (code, signal) => {
      clearTimeout(h.timer)
      if (h.exitAskedAt) this.log(`${h.sid}: Claude Code (pid ${proc.pid}) ended ${Date.now() - h.exitAskedAt} ms after Exit was asked for${signal ? ', by ' + signal : ''}`)
      if (this.hosted.get(h.sid) === h) this.hosted.delete(h.sid)
      // (what couldn't be marked in place while Claude Code was writing it is marked now)
      this.mark(h, { whole: true })
      this.log(`${h.sid} exited (${code})${code ? ': ' + h.tail.trim().split('\n').at(-1) : ''}`)
      this.onChange()
    })
    proc.stdin.on('error', () => {})
    if (waiting) this.active(h, 'idle')
    else proc.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: String(prompt) } }) + '\n')
    this.onChange()
    return h
  }

  // A session started to be shown, or not, in Claude Code's own lists: its transcript is
  // marked once it is written. In place where that fits, which is safe while Claude Code
  // adds to the file's end; otherwise when the process has gone.
  mark(h, { whole = false } = {}) {
    if (h.listed === undefined || (h.marked && !whole)) return
    try {
      const file = this.transcriptOf(h)
      if (!file) return
      // (written again only when nothing else has it open: another Claude Code may have taken it up)
      const did = setListing(file, h.listed, { whole: whole && !this.open()[h.sid] })
      if (did === 'ok') h.marked = true
      if (did === 'ok' || whole) this.log(`${h.sid} ${did === 'ok' ? 'is marked to be ' + (h.listed ? 'shown in' : 'left out of') + " Claude Code's own lists" : 'could not be marked (' + did + ')'}`)
      // (marked to be shown while it runs: a list that is open now is given cause to read again)
      if (did === 'ok' && h.listed && !whole) this.haveListsRead(h)
    } catch (err) {
      this.log(`${h.sid} could not be marked: ${err.message}`)
    }
  }

  // A list of sessions already open in VS Code reads again (see saysTerminal): the
  // session's record says for a moment that a terminal has it, and then what it said
  haveListsRead(h) {
    try {
      const record = this.recordOf(h)
      if (!record || !saysTerminal(record, true)) return
      this.log(`${h.sid} says for a moment that a terminal has it, so that a list of sessions open in VS Code reads again`)
      setTimeout(() => {
        try {
          saysTerminal(record, false)
        } catch {} // (the session has gone, and its record with it)
      }, LISTS_READ_MS).unref()
    } catch (err) {
      this.log(`${h.sid} is marked, and a list that is open was not given cause to read again: ${err.message}`)
    }
  }

  // Claude Code's own record of a session the agent runs, among those of its open sessions
  recordOf(h) {
    for (const root of [h.root, ...this.config.roots, path.join(os.homedir(), '.claude')]) {
      if (!root) continue
      const file = path.join(root, 'sessions', h.proc.pid + '.json')
      try {
        if (JSON.parse(fs.readFileSync(file, 'utf8')).sessionId === h.sid) return file
      } catch {}
    }
    return null
  }

  // Where Claude Code writes a session's transcript: as the index has it, else where one in that folder goes
  transcriptOf(h) {
    const known = this.store?.session?.(h.sid)?.path
    if (known && fs.existsSync(known)) return known
    for (const root of [h.root, ...this.config.roots, path.join(os.homedir(), '.claude')]) {
      if (!root) continue
      const file = path.join(root, 'projects', projectFolder(h.cwd), h.sid + '.jsonl')
      if (fs.existsSync(file)) return file
    }
    return null
  }

  // `turn`: where the session's own turn is, working or idle; left out, as it was (what runs in the background changed)
  active(h, turn = h.turn) {
    h.turn = turn
    // A turn that has ended while what it started in the background runs on is working all the same, and is not closed
    // for being idle: closed, Claude Code waits ten minutes for that work and then stops it (CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS).
    // A workflow started from the page was stopped that way again and again, 30 and 10 minutes after the turn that
    // started it had ended (2026-10-22).
    const state = turn === 'idle' && h.background > 0 ? 'working' : turn
    const changed = h.state !== state
    h.state = state
    h.lastActive = Date.now()
    // (since when it has been idle, for the one closed to make room and an update that waits: not moved while it stays so)
    if (state !== 'idle') h.idleSince = null
    else if (changed || h.idleSince == null) h.idleSince = Date.now()
    clearTimeout(h.timer)
    // Left idle as long as agent.json says, where it says (idleMinutes), it's closed; a later reply resumes it
    if (state === 'idle' && this.spawnConfig.idleMinutes > 0) h.timer = setTimeout(() => this.close(h), this.spawnConfig.idleMinutes * 60_000)
    if (changed) this.onChange()
  }

  // The claude this agent runs (claudeHere). Where the one agent.json names is gone, the one found in its place is taken
  // for it from then on (by everything that reads this machine's agent.json as the agent has it), and that is said once.
  claude() {
    const saved = this.config.claude
    const claude = claudeHere(saved, () => this.shellEnv())
    if (saved && claude && claude !== saved) {
      this.config.claude = claude
      this.log(`Claude Code is no longer at ${saved}: ${claude}, the first on the PATH, is run in its place`)
    }
    return claude
  }

  // The environment a terminal would give: launchd and systemd start the agent with
  // next to nothing on PATH
  shellEnv() {
    if (this.env) return this.env
    this.env = { ...process.env }
    if (process.platform === 'win32') return this.env
    try {
      // The account's own shell: a service isn't told what it is
      const shell = os.userInfo().shell || process.env.SHELL || '/bin/sh'
      const out = execFileSync(shell, ['-lic', 'printf "\\0ENV\\0"; env -0'], { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 * 1024 * 1024 })
      const vars = out.slice(out.indexOf('\0ENV\0') + 5).split('\0')
      for (const v of vars) {
        const eq = v.indexOf('=')
        if (eq > 0) this.env[v.slice(0, eq)] = v.slice(eq + 1)
      }
    } catch {}
    return this.env
  }
}

// ---- Whether Claude Code's own lists of sessions to resume show a session (VS Code's
// session list, for one). They leave out the ones a program started: those whose
// transcript says so where it first says how the session was started, which is the
// first "entrypoint" in its first 64 KB (sdk-cli for anything started headless, as the
// agent starts them; Claude Code sets that itself, whatever it is told). That one word
// is all they go by, so it is all that is changed: the session runs as it did, and
// says of itself to everyone else what it did.

const LISTING_HEAD = 65536
const UNLISTED = new Set(['sdk-cli', 'sdk-ts', 'sdk-py'])
const ENTRY = Buffer.from('"entrypoint":"')

// Marks a transcript to be shown (`listed`) or left out. 'ok' when it is as asked;
// 'none' when it says nothing yet; 'later' when it can't be done in place (the word
// would be longer than the one there, or the first 64 KB have none), which `whole`
// does by writing the file again: only for a file nothing else is writing.
export function setListing(file, listed, { whole = false } = {}) {
  const want = listed ? 'cli' : 'sdk-cli'
  const fd = fs.openSync(file, 'r+')
  try {
    const head = Buffer.alloc(LISTING_HEAD)
    const n = fs.readSync(fd, head, 0, LISTING_HEAD, 0)
    if (!n) return 'none'
    const at = head.subarray(0, n).indexOf(ENTRY)
    const from = at + ENTRY.length
    const to = at < 0 ? -1 : head.subarray(0, n).indexOf(0x22, from)
    if (at >= 0 && to >= 0) {
      const now = head.toString('utf8', from, to)
      if (UNLISTED.has(now) !== listed) return 'ok'
      // In place: the word and its closing quote, then spaces, which JSON allows there
      if (want.length <= now.length) {
        const patch = Buffer.from(want + '"' + ' '.repeat(now.length - want.length))
        fs.writeSync(fd, patch, 0, patch.length, from)
        return 'ok'
      }
    } else if (n < LISTING_HEAD && !head.subarray(0, n).includes(0x0a)) return 'none'
  } finally {
    fs.closeSync(fd)
  }
  if (!whole) return 'later'
  // Written again, with the word at the very start of its first line
  const text = fs.readFileSync(file, 'utf8')
  const nl = text.indexOf('\n')
  const first = nl < 0 ? text : text.slice(0, nl)
  const next = file + '.marking'
  fs.writeFileSync(next, relabelled([first], listed) + (nl < 0 ? '' : text.slice(nl)), { mode: 0o600 })
  fs.renameSync(next, file)
  return 'ok'
}

// A transcript's first line, saying at its start whether the session is to be shown
export function relabelled(lines, listed) {
  let row
  try {
    row = JSON.parse(lines[0])
  } catch {
    return lines[0]
  }
  if (!row || typeof row !== 'object' || Array.isArray(row)) return lines[0]
  const { entrypoint, ...rest } = row
  return JSON.stringify({ entrypoint: listed ? 'cli' : 'sdk-cli', ...rest })
}

// ---- Having a list that is already open read again. VS Code's list of a project's
// sessions reads when it is opened, and after that of itself only for a session of its
// own or for one in that project, not in the list, that is open in a terminal: which is
// what it takes a session to be whose record among Claude Code's open sessions has cli
// for its "entrypoint". It does not read for one a program runs (sdk-cli), as the agent
// runs these, since it would leave that out. So a session just marked to be shown was
// in no list that was open until something else had the list read. The session's own
// record is made to say cli for a moment, in place and to the same length, as the
// transcript's word is; the list reads, and has the session from then on; and the
// record says what it said. VS Code reads within a quarter of a second of the change.

const AS_STARTED = Buffer.from('"entrypoint":"sdk-cli"')
const AS_A_TERMINAL = Buffer.from('"entrypoint":"cli"    ')
const LISTS_READ_MS = 3000

// Has the record of an open session say that a terminal has it (`on`), or what Claude
// Code wrote of it. False, and nothing written, where it does not say the other.
export function saysTerminal(file, on) {
  const [from, to] = on ? [AS_STARTED, AS_A_TERMINAL] : [AS_A_TERMINAL, AS_STARTED]
  const fd = fs.openSync(file, 'r+')
  try {
    const head = Buffer.alloc(8192)
    const n = fs.readSync(fd, head, 0, head.length, 0)
    const at = head.subarray(0, n).indexOf(from)
    if (at < 0) return false
    fs.writeSync(fd, to, 0, to.length, at)
    return true
  } finally {
    fs.closeSync(fd)
  }
}

// The largest transcript carried to another machine, packed (one with many screenshots in it packs to tens of megabytes)
export const CARRY_MAX = 96 * 1024 * 1024

// The folder under <config dir>/projects that Claude Code keeps a working folder's
// transcripts in: the folder's path, with everything that isn't a letter or a digit made a dash
export const projectFolder = (cwd) => String(cwd).replace(/[^A-Za-z0-9]/g, '-')

// What Claude Code is started with for a session the agent runs: headless, the way an
// editor hosts it. Where the machine allows bypassing permissions, the session is told
// it may be switched to that later; Claude Code refuses the switch otherwise.
// What a Claude Code started only to say what it can run on is to load of the account's settings: none of its hooks, and
// none of the plugins its settings turn on (Host.models)
function quietSettings(dir) {
  let enabled = {}
  try {
    enabled = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'))?.enabledPlugins ?? {}
  } catch {}
  return { disableAllHooks: true, enabledPlugins: Object.fromEntries(Object.keys(enabled && typeof enabled === 'object' ? enabled : {}).map((name) => [name, false])) }
}
const withoutPluginDirs = (args) => args.filter((a, i) => !/^--plugin-dir(=|$)/.test(a) && args[i - 1] !== '--plugin-dir')
// When a file was last changed, as a word: a program replaced by its update is another
const fileStamp = (file) => {
  try {
    return String(fs.statSync(fs.realpathSync(file)).mtimeMs)
  } catch {
    return ''
  }
}
// Which account Claude Code is signed in to (its \`.claude.json\`), as a word: another is asked again
const signedInAs = (file) => {
  try {
    return String(JSON.parse(fs.readFileSync(file, 'utf8'))?.oauthAccount?.accountUuid ?? '')
  } catch {
    return ''
  }
}
// What Claude Code says it can run on, asked once of a process started for that: its \`initialize\` answer's models,
// as far as they are what the page shows and passes back (nothing else of the answer is kept: it names the account)
const LEVEL = /^[a-z][a-z0-9-]{0,31}$/
const said = (v, max = 200) => (typeof v === 'string' ? v.slice(0, max) : '')
export function modelsOf(answer) {
  const list = Array.isArray(answer?.models) ? answer.models : []
  return {
    claudeCode: said(answer?.claude_code_version, 40),
    models: list
      .filter((m) => m && typeof m.value === 'string' && MODEL_SHAPE.test(m.value))
      .slice(0, 60)
      .map((m) => ({
        value: m.value,
        resolvedModel: said(m.resolvedModel),
        displayName: said(m.displayName) || m.value,
        description: said(m.description),
        overflow: m.overflow === true,
        supportsEffort: m.supportsEffort === true,
        supportedEffortLevels: Array.isArray(m.supportedEffortLevels) ? m.supportedEffortLevels.filter((l) => typeof l === 'string' && LEVEL.test(l)).slice(0, 12) : [],
      })),
  }
}
function askModels(claude, argv, env) {
  return new Promise((resolve, reject) => {
    const cwd = path.join(os.tmpdir(), 'manyclaws-models')
    try {
      fs.mkdirSync(cwd, { recursive: true })
    } catch {}
    const id = 'models-' + crypto.randomUUID()
    let proc
    try {
      proc = spawn(claude, argv, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    } catch (err) {
      return reject(new HostError('Claude Code could not be started: ' + err.message))
    }
    let out = ''
    let err = ''
    let done = false
    const end = (fail, value) => {
      if (done) return
      done = true
      clearTimeout(timer)
      try {
        proc.stdin.end()
      } catch {}
      try {
        proc.kill()
      } catch {}
      fail ? reject(fail) : resolve(value)
    }
    const timer = setTimeout(() => end(new HostError(`Claude Code did not say what it can run on in ${MODELS_ASK_MS / 1000} s`)), MODELS_ASK_MS)
    proc.on('error', (e) => end(new HostError('Claude Code could not be started: ' + e.message)))
    proc.on('close', (code) => end(new HostError(`Claude Code ended (${code}) before saying what it can run on` + (err.trim() ? ': ' + err.trim().slice(-300) : ''))))
    proc.stderr.on('data', (chunk) => (err = (err + chunk).slice(-4000)))
    proc.stdout.on('data', (chunk) => {
      out += chunk
      let nl
      while ((nl = out.indexOf('\n')) >= 0) {
        const line = out.slice(0, nl)
        out = out.slice(nl + 1)
        let msg
        try {
          msg = JSON.parse(line)
        } catch {
          continue
        }
        const r = msg?.type === 'control_response' ? msg.response : null
        if (!r || r.request_id !== id) continue
        if (r.subtype !== 'success') return end(new HostError('Claude Code refused to say what it can run on: ' + said(String(r.error ?? ''), 300)))
        return end(null, modelsOf(r.response))
      }
    })
    proc.stdin.on('error', () => {})
    proc.stdin.write(JSON.stringify({ type: 'control_request', request_id: id, request: { subtype: 'initialize' } }) + '\n')
  })
}

export function sessionArgs(spawnConfig, { args = [], mode, model, effort, name } = {}) {
  return [
    '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    ...args,
    ...(spawnConfig.args ?? []),
    ...(mode ? ['--permission-mode', mode] : []),
    ...((spawnConfig.modes ?? []).includes('bypassPermissions') ? ['--allow-dangerously-skip-permissions'] : []),
    ...(model ? ['--model', model] : []),
    ...(effort ? ['--effort', effort] : []),
    ...(name ? ['--name', name] : []),
  ]
}

// ~ and ~/x (or ~\x) are the account's home
export const expandHome = (p) => String(p).replace(/^~(?=$|[\\/])/, os.homedir())

// How many days a folder a person used is allowed for, after it was last used
const AUTO_DAYS = 90
const realOr = (p) => {
  try {
    return fs.realpathSync(p)
  } catch {
    return p
  }
}
// The folders for what is temporary, as they really are on disk
const tempFolders = () => [...new Set([os.tmpdir(), '/tmp', '/var/tmp', '/var/folders', '/private/tmp', '/private/var/tmp', '/private/var/folders'].map(realOr))]
// Whether a folder (as it really is on disk) may be one a person used that the page starts sessions in: not the home
// folder or one above it, not a temporary one, and not inside one whose name starts with a dot
export function mayBeUsedFolder(real, { home = realOr(os.homedir()), temps = tempFolders() } = {}) {
  if (!path.isAbsolute(real)) return false
  const [r, h] = [sameCase(real), sameCase(home)]
  if (r === h || h.startsWith(r.endsWith(path.sep) ? r : r + path.sep)) return false
  if (temps.some((t) => r === sameCase(t) || r.startsWith(sameCase(t) + path.sep))) return false
  return !real.split(/[\\/]/).some((part) => part.startsWith('.') && part !== '.' && part !== '..')
}

// Windows takes C:\Git and c:\git for one folder
const sameCase = (p) => (process.platform === 'win32' ? p.toLowerCase() : p)

function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err.code === 'EPERM'
  }
}

// The first claude on the PATH that isn't one npm left in a node_modules/.bin
export const findClaude = (env = process.env) => findTool('claude', env, { npm: false })

// The claude a terminal would run: the one agent.json names (the installer's find, as a service has no PATH to find it
// with) while it is still there; once it is gone, Claude Code having moved (as from npm's folder to where its own
// installer puts it, which leaves nothing where it was: deon's Mac Studio, 2026-12-21, whose agent then started nothing
// and could not be updated), the first on the PATH the account's shell gives, as the installer finds it. null where
// there is none. (`env`: that environment, or what gives it, asked only then)
export function claudeHere(saved, env = process.env) {
  if (saved && isProgram(saved)) return saved
  return findClaude(typeof env === 'function' ? env() : env)
}
const isProgram = (file) => {
  try {
    fs.accessSync(file, fs.constants.X_OK)
    return fs.statSync(file).isFile()
  } catch {
    return false
  }
}

// Git Bash on Windows, which runs the agent's installer there, as Claude Code finds it: where CLAUDE_CODE_GIT_BASH_PATH
// says, else beside git on the PATH, else where Git for Windows puts it. A bash found on the PATH may be WSL's, which is
// another computer as far as this one is concerned, so none is taken by its name alone. null where there is none
export function findGitBash(env = process.env) {
  const git = findTool('git', env)
  const near = git ? path.join(path.dirname(path.dirname(git)), 'bin', 'bash.exe') : ''
  for (const candidate of [env.CLAUDE_CODE_GIT_BASH_PATH, near, 'C:\\Program Files\\Git\\bin\\bash.exe']) {
    if (candidate && fs.existsSync(candidate)) return candidate
  }
  return null
}

// What a one-time task of Task Scheduler's runs, on Windows: a .cmd file that runs `argv` with `env` set (a task sets
// none of its own) and appends what it says to `log`. A file, because conhost, which keeps the task off the screen,
// takes what follows it apart and puts it together again without the quotes inside it: one file's name is all it can be
// given whole.
export function taskCmd({ argv, env = {}, log }) {
  const quote = (t) => '"' + String(t) + '"'
  return ['@echo off', ...Object.entries(env).map(([k, v]) => `set ${quote(`${k}=${v}`)}`), argv.map(quote).join(' ') + ` >> ${quote(log)} 2>&1`, 'exit /b %ERRORLEVEL%', ''].join('\r\n')
}
// And the task, as XML: it runs the file `cmd` once, as `user`, in their own session and with no window of its own
// (conhost --headless)
export function taskXml({ user, cmd, description }) {
  const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  const windir = process.env.SystemRoot || 'C:\\Windows'
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>${esc(description)}</Description></RegistrationInfo>
  <Principals><Principal id="Author"><UserId>${esc(user)}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT1H</ExecutionTimeLimit>
    <Hidden>true</Hidden>
    <Enabled>true</Enabled>
    <AllowStartOnDemand>true</AllowStartOnDemand>
  </Settings>
  <Actions Context="Author"><Exec><Command>${esc(path.win32.join(windir, 'System32', 'conhost.exe'))}</Command><Arguments>--headless "${esc(cmd)}"</Arguments></Exec></Actions>
</Task>
`
}
// (written as Task Scheduler reads it: UTF-16, little-endian, with its mark)
export const taskFile = (file, xml) => fs.writeFileSync(file, Buffer.from('\ufeff' + xml, 'utf16le'))

// A program on the PATH, by name
export function findTool(name, env = process.env, { npm = true } = {}) {
  // A copy of Windows' environment keeps the name as it was set: Path
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH')
  for (const dir of String((key && env[key]) ?? '').split(path.delimiter)) {
    if (!dir || (!npm && dir.includes('node_modules'))) continue
    const candidate = path.join(dir, process.platform === 'win32' ? name + '.exe' : name)
    try {
      fs.accessSync(candidate, fs.constants.X_OK)
      return candidate
    } catch {}
  }
  return null
}
