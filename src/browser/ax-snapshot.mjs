// Accessibility-tree uid snapshot, Shadow-DOM fallback, key-combo mapping, and controlled-form fill helpers.

export const ACTIONABLE_AX_ROLES = new Set([
  'button', 'link', 'textbox', 'searchbox', 'combobox', 'listbox', 'option',
  'checkbox', 'radio', 'switch', 'slider', 'spinbutton', 'tab', 'menuitem',
  'menuitemcheckbox', 'menuitemradio', 'treeitem', 'disclosuretriangle', 'popupbutton',
])

export function boxFromQuad(quad) {
  if (!Array.isArray(quad) || quad.length < 8) return null
  const xs = [quad[0], quad[2], quad[4], quad[6]].map(Number)
  const ys = [quad[1], quad[3], quad[5], quad[7]].map(Number)
  if (xs.some(Number.isNaN) || ys.some(Number.isNaN)) return null
  const left = Math.min(...xs), right = Math.max(...xs)
  const top = Math.min(...ys), bottom = Math.max(...ys)
  const width = Math.round(right - left), height = Math.round(bottom - top)
  if (width <= 0 || height <= 0) return null
  return {
    x: Math.round(left),
    y: Math.round(top),
    width,
    height,
    centerX: Math.round((left + right) / 2),
    centerY: Math.round((top + bottom) / 2),
  }
}

function axPropMap(node) {
  const map = new Map()
  for (const p of node?.properties ?? []) {
    if (p?.name) map.set(p.name, p.value?.value)
  }
  return map
}

export function extractAxInteractiveCandidates(nodes = []) {
  const out = []
  const seenBackend = new Set()
  for (const node of nodes) {
    if (!node || node.ignored) continue
    const backendNodeId = node.backendDOMNodeId
    if (!Number.isInteger(backendNodeId) || seenBackend.has(backendNodeId)) continue
    const role = String(node.role?.value ?? '').trim()
    const roleKey = role.toLowerCase()
    const props = axPropMap(node)
    if (props.get('hidden') === true) continue
    const focusable = props.get('focusable') === true || props.get('editable') !== undefined
    if (!ACTIONABLE_AX_ROLES.has(roleKey) && !focusable) continue
    const name = String(node.name?.value ?? '').trim().slice(0, 120)
    if (!ACTIONABLE_AX_ROLES.has(roleKey) && !name) continue
    seenBackend.add(backendNodeId)
    const inputType = String(props.get('inputType') ?? '').toLowerCase()
    const isPassword = inputType === 'password' || roleKey === 'passwordtext'
    const rawVal = node.value?.value
    const value = isPassword ? '' : (rawVal === undefined || rawVal === null ? '' : String(rawVal).slice(0, 120))
    out.push({
      backendNodeId,
      role: role || 'generic',
      type: inputType,
      name,
      text: name || value,
      value,
      disabled: props.get('disabled') === true,
      ...(props.has('checked') ? { checked: props.get('checked') } : {}),
      ...(props.has('expanded') ? { expanded: Boolean(props.get('expanded')) } : {}),
      ...(props.get('focused') === true ? { focused: true } : {}),
    })
  }
  return out
}

