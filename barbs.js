const mineflayer = require('mineflayer')
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder')
const fs = require('fs')
const CMD = './cmd.json'
const PASSWORD = process.env.BOT_PASS || ''

let bot = null
let loggedIn = false
let registered = false
let lastAuthSend = 0
let wantMode = 'survival' // flips to 'lifesteal' if Survival transfer kicks us
let navBusy = false
let navBusySince = 0
let lastCmdTs = -1
function inLobbyPos() { try { const p = bot && bot.entity && bot.entity.position; if (!p) return false; return (Math.abs(p.x) < 8 && Math.abs(p.z) < 8 && p.y > 65 && p.y < 75) || (p.x > -60 && p.x < 25 && p.y > 5 && p.y < 16 && p.z > -160 && p.z < -75) } catch (_) { return false } }
let reconnects = 0
let spawnedFlag = false
let connSpawned = false
let connStart = 0
let connectTimer = null

process.on('uncaughtException', e => { try { console.log('UNCAUGHT ' + (e && e.message)) } catch (_) {} })
process.on('unhandledRejection', e => { try { console.log('UNHANDLED ' + (e && e.message)) } catch (_) {} })
const log = (...a) => { const line = new Date().toISOString() + ' ' + a.map(x => (x && typeof x === 'object') ? JSON.stringify(x) : String(x)).join(' '); console.log(line); try { fs.appendFileSync('./barbs.log', line + '\n') } catch (_) {} }

function brainWrite(file, obj) {
  try {
    const pollUrl = process.env.CMD_POLL_URL || ''
    const key = process.env.CMD_API_KEY || ''
    if (!pollUrl || !key || !pollUrl.includes('/files/contents')) return
    let writeUrl = pollUrl.replace('/files/contents', '/files/write').replace(/([?&]file=)[^&]*/, '$1' + file)
    if (!writeUrl.includes('file=' + file)) writeUrl += (writeUrl.includes('?') ? '&' : '?') + 'file=' + file
    const lib = writeUrl.startsWith('https') ? require('https') : require('http')
    const body = typeof obj === 'string' ? obj : JSON.stringify(obj)
    const rq = lib.request(writeUrl, { method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'text/plain', 'Content-Length': Buffer.byteLength(body) } }, rs => { rs.resume() })
    rq.on('error', () => {})
    rq.setTimeout(8000, () => { try { rq.destroy() } catch (_) {} })
    rq.end(body)
  } catch (_) {}
}
// ---- speed18 raw packet helpers: vanilla-identical block_place / window_click (mineflayer's are broken on 1.21.11) ----
globalThis.__seq = 1000
function nextSeq() { try { if (bot && bot._nextSequence) return bot._nextSequence() } catch (_) {} return ++globalThis.__seq }
function faceToDir(v) {
  if (v.y === 1) return 1; if (v.y === -1) return 0
  if (v.z === 1) return 3; if (v.z === -1) return 2
  if (v.x === 1) return 5; if (v.x === -1) return 4
  return 1
}
async function rawPlace(refPos, faceVec, expectName) {
  const t0 = Date.now()
  if (!bot || !bot.heldItem) return { acked: false, verified: false, ms: 0, err: 'no held item' }
  const seq = nextSeq()
  try { await bot.lookAt(refPos.offset(0.5 + faceVec.x * 0.5, 0.5 + faceVec.y * 0.5, 0.5 + faceVec.z * 0.5), true) } catch (_) {}
  await sleep(210)
  let ackResolve = null
  const ackP = new Promise(r => { ackResolve = r })
  const onAck = (pk) => { if (pk && pk.sequenceId === seq) { try { ackResolve(true) } catch (_) {} } }
  try { bot._client.on('acknowledge_player_digging', onAck) } catch (_) {}
  // no manual look packet: entity.yaw is radians, protocol wants degrees (physics sends correct look)
  try {
    bot._client.write('block_place', {
      hand: 0, location: refPos, direction: faceToDir(faceVec),
      cursorX: 0.5 + 0.49 * faceVec.x, cursorY: 0.5 + 0.49 * faceVec.y, cursorZ: 0.5 + 0.49 * faceVec.z,
      insideBlock: false, worldBorderHit: false, sequence: seq
    })
  } catch (e) {
    try { bot._client.removeListener('acknowledge_player_digging', onAck) } catch (_) {}
    return { acked: false, verified: false, ms: Date.now() - t0, err: String(e.message || e).slice(0, 120) }
  }
  try { bot.swingArm() } catch (_) {}
  const acked = await Promise.race([ackP, sleep(2500).then(() => false)])
  try { bot._client.removeListener('acknowledge_player_digging', onAck) } catch (_) {}
  let verified = false
  try {
    const target = refPos.plus(faceVec)
    for (let i = 0; i < 10 && !verified; i++) {
      const b = bot.blockAt(target)
      if (b && (expectName ? b.name === expectName : (b.name !== 'air' && b.name !== 'cave_air' && b.name !== 'void_air'))) verified = true
      else await sleep(60)
    }
  } catch (_) {}
  return { acked: !!acked, verified, ms: Date.now() - t0, seq, held: bot.heldItem ? bot.heldItem.name : 'none' }
}
const PLANK_IDS = new Set([36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47])
function sidRecord(winId, sid) { if (sid === undefined || sid === null) return; const w = (winId === undefined || winId === null) ? 0 : winId; if (!globalThis.__sidByWin) globalThis.__sidByWin = {}; globalThis.__sidByWin[w] = sid; if (w === 0) globalThis.__lastStateId = sid }
function sidFor(w) { const m = globalThis.__sidByWin || {}; return m[w] !== undefined ? m[w] : (globalThis.__lastStateId || 0) }
function bindSidListeners() { if (!bot || !bot._client || bot.__sidBound2) return; bot.__sidBound2 = true; try { bot._client.on('set_slot', pk => sidRecord(pk && pk.windowId, pk && pk.stateId)) } catch (_) {} try { bot._client.on('window_items', pk => sidRecord(pk && pk.windowId, pk && pk.stateId)) } catch (_) {} try { bot._client.on('set_cursor_item', pk => sidRecord(0, pk && pk.stateId)) } catch (_) {} try { const _w = bot._client.write.bind(bot._client); bot._client.write = (n, p, ...rest) => { try { if (n === 'window_click' && p && p.stateId !== -1 && p.stateId !== undefined) { const m = globalThis.__sidByWin || {}; const w = p.windowId || 0; if (m[w] !== undefined) p.stateId = m[w] } } catch (_) {} return _w(n, p, ...rest) } } catch (_) {} }
function hsClaim(id, count) { return { itemId: id, itemCount: count, components: [], removeComponents: [] } }
function hsOfItemObj(it) { return it ? { itemId: it.type, itemCount: it.count, components: [], removeComponents: [] } : null }
async function syncInvWindow() {
  return new Promise(res => {
    let done = false
    const t0 = Date.now()
    let lastAt = t0
    const finish = (v) => { if (!done) { done = true; try { bot.removeListener('setWindowItems:0', onItems) } catch (_) {} clearInterval(iv); res(v) } }
    const onItems = () => { lastAt = Date.now() }
    try { bot.on('setWindowItems:0', onItems) } catch (_) {}
    const iv = setInterval(() => { if (Date.now() - t0 > 80 && Date.now() - lastAt > 140) finish(true) }, 25)
    setTimeout(() => finish(false), 3000)
    try { bot._client.write('window_click', { windowId: 0, stateId: -1, slot: -999, mouseButton: 2, mode: 5, changedSlots: [], cursorItem: null }) } catch (_) { finish(false) }
  })
}
async function rawClick(slot, button, cursorClaim, mode) {
  const before = sidFor(0)
  bot._client.write('window_click', { windowId: 0, stateId: before, slot, mouseButton: button, mode: mode || 0, changedSlots: [], cursorItem: null })
  const t0 = Date.now()
  while (Date.now() - t0 < 700) { if ((sidFor(0)) !== before) return true; await sleep(12) }
  return (sidFor(0)) !== before
}
function curItem() { try { return bot.inventory.selectedItem || null } catch (_) { return null } }
function snapDbg(tag) {
  try {
    const s = i => { const it = bot.inventory.slots[i]; return it ? it.type + 'x' + it.count : '-' }
    const cu = curItem()
    globalThis.__craftDbg.push(tag + ' s0=' + s(0) + ' s1=' + s(1) + ' s2=' + s(2) + ' s3=' + s(3) + ' s4=' + s(4) + ' cur=' + (cu ? cu.type + 'x' + cu.count : '-') + ' sid=' + (sidFor(0)))
  } catch (_) {}
}
async function syncWindowW(wid) {
  return new Promise(res => {
    let done = false
    const t0 = Date.now()
    let lastAt = t0
    const finish = (v) => { if (!done) { done = true; try { bot.removeListener('setWindowItems:' + wid, onItems) } catch (_) {} clearInterval(iv); res(v) } }
    const onItems = () => { lastAt = Date.now() }
    try { bot.on('setWindowItems:' + wid, onItems) } catch (_) {}
    const iv = setInterval(() => { if (Date.now() - t0 > 80 && Date.now() - lastAt > 140) finish(true) }, 25)
    setTimeout(() => finish(false), 3000)
    try { bot._client.write('window_click', { windowId: wid, stateId: -1, slot: -999, mouseButton: 2, mode: 5, changedSlots: [], cursorItem: null }) } catch (_) { finish(false) }
  })
}
function curItemW() { try { const w = bot.currentWindow || bot.inventory; return w.selectedItem || null } catch (_) { return null } }
async function clickVerify(slot, button, mode, pred, tries, winId) {
  tries = tries || 3
  const wid = winId || 0
  for (let t = 0; t < tries; t++) {
    const before = sidFor(wid)
    try { bot._client.write('window_click', { windowId: wid, stateId: before, slot, mouseButton: button, mode: mode || 0, changedSlots: [], cursorItem: null }) } catch (_) { break }
    const t0 = Date.now()
    while (Date.now() - t0 < 350) { if (sidFor(wid) !== before) break; await sleep(12) }
    if (wid) await syncWindowW(wid); else await syncInvWindow()
    try { if (pred()) return true } catch (_) {}
  }
  return false
}
function winCountById(win, id) { let n = 0; const s0 = win.inventoryStart !== undefined ? win.inventoryStart : 10; for (let s = s0; s < win.slots.length; s++) { const it = win.slots[s]; if (it && it.type === id) n += it.count } return n }
function firstEmptyWinSlot(win) { const s0 = win.inventoryStart !== undefined ? win.inventoryStart : 10; for (let s = s0; s < win.slots.length; s++) if (!win.slots[s]) return s; return -1 }
async function normalizeWindowW(wid) {
  const win = bot.currentWindow
  if (!win || win.id !== wid) return
  await syncWindowW(wid)
  for (let i = 0; i < 12; i++) {
    const gs = [1, 2, 3, 4, 5, 6, 7, 8, 9].find(g => win.slots[g])
    if (gs === undefined) break
    await clickVerify(gs, 0, 1, () => !win.slots[gs], 2, wid)
  }
  for (let i = 0; i < 10; i++) {
    if (!curItemW()) break
    const t = firstEmptyWinSlot(win)
    if (t < 0) break
    await clickVerify(t, 0, 0, () => !curItemW(), 2, wid)
  }
  await syncWindowW(wid)
}
async function rawCraftTable(recipe, crafts, tableBlock) {
  const ccPush = (m) => { try { if (globalThis.__ccDbg) globalThis.__ccDbg.push(String(m).slice(0, 240)) } catch (_) {} }
  globalThis.__craftActive = true
  let made = 0
  try {
    let cells = []
    if (recipe.inShape && recipe.inShape.length) {
      const h = recipe.inShape.length, w = Math.max(...recipe.inShape.map(r => r.length))
      if (h > 3 || w > 3) { ccPush('rawCraftTable: shape too big ' + h + 'x' + w); return 0 }
      recipe.inShape.forEach((row, r) => row.forEach((c, cc) => { if (c && c.id >= 0) cells.push({ slot: 1 + r * 3 + cc, id: c.id, n: (c.count && c.count > 0 ? c.count : 1) }) }))
    } else if (recipe.ingredients) {
      let gi = 0
      for (const ing of recipe.ingredients) { if (ing.id >= 0 && gi < 9) { cells.push({ slot: 1 + gi, id: ing.id, n: (ing.count && ing.count > 0 ? ing.count : 1) }); gi++ } }
    }
    if (!cells.length) { ccPush('rawCraftTable: no cells'); return 0 }
    const resultId = recipe.result.id, resultCount = recipe.result.count || 1
    let win = bot.currentWindow
    if (!win) {
      try { win = await Promise.race([bot.openBlock(tableBlock), sleep(6000).then(() => null)]) } catch (e) { ccPush('rawCraftTable openBlock err ' + String((e && e.message) || e).slice(0, 140)); return 0 }
    }
    if (!win) { ccPush('rawCraftTable: openBlock timeout/none'); return 0 }
    const wid = win.id
    ccPush('rawCraftTable open win id=' + wid + ' type=' + win.type + ' cells=' + JSON.stringify(cells) + ' result=' + resultId + 'x' + resultCount)
    await normalizeWindowW(wid)
    for (const c of cells) { if (PLANK_IDS.has(c.id) && winCountById(win, c.id) < c.n) { let best = -1, bestN = 0; for (const pid of PLANK_IDS) { const have = winCountById(win, pid); if (have > bestN) { bestN = have; best = pid } } if (best >= 0 && bestN >= c.n) c.id = best } }
    for (let ci = 0; ci < crafts; ci++) {
      const before = winCountById(win, resultId)
      const need = {}
      for (const c of cells) need[c.id] = (need[c.id] || 0) + c.n
      let okAll = true
      for (const idS of Object.keys(need)) { if (winCountById(win, +idS) < need[idS]) { okAll = false; break } }
      if (!okAll) { ccPush('rawCraftTable: missing ingr ' + JSON.stringify(need)); break }
      for (const c of cells) {
        let src = -1
        for (let s = 10; s <= 45 && s < win.slots.length; s++) { const it = win.slots[s]; if (it && it.type === c.id) { src = s; break } }
        if (src < 0) { okAll = false; ccPush('rawCraftTable: no source slot for id ' + c.id); break }
        if (!curItemW()) {
          const got = await clickVerify(src, 0, 0, () => { const cu = curItemW(); return cu && cu.type === c.id }, 3, wid)
          if (!got) { okAll = false; ccPush('rawCraftTable: pickup fail src=' + src + ' id=' + c.id); break }
        }
        for (let k = 0; k < c.n; k++) {
          const gc0 = win.slots[c.slot] ? win.slots[c.slot].count : 0
          const placed = await clickVerify(c.slot, 1, 0, () => { const g = win.slots[c.slot]; return g && g.count > gc0 }, 3, wid)
          if (!placed) { okAll = false; ccPush('rawCraftTable: place fail cell=' + c.slot); break }
        }
        if (!okAll) break
        if (curItemW()) {
          let t = -1
          for (let s = 10; s <= 45 && s < win.slots.length; s++) { const it = win.slots[s]; if (it && it.type === c.id) { t = s; break } }
          if (t < 0) t = firstEmptyWinSlot(win)
          if (t >= 0) await clickVerify(t, 0, 0, () => !curItemW(), 3, wid)
        }
      }
      if (!okAll) { await normalizeWindowW(wid); break }
      let offered = false
      const tw = Date.now()
      while (Date.now() - tw < 2200) { const r0 = win.slots[0]; if (r0 && r0.type === resultId) { offered = true; break } await sleep(40) }
      ccPush('rawCraftTable offered=' + offered + ' s0=' + (win.slots[0] ? win.slots[0].type + 'x' + win.slots[0].count : '-'))
      if (!offered) { log('rawCraftTable: server offers no result', resultId); await normalizeWindowW(wid); break }
      await clickVerify(0, 0, 1, () => winCountById(win, resultId) > before, 3, wid)
      const tg = Date.now()
      while (Date.now() - tg < 2000) { if (!win.slots[1] && !win.slots[2] && !win.slots[3] && !win.slots[4] && !win.slots[5] && !win.slots[6] && !win.slots[7] && !win.slots[8] && !win.slots[9]) break; await sleep(40) }
      await syncWindowW(wid)
      const gained = winCountById(win, resultId) - before
      ccPush('rawCraftTable craft done gained=' + gained)
      if (gained > 0) made += gained
      else { await normalizeWindowW(wid); break }
    }
    try { await bot.closeWindow(win) } catch (_) {}
    await syncInvWindow()
    return made
  } finally {
    globalThis.__craftActive = false
  }
}

function firstEmptyInvSlot() { for (let s = 9; s <= 44; s++) if (!bot.inventory.slots[s]) return s; return -1 }
async function normalizeInvWindow() {
  await syncInvWindow()
  for (let i = 0; i < 8; i++) {
    const gs = [1, 2, 3, 4].find(g => bot.inventory.slots[g])
    if (gs === undefined) break
    await clickVerify(gs, 0, 1, () => !bot.inventory.slots[gs], 2)
  }
  for (let i = 0; i < 8; i++) {
    if (!curItem()) break
    const s = firstEmptyInvSlot()
    if (s < 0) break
    await clickVerify(s, 0, 0, () => !curItem(), 2)
  }
  await syncInvWindow()
}
function invSlotOfItemId(id) {
  for (let s = 9; s <= 44; s++) { const it = bot.inventory.slots[s]; if (it && it.type === id) return s }
  return -1
}
function invCountById(id) { let n = 0; for (const it of bot.inventory.items()) if (it.type === id) n += it.count; return n }
async function equipHandVerified(wantName) {
  globalThis.__eqDbg = []
  const ed = (m) => { try { globalThis.__eqDbg.push(String(m).slice(0, 200)) } catch (_) {} }
  let wantId = null
  try { const md = require('minecraft-data')(bot.version); const d = md.itemsByName[wantName]; if (d) wantId = d.id } catch (_) {}
  ed('enter want=' + wantName + ' wantId=' + wantId + ' qb=' + (bot.quickBarSlot || 0))
  if (wantId === null) { ed('FAIL wantId null'); return false }
  const handSlot = () => 36 + (bot.quickBarSlot || 0)
  const handType = () => { const it = bot.inventory.slots[handSlot()]; return it ? it.type : -1 }
  const findSlot = () => { for (let s = 36; s <= 44; s++) { const it = bot.inventory.slots[s]; if (it && it.type === wantId) return s } for (let s = 9; s <= 35; s++) { const it = bot.inventory.slots[s]; if (it && it.type === wantId) return s } return -1 }
  const cuS = () => { const c = curItem(); return c ? c.name + 'x' + c.count : '-' }
  const slotS = (s) => { const it = bot.inventory.slots[s]; return it ? it.type + 'x' + it.count : '-' }
  const mergeSlotFor = (type) => { for (let s2 = 9; s2 <= 44; s2++) { const it = bot.inventory.slots[s2]; if (it && it.type === type && it.count < 64) return s2 } return -1 }
  const nClick = async (slot, pred, tag) => {
    for (let t = 0; t < 3; t++) {
      try { if (pred()) { ed(tag + ' pre-ok t=' + t); return true } } catch (_) {}
      try { await bot.clickWindow(slot, 0, 0) } catch (e) { ed(tag + ' throw ' + e.message) }
      await sleep(550)
      try { await syncInvWindow() } catch (_) {}
      try { if (pred()) { ed(tag + ' ok t=' + t + ' cursor=' + cuS()); return true } } catch (_) {}
    }
    ed(tag + ' FAIL cursor=' + cuS() + ' slot=' + slotS(slot))
    return false
  }
  const depositCursor = async (prefer) => {
    for (let k = 0; k < 6; k++) {
      const c = curItem(); if (!c) break
      const c0 = c.count
      let t = mergeSlotFor(c.type)
      if (t < 0 && prefer !== undefined && prefer >= 0 && !bot.inventory.slots[prefer]) t = prefer
      if (t < 0) t = firstEmptyInvSlot()
      if (t < 0) { try { await syncInvWindow() } catch (_) {}; t = mergeSlotFor(c.type); if (t < 0 && prefer !== undefined && prefer >= 0 && !bot.inventory.slots[prefer]) t = prefer; if (t < 0) t = firstEmptyInvSlot(); if (t < 0) break }
      await nClick(t, () => { const cc = curItem(); return !cc || cc.count < c0 }, 'deposit')
    }
    ed('deposit done cursor=' + cuS())
  }
  try { await syncInvWindow() } catch (_) {}
  ed('afterSync handType=' + handType() + ' s=' + findSlot() + ' cursor=' + cuS())
  if (handType() === wantId) { try { bot.setQuickBarSlot(bot.quickBarSlot || 0) } catch (_) {} ed('already hand -> true'); return true }
  const cuW = curItem()
  if (cuW && cuW.type === wantId) {
    const dest0 = handSlot()
    ed('cursorWant branch dest=' + dest0 + ' destNow=' + slotS(dest0))
    await nClick(dest0, () => { const it = bot.inventory.slots[dest0]; return !!(it && it.type === wantId) }, 'cursorPlace')
    ed('afterCursorPlace dest=' + slotS(dest0) + ' cursor=' + cuS())
    await depositCursor(-1)
    try { bot.setQuickBarSlot(dest0 - 36) } catch (_) {}
    await sleep(150)
    try { await syncInvWindow() } catch (_) {}
    ed('cursorWant final handType=' + handType() + ' cursor=' + cuS())
    return handType() === wantId
  }
  let s = findSlot()
  if (s < 0) { ed('FAIL findSlot -1 cursor=' + cuS()); return false }
  if (s >= 36) {
    try { bot.setQuickBarSlot(s - 36) } catch (_) {}
    await sleep(250)
    try { await syncInvWindow() } catch (_) {}
    ed('hotbar setqb ' + (s - 36) + ' handType=' + handType() + ' cursor=' + cuS())
    if (handType() === wantId) { ed('hotbar ok true'); return true }
    s = findSlot(); if (s < 0) { ed('FAIL refind -1'); return false }
    ed('hotbar recheck s=' + s)
  }
  const destSlot = handSlot()
  if (s === destSlot) { ed('s==dest return ' + (handType() === wantId)); return handType() === wantId }
  const cu0 = curItem()
  const haveCursor = !!(cu0 && cu0.type === wantId)
  ed('swap branch s=' + s + ' dest=' + destSlot + ' haveCursor=' + haveCursor + ' cursor=' + cuS())
  if (!haveCursor) await nClick(s, () => { const c = curItem(); return !!(c && c.type === wantId) }, 'pickup')
  ed('afterPickup cursor=' + cuS() + ' slotS=' + slotS(s) + ' dest=' + slotS(destSlot))
  await nClick(destSlot, () => { const it = bot.inventory.slots[destSlot]; return !!(it && it.type === wantId) }, 'place')
  ed('afterPlace dest=' + slotS(destSlot) + ' cursor=' + cuS())
  await depositCursor(s)
  try { bot.setQuickBarSlot(destSlot - 36) } catch (_) {}
  await sleep(150)
  try { await syncInvWindow() } catch (_) {}
  ed('final1 handType=' + handType() + ' wantId=' + wantId + ' cursor=' + cuS())
  if (handType() === wantId) { ed('swap ok true'); return true }
  let s2 = findSlot()
  ed('fallback s2=' + s2 + ' cursor=' + cuS())
  if (s2 === 36) { ed('fallback s2==36 return ' + (handType() === wantId)); return handType() === wantId }
  if (s2 >= 0) { const cc2 = curItem(); if (!(cc2 && cc2.type === wantId)) await nClick(s2, () => { const c = curItem(); return !!(c && c.type === wantId) }, 'fbPickup') }
  await nClick(36, () => { const it = bot.inventory.slots[36]; return !!(it && it.type === wantId) }, 'fbPlace')
  ed('fallback afterPlace36 slot36=' + slotS(36) + ' cursor=' + cuS())
  await depositCursor(s2)
  try { bot.setQuickBarSlot(0) } catch (_) {}
  await sleep(150)
  try { await syncInvWindow() } catch (_) {}
  ed('fallback final handType=' + handType())
  return handType() === wantId
}

