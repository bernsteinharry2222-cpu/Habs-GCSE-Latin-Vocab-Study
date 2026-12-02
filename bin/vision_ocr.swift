import Foundation
import Vision
import AppKit
import CoreImage
import PDFKit

struct TextPiece {
    let text: String
    let x: CGFloat
    let y: CGFloat // top-down normalized (0 = top, 1 = bottom)
    let height: CGFloat
}

func loadCustomLatinWords(from jsonPath: String?) -> [String] {
    guard let path = jsonPath,
          let data = try? Data(contentsOf: URL(fileURLWithPath: path)),
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let words = obj["words"] as? [[String: Any]] else {
        return []
    }
    var vocab = Set<String>()
    for w in words {
        for key in ["latin", "grammar"] {
            if let s = w[key] as? String {
                let parts = s.components(separatedBy: CharacterSet.letters.inverted)
                for p in parts where p.count >= 2 {
                    vocab.insert(p)
                    vocab.insert(p.lowercased())
                }
            }
        }
    }
    return Array(vocab)
}

func groupLinesByRow(_ pieces: [TextPiece]) -> [String] {
    guard !pieces.isEmpty else { return [] }
    let sorted = pieces.sorted { a, b in
        if abs(a.y - b.y) < max(a.height, b.height) * 0.55 {
            return a.x < b.x
        }
        return a.y < b.y
    }

    var rows: [[TextPiece]] = []
    for p in sorted {
        if var lastRow = rows.last,
           let anchor = lastRow.first,
           abs(p.y - anchor.y) < max(p.height, anchor.height) * 0.65 {
            lastRow.append(p)
            rows[rows.count - 1] = lastRow
        } else {
            rows.append([p])
        }
    }

    return rows.map { row in
        row.sorted { $0.x < $1.x }
            .map { $0.text }
            .joined(separator: "\t")
    }
}

func runVisionOnCGImage(_ cgImage: CGImage, customWords: [String]) -> [String] {
    var pieces: [TextPiece] = []
    let request = VNRecognizeTextRequest { req, _ in
        guard let obs = req.results as? [VNRecognizedTextObservation] else { return }
        for o in obs {
            if let top = o.topCandidates(1).first {
                let box = o.boundingBox
                let topDownY = 1.0 - (box.origin.y + box.size.height * 0.5)
                pieces.append(TextPiece(text: top.string, x: box.origin.x, y: topDownY, height: max(box.size.height, 0.015)))
            }
        }
    }
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = false
    request.recognitionLanguages = ["en-GB", "en-US"]
    if !customWords.isEmpty {
        request.customWords = customWords
    }
    request.minimumTextHeight = 0.008

    let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
    do {
        try handler.perform([request])
    } catch {
        request.recognitionLevel = .fast
        let fbHandler = VNImageRequestHandler(cgImage: cgImage, options: [:])
        try? fbHandler.perform([request])
    }
    return groupLinesByRow(pieces)
}

func buildEnhancedCGImage(from ciInput: CIImage) -> CGImage? {
    let ctx = CIContext(options: nil)
    var img = ciInput

    // Upscale low-res screenshots/photos so small text reads clearly
    let w = img.extent.width
    if w > 0 && w < 1800 {
        let scale = min(2.6, 1800.0 / w)
        img = img.transformed(by: CGAffineTransform(scaleX: scale, y: scale))
    }

    // Desaturate and boost contrast + sharpen slightly for paper/worksheet clarity
    if let colorControls = CIFilter(name: "CIColorControls") {
        colorControls.setValue(img, forKey: kCIInputImageKey)
        colorControls.setValue(0.0, forKey: kCIInputSaturationKey)
        colorControls.setValue(1.32, forKey: kCIInputContrastKey)
        colorControls.setValue(0.03, forKey: kCIInputBrightnessKey)
        if let out = colorControls.outputImage { img = out }
    }
    if let unsharp = CIFilter(name: "CIUnsharpMask") {
        unsharp.setValue(img, forKey: kCIInputImageKey)
        unsharp.setValue(1.4, forKey: kCIInputRadiusKey)
        unsharp.setValue(0.55, forKey: kCIInputIntensityKey)
        if let out = unsharp.outputImage { img = out }
    }

    return ctx.createCGImage(img, from: img.extent)
}

guard CommandLine.arguments.count > 1 else {
    fputs("Usage: vision_ocr <file_path> [vocab_json_path]\n", stderr)
    exit(1)
}

let filePath = CommandLine.arguments[1]
let vocabJsonPath = CommandLine.arguments.count > 2 ? CommandLine.arguments[2] : nil
let customWords = loadCustomLatinWords(from: vocabJsonPath)
let url = URL(fileURLWithPath: filePath)
let ext = url.pathExtension.lowercased()

var allLines: [String] = []
var seenLines = Set<String>()

func appendUnique(_ lines: [String]) {
    for ln in lines {
        let trimmed = ln.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty && !seenLines.contains(trimmed) {
            seenLines.insert(trimmed)
            allLines.append(trimmed)
        }
    }
}

if ext == "pdf", let pdf = PDFDocument(url: url) {
    let pageCount = min(pdf.pageCount, 25)
    for i in 0..<pageCount {
        if let page = pdf.page(at: i) {
            if let text = page.string, text.trimmingCharacters(in: .whitespacesAndNewlines).count > 12 {
                appendUnique(text.components(separatedBy: .newlines))
            } else {
                let bounds = page.bounds(for: .mediaBox)
                let size = NSSize(width: bounds.width * 2.4, height: bounds.height * 2.4)
                let img = page.thumbnail(of: size, for: .mediaBox)
                if let cg = img.cgImage(forProposedRect: nil, context: nil, hints: nil) {
                    appendUnique(runVisionOnCGImage(cg, customWords: customWords))
                }
            }
        }
    }
} else if let ciRaw = CIImage(contentsOf: url, options: [.applyOrientationProperty: true]) {
    let ctx = CIContext(options: nil)
    // Pass 1: Properly oriented original image
    if let cgOrig = ctx.createCGImage(ciRaw, from: ciRaw.extent) {
        appendUnique(runVisionOnCGImage(cgOrig, customWords: customWords))
    }
    // Pass 2: Upscaled high-contrast grayscale sharpened pass (recovers faint/blurry words!)
    if let cgEnhanced = buildEnhancedCGImage(from: ciRaw) {
        appendUnique(runVisionOnCGImage(cgEnhanced, customWords: customWords))
    }
} else if let nsImg = NSImage(contentsOf: url),
          let cg = nsImg.cgImage(forProposedRect: nil, context: nil, hints: nil) {
    appendUnique(runVisionOnCGImage(cg, customWords: customWords))
} else {
    fputs("Could not decode image or PDF.\n", stderr)
    exit(2)
}

print(allLines.joined(separator: "\n"))
