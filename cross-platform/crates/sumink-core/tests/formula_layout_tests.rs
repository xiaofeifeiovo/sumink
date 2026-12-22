//! Display-formula segmentation on synthetic ink: a fraction followed by an open integral with
//! a raised limit, rows that sit close only through that raised ink, later insertions and stray
//! taps. The second half covers loose handwriting: sloppy equals signs and fraction bars,
//! underlines, braces, insertions, tall letters, running text and axis labels.
//! Built from simple polylines with a fixed text height, so no local sample is needed.
use sumink_core::*;

const H: f64 = 16.;

fn ink(points: &[(f64, f64)]) -> Stroke {
    pen(points, 2.)
}
fn pen(points: &[(f64, f64)], width: f64) -> Stroke {
    let mut dense = vec![points[0]];
    for w in points.windows(2) {
        let ((x0, y0), (x1, y1)) = (w[0], w[1]);
        let n = ((x1 - x0).hypot(y1 - y0) / 1.5).ceil().max(1.) as usize;
        dense.extend((1..=n).map(|k| {
            let t = k as f64 / n as f64;
            (x0 + t * (x1 - x0), y0 + t * (y1 - y0))
        }));
    }
    let points = dense
        .into_iter()
        .map(|(x, y)| InkPoint {
            x,
            y,
            pressure: 0.5,
        })
        .collect();
    Stroke::new(Id::fresh(), points, width, StrokeColor::BLACK)
}
/// A letter-sized cup (like "u"): open at the top, `w` wide and `h` tall.
fn letter(x: f64, y: f64, w: f64, h: f64) -> Stroke {
    ink(&[
        (x, y),
        (x, y + 0.75 * h),
        (x + 0.25 * w, y + h),
        (x + 0.75 * w, y + h),
        (x + w, y + 0.75 * h),
        (x + w, y),
    ])
}
fn bar(x0: f64, x1: f64, y: f64) -> Stroke {
    ink(&[(x0, y), (x1, y)])
}
fn stem(x: f64, y0: f64, y1: f64) -> Stroke {
    ink(&[(x, y0), (x, y1)])
}
/// An open integral sign: hook to the upper right, long stem, hook to the lower left.
fn integral(x: f64, y: f64, w: f64, h: f64) -> Stroke {
    ink(&[
        (x + w, y + 0.08 * h),
        (x + 0.8 * w, y),
        (x + 0.55 * w, y + 0.06 * h),
        (x + 0.5 * w, y + 0.5 * h),
        (x + 0.45 * w, y + 0.94 * h),
        (x + 0.2 * w, y + h),
        (x, y + 0.92 * h),
    ])
}
/// A pen tap: a single point from a fine pen.
fn tap(x: f64, y: f64) -> Stroke {
    pen(&[(x, y)], 1.)
}