async function rawCraft2x2(recipe, crafts) {
  let cells = []
  if (recipe.inShape && recipe.inShape.length) {
    const h = recipe.inShape.length, w = Math.max(...recipe.inShape.map(r => r.length))
    if (h > 2 || w > 2) return 0
    recipe.inShape.forEach((row, r) => row.forEach((c, cc) => { if (c && c.id >= 0) cells.push({ slot: 1 + r * 2 + cc, id: c.id, n: (c.count && c.count > 0 ? c.count : 1) }) }))
  } else if (recipe.ingredients) {
    let gi = 0
    for (const ing of recipe.ingredients) { if (ing.id >= 0 && gi < 4) { cells.push({ slot: 1 + gi, id: ing.id, n: (ing.count && ing.count > 0 ? ing.count : 1) }); gi++ } }
  }
  globalThis.__craftActive = true
  globalThis.__craftDbg = []
  snapDbg('enter cells=' + JSON.stringify(cells) + ' result=' + (recipe.result ? recipe.result.id + 'x' + (recipe.result.count || 1) : '?') + ' crafts=' + crafts + ' inShape=' + (recipe.inShape ? JSON.stringify(recipe.inShape.length) : '-') + ' ingr=' + (recipe.ingredients ? recipe.ingredients.length : '-'))
  if (!cells.length) { snapDbg('FAIL no cells'); globalThis.__craftActive = false; return 0 }
  const resultId = recipe.result.id, resultCount = recipe.result.count || 1
  await normalizeInvWindow()
  snapDbg('afterNormalize')
  for (const c of cells) { if (PLANK_IDS.has(c.id) && invCountById(c.id) < c.n) { let best = -1, bestN = 0; for (const pid of PLANK_IDS) { const have = invCountById(pid); if (have > bestN) { bestN = have; best = pid } } if (best >= 0 && bestN >= c.n) c.id = best } }
  snapDbg('subs cells=' + cells.map(c => c.id).join(',') + ' have36=' + invCountById(36) + ' have39=' + invCountById(39) + ' have41=' + invCountById(41) + ' have137=' + invCountById(137))
  const need0 = {}
  for (const c of cells) need0[c.id] = (need0[c.id] || 0) + c.n
  for (const idS of Object.keys(need0)) { if (invCountById(+idS) < need0[idS]) { snapDbg('FAIL missing ingr ' + idS + ' have ' + invCountById(+idS) + ' need ' + need0[idS]); log('rawcraft: missing ingredient', idS); globalThis.__craftActive = false; return 0 } }
  let made = 0
  for (let ci = 0; ci < crafts; ci++) {
    const before = invCountById(resultId)
    const need = {}
    for (const c of cells) need[c.id] = (need[c.id] || 0) + c.n
    let okAll = true
    for (const idS of Object.keys(need)) { if (invCountById(+idS) < need[idS]) { okAll = false; break } }
    if (!okAll) break
    for (const c of cells) {
      let s = invSlotOfItemId(c.id)
      if (s < 0) { okAll = false; break }
      if (!curItem()) {
        const got = await clickVerify(s, 0, 0, () => { const cu = curItem(); return cu && cu.type === c.id }, 3)
        snapDbg('pickup slot' + s)
        if (!got) { okAll = false; break }
      }
      for (let k = 0; k < c.n; k++) {
        const gc0 = bot.inventory.slots[c.slot] ? bot.inventory.slots[c.slot].count : 0
        const placed = await clickVerify(c.slot, 1, 0, () => { const gc = bot.inventory.slots[c.slot]; return gc && gc.count > gc0 }, 3)
        snapDbg('place cell' + c.slot + '#' + k)
        if (!placed) { okAll = false; break }
      }
      if (!okAll) break
      if (curItem()) {
        s = invSlotOfItemId(c.id)
        if (s < 0) s = firstEmptyInvSlot()
        if (s >= 0) await clickVerify(s, 0, 0, () => !curItem(), 3)
        snapDbg('returnrest')
      }
    }
    if (!okAll) { await normalizeInvWindow(); break }
    let offered = false
    const tw = Date.now()
    while (Date.now() - tw < 2200) { const r0 = bot.inventory.slots[0]; if (r0 && r0.type === resultId) { offered = true; break } await sleep(40) }
    snapDbg('offered?=' + offered)
    if (!offered) { log('rawcraft: server offers no result for item', resultId); await normalizeInvWindow(); break }
    await clickVerify(0, 0, 1, () => invCountById(resultId) > before, 3)
    snapDbg('shiftresult')
    const tg = Date.now()
    while (Date.now() - tg < 2000) { if (!bot.inventory.slots[1] && !bot.inventory.slots[2] && !bot.inventory.slots[3] && !bot.inventory.slots[4]) break; await sleep(40) }
    await syncInvWindow()
    const gained = invCountById(resultId) - before
    if (gained > 0) made += gained
    else { await normalizeInvWindow(); break }
  }
  globalThis.__craftActive = false
  await syncInvWindow()
  return made
}
async function runCmd(cmd) {
  if (inLobbyPos()) { lastCmdTs = -1; if (Date.now() - (globalThis.__lobbyHoldLog || 0) > 20000) { globalThis.__lobbyHoldLog = Date.now(); log('cmd HELD (lobby backend) - waiting for survival') } return }
  const list = Array.isArray(cmd) ? cmd : [cmd]
  for (let i = 0; i < list.length; i++) { const c = list[i]; globalThis.__curStep = c.act + ' ' + (i + 1) + '/' + list.length; const w0 = Date.now(); while (inLobbyPos() && Date.now() - w0 < 180000) { if (!globalThis.__gateLogged) { globalThis.__gateLogged = true; log('cmd gate: waiting for survival backend...') } await sleep(250) } globalThis.__gateLogged = false; try { writeBrainState() } catch (_) {} try { await handle(c) } catch (_) {} } globalThis.__curStep = ''
  writeBrainState()
  brainWrite('brainresult.json', { forTs: (list[list.length - 1] && list[list.length - 1].ts) || Date.now(), acts: list.map(c => c.act), doneAt: Date.now() })
}
function chatText(n) {
  if (!n) return ''
  if (Array.isArray(n)) return n.map(chatText).join('')
  if (n.type === 'string') return n.value || ''
  if (n.type === 'list') return chatText(n.value)
  if (n.type === 'compound') {
    const v = n.value || {}
    return chatText(v.text) + chatText(v.extra)
  }
  return ''
}
function dumpWindow(w) {
  log('WINDOW:', w.type, 'slots:', w.slots.length)
  w.slots.forEach((s, i) => {
    if (!s) return
    let nm = ''
    try {
      const cn = (s.components || []).find(c => c.type === 'custom_name')
      if (cn) nm = chatText(cn.data)
    } catch (e) {}
    log(' slot', i, s.name, 'x' + s.count, nm ? ('"' + nm + '"') : '')
  })
  try { const arr = []; w.slots.forEach((s, i) => { if (!s) return; let nm = ''; try { const cn = (s.components || []).find(c => c.type === 'custom_name'); if (cn) nm = chatText(cn.data) } catch (_) {} arr.push(i + ':' + s.name + 'x' + s.count + (nm ? ' "' + nm + '"' : '')) }); brainWrite('brainxray.json', { ts: Date.now(), act: 'window', wtype: w.type, slots: arr.join(' | ') }) } catch (_) {}
}
function findNamed(name) {
  if (!bot) return null
  const p = bot.players[name]
  if (p && p.entity) return p.entity
  for (const id in bot.entities) {
    const e = bot.entities[id]
    if (e && e.username === name) return e
  }
  return null
}

let silvaLastTry = 0
async function silvaGoSurvival() {
  if (!bot || navBusy) return
  if (Date.now() - silvaLastTry < 20000) return
  silvaLastTry = Date.now()
  navBusy = true; navBusySince = Date.now()
  try {
    if (bot.inventory.items().some(i => i.name === 'clock')) { log('cp: /server survival_smp'); bot.chat('/server survival_smp'); return }
    const sugar = bot.inventory.items().find(i => i.name === 'sugar')
    if (!sugar) return
    await Promise.race([bot.equip(sugar, 'hand'), sleep(8000)])
    await Promise.race([bot.activateItem(), sleep(8000)])
    await new Promise(r => setTimeout(r, 1200))
    const w = bot.currentWindow
    if (!w) { log('silva: sugar menu did not open'); return }
    log('silva: clicking slot 11 (survival)')
    await bot.clickWindow(11, 0, 0)
  } catch (e) { log('silva transfer err', e.message) }
  finally { setTimeout(() => { navBusy = false }, 5000) }
}
async function navToMode() {
  if (!bot || navBusy) return
  navBusy = true; navBusySince = Date.now()
  try {
    const compass = bot.inventory.items().find(i => i.name === 'recovery_compass')
    if (!compass) { log('nav: no compass (not in lobby?)'); return }
    await bot.equip(compass, 'hand')
    await bot.activateItem()
    await new Promise(r => setTimeout(r, 1000))
    const w = bot.currentWindow
    if (!w) { log('nav: menu did not open'); return }
    const slot = wantMode === 'survival' ? 10 : 11
    log('nav: clicking slot', slot, 'for', wantMode)
    await bot.clickWindow(slot, 0, 0)
  } catch (e) { log('nav err', e.message) }
  finally { setTimeout(() => { navBusy = false }, 3000) }
}

async function equipGear() {
  if (!bot || !spawnedFlag) return
  try {
    const put = async (name, dest) => { const it = bot.inventory.items().find(i => i.name === name); if (it) await bot.equip(it, dest) }
    await put('iron_helmet', 'head'); await put('iron_chestplate', 'torso'); await put('iron_leggings', 'legs'); await put('iron_boots', 'feet')
    log('autogear done')
    for (let n = 0; n < 3 && bot.health > 0 && bot.health < 14; n++) {
      const food = bot.inventory.items().find(x => x.name === 'cooked_beef')
      if (!food) break
      await bot.equip(food, 'hand'); await bot.activateItem(); await sleep(1800)
      try { bot.deactivateItem() } catch (_) {}
    }
  } catch (e) { log('equipGear err', e.message) }
}

