import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SESSION_FORMAT_VERSION, SessionId } from '@deepseek-ai/dsh-session'
import { restoreReleasedV3Artifact } from '@deepseek-ai/dsh-session-format-v2-to-v3'
import { SessionFormatEventCollector, sessionFormatLogFilename } from '@deepseek-ai/dsh-session-format'
import type { SessionFormatEvent, SessionFormatHeader, SessionFormatJsonObject } from '@deepseek-ai/dsh-session-format'
import { createSessionFormatCatalogWithChildren, historicalSessionFormatCatalog, sessionFormatCatalog } from '@deepseek-ai/dsh-session-format-catalog'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { releasedV3SessionFormatCodec, createSessionFormatV3ToV4, sessionFormatV3ToV4 } from '../src/index.ts'

const header: SessionFormatHeader = { version: 3, id: 'identity', createdAt: 1, isSeeded: false, delegationDepth: 0 }
const fact: SessionFormatEvent = { type: 'feedback/record', seq: 0, time: 2, data: { text: 'retained' } }
const seed: SessionFormatEvent = { type: 'session/end-seed', seq: 1, time: 3, data: { inherited: true } }
const delivery = (version: number | undefined, sessionId = header.id): SessionFormatEvent => ({
  type: 'session-log-deepseek/delivery-accepted', seq: 1, time: 3,
  data: { sessionId, throughSeq: 0, ...(version === undefined ? {} : { sessionFormatVersion: version }) },
})

function stage(sourceHeader = header, sourceInheritedEventCount?: number) {
  return createSessionFormatV3ToV4([]).createStage({
    sourceHeader, targetHeader: sessionFormatV3ToV4.migrateHeader(sourceHeader),
    sourceInheritedEventCount, sourceKind: 'decoded',
  })
}

function migrate(events: readonly SessionFormatEvent[], sourceHeader = header, cut?: number) {
  const current = stage(sourceHeader, cut)
  const output = new SessionFormatEventCollector()
  for (const event of events) current.transformEvent(event, output)
  return { events: output.values, cut: current.finish(output) }
}

function restore(events: readonly SessionFormatEvent[], sourceHeader = header) {
  const reader = createSessionFormatCatalogWithChildren([]).createRestore({ type: 'session', ...sourceHeader }, { recovery: 'strict', validation: 'current' })
  for (const event of events) reader.decodeRow(event)
  return reader.finish()
}

function restoreHistorical(events: readonly SessionFormatEvent[], sourceHeader: SessionFormatHeader) {
  const reader = historicalSessionFormatCatalog.createRestore({ type: 'session', ...sourceHeader }, { recovery: 'strict', validation: 'current' })
  for (const event of events) reader.decodeRow(event)
  return reader.finish()
}

