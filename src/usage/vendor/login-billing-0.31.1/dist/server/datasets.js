// Data sets without teams (contract 1.64 section 12.10, docs/team.md "Data sets without teams"): the data key of 12.6 for a product that only encrypts its own data at rest on its server.
// The scheme is datakeys.ts, the same code createTeams uses; the set id stands where a team id would. No device ever gets a key from here. Nothing is logged.
import { randomBytes } from "../crypto.js";
import { dataKeys } from "./datakeys.js";
import { refuse } from "./errors.js";
const PREFIX = "dset:";
export function createDataSets(config) {
    const { appId, store, window: win } = config;
    const now = config.now ?? Date.now;
    const random = config.random ?? randomBytes;
    const get = async (set) => (await store.record(PREFIX + set));
    const put = (set, rec) => store.write({ set: [], delete: [], put: [[PREFIX + set, rec]] });
    const locks = new Map();
    const locked = (set, f) => {
        const run = (locks.get(set) ?? Promise.resolve()).then(f, f);
        locks.set(set, run.catch(() => undefined));
        return run;
    };
    const dkc = dataKeys({
        appId, win, now, random, rotateDays: config.rotateDays ?? 30, keyCacheSeconds: Math.min(Math.max(config.keyCacheSeconds ?? 0, 0), 600), locked,
        read: async (set) => (await get(set))?.dk,
        update: async (set, f) => { const rec = (await get(set)) ?? refuse("not_found"); const dk = await f(rec.dk); if (dk !== rec.dk)
            await put(set, { ...rec, dk }); },
        missing: () => refuse("not_found"),
    });
    const id = (set) => { if (typeof set !== "string" || set.length < 1 || set.length > 128)
        refuse("bad_request"); return set; };
    const seal = async (set, context, plain) => {
        id(set);
        if (!(await get(set)))
            await locked(set, async () => { if (!(await get(set)))
                await put(set, { set, dk: { current: 1, items: [await dkc.newItem(set, 1)] }, created: now() }); });
        return dkc.seal(set, context, plain);
    };
    return {
        withDataKey: (set, fn) => dkc.withDataKey(id(set), fn),
        seal,
        open: (set, context, record) => dkc.open(id(set), context, record),
        reseal: (set, context, record) => dkc.reseal(id(set), context, record),
        rotate: (set) => dkc.rotate(id(set)),
        retire: (set, n) => dkc.retire(id(set), n),
        async rewrapAll(from, to) {
            let rewrapped = 0, remaining = 0;
            for (const [, r] of (await store.records(PREFIX)))
                rewrapped += await dkc.rewrap(r.set, from, to);
            for (const [, r] of (await store.records(PREFIX)))
                remaining += r.dk.items.filter((i) => i.keyName === from).length;
            return { rewrapped, remaining };
        },
        async sweep() {
            let rotated = 0;
            for (const [, r] of (await store.records(PREFIX)))
                if (dkc.due(r.dk)) {
                    await dkc.rotate(r.set);
                    rotated++;
                }
            return { rotated };
        },
        deleteSet: (set) => locked(id(set), async () => { await store.write({ set: [], delete: [], remove: [PREFIX + set] }); dkc.drop(set); }),
    };
}
