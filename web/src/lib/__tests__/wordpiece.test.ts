import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { encode, MAX_TOKENS, parseVocab } from '../wordpiece'
// The ids Hugging Face's `tokenizers` gives for the model's own tokenizer.json.
import reference from './fixtures/wordpiece.json'

const vocab = parseVocab(
  new TextDecoder().decode(
    readFileSync(fileURLToPath(new URL('../../../public/meaning/vocab.txt', import.meta.url).href)),
  ),
)

describe('encode', () => {
  it.each(reference)('matches the reference tokenizer on $text', ({ text, ids }) => {
    expect(encode(text, vocab)).toEqual(ids)
  })

  it('keeps the closing marker when it cuts a long text', () => {
    const ids = encode('word '.repeat(1000), vocab)
    expect(ids).toHaveLength(MAX_TOKENS)
    expect(ids.at(-1)).toBe(vocab.get('[SEP]'))
  })

  it('reads a marker typed into a note as text', () => {
    expect(encode('[SEP]', vocab)).toHaveLength(5)
  })
})
