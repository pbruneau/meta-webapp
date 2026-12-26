import SwiftUI

struct ContentView: View {
    private static let margin: CGFloat = 8

    @State private var model = GameModel()
    @Environment(\.verticalSizeClass) private var verticalSizeClass

    /// Landscape on iPhone, where the height is limited.
    private var isCompact: Bool {
        verticalSizeClass == .compact
    }

    var body: some View {
        GeometryReader { proxy in
            VStack(spacing: 0) {
                header
                ScrollViewReader { scroll in
                    ScrollView {
                        VStack(spacing: 12) {
                            LetterGrid(model: model, width: proxy.size.width)
                            settings
                            if !model.stack.isEmpty {
                                suggestions
                            }
                        }
                        .padding(.vertical, 8)
                    }
                    .onChange(of: model.current.count) {
                        scroll.scrollTo(LetterGrid.currentRowID)
                    }
                }
                KeyboardView(states: model.keyStates,
                             width: max(0, proxy.size.width - Self.margin),
                             keyHeight: isCompact ? 30 : 45,
                             type: model.type,
                             delete: model.deleteLast,
                             enter: model.addWord)
                    .padding(.vertical, 4)
            }
        }
        .background(Theme.background)
        .foregroundStyle(.white)
    }

    private var header: some View {
        VStack(spacing: 4) {
            ZStack {
                Text("DESUTOM")
                    .font(Theme.font(isCompact ? 28 : 48))
                    .accessibilityAddTraits(.isHeader)
                HStack {
                    Spacer()
                    Button {
                        model.newGame()
                    } label: {
                        Image(systemName: "arrow.counterclockwise")
                            .font(.system(size: isCompact ? 20 : 26))
                            .foregroundStyle(Theme.chrome)
                            .frame(width: 48, height: isCompact ? 32 : 48)
                            .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .disabled(model.stack.isEmpty && model.current.isEmpty)
                    .accessibilityLabel("Nouvelle partie")
                }
            }
            Theme.chrome.frame(height: 1)
        }
        .padding(.horizontal, Self.margin / 2)
    }

    private var settings: some View {
        HStack {
            if !model.stack.isEmpty {
                // Verbatim, to avoid a thousands separator
                Text(verbatim: "\(model.suggestions.count) \(model.suggestions.count > 1 ? "mots" : "mot")")
                    .foregroundStyle(Theme.chrome)
            }
            Spacer()
            Toggle("Lemmes uniquement", isOn: $model.lemmasOnly)
                .fixedSize()
                .tint(Theme.cell)
        }
        .font(Theme.textFont(16))
        .padding(.horizontal, Self.margin)
    }

    /// All suggestions have the length of the word to find: fewer columns for long words.
    private var suggestions: some View {
        let length = model.wordLength ?? 0
        let columns = length <= 10 ? 3 : length <= 17 ? 2 : 1
        return LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 6), count: columns),
                         spacing: 6) {
            ForEach(model.suggestions, id: \.self) { word in
                Text(word)
                    .font(Theme.textFont(17))
                    .lineLimit(1)
                    .minimumScaleFactor(0.5)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 8)
                    .padding(.horizontal, 4)
                    .overlay(RoundedRectangle(cornerRadius: 5).strokeBorder(.white, lineWidth: 1))
            }
        }
        .padding(.horizontal, Self.margin)
    }
}

#Preview {
    ContentView()
}
