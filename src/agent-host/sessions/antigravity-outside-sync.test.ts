import { appendFile, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentId, ConfigOption, StopReason, ThreadEntry } from '@shared/thread'
import type { AgentManager } from '../agents'
import type { AgentConnection, SessionSetup, SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import { claudeOutside, type OutsideReader } from '../outside-sessions'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import type { SessionEvents } from './deps'
import { returnedFile, sessionsFile } from '../storage'
import type { StoredThread, ThreadPage, ThreadWrite } from '../threads/model'
import type { ThreadStore } from '../threads/store'

const AGY_SESSION_ID = '63d45e96-4ee5-429a-a0b6-33bbf27b071b'

function agyDefaults(): ConfigOption[] {
  return [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'gemini-4-neon',
      choices: [{ value: 'gemini-4-neon', name: 'Gemini Neon' }],
    },
  ]
}

function createMemoryThreadStore() {
  const stored = new Map<string, StoredThread>()
  const store = {
    async load(sessionId: string): Promise<StoredThread | null> {
      return stored.get(sessionId) ?? null
    },
    async page(sessionId: string): Promise<ThreadPage | null> {
      const thread = stored.get(sessionId)
      if (!thread) return null
      return {
        head: thread.head,
        session: thread.session,
        entries: thread.entries.map((item) => item.entry),
        from: 0,
        older: null,
        plan: null,
      }
    },
    async write(sessionId: string, change: ThreadWrite): Promise<void> {
      const existing = stored.get(sessionId)
      const byPos = new Map<number, StoredThread['entries'][number]>()
      if (existing && !change.replace) {
        for (const item of existing.entries) byPos.set(item.pos, item)
      }
      for (const item of change.entries) byPos.set(item.pos, item)
      const entries = [...byPos.values()].sort((a, b) => a.pos - b.pos)
      stored.set(sessionId, {
        head: change.head,
        session: change.session ??
          existing?.session ?? {
            title: null,
            config: [],
            commands: [],
            usage: null,
            subagent: null,
            context: null,
            sideChat: null,
            speed: null,
            lastRequest: null,
          },
        entries,
        setAside: change.setAside ?? existing?.setAside ?? [],
      })
    },
    async remove(sessionIds: readonly string[]): Promise<void> {
      for (const id of sessionIds) stored.delete(id)
    },
    async origins() {
      return []
    },
    async putOrigin() {},
    async tail() {
      return null
    },
    async entry() {
      return null
    },
  } as unknown as ThreadStore
  return { store, stored }
}

function createFakeAgyConnection(repo: string, getEntries: () => ThreadEntry[]) {
  const targets = new Map<string, SessionTarget>()
  const loadCalls: string[] = []

  const connection = {
    isClosed: false,
    register(sessionId: string, target: SessionTarget) {
      targets.set(sessionId, target)
    },
    unregister(sessionId: string, target?: SessionTarget) {
      if (target && targets.get(sessionId) !== target) return
      targets.delete(sessionId)
    },
    reopen() {},
    rootOf: (id: string) => id,
    async listSessions() {
      return {
        sessions: [
          {
            sessionId: AGY_SESSION_ID,
            title: 'Plan adult DTC e-commerce site',
            updatedAt: new Date(1_000).toISOString(),
            cwd: repo,
          },
        ],
        nextCursor: null,
      }
    },
    async newSession() {
      return { sessionId: AGY_SESSION_ID, config: agyDefaults() }
    },
    async loadSession(sessionId: string): Promise<SessionSetup> {
      loadCalls.push(sessionId)
      const target = targets.get(sessionId)
      if (target) {
        for (const entry of getEntries()) {
          target.apply({ patches: [{ op: 'entry.add', entry }], effects: [] })
        }
      }
      return { config: agyDefaults() }
    },
    async resumeSession(): Promise<SessionSetup> {
      return { config: agyDefaults() }
    },
    async closeSession() {},
    async setConfigOption() {
      return agyDefaults()
    },
    async prompt(): Promise<{ stopReason: StopReason }> {
      return { stopReason: 'end_turn' }
    },
    async steer() {},
    async cancel() {},
    async close() {},
  } as unknown as AgentConnection

  return { connection, loadCalls }
}

function makeTurnEntries(turn: number, userText: string, assistantText: string): ThreadEntry[] {
  return [
    {
      kind: 'user',
      id: `u-${turn}`,
      content: [{ type: 'text', text: userText }],
      at: turn * 1_000,
    },
    {
      kind: 'agent',
      id: `a-${turn}`,
      markdown: assistantText,
      attachments: [],
      streaming: false,
    },
  ]
}