describe('V3 to V4 source preservation', () => {
  it('rejects required V3 developer events while preserving ignorable events and native V4 admission', () => {
    const rows: SessionFormatEvent[] = [
      { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
      { type: 'step/start', seq: 1, time: 2, data: { turn: 1, step: 1 } },
      { type: 'developer/message', seq: 2, time: 3, surfaceOp: 'append', data: {
        turn: 1, step: 1, message: { id: 'developer', role: 'developer', source: { kind: 'tool-registry' }, content: [] },
      } },
      { type: 'step/end', seq: 3, time: 4, data: { turn: 1, step: 1 } },
      { type: 'turn/end', seq: 4, time: 5, data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    const before = structuredClone(rows)
    expect(() => migrate(rows)).toThrow('format v3 contains unknown event type "developer/message" at seq 2')
    expect(() => restore(rows)).toThrow('format v3 contains unknown event type "developer/message" at seq 2')
    expect(() => restoreHistorical(rows, header)).toThrow('unknown event type')
    const ignorable = rows.map(row => row.type === 'developer/message' ? { ...row, ignorable: true } : row)
    expect(restore(ignorable).events).toEqual(ignorable.map(row =>
      row.type === 'developer/message' ? { ...row, type: 'plugin:developer/message' } : row))
    const native = sessionFormatCatalog.createRestore({ type: 'session', ...header, version: 4 }, {
      recovery: 'strict', validation: 'current',
    })
    for (const row of rows) native.decodeRow(row)
    expect(native.finish().events).toEqual(rows)
    expect(rows).toEqual(before)
  })

  it('rejects generic required V3 extensions before target vocabulary admission', () => {
    const required = { ...fact, type: 'external/required' }
    expect(() => migrate([required])).toThrow('format v3 contains unknown event type "external/required" at seq 0')
    expect(() => restore([required])).toThrow('format v3 contains unknown event type "external/required" at seq 0')
    const ignorable = { ...required, ignorable: true }
    expect(restore([ignorable]).events).toEqual([{ ...ignorable, type: 'plugin:external/required' }])
  })

  it('changes only the header version and retains event objects, payloads, timestamps, and coordinates', () => {
    const rows = [fact, delivery(3)]
    const before = JSON.stringify({ header, rows })
    expect(sessionFormatV3ToV4.migrateHeader(header)).toEqual({ ...header, version: 4 })
    expect(migrate(rows)).toEqual({ events: rows, cut: 0 })
    expect(migrate(rows).events[0]).toBe(fact)
    expect(migrate(rows).events[1]).toBe(rows[1])
    expect(JSON.stringify({ header, rows })).toBe(before)
    expect(stage().headerInheritedEventCount).toBe(0)
    expect(migrate([])).toEqual({ events: [], cut: 0 })
    expect(restore(rows)).toEqual({ header: { ...header, version: 4 }, inheritedEventCount: 0, events: rows })
    expect(restore(rows)).toEqual(restore(rows))
  })

  it('keeps interleaved stage state independent and derives an inherited cut unavailable before EOF', () => {
    const inherited = stage({ ...header, isSeeded: true, parentSession: 'ancestor' })
    const local = stage()
    const a = new SessionFormatEventCollector()
    const b = new SessionFormatEventCollector()
    expect(inherited.headerInheritedEventCount).toBeUndefined()
    inherited.transformEvent(fact, a)
    local.transformEvent(fact, b)
    inherited.transformEvent(seed, a)
    expect(local.finish(b)).toBe(0)
    expect(inherited.finish(a)).toBe(1)
    expect(a.values).toEqual([fact, seed])
    expect(b.values).toEqual([fact])
    expect(migrate([fact, seed], { ...header, isSeeded: true }, 1).cut).toBe(1)
  })

  it('consumes compact runs without changing their event values', () => {
    const current = stage()
    const output = new SessionFormatEventCollector()
    current.transformRun({ runType: 'identity', eventCount: 1, firstSeq: 0, *expand() { yield fact } }, output)
    expect(current.finish(output)).toBe(0)
    expect(output.values[0]).toBe(fact)
  })

  it('rejects sparse sequences and inconsistent inheritance', () => {
    expect(() => migrate([{ ...fact, seq: 1 }])).toThrow('dense')
    expect(() => migrate([fact, seed])).toThrow('unseeded')
    expect(() => migrate([fact], { ...header, isSeeded: true })).toThrow('inherited event count')
    expect(() => migrate([fact, seed], { ...header, isSeeded: true }, 0)).toThrow('disagrees')
    expect(() => migrate([fact, { ...seed, data: {} }], { ...header, isSeeded: true })).toThrow('inherited event count')
  })

  it('refuses target-generation delivery while retaining other generations unchanged', () => {
    expect(() => migrate([fact, delivery(4)])).toThrow('claims target format v4')
    expect(() => restore([fact, delivery(4)])).toThrow('claims target format v4')
    for (const version of [undefined, 0, 1, 2, 3, 5, 99]) {
      const marker = delivery(version)
      expect(migrate([fact, marker]).events[1]).toBe(marker)
      expect(restore([fact, marker]).events[1]).toEqual(marker)
    }
  })

  it('checks active V3 coordinates before the delivery becomes historical', () => {
    const marker = delivery(3)
    const data = marker.data as SessionFormatJsonObject
    for (const throughSeq of [-1, 1, 1.5]) {
      expect(() => migrate([fact, { ...marker, data: { ...data, throughSeq } }])).toThrow('throughSeq')
    }
    expect(() => migrate([fact, { ...marker, data: { ...data, sessionId: '' } }])).toThrow('nonempty')
    expect(() => restore([fact, { ...marker, data: { ...data, throughSeq: 1 } }])).toThrow('throughSeq')
    const historical = { ...marker, data: { sessionId: 'ancestor', throughSeq: 500, sessionFormatVersion: 2 } }
    expect(restore([fact, historical]).events[1]).toEqual(historical)
  })

  it('permits foreign active deliveries only inside a parent seed', () => {
    const foreign = delivery(3, 'ancestor')
    expect(() => migrate([fact, foreign])).toThrow('wrong Session')
    expect(() => migrate([fact, foreign], { ...header, parentSession: 'ancestor' })).toThrow('wrong Session')
    const rows = [fact, foreign, { ...seed, seq: 2 }]
    expect(migrate(rows, { ...header, isSeeded: true, parentSession: 'ancestor' }).cut).toBe(2)
    expect(() => migrate(rows, { ...header, isSeeded: true })).toThrow('wrong Session')
    expect(() => migrate([fact, seed, { ...foreign, seq: 2 }], { ...header, isSeeded: true, parentSession: 'ancestor' })).toThrow('wrong Session')
  })

  it('retains unknown ignorable values and refuses unknown required events during strict catalog restoration', () => {
    const opaque: SessionFormatEvent = {
      type: 'external/opaque', seq: 0, time: -5, ignorable: true,
      data: { nested: { seq: 40 }, content: ['opaque'] }, surfaceOp: { future: { ref: 9 } },
    }
    expect(restore([opaque]).events).toEqual([{ ...opaque, type: 'plugin:external/opaque' }])
    const { ignorable: _ignorable, ...required } = opaque
    expect(() => restore([required])).toThrow('unknown event type')
    expect(() => restore([{ ...fact, time: 1.5 }])).toThrow('time')
    expect(() => restore([{ ...fact, extra: 1 }])).toThrow(/field|member/)
  })

  it.each([0, 1, 2, 3])('restores a seeded V%i chain, including upstream cardinality changes, and reopens V4', (version) => {
    const rows = [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'step/start', data: { turn: 1, step: 1 } },
      { type: 'user/message', data: { id: 'user', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'input' }] }, surfaceOp: 'append' },
      { type: 'request/header', data: { header: { config: { provider: 'mock', model: 'mock' }, system: 'seed prompt' }, reason: 'initial' } },
      { type: 'step/end', data: { turn: 1, step: 1 } },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
      { type: 'session/end-seed', data: version < 2 ? {} : { inherited: true } },
    ].map((event, seq): SessionFormatEvent => ({ ...event, seq, time: seq + 1 }))
    const source = version === 3 ? restoreHistorical(rows, { ...header, version: 2, isSeeded: true }).events : rows
    const physical = version < 2
      ? { type: 'session', version, id: header.id, createdAt: 1, delegationDepth: 0, parentSession: 'ancestor', seedLength: 6 }
      : { type: 'session', ...header, version, isSeeded: true, parentSession: 'ancestor' }
    const before = JSON.stringify({ physical, source })
    const reader = createSessionFormatCatalogWithChildren([]).createRestore(physical, { recovery: 'strict', validation: 'current' })
    for (const row of source) reader.decodeRow(version === 3 ? releasedV3SessionFormatCodec.encodeEvent(row) : row)
    const artifact = reader.finish()
    expect(artifact.header.version).toBe(4)
    expect(artifact.inheritedEventCount).toBe(8)
    expect(artifact.events.filter(event => event.type === 'system/message')).toHaveLength(2)
    expect(artifact.events.at(-1)?.seq).toBe(8)
    const reopened = sessionFormatCatalog.createRestore(sessionFormatCatalog.encodeCurrentHeader(artifact.header, 8), {
      recovery: 'strict', validation: 'current',
    })
    for (const event of artifact.events) reopened.decodeRow(sessionFormatCatalog.encodeCurrentEvent(event))
    expect(reopened.finish()).toEqual(artifact)
    expect(JSON.stringify({ physical, source })).toBe(before)
  })

  it.each(['strict', 'recoverable'] as const)('retains delivery inside a nested inherited prefix during %s restoration', (recovery) => {
    const physical = { type: 'session', ...header, isSeeded: true, parentSession: 'ancestor' }
    const rows = [fact, seed, { ...delivery(3, 'ancestor'), seq: 2 }, { ...seed, seq: 3 }]
    const decoder = releasedV3SessionFormatCodec.createDecoder(physical, 'strict')
    const source = new SessionFormatEventCollector()
    for (const row of rows) decoder.decodeRow(row, source)
    const artifact = restoreReleasedV3Artifact({ header: decoder.header, events: source.values,
      inheritedEventCount: decoder.finish(source) }, new Set(rows.map(row => row.type)))
    expect(artifact.inheritedEventCount).toBe(3)

    const reader = createSessionFormatCatalogWithChildren([]).createRestore(physical, { recovery, validation: 'current' })
    for (const row of rows) reader.decodeRow(row)
    expect(reader.finish()).toEqual({ ...artifact, header: { ...artifact.header, version: 4 } })
  })

  it.each(['strict', 'recoverable'] as const)('refuses foreign delivery after the final inherited cut during %s restoration', (recovery) => {
    const reader = createSessionFormatCatalogWithChildren([]).createRestore({ type: 'session', ...header, isSeeded: true, parentSession: 'ancestor' }, {
      recovery, validation: 'current',
    })
    for (const row of [fact, seed, { ...delivery(3, 'ancestor'), seq: 2 }, { ...seed, seq: 3 }, { ...delivery(3, 'ancestor'), seq: 4 }]) {
      reader.decodeRow(row)
    }
    expect(() => reader.finish()).toThrow('wrong Session')
  })
})

