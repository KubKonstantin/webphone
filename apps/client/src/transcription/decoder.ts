const letters = "абвгдеёжзийклмнопрстуфхцчшщъыьэюя ";
const blank = letters.length;
const width = blank + 1;

export type Line = { id: number; channel: number; text: string; final: boolean };

// Keep CTC repeats across chunk boundaries. Silence ends a phrase after 24 × 30 ms.
export class Transcript {
  private channels = [0, 1].map(() => ({ previous: blank, silence: 0, line: undefined as Line | undefined }));
  private nextId = 0;

  decode(scores: Float32Array): Line[] {
    const changed = new Set<Line>();
    this.channels.forEach((state, channel) => {
      const start = channel * scores.length / 2;
      for (let offset = start; offset < start + scores.length / 2; offset += width) {
        let best = 0;
        for (let token = 1; token < width; token++) {
          if (scores[offset + token]! > scores[offset + best]!) best = token;
        }
        if (best === blank) {
          if (++state.silence >= 24 && state.line) {
            state.line.final = true;
            changed.add(state.line);
            state.line = undefined;
          }
        } else if (best !== state.previous) {
          const letter = letters[best]!;
          if (letter !== " " || (state.line && !state.line.text.endsWith(" "))) {
            state.line ??= { id: this.nextId++, channel, text: "", final: false };
            state.line.text += letter;
            state.silence = 0;
            changed.add(state.line);
          }
        }
        state.previous = best;
      }
    });
    return [...changed];
  }
}

export function mergeLines(lines: Line[], changes: Line[]): Line[] {
  const byId = new Map(lines.map(line => [line.id, line]));
  for (const line of changes) byId.set(line.id, line);
  return [...byId.values()].slice(-200);
}
