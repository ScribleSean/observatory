import AppKit
import SwiftUI

struct Settings: Decodable {
  let node: String
  let repo: String
  let config: String
  let dataFolder: String
  let port: Int
}


struct LimitRow: Identifiable, Equatable {
  let id: String
  let engine: String
  let name: String
  // Share used, 0 to 1, or nil when Unknown.
  let fraction: Double?
  let percent: String
  let resets: String?
  let tone: String
  // "as of Tue 9:50 AM" when the value is an old reading. Drawn on its own line under the row.
  var asOf: String? = nil
  // The whole row in words, for VoiceOver and the tooltip, so nothing cut short is lost.
  var label: String { [name, percent == "Unknown" || percent == "Off" ? percent : "\(percent) used", resets.map { "resets \($0)" }, asOf].compactMap { $0 }.joined(separator: ", ") }
}

struct SessionRow: Identifiable, Equatable {
  let id: Int
  let title: String
  let machine: String
  let rate: String
}

struct FlagRow: Equatable {
  let count: Int
  let subject: String?
  let text: String
}

struct EngineRow: Identifiable, Equatable {
  let id: String
  let name: String
  let status: String
  let remaining: Double?
  // The hub's stored words for this engine (lib/forecast.mjs). The app shows them as they are.
  let headline: String?
  var window: String? = nil
  var resets: String? = nil
}

// Claude Code reads signed out (glance.json "signIn", lib/glance-view.mjs). On this computer the panel offers its button,
// which runs scripts/claude-sign-in.mjs. That script reports its progress in sign-in.json.
struct SignInRow: Equatable {
  let here: Bool
  let text: String
  let button: String
  let running: String
  static let fallback = SignInRow(here: true, text: "", button: "Sign in to Claude", running: "Signing in…")
}

// What the icon shows once glance.json is old: its last value and when it was read.
struct StaleIcon: Equatable {
  let fraction: Double?
  let text: String
  let tip: String
}

struct PanelState: Equatable {
  enum Notice: Equatable { case none, collecting, setupMissing, nodeMissing }
  // From glance.json (lib/glance-view.mjs), or worked out from combined.json when that file is missing.
  var headline: String?
  var headTone = "unknown"
  var headEngine: String?
  var used: String?
  var resets: String?
  var fraction: Double?
  var barText: String?
  var ring: Double?
  var limits: [LimitRow] = []
  var runningTitle: String?
  var runningSummary: String?
  var sessions: [SessionRow] = []
  var flag: FlagRow?
  var updatedText: String?
  // The menu bar icon, as lib/glance-view.mjs decided it (glance.json "icon"). Without one (no glance.json, an older
  // one, or the combined.json fallback) nothing is known: the stale shape and Unknown, never Off.
  var icon = Mark.State.stale
  var iconFraction: Double?
  var iconText = "Unknown"
  var iconTip = "Unknown"
  var iconStale: StaleIcon?
  // Share of the Claude weekly window gone by (glance.json icon "elapsed"): the dial's pace mark.
  var iconElapsed: Double?
  var accent = false
  var signIn: SignInRow?
  // The sign-in's own line from sign-in.json while it runs, or how a recent one failed.
  var signInMessage: String?
  var signingIn = false
  // Read only from combined.json, the fallback.
  var sentence: String?
  var menu: String?
  var updated: Date?
  var notice: Notice = .none
  var refreshing = false
  var now = Date()

  static let low = 15.0
  static let glanceSchema = "observatory-glance/1"
  // Copies of lib/freshness.mjs. test/repo-rules.test.mjs checks they match.
  static let readingFresh: TimeInterval = 10 * 60
  static let deviceFresh: TimeInterval = 15 * 60

  // A snapshot time ahead of the clock by more than this is not trusted to be current.
  static let futureSlack: TimeInterval = 5 * 60

  // Older than a snapshot may be, with no time, or with a time well ahead of the clock.
  var old: Bool {
    guard let updated else { return true }
    let age = now.timeIntervalSince(updated)
    return age > Self.deviceFresh || age < -Self.futureSlack
  }

  // The icon to draw now: as stored, or its stored stale form once glance.json is older than a snapshot may be.
  var shownIcon: (state: Mark.State, fraction: Double?, text: String, tip: String) {
    if old, let stale = iconStale { return (.stale, stale.fraction, stale.text, stale.tip) }
    return (icon, iconFraction, iconText, iconTip)
  }
  // The pace notch only while glance.json is current: an old file's notch would stay put while the week moves on.
  var shownElapsed: Double? { old ? nil : iconElapsed }
  var empty: Bool { headline == nil && limits.isEmpty }

  static func date(_ value: Any?) -> Date? {
    guard let text = value as? String else { return nil }
    return ISO8601DateFormatter.withFractions.date(from: text) ?? ISO8601DateFormatter().date(from: text)
  }

  static func number(_ value: Any?) -> Double? {
    guard let value = value as? Double, value.isFinite, value >= 0 else { return nil }
    return value
  }

  static func share(_ value: Any?) -> Double? { number(value).flatMap { $0 <= 1 ? $0 : nil } }


  // Keep this pure rule in sync with lib/glance-limits.mjs and the Windows app.
  static func limitRemaining(_ row: [String: Any], now: Date) -> Double? {
    guard row["stale"] as? Bool == false,
          let remaining = row["remaining"] as? Double, remaining.isFinite, remaining >= 0, remaining <= 100,
          let checked = date(row["checkedAt"]),
          now >= checked, now.timeIntervalSince(checked) < readingFresh else { return nil }
    if let reset = date(row["resetsAt"]), reset <= now { return nil }
    return remaining
  }

  // glance.json: drawn as it is.
  static func parseGlance(_ json: [String: Any], now: Date) -> PanelState {
    var state = PanelState(now: now)
    state.updated = date(json["updatedAt"])
    state.updatedText = json["updated"] as? String
    // Nothing read yet: the first-run notice, the same as with no snapshot at all.
    if json["collecting"] as? Bool == true { state.notice = .collecting }
    let bar = json["bar"] as? [String: Any] ?? [:]
    state.ring = share(bar["ring"])
    state.barText = bar["showPercent"] as? Bool == true ? bar["text"] as? String : nil
    let head = json["headline"] as? [String: Any] ?? [:]
    state.headline = head["text"] as? String
    state.headTone = head["tone"] as? String ?? "unknown"
    state.headEngine = head["engine"] as? String
    state.used = head["used"] as? String
    state.resets = head["resets"] as? String
    state.fraction = share(head["fraction"])
    state.limits = (json["limits"] as? [[String: Any]] ?? []).enumerated().map { index, row in
      LimitRow(id: "\(index)", engine: row["engine"] as? String ?? "", name: row["name"] as? String ?? "Unknown",
               fraction: share(row["fraction"]), percent: row["percent"] as? String ?? "Unknown",
               resets: row["resets"] as? String, tone: row["tone"] as? String ?? "muted", asOf: row["asOf"] as? String)
    }
    if let running = json["running"] as? [String: Any] {
      state.runningTitle = running["title"] as? String
      state.runningSummary = running["summary"] as? String
      state.sessions = (running["sessions"] as? [[String: Any]] ?? []).enumerated().map { index, row in
        SessionRow(id: index, title: row["title"] as? String ?? "Unknown", machine: row["machine"] as? String ?? "",
                   rate: row["rate"] as? String ?? "Unknown")
      }
    }
    if let flag = json["flag"] as? [String: Any], let text = flag["text"] as? String {
      state.flag = FlagRow(count: (flag["count"] as? Int) ?? 1, subject: flag["subject"] as? String, text: text)
    }
    if let icon = json["icon"] as? [String: Any], let shape = Mark.State(rawValue: icon["state"] as? String ?? "") {
      state.icon = shape
      state.iconFraction = share(icon["fraction"])
      state.iconText = icon["text"] as? String ?? "Unknown"
      state.iconTip = icon["tip"] as? String ?? state.iconText
      state.iconElapsed = share(icon["elapsed"])
      if let stale = icon["stale"] as? [String: Any], let text = stale["text"] as? String {
        state.iconStale = StaleIcon(fraction: share(stale["fraction"]), text: text, tip: stale["tip"] as? String ?? text)
      }
      state.accent = icon["accent"] as? Bool == true
    }
    if let sign = json["signIn"] as? [String: Any], let text = sign["text"] as? String {
      state.signIn = SignInRow(here: sign["here"] as? Bool == true, text: text, button: sign["button"] as? String ?? SignInRow.fallback.button,
                               running: sign["running"] as? String ?? SignInRow.fallback.running)
    }
    return state
  }

