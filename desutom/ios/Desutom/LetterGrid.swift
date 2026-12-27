import SwiftUI

/// Grid of the reference game: one row per added word, then the row being typed,
/// and six rows at least. A word always fits on one line.
struct LetterGrid: View {
    static let referenceCellSize: CGFloat = 36
    static let leadingMargin: CGFloat = 8
    static let crossWidth: CGFloat = 28
    static let minimumRows = 6
    static let currentRowID = "currentRow"

    let model: GameModel
    /// Available width.
    let width: CGFloat

    static func cellSize(width: CGFloat, columns: Int) -> CGFloat {
        let available = width - leadingMargin - crossWidth
        return max(1, min(referenceCellSize, available / CGFloat(max(columns, 1))))
    }

    /// Space left of the grid: centered as long as the crosses fit on the right.
    static func offset(width: CGFloat, columns: Int) -> CGFloat {
        let gridWidth = cellSize(width: width, columns: columns) * CGFloat(columns)
        return max(0, min((width - gridWidth) / 2, width - crossWidth - gridWidth))
    }

    var body: some View {
        let columns = model.columns
        let size = Self.cellSize(width: width, columns: columns)

        VStack(alignment: .leading, spacing: 0) {
            ForEach(model.stack) { word in
                HStack(spacing: 0) {
                    ForEach(Array(word.letters.enumerated()), id: \.offset) { _, letter in
                        LetterCell(letter: letter, size: size)
                            .accessibilityElement()
                            .accessibilityLabel(label(letter))
                    }
                    cross(word.id, height: size)
                }
            }
            currentRow(size: size)
                .id(Self.currentRowID)
            ForEach(0..<max(0, Self.minimumRows - model.stack.count - 1), id: \.self) { _ in
                HStack(spacing: 0) {
                    ForEach(0..<columns, id: \.self) { _ in
                        LetterCell(letter: nil, size: size)
                    }
                }
                .accessibilityHidden(true)
            }
        }
        .padding(.leading, Self.offset(width: width, columns: columns))
        .frame(width: width, alignment: .leading)
    }

    private func currentRow(size: CGFloat) -> some View {
        HStack(spacing: 0) {
            ForEach(Array(model.currentRow.enumerated()), id: \.offset) { index, letter in
                if index < model.current.count, let letter, !letter.isBlank {
                    Button {
                        model.cycleColor(at: index)
                    } label: {
                        LetterCell(letter: letter, size: size)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(label(letter))
                } else if let letter {
                    LetterCell(letter: letter, size: size)
                        .accessibilityElement()
                        .accessibilityLabel(letter.isBlank ? label(letter)
                                            : "\(String(letter.character)), trouvée")
                } else {
                    LetterCell(letter: nil, isDot: true, size: size)
                        .accessibilityHidden(true)
                }
            }
        }
    }

    private func cross(_ id: StackedWord.ID, height: CGFloat) -> some View {
        Button {
            model.remove(id)
        } label: {
            Image(systemName: "xmark")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(Theme.chrome)
                .frame(width: Self.crossWidth, height: height)
                .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Supprimer le mot")
    }

    private func label(_ letter: Letter) -> String {
        letter.isBlank ? "blanc" : "\(String(letter.character)), \(letter.color.name)"
    }
}

/// Square with its own white border: red background when well placed, yellow
/// disc on blue when misplaced, plain blue otherwise.
private struct LetterCell: View {
    let letter: Letter?
    var isDot = false
    let size: CGFloat

    var body: some View {
        ZStack {
            Rectangle()
                .fill(letter?.color == .red ? Theme.wellPlaced : Theme.cell)
            if letter?.color == .yellow {
                Circle().fill(Theme.misplaced)
            }
            if let letter {
                text(String(letter.character), color: .white)
            } else if isDot {
                text(".", color: Theme.hint)
            }
        }
        .padding(1)
        .frame(width: size, height: size)
        .border(.white, width: 1)
        .contentShape(.rect)
    }

    private func text(_ string: String, color: Color) -> some View {
        Text(string)
            .font(Theme.font(size * 2 / 3))
            .foregroundStyle(color)
    }
}
