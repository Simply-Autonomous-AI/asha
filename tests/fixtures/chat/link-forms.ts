// Every form of link and of citation the Chat page's reader of markdown knows, each as a text, the words that stand where
// the link was when the reply is still being written (R223: no link, only its words, and a citation as its number), and
// how many links the saved reply draws for it. A citation of the sources numbered 2 and 4 is a link only when a source
// with its number is saved, so each test that draws the forms gives it those two sources. Shared by the tests of the
// markdown reader and of the thread, which draw them each its own way.

/** What it is, the text, the words that stand in the reply being written, and how many links the saved reply draws. */
export type LinkForm = readonly [name: string, text: string, words: string, links: number];

export const LINK_FORMS: readonly LinkForm[] = [
  ['a link', 'See [the guide](https://a.example/x) now.', 'See the guide now.', 1],
  ['a link with its address in angle brackets', 'See [the guide](<https://a.example/x>) now.', 'See the guide now.', 1],
  [
    'a link with a title in double quotes',
    'See [the guide](https://a.example/x "Guide") now.',
    'See the guide now.',
    1,
  ],
  [
    'a link with a title in single quotes',
    "See [the guide](https://a.example/x 'Guide') now.",
    'See the guide now.',
    1,
  ],
  ['a link with a title in brackets', 'See [the guide](https://a.example/x (Guide)) now.', 'See the guide now.', 1],
  ['a link whose address holds brackets', 'See [a](https://a.example/Foo_(bar)) now.', 'See a now.', 1],
  ['a link whose words hold marks and code', '[**bold** and *it* `code`](https://a.example/)', 'bold and it code', 1],
  ['a link whose words hold an image', '[![a chart](https://i.example/c.png)](https://a.example/)', 'a chart', 1],
  ['a link whose words hold an escaped bracket', '[a \\] b](https://a.example/)', 'a ] b', 1],
  ['a link whose words are digits', '[4](https://a.example/)', '4', 1],
  ['a link whose words are its own host', '[nodejs.org](https://nodejs.org/)', 'nodejs.org', 1],
  ['a link whose words are another address', '[https://b.example/](https://a.example/)', 'https://b.example/', 0],
  [
    'a link in a link, whose outer one is no link',
    '[a [b](https://b.example/) c](https://a.example/)',
    '[a b c](https://a.example/)',
    1,
  ],
  ['a link in bold and in italic', '**[a](https://a.example/)** and *[b](https://b.example/)*', 'a and b', 2],
  ['two links on a line', '[a](https://a.example/) and [b](https://b.example/)', 'a and b', 2],
  ['a link after a line break', 'a\n[b](https://b.example/)', 'ab', 1],
  ['a link to an address of another scheme', '[x](javascript:alert(1)) [y](data:text/html,1)', 'x y', 0],
  ['a link to an address that is not plain', '[x](//a.example/) [y](/path) [z](https://u:p@a.example/)', 'x y z', 0],
  ['a link in a heading', '# See [the guide](https://a.example/x)', 'See the guide', 1],
  [
    'a link in a quote',
    '> See [the guide](https://a.example/x)\n> and [more](https://b.example/)',
    'See the guideand more',
    2,
  ],
  [
    'a link in items of lists, nested and numbered',
    '- a [x](https://a.example/)\n  - b [y](https://b.example/)\n\n1. c [z](https://c.example/)',
    'a xb yc z',
    3,
  ],
  [
    'a link in the cells of a table',
    '| [a](https://a.example/) | b |\n|---|---|\n| [c](https://c.example/) | d |',
    'abcd',
    2,
  ],
];

export const CITATION_FORMS: readonly LinkForm[] = [
  ['a citation', 'Yes [2].', 'Yes [2].', 1],
  ['two citations in a row', 'A [2][4] b', 'A [2][4] b', 2],
  ['a citation of a source that is not there', 'Yes [3].', 'Yes [3].', 0],
  ['a citation in bold', '**Yes [2]**', 'Yes [2]', 1],
  ['a citation in a heading', '# Yes [2]', 'Yes [2]', 1],
  ['a citation in a quote', '> Yes [4]', 'Yes [4]', 1],
  ['a citation in items', '- a [2]\n  - b [4]', 'a [2]b [4]', 2],
  ['a citation in the cells of a table', '| [2] | b |\n|---|---|\n| c | [4] |', '[2]bc[4]', 2],
];
