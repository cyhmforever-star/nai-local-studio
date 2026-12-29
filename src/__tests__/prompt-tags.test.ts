import { describe, expect, it } from 'vitest'
import { promptTags, removePromptTag } from '../lib/promptTags'

describe('Authored prompt tags', () => {
  it('keeps weights, emphasis, escaped commas, lettering and alternatives whole', () => {
    const tags = [
      '水彩', '-0.85::ink, clouds::', '{warm, [rain, snow]}', 'lens (wide, soft)', '||rain, fog|night||',
      '"hello, world"', '“你好，世界”', '🌙', '__sky__', 'red\\, blue', 'teXt: Hello, world!\nOne, two',
    ]
    const prompt = '  ' + tags.join(',\n  ') + '  '
    const spans = promptTags(prompt)
    expect(spans.map(t => t.text)).toEqual(tags)
    expect(spans.map(t => prompt.slice(t.start, t.end))).toEqual(tags)
  })

  it.each([
    ['wind, 1.2::sun, 0.85::rain, clouds::, snow::, mist', ['wind', '1.2::sun, 0.85::rain, clouds::, snow::', 'mist']],
    ['-0.8::{sea, [blue, green]}, ||rain, fog|snow||::, calm', ['-0.8::{sea, [blue, green]}, ||rain, fog|snow||::', 'calm']],
    ["girl's hat, 'It's red, white', ‘rain, snow’, night", ["girl's hat", "'It's red, white'", '‘rain, snow’', 'night']],
    ['__雨，晴__, __sky (blue__, __color__, daylight', ['__雨，晴__', '__sky (blue__', '__color__', 'daylight']],
    ['__unfinished, mist', ['__unfinished', 'mist']],
    ['🌸，雾， "red, \\"blue\\"", lens (35mm, 1.4)', ['🌸', '雾', '"red, \\"blue\\""', 'lens (35mm, 1.4)']],
    ['a\\,b, c\\\\,d, e\\|f', ['a\\,b', 'c\\\\', 'd', 'e\\|f']],
    ['灯光（暖色，侧光），【山，水】, hello\\\r\nworld', ['灯光（暖色，侧光）', '【山，水】', 'hello\\\r\nworld']],
    ['sun, 1.2::part 2:: TeXt: Hi, all!', ['sun', '1.2::part 2::', 'TeXt: Hi, all!']],
    ['paint text: "Hi, there!", hello\n朋友 | sketch, night', ['paint', 'text: "Hi, there!", hello\n朋友', 'sketch', 'night']],
    ['sky,context: red, green, text::blue, red', ['sky', 'context: red', 'green', 'text::blue', 'red']],
    ['sun||am,pm|rain||, moon |星，水', ['sun||am,pm|rain||', 'moon', '星', '水']],
    ['sign, TeXt: Hi, all! text: "a|b", friend', ['sign', 'TeXt: Hi, all!', 'text: "a|b", friend']],
    ['glow, 1.2::red, green, blue', ['glow', '1.2::red, green, blue']],
  ] as const)('protects grouped syntax in %s', (text, tokens) => {
    const tags = promptTags(text)
    expect(tags.map(tag => tag.text)).toEqual(tokens)
    expect(tags.map(tag => text.slice(tag.start, tag.end))).toEqual(tokens)
  })

  it.each([
    '1.3::A320::', '1.2::cloudy.::', '1.2::part 2::', '1.2::part-::', '1.2::star, .5:: moon 2::, cloud::',
  ])('keeps the next tag when removing a weight ending in a number or punctuation (%s)', (weight) => {
    const prompt = 'left, ' + weight + ', right'
    const tags = promptTags(prompt)
    expect(tags.map(t => t.text)).toEqual(['left', weight, 'right'])
    expect(removePromptTag(prompt, tags, 1)).toBe('left, right')
  })

  it.each([
    ['glow, fog, snow', 0, 'fog, snow'],
    ['glow, fog, snow', 1, 'glow, snow'],
    ['glow, fog, snow', 2, 'glow, fog'],
    ['  glow,   fog, glow, \n', 2, '  glow,   fog, \n'],
    ['a，雾，b', 1, 'a，b'],
    ['mist, mist, mist', 1, 'mist, mist'],
    ['sky, mist,\n  cloud, light', 1, 'sky,\n  cloud, light'],
    ['sky, mist,\n  cloud, light', 2, 'sky, mist,\n  light'],
    ['  ink,\r\n{red, blue},\r\n  "a,b"  ', 1, '  ink,\r\n  "a,b"  '],
    ['night,\n  cloud,\n\n    moon', 1, 'night,\n\n    moon'],
    ['a, b | c, d', 1, 'a | c, d'],
    ['a, b | c, d', 2, 'a, b | d'],
    ['a, b | c, d', 3, 'a, b | c'],
    ['a, b | c, d', 0, 'b | c, d'],
    ['a, sky | sky | sky, b', 2, 'a, sky | sky, b'],
    ['🌕, .5::star, sky::, 🌕, 星', 2, '🌕, .5::star, sky::, 星'],
    ['  a,,  b, c,   ', 1, '  a,,  c,   '],
    ['first, first, first, next', 2, 'first, first, next'],
    ['  ||rain|snow, sky||,  ', 0, ''],
    ['star, 1.25::moon, sun::,  star', 1, 'star, star'],
    ['left, 1.25::moon 2::  ， right', 1, 'left, right'],
  ] as const)('preserves surrounding content in %s when removing occurrence %i', (value, index, remaining) => {
    expect(removePromptTag(value, promptTags(value), index)).toBe(remaining)
  })

  it('treats incomplete syntax conservatively, and never divides wildcard candidates at commas', () => {
    expect(promptTags('1::red, green, blue')).toHaveLength(1)
    expect(promptTags('a, ||b,c')).toHaveLength(2)
    expect(promptTags('1.2::text::, sky, mist')).toHaveLength(3)
    expect(promptTags('a,"b,c",  d')).toHaveLength(3)
    expect(promptTags('sky, mist\n  sunset, rain\n', true).map(t => t.text)).toEqual(['sky, mist', 'sunset, rain'])
    expect(promptTags(' , \n   , ')).toEqual([])
    expect(removePromptTag('light', promptTags('other'), 0)).toBe('light')
    expect(removePromptTag('ink, red, blue', promptTags('ink, blue'), 0)).toBe('ink, red, blue')
  })

  it('handles a long unfinished nested group and a long flat list without recursion', () => {
    const prefix = '🌑, '.repeat(12_000)
    const tail = '{'.repeat(30_000) + 'star, sky'
    const tags = promptTags(prefix + tail)
    expect(tags).toHaveLength(12_001)
    expect(tags.at(-1)).toEqual({ start: prefix.length, end: prefix.length + tail.length, text: tail })
  })
})
