import SwiftUI

/// AZERTY keyboard of the reference game (`ts/input.ts`). The keys take the
/// color of their letter in the added words.
struct KeyboardView: View {
    private static let spacing: CGFloat = 6

    let states: [Character: LetterColor]
    let width: CGFloat
    let keyHeight: CGFloat
    let type: (Character) -> Void
    let delete: () -> Void
    let enter: () -> Void

    var body: some View {
        VStack(spacing: Self.spacing) {
            letterRow("AZERTYUIOP")
            letterRow("QSDFGHJKLM")
            lastRow
        }
        .frame(width: width)
    }

    private func letterRow(_ letters: String) -> some View {
        let unit = unitWidth(units: letters.count, keys: letters.count)
        return HStack(spacing: Self.spacing) {
            ForEach(Array(letters), id: \.self) { letter in
                letterKey(letter, width: unit)
            }
        }
    }

    /// An empty place, the "." key, six letters, delete, and a double width enter.
    private var lastRow: some View {
        let unit = unitWidth(units: 11, keys: 10)
        return HStack(spacing: Self.spacing) {
            Color.clear.frame(width: unit, height: keyHeight)
            key(String(Letter.blank), size: 18, width: unit, fill: Theme.specialKey,
                border: Theme.specialKey) {
                type(Letter.blank)
            }
            .accessibilityLabel("Mettre un blanc")
            .accessibilityIdentifier("key-blank")
            ForEach(Array("WXCVBN"), id: \.self) { letter in
                letterKey(letter, width: unit)
            }
            key("⌫", size: 28, width: unit, fill: Theme.specialKey, border: Theme.specialKey,
                action: delete)
                .accessibilityLabel("Effacer la dernière lettre")
                .accessibilityIdentifier("key-delete")
            key("↲", size: 18, width: 2 * unit, fill: Theme.specialKey, border: Theme.specialKey,
                action: enter)
                .accessibilityLabel("Valider le mot")
                .accessibilityIdentifier("key-enter")
        }
    }

    private func unitWidth(units: Int, keys: Int) -> CGFloat {
        max(0, (width - CGFloat(keys - 1) * Self.spacing) / CGFloat(units))
    }

    private func letterKey(_ letter: Character, width: CGFloat) -> some View {
        let state = states[letter]
        let fill: Color = switch state {
        case .red: Theme.wellPlaced
        case .yellow: Theme.misplaced
        case .blue, nil: .clear
        }
        let isAbsent = state == .blue
        return key(String(letter), size: 18, width: width,
                   text: isAbsent ? Theme.absent : .white,
                   fill: fill,
                   border: isAbsent ? Theme.absent : .white) {
            type(letter)
        }
        .accessibilityLabel("Lettre \(String(letter))" + description(state))
        .accessibilityIdentifier("key-\(letter)")
    }

    private func description(_ state: LetterColor?) -> String {
        switch state {
        case .red: ", bien placée"
        case .yellow: ", mal placée"
        case .blue: ", non présente"
        case nil: ""
        }
    }

    private func key(_ label: String, size: CGFloat, width: CGFloat, text: Color = .white,
                     fill: Color, border: Color, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(label)
                .font(Theme.monospacedFont(size))
                .foregroundStyle(text)
                .frame(width: width, height: keyHeight)
                .background(fill, in: .rect(cornerRadius: 5))
                .overlay(RoundedRectangle(cornerRadius: 5).strokeBorder(border, lineWidth: 1))
                .contentShape(.rect)
        }
        .buttonStyle(KeyStyle())
    }
}

private struct KeyStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label.opacity(configuration.isPressed ? 0.5 : 1)
    }
}
