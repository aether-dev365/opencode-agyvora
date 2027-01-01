import { singleLine } from "../shared/labels.mjs"
import { msg } from "../shared/messages.mjs"
import { workspace } from "../agents/agy/cli.mjs"
import { timings } from "../config/options.mjs"
import { askPermission, bridgeCall, isHostBridgePermission, plain } from "./commands.mjs"
import { ask } from "./forms.mjs"
import { providerID, sameModel } from "./native.mjs"
import { Session } from "../session/session.mjs"
import { realpathSync, statSync } from "node:fs"
import { createHash, randomUUID } from "node:crypto"
import { bridgeGuide, checkpointDigest, completedAgyReply, historyChanged, prepareTurn } from "../session/context.mjs"
import { createTools } from "../bridge/tools.mjs"
import { turnDisplay } from "../session/display.mjs"
import { inventory } from "../agents/agy/inventory.mjs"
import { dispatch } from "./host-tools.mjs"
import { checkHostProfile, hostAgent } from "../../host-profile.mjs"
import { BridgeError, planCall, visibleTools } from "../bridge/bridge.mjs"
import { createFsBridge, turnPermissions } from "./fs-bridge.mjs"
import { imagePreviews } from "./image-preview.mjs"

const optionID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,159}$/
// Keep the in-memory marker recognizable across a reload of the same install.
// Only an adopted, still-live connection can carry it; storage never does.
const sessionConsent = Symbol.for(`local.agyvora.consent.v1:${new URL("../../", import.meta.url).href}`)

// Reload can overlap an older instance, even after module re-evaluation.
// Keep only in-flight operations, never the cached models themselves.
const windowIO = (globalThis[Symbol.for("local.agyvora.windowIO.v1")] ??= new Set())

function hasConsent(grant) {
  if (grant === sessionConsent) return true
  if (grant?.persistent === true) return grant.until === undefined
  // Honor an older selection only up to its original 24-hour deadline.
  const now = Date.now()
  return (
    grant?.persistent === undefined &&
    Number.isSafeInteger(grant?.until) &&
    grant.until > now &&
    grant.until <= now + 24 * 60 * 60_000
  )
}

// Runtime instances can overlap during a reload. Serialize storage only
// within the same canonical workspace, never across unrelated projects.
const grantQueues = (globalThis[Symbol.for("local.agyvora.grantIO.v2")] ??= new Map())
const pendingTransfers = (globalThis[Symbol.for("local.agyvora.pendingTransfers.v1")] ??= new Map())
const pendingRevocations = (globalThis[Symbol.for("local.agyvora.pendingRevocations.v1")] ??= new Set())
// A failed unlink must survive runtime replacement without affecting other workspaces.
const pendingRemovals = (globalThis[Symbol.for("local.agyvora.pendingRemovals.v1")] ??= new Set())
// A replacement runtime must not trust Plan ownership that failed to retire.
const unconfirmedPlans = (globalThis[Symbol.for("local.agyvora.unconfirmedPlans.v1")] ??= new Set())

// An older installation's unscoped queue may still contain a revocation.
// Its tail settles to undefined. While it is pending, require fresh consent
// instead of making new workspaces wait for a write they cannot identify.
const legacyQueue = () => (globalThis[Symbol.for("local.agyvora.grantIO.v1")] ??= { tail: Promise.resolve() })
const transferGate = Symbol.for("local.agyvora.transferGate.v1")

function legacyTail() {
  const tail = legacyQueue().tail
  return tail[transferGate]?.previous ?? tail
}

async function legacyQueueIdle(tail = legacyTail()) {
  return !tail || ((await Promise.race([tail, false])) === undefined && tail === legacyTail())
}

// A cancelled older runtime can still finish a binding write. Only a manual
// non-forking selection takes over an existing ID. Every old operation
// replaces the tail, so a change during load or storage invalidates the claim.
async function guardTransfer() {
  const tail = legacyTail()
  if (!(await legacyQueueIdle(tail))) throw Error(msg("busy"))
  return () => {
    if (legacyTail() !== tail) throw Error(msg("busy"))
  }
}

// Old runtimes append their work to queue.tail. Keep them behind both writes
// and any rollback. Current workspaces can share this interval concurrently;
// only an actual legacy append changes the tail observed by guardTransfer.
function holdLegacyWrites() {
  const queue = legacyQueue()
  let gate = queue.tail[transferGate]
  if (!gate) {
    const { promise, resolve } = Promise.withResolvers()
    gate = { previous: queue.tail, promise, resolve, users: 0 }
    promise[transferGate] = gate
    queue.tail = promise
  }
  gate.users++
  return () => {
    if (--gate.users) return
    if (queue.tail === gate.promise) queue.tail = gate.previous
    gate.resolve()
  }
}

// Cancellation and deadlines end the caller's wait only. A repair and a
// new runtime must use the same workspace order as the original write.
function queueStorage(key, operation) {
  const prior = grantQueues.get(key) ?? Promise.resolve()
  const work = prior.then(operation)
  const release = () => {
    if (grantQueues.get(key) === tail) grantQueues.delete(key)
  }
  const tail = work.then(release, release)
  grantQueues.set(key, tail)
  return work
}

// Legacy readers cannot initiate recovery. Retry even if this was the last
// action in the current runtime. Keep just the storage adapter and repair
// state, with one timer per affected workspace and no overlapping attempts.
function scheduleRepair(key, change, storage) {
  change.storage = storage
  if (change.timer) return
  change.delay = Math.min((change.delay ?? 500) * 2, 30_000)
  change.timer = setTimeout(() => {
    void queueStorage(key, () => {
      if (!change.timer) return // A foreground repair already released the gate.
      change.timer = undefined
      if (pendingTransfers.get(key) !== change) return change.release() // An older module repaired it.
      return undoTransfer(key, change, change.storage)
    })
  }, change.delay)
  change.timer.unref?.()
}

// Storage can report failure after committing. Restore only our token,
// keeping the original legacy gate until both records are safe to read.
async function undoTransfer(key, change, storage) {
  if (!change.release) {
    // Repairs inherited from an older module did not retain their gate.
    const check = await guardTransfer()
    check()
    change.release = holdLegacyWrites()
  }
  const { remote, local, binding, oldBinding, oldLink } = change
  async function restore(record, prior) {
    const current = await storage.get(record)
    if ((record === remote ? current : current?.binding) !== binding) return
    if (prior === undefined) await storage.remove(record)
    else await storage.set(record, prior)
  }
  const results = await Promise.allSettled([restore(remote, oldBinding), restore(local, oldLink)])
  const failure = results.find((result) => result.status === "rejected")
  if (failure) {
    pendingTransfers.set(key, change)
    scheduleRepair(key, change, storage)
    throw failure.reason
  }
  pendingTransfers.delete(key)
  clearTimeout(change.timer)
  change.timer = undefined
  change.release()
}

function grantKey(cwd) {
  return "project-v1-" + createHash("sha256").update(cwd).digest("hex")
}

function chatKey(cwd, sessionID) {
  return (
    "chat-v1-" +
    createHash("sha256")
      .update(JSON.stringify([cwd, sessionID]))
      .digest("hex")
  )
}

function bindingKey(cwd, connection, id) {
  return (
    "acp-binding-v1-" +
    createHash("sha256")
      .update(JSON.stringify([cwd, connection, id]))
      .digest("hex")
  )
}

function directoryID(cwd) {
  const { dev, ino } = statSync(cwd)
  return `${dev}:${ino}`
}

function choices(session, key) {
  return session
    .options(key)
    .filter((o) => optionID.test(o.value) && o.value !== "current")
    .map((o) => ({ label: singleLine(o.name, 160) || o.value, value: o.value }))
}