function connect() {
  if (connectTimer) { clearTimeout(connectTimer); connectTimer = null }
  loggedIn = false
  registered = false
  connStart = Date.now()
  spawnedFlag = false
  connSpawned = false
  let transferred = false
  bot = mineflayer.createBot({
    host: '216.163.186.109',
    username: 'barbs',
    version: '1.21.11',
    auth: 'offline',
    brand: 'minecraft',
    checkTimeoutInterval: 180000
  })
  bot.loadPlugin(pathfinder)

  // ---- packet tap: capture the exact final packets before any silent cut ----
  tapStats = { inCounts: {}, outCounts: {}, ring: [], lastInAt: 0, lastInName: '', lastKAAt: 0, lastOutAt: 0, lastOutName: '', startedAt: Date.now() }
  try {
    const client = bot._client
    client.on('packet', (data, meta) => {
      try {
        const name = (meta && meta.name) || '?'
        const now = Date.now()
        tapStats.inCounts[name] = (tapStats.inCounts[name] || 0) + 1
        tapStats.lastInAt = now; tapStats.lastInName = name
        if (name === 'keep_alive') tapStats.lastKAAt = now
        tapStats.ring.push({ t: now, name })
        if (tapStats.ring.length > 300) tapStats.ring.shift()
        if (name === 'transfer') log('TRANSFER PACKET', JSON.stringify(data))
        if (name === 'disconnect' || name === 'kick_disconnect') log('DISCONNECT PACKET', name, JSON.stringify(data).slice(0, 400))
      } catch (_) {}
    })
    const origWrite = client.write.bind(client)
    client.write = (name, params) => {
      try { tapStats.outCounts[name] = (tapStats.outCounts[name] || 0) + 1; tapStats.lastOutAt = Date.now(); tapStats.lastOutName = name } catch (_) {}
      return origWrite(name, params)
    }
    client.on('connect', () => { try { if (client.socket) { client.socket.setKeepAlive(true, 10000); client.socket.setNoDelay(true); log('SOCK connected', client.socket.remoteAddress, client.socket.remotePort, 'keepAlive on') } } catch (_) {} })
  } catch (e) { log('tap setup err', e.message) }

  bot.on('login', () => log('LOGIN'))
  bot.on('spawn', () => {
    spawnedFlag = true
    connSpawned = true
    bindSidListeners()
    try { const q = findNamed('quack'); metUp = !!(q && bot.entity.position.distanceTo(q.position) < 5) } catch (_) {}
    reconnects = 0
    if (!bot.inventory.items().some(i => i.name === 'recovery_compass')) wantMode = 'survival'
    log('SPAWN pos', bot.entity.position.toString(), 'hp', bot.health)
    try {
      const mv = new Movements(bot)
      mv.canDig = false
      mv.allowSprinting = true
      mv.maxPathLength = 512
      bot.pathfinder.setMovements(mv)
      try { mv.canSprint = true } catch (_) {}
    } catch (e) { log('mv err', e.message) }
    transferred = false // arrived safely (lobby or backend); kick-after-this is not a transfer failure
    setTimeout(() => {
      try {
        if (bot && spawnedFlag && !bot.inventory.items().some(i => i.name === 'recovery_compass')) equipGear()
      } catch (e) { log('autogear schedule err', e.message) }
    }, 3000)
    // If we land in lobby (compass in inv) and are logged in, head to mode.
    setTimeout(() => {
      if (bot && loggedIn && bot.inventory.items().some(i => i.name === 'recovery_compass')) navToMode()
    }, 1500)
  })
  bot.on('chat', (user, msg) => {
    log('CHAT <' + user + '>', msg)
    try {
      if (user === 'quack' && /^barbs\s+/i.test(msg)) pmCommand(msg.replace(/^barbs\s+/i, ''))
      else if (user === 'quack' && /^(me|barbs)\]?\s+/i.test(msg)) pmCommand(msg.replace(/^(me|barbs)\]?\s+/i, ''))
    } catch (_) {}
  })
  bot.on('message', (m) => {
    let t = ''
    try { t = m.toString(); log('MSG>', t) } catch (e) {}
    try { const ct = t.replace(/§[0-9a-fk-orxz]/gi, '').trim(); if (ct && chatRing[chatRing.length - 1] !== ct) { chatRing.push(ct); if (chatRing.length > 40) chatRing.shift() } } catch (_) {}
    const s = t.toLowerCase()
    const now = Date.now()
    // PM commands from quack, e.g. "/msg barbs expand up"
    try {
      const bi = s.indexOf('barbs'), qi = s.indexOf('quack')
      const outgoing = s.includes('messaged') || (bi >= 0 && qi >= 0 && bi < qi && (s.includes('->') || s.includes('»')))
      const isPm = qi >= 0 && (s.includes('-> me') || s.includes('-> barbs') || bi > qi || s.includes('whisper') || s.includes('»'))
      if (!outgoing && isPm) {
        const pats = [/->\s*(?:me|barbs)\]?[ :»-]*([^\]]+)$/i, /barbs\s*(?:»|:|->)\s*(.+)$/, /quack\s*(?:»|:|->)\s*(?:me\]?|barbs\]?)?\s*(.+)$/, /whispers?\s*:?\s*(.+)$/]
        for (const pat of pats) {
          const m = t.match(pat)
          if (m && m[1] && m[1].trim()) { pmCommand(m[1].replace(/\]/g, '').trim()); break }
        }
      }
    } catch (_) {}
    if (s.includes('successful login')) {
      loggedIn = true
      setTimeout(() => { if (bot && bot.inventory.items().some(i => i.name === 'recovery_compass')) navToMode() }, 800)
    }
    if (s.includes('sending you to:')) transferred = true
    if (s.includes('quack') && s.includes('teleport') && (s.includes('requested') || s.includes('wants'))) {
      if (now - lastAutoAccept > 10000) {
        lastAutoAccept = now
        setTimeout(() => { try { if (bot) { bot.chat('/tpaccept'); log('auto-accept: /tpaccept sent') } } catch (_) {} }, 1200)
      }
    }
    if (s.includes('successful login') || s.includes('successfully log') || s.includes('you are now logged in') || s.includes('already logged') || s.includes('do not want to login next time') || s.includes('เข้าสู่ระบบสำเร็จ') || s.includes('คุณเข้าสู่ระบบอยู่แล้ว') || s.includes('เข้าสู่ระบบอัตโนมัติ')) loggedIn = true
    if (!loggedIn && !registered && (s.includes('not registered') || s.includes('please register') || s.includes('/register <'))) {
      try { bot.chat('/register ' + PASSWORD + ' ' + PASSWORD); registered = true; lastAuthSend = now; log('sent /register') } catch (e) {}
    } else if (now - lastAuthSend >= 3000) {
      if (!loggedIn && (s.includes('please, login') || s.includes('please login') || s.includes('/login <password>') || s.includes('login to the server') || s.includes('use /login'))) {
        try { bot.chat('/login ' + PASSWORD); lastAuthSend = now; log('sent /login') } catch (e) {}
      } else if (!registered && s.includes('register to the server')) {
        try { bot.chat('/register ' + PASSWORD + ' ' + PASSWORD); registered = true; lastAuthSend = now; log('sent /register') } catch (e) {}
      }
    }
  })
  bot.on('kicked', (r) => {
    log('KICKED', typeof r === 'string' ? r : JSON.stringify(r))
    if (transferred && wantMode === 'survival') {
      log('Survival transfer failed once; staying on Survival, retry loop will handle')
    }
  })
  bot.on('error', (e) => log('ERROR', e.message))
  bot.on('end', (reason) => {
    const wasSpawned = spawnedFlag
    log('END reason:', reason || '(none)', 'wasSpawned', wasSpawned, 'connSec', connStart ? Math.round((Date.now() - connStart) / 1000) : '?')
    try {
      if (tapStats) {
        const now = Date.now()
        const last20 = tapStats.ring.slice(-20).map(p => `${p.name}@-${Math.round((now - p.t) / 1000)}s`).join(' ')
        log('ENDDUMP lastIn', tapStats.lastInName, '@-' + Math.round((now - tapStats.lastInAt) / 1000) + 's', 'lastKA@-' + (tapStats.lastKAAt ? Math.round((now - tapStats.lastKAAt) / 1000) : '?') + 's', 'lastOut', tapStats.lastOutName, '@-' + Math.round((now - tapStats.lastOutAt) / 1000) + 's')
        log('ENDDUMP ring20', last20)
        log('ENDDUMP inCounts', JSON.stringify(tapStats.inCounts))
        log('ENDDUMP outCounts', JSON.stringify(tapStats.outCounts))
      }
    } catch (_) {}
    spawnedFlag = false
    reconnects++
    const delay = wasSpawned ? 4000 : Math.min(8000 + reconnects * 8000, 45000)
    log('reconnect in ms', delay)
    if (connectTimer) clearTimeout(connectTimer)
    connectTimer = setTimeout(connect, delay)
  })
  bot.on('death', () => log('DEATH, respawning'))
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms))
function clearControls() { for (const c of ['forward', 'back', 'left', 'right', 'jump', 'sprint']) { try { bot.setControlState(c, false) } catch (_) {} } }
function pmCommand(rawText) {
  if (!bot || !bot.entity) return
  const raw = String(rawText || '').trim()
  if (!raw) return
  const t = raw.toLowerCase()
  const now = Date.now()
  if (['expanding ceiling', 'getting wood', 'following you', 'tpa-ing', 'eating', 'equipping gear', 'dropping half', 'stopped', '[brain]', 'hi quack', 'anytime'].some(p => t.startsWith(p))) return
  if (t === lastPmText && now - lastPmAt < 5000) return
  lastPmText = t; lastPmAt = now
  log('PMINCOMING from quack:', raw)
  // forward to brain inbox (pmqueue.json on the cmd host) so the assistant reads every PM verbatim
  try {
    const q = (globalThis.__pmQ ||= [])
    q.push({ ts: now, from: 'quack', text: raw })
    if (q.length > 20) q.splice(0, q.length - 20)
    const pollUrl = process.env.CMD_POLL_URL || ''
    const key = process.env.CMD_API_KEY || ''
    if (pollUrl && key && pollUrl.includes('/files/contents')) {
      let writeUrl = pollUrl.replace('/files/contents', '/files/write').replace(/([?&]file=)[^&]*/, '$1pmqueue.json')
      if (!writeUrl.includes('pmqueue.json')) writeUrl += (writeUrl.includes('?') ? '&' : '?') + 'file=pmqueue.json'
      const lib = writeUrl.startsWith('https') ? require('https') : require('http')
      const body = JSON.stringify(q)
      const rq = lib.request(writeUrl, { method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'text/plain', 'Content-Length': Buffer.byteLength(body) } }, rs => { rs.resume() })
      rq.on('error', () => {})
      rq.setTimeout(8000, () => { try { rq.destroy() } catch (_) {} })
      rq.end(body)
    }
  } catch (_) {}
  try { writeBrainState() } catch (_) {}
  // emergency stop only - everything else waits for the assistant brain, no guessing
  if (/\bstop\b/.test(t) || /\bhalt\b/.test(t) || t.includes('cancel') || t.includes('abort')) {
    try { bot.pathfinder.setGoal(null); clearControls() } catch (_) {}
    log('PMCMD emergency stop from quack')
    try { bot.chat('/msg quack stopped.') } catch (_) {}
    return
  }
  try { bot.chat('/msg quack [brain] received. checking now.') } catch (_) {}
}
async function gotoOnce(x, y, z, range, timeoutMs) {
  try {
    const p = bot.pathfinder.goto(new goals.GoalNear(x, y, z, range))
    p.catch(() => {})
    await Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('hop timeout')), timeoutMs))])
    return true
  } catch (e) {
    try { bot.pathfinder.setGoal(null) } catch (_) {}
    clearControls()
    return false
  }
}
async function equipBestFor(block) {
  try {
    globalThis.__eqDbg = []
    const scan = () => { const all = []; for (let s = 9; s <= 44; s++) { const it = bot.inventory.slots[s]; if (it) all.push(it) } try { const cu = curItem(); if (cu) all.push(cu) } catch (_) {} return all }
    const tier = (n) => n.startsWith('netherite_') ? 5 : n.startsWith('diamond_') ? 4 : n.startsWith('iron_') ? 3 : n.startsWith('stone_') ? 2 : (n.startsWith('golden_') || n.startsWith('wooden_')) ? 1 : 0
    const pickBest = (all, suffix) => { const c = all.filter(i => i.name.endsWith(suffix)); if (!c.length) return null; c.sort((a, b2) => tier(b2.name) - tier(a.name)); return c[0] }
    const pick = (all) => {
      if (/_log$|_wood$|leaves/.test(block.name)) return pickBest(all, '_axe')
      if (/stone|ore|andesite|deepslate|obsidian/.test(block.name)) return pickBest(all, '_pickaxe')
      if (/dirt|grass_block|sand|gravel|soul_sand/.test(block.name)) return pickBest(all, '_shovel')
      const anyTool = all.filter(i => /_axe|_pickaxe|_shovel/.test(i.name)); if (!anyTool.length) return null; anyTool.sort((a, b2) => tier(b2.name) - tier(a.name)); return anyTool[0]
    }
    let want = pick(scan())
    if (!want) { try { await syncInvWindow() } catch (_) {} want = pick(scan()) }
    if (want) { const ok = await equipHandVerified(want.name); try { globalThis.__eqDbg.unshift('equipBestFor block=' + block.name + ' want=' + want.name) } catch (_) {} return ok }
    try { globalThis.__eqDbg.push('equipBestFor block=' + block.name + ' want=-') } catch (_) {}
    return false
  } catch (e) { return false }
}
async function manualBurst(tx, tz, round) {
  try {
    try { bot.pathfinder.setGoal(null) } catch (_) {}
    clearControls()
    await sleep(300)
    const p = bot.entity.position
    // cliff guard: don't sprint off edges
    {
      const dx = tx - p.x, dz = tz - p.z, dl = Math.hypot(dx, dz) || 1
      const ax = Math.round((dx / dl) * 2), az = Math.round((dz / dl) * 2)
      const below1 = bot.blockAt(p.offset(ax, -1, az))
      const below3 = bot.blockAt(p.offset(ax, -3, az))
      const below5 = bot.blockAt(p.offset(ax, -5, az))
      const isAir = b => !b || b.name === 'air' || b.name === 'cave_air' || b.name === 'void_air'
      if (isAir(below1) && isAir(below3) && isAir(below5)) { log('manualBurst cliff guard, skipping'); return }
    }
    await bot.lookAt(p.offset(tx - p.x, 1.6, tz - p.z), true)
    bot.setControlState('forward', true); bot.setControlState('sprint', true); bot.setControlState('jump', true)
    if (round > 1) bot.setControlState(round % 2 === 0 ? 'left' : 'right', true)
    await sleep(1800)
  } catch (e) {} finally { clearControls() }
}
async function digForward(tx, tz) {
  try {
    const p = bot.entity.position
    const fx = Math.abs(tx - p.x) > Math.abs(tz - p.z) ? Math.sign(tx - p.x) : 0
    const fz = fx === 0 ? Math.sign(tz - p.z) : 0
    const base = p.offset(fx, 0, fz)
    for (const dy of [0, 1]) {
      const b = bot.blockAt(base.offset(0, dy, 0))
      if (b && b.name !== 'air' && b.name !== 'cave_air' && b.name !== 'void_air' && bot.canDigBlock(b)) {
        await bot.lookAt(b.position.offset(0.5, 0.5, 0.5), true)
        await equipBestFor(b)
        await bot.dig(b)
        log('nav dug', b.name, 'at', b.position.toString())
        return true
      }
    }
  } catch (e) { log('digForward err', e.message) }
  return false
}
async function escapeStuck() {
  const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]
  let best = null, bestMoved = 0
  for (const [dx, dz] of dirs) {
    const p0 = bot.entity.position.clone()
    await manualBurst(p0.x + dx * 10, p0.z + dz * 10, 2)
    const moved = bot.entity.position.distanceTo(p0)
    if (moved > bestMoved) { bestMoved = moved; best = [dx, dz] }
    if (bestMoved > 3) break
  }
  if (best) {
    const p = bot.entity.position
    await manualBurst(p.x + best[0] * 14, p.z + best[1] * 14, 2)
    log('escape moved', bestMoved.toFixed(1), 'dir', best.join(','), 'pos', bot.entity.position.toString())
  }
  return bestMoved > 1
}
async function navigateTo(tx, ty, tz, opts = {}) {
  const range = opts.range ?? 2
  const deadline = Date.now() + (opts.timeout || 180) * 1000
  const stepLen = opts.step || 18
  let stuckRounds = 0
  let hops = 0
  let zeroStreak = 0
  while (Date.now() < deadline) {
    const p = bot.entity.position
    const d = Math.hypot(tx - p.x, tz - p.z)
    if (d <= range && Math.abs(ty - p.y) <= (opts.yTol ?? 5)) { log('nav arrived', p.toString()); return true }
    const ux = (tx - p.x) / (d || 1), uz = (tz - p.z) / (d || 1)
    const wpLen = Math.min(stepLen, d)
    const startPos = p.clone()
    hops++
    let ok
    if (d > 24 || opts.manual) {
      // long distance: manual trek segments (pathfinder stalls beyond loaded chunks)
      await manualBurst(p.x + ux * wpLen, p.z + uz * wpLen, 1)
      ok = bot.entity.position.distanceTo(startPos) > 1
    } else {
      ok = await gotoOnce(p.x + ux * wpLen, p.y, p.z + uz * wpLen, Math.max(3, range), opts.hopTimeout || 8000)
    }
    const moved = bot.entity.position.distanceTo(startPos)
    if (moved > 2) { stuckRounds = 0; zeroStreak = 0; continue }
    if (ok && moved > 0.5) continue
    stuckRounds++
    log('nav stuck round', stuckRounds, 'hop', hops, 'moved', moved.toFixed(2), 'pos', bot.entity.position.toString())
    if (stuckRounds >= 2) {
      await escapeStuck()
      stuckRounds = 0
      zeroStreak++
      if (zeroStreak >= 3) {
        log('nav FREEZE suspected (zeroStreak', zeroStreak, ') waiting 45s idle')
        clearControls()
        await sleep(6000)
        const fp = bot.entity.position.clone()
        await manualBurst(tx, tz, 1)
        if (bot.entity.position.distanceTo(fp) < 0.5) { log('nav FREEZE confirmed, giving up pos', bot.entity.position.toString()); return false }
        zeroStreak = 0
      }
      continue
    }
    await manualBurst(tx, tz, stuckRounds)
  }
  log('nav timeout pos', bot.entity.position.toString())
  return false
}
function sanitizeItem(it) { try { if (it && !Array.isArray(it.enchantments)) it.enchantments = [] } catch (_) {} }
let digLegacy = false
async function digRaw(block) {
  const pos = block.position
  try {
    await bot.lookAt(pos.offset(0.5, 0.5, 0.5), true)
    let eqOk = await equipBestFor(block)
    if (!eqOk) eqOk = await equipBestFor(block)
    sanitizeItem(bot.heldItem)
    const client = bot._client
    const hsIt = bot.inventory.slots[36 + (bot.quickBarSlot || 0)]
    const hasPick = !!(hsIt && hsIt.name.includes('pickaxe')) || !!(bot.heldItem && bot.heldItem.name && bot.heldItem.name.includes('pickaxe')) || !!(curItem() && curItem().name && curItem().name.includes('pickaxe'))
    if (digLegacy) {
      const lwaits = /stone|deepslate|obsidian|concrete|_ore/.test(block.name) ? (hasPick ? [2400, 4200, 6500] : [7000, 9000, 12000]) : /_log$|_wood|planks|leaves/.test(block.name) ? [1100, 2200, 4000] : [700, 1500, 3000]
      for (const waitMs of lwaits) {
        client.write('block_dig', { status: 0, location: pos, face: 1 })
        const t0 = Date.now()
        while (Date.now() - t0 < waitMs) { bot.swingArm(); await sleep(170 + Math.random() * 260) }
        client.write('block_dig', { status: 2, location: pos, face: 1 })
        await sleep(450)
        const cur = bot.blockAt(pos)
        if (!cur || cur.name !== block.name) return true
      }
      return false
    }
    const waits = /ancient_debris|obsidian/.test(block.name) ? (hasPick ? [9800, 15000, 20000] : [20000, 28000]) : /stone|deepslate|concrete|_ore/.test(block.name) ? (hasPick ? [2700, 4500, 7000] : [7500, 10000, 14000]) : /_log$|_wood|planks|leaves/.test(block.name) ? [1200, 2400, 4200] : [800, 1700, 3200]
    for (const waitMs of waits) {
      try { bot.swingArm() } catch (_) {}
          await sleep(120)
          let face = 1
          try {
            const eye = bot.entity.position.offset(0, 1.62, 0)
            const fdx = eye.x - (pos.x + 0.5), fdy = eye.y - (pos.y + 0.5), fdz = eye.z - (pos.z + 0.5)
            if (Math.abs(fdx) >= Math.abs(fdy) && Math.abs(fdx) >= Math.abs(fdz)) face = fdx >= 0 ? 5 : 4
            else if (Math.abs(fdz) >= Math.abs(fdy)) face = fdz >= 0 ? 3 : 2
            else face = fdy >= 0 ? 1 : 0
          } catch (_) {}
          client.write('block_dig', { status: 0, location: pos, face })
      const t0 = Date.now()
      while (Date.now() - t0 < waitMs) { try { const pc = bot.blockAt(pos); if (pc && pc.name !== block.name && Date.now() - t0 > 350) break } catch (_) {} bot.swingArm(); await sleep(150 + Math.random() * 220) }
      client.write('block_dig', { status: 2, location: pos, face })
      await sleep(450)
      const cur = bot.blockAt(pos)
      if (!cur || cur.name !== block.name) return true
    }
  } catch (e) { log('digRaw err', e.message) }
  return false
}
function isAirBlock(b) { return !b || b.name === 'air' || b.name === 'cave_air' || b.name === 'void_air' }
function roomInfo() {
  if (!bot || !bot.entity) return null
  const Vec3 = require('vec3').Vec3
  const p = bot.entity.position
  let floorY = null
  for (let dy = 0; dy <= 4; dy++) {
    const b = bot.blockAt(new Vec3(Math.floor(p.x), Math.floor(p.y) - dy, Math.floor(p.z)))
    if (b && !isAirBlock(b)) { floorY = b.position.y; break }
  }
  if (floorY === null) return null
  const level = floorY + 1
  const sx = Math.floor(p.x), sz = Math.floor(p.z)
  const seen = new Set()
  const cols = []
  const q = [[sx, sz]]
  seen.add(sx + ',' + sz)
  while (q.length) {
    const [x, z] = q.shift()
    cols.push([x, z])
    if (cols.length > 4000) break
    for (const [nx, nz] of [[x + 1, z], [x - 1, z], [x, z + 1], [x, z - 1]]) {
      const k = nx + ',' + nz
      if (seen.has(k)) continue
      if (Math.abs(nx - sx) > 48 || Math.abs(nz - sz) > 48) continue
      const b = bot.blockAt(new Vec3(nx, level, nz))
      if (!isAirBlock(b)) continue
      seen.add(k); q.push([nx, nz])
    }
  }
  const counts = {}
  const firstY = {}
  for (const [x, z] of cols) {
    for (let dy = 1; dy <= 6; dy++) {
      const b = bot.blockAt(new Vec3(x, level + dy, z))
      if (b && !isAirBlock(b)) { counts[level + dy] = (counts[level + dy] || 0) + 1; firstY[x + ',' + z] = level + dy; break }
    }
  }
  const sortedYs = Object.keys(counts).map(Number).sort((a, b) => a - b)
  const targetY = sortedYs.length ? sortedYs[0] : null
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity
  for (const [x, z] of cols) {
    if (x < minX) minX = x; if (x > maxX) maxX = x
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z
  }
  return { cols, level, floorY, targetY, counts, firstY, minX, maxX, minZ, maxZ }
}
function logCount() {
  return bot.inventory.items().filter(i => /_log$|_wood$|planks/.test(i.name)).reduce((s, i) => s + i.count, 0)
}

async function mineBlocks(cmd) {
      const want = cmd.count || 1
      const match = cmd.match || 'deepslate'
      const radius = cmd.radius || 5
      const dropName = match === 'deepslate' ? 'cobbled_deepslate' : match
      const isMatch = (b) => b && b.name !== 'air' && b.name !== 'cave_air' && b.name !== 'void_air' && (b.name === match || b.name === dropName)
      const blacklist = new Set()
      const bkey = (b) => b.position.x + ',' + b.position.y + ',' + b.position.z
      const scan = (rad, dyMax) => {
        const base = bot.entity.position.floored()
        let best = null; let bd = 1e18
        for (let dx = -rad; dx <= rad; dx++) for (let dy = -dyMax; dy <= dyMax; dy++) for (let dz = -rad; dz <= rad; dz++) {
          const b = bot.blockAt(base.offset(dx, dy, dz))
          if (!isMatch(b) || blacklist.has(bkey(b))) continue
          let d = dx * dx + dz * dz + (dy < 0 ? dy * dy * 4 + 10 : dy * dy)
          if (b.name === match) d -= 1000
          if (d < bd) { bd = d; best = b }
        }
        return best
      }
      let got = 0
      for (let i = 0; i < want + 4 && got < want; i++) {
        let target = scan(radius, 4)
        if (!target) {
          const far = scan(24, 6)
          if (far) {
            log('digat: heading to nearest', far.name, 'at', far.position.toString())
            try { await gotoOnce(far.position.x, far.position.y, far.position.z, 2, 12000) } catch (_) {}
            target = scan(radius, 4)
            if (!target) blacklist.add(bkey(far))
          }
        }
        if (!target) { log('digat: no block matching', match); break }
        log('digat mining', target.name, 'at', target.position.toString())
        if (bot.entity.position.distanceTo(target.position) > 4.2) { try { await gotoOnce(target.position.x, target.position.y, target.position.z, 2, 10000) } catch (_) {} }
        let ok = false
        const tpos = target.position.clone()
        try {
          await bot.lookAt(tpos.offset(0.5, 0.5, 0.5), true)
          await equipBestFor(target)
          sanitizeItem(bot.heldItem)
          const client = bot._client
          try { bot.swingArm() } catch (_) {}
          await sleep(120)
          let face = 1
          try {
            const eye = bot.entity.position.offset(0, 1.62, 0)
            const fdx = eye.x - (tpos.x + 0.5), fdy = eye.y - (tpos.y + 0.5), fdz = eye.z - (tpos.z + 0.5)
            if (Math.abs(fdx) >= Math.abs(fdy) && Math.abs(fdx) >= Math.abs(fdz)) face = fdx >= 0 ? 5 : 4
            else if (Math.abs(fdz) >= Math.abs(fdy)) face = fdz >= 0 ? 3 : 2
            else face = fdy >= 0 ? 1 : 0
          } catch (_) {}
          client.write('block_dig', { status: 0, location: tpos, face })
          const t0 = Date.now()
          while (Date.now() - t0 < 7000) {
            try { await bot.lookAt(tpos.offset(0.5, 0.5, 0.5), true) } catch (_) {}
            bot.swingArm()
            await sleep(250)
            const cur = bot.blockAt(tpos)
            if (!cur || cur.name !== target.name) { ok = true; break }
          }
          try { client.write('block_dig', { status: 2, location: tpos, face }) } catch (_) {}
          if (!ok) { await sleep(400); const cur = bot.blockAt(tpos); ok = !cur || cur.name !== target.name }
        } catch (e) { log('digat dig err:', e.message) }
        log('digat result', ok, target.name)
        if (!ok) {
          blacklist.add(bkey(target))
          try {
            const bb2 = bot.entity.position.floored()
            let moved = false
            outer: for (let mx = -3; mx <= 3 && !moved; mx++) for (let mz = -3; mz <= 3 && !moved; mz++) {
              const c = bot.blockAt(bb2.offset(mx, 0, mz))
              if (c && (c.name === 'air' || c.name === 'cave_air')) { await gotoOnce(bb2.x + mx, bb2.y, bb2.z + mz, 0, 3000); moved = true }
            }
            if (moved) blacklist.clear()
          } catch (_) {}
          continue
        }
        got++
        try { const hasItem = Object.values(bot.entities).some(e => e && e.name === 'item' && e.position && bot.entity.position.distanceTo(e.position) < 3.5); if (hasItem) await gotoOnce(tpos.x, tpos.y, tpos.z, 0, 3000) } catch (_) {}
        await sleep(300)
      }
      log('digat done got', got, 'pos', bot.entity.position.toString())
      return got
    }
