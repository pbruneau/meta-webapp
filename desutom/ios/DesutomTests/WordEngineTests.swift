import Foundation
import Testing
import UIKit
@testable import Desutom

/// Game recorded from the backend by `tools/build_lexicon.py`.
private struct Fixture: Decodable {
    struct Word: Decodable {
        let word: String
        let colors: [LetterColor]

        var guess: Guess {
            zip(word, colors).map { Letter(character: $0, color: $1) }
        }
    }

    let canonical: Bool
    let stack: [Word]
    let expected: [String]
}

private final class BundleToken {}

private func guess(_ word: String, _ colors: [LetterColor]) -> Guess {
    zip(word, colors).map { Letter(character: $0, color: $1) }
}

struct WordEngineTests {
    @Test func matchesBackend() throws {
        let url = try #require(Bundle(for: BundleToken.self)
            .url(forResource: "fixtures", withExtension: "json"))
        let fixtures = try JSONDecoder().decode([Fixture].self, from: Data(contentsOf: url))
        try #require(!fixtures.isEmpty)

        let lemmas = WordEngine.bundled(lemmasOnly: true)
        let all = WordEngine.bundled(lemmasOnly: false)
        for (index, fixture) in fixtures.enumerated() {
            let engine = fixture.canonical ? lemmas : all
            let result = engine.suggestions(for: fixture.stack.map(\.guess))
            #expect(result == fixture.expected, "game \(index)")
        }
    }

    @Test(arguments: ["words-lemmas", "words-all"])
    func listsOnlyHoldWordsOfTheKeyboard(name: String) throws {
        let url = try #require(Bundle.main.url(forResource: name, withExtension: "txt"))
        let words = try String(contentsOf: url, encoding: .utf8).split(separator: "\n")
        try #require(!words.isEmpty)
        let others = words.filter { word in !word.allSatisfy { ("a"..."z").contains($0) } }
        #expect(others.isEmpty)
    }

    @Test func boundsOccurrencesOfBlueLetters() {
        let engine = WordEngine(words: ["ete", "eta"])
        // One E is confirmed and the second one is blue: exactly one E
        let result = engine.suggestions(for: [guess("EEZ", [.red, .blue, .blue])])
        #expect(result == ["eta"])
    }

    @Test func ignoresBlanks() {
        let engine = WordEngine(words: ["mer", "met", "mie", "sel", "mers"])
        let first = engine.suggestions(for: [guess("M..", [.red, .blue, .blue])])
        #expect(first == ["mer", "met", "mie"])
        // E elsewhere than in third position
        let misplaced = engine.suggestions(for: [guess("M.E", [.red, .blue, .yellow])])
        #expect(misplaced == ["mer", "met"])
    }

    @Test func mixedLengthsGiveNoResult() {
        let engine = WordEngine(words: ["ab", "abc"])
        let result = engine.suggestions(for: [guess("AB", [.red, .red]),
                                              guess("ABC", [.red, .red, .red])])
        #expect(result.isEmpty)
    }
}

@MainActor
struct GameModelTests {
    private func makeModel() -> GameModel {
        GameModel { lemmasOnly in
            WordEngine(words: lemmasOnly ? ["abc"] : ["abc", "abd"])
        }
    }

    private func type(_ text: String, in model: GameModel) {
        for character in text {
            model.type(character)
        }
    }

    /// Model with the word ABZ added: A and B red, Z blue.
    private func makeStartedModel() -> GameModel {
        let model = makeModel()
        type("ABZ", in: model)
        model.cycleColor(at: 1)
        model.addWord()
        return model
    }

    private func word(_ model: GameModel) -> String {
        String(model.current.map(\.character))
    }

    @Test func colorsFirstLetterRed() {
        let model = makeModel()
        type("ABC", in: model)
        #expect(model.current.map(\.color) == [.red, .blue, .blue])
    }

    @Test func cyclesColors() {
        let model = makeModel()
        type("AB", in: model)
        for expected in [LetterColor.red, .yellow, .blue] {
            model.cycleColor(at: 1)
            #expect(model.current[1].color == expected)
        }
    }

    @Test func keepsColorsWhenLettersChange() {
        let model = makeModel()
        type("AB", in: model)
        model.cycleColor(at: 1)
        type("C", in: model)
        model.deleteLast()
        #expect(model.current.map(\.color) == [.red, .red])
    }

