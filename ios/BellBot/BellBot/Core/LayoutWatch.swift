import Darwin
import Foundation
import OSLog
import UIKit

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
    /// `LayoutWatch.Phase` raw value (0 active, 1 inactive, 2 background), from UIApplication notifications; `phaseTick` is when it last changed.
    var phase: UInt64 = 0
    var phaseTick: UInt64 = 0
    /// In every phase: last tick the main queue ran a probe block, and last tick the watcher woke. A watchdog kill with the main queue silent
    /// for two seconds or more before it means the main thread was blocked; a kill with a live main queue means the wait was elsewhere.
    var mainAliveTick: UInt64 = 0
    var watcherTick: UInt64 = 0
    /// Where the app was: tab, depth of the chat stack, kind of the top chat (0 none, 1 member, 2 room); `routeTick` is when it last changed.
    var routeTab: Int64 = 0
    var routeDepth: Int64 = 0
    var routeTop: Int64 = 0
    var routeTick: UInt64 = 0
    /// The conversation list's adjusted top inset (navigation bar plus top safe-area content) in hundredths of a point, how often it changed, and when it last did.
    var topInsetCpt: Int64 = 0
    var insetChanges: UInt64 = 0
    var insetTick: UInt64 = 0
    /// Burst start tick, and passes within the burst that began with a different bounds width (a width change re-measures every cell; a height-only change does not).
    var burstStartTick: UInt64 = 0
    var burstWidthChanged: UInt64 = 0
}

final class LayoutWatch: @unchecked Sendable {
    static let shared = LayoutWatch(path: defaultPath)
    enum Phase: UInt64 { case active = 0, inactive, background }

    /// The record layout changed: a file written by an earlier build is ignored.
    static let magic: UInt64 = 0x4C41_594F_5554_3032
    static let burstGapNs: UInt64 = 250_000_000
    static let stallNs: UInt64 = 1_000_000_000
    /// Two missed one-second probes: a process suspended between a wake and its probe loses at most one.
    static let mainStallNs: UInt64 = 2_000_000_000

    static var defaultPath: String {
        (FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first ?? FileManager.default.temporaryDirectory)
            .appendingPathComponent("layout-watch.bin").path
    }

