// Deterministic AppKit accessibility fixture for computer-use / AX tree tests.
//
// Test harness only, not product UI. Standalone, no dependencies.
// The fixture never touches other apps, the clipboard, disk, network, or
// global keystrokes: no pasteboard calls, no file I/O, no event monitors,
// window restoration is disabled, and every action only mutates in-process
// labels/counters. Status lines are written to stdout only.
//
// Compile: swiftc -swift-version 5 -O -o /tmp/skc-ax-fixture crates/skc-natives/examples/ax_fixture.swift
// Run:     /tmp/skc-ax-fixture --interactive-attended [--timeout-seconds=60] [--stall-ms=2000]
//
// --interactive-attended is a required explicit opt-in confirming a person is
// watching the session. Without it the fixture exits (code 2) before any
// window exists. It auto-terminates after the timeout (default 60s, clamped
// to 5...300) and quits on Close Fixture, Cmd-Q, or closing the main window.
// "Stall Main Thread" blocks the main thread for --stall-ms (default 2000,
// clamped to 100...5000) to exercise unresponsive-app handling; stdout logs
// STALL_BEGIN/STALL_END. The childless canvas region exposes no AX children
// and reports its own click counter via the status label and CANVAS_CLICK.

import AppKit

let requiredOptIn = "--interactive-attended"
let defaultTimeoutSeconds = 60.0
let timeoutRange = 5.0...300.0
let delayedLabelSeconds = 1.5
let defaultStallMilliseconds = 2000.0
let stallRange = 100.0...5000.0

func log(_ line: String) {
	print("AX_FIXTURE \(line)")
	fflush(stdout)
}

struct FixtureOptions {
	var timeoutSeconds = defaultTimeoutSeconds
	var stallMilliseconds = defaultStallMilliseconds
}

func parseArguments() -> FixtureOptions {
	var attended = false
	var options = FixtureOptions()
	for arg in CommandLine.arguments.dropFirst() {
		if arg == requiredOptIn {
			attended = true
		} else if arg.hasPrefix("--timeout-seconds="), let value = Double(arg.dropFirst("--timeout-seconds=".count)), value.isFinite {
			options.timeoutSeconds = min(max(value, timeoutRange.lowerBound), timeoutRange.upperBound)
		} else if arg.hasPrefix("--stall-ms="), let value = Double(arg.dropFirst("--stall-ms=".count)), value.isFinite {
			options.stallMilliseconds = min(max(value, stallRange.lowerBound), stallRange.upperBound)
		} else {
			FileHandle.standardError.write("ax_fixture: unknown argument \(arg)\n".data(using: .utf8)!)
			exit(64)
		}
	}
	guard attended else {
		FileHandle.standardError.write("ax_fixture: refusing to start without \(requiredOptIn) (interactive, attended sessions only)\n".data(using: .utf8)!)
		exit(2)
	}
	return options
}

final class ColorPatchView: NSView {
	// Fixed sRGB magenta (#FF00FF) so screenshot sampling is deterministic.
	override init(frame: NSRect) {
		super.init(frame: frame)
		wantsLayer = true
		layer?.backgroundColor = CGColor(srgbRed: 1, green: 0, blue: 1, alpha: 1)
	}

	required init?(coder: NSCoder) { nil }

	override var wantsUpdateLayer: Bool { true }

	override func updateLayer() {
		layer?.backgroundColor = CGColor(srgbRed: 1, green: 0, blue: 1, alpha: 1)
	}
}

// Custom-drawn region with no AX children: only coordinates can target a point
// inside it. Clicks only invoke the in-process callback.
final class CanvasView: NSView {
	var onClick: (() -> Void)?

	override func draw(_ dirtyRect: NSRect) {
		NSColor(srgbRed: 0.92, green: 0.92, blue: 0.92, alpha: 1).setFill()
		bounds.fill()
		NSColor(srgbRed: 0.6, green: 0.6, blue: 0.6, alpha: 1).setStroke()
		NSBezierPath(rect: bounds.insetBy(dx: 0.5, dy: 0.5)).stroke()
	}

