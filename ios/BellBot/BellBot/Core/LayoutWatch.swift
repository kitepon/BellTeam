import Darwin
import Foundation
import OSLog

/// Numeric record of the conversation list's layout passes, kept in a file the app maps shared.
/// A watchdog kill (0x8BADF00D) leaves no code running, so the figures are stored as the pass runs and the next launch reads them.
/// Only counts, points and nanoseconds: no text, names or identifiers.
struct LayoutRecord {
    var magic: UInt64 = 0
    var build: UInt64 = 0
    var inLayout: UInt64 = 0
    var enterTick: UInt64 = 0
    /// Last tick (about 1 s apart) at which the pass was still running; a lower bound of how long a pass that never returned ran.
    var heartbeatTick: UInt64 = 0
    var lastExitTick: UInt64 = 0
    var rows: Int64 = 0
    var contentHeight: Int64 = 0
    var offsetY: Int64 = 0
    var boundsWidth: Int64 = 0
    var boundsHeight: Int64 = 0
    var bottomInset: Int64 = 0
    /// Layout attributes applied to cells / cells measured in the pass in progress.
    var applied: UInt64 = 0
    var measured: UInt64 = 0
    var passes: UInt64 = 0
    /// Finished passes that followed one another with less than `burstGapNs` between them.
    var burstPasses: UInt64 = 0
    var burstNs: UInt64 = 0
    var maxPassNs: UInt64 = 0
    var maxApplied: UInt64 = 0
    var maxMeasured: UInt64 = 0
    /// Within the burst: passes that began with a different content height / bounds size / offset than the pass before, pin moves that changed the offset
    /// (offset changes beyond these are the layout's own scroll adjustment), and finished passes that re-measured cells (self-invalidating sizing).
    var burstContentChanged: UInt64 = 0
    var burstBoundsChanged: UInt64 = 0
    var burstOffsetChanged: UInt64 = 0
    var burstPinMoves: UInt64 = 0
    var burstMeasuredPasses: UInt64 = 0
    /// Distance from the newest edge (hundredths of a point) the last pin move started from.
    var lastPinDistance: Int64 = 0
    /// 1 while the app is in the background; `phaseTick` is when it last changed.
    var background: UInt64 = 0
    var phaseTick: UInt64 = 0
    /// While in the background: last tick the main queue ran a block, and last tick the watcher woke. A watchdog kill with the main queue silent
    /// for a second or more before it means the main thread was blocked; a kill with a live main queue means the wait was elsewhere.
    var mainAliveTick: UInt64 = 0
    var watcherTick: UInt64 = 0
    /// Burst start tick, and passes within the burst that began with a different bounds width (a width change re-measures every cell; a height-only change does not).
    var burstStartTick: UInt64 = 0
    var burstWidthChanged: UInt64 = 0
}

final class LayoutWatch: @unchecked Sendable {
    static let shared = LayoutWatch(path: defaultPath)
    static let magic: UInt64 = 0x4C41_594F_5554_3031
    static let burstGapNs: UInt64 = 250_000_000
    static let stallNs: UInt64 = 1_000_000_000

    static var defaultPath: String {
        (FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first ?? FileManager.default.temporaryDirectory)
            .appendingPathComponent("layout-watch.bin").path
    }