async function handle(cmd) {
  if (!bot) return
  try {
    log('CMD', JSON.stringify(cmd))
    lastCmdRealAt = Date.now()
    if (cmd.act === 'say') bot.chat(cmd.text)
    else if (cmd.act === 'goto' || cmd.act === 'nav') {
      let target = null
      if (cmd.name) {
        const e = findNamed(cmd.name)
        if (e) target = e.position
        else log('goto: player', cmd.name, 'not visible yet')
      }
      if (!target && cmd.ax !== undefined) target = { x: cmd.ax, y: cmd.ay ?? bot.entity.position.y, z: cmd.az }
      if (!target && cmd.x !== undefined) target = bot.entity.position.offset(cmd.x || 0, 0, cmd.z || 0)
      if (target) {
        log('goto ->', target.x, target.y, target.z)
        const ok = await navigateTo(target.x, target.y, target.z, { range: cmd.range || 2, timeout: Math.min(cmd.timeout || 15, 20), step: cmd.step || 18 })
        log('goto done ok=', ok, 'pos', bot.entity.position.toString())
      }
    } else if (cmd.act === 'follow') {
      const e = findNamed(cmd.name)
      if (e) { log('follow', cmd.name); bot.pathfinder.setGoal(new goals.GoalFollow(e, cmd.range || 3), true) }
      else log('follow: not visible', cmd.name)
    } else if (cmd.act === 'stop') bot.pathfinder.setGoal(null)
    else if (cmd.act === 'chop' || cmd.act === 'chopn') {
      const names = ['oak_log','birch_log','spruce_log','jungle_log','acacia_log','dark_oak_log','mangrove_log','cherry_log','pale_oak_log','crimson_stem','warped_stem']
      const want = cmd.act === 'chopn' ? (cmd.count || 4) : 1
      const dirx = cmd.dirx ?? 1, dirz = cmd.dirz ?? -1
      let got = 0, fails = 0, attempts = 0
      while (got < want && attempts < want * 8 + 8) {
        attempts++
        const block = bot.findBlock({ matching: (b) => names.includes(b.name), maxDistance: cmd.range || 48 })
        if (!block) {
          log('chopn: no log in range, teleport hopping (attempt ' + attempts + ')')
          try { bot.chat(attempts % 3 === 2 ? '/wild' : '/rtp') } catch (_) {}
          await sleep(3000)
          continue
        }
        log('chopn block at', block.position.toString(), block.name)
        await navigateTo(block.position.x, block.position.y, block.position.z, { range: 3.2, timeout: 75 })
        const b2 = bot.blockAt(block.position)
        if (!b2 || !names.includes(b2.name)) continue
        if (bot.entity.position.distanceTo(b2.position) > 4.5) { log('chopn: too far from block, re-approach'); continue }
        const before = logCount()
        try {
          await bot.lookAt(b2.position.offset(0.5, 0.5, 0.5), true)
          await equipBestFor(b2)
          sanitizeItem(bot.heldItem)
          const dp = bot.dig(b2); dp.catch(() => {})
          await Promise.race([dp, sleep((cmd.digTimeout || 10) * 1000)])
        } catch (e) {
          log('chopn dig err, raw fallback:', e.message)
          await digRaw(b2)
        }
        await sleep(350)
        const after = logCount()
        if (after > before) {
          got++; fails = 0
          log('chopn got', b2.name, 'wood items now', after)
        } else {
          fails++
          log('chopn dig denied/failed at', block.position.toString(), 'fails', fails)
          if (fails >= 2) {
            const p = bot.entity.position
            log('chopn trekking out of protected area')
            await navigateTo(p.x + dirx * 60, p.y, p.z + dirz * 60, { range: 4, timeout: 120, manual: true })
            fails = 0
          }
        }
      }
      log('chopn done got', got, 'inv:', bot.inventory.items().map(i => i.name + 'x' + i.count).join(', '))
    } else if (cmd.act === 'status') {
      log('STATUS pos', bot.entity.position.toString(), 'hp', bot.health, 'dim', bot.game.gameMode, 'ping', (function(){try{const pl=bot.players[bot.username]; return pl && pl.ping !== undefined ? pl.ping : '?'}catch(_){return '?'}}()), 'inv', bot.inventory.items().map(i => i.name + 'x' + i.count).join(', '))
    } else if (cmd.act === 'cmd') bot.chat(cmd.text)
    else if (cmd.act === 'rclick') { await bot.activateItem(); log('rclick done') }
    else if (cmd.act === 'eat') {
      if (!globalThis.__eatBusy) {
        globalThis.__eatBusy = true
        try {
          const n = cmd.count || 3
          globalThis.__eatFood0 = bot.food
          for (let i = 0; i < n; i++) {
            const FOODS = ['cooked_beef','cooked_porkchop','cooked_mutton','cooked_chicken','cooked_cod','cooked_salmon','cooked_rabbit','bread','baked_potato','golden_carrot','carrot','potato','apple','golden_apple','melon_slice','sweet_berries','cookie','pumpkin_pie','beetroot','kelp','dried_kelp','mushroom_stew','rabbit_stew','beetroot_soup']
            const food = bot.inventory.items().find(x => FOODS.includes(x.name))
            if (!food) { log('eat: no food'); break }
            await bot.equip(food, 'hand')
            try { clearControls() } catch (_) {}
            const foodBefore = bot.food
            let ateOk = false
            try { await Promise.race([bot.consume(), sleep(9000)]); if (bot.food > foodBefore) ateOk = true } catch (e) { log('eat consume err', e.message) }
            if (!ateOk && bot.food === foodBefore) { for (let attempt = 0; attempt < 3 && bot.food === foodBefore; attempt++) { try { bot.activateItem(); await sleep(1900); if (bot.food > foodBefore) ateOk = true; try { bot.deactivateItem() } catch (_) {} } catch (e) { log('eat activate err', e.message) } if (!ateOk) await sleep(250) } }
            if (bot.food === foodBefore) {
              try {
                globalThis.__useSeq = (globalThis.__useSeq || 0) + 1
                const t0 = Date.now()
                while (Date.now() - t0 < 3000) {
                  try { bot.swingArm() } catch (_) {}
                  try { bot._client.write('use_item', { hand: 0, sequence: globalThis.__useSeq++ }) } catch (e) { log('eat raw write err', e.message); break }
                  await sleep(250)
                  if (bot.food > foodBefore) break
                }
              } catch (e) { log('eat raw err', e.message) }
            }
            globalThis.__eatLastItem = food.name
            log('eat: tried', food.name, 'food', bot.food, 'hp', Math.round(bot.health * 10) / 10)
            await sleep(300)
            if (bot.food >= 18) break
          }
          log('eat done food', bot.food, 'hp', bot.health)
          try { brainWrite('brainxray.json', { ts: Date.now(), act: 'eat', item: (globalThis.__eatLastItem || '?'), foodBefore: globalThis.__eatFood0, foodAfter: bot.food, hp: Math.round(bot.health) }) } catch (_) {}
        } finally { globalThis.__eatBusy = false }
      }
    }
    else if (cmd.act === 'gear') { await equipGear(); log('gear done') }
    else if (cmd.act === 'digat') {
      const got = await mineBlocks(cmd)
      if (got > 0 && cmd.giveTo) {
        try {
          const q = findNamed(cmd.giveTo)
          const dn = cmd.drop || (cmd.match === 'deepslate' ? 'cobbled_deepslate' : cmd.match)
          const it = bot.inventory.items().find(x => x.name === dn)
          if (q && it && bot.entity.position.distanceTo(q.position) <= 20) {
            await bot.lookAt(q.position.offset(0, 1.2, 0), true)
            await bot.toss(it.type, it.metadata, Math.min(got, it.count))
            log('digat tossed', got, dn, 'to', cmd.giveTo)
          } else log('digat give: target not near or no item', !!q, !!it)
        } catch (e) { log('digat give err', e.message) }
      }
    }
    else if (cmd.act === 'fetch') {
      const name = cmd.name || 'quack'
      let q = findNamed(name)
      if (!q) {
        try { bot.chat('/tpa ' + name); log('fetch: tpa sent to', name) } catch (_) {}
        const ft0 = Date.now()
        while (Date.now() - ft0 < 20000 && !q) { await sleep(1000); q = findNamed(name) }
      }
      if (!q) log('fetch: player not reachable', name)
      else {
        try { await gotoOnce(q.position.x, q.position.y, q.position.z, 2, 12000) } catch (_) {}
        const got = await mineBlocks(cmd)
        q = findNamed(name)
        const dropMap = { deepslate: 'cobbled_deepslate', stone: 'cobblestone', iron_ore: 'raw_iron', deepslate_iron_ore: 'raw_iron', gold_ore: 'raw_gold', deepslate_gold_ore: 'raw_gold', diamond_ore: 'diamond', deepslate_diamond_ore: 'diamond', coal_ore: 'coal', deepslate_coal_ore: 'coal', copper_ore: 'raw_copper', deepslate_copper_ore: 'raw_copper', lapis_ore: 'lapis_lazuli', deepslate_lapis_ore: 'lapis_lazuli', redstone_ore: 'redstone', deepslate_redstone_ore: 'redstone', emerald_ore: 'emerald', deepslate_emerald_ore: 'emerald' }
        const dn = cmd.drop || dropMap[cmd.match] || cmd.match
        const it = bot.inventory.items().find(x => x.name === dn)
        if (got > 0 && q && it) {
          try {
            await bot.lookAt(q.position.offset(0, 1.2, 0), true)
            await bot.toss(it.type, it.metadata, Math.min(got, it.count))
            log('fetch tossed', got, dn, 'to', name)
          } catch (e) { log('fetch toss err', e.message) }
        }
        log('fetch done got', got, 'pos', bot.entity.position.toString())
      }
    }
    else if (cmd.act === 'scanall') {
      const p = bot.entity.position
      const base = p.floored()
      const dirs = { N: [0, -1], S: [0, 1], E: [1, 0], W: [-1, 0], NE: [1, -1], NW: [-1, -1], SE: [1, 1], SW: [-1, 1] }
      const around = {}
      for (const k in dirs) { const bb = bot.blockAt(base.offset(dirs[k][0], 0, dirs[k][1])); around[k] = bb ? bb.name : '?' }
      const eyeB = bot.blockAt(base.offset(0, 1, 0))
      const ents = Object.values(bot.entities).filter(e => e && e !== bot.entity && e.position && p.distanceTo(e.position) <= 32).sort((x, y) => p.distanceTo(x.position) - p.distanceTo(y.position)).slice(0, 8).map(e => (e.username || e.name || '?') + '@' + p.distanceTo(e.position).toFixed(0) + 'm')
      const targets = ['iron_ore', 'deepslate_iron_ore', 'diamond_ore', 'deepslate_diamond_ore', 'gold_ore', 'deepslate_gold_ore']
      const rad = cmd.radius || 24, dyMax = 16
      const isAirName = n => n === 'air' || n === 'cave_air' || n === 'void_air'
      const Vec3 = require('vec3').Vec3
      const v = new Vec3(base.x, base.y, base.z)
      let iter = 0
      const ores = {}
      for (let dx = -rad; dx <= rad; dx++) for (let dz = -rad; dz <= rad; dz++) {
        if (dx * dx + dz * dz > rad * rad) continue
        for (let dy = -dyMax; dy <= dyMax; dy++) {
          v.x = base.x + dx; v.y = base.y + dy; v.z = base.z + dz
          if ((++iter & 16383) === 0) await sleep(0)
          const bb = bot.blockAt(v)
          if (!bb || !targets.includes(bb.name)) continue
          const bx = bb.position.x, by = bb.position.y, bz = bb.position.z
          let exp = false
          for (const off of [[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]]) {
            v.x = bx + off[0]; v.y = by + off[1]; v.z = bz + off[2]
            const nb = bot.blockAt(v)
            if (nb && isAirName(nb.name)) { exp = true; break }
          }
          if (!exp) continue
          ores[bb.name] = ores[bb.name] || { n: 0, nearest: null }
          ores[bb.name].n++
          const d = Math.round(Math.sqrt(dx * dx + dy * dy + dz * dz))
          if (!ores[bb.name].nearest || d < ores[bb.name].nearest.d) ores[bb.name].nearest = { x: bx, y: by, z: bz, d }
        }
      }
      const out = { ts: Date.now(), timeOfDay: (bot.time && bot.time.timeOfDay) || -1, pos: [+p.x.toFixed(1), +p.y.toFixed(1), +p.z.toFixed(1)], hp: Math.round(bot.health), food: Math.round(bot.food), inv: bot.inventory.items().map(i => i.name + 'x' + i.count).join(','), around, eyeLevel: eyeB ? eyeB.name : '?', ents, ores }
      brainWrite('brainscan.json', out)
      log('SCANALL pos', out.pos.join(','), 'hp', out.hp, 'food', out.food, 'ores', JSON.stringify(ores))
    }
    else if (cmd.act === 'xray') {
      const targets = cmd.targets || ['iron_ore','deepslate_iron_ore','diamond_ore','deepslate_diamond_ore','gold_ore','deepslate_gold_ore','copper_ore','deepslate_copper_ore','coal_ore','deepslate_coal_ore','lapis_ore','deepslate_lapis_ore','redstone_ore','deepslate_redstone_ore','emerald_ore','deepslate_emerald_ore']
      const rad = cmd.radius || 32
      const dyMax = cmd.dy || 20
      const exposedOnly = cmd.exposed !== false
      const base = bot.entity.position.floored()
      const found = {}
      const counts = {}
      for (const t of targets) found[t] = []
      const isAirName = n => n === 'air' || n === 'cave_air' || n === 'void_air'
      const Vec3 = require('vec3').Vec3
      const v = new Vec3(base.x, base.y, base.z)
      let iter = 0
      for (let dx = -rad; dx <= rad; dx++) for (let dz = -rad; dz <= rad; dz++) {
        if (dx * dx + dz * dz > rad * rad) continue
        for (let dy = -dyMax; dy <= dyMax; dy++) {
          v.x = base.x + dx; v.y = base.y + dy; v.z = base.z + dz
          if ((++iter & 16383) === 0) await sleep(0)
          const b = bot.blockAt(v)
          if (!b || !(b.name in found)) continue
          const bx = b.position.x, by = b.position.y, bz = b.position.z
          if (exposedOnly) {
            let exp = false
            for (const off of [[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]]) {
              v.x = bx + off[0]; v.y = by + off[1]; v.z = bz + off[2]
              const nb = bot.blockAt(v)
              if (nb && isAirName(nb.name)) { exp = true; break }
            }
            if (!exp) continue
          }
          counts[b.name] = (counts[b.name] || 0) + 1
          const arr = found[b.name]
          arr.push({ x: bx, y: by, z: bz, d: Math.round(Math.sqrt(dx * dx + dy * dy + dz * dz)) })
          arr.sort((a, c) => a.d - c.d)
          if (arr.length > 4) arr.length = 4
        }
      }
      const out = { ts: Date.now(), timeOfDay: (bot.time && bot.time.timeOfDay) || -1, pos: [base.x, base.y, base.z], exposedOnly, counts, nearest: found }
      for (const t of targets) if (counts[t]) log('XRAY', t, 'x' + counts[t], JSON.stringify(found[t]))
      log('XRAY done center', base.toString(), 'radius', rad, 'exposedOnly', exposedOnly)
      brainWrite('brainxray.json', out)
    }
    else if (cmd.act === 'digup') {
      const n = cmd.count || 1
      for (let i = 0; i < n; i++) {
        const p = bot.entity.position
        const tp = p.offset(0, cmd.dy || 3, 0)
        const b = bot.blockAt(tp)
        if (!b || b.name === 'air' || b.name === 'cave_air' || b.name === 'void_air') { log('digup: air above head'); break }
        log('digup mining', b.name, 'at', tp.toString())
        let ok = false
        try {
          await bot.lookAt(tp.offset(0.5, 0.5, 0.5), true)
          await equipBestFor(b)
          sanitizeItem(bot.heldItem)
          const dp = bot.dig(b); dp.catch(() => {})
          await Promise.race([dp, sleep(25000)])
          const cur = bot.blockAt(tp)
          ok = !cur || cur.name !== b.name
          if (!ok) ok = await digRaw(b)
        } catch (e) { log('digup dig err, raw fallback:', e.message); ok = await digRaw(b) }
        log('digup result', ok)
        if (!ok) break
        await sleep(600)
      }
      log('digup done pos', bot.entity.position.toString())
    }
    else if (cmd.act === 'reflex') { globalThis.__reflexOn = cmd.on !== false; if (!globalThis.__reflexOn) { try { stopMove() } catch (_) {} } log('reflex toggled', globalThis.__reflexOn) }
    else if (cmd.act === 'rcraft') {
      const mcDataR = (() => { try { return require('minecraft-data')(bot.version) } catch (_) { return null } })()
      const wantN = cmd.item, wantC = Math.min(cmd.count || 1, 64)
      const itDef = mcDataR && mcDataR.itemsByName[wantN]
      let res = { ok: false, err: 'unknown item' }
      if (itDef) {
        try { await syncInvWindow() } catch (_) {}
        const recsAll2 = bot.recipesAll(itDef.id, 0, null).filter(r => !r.requiresTable)
        const satOf = (rec) => { const need = {}; const add = (c) => { if (c && c.id >= 0) need[c.id] = (need[c.id] || 0) + ((c.count && c.count > 0) ? c.count : 1) }; if (rec.inShape && rec.inShape.length) rec.inShape.forEach(row => row.forEach(add)); else (rec.ingredients || []).forEach(add); const ks = Object.keys(need); return ks.length > 0 && ks.every(idS => invCountById(+idS) >= need[idS]) }
        const recsSat = recsAll2.filter(satOf)
        const recs = recsSat.length ? recsSat : recsAll2
        const before = invCountById(itDef.id)
        if (recs.length) {
          let made = 0
          try { made = await rawCraft2x2(recs[0], Math.ceil(wantC / (recs[0].result.count || 1))) } catch (e) { res = { ok: false, err: 'throw ' + String(e.message || e).slice(0, 160), dbg: (globalThis.__craftDbg || []).slice(-24) } }
          res = { ok: invCountById(itDef.id) >= before + wantC, made, before, after: invCountById(itDef.id), dbg: (globalThis.__craftDbg || []).slice(-24) }
        } else res = { ok: false, err: 'no 2x2 recipe' }
      }
      try { brainWrite('brainxray.json', { ts: Date.now(), act: 'rcraft', item: wantN, ...res }) } catch (_) {}
      log('rcraft', wantN, JSON.stringify(res))
    }
    else if (cmd.act === 'rtp') { try { bot.chat('/rtp') } catch (e) { log('rtp err', e.message) } log('rtp sent') }
    else if (cmd.act === 'invdump') {
      try { await syncInvWindow() } catch (_) {}
      const slots = []
      for (let i = 0; i < 46; i++) { const sIt = bot.inventory.slots[i]; slots.push(sIt ? i + ':' + sIt.type + 'x' + sIt.count : i + ':-') }
      const cuD = curItem()
      brainWrite('brainxray.json', { ts: Date.now(), act: 'invdump', slots: slots.join(' '), cursor: cuD ? cuD.type + 'x' + cuD.count : '-', held: bot.heldItem ? bot.heldItem.type + 'x' + bot.heldItem.count : '-', sid: sidFor(0), sidByWin: globalThis.__sidByWin || {} })
      log('invdump done')
    }
    else if (cmd.act === 'placeat') {
      const Vec3 = require('vec3').Vec3
      const want = cmd.item || 'crafting_table'
      let res = { ok: false, err: 'no item' }
      try { await normalizeInvWindow() } catch (_) {}
      try { await syncInvWindow() } catch (_) {}
      const findIt = () => bot.inventory.items().find(i => i.name === want)
      const it = findIt()
      if (it) {
        try {
          await equipHandVerified(want)
          const cuH = curItem()
          if (!bot.heldItem || bot.heldItem.name !== want) res = { ok: false, err: 'held mismatch ' + (bot.heldItem ? bot.heldItem.name : 'none'), cursor: cuH ? cuH.name + 'x' + cuH.count : '-' }
          else {
            const ref = bot.blockAt(new Vec3(cmd.x, cmd.y, cmd.z))
            if (!ref || ref.name === 'air' || ref.name === 'cave_air') res = { ok: false, err: 'no ref block' }
            else {
              const fv = new Vec3(cmd.dx || 0, cmd.dy === undefined ? 1 : cmd.dy, cmd.dz || 0)
              let rp = await rawPlace(ref.position, fv, want)
              if (!rp.verified) {
                await sleep(900)
                let lagOk = false
                try { const lb = bot.blockAt(ref.position.plus(fv)); lagOk = !!(lb && lb.name === want) } catch (_) {}
                if (lagOk) rp.verified = true
                else if (findIt()) {
                  await equipHandVerified(want)
                  if (bot.heldItem && bot.heldItem.name === want) rp = await rawPlace(ref.position, fv, want)
                }
              }
              const tgt = ref.position.plus(fv)
              let afterN = '?'
              try { const ab = bot.blockAt(tgt); afterN = ab ? ab.name : 'null' } catch (_) {}
              const cuE = curItem()
              res = { ok: rp.verified, acked: rp.acked, ms: rp.ms, err: rp.err || '', target: [tgt.x, tgt.y, tgt.z], after: afterN, held: rp.held || '?', cursor: cuE ? cuE.name + 'x' + cuE.count : '-', teOk: globalThis.__teOk || 0, teErr: globalThis.__teErr || '' }
            }
          }
        } catch (e) { res = { ok: false, err: String(e.message || e).slice(0, 140) } }
      }
      try { res.eqDbg = (globalThis.__eqDbg || []).slice(-14); brainWrite('brainxray.json', { ts: Date.now(), act: 'placeat', item: cmd.item, ...res }) } catch (_) {}
      log('placeat', cmd.item, JSON.stringify(res))
    }
    else if (cmd.act === 'pillar') {
      const Vec3 = require('vec3').Vec3
      const n = Math.min(Math.max(cmd.count || 1, 1), 24)
      let placed = 0, perr = ''
      try {
        for (let i = 0; i < n; i++) {
          if (!bot || !bot.entity) { perr = 'offline'; break }
          const pref = ['cobbled_deepslate', 'stone', 'dirt', 'grass_block', 'cobblestone', 'oak_planks', 'spruce_planks', 'acacia_planks', 'oak_log', 'spruce_log', 'acacia_log', 'deepslate', 'netherrack']
          let blk = null
          for (const nm of pref) { blk = bot.inventory.items().find(x => x.name === nm); if (blk) break }
          if (!blk) blk = bot.inventory.items().find(x => x.name === 'oak_fence' || /_planks$|_log$/.test(x.name))
          if (!blk) { perr = 'no placeable block'; break }
          await equipHandVerified(blk.name)
          const yBefore = bot.entity.position.y
          let lvlOk = false
          for (let att = 0; att < 3 && !lvlOk; att++) {
            const feet = bot.entity.position.floored()
            const below = bot.blockAt(new Vec3(feet.x, feet.y - 1, feet.z))
            if (!below || below.name === 'air' || below.name === 'cave_air' || below.name === 'void_air') { perr = 'no floor below ' + feet.x + ',' + feet.y + ',' + feet.z; break }
            bot.setControlState('jump', true)
            await sleep(180)
            const rp = await rawPlace(below, new Vec3(0, 1, 0), blk.name)
            globalThis.__pillarMs = rp.ms || 0
            await sleep(200)
            bot.setControlState('jump', false)
            if (rp.verified) { lvlOk = true; placed++ }
            else await sleep(450)
          }
          if (!lvlOk) { if (!perr) perr = 'place refused after 3 tries'; break }
          await sleep(450)
          if (bot.entity.position.y < yBefore + 0.4) { perr = 'no rise after place #' + placed; break }
        }
      } catch (e) { perr = String(e.message || e).slice(0, 160) }
      try { brainWrite('brainxray.json', { ts: Date.now(), act: 'pillar', placed, err: perr, ms: globalThis.__pillarMs || 0, pos: bot.entity.position.toString() }) } catch (_) {}
      log('pillar done placed', placed, 'err', perr)
    }
    else if (cmd.act === 'expandup') {
      const r = cmd.r || 2
      const ccx = Math.floor(cmd.cx ?? bot.entity.position.x)
      const ccz = Math.floor(cmd.cz ?? bot.entity.position.z)
      let mined = 0, tried = 0, skipped = 0
      for (let dx = -r; dx <= r; dx++) for (let dz = -r; dz <= r; dz++) {
        if (!bot || !bot.entity) { log('expandup aborted: offline'); break }
        lastCmdRealAt = Date.now()
        const tx = ccx + dx, tz = ccz + dz
        const fy = Math.floor(bot.entity.position.y)
        let b = null
        for (let dy = 2; dy <= 5; dy++) {
          const cand = bot.blockAt(new (require('vec3').Vec3)(tx, fy + dy, tz))
          if (cand && cand.name !== 'air' && cand.name !== 'cave_air' && cand.name !== 'void_air') { b = cand; break }
        }
        if (!b) { skipped++; continue }
        tried++
        if (bot.entity.position.distanceTo(b.position) > 3.4) {
          await gotoOnce(tx + 0.5, fy, tz + 0.5, 1.4, 8000)
        }
        lastCmdRealAt = Date.now()
        const ok = await digRaw(b)
        if (ok) mined++
        log('expandup', tx, tz, ok ? 'OK' : 'FAIL', 'mined', mined)
        await sleep(250)
      }
      log('expandup done mined', mined, 'tried', tried, 'skipped', skipped, 'pos', bot.entity.position.toString())
    }
    else if (cmd.act === 'scanroom') {
      const info = roomInfo()
      if (!info) log('scanroom failed: no roomInfo')
      else log('scanroom cols', info.cols.length, 'bounds x', info.minX, info.maxX, 'z', info.minZ, info.maxZ, 'floorY', info.floorY, 'level', info.level, 'ceilingModeY', info.targetY, 'counts', JSON.stringify(info.counts))
    }
    else if (cmd.act === 'expandceil') {
      const info = roomInfo()
      if (!info || info.targetY === null) { log('expandceil failed: no roomInfo') }
      else {
        const Vec3 = require('vec3').Vec3
        let targetY = info.targetY
        const level = info.level
        let cols = info.cols
        if (cmd.minX !== undefined) {
          cols = cols.filter(([x, z]) => x >= cmd.minX && x <= cmd.maxX && z >= cmd.minZ && z <= cmd.maxZ)
          const ys = cols.map(([x, z]) => info.firstY[x + ',' + z]).filter(v => v !== undefined)
          if (ys.length) targetY = Math.min(...ys)
        }
        log('expandceil start cols', cols.length, 'targetY', targetY, 'level', level)
        const byX = {}
        for (const [x, z] of cols) { (byX[x] = byX[x] || []).push(z) }
        const xs = Object.keys(byX).map(Number).sort((a, b) => a - b)
        let mined = 0, skippedAir = 0, failed = 0, tried = 0
        outer:
        for (let xi = 0; xi < xs.length; xi++) {
          const x = xs[xi]
          const zs = byX[x].slice().sort((a, b) => xi % 2 === 0 ? a - b : b - a)
          for (const z of zs) {
            if (!bot || !bot.entity) { log('expandceil aborted: offline mined', mined); break outer }
            lastCmdRealAt = Date.now()
            let b = bot.blockAt(new Vec3(x, targetY, z))
            if (!b || isAirBlock(b) || b.name === 'bedrock') { skippedAir++; continue }
            tried++
            if (bot.entity.position.distanceTo(new Vec3(x + 0.5, targetY + 0.5, z + 0.5)) > 3.4) {
              await gotoOnce(x + 0.5, level, z + 0.5, 1.4, 8000)
              if (!bot || !bot.entity) { log('expandceil aborted: offline after goto'); break outer }
              b = bot.blockAt(new Vec3(x, targetY, z))
              if (!b || isAirBlock(b)) { skippedAir++; continue }
            }
            lastCmdRealAt = Date.now()
            let ok = false
            try { ok = await digRaw(b) } catch (e) { log('expandceil dig err', e.message); ok = await digRaw(b) }
            if (ok) mined++; else failed++
            if (tried % 10 === 0 || !ok) log('expandceil', x, z, ok ? 'OK' : 'FAIL', 'mined', mined, 'failed', failed)
            await sleep(200)
          }
        }
        log('expandceil done mined', mined, 'tried', tried, 'skippedAir', skippedAir, 'failed', failed, 'pos', bot && bot.entity ? bot.entity.position.toString() : 'offline')
      }
    }
    else if (cmd.act === 'give') {
      const food = bot.inventory.items().find(x => x.name === 'cooked_beef') || bot.inventory.items().find(x => /cooked_beef|cooked_porkchop|bread|cooked_chicken/.test(x.name))
      if (!food) log('give: no food in inventory')
      else {
        const n = cmd.count || Math.floor(food.count / 2)
        const q = findNamed('quack')
        log('give: tossing', n, food.name, 'for quack, quackVisible', !!q)
        try { if (q) bot.lookAt(q.position.offset(0, 1.2, 0), true) } catch (_) {}
        const fresh = bot.inventory.items().find(i => i.name === food.name) || food
        const before = bot.inventory.items().filter(i => i.name === food.name).reduce((s, i) => s + i.count, 0)
        try {
          await bot.clickWindow(fresh.slot, 1, 0)
          await sleep(300)
          await bot.clickWindow(-999, 0, 0)
          await sleep(300)
          try { await bot.closeWindow(bot.currentWindow || bot.inventory) } catch (_) {}
        } catch (e) { log('give cursor drop err, toss fallback:', e.message); const f2 = bot.inventory.items().find(i => i.name === food.name); if (f2) await bot.toss(f2.type, f2.metadata, n) }
        log('give dropped approx', before - bot.inventory.items().filter(i => i.name === food.name).reduce((s, i) => s + i.count, 0))
        const left = bot.inventory.items().filter(i => i.name === food.name).reduce((s, i) => s + i.count, 0)
        log('give done, food left', left)
      }
    }
    else if (cmd.act === 'toss') {
      const pat = cmd.item || '_log|_stem|planks'
      const it = bot.inventory.items().find(i => new RegExp(pat).test(i.name))
      if (!it) { log('toss: no item matching', pat) }
      else {
        const n = cmd.count || 1
        try {
          try { const qq = findNamed('quack'); if (qq) await bot.lookAt(qq.position.offset(0, 1.2, 0), true); else await bot.lookAt(bot.entity.position.offset(0, 0.5, -6), true) } catch (_) {}
          try { bot.setControlState('sprint', true); bot.setControlState('forward', true); log('toss: sprinting while dropping') } catch (_) {}
          await bot.toss(it.type, it.metadata, n)
          log('toss tossed', n, it.name, 'for quack - dropped mid-stride')
          await sleep(1000)
          clearControls()
        } catch (e) { log('toss err', e.message) }
      }
    }
    else if (cmd.act === 'menu') {
      const it = bot.inventory.items().find(i => i.name === cmd.item) || bot.heldItem
      if (it) await bot.equip(it, 'hand')
      await bot.activateItem()
      await new Promise(r => setTimeout(r, 900))
      const w = bot.currentWindow
      if (w) dumpWindow(w)
      else log('menu: no window opened')
    }
    else if (cmd.act === 'menuclick') {
      await bot.clickWindow(cmd.slot, 0, 0)
      log('menuclick slot', cmd.slot, 'done')
      await new Promise(r => setTimeout(r, 900))
      const w = bot.currentWindow
      if (w) { log('window still open:', w.type); dumpWindow(w) }
    }
    else if (cmd.act === 'dumpwin') {
      const w = bot.currentWindow
      if (w) dumpWindow(w)
      else log('dumpwin: no window')
    }
    else if (cmd.act === 'closewin') { try { bot.closeWindow(bot.currentWindow) } catch (e) {} log('closed window') }
    else if (cmd.act === 'walk') {
      const dx = cmd.dx || 0, dz = cmd.dz || 0
      const yaw = Math.atan2(-dx, dz)
      await bot.look(yaw, 0, true)
      bot.setControlState('forward', true)
      bot.setControlState('sprint', true)
      if (cmd.jump) bot.setControlState('jump', true)
      await new Promise(r => setTimeout(r, cmd.ms || 3000))
      bot.setControlState('forward', false); bot.setControlState('sprint', false); bot.setControlState('jump', false)
      log('walk done pos', bot.entity.position.toString())
    }
    else if (cmd.act === 'blocks') {
      const p = bot.entity.position
      const counts = {}
      for (let x = -2; x <= 2; x++) for (let y = -1; y <= 3; y++) for (let z = -2; z <= 2; z++) {
        const b = bot.blockAt(p.offset(x, y, z))
        if (b) counts[b.name] = (counts[b.name] || 0) + 1
      }
      log('BLOCKS around:', JSON.stringify(counts))
      // what is directly ahead at eye level, various dirs
      for (const [name, dyaw] of [['ahead',0],['back',Math.PI],['left',Math.PI/2],['right',-Math.PI/2]]) {
        const dir = new (require('vec3').Vec3)(Math.sin(bot.entity.yaw + dyaw), 0, Math.cos(bot.entity.yaw + dyaw))
        // note: mineflayer yaw convention handled approximately
        const b = bot.blockAt(p.offset(Math.round(dir.x*2), 0, Math.round(dir.z*2)))
        log(' block', name, b ? b.name : '?')
      }
    }
    else if (cmd.act === 'entities') {
      const me = bot.entity.position
      const list = Object.values(bot.entities).filter(e => e && e.position && me.distanceTo(e.position) < (cmd.range || 64))
      list.sort((a, b) => me.distanceTo(a.position) - me.distanceTo(b.position))
      log('ENTITIES near (' + list.length + '):')
      for (const e of list.slice(0, 40)) {
        log(' ent', e.name || e.username || e.type, '|', e.type, '| id', e.id, '| pos', e.position.toString(), '| dist', me.distanceTo(e.position).toFixed(1))
      }
    }
    else if (cmd.act === 'useent') {
      const e = Object.values(bot.entities).find(x => x && x.id === cmd.id)
      if (e) { await bot.lookAt(e.position.offset(0, 1.8, 0), true); await bot.activateEntity(e); log('useent', e.id, 'done') }
      else log('useent: entity', cmd.id, 'not found')
    }
    else if (cmd.act === 'eq') {
      const it = bot.inventory.items().find(i => i.name === cmd.item)
      if (it) await bot.equip(it, 'hand')
      log('eq done')
    }
    else if (cmd.act === 'mode') { wantMode = cmd.mode; log('wantMode ->', wantMode); navToMode() }
    else if (cmd.act === 'sense') {
      const Vec3 = require('vec3').Vec3
      const p = bot.entity.position
      const yaw = bot.entity.yaw || 0
      const ydeg = ((yaw * 180 / Math.PI) % 360 + 360) % 360
      const compass = ['south', 'south-west', 'west', 'north-west', 'north', 'north-east', 'east', 'south-east'][Math.round(ydeg / 45) % 8]
      log('SENSE pos', p.toString(), 'facing ~' + compass, 'yawDeg', Math.round(ydeg), 'hp', Math.round(bot.health), 'food', bot.food)
      try { const cb = bot.blockAtCursor(6); log('SENSE lookingAt', cb ? cb.name + ' @ ' + cb.position.toString() : 'nothing in 6m') } catch (e) { log('SENSE lookingAt err', e.message) }
      const around = {}
      for (const [nm, dx, dz] of [['N',0,-3],['S',0,3],['E',3,0],['W',-3,0],['NE',2,-2],['NW',-2,-2],['SE',2,2],['SW',-2,2]]) {
        const b = bot.blockAt(new Vec3(Math.floor(p.x) + dx, Math.floor(p.y) + 1, Math.floor(p.z) + dz))
        around[nm] = b ? b.name : '?'
      }
      log('SENSE around3:', JSON.stringify(around))
      const ents = Object.values(bot.entities).filter(e => e && e.position && p.distanceTo(e.position) < 40 && e.id !== bot.entity.id)
      ents.sort((a, b) => p.distanceTo(a.position) - p.distanceTo(b.position))
      for (const e of ents.slice(0, 8)) {
        const dx = e.position.x - p.x, dz = e.position.z - p.z
        log('SENSE ent', e.name || e.username || e.type, e.type, 'dist', p.distanceTo(e.position).toFixed(1), 'dE', dx.toFixed(1), 'dN', (-dz).toFixed(1))
      }
    }
    else if (cmd.act === 'look') {
      const Vec3 = require('vec3').Vec3
      const p = bot.entity.position.clone()
      const yaw = bot.entity.yaw || 0
      const R = Math.min(Math.max(cmd.range || 8, 3), 14)
      const sym = (name) => {
        if (/planks|wood|log|stem/.test(name)) return 'P'
        if (/leaves/.test(name)) return 'o'
        if (/water/.test(name)) return 'w'
        if (/lava|fire/.test(name)) return '!'
        if (/dirt|farmland|grass_block|mud/.test(name)) return 'd'
        if (/sand|gravel|clay/.test(name)) return 's'
        if (/stone|deepslate|obsidian|netherrack|bedrock|cobble|andesite|diorite|granite/.test(name)) return '#'
        if (/glass/.test(name)) return 'G'
        if (/torch|lantern|candle/.test(name)) return '*'
        return '+'
      }
      log('LOOK yawDeg', Math.round(((yaw * 180 / Math.PI) % 360 + 360) % 360), 'range', R, '(rows=top..bottom +2..-1, cols=left..right vision)')
      for (let lvl = 2; lvl >= -1; lvl--) {
        let row = 'L' + lvl + ' '
        for (const off of [-0.55, -0.28, 0, 0.28, 0.55]) {
          const a = yaw + off
          const dx = Math.sin(a), dz = Math.cos(a)
          let ch = '.'
          for (let d = 1; d <= R; d += 0.5) {
            const bx = Math.floor(p.x + dx * d), by = Math.floor(p.y) + lvl, bz = Math.floor(p.z + dz * d)
            const b = bot.blockAt(new Vec3(bx, by, bz))
            if (b && b.name !== 'air' && b.name !== 'cave_air' && b.name !== 'void_air') { ch = sym(b.name); break }
          }
          row += ch
        }
        log('LOOK ' + row)
      }
    }
    else if (cmd.act === 'dump') {
      const Vec3 = require('vec3').Vec3
      const R = Math.min(Math.max(cmd.radius || 8, 2), 16)
      const base = bot.entity.position.floored()
      const solids = {}
      const isAirN = n => n === 'air' || n === 'cave_air' || n === 'void_air'
      for (let dx = -R; dx <= R; dx++) for (let dz = -R; dz <= R; dz++) for (let dy = -4; dy <= 5; dy++) {
        const b = bot.blockAt(new Vec3(base.x + dx, base.y + dy, base.z + dz))
        if (b && !isAirN(b.name)) { (solids[b.name] = solids[b.name] || []).push([b.position.x, b.position.y, b.position.z]) }
      }
      brainWrite('brainxray.json', { ts: Date.now(), act: 'dump', pos: [base.x, base.y, base.z], radius: R, solids })
      log('dump done solidtypes', Object.keys(solids).length, 'center', base.toString())
    }
    else if (cmd.act === 'digpos') {
      const Vec3 = require('vec3').Vec3
      const tp = new Vec3(Math.floor(cmd.x), Math.floor(cmd.y), Math.floor(cmd.z))
      const b = bot.blockAt(tp)
      let ok = false, nm = b ? b.name : '?'
      if (b && b.name !== 'air' && b.name !== 'cave_air' && b.name !== 'void_air' && b.name !== 'bedrock') ok = await digRaw(b)
      brainWrite('brainxray.json', { ts: Date.now(), act: 'digpos', target: [tp.x, tp.y, tp.z], name: nm, ok, pos: bot.entity.position.toString() })
      log('digpos', tp.toString(), nm, ok)
    }
    else if (cmd.act === 'loot') {
      const res = { ok: false, err: '' }
      try {
        const cnames = ['chest', 'trapped_chest', 'barrel', 'shulker_box', 'ender_chest']
        let blk = null
        try { blk = bot.findBlock({ matching: b => b && cnames.includes(b.name), maxDistance: Math.min(cmd.radius || 24, 48) }) } catch (_) {}
        if (!blk) res.err = 'no container found'
        else {
          if (bot.entity.position.distanceTo(blk.position) > 4.2) { try { await gotoOnce(blk.position.x + 0.5, blk.position.y, blk.position.z + 0.5, 2, 12000) } catch (_) {} }
          try { await bot.lookAt(blk.position.offset(0.5, 0.5, 0.5), true) } catch (_) {}
          let w = null
          try { w = await Promise.race([bot.openBlock(blk), sleep(12000)]) } catch (e) { res.err = 'open err ' + String(e.message || e).slice(0, 100) }
          if (!w && bot.currentWindow) w = bot.currentWindow
          if (!w || !bot.currentWindow) { if (!res.err) res.err = 'open failed/timeout' }
          else {
            await sleep(400)
            try { await syncWindowW(w.id) } catch (_) {}
            const wid = w.id
            const invStart = w.inventoryStart !== undefined ? w.inventoryStart : ((w.slots.length || 0) - 36)
            const before = []
            for (let s = 0; s < invStart; s++) { const it = w.slots[s]; if (it) before.push(it.name + 'x' + it.count) }
            res.found = before.slice()
            res.at = blk.position.toString(); res.blockName = blk.name
            const invBefore = {}
            try { for (const i of bot.inventory.items()) invBefore[i.name] = (invBefore[i.name] || 0) + i.count } catch (_) {}
            const took = []
            for (let s = 0; s < invStart; s++) {
              const it0 = w.slots[s]
              if (!it0) continue
              const nm = it0.name, ct = it0.count, tp = it0.type
              let done = false
              try { done = await clickVerify(s, 0, 1, () => !w.slots[s], 2, wid) } catch (_) {}
              await sleep(90)
              if (done || !w.slots[s]) { took.push(nm + 'x' + ct); continue }
              try {
                const got = await clickVerify(s, 0, 0, () => { const cu = curItemW(); return cu && cu.type === tp }, 2, wid)
                if (got) {
                  const t = firstEmptyWinSlot(w)
                  if (t >= 0 && await clickVerify(t, 0, 0, () => !curItemW(), 2, wid)) took.push(nm + 'x' + ct)
                }
              } catch (_) {}
            }
            try { await normalizeWindowW(wid) } catch (_) {}
            try { await syncWindowW(wid) } catch (_) {}
            const after = []
            for (let s = 0; s < invStart; s++) { const it = w.slots[s]; if (it) after.push(it.name + 'x' + it.count) }
            const invAfter = {}
            try { for (const i of bot.inventory.items()) invAfter[i.name] = (invAfter[i.name] || 0) + i.count } catch (_) {}
            const gained = {}
            for (const k in invAfter) { const d = invAfter[k] - (invBefore[k] || 0); if (d) gained[k] = d }
            res.ok = true; res.took = took; res.leftInBox = after; res.gained = gained
            try { bot.closeWindow(w) } catch (_) {}
          }
        }
      } catch (e) { res.err = String(e.message || e).slice(0, 160) }
      try { brainWrite('brainxray.json', { ts: Date.now(), act: 'loot', ok: res.ok, err: res.err, found: res.found || [], took: res.took || [], gained: res.gained || {}, at: res.at || '', blockName: res.blockName || '' }) } catch (_) {}
      log('loot done', JSON.stringify(res).slice(0, 300))
    }
    else if (cmd.act === 'attack') {
      const hostiles = ['zombie', 'husk', 'drowned', 'skeleton', 'stray', 'bogged', 'spider', 'cave_spider', 'creeper', 'phantom', 'witch', 'slime', 'magma_cube', 'zombified_piglin', 'piglin']
      const res = { ok: false, err: '', target: null, killed: false }
      try {
        try { await equipHandVerified('iron_sword') } catch (_) {}
        const wantName = cmd.name || null
        const radius = Math.min(cmd.radius || 8, 32)
        const ents = Object.values(bot.entities || {}).filter(e => e && e.position && bot.entity.position.distanceTo(e.position) <= radius && (wantName ? e.name === wantName : hostiles.includes(e.name)))
        ents.sort((a, b) => bot.entity.position.distanceTo(a.position) - bot.entity.position.distanceTo(b.position))
        const e = ents[0]
        if (!e) res.err = 'no target in radius'
        else {
          res.target = e.name + '@' + Math.round(bot.entity.position.distanceTo(e.position)) + 'm'
          const eid = e.id
          const t0 = Date.now()
          while (Date.now() - t0 < 40000) {
            const cur = bot.entities[eid]
            if (!cur) { res.killed = true; break }
            if (bot.health <= 7) { res.err = 'low hp abort ' + Math.round(bot.health); break }
            try { await bot.lookAt(cur.position.offset(0, 1.2, 0), true) } catch (_) {}
            try { bot.attack(cur) } catch (_) {}
            await sleep(650)
            try { const d = bot.entity.position.distanceTo(cur.position); bot.setControlState('forward', d > 3.2) } catch (_) {}
          }
          try { bot.setControlState('forward', false) } catch (_) {}
          res.ok = !!res.killed
          if (!res.killed && !res.err) res.err = 'timeout'
        }
      } catch (e2) { res.err = String(e2.message || e2).slice(0, 160) }
      try { writeBrainState() } catch (_) {}
      try { brainWrite('brainxray.json', { ts: Date.now(), act: 'attack', ok: res.ok, err: res.err, target: res.target, killed: res.killed, hp: bot.health }) } catch (_) {}
      log('attack done', JSON.stringify(res).slice(0, 220))
    }
    else if (cmd.act === 'fish') {
      const res = { ok: false, err: '', casts: 0, bites: 0, caught: {} }
      try {
        try { await equipHandVerified('fishing_rod') } catch (_) {}
        if (!bot.heldItem || bot.heldItem.name !== 'fishing_rod') res.err = 'no fishing_rod held'
        else {
          const wantC = Math.min(cmd.count || 5, 64)
          const invMap = () => { const m = {}; try { for (const i of bot.inventory.items()) m[i.name] = (m[i.name] || 0) + i.count } catch (_) {} return m }
          for (let ci = 0; ci < wantC; ci++) {
            if (!bot || !bot.entity) break
            try { bot.activateItem() } catch (_) { break }
            res.casts++
            await sleep(700)
            const findBobber = () => Object.values(bot.entities || {}).find(e => e && e.position && /bobber/i.test(e.name || ''))
            let bob = null
            const t0 = Date.now()
            while (Date.now() - t0 < 3000 && !bob) { bob = findBobber(); if (!bob) await sleep(120) }
            if (!bob) { try { bot.activateItem() } catch (_) {} await sleep(400); continue }
            const bid = bob.id
            let prevY = bob.position.y, prevT = Date.now(), bite = false
            const t1 = Date.now()
            while (Date.now() - t1 < 60000) {
              const b = bot.entities[bid]
              if (!b) break
              await sleep(90)
              const now = Date.now()
              if (b.position.y < prevY - 0.12 && now - prevT < 350) { bite = true; break }
              prevY = b.position.y; prevT = now
            }
            const beforeInv = invMap()
            try { bot.activateItem() } catch (_) {}
            if (bite) res.bites++
            await sleep(900)
            const afterInv = invMap()
            for (const k in afterInv) { const d = afterInv[k] - (beforeInv[k] || 0); if (d > 0) res.caught[k] = (res.caught[k] || 0) + d }
            await sleep(500)
            try { await bot.look(bot.entity.yaw || 0, 0.35, true) } catch (_) {}
          }
          res.ok = true
        }
      } catch (e) { res.err = String(e.message || e).slice(0, 160) }
      try { writeBrainState() } catch (_) {}
      brainWrite('brainxray.json', { ts: Date.now(), act: 'fish', ok: res.ok, err: res.err, casts: res.casts, bites: res.bites, caught: res.caught })
      log('fish done', JSON.stringify(res).slice(0, 260))
    }
    else if (cmd.act === 'tunnel') {
      const Vec3 = require('vec3').Vec3
      let tdx = cmd.dx || 0, tdz = cmd.dz || 0
      if (cmd.dir === 'west') { tdx = -1; tdz = 0 } else if (cmd.dir === 'east') { tdx = 1; tdz = 0 }
      else if (cmd.dir === 'north') { tdx = 0; tdz = -1 } else if (cmd.dir === 'south') { tdx = 0; tdz = 1 }
      const len = Math.min(cmd.len || 20, 600)
      const targets = cmd.targets || ['ancient_debris']
      const isAirN = n => n === 'air' || n === 'cave_air' || n === 'void_air'
      const tstart = bot.entity.position.clone()
      const t0inv = {}
      try { for (const i of bot.inventory.items()) t0inv[i.name] = (t0inv[i.name] || 0) + i.count } catch (_) {}
      let dugSteps = 0, oresMined = 0, aborted = ''
      let stepLastPos = null
      const failedOre = new Set()
      const walkDir = async (wx, wz, ms) => {
        try {
          const p = bot.entity.position
          await bot.lookAt(p.offset(wx * 3, 1.4, wz * 3), true)
          bot.setControlState('forward', true)
          await sleep(ms)
        } catch (_) {} finally { try { bot.setControlState('forward', false) } catch (_) {} }
      }
      for (let step = 0; step < len; step++) {
        if (!bot || !bot.entity) { aborted = 'offline'; break }
        lastCmdRealAt = Date.now()
        const bp = bot.entity.position.floored()
        if (inLobbyPos()) { aborted = 'lobby (death/respawn?)'; break }
        if (stepLastPos && bot.entity.position.distanceTo(stepLastPos) > 8) { aborted = 'teleport/death detected'; break }
        stepLastPos = bot.entity.position.clone()
        let foundOre = null
        scanloop:
        for (let ox = -2; ox <= 2; ox++) for (let oz = -2; oz <= 2; oz++) for (let oy = -1; oy <= 2; oy++) {
          const cand = bot.blockAt(new Vec3(bp.x + ox, bp.y + oy, bp.z + oz))
          if (cand && targets.includes(cand.name)) {
            const key = cand.position.x + ',' + cand.position.y + ',' + cand.position.z
            if (!failedOre.has(key)) { foundOre = cand; break scanloop }
          }
        }
        if (foundOre && !(bot.canSeeBlock && !bot.canSeeBlock(foundOre))) {
          const ok = await digRaw(foundOre)
          log('TUNNEL ore', foundOre.name, 'at', foundOre.position.toString(), ok ? 'MINED' : 'FAIL')
          if (ok) {
            oresMined++
            const op = foundOre.position
            const pnow = bot.entity.position
            const hx = Math.sign(op.x - Math.floor(pnow.x)), hz = Math.sign(op.z - Math.floor(pnow.z))
            if (hx || hz) { await walkDir(hx, hz, 420); await sleep(250); await walkDir(-hx, -hz, 420) }
            await sleep(200)
          } else {
            failedOre.add(foundOre.position.x + ',' + foundOre.position.y + ',' + foundOre.position.z)
          }
          try { writeBrainState() } catch (_) {}
          continue
        }
        const aheadBase = new Vec3(bp.x + tdx, bp.y, bp.z + tdz)
        const belowAhead = bot.blockAt(aheadBase.offset(0, -1, 0))
        if (!belowAhead || isAirN(belowAhead.name)) { aborted = 'hole ahead at ' + aheadBase.toString(); break }
        let blocked = false
        for (const dy of [0, 1]) {
          const b = bot.blockAt(new Vec3(aheadBase.x, aheadBase.y + dy, aheadBase.z))
          if (b && !isAirN(b.name)) {
            if (b.name === 'bedrock') { aborted = 'bedrock ahead'; blocked = true; break }
            if (/lava|fire|_flame|water/.test(b.name)) { aborted = 'fluid/fire ahead ' + b.name; blocked = true; break }
            const ok = await digRaw(b)
            log('TUNNEL dig', b.name, 'at', b.position.toString(), ok)
            if (!ok) { aborted = 'dig failed ' + b.name + ' at ' + b.position.toString(); blocked = true; break }
            await sleep(120)
          }
        }
        if (blocked) break
        await walkDir(tdx, tdz, 380)
        await sleep(100)
        dugSteps++
        if (step % 5 === 0) { try { writeBrainState() } catch (_) {}; log('TUNNEL step', step, 'pos', bot.entity.position.toString()) }
        if (bot.health <= 6) { aborted = 'low hp ' + Math.round(bot.health); break }
      }
      try { clearControls() } catch (_) {}
      const t1inv = {}
      try { for (const i of bot.inventory.items()) t1inv[i.name] = (t1inv[i.name] || 0) + i.count } catch (_) {}
      brainWrite('brainxray.json', { ts: Date.now(), act: 'tunnel', aborted, dugSteps, oresMined, start: tstart.toString(), end: bot && bot.entity ? bot.entity.position.toString() : 'offline', invBefore: t0inv, invAfter: t1inv })
      log('TUNNEL DONE aborted', aborted || 'none', 'steps', dugSteps, 'ores', oresMined, 'pos', bot && bot.entity ? bot.entity.position.toString() : 'offline')
    }
    else if (cmd.act === 'chatcmd') {
      try { bot.chat(cmd.text) } catch (e) { log('chatcmd err', e.message) }
      await sleep(2800)
      try { writeBrainState() } catch (_) {}
      log('chatcmd done', cmd.text)
    }
    else if (cmd.act === 'players') {
      const pl = {}
      try { for (const u of Object.keys(bot.players || {})) { const pp = bot.players[u]; pl[u] = pp ? pp.ping : -1 } } catch (_) {}
      brainWrite('brainxray.json', { ts: Date.now(), act: 'players', pos: bot.entity.position.toString(), players: pl })
      log('players', Object.keys(pl).join(','))
    }
    else if (cmd.act === 'gather') {
      const gradius = Math.min(cmd.radius || 16, 64)
      const gmax = Math.min(cmd.maxItems || 64, 256)
      const invTotal = () => { let n = 0; try { for (const i of bot.inventory.items()) n += i.count } catch (_) {} return n }
      const gbefore = invTotal()
      for (let k = 0; k < gmax; k++) {
        if (!bot.entity) break
        const items = Object.values(bot.entities).filter(e => e && e.name === 'item' && e.position && bot.entity.position.distanceTo(e.position) <= gradius)
        if (!items.length) break
        items.sort((a2, b2) => bot.entity.position.distanceTo(a2.position) - bot.entity.position.distanceTo(b2.position))
        const tit = items[0]
        await gotoOnce(tit.position.x, tit.position.y, tit.position.z, 0, 3000)
        await sleep(350)
        if (k % 8 === 0) try { writeBrainState() } catch (_) {}
      }
      const gafter = invTotal()
      brainWrite('brainxray.json', { ts: Date.now(), act: 'gather', before: gbefore, after: gafter, gained: gafter - gbefore })
      log('gather before', gbefore, 'after', gafter)
    }
    else if (cmd.act === 'mineblock') {
      await mineBlocks(cmd)
      await handle({ act: 'gather', radius: 8, maxItems: 32 })
      try { writeBrainState() } catch (_) {}
      log('mineblock done')
    }
    else if (cmd.act === 'craftchain') {
      globalThis.__ccDbg = []
      const ccLog = (m) => { try { globalThis.__ccDbg.push(String(m).slice(0, 240)) } catch (_) {} }
      const mcData = (() => { try { return require('minecraft-data')(bot.version) } catch (_) { return null } })()
      let nameCache = null
      const wantItem = cmd.item, wantCount = Math.min(cmd.count || 1, 64)
      const invCount = (nm) => { let n = 0; try { for (const i of bot.inventory.items()) if (i.name === nm) n += i.count } catch (_) {} return n }
      const idOf = (nm) => { try { const it = mcData ? mcData.itemsByName[nm] : bot.registry.itemsByName[nm]; return it ? it.id : null } catch (_) { return null } }
      const nameOf = (id) => { try { if (!nameCache) { nameCache = {}; const srcTab = mcData ? mcData.itemsByName : bot.registry.itemsByName; for (const it2 of Object.values(srcTab)) nameCache[it2.id] = it2.name } return nameCache[id] || null } catch (_) { return null } }
      const findTable = () => { try { return bot.findBlock({ matching: (b) => b && b.name === 'crafting_table', maxDistance: 24 }) } catch (_) { return null } }
      const placeTable = async () => {
        const it = bot.inventory.items().find(i => i.name === 'crafting_table')
        if (!it) return null
        try {
          if (!(await equipHandVerified('crafting_table'))) { ccLog('placeTable equip fail'); return null }
          ccLog('placeTable equipped')
          const p = bot.entity.position.floored()
          const Vec3 = require('vec3').Vec3
          const isAirN = n => n === 'air' || n === 'cave_air' || n === 'void_air'
          for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1]]) {
            const below = bot.blockAt(new Vec3(p.x + dx, p.y - 1, p.z + dz))
            const at = bot.blockAt(new Vec3(p.x + dx, p.y, p.z + dz))
            if (below && at && !isAirN(below.name) && isAirN(at.name)) {
              const _rp = await rawPlace(below, new Vec3(0, 1, 0), 'crafting_table'); ccLog('placeTable rawPlace verified=' + _rp.verified + ' acked=' + _rp.acked + ' err=' + (_rp.err || ''))
              await sleep(400)
              const t = bot.findBlock({ matching: (b) => b && b.name === 'crafting_table', maxDistance: 6 })
              if (t) return t
            }
          }
        } catch (e) { log('craftchain placeTable err', e.message) }
        return null
      }
      const ensure = async (nm, n, depth, trail) => {
        if (invCount(nm) >= n) return true
        if (depth > 6 || trail.includes(nm)) { log('craftchain stuck cycle/depth', nm); return false }
        const id = idOf(nm)
        if (id == null) { log('craftchain unknown item', nm); return false }
        let table = findTable()
        if (!table) { for (let wi = 0; wi < 12 && !table; wi++) { await sleep(500); table = findTable() } }
        if (!table) { table = await placeTable(); ccLog('ensure placed table: ' + (table ? table.position.toString() : 'fail')) }
        const recipes = bot.recipesAll(id, 0, table)
        try { recipes.sort((ra, rb) => { const sc = (r) => { let s2 = 0; for (const d of (r.delta || [])) { if (d.count >= 0) continue; const inn = nameOf(d.id); if (inn && invCount(inn) >= -d.count) s2++ } return s2 }; return sc(rb) - sc(ra) }) } catch (_) {}
        log('cc dbg', nm, 'id', id, 'nrec', recipes.length, 'table', !!table)
        ccLog('ensure ' + nm + ' n=' + n + ' nrec=' + recipes.length + ' table=' + (table ? table.position.toString() : 'none') + ' depth=' + depth + ' trail=' + trail.join('>'))
        for (const recipe of recipes) {
          if (recipe.requiresTable && !table) { table = await placeTable(); if (!table) continue }
          const crafts = Math.ceil((n - invCount(nm)) / recipe.result.count)
          let ok = true
          for (const d of recipe.delta) {
            if (d.count >= 0) continue
            const ingName = nameOf(d.id)
            if (!ingName) { ok = false; break }
            if (invCount(ingName) < -d.count * crafts) {
              if (!(await ensure(ingName, -d.count * crafts, depth + 1, trail.concat(nm)))) { ok = false; break }
            }
          }
          if (!ok) continue
          try {
            ccLog('tryRecipe ' + nm + ' reqTable=' + recipe.requiresTable + ' crafts=' + crafts + ' shape=' + JSON.stringify(recipe.inShape ? recipe.inShape.map(r => r.map(c => c ? c.id : -1)) : (recipe.ingredients || []).map(c => c && c.id)) + ' result=' + recipe.result.id + 'x' + recipe.result.count)
            if (!recipe.requiresTable) { await rawCraft2x2(recipe, crafts) } else { const _made = await rawCraftTable(recipe, crafts, table); ccLog('rawCraftTable made=' + _made + ' have=' + invCount(nm)) }
            if (invCount(nm) >= n) return true
          } catch (e) {
            log('craftchain craft err', nm, e.message ? String(e.message).slice(0, 120) : 'err')
            ccLog('craftchain craft err ' + nm + ' ' + (e.message ? String(e.message).slice(0, 180) : 'err'))
            try { if (bot.currentWindow) bot.closeWindow(bot.currentWindow) } catch (_) {}
          }
        }
        return invCount(nm) >= n
      }
      const cok = await ensure(wantItem, wantCount, 0, [])
      brainWrite('brainxray.json', { ts: Date.now(), act: 'craftchain', item: wantItem, want: wantCount, have: invCount(wantItem), ok: cok, dbg: (globalThis.__ccDbg || []).slice(-30) })
      log('craftchain', wantItem, 'want', wantCount, 'have', invCount(wantItem), 'ok', cok)
    }
    else if (cmd.act === 'smelt') {
      const inputName = cmd.input, wantS = Math.min(cmd.count || 1, 64)
      const outName = cmd.output || null
      const invCountS = (nm) => { let c = 0; try { for (const i of bot.inventory.items()) if (!nm || i.name === nm) c += i.count } catch (_) {} return c }
      const out0 = outName ? invCountS(outName) : 0
      const sblock = bot.findBlock({ matching: (b) => b && (b.name === 'furnace' || b.name === 'blast_furnace' || b.name === 'smoker'), maxDistance: 24 })
      if (!sblock) {
        brainWrite('brainxray.json', { ts: Date.now(), act: 'smelt', ok: false, err: 'no furnace' })
        log('smelt: no furnace found')
      } else {
        let w = null
        try { w = await Promise.race([bot.openBlock(sblock), sleep(12000)]) } catch (e) { log('smelt open err', e.message) }
        if (!w) {
          brainWrite('brainxray.json', { ts: Date.now(), act: 'smelt', ok: false, err: 'openBlock fail' })
          log('smelt: openBlock fail')
        } else {
          const cuW = () => { try { return w.selectedItem || null } catch (_) { return null } }
          const invWinSlot = (s) => s - 6
          const findInvSlot = (nm) => { for (let s = 9; s <= 44; s++) { const it = bot.inventory.slots[s]; if (it && it.name === nm) return s } return -1 }
          const fuels = ['coal', 'charcoal', 'lava_bucket', 'coal_block', 'jungle_planks', 'oak_planks', 'spruce_planks', 'birch_planks', 'acacia_planks', 'dark_oak_planks', 'jungle_log', 'oak_log', 'spruce_log', 'stick']
          const fClick = async (winSlot, pred, tag) => {
            for (let t = 0; t < 3; t++) {
              try { if (pred()) return true } catch (_) {}
              try { await bot.clickWindow(winSlot, 0, 0) } catch (e) { log('smelt click err', tag, e.message) }
              await sleep(550)
              try { if (pred()) return true } catch (_) {}
            }
            log('smelt fClick FAIL', tag, 'slot', winSlot)
            return false
          }
          const moveStackToWin = async (nm, winSlot, tag) => {
            const s = findInvSlot(nm)
            if (s < 0) { log('smelt moveStack no inv slot', nm); return false }
            await fClick(invWinSlot(s), () => { const c = cuW(); return !!(c && c.name === nm) }, tag + ' pickup')
            await fClick(winSlot, () => { const it = w.slots[winSlot]; return !!(it && it.count > 0) }, tag + ' place')
            const c2 = cuW()
            if (c2) { const s2 = findInvSlot(c2.name); if (s2 >= 0) await fClick(invWinSlot(s2), () => !cuW(), tag + ' return') }
            return true
          }
          let gained = 0, stuckR = 0
          const t0sm = Date.now()
          while (Date.now() - t0sm < 240000) {
            if (outName) { gained = invCountS(outName) - out0; if (gained >= wantS) break }
            if (bot.currentWindow !== w) { log('smelt window lost'); break }
            if (w.slots[2]) {
              try { await bot.clickWindow(2, 0, 1) } catch (_) {}
              await sleep(700)
              if (w.slots[2]) { stuckR++; if (stuckR > 15) { log('smelt result stuck (inv full?)'); break } } else stuckR = 0
              continue
            }
            stuckR = 0
            if (!w.slots[0] && invCountS(inputName) > 0) await moveStackToWin(inputName, 0, 'input')
            else if (!w.slots[1]) {
              let movedFuel = false
              for (const fn of fuels) { if (invCountS(fn) > 0) { movedFuel = await moveStackToWin(fn, 1, 'fuel'); if (movedFuel) break } }
              if (!movedFuel) { log('smelt: no fuel'); break }
            }
            await sleep(1000)
          }
          if (w.slots[2]) { try { await bot.clickWindow(2, 0, 1) } catch (_) {} await sleep(700) }
          try { bot.closeWindow(w) } catch (_) {}
          await sleep(600)
          try { await syncInvWindow() } catch (_) {}
          gained = outName ? invCountS(outName) - out0 : 0
          brainWrite('brainxray.json', { ts: Date.now(), act: 'smelt', ok: gained >= wantS, gained, input: inputName, output: outName, furnace: sblock.name })
          log('smelt done gained', gained, 'furnace', sblock.name)
        }
      }
    }
    else if (cmd.act === 'smith') {
      const output = cmd.output, wantSm = Math.min(cmd.count || 1, 16)
      const invCount = (nm) => { let c = 0; try { for (const i of bot.inventory.items()) if (i.name === nm) c += i.count } catch (_) {} return c }
      const supported = !!output && /^netherite_/.test(output) && output !== 'netherite_ingot'
      const baseItem = supported ? output.replace(/^netherite_/, 'diamond_') : null
      if (!supported) {
        log('smith: unsupported output', output)
        brainWrite('brainxray.json', { ts: Date.now(), act: 'smith', ok: false, err: 'unsupported' })
      } else {
        const tblock = bot.findBlock({ matching: (b) => b && b.name === 'smithing_table', maxDistance: 24 })
        if (!tblock) {
          log('smith: no smithing table found')
          brainWrite('brainxray.json', { ts: Date.now(), act: 'smith', ok: false, err: 'no table' })
        } else {
          await gotoOnce(tblock.position.x + 0.5, tblock.position.y, tblock.position.z + 0.5, 2, 12000)
          const w = await Promise.race([bot.openBlock(tblock), sleep(15000)])
          const contSlot = (it) => { try { return w.inventoryStart + (it.slot - 9) } catch (_) { return -1 } }
          const moveIn = async (nm, dest) => {
            const it = bot.inventory.items().find(i => i.name === nm)
            if (!it) return false
            try { await Promise.race([bot.moveSlotItem(contSlot(it), dest), sleep(10000)]); return true } catch (e) { log('smith moveIn err', nm, e.message); return false }
          }
          let made = 0
          const out0 = invCount(output)
          const smithT0 = Date.now()
          try {
            await moveIn('netherite_upgrade', 0)
            await moveIn(baseItem, 1)
            await moveIn('netherite_ingot', 2)
            await sleep(600)
            while (made < wantSm && Date.now() - smithT0 < 120000) {
              const res = w.slots[3]
              if (!res) { await sleep(800); continue }
              try { await Promise.race([bot.putAway(3), sleep(10000)]) } catch (e) { log('smith take err', e.message) }
              await sleep(500)
              const nowMade = invCount(output) - out0
              if (nowMade > made) made = nowMade; else break
            }
          } catch (e) { log('smith loop err', e.message) }
          try { bot.closeWindow(w) } catch (_) {}
          brainWrite('brainxray.json', { ts: Date.now(), act: 'smith', ok: made >= wantSm, output, base: baseItem, made })
          log('smith done made', made, 'output', output)
        }
      }
    }
    else if (cmd.act === 'equipbest') {
      const rank = (nm) => /netherite/.test(nm) ? 5 : /diamond/.test(nm) ? 4 : /iron/.test(nm) ? 3 : /chainmail/.test(nm) ? 2 : /(golden|stone)/.test(nm) ? 1 : 0
      const byType = (re) => bot.inventory.items().filter(i => re.test(i.name)).sort((a, b) => rank(b.name) - rank(a.name))[0]
      try {
        const helm = byType(/_helmet$/); if (helm) await bot.equip(helm, 'head')
        const chest = byType(/_chestplate$/); if (chest) await bot.equip(chest, 'torso')
        const legs = byType(/_leggings$/); if (legs) await bot.equip(legs, 'legs')
        const boots = byType(/_boots$/); if (boots) await bot.equip(boots, 'feet')
        const held = byType(/(sword|_axe|pickaxe)$/); if (held) await bot.equip(held, 'hand')
      } catch (e) { log('equipbest err', e.message) }
      try { writeBrainState() } catch (_) {}
      log('equipbest done')
    }
    else if (cmd.act === 'setqb') { try { bot.setQuickBarSlot(cmd.slot) } catch (_) {} await sleep(400); try { brainWrite('brainxray.json', { ts: Date.now(), act: 'setqb', qb: bot.quickBarSlot, hand: ((bot.inventory.slots[36 + (bot.quickBarSlot || 0)] || {}).name) || '-' }) } catch (_) {} }
    else if (cmd.act === 'rawdig') {
      const wantName = cmd.item || 'iron_pickaxe'
      let wantId = null
      try { const md = require('minecraft-data')(bot.version); const d = md.itemsByName[wantName]; if (d) wantId = d.id } catch (_) {}
      const tgtSlot = cmd.slot || 36
      try { await syncInvWindow() } catch (_) {}
      const findSlot = () => { for (let s = 36; s <= 44; s++) { const it = bot.inventory.slots[s]; if (it && it.type === wantId) return s } for (let s = 9; s <= 35; s++) { const it = bot.inventory.slots[s]; if (it && it.type === wantId) return s } return -1 }
      let s = findSlot()
      if (s >= 0 && s !== tgtSlot) {
        const prevT = bot.inventory.slots[tgtSlot] ? bot.inventory.slots[tgtSlot].type : -1
        try { await bot.clickWindow(s, 0, 0) } catch (_) {}
        await sleep(700)
        try { await bot.clickWindow(tgtSlot, 0, 0) } catch (_) {}
        await sleep(700)
        if (prevT >= 0) { const t = firstEmptyInvSlot(); if (t >= 0) { try { await bot.clickWindow(t, 0, 0) } catch (_) {} await sleep(500) } }
      }
      const p = bot.entity.position
      const b = bot.blockAt(p.offset(0, -1, 0))
      const bn = b ? b.name : '?'
      let ok = false, ms = -1
      if (b && b.name !== 'air') {
        try { await bot.lookAt(b.position.offset(0.5, 0.5, 0.5), true) } catch (_) {}
        const t0 = Date.now()
        try { await Promise.race([bot.dig(b), sleep(25000)]); ok = true } catch (_) {}
        ms = Date.now() - t0
        await sleep(600)
      }
      try { await syncInvWindow() } catch (_) {}
      brainWrite('brainxray.json', { ts: Date.now(), act: 'rawdig', ok, ms, block: bn, slot: tgtSlot, qb: bot.quickBarSlot, hand: ((bot.inventory.slots[36 + (bot.quickBarSlot || 0)] || {}).name) || '-', inSlot: ((bot.inventory.slots[tgtSlot] || {}).name) || '-' })
      log('rawdig', tgtSlot, bn, ok, ms)
    }
    else if (cmd.act === 'rawdig2') {
      const p = bot.entity.position
      const b = bot.blockAt(p.offset(0, -1, 0))
      const bn = b ? b.name : '?'
      let ok = false, ms = -1
      if (b && b.name !== 'air') {
        try { await bot.lookAt(b.position.offset(0.5, 0.5, 0.5), true) } catch (_) {}
        const t0 = Date.now()
        try { await Promise.race([bot.dig(b), sleep(25000)]); ok = true } catch (_) {}
        ms = Date.now() - t0
        await sleep(600)
      }
      try { await syncInvWindow() } catch (_) {}
      brainWrite('brainxray.json', { ts: Date.now(), act: 'rawdig2', ok, ms, block: bn, qb: bot.quickBarSlot, hand: ((bot.inventory.slots[36 + (bot.quickBarSlot || 0)] || {}).name) || '-' })
      log('rawdig2', bn, ok, ms)
    }
    else if (cmd.act === 'puredig') {
      const Vec3 = require('vec3').Vec3
      let tp
      if (cmd.x !== undefined) tp = new Vec3(Math.floor(cmd.x), Math.floor(cmd.y), Math.floor(cmd.z))
      else { const p = bot.entity.position; tp = new Vec3(Math.floor(p.x), Math.floor(p.y) + (cmd.dy === undefined ? -1 : cmd.dy), Math.floor(p.z)) }
      const b = bot.blockAt(tp)
      const bn = b ? b.name : '?'
      let ok = false, digMs = -1
      if (b && b.name !== 'air' && b.name !== 'cave_air' && b.name !== 'void_air' && b.name !== 'bedrock') {
        try { await bot.lookAt(tp.offset(0.5, 0.5, 0.5), true) } catch (_) {}
        const client = bot._client
        let face = 1
        try { const eye = bot.entity.position.offset(0, 1.62, 0); const fdx = eye.x - (tp.x + 0.5), fdy = eye.y - (tp.y + 0.5), fdz = eye.z - (tp.z + 0.5); if (Math.abs(fdx) >= Math.abs(fdy) && Math.abs(fdx) >= Math.abs(fdz)) face = fdx >= 0 ? 5 : 4; else if (Math.abs(fdz) >= Math.abs(fdy)) face = fdz >= 0 ? 3 : 2; else face = fdy >= 0 ? 1 : 0 } catch (_) {}
        const t0 = Date.now()
        for (const waitMs of [3200, 5200, 8500]) {
          try { bot.swingArm() } catch (_) {}
          try { client.write('block_dig', { status: 0, location: tp, face }) } catch (_) {}
          const a0 = Date.now()
          while (Date.now() - a0 < waitMs) {
            try { const pc = bot.blockAt(tp); if (pc && pc.name !== bn && Date.now() - a0 > 250) break } catch (_) {}
            try { bot.swingArm() } catch (_) {}
            await sleep(130)
          }
          try { client.write('block_dig', { status: 2, location: tp, face }) } catch (_) {}
          await sleep(450)
          const cur = bot.blockAt(tp)
          if (!cur || cur.name !== bn) { ok = true; digMs = Date.now() - t0; break }
        }
        if (!ok) { const cur = bot.blockAt(tp); ok = !!(cur && cur.name !== bn); if (ok) digMs = Date.now() - t0 }
      }
      brainWrite('brainxray.json', { ts: Date.now(), act: 'puredig', ok, ms: digMs, block: bn, target: [tp.x, tp.y, tp.z] })
      log('puredig', bn, ok, digMs)
    }
    else if (cmd.act === 'stockdig') {
      const Vec3 = require('vec3').Vec3
      const tp = new Vec3(Math.floor(cmd.x), Math.floor(cmd.y), Math.floor(cmd.z))
      const b = bot.blockAt(tp)
      const bn = b ? b.name : '?'
      const rep = { ts: Date.now(), act: 'stockdig', block: bn, target: [tp.x, tp.y, tp.z] }
      if (cmd.equip) {
        const it = bot.inventory.items().find(i => i.name === cmd.equip)
        rep.found = it ? it.slot : -1
        if (it) { try { await bot.equip(it, 'hand') } catch (e) { rep.eqErr = String(e.message || e) } }
        await sleep(500)
      }
      rep.qbPre = bot.quickBarSlot
      rep.handPre = ((bot.inventory.slots[36 + (bot.quickBarSlot || 0)] || {}).name) || '-'
      rep.heldPre = (bot.heldItem && bot.heldItem.name) || '-'
      let ok = false, digMs = -1
      if (b && b.name !== 'air' && b.name !== 'cave_air' && b.name !== 'void_air' && b.name !== 'bedrock') {
        try { await bot.lookAt(tp.offset(0.5, 0.5, 0.5), true) } catch (_) {}
        const t0 = Date.now()
        try { await Promise.race([bot.dig(b), sleep(15000)]) } catch (e) { rep.digErr = String(e.message || e) }
        digMs = Date.now() - t0
        await sleep(500)
        const cur = bot.blockAt(tp); ok = !!(cur && cur.name !== bn)
      }
      rep.ok = ok; rep.ms = digMs
      rep.qbPost = bot.quickBarSlot
      rep.handPost = ((bot.inventory.slots[36 + (bot.quickBarSlot || 0)] || {}).name) || '-'
      rep.heldPost = (bot.heldItem && bot.heldItem.name) || '-'
      brainWrite('brainxray.json', rep)
      log('stockdig', bn, ok, digMs)
    }
    else if (cmd.act === 'idcheck') {
      const md = require('minecraft-data')(bot.version)
      const nm = (n) => { const d = md.itemsByName[n]; return d ? d.id : -1 }
      const slotName = (s) => { const it = bot.inventory.slots[s]; return it ? it.name + ' id=' + it.type : '-' }
      const cu = curItem()
      brainWrite('brainxray.json', { ts: Date.now(), act: 'idcheck', ver: bot.version, ids: { iron_pickaxe: nm('iron_pickaxe'), stone_pickaxe: nm('stone_pickaxe'), iron_axe: nm('iron_axe'), iron_hoe: nm('iron_hoe'), wooden_pickaxe: nm('wooden_pickaxe'), iron_shovel: nm('iron_shovel'), iron_sword: nm('iron_sword') }, slot24: slotName(24), slot43: slotName(43), slot44: slotName(44), slot38: slotName(38), slot26: slotName(26), cursor: cu ? cu.name + ' id=' + cu.type + 'x' + cu.count : '-', qb: bot.quickBarSlot })
      log('idcheck done')
    }
    else if (cmd.act === 'dropcursor') {
      const cu0 = curItem()
      try { await bot.clickWindow(-999, 0, 0) } catch (_) {}
      await sleep(400)
      try { await bot.clickWindow(-999, 0, 0) } catch (_) {}
      await sleep(500)
      const cu1 = curItem()
      brainWrite('brainxray.json', { ts: Date.now(), act: 'dropcursor', before: cu0 ? cu0.name + 'x' + cu0.count : '-', after: cu1 ? cu1.name + 'x' + cu1.count : '-' })
      log('dropcursor done')
    }
    else if (cmd.act === 'placestack') {
      const Vec3 = require('vec3').Vec3
      const want = cmd.item || 'oak_fence'
      const bx0 = Math.floor(cmd.x), by0 = Math.floor(cmd.y), bz0 = Math.floor(cmd.z)
      const sx = cmd.sx || 0, sy = cmd.sy === undefined ? 1 : cmd.sy, sz = cmd.sz || 0
      const n = Math.min(cmd.count || 64, 64)
      let placed = 0, err = ''
      try {
        try { await syncInvWindow() } catch (_) {}
        const ok0 = await equipHandVerified(want)
        if (!ok0) err = 'equip fail'
        else {
          for (let i = 0; i < n; i++) {
            const tgt = new Vec3(bx0 + sx * i, by0 + sy * i, bz0 + sz * i)
            const ref = new Vec3(tgt.x - sx, tgt.y - sy, tgt.z - sz)
            if (cmd.jumpfeet) {
              try { bot.setControlState('jump', true) } catch (_) {}
              const jy = tgt.y + 1.02, jt = Date.now()
              while (Date.now() - jt < 700) { if (bot.entity.position && bot.entity.position.y >= jy) break; await sleep(16) }
            }
            const rp = await rawPlace(ref, new Vec3(sx, sy, sz), want)
            if (cmd.jumpfeet) { try { bot.setControlState('jump', false) } catch (_) {} await sleep(220) }
            if (!rp.verified) {
              await sleep(500)
              const chk = bot.blockAt(tgt)
              if (!chk || chk.name !== want) { err = 'place fail i=' + i + ' ' + (rp.err || ''); break }
            }
            placed++
            await sleep(100)
            if (i % 8 === 7) { try { if (!bot.heldItem || bot.heldItem.name !== want) await equipHandVerified(want) } catch (_) {} }
          }
        }
      } catch (e) { err = 'throw ' + String(e.message || e).slice(0, 160) }
      try { bot.setControlState('jump', false) } catch (_) {}
      brainWrite('brainxray.json', { ts: Date.now(), act: 'placestack', ok: placed > 0, placed, err, item: want })
      log('placestack', want, placed, err)
    }
    else if (cmd.act === 'jumptest') {
      const Vec3 = require('vec3').Vec3
      const rep = { ts: Date.now(), act: 'jumptest', samples: [] }
      const p0 = bot.entity.position.clone()
      rep.y0 = +p0.y.toFixed(3)
      rep.held = bot.heldItem ? bot.heldItem.name : '-'
      try { bot.setControlState('jump', true) } catch (_) {}
      const t0 = Date.now()
      while (Date.now() - t0 < 900) { rep.samples.push(+bot.entity.position.y.toFixed(2)); await sleep(50) }
      try { bot.setControlState('jump', false) } catch (_) {}
      await sleep(500)
      rep.yLand = +bot.entity.position.y.toFixed(3)
      const fy = Math.floor(bot.entity.position.y)
      const ref = new Vec3(Math.floor(p0.x), fy - 1, Math.floor(p0.z))
      const tgt = new Vec3(Math.floor(p0.x), fy, Math.floor(p0.z))
      rep.tgt = [tgt.x, tgt.y, tgt.z]
      try { bot.setControlState('jump', true) } catch (_) {}
      const jt = Date.now()
      while (Date.now() - jt < 800) { if (bot.entity.position.y >= fy + 1.05) break; await sleep(12) }
      rep.yAtPlace = +bot.entity.position.y.toFixed(3)
      const rp = await rawPlace(ref, new Vec3(0, 1, 0), bot.heldItem ? bot.heldItem.name : 'oak_fence')
      try { bot.setControlState('jump', false) } catch (_) {}
      rep.placeOk = rp.verified; rep.placeErr = rp.err || ''; rep.acked = rp.acked; rep.placeMs = rp.ms
      await sleep(400)
      const chk = bot.blockAt(tgt)
      rep.after = chk ? chk.name : 'null'
      rep.yEnd = +bot.entity.position.y.toFixed(3)
      brainWrite('brainxray.json', rep)
      log('jumptest done')
    }
    else if (cmd.act === 'digtest') {
      const Vec3 = require('vec3').Vec3
      const tp = new Vec3(Math.floor(cmd.x), Math.floor(cmd.y), Math.floor(cmd.z))
      const b = bot.blockAt(tp)
      const rep = { ts: Date.now(), act: 'digtest', block: b ? b.name : '?', target: [tp.x, tp.y, tp.z], mode: cmd.mode || 'best' }
      const handSnap = (tag) => { const si = bot.inventory.slots[36 + (bot.quickBarSlot || 0)]; rep[tag] = { qb: bot.quickBarSlot, slotIt: si ? si.name : '-', heldIt: bot.heldItem ? bot.heldItem.name : '-' } }
      let ok = false, digMs = -1
      try {
        handSnap('handStart')
        if (b && b.name !== 'air' && b.name !== 'cave_air' && b.name !== 'void_air' && b.name !== 'bedrock') {
          if (rep.mode === 'best') { rep.eqOk = await equipBestFor(b); rep.eqDbg1 = (globalThis.__eqDbg || []).slice() }
          else if (rep.mode === 'stock') {
            if (cmd.equipItem) {
              let it = null
              for (let s2 = 9; s2 <= 44 && !it; s2++) { const si2 = bot.inventory.slots[s2]; if (si2 && si2.name === cmd.equipItem) it = si2 }
              try { if (!it) { const cu2 = curItem(); if (cu2 && cu2.name === cmd.equipItem) it = cu2 } } catch (_) {}
              rep.found = it ? it.slot : -1
              if (it) { try { await bot.equip(it, 'hand') } catch (e) { rep.eqErr = String(e.message || e).slice(0, 120) } }
              await sleep(600)
              rep.eqOk = !!(bot.heldItem && bot.heldItem.name === cmd.equipItem)
            } else { rep.eqOk = !!(bot.heldItem && /_pickaxe|_axe|_shovel/.test(bot.heldItem.name)) }
          }
          handSnap('handPreDig')
          const t0 = Date.now()
          ok = await digRaw(b)
          digMs = Date.now() - t0
          await sleep(400)
          const cur = bot.blockAt(tp); rep.cellAfter = cur ? cur.name : 'null'
          let dn = 0; try { dn = Object.values(bot.entities).filter(e => e && e.name === 'item' && e.position && bot.entity.position.distanceTo(e.position) < 6).length } catch (_) {}
          rep.dropsNear = dn
        }
      } catch (e) { rep.err = String(e.message || e).slice(0, 160) }
      rep.ok = ok; rep.ms = digMs
      rep.eqDbg2 = (globalThis.__eqDbg || []).slice()
      handSnap('handPost')
      brainWrite('brainxray.json', rep)
      log('digtest', rep.block, ok, digMs)
    }
    else if (cmd.act === 'probe') {
      const Vec3 = require('vec3').Vec3
      const rep = { ts: Date.now(), act: 'probe', steps: [] }
      const snap = (tag) => {
        const s36 = bot.inventory.slots[36]; const cu = curItem()
        let ground = []
        try { ground = Object.values(bot.entities).filter(e => e && e.name === 'item' && e.position).map(e => e.name + '@' + e.position.x.toFixed(1) + ',' + e.position.y.toFixed(1) + ',' + e.position.z.toFixed(1)) } catch (_) {}
        const s39 = bot.inventory.slots[39]
        rep.steps.push(tag + ' qb=' + bot.quickBarSlot + ' slot36=' + (s36 ? s36.name + 'x' + s36.count : '-') + ' slot39=' + (s39 ? s39.name + 'x' + s39.count : '-') + ' held=' + (bot.heldItem ? bot.heldItem.name + 'x' + bot.heldItem.count : '-') + ' cursor=' + (cu ? cu.name + 'x' + cu.count : '-') + ' ground=[' + ground.join(';') + ']')
      }
      const tgt = new Vec3(1971, 40, -4570); const ref = new Vec3(1971, 39, -4570)
      snap('start')
      await syncInvWindow(); snap('afterSync')
      try { bot.setQuickBarSlot(0) } catch (_) {}
      await sleep(300); snap('afterSetqb0')
      const rp = await rawPlace(ref, new Vec3(0, 1, 0), 'moss_block'); snap('afterPlace verified=' + rp.verified + ' acked=' + rp.acked)
      const b = bot.blockAt(tgt)
      rep.blockName = b ? b.name : '?'
      if (b && b.name === 'moss_block') { const okd = await digRaw(b); snap('afterDig ok=' + okd) }
      await sleep(900); snap('final')
      brainWrite('brainxray.json', rep)
      log('probe done')
    }
    else if (cmd.act === 'digmode') { digLegacy = cmd.mode === 'legacy'; log('digLegacy ->', digLegacy) }
    else if (cmd.act === 'map') {
      const Vec3 = require('vec3').Vec3
      const p = bot.entity.position
      const R = Math.min(Math.max(cmd.range || 12, 4), 24)
      const cx = Math.floor(p.x), cy = Math.floor(p.y), cz = Math.floor(p.z)
      const sym = (name) => {
        if (/planks/.test(name)) return 'P'
        if (/log|wood|stem/.test(name)) return 'L'
        if (/leaves/.test(name)) return 'o'
        if (/water/.test(name)) return 'w'
        if (/lava|fire/.test(name)) return '!'
        if (/dirt|grass_block|farmland|mud/.test(name)) return 'd'
        if (/sand|gravel|clay/.test(name)) return 's'
        if (/stone|deepslate|obsidian|netherrack|bedrock|cobble|andesite|diorite|granite/.test(name)) return '#'
        if (/glass/.test(name)) return 'G'
        if (/torch|lantern|candle|glowstone|shroomlight/.test(name)) return '*'
        if (/crafting|smithing|furnace|chest|barrel|anvil|bed/.test(name)) return 'B'
        return '+'
      }
      log('MAPR center ' + cx + ' ' + cy + ' ' + cz + ' R' + R + ' (first row = north, @ = barbs, # = wall at eye level, , = open floor)')
      for (let dz = -R; dz <= R; dz++) {
        let row = ''
        for (let dx = -R; dx <= R; dx++) {
          if (dx === 0 && dz === 0) { row += '@'; continue }
          const eye = bot.blockAt(new Vec3(cx + dx, cy + 1, cz + dz))
          if (eye && eye.name !== 'air' && eye.name !== 'cave_air' && eye.name !== 'void_air') { row += sym(eye.name); continue }
          const feet = bot.blockAt(new Vec3(cx + dx, cy, cz + dz))
          if (feet && feet.name !== 'air' && feet.name !== 'cave_air' && feet.name !== 'void_air') { row += ','; continue }
          const floor = bot.blockAt(new Vec3(cx + dx, cy - 1, cz + dz))
          row += (floor && floor.name !== 'air' && floor.name !== 'cave_air' && floor.name !== 'void_air') ? '.' : ' '
        }
        log('MAP ' + row)
      }
    }
  } catch (e) { log('CMD ERR', e.message) }
}