    /// What the previous launch left behind (zeros when there was none).
    let previous: LayoutRecord
    private let record: UnsafeMutablePointer<LayoutRecord>
    private let pendingPath: String
    private var timer: DispatchSourceTimer?
    private var seen = (content: Int64(0), width: Int64(0), height: Int64(0), offset: Int64(0))
    var now: () -> UInt64 = { clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW) }

    init?(path: String, startsWatcher: Bool = true, now: (() -> UInt64)? = nil) {
        if let now { self.now = now }
        let fd = open(path, O_RDWR | O_CREAT, 0o600)
        guard fd >= 0 else { Logger(subsystem: "app.bellteam.bellbot", category: "diagnostics").error("layout watch file not opened"); return nil }
        defer { close(fd) }
        guard ftruncate(fd, 4096) == 0,
              let map = mmap(nil, 4096, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0), map != MAP_FAILED else {
            Logger(subsystem: "app.bellteam.bellbot", category: "diagnostics").error("layout watch file not mapped")
            return nil
        }
        pendingPath = path + ".pending"
        record = map.bindMemory(to: LayoutRecord.self, capacity: 1)
        previous = record.pointee.magic == Self.magic ? record.pointee : LayoutRecord()
        record.pointee = LayoutRecord(magic: Self.magic, build: UInt64(Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "") ?? 0)
        let start = self.now()
        record.pointee.mainAliveTick = start
        record.pointee.watcherTick = start
        record.pointee.phaseTick = start
        // The previous run's figures go to a file of their own so a relaunch before the server is configured (or a second one) cannot overwrite them.
        // shortcut: one slot, a newer incident replaces an unsent older one; upgrade if two unsent incidents ever matter.
        if let log = Self.report(previous) { try? log.write(toFile: pendingPath, atomically: true, encoding: .utf8) }
        if startsWatcher { startWatcher(); observePhases() }
    }

    /// One wake a second; it writes the liveness ticks every time and the layout heartbeat only while a pass has run for a second or more.
    private func startWatcher() {
        let timer = DispatchSource.makeTimerSource(queue: .global(qos: .utility))
        timer.schedule(deadline: .now() + 1, repeating: 1, leeway: .milliseconds(500))
        timer.setEventHandler { [unowned self] in watch() }
        timer.resume()
        self.timer = timer
    }

    func watch() {
        let t = now()
        record.pointee.watcherTick = t
        DispatchQueue.main.async { [self] in record.pointee.mainAliveTick = now() }
        guard record.pointee.inLayout == 1 else { return }
        if t &- record.pointee.enterTick >= Self.stallNs { record.pointee.heartbeatTick = t }
    }

    /// Phase change (main thread). UIApplication posts these notifications synchronously, before SwiftUI's scenePhase reaches the app.
    func phase(_ phase: Phase) {
        record.pointee.phase = phase.rawValue
        record.pointee.phaseTick = now()
    }

    private func observePhases() {
        let center = NotificationCenter.default
        for (name, phase) in [(UIApplication.willResignActiveNotification, Phase.inactive), (UIApplication.didEnterBackgroundNotification, .background),
                              (UIApplication.didBecomeActiveNotification, .active)] {
            center.addObserver(forName: name, object: nil, queue: nil) { [weak self] _ in self?.phase(phase) }
        }
        DispatchQueue.main.async { [self] in
            switch UIApplication.shared.applicationState {
            case .background: self.phase(.background)
            case .inactive: self.phase(.inactive)
            default: self.phase(.active)
            }
        }
    }

    /// Tab, chat-stack depth and top chat kind (main thread).
    func route(tab: Int, depth: Int, top: Int) {
        record.pointee.routeTab = Int64(tab)
        record.pointee.routeDepth = Int64(depth)
        record.pointee.routeTop = Int64(top)
        record.pointee.routeTick = now()
    }

    /// The conversation list's adjusted top inset in hundredths of a point (main thread); only a change is recorded.
    func topInset(_ cpt: Int64) {
        guard cpt != record.pointee.topInsetCpt else { return }
        record.pointee.topInsetCpt = cpt
        record.pointee.insetChanges &+= 1
        record.pointee.insetTick = now()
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
        guard r.passes > 0 else { return mainStall(r) }
        let unfinished = r.inLayout == 1 && r.heartbeatTick > r.enterTick
        let sequential = r.burstPasses >= 20 && r.burstNs >= stallNs
        let oversized = r.maxApplied >= 300 || (unfinished && r.applied >= 300)
        let slow = r.maxPassNs >= stallNs
        guard unfinished || sequential || oversized || slow else { return mainStall(r) }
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
        ].joined(separator: "\n") + "\n" + context(r)
    }

    /// A main queue silent for two seconds or more at the end, in any phase; layout shapes take precedence because they say more.
    private static func mainStall(_ r: LayoutRecord) -> String? {
        let ms: (UInt64) -> UInt64 = { $0 / 1_000_000 }
        if r.watcherTick >= r.mainAliveTick, r.watcherTick - r.mainAliveTick >= mainStallNs {
            let phase = Phase(rawValue: r.phase).map { "\($0)" } ?? "unknown"
            return ["source=layout_watch", "shape=main_stall", "app_build=\(r.build)", "phase=\(phase)",
                    "phase_ms=\(r.watcherTick >= r.phaseTick ? ms(r.watcherTick - r.phaseTick) : 0)", "main_silent_ms=\(ms(r.watcherTick - r.mainAliveTick))",
                    "layout_in_progress=\(r.inLayout)", "last_pass_rows=\(r.rows)", "passes_in_launch=\(r.passes)"].joined(separator: "\n") + "\n" + context(r)
        }
        return nil
    }

    /// Route and top-inset figures, aged against the last moment the record shows the app alive.
    private static func context(_ r: LayoutRecord) -> String {
        let end = max(r.watcherTick, r.heartbeatTick, r.lastExitTick)
        let age: (UInt64) -> UInt64 = { end >= $0 ? ($0 == 0 ? 0 : (end - $0) / 1_000_000) : 0 }
        return ["route_tab=\(r.routeTab)", "route_depth=\(r.routeDepth)", "route_top=\(r.routeTop)", "route_age_ms=\(age(r.routeTick))",
                "top_inset_cpt=\(r.topInsetCpt)", "inset_changes=\(r.insetChanges)", "inset_change_age_ms=\(age(r.insetTick))"].joined(separator: "\n")
    }

    /// The previous run's figures, kept until `clearRecovered`: a relaunch before the server is configured leaves them in place.
    var recoveredLog: String? { try? String(contentsOfFile: pendingPath, encoding: .utf8) }

    /// Called once the figures were handed to the report path.
    func clearRecovered() { try? FileManager.default.removeItem(atPath: pendingPath) }
}