/// An equation row `a b c = d e f` (x 0–94), a side note to its right, and below them the display
/// formula `u = u0 + 1/Γ(α) ∫^t (t−τ)^(α−1) f dτ`, indented. Its numerator, integral and upper limit
/// reach up beside the equation, 0.4h below it; the formula's own row sits 1.7h below it.
struct Scene {
    upper: Vec<Stroke>,
    note: Vec<Stroke>,
    /// Written first, left to right, with the parts below left out.
    formula: Vec<Stroke>,
    /// `u0 +` between `=` and the fraction, written after the rest.
    inserted: Vec<Stroke>,
    /// The integral's upper limit, written after the rest.
    limit: Vec<Stroke>,
    numerator: Stroke,
    denominator: Vec<Stroke>,
    superscript: Stroke,
}
fn scene() -> Scene {
    let row =
        |xs: &[f64], y: f64| -> Vec<Stroke> { xs.iter().map(|&x| letter(x, y, 8., H)).collect() };
    let mut upper = row(&[0., 14., 28.], 0.);
    upper.extend([bar(42., 52., 6.), bar(42., 52., 11.)]);
    upper.extend(row(&[58., 72., 86.], 0.));
    // Smaller and higher, it clears the formula's raised ink by about 1h.
    let note: Vec<_> = [200., 214., 228.]
        .iter()
        .map(|&x| letter(x, -6., 8., 12.))
        .collect();
    let numerator = stem(122., 23., 47.);
    let denominator: Vec<_> = [106., 118., 130.]
        .iter()
        .map(|&x| letter(x, 60., 8., 1.1 * H))
        .collect();
    let superscript = letter(208., 36., 6., 10.);
    let mut formula = vec![
        letter(40., 44., 8., H),
        bar(54., 64., 50.),
        bar(54., 64., 55.),
    ];
    formula.push(bar(104., 140., 52.));
    formula.push(numerator.clone());
    formula.extend(denominator.iter().cloned());
    formula.push(integral(142., 26., 16., 60.));
    formula.extend(row(&[166., 180., 194.], 44.));
    formula.push(superscript.clone());
    formula.extend(row(&[222., 236., 250., 264.], 44.));
    let inserted = vec![
        letter(70., 44., 8., H),
        letter(80., 56., 4., 6.),
        bar(88., 98., 52.),
        stem(93., 47., 57.),
    ];
    let limit = vec![letter(154., 30., 8., H)];
    Scene {
        upper,
        note,
        formula,
        inserted,
        limit,
        numerator,
        denominator,
        superscript,
    }
}
fn board(strokes: Vec<Stroke>) -> Board {
    Board {
        strokes,
        ..Board::default()
    }
}
fn layout(b: &Board) -> Vec<InkBlock> {
    analyze(
        b,
        LayoutOptions {
            text_height: Some(H),
            use_groups: false,
        },
    )
    .blocks
}
fn ids(strokes: &[Stroke]) -> Ids {
    strokes.iter().map(|s| s.id).collect()
}
/// The block partition as sets of stroke ids, independent of writing order.
fn partition(blocks: &[InkBlock]) -> Vec<(InkBlockKind, Ids)> {
    let mut parts: Vec<_> = blocks
        .iter()
        .map(|b| (b.kind, b.stroke_ids.iter().copied().collect::<Ids>()))
        .collect();
    parts.sort_by_key(|p| p.1.iter().next().copied());
    parts
}
fn block_of<'a>(blocks: &'a [InkBlock], s: &Stroke) -> &'a InkBlock {
    blocks
        .iter()
        .find(|b| b.stroke_ids.contains(&s.id))
        .expect("every stroke belongs to a block")
}

#[test]
fn display_formula_with_fraction_and_integral_is_one_block() {
    let s = scene();
    let mut strokes = s.upper.clone();
    strokes.extend(s.note.clone());
    strokes.extend(s.formula.clone());
    strokes.extend(s.limit.clone());
    strokes.extend(s.inserted.clone());
    let blocks = layout(&board(strokes));
    assert_eq!(
        blocks.len(),
        3,
        "upper equation, side note, display formula"
    );

    let upper = block_of(&blocks, &s.upper[0]);
    assert_eq!(upper.kind, InkBlockKind::Formula);
    assert_eq!(
        upper.stroke_ids.iter().copied().collect::<Ids>(),
        ids(&s.upper)
    );

    let note = block_of(&blocks, &s.note[0]);
    assert_eq!(note.kind, InkBlockKind::Text);
    assert_eq!(
        note.stroke_ids.iter().copied().collect::<Ids>(),
        ids(&s.note)
    );

    let formula = block_of(&blocks, &s.formula[0]);
    let mut all = ids(&s.formula);
    all.extend(ids(&s.limit));
    all.extend(ids(&s.inserted));
    assert_eq!(formula.kind, InkBlockKind::Formula);
    assert_eq!(formula.stroke_ids.iter().copied().collect::<Ids>(), all);
    // One row: the fraction, its numerator and denominator, the limit, the superscript and the
    // later `u0 +` all share the formula's single line.
    assert_eq!(formula.lines.len(), 1);
    let line = &formula.lines[0];
    assert!(line.has_fraction && line.has_equals);
    for part in [&s.numerator, &s.superscript, &s.limit[0], &s.inserted[1]]
        .into_iter()
        .chain(&s.denominator)
    {
        assert!(line.stroke_ids.contains(&part.id));
    }
}

