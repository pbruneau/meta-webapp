import Foundation
import Observation

struct StackedWord: Identifiable {
    let id = UUID()
    let letters: Guess
}

/// State of the current game.
@MainActor @Observable
final class GameModel {
    /// Longest word of the lists.
    static let maximumLength = 25
    /// Shortest word of the reference game, used before the length is known.
    static let minimumColumns = 6

    /// Letters of the row being typed, with their colors.
    private(set) var current: Guess = []
    private(set) var stack: [StackedWord] = []
    private(set) var suggestions: [String] = []
    var lemmasOnly = true {
        didSet { update() }
    }

    @ObservationIgnored private var engines: [Bool: WordEngine] = [:]
    @ObservationIgnored private let loadEngine: (Bool) -> WordEngine

    init(loadEngine: @escaping (_ lemmasOnly: Bool) -> WordEngine = WordEngine.bundled) {
        self.loadEngine = loadEngine
    }

    /// Length of the word to find, fixed by the first added word.
    var wordLength: Int? {
        stack.first?.letters.count
    }

    var columns: Int {
        wordLength ?? max(Self.minimumColumns, current.count)
    }

    /// Letters marked red in the added words, by position.
    var knownLetters: [Int: Character] {
        var known: [Int: Character] = [:]
        for word in stack {
            for (position, letter) in word.letters.enumerated() where letter.color == .red {
                known[position] = letter.character
            }
        }
        return known
    }

    /// Content of the row being typed, `nil` standing for an untyped position. When
    /// nothing is typed, the known letters are displayed, as in the reference game.
    var currentRow: [Letter?] {
        let letters: [Letter?]
        if current.isEmpty {
            let known = knownLetters
            letters = (0..<columns).map { position in
                known[position].map { Letter(character: $0, color: .blue) }
            }
        } else {
            letters = current
        }
        return letters + Array(repeating: nil, count: max(0, columns - letters.count))
    }

    /// Best color of each letter of the added words. Blue means absent.
    var keyStates: [Character: LetterColor] {
        var states: [Character: LetterColor] = [:]
        for letter in stack.flatMap(\.letters)
        where !letter.isBlank
            && states[letter.character].map({ $0.rank < letter.color.rank }) ?? true {
            states[letter.character] = letter.color
        }
        return states
    }

    var canAddWord: Bool {
        !current.isEmpty && (wordLength == nil || current.count == wordLength)
    }

    /// Adds a letter to the row being typed. The known first letter is inserted
    /// when the word is started with another one.
    func type(_ character: Character) {
        if current.isEmpty, let first = knownLetters[0], first != character {
            append(first)
        }
        append(character)
    }

    func deleteLast() {
        _ = current.popLast()
    }

    func cycleColor(at index: Int) {
        guard current.indices.contains(index), !current[index].isBlank else { return }
        current[index].color = current[index].color.next
    }

    func addWord() {
        guard canAddWord else { return }
        stack.append(StackedWord(letters: current))
        current = []
        update()
    }

    func remove(_ id: StackedWord.ID) {
        stack.removeAll { $0.id == id }
        update()
    }

    func newGame() {
        stack = []
        current = []
        update()
    }

    private func append(_ character: Character) {
        let position = current.count
        guard position < wordLength ?? Self.maximumLength else { return }
        // Red for a known letter, and for the first letter of a new game. Never red for a blank
        let isRed = character != Letter.blank
            && (knownLetters[position] == character || (position == 0 && stack.isEmpty))
        current.append(Letter(character: character, color: isRed ? .red : .blue))
    }

    private func update() {
        guard !stack.isEmpty else {
            suggestions = []
            return
        }
        let engine = engines[lemmasOnly] ?? loadEngine(lemmasOnly)
        engines[lemmasOnly] = engine
        suggestions = engine.suggestions(for: stack.map(\.letters))
    }
}

private extension LetterColor {
    var rank: Int {
        switch self {
        case .blue: 0
        case .yellow: 1
        case .red: 2
        }
    }
}