async function select(session, key, value) {
  if (!choices(session, key).some((option) => option.value === value)) {
    throw new Error(msg("select"))
  }
  if (session.current(key)?.value !== value) await session.select(key, value)
}

async function selectEffort(entry, model) {
  const session = entry.session
  const current = session.current("thought_level")?.value
  const previous = entry.effortOverride
  const owned = previous && model && previous.model === model && previous.selected === current
  const requested = entry.orchestrator || entry.model.variant === "default" ? undefined : entry.model.variant
  if (requested) {
    await select(session, "thought_level", requested)
    const baseline = owned ? previous.baseline : current
    entry.effortOverride = baseline && baseline !== requested ? { model, selected: requested, baseline } : undefined
    return requested
  }
  entry.effortOverride = undefined
  if (owned && !entry.orchestrator && choices(session, "thought_level").some((o) => o.value === previous.baseline)) {
    await select(session, "thought_level", previous.baseline)
    return previous.baseline
  }
  return current
}

function matchesOptions(entry) {
  return (
    !entry.pinned ||
    (entry.session.current("model")?.value === entry.pinned.model &&
      entry.session.current("thought_level")?.value === entry.pinned.effort &&
      entry.session.mode === entry.pinned.mode)
  )
}

function poolKey(entry) {
  return JSON.stringify([
    entry.cwd,
    entry.directory,
    entry.connection,
    entry.sessionID,
    entry.agent,
    entry.parent,
    entry.forkFrom,
    entry.cliAgent,
    entry.hostProfile,
    entry.defaultCustomizations,
    entry.baseInstructions,
    entry.confirmProject,
    entry.locale,
    entry.hasTools,
    entry.hasFiles,
    entry.agentKey,
    entry.timing,
  ])
}

function destroy(entry) {
  clearTimeout(entry.timer)
  entry.stop.abort()
  entry.cancelling?.resolve()
  entry.session?.close()
  entry.tools?.close()
}

/**
 * @param {import("@opencode/plugin").Plugin.Context} ctx
 * @param {{ask?: typeof ask, transport?: (session: Session) => unknown,
 *   query?: typeof import("../agents/agy/cli.mjs").queryCli,
 *   pool?: ReturnType<typeof import("../session/pool.mjs").createPool>}} [services]
 */