    @Test func limitsLengthOfNewGame() {
        let model = makeModel()
        type(String(repeating: "A", count: 30), in: model)
        #expect(model.current.count == GameModel.maximumLength)
        #expect(model.columns == GameModel.maximumLength)
    }

    @Test func fixesLengthAfterFirstWord() {
        let model = makeStartedModel()
        #expect(model.wordLength == 3 && model.columns == 3)

        type("AB", in: model)
        #expect(!model.canAddWord)
        model.addWord()
        #expect(model.stack.count == 1 && word(model) == "AB")

        type("CDE", in: model)
        #expect(word(model) == "ABC")
        #expect(model.canAddWord)
    }

    @Test func insertsKnownFirstLetter() {
        let model = makeStartedModel()
        type("C", in: model)
        #expect(word(model) == "AC")
        model.deleteLast()
        model.deleteLast()
        #expect(model.current.isEmpty)
        type("A", in: model)
        #expect(word(model) == "A")
    }

    @Test func showsKnownLetters() {
        let model = makeStartedModel()
        #expect(model.currentRow.map { $0?.character } == ["A", "B", nil])
        #expect(model.currentRow[0]?.color == .blue)  // plain cell

        type("AB", in: model)
        #expect(model.current.map(\.color) == [.red, .red])
        model.deleteLast()
        type("C", in: model)
        #expect(model.current.map(\.color) == [.red, .blue])
        #expect(model.currentRow.map { $0?.character } == ["A", "C", nil])
    }

    @Test func releasesLengthWhenWordsAreRemoved() {
        let model = makeStartedModel()
        model.remove(model.stack[0].id)
        #expect(model.wordLength == nil && model.knownLetters.isEmpty)
        #expect(model.columns == GameModel.minimumColumns)
        #expect(model.suggestions.isEmpty)
    }

    @Test func givesBestColorToKeys() {
        let model = makeModel()
        type("AEEZ", in: model)
        model.cycleColor(at: 2)
        model.cycleColor(at: 2)  // second E yellow
        model.addWord()
        #expect(model.keyStates == ["A": .red, "E": .yellow, "Z": .blue])
    }

    @Test func updatesSuggestions() {
        let model = makeStartedModel()
        #expect(model.current.isEmpty)
        #expect(model.suggestions == ["abc"])

        model.lemmasOnly = false
        #expect(model.suggestions == ["abc", "abd"])
    }

    @Test func keepsBlanksWithoutColor() {
        let model = makeModel()
        type(".A", in: model)
        #expect(model.current.map(\.color) == [.blue, .blue])
        model.cycleColor(at: 0)
        #expect(model.current[0].color == .blue)
    }

    @Test func insertsKnownFirstLetterBeforeBlank() {
        let model = makeStartedModel()
        type(".", in: model)
        #expect(word(model) == "A.")
    }

    @Test func addsWordWithBlanks() {
        let model = makeModel()
        type("A..", in: model)
        #expect(model.canAddWord)
        model.addWord()
        #expect(model.wordLength == 3)
        #expect(model.suggestions == ["abc"])
        #expect(model.knownLetters == [0: "A"])
        #expect(model.keyStates == ["A": .red])
    }

    @Test func startsNewGame() {
        let model = makeStartedModel()
        type("AB", in: model)
        model.newGame()
        #expect(model.stack.isEmpty && model.suggestions.isEmpty && model.current.isEmpty)
    }
}

@MainActor
struct InterfaceTests {
    @Test func loadsFonts() {
        #expect(UIFont(name: Theme.fontName, size: 12) != nil)
        #expect(UIFont(name: Theme.monospacedFontName, size: 12) != nil)
    }

    @Test func fitsWordsOnOneLine() {
        // Width of an iPhone 13
        #expect(LetterGrid.cellSize(width: 390, columns: 6) == 36)
        #expect(LetterGrid.cellSize(width: 390, columns: 9) == 36)
        for columns in 10...GameModel.maximumLength {
            let size = LetterGrid.cellSize(width: 390, columns: columns)
            let right = LetterGrid.offset(width: 390, columns: columns) + size * CGFloat(columns)
            #expect(right <= 390 - LetterGrid.crossWidth + 0.001)
        }
    }

    @Test func centersTheGrid() {
        #expect(LetterGrid.offset(width: 390, columns: 9) == 33)
        #expect(abs(LetterGrid.offset(width: 390, columns: 10) - 8) < 0.001)
    }
}
