import SwiftUI

struct ContentView: View {
    @State private var model = GameModel()
    @FocusState private var inputFocused: Bool

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    inputField
                    if !model.current.isEmpty {
                        currentWord
                    }
                    controls
                    stackedWords
                    if !model.stack.isEmpty {
                        results
                    }
                }
                .padding()
            }
            .scrollDismissesKeyboard(.immediately)
            .navigationTitle("DESUTOM")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Nouvelle partie") { model.newGame() }
                        .disabled(model.stack.isEmpty && model.current.isEmpty)
                }
            }
        }
    }

    private var inputField: some View {
        TextField("Taper un mot", text: $model.draft)
            .textInputAutocapitalization(.characters)
            .autocorrectionDisabled()
            .keyboardType(.asciiCapable)
            .textFieldStyle(.roundedBorder)
            .font(.title3)
            .focused($inputFocused)
            .onChange(of: model.draft) { model.draftChanged() }
    }

    private var currentWord: some View {
        FlowLayout {
            ForEach(Array(model.current.enumerated()), id: \.offset) { index, letter in
                Button {
                    model.cycleColor(at: index)
                } label: {
                    LetterTile(letter: letter)
                }
                .buttonStyle(.plain)
            }
        }
    }

    private var controls: some View {
        VStack(alignment: .leading, spacing: 12) {
            Button("Ajouter Mot") {
                model.addWord()
                inputFocused = false
            }
            .buttonStyle(.borderedProminent)
            .disabled(model.current.isEmpty)

            Toggle("Lemmes uniquement", isOn: $model.lemmasOnly)
        }
    }

    private var stackedWords: some View {
        VStack(spacing: 10) {
            ForEach(model.stack) { word in
                HStack {
                    FlowLayout {
                        ForEach(Array(word.letters.enumerated()), id: \.offset) { _, letter in
                            LetterTile(letter: letter)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)

                    Button(role: .destructive) {
                        model.remove(word.id)
                    } label: {
                        Image(systemName: "trash")
                            .frame(minWidth: 44, minHeight: 44)
                    }
                    .accessibilityLabel("Supprimer le mot")
                }
            }
        }
    }

    private var results: some View {
        VStack(alignment: .leading, spacing: 8) {
            // Verbatim, to avoid a thousands separator
            Text(verbatim: "\(model.suggestions.count) \(model.suggestions.count > 1 ? "mots" : "mot")")
                .font(.subheadline)
                .foregroundStyle(.secondary)

            LazyVGrid(columns: [GridItem(.adaptive(minimum: 100), spacing: 6)], spacing: 6) {
                ForEach(model.suggestions, id: \.self) { word in
                    Text(word)
                        .lineLimit(1)
                        .minimumScaleFactor(0.5)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 8)
                        .padding(.horizontal, 4)
                        .border(.secondary)
                }
            }
        }
    }
}

private struct LetterTile: View {
    let letter: Letter

    var body: some View {
        Text(String(letter.character))
            .font(.title3.bold())
            .foregroundStyle(.white)
            .frame(minWidth: 40, minHeight: 44)
            .background(letter.color.tint, in: .rect(cornerRadius: 8))
            .accessibilityLabel("\(String(letter.character)), \(letter.color.name)")
    }
}

private extension LetterColor {
    /// Same colors as the web version.
    var tint: Color {
        switch self {
        case .blue: Color(red: 0, green: 0, blue: 1)
        case .red: Color(red: 1, green: 0, blue: 0)
        case .yellow: Color(red: 218 / 255, green: 165 / 255, blue: 32 / 255)
        }
    }

    var name: String {
        switch self {
        case .blue: "bleu"
        case .red: "rouge"
        case .yellow: "jaune"
        }
    }
}

#Preview {
    ContentView()
}
