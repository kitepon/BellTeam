// Keyholes (contract 1.47, docs/keyholes.md): a device is known by its own key. The store holds only entry ids, public keys with roles and used numbers.
// WebCrypto only (Node >= 22 and workerd). No node: imports. Nothing is ever logged and no input is echoed.
import { b64u, fromB64u, randomBytes, sha256, utf8 } from "../crypto.js";
/** For tests only (1.48): it has no cross-process serialization, which a product sharing storage must provide (docs/keyholes.md "The store"). Expired used-number records are dropped on the next call. */
export class MemoryKeyholeStore {
    now;
    holes = new Map();
    used = new Map();
    constructor(now = Date.now) {
        this.now = now;
    }
    keyhole(key) { const h = this.holes.get(key); return h && { ...h }; }
    keys(entry) {
        const out = [];
        for (const [key, h] of this.holes)
            if (h.entry === entry)
                out.push({ key, role: h.role });
        return out;
    }
    write(ops) {
        for (const k of ops.delete)
            this.holes.delete(k);
        for (const [k, h] of ops.set)
            this.holes.set(k, { entry: h.entry, role: h.role });
    }
    useOnce(id, untilMs) {
        const now = this.now();
        for (const [k, until] of this.used)
            if (until < now)
                this.used.delete(k);
        if (this.used.has(id))
            return false;
        this.used.set(id, untilMs);
        return true;
    }
}
const STATUS = {
    bad_request: 400,
    key_invalid: 401,
    time_off: 401,
    key_replayed: 401,
    not_signed_in: 401,
    not_parent: 403,
    not_child: 403,
    add_not_yours: 403,
    add_invalid: 403,
    consent_invalid: 403,
    signer_not_parent: 403,
    not_found: 404,
    already_in_entry: 409,
    recovery_changed: 409,
    add_used: 409,
    internal: 500,
};
export class KeyholeError extends Error {
    code;
    status;
    /** Only on time_off: the server's clock, so that the device can say which clock is wrong. */
    now;
    constructor(code, now) {
        super(code);
        this.name = "KeyholeError";
        this.code = code;
        this.status = STATUS[code];
        if (now !== undefined)
            this.now = now;
    }
    body() { return this.now === undefined ? { error: this.code } : { error: this.code, now: this.now }; }
}
const fail = (code, now) => { throw new KeyholeError(code, now); };
const SKEW_MS = 120_000;
const ADD_WINDOW_MS = 600_000;
// 1.59: the browser gives its consent 10 minutes; the server allows 10 more for the browser's clock.
const CONSENT_AHEAD_MS = 1_200_000;
const HEADER = /^v1 k=([A-Za-z0-9_-]{87}) t=(0|[1-9][0-9]{0,14}) n=([A-Za-z0-9_-]{22}) s=([A-Za-z0-9_-]{86})$/;
const PUB = /^[A-Za-z0-9_-]{87}$/;
const SIG = /^[A-Za-z0-9_-]{86}$/;
const ROUTE = /\/keys\/(start|accept|admit|others|leave|me|recovery|recover)$/;
const utf8Strict = new TextDecoder("utf-8", { fatal: true });
const buf = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
/** 1.48: a base64url text is taken only in its canonical form (encoding its bytes again gives the same text). */
export const canonical = (text) => { try {
    return b64u(fromB64u(text)) === text;
}
catch {
    return false;
} };
// Half the order of P-256 (1.48 K3: a signature with a higher s is the twin of a low one and is refused).
const HALF_N = BigInt("0x7FFFFFFF800000007FFFFFFFFFFFFFFFDE737D56D38BCF4279DCE5617E3192A8");
const lowS = (sig) => { let s = 0n; for (const b of sig.subarray(32))
    s = (s << 8n) | BigInt(b); return s <= HALF_N; };