#[test]
fn later_insertions_keep_the_same_blocks() {
    let s = scene();
    let base: Vec<_> = s.upper.iter().chain(&s.note).cloned().collect();
    // Written left to right in one go, versus the limit and `u0 +` added afterwards.
    let mut in_order = base.clone();
    in_order.extend(s.formula[..3].iter().cloned());
    in_order.extend(s.inserted.clone());
    // Fraction bar, numerator, denominator and integral, then the limit, then the rest.
    in_order.extend(s.formula[3..9].iter().cloned());
    in_order.extend(s.limit.clone());
    in_order.extend(s.formula[9..].iter().cloned());
    let mut later = base.clone();
    later.extend(s.formula.clone());
    later.extend(s.limit.clone());
    later.extend(s.inserted.clone());
    let expected = partition(&layout(&board(in_order)));
    assert_eq!(expected.len(), 3);
    assert_eq!(partition(&layout(&board(later))), expected);

    // While the formula grows, it stays one block apart from the rows above it.
    let mut growing = base;
    growing.extend(s.formula.clone());
    for extra in s.limit.iter().chain(&s.inserted) {
        growing.push(extra.clone());
        let blocks = layout(&board(growing.clone()));
        assert_eq!(blocks.len(), 3);
        let formula = block_of(&blocks, &s.formula[0]);
        assert!(formula.stroke_ids.contains(&extra.id));
        assert!(!formula.stroke_ids.contains(&s.upper[0].id));
    }
}

#[test]
fn stray_tap_keeps_its_id_but_never_joins_rows() {
    let row = |y: f64| -> Vec<Stroke> {
        [0., 14., 28., 42., 56.]
            .iter()
            .map(|&x| letter(x, y, 8., H))
            .collect()
    };
    // Two rows on one margin, 1.6h apart: above the 1.5h a paragraph may span. The tap sits
    // past the rows' end, 0.3h above the second row: nearest to it, but no letter's dot.
    let first = row(0.);
    let top = 18. + 1.6 * H;
    let second = row(top);
    let dot = tap(80., top - 0.3 * H);
    let mut strokes = first.clone();
    strokes.push(dot.clone());
    strokes.extend(second.clone());
    let blocks = layout(&board(strokes));
    assert_eq!(blocks.len(), 2, "the tap must not bridge the rows");
    let owner = block_of(&blocks, &dot);
    assert!(owner.stroke_ids.contains(&second[0].id));
    // The block still frames every stroke it owns.
    assert!(owner.bounds.y <= dot.bounds.y);
    assert!(owner.lines.iter().any(|l| l.stroke_ids.contains(&dot.id)));
}

#[test]
fn indented_continuation_still_joins_its_derivation() {
    // `a/b = c d e` and below it `= f g h`, the `=` under the first `=`; the fraction's
    // denominator hangs lower at the left, outside the continuation's columns.
    let mut first = vec![
        letter(0., 0., 8., H),
        bar(-2., 12., 19.),
        letter(0., 22., 8., H),
        bar(20., 30., 14.),
        bar(20., 30., 19.),
    ];
    first.extend([36., 50., 64.].iter().map(|&x| letter(x, 9., 8., H)));
    let mut second = vec![bar(20., 30., 42.), bar(20., 30., 47.)];
    second.extend([36., 50., 64.].iter().map(|&x| letter(x, 37., 8., H)));
    let mut strokes = first.clone();
    strokes.extend(second.clone());
    let blocks = layout(&board(strokes));
    assert_eq!(blocks.len(), 1);
    assert_eq!(blocks[0].kind, InkBlockKind::Formula);
    assert_eq!(blocks[0].lines.len(), 2);
}

#[test]
fn leading_equals_continue_the_formula_above_only_nearby() {
    let row = |x, y| {
        vec![
            bar(x, x + 10., y + 5.),
            bar(x, x + 10., y + 10.),
            letter(x + 18., y, 8., H),
            letter(x + 32., y, 8., H),
        ]
    };
    // The equals signs need not line up, but ink that sits far away is never pulled in.
    for (x, y, expected) in [
        (2., 2.75 * H, 1),
        (14., 2.75 * H, 1),
        (2., 3.5 * H, 2),
        (14., 3.5 * H, 2),
        (140., 2.75 * H, 2),
    ] {
        let mut strokes = row(0., 0.);
        strokes.extend(row(x, y));
        let blocks = layout(&board(strokes));
        assert_eq!(blocks.len(), expected, "second row at ({x}, {y})");
        assert!(blocks.iter().all(|b| b.kind == InkBlockKind::Formula));
        assert_eq!(blocks.iter().map(|b| b.lines.len()).sum::<usize>(), 2);
    }
}