  // A failed sign-in's line stays this long, unless a later tick finds Claude signed in.
  static let signInShown: TimeInterval = 15 * 60

  // sign-in.json (scripts/claude-sign-in.mjs) and whether the panel's sign-in is running now.
  mutating func applySignIn(_ status: [String: Any]?, running: Bool) {
    signingIn = running
    if running && signIn == nil { signIn = SignInRow.fallback }
    guard let status, let message = status["message"] as? String, let at = Self.date(status["updatedAt"]) else { return }
    let recent = now.timeIntervalSince(at) < Self.signInShown && now.timeIntervalSince(at) > -Self.futureSlack
    if running || (recent && status["state"] as? String == "failed") { signInMessage = message }
  }

  // combined.json, when glance.json is missing: the forecast and the limit rows, no sessions or flag.
  static func parse(_ json: [String: Any], now: Date) -> PanelState {
    var state = PanelState(now: now)
    state.updated = date(json["generatedAt"])
    guard let glance = json["glance"] as? [String: Any] else { state.notice = .collecting; return state }
    var engines: [EngineRow] = []
    if let forecast = glance["forecast"] as? [String: Any] {
      state.sentence = forecast["sentence"] as? String
      state.menu = forecast["menu"] as? String
      let scarce = (forecast["scarce"] as? [String: Any])?["engine"] as? String
      engines = (forecast["engines"] as? [[String: Any]] ?? []).map { row in
        EngineRow(id: row["engine"] as? String ?? "", name: row["name"] as? String ?? "Unknown", status: row["status"] as? String ?? "unknown",
                  remaining: (row["remaining"] as? Double).flatMap { $0.isFinite && $0 >= 0 && $0 <= 100 ? $0 : nil }, headline: row["headline"] as? String,
                  window: row["window"] as? String, resets: row["resets"] as? String)
      }
      // The stored words only. A combined.json from before they were stored reads Unknown.
      if let engine = engines.first(where: { $0.id == scarce }) {
        state.headline = engine.headline ?? "Unknown"
        state.resets = engine.resets
        state.headTone = engine.status
        state.headEngine = engine.id
      } else {
        state.headline = forecast["asOf"] is String ? state.sentence : "Unknown"
      }
    }
    let names = Dictionary(engines.map { ($0.id, $0.name) }, uniquingKeysWith: { first, _ in first })
    let lead = engines.first { $0.id == state.headEngine }
    for (index, row) in (glance["limits"] as? [[String: Any]] ?? []).enumerated() {
      let provider = row["provider"] as? String ?? "", window = row["window"] as? String ?? ""
      if window.isEmpty || row["absent"] is String { continue }
      let used = limitRemaining(row, now: now).map { (100 - $0).rounded() }
      if let lead, provider == lead.id, window == lead.window, state.fraction == nil {
        state.fraction = used.map { $0 / 100 }
        state.ring = state.fraction
        if let used, lead.status == "out" || lead.status == "runs-out" { state.barText = "\(Int(used))%" }
        continue
      }
      state.limits.append(LimitRow(id: "\(index)", engine: provider, name: (names[provider] ?? row["name"] as? String ?? "Unknown") + " " + window,
                                   fraction: used.map { $0 / 100 }, percent: used.map { "\(Int($0))%" } ?? "Unknown", resets: nil,
                                   tone: used == nil ? "muted" : row["spent"] as? Bool == true ? "out" : row["low"] as? Bool == true ? "low" : "normal"))
    }
    return state
  }
}


enum Format {
  static func span(_ seconds: TimeInterval) -> String {
    let minutes = Int((max(0, seconds) / 60).rounded())
    if minutes < 60 { return "\(minutes)m" }
    let hours = minutes / 60
    if hours < 48 { return "\(hours)h \(minutes % 60)m" }
    return "\(hours / 24)d \(hours % 24)h"
  }

  static func age(_ seconds: TimeInterval) -> String {
    span(seconds) + " ago"
  }
}

struct Palette {
  let background, surface, text, muted, track, claude, codex, warning, error, hairline: Color

  static func of(_ scheme: ColorScheme) -> Palette {
    func hex(_ value: UInt32) -> Color {
      Color(.sRGB, red: Double(value >> 16 & 255) / 255, green: Double(value >> 8 & 255) / 255, blue: Double(value & 255) / 255)
    }
    return scheme == .dark
      ? Palette(background: hex(0x1c1d1b), surface: hex(0x272825), text: hex(0xf0eee8), muted: hex(0xb3b7ac),
                track: hex(0x3b3e37), claude: hex(0xcb7550), codex: hex(0x4f95cf), warning: hex(0xe2b866),
                error: hex(0xe58a80), hairline: Color.white.opacity(0.08))
      : Palette(background: hex(0xedeae5), surface: hex(0xf4f1ec), text: hex(0x292d28), muted: hex(0x5b6056),
                track: hex(0xdadbd3), claude: hex(0xb5633c), codex: hex(0x2e6e9e), warning: hex(0x94620f),
                error: hex(0xa23b32), hairline: Color.black.opacity(0.08))
  }

  func provider(_ name: String) -> Color { name == "claude" ? claude : name == "codex" ? codex : muted }
}

final class PanelModel: ObservableObject {
  @Published var state = PanelState()
  var refresh: () -> Void = {}
  var signIn: () -> Void = {}
  var openDashboard: () -> Void = {}
  var quit: () -> Void = {}
}

// Text size for the panel, 1 by default. `--render` and `--layout` take `--text-scale` to check that every row still fits
// with larger text: nothing in the panel has a fixed width that text must fit into.
private struct TextScaleKey: EnvironmentKey { static let defaultValue: CGFloat = 1 }
extension EnvironmentValues {
  var panelTextScale: CGFloat {
    get { self[TextScaleKey.self] }
    set { self[TextScaleKey.self] = newValue }
  }
}

// Where each part of the panel was laid out, by name, in the panel's own coordinates. `--layout` prints them, and
// test/panel-layout.test.mjs fails when two parts of a row overlap or a part leaves the panel.
struct PanelFrames: PreferenceKey {
  static let defaultValue: [String: CGRect] = [:]
  static func reduce(value: inout [String: CGRect], nextValue: () -> [String: CGRect]) { value.merge(nextValue()) { $1 } }
}

extension View {
  func measured(_ name: String) -> some View {
    background(GeometryReader { geometry in
      Color.clear.preference(key: PanelFrames.self, value: [name: geometry.frame(in: .named(PanelView.space))])
    })
  }
}

struct PanelView: View {
  @ObservedObject var model: PanelModel
  // The live panel sits on the system popover material. A render to PNG has no window behind it.
  var opaque = false
  @Environment(\.colorScheme) private var scheme
  @Environment(\.panelTextScale) private var textScale

  static let width: CGFloat = 336
  static let space = "panel"

  func font(_ size: CGFloat, _ weight: Font.Weight = .regular) -> Font { .system(size: size * textScale, weight: weight) }

  // The headline's tone: out reads as an error, runs-out as a warning.
  func tone(_ state: PanelState, _ palette: Palette) -> Color {
    let engine = (status: state.headTone, id: state.headEngine ?? "")
    return state.old ? palette.muted : engine.status == "out" ? palette.error : engine.status == "runs-out" ? palette.warning : palette.provider(engine.id)
  }

