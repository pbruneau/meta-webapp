import CoreText
import SwiftUI

/// Colors and fonts of the reference game, sutom.nocle.fr (`public/jeu.css`).
enum Theme {
    static let background = Color(hex: 0x2B2B2B)
    static let wellPlaced = Color(hex: 0xE7002A)
    static let cell = Color(hex: 0x0077C7)
    static let misplaced = Color(hex: 0xFFBD00)
    static let absent = Color(hex: 0x707070)
    static let specialKey = Color(hex: 0x4B4B4B)
    /// Header icons and separator.
    static let chrome = Color(hex: 0xC8C8C8)
    /// Dots at the empty positions of the row being typed.
    static let hint = Color.white.opacity(0.65)

    static let fontName = "Roboto-Regular"
    static let monospacedFontName = "RobotoMono-Regular"

    /// Font of a fixed size, for elements with fixed dimensions.
    static func font(_ size: CGFloat) -> Font {
        .custom(fontName, fixedSize: size)
    }

    static func monospacedFont(_ size: CGFloat) -> Font {
        .custom(monospacedFontName, fixedSize: size)
    }

    /// Font following the text size chosen in the iOS settings.
    static func textFont(_ size: CGFloat) -> Font {
        .custom(fontName, size: size, relativeTo: .body)
    }

    static func registerFonts() {
        for name in [fontName, monospacedFontName] {
            guard let url = Bundle.main.url(forResource: name, withExtension: "ttf") else {
                assertionFailure("Missing font \(name)")
                continue
            }
            CTFontManagerRegisterFontsForURL(url as CFURL, .process, nil)
        }
    }
}

extension Color {
    init(hex: UInt32) {
        self.init(red: Double(hex >> 16 & 0xFF) / 255,
                  green: Double(hex >> 8 & 0xFF) / 255,
                  blue: Double(hex & 0xFF) / 255)
    }
}

extension LetterColor {
    /// French name, for accessibility labels.
    var name: String {
        switch self {
        case .blue: "bleu"
        case .red: "rouge"
        case .yellow: "jaune"
        }
    }
}