/// Open screen, last action and last form change of each run, for the next crash report (diagnostic-routes.md "Crash context").
/// Fixed words only, as codes in a mapped file: no text, names, paths or ids.
final class BellCrashContext: @unchecked Sendable {
    enum Screen: UInt8 { case other = 1, chats, conversation, approvals, lattice, settings }
    enum Action: UInt8 { case none = 1, approval_send, approval_hold, approval_secret, message_send, settings_save }
    enum Swap: UInt8 { case none = 1, approval_sending, approval_answered, approval_selected }

    /// One run. \`seq\` 0 is an empty slot; 32 of them fit the one mapped page.
    private struct Slot {
        var seq: UInt64 = 0, actionTick: UInt64 = 0, trapTick: UInt64 = 0, build0: UInt64 = 0, build1: UInt64 = 0
        var pid: Int32 = 0
        var screen: UInt8 = 0, action: UInt8 = 0, swap: UInt8 = 0
    }
    static let slotCount = 32
    static let shared: BellCrashContext? = {
        let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first ?? FileManager.default.temporaryDirectory
        let context = BellCrashContext(path: caches.appendingPathComponent("crash-context.bin").path)
        context?.installTrapHandler()
        return context
    }()

    private let slots: UnsafeMutablePointer<Slot>
    private let current: Int
    private let lock = NSLock()
    private var mainScreen = Screen.chats
    private var focus: Screen?

    init?(path: String, pid: Int32 = getpid(), build: String = Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "") {
        let fd = open(path, O_RDWR | O_CREAT, 0o600)
        guard fd >= 0 else { Logger(subsystem: "app.bellteam.bellbot", category: "diagnostics").error("crash context file not opened"); return nil }
        defer { close(fd) }
        guard ftruncate(fd, 4096) == 0,
              let map = mmap(nil, 4096, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0), map != MAP_FAILED else {
            Logger(subsystem: "app.bellteam.bellbot", category: "diagnostics").error("crash context file not mapped")
            return nil
        }
        slots = map.bindMemory(to: Slot.self, capacity: Self.slotCount)
        let all = UnsafeBufferPointer(start: slots, count: Self.slotCount)
        current = all.indices.min { all[$0].seq < all[$1].seq }!
        let bytes = Self.packed(build)
        slots[current] = Slot(seq: (all.map(\.seq).max() ?? 0) + 1, build0: bytes.0, build1: bytes.1, pid: pid,
                              screen: Screen.chats.rawValue, action: Action.none.rawValue, swap: Swap.none.rawValue)
    }