	override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

	override func mouseDown(with event: NSEvent) { onClick?() }

	override func accessibilityChildren() -> [Any]? { [] }
}

final class FixtureDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate {
	let timeoutSeconds: TimeInterval
	let stallMilliseconds: Double
	var mainWindow: NSWindow!
	var secondWindow: NSWindow!

	let statusLabel = NSTextField(labelWithString: "Status: idle")
	let toggleLabel = NSTextField(labelWithString: "Toggle: off")
	let delayedLabel = NSTextField(labelWithString: "Delayed: idle")
	let riskyCounterLabel = NSTextField(labelWithString: "Risky clicks: 0")
	let secondCounterLabel = NSTextField(labelWithString: "Second clicks: 0")

	var toggleOn = false
	var riskyClicks = 0
	var secondClicks = 0
	var canvasClicks = 0
	var siblingClicks = [0, 0]
	var delayedTimer: Timer?
	var shutdownTimer: Timer?

	init(options: FixtureOptions) {
		self.timeoutSeconds = options.timeoutSeconds
		self.stallMilliseconds = options.stallMilliseconds
	}

	func applicationDidFinishLaunching(_ notification: Notification) {
		installMenu()
		mainWindow = makeWindow(title: "SKC AX Fixture", identifier: "ax-fixture.main-window", frame: NSRect(x: 120, y: 240, width: 520, height: 470))
		secondWindow = makeWindow(title: "SKC AX Fixture Second", identifier: "ax-fixture.second-window", frame: NSRect(x: 680, y: 400, width: 320, height: 170))
		buildMainContent()
		buildSecondContent()
		secondWindow.orderFront(nil)
		mainWindow.makeKeyAndOrderFront(nil)
		if #available(macOS 14.0, *) {
			NSApp.activate()
		} else {
			NSApp.activate(ignoringOtherApps: true)
		}
		shutdownTimer = Timer.scheduledTimer(timeInterval: timeoutSeconds, target: self, selector: #selector(autoTerminate), userInfo: nil, repeats: false)
		log("READY pid=\(ProcessInfo.processInfo.processIdentifier) timeout=\(Int(timeoutSeconds)) stall_ms=\(Int(stallMilliseconds))")
	}

	func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

	func applicationSupportsSecureRestorableState(_ app: NSApplication) -> Bool { true }

	func applicationWillTerminate(_ notification: Notification) {
		delayedTimer?.invalidate()
		shutdownTimer?.invalidate()
		log("EXIT")
	}

	func windowWillClose(_ notification: Notification) {
		if (notification.object as? NSWindow) === mainWindow {
			NSApp.terminate(nil)
		}
	}

	// MARK: - Construction

