import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

// Renders the Nerve app icon: the six-node signal mark in orange on a deep
// navy plate. 1024x1024, RGB without an alpha channel (App Store requirement).
let size = 1024
let colorSpace = CGColorSpaceCreateDeviceRGB()
let bitmapInfo = CGImageAlphaInfo.noneSkipLast.rawValue
guard let context = CGContext(
    data: nil,
    width: size,
    height: size,
    bitsPerComponent: 8,
    bytesPerRow: 0,
    space: colorSpace,
    bitmapInfo: bitmapInfo
) else {
    fatalError("Could not create bitmap context")
}

let bounds = CGRect(x: 0, y: 0, width: size, height: size)
context.setFillColor(CGColor(red: 0.043, green: 0.063, blue: 0.125, alpha: 1))
context.fill(bounds)

// Soft orange glow behind the mark.
let glowColors = [
    CGColor(red: 1.0, green: 0.55, blue: 0.2, alpha: 0.32),
    CGColor(red: 1.0, green: 0.55, blue: 0.2, alpha: 0.0),
] as CFArray
if let glow = CGGradient(colorsSpace: colorSpace, colors: glowColors, locations: [0, 1]) {
    context.drawRadialGradient(
        glow,
        startCenter: CGPoint(x: 512, y: 512),
        startRadius: 10,
        endCenter: CGPoint(x: 512, y: 512),
        endRadius: 470,
        options: [.drawsAfterEndLocation]
    )
}

let center = CGPoint(x: 512, y: 512)
let radius: CGFloat = 330
let orange = CGColor(red: 1.0, green: 0.549, blue: 0.196, alpha: 1)
let cream = CGColor(red: 1.0, green: 0.863, blue: 0.706, alpha: 1)

func node(_ index: Int) -> CGPoint {
    let angle = CGFloat(index) * .pi / 3 - .pi / 2
    return CGPoint(x: center.x + cos(angle) * radius, y: center.y + sin(angle) * radius)
}

// Thin hexagon between the outer nodes.
context.setStrokeColor(orange.copy(alpha: 0.55) ?? orange)
context.setLineWidth(10)
context.beginPath()
for index in 0..<6 {
    let point = node(index)
    if index == 0 { context.move(to: point) } else { context.addLine(to: point) }
}
context.closePath()
context.strokePath()

// Spokes from the hub to each node.
context.setStrokeColor(orange)
context.setLineWidth(30)
context.setLineCap(.round)
context.beginPath()
for index in 0..<6 {
    context.move(to: center)
    context.addLine(to: node(index))
}
context.strokePath()

// Hub.
context.setFillColor(orange)
context.fillEllipse(in: CGRect(x: center.x - 118, y: center.y - 118, width: 236, height: 236))
context.setFillColor(cream)
context.fillEllipse(in: CGRect(x: center.x - 52, y: center.y - 52, width: 104, height: 104))

// Outer nodes.
for index in 0..<6 {
    let point = node(index)
    context.setFillColor(orange)
    context.fillEllipse(in: CGRect(x: point.x - 68, y: point.y - 68, width: 136, height: 136))
    context.setFillColor(cream)
    context.fillEllipse(in: CGRect(x: point.x - 30, y: point.y - 30, width: 60, height: 60))
}

guard let image = context.makeImage() else {
    fatalError("Could not create image")
}
let url = URL(fileURLWithPath: CommandLine.arguments[1])
guard let destination = CGImageDestinationCreateWithURL(url as CFURL, UTType.png.identifier as CFString, 1, nil) else {
    fatalError("Could not create PNG destination")
}
CGImageDestinationAddImage(destination, image, [
    kCGImagePropertyHasAlpha: false,
    kCGImageDestinationLossyCompressionQuality: 1.0,
] as CFDictionary)
guard CGImageDestinationFinalize(destination) else {
    fatalError("Could not write PNG")
}
print("Wrote \(url.path)")
