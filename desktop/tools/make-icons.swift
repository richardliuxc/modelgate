import Cocoa

// 生成两个图标：
//   app  —— 1024×1024 应用图标（透明底 + 琥珀圆角方块 + 石墨色 M，符合 macOS 图标网格）
//   tray —— 44×44 菜单栏模板图标（透明底 + 纯黑 M，系统会自动按明暗主题反色）
//
// 用法：swift make-icons.swift app /tmp/icon.png
//       swift make-icons.swift tray /tmp/tray.png

func canvas(_ size: CGFloat) -> (NSBitmapImageRep, NSGraphicsContext) {
    guard let rep = NSBitmapImageRep(
        bitmapDataPlanes: nil,
        pixelsWide: Int(size),
        pixelsHigh: Int(size),
        bitsPerSample: 8,
        samplesPerPixel: 4,
        hasAlpha: true,
        isPlanar: false,
        colorSpaceName: .deviceRGB,
        bytesPerRow: 0,
        bitsPerPixel: 0
    ) else { exit(1) }
    rep.size = NSSize(width: size, height: size)
    guard let ctx = NSGraphicsContext(bitmapImageRep: rep) else { exit(1) }
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = ctx
    ctx.cgContext.clear(CGRect(x: 0, y: 0, width: size, height: size))
    ctx.cgContext.setShouldAntialias(true)
    return (rep, ctx)
}

func write(_ rep: NSBitmapImageRep, _ path: String) {
    NSGraphicsContext.restoreGraphicsState()
    guard let png = rep.representation(using: .png, properties: [:]) else { exit(1) }
    try? png.write(to: URL(fileURLWithPath: path))
    print("wrote \(path)")
}

/// 正立的 M：左竖 → 中间下凹 → 右竖（y 轴向上）
func drawGlyph(width: CGFloat, in rect: NSRect, color: NSColor) {
    let path = NSBezierPath()
    path.lineWidth = width
    path.lineCapStyle = .round
    path.lineJoinStyle = .round
    let left = rect.minX
    let right = rect.maxX
    let bottom = rect.minY
    let top = rect.maxY
    let midX = rect.midX
    let notch = rect.minY + rect.height * 0.36
    path.move(to: NSPoint(x: left, y: bottom))
    path.line(to: NSPoint(x: left, y: top))
    path.line(to: NSPoint(x: midX, y: notch))
    path.line(to: NSPoint(x: right, y: top))
    path.line(to: NSPoint(x: right, y: bottom))
    color.setStroke()
    path.stroke()
}

let mode = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "app"
let out = CommandLine.arguments.count > 2 ? CommandLine.arguments[2] : "icon.png"

if mode == "tray" {
    let size: CGFloat = 44
    let (rep, _) = canvas(size)
    // 菜单栏图标实际显示约 18pt，字形留 2pt 内边距
    drawGlyph(width: 5.4, in: NSRect(x: 9, y: 12, width: 26, height: 20), color: .black)
    write(rep, out)
} else {
    let size: CGFloat = 1024
    let (rep, _) = canvas(size)
    let inset: CGFloat = 96
    let content = NSRect(x: inset, y: inset, width: size - inset * 2, height: size - inset * 2)
    let radius: CGFloat = 186

    let ctx = NSGraphicsContext.current!.cgContext
    ctx.saveGState()
    ctx.setShadow(offset: CGSize(width: 0, height: -10), blur: 26, color: NSColor(white: 0, alpha: 0.28).cgColor)
    let shape = NSBezierPath(roundedRect: content, xRadius: radius, yRadius: radius)
    NSColor(calibratedRed: 0.73, green: 0.47, blue: 0.14, alpha: 1).setFill()
    shape.fill()
    ctx.restoreGState()

    let gradient = NSGradient(colorsAndLocations:
        (NSColor(calibratedRed: 1.00, green: 0.83, blue: 0.49, alpha: 1), 0.0),
        (NSColor(calibratedRed: 0.949, green: 0.663, blue: 0.231, alpha: 1), 0.48),
        (NSColor(calibratedRed: 0.788, green: 0.514, blue: 0.157, alpha: 1), 1.0)
    )!
    gradient.draw(in: shape, angle: -72)

    ctx.saveGState()
    shape.addClip()
    NSGradient(colors: [NSColor(white: 1, alpha: 0.34), NSColor(white: 1, alpha: 0.0)])!.draw(
        from: NSPoint(x: content.minX, y: content.maxY),
        to: NSPoint(x: content.minX, y: content.midY),
        options: []
    )
    ctx.restoreGState()

    let stroke = NSBezierPath(roundedRect: content.insetBy(dx: 1.5, dy: 1.5), xRadius: radius - 1.5, yRadius: radius - 1.5)
    stroke.lineWidth = 3
    NSColor(white: 1, alpha: 0.20).setStroke()
    stroke.stroke()

    drawGlyph(width: 78, in: NSRect(x: 318, y: 336, width: 388, height: 354),
              color: NSColor(calibratedRed: 0.13, green: 0.09, blue: 0.03, alpha: 1))
    write(rep, out)
}
