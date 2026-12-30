// Yui vendor port (yui-vendor-keys.md): what the module child and the vendor host both know. Fixed actions, bounds and the allow-list of answer fields.
export const VENDOR_PROTOCOL = 1
export const VENDOR_SOCKET = '/srv/bellteam/state/auth-mediation/vendor-socket/vendor.sock' // in the state volume the Body already mounts (runtime/vendor-host-unit.md)
export const BATCH_MS = 20000, COMMAND_MS = 10000, BATCH_MAX = 256, LAN_MAX = 256, PARALLEL = 10
export const MAX_REQUEST = 512 << 10, MAX_REPLY = 2 << 20
export const REGIONS = Object.freeze({ us: 'https://openapi.tuyaus.com', eu: 'https://openapi.tuyaeu.com', jp: 'https://openapi.tuyajp.com', we: 'https://openapi-weaz.tuyaeu.com', in: 'https://openapi.tuyain.com', cn: 'https://openapi.tuyacn.com' })
export const SECRET_FIELDS = Object.freeze({ switchbot: ['token', 'secret'], remo: ['token'], tuya: ['accessId', 'secret', 'uid'], 'tuya-local': ['localKey'] })
export const COMMANDS = new Set(['switchbot.command', 'remo.aircon', 'remo.light', 'remo.signal', 'tuya.command'])
export const READS = new Set(['switchbot.devices', 'switchbot.status', 'remo.devices', 'remo.appliances', 'tuya.read'])
export const ID = /^[A-Za-z0-9_-]{1,64}$/u
export const KIND_OF = action => action.startsWith('switchbot.') ? 'switchbot' : action.startsWith('remo.') ? 'remo' : action.startsWith('tuya.') ? 'tuya' : null
export const TUYA_KINDS = Object.freeze({
  status_batch: ['ids'], status: ['id'], device: ['id'], user_devices: [], associated_devices: [], iot03_devices: [], v13_devices: [], v2_devices: [],
  homes: [], home_devices: ['id'], rooms: ['id'], room_devices: ['id', 'room'], specifications: ['id'],
})
const SB_COMMANDS = new Set(['turnOn', 'turnOff', 'press', 'setPosition', 'close', 'open', 'lock', 'unlock', 'setBrightness', 'setAll'])
const AIRCON_FIELDS = ['button', 'operation_mode', 'temperature', 'air_volume', 'air_direction']

export const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const only = (value, required, optional = []) => isObject(value) && required.every(k => value[k] !== undefined) && Object.keys(value).every(k => required.includes(k) || optional.includes(k))
const str = (value, max = 512) => typeof value === 'string' && value.length >= 1 && value.length <= max && !value.includes('\0')
const id = value => typeof value === 'string' && ID.test(value)
const scalar = value => typeof value === 'boolean' || Number.isFinite(value) || (typeof value === 'string' && value.length <= 1024)

// The args of one typed call. False = refused before anything is opened or sent.
export function validArgs(action, args) {
  switch (action) {
    case 'switchbot.devices': case 'remo.devices': case 'remo.appliances': return only(args, [])
    case 'switchbot.status': return only(args, ['id']) && id(args.id)
    case 'switchbot.command': return only(args, ['id', 'command'], ['parameter']) && id(args.id) && SB_COMMANDS.has(args.command) && (args.parameter === undefined || scalar(args.parameter))
    case 'remo.aircon': return only(args, ['id'], AIRCON_FIELDS) && id(args.id) && AIRCON_FIELDS.every(k => args[k] === undefined || (typeof args[k] === 'string' && args[k].length <= 64))
    case 'remo.light': return only(args, ['id', 'button']) && id(args.id) && str(args.button, 64)
    case 'remo.signal': return only(args, ['id']) && id(args.id)
    case 'tuya.command': return only(args, ['id', 'region', 'commands']) && id(args.id) && Object.hasOwn(REGIONS, args.region) && Array.isArray(args.commands) && args.commands.length >= 1 && args.commands.length <= 16
      && args.commands.every(c => only(c, ['code', 'value']) && typeof c.code === 'string' && /^[A-Za-z0-9_]{1,64}$/u.test(c.code) && scalar(c.value))
    case 'tuya.read': {
      if (!isObject(args) || !Object.hasOwn(TUYA_KINDS, args.kind) || !Object.hasOwn(REGIONS, args.region)) return false
      const needed = TUYA_KINDS[args.kind], cursor = ['v13_devices', 'v2_devices'].includes(args.kind) ? ['cursor'] : []
      return only(args, ['kind', 'region', ...needed], ['localKeys', ...cursor]) && ['id', 'room'].every(k => !needed.includes(k) || id(args[k]))
        && (!needed.includes('ids') || (Array.isArray(args.ids) && args.ids.length >= 1 && args.ids.length <= 20 && args.ids.every(id)))
        && (args.cursor === undefined || str(args.cursor, 512)) && (args.localKeys === undefined || typeof args.localKeys === 'boolean')
    }
    default: return false
  }
}
export const validSealFields = (kind, fields) => Object.hasOwn(SECRET_FIELDS, kind) && only(fields, [], kind === 'tuya-local' ? ['deviceId', 'localKey'] : SECRET_FIELDS[kind])
  && Object.entries(fields).every(([k, v]) => k === 'deviceId' ? id(v) : k === 'localKey' ? typeof v === 'string' && Buffer.byteLength(v) === 16 : str(v))