  // The dial shows Claude's weekly limit, so it takes the icon's own state: over pace a warning, on pace Claude's color,
  // anything else muted. The headline may be about another limit and keeps its own tone.
  func dialTint(_ icon: Mark.State, _ palette: Palette) -> Color {
    icon == .overPace ? palette.warning : icon == .onPace ? palette.claude : palette.muted
  }

  func limitTone(_ row: LimitRow, _ palette: Palette) -> Color {
    row.tone == "out" ? palette.error : row.tone == "low" ? palette.warning : row.tone == "muted" ? palette.muted : palette.text
  }

  func bar(_ fraction: Double?, _ color: Color, _ palette: Palette, height: CGFloat) -> some View {
    GeometryReader { geometry in
      ZStack(alignment: .leading) {
        Capsule().fill(palette.track)
        if let fraction, fraction > 0 {
          Capsule().fill(color).frame(width: max(height, geometry.size.width * CGFloat(min(1, fraction))))
        }
      }
    }
    .frame(height: height)
  }

  // Two texts on one line, one at each end. When they do not both fit, the second goes under the first, so neither is
  // drawn over the other at any text size.
  func pair<A: View, B: View>(_ first: A, _ second: B) -> some View {
    ViewThatFits(in: .horizontal) {
      HStack(alignment: .firstTextBaseline, spacing: 8) { first.fixedSize(); Spacer(minLength: 8); second.fixedSize() }
      VStack(alignment: .leading, spacing: 2) {
        first.fixedSize(horizontal: false, vertical: true)
        second.fixedSize(horizontal: false, vertical: true)
      }
    }
  }

  var body: some View {
    let palette = Palette.of(scheme)
    let state = model.state
    VStack(alignment: .leading, spacing: 10) {
      switch state.notice {
      case .setupMissing: message("Settings are missing. Run npm run setup again.", palette)
      case .nodeMissing: message("Node was not found. Run npm run setup again.", palette)
      case .collecting: message("Collecting the first reading…", palette); signInView(state, palette)
      case .none:
        if state.empty {
          message("Collecting the first reading…", palette)
          signInView(state, palette)
        } else {
          content(state, palette).opacity(state.old ? 0.6 : 1)
        }
      }
      Divider()
      footer(state, palette)
    }
    .padding(.horizontal, 14)
    .padding(.top, 13)
    .padding(.bottom, 12)
    .frame(width: Self.width, alignment: .leading)
    .coordinateSpace(name: Self.space)
    .background(opaque ? palette.background : Color.clear)
    .foregroundStyle(palette.text)
    .font(font(13))
    .background(shortcuts)
  }

  @ViewBuilder func content(_ state: PanelState, _ palette: Palette) -> some View {
    // The header: the menu bar's dial, large, beside the forecast in words.
    let icon = state.shownIcon
    HStack(alignment: .center, spacing: 12) {
      DialView(state: icon.state, fraction: icon.fraction, elapsed: state.shownElapsed, text: icon.text,
               tint: dialTint(icon.state, palette), ink: palette.text, caption: "week", side: 56 * textScale, line: 5 * textScale)
        .measured("dial").help(icon.tip).accessibilityLabel(icon.tip)
      VStack(alignment: .leading, spacing: 4) {
        Text(state.headline ?? "Unknown").font(font(14, .semibold))
          .foregroundStyle(["out", "runs-out"].contains(state.headTone) ? tone(state, palette) : palette.text)
          .fixedSize(horizontal: false, vertical: true).measured("headline")
        Group {
          Text(state.used ?? "").fixedSize(horizontal: false, vertical: true).measured("used")
          if let resets = state.resets { Text(resets).fixedSize(horizontal: false, vertical: true).measured("resets") }
        }
        .font(font(12)).foregroundStyle(palette.muted)
      }
      .accessibilityElement(children: .combine)
    }
    signInView(state, palette)
    if !state.limits.isEmpty {
      Divider()
      // One line per limit, in a grid so the bars, values and resets line up and each column is as wide as its longest
      // text. When that does not fit the panel (long values or large text), each limit takes two lines instead: its
      // name and bar, then its value and reset. Values are never cut. A long name is cut with an ellipsis.
      ViewThatFits(in: .horizontal) {
        Grid(alignment: .leading, horizontalSpacing: 8, verticalSpacing: 7) {
          ForEach(state.limits) { row in
            GridRow(alignment: .center) {
              Circle().fill(palette.provider(row.engine)).frame(width: 7, height: 7).accessibilityHidden(true)
              // The name's ideal width is capped, so one long name is cut short rather than sending every row to two lines.
              VStack(alignment: .leading, spacing: 1) {
                Text(row.name).lineLimit(1).truncationMode(.tail).measured("limit.\(row.id).name")
                if let asOf = row.asOf {
                  Text(asOf).font(font(11.5)).foregroundStyle(palette.muted).lineLimit(1).truncationMode(.tail).measured("limit.\(row.id).asOf")
                }
              }
              .frame(minWidth: 48, idealWidth: 120 * textScale, maxWidth: .infinity, alignment: .leading)
              // A grid row's modifiers go to each of its cells, so the row is read once, from this cell.
              .accessibilityElement(children: .ignore)
              .accessibilityLabel(row.label)
              bar(row.fraction, palette.provider(row.engine), palette, height: 4)
                .frame(minWidth: 16, idealWidth: 48, maxWidth: 48).measured("limit.\(row.id).bar").accessibilityHidden(true)
              Text(row.percent).monospacedDigit().foregroundStyle(limitTone(row, palette)).fixedSize()
                .gridColumnAlignment(.trailing).measured("limit.\(row.id).value").accessibilityHidden(true)
              Text(row.resets ?? "").font(font(11.5)).foregroundStyle(palette.muted).fixedSize()
                .gridColumnAlignment(.trailing).measured("limit.\(row.id).resets").accessibilityHidden(true)
            }
            .help(row.label)
          }
        }
        VStack(alignment: .leading, spacing: 7) {
          ForEach(state.limits) { row in
            VStack(alignment: .leading, spacing: 2) {
              HStack(spacing: 8) {
                Circle().fill(palette.provider(row.engine)).frame(width: 7, height: 7)
                Text(row.name).lineLimit(1).truncationMode(.tail).measured("limit.\(row.id).name")
                Spacer(minLength: 8)
                bar(row.fraction, palette.provider(row.engine), palette, height: 4)
                  .frame(minWidth: 16, idealWidth: 48, maxWidth: 48).measured("limit.\(row.id).bar")
              }
              pair(Text(row.percent).monospacedDigit().foregroundStyle(limitTone(row, palette)).measured("limit.\(row.id).value"),
                   Text(row.resets ?? "").font(font(11.5)).foregroundStyle(palette.muted).measured("limit.\(row.id).resets"))
                .padding(.leading, 15)
              if let asOf = row.asOf {
                Text(asOf).font(font(11.5)).foregroundStyle(palette.muted).fixedSize(horizontal: false, vertical: true)
                  .padding(.leading, 15).measured("limit.\(row.id).asOf")
              }
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(row.label)
            .help(row.label)
          }
        }
      }
    }
    if let title = state.runningTitle {
      Divider()
      VStack(alignment: .leading, spacing: 7) {
        pair(Text(title).fontWeight(.semibold).measured("running.title"), Text(state.runningSummary ?? "").measured("running.summary"))
          .font(font(12)).foregroundStyle(palette.muted)
        ForEach(state.sessions) { session in
          HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text("\(Text(session.title))  \(Text(session.machine).font(font(11.5)).foregroundColor(palette.muted))")
              .lineLimit(1).truncationMode(.tail).measured("session.\(session.id).title")
            Spacer(minLength: 8)
            Text(session.rate).monospacedDigit().fixedSize().measured("session.\(session.id).rate")
          }
          .accessibilityElement(children: .combine)
          .help("\(session.title), \(session.machine), \(session.rate)")
        }
      }
    }
    if let flag = state.flag {
      Divider()
      HStack(alignment: .top, spacing: 9) {
        Text("\(flag.count)").font(font(10.5, .semibold)).monospacedDigit()
          .foregroundStyle(scheme == .dark ? Color.black.opacity(0.8) : Color.white)
          .frame(minWidth: 18 * textScale, minHeight: 18 * textScale)
          .background(RoundedRectangle(cornerRadius: 5, style: .continuous).fill(palette.warning))
          .measured("flag.count")
        Group {
          if let subject = flag.subject {
            Text("\(Text(subject).fontWeight(.semibold)) \(flag.text)")
          } else {
            Text(flag.text)
          }
        }
        .measured("flag.text")
      }
      .fixedSize(horizontal: false, vertical: true)
      .accessibilityElement(children: .combine)
    }
  }