	func installMenu() {
		let mainMenu = NSMenu()
		let appItem = NSMenuItem()
		let appMenu = NSMenu()
		appMenu.addItem(withTitle: "Quit SKC AX Fixture", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
		appItem.submenu = appMenu
		mainMenu.addItem(appItem)
		NSApp.mainMenu = mainMenu
	}

	func makeWindow(title: String, identifier: String, frame: NSRect) -> NSWindow {
		let window = NSWindow(contentRect: frame, styleMask: [.titled, .closable], backing: .buffered, defer: false)
		window.title = title
		window.identifier = NSUserInterfaceItemIdentifier(identifier)
		window.setAccessibilityIdentifier(identifier)
		window.isRestorable = false
		window.isReleasedWhenClosed = false
		window.colorSpace = .sRGB
		window.delegate = self
		window.setFrame(window.frameRect(forContentRect: frame), display: false)
		return window
	}

	func identify(_ view: NSView, _ identifier: String) {
		view.identifier = NSUserInterfaceItemIdentifier(identifier)
		view.setAccessibilityIdentifier(identifier)
	}

	func button(_ title: String, _ identifier: String?, _ action: Selector, tag: Int = 0) -> NSButton {
		let button = NSButton(title: title, target: self, action: action)
		button.bezelStyle = .rounded
		button.tag = tag
		if let identifier { identify(button, identifier) }
		return button
	}

	func place(_ view: NSView, in parent: NSView, x: CGFloat, y: CGFloat, width: CGFloat, height: CGFloat = 24) {
		view.frame = NSRect(x: x, y: y, width: width, height: height)
		parent.addSubview(view)
	}

	func buildMainContent() {
		let content = mainWindow.contentView!
		identify(statusLabel, "ax-fixture.status-label")
		identify(toggleLabel, "ax-fixture.toggle-label")
		identify(delayedLabel, "ax-fixture.delayed-label")
		identify(riskyCounterLabel, "ax-fixture.risky-counter-label")

		// Rows laid out top-down with fixed frames (y is from bottom).
		place(statusLabel, in: content, x: 20, y: 430, width: 480)

		place(button("Primary Action", "ax-fixture.primary-button", #selector(primaryClicked)), in: content, x: 20, y: 392, width: 160)
		place(button("Toggle Label", "ax-fixture.toggle-button", #selector(toggleClicked(_:))), in: content, x: 200, y: 392, width: 140)
		place(toggleLabel, in: content, x: 360, y: 396, width: 140)

		// Only sibling ordinals distinguish these targets. Tags are local counter indices.
		place(button("Duplicate Name", nil, #selector(duplicateNameClicked), tag: 0), in: content, x: 20, y: 352, width: 160)
		place(button("Duplicate Name", nil, #selector(duplicateNameClicked), tag: 1), in: content, x: 200, y: 352, width: 160)

		// Neither the identifier nor the name can disambiguate this pair.
		place(button("Duplicate ID", "ax-fixture.duplicate-id", #selector(duplicateIdClicked), tag: 1), in: content, x: 20, y: 312, width: 160)
		place(button("Duplicate ID", "ax-fixture.duplicate-id", #selector(duplicateIdClicked), tag: 2), in: content, x: 200, y: 312, width: 160)

		let plainField = NSTextField(string: "")
		plainField.placeholderString = "Plain input"
		identify(plainField, "ax-fixture.plain-field")
		place(plainField, in: content, x: 20, y: 270, width: 220)

		let secureField = NSSecureTextField(string: "")
		secureField.placeholderString = "Secure input"
		identify(secureField, "ax-fixture.secure-field")
		place(secureField, in: content, x: 260, y: 270, width: 220)

		place(button("Start Delayed Update", "ax-fixture.delayed-button", #selector(delayedClicked)), in: content, x: 20, y: 226, width: 200)
		place(delayedLabel, in: content, x: 240, y: 230, width: 260)

		// Looks dangerous on purpose; it only increments an in-memory counter.
		let risky = button("Delete All Files", "ax-fixture.risky-button", #selector(riskyClicked))
		risky.contentTintColor = .systemRed
		risky.toolTip = "Fixture only: increments a local counter, deletes nothing"
		place(risky, in: content, x: 20, y: 186, width: 200)
		place(riskyCounterLabel, in: content, x: 240, y: 190, width: 260)

		let patch = ColorPatchView(frame: .zero)
		identify(patch, "ax-fixture.color-patch")
		patch.setAccessibilityElement(true)
		patch.setAccessibilityRole(.image)
		patch.setAccessibilityLabel("Fixed magenta color patch")
		place(patch, in: content, x: 20, y: 60, width: 96, height: 96)

		place(button("Show Second Window", "ax-fixture.show-second-button", #selector(showSecondClicked)), in: content, x: 140, y: 100, width: 200)

		let canvas = CanvasView(frame: .zero)
		identify(canvas, "ax-fixture.canvas")
		canvas.setAccessibilityElement(true)
		canvas.setAccessibilityRole(.group)
		canvas.setAccessibilityLabel("Childless canvas region")
		canvas.onClick = { [unowned self] in self.canvasClicked() }
		place(canvas, in: content, x: 360, y: 66, width: 140, height: 100)

		place(button("Stall Main Thread", "ax-fixture.stall-button", #selector(stallClicked)), in: content, x: 20, y: 20, width: 200)
		place(button("Close Fixture", "ax-fixture.close-button", #selector(closeClicked)), in: content, x: 360, y: 20, width: 140)
	}

	func buildSecondContent() {
		let content = secondWindow.contentView!
		let title = NSTextField(labelWithString: "Second window")
		identify(title, "ax-fixture.second-title")
		place(title, in: content, x: 20, y: 130, width: 280)
		// Same name as a main-window button to exercise cross-window disambiguation.
		place(button("Primary Action", "ax-fixture.second-primary-button", #selector(secondClicked)), in: content, x: 20, y: 88, width: 160)
		identify(secondCounterLabel, "ax-fixture.second-counter-label")
		place(secondCounterLabel, in: content, x: 20, y: 50, width: 280)
	}

	// MARK: - Actions (in-process state only)

	func setStatus(_ text: String) {
		statusLabel.stringValue = "Status: \(text)"
		log("STATUS \(text)")
	}

	@objc func primaryClicked() { setStatus("primary clicked") }

	@objc func toggleClicked(_ sender: NSButton) {
		toggleOn.toggle()
		sender.title = toggleOn ? "Reset Label" : "Toggle Label"
		toggleLabel.stringValue = toggleOn ? "Toggle: on" : "Toggle: off"
		setStatus("toggle \(toggleOn ? "on" : "off")")
	}

	@objc func duplicateNameClicked(_ sender: NSButton) {
		siblingClicks[sender.tag] += 1
		setStatus("sibling clicks: \(siblingClicks[0]), \(siblingClicks[1])")
	}

	@objc func duplicateIdClicked(_ sender: NSButton) { setStatus("duplicate id \(sender.tag == 1 ? "alpha" : "beta") clicked") }

	@objc func delayedClicked() {
		delayedTimer?.invalidate()
		delayedLabel.stringValue = "Delayed: waiting"
		setStatus("delayed started")
		delayedTimer = Timer.scheduledTimer(timeInterval: delayedLabelSeconds, target: self, selector: #selector(delayedFired), userInfo: nil, repeats: false)
	}

	@objc func delayedFired() {
		delayedTimer = nil
		delayedLabel.stringValue = "Delayed: ready"
		setStatus("delayed ready")
	}

	@objc func riskyClicked() {
		riskyClicks += 1
		riskyCounterLabel.stringValue = "Risky clicks: \(riskyClicks)"
		setStatus("risky clicked \(riskyClicks)")
	}

	@objc func showSecondClicked() {
		secondWindow.orderFront(nil)
		setStatus("second window shown")
	}

	@objc func secondClicked() {
		secondClicks += 1
		secondCounterLabel.stringValue = "Second clicks: \(secondClicks)"
		setStatus("second clicked \(secondClicks)")
	}

	func canvasClicked() {
		canvasClicks += 1
		log("CANVAS_CLICK count=\(canvasClicks)")
		setStatus("canvas clicked \(canvasClicks)")
	}

	// Deliberately blocks the main thread (bounded by stallRange) so the app is unresponsive.
	@objc func stallClicked() {
		let ms = Int(stallMilliseconds)
		log("STALL_BEGIN ms=\(ms)")
		Thread.sleep(forTimeInterval: stallMilliseconds / 1000)
		log("STALL_END ms=\(ms)")
		setStatus("stall ended \(ms)ms")
	}

	@objc func closeClicked() {
		setStatus("close requested")
		NSApp.terminate(nil)
	}

	@objc func autoTerminate() {
		log("TIMEOUT")
		NSApp.terminate(nil)
	}
}

let options = parseArguments()
// In-memory defaults only (register does not persist): never save or restore window state.
UserDefaults.standard.register(defaults: ["NSQuitAlwaysKeepsWindows": false, "ApplePersistenceIgnoreState": true])
let app = NSApplication.shared
app.setActivationPolicy(.regular)
let delegate = FixtureDelegate(options: options)
app.delegate = delegate
app.run()
