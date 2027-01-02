import SwiftUI
import XCTest
@testable import BellBot

@MainActor
final class LatticeDiagramTests: XCTestCase {
    private let snapshot = """
    {"schema":"bellteam.diagram-view.v1","epoch":"e","version":1,"status":"ready","degraded":[],
     "diagram":{"id":"top","kind":"index","title":"全体","width":400,"height":200,
      "nodes":[{"id":"a","kind":"module","title":"A","note":null,"x":0,"y":0,"w":100,"h":50,"parent":null,"opens":"m-a","related":[],"working":false,"marks":[]},
               {"id":"b","kind":"someday","title":"B","x":200,"y":0,"w":100,"h":50,"marks":["planned","removed","new"]}],
      "edges":[{"id":"a>b","from":"a","to":"b","label":null,"points":[[100,25],[200,25]]}]}}
    """

    func testChangeAppliesOnlyToTheNextVersion() throws {
        var picture = try JSONDecoder().decode(DiagramSnapshot.self, from: Data(snapshot.utf8))
        func change(_ version: Int, epoch: String = "e") throws -> DiagramChange {
            try JSONDecoder().decode(DiagramChange.self, from: Data("""
            {"epoch":"\(epoch)","version":\(version),"nodes":[{"id":"a","title":"A2","x":5,"y":0,"w":100,"h":50}],"edges":[],
             "removedEdges":["a>b"],"removedNodes":["b"],"width":300,"tasks":[{"id":"p1/t1","lane":"web","state":"done"}]}
            """.utf8))
        }
        XCTAssertFalse(picture.apply(try change(3)))
        XCTAssertFalse(picture.apply(try change(2, epoch: "other")))
        XCTAssertTrue(picture.apply(try change(2)))
        XCTAssertEqual(picture.diagram?.nodes.map(\.title), ["A2"])
        XCTAssertEqual(picture.diagram?.edges, [])
        XCTAssertEqual(picture.diagram?.width, 300)
        XCTAssertEqual(picture.diagram?.tasks?.first?.owner, "lane:web")
    }

    func testLabelsStayBesideLevelLines() {
        func edge(_ id: String, _ points: [[Double]]) -> DiagramEdge { DiagramEdge(id: id, points: points) }
        let edges = [edge("go", [[0, 5], [9, 5]]), edge("back", [[9, 5], [0, 5]]), edge("again", [[9, 5], [0, 5]]),
                     edge("alone", [[9, 7], [0, 7]]), edge("bent", [[0, 0], [1, 0], [1, 1]])]
        XCTAssertEqual(edges.map { $0.labelOffset(in: edges) }, [-9, 9, 22, -9, 0])
    }

    func testOpeningIsReadableAndOnTheRightBox() {
        let view = CGSize(width: 400, height: 600)
        let small = DiagramViewport.opening(CGSize(width: 200, height: 100), in: view, focus: nil, top: nil)
        XCTAssertEqual(small, DiagramViewport(scale: 1, offset: CGPoint(x: -100, y: -250)))
        // A large diagram opens at the readable scale, never smaller, with the topmost box in sight.
        let large = CGSize(width: 2000, height: 4000)
        let top = DiagramViewport.opening(large, in: view, focus: nil, top: CGRect(x: 900, y: 0, width: 100, height: 40))
        XCTAssertEqual(top.scale, 0.65)
        XCTAssertEqual(top.offset.x, 950 * 0.65 - 200, accuracy: 0.001)
        XCTAssertEqual(top.offset.y, 0)
        // 「図面で見る」 centres the task's box, clamped to the diagram's edge.
        let focus = DiagramViewport.opening(large, in: view, focus: CGRect(x: 1900, y: 2000, width: 100, height: 40), top: nil)
        XCTAssertEqual(focus.offset.x, 2000 * 0.65 - 400, accuracy: 0.001)
        XCTAssertEqual(focus.offset.y, 2020 * 0.65 - 300, accuracy: 0.001)
    }

    /// Legend words are read as text: 4.5:1 and up on the light and the dark canvas.
    func testMarkColorsStayReadable() {
        for style in [UIUserInterfaceStyle.light, .dark] {
            let traits = UITraitCollection(userInterfaceStyle: style)
            func luminance(_ color: Color) -> Double {
                var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
                UIColor(color).resolvedColor(with: traits).getRed(&r, green: &g, blue: &b, alpha: &a)
                let v = [r, g, b].map { $0 <= 0.04045 ? $0 / 12.92 : pow(($0 + 0.055) / 1.055, 2.4) }
                return Double(0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2])
            }
            let canvas = luminance(LatticePalette.canvas)
            for color in DiagramMark.allCases.map(\.color) + [BellTheme.violetText] {
                let text = luminance(color)
                XCTAssertGreaterThanOrEqual((max(text, canvas) + 0.05) / (min(text, canvas) + 0.05), 4.5)
            }
        }
    }

    func testMarkOrderAndUnknownMarks() {
        XCTAssertEqual(DiagramMark.of(["planned", "removed", "new"]), [.removed, .planned])
    }

    func testPathKeepsTaskAndEncodesIds() {
        var path = DiagramPath()
        XCTAssertEqual(path.streamPath(projectId: "bellteam"), "/api/lattice/charts/bellteam/diagram/events")
        path.start(task: "p1/t04")
        path.open("m/a b", title: "A")
        XCTAssertEqual(path.streamPath(projectId: "bellteam"), "/api/lattice/charts/bellteam/diagram/events?diagram=m%2Fa%20b&task=p1%2Ft04")
        path.keep(DiagramViewport(scale: 2, offset: .zero), level: path.current.uid)
        path.open("deeper", title: nil)
        XCTAssertTrue(path.back())
        XCTAssertEqual(path.current.viewport?.scale, 2)
    }

    func testGoneGoesOneLevelBackAndTheTopStays() {
        var path = DiagramPath()
        path.gone()
        XCTAssertNil(path.current.diagramId)
        path.open("m", title: nil)
        path.gone()
        XCTAssertNil(path.current.diagramId)
        XCTAssertNil(path.previous)
    }

    func testStreamEvents() throws {
        let model = DiagramModel(projectId: "bellteam")
        try model.receive(name: "snapshot", data: Data(snapshot.utf8))
        XCTAssertEqual(model.connection, .live)
        XCTAssertEqual(model.path.current.title, "全体")
        XCTAssertThrowsError(try model.receive(name: "change", data: Data(#"{"epoch":"e","version":9}"#.utf8)))
        XCTAssertThrowsError(try model.receive(name: "gone", data: Data("{}".utf8)))
    }

    func testOlderServerHasNoDiagrams() throws {
        let chart = try JSONDecoder().decode(LatticeChartSnapshot.self, from: Data(#"{"epoch":"e","version":1,"projectId":"p","state":"verified"}"#.utf8))
        XCTAssertFalse(chart.hasDiagrams)
    }
}