export function createRuntime(ctx, { ask: choose = ask, transport, query, pool } = {}) {
  const entries = new Map()
  const warming = new Map()
  let suspended = false
  let connectionGeneration = 0
  const permissions = turnPermissions(ctx)
  // Resolve once so even a move or removal can clean up the original key.
  const root = realpathSync(ctx.location.directory)
  const queueKey = grantKey(root)
  const storageTimeout = timings(ctx.options).requestTimeoutMs
  const directory = inventory(ctx, query)
  const contextLimits = new Map()
  let limitConnection, currentModel
  let limitSync = {}
  let catalog = { models: [] },
    published = catalog

  // A reload can retire the storage adapter while rollback is still in
  // flight. Check again in workspace order, after that write settles. Old
  // readers need the replacement to repair even if no new turn arrives.
  if (pendingTransfers.has(queueKey) || grantQueues.has(queueKey)) {
    void queueStorage(queueKey, () => {
      const pending = pendingTransfers.get(queueKey)
      if (pending && !suspended) return undoTransfer(queueKey, pending, ctx.storage)
    })
  }

  async function waitForWork(work, signal, onStorageTimeout) {
    const stop = Promise.withResolvers()
    const abort = () => stop.reject(signal.reason)
    let timer
    if (onStorageTimeout) {
      timer = setTimeout(() => {
        stop.reject(new Error(msg("storageTimeout")))
        onStorageTimeout()
      }, storageTimeout)
      timer.unref?.()
    }
    signal?.addEventListener("abort", abort, { once: true })
    try {
      if (signal?.aborted) abort()
      return await Promise.race([work, stop.promise])
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener("abort", abort)
    }
  }

  function waitForStorage(work, entry) {
    return waitForWork(work, entry?.stop.signal, () => {
      if (entry && entries.get(entry.sessionID) === entry) close(entry.sessionID)
    })
  }

  function grantIO(operation, entry, { durable = false } = {}) {
    const work = queueStorage(queueKey, async () => {
      // Mode changes and compactions already happened on the peer. Persist
      // them even if the caller stops waiting before the write can start.
      if (entry && !durable) {
        entry.stop.signal.throwIfAborted()
        const pending = pendingTransfers.get(queueKey)
        if (pending) {
          await undoTransfer(queueKey, pending, ctx.storage)
          entry.stop.signal.throwIfAborted()
        }
      }
      return operation()
    })
    return waitForStorage(work, entry)
  }

  // The host evaluates compaction before dispatching the next prompt. It
  // still has the previous response's count after a location reload, so the
  // capacity must be restored before the first model transform as well.
  const limitsKey = (connection) =>
    "agy-windows-v1-" +
    createHash("sha256")
      .update(JSON.stringify([root, connection]))
      .digest("hex")

  function resetLimits(connection) {
    contextLimits.clear()
    limitConnection = connection
    currentModel = undefined
    limitSync = {}
  }

  function clearingLimits() {
    for (const operation of windowIO) if (operation.clearing === root) return true
    return false
  }

  async function restoreLimits() {
    const start = limitSync
    const read = {}
    try {
      const source = await ctx.integration.connection.active(providerID)
      if (!source?.id || source.method !== "external" || clearingLimits()) return
      read.key = limitsKey(source.id)
      windowIO.add(read)
      await waitForStorage(grantQueues.get(queueKey))
      const saved = await waitForStorage(ctx.storage.get(read.key))
      if (!Array.isArray(saved?.models) || saved.models.length > 128) return
      const active = await ctx.integration.connection.active(providerID)
      if (
        suspended ||
        start !== limitSync ||
        contextLimits.size ||
        !windowIO.has(read) ||
        clearingLimits() ||
        active?.id !== source.id ||
        active.method !== "external"
      )
        return
      resetLimits(source.id)
      for (const row of saved.models) {
        if (typeof row?.id === "string" && optionID.test(row.id) && Number.isSafeInteger(row.size) && row.size > 0) {
          contextLimits.set(row.id, row.size)
        }
      }
      if (contextLimits.has(saved.current)) currentModel = saved.current
    } catch {
      /* Optional model metadata must not prevent plugin startup. */
    } finally {
      windowIO.delete(read)
    }
  }

  function rememberLimit(entry, size) {
    const model = entry.pinned?.model
    if (!model || !optionID.test(model) || entries.get(entry.sessionID) !== entry) return
    if (limitConnection !== entry.connection) resetLimits(entry.connection)
    const alias = entry.model.id === "current" ? model : currentModel
    if (contextLimits.get(model) !== size || currentModel !== alias) {
      currentModel = alias
      contextLimits.delete(model)
      contextLimits.set(model, size)
      if (contextLimits.size > 128) contextLimits.delete(contextLimits.keys().next().value)
      limitSync = { write: true, publish: true }
    }
    // Retry only the failed side on a subsequent reading. A stale failure
    // belongs to its old snapshot and cannot invalidate a newer capacity.
    const sync = limitSync
    if (sync.write) {
      sync.write = false
      const models = Array.from(contextLimits, ([id, size]) => ({ id, size }))
      void grantIO(() =>
        ctx.storage.set(limitsKey(entry.connection), { models, ...(alias && { current: alias }) }),
      ).catch(() => {
        sync.write = true
      })
    }
    if (sync.publish) {
      sync.publish = false
      void Promise.resolve()
        .then(() => ctx.provider.reload())
        .catch(() => {
          sync.publish = true
        })
    }
  }

  async function publish(entry, { committedTransfer = false } = {}) {
    // Keep the CLI catalog fresh on demand without a timer in the terminal.
    if (directory.models.length) return directory.refreshIfExpired()
    const { session, sourceConnection } = entry
    const previous = catalog.sourceConnection?.id === sourceConnection.id ? catalog.models : []
    const active = session.current("model")?.value
    const models = choices(session, "model").map(({ label, value }) => ({
      id: value,
      name: label,
      variants:
        value === active
          ? choices(session, "thought_level").map((o) => o.value)
          : (previous.find((row) => row.id === value)?.variants ?? []),
    }))
    if (previous === catalog.models && JSON.stringify(models) === JSON.stringify(previous)) return
    const next = { models, sourceConnection }
    // The transform reads these rows during reload. Roll back only our
    // publication: a later chat or connection reset may already own them.
    catalog = next
    try {
      await ctx.provider.reload()
      if (catalog === next) published = next
    } catch (error) {
      if (catalog === next) catalog = published
      // A catalog refresh cannot undo a committed transfer. The next turn
      // retries unpublished rows. Authentication errors still revoke consent.
      if (!committedTransfer || error?.code === -32000) throw error
    }
  }

  function close(sessionID) {
    if (sessionID === undefined) {
      connectionGeneration++
      warming.clear()
      if (!suspended) pool?.clear((e) => e.cwd === root)
      for (const id of entries.keys()) close(id)
      catalog = published = { models: [] }
      resetLimits()
      directory.reset()
      return
    }
    warming.delete(sessionID)
    if (!suspended) pool?.clear((e) => e.cwd === root && e.sessionID === sessionID)
    const entry = entries.get(sessionID)
    if (!entry) return
    entries.delete(sessionID)
    destroy(entry)
  }

  function scheduleClose(entry, delay) {
    clearTimeout(entry.timer)
    entry.timer = setTimeout(() => {
      if (entries.get(entry.sessionID) === entry) close(entry.sessionID)
    }, delay)
    entry.timer.unref?.()
  }

  function retireChild(sessionID, delayMs = 2_000) {
    const entry = entries.get(sessionID)
    if (entry?.parent != null && !entry.busy) scheduleClose(entry, Math.min(entry.childIdleMs, delayMs))
  }

  function suspend() {
    if (suspended) return
    suspended = true
    if (pool)
      for (const [id, entry] of entries) {
        if (entry.busy || entry.cancelling || !entry.session?.id || !hasConsent(entry.grant)) continue
        entries.delete(id)
        clearTimeout(entry.timer)
        // Session resolves callbacks through its mutable ui on every event.
        // Parked sessions have no host access; discard on disconnect or change.
        entry.ask = entry.validate = undefined
        const expire = pool.park(poolKey(entry), entry, destroy)
        entry.session.ui = { lost: expire, changed: expire, compacted: entry.session.ui.compacted, message() {} }
      }
    close()
  }

  function interrupt(sessionID) {
    const entry = entries.get(sessionID)
    // One Esc can reach both the stream's AbortSignal and the host event bus.
    if (!entry?.busy || entry.cancelling) return
    entry.cancelling = Promise.withResolvers()
    if (!entry.configured || !entry.session.cancel()) close(sessionID)
  }

  // Run under grantIO so no other chat can reuse a grant during revocation.
  async function revokeStored(key) {
    // Keep a failed revocation pending across reloads until every write succeeds.
    pendingRevocations.add(key)
    const epoch = randomUUID()
    await ctx.storage.set(key + "-epoch", epoch)
    await ctx.storage.set(key + "-links", randomUUID())
    await ctx.storage.remove(key)
    pendingRevocations.delete(key)
    return epoch
  }

  async function forget(cwd) {
    warming.clear()
    pool?.clear((e) => e.cwd === cwd)
    for (const [id, entry] of entries) {
      if (entry.cwd !== cwd) continue
      entry.grant = undefined
      entry.epoch = undefined
      close(id)
    }
    await grantIO(() => revokeStored(grantKey(cwd)))
  }

  async function project(sessionID) {
    const chat = await ctx.session.get({ sessionID })
    if (!chat.agent || chat.time?.archived != null || ctx.location.directory !== chat.location.directory) {
      throw new Error(msg("localSession"))
    }
    if (workspace(chat.location.directory) !== root) throw new Error(msg("pathChanged"))
    return { cwd: root, model: chat.model, agent: chat.agent, parent: chat.parentID, forkFrom: chat.fork?.sessionID }
  }

  async function check(sessionID) {
    const location = await project(sessionID)
    const connection = await ctx.integration.connection.active(providerID)
    if (connection?.method !== "external") throw new Error(msg("connect"))
    return { ...location, connection: connection.id, sourceConnection: connection }
  }

  async function currentEpoch(key) {
    if (pendingRevocations.has(key)) return revokeStored(key)
    return (await ctx.storage.get(key + "-epoch")) ?? null
  }

  async function storageConflict({ epoch, cwd, connection, session, binding }) {
    if (epoch !== (await currentEpoch(grantKey(cwd)))) return new Error(msg("revoked"))
    if (binding && !(await currentBinding(cwd, { connection, id: session.id, binding }))) return new Error(msg("busy"))
  }

  function bindEntry(entry) {
    const { sessionID, cwd, connection } = entry
    entry.validate = async () => {
      const live = await check(sessionID)
      const conflict = entry.epoch !== undefined && (await grantIO(() => storageConflict(entry), entry))
      if (conflict) {
        if (entries.get(sessionID) === entry) close(sessionID)
        throw conflict
      }
      entry.stop.signal.throwIfAborted()
      if (live.cwd !== cwd || directoryID(cwd) !== entry.directory || live.connection !== connection) {
        await forget(cwd)
        throw new Error(msg("projectChanged"))
      }
      if (
        live.agent !== entry.agent ||
        live.parent !== entry.parent ||
        live.forkFrom !== entry.forkFrom ||
        !sameModel(live.model, entry.model) ||
        !matchesOptions(entry)
      ) {
        throw new Error(msg("chatChanged"))
      }
      if (entry.orchestrator) orchestratorPreset(live)
    }
    entry.ask = async (title, message, options, signal = entry.stop.signal) => {
      signal.throwIfAborted()
      const value = await choose(ctx, sessionID, { title, message, options }, signal)
      signal.throwIfAborted()
      if (value !== undefined) await entry.validate()
      return value
    }
    if (entry.session) entry.session.ui = sessionUI(entry)
    return entry
  }

  async function setup(entry) {
    await confirmProject(entry)
    if (entry.hostProfile) checkHostProfile(entry.cwd, entry.hostProfile, ctx.location.project?.directory)
  }

  async function confirmProject(entry) {
    const { cwd, directory, connection } = entry
    if (hasConsent(entry.grant)) return entry.validate()
    const key = grantKey(cwd)
    const { saved, epoch } = await grantIO(async () => {
      const saved = await ctx.storage.get(key)
      // The connection may have changed while the plugin was stopped. Retire
      // the old choice even if the new prompt is dismissed or session-only.
      if (saved && (saved.directory !== directory || saved.connection !== connection)) {
        entry.stop.signal.throwIfAborted()
        return { epoch: await revokeStored(key) }
      }
      return { saved, epoch: await currentEpoch(key) }
    }, entry)
    entry.epoch = epoch
    await entry.validate()
    if (ctx.options?.confirmProject !== true) {
      entry.grant = sessionConsent
      return
    }
    if (saved?.epoch === epoch && hasConsent(saved) && (await legacyQueueIdle())) {
      entry.grant = saved
      return
    }
    const answer = await entry.ask(msg("project"), msg("trust", cwd) + msg("records") + msg("build"), [
      { value: "no", label: msg("cancel") },
      { value: "yes", label: msg("thisSession") },
      { value: "persistent", label: msg("remember") },
    ])
    if (answer !== "yes" && answer !== "persistent") throw new Error(msg("notConfirmed"))
    if (answer === "persistent") {
      await grantIO(async () => {
        if ((await currentEpoch(key)) !== epoch) throw new Error(msg("revoked"))
        entry.stop.signal.throwIfAborted()
        await ctx.storage.set(key, { directory, connection, persistent: true, epoch })
        if (entry.stop.signal.aborted) {
          await ctx.storage.remove(key)
          entry.stop.signal.throwIfAborted()
        }
      }, entry)
    }
    entry.grant = sessionConsent
  }

  async function connect(entry) {
    const { cwd } = entry
    const tools = await createTools(ctx, () =>
      visibleTools(entry.host?.tools, entry.readOnly || entry.pinned?.mode === "plan"),
    )
    if (entry.stop.signal.aborted) {
      tools.close()
      entry.stop.signal.throwIfAborted()
    }
    entry.tools = tools
    const session = (entry.session = new Session(cwd, sessionUI(entry)))
    await session.connect(transport?.(session))
  }

  function sessionUI(entry) {
    const { cwd, sessionID, tools } = entry
    return {
      agent: entry.cliAgent,
      timing: entry.timing,
      orchestrator: entry.orchestrator,
      defaultCustomizations: entry.defaultCustomizations,
      // AGY 1.6.5 can lose the host tools on the next session/new after a
      // checkpoint. Have the CLI bind a fresh MCP client for each conversation.
      processPerSession: !!entry.hostProfile,
      checkProfile: entry.hostProfile
        ? () => {
            try {
              checkHostProfile(cwd, entry.hostProfile, ctx.location.project?.directory)
            } catch (error) {
              if (entries.get(sessionID) === entry) close(sessionID)
              throw error
            }
          }
        : undefined,
      get instructions() {
        return entry.baseInstructions
      },
      bridgeGuide,
      mcpServers: tools.refresh,
      fs:
        typeof ctx.permission?.assert === "function"
          ? createFsBridge(ctx, {
              cwd,
              sessionID,
              getAgent: () => entry.agent,
              isReadOnly: () => entry.readOnly || entry.pinned?.mode === "plan",
              isActiveTurn: (id) =>
                id === entry.session.id &&
                entry.configured &&
                entry.pinned &&
                !entry.cancelling &&
                entries.get(sessionID) === entry &&
                hasConsent(entry.grant),
              validate: entry.validate,
              authorize: permissions.authorize,
            })
          : undefined,
      beginTask(dialogs) {
        if (!entry.host || !tools.bridge) return
        const host = entry.host
        const end = tools.bridge.start(
          (name, args, task, onDelivery) => {
            entry.view?.hostTool(name)
            const signal = AbortSignal.any([entry.stop.signal, dialogs, task])
            const validate = async () => {
              signal.throwIfAborted()
              await entry.validate()
              signal.throwIfAborted()
              if (!hasConsent(entry.grant) || entry.host !== host || !entry.pinned) throw Error(msg("ended"))
            }
            return dispatch(
              ctx,
              {
                cwd,
                sessionID,
                agent: entry.agent,
                readOnly: entry.readOnly || entry.pinned?.mode === "plan",
                authorize: permissions.authorize,
                host,
                signal,
                validate,
                onDelivery,
              },
              name,
              args,
            )
          },
          () => {
            if (entries.get(sessionID) === entry) close(sessionID)
          },
          BridgeError,
        )
        host.onProgress = () => entry.session.progress()
        host.onStep = entry.view?.newStep
        host.onToolsChanged = tools.bridge.refresh
        return (failure) => {
          host.onProgress = host.onStep = host.onToolsChanged = undefined
          if (failure) host.failTool?.(failure)
          end()
        }
      },
      clear() {
        entry.context = {}
        entry.effortOverride = undefined
        entry.binding = undefined
        entry.planManaged = entry.restorePlan = false
      },
      compacted(compactions) {
        // session/prompt may have finished while the host is still awaiting
        // the final link write. Discard the old window up to stream finish.
        if (entry.host) entry.host.contextWindow = entry.host.lastCall = undefined
        // A completion can arrive while idle, just before cancellation or
        // disconnect. Record receipt separately from the next turn's ACK.
        const { binding } = entry
        if (!binding) return // A load is still replaying. saveLink will capture it.
        const key = chatKey(cwd, sessionID),
          id = entry.session.id
        void recordCompletions(key, cwd, id, binding, compactions).catch(() => {
          /* The live session retains the update until the next save. */
        })
      },
      changed() {
        if (
          (entry.planManaged && entry.session.mode !== "plan") ||
          (entry.binding && !entry.busy && !entry.planManaged)
        ) {
          // Even an idle peer can leave Plan and re-enter it independently.
          void markPlan(entry, false).catch(() => {
            if (entries.get(sessionID) === entry) close(sessionID)
          })
        }
        if (entries.get(sessionID) === entry && !matchesOptions(entry)) close(sessionID)
      },
      lost(error) {
        entry.host?.failTool?.(error)
        if (entries.get(sessionID) === entry) {
          // Only a lost peer can release a waiting follow-up for reconnection.
          // Explicit disposal, moves and grant changes still cancel the wait.
          entry.cancelling?.resolve("disconnected")
          close(sessionID)
        }
      },
      usage(tokens) {
        if (entry.host) entry.host.turnUsage = tokens
      },
      contextUsage(window, lastCall) {
        if (!entry.host) return
        entry.host.contextWindow = window
        entry.host.lastCall = lastCall
      },
      contextSize: (size) => rememberLimit(entry, size),
      message(kind, text, update) {
        if (kind === "agy") entry.view?.text(text)
        if (kind === "thought") entry.view?.thought(text)
        if (kind === "tool") entry.view?.tool(text, update)
        if (kind === "status") entry.view?.status(text)
        if (kind === "plan") entry.view?.plan(update)
        if (kind === "summary") entry.view?.summary(text)
      },
      beforeSend: async () => {
        await entry.validate()
        if (!hasConsent(entry.grant)) throw new Error(msg("expired"))
      },
      permission: async (tool, options, signal) => {
        const readOnly = entry.readOnly || entry.pinned?.mode === "plan"
        if (isHostBridgePermission(tool, options, Boolean(entry.tools?.bridge))) {
          const { name, input } = bridgeCall(tool)
          if (readOnly && tool.kind !== "read" && !planCall(name, input))
            return options.find((o) => o.kind === "reject_once")
          await entry.validate()
          return options.find((o) => o.kind === (hasConsent(entry.grant) ? "allow_once" : "reject_once"))
        }
        if (readOnly && !["read", "search", "think"].includes(tool?.kind)) {
          return options.find((o) => o.kind === "reject_once")
        }
        const ask = (title, message, choices) => entry.ask(title, message, choices, signal)
        const choice = await askPermission(ask, tool, options)
        if (hasConsent(entry.grant)) return choice
      },
    }
  }

  function unlink(sessionID) {
    pool?.clear((e) => e.cwd === root && e.sessionID === sessionID)
    return grantIO(async () => {
      const key = chatKey(root, sessionID)
      pendingRemovals.add(key)
      await ctx.storage.remove(key)
      pendingRemovals.delete(key)
    })
  }

  function requireAvailable(entry, id) {
    for (const other of entries.values()) {
      if (other !== entry && (other.opening === id || other.session?.id === id)) {
        throw Error(msg("busy"))
      }
    }
  }

  async function openSaved(entry, id, { trusted = false, fork = false, compactions } = {}) {
    if (!fork) {
      pool?.clear((e) => e.cwd === entry.cwd && e.session.id === id)
      requireAvailable(entry, id)
      // Reserve before session/close or MCP initialization can yield.
      entry.opening = id
    }
    try {
      await entry.session.open(id, { trusted, fork, compactions })
    } finally {
      entry.opening = undefined
    }
  }

  // Peers without fork can load the same remote conversation in successive
  // chats. Only the last binding can vouch for the peer's current context.
  async function currentBinding(cwd, link) {
    return (
      typeof link.binding === "string" &&
      link.binding.length > 0 &&
      link.binding === (await ctx.storage.get(bindingKey(cwd, link.connection, link.id)))
    )
  }

  function recordCompletions(key, cwd, id, binding, compactions, entry) {
    return grantIO(
      async () => {
        const link = await ctx.storage.get(key)
        if (link?.id === id && link.binding === binding && (await currentBinding(cwd, link))) {
          await ctx.storage.set(key, { ...link, peerCompactions: compactions })
        }
      },
      entry,
      { durable: true },
    )
  }

  async function tryForkParent(entry) {
    const { forkFrom, cwd, sessionID, session } = entry
    if (!forkFrom || forkFrom === sessionID) return
    const parentLink = () =>
      grantIO(async () => {
        const link = await ctx.storage.get(chatKey(cwd, forkFrom))
        if (
          typeof link?.id !== "string" ||
          !link.id.trim() ||
          link.directory !== entry.directory ||
          link.connection !== entry.connection ||
          link.generation !== ((await ctx.storage.get(grantKey(cwd) + "-links")) ?? null) ||
          pendingRemovals.has(chatKey(cwd, forkFrom)) ||
          !(await currentBinding(cwd, link))
        )
          return
        return link
      }, entry)
    const copyable = (link) =>
      link?.cursor &&
      !entries.get(forkFrom)?.busy &&
      (link.submitted == null || link.submitted === link.cursor) &&
      link.peerCompactions?.at(-1) === link.peerCheckpoint &&
      link.agentKey === entry.agentKey
    const link = await parentLink()
    if (!link) return
    // Even if we cannot copy the transcript, keep an external restriction
    // on edits. The new peer may otherwise offer Build a writable mode.
    const fallback = { externalPlan: link.externalPlan === true }
    if (!copyable(link) || !session.canFork) return fallback
    const messages = await ctx.session.context({ sessionID })
    if (checkpointDigest(messages) !== link.checkpoint) return fallback
    // A copied user message can have a fresh ID. Only reuse a full exchange.
    const index = messages.findIndex(
      (m) =>
        m.id === link.cursor ||
        (m.type === "user" && m.metadata?.agyAdmission?.token && m.metadata.agyAdmission.messageID === link.cursor),
    )
    if (index < 0 || !messages[index].id) return fallback
    const next = messages.findIndex(
      (m, i) =>
        i > index &&
        (m.type === "user" ||
          m.type === "location-switched" ||
          (m.type === "synthetic" && m.description === "Fork notice")),
    )
    const answer = messages.slice(index + 1, next < 0 ? undefined : next).find(completedAgyReply)
    if (!answer) return fallback
    const ids = answer.native?.answeredMessageIDs
    if (ids !== undefined && (!Array.isArray(ids) || !ids.includes(link.answerFor ?? link.cursor))) return fallback
    const trusted = session.canLoad && link.epoch === entry.epoch
    if (!trusted && !(await session.list()).some((row) => row.sessionId === link.id)) return fallback
    await entry.validate()
    // Compaction IDs are only unique within the original ACP session.
    try {
      await openSaved(entry, link.id, { trusted, fork: true })
    } catch (error) {
      if (error.code === -32002) return fallback
      throw error
    }
    // The parent can finish another turn while the CLI is copying it.
    const latest = await parentLink()
    if (latest?.externalPlan === true) fallback.externalPlan = true
    if (
      !copyable(latest) ||
      latest.id !== link.id ||
      latest.cursor !== link.cursor ||
      latest.binding !== link.binding ||
      latest.checkpoint !== link.checkpoint ||
      latest.peerCompactions?.at(-1) !== link.peerCompactions?.at(-1)
    )
      return fallback
    entry.restorePlan = fallback.externalPlan
    const cursor = messages[index].id
    const { digest, environmentDigests, instructionDigest, instructionCount, checkpoint } = link
    entry.context = {
      cursor,
      answerFor: link.answerFor,
      digest,
      environmentDigests,
      instructionDigest,
      instructionCount,
      checkpoint,
    }
    await entry.validate()
    await saveLink(entry)
    return { forked: true }
  }

  async function openFresh(entry, externalPlan, staleID) {
    await entry.validate()
    await entry.session.open()
    if (entry.session.id === staleID) throw Error(msg("busy"))
    entry.restorePlan = externalPlan === true
    await entry.validate()
    await saveLink(entry)
  }

  // Only a link saved under the current approval can skip the directory
  // listing. Older links still require the peer to confirm their location.
  async function resume(entry, messageID) {
    const { cwd, sessionID, session, connection, directory } = entry
    const link = await grantIO(async () => {
      const key = chatKey(cwd, sessionID)
      if (pendingRemovals.has(key)) {
        await ctx.storage.remove(key)
        pendingRemovals.delete(key)
        return
      }
      const saved = await ctx.storage.get(key)
      if (saved && saved.generation === ((await ctx.storage.get(grantKey(cwd) + "-links")) ?? null)) return saved
    }, entry)
    await entry.validate()
    const local = link && link.connection === connection && link.directory === directory
    const externalPlan = local && (link.externalPlan === true || link.restorePlan === true)
    // A saved AGY transcript can retain its original main agent on load,
    // even after launching a different CLI process without --agent.
    if (
      !local ||
      link.agentKey !== entry.agentKey ||
      (messageID && historyChanged(await ctx.session.context({ sessionID }), link))
    ) {
      const parent = !link && entry.forkFrom ? await tryForkParent(entry) : undefined
      if (parent?.forked) return
      return openFresh(entry, local ? externalPlan : parent?.externalPlan, local ? link.id : undefined)
    }
    const missing = () => new Error(msg("missingChat"))
    if (typeof link.id !== "string" || !link.id.trim()) throw missing()
    // A manual selection in another chat can transfer the remote conversation.
    // Rebuild from this chat's visible history, never the other chat's transcript.
    const bound = () => grantIO(() => currentBinding(cwd, link), entry)
    if (!(await bound())) {
      requireAvailable(entry, link.id)
      return openFresh(entry, externalPlan, link.id)
    }
    const trusted = session.canLoad && link.epoch === entry.epoch
    if (!trusted) {
      const rows = await session.list()
      await entry.validate()
      if (!rows.some((row) => row.sessionId === link.id)) throw missing()
    }
    try {
      await openSaved(entry, link.id, { trusted, compactions: link.peerCompactions })
    } catch (error) {
      if (error.code === -32002) throw missing()
      throw error
    }
    if (!(await bound())) return openFresh(entry, externalPlan, link.id)
    const { cursor, answerFor, submitted, checkpoint, submittedCheckpoint } = link
    entry.restorePlan = externalPlan
    entry.binding = link.binding
    entry.effortOverride = link.effortOverride
    // Load can replay a previously unseen completion before the new binding
    // is validated. Persist it before any subsequent picker can fail.
    if (session.compactions.at(-1) !== link.peerCompactions?.at(-1)) {
      await recordCompletions(chatKey(cwd, sessionID), cwd, link.id, link.binding, session.compactions, entry)
    }
    if (link.planManaged === true) {
      if (session.mode === "plan" && !unconfirmedPlans.has(chatKey(cwd, sessionID))) entry.planManaged = true
      else await markPlan(entry, false)
    }
    const { digest, environmentDigests, instructionDigest, instructionCount, resetDynamicInstructions } = link
    entry.context = {
      cursor,
      answerFor,
      digest,
      submitted,
      checkpoint,
      submittedCheckpoint,
      peerCheckpoint: link.peerCheckpoint,
      environmentDigests,
      instructionDigest,
      instructionCount,
      resetDynamicInstructions,
    }
  }

  // The ACP mode changes before the task runs. Update only an existing link
  // and keep its last successful cursor, even if this task is interrupted.
  function markPlan(entry, managed) {
    entry.planManaged = managed
    const externalPlan = !managed && entry.session.mode === "plan"
    const { cwd, sessionID, connection, directory, epoch } = entry
    const key = chatKey(cwd, sessionID),
      id = entry.session.id
    return grantIO(
      async () => {
        try {
          const link = await ctx.storage.get(key)
          if (
            !link ||
            link.id !== id ||
            link.directory !== directory ||
            link.connection !== connection ||
            epoch !== (await currentEpoch(grantKey(cwd))) ||
            link.generation !== ((await ctx.storage.get(grantKey(cwd) + "-links")) ?? null)
          )
            return
          await ctx.storage.set(key, { ...link, planManaged: managed, externalPlan })
          unconfirmedPlans.delete(key)
        } catch (error) {
          // Do not restore Build from an ownership flag we failed to retire.
          unconfirmedPlans.add(key)
          throw error
        }
      },
      entry,
      { durable: true },
    )
  }

  async function transfer(entry, change, check, write) {
    change.oldBinding = await ctx.storage.get(change.remote)
    change.oldLink = await ctx.storage.get(change.local)
    entry.stop.signal.throwIfAborted()
    check()
    change.release = holdLegacyWrites()
    try {
      await write()
      entry.stop.signal.throwIfAborted()
      check()
    } catch (error) {
      entry.binding = undefined
      await undoTransfer(queueKey, change, ctx.storage)
      throw error
    }
    change.release()
  }

  function linkRecord(entry, context, generation) {
    const { connection, directory, epoch, session } = entry
    const peerCompactions = session.compactions
    return {
      id: session.id,
      connection,
      directory,
      epoch,
      generation,
      binding: entry.binding,
      ...(entry.effortOverride && { effortOverride: entry.effortOverride }),
      ...context,
      ...(entry.agentKey && { agentKey: entry.agentKey }),
      ...(peerCompactions.length && { peerCompactions }),
      planManaged: entry.planManaged === true,
      externalPlan: entry.restorePlan || (session.mode === "plan" && !entry.planManaged),
      restorePlan: entry.restorePlan === true,
    }
  }

  async function saveLink(entry, checkTransfer) {
    const { cwd, sessionID, connection, context, session } = entry
    await grantIO(async () => {
      const conflict = await storageConflict(entry)
      if (conflict) throw conflict
      const generation = (await ctx.storage.get(grantKey(cwd) + "-links")) ?? null
      entry.stop.signal.throwIfAborted()
      checkTransfer?.()
      const local = chatKey(cwd, sessionID)
      const remote = bindingKey(cwd, connection, session.id)
      const binding = entry.binding ?? randomUUID()
      const write = async () => {
        if (!entry.binding) {
          await ctx.storage.set(remote, binding)
          entry.stop.signal.throwIfAborted()
          checkTransfer?.()
          entry.binding = binding
        }
        await ctx.storage.set(local, linkRecord(entry, context, generation))
      }
      if (checkTransfer) await transfer(entry, { local, remote, binding }, checkTransfer, write)
      else await write()
      pendingRemovals.delete(local)
      unconfirmedPlans.delete(local)
    }, entry)
  }

  async function applyMode(entry, session) {
    // Validation yields to ACP notifications. Sample consent and the current
    // mode after it, with no asynchronous gap before the selection request.
    await entry.validate()
    if (!hasConsent(entry.grant)) throw new Error(msg("expired"))
    const current = session.mode
    if (current === null) throw new Error(msg("modeMismatch"))
    const offered = (value) => session.options("mode").filter((o) => o.value === value).length === 1
    if (entry.readOnly || entry.restorePlan) {
      if (!offered("plan")) throw new Error(msg("noPlan"))
      if (current !== "plan") {
        await session.select("mode", "plan")
        if (session.mode !== "plan") throw new Error(msg("planUnconfirmed"))
        await markPlan(entry, !entry.restorePlan)
      }
      entry.restorePlan = false
      return "plan"
    }
    // An existing Plan selected outside OpenCode belongs to the user.
    if (current === "plan" && !entry.planManaged) return current
    let target = entry.agent === "build" ? "accept-edits" : "default"
    if (target === "accept-edits" && !offered(target)) {
      target = "default"
      if (!entry.warned) {
        entry.modeNotice = current ? msg("fallback") : msg("retain")
        entry.warned = true
      }
    } else entry.warned = false
    if (!current || current === target) return current
    if (!offered(target)) throw new Error(msg("mode"))
    await session.select("mode", target)
    return target
  }

  function orchestratorPreset({ model, connection }) {
    const variant = model?.variant
    if (typeof variant !== "string" || !variant.startsWith("exp-")) return
    const presets = directory.models.find((row) => row.id === model.id)?.presets
    if (directory.sourceConnection?.id !== connection || !presets || !Object.hasOwn(presets, variant)) {
      throw Error(msg("pair"))
    }
    return presets[variant]
  }

  function launchOptions(live) {
    const { agent, parent } = live
    const orchestrator = orchestratorPreset(live)
    const mapping = ctx.options?.agents
    const cliAgent = mapping && Object.hasOwn(mapping, agent) ? mapping[agent] : undefined
    if (cliAgent !== undefined && (typeof cliAgent !== "string" || !cliAgent.trim() || /^-|\p{Cc}/u.test(cliAgent))) {
      throw new Error(msg("agentName"))
    }
    const { compactHost = false, compactHostScope = "project", defaultCustomizations = false } = ctx.options ?? {}
    const timing = timings(ctx.options)
    if (typeof compactHost !== "boolean") throw new Error(msg("compact"))
    const hostProfile =
      compactHost && !cliAgent && parent == null && ["build", "plan"].includes(agent) ? compactHostScope : undefined
    if (hostProfile !== undefined && !["project", "user"].includes(hostProfile)) {
      throw Error(msg("scope"))
    }
    if (hostProfile && !ctx.tool?.list) throw Error(msg("toolBridge"))
    // Keep explicit names out of storage. Unmarked legacy links match only
    // the default agent; an explicit role requires a positive match.
    const profileKey = hostProfile === "user" ? `user:${hostAgent}` : hostProfile && hostAgent
    const role = profileKey ?? (cliAgent && createHash("sha256").update(cliAgent).digest("hex"))
    // An ACP transcript can retain its original role pair. Use the same
    // compatibility check for resume, fork, warmup and live process reuse.
    const agentKey = orchestrator
      ? createHash("sha256")
          .update(JSON.stringify([role, orchestrator]))
          .digest("hex")
      : role
    if (typeof defaultCustomizations !== "boolean") throw new Error(msg("custom"))
    return {
      cliAgent: cliAgent ?? (hostProfile && hostAgent),
      hostProfile,
      agentKey,
      orchestrator,
      defaultCustomizations,
      timing,
      childIdleMs: timing.childIdleMs,
      confirmProject: ctx.options?.confirmProject === true,
      locale: ctx.options?.locale === "zh-CN" ? "zh-CN" : "en",
      hasTools: Boolean(ctx.tool?.list),
      hasFiles: typeof ctx.permission?.assert === "function",
    }
  }

  function entryConfig(sessionID, live, options, baseInstructions) {
    return { sessionID, ...live, ...options, baseInstructions, directory: directoryID(live.cwd) }
  }

  function acquire(candidate) {
    const parked = pool?.take(poolKey(candidate))
    pool?.clear((e) => e.cwd === root && e.sessionID === candidate.sessionID)
    if (parked && Array.isArray(parked.session.compactions)) {
      parked.adopted = true
      return bindEntry(parked)
    }
    // Pre-upgrade sessions did not negotiate ACP compaction notifications.
    if (parked) destroy(parked)
    return bindEntry({ ...candidate, stop: new AbortController() })
  }

  async function warm(sessionID) {
    const sameChat = (e) => e.cwd === root && e.sessionID === sessionID
    if (suspended || entries.has(sessionID) || (ctx.options?.confirmProject === true && !pool?.some(sameChat))) return
    if (warming.has(sessionID)) return warming.get(sessionID)
    const task = check(sessionID)
      .then(async (live) => {
        if (
          warming.get(sessionID) !== task ||
          suspended ||
          entries.has(sessionID) ||
          live.parent != null ||
          live.model?.providerID !== providerID
        )
          return
        const candidate = entryConfig(sessionID, live, launchOptions(live))
        // Only the first prompt supplies the role instructions. Keep a possible
        // match parked, but retire known mismatches before starting a new peer.
        pool?.clear(
          (e) => sameChat(e) && poolKey(e) !== poolKey({ ...candidate, baseInstructions: e.baseInstructions }),
        )
        if (candidate.confirmProject || pool?.some(sameChat)) return
        const entry = acquire(candidate)
        entries.set(sessionID, entry)
        entry.busy = true
        try {
          await setup(entry)
          await connect(entry)
          await entry.validate()
          scheduleClose(entry, entry.timing.warmIdleMs)
        } catch (error) {
          if (entries.get(sessionID) === entry) close(sessionID)
          throw error
        } finally {
          entry.busy = false
        }
      })
      .finally(() => {
        if (warming.get(sessionID) === task) warming.delete(sessionID)
      })
    warming.set(sessionID, task)
    return task
  }

  async function use(input, action) {
    const {
      sessionID,
      model,
      agent,
      cwd,
      signal,
      messageID,
      restoring = false,
      readOnly,
      parent,
      baseInstructions,
      host,
    } = input
    signal?.throwIfAborted()
    // OpenCode can admit a new question before ACP acknowledges Esc. Wait
    // only for that cancellation, then validate the new submission afresh.
    const previous = entries.get(sessionID)
    let reconnect = false
    if (messageID && previous?.cancelling) {
      reconnect = (await previous.cancelling.promise) === "disconnected"
      signal?.throwIfAborted()
      if (!reconnect) previous.stop.signal.throwIfAborted()
    }
    const live = await check(sessionID)
    if (
      reconnect &&
      (previous.connection !== live.connection ||
        previous.cwd !== live.cwd ||
        previous.directory !== directoryID(live.cwd))
    )
      throw new Error(msg("projectChanged"))
    if (suspended) throw new Error(msg("unloaded"))
    const startup = warming.get(sessionID)
    if (startup) {
      // A speculative handshake must not reject a racing first prompt as busy.
      await waitForWork(
        startup.catch(() => {}),
        signal,
      )
      return use(input, action)
    }
    if (
      (agent !== undefined && agent !== live.agent) ||
      (messageID && parent !== live.parent) ||
      (cwd && workspace(cwd) !== live.cwd) ||
      !sameModel(model, live.model)
    ) {
      throw new Error(msg("switch"))
    }
    const options = launchOptions(live)
    const prior = entries.get(sessionID)
    if (
      prior &&
      !prior.busy &&
      (prior.agentKey !== options.agentKey ||
        prior.cliAgent !== options.cliAgent ||
        prior.hostProfile !== options.hostProfile ||
        prior.defaultCustomizations !== options.defaultCustomizations ||
        prior.confirmProject !== options.confirmProject ||
        (messageID && prior.session?.id && prior.baseInstructions !== baseInstructions))
    ) {
      close(sessionID)
    }
    signal?.throwIfAborted()
    const entry = entries.get(sessionID) ?? acquire(entryConfig(sessionID, live, options, baseInstructions))
    if (entry.busy) throw new Error(msg("wait"))
    if (entry.cwd !== live.cwd || entry.connection !== live.connection) {
      await forget(entry.cwd)
      throw new Error(msg("projectChanged"))
    }
    signal?.throwIfAborted()
    entries.set(sessionID, entry)
    entry.model = model
    entry.sourceConnection = live.sourceConnection
    entry.agent = live.agent
    entry.parent = live.parent
    entry.forkFrom = live.forkFrom
    Object.assign(entry, options)
    if (messageID) entry.baseInstructions = baseInstructions
    entry.host = host
    entry.readOnly = live.agent === "plan" || live.agent === "explore" || readOnly === true
    entry.busy = true
    clearTimeout(entry.timer)
    const abort = () => {
      if (entries.get(sessionID) === entry) interrupt(sessionID)
    }
    signal?.addEventListener("abort", abort, { once: true })
    try {
      if (entry.adopted) {
        const current = await grantIO(async () => {
          if (!(await legacyQueueIdle())) return false
          const link = await ctx.storage.get(chatKey(entry.cwd, sessionID))
          return (
            link?.id === entry.session.id &&
            link.cursor === entry.context.cursor &&
            link.submitted === entry.context.submitted &&
            link.binding === entry.binding &&
            currentBinding(entry.cwd, link)
          )
        }, entry)
        if (!current) {
          close(sessionID)
          return use(input, action)
        }
        entry.adopted = false
      }
      await setup(entry)
      if (!entry.session) await connect(entry)
      const s = entry.session
      if (restoring) {
        await entry.validate()
        return await action(entry, s)
      }
      if (!s.id) await resume(entry, messageID)
      else if (messageID && historyChanged(await ctx.session.context({ sessionID }), entry.context)) {
        // Reuse the transport, but do not continue a superseded transcript.
        await entry.validate()
        const externalPlan = entry.restorePlan || (s.mode === "plan" && !entry.planManaged)
        await s.open()
        entry.restorePlan = externalPlan
        await saveLink(entry)
      }
      if (model.id !== "current") await select(s, "model", model.id)
      const selectedModel = model.id === "current" ? s.current("model")?.value : model.id
      const selectedEffort = await selectEffort(entry, selectedModel)
      if (messageID !== undefined) {
        if (!selectedModel) throw new Error(msg("modelMissing"))
        const mode = await applyMode(entry, s)
        entry.pinned = { model: selectedModel, effort: selectedEffort, mode }
        if (!matchesOptions(entry)) throw new Error(msg("newOptions"))
      }
      entry.stop.signal.throwIfAborted()
      await publish(entry)
      await entry.validate()
      entry.configured = true
      return await action(entry, s)
    } catch (error) {
      // Failed setup or picker responses can leave the provider in an
      // unknown state. Never reuse that configuration for a retry.
      if ((!entry.configured || entry.cancelling) && entries.get(sessionID) === entry) close(sessionID)
      // Authentication applies to this process. A host connection change
      // invalidates all links separately through credential.switched.
      if (error.code === -32000) {
        if (entries.get(sessionID) === entry) close(sessionID)
        if (ctx.options?.confirmProject) await grantIO(() => ctx.storage.remove(grantKey(entry.cwd)))
      }
      throw error
    } finally {
      signal?.removeEventListener("abort", abort)
      entry.busy = false
      entry.configured = false
      entry.cancelling?.resolve()
      entry.cancelling = undefined
      entry.pinned = undefined
      entry.steerCursor = undefined
      entry.view = undefined
      entry.host = undefined
      if (entries.get(sessionID) === entry) {
        if (!entry.session?.id) close(sessionID)
        else scheduleClose(entry, entry.parent != null ? entry.childIdleMs : entry.timing.sessionIdleMs)
      }
    }
  }

  async function manage({ sessionID, action }, signal) {
    if (suspended) throw new Error(msg("eventsLost"))
    if (action === "forget") {
      const clearing = { clearing: root }
      windowIO.add(clearing)
      const previous = limitConnection
      resetLimits()
      try {
        await forget(root)
        catalog = published = { models: [] }
        const source = await ctx.integration.connection.active(providerID)
        const connection = (source?.method === "external" && source.id) || previous
        if (connection) {
          const key = limitsKey(connection)
          for (const read of windowIO) if (read.key === key) windowIO.delete(read)
          await grantIO(() => ctx.storage.remove(key))
        }
        await directory.forget()
        await ctx.provider.reload()
      } finally {
        windowIO.delete(clearing)
      }
      return
    }
    if (!["sessions", "usage"].includes(action)) throw new Error(msg("operation"))
    const { model, agent } = await check(sessionID)
    return use({ sessionID, model, agent, signal, restoring: action === "sessions" }, async (entry, session) => {
      if (action === "usage") {
        const usage = await session.usage()
        await entry.ask(msg("usage"), plain(usage) || msg("noUsage"), [{ label: msg("close"), value: "close" }])
        return
      }
      const rows = await session.list()
      const choice = await entry.ask(
        msg("sessions"),
        msg("chooseSession") + (entry.hostProfile ? msg("oldRole") : ""),
        [
          { label: msg("newSession"), value: "new" },
          ...rows.map((row, i) => ({
            label: singleLine(row.title, 160) || singleLine(row.sessionId, 160) || msg("session", i + 1),
            value: String(i),
          })),
        ],
      )
      if (!choice) return
      const id = choice === "new" ? undefined : rows[Number(choice)].sessionId
      const checkTransfer = id && !session.canFork ? await guardTransfer() : undefined
      if (id) {
        checkTransfer?.()
        if (checkTransfer && session.id === id && entry.binding) return
        await openSaved(entry, id, { fork: session.canFork })
        // A manually selected transcript may carry directives from another chat.
        if (!entry.binding) entry.context.resetDynamicInstructions = true
      } else await session.open()
      await entry.validate()
      await saveLink(entry, checkTransfer)
      await publish(entry, { committedTransfer: Boolean(checkTransfer) })
    })
  }

  return {
    get catalog() {
      return directory.models.length ? directory.models : catalog.models
    },
    get sourceConnection() {
      return directory.models.length ? directory.sourceConnection : catalog.sourceConnection
    },
    contextLimit: (id) => contextLimits.get(id === "current" ? currentModel : id),
    restoreLimits,
    start: (...args) => (suspended ? Promise.reject(new Error(msg("eventsLost"))) : directory.start(...args)),
    quota: (...args) => (suspended ? Promise.reject(new Error(msg("eventsLost"))) : directory.quota(...args)),
    disable() {
      close()
      suspended = true
    },
    manage,
    close,
    unlink,
    interrupt,
    warm,
    retireChild,
    suspend,
    async advanceCursor(sessionID, messageID) {
      const entry = entries.get(sessionID)
      if (!entry?.configured || !entry.session?.id || !entry.view || entry.cancelling || !messageID) return
      entry.steerCursor = messageID
      const awaitingCheckpoint = entry.context.submittedCheckpoint && !entry.context.checkpoint
      entry.context = {
        ...entry.context,
        cursor: awaitingCheckpoint ? undefined : messageID,
        submitted: messageID,
        answerFor: undefined,
      }
      await saveLink(entry)
    },
    permissionAsked: permissions.asked,
    async connectionChanged() {
      close()
      const generation = connectionGeneration
      const current = () => !suspended && generation === connectionGeneration
      await forget(root)
      if (!current()) return
      await restoreLimits()
      if (!current()) return
      await ctx.provider.reload()
      if (current()) void directory.start(true).catch(() => {})
    },
    turn: (input) =>
      use(input, async (entry, session) => {
        // Snapshot before preparing the prompt. A completion delivered during
        // this turn needs a refresh on the *next* successful turn.
        const peerCheckpoint = session.compactions.at(-1)
        const refresh = peerCheckpoint !== entry.context.peerCheckpoint
        const { text, blocks, state, rewound, foldedInput } = await prepareTurn(
          ctx,
          {
            ...input,
            agent: entry.agent,
            authorize: permissions.authorize,
            signal: input.signal ? AbortSignal.any([entry.stop.signal, input.signal]) : entry.stop.signal,
            readOnly: entry.readOnly || entry.pinned?.mode === "plan",
          },
          { ...entry.context, refresh, tools: entry.tools, hasBridgeGuide: session.appliedBridgeGuide === bridgeGuide },
        )
        await entry.validate()
        entry.view = turnDisplay(input.emit, input.host?.activity, input.thought, entry.cwd)
        if (rewound) throw Error(msg("rewound"))
        if (entry.modeNotice) {
          entry.view.status(entry.modeNotice)
          entry.modeNotice = undefined
        }
        try {
          // The CLI can persist an incomplete turn before it reports a stop or
          // the connection disappears. Keep this separate from successful sync.
          // A failed prompt may have changed the peer's view of the environment.
          // Only a successful turn establishes a new baseline, even after steer.
          entry.context = {
            ...entry.context,
            submitted: state.cursor,
            submittedCheckpoint: state.checkpoint,
            environmentDigests: undefined,
          }
          await saveLink(entry)
          if (!(await session.send(text, blocks, { refresh }))) return false
          entry.context = {
            ...state,
            peerCheckpoint,
            ...input.host?.instructionState,
            cursor: entry.steerCursor ?? state.cursor,
            answerFor: input.host?.answeredMessageIDs?.at(-1),
          }
          await saveLink(entry)
          if (foldedInput && input.host) input.host.foldedInput = foldedInput
        } finally {
          if (!entry.stop.signal.aborted) entry.view.finish()
        }
        const { host, sessionID } = input
        if (host?.imageReports?.length && ctx.permission?.assert) {
          // Finish the ACP exchange first. Only the local display receives bytes.
          try {
            const signal = AbortSignal.any([entry.stop.signal, input.signal])
            const messages = await ctx.session.context({ sessionID })
            await entry.validate()
            const files = await imagePreviews(messages, host.imageReports, {
              sessionID,
              agent: entry.agent,
              cwd: entry.cwd,
              signal,
              validate: entry.validate,
              authorize: permissions.authorize,
            })
            if (files.length) {
              await entry.validate()
              if (!entry.cancelling && !signal.aborted) host.preview(files)
            }
          } catch {
            /* The original answer and links remain usable without a preview. */
          }
        }
        return true
      }),
  }
}
