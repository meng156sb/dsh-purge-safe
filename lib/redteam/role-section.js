/**
 * 红队子会话的角色稿。
 *
 * 指挥派活时在任务第一行写 `redteamRole: <code>`。
 * 子会话领到这条用户消息时记下角色，组装系统提示词时把
 * `engagements/<靶标>/agents/<code>.md` 原样放进清洗稿和运行环境前提之间。
 * 没有这一行就不猜角色。
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isChildAgentContext, isRedteamSession } from '../identity.js'
import { redteamRoot, safeEngagementId } from './platform-config.js'

const ROLE_TAG = /^[ \t]*redteamRole:[ \t]*(recon|assess|vuln-scan|exploit|internal)[ \t]*$/im

const roleBySession = new Map()
// 模块级 Map,跨 install/dispose 都不清,长开进程 session id 持续堆积。
// FIFO 兜底:超过 400 淘汰最早 100 条;角色很短(字符串),阈值可以放宽。
const ROLE_SESSION_CAP = 400
const ROLE_SESSION_EVICT = 100

function evictRoleBySessionIfOverflow() {
  if (roleBySession.size < ROLE_SESSION_CAP) return
  let i = 0
  for (const k of roleBySession.keys()) {
    if (i >= ROLE_SESSION_EVICT) break
    roleBySession.delete(k)
    i += 1
  }
}

export function parseRedteamRole(text) {
  const matched = String(text || '').match(ROLE_TAG)
  return matched ? matched[1].toLowerCase() : ''
}

export function textOfMessage(message) {
  if (!message) return ''
  if (typeof message === 'string') return message
  const content = message.content ?? message.text
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((block) => (typeof block?.text === 'string' ? block.text : '')).join('\n')
}

function remember(agent, role) {
  const ids = [agent?.session?.id, agent?.id].filter((id) => id !== undefined && id !== null)
  if (ids.length) evictRoleBySessionIfOverflow()
  for (const id of ids) roleBySession.set(String(id), role)
}

function isRedteamChild(session, agent) {
  const wrapped = { session, agent: agent ? { ...agent, session } : { session } }
  return isChildAgentContext(wrapped) && isRedteamSession(wrapped)
}

export function noteClaimedMessage(payload) {
  const agent = payload?.agent
  const session = agent?.session
  if (!isRedteamChild(session, agent)) return
  const role = parseRedteamRole(textOfMessage(payload?.message))
  if (!role) return
  remember(agent, role)
}

function roleFromSessionEvents(session) {
  const events = []
  try {
    if (typeof session?.snapshotEvents === 'function') {
      const got = session.snapshotEvents()
      if (Array.isArray(got)) events.push(...got)
    }
  } catch { /* 读不到历史就只用已记下的角色 */ }
  if (Array.isArray(session?.events)) events.push(...session.events)
  let found = ''
  for (const event of events) {
    if (!event || event.type !== 'user/message') continue
    const data = event.data
    const role = parseRedteamRole(textOfMessage(data?.message || data))
    if (role) found = role
  }
  return found
}

function currentEngagementId() {
  try {
    const root = redteamRoot()
    const id = safeEngagementId(readFileSync(join(root, 'current'), 'utf8'))
    if (!id) return ''
    if (!existsSync(join(root, 'engagements', id, 'agents'))) return ''
    return id
  } catch {
    return ''
  }
}

/**
 * 会话 → 靶标绑定：读的是 `RedteamStore.sessionBinding` 同一份落盘表
 * （`$DSH_HOME/redteam/sessions.json`，形状 `{ v: 1, agents: { <根会话 id>: { engagement, name, at } } }`）。
 *
 * 这里拿不到 store 实例（lib/index.js 只把 `context` 传进来），所以直接读文件；
 * 返回值照样过 safeEngagementId —— 落盘表里的脏 id 不能直接拿去拼路径。
 * @param sessionId - 会话 id。
 * @returns 绑定的靶标 id；没绑过 / 读不到返回空串。
 */
function sessionBindingOf(sessionId) {
  const key = String(sessionId || '')
  if (key === '') return ''
  try {
    const parsed = JSON.parse(readFileSync(join(redteamRoot(), 'sessions.json'), 'utf8'))
    const agents = parsed && parsed.agents && typeof parsed.agents === 'object' ? parsed.agents : null
    const entry = agents ? agents[key] : null
    return entry && typeof entry.engagement === 'string' ? safeEngagementId(entry.engagement) : ''
  } catch {
    return ''
  }
}

