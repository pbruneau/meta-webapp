import Foundation

/// Color of a letter, as given by the game.
enum LetterColor: String, Codable, Sendable {
    case blue
    case red
    case yellow = "#DAA520"

    /// Color obtained when a letter is tapped.
    var next: LetterColor {
        switch self {
        case .blue: .red
        case .red: .yellow
        case .yellow: .blue
        }
    }
}

struct Letter: Hashable, Sendable {
    let character: Character
    var color: LetterColor
}

typealias Guess = [Letter]

/// Word list ranked by `tools/build_lexicon.py`, best candidates first.
/// Filtering keeps the order of the list, so no ranking happens in the app.
struct WordEngine: Sendable {
    private struct Entry: Sendable {
        let word: String
        let bytes: [UInt8]
    }

    private let entries: [Int: [Entry]]  // grouped by length

    init(words: some Sequence<String>) {
        entries = Dictionary(grouping: words.lazy.map { Entry(word: $0, bytes: Array($0.utf8)) },
                             by: \.bytes.count)
    }

    static func bundled(lemmasOnly: Bool) -> WordEngine {
        let name = lemmasOnly ? "words-lemmas" : "words-all"
        guard let url = Bundle.main.url(forResource: name, withExtension: "txt"),
              let text = try? String(contentsOf: url, encoding: .utf8) else {
            fatalError("Missing resource \(name).txt")
        }
        return WordEngine(words: text.split(separator: "\n").map(String.init))
    }

    /// Words compatible with all guesses.
    func suggestions(for guesses: [Guess]) -> [String] {
        guard let length = guesses.first?.count,
              guesses.allSatisfy({ $0.count == length }) else { return [] }
        let rules = guesses.map(Rule.init)
        return (entries[length] ?? [])
            .filter { entry in rules.allSatisfy { $0.accepts(entry.bytes) } }
            .map(\.word)
    }

    /// Uppercase text without accents, to match the unaccented word list.
    static func normalize(_ text: String) -> String {
        text.uppercased()
            .replacingOccurrences(of: "Œ", with: "OE")
            .replacingOccurrences(of: "Æ", with: "AE")
            .replacingOccurrences(of: "’", with: "'")
            .folding(options: .diacriticInsensitive, locale: Locale(identifier: "fr_FR"))
    }
}

/// Constraints given by one guess. Counterpart of `transcode_word` and
/// `generate_suggestions` in `backend/app.py`.
private struct Rule {
    private let length: Int
    private var fixed: [(index: Int, letter: UInt8)] = []
    private var banned: [(index: Int, letter: UInt8)] = []
    private var counts: [(letter: UInt8, minimum: Int, maximum: Int)] = []

    init(_ guess: Guess) {
        length = guess.count
        var found: [UInt8: Int] = [:]  // red and yellow occurrences
        var exhausted: Set<UInt8> = []  // letters with a blue occurrence
        for (index, letter) in guess.enumerated() {
            // Words are stored in lowercase ASCII; 0 matches none of their letters
            let code = letter.character.lowercased().first?.asciiValue ?? 0
            found[code, default: 0] += letter.color == .blue ? 0 : 1
            switch letter.color {
            case .red:
                fixed.append((index, code))
            case .yellow:
                banned.append((index, code))
            case .blue:
                banned.append((index, code))
                exhausted.insert(code)
            }
        }
        counts = found.map { code, minimum in
            (code, minimum, exhausted.contains(code) ? minimum : Int.max)
        }
    }

    func accepts(_ word: [UInt8]) -> Bool {
        guard word.count == length else { return false }
        for (index, letter) in fixed where word[index] != letter { return false }
        for (index, letter) in banned where word[index] == letter { return false }
        for (letter, minimum, maximum) in counts {
            var count = 0
            for byte in word where byte == letter { count += 1 }
            if count < minimum || count > maximum { return false }
        }
        return true
    }
}