  // Signed out: what to do, and on this computer the button. It is disabled while a sign-in runs, and its line then
  // follows the sign-in.
  @ViewBuilder func signInView(_ state: PanelState, _ palette: Palette) -> some View {
    if let sign = state.signIn {
      VStack(alignment: .leading, spacing: 8) {
        let line = state.signInMessage ?? sign.text
        if !line.isEmpty {
          Text(line).font(font(12)).foregroundStyle(palette.muted).fixedSize(horizontal: false, vertical: true)
        }
        if sign.here || state.signingIn {
          Button(state.signingIn ? sign.running : sign.button, action: model.signIn)
            .buttonStyle(Push(palette: palette)).disabled(state.signingIn).opacity(state.signingIn ? 0.6 : 1)
            .accessibilityLabel(state.signingIn ? sign.running : sign.button)
        }
      }
      .padding(.top, 4)
    }
  }

  func message(_ text: String, _ palette: Palette) -> some View {
    Text(text).foregroundStyle(palette.muted).fixedSize(horizontal: false, vertical: true).padding(.vertical, 4)
  }

  func footer(_ state: PanelState, _ palette: Palette) -> some View {
    let buttons = HStack(spacing: 8) {
      Button("Open dashboard", action: model.openDashboard)
        .buttonStyle(Push(palette: palette)).keyboardShortcut("d").measured("footer.open")
      // Reads every source again now, the same as the five-minute tick. An icon, so the footer keeps room for the
      // time; the spinner takes its place while a read runs.
      if state.refreshing {
        ProgressView().controlSize(.small).scaleEffect(0.7).accessibilityLabel("Refreshing")
      } else {
        Button(action: model.refresh) { Image(systemName: "arrow.clockwise") }
          .buttonStyle(Push(palette: palette)).keyboardShortcut("r").help("Refresh").accessibilityLabel("Refresh")
          .measured("footer.refresh")
      }
    }
    let updated = Group {
      if state.old, let updated = state.updated {
        Text("Updated \(Format.age(state.now.timeIntervalSince(updated)))").foregroundStyle(palette.warning)
      } else if let text = state.updatedText {
        Text(text).foregroundStyle(palette.muted)
      }
    }
    .measured("footer.updated")
    return ViewThatFits(in: .horizontal) {
      HStack(spacing: 8) { buttons; Spacer(minLength: 8); updated.fixedSize() }
      VStack(alignment: .leading, spacing: 6) { buttons; updated.fixedSize(horizontal: false, vertical: true) }
    }
    .font(font(12))
  }

  // Quit lives in the right-click menu. Its key still works while the panel is open.
  var shortcuts: some View {
    ZStack {
      Button("Quit Observatory", action: model.quit).keyboardShortcut("q")
    }
    .opacity(0).frame(width: 0, height: 0).accessibilityHidden(true)
  }
}

// A macOS push button drawn in SwiftUI, so a render to PNG shows it too.
struct Push: ButtonStyle {
  let palette: Palette
  @Environment(\.colorScheme) private var scheme
  @Environment(\.panelTextScale) private var textScale

  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .font(.system(size: 13 * textScale))
      .padding(.horizontal, 11)
      .frame(minHeight: 24)
      .fixedSize()
      .background(RoundedRectangle(cornerRadius: 6, style: .continuous).fill(scheme == .dark ? Color.white.opacity(0.14) : Color.white))
      .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(palette.hairline))
      .shadow(color: .black.opacity(scheme == .dark ? 0 : 0.08), radius: 0.5, y: 0.5)
      .opacity(configuration.isPressed ? 0.6 : 1)
      .contentShape(RoundedRectangle(cornerRadius: 6))
  }
}

// The Refractor: the mark and the app icons, from one geometry (lib/glance-icon.mjs). The Windows tray draws it live;
// the Mac menu bar draws the Dial below instead.
// The tube is the share of the Claude weekly limit used, filling from the eyepiece to the lens. The star it points at is
// the state, decided once by lib/glance-view.mjs: a dot on pace, a bar over pace, a hollow dot when stale, nothing when off.
// test/glance-icon.test.mjs checks these numbers and formulas against lib/glance-icon.mjs and glance/windows/Glance.cs.
enum Mark {
  enum State: String { case onPace = "on-pace", overPace = "over-pace", stale, off }

  static let trackAlpha: CGFloat = 0.28
  static let staleAlpha: CGFloat = 0.45
  static let textDim: CGFloat = 0.55
  static let minFill = 0.04
  static let appFill = 0.62
  static let gap: CGFloat = 5
  static let fontSize: CGFloat = 13
  static let tileRadius: CGFloat = 0.225
  static let accentDark: UInt32 = 0xd97f57
  static let accentLight: UInt32 = 0xb5562c
  static let tileDark: UInt32 = 0x161715
  static let tileLight: UInt32 = 0xefece7
  static let menuBarSide: CGFloat = 18

  static func color(_ hex: UInt32) -> NSColor {
    NSColor(srgbRed: CGFloat(hex >> 16 & 255) / 255, green: CGFloat(hex >> 8 & 255) / 255, blue: CGFloat(hex & 255) / 255, alpha: 1)
  }

  // The mark in a square of side m, origin top left, y down: the seventeen numbers of lib/glance-icon.mjs.
  // Sizes 12, 16, 18 and 32 are set by hand on the pixel grid; every other size is the 18 row times m/18.
  struct Geometry { let ax, ay, run, tw, e, ew, px, py, k, lw, sx, sy, dot, barW, barH, ringR, ringW: CGFloat }
  static let snapped: [CGFloat: [CGFloat]] = [
    12: [1.5, 8, 6.5, 3, 1, 1.5, 5, 8.5, 1.5, 1, 10, 2, 1, 1, 4, 0.75, 0.5],
    16: [1.5, 10.5, 9, 3.5, 1, 2, 6.5, 10.5, 2, 1.5, 13, 3, 2, 2, 6, 1.5, 1],
    18: [2.5, 12, 10, 4, 1.5, 2, 7.5, 12, 2.5, 1.5, 15, 4, 2, 2, 6, 1.5, 1],
    32: [3, 21, 20, 7, 2, 4, 13, 21, 4.5, 3, 27, 6, 3, 4, 10, 2.25, 1.5],
  ]
  static func geometry(_ m: CGFloat) -> Geometry {
    let v = snapped[m] ?? snapped[18]!.map { $0 * m / 18 }
    return Geometry(ax: v[0], ay: v[1], run: v[2], tw: v[3], e: v[4], ew: v[5], px: v[6], py: v[7], k: v[8], lw: v[9],
                    sx: v[10], sy: v[11], dot: v[12], barW: v[13], barH: v[14], ringR: v[15], ringW: v[16])
  }

  // The app icon's mark on a full tile of side s (Windows .ico): the mark's side and its offset from the tile's corner.
  static func app(_ side: CGFloat) -> (m: CGFloat, o: CGFloat) {
    let m: CGFloat = side == 16 ? 12 : side == 24 ? 16 : side == 32 ? 18 : side == 48 ? 32 : side * 5 / 8
    return (m, (side - m) / 2)
  }