#[test]
fn underline_with_text_continuing_past_it_is_not_a_fraction() {
    // An underlined word followed by more words on the same baseline, with the next row right
    // below: the rule spills. A tall stroke at bar level on the other side does not stop that.
    let mut strokes = vec![integral(-24., -20., 16., 60.)];
    strokes.extend([0., 14., 28.].iter().map(|&x| letter(x, 0., 8., H)));
    strokes.push(bar(-2., 38., 19.));
    strokes.extend([50., 64.].iter().map(|&x| letter(x, 0., 8., H)));
    strokes.extend([0., 14., 28.].iter().map(|&x| letter(x, 24., 8., H)));
    let blocks = layout(&board(strokes));
    assert!(blocks
        .iter()
        .flat_map(|b| &b.lines)
        .all(|l| !l.has_fraction));
}

#[test]
fn axis_with_labels_on_different_rows_stays_a_drawing() {
    // A tall open stroke whose neighbours sit on rows far apart is not an operator.
    let strokes = vec![
        stem(40., 0., 80.),
        letter(26., 0., 8., H),
        letter(26., 64., 8., H),
    ];
    let blocks = layout(&board(strokes.clone()));
    let axis = block_of(&blocks, &strokes[0]);
    assert!(matches!(
        axis.kind,
        InkBlockKind::Drawing | InkBlockKind::Diagram
    ));
}

/// Letters of one row, 14 apart.
fn word(x: f64, y: f64, n: usize) -> Vec<Stroke> {
    (0..n)
        .map(|k| letter(x + 14. * k as f64, y, 8., H))
        .collect()
}
fn line_of<'a>(blocks: &'a [InkBlock], s: &Stroke) -> &'a InkLine {
    block_of(blocks, s)
        .lines
        .iter()
        .find(|l| l.stroke_ids.contains(&s.id))
        .expect("the stroke belongs to a line")
}
fn owned(b: &InkBlock) -> Ids {
    b.stroke_ids.iter().copied().collect()
}

#[test]
fn hooked_and_uneven_bars_still_make_an_equals_sign() {
    let pairs = [
        // The pen hooks down before the first bar and up after the second.
        [
            ink(&[(20., 8.), (21., 5.), (29., 5.)]),
            ink(&[(20., 10.), (28., 10.), (29., 7.)]),
        ],
        // A dash above a much longer one.
        [bar(23., 26., 5.), bar(20., 30., 10.)],
        // Both bars tilt.
        [
            ink(&[(20., 7.), (30., 3.5)]),
            ink(&[(20., 12.), (30., 8.5)]),
        ],
    ];
    for (k, pair) in pairs.into_iter().enumerate() {
        let mut strokes = word(0., 0., 1);
        strokes.extend(pair);
        strokes.extend(word(40., 0., 2));
        let blocks = layout(&board(strokes));
        assert_eq!(blocks.len(), 1, "pair {k}");
        assert_eq!(blocks[0].kind, InkBlockKind::Formula, "pair {k}");
        assert!(blocks[0].lines[0].has_equals, "pair {k}");
    }
}

#[test]
fn flat_topped_denominator_is_a_fraction_not_an_equals_sign() {
    // `a 1/Γ b`: the bar and the top of Γ are written one after the other, close and parallel.
    let mut strokes = word(0., 0., 1);
    strokes.push(stem(32., -14., 2.));
    strokes.push(bar(20., 44., 8.));
    strokes.push(bar(26., 38., 13.));
    strokes.push(stem(26., 13., 29.));
    strokes.extend(word(52., 0., 1));
    let blocks = layout(&board(strokes));
    assert_eq!(blocks.len(), 1);
    let line = &blocks[0].lines[0];
    assert!(line.has_fraction && !line.has_equals);
}

