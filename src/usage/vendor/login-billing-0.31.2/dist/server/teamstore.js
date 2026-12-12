// The product's store of the team model (docs/team.md "Store records"): keyholes and team records in one atomic, serialized write.
import { MemoryKeyholeStore } from "./keyholes.js";
/** For tests only: it does not serialize concurrent requests, which a product's store must. Values are kept as JSON text so that nothing is shared with the caller. */
export class MemoryTeamStore extends MemoryKeyholeStore {
    recs = new Map();
    record(key) { const v = this.recs.get(key); return v === undefined ? undefined : JSON.parse(v); }
    records(prefix) { return [...this.recs].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k, JSON.parse(v)]); }
    write(ops) {
        super.write(ops);
        for (const k of ops.remove ?? [])
            this.recs.delete(k);
        for (const [k, v] of ops.put ?? [])
            this.recs.set(k, JSON.stringify(v));
    }
}