    /// What the previous launch left behind (zeros when there was none).
    let previous: LayoutRecord
    private let record: UnsafeMutablePointer<LayoutRecord>
    private var timer: DispatchSourceTimer?
    private var seen = (content: Int64(0), width: Int64(0), height: Int64(0), offset: Int64(0))
    var now: () -> UInt64 = { clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW) }

    init?(path: String, startsWatcher: Bool = true) {
        let fd = open(path, O_RDWR | O_CREAT, 0o600)
        guard fd >= 0 else { Logger(subsystem: "app.bellteam.bellbot", category: "diagnostics").error("layout watch file not opened"); return nil }
        defer { close(fd) }
        guard ftruncate(fd, 4096) == 0,
              let map = mmap(nil, 4096, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0), map != MAP_FAILED else {
            Logger(subsystem: "app.bellteam.bellbot", category: "diagnostics").error("layout watch file not mapped")
            return nil
        }
        record = map.bindMemory(to: LayoutRecord.self, capacity: 1)
        previous = record.pointee.magic == Self.magic ? record.pointee : LayoutRecord()
        record.pointee = LayoutRecord(magic: Self.magic, build: UInt64(Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "") ?? 0)
        if startsWatcher { startWatcher() }
    }

    /// One wake a second; it only writes while a pass has been running for a second or more.
    private func startWatcher() {
        let timer = DispatchSource.makeTimerSource(queue: .global(qos: .utility))
        timer.schedule(deadline: .now() + 1, repeating: 1, leeway: .milliseconds(500))
        timer.setEventHandler { [unowned self] in watch() }
        timer.resume()
        self.timer = timer
    }

    func watch() {
        let t = now()
        if record.pointee.background == 1 {
            record.pointee.watcherTick = t
            DispatchQueue.main.async { [self] in record.pointee.mainAliveTick = now() }
        }
        guard record.pointee.inLayout == 1 else { return }
        if t &- record.pointee.enterTick >= Self.stallNs { record.pointee.heartbeatTick = t }
    }

    /// Scene phase change (main thread). Entering the background starts the main-queue liveness record.
    func phase(background: Bool) {
        let t = now()
        record.pointee.background = background ? 1 : 0
        record.pointee.phaseTick = t
        if background { record.pointee.mainAliveTick = t; record.pointee.watcherTick = t }
    }

    func enter(rows: Int, contentHeight: CGFloat, offsetY: CGFloat, width: CGFloat, height: CGFloat, bottomInset: CGFloat) {
        let t = now()
        let r = record
        if t &- r.pointee.lastExitTick > Self.burstGapNs { r.pointee.burstPasses = 0; r.pointee.burstNs = 0
            r.pointee.burstContentChanged = 0; r.pointee.burstBoundsChanged = 0; r.pointee.burstOffsetChanged = 0
            r.pointee.burstPinMoves = 0; r.pointee.burstMeasuredPasses = 0
            r.pointee.burstStartTick = t; r.pointee.burstWidthChanged = 0
        }
        let now = (content: Int64(contentHeight), width: Int64(width), height: Int64(height), offset: Int64(offsetY))
        if now.content != seen.content { r.pointee.burstContentChanged &+= 1 }
        if now.width != seen.width || now.height != seen.height { r.pointee.burstBoundsChanged &+= 1 }
        if now.width != seen.width { r.pointee.burstWidthChanged &+= 1 }
        if now.offset != seen.offset { r.pointee.burstOffsetChanged &+= 1 }
        seen = now
        r.pointee.passes &+= 1
        r.pointee.rows = Int64(rows)
        r.pointee.contentHeight = Int64(contentHeight)
        r.pointee.offsetY = Int64(offsetY)
        r.pointee.boundsWidth = Int64(width)
        r.pointee.boundsHeight = Int64(height)
        r.pointee.bottomInset = Int64(bottomInset)
        r.pointee.applied = 0
        r.pointee.measured = 0
        r.pointee.enterTick = t
        r.pointee.heartbeatTick = 0
        r.pointee.inLayout = 1
    }

    /// The pin to the newest edge moved the offset; `distance` is how far it was from that edge.
    func pinMoved(distance: CGFloat) {
        record.pointee.burstPinMoves &+= 1
        record.pointee.lastPinDistance = Int64(distance * 100)
    }

    func applied() { if record.pointee.inLayout == 1 { record.pointee.applied &+= 1 } }
    func measured() { if record.pointee.inLayout == 1 { record.pointee.measured &+= 1 } }

    func exit() {
        let r = record
        let t = now()
        let duration = t &- r.pointee.enterTick
        r.pointee.inLayout = 0
        r.pointee.lastExitTick = t
        r.pointee.burstPasses &+= 1
        r.pointee.burstNs &+= duration
        r.pointee.maxPassNs = max(r.pointee.maxPassNs, duration)
        r.pointee.maxApplied = max(r.pointee.maxApplied, r.pointee.applied)
        r.pointee.maxMeasured = max(r.pointee.maxMeasured, r.pointee.measured)
        if r.pointee.measured > 0 { r.pointee.burstMeasuredPasses &+= 1 }
    }

    /// The previous launch's figures as diagnostic lines, only when it ended in a pass that never returned (seen running for a second or more),
    /// ran as many back-to-back passes as to cost a second, had a pass of a second or more, or applied attributes to hundreds of cells in one pass.
    static func report(_ r: LayoutRecord) -> String? {
        let ms: (UInt64) -> UInt64 = { $0 / 1_000_000 }
        if r.background == 1, r.watcherTick &- r.mainAliveTick >= stallNs, r.watcherTick >= r.mainAliveTick {
            return ["source=layout_watch", "shape=background_main_stall", "app_build=\(r.build)",
                    "background_ms=\(ms(r.watcherTick &- r.phaseTick))", "background_main_silent_ms=\(ms(r.watcherTick &- r.mainAliveTick))",
                    "layout_in_progress=\(r.inLayout)", "last_pass_rows=\(r.rows)", "passes_in_launch=\(r.passes)"].joined(separator: "\n")
        }
        guard r.passes > 0 else { return nil }
        let unfinished = r.inLayout == 1 && r.heartbeatTick > r.enterTick
        let sequential = r.burstPasses >= 20 && r.burstNs >= stallNs
        let oversized = r.maxApplied >= 300 || (unfinished && r.applied >= 300)
        let slow = r.maxPassNs >= stallNs
        guard unfinished || sequential || oversized || slow else { return nil }
        let shape = unfinished ? "unfinished_layout" : sequential ? "sequential_layouts" : oversized ? "oversized_pass" : "slow_pass"
        return [
            "source=layout_watch", "shape=\(shape)", "app_build=\(r.build)",
            "layout_unfinished=\(unfinished ? 1 : 0)",
            "unfinished_min_ms=\(unfinished ? ms(r.heartbeatTick - r.enterTick) : 0)",
            "unfinished_applied=\(unfinished ? r.applied : 0)", "unfinished_measured=\(unfinished ? r.measured : 0)",
            "last_pass_rows=\(r.rows)", "last_pass_content_height_pt=\(r.contentHeight)", "last_pass_offset_y_pt=\(r.offsetY)",
            "last_pass_bounds_w_pt=\(r.boundsWidth)", "last_pass_bounds_h_pt=\(r.boundsHeight)", "last_pass_bottom_inset_pt=\(r.bottomInset)",
            "passes_in_launch=\(r.passes)", "burst_passes=\(r.burstPasses)", "burst_ms=\(ms(r.burstNs))", "burst_wall_ms=\(ms(r.lastExitTick &- r.burstStartTick))",
            "max_pass_ms=\(ms(r.maxPassNs))", "max_applied_in_pass=\(r.maxApplied)", "max_measured_in_pass=\(r.maxMeasured)",
            "burst_content_changed=\(r.burstContentChanged)", "burst_bounds_changed=\(r.burstBoundsChanged)", "burst_width_changed=\(r.burstWidthChanged)", "burst_offset_changed=\(r.burstOffsetChanged)",
            "burst_pin_moves=\(r.burstPinMoves)", "burst_measured_passes=\(r.burstMeasuredPasses)", "last_pin_distance_cpt=\(r.lastPinDistance)",
        ].joined(separator: "\n")
    }

    var recoveredLog: String? { Self.report(previous) }
}