#[test]
fn tilted_bar_shorter_than_its_denominator_is_a_fraction() {
    // The bar climbs 0.8h; the letters follow it, so they overlap its bounds but not its ink.
    let level = |x: f64| 31. - 13. * x / 56.;
    let mut strokes: Vec<_> = [6., 20., 34., 48.]
        .map(|x| letter(x, level(x + 4.) - 3. - H, 8., H))
        .to_vec();
    strokes.push(ink(&[(0., level(0.)), (56., level(56.))]));
    // Written without gaps, the denominator reaches past both ends of the bar.
    strokes.extend((0..7).map(|k| {
        let x = -10. + 11. * k as f64;
        letter(x, level(x + 4.) + 3., 8., H)
    }));
    let all = ids(&strokes);
    let blocks = layout(&board(strokes));
    assert_eq!(blocks.len(), 1);
    assert_eq!(blocks[0].lines.len(), 1);
    assert!(blocks[0].lines[0].has_fraction);
    assert_eq!(owned(&blocks[0]), all);
}

#[test]
fn underlines_and_their_notes_stay_with_the_row_above() {
    let wave: Vec<_> = (0..=8)
        .map(|k| (12. * k as f64, if k % 2 == 0 { 24. } else { 29. }))
        .collect();
    // A single straight line right above a note reads as a fraction, so only that one has none.
    for (name, marks, noted) in [
        ("wavy", vec![ink(&wave)], true),
        ("double", vec![bar(0., 94., 23.), bar(2., 96., 28.)], true),
        ("low", vec![bar(0., 94., 32.)], false),
    ] {
        let mut upper = word(0., 0., 7);
        upper.extend(marks);
        if noted {
            // The note names the underlined words; the next row starts below it.
            upper.extend([30., 42., 54.].map(|x| letter(x, 36., 8., 12.)));
        }
        let lower = word(0., 82., 7);
        let mut strokes = upper.clone();
        strokes.extend(lower.clone());
        let blocks = layout(&board(strokes));
        assert_eq!(blocks.len(), 2, "{name}");
        assert_eq!(owned(block_of(&blocks, &upper[0])), ids(&upper), "{name}");
        assert_eq!(owned(block_of(&blocks, &lower[0])), ids(&lower), "{name}");
        for b in &blocks {
            assert_eq!(b.kind, InkBlockKind::Text, "{name}");
            assert!(b.lines.iter().all(|l| !l.has_equals && !l.has_fraction));
        }
    }
}

#[test]
fn double_underline_does_not_reach_for_the_next_row() {
    // The next row starts right below the lines, which must not turn into a fraction bar.
    let mut upper = word(0., 0., 7);
    upper.extend([bar(0., 60., 24.), bar(-2., 62., 30.)]);
    let lower = word(0., 40., 7);
    let mut strokes = upper.clone();
    strokes.extend(lower.clone());
    let blocks = layout(&board(strokes));
    let (a, b) = (line_of(&blocks, &upper[0]), line_of(&blocks, &lower[0]));
    assert_eq!(a.stroke_ids.iter().copied().collect::<Ids>(), ids(&upper));
    assert_eq!(b.stroke_ids.iter().copied().collect::<Ids>(), ids(&lower));
    assert!(!a.has_fraction && !a.has_equals);
}

#[test]
fn tall_letters_belong_to_their_words() {
    // Two touching f, 2.8h tall, inside a word; neither is an operator.
    let f = |x: f64| {
        ink(&[
            (x + 9., -10.),
            (x + 6., -14.),
            (x + 3., -9.),
            (x, 14.),
            (x - 1., 31.),
        ])
    };
    let mut strokes = word(0., 0., 3);
    strokes.extend([f(44.), f(52.)]);
    strokes.extend(word(66., 0., 3));
    let all = ids(&strokes);
    let blocks = layout(&board(strokes));
    assert_eq!(blocks.len(), 1);
    assert_eq!(blocks[0].kind, InkBlockKind::Text);
    assert_eq!(blocks[0].lines.len(), 1);
    assert_eq!(owned(&blocks[0]), all);
}

