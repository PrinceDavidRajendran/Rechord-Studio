---
name: chord-number-notation
description: Convert, transpose, analyze, and generate chord progressions using Roman numerals and the Nashville Number System. Use when the user asks to write key-independent chord charts, convert chord letters to scale-degree numbers or Roman numerals, handle altered or secondary dominant chords like III7 vs iii7, transpose progressions across keys, or identify harmonic patterns like I-IV-V, I-V-vi-IV, or ii-V-I.
---
# Chord Number Notation

Convert between letter-based chord progressions, Roman numeral analysis, and the Nashville Number System so chord progressions remain key-independent, easy to transpose, and consistent across music theory and session charts.

## When to Use

- Converting letter chord progressions (such as C - G - Am - F) into Roman numerals (I - V - vi - IV) or Nashville numbers (1 - 5 - 6 - 4)
- Distinguishing between diatonic seventh chords and altered or secondary dominant chords (such as `iii7` for Bm7 vs `III7` for B7 in the key of G)
- Transposing a progression from one key to another using scale degrees
- Generating chord charts, lead sheets, or harmonic analysis in music software or AI tools
- Identifying common diatonic progressions and harmonic movement

## Steps

### 1. Map Scale Degrees to Diatonic Qualities

Number chords 1 through 7 based on the harmonized major scale of the active key. Repeat at 1 (or I) an octave higher rather than using numbers above 7.

| Scale Degree | Roman Numeral | Nashville Number | Diatonic Chord Quality | Example in C Major | Example in G Major |
| --- | --- | --- | --- | --- | --- |
| 1st | I | 1 | Major | C | G |
| 2nd | ii | 2 | Minor | Dm | Am |
| 3rd | iii | 3 | Minor | Em | Bm |
| 4th | IV | 4 | Major | F | C |
| 5th | V | 5 | Major | G | D |
| 6th | vi | 6 | Minor | Am | Em |
| 7th | vii° | 7° (or 7dim) | Diminished | Bdim | F#dim |

### 2. Apply System Formatting Rules

Choose the target dialect based on the user's context, or provide both when building general music utilities:

- **Roman Numeral Notation (Theory and Analysis):** Encode the triad quality directly in the case of the Roman numeral. Use uppercase for major triads (`I`, `IV`, `V`), lowercase for minor triads (`ii`, `iii`, `vi`), and append `°` or `dim` for diminished triads (`vii°`). Append seventh and higher extensions directly to the numeral (`Imaj7`, `ii7`, `iii7`, `V7`).
- **Altered & Non-Diatonic Qualities in Roman Numerals (`III7` vs `iii7`):** Always match the Roman numeral case to the actual chord's triad quality, even when it overrides the default diatonic quality of that scale degree:
  - **Diatonic minor 7th on the 3rd degree:** Keep lowercase (for example, in G major, `Bm7` is **`iii7`**).
  - **Major or Dominant 7th on a normally minor degree (Secondary Dominants):** Switch the numeral to uppercase so the major triad quality is explicit (for example, in G major, `B7` is **`III7`**, `A7` is **`II7`**, and `E7` is **`VI7`**).
  - **Minor chord on a normally major degree (Borrowed Chords):** Switch the numeral to lowercase (for example, in G major, `Cm` is **`iv`**).
- **Nashville Number System (Session and Live Charts):** Use plain Arabic numerals `1` through `7`. Assume default diatonic chord qualities from the key (2, 3, and 6 are minor by default) and explicitly mark non-diatonic quality overrides (for example, `3m7` or `3-7` for `Bm7` vs `37` or `3dom7` for `B7` in G major).

### 3. Recognize and Apply Core Progression Archetypes

Use these foundational patterns when analyzing songs, generating accompaniments, or labeling progressions:

1. **I - IV - V (1 - 4 - 5):** Blues, rock, and folk backbone (for example, G - C - D in the key of G).
2. **I - V - vi - IV (1 - 5 - 6 - 4):** Modern pop loop ("the axis", such as C - G - Am - F in the key of C).
3. **vi - IV - I - V (6 - 4 - 1 - 5):** Melancholy or epic rotation of the pop loop starting on the relative minor (Am - F - C - G in the key of C).
4. **ii - V - I (2 - 5 - 1):** Core jazz cadence built on falling fifths (Dm7 - G7 - Cmaj7 in the key of C).
5. **12-Bar Blues:** Three four-bar phrases following `I - I - I - I / IV - IV - I - I / V - IV - I - I`, typically voiced with dominant 7th chords on every degree.

### 4. Transpose Across Keys

To transpose any progression:

1. Determine the source key and convert each letter chord to its scale-degree numeral (1 through 7).
2. Record the exact case (major vs minor override) and extensions (such as `iii7` vs `III7`).
3. Map each numeral to the corresponding scale degree of the target key while preserving the exact chord quality and extensions.

Example transposition of `I - III7 - vi - IV`:

- **Key of G:** G - B7 - Em - C
- **Key of C:** C - E7 - Am - F
- **Key of D:** D - F#7 - Bm - G

## Gotchas

- **Never confuse `iii7` with `III7`:** Lowercase `iii7` is a minor seventh chord (`Bm7` in G major), whereas uppercase `III7` is a major-quality dominant seventh chord (`B7` in G major). Always inspect whether the chord has a minor symbol (`m` or `-`) before choosing the Roman numeral case.
- **Never use numerals past vii° (or 7):** Scale degrees wrap back to I (or 1) at the octave. Do not write `VIII` or `ix` for chords; use `I` or `ii` and denote chord extensions (such as `add9` or `9`) separately.
- **Do not mix case rules between systems:** Roman numerals rely on uppercase/lowercase to distinguish major and minor (`III7` vs `iii7`), whereas standard Nashville numbers use Arabic numerals (`37` vs `3m7` / `3-7`).
- **Distinguish IV from V carefully:** `V` is built on the 5th scale degree (one step above `IV`) and carries the dominant tension pulling back to `I`, whereas `IV` feels like a lateral subdominant move away from home.