export const validLanItem = (action, item) => action === 'tuya.lan.frame'
  ? only(item, ['id', 'version', 'cmd', 'seq', 'sealed'], ['dps']) && id(item.id) && ['3.1', '3.3'].includes(item.version) && ['query', 'control'].includes(item.cmd)
    && Number.isInteger(item.seq) && item.seq >= 0 && item.seq <= 0xffffffff && str(item.sealed, 1024) && (item.cmd === 'query' ? item.dps === undefined : isObject(item.dps) && JSON.stringify(item.dps).length <= 4096)
  : only(item, ['id', 'version', 'frame', 'sealed']) && id(item.id) && ['3.1', '3.3'].includes(item.version) && str(item.frame, 16384) && str(item.sealed, 1024)

// Allow-list of the answer: every other vendor field is dropped. Applied by the host to the vendor's answer and again by the child to the host's reply.
const pick = (value, shape) => {
  if (Array.isArray(shape)) return Array.isArray(value) ? value.map(v => pick(v, shape[0])).filter(v => v !== undefined) : undefined
  if (typeof shape === 'function') return shape(value)
  if (!isObject(value)) return undefined
  return Object.fromEntries(Object.entries(shape).map(([k, s]) => [k, Object.hasOwn(value, k) ? pick(value[k], s) : undefined]).filter(([, v]) => v !== undefined))
}
const s = value => scalar(value) || value === null ? value : undefined
const map = each => value => isObject(value) ? Object.fromEntries(Object.entries(value).slice(0, 32).map(([k, v]) => [k, pick(v, each)]).filter(([, v]) => v !== undefined)) : undefined
const SB_DEVICE = { deviceId: s, deviceName: s, deviceType: s, hubDeviceId: s, enableCloudService: s }
const EVENT = { val: s }
const TUYA_DEVICE = { id: s, devId: s, device_id: s, deviceId: s, name: s, online: s, isOnline: s, category: s, product_name: s, productName: s, status: [{ code: s, value: s }], sealedLocal: s }
const SPEC = [{ code: s, dp_id: s, dpId: s }]
const SHAPES = {
  'switchbot.devices': { deviceList: [SB_DEVICE], devices: [SB_DEVICE], infraredRemoteList: [SB_DEVICE] },
  'switchbot.status': { deviceMode: s, power: s, temperature: s, humidity: s, brightness: s, slidePosition: s, position: s, lockState: s },
  'remo.devices': [{ id: s, name: s, newest_events: { te: EVENT, hu: EVENT, il: EVENT } }],
  'remo.appliances': [{ id: s, nickname: s, type: s, device: { name: s }, aircon: { range: { modes: map({ temp: [s], vol: [s], dir: [s] }) } },
    settings: { temp: s, mode: s, button: s, vol: s, dir: s }, light: { state: { power: s, brightness: s } }, signals: [{ id: s, name: s }] }],
  status_batch: [{ id: s, status: [{ code: s, value: s }] }], status: [{ code: s, value: s }], device: TUYA_DEVICE,
  homes: { list: [{ home_id: s, homeId: s, name: s }] }, rooms: { list: [{ room_id: s, roomId: s, name: s }] },
  specifications: { functions: SPEC, status: SPEC }, list: { list: [TUYA_DEVICE], last_row_key: s, has_more: s },
}
export function project(action, args, value) {
  const shape = action !== 'tuya.read' ? SHAPES[action] : SHAPES[args.kind] ?? SHAPES.list
  return shape ? pick(value, shape) ?? (Array.isArray(shape) ? [] : {}) : null
}
