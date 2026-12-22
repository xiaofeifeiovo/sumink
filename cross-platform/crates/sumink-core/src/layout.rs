use crate::{bounding_rect, Board, Id, Ids, Point, Rect, Stroke};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use InkBlockKind::*;
#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum InkBlockKind {
    Text,
    Formula,
    Drawing,
    Diagram,
    Image,
    Figure,
}
impl InkBlockKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Text => "text",
            Formula => "formula",
            Drawing => "drawing",
            Diagram => "diagram",
            Image => "image",
            Figure => "figure",
        }
    }
    fn writing(self) -> bool {
        matches!(self, Text | Formula)
    }
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct InkLine {
    pub bounds: Rect,
    pub stroke_ids: Vec<Id>,
    pub kind: InkBlockKind,
    pub has_fraction: bool,
    pub has_equals: bool,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct InkBlock {
    pub kind: InkBlockKind,
    pub bounds: Rect,
    pub stroke_ids: Vec<Id>,
    pub image_ids: Vec<Id>,
    pub lines: Vec<InkLine>,
    pub children: Vec<InkBlock>,
}
impl InkBlock {
    pub fn ids(&self) -> Ids {
        self.stroke_ids
            .iter()
            .chain(&self.image_ids)
            .copied()
            .collect()
    }
}
#[derive(Default, Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct LayoutOptions {
    pub text_height: Option<f64>,
    pub use_groups: bool,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayoutResult {
    pub blocks: Vec<InkBlock>,
    pub text_height: f64,
}
fn median(mut values: Vec<f64>) -> f64 {
    values.sort_by(f64::total_cmp);
    values.get(values.len() / 2).copied().unwrap_or(0.)
}
fn gap(a: Rect, b: Rect) -> f64 {
    let dx = (a.min_x() - b.max_x()).max(b.min_x() - a.max_x()).max(0.);
    let dy = (a.min_y() - b.max_y()).max(b.min_y() - a.max_y()).max(0.);
    dx.hypot(dy)
}
fn area(rs: impl IntoIterator<Item = Rect>) -> Rect {
    rs.into_iter().fold(Rect::null(), Rect::union)
}
fn span(r: Rect) -> f64 {
    r.width.max(r.height)
}
pub fn estimate_text_height(strokes: &[Stroke]) -> f64 {
    if strokes.is_empty() {
        return 24.;
    }
    let h0 = median(strokes.iter().map(|s| span(s.bounds)).collect()).clamp(4., 400.);
    let mut heights = vec![];
    let mut run = Rect::null();
    for s in strokes {
        let b = s.bounds;
        if span(b) <= 4. * h0
            && !run.is_null()
            && gap(run, b) <= 0.3 * h0
            && run.union(b).height <= 2. * h0
        {
            run = run.union(b)
        } else {
            if !run.is_null() {
                heights.push(run.height)
            }
            run = if span(b) > 4. * h0 { Rect::null() } else { b }
        }
    }
    if !run.is_null() {
        heights.push(run.height)
    }
    if heights.is_empty() {
        return h0;
    }
    let few = heights.len() < 4;
    let h = median(heights).clamp(0.5 * h0, 3. * h0);
    if few {
        h.min(32.)
    } else {
        h
    }
}
pub fn reading_order(rs: &[Rect]) -> Vec<usize> {
    fn cut(rs: &[Rect], mut items: Vec<usize>) -> Vec<usize> {
        if items.len() < 2 {
            return items;
        }
        for rows in [true, false] {
            let lo = |i: usize| if rows { rs[i].min_y() } else { rs[i].min_x() };
            let hi = |i: usize| if rows { rs[i].max_y() } else { rs[i].max_x() };
            let mut sorted = items.clone();
            sorted.sort_by(|a, b| lo(*a).total_cmp(&lo(*b)));
            let mut end = hi(sorted[0]);
            let mut best = 0.;
            let mut split = 0;
            for (k, &i) in sorted.iter().enumerate().skip(1) {
                if lo(i) - end > best {
                    best = lo(i) - end;
                    split = k
                }
                end = end.max(hi(i))
            }
            if split > 0 {
                let right = sorted.split_off(split);
                let mut result = cut(rs, sorted);
                result.extend(cut(rs, right));
                return result;
            }
        }
        items.sort_by(|&a, &b| {
            rs[a]
                .y
                .total_cmp(&rs[b].y)
                .then(rs[a].x.total_cmp(&rs[b].x))
        });
        items
    }
    cut(rs, (0..rs.len()).collect())
}
#[derive(Clone)]
struct UnionFind(Vec<usize>);
impl UnionFind {
    fn new(n: usize) -> Self {
        Self((0..n).collect())
    }
    fn root(&self, mut i: usize) -> usize {
        while self.0[i] != i {
            i = self.0[i]
        }
        i
    }
    fn union(&mut self, a: usize, b: usize) {
        let a = self.root(a);
        let b = self.root(b);
        self.0[a.max(b)] = a.min(b)
    }
    fn groups(&self, items: impl IntoIterator<Item = usize>) -> Vec<Vec<usize>> {
        let mut map = BTreeMap::<_, Vec<_>>::new();
        for i in items {
            map.entry(self.root(i)).or_default().push(i)
        }
        let mut groups: Vec<_> = map.into_values().collect();
        groups.sort_by_key(|v| v[0]);
        groups
    }
}
/// Stroke bounds are indexed by cells. Wide queries and unusually large contours
/// use their cell spans directly so sparse coordinates cannot allocate a huge grid.
struct Grid {
    cell: f64,
    entries: Vec<(usize, [i64; 4])>,
    buckets: HashMap<(i64, i64), Vec<usize>>,
    oversized: Vec<usize>,
}
impl Grid {
    fn new(cell: f64, items: impl IntoIterator<Item = (usize, Rect)>) -> Self {
        let mut g = Self {
            cell: cell.max(1.),
            entries: vec![],
            buckets: HashMap::new(),
            oversized: vec![],
        };
        for (id, rect) in items {
            if rect.is_null() {
                continue;
            }
            let span = g.span(rect);
            let pos = g.entries.len();
            g.entries.push((id, span));
            if Self::is_large(span) {
                g.oversized.push(pos);
            } else {
                for x in span[0]..=span[1] {
                    for y in span[2]..=span[3] {
                        g.buckets.entry((x, y)).or_default().push(pos);
                    }
                }
            }
        }
        g
    }
    fn span(&self, r: Rect) -> [i64; 4] {
        [r.min_x(), r.max_x(), r.min_y(), r.max_y()].map(|v| (v / self.cell).floor() as i64)
    }
    fn is_large([x, end, y, bottom]: [i64; 4]) -> bool {
        (end.saturating_sub(x).saturating_add(1))
            .saturating_mul(bottom.saturating_sub(y).saturating_add(1))
            > 4096
    }
    fn query(&self, r: Rect) -> Vec<usize> {
        if r.is_null() {
            return vec![];
        }
        let span = self.span(r);
        let [x, end, y, bottom] = span;
        let ordered = |candidates: Vec<usize>| {
            let mut hits: Vec<_> = candidates
                .into_iter()
                .filter_map(|pos| {
                    let (id, s) = self.entries[pos];
                    (s[0] <= end && x <= s[1] && s[2] <= bottom && y <= s[3]).then_some((
                        s[0].max(x),
                        s[2].max(y),
                        pos,
                        id,
                    ))
                })
                .collect();
            hits.sort_unstable();
            hits.into_iter().map(|(_, _, _, id)| id).collect()
        };
        if Self::is_large(span) {
            return ordered((0..self.entries.len()).collect());
        }
        let mut seen = HashSet::new();
        let mut found = vec![];
        for col in x..=end {
            for row in y..=bottom {
                if let Some(items) = self.buckets.get(&(col, row)) {
                    for &pos in items {
                        if seen.insert(pos) {
                            found.push(pos)
                        }
                    }
                }
            }
        }
        if self.oversized.is_empty() {
            found.into_iter().map(|pos| self.entries[pos].0).collect()
        } else {
            found.extend(&self.oversized);
            ordered(found)
        }
    }
}
#[derive(Clone, Copy, PartialEq)]
enum Role {
    Text,
    Rule,
    Graphic,
    /// Underlines, insertion marks and row braces: they follow the rows they point at and never
    /// shape a row themselves.
    Mark,
}
impl Role {
    fn writing(self) -> bool {
        matches!(self, Role::Text | Role::Rule)
    }
}
/// A long, roughly horizontal stroke that turns up and down at least three times.
fn is_wavy(ps: &[Point], raw: Rect, total: f64, h: f64) -> bool {
    if raw.width < 2. * h || raw.width < 0.75 * total || raw.height > 0.35 * raw.width {
        return false;
    }
    let (mut turns, mut up, mut extreme) = (0, None, ps[0].y);
    for p in ps {
        let rising = p.y < extreme;
        if up == Some(rising) {
            extreme = p.y
        } else if (p.y - extreme).abs() >= 0.1 * h {
            turns += up.is_some() as usize;
            up = Some(rising);
            extreme = p.y
        }
    }
    turns >= 3
}
#[derive(Clone)]
struct Line {
    strokes: Vec<usize>,
    r: Rect,
    frac: bool,
    eq: bool,
    kind: InkBlockKind,
    /// Stray taps, underlines with their notes, and insertions kept with this line; they never
    /// decide which lines join.
    extras: Vec<usize>,
    /// The brace that gathers this line with others; the topmost of them carries its stroke.
    brace: Option<usize>,
    carried: Option<usize>,
}
impl Line {
    /// Every stroke the line owns.
    fn ink(&self) -> impl Iterator<Item = usize> + Clone + '_ {
        self.strokes.iter().chain(&self.extras).copied()
    }
}
#[derive(Clone)]
struct Graphic {
    strokes: Vec<usize>,
    r: Rect,
    labels: Vec<Line>,
}
struct Analyzer<'a> {
    b: &'a Board,
    h: f64,
    r: Vec<Rect>,
    samples: Vec<Vec<Point>>,
    length: Vec<f64>,
    straight: Vec<bool>,
    role: Vec<Role>,
    operator: Vec<bool>,
    frac: Vec<bool>,
    eq: Vec<bool>,
    runs: Vec<Vec<usize>>,
    wires: BTreeSet<usize>,
    /// Slanted strokes drawn from a row to words written beside it afterwards.
    carets: Vec<usize>,
    glyph: UnionFind,
    gr: Vec<Rect>,
}
impl<'a> Analyzer<'a> {
    fn new(b: &'a Board, h: f64) -> Self {
        let n = b.strokes.len();
        let r: Vec<_> = b.strokes.iter().map(|s| s.bounds).collect();
        let mut a = Self {
            b,
            h,
            gr: r.clone(),
            r,
            samples: vec![],
            length: vec![],
            straight: vec![],
            role: vec![],
            operator: vec![false; n],
            frac: vec![false; n],
            eq: vec![false; n],
            runs: vec![],
            wires: BTreeSet::new(),
            carets: vec![],
            glyph: UnionFind::new(n),
        };
        for s in &b.strokes {
            let ps: Vec<_> = s.points.iter().map(|p| p.location()).collect();
            let total = ps.windows(2).map(|w| w[0].distance(w[1])).sum::<f64>();
            let first = ps[0];
            let last = ps[ps.len() - 1];
            let chord = first.distance(last);
            let straight = total >= h && chord >= 0.93 * total;
            let raw = bounding_rect(&ps);
            // The pen often hooks where a bar starts or ends, so its length exceeds its width.
            let flat = total >= h
                && ((raw.width >= 0.9 * total && raw.height <= 0.2 * raw.width)
                    || (raw.width >= 0.8 * total && raw.height <= 0.3 * raw.width));
            let horiz =
                (straight && (last.y - first.y).abs() <= 0.27 * (last.x - first.x).abs()) || flat;
            let r = s.bounds;
            let graphic = (r.width.min(r.height) > 1.6 * h && chord < 0.4 * h)
                || r.height > 2.4 * h
                || (r.width > 3. * h && r.height > 1.7 * h)
                || (straight && !horiz && total > 3. * h);
            a.role.push(if is_wavy(&ps, raw, total, h) {
                Role::Mark
            } else if graphic {
                Role::Graphic
            } else if horiz {
                Role::Rule
            } else {
                Role::Text
            });
            let mut samples: Vec<_> = ps.iter().step_by((ps.len() / 48).max(1)).copied().collect();
            if samples.last() != Some(&last) {
                samples.push(last)
            }
            a.samples.push(samples);
            a.length.push(total);
            a.straight.push(straight)
        }
        a
    }
    fn indices(&self) -> std::ops::Range<usize> {
        0..self.r.len()
    }
    fn grid(&self, cell: f64, items: impl IntoIterator<Item = usize>) -> Grid {
        Grid::new(cell, items.into_iter().map(|i| (i, self.r[i])))
    }
    fn distance(&self, a: &[usize], b: &[usize]) -> f64 {
        let mut best = f64::INFINITY;
        for &i in a {
            for &j in b {
                if gap(self.r[i], self.r[j]) >= best {
                    continue;
                }
                let pens = (self.b.strokes[i].width + self.b.strokes[j].width) / 2.;
                for &p in &self.samples[i] {
                    for &q in &self.samples[j] {
                        best = best.min((p.distance(q) - pens).max(0.))
                    }
                }
            }
        }
        best
    }
    fn merge(&mut self, a: usize, b: usize, max: f64) {
        let a = self.glyph.root(a);
        let b = self.glyph.root(b);
        if a != b {
            let r = self.gr[a].union(self.gr[b]);
            if r.height <= max {
                self.glyph.union(a, b);
                self.gr[a.min(b)] = r
            }
        }
    }
    fn find_equals_signs(&mut self) {
        let h = self.h;
        let grid = self.grid(2. * h, self.indices().filter(|&i| self.role[i].writing()));
        // Height of a bar, and whether it is drawn cleanly: hooks and very short strokes also occur
        // inside characters, so a pair with such a bar must stand clear of other ink, and the
        // newest stroke may still turn out to be part of a character.
        let bars: Vec<_> = self
            .indices()
            .map(|i| {
                let ps = &self.samples[i];
                let (a, b) = (ps[0], ps[ps.len() - 1]);
                let len = self.length[i];
                let raw = bounding_rect(ps);
                let clean = len >= 0.2 * h
                    && a.distance(b) >= 0.7 * len
                    && (a.y - b.y).abs() <= 0.5 * (a.x - b.x).abs();
                let rough =
                    len >= 0.06 * h && raw.width >= 0.6 * len && raw.height <= 0.5 * raw.width;
                (self.role[i].writing() && (clean || rough))
                    .then(|| (ps.iter().map(|p| p.y).sum::<f64>() / ps.len() as f64, clean))
            })
            .collect();
        for i in 0..self.r.len().saturating_sub(1) {
            let j = i + 1;
            let (Some((y, tidy)), Some((z, neat))) = (bars[i], bars[j]) else {
                continue;
            };
            let a = self.r[i];
            let b = self.r[j];
            let (left, right) = (a.x.max(b.x), a.max_x().min(b.max_x()));
            let overlap = right - left;
            let g = (y - z).abs();
            let (short, long) = (
                self.length[i].min(self.length[j]),
                self.length[i].max(self.length[j]),
            );
            if overlap < 0.5 * a.width.min(b.width)
                || g < 0.08 * h
                || g > 1.1 * h
                || short < 0.25 * long
                || long < 0.2 * h
            {
                continue;
            }
            let inked = |zone: Rect| {
                grid.query(zone).iter().any(|&k| {
                    k != i && k != j && self.samples[k].iter().any(|&p| zone.contains_point(p))
                })
            };
            let around = Rect::new(left + 0.1 * overlap, y.min(z) - g, 0.8 * overlap, 3. * g);
            if inked(around)
                || !(tidy && neat && short >= 0.4 * long)
                    && (j + 1 == self.r.len() || inked(a.union(b).inset_by(-0.15 * h, -0.3 * h)))
            {
                continue;
            }
            // Ink right above the pair tells an underline by its width; ink on both sides of an
            // uneven pair is a fraction whose denominator starts with a flat top, as in 1/Γ.
            let (top, bottom) = if y < z { (a, b) } else { (b, a) };
            let beside = |bar: Rect, y: f64, height: f64| {
                let zone = Rect::new(bar.x - 0.1 * h, y, bar.width + 0.2 * h, height);
                grid.query(zone)
                    .into_iter()
                    .filter(|&k| k != i && k != j && span(self.r[k]) >= 0.18 * h)
                    .filter(|&k| self.samples[k].iter().any(|&p| zone.contains_point(p)))
                    .collect::<Vec<_>>()
            };
            let over = beside(top, y.min(z) - 0.5 * h, 0.5 * h);
            // Too long for an equals sign, the pair may hang a little below its words.
            let hung = if short >= 2.2 * h {
                beside(top, y.min(z) - 1.2 * h, 1.2 * h)
            } else {
                vec![]
            };
            if short >= 1.2 * h
                && (self.covered(&over, left, right) >= 0.6
                    || self.covered(&hung, left, right) >= 0.6)
            {
                self.role[i] = Role::Mark;
                self.role[j] = Role::Mark
            } else if long <= 2.5 * h
                && g <= 0.7 * h
                && (short >= 0.6 * long
                    || over.is_empty()
                    || beside(bottom, y.max(z), 0.5 * h).is_empty())
            {
                self.eq[i] = true;
                self.eq[j] = true;
                self.merge(i, j, f64::INFINITY)
            }
        }
    }
    /// Share of the span `left..right` that the given strokes stretch over, gaps included.
    fn covered(&self, strokes: &[usize], left: f64, right: f64) -> f64 {
        let ink = area(strokes.iter().map(|&k| self.r[k]));
        if ink.is_null() {
            return 0.;
        }
        (ink.max_x().min(right) - ink.x.max(left)) / (right - left).max(1.)
    }
    /// Height of a roughly horizontal stroke at `x`, so tilted bars are tested where the ink is.
    fn level(&self, i: usize, x: f64) -> f64 {
        self.samples[i]
            .iter()
            .min_by(|a, b| (a.x - x).abs().total_cmp(&(b.x - x).abs()))
            .unwrap()
            .y
    }
    // Test both sides of each rule before binding numerator and denominator.
    fn resolve_rules(&mut self) {
        let h = self.h;
        let grid = self.grid(2. * h, self.indices().filter(|&i| self.role[i].writing()));
        let graphics = self.grid(
            4. * h,
            self.indices().filter(|&i| self.role[i] == Role::Graphic),
        );
        let mut rules: Vec<_> = self
            .indices()
            .filter(|&i| self.role[i] == Role::Rule && !self.eq[i])
            .collect();
        rules.sort_by(|&i, &j| self.length[j].total_cmp(&self.length[i]));
        for i in rules {
            let r = self.r[i];
            let near: Vec<_> = grid
                .query(r.inset_by(-2. * h, -0.8 * h))
                .into_iter()
                .filter(|&k| k != i)
                .collect();
            // Any ink at bar level, a tall operator included, separates the bar from ink beyond it.
            let walls: Vec<_> = near
                .iter()
                .copied()
                .chain(graphics.query(r.inset_by(-h, -0.8 * h)))
                .collect();
            let mut sides = [vec![], vec![]];
            for &s in &near {
                let b = self.r[s];
                let y = self.level(i, b.mid_x().clamp(r.x, r.max_x()));
                if b.max_y() <= y + 0.08 * h && b.max_y() >= y.min(r.y) - 0.8 * h {
                    sides[0].push(s)
                } else if b.y >= y - 0.08 * h && b.y <= y.max(r.max_y()) + 0.8 * h {
                    sides[1].push(s)
                }
            }
            let mut spills = false;
            for side in &mut sides {
                side.sort_by(|&a, &b| self.r[a].x.total_cmp(&self.r[b].x));
                let mut held = vec![];
                // Strokes written without a gap are one operand, which may overhang the bar a little.
                let mut rest = &side[..];
                while !rest.is_empty() {
                    let mut end = self.r[rest[0]].max_x();
                    let n = 1 + rest[1..]
                        .iter()
                        .take_while(|&&s| {
                            let joined = self.r[s].x - end <= 0.3 * h;
                            end = end.max(self.r[s].max_x());
                            joined
                        })
                        .count();
                    let (chain, after) = rest.split_at(n);
                    rest = after;
                    let c = area(chain.iter().map(|&s| self.r[s]));
                    let shared = c.max_x().min(r.max_x()) - c.x.max(r.x);
                    if shared >= 0.6 * c.width
                        && r.x - c.x <= 0.9 * h
                        && c.max_x() - r.max_x() <= 0.9 * h
                    {
                        held.extend(chain);
                        continue;
                    }
                    for &s in chain {
                        let b = self.r[s];
                        if b.max_x() < r.x - h || b.x > r.max_x() + h {
                            continue;
                        }
                        if b.max_x().min(r.max_x() + 0.3 * h) - b.x.max(r.x - 0.3 * h)
                            >= 0.5 * b.width.max(1.)
                        {
                            held.push(s)
                        } else if b.height >= 0.4 * h {
                            let mid = b.mid_x();
                            let (lo, hi) = if mid < r.mid_x() {
                                (mid, r.x)
                            } else {
                                (r.max_x(), mid)
                            };
                            spills |= !walls.iter().any(|&k| {
                                let t = self.r[k];
                                k != s
                                    && t.mid_x() > lo
                                    && t.mid_x() < hi
                                    && t.y <= r.mid_y() + 0.25 * h
                                    && t.max_y() >= r.mid_y() - 0.25 * h
                            })
                        }
                    }
                }
                *side = held
            }
            let [above, below] = sides;
            // An underline may also hang a little lower, where only a dash would have ink beside it.
            let hangs = || {
                let zone = Rect::new(r.x, r.y - 1.2 * h, r.width, 1.2 * h);
                let over: Vec<_> = grid
                    .query(zone)
                    .into_iter()
                    .filter(|&k| k != i && self.r[k].mid_y() < r.y && self.r[k].max_y() >= zone.y)
                    .collect();
                self.covered(&over, r.x, r.max_x()) >= 0.6
                    && !walls.iter().any(|&k| {
                        let t = self.r[k];
                        gap(t, r) <= 0.6 * h
                            && (t.max_x() <= r.x || t.x >= r.max_x())
                            && t.y < r.max_y()
                            && t.max_y() > r.y
                    })
            };
            let operands = area(above.iter().chain(&below).map(|&s| self.r[s]));
            let substantial =
                |i: &usize| self.role[*i] == Role::Text && span(self.r[*i]) >= 0.18 * h;
            // A long line that ends at a drawing, or that a drawing crosses, is part of it.
            let ends = [self.samples[i][0], *self.samples[i].last().unwrap()];
            if self.length[i] > 3. * h
                && graphics
                    .query(r.inset_by(-0.4 * h, -0.4 * h))
                    .iter()
                    .any(|&j| {
                        let joins = |p: &Point| ends.iter().any(|end| p.distance(*end) < 0.4 * h);
                        let crosses = |w: &[Point]| {
                            let side = |p: Point| p.y - self.level(i, p.x);
                            let x = (w[0].x + w[1].x) / 2.;
                            x > r.x + 0.4 * h
                                && x < r.max_x() - 0.4 * h
                                && side(w[0]) * side(w[1]) < 0.
                        };
                        self.samples[j].iter().any(joins) || self.samples[j].windows(2).any(crosses)
                    })
            {
                self.role[i] = Role::Graphic
            } else if !spills
                && above.iter().any(substantial)
                && below.iter().any(substantial)
                && operands.width >= 0.5 * r.width
            {
                self.frac[i] = true;
                for s in above.into_iter().chain(below) {
                    self.merge(i, s, f64::INFINITY)
                }
            } else if self.length[i] >= 2.2 * h && hangs() {
                self.role[i] = Role::Mark
            } else if !above.is_empty() {
                for s in above {
                    self.merge(i, s, f64::INFINITY)
                }
            } else if self.length[i] >= 4. * h
                || graphics
                    .query(r.inset_by(-0.5 * h, -0.5 * h))
                    .iter()
                    .any(|&j| self.distance(&[i], &[j]) <= 0.5 * h)
            {
                self.role[i] = Role::Graphic
            }
        }
    }