describe('Antigravity external session sync', () => {
  let dir: string
  let repo: string
  let transcriptFile: string
  let managers: SessionManager[]

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'kettu-agy-outside-sync-'))
    repo = path.join(dir, 'repo')
    const logsDir = path.join(
      dir,
      '.gemini',
      'antigravity-cli',
      'brain',
      AGY_SESSION_ID,
      '.system_generated',
      'logs',
    )
    await mkdir(repo, { recursive: true })
    await mkdir(logsDir, { recursive: true })
    transcriptFile = path.join(logsDir, 'transcript.jsonl')
    await writeFile(
      transcriptFile,
      `${JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: 'Turn 1' })}\n${JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', content: 'Reply 1' })}\n`,
      'utf8',
    )
    managers = []
  })

  afterEach(async () => {
    const created = managers.splice(0)
    for (const mgr of created) mgr.shutdown()
    await rm(dir, { recursive: true, force: true })
  })

  function buildManager(options: {
    connection: AgentConnection
    threads: ThreadStore
    home?: string
    outside?: OutsideReader
  }) {
    const log = () => {}
    const diagnostics = new Diagnostics()
    const projects = {
      list: () => [],
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects
    const file = sessionsFile(dir, log)
    const returned = returnedFile(dir, log)
    const scratch = {
      contains: () => false,
      create: async () => repo,
      removeIfEmpty: async () => {},
    } as unknown as ScratchFolders
    const runtime = {
      agentId: 'antigravity' as AgentId,
      connection: options.connection,
      init: {
        capabilities: {
          loadSession: true,
          resumeSession: true,
          closeSession: true,
          listSessions: true,
          listAllSessions: false,
          deleteSession: false,
          forkSession: false,
          steering: false,
          prompt: { image: false, audio: false, embeddedContext: false },
          ownTitles: null,
        },
      },
    }
    const agents = {
      has: (agentId: AgentId) => agentId === 'antigravity',
      isDisabled: () => false,
      assertEnabled: () => {},
      name: () => 'Google Antigravity',
      status: () => ({
        id: 'antigravity',
        state: 'ready',
        capabilities: runtime.init.capabilities,
        limits: [],
      }),
      runtime: (agentId: AgentId) => (agentId === 'antigravity' ? runtime : null),
      ensureReady: async () => runtime,
      runningConfig: () => ({ folder: path.join(dir, '.gemini'), chosen: null }),
      environmentConfig: () => path.join(dir, '.gemini'),
      signedIn: () => {},
      authRequired: () => {},
      sessionsChanged: () => {},
      whileOpening: <T>(_agentId: AgentId, p: Promise<T>) => p,
      restoreConfig: (_agentId: AgentId, config: ConfigOption[]) => config,
      hasContext: () => false,
      onExit: () => () => {},
      onSignedIn: () => () => {},
      onAccountChanged: () => () => {},
    } as unknown as AgentManager

    const outside =
      options.outside ??
      claudeOutside({
        platform: 'linux',
        home: options.home ?? dir,
        env: async () => ({}),
        log: () => {},
      })

    const sessions = new SessionManager({
      file,
      returned,
      agents,
      projects,
      scratch,
      diagnostics,
      git: () => null,
      events: new Proxy({}, { get: () => () => {} }) as SessionEvents,
      platform: 'linux',
      reportsDir: path.join(dir, 'reports'),
      settings: () =>
        ({
          startModes: {},
          sessionTitles: false,
          promptSuggestions: false,
          startedSessions: { working: 5, reports: 10, unarchived: null },
        }) as ReturnType<ConstructorParameters<typeof SessionManager>[0]['settings']>,
      portOpen: () => true,
      threads: options.threads,
      outside,
    })
    managers.push(sessions)
    return { sessions, file }
  }

  it('replays updated Antigravity transcripts on open and skips redundant replays when unchanged', async () => {
    const { store } = createMemoryThreadStore()
    let entries = makeTurnEntries(1, 'Turn 1', 'Reply 1')
    const agy = createFakeAgyConnection(repo, () => entries)
    const { sessions } = buildManager({ connection: agy.connection, threads: store })

    const imported = await sessions.importSession({
      agentId: 'antigravity',
      projectPath: repo,
      acpSessionId: AGY_SESSION_ID,
    })

    const firstSnap = await sessions.open(imported.id)
    expect(agy.loadCalls).toEqual([AGY_SESSION_ID])
    expect(firstSnap.entries.map((e) => e.id)).toEqual(['u-1', 'a-1'])

    // No external change -> reopening must not replay again.
    await sessions.open(imported.id)
    expect(agy.loadCalls).toEqual([AGY_SESSION_ID])

    // External writer (e.g. another host/herdr session) appends turn 2.
    await appendFile(
      transcriptFile,
      `${JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', content: 'Reply 2' })}\n`,
      'utf8',
    )
    entries = [...entries, ...makeTurnEntries(2, 'Turn 2', 'Reply 2')]

    const updatedSnap = await sessions.open(imported.id)
    expect(agy.loadCalls).toEqual([AGY_SESSION_ID, AGY_SESSION_ID])
    expect(updatedSnap.entries.map((e) => e.id)).toEqual(['u-1', 'a-1', 'u-2', 'a-2'])
  })

  it('resyncs legacy Antigravity imports without outsideTail only when transcript mtime is newer', async () => {
    const { store } = createMemoryThreadStore()
    let entries = makeTurnEntries(1, 'Turn 1', 'Reply 1')
    const agy = createFakeAgyConnection(repo, () => entries)
    const { sessions, file } = buildManager({ connection: agy.connection, threads: store })
    await sessions.load()

    const imported = await sessions.importSession({
      agentId: 'antigravity',
      projectPath: repo,
      acpSessionId: AGY_SESSION_ID,
    })
    await sessions.open(imported.id)
    expect(agy.loadCalls).toHaveLength(1)
    await sessions.close(imported.id)
    await sessions.flush()
    sessions.shutdown()
    managers.pop()

    // Older transcript mtime without outsideTail -> backfills baseline without replaying.
    const oldTime = new Date(Date.now() - 60_000)
    await utimes(transcriptFile, oldTime, oldTime)
    const saved = (await file.load())!
    delete saved.sessions[0]!.outsideTail
    saved.sessions[0]!.updatedAt = Date.now()
    await writeFile(file.file, JSON.stringify(saved), 'utf8')

    const restarted1 = buildManager({ connection: agy.connection, threads: store })
    await restarted1.sessions.load()
    const snap1 = await restarted1.sessions.open(imported.id)
    expect(agy.loadCalls).toHaveLength(1)
    expect(snap1.entries.map((e) => e.id)).toEqual(['u-1', 'a-1'])
    await restarted1.sessions.close(imported.id)
    await restarted1.sessions.flush()
    restarted1.sessions.shutdown()
    managers.pop()

    // Newer transcript mtime without outsideTail -> replays updated turns.
    await appendFile(
      transcriptFile,
      `${JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', content: 'Reply 2' })}\n`,
      'utf8',
    )
    const futureTime = new Date(Date.now() + 60_000)
    await utimes(transcriptFile, futureTime, futureTime)
    const saved2 = (await file.load())!
    delete saved2.sessions[0]!.outsideTail
    saved2.sessions[0]!.updatedAt = Date.now() - 10_000
    await writeFile(file.file, JSON.stringify(saved2), 'utf8')
    entries = [...entries, ...makeTurnEntries(2, 'Turn 2', 'Reply 2')]

    const restarted2 = buildManager({ connection: agy.connection, threads: store })
    await restarted2.sessions.load()
    const snap2 = await restarted2.sessions.open(imported.id)
    expect(agy.loadCalls).toHaveLength(2)
    expect(snap2.entries.map((e) => e.id)).toEqual(['u-1', 'a-1', 'u-2', 'a-2'])
  })

  it('syncs external writes when re-importing an already imported session', async () => {
    const { store } = createMemoryThreadStore()
    let entries = makeTurnEntries(1, 'Turn 1', 'Reply 1')
    const agy = createFakeAgyConnection(repo, () => entries)
    const { sessions } = buildManager({ connection: agy.connection, threads: store })
    await sessions.load()

    const imported = await sessions.importSession({
      agentId: 'antigravity',
      projectPath: repo,
      acpSessionId: AGY_SESSION_ID,
    })
    await sessions.open(imported.id)
    expect(agy.loadCalls).toHaveLength(1)

    await appendFile(
      transcriptFile,
      `${JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', content: 'Reply 2' })}\n`,
      'utf8',
    )
    entries = [...entries, ...makeTurnEntries(2, 'Turn 2', 'Reply 2')]

    const reimported = await sessions.importSession({
      agentId: 'antigravity',
      projectPath: repo,
      acpSessionId: AGY_SESSION_ID,
    })
    expect(reimported.id).toBe(imported.id)
    expect(agy.loadCalls).toHaveLength(2)

    const snap = await sessions.snapshot(imported.id)
    expect(snap.entries.map((e) => e.id)).toEqual(['u-1', 'a-1', 'u-2', 'a-2'])
  })

  it('falls back to importInfo.sourceConfigDir for imported Antigravity sessions', async () => {
    const { store } = createMemoryThreadStore()
    const altHome = path.join(dir, 'alt-home')
    const altGemini = path.join(altHome, '.gemini')
    const altLogs = path.join(
      altGemini,
      'antigravity-cli',
      'brain',
      AGY_SESSION_ID,
      '.system_generated',
      'logs',
    )
    await mkdir(altLogs, { recursive: true })
    const altTranscript = path.join(altLogs, 'transcript.jsonl')
    await writeFile(
      altTranscript,
      `${JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'Alt 1' })}\n`,
      'utf8',
    )

    let entries = makeTurnEntries(1, 'Alt 1', 'Alt Reply 1')
    const agy = createFakeAgyConnection(repo, () => entries)
    const emptyHome = path.join(dir, 'empty-home')
    await mkdir(emptyHome, { recursive: true })
    const { sessions, file } = buildManager({
      connection: agy.connection,
      threads: store,
      home: emptyHome,
    })
    await sessions.load()

    const imported = await sessions.importSession({
      agentId: 'antigravity',
      projectPath: repo,
      acpSessionId: AGY_SESSION_ID,
    })
    await sessions.open(imported.id)
    await sessions.close(imported.id)
    await sessions.flush()
    sessions.shutdown()
    managers.pop()

    // Seed record with importInfo.sourceConfigDir pointing to altGemini and no top-level configDir.
    const saved = (await file.load())!
    delete saved.sessions[0]!.configDir
    delete saved.sessions[0]!.outsideTail
    saved.sessions[0]!.updatedAt = Date.now() - 10_000
    saved.sessions[0]!.importInfo = {
      tier: 'native',
      sourceHarness: 'antigravity',
      sourceSessionId: AGY_SESSION_ID,
      sourceConfigDir: altGemini,
    }
    await writeFile(file.file, JSON.stringify(saved), 'utf8')

    await appendFile(
      altTranscript,
      `${JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', content: 'Alt 2' })}\n`,
      'utf8',
    )
    const futureTime = new Date(Date.now() + 60_000)
    await utimes(altTranscript, futureTime, futureTime)
    entries = [...entries, ...makeTurnEntries(2, 'Alt 2', 'Alt Reply 2')]

    const restarted = buildManager({
      connection: agy.connection,
      threads: store,
      home: emptyHome,
    })
    await restarted.sessions.load()
    const snap = await restarted.sessions.open(imported.id)
    expect(agy.loadCalls).toHaveLength(2)
    expect(snap.entries.map((e) => e.id)).toEqual(['u-1', 'a-1', 'u-2', 'a-2'])
  })

  it('does not swallow external Antigravity writes written before idle close', async () => {
    const { store } = createMemoryThreadStore()
    let entries = makeTurnEntries(1, 'Turn 1', 'Reply 1')
    const agy = createFakeAgyConnection(repo, () => entries)
    const { sessions } = buildManager({ connection: agy.connection, threads: store })
    await sessions.load()

    const imported = await sessions.importSession({
      agentId: 'antigravity',
      projectPath: repo,
      acpSessionId: AGY_SESSION_ID,
    })
    await sessions.open(imported.id)
    expect(agy.loadCalls).toHaveLength(1)

    // External writer appends turn 2 while the Kettu handle is live and idle.
    await appendFile(
      transcriptFile,
      `${JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', content: 'Reply 2' })}\n`,
      'utf8',
    )
    entries = [...entries, ...makeTurnEntries(2, 'Turn 2', 'Reply 2')]

    // Closing the idle handle must NOT advance outsideTail over the un-replayed step.
    await sessions.close(imported.id)

    const reopened = await sessions.open(imported.id)
    expect(agy.loadCalls).toHaveLength(2)
    expect(reopened.entries.map((e) => e.id)).toEqual(['u-1', 'a-1', 'u-2', 'a-2'])
  })

  it('polls visible Antigravity sessions and replays external writes without reopening', async () => {
    const { store } = createMemoryThreadStore()
    let entries = makeTurnEntries(1, 'Turn 1', 'Reply 1')
    const agy = createFakeAgyConnection(repo, () => entries)
    const { sessions } = buildManager({ connection: agy.connection, threads: store })
    await sessions.load()

    const imported = await sessions.importSession({
      agentId: 'antigravity',
      projectPath: repo,
      acpSessionId: AGY_SESSION_ID,
    })
    await sessions.open(imported.id)
    sessions.show([imported.id], 'port-test', true, [imported.id])
    expect(agy.loadCalls).toHaveLength(1)

    // External writer appends turn 2 while the session remains shown in Kettu.
    await appendFile(
      transcriptFile,
      `${JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', content: 'Reply 2' })}\n`,
      'utf8',
    )
    entries = [...entries, ...makeTurnEntries(2, 'Turn 2', 'Reply 2')]

    await new Promise((resolve) => setTimeout(resolve, 3_400))
    const snap = await sessions.snapshot(imported.id)
    expect(agy.loadCalls).toHaveLength(2)
    expect(snap.entries.map((e) => e.id)).toEqual(['u-1', 'a-1', 'u-2', 'a-2'])
  }, 10_000)
})