    /// The build string's first 16 bytes, compared as they are (a dotted build must not collapse to a number).
    private static func packed(_ build: String) -> (UInt64, UInt64) {
        var bytes = Array(build.utf8.prefix(16))
        bytes += Array(repeating: 0, count: 16 - bytes.count)
        return bytes.withUnsafeBytes { ($0.load(as: UInt64.self), $0.load(fromByteOffset: 8, as: UInt64.self)) }
    }

    /// The main window's screen.
    func note(screen: Screen) { lock.withLock { mainScreen = screen; if focus == nil { slots[current].screen = screen.rawValue } } }
    /// Mac: another window became key (nil = the main window again).
    func note(focus screen: Screen?) { lock.withLock { focus = screen; slots[current].screen = (screen ?? mainScreen).rawValue } }
    func note(_ action: Action) {
        lock.withLock { slots[current].action = action.rawValue; slots[current].actionTick = clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW) }
    }
    func note(_ swap: Swap) { lock.withLock { slots[current].swap = swap.rawValue } }

    /// The four report lines for the run that had this pid and build; all unknown when no slot matches.
    func lines(pid: Int32, build: String) -> String {
        let bytes = Self.packed(build)
        let all = UnsafeBufferPointer(start: slots, count: Self.slotCount)
        let slot = pid > 0 ? all.filter { $0.seq > 0 && $0.pid == pid && $0.build0 == bytes.0 && $0.build1 == bytes.1 }.max { $0.seq < $1.seq } : nil
        return Self.text(screen: slot.flatMap { Screen(rawValue: $0.screen) }, action: slot.flatMap { Action(rawValue: $0.action) },
                         ageMs: slot.flatMap { $0.actionTick > 0 && $0.trapTick >= $0.actionTick ? ($0.trapTick - $0.actionTick) / 1_000_000 : nil },
                         swap: slot.flatMap { Swap(rawValue: $0.swap) })
    }

    static func text(screen: Screen? = nil, action: Action? = nil, ageMs: UInt64? = nil, swap: Swap? = nil) -> String {
        "crash_screen=\(screen.map { "\($0)" } ?? "unknown")\nlast_action=\(action.map { "\($0)" } ?? "unknown")"
            + "\nlast_action_age_ms=\(ageMs.map { "\($0)" } ?? "unknown")\nlast_form_swap=\(swap.map { "\($0)" } ?? "unknown")"
    }

    /// arm64 only: returning from the handler re-runs the trapping instruction under the default action, so the OS report is unchanged.
    /// The handler restores the default itself: Darwin ignores SA_RESETHAND for SIGTRAP, and a kept handler spins on the trap forever.
    /// On x86_64 the instruction pointer has already moved past the trap, so returning would skip the crash.
    func installTrapHandler() {
        #if arch(arm64)
        #if DEBUG || targetEnvironment(simulator)
        guard ProcessInfo.processInfo.arguments.contains("-bellbot-crash-context-trap") else { return }
        #else
        var info = kinfo_proc()
        var size = MemoryLayout<kinfo_proc>.stride
        var mib = [CTL_KERN, KERN_PROC, KERN_PROC_PID, getpid()]
        guard sysctl(&mib, 4, &info, &size, nil, 0) != 0 || info.kp_proc.p_flag & P_TRACED == 0 else { return }
        #endif
        bellTrapTick = UnsafeMutableRawPointer(slots + current).advanced(by: MemoryLayout<Slot>.offset(of: \.trapTick)!).assumingMemoryBound(to: UInt64.self)
        var action = sigaction()
        action.sa_flags = SA_SIGINFO
        // Async-signal-safe: signal(), one commpage clock read and one store.
        action.__sigaction_u.__sa_sigaction = { _, _, _ in
            signal(SIGTRAP, SIG_DFL)
            bellTrapTick?.pointee = clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW)
        }
        sigaction(SIGTRAP, &action, nil)
        #endif
    }
}

/// Set before the handler is installed; the handler touches nothing else.
private nonisolated(unsafe) var bellTrapTick: UnsafeMutablePointer<UInt64>?