  // The macOS app icon at a point size and scale, in pixels: the tile sits 100 of 1024 in from each edge, set in
  // points and multiplied by the scale, so the icon is the same at 1x and 2x. `base` is the mark's side in points.
  static func macIcon(points: CGFloat, scale: CGFloat) -> (inset: CGFloat, tile: CGFloat, m: CGFloat, o: CGFloat, base: CGFloat) {
    let inset = points == 16 ? 1 : points == 32 ? 3 : (points * 100 / 1024).rounded(), tile = points - 2 * inset
    let m = points == 16 ? 12 : points == 32 ? 18 : tile * 5 / 8
    return (inset * scale, tile * scale, m * scale, (points - m) / 2 * scale, m)
  }

  static func fillShare(_ fraction: Double?) -> CGFloat { CGFloat(min(1, max(minFill, fraction ?? 0))) }

  // The mark of side `m`, multiplied by `scale` and moved by `offset`, in a box `height` tall. The drawing is flipped
  // so its coordinates are the y-down ones of lib/glance-icon.mjs. `ink` is the track, eyepiece and legs, `mark` the
  // fill and the star. Order: track, fill, eyepiece, legs, star.
  static func drawMark(m: CGFloat, scale: CGFloat = 1, offset: CGFloat = 0, height: CGFloat, state: State, fraction: Double?, ink: NSColor, mark: NSColor) {
    let g = geometry(m)
    NSGraphicsContext.saveGraphicsState()
    defer { NSGraphicsContext.restoreGraphicsState() }
    let flip = NSAffineTransform()
    flip.translateX(by: offset, yBy: height - offset)
    flip.scaleX(by: scale, yBy: -scale)
    flip.concat()
    func line(_ x1: CGFloat, _ y1: CGFloat, _ x2: CGFloat, _ y2: CGFloat, _ width: CGFloat, _ tint: NSColor, round: Bool = false) {
      let path = NSBezierPath()
      path.move(to: NSPoint(x: x1, y: y1))
      path.line(to: NSPoint(x: x2, y: y2))
      path.lineWidth = width
      path.lineCapStyle = round ? .round : .butt
      tint.setStroke()
      path.stroke()
    }
    line(g.ax, g.ay, g.ax + g.run, g.ay - g.run / 2, g.tw, ink.withAlphaComponent(trackAlpha))
    if state != .off, let fraction, fraction > 0 {
      let f = fillShare(fraction)
      line(g.ax, g.ay, g.ax + g.run * f, g.ay - g.run * f / 2, g.tw, state == .stale ? ink.withAlphaComponent(staleAlpha) : mark)
    }
    line(g.ax - g.e, g.ay + g.e / 2, g.ax + g.e / 4, g.ay - g.e / 8, g.ew, ink)
    line(g.px, g.py, g.px - g.k, g.py + 2 * g.k, g.lw, ink, round: true)
    line(g.px, g.py, g.px + g.k, g.py + 2 * g.k, g.lw, ink, round: true)
    switch state {
    case .onPace:
      mark.setFill()
      NSBezierPath(ovalIn: NSRect(x: g.sx - g.dot, y: g.sy - g.dot, width: 2 * g.dot, height: 2 * g.dot)).fill()
    case .overPace:
      mark.setFill()
      NSBezierPath(roundedRect: NSRect(x: g.sx - g.barW / 2, y: g.sy - g.barH / 2, width: g.barW, height: g.barH), xRadius: g.barW / 4, yRadius: g.barW / 4).fill()
    case .stale:
      let hollow = NSBezierPath(ovalIn: NSRect(x: g.sx - g.ringR, y: g.sy - g.ringR, width: 2 * g.ringR, height: 2 * g.ringR))
      hollow.lineWidth = g.ringW
      ink.withAlphaComponent(staleAlpha).setStroke()
      hollow.stroke()
    case .off: break
    }
  }

  // The app icon in a canvas of `canvas` pixels: a rounded tile `inset` in from each edge and the mark of side `base`
  // times `scale`, `offset` in from the corner, all in the accent color, appFill full, with the dot for a star.
  static func drawApp(canvas: CGFloat, inset: CGFloat, base: CGFloat, scale: CGFloat, offset: CGFloat, light: Bool) {
    let tile = canvas - 2 * inset
    color(light ? tileLight : tileDark).setFill()
    NSBezierPath(roundedRect: NSRect(x: inset, y: inset, width: tile, height: tile), xRadius: tile * tileRadius, yRadius: tile * tileRadius).fill()
    let tone = color(light ? accentLight : accentDark)
    drawMark(m: base, scale: scale, offset: offset, height: canvas, state: .onPace, fraction: appFill, ink: tone, mark: tone)
  }

  // Draws into an exact pixel grid, so 16 and 32 land on whole pixels.
  static func png(pixels: Int, draw: () -> Void) -> Data? {
    guard let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: pixels, pixelsHigh: pixels, bitsPerSample: 8, samplesPerPixel: 4,
                                     hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0) else { return nil }
    rep.size = NSSize(width: pixels, height: pixels)
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
    draw()
    NSGraphicsContext.restoreGraphicsState()
    return rep.representation(using: .png, properties: [:])
  }
}


// The pace dial: the menu bar item and the panel's header. A ring fills clockwise from the top with the share of the
// Claude weekly limit used, and a notch cut through it marks how much of the week has gone by, so a fill past the notch is
// spending faster than an even pace. The state comes from glance.json, as with the Refractor: stale draws the fill
// faint, off draws the empty ring, and the accent variant colors the fill.
enum Dial {
  static let menuSide: CGFloat = 16
  static let menuLine: CGFloat = 2.25

  // Angles in degrees, y up: the top is 90 and a share runs clockwise from it.
  static func angle(_ share: Double) -> CGFloat { 90 - 360 * CGFloat(share) }

  static func draw(in box: NSRect, line: CGFloat, state: Mark.State, fraction: Double?, elapsed: Double?, ink: NSColor, mark: NSColor) {
    let center = NSPoint(x: box.midX, y: box.midY), radius = (min(box.width, box.height) - line) / 2
    let track = NSBezierPath(ovalIn: NSRect(x: center.x - radius, y: center.y - radius, width: 2 * radius, height: 2 * radius))
    track.lineWidth = line
    ink.withAlphaComponent(Mark.trackAlpha).setStroke()
    track.stroke()
    if state != .off, let fraction, fraction > 0 {
      let fill = NSBezierPath()
      let share = Double(Mark.fillShare(fraction))
      if share >= 1 {
        fill.appendOval(in: NSRect(x: center.x - radius, y: center.y - radius, width: 2 * radius, height: 2 * radius))
      } else {
        fill.appendArc(withCenter: center, radius: radius, startAngle: 90, endAngle: angle(share), clockwise: true)
      }
      fill.lineWidth = line
      fill.lineCapStyle = .round
      (state == .stale ? ink.withAlphaComponent(Mark.staleAlpha) : mark).setStroke()
      fill.stroke()
    }
    if state != .off, let elapsed {
      // The notch, where an even pace would have the fill now: a gap cut through the ring, and a spoke from the ring
      // toward the middle.
      let theta = angle(min(1, max(0, elapsed))) * .pi / 180
      func spoke(_ from: CGFloat, _ to: CGFloat, _ width: CGFloat) -> NSBezierPath {
        let path = NSBezierPath()
        path.move(to: NSPoint(x: center.x + from * cos(theta), y: center.y + from * sin(theta)))
        path.line(to: NSPoint(x: center.x + to * cos(theta), y: center.y + to * sin(theta)))
        path.lineWidth = width
        return path
      }
      NSGraphicsContext.saveGraphicsState()
      NSGraphicsContext.current?.compositingOperation = .clear
      spoke(radius + line, radius - line, line * 1.1).stroke()
      NSGraphicsContext.restoreGraphicsState()
      let tick = spoke(radius + line / 2, radius - line * 1.9, line * 0.5)
      tick.lineCapStyle = .round
      ink.withAlphaComponent(state == .stale ? Mark.staleAlpha : 1).setStroke()
      tick.stroke()
    }
  }