const KEY_TABLE = {
  Enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', vk: 9 },
  Escape: { key: 'Escape', code: 'Escape', vk: 27 },
  Esc: { key: 'Escape', code: 'Escape', vk: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  Delete: { key: 'Delete', code: 'Delete', vk: 46 },
  Space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
  ' ': { key: ' ', code: 'Space', vk: 32, text: ' ' },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  Home: { key: 'Home', code: 'Home', vk: 36 },
  End: { key: 'End', code: 'End', vk: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', vk: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', vk: 34 },
}

const MODIFIER_BITS = {
  alt: 1, option: 1,
  control: 2, ctrl: 2,
  meta: 4, cmd: 4, command: 4, super: 4,
  shift: 8,
}

export function parseKeyCombo(rawKey = 'Enter') {
  const raw = String(rawKey || 'Enter')
  if (raw === ' ') return { ...KEY_TABLE[' '], modifiers: 0 }
  const parts = raw.split('+').map(p => p.trim()).filter(Boolean)
  let modifiers = 0
  let main = 'Enter'
  for (let i = 0; i < parts.length; i++) {
    const bit = MODIFIER_BITS[parts[i].toLowerCase()]
    if (bit && i < parts.length - 1) modifiers |= bit
    else main = parts[i]
  }
  if (KEY_TABLE[main]) {
    const entry = KEY_TABLE[main]
    return {
      key: entry.key,
      code: entry.code,
      windowsVirtualKeyCode: entry.vk,
      modifiers,
      ...(modifiers === 0 && entry.text ? { text: entry.text } : {}),
    }
  }
  if (/^[A-Za-z]$/u.test(main)) {
    const upper = main.toUpperCase()
    const ch = (modifiers & 8) ? upper : main.toLowerCase()
    return {
      key: ch,
      code: `Key${upper}`,
      windowsVirtualKeyCode: upper.charCodeAt(0),
      modifiers,
      ...((modifiers & ~8) === 0 ? { text: ch } : {}),
    }
  }
  if (/^[0-9]$/u.test(main)) {
    return {
      key: main,
      code: `Digit${main}`,
      windowsVirtualKeyCode: main.charCodeAt(0),
      modifiers,
      ...(modifiers === 0 ? { text: main } : {}),
    }
  }
  return { key: main, code: '', windowsVirtualKeyCode: 0, modifiers }
}

// Walks document + open shadow roots so Google Web Components / Lit / Material controls and text are visible.
// Note: preserves `.slice(0, ${limit})` literal shape tested by browser-play-console-hang.test.mjs.
export function shadowSnapshotExpression({ limit, textLimit }) {
  return `(() => {
    const selector = 'a,button,input,select,textarea,[role="button"],[role="link"],[role="tab"],[role="menuitem"],[role="checkbox"],[role="radio"],[role="switch"],[role="slider"],[role="combobox"],[role="option"],[contenteditable="true"],[onclick]'
    const shown = el => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden'
    const all = []
    const textChunks = []
    const walk = root => {
      if (!root || typeof root.querySelectorAll !== 'function') return
      for (const el of root.querySelectorAll(selector)) all.push(el)
      for (const host of root.querySelectorAll('*')) {
        if (host.shadowRoot) {
          walk(host.shadowRoot)
          const st = (host.shadowRoot.textContent || '').trim()
          if (st) textChunks.push(st)
        }
      }
    }
    walk(document)
    const bodyText = (document.body?.innerText || '').trim()
    const mergedText = (bodyText ? [bodyText, ...textChunks] : textChunks).join('\\n').slice(0, ${textLimit})
    const picked = all.filter(shown).concat(all.filter(el => !shown(el))).slice(0, ${limit})
    return {
      url: location.href,
      title: document.title,
      text: mergedText,
      totalInteractive: all.length,
      interactive: picked.map((el, i) => {
        const type = (el.getAttribute('type') || '').toLowerCase()
        const isPw = type === 'password'
        const r = el.getBoundingClientRect()
        const vis = shown(el) && r.width > 0 && r.height > 0
        const rawVal = isPw ? '' : (typeof el.value === 'string' ? el.value : '')
        return {
          index: i,
          uid: 'dom-' + i,
          tag: el.tagName.toLowerCase(),
          role: el.getAttribute('role') || el.tagName.toLowerCase(),
          type,
          text: (el.innerText || rawVal || el.getAttribute('aria-label') || el.getAttribute('placeholder') || '').trim().slice(0, 80),
          id: el.id || '',
          name: el.getAttribute('name') || '',
          visible: vis,
          box: vis ? { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) } : null
        }
      })
    }
  })()`
}

// Passed to Runtime.callFunctionOn (for backendNodeId) or wrapped for selector evaluation.
export const FILL_ELEMENT_FN_SOURCE = `function fillTarget(rawValue) {
  const el = this
  if (!el) return { error: 'NOT_FOUND' }
  const val = String(rawValue ?? '')
  const tag = (el.tagName || '').toLowerCase()
  const type = (el.getAttribute?.('type') || '').toLowerCase()
  const role = (el.getAttribute?.('role') || '').toLowerCase()
  el.scrollIntoView?.({ block: 'center', inline: 'center' })
  el.focus?.()
  if (tag === 'select') {
    const opt = [...(el.options || [])].find(o => o.value === val || (o.textContent || '').trim() === val)
    if (!opt) return { error: 'OPTION_NOT_FOUND' }
    el.value = opt.value
    el.dispatchEvent(new Event('input', { bubbles: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
    return { ok: true, kind: 'select', value: el.value }
  }
  if (type === 'checkbox' || type === 'radio' || role === 'switch' || role === 'checkbox') {
    const want = !['false', '0', 'off', 'no'].includes(val.trim().toLowerCase())
    if (typeof el.checked === 'boolean' && el.checked !== want) el.click?.()
    else if (el.getAttribute?.('aria-checked') !== null && (el.getAttribute('aria-checked') === 'true') !== want) el.click?.()
    return { ok: true, kind: 'toggle', checked: want }
  }
  if (el.isContentEditable) {
    el.textContent = val
    el.dispatchEvent(new InputEvent('input', { bubbles: true, data: val, inputType: 'insertText' }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
    return { ok: true, kind: 'contenteditable' }
  }
  const proto = tag === 'textarea' ? window.HTMLTextAreaElement?.prototype : window.HTMLInputElement?.prototype
  const setter = proto && Object.getOwnPropertyDescriptor(proto, 'value')?.set
  if (setter) setter.call(el, val)
  else el.value = val
  el.dispatchEvent(new Event('input', { bubbles: true }))
  el.dispatchEvent(new Event('change', { bubbles: true }))
  return { ok: true, kind: 'input' }
}`

export function fillSelectorExpression(selector, value) {
  return `(() => {
    let el
    try { el = document.querySelector(${JSON.stringify(selector)}) } catch { return { error: 'INVALID_SELECTOR' } }
    if (!el) return { error: 'NOT_FOUND' }
    return (${FILL_ELEMENT_FN_SOURCE}).call(el, ${JSON.stringify(String(value ?? ''))})
  })()`
}

export function waitForConditionExpression({ texts = [], selector = '', state = 'visible' }) {
  return `(() => {
    const wantGone = ${JSON.stringify(state === 'gone')}
    const texts = ${JSON.stringify(texts)}
    const sel = ${JSON.stringify(selector)}
    const shown = el => !!el && el.getClientRects?.().length > 0 && getComputedStyle(el).visibility !== 'hidden'
    const roots = [document]
    const collectRoots = root => {
      if (!root?.querySelectorAll) return
      for (const el of root.querySelectorAll('*')) if (el.shadowRoot) { roots.push(el.shadowRoot); collectRoots(el.shadowRoot) }
    }
    collectRoots(document)
    let matched = false
    let matchedBy = null
    if (sel) {
      for (const r of roots) {
        let found = []
        try { found = [...r.querySelectorAll(sel)] } catch { return { error: 'INVALID_SELECTOR' } }
        if (found.some(shown)) { matched = true; matchedBy = sel; break }
      }
    }
    if (!matched && texts.length) {
      const visibleText = (document.body?.innerText || '')
      for (const t of texts) {
        if (visibleText.includes(t)) { matched = true; matchedBy = t; break }
        for (const r of roots) {
          const hit = [...(r.querySelectorAll?.('[aria-label],[placeholder],button,a,span,div,h1,h2,h3,p,label') || [])].find(el =>
            shown(el) && ((el.getAttribute?.('aria-label') || '').includes(t) || (el.textContent || '').includes(t))
          )
          if (hit) { matched = true; matchedBy = t; break }
        }
        if (matched) break
      }
    }
    return { satisfied: wantGone ? !matched : matched, matchedBy }
  })()`
}
