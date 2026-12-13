# Units spec

A **unit** is a fixed, named, ordered set of 20 concepts that already exist in `data/concepts.json`. It is content addressing only: it names concept ids. It adds no new words, no new translations, no new game mechanics and no new screens. Approved by the project owner; built Dec 2026.

Files: this spec, `data/units.json` (the data), `tools/build-units.mjs` (generator and checker), `tests/unit/units.test.js`, and `tools/validate-deck.mjs --units` (deck check).

## Layout

50 units of 20 concepts cover ranks 1 to 1,000 exactly once each. No concept is in two units and no unit crosses a window boundary. A concept's id is its frequency rank.

| Window (ranks) | Level | Units |
|---|---|---|
| 1 to 100 | `top100` ("First 100") | unit-01 to unit-05 (5) |
| 101 to 300 | `top300` ("First 300") | unit-06 to unit-15 (10) |
| 301 to 600 | `top600` ("First 600") | unit-16 to unit-30 (15) |
| 601 to 1,000 | `top1000` ("First 1,000") | unit-31 to unit-50 (20) |

## How a window is grouped

1. Each concept's topic is `topicForCategory(cat)` from `js/lang/topics.js` (the 15 topics).
2. Topics are ordered by their concept count inside the window, most first. Ties keep the order of `TOPICS`.
3. Concepts inside a topic are ordered by rank.
4. The topics are laid end to end and cut into units of 20, one topic at a time. When a topic's remainder is under 20, the unit carries on with the next topic and so is a mixed unit.

## Unit record

| Field | Meaning |
|---|---|
| `id` | `unit-01` to `unit-50`, stable and in order |
| `title` | primary topic, ` · `, the window label (for example `Actions · First 300`). A second or later unit with the same title in a window gets ` (2)`, ` (3)` |
| `topic` | primary topic: the one with the most concepts in the unit (ties: the one that comes first in the unit) |
| `topics` | every topic in the unit, most concepts first, `topic` first |
| `level` | the window's level id |
| `rankFrom`, `rankTo` | lowest and highest concept id in the unit (units inside a window are not contiguous in rank) |
| `conceptIds` | exactly 20 ids, ascending by rank |

## Rules that must hold (checked by `node tools/build-units.mjs --check` and the unit tests)

- exactly 50 units of exactly 20;
- the union is exactly ranks 1 to 1,000, with no duplicates and none missing;
- `data/units.json` is byte for byte what the generator makes from `data/concepts.json` (deterministic);
- every concept 1 to 1,000 has a translation in all 14 word files in `data/words/`;
- `node tools/validate-deck.mjs --units` passes: in every one of the 210 language pairs, each unit concept is a card, except where the only reason it is missing is "same word in both languages" (a shared word cannot be a gate). Thin units are listed as notes; the thinnest is unit-07 in ja/zh, 8 of 20, because those numerals are written identically;
- content comes only from the existing concept list: nothing in `data/units.json` except ids, the 15 topic names, level ids, window labels and unit numbers. A scan test rejects emails, URLs, phone numbers and any other text.

## Changing it

Edit `data/concepts.json` or this spec, then run `node tools/build-units.mjs` and commit the regenerated `data/units.json`. Never edit `data/units.json` by hand: the check fails if it differs from the generator.