setInterval(() => {
  try {
    const cmd = JSON.parse(fs.readFileSync(CMD, 'utf8'))
    const k = Array.isArray(cmd) ? ((cmd[cmd.length - 1] || {}).ts) : (cmd && cmd.ts); if (cmd && k !== undefined && k !== lastCmdTs) { lastCmdTs = k; runCmd(cmd) }
  } catch (e) {}
}, 400)

// remote cmd channel (Render etc.): poll a SillyDev-hosted cmd.json via the files API
const CMD_POLL_URL = process.env.CMD_POLL_URL || ''
const CMD_API_KEY = process.env.CMD_API_KEY || ''
if (CMD_POLL_URL) {
  setInterval(() => {
    try {
      const lib = CMD_POLL_URL.startsWith('https') ? require('https') : require('http')
      const req = lib.get(CMD_POLL_URL, { headers: { Authorization: 'Bearer ' + CMD_API_KEY } }, res => {
        let data = ''
        res.on('data', c => data += c)
        res.on('end', () => {
          try {
            const cmd = JSON.parse(data)
            const k = Array.isArray(cmd) ? ((cmd[cmd.length - 1] || {}).ts) : (cmd && cmd.ts); if (cmd && k !== undefined && k !== lastCmdTs) { lastCmdTs = k; runCmd(cmd) }
          } catch (_) {}
        })
      })
      req.on('error', () => {})
      req.setTimeout(8000, () => { try { req.destroy() } catch (_) {} })
    } catch (_) {}
  }, 1000)
  log('remote cmd polling enabled')
}