  // The menu bar item: the dial and the percent beside it. The template variant is black with alpha only, so the
  // system tints it for every menu bar; the accent variant colors the fill and, past the pace glance.json gives, the number.
  static func menuBar(state: Mark.State, fraction: Double?, elapsed: Double?, text: String, accent: Bool) -> NSImage {
    let height = Mark.menuBarSide, side = menuSide
    let font = NSFont.monospacedDigitSystemFont(ofSize: Mark.fontSize, weight: .semibold)
    let label = NSAttributedString(string: text, attributes: [.font: font, .kern: -0.2])
    let gap = Mark.gap - 1
    let width = (side + gap + label.size().width + 1).rounded(.up)
    let live = state == .onPace || state == .overPace
    let image = NSImage(size: NSSize(width: width, height: height), flipped: false) { _ in
      let dark = NSAppearance.currentDrawing().bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
      let ink: NSColor = accent && dark ? .white : .black
      let tone = Mark.color(dark ? Mark.accentDark : Mark.accentLight)
      draw(in: NSRect(x: 0.5, y: (height - side) / 2, width: side, height: side), line: menuLine, state: state, fraction: fraction,
           elapsed: elapsed, ink: ink, mark: accent && live ? tone : ink)
      let number = accent && state == .overPace ? tone : ink.withAlphaComponent(live ? 1 : Mark.textDim)
      let size = label.size()
      NSAttributedString(string: text, attributes: [.font: font, .kern: -0.2, .foregroundColor: number])
        .draw(at: NSPoint(x: side + gap + 0.5, y: ((height - size.height) / 2).rounded()))
      return true
    }
    image.isTemplate = !accent
    image.accessibilityDescription = "Observatory"
    return image
  }
}

// The same dial in SwiftUI for the panel, with the percent in the middle.
struct DialView: View {
  let state: Mark.State
  let fraction: Double?
  let elapsed: Double?
  let text: String
  let tint: Color
  let ink: Color
  // A word under the number, such as "week", so the dial says which limit it shows.
  var caption: String? = nil
  var side: CGFloat = 54
  var line: CGFloat = 5

  var body: some View {
    ZStack {
      Circle().inset(by: line / 2).stroke(ink.opacity(Double(Mark.trackAlpha)), lineWidth: line)
      if state != .off, let fraction, fraction > 0 {
        Circle().inset(by: line / 2).trim(from: 0, to: Mark.fillShare(fraction))
          .stroke(state == .stale ? ink.opacity(Double(Mark.staleAlpha)) : tint, style: StrokeStyle(lineWidth: line, lineCap: .round))
          .rotationEffect(.degrees(-90))
      }
      if state != .off, let elapsed {
        // The notch, as in the menu bar: a gap through the ring and a spoke at the share of the week gone by.
        let turn = Angle.degrees(360 * min(1, max(0, elapsed)))
        Rectangle().frame(width: line * 1.1, height: line * 2).offset(y: -(side / 2 - line / 2)).rotationEffect(turn)
          .blendMode(.destinationOut)
        Capsule().fill(ink.opacity(state == .stale ? Double(Mark.staleAlpha) : 1))
          .frame(width: line * 0.5, height: line * 2.2).offset(y: -(side / 2 - line * 1.1)).rotationEffect(turn)
      }
      VStack(spacing: 0) {
        Text(text).font(.system(size: side * (text.count > 4 ? 0.19 : 0.27), weight: .semibold, design: .rounded)).monospacedDigit()
          .foregroundStyle(state == .onPace || state == .overPace ? ink : ink.opacity(0.6))
          .minimumScaleFactor(0.5).lineLimit(1)
        if let caption {
          Text(caption).font(.system(size: side * 0.15, weight: .medium, design: .rounded)).foregroundStyle(ink.opacity(0.55)).lineLimit(1)
        }
      }
      .padding(.horizontal, line + 3)
    }
    .frame(width: side, height: side)
    .compositingGroup()
  }
}


final class FloatingPanel: NSPanel {
  init(content: NSView) {
    super.init(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: true)
    isFloatingPanel = true
    level = .popUpMenu
    backgroundColor = .clear
    isOpaque = false
    hasShadow = true
    hidesOnDeactivate = false
    collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary]
    // The system popover material, so the panel looks like the other menu bar extras in light and dark.
    let clip = NSVisualEffectView()
    clip.material = .popover
    clip.blendingMode = .behindWindow
    clip.state = .active
    clip.wantsLayer = true
    clip.layer?.cornerRadius = 12
    clip.layer?.cornerCurve = .continuous
    clip.layer?.masksToBounds = true
    content.translatesAutoresizingMaskIntoConstraints = false
    clip.addSubview(content)
    NSLayoutConstraint.activate([
      content.leadingAnchor.constraint(equalTo: clip.leadingAnchor),
      content.trailingAnchor.constraint(equalTo: clip.trailingAnchor),
      content.topAnchor.constraint(equalTo: clip.topAnchor),
      content.bottomAnchor.constraint(equalTo: clip.bottomAnchor),
    ])
    contentView = clip
  }

  override var canBecomeKey: Bool { true }

  override func cancelOperation(_ sender: Any?) { orderOut(nil) }
}


final class Glance: NSObject, NSApplicationDelegate, NSWindowDelegate {
  let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
  let model = PanelModel()
  var settings: Settings?
  var tick: Process?
  var server: Process?
  var signInProcess: Process?
  var signInTimer: Timer?
  var panel: FloatingPanel?
  var hosting: NSHostingView<PanelView>?