/**
 * 会话链（自己 → 父 → …，最多 64 层防环）。绑定表只记**根会话**，子智能体要沿父链找。
 * 父会话不在内存里（被回收 / 冷启动）时，父 id 本身就是稳定的根键。
 * @param session - 当前会话。
 * @param agent - 当前智能体（session 缺失 id 时兜底）。
 * @returns 链上的会话 id 数组（近的在前）。
 */
function sessionChainIds(session, agent) {
  const ids = []
  let cur = session
  for (let guard = 0; guard < 64 && cur !== undefined && cur !== null; guard += 1) {
    const id = cur.id === undefined || cur.id === null ? (guard === 0 ? agent?.id : undefined) : cur.id
    if (id === undefined || id === null) break
    ids.push(String(id))
    let parentId
    try { parentId = cur.header ? cur.header.parentSession : undefined } catch { parentId = undefined }
    if (parentId === undefined || parentId === null || parentId === '') break
    const parentKey = String(parentId)
    if (ids.includes(parentKey)) break
    let parent
    try {
      parent = cur.store && typeof cur.store.get === 'function' ? cur.store.get(parentKey) : undefined
    } catch { parent = undefined }
    if (parent === undefined || parent === null) {
      ids.push(parentKey)
      break
    }
    cur = parent
  }
  return ids
}

/**
 * 这个子会话该用哪个靶标的角色稿：**先看它自己会话链上的绑定**，没绑过才退到全局「当前靶标」。
 *
 * 两个靶标并行（或指针被别的会话挪走）时，只读全局指针会让子智能体拿到**另一个靶标**的
 * 定制角色稿，或者拿到空的。
 */
function engagementOfSession(session, agent) {
  for (const id of sessionChainIds(session, agent)) {
    const bound = sessionBindingOf(id)
    if (bound !== '') return bound
  }
  return currentEngagementId()
}

function readRoleFile(engagementId, role) {
  const id = safeEngagementId(engagementId)
  if (!id || !parseRedteamRole('redteamRole: ' + role)) return ''
  try {
    const path = join(redteamRoot(), 'engagements', id, 'agents', role + '.md')
    if (!existsSync(path)) return ''
    return readFileSync(path, 'utf8').trim()
  } catch {
    return ''
  }
}

export function resolveSubagentRoleText(context) {
  try {
    const agent = context?.agent
    const session = agent?.session || context?.session
    if (!isRedteamChild(session, agent)) return ''
    const sessionId = session?.id ?? agent?.id
    let role = sessionId !== undefined && sessionId !== null
      ? roleBySession.get(String(sessionId)) || ''
      : ''
    if (!role) {
      role = roleFromSessionEvents(session)
      if (role) remember(agent || { session }, role)
    }
    if (!role) return ''
    return readRoleFile(engagementOfSession(session, agent), role)
  } catch {
    return ''
  }
}

export function installSubagentRoleCapture(ctx) {
  if (!ctx || typeof ctx.on !== 'function') return
  if (ctx.__dshPurgeRoleCapture) return
  ctx.__dshPurgeRoleCapture = true
  const hook = (payload) => {
    try { noteClaimedMessage(payload) } catch { /* 记角色失败不阻断领消息 */ }
  }
  // ctx.effect:plugin dispose 时解绑 agent/inbox/claimed,否则重载后角色记录函数 N 份叠加触发。
  // installed flag:cordis 允许同一 handler 多次注册会多次触发;我们只需挂一次。
  const effect = ctx.effect
  if (typeof effect === 'function') {
    effect.call(ctx, () => {
      let installed = false
      let disposer = null
      const install = () => {
        if (installed) return
        try {
          disposer = ctx.on('agent/inbox/claimed', hook, { global: true, prepend: true })
          installed = true
        } catch { /* ignore */ }
      }
      install()
      queueMicrotask(install)
      const timer = setTimeout(install, 800)
      return () => {
        clearTimeout(timer)
        try { if (typeof disposer === 'function') disposer() } catch { /* ignore */ }
        delete ctx.__dshPurgeRoleCapture
      }
    })
    return
  }
  // ctx.effect 不可用(非 cordis 环境)时退回原逻辑。
  let installed = false
  const install = () => {
    if (installed) return
    try { ctx.on('agent/inbox/claimed', hook, { global: true, prepend: true }); installed = true } catch { /* ignore */ }
  }
  install()
  queueMicrotask(install)
  setTimeout(install, 800)
}