// stay-connected-forever pack: transfer retry + anti-AFK + stuck watchdog
setInterval(async () => {
  try {
    if (!bot || !spawnedFlag || !bot.entity) return
    const p = bot.entity.position
    const inLobby = Math.abs(p.x) < 8 && Math.abs(p.z) < 8 && p.y > 65 && p.y < 75
    if (navBusy && Date.now() - navBusySince > 15000) { navBusy = false; log('watchdog: navBusy reset') }
    if (!loggedIn && bot.inventory.items().some(i => i.name === 'sugar') && Date.now() - (globalThis.__lastLoginTry || 0) > 30000) { globalThis.__lastLoginTry = Date.now(); try { bot.chat('/login ' + PASSWORD) } catch (_) {} log('watchdog: /login resend (lobby, not logged in)') }
    if (inLobby && loggedIn && bot.inventory.items().some(i => i.name === 'recovery_compass')) navToMode()
    else if (loggedIn && ((bot.inventory.items().some(i => i.name === 'sugar') && !bot.inventory.items().some(i => i.name === 'oak_fence')) || (bot.inventory.items().some(i => i.name === 'clock') && Math.abs(p.x + 507.66) < 6 && Math.abs(p.z + 393.42) < 6 && !bot.inventory.items().some(i => i.name === 'copper_spear')))) silvaGoSurvival()
    if (!loggedIn && !registered && connStart && Date.now() - connStart > 6000 && Date.now() - lastAuthSend > 8000) {
      try { bot.chat('/login ' + PASSWORD); lastAuthSend = Date.now(); log('proactive /login (no prompt seen)') } catch (_) {}
    }
  } catch (_) {}
}, 10000)
let afkTick = 0
let patrolBusy = false
let metUp = false
let lastAutoTpa = 0
let lastAutoAccept = 0
let lastChatAfk = 0
let lastCmdRealAt = 0
let heartbeatN = 0
let lastPmText = ''
let lastPmAt = 0
let tapStats = null
setInterval(async () => {
  try {
    if (!bot || !spawnedFlag || !bot.entity || bot.health <= 0) return
    afkTick++
    // auto-eat only (functional; no AFK theater, no global chat)
    try { if (bot.food <= 15 && !(bot.heldItem && /beef|porkchop|bread|chicken|potato/.test(bot.heldItem.name))) { const f = bot.inventory.items().find(i => /cooked_beef|cooked_porkchop|bread|cooked_chicken|baked_potato/.test(i.name)); if (f) bot.equip(f, 'hand').then(() => { bot.activateItem(); setTimeout(() => { try { bot.deactivateItem() } catch (_) {} }, 2000) }).catch(() => {}) } } catch (_) {}
    // auto-TPA: keep a live request to quack until we're together
    try {
      const q = findNamed('quack')
      if (!metUp && q && bot.entity.position.distanceTo(q.position) < 5) { metUp = true; log('MET UP with quack! stop auto-tpa') }
      const inSurvival = !bot.inventory.items().some(i => i.name === 'recovery_compass')
      if (!metUp && inSurvival && Date.now() - lastAutoTpa > 40000) {
        lastAutoTpa = Date.now()
        bot.chat('/tpa quack')
        log('auto-tpa sent to quack')
      }
    } catch (_) {}
    if (afkTick % 10 === 0) log('afk tick', afkTick, 'pos', bot.entity.position.toString())
  } catch (_) {}
}, 17000)