describe('S66 sessions-T2 v3 to v4 migration byte-identity and artifact preservation', () => {
  let fixtureRoot: string
  const contexts: Context[] = []

  beforeEach(async () => {
    fixtureRoot = await mkdtemp(join(tmpdir(), 'dsh-s66-v3-to-v4-'))
  })

  afterEach(async () => {
    try {
      for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose()
    } finally {
      await rm(fixtureRoot, { recursive: true, force: true })
    }
  })

  async function mount(): Promise<Context> {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(JsonlSessionPersistence, { root: fixtureRoot, compression: 'none' })
    return ctx
  }

  async function writeV3SessionFile(
    id: SessionId,
    createdAt: number,
    rawContent: string,
  ): Promise<{ readonly v3Path: string; readonly v4Path: string; readonly sessionDirPath: string }> {
    const probeCtx = new Context()
    await probeCtx.plugin(JsonlSessionPersistence, { root: fixtureRoot, compression: 'none' })
    let v4Path: string
    try {
      const handle = await probeCtx.sessionPersistence.create({
        version: SESSION_FORMAT_VERSION,
        id,
        createdAt,
        isSeeded: false,
        delegationDepth: 0,
      })
      await handle.flush()
      await handle.close()
      const snapshot = await probeCtx.sessionPersistence.stat(id)
      if (snapshot?.location === undefined) throw new Error(`missing session path for ${id}`)
      v4Path = snapshot.location.path
    } finally {
      await probeCtx.fiber.dispose()
    }
    const sessionDirPath = dirname(v4Path)
    await rm(sessionDirPath, { recursive: true, force: true })
    await mkdir(sessionDirPath, { recursive: true })
    const v3Path = join(sessionDirPath, sessionFormatLogFilename(3))
    await writeFile(v3Path, rawContent, 'utf8')
    return { v3Path, v4Path, sessionDirPath }
  }

  it('sessions-T2: migrates a v3 session identically to pre-change bytes into a new v4 file while keeping v3 untouched', async () => {
    const sessionId = 's66-t2-v3-session'
    const id = SessionId(sessionId)
    const createdAt = 1_700_000_000_000

    const v3HeaderLine = JSON.stringify({
      type: 'session',
      version: 3,
      id: sessionId,
      createdAt,
      isSeeded: false,
      delegationDepth: 0,
    })
    const expectedV4HeaderLine = JSON.stringify({
      type: 'session',
      version: 4,
      id: sessionId,
      createdAt,
      isSeeded: false,
      delegationDepth: 0,
    })

    const sharedPrefixLines = [
      JSON.stringify({ type: 'turn/start', seq: 0, time: 100, data: { turn: 1 } }),
      JSON.stringify({ type: 'step/start', seq: 1, time: 101, data: { turn: 1, step: 1 } }),
      JSON.stringify({
        type: 'user/message',
        seq: 2,
        time: 102,
        data: { id: 'v3-u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'check files' }] },
        surfaceOp: 'append',
      }),
      JSON.stringify({
        type: 'request/header',
        seq: 3,
        time: 103,
        data: { header: { config: { provider: 'mock', model: 'mock' } }, reason: 'initial' },
      }),
      JSON.stringify({
        type: 'assistant/message',
        seq: 4,
        time: 104,
        data: {
          turn: 1,
          step: 1,
          stream: [],
          message: {
            id: 'v3-a1',
            role: 'assistant',
            source: { kind: 'model', provider: 'mock', model: 'mock' },
            content: [{ type: 'tool-call', id: 'v3-call-1', name: 'bash', arguments: '{"command":"ls"}' }],
          },
        },
        surfaceOp: 'append',
      }),
      JSON.stringify({
        type: 'approval/asked',
        seq: 5,
        time: 105,
        data: { id: 'v3-approval-1', toolName: 'bash', callId: 'v3-call-1', reason: 'Run shell command' },
      }),
      JSON.stringify({
        type: 'approval/decided',
        seq: 6,
        time: 106,
        data: { id: 'v3-approval-1', outcome: 'allowed-once' },
      }),
      JSON.stringify({
        type: 'tool/call',
        seq: 7,
        time: 107,
        data: { turn: 1, step: 1, callId: 'v3-call-1', name: 'bash', arguments: '{"command":"ls"}' },
      }),
    ]
    const v3ToolResultLine = JSON.stringify({
      type: 'tool/result',
      seq: 8,
      time: 108,
      data: {
        turn: 1,
        step: 1,
        message: {
          id: 'v3-tr1',
          role: 'user',
          source: { kind: 'tool', callId: 'v3-call-1' },
          content: [{
            type: 'tool-result',
            toolCallId: 'v3-call-1',
            isError: false,
            content: [{ type: 'text', text: 'README.md' }],
          }],
        },
      },
      surfaceOp: 'append',
    })
    const expectedV4ToolResultLine = JSON.stringify({
      type: 'tool/result',
      seq: 8,
      time: 108,
      data: {
        turn: 1,
        step: 1,
        message: {
          role: 'tool',
          source: { kind: 'tool', callId: 'v3-call-1' },
          toolCallId: 'v3-call-1',
          content: [{ type: 'text', text: 'README.md' }],
          isError: false,
          id: 'v3-tr1',
        },
      },
      surfaceOp: 'append',
    })
    const sharedSuffixLines = [
      JSON.stringify({ type: 'step/end', seq: 9, time: 109, data: { turn: 1, step: 1 } }),
      JSON.stringify({ type: 'step/start', seq: 10, time: 110, data: { turn: 1, step: 2 } }),
      JSON.stringify({
        type: 'assistant/message',
        seq: 11,
        time: 111,
        data: {
          turn: 1,
          step: 2,
          stream: [],
          message: {
            id: 'v3-a2',
            role: 'assistant',
            source: { kind: 'model', provider: 'mock', model: 'mock' },
            content: [{ type: 'text', text: 'Listed README.md.' }],
          },
        },
        surfaceOp: 'append',
      }),
      JSON.stringify({ type: 'step/end', seq: 12, time: 112, data: { turn: 1, step: 2 } }),
      JSON.stringify({ type: 'turn/end', seq: 13, time: 113, data: { turn: 1, reason: { kind: 'completed' } } }),
    ]

    const v3Jsonl = [v3HeaderLine, ...sharedPrefixLines, v3ToolResultLine, ...sharedSuffixLines].join('\n') + '\n'
    const expectedV4Jsonl = [
      expectedV4HeaderLine,
      ...sharedPrefixLines,
      expectedV4ToolResultLine,
      ...sharedSuffixLines,
    ].join('\n') + '\n'

    // Pure catalog restoration produces the exact expected V4 serialization byte-for-byte.
    const rawV3Header = JSON.parse(v3HeaderLine) as SessionFormatJsonObject
    const catalogRestore = createSessionFormatCatalogWithChildren([]).createRestore(rawV3Header, {
      recovery: 'strict',
      validation: 'current',
    })
    for (const line of [...sharedPrefixLines, v3ToolResultLine, ...sharedSuffixLines]) {
      catalogRestore.decodeRow(JSON.parse(line) as SessionFormatEvent)
    }
    const restoredArtifact = catalogRestore.finish()
    const directV4Jsonl = [
      JSON.stringify(sessionFormatCatalog.encodeCurrentHeader(restoredArtifact.header, restoredArtifact.inheritedEventCount)),
      ...restoredArtifact.events.map(item => JSON.stringify(sessionFormatCatalog.encodeCurrentEvent(item))),
    ].join('\n') + '\n'
    expect(Buffer.from(directV4Jsonl, 'utf8')).toEqual(Buffer.from(expectedV4Jsonl, 'utf8'))

    // Opening via JSONL persistence reads V4, publishes a new session.v4.jsonl
    // on write open, and preserves session.v3.jsonl untouched.
    const { v3Path, v4Path, sessionDirPath } = await writeV3SessionFile(id, createdAt, v3Jsonl)
    const originalV3Bytes = await readFile(v3Path)
    const originalV3Stat = await stat(v3Path, { bigint: true })

    const ctx = await mount()
    const reader = await ctx.sessionPersistence.open(id, 'read')
    try {
      expect(reader.header.version).toBe(SESSION_FORMAT_VERSION)
      const readResult = await reader.read()
      const readV4Jsonl = [
        expectedV4HeaderLine,
        ...readResult.events.map(item => JSON.stringify(item)),
      ].join('\n') + '\n'
      expect(Buffer.from(readV4Jsonl, 'utf8')).toEqual(Buffer.from(expectedV4Jsonl, 'utf8'))
    } finally {
      await reader.close()
    }
    expect(await readFile(v3Path)).toEqual(originalV3Bytes)
    await expect(readFile(v4Path)).rejects.toMatchObject({ code: 'ENOENT' })

    const writer = await ctx.sessionPersistence.open(id, 'write')
    try {
      expect(writer.header.version).toBe(SESSION_FORMAT_VERSION)
    } finally {
      await writer.close()
    }

    expect(v4Path).toBe(join(sessionDirPath, sessionFormatLogFilename(4)))
    expect(await readFile(v4Path)).toEqual(Buffer.from(expectedV4Jsonl, 'utf8'))
    expect(await readFile(v3Path)).toEqual(originalV3Bytes)
    const afterV3Stat = await stat(v3Path, { bigint: true })
    expect({
      dev: afterV3Stat.dev,
      ino: afterV3Stat.ino,
      size: afterV3Stat.size,
      mtimeNs: afterV3Stat.mtimeNs,
      ctimeNs: afterV3Stat.ctimeNs,
    }).toEqual({
      dev: originalV3Stat.dev,
      ino: originalV3Stat.ino,
      size: originalV3Stat.size,
      mtimeNs: originalV3Stat.mtimeNs,
      ctimeNs: originalV3Stat.ctimeNs,
    })
    expect((await readdir(sessionDirPath)).filter(name => name.endsWith('.jsonl')).sort())
      .toEqual([sessionFormatLogFilename(3), sessionFormatLogFilename(4)])
  })
})
