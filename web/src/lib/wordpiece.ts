// The uncased BERT tokenizer the sentence model was trained with. Written out
// because the library that ships it is many times this size and fetches from a
// model hub by default. Checked against that library's own output in
// __tests__/wordpiece.test.ts.

/** What the model reads at most; anything past it is dropped. Passages are cut
 * to 40 words before they get here, which only very unusual text takes past it. */
export const MAX_TOKENS = 256
const MAX_WORD = 100

/** `vocab.txt`: one token per line, its id the line number. */
export function parseVocab(text: string): Map<string, number> {
  const lines = text.split('\n')
  if (lines.at(-1) === '') lines.pop()
  return new Map(lines.map((token, id) => [token, id]))
}

const isPunctuation = (c: string) => /[!-/:-@[-`{-~]|\p{P}/u.test(c)
/** Han only: the reference splits these per character and leaves kana and
 * Hangul to the vocabulary. */
const isHan = (c: string) => /[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff\u{20000}-\u{2a6df}\u{2a700}-\u{2ceaf}\u{2f800}-\u{2fa1f}]/u.test(c)

function words(text: string): string[] {
  let spaced = ''
  for (const c of text) {
    if (/\s/u.test(c)) spaced += ' '
    else if (c === '\ufffd' || /\p{C}/u.test(c)) continue
    else spaced += isHan(c) ? ` ${c} ` : c
  }
  let out = ''
  for (const c of spaced.normalize('NFD')) {
    if (/\p{Mn}/u.test(c)) continue
    // One character at a time: lowercasing a whole word picks a different sigma
    // at its end than the reference does.
    out += isPunctuation(c) ? ` ${c} ` : c.toLowerCase()
  }
  return out.split(' ').filter(Boolean)
}

export function encode(text: string, vocab: Map<string, number>): number[] {
  const unknown = vocab.get('[UNK]')!
  const ids: number[] = []
  for (const word of words(text)) {
    const chars = [...word]
    const pieces: number[] = []
    let start = chars.length > MAX_WORD ? -1 : 0
    while (start >= 0 && start < chars.length) {
      let end = chars.length
      let id: number | undefined
      for (; end > start; end--) {
        id = vocab.get((start > 0 ? '##' : '') + chars.slice(start, end).join(''))
        if (id !== undefined) break
      }
      if (id === undefined) start = -1
      else {
        pieces.push(id)
        start = end
      }
    }
    ids.push(...(start < 0 ? [unknown] : pieces))
  }
  return [vocab.get('[CLS]')!, ...ids.slice(0, MAX_TOKENS - 2), vocab.get('[SEP]')!]
}