setInterval(() => {
  try {
    if (tapStats && bot && spawnedFlag) {
      const now = Date.now()
      log('TAP inPos', tapStats.inCounts.position || 0, 'inKA', tapStats.inCounts.keep_alive || 0, 'inChat', (tapStats.inCounts.chat || 0) + (tapStats.inCounts.system_chat || 0) + (tapStats.inCounts.player_chat || 0), 'outPos', (tapStats.outCounts.position || 0) + (tapStats.outCounts.position_look || 0), 'outKA', tapStats.outCounts.keep_alive || 0, 'lastIn', tapStats.lastInName + '@-' + Math.round((now - tapStats.lastInAt) / 1000) + 's', 'lastKA@-' + (tapStats.lastKAAt ? Math.round((now - tapStats.lastKAAt) / 1000) : '?') + 's', 'lastOut', tapStats.lastOutName)
    }
  } catch (_) {}
}, 60000)

setInterval(() => {
  try {
    if (bot && !connSpawned && !(bot && bot.entity) && !connectTimer && connStart && Date.now() - connStart > 90000) {
      log('watchdog: stuck 90s never spawned, forcing reconnect')
      const b = bot; bot = null
      try { b.quit('watchdog') } catch (_) {}
      reconnects = 0
      if (connectTimer) clearTimeout(connectTimer)
      connectTimer = setTimeout(connect, 2000)
    }
  } catch (_) {}
}, 10000)

