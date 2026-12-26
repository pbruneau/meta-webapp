import Foundation
import Testing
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

    @Test func normalizesInput() {
        #expect(WordEngine.normalize("élève") == "ELEVE")
        #expect(WordEngine.normalize("Çà") == "CA")
        #expect(WordEngine.normalize("œuf") == "OEUF")
        #expect(WordEngine.normalize("l’a") == "L'A")
    }

    @Test func treatsPunctuationLiterally() {
        let engine = WordEngine(words: ["a-b", "axb"])
        let result = engine.suggestions(for: [guess("A-B", [.red, .red, .red])])
        #expect(result == ["a-b"])
    }

    @Test func boundsOccurrencesOfBlueLetters() {
        let engine = WordEngine(words: ["ete", "eta"])
        // One E is confirmed and the second one is blue: exactly one E
        let result = engine.suggestions(for: [guess("EEZ", [.red, .blue, .blue])])
        #expect(result == ["eta"])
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
        model.draft = text
        model.draftChanged()
    }

    @Test func colorsFirstLetterRed() {
        let model = makeModel()
        type("abc", in: model)
        #expect(model.draft == "ABC")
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

    @Test func resetsColorsWhenWordChanges() {
        let model = makeModel()
        type("AB", in: model)
        model.cycleColor(at: 1)
        type("AB", in: model)
        #expect(model.current[1].color == .red)
        type("ABC", in: model)
        #expect(model.current.map(\.color) == [.red, .blue, .blue])
    }

    @Test func updatesSuggestions() {
        let model = makeModel()
        type("ABZ", in: model)
        model.cycleColor(at: 1)  // B red
        model.addWord()
        #expect(model.draft.isEmpty && model.current.isEmpty)
        #expect(model.suggestions == ["abc"])

        model.lemmasOnly = false
        #expect(model.suggestions == ["abc", "abd"])

        model.remove(model.stack[0].id)
        #expect(model.stack.isEmpty && model.suggestions.isEmpty)
    }

    @Test func startsNewGame() {
        let model = makeModel()
        type("A", in: model)
        model.addWord()
        type("AB", in: model)
        model.newGame()
        #expect(model.stack.isEmpty && model.suggestions.isEmpty)
        #expect(model.draft.isEmpty && model.current.isEmpty)
    }
}