#[test]
fn rows_behind_a_brace_are_one_block() {
    // Three rows, 2h apart and indented differently, of which only one has an equals sign.
    let mut strokes = vec![ink(&[
        (10., 0.),
        (5., 4.),
        (4., 50.),
        (0., 56.),
        (4., 62.),
        (5., 108.),
        (10., 112.),
    ])];
    strokes.extend(word(20., 0., 3));
    strokes.extend([bar(64., 74., 5.), bar(64., 74., 10.)]);
    strokes.extend(word(80., 0., 2));
    strokes.extend(word(40., 48., 4));
    strokes.extend(word(24., 96., 5));
    let apart = word(0., 170., 5);
    let braced = ids(&strokes);
    strokes.extend(apart.clone());
    let blocks = layout(&board(strokes.clone()));
    assert_eq!(blocks.len(), 2);
    let system = block_of(&blocks, &strokes[0]);
    assert_eq!(system.kind, InkBlockKind::Formula);
    assert_eq!(system.lines.len(), 3);
    assert_eq!(owned(system), braced);
    assert_eq!(owned(block_of(&blocks, &apart[0])), ids(&apart));
}

#[test]
fn words_inserted_with_a_slanted_stroke_join_their_row() {
    let row = word(0., 0., 12);
    // Drawn afterwards from below the row to the words written beside it.
    let mut inserted = vec![ink(&[(70., 18.), (92., 72.)])];
    inserted.extend(word(98., 56., 4));
    let mut strokes = row.clone();
    strokes.extend(inserted);
    let all = ids(&strokes);
    let blocks = layout(&board(strokes));
    assert_eq!(blocks.len(), 1);
    assert_eq!(blocks[0].kind, InkBlockKind::Text);
    assert_eq!(owned(&blocks[0]), all);
}

#[test]
fn running_text_keeps_together_and_ends_at_a_short_row() {
    // Long tails close most gaps between rows, so the one row without them looks far from the
    // next. The fifth row stops early: the sixth starts another paragraph.
    let pitch = 1.9 * H;
    let rows: Vec<_> = (0..8)
        .map(|k| {
            let y = k as f64 * pitch;
            let mut row = word(0., y, if k == 4 { 13 } else { 22 });
            if k != 2 {
                row.push(stem(90., y + 10., y + 28.));
            }
            row
        })
        .collect();
    let blocks = layout(&board(rows.concat()));
    assert_eq!(blocks.len(), 2);
    assert_eq!(
        owned(block_of(&blocks, &rows[0][0])),
        ids(&rows[..5].concat())
    );
    assert_eq!(
        owned(block_of(&blocks, &rows[5][0])),
        ids(&rows[5..].concat())
    );
    assert!(blocks.iter().all(|b| b.kind == InkBlockKind::Text));
}

#[test]
fn narrow_passage_below_a_wide_one_is_not_cut_into_rows() {
    let passage = |y: f64, letters: usize| -> Vec<Stroke> {
        (0..4)
            .flat_map(|k| word(0., y + 1.9 * H * k as f64, letters))
            .collect()
    };
    // Every row of the second passage stops short of where the first one wraps.
    let wide = passage(0., 22);
    let narrow = passage(170., 13);
    let blocks = layout(&board([wide.clone(), narrow.clone()].concat()));
    assert_eq!(blocks.len(), 2);
    assert_eq!(owned(block_of(&blocks, &wide[0])), ids(&wide));
    assert_eq!(owned(block_of(&blocks, &narrow[0])), ids(&narrow));
}

#[test]
fn axes_keep_their_labels_and_are_no_fraction_bar() {
    let note = word(0., 60., 4);
    // Crossing axes with a curve; ink on both sides of the horizontal one.
    let mut plot = vec![
        stem(110., 0., 160.),
        ink(&[(100., 130.), (260., 128.)]),
        ink(&[(110., 120.), (150., 60.), (200., 40.), (250., 36.)]),
    ];
    // A tick label left of the axis, on the note's row, and two below the other axis.
    plot.push(letter(96., 60., 8., H));
    plot.extend([letter(150., 134., 8., H), letter(200., 134., 8., H)]);
    plot.push(letter(170., 108., 8., H));
    let mut strokes = note.clone();
    strokes.extend(plot.clone());
    let blocks = layout(&board(strokes));
    assert_eq!(blocks.len(), 2);
    let drawing = block_of(&blocks, &plot[0]);
    assert!(!matches!(
        drawing.kind,
        InkBlockKind::Text | InkBlockKind::Formula
    ));
    assert_eq!(owned(drawing), ids(&plot));
    assert_eq!(owned(block_of(&blocks, &note[0])), ids(&note));
}