    // Promote short pen lifts only inside a component with several independent nodes.
    fn resolve_networks(&mut self) {
        let h = self.h;
        let wires: Vec<_> = self
            .indices()
            .filter(|&i| {
                self.role[i] == Role::Graphic
                    && self.straight[i]
                    && self.r[i].width > 8. * h
                    && self.r[i].height < h
            })
            .collect();
        if wires.is_empty() {
            return;
        }
        let grid = self.grid(3. * h, self.indices());
        let mut seen = BTreeSet::new();
        for wire in wires {
            if !seen.insert(wire) {
                continue;
            }
            let mut comp = vec![wire];
            let mut k = 0;
            while k < comp.len() {
                let i = comp[k];
                k += 1;
                for j in grid.query(self.r[i].inset_by(-h, -h)) {
                    if seen.contains(&j) || gap(self.r[i], self.r[j]) >= h {
                        continue;
                    }
                    let reach = h + (self.b.strokes[i].width + self.b.strokes[j].width) / 2.;
                    if self.samples[i]
                        .iter()
                        .any(|p| self.samples[j].iter().any(|&q| p.distance(q) <= reach))
                    {
                        seen.insert(j);
                        comp.push(j)
                    }
                }
            }
            if comp
                .iter()
                .filter(|&&i| {
                    self.role[i] == Role::Graphic
                        && self.r[i].height.min(self.r[i].width) > 1.5 * h
                        && !self.straight[i]
                })
                .count()
                >= 3
            {
                self.wires.insert(wire);
                for &i in &comp {
                    self.role[i] = Role::Graphic
                }
                self.runs.push(comp)
            }
        }
    }
    // Protect matrix bars before rescuing open integral signs and tall character strokes.
    fn resolve_tall_operators(&mut self) {
        let h = self.h;
        let graphics: Vec<_> = self
            .indices()
            .filter(|&i| self.role[i] == Role::Graphic)
            .collect();
        let grid = self.grid(3. * h, self.indices());
        let column = |r: Rect| r.height > 3.5 * h && r.width < 0.3 * r.height;
        let cols: Vec<_> = graphics
            .iter()
            .copied()
            .filter(|&i| column(self.r[i]))
            .collect();
        let mut runs = UnionFind::new(self.r.len());
        for &i in &cols {
            let a = self.r[i];
            for j in grid.query(a.inset_by(-4. * h, 0.)) {
                let b = self.r[j];
                if j > i
                    && column(b)
                    && (a.mid_y() - b.mid_y()).abs() < 0.6 * h
                    && gap(a, b) <= 4. * h
                    && a.height.min(b.height) > 0.6 * a.height.max(b.height)
                {
                    runs.union(i, j)
                }
            }
        }
        for group in runs.groups(cols) {
            let bars: Vec<_> = group
                .iter()
                .filter(|&&i| self.straight[i])
                .map(|&i| self.r[i].height)
                .collect();
            if group.len() >= 3 && bars.len() >= 2 {
                let bh = median(bars);
                if group
                    .iter()
                    .any(|&i| !self.straight[i] && self.r[i].height > 1.1 * bh)
                {
                    self.runs.push(group)
                }
            }
        }
        let matrix: BTreeSet<_> = self.runs.iter().flatten().copied().collect();
        let mut open: Vec<_> = graphics
            .into_iter()
            .filter(|&i| {
                let r = self.r[i];
                let ps = &self.samples[i];
                !matrix.contains(&i)
                    && r.height > 2.4 * h
                    && r.width <= 1.2 * r.height
                    && ps[0].distance(*ps.last().unwrap()) > 0.6 * h
                    && self.stands_in_row(i, &grid)
            })
            .collect();
        // Tall letters and operators may touch each other, as in "ff" or "[∫". One that touches
        // any other drawing belongs to that drawing, and so does whatever leans on it.
        loop {
            let kept: Vec<_> = open
                .iter()
                .copied()
                .filter(|&i| {
                    !grid
                        .query(self.r[i].inset_by(-0.5 * h, -0.5 * h))
                        .into_iter()
                        .any(|j| {
                            self.role[j] == Role::Graphic
                                && !open.contains(&j)
                                && gap(self.r[i], self.r[j]) <= 0.5 * h
                                && self.distance(&[i], &[j]) <= 0.5 * h
                        })
                })
                .collect();
            if kept.len() == open.len() {
                break;
            }
            open = kept
        }
        for i in open {
            self.role[i] = Role::Text;
            self.operator[i] = self.swings(i)
        }
        // A lone slanted stroke with words written right after it, beside it, marks an insertion.
        for i in 0..self.r.len().saturating_sub(1) {
            let (r, t) = (self.r[i], self.r[i + 1]);
            if self.role[i] == Role::Graphic
                && self.role[i + 1].writing()
                && self.straight[i]
                && r.height <= 6. * h
                && r.width >= 0.15 * r.height
                && t.mid_x() > r.mid_x()
                && t.mid_y() > r.y
                && t.mid_y() < r.max_y()
                && t.x - r.max_x() <= h
                && !grid
                    .query(r.inset_by(-0.5 * h, -0.5 * h))
                    .into_iter()
                    .any(|j| {
                        j != i
                            && self.role[j] == Role::Graphic
                            && self.distance(&[i], &[j]) <= 0.5 * h
                    })
            {
                self.role[i] = Role::Mark;
                self.carets.push(i)
            }
        }
    }
    /// Whether a tall stroke has writing at its middle that forms one row, limits aside.
    fn stands_in_row(&self, i: usize, grid: &Grid) -> bool {
        let h = self.h;
        let r = self.r[i];
        let ns: Vec<_> = grid
            .query(r.inset_by(-1.5 * h, -0.5 * h))
            .into_iter()
            .filter(|&j| {
                let t = self.r[j];
                j != i
                    && self.role[j].writing()
                    && r.max_y().min(t.max_y()) - r.y.max(t.y) >= 0.5 * t.height
                    && gap(r, t) <= 1.5 * h
            })
            .collect();
        // Strokes already bound into one glyph, such as a fraction's numerator, bar and
        // denominator, count as one row, not three.
        let ys = ns
            .iter()
            .map(|&j| self.gr[self.glyph.root(j)])
            .filter(|t| {
                let outer = (t.mid_y() - r.mid_y()).abs() > 0.25 * r.height;
                let limit = (t.height < 0.9 * h && t.width < 1.2 * h)
                    || (t.height < 1.3 * h && t.width < 3. * h && t.mid_x() >= r.mid_x());
                t.height >= 0.6 * h && !(outer && limit)
            })
            .map(|t| t.mid_y());
        ys.clone().fold(f64::NEG_INFINITY, f64::max) - ys.fold(f64::INFINITY, f64::min) <= 2. * h
            && ns
                .iter()
                .any(|&j| (self.r[j].mid_y() - r.mid_y()).abs() <= h.max(0.35 * r.height))
    }
    /// An integral sign hooks one way at the top and the other way at the bottom, so it runs on
    /// both sides of the line between its ends. Tails of f and y, brackets and slashes do not.
    fn swings(&self, i: usize) -> bool {
        let ps = &self.samples[i];
        let (a, b) = (ps[0], ps[ps.len() - 1]);
        let chord = a.distance(b).max(1.);
        let sides = ps
            .iter()
            .map(|p| ((b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x)) / chord);
        let limit = 0.04 * self.r[i].height;
        sides.clone().fold(0., f64::max) >= limit && sides.fold(0., f64::min) <= -limit
    }
    fn build_glyphs(&mut self) {
        let h = self.h;
        let text: Vec<_> = self.indices().filter(|&i| self.role[i].writing()).collect();
        for w in text.windows(2) {
            if gap(self.r[w[0]], self.r[w[1]]) <= 0.45 * h {
                self.merge(w[0], w[1], 1.6 * h)
            }
        }
        let roots: BTreeSet<_> = text.iter().map(|&i| self.glyph.root(i)).collect();
        let grid = Grid::new(2. * h, roots.iter().map(|&i| (i, self.gr[i])));
        for r in roots {
            let mine = self.glyph.root(r);
            if span(self.gr[mine]) > 0.35 * h {
                continue;
            }
            let near = grid
                .query(self.gr[mine].inset_by(-0.6 * h, -0.6 * h))
                .into_iter()
                .map(|i| self.glyph.root(i))
                .filter(|&j| j != mine && span(self.gr[j]) > 0.35 * h)
                .map(|j| (j, gap(self.gr[mine], self.gr[j])))
                .filter(|g| g.1 <= 0.6 * h)
                .min_by(|a, b| a.1.total_cmp(&b.1));
            if let Some((j, _)) = near {
                self.merge(mine, j, 1.8 * h)
            }
        }
    }
    fn graphic_intersects(&self, i: usize, r: Rect) -> bool {
        if !self.r[i].intersects(r) {
            return false;
        }
        self.samples[i].windows(2).any(|w| {
            let a = w[0];
            let b = w[1];
            if a.y == b.y {
                return a.y >= r.min_y()
                    && a.y <= r.max_y()
                    && a.x.max(b.x) >= r.min_x()
                    && a.x.min(b.x) <= r.max_x();
            }
            let t0 = (r.min_y() - a.y) / (b.y - a.y);
            let t1 = (r.max_y() - a.y) / (b.y - a.y);
            let lo = t0.min(t1).max(0.);
            let hi = t0.max(t1).min(1.);
            let x = a.x + lo * (b.x - a.x);
            let y = a.x + hi * (b.x - a.x);
            lo <= hi && x.max(y) >= r.min_x() && x.min(y) <= r.max_x()
        })
    }
    fn lines(&self) -> Vec<Line> {
        let h = self.h;
        let members = self
            .glyph
            .groups(self.indices().filter(|&i| self.role[i].writing()));
        let rs: Vec<_> = members
            .iter()
            .map(|m| self.gr[self.glyph.root(m[0])])
            .collect();
        let grid = Grid::new(2. * h, rs.iter().copied().enumerate());
        let graphics = self.grid(
            3. * h,
            self.indices().filter(|&i| self.role[i] == Role::Graphic),
        );
        // A repeated blank strip between two baselines is evidence of a column gutter.
        let blocked = |a: Rect, b: Rect| {
            let width = b.x - a.max_x();
            if width <= 0. {
                return false;
            }
            let top = a.y.max(b.y);
            let strip = Rect::new(a.max_x(), top, width, a.max_y().min(b.max_y()) - top);
            if graphics
                .query(strip)
                .iter()
                .any(|&i| self.graphic_intersects(i, strip))
            {
                return true;
            }
            if width < h {
                return false;
            }
            let band = strip.inset_by(-1.5 * h, -4.5 * h);
            let near: Vec<_> = grid
                .query(band)
                .into_iter()
                .map(|k| rs[k])
                .filter(|t| t.intersects(band))
                .collect();
            let ns: Vec<_> = near
                .iter()
                .filter(|t| {
                    let dy = (t.mid_y() - strip.mid_y()).abs();
                    dy >= h && dy <= 2.5 * h
                })
                .collect();
            let mid = strip.mid_x();
            let m = 0.25 * h;
            ns.iter().any(|a| {
                a.max_x() <= mid - m
                    && !near.iter().any(|t| {
                        t.x < mid + m
                            && t.max_x() > mid - m
                            && t.y < a.mid_y() + m
                            && t.max_y() > a.mid_y() - m
                    })
                    && ns
                        .iter()
                        .any(|b| b.x >= mid + m && (a.mid_y() - b.mid_y()).abs() <= 0.6 * h)
            })
        };
        let touches = |k: usize| {
            graphics
                .query(rs[k].inset_by(-0.4 * h, -0.4 * h))
                .iter()
                .any(|&j| self.distance(&members[k], &[j]) <= 0.4 * h)
        };
        let mut lines = UnionFind::new(rs.len());
        for (i, &a) in rs.iter().enumerate() {
            for j in grid.query(a.inset_by(-5. * h, 0.)) {
                if j <= i {
                    continue;
                }
                let b = rs[j];
                let overlap = a.max_y().min(b.max_y()) - a.y.max(b.y);
                let gx = a.x.max(b.x) - a.max_x().min(b.max_x());
                if overlap >= 0.4 * a.height.min(b.height).max(1.)
                    && gx <= 5. * h
                    && (a.mid_y() - b.mid_y()).abs() <= 0.75 * a.height.max(b.height)
                    && (gx <= 1.5 * h
                        || match (touches(i), touches(j)) {
                            (false, false) => true,
                            (true, true) => gx <= 3. * h,
                            // Tick labels belong to their axis, not to the row beside it.
                            _ => false,
                        })
                    && !(if a.x < b.x {
                        blocked(a, b)
                    } else {
                        blocked(b, a)
                    })
                {
                    lines.union(i, j)
                }
            }
        }
        let groups = lines.groups(0..rs.len());
        let gr: Vec<_> = groups
            .iter()
            .map(|g| area(g.iter().map(|&k| rs[k])))
            .collect();
        let mut fragments = UnionFind::new(gr.len());
        for (i, &r) in gr.iter().enumerate() {
            if span(r) > 1.5 * h {
                continue;
            }
            let row = gr
                .iter()
                .enumerate()
                .filter(|(j, t)| *j != i && span(**t) > 1.5 * h)
                .map(|(j, &t)| (j, gap(r, t)))
                .filter(|v| v.1 <= 0.5 * h)
                .min_by(|a, b| a.1.total_cmp(&b.1));
            if let Some((j, near)) = row {
                // A label closer to a drawing than to the row is left for the drawing.
                let ink: Vec<_> = groups[i]
                    .iter()
                    .flat_map(|&k| members[k].iter().copied())
                    .collect();
                if !graphics
                    .query(r.inset_by(-near, -near))
                    .iter()
                    .any(|&g| self.distance(&ink, &[g]) < near)
                {
                    fragments.union(i, j)
                }
            }
        }
        fragments
            .groups(0..gr.len())
            .into_iter()
            .map(|g| {
                let roots: Vec<_> = g.iter().flat_map(|&i| groups[i].iter().copied()).collect();
                let r = area(roots.iter().map(|&i| rs[i]));
                let mut strokes: Vec<_> = roots
                    .iter()
                    .flat_map(|&i| members[i].iter().copied())
                    .collect();
                strokes.sort_unstable();
                let frac = strokes.iter().any(|&i| self.frac[i]);
                let eq = strokes.iter().any(|&i| self.eq[i]);
                let kind = if frac || eq || strokes.iter().any(|&i| self.operator[i]) {
                    Formula
                } else {
                    Text
                };
                Line {
                    strokes,
                    r,
                    frac,
                    eq,
                    kind,
                    extras: vec![],
                    brace: None,
                    carried: None,
                }
            })
            .collect()
    }
    /// Gives underlines, insertions and braces to the rows they point at. A mark without such a
    /// row is an ordinary drawing.
    fn attach_marks(&mut self, lines: &mut Vec<Line>) {
        let marks: Vec<_> = self
            .indices()
            .filter(|&i| self.role[i] == Role::Mark)
            .collect();
        for i in marks {
            let owned = if self.carets.contains(&i) {
                self.attach_caret(i, lines)
            } else {
                self.attach_underline(i, lines)
            };
            if !owned {
                self.role[i] = Role::Graphic
            }
        }
        self.attach_insertions(lines);
        lines.retain(|l| !l.strokes.is_empty());
        self.attach_braces(lines)
    }
    /// Moves line `from` into line `to` without changing the row geometry of `to`.
    fn tuck(lines: &mut [Line], from: usize, to: usize) {
        let mut ink = std::mem::take(&mut lines[from].strokes);
        ink.append(&mut lines[from].extras);
        lines[to].extras.extend(ink)
    }
    fn attach_underline(&self, i: usize, lines: &mut [Line]) -> bool {
        let h = self.h;
        let m = self.r[i];
        let y = |r: Rect| self.level(i, r.mid_x().clamp(m.x, m.max_x()));
        let zone = Rect::new(m.x, m.y - 2. * h, m.width, m.height + 2. * h);
        let owner = (0..lines.len())
            .filter(|&k| lines[k].r.intersects(zone))
            .filter_map(|k| {
                let over: Vec<_> = lines[k]
                    .strokes
                    .iter()
                    .copied()
                    .filter(|&s| {
                        let r = self.r[s];
                        r.mid_y() < y(r) && y(r) - r.max_y() <= 2. * h
                    })
                    .collect();
                let near = over.iter().map(|&s| y(self.r[s]) - self.r[s].max_y());
                let near = near.fold(f64::INFINITY, f64::min);
                (near <= 1.2 * h && self.covered(&over, m.x, m.max_x()) >= 0.4).then_some((k, near))
            })
            .min_by(|a, b| a.1.total_cmp(&b.1));
        let Some((owner, _)) = owner else {
            return false;
        };
        lines[owner].extras.push(i);
        // A short note right under the underline names the underlined part.
        for k in 0..lines.len() {
            let r = lines[k].r;
            if k != owner
                && !lines[k].strokes.is_empty()
                && r.y >= y(r) - 0.3 * h
                && r.y <= y(r) + 1.2 * h
                && r.width <= m.width + h
                && r.max_x().min(m.max_x()) - r.x.max(m.x) >= 0.5 * r.width.min(m.width)
                && self.leading_equals(&lines[k]).is_none()
            {
                Self::tuck(lines, k, owner)
            }
        }
        true
    }
    /// The line, other than `text`, that a mark written later reaches with one of its ends.
    fn pointed_row(&self, mark: usize, text: usize, lines: &[Line]) -> Option<usize> {
        let h = self.h;
        let words = lines[text].r;
        let ps = &self.samples[mark];
        [ps[0], ps[ps.len() - 1]]
            .into_iter()
            .flat_map(|p| {
                lines
                    .iter()
                    .enumerate()
                    .filter(move |(k, l)| {
                        *k != text
                            && !l.strokes.is_empty()
                            && l.r.width >= words.width
                            && p.y >= l.r.y - 0.3 * h
                            && p.y <= l.r.max_y() + 0.3 * h
                            && !(words.mid_y() > l.r.y && words.mid_y() < l.r.max_y())
                    })
                    .filter_map(move |(k, l)| {
                        let beside = |r: Rect| (r.x - p.x).max(p.x - r.max_x()).max(0.);
                        let near = l.strokes.iter().filter(|&&s| beside(self.r[s]) <= 3. * h);
                        let gap = near.clone().map(|&s| beside(self.r[s]));
                        let gap = gap.fold(f64::INFINITY, f64::min);
                        (gap <= 1.5 * h && near.clone().all(|&s| s < mark)).then_some((k, gap))
                    })
            })
            .min_by(|a, b| a.1.total_cmp(&b.1))
            .map(|v| v.0)
    }
    fn attach_caret(&self, i: usize, lines: &mut [Line]) -> bool {
        let Some(text) = lines.iter().position(|l| l.strokes.contains(&(i + 1))) else {
            return false;
        };
        let Some(row) = self.pointed_row(i, text, lines) else {
            return false;
        };
        lines[row].extras.push(i);
        Self::tuck(lines, text, row);
        true
    }
    /// The same when the mark is short enough to have been read as the first letter of its words.
    fn attach_insertions(&self, lines: &mut [Line]) {
        for k in 0..lines.len() {
            if lines[k].strokes.len() < 2 || lines[k].r.width > 12. * self.h {
                continue;
            }
            let &mark = lines[k]
                .strokes
                .iter()
                .min_by(|&&i, &&j| self.r[i].x.total_cmp(&self.r[j].x))
                .unwrap();
            let r = self.r[mark];
            let ps = &self.samples[mark];
            let (a, b) = (ps[0], ps[ps.len() - 1]);
            let middle = ps[ps.len() / 2];
            let tallest = lines[k]
                .strokes
                .iter()
                .filter(|&&i| i != mark)
                .map(|&i| self.r[i].height)
                .fold(0., f64::max);
            // An opening bracket bulges to the left; a slash or a caret does not.
            if r.height >= 1.8 * self.h
                && r.height >= tallest
                && r.width <= 0.7 * r.height
                && (a.y - b.y).abs() >= 0.8 * r.height
                && middle.x >= (a.x + b.x) / 2. - 0.05 * r.height
                && lines[k].strokes.iter().all(|&i| i >= mark)
            {
                if let Some(row) = self.pointed_row(mark, k, lines) {
                    Self::tuck(lines, k, row)
                }
            }
        }
    }
    /// Whether a stroke is a tall `{`: its tip points left, away from two straighter arms.
    fn is_brace(&self, i: usize) -> bool {
        let ps = &self.samples[i];
        let r = self.r[i];
        let tip = (0..ps.len())
            .min_by(|&a, &b| ps[a].x.total_cmp(&ps[b].x))
            .unwrap();
        let arm = |arm: &[Point], end: Point| {
            let y = (ps[tip].y + end.y) / 2.;
            let half = arm
                .iter()
                .min_by(|a, b| (a.y - y).abs().total_cmp(&(b.y - y).abs()))
                .unwrap();
            let reach = end.x - ps[tip].x;
            (end.y - ps[tip].y).abs() >= 0.15 * r.height
                && reach >= 0.15 * self.h
                && half.x - ps[tip].x >= 0.4 * reach
        };
        self.role[i] == Role::Graphic
            && r.height >= 3. * self.h
            && r.width <= 0.35 * r.height
            && arm(&ps[..=tip], ps[0])
            && arm(&ps[tip..], ps[ps.len() - 1])
    }
    /// The rows a brace opens towards are one block, whatever their gaps and indents.
    fn attach_braces(&mut self, lines: &mut [Line]) {
        let h = self.h;
        for i in self.indices() {
            if !self.is_brace(i) {
                continue;
            }
            let r = self.r[i];
            let mut rows: Vec<_> = (0..lines.len())
                .filter(|&k| {
                    let l = &lines[k];
                    l.brace.is_none()
                        && l.r.mid_y() >= r.y - 0.5 * h
                        && l.r.mid_y() <= r.max_y() + 0.5 * h
                        && l.r.x >= r.x
                        && l.r.x <= r.max_x() + 4. * h
                })
                .collect();
            if rows.len() < 2 {
                continue;
            }
            rows.sort_by(|&a, &b| lines[a].r.y.total_cmp(&lines[b].r.y));
            self.role[i] = Role::Mark;
            lines[rows[0]].carried = Some(i);
            for k in rows {
                lines[k].brace = Some(i)
            }
        }
    }
    fn leading_equals(&self, l: &Line) -> Option<Rect> {
        if !l.eq {
            return None;
        }
        let &first = l
            .strokes
            .iter()
            .min_by(|&&i, &&j| self.r[i].x.total_cmp(&self.r[j].x))?;
        self.eq[first].then_some(self.r[first])
    }
    fn label(&self, strokes: &[usize]) -> Option<InkBlockKind> {
        if self.b.labels.is_empty() {
            return None;
        }
        let ids = strokes.iter().map(|&i| self.b.strokes[i].id).collect();
        self.b.labels.iter().find(|l| l.ids == ids).map(|l| l.kind)
    }
    fn drawings(&self) -> Vec<Graphic> {
        let ink: Vec<_> = self
            .indices()
            .filter(|&i| self.role[i] == Role::Graphic)
            .collect();
        let grid = self.grid(4. * self.h, ink.iter().copied());
        let mut uf = UnionFind::new(self.r.len());
        for &i in &ink {
            let reach = self.r[i].inset_by(-0.75 * self.h, -0.75 * self.h);
            for j in grid.query(reach) {
                if j > i && reach.intersects(self.r[j]) {
                    uf.union(i, j)
                }
            }
        }
        for run in &self.runs {
            for &i in &run[1..] {
                uf.union(run[0], i)
            }
        }
        uf.groups(ink)
            .into_iter()
            .map(|strokes| Graphic {
                r: area(strokes.iter().map(|&i| self.r[i])),
                strokes,
                labels: vec![],
            })
            .collect()
    }
    fn absorb(&self, lines: Vec<Line>, graphics: &mut [Graphic]) -> Vec<Line> {
        let mut free = vec![];
        for l in lines {
            let r = l.r;
            let inside = graphics.iter().position(|g| {
                let i = r.intersection(g.r);
                !i.is_null() && i.width * i.height >= 0.6 * (r.width * r.height).max(1.)
            });
            let owner = inside.or_else(|| {
                if r.width <= 8. * self.h {
                    // A single letter or digit is a label from a little further away.
                    let reach = if span(r) <= 1.5 * self.h { 0.7 } else { 0.4 } * self.h;
                    graphics.iter().position(|g| {
                        gap(r, g.r) <= reach && self.distance(&l.strokes, &g.strokes) <= reach
                    })
                } else {
                    None
                }
            });
            if let Some(i) = owner {
                graphics[i].labels.push(l)
            } else {
                free.push(l)
            }
        }
        free
    }
    fn attach_taps(&self, lines: &mut Vec<Line>, graphics: &mut [Graphic]) {
        let (taps, rest): (Vec<_>, Vec<_>) = std::mem::take(lines).into_iter().partition(|l| {
            l.strokes.len() == 1
                && l.extras.is_empty()
                && l.strokes[0] + 1 != self.r.len()
                && span(l.r) < 0.12 * self.h
                && !self.b.images.iter().any(|im| im.frame.intersects(l.r))
        });
        *lines = rest;
        if lines.is_empty() && graphics.is_empty() {
            *lines = taps;
            return;
        }
        let rs: Vec<_> = lines
            .iter()
            .map(|l| l.r)
            .chain(graphics.iter().map(|g| g.r))
            .collect();
        for t in taps {
            let i = (0..rs.len())
                .min_by(|&a, &b| gap(rs[a], t.r).total_cmp(&gap(rs[b], t.r)))
                .unwrap();
            if i < lines.len() {
                lines[i].extras.extend(t.strokes)
            } else {
                graphics[i - lines.len()].labels.push(t)
            }
        }
    }

