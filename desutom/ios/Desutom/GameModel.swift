import Foundation
import Observation

struct StackedWord: Identifiable {
    let id = UUID()
    let letters: Guess
}

/// State of the current game.
@MainActor @Observable
final class GameModel {
    /// Content of the input field.
    var draft = ""
    /// Letters of the word being typed, with their colors.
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

    /// Normalizes the input and resets the colors when the word changes:
    /// first letter red, the others blue.
    func draftChanged() {
        let word = WordEngine.normalize(draft)
        if word != draft { draft = word }
        guard word != String(current.map(\.character)) else { return }
        current = word.enumerated().map { index, character in
            Letter(character: character, color: index == 0 ? .red : .blue)
        }
    }

    func cycleColor(at index: Int) {
        guard current.indices.contains(index) else { return }
        current[index].color = current[index].color.next
    }

    func addWord() {
        guard !current.isEmpty else { return }
        stack.append(StackedWord(letters: current))
        clearInput()
        update()
    }

    func remove(_ id: StackedWord.ID) {
        stack.removeAll { $0.id == id }
        update()
    }

    func newGame() {
        stack = []
        clearInput()
        update()
    }

    private func clearInput() {
        draft = ""
        current = []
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