  func applicationDidFinishLaunching(_ note: Notification) {
    stopOnTerminate()
    let file = Bundle.main.bundleURL.appendingPathComponent("Contents/Resources/glance.json")
    if let data = try? Data(contentsOf: file) { settings = try? JSONDecoder().decode(Settings.self, from: data) }
    item.button?.image = Dial.menuBar(state: .off, fraction: nil, elapsed: nil, text: "Off", accent: false)
    item.button?.toolTip = "Observatory"
    menu.addItem(withTitle: "Open dashboard", action: #selector(openFromMenu), keyEquivalent: "").target = self
    menu.addItem(withTitle: "Refresh", action: #selector(runTick), keyEquivalent: "").target = self
    menu.addItem(.separator())
    menu.addItem(withTitle: "Quit Observatory", action: #selector(quitFromMenu), keyEquivalent: "").target = self
    item.button?.target = self
    item.button?.action = #selector(toggle)
    item.button?.sendAction(on: [.leftMouseUp, .rightMouseUp])
    model.refresh = { [weak self] in self?.runTick() }
    model.signIn = { [weak self] in self?.startSignIn() }
    model.openDashboard = { [weak self] in self?.closePanel(); self?.openDashboard() }
    model.quit = { NSApp.terminate(nil) }
    show()
    runTick()
    Timer.scheduledTimer(withTimeInterval: 300, repeats: true) { [weak self] _ in self?.runTick() }
    Timer.scheduledTimer(withTimeInterval: 30, repeats: true) { [weak self] _ in self?.show() }
  }

  func applicationWillTerminate(_ note: Notification) {
    stopProcesses()
  }

  func stopProcesses() {
    server?.terminate()
    // The sign-in script stops claude and everything claude started when it gets SIGTERM, so wait for it to finish that.
    if let signing = signInProcess, signing.isRunning {
      signing.terminate()
      signing.waitUntilExit()
    }
    if let running = tick, running.isRunning {
      running.terminate()
      running.waitUntilExit()
    }
  }

  // launchd stops the app with SIGTERM, which skips applicationWillTerminate.
  var termination: DispatchSourceSignal?
  func stopOnTerminate() {
    signal(SIGTERM, SIG_IGN)
    let source = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
    source.setEventHandler { [weak self] in
      self?.stopProcesses()
      exit(0)
    }
    source.resume()
    termination = source
  }

  let menu = NSMenu()
  @objc func openFromMenu() { openDashboard() }
  @objc func quitFromMenu() { NSApp.terminate(nil) }

  func localFile(_ name: String) -> URL? {
    guard let settings else { return nil }
    return URL(fileURLWithPath: settings.dataFolder).appendingPathComponent("public/local/" + name)
  }

  static func json(_ file: URL?) -> [String: Any]? {
    guard let file, let data = try? Data(contentsOf: file) else { return nil }
    return try? JSONSerialization.jsonObject(with: data) as? [String: Any]
  }

  // glance.json from the tick is drawn as it is. Without it (an older collector, or a failed glance step) the
  // panel falls back to the forecast in combined.json.
  static func state(glance: [String: Any]?, combined: () -> [String: Any]?, now: Date) -> PanelState? {
    if let glance, glance["schema"] as? String == PanelState.glanceSchema { return PanelState.parseGlance(glance, now: now) }
    return combined().map { PanelState.parse($0, now: now) }
  }

  var nodeMissing = false

  func node(_ arguments: [String], done: ((Process) -> Void)? = nil) -> Process? {
    guard let settings else { return nil }
    let process = Process()
    process.executableURL = URL(fileURLWithPath: settings.node)
    process.arguments = arguments
    process.currentDirectoryURL = URL(fileURLWithPath: settings.repo)
    var environment = ProcessInfo.processInfo.environment
    environment["OBSERVATORY_CONFIG"] = settings.config
    process.environment = environment
    process.standardOutput = FileHandle.nullDevice
    process.standardError = FileHandle.nullDevice
    process.terminationHandler = { finished in DispatchQueue.main.async { done?(finished) } }
    do { try process.run() } catch { nodeMissing = true; return nil }
    nodeMissing = false
    return process
  }

  var tickStarted = Date.distantPast
  static let refreshOnOpen: TimeInterval = 60

  @objc func runTick() {
    if let running = tick, running.isRunning {
      if Date().timeIntervalSince(tickStarted) < 270 { return }
      running.terminate()
      running.waitUntilExit()
    }
    tickStarted = Date()
    guard let settings else { return }
    tick = node([settings.repo + "/scripts/tick.mjs"]) { [weak self] finished in
      if self?.tick === finished { self?.tick = nil }
      self?.show()
    }
    show()
  }

  // Runs scripts/claude-sign-in.mjs once at a time. Claude Code opens the browser. The panel reads sign-in.json every
  // second while it runs, and the script reads every source again once Claude is signed in.
  func startSignIn() {
    if signInProcess?.isRunning == true { return }
    guard let settings else { return }
    signInProcess = node([settings.repo + "/scripts/claude-sign-in.mjs"]) { [weak self] finished in
      guard let self else { return }
      if self.signInProcess === finished { self.signInProcess = nil }
      self.signInTimer?.invalidate()
      self.signInTimer = nil
      self.show()
    }
    if signInProcess != nil {
      signInTimer?.invalidate()
      signInTimer = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in self?.show() }
    }
    show()
  }

  func show() {
    var state: PanelState
    if settings == nil {
      state = PanelState(notice: .setupMissing)
    } else if let read = Self.state(glance: Self.json(localFile("glance.json")), combined: { Self.json(self.localFile("combined.json")) }, now: Date()) {
      state = read
    } else {
      state = PanelState(notice: .collecting)
    }
    if nodeMissing { state.notice = .nodeMissing }
    state.refreshing = tick?.isRunning == true
    state.applySignIn(Self.json(localFile("sign-in.json")), running: signInProcess?.isRunning == true)
    model.state = state
    let current = state.notice == .none && !state.old && !state.empty
    // The icon and its number, as glance.json says. The state is in the icon, so the button is never greyed out.
    let icon = state.shownIcon
    item.button?.image = Dial.menuBar(state: icon.state, fraction: icon.fraction, elapsed: state.shownElapsed, text: icon.text, accent: state.accent)
    item.button?.title = ""
    item.button?.imagePosition = .imageOnly
    item.button?.setAccessibilityLabel("Observatory, " + icon.tip)
    item.button?.toolTip = icon.tip + "\n" + (current ? state.headline ?? state.menu ?? "Observatory" : "Observatory: not updated recently")
    fitPanel()
  }

  var closedAt = Date.distantPast

  @objc func toggle() {
    if NSApp.currentEvent?.type == .rightMouseUp, let button = item.button {
      closePanel()
      menu.popUp(positioning: nil, at: NSPoint(x: 0, y: button.bounds.height + 5), in: button)
      return
    }
    if panel?.isVisible == true { closePanel(); return }
    // Clicking the icon while open first takes focus from the panel, which closes it. Don't reopen on that same click.
    if Date().timeIntervalSince(closedAt) < 0.3 { return }
    show()
    // Opening the panel on a reading more than a minute old reads every source again.
    if model.state.updated.map({ Date().timeIntervalSince($0) > Self.refreshOnOpen }) ?? true { runTick() }
    if panel == nil {
      let view = NSHostingView(rootView: PanelView(model: model))
      hosting = view
      let window = FloatingPanel(content: view)
      window.delegate = self
      panel = window
    }
    fitPanel()
    panel?.makeKeyAndOrderFront(nil)
  }

  func fitPanel() {
    guard let panel, let hosting, let button = item.button, let buttonWindow = button.window else { return }
    let size = hosting.fittingSize
    let anchor = buttonWindow.convertToScreen(button.convert(button.bounds, to: nil))
    let screen = (buttonWindow.screen ?? NSScreen.main)?.visibleFrame ?? .zero
    var x = anchor.midX - size.width / 2
    x = min(max(x, screen.minX + 8), screen.maxX - size.width - 8)
    panel.setFrame(NSRect(x: x, y: anchor.minY - size.height - 6, width: size.width, height: size.height), display: true)
  }

  func closePanel() { panel?.orderOut(nil) }

  func windowDidResignKey(_ notification: Notification) {
    closePanel()
    closedAt = Date()
  }

  func openDashboard() {
    guard let settings, let url = URL(string: "http://127.0.0.1:\(settings.port)/") else { return }
    reachable(url) { [weak self] up in
      guard let self else { return }
      if up { NSWorkspace.shared.open(url); return }
      if self.server?.isRunning != true {
        self.server = self.node([settings.repo + "/serve-local.mjs", "--with-parent"]) { [weak self] finished in
          if self?.server === finished { self?.server = nil }
        }
      }
      DispatchQueue.main.asyncAfter(deadline: .now() + 1) { NSWorkspace.shared.open(url) }
    }
  }

  func reachable(_ url: URL, done: @escaping (Bool) -> Void) {
    var request = URLRequest(url: url)
    request.httpMethod = "HEAD"
    request.timeoutInterval = 1
    URLSession.shared.dataTask(with: request) { _, response, _ in
      let up = (response as? HTTPURLResponse)?.statusCode == 200
      DispatchQueue.main.async { done(up) }
    }.resume()
  }
}

extension ISO8601DateFormatter {
  static let withFractions: ISO8601DateFormatter = {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return formatter
  }()
}

// `Observatory --render glance.json|combined.json out.png light|dark [now-iso] [--sign-in sign-in.json] [--signing-in] [--text-scale n]`
// draws the panel to a PNG without a menu bar, for checking the layout and for documentation screenshots.
@MainActor func render(_ arguments: [String]) -> Int32 {
  guard arguments.count >= 4, let data = FileManager.default.contents(atPath: arguments[1]),
        let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
    FileHandle.standardError.write("usage: --render glance.json out.png light|dark [now]\n".data(using: .utf8)!)
    return 2
  }
  let now = arguments.count > 4 ? PanelState.date(arguments[4]) ?? Date() : Date()
  let model = PanelModel()
  model.state = Glance.state(glance: json, combined: { json }, now: now) ?? PanelState(notice: .collecting)
  let all = CommandLine.arguments
  let status = all.firstIndex(of: "--sign-in").flatMap { $0 + 1 < all.count ? Glance.json(URL(fileURLWithPath: all[$0 + 1])) : nil }
  model.state.applySignIn(status, running: all.contains("--signing-in"))
  let scheme: ColorScheme = arguments[3] == "dark" ? .dark : .light
  let renderer = ImageRenderer(content: PanelView(model: model, opaque: true).environment(\.colorScheme, scheme).environment(\.panelTextScale, textScale(all)))
  renderer.scale = 2
  guard let image = renderer.nsImage, let tiff = image.tiffRepresentation,
        let png = NSBitmapImageRep(data: tiff)?.representation(using: .png, properties: [:]) else { return 1 }
  do { try png.write(to: URL(fileURLWithPath: arguments[2])) } catch { return 1 }
  return 0
}

// `--text-scale 1.4` draws the panel's text that much larger, for checking that it still fits.
func textScale(_ all: [String]) -> CGFloat {
  guard let at = all.firstIndex(of: "--text-scale"), at + 1 < all.count, let value = Double(all[at + 1]), value >= 0.5, value <= 3 else { return 1 }
  return CGFloat(value)
}

// `Observatory --layout glance.json out.json [now-iso] [--text-scale n]` lays the panel out in a window that is never
// shown and writes where each named part landed, as JSON: {"width", "height", "frames": {name: [x, y, width, height]}}.
// test/panel-layout.test.mjs reads it to check that no two parts of a row overlap and nothing leaves the panel.
@MainActor func layout(_ arguments: [String]) -> Int32 {
  guard arguments.count >= 3, let data = FileManager.default.contents(atPath: arguments[1]),
        let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
    FileHandle.standardError.write("usage: --layout glance.json out.json [now] [--text-scale n]\n".data(using: .utf8)!)
    return 2
  }
  let now = arguments.count > 3 ? PanelState.date(arguments[3]) ?? Date() : Date()
  let model = PanelModel()
  model.state = Glance.state(glance: json, combined: { json }, now: now) ?? PanelState(notice: .collecting)
  var frames: [String: CGRect] = [:]
  let view = PanelView(model: model, opaque: true).environment(\.panelTextScale, textScale(CommandLine.arguments))
    .onPreferenceChange(PanelFrames.self) { frames = $0 }
  let host = NSHostingView(rootView: view)
  let size = host.fittingSize
  host.frame = NSRect(origin: .zero, size: size)
  let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
  window.contentView = host
  host.layoutSubtreeIfNeeded()
  for _ in 0..<5 { RunLoop.main.run(until: Date().addingTimeInterval(0.05)); host.layoutSubtreeIfNeeded() }
  let out: [String: Any] = ["width": size.width, "height": size.height,
                            "frames": frames.mapValues { [$0.minX, $0.minY, $0.width, $0.height] }]
  guard let text = try? JSONSerialization.data(withJSONObject: out, options: [.sortedKeys]) else { return 1 }
  do { try text.write(to: URL(fileURLWithPath: arguments[2])) } catch { return 1 }
  return 0
}