    fn fraction_inside(&self, strokes: &[usize], r: Rect) -> f64 {
        let samples = strokes.iter().flat_map(|&i| self.samples[i].iter());
        samples.clone().filter(|&&p| r.contains_point(p)).count() as f64 / samples.count() as f64
    }
    fn paragraph_gap(&self, lines: &[Line]) -> f64 {
        let h = self.h;
        let gaps: Vec<_> = lines
            .iter()
            .filter_map(|a| {
                lines
                    .iter()
                    .filter(|b| b.r.mid_y() > a.r.mid_y() && horizontal_overlap(a.r, b.r))
                    .map(|b| b.r.y - a.r.max_y())
                    .min_by(f64::total_cmp)
            })
            .filter(|&g| g >= -0.5 * h && g <= 3. * h)
            .collect();
        let typical = if gaps.is_empty() {
            0.6 * h
        } else {
            median(gaps)
        };
        (1.7 * typical).max(0.8 * h).min(1.5 * h)
    }
    fn paragraphs(&self, lines: &[Line], gap: f64) -> Vec<InkBlock> {
        // Limits and fractions fill the space between rows, so a small gap beside a display
        // formula does not make a paragraph.
        let display: Vec<_> = lines
            .iter()
            .map(|l| l.frac || l.strokes.iter().any(|&i| self.operator[i]))
            .collect();
        let mut uf = UnionFind::new(lines.len());
        for (i, a) in lines.iter().enumerate() {
            for (j, b) in lines.iter().enumerate() {
                if a.brace.is_some() || b.brace.is_some() {
                    if i < j && a.brace == b.brace {
                        uf.union(i, j)
                    }
                    continue;
                }
                if b.r.mid_y() <= a.r.mid_y()
                    || display[i]
                    || display[j]
                    || !horizontal_overlap(a.r, b.r)
                    || self.ends_paragraph(lines, a, b)
                {
                    continue;
                }
                let vertical_gap = b.r.y - a.r.max_y();
                let close = if (a.r.x - b.r.x).abs() <= self.h {
                    vertical_gap <= gap
                } else {
                    // Raised ink beside the line above cannot bridge two indented rows.
                    let limit = gap.min(0.8 * self.h);
                    vertical_gap <= limit && self.stacked_gap(a, b) <= limit
                };
                if close {
                    uf.union(i, j)
                }
            }
        }
        for (i, j) in self
            .continuations(lines)
            .into_iter()
            .chain(self.prose(lines))
        {
            uf.union(i, j)
        }
        let mut out = vec![];
        for mut group in uf.groups(0..lines.len()) {
            group.sort_by(|&a, &b| lines[a].r.y.total_cmp(&lines[b].r.y));
            let braced = lines[group[0]].brace.is_some();
            for run in group.chunk_by(|&a, &b| braced || lines[a].kind == lines[b].kind) {
                let carried = run.iter().filter_map(|&k| lines[k].carried);
                let strokes = run
                    .iter()
                    .flat_map(|&k| lines[k].ink())
                    .chain(carried.clone())
                    .collect();
                out.push(InkBlock {
                    kind: if run.iter().any(|&k| lines[k].kind == Formula) {
                        Formula
                    } else {
                        Text
                    },
                    bounds: area(
                        run.iter()
                            .map(|&k| self.shown(&lines[k]))
                            .chain(carried.map(|i| self.r[i])),
                    ),
                    stroke_ids: self.ids(strokes),
                    image_ids: vec![],
                    children: vec![],
                    lines: run.iter().map(|&k| self.ink_line(&lines[k])).collect(),
                })
            }
        }
        out
    }
    /// A row that starts with an equals sign goes on with the formula right above it.
    fn continuations(&self, lines: &[Line]) -> Vec<(usize, usize)> {
        let h = self.h;
        let mut joins = vec![];
        for (j, b) in lines.iter().enumerate() {
            let Some(eq) = self.leading_equals(b).filter(|_| b.kind == Formula) else {
                continue;
            };
            let above = (0..lines.len())
                .filter(|&i| {
                    let a = &lines[i];
                    a.r.mid_y() < b.r.mid_y()
                        && eq.mid_x() >= a.r.x - h
                        && eq.mid_x() <= a.r.max_x() + h
                })
                .max_by(|&i, &k| lines[i].r.max_y().total_cmp(&lines[k].r.max_y()));
            if let Some(i) = above {
                if lines[i].kind == Formula
                    && lines[i].brace == b.brace
                    && b.r.y - lines[i].r.max_y() <= 2. * h
                {
                    joins.push((i, j))
                }
            }
        }
        joins
    }
    /// Whether a row is long enough to be running text rather than a note.
    fn runs_long(&self, l: &Line) -> bool {
        l.kind == Text && l.brace.is_none() && l.strokes.len() >= 10 && l.r.width >= 10. * self.h
    }
    /// Where the running text around `l` wraps: at least three rows on one margin end together.
    /// Rows further away belong to other passages and may be set to another width.
    fn wrap_edge(&self, lines: &[Line], l: &Line) -> Option<f64> {
        let ends: Vec<_> = lines
            .iter()
            .filter(|t| {
                (t.r.x - l.r.x).abs() <= 4. * self.h
                    && (t.r.mid_y() - l.r.mid_y()).abs() <= 30. * self.h
                    && self.runs_long(t)
            })
            .map(|t| t.r.max_x())
            .collect();
        let together = |x: f64| {
            let near = ends.iter().filter(|&&y| y <= x && y >= x - 1.5 * self.h);
            near.count() >= 3
        };
        ends.iter()
            .copied()
            .filter(|&x| together(x))
            .reduce(f64::max)
    }
    /// Whether running text stops at `a` with room to spare, while `b` below it uses that room.
    fn ends_paragraph(&self, lines: &[Line], a: &Line, b: &Line) -> bool {
        let short = |x: f64| a.r.max_x() < x - 6. * self.h;
        short(b.r.max_x()) && self.runs_long(a) && self.wrap_edge(lines, a).is_some_and(short)
    }
    /// Rows of running text that belong together although long tails or loose margins hide it:
    /// evenly pitched rows on one margin, and a row that fills the text width with the row its
    /// last sentence runs on to.
    fn prose(&self, lines: &[Line]) -> Vec<(usize, usize)> {
        let h = self.h;
        let long = |l: &Line| self.runs_long(l);
        let middle = |l: &Line| median(l.strokes.iter().map(|&i| self.r[i].mid_y()).collect());
        let pairs: Vec<_> = (0..lines.len())
            .filter(|&i| long(&lines[i]))
            .filter_map(|i| {
                let a = &lines[i];
                let j = (0..lines.len())
                    .filter(|&j| {
                        let b = &lines[j];
                        b.r.mid_y() > a.r.mid_y() && horizontal_overlap(a.r, b.r)
                    })
                    .min_by(|&j, &k| lines[j].r.y.total_cmp(&lines[k].r.y))?;
                let b = &lines[j];
                (b.kind == Text && b.brace.is_none() && b.r.y - a.r.max_y() <= 2. * h)
                    .then(|| (i, j, middle(b) - middle(a)))
            })
            .collect();
        let on_margin = |i: usize, j: usize| (lines[i].r.x - lines[j].r.x).abs() <= h;
        let pitches: Vec<_> = pairs
            .iter()
            .filter(|&&(i, j, _)| long(&lines[j]) && on_margin(i, j))
            .map(|p| p.2)
            .collect();
        let pitch = if pitches.len() < 3 {
            0.
        } else {
            median(pitches)
        };
        pairs
            .into_iter()
            .filter(|&(i, j, step)| {
                if self.ends_paragraph(lines, &lines[i], &lines[j]) {
                    return false;
                }
                let edge = self.wrap_edge(lines, &lines[i]);
                let end = lines[i].r.max_x();
                (on_margin(i, j) && step <= 1.25 * pitch && lines[j].r.y - lines[i].r.max_y() <= h)
                    || (edge.is_some_and(|x| end >= x - 2. * h)
                        && (lines[i].r.x - lines[j].r.x).abs() <= 2.5 * h)
            })
            .map(|(i, j, _)| (i, j))
            .collect()
    }
    fn ids(&self, mut strokes: Vec<usize>) -> Vec<Id> {
        strokes.sort_unstable();
        strokes.iter().map(|&i| self.b.strokes[i].id).collect()
    }
    /// Vertical gap where `b` stacks under `a`. Ink outside their shared columns, such as a
    /// fraction or integral limit of `b` raised beside the end of `a`, does not narrow it.
    fn stacked_gap(&self, a: &Line, b: &Line) -> f64 {
        let lo = a.r.x.max(b.r.x);
        let hi = a.r.max_x().min(b.r.max_x());
        let shared = |l: &Line| {
            area(
                l.strokes
                    .iter()
                    .map(|&i| self.r[i])
                    .filter(|r| r.max_x() >= lo && r.x <= hi),
            )
        };
        let (upper, lower) = (shared(a), shared(b));
        if upper.is_null() || lower.is_null() {
            b.r.y - a.r.max_y()
        } else {
            lower.y - upper.max_y()
        }
    }
    /// Bounds with everything kept with the line, so a block frames every stroke it owns.
    fn shown(&self, l: &Line) -> Rect {
        l.extras.iter().fold(l.r, |r, &i| r.union(self.r[i]))
    }
    fn ink_line(&self, l: &Line) -> InkLine {
        InkLine {
            bounds: self.shown(l),
            stroke_ids: self.ids(l.ink().collect()),
            kind: l.kind,
            has_fraction: l.frac,
            has_equals: l.eq,
        }
    }
    fn enclosed(&self, g: &Graphic) -> bool {
        let mut remaining = g.strokes.clone();
        let mut contour = self.samples[remaining.remove(0)].clone();
        let near = |a: Point, b: Point| a.distance(b) <= 0.45 * self.h;
        while !remaining.is_empty() {
            let end = *contour.last().unwrap();
            let Some(pos) = remaining.iter().position(|&i| {
                near(end, self.samples[i][0]) || near(end, *self.samples[i].last().unwrap())
            }) else {
                return false;
            };
            let ps = &self.samples[remaining.remove(pos)];
            if near(end, ps[0]) {
                contour.extend(ps)
            } else {
                contour.extend(ps.iter().rev())
            }
        }
        near(contour[0], *contour.last().unwrap())
            && g.labels
                .iter()
                .all(|l| nonzero_contains(&contour, Point::new(l.r.mid_x(), l.r.mid_y())))
    }
    fn drawing_block(&self, g: &Graphic) -> InkBlock {
        let mut all = g.strokes.clone();
        all.extend(g.labels.iter().flat_map(|l| l.ink().chain(l.carried)));
        let carried = g.labels.iter().filter_map(|l| l.carried);
        let r = area(
            std::iter::once(g.r)
                .chain(g.labels.iter().map(|l| self.shown(l)))
                .chain(carried.map(|i| self.r[i])),
        );
        let mut lines = vec![];
        let kind = if let Some(k) = self.label(&all).filter(|k| !matches!(k, Image | Figure)) {
            k
        } else if !g.labels.is_empty() && self.enclosed(g) {
            let mut labels = g.labels.clone();
            labels.sort_by(|a, b| a.r.y.total_cmp(&b.r.y));
            lines = labels.iter().map(|l| self.ink_line(l)).collect();
            if labels.iter().all(|l| l.kind == Formula) {
                Formula
            } else {
                Text
            }
        } else {
            let straight = g
                .strokes
                .iter()
                .filter(|&&i| self.straight[i])
                .map(|&i| self.length[i])
                .sum::<f64>();
            let total = g.strokes.iter().map(|&i| self.length[i]).sum::<f64>();
            if g.strokes.iter().any(|i| self.wires.contains(i))
                || !g.labels.is_empty()
                || straight >= 0.4 * total
            {
                Diagram
            } else {
                Drawing
            }
        };
        InkBlock {
            kind,
            bounds: r,
            stroke_ids: self.ids(all),
            image_ids: vec![],
            lines,
            children: vec![],
        }
    }
    // Order a short caption and its figure as one unit during recursive XY-cut.
    fn ordered(&self, blocks: Vec<InkBlock>) -> Vec<InkBlock> {
        let mut captions = BTreeMap::new();
        for (c, cap) in blocks
            .iter()
            .enumerate()
            .filter(|(_, b)| b.kind == Text && b.lines.len() <= 2)
        {
            let r = cap.bounds;
            let nearest = blocks
                .iter()
                .enumerate()
                .filter(|(i, b)| {
                    let t = b.bounds;
                    let g = r.y - t.max_y();
                    !b.kind.writing()
                        && !captions.contains_key(i)
                        && g >= -0.3 * self.h
                        && g <= 2.5 * self.h
                        && r.max_x().min(t.max_x()) - r.x.max(t.x) >= 0.5 * r.width
                })
                .max_by(|a, b| {
                    a.1.bounds
                        .max_y()
                        .total_cmp(&b.1.bounds.max_y())
                        .then(b.0.cmp(&a.0))
                });
            if let Some((i, _)) = nearest {
                captions.insert(i, c);
            }
        }
        let units: Vec<Vec<usize>> = (0..blocks.len())
            .filter(|i| !captions.values().any(|v| v == i))
            .map(|i| {
                std::iter::once(i)
                    .chain(captions.get(&i).copied())
                    .collect()
            })
            .collect();
        let rs: Vec<_> = units
            .iter()
            .map(|u| area(u.iter().map(|&i| blocks[i].bounds)))
            .collect();
        reading_order(&rs)
            .iter()
            .flat_map(|&u| units[u].iter().map(|&i| blocks[i].clone()))
            .collect()
    }
    // Explicit members vote for the unassigned ink in each geometric block.
    fn grouped(
        &self,
        blocks: Vec<InkBlock>,
        owners: &BTreeMap<Id, usize>,
        index: &BTreeMap<Id, usize>,
    ) -> Vec<InkBlock> {
        let mut out = vec![];
        let mut ink = BTreeMap::<usize, Vec<usize>>::new();
        let mut lines = BTreeMap::<usize, Vec<InkLine>>::new();
        for mut b in blocks {
            if !b.image_ids.is_empty() {
                b.children = self.grouped(b.children, owners, index);
                out.push(b);
                continue;
            }
            let mut votes = BTreeMap::<usize, usize>::new();
            for id in &b.stroke_ids {
                if let Some(&g) = owners.get(id) {
                    *votes.entry(g).or_default() += 1
                }
            }
            let Some((winner, _)) = votes
                .into_iter()
                .max_by(|a, b| a.1.cmp(&b.1).then(b.0.cmp(&a.0)))
            else {
                out.push(b);
                continue;
            };
            let owner = |id: &Id| *owners.get(id).unwrap_or(&winner);
            for id in &b.stroke_ids {
                ink.entry(owner(id)).or_default().push(index[id])
            }
            if b.lines.is_empty() {
                b.lines.push(InkLine {
                    bounds: b.bounds,
                    stroke_ids: b.stroke_ids,
                    kind: Text,
                    has_fraction: false,
                    has_equals: false,
                })
            }
            for l in b.lines {
                let mut by = BTreeMap::<_, Vec<_>>::new();
                for id in l.stroke_ids {
                    by.entry(owner(&id)).or_default().push(id)
                }
                for (g, ids) in by {
                    let kind = self.b.groups[g].kind;
                    if kind.writing() {
                        let members = ids.iter().map(|id| index[id]);
                        lines.entry(g).or_default().push(InkLine {
                            bounds: area(members.clone().map(|i| self.r[i])),
                            has_fraction: members.clone().any(|i| self.frac[i]),
                            has_equals: members.clone().any(|i| self.eq[i]),
                            kind,
                            stroke_ids: ids,
                        })
                    }
                }
            }
        }
        for (g, strokes) in ink {
            let ls = lines.remove(&g).unwrap_or_default();
            let order = reading_order(&ls.iter().map(|l| l.bounds).collect::<Vec<_>>());
            out.push(InkBlock {
                kind: self.b.groups[g].kind,
                bounds: area(strokes.iter().map(|&i| self.r[i])),
                stroke_ids: self.ids(strokes),
                image_ids: vec![],
                lines: order.iter().map(|&i| ls[i].clone()).collect(),
                children: vec![],
            })
        }
        self.ordered(out)
    }
    fn run(&mut self, use_groups: bool) -> Vec<InkBlock> {
        self.find_equals_signs();
        self.resolve_rules();
        self.resolve_networks();
        self.resolve_tall_operators();
        self.build_glyphs();
        let mut lines = self.lines();
        self.attach_marks(&mut lines);
        let mut drawings = self.drawings();
        let mut free = self.absorb(lines, &mut drawings);
        self.attach_taps(&mut free, &mut drawings);
        for l in free
            .iter_mut()
            .chain(drawings.iter_mut().flat_map(|d| &mut d.labels))
        {
            // Labels name every stroke the line shows, extras included.
            if let Some(k) = self
                .label(&l.ink().collect::<Vec<_>>())
                .filter(|k| k.writing())
            {
                l.kind = k
            }
        }
        let images = &self.b.images;
        let mut pictures = UnionFind::new(images.len());
        for (i, a) in images.iter().enumerate() {
            for (j, b) in images.iter().enumerate().skip(i + 1) {
                if a.frame.intersects(b.frame) {
                    pictures.union(i, j)
                }
            }
        }
        let mut d_owner = vec![];
        for d in &drawings {
            let hits: Vec<_> = images
                .iter()
                .enumerate()
                .filter(|(_, im)| im.frame.intersects(d.r))
                .map(|(i, im)| (i, self.fraction_inside(&d.strokes, im.frame)))
                .filter(|h| h.1 >= 0.15)
                .collect();
            let owner = hits
                .iter()
                .max_by(|a, b| a.1.total_cmp(&b.1).then(b.0.cmp(&a.0)))
                .map(|h| h.0);
            if let Some(o) = owner {
                for &(j, _) in &hits {
                    pictures.union(o, j)
                }
            }
            d_owner.push(owner)
        }
        let para_gap = self.paragraph_gap(&free);
        let mut fig_lines = BTreeMap::<usize, Vec<Line>>::new();
        let mut fig_draw = BTreeMap::<usize, Vec<Graphic>>::new();
        let mut external = vec![];
        for l in free {
            let owner = images
                .iter()
                .enumerate()
                .filter(|(_, im)| im.frame.intersects(l.r))
                .map(|(i, im)| (i, self.fraction_inside(&l.strokes, im.frame)))
                .max_by(|a, b| a.1.total_cmp(&b.1).then(b.0.cmp(&a.0)))
                .filter(|v| v.1 >= 0.5);
            if let Some((i, _)) = owner {
                fig_lines.entry(pictures.root(i)).or_default().push(l)
            } else {
                external.push(l)
            }
        }
        let mut blocks = self.paragraphs(&external, para_gap);
        for (d, o) in drawings.into_iter().zip(d_owner) {
            if let Some(i) = o {
                fig_draw.entry(pictures.root(i)).or_default().push(d)
            } else {
                blocks.push(self.drawing_block(&d))
            }
        }
        let index: BTreeMap<_, _> = self
            .b
            .strokes
            .iter()
            .enumerate()
            .map(|(i, s)| (s.id, i))
            .collect();
        for group in pictures.groups(0..images.len()) {
            let k = pictures.root(group[0]);
            let ls = fig_lines.remove(&k).unwrap_or_default();
            let mut children = self.paragraphs(&ls, para_gap);
            for d in fig_draw.remove(&k).unwrap_or_default() {
                children.push(self.drawing_block(&d))
            }
            let children = self.ordered(children);
            let mut ids: Vec<_> = children
                .iter()
                .flat_map(|b| b.stroke_ids.iter().copied())
                .collect();
            ids.sort_by_key(|id| index[id]);
            blocks.push(InkBlock {
                kind: if children.is_empty() { Image } else { Figure },
                bounds: area(
                    group
                        .iter()
                        .map(|&i| images[i].frame)
                        .chain(children.iter().map(|b| b.bounds)),
                ),
                stroke_ids: ids,
                image_ids: group.iter().map(|&i| images[i].id).collect(),
                children,
                lines: vec![],
            })
        }
        if use_groups && !self.b.groups.is_empty() {
            let mut owners = BTreeMap::new();
            for (g, v) in self.b.groups.iter().enumerate() {
                for &id in &v.ids {
                    owners.entry(id).or_insert(g);
                }
            }
            self.grouped(blocks, &owners, &index)
        } else {
            self.ordered(blocks)
        }
    }
}
fn horizontal_overlap(a: Rect, b: Rect) -> bool {
    a.max_x().min(b.max_x()) - a.x.max(b.x) >= 0.3 * a.width.min(b.width)
}
fn nonzero_contains(poly: &[Point], p: Point) -> bool {
    let mut winding = 0;
    for (&a, &b) in poly.iter().zip(poly.iter().cycle().skip(1)) {
        let cross = (b.x - a.x) * (p.y - a.y) - (p.x - a.x) * (b.y - a.y);
        if a.y <= p.y && b.y > p.y && cross > 0. {
            winding += 1
        } else if a.y > p.y && b.y <= p.y && cross < 0. {
            winding -= 1
        }
    }
    winding != 0
}
pub fn analyze(b: &Board, options: LayoutOptions) -> LayoutResult {
    let text_height = options
        .text_height
        .unwrap_or_else(|| estimate_text_height(&b.strokes));
    LayoutResult {
        blocks: Analyzer::new(b, text_height).run(options.use_groups),
        text_height,
    }
}