log('barbs booting (auto-nav + reconnect)...')
connect()

// ---- reflex pack v2 (speed17): 75ms event-driven survival engine, runs inside barbs (no Arena round-trip) ----
const RVec3 = require('vec3').Vec3
let reflexBusy = false
let reflexSwim = false
let tickRun = false
let nextSwingAt = 0, nextHopAt = 0, nextFaceAt = 0, strafeSide = 1, nextStrafeAt = 0
let lastEatTry = 0, lastFallTry = 0, lastProjAt = 0, lastStuckPos = null, lastStuckAt = 0
function reflLog(name, t0) { const ms = Math.max(1, Math.round(performance.now() - t0)); globalThis.__lastReflex = name + ' ' + ms + 'ms'; log('REFLEX', name, 'in', ms + 'ms') }
function nearestHostile(maxD) {
  try {
    const p = bot.entity.position; let best = null, bd = maxD
    for (const e of Object.values(bot.entities)) {
      if (!e || !e.position || e === bot.entity || e.type !== 'hostile') continue
      const d = p.distanceTo(e.position)
      if (d < bd) { bd = d; best = e }
    }
    return best ? { e: best, d: bd } : null
  } catch (_) { return null }
}
function steerToward(tx, ty, tz, sprint) {
  try { bot.lookAt(new RVec3(tx, ty, tz), true).catch(() => {}) } catch (_) {}
  try { bot.setControlState('forward', true); bot.setControlState('sprint', !!sprint); bot.setControlState('back', false) } catch (_) {}
}
function stopMove() { for (const c of ['forward', 'back', 'left', 'right', 'sprint']) { try { bot.setControlState(c, false) } catch (_) {} } }
function jumpPulse(ms) { try { bot.setControlState('jump', true); setTimeout(() => { try { bot.setControlState('jump', false) } catch (_) {} }, ms || 280) } catch (_) {} }
function onHealthEvent() {
  try {
    const h = bot.health
    if (globalThis.__lastHp !== undefined && h < globalThis.__lastHp && globalThis.__reflexOn !== false) {
      const t0 = performance.now()
      jumpPulse(320)
      const nh = nearestHostile(10)
      if (nh) { const p = bot.entity.position; steerToward(p.x + (p.x - nh.e.position.x) * 2, p.y, p.z + (p.z - nh.e.position.z) * 2, true) }
      reflLog('dmg-react hp' + globalThis.__lastHp + '->' + h, t0)
    }
    globalThis.__lastHp = h
  } catch (_) {}
}
async function reflexEatSeq() {
  const FOODS = ['bread', 'cooked_beef', 'cooked_porkchop', 'cooked_mutton', 'cooked_chicken', 'cooked_cod', 'cooked_salmon', 'baked_potato', 'carrot', 'potato', 'apple', 'melon_slice', 'sweet_berries']
  const food = bot.inventory.items().find(x => FOODS.includes(x.name))
  if (!food) { lastEatTry = Date.now(); return }
  const t0 = performance.now(); const before = bot.food
  try { await bot.equip(food, 'hand') } catch (_) {}
  try { await Promise.race([bot.consume(), sleep(7000)]) } catch (_) {}
  if (bot.food === before) { try { bot.activateItem(); await sleep(2600); try { bot.deactivateItem() } catch (_) {} } catch (_) {} }
  lastEatTry = Date.now()
  reflLog('eat ' + food.name + ' food' + before + '->' + bot.food, t0)
}
async function reflexTick() {
  if (tickRun) return
  tickRun = true
  try {
    if (!bot || !bot.entity || !spawnedFlag || globalThis.__reflexOn === false) return
    if (!bot.__reflBound) { bot.__reflBound = true; globalThis.__lastHp = bot.health; try { bot.on('health', onHealthEvent) } catch (_) {} bindSidListeners() }
    if (inLobbyPos()) { if (reflexSwim) { reflexSwim = false; try { bot.setControlState('jump', false) } catch (_) {} } return }
    const p = bot.entity.position, now = Date.now()
    const feet = p.floored()
    // swim up (always)
    try {
      const head = bot.blockAt(p.offset(0, 1.6, 0))
      if (head && head.name === 'water') { if (!reflexSwim) { log('REFLEX swim up (head underwater)'); reflexSwim = true } bot.setControlState('jump', true) }
      else if (reflexSwim) { reflexSwim = false; try { bot.setControlState('jump', false) } catch (_) {} }
    } catch (_) {}
    // fire / lava escape (always)
    try {
      const atFeet = bot.blockAt(feet), belowB = bot.blockAt(new RVec3(feet.x, feet.y - 1, feet.z))
      const hot = b => b && (b.name === 'lava' || b.name === 'fire' || b.name === 'soul_fire')
      if (hot(atFeet) || hot(belowB)) {
        const t0 = performance.now()
        bot.setControlState('jump', true)
        steerToward(p.x + 4, p.y + 1, p.z + 4, true)
        reflLog('fire-escape at ' + feet.x + ',' + feet.y + ',' + feet.z, t0)
      }
    } catch (_) {}
    // fall save (always)
    try {
      const vel = bot.entity.velocity
      if (vel && vel.y < -0.45 && !(bot.blockAt(p.offset(0, 1.6, 0)) || {}).name?.includes('water')) {
        let drop = 0, hitName = null
        for (let y = feet.y - 1; y > feet.y - 30; y--) {
          const b = bot.blockAt(new RVec3(feet.x, y, feet.z))
          if (!b) continue
          if (b.name === 'water') { drop = 0; hitName = 'water'; break }
          if (b.name !== 'air' && b.name !== 'cave_air' && b.name !== 'void_air') { drop = feet.y - y; hitName = b.name; break }
        }
        if (hitName && hitName !== 'water' && drop > 4 && now - lastFallTry > 900) {
          lastFallTry = now
          const t0 = performance.now()
          const w = bot.findBlock({ matching: 'water', maxDistance: 18 })
          if (w) { steerToward(w.position.x + 0.5, w.position.y + 1, w.position.z + 0.5, true); reflLog('fall-save steer-water drop' + drop, t0) }
          else {
            const pref = ['cobbled_deepslate', 'dirt', 'stone', 'cobblestone', 'oak_planks', 'acacia_log', 'oak_fence']
            let blk = null
            for (const nm of pref) { blk = bot.inventory.items().find(x => x.name === nm); if (blk) break }
            const ref = bot.blockAt(new RVec3(feet.x, feet.y - 2, feet.z))
            if (blk && ref && ref.name !== 'air' && ref.name !== 'cave_air') {
              try {
                await equipHandVerified(blk.name)
                await Promise.race([bot.placeBlock(ref, new RVec3(0, 1, 0)), sleep(1600)])
                reflLog('fall-save MLG place drop' + drop, t0)
              } catch (e) { reflLog('fall-save MLG fail ' + String(e.message || e).slice(0, 60), t0) }
            } else reflLog('fall-save no-option drop' + drop, t0)
          }
        }
      }
    } catch (_) {}
    // projectile dodge (always)
    try {
      if (now - lastProjAt > 700) {
        for (const e of Object.values(bot.entities)) {
          if (!e || !e.position || !e.velocity || e.type !== 'object') continue
          if (!/arrow|fireball|trident|shulker_bullet|snowball|egg|potion/.test(e.name || '')) continue
          const v = e.velocity, rel = e.position.minus(p)
          const vv = v.x * v.x + v.y * v.y + v.z * v.z
          if (vv < 0.01) continue
          const t = -(rel.x * v.x + rel.y * v.y + rel.z * v.z) / vv
          if (t < 0 || t > 0.45) continue
          const cx = rel.x + v.x * t, cy = rel.y + v.y * t, cz = rel.z + v.z * t
          if (Math.sqrt(cx * cx + cy * cy + cz * cz) < 1.3) {
            lastProjAt = now
            const t0 = performance.now()
            const side = (strafeSide = -strafeSide) > 0 ? 'left' : 'right'
            try { bot.setControlState(side, true); setTimeout(() => { try { bot.setControlState(side, false) } catch (_) {} }, 260) } catch (_) {}
            reflLog('proj-dodge ' + e.name, t0)
            break
          }
        }
      }
    } catch (_) {}
    // stuck-jump while steering (always)
    try {
      if (bot.getControlState && bot.getControlState('forward')) {
        const hs = Math.hypot(bot.entity.velocity.x, bot.entity.velocity.z)
        if (hs < 0.08) {
          if (!lastStuckPos || lastStuckPos.distanceTo(p) > 0.5) { lastStuckPos = p.clone(); lastStuckAt = now }
          else if (now - lastStuckAt > 280) { jumpPulse(300); lastStuckAt = now; lastStuckPos = p.clone() }
        }
      }
    } catch (_) {}
    // combat micro (always when a hostile is close; overrides task movement)
    const nh = nearestHostile(16)
    let inCombat = false
    if (nh) {
      const nm = (nh.e.name || '').toLowerCase(), hp = bot.health
      if (nm.includes('creeper') && nh.d < 9) {
        inCombat = true
        if (now >= nextFaceAt) {
          nextFaceAt = now + 150
          const p2 = bot.entity.position
          steerToward(p2.x + (p2.x - nh.e.position.x) * 2, p2.y, p2.z + (p2.z - nh.e.position.z) * 2, true)
        }
        if (hp <= 8) lastEatTry = 0 // allow eat after escape
      } else if (hp <= 8 && nh.d < 10) {
        inCombat = true
        if (now >= nextFaceAt) {
          nextFaceAt = now + 150
          const p2 = bot.entity.position
          steerToward(p2.x + (p2.x - nh.e.position.x) * 2, p2.y, p2.z + (p2.z - nh.e.position.z) * 2, true)
        }
      } else if (nh.d <= 5) {
        inCombat = true
        const hp2 = bot.entity.position
        if (now >= nextFaceAt) {
          nextFaceAt = now + 180
          try { bot.lookAt(nh.e.position.offset(0, 0.8, 0), true).catch(() => {}) } catch (_) {}
        }
        if (now >= nextStrafeAt) { nextStrafeAt = now + 700; strafeSide = -strafeSide; try { bot.setControlState('left', strafeSide > 0); bot.setControlState('right', strafeSide < 0) } catch (_) {} }
        if (nh.d < 3.2 && now >= nextHopAt) { nextHopAt = now + 1100 + Math.random() * 600; jumpPulse(280) }
        if (nh.d < 4.4 && now >= nextSwingAt) {
          nextSwingAt = now + 580
          try {
            const w = bot.inventory.items().find(i => /sword$|_axe$/.test(i.name)) || bot.inventory.items().find(i => /pickaxe$/.test(i.name))
            if (w && (!bot.heldItem || bot.heldItem.name !== w.name)) { bot.equip(w, 'hand').catch(() => {}); }
          } catch (_) {}
          try { bot.attack(nh.e) } catch (_) {}
        }
      }
      if (inCombat && !reflexBusy && nh.d > 5 && !nm.includes('creeper') && hp > 8) {
        reflexBusy = true
        const tgt = nh.e
        ;(async () => {
          const t0 = performance.now()
          try {
            const w = bot.inventory.items().find(i => /sword$|_axe$/.test(i.name)) || bot.inventory.items().find(i => /pickaxe$/.test(i.name))
            if (w) await bot.equip(w, 'hand')
            for (let i = 0; i < 6; i++) {
              if (!bot.entity || globalThis.__reflexOn === false) break
              const cur = Object.values(bot.entities).find(e => e && e.id === tgt.id)
              if (!cur || !cur.position) break
              const d = bot.entity.position.distanceTo(cur.position)
              if (d < 4.2) break
              await navigateTo(cur.position.x, cur.position.y, cur.position.z, { range: 2.5, timeout: 4 })
            }
            reflLog('engage ' + (tgt.name || '?'), t0)
          } catch (_) {}
          reflexBusy = false
        })()
      }
    }
    if (!inCombat) {
      // eat reflex (busy-gated sequence)
      if (!reflexBusy && (bot.food <= 14 || (bot.health <= 12 && bot.food <= 18)) && now - lastEatTry > 30000) {
        reflexBusy = true
        reflexEatSeq().catch(() => {}).finally(() => { reflexBusy = false })
      } else if (!reflexBusy && !globalThis.__curStep && !globalThis.__craftActive) {
        // pickup reflex: loose items within 3m (skipped while a brain cmd/craft runs - mid-sequence pickup desyncs cursor)
        try {
          const it = Object.values(bot.entities).find(e => e && e.name === 'item' && e.position && p.distanceTo(e.position) < 4.5)
          if (it) {
            reflexBusy = true
            const t0 = performance.now()
            gotoOnce(it.position.x, it.position.y, it.position.z, 0.6, 2600).then(() => { reflLog('pickup', t0) }).catch(() => {}).finally(() => { reflexBusy = false })
          }
        } catch (_) {}
      }
    }
  } catch (_) {}
  tickRun = false
}
setInterval(() => { reflexTick().catch(() => {}) }, 75)
setInterval(() => { try { if (bot && spawnedFlag && bot._client && !inLobbyPos()) { bot._client.write('tick_end', {}); globalThis.__teOk = (globalThis.__teOk || 0) + 1 } } catch (e) { globalThis.__teErr = String(e.message || e).slice(0, 120) } }, 50)

// ---- periodic SNAP: continuous text feed of what barbs senses, for the assistant ----
let chatRing = []
function writeBrainState() {
  try {
    if (!bot || !spawnedFlag || !bot.entity) return
    const p = bot.entity.position
    let near = ''
    try {
      const es = Object.values(bot.entities).filter(e => e && e !== bot.entity && e.position && p.distanceTo(e.position) <= 32)
      es.sort((a, b2) => p.distanceTo(a.position) - p.distanceTo(b2.position))
      near = es.slice(0, 6).map(e => (e.username || e.name || '?') + '@' + p.distanceTo(e.position).toFixed(0) + 'm').join(',')
    } catch (_) {}
    try {
      const nowQ = Date.now()
      if (!inLobbyPos() && nowQ - (globalThis.__lastQuackTpa || 0) > 60000) {
        const q = Object.values(bot.entities).find(e => e && e !== bot.entity && e.position && (e.username === 'quack' || e.username === 'Quack') && p.distanceTo(e.position) <= 32)
        if (q) { globalThis.__lastQuackTpa = nowQ; try { bot.chat('/tpa quack') } catch (_) {} try { log('AUTO-TPA quack detected @' + p.distanceTo(q.position).toFixed(0) + 'm') } catch (_) {} }
      }
    } catch (_) {}
    brainWrite('brainstate.json', { ts: Date.now(), pos: [+p.x.toFixed(1), +p.y.toFixed(1), +p.z.toFixed(1)], hp: Math.round(bot.health), food: Math.round(bot.food), ping: (bot.players[bot.username] && bot.players[bot.username].ping) || -1, inv: bot.inventory.items().map(i => i.name + 'x' + i.count).join(','), near, chat: chatRing.slice(-12).join(' | '), dim: (bot.game && bot.game.dimension) || '?', mode: (bot.game && bot.game.gameMode) || '?', backend: inLobbyPos() ? 'lobby' : 'survival', refl: globalThis.__lastReflex || '-', held: ((bot.inventory.slots[36 + (bot.quickBarSlot || 0)] || {}).name) || '-', free: 36 - bot.inventory.items().length, proc: Math.round(process.memoryUsage().rss / 1048576), step: globalThis.__curStep || '', drops: (() => { try { return Object.values(bot.entities).filter(e => e && e.name === 'item' && e.position && p.distanceTo(e.position) < 16).length } catch (_) { return -1 } })() })
  } catch (_) {}
}
setInterval(writeBrainState, 5000)

setInterval(() => {
  try {
    if (!bot || !spawnedFlag || !bot.entity) return
    const p = bot.entity.position
    let near = ''
    try {
      const es = Object.values(bot.entities).filter(e => e && e !== bot.entity && e.position && p.distanceTo(e.position) <= 32)
      es.sort((a, b2) => p.distanceTo(a.position) - p.distanceTo(b2.position))
      near = es.slice(0, 4).map(e => (e.username || e.name || '?') + '@' + p.distanceTo(e.position).toFixed(0) + 'm').join(',')
    } catch (_) {}
    log('SNAP pos (' + p.x.toFixed(1) + ',' + p.y.toFixed(1) + ',' + p.z.toFixed(1) + ') hp ' + Math.round(bot.health) + ' food ' + Math.round(bot.food) + ' inv ' + bot.inventory.items().map(i => i.name + 'x' + i.count).join(',') + ' near ' + (near || 'none'))
  } catch (_) {}
}, 60000)

// ---- tiny HTTP server + self-ping: keeps free web-app instances from idle-sleep ----
try {
  const http = require('http')
  const port = process.env.PORT || 3000
  const srv = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('barbs ok') })
  srv.listen(port, '0.0.0.0', () => log('keepalive http server on', port))
  const selfUrl = process.env.SELF_URL || process.env.RENDER_EXTERNAL_URL || 'https://barbs.fadehost.app/'
  const pingSelf = () => { try { const lib = selfUrl.startsWith('https') ? require('https') : http; const rq = lib.get(selfUrl, r => { r.resume() }); rq.on('error', () => {}) } catch (_) {} }
  setInterval(pingSelf, 120000)
  setTimeout(pingSelf, 5000)
} catch (e) { try { log('http keepalive err', e.message) } catch (_) {} }
