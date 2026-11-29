import AppKit

/// The Spaceterm client's Dock and Cmd-Tab icon: the menu bar's moon and brace,
/// both "up", in colour on a night-sky tile.
///
/// The shapes come from `BarIcon` so the two icons cannot drift apart. Drawn
/// on Apple's 1024 icon grid (an 824 tile inset 100 on each side), since the
/// Dock shows a PNG as-is and does not mask it to a squircle itself.
///
/// `SpacetermBar --app-icon build/icon.png` regenerates the file the Electron
/// app loads in development (`app.dock.setIcon` in `src/client/main/index.ts`)
/// and electron-builder bakes into a packaged bundle.
enum AppIcon {

    private static let canvas: CGFloat = 1024
    private static let tileInset: CGFloat = 100
    private static let tileRadius: CGFloat = 185

    private static func rgb(_ hex: UInt32) -> NSColor {
        NSColor(srgbRed: CGFloat((hex >> 16) & 0xff) / 255,
                green: CGFloat((hex >> 8) & 0xff) / 255,
                blue: CGFloat(hex & 0xff) / 255, alpha: 1)
    }

    static func draw() {
        let tileRect = NSRect(x: tileInset, y: tileInset,
                              width: canvas - 2 * tileInset, height: canvas - 2 * tileInset)
        let tile = NSBezierPath(roundedRect: tileRect, xRadius: tileRadius, yRadius: tileRadius)

        // Drop shadow under the tile, as system icons have.
        NSGraphicsContext.saveGraphicsState()
        let shadow = NSShadow()
        shadow.shadowColor = NSColor.black.withAlphaComponent(0.35)
        shadow.shadowOffset = NSSize(width: 0, height: -10)
        shadow.shadowBlurRadius = 24
        shadow.set()
        rgb(0x0b0d24).setFill()
        tile.fill()
        NSGraphicsContext.restoreGraphicsState()

        // Night sky: indigo at the top deepening to near-black navy.
        NSGraphicsContext.saveGraphicsState()
        tile.addClip()
        NSGradient(colors: [rgb(0x3a2f8f), rgb(0x1c1b55), rgb(0x090b22)],
                   atLocations: [0, 0.5, 1], colorSpace: .sRGB)!
            .draw(in: tileRect, angle: -90)
        // A soft violet glow behind the moon.
        NSGradient(colors: [rgb(0x8b5cf6).withAlphaComponent(0.35), rgb(0x8b5cf6).withAlphaComponent(0)])!
            .draw(fromCenter: NSPoint(x: 446, y: 512), radius: 0,
                  toCenter: NSPoint(x: 446, y: 512), radius: 440, options: [])
        NSGraphicsContext.restoreGraphicsState()

        // The mark, centred on the tile at 33 px per design unit.
        let s: CGFloat = 33
        let d = BarIcon.design
        let t = NSAffineTransform()
        t.translateX(by: (canvas - d.width * s) / 2, yBy: (canvas - d.height * s) / 2)
        t.scale(by: s)

        let moon = BarIcon.crescent()
        moon.transform(using: t as AffineTransform)
        fill(moon, top: rgb(0xfff1a8), bottom: rgb(0xf59e0b), glow: rgb(0xfbbf24))

        let brace = BarIcon.boldBrace()
        brace.transform(using: t as AffineTransform)
        fill(brace, top: rgb(0x67e8f9), bottom: rgb(0x3b82f6), glow: rgb(0x22d3ee))
    }

    /// A vertical gradient fill with a coloured glow around the shape.
    private static func fill(_ path: NSBezierPath, top: NSColor, bottom: NSColor, glow: NSColor) {
        NSGraphicsContext.saveGraphicsState()
        let shadow = NSShadow()
        shadow.shadowColor = glow.withAlphaComponent(0.55)
        shadow.shadowOffset = .zero
        shadow.shadowBlurRadius = 40
        shadow.set()
        bottom.setFill()
        path.fill()
        NSGraphicsContext.restoreGraphicsState()

        NSGradient(starting: top, ending: bottom)!.draw(in: path, angle: -90)
    }

    static func writePNG(to url: URL) -> Bool {
        guard let rep = NSBitmapImageRep(
            bitmapDataPlanes: nil, pixelsWide: Int(canvas), pixelsHigh: Int(canvas),
            bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
            colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0
        ) else { return false }
        rep.size = NSSize(width: canvas, height: canvas)
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
        draw()
        NSGraphicsContext.restoreGraphicsState()
        guard let png = rep.representation(using: .png, properties: [:]) else { return false }
        try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        return (try? png.write(to: url)) != nil
    }
}
