// Local-only, window-scoped acceptance test for macOS 27. No monitoring
// outside the test view. No coordinates, identities or text are recorded.
import AppKit

@available(macOS 27.0, *)
final class Observer: NSGestureRecognizer {
    weak var label: NSTextField?
    var peak = 0
    // A direct event can contain just the changed touches. Retain active
    // identities only for this gesture, never record them or coordinates.
    private var contacts=Set<NSObject>()
    override func reset() {
        contacts.removeAll()
        super.reset()
    }
    private func show(_ event: NSEvent) {
        for touch in event.touches(matching: .any, in: view) where touch.type == .direct {
            guard let key = touch.identity as? NSObject else {continue}
            if touch.phase == .ended || touch.phase == .cancelled {
                contacts.remove(key)
            } else if touch.phase == .began {
                contacts.insert(key)
            }
        }
        let count = contacts.count
        if count > peak {
            peak = count
            print("direct-touch peak",peak)
            fflush(stdout)
        }
        label?.stringValue = "直接触点  \(count)     同时最多  \(peak)"
        if peak >= 2 { label?.textColor = .systemGreen }
    }
    override func touchesBegan(with event: NSEvent) { show(event) }
    override func touchesMoved(with event: NSEvent) { show(event) }
    override func touchesEnded(with event: NSEvent) {
        show(event)
        if contacts.isEmpty { state = .failed }
    }
    override func touchesCancelled(with event: NSEvent) { contacts.removeAll(); show(event); state = .failed }
}
final class ExitHandler:NSObject,NSWindowDelegate {
    @objc func pan(_ sender:NSPanGestureRecognizer) {
        if sender.state == .began {print("two-finger pan began");fflush(stdout)}
    }
    func windowWillClose(_ notification:Notification){ NSApp.terminate(nil) }
}
if #available(macOS 27.0, *) {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    let delegate = ExitHandler()
    let window=NSWindow(contentRect:NSRect(x:0,y:0,width:960,height:540),
                        styleMask:[.titled,.closable,.resizable],backing:.buffered,defer:false)
    window.delegate = delegate
    window.title="Mini NAS · 原生多点触摸验证"
    let view=window.contentView!
    let status=NSTextField(labelWithString:"直接触点  0     同时最多  0")
    let guide=NSTextField(labelWithString:"等待连接稳定后，用两根手指在窗口内同时按住并移动")
    for (text,y,size) in [(status,310.0,34.0),(guide,250.0,22.0)] {
        text.font=NSFont.systemFont(ofSize:size,weight:.medium)
        text.alignment = .center
        text.frame=NSRect(x:8,y:y,width:944,height:48)
        text.autoresizingMask=[.width,.minYMargin,.maxYMargin]
        view.addSubview(text)
    }
    let pan=NSPanGestureRecognizer(target:delegate,action:#selector(ExitHandler.pan(_:)))
    pan.allowedTouchTypes = .direct
    pan.minimumNumberOfTouches=2
    pan.maximumNumberOfTouches=2
    view.addGestureRecognizer(pan)
    let observer=Observer()
    observer.allowedTouchTypes = .direct
    observer.label=status
    view.addGestureRecognizer(observer)
    window.center()
    window.makeKeyAndOrderFront(nil)
    app.activate()
    DispatchQueue.main.asyncAfter(deadline:.now()+300){app.terminate(nil)}
    app.run()
}