// `Observatory --render-icon glance.json out.png [now-iso]` draws the menu bar item for that glance.json at 2x: the
// template image on a light and a dark bar (tinted the way the system tints it), then the accent variant on each.
@MainActor func renderIcon(_ arguments: [String]) -> Int32 {
  guard arguments.count >= 3, let data = FileManager.default.contents(atPath: arguments[1]),
        let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
    FileHandle.standardError.write("usage: --render-icon glance.json out.png [now]\n".data(using: .utf8)!)
    return 2
  }
  let now = arguments.count > 3 ? PanelState.date(arguments[3]) ?? Date() : Date()
  let state = Glance.state(glance: json, combined: { json }, now: now) ?? PanelState(notice: .collecting)
  let icon = state.shownIcon
  let bars: [(accent: Bool, dark: Bool)] = [(false, false), (false, true), (true, false), (true, true)]
  let images = bars.map { Dial.menuBar(state: icon.state, fraction: icon.fraction, elapsed: state.shownElapsed, text: icon.text, accent: $0.accent) }
  let cell = NSSize(width: (images.map(\.size.width).max() ?? 18) + 16, height: 26)
  let scale = 2
  guard let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(cell.width) * scale, pixelsHigh: Int(cell.height) * 4 * scale,
                                   bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
                                   bytesPerRow: 0, bitsPerPixel: 0) else { return 1 }
  rep.size = NSSize(width: cell.width, height: cell.height * 4)
  NSGraphicsContext.saveGraphicsState()
  NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
  for (index, bar) in bars.enumerated() {
    let row = NSRect(x: 0, y: CGFloat(3 - index) * cell.height, width: cell.width, height: cell.height)
    (bar.dark ? NSColor(white: 0.12, alpha: 1) : NSColor(white: 0.93, alpha: 1)).setFill()
    row.fill()
    let image = images[index], box = NSRect(x: 8, y: row.minY + 4, width: image.size.width, height: image.size.height)
    NSAppearance(named: bar.dark ? .darkAqua : .aqua)!.performAsCurrentDrawingAppearance {
      if image.isTemplate {
        // The system draws a template image in the bar's text color, keeping its alpha.
        let tinted = NSImage(size: image.size, flipped: false) { rect in
          image.draw(in: rect)
          (bar.dark ? NSColor.white : NSColor.black).set()
          rect.fill(using: .sourceAtop)
          return true
        }
        tinted.draw(in: box)
      } else {
        image.draw(in: box)
      }
    }
  }
  NSGraphicsContext.restoreGraphicsState()
  guard let png = rep.representation(using: .png, properties: [:]) else { return 1 }
  do { try png.write(to: URL(fileURLWithPath: arguments[2])) } catch { return 1 }
  return 0
}

// `Observatory --app-icons folder` writes full-<side>-<theme>.png (the full tile, for the Windows .ico) and
// mac-<points>@<scale>x-<theme>.png (the macOS icon). scripts/make-icons.mjs packs them into glance/icons (`npm run icons`).
@MainActor func appIcons(_ arguments: [String]) -> Int32 {
  guard arguments.count >= 2 else { return 2 }
  let folder = URL(fileURLWithPath: arguments[1])
  func write(_ name: String, _ pixels: Int, _ draw: () -> Void) -> Bool {
    guard let png = Mark.png(pixels: pixels, draw: draw) else { return false }
    return (try? png.write(to: folder.appendingPathComponent(name))) != nil
  }
  for light in [false, true] {
    let theme = light ? "light" : "dark"
    for side in [16, 24, 32, 48, 64, 128, 256] {
      let g = Mark.app(CGFloat(side))
      guard write("full-\(side)-\(theme).png", side, { Mark.drawApp(canvas: CGFloat(side), inset: 0, base: g.m, scale: 1, offset: g.o, light: light) }) else { return 1 }
    }
    for points in [16, 32, 128, 256, 512] {
      for scale in [1, 2] {
        let g = Mark.macIcon(points: CGFloat(points), scale: CGFloat(scale))
        guard write("mac-\(points)@\(scale)x-\(theme).png", points * scale, {
          Mark.drawApp(canvas: CGFloat(points * scale), inset: g.inset, base: g.base, scale: CGFloat(scale), offset: g.o, light: light)
        }) else { return 1 }
      }
    }
  }
  return 0
}

let arguments = CommandLine.arguments
if let flag = arguments.firstIndex(of: "--render-icon") {
  exit(MainActor.assumeIsolated { renderIcon(Array(arguments[flag...])) })
}
if let flag = arguments.firstIndex(of: "--app-icons") {
  exit(MainActor.assumeIsolated { appIcons(Array(arguments[flag...])) })
}
if let flag = arguments.firstIndex(of: "--layout") {
  exit(MainActor.assumeIsolated { layout(Array(arguments[flag...])) })
}
if let flag = arguments.firstIndex(of: "--render") {
  exit(MainActor.assumeIsolated { render(Array(arguments[flag...])) })
}
let app = NSApplication.shared
let delegate = Glance()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