/** A public key taken only as a canonical b64u of a 65-byte uncompressed P-256 point that is on the curve; otherwise undefined. */
export async function importPub(pub) {
    try {
        if (!PUB.test(pub) || !canonical(pub))
            return undefined;
        const raw = fromB64u(pub);
        if (raw.length !== 65 || raw[0] !== 4)
            return undefined;
        return await crypto.subtle.importKey("raw", buf(raw), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    }
    catch {
        return undefined;
    }
}
/** ECDSA P-256 / SHA-256 over `text`, the public key a 65-byte point and the signature 64-byte r||s with low s, both canonical b64u. Any malformed input is `false`. */
export async function verifies(pub, text, sig) {
    try {
        if (!SIG.test(sig) || !canonical(sig))
            return false;
        const rs = fromB64u(sig);
        const key = await importPub(pub);
        if (!key || rs.length !== 64 || !lowS(rs))
            return false;
        return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, buf(rs), buf(utf8(text)));
    }
    catch {
        return false;
    }
}
export function headerValue(h, name) {
    if (typeof h.get === "function")
        return h.get(name) ?? undefined;
    for (const [k, v] of Object.entries(h)) {
        if (k.toLowerCase() !== name)
            continue;
        return typeof v === "string" ? v : v?.length === 1 ? v[0] : undefined;
    }
    return undefined;
}
const isRole = (r) => r === "parent" || r === "child";
export function readAdd(body) {
    const add = body.add;
    if (typeof add !== "object" || add === null || Array.isArray(add))
        return fail("bad_request");
    const { key, role, issued, signer, s } = add;
    if (typeof key !== "string" || !isRole(role) || typeof issued !== "number" || !Number.isSafeInteger(issued) || typeof signer !== "string" || typeof s !== "string")
        return fail("bad_request");
    return { key, role, issued, signer, s };
}
// Serialize the reads and writes of mutating routes sharing a store in this process.
const mutations = new WeakMap();
export function serializeKeyholes(store, run) {
    const result = (mutations.get(store) ?? Promise.resolve()).then(run);
    mutations.set(store, result.then(() => undefined, () => undefined));
    return result;
}
/** scheme://host[:port] only, answered in lower case with the default port dropped and no trailing slash. */
export function normalOrigin(origin, who) {
    if (!/^https?:\/\/[^/?#@]+$/i.test(origin))
        throw new Error(who + ": origin must be scheme://host[:port]");
    return new URL(origin).origin;
}
export function createKeyholes(config) {
    const { appId, store, onEvent } = config;
    const now = config.now ?? Date.now;
    const random = config.random ?? randomBytes;
    if (appId.length === 0 || appId.length > 128 || appId.includes("\n"))
        throw new Error("keyholes: appId must be 1 to 128 characters without a newline");
    const origin = normalOrigin(config.origin, "keyholes");
    /** The signed-request check, in the order of docs/keyholes.md. `hole` is undefined for a key in no entry. */
    async function check(req) {
        const m = HEADER.exec(headerValue(req.headers, "login-billing-key") ?? "");
        if (!m)
            return fail("key_invalid");
        const [, k, t, n, s] = m;
        if (!req.path.startsWith("/") || /[\r\n]/.test(req.path) || !/^[A-Za-z]+$/.test(req.method) || !canonical(n))
            return fail("key_invalid");
        const text = ["lbk1", "req", appId, k, req.method.toUpperCase(), req.path, b64u(await sha256(req.body)), origin, t, n].join("\n");
        if (!(await verifies(k, text, s)))
            return fail("key_invalid");
        const at = now();
        if (Math.abs(Number(t) - at) > SKEW_MS)
            return fail("time_off", at);
        if (!(await store.useOnce(`n:${k}:${n}`, Number(t) + SKEW_MS)))
            return fail("key_replayed");
        return { key: k, hole: await store.keyhole(k), nonce: n };
    }
    async function verify(req) {
        const { key, hole } = await check(req);
        if (!hole)
            return fail("not_signed_in");
        return { entry: hole.entry, key, role: hole.role };
    }
    // Events go out after the write, one at a time and in order; a handler that throws or rejects never fails the change.
    async function emit(events) {
        if (!onEvent)
            return;
        for (const e of events) {
            try {
                await onEvent(e);
            }
            catch { /* the product's failure is the product's */ }
        }
    }
    const newEntry = () => b64u(random(16));
    async function start(key, hole, body, events) {
        if (!isRole(body.role))
            return fail("bad_request");
        if (hole)
            return fail("already_in_entry");
        if (body.role !== "parent")
            return fail("not_parent");
        const entry = newEntry();
        await store.write({ set: [[key, { entry, role: "parent" }]], delete: [] });
        events.push({ type: "added", entry, key, role: "parent" });
        return { entry, role: "parent" };
    }
    /** The tail shared by accept and admit (1.49, 11.12): one parent per entry. `role` "parent" is a hand-over: the key becomes the entry's parent and the signer a child. A parent of another entry brings that entry's devices along as children; its old entry is gone (joined). */
    async function join(key, role, signer, E, events) {
        const cur = await store.keyhole(key);
        const ops = { set: [[key, { entry: E, role }]], delete: [] };
        if (role === "parent")
            ops.set.push([signer, { entry: E, role: "child" }]);
        if (!cur) {
            events.push({ type: "added", entry: E, key, role });
        }
        else if (cur.entry === E) {
            if (cur.role === role)
                ops.set = ops.set.filter(([k]) => k !== key); // the key is already so; only a hand-over still makes the signer a child (an entry kept from 0.21.x may hold two parents)
        }
        else if (cur.role === "child") {
            const left = (await store.keys(cur.entry)).some((h) => h.key !== key);
            events.push({ type: "removed", entry: cur.entry, key, role: cur.role }, { type: "added", entry: E, key, role });
            if (!left)
                events.push({ type: "emptied", entry: cur.entry });
        }
        else {
            for (const h of await store.keys(cur.entry))
                if (h.key !== key)
                    ops.set.push([h.key, { entry: E, role: "child" }]);
            events.push({ type: "joined", from: cur.entry, into: E });
        }
        if (ops.set.length)
            await store.write(ops);
        return { entry: E, role };
    }
    /** The add of accept and admit: well-formed, the signer a parent, the signature, the time and the single use, in this order. The caller has already judged whose key it is. */
    async function takeAdd(add) {
        const { key, role, issued, signer, s } = add;
        const text = ["lbk1", "add", appId, key, role, String(issued), signer].join("\n");
        if (!(await verifies(signer, text, s)))
            return fail("add_invalid");
        const into = await store.keyhole(signer);
        if (into?.role !== "parent")
            return fail("signer_not_parent");
        const at = now();
        if (Math.abs(issued - at) > ADD_WINDOW_MS)
            return fail("time_off", at);
        // 1.48 K3: the record is the signed content, so no other spelling of one signature, and no second signature of one add, is a new add.
        if (!(await store.useOnce(`a:${b64u(await sha256(utf8(text)))}`, issued + ADD_WINDOW_MS)))
            return fail("add_used");
        return into;
    }
    async function accept(key, body, events) {
        const add = readAdd(body);
        if (add.key !== key)
            return fail("add_not_yours");
        if (add.key === add.signer)
            return fail("add_invalid"); // 1.49: a parent never adds itself (as a child it would leave its entry with no parent)
        const into = await takeAdd(add);
        return join(key, add.role, add.signer, into.entry, events);
    }
    /** 1.59: the browser's own consent (body.consent), verified under the key being admitted; undefined on any fault. It is not spent here. */
    async function consentOf(body, key) {
        const c = body.consent;
        if (typeof c !== "object" || c === null || Array.isArray(c))
            return undefined;
        const { id, exp, s } = c;
        if (typeof id !== "string" || !/^[A-Za-z0-9_-]{22}$/.test(id) || !canonical(id) || typeof exp !== "number" || !Number.isSafeInteger(exp) || typeof s !== "string")
            return undefined;
        const at = now();
        if (exp < at || exp > at + CONSENT_AHEAD_MS)
            return undefined;
        return (await verifies(key, ["lbk1/admit-consent", appId, key, id, String(exp)].join("/"), s)) ? { id, exp } : undefined;
    }
    /** 1.57: a browser's key is admitted as a child by a parent through the product's server; the caller is the parent, the add names the browser's key. 1.59: and the browser's own consent. */
    async function admit(key, body, events) {
        const add = readAdd(body);
        if (!(await importPub(add.key)))
            return fail("bad_request");
        if (add.role !== "child" || add.key === key)
            return fail("add_invalid");
        if (add.signer !== key)
            return fail("add_not_yours");
        const caller = await store.keyhole(key);
        if (caller?.role !== "parent")
            return fail("signer_not_parent");
        const consent = await consentOf(body, add.key);
        if (!consent)
            return fail("consent_invalid");
        const into = await takeAdd(add);
        // Spent last: a refusal above leaves it usable until exp; the record is per (appId, key, id), whatever the exp.
        if (!(await store.useOnce(`c:${b64u(await sha256(utf8([appId, add.key, consent.id].join("\n"))))}`, consent.exp)))
            return fail("consent_invalid");
        return join(add.key, "child", key, into.entry, events);
    }
    async function others({ entry, key, role }, events) {
        if (role !== "parent")
            return fail("not_parent");
        const gone = (await store.keys(entry)).filter((h) => h.key !== key);
        if (gone.length)
            await store.write({ set: [], delete: gone.map((h) => h.key) });
        for (const h of gone)
            events.push({ type: "removed", entry, key: h.key, role: h.role });
        return { removed: gone.length };
    }
    async function leave({ entry, key, role }, events) {
        const last = (await store.keys(entry)).every((h) => h.key === key);
        await store.write({ set: [], delete: [key] });
        events.push({ type: "removed", entry, key, role });
        if (last)
            events.push({ type: "emptied", entry });
        return {};
    }
    async function parentKeys(entry) {
        return (await store.keys(entry)).filter((hole) => hole.role === "parent").map((hole) => hole.key).sort();
    }
    async function recovery({ entry, role }) {
        const parents = await parentKeys(entry);
        return { entry, role, ...(parents.length <= 1 ? { parent: parents[0] ?? null } : { parents }) };
    }
    async function recover(who, body, events) {
        const { entry, parent, parents } = body;
        const point = (value) => typeof value === "string" && PUB.test(value) && canonical(value);
        if (typeof entry !== "string")
            return fail("bad_request");
        let expected;
        if (parents !== undefined) {
            if (parent !== undefined || !Array.isArray(parents) || !parents.every(point) || new Set(parents).size !== parents.length)
                return fail("bad_request");
            expected = [...parents].sort();
        }
        else {
            if (parent !== null && !point(parent))
                return fail("bad_request");
            expected = parent === null ? [] : [parent];
        }
        if (who.entry !== entry)
            return fail("recovery_changed");
        if (who.role !== "child")
            return fail("not_child");
        const current = await parentKeys(who.entry);
        if (current.length !== expected.length || current.some((key, i) => key !== expected[i]))
            return fail("recovery_changed");
        await store.write({ set: [[who.key, { entry, role: "parent" }]], delete: current });
        for (const key of current)
            events.push({ type: "removed", entry, key, role: "parent" });
        return { entry, role: "parent" };
    }
    const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
    async function handle(req, policy) {
        try {
            const route = req.method.toUpperCase() === "POST" ? ROUTE.exec(req.path.split("?")[0])?.[1] : undefined;
            if (!route)
                return fail("not_found");
            const events = [];
            const answer = await serializeKeyholes(store, async () => {
                const { key, hole } = await check(req);
                const needsHole = route === "others" || route === "leave" || route === "recovery" || route === "recover" || route === "me";
                if (needsHole && !hole)
                    return fail("not_signed_in");
                const body = parseBody(req);
                const decision = await policy?.(route, { key, hole }, body);
                if (decision)
                    return decision;
                if (needsHole && hole) {
                    const who = { key, ...hole };
                    if (route === "others")
                        return others(who, events);
                    if (route === "leave")
                        return leave(who, events);
                    if (route === "recovery")
                        return recovery(who);
                    if (route === "recover")
                        return recover(who, body, events);
                    return { entry: who.entry, role: who.role };
                }
                if (route === "start")
                    return start(key, hole, body, events);
                if (route === "admit")
                    return admit(key, body, events);
                return accept(key, body, events);
            });
            await emit(events);
            return answer instanceof Response ? answer : json(200, answer);
        }
        catch (e) {
            if (e instanceof KeyholeError)
                return json(e.status, e.body());
            return json(STATUS.internal, { error: "internal" });
        }
    }
    return { origin, verify, handle, signed: check };
}
export function parseBody(req) {
    try {
        const v = JSON.parse(utf8Strict.decode(req.body));
        if (typeof v === "object" && v !== null && !Array.isArray(v))
            return v;
    }
    catch { /* bad JSON is bad_request */ }
    return fail("bad_request");
}
