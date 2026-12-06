use crate::*;
use serde::{Deserialize, Serialize};
#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct PageOptions {
    pub aspect: f64,
    pub min_width: f64,
    pub max_side: f64,
    pub padding: f64,
}
impl Default for PageOptions {
    fn default() -> Self {
        Self {
            aspect: 1.414,
            min_width: 800.,
            max_side: 2000.,
            padding: 24.,
        }
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct InkPage {
    pub rect: Rect,
    pub blocks: Vec<InkBlock>,
    pub ids: Ids,
}
pub fn pages(blocks: &[InkBlock], o: PageOptions) -> Vec<InkPage> {
    if blocks.is_empty() {
        return vec![];
    }
    let pad = o.padding;
    let content = blocks
        .iter()
        .map(|b| b.bounds)
        .fold(Rect::null(), Rect::union);
    let shared =
        (content.width + 2. * pad <= o.max_side).then(|| (content.x - pad, content.max_x() + pad));
    let fits = |r: Rect| {
        let w = shared.map(|(x, y)| y - x).unwrap_or(r.width + 2. * pad);
        w <= o.max_side + 0.5
            && r.height + 2. * pad <= (w.max(o.min_width) * o.aspect).min(o.max_side) + 0.5
    };
    let mut units = vec![];
    for b in blocks {
        if fits(b.bounds) || b.lines.len() < 2 {
            units.push(b.clone());
            continue;
        }
        let in_lines: Ids = b
            .lines
            .iter()
            .flat_map(|l| l.stroke_ids.iter().copied())
            .collect();
        let extra: Vec<_> = b
            .stroke_ids
            .iter()
            .filter(|id| !in_lines.contains(id))
            .copied()
            .collect();
        let mut parts: Vec<Vec<InkLine>> = vec![vec![]];
        let mut r = Rect::null();
        for l in &b.lines {
            if !r.is_null() && !fits(r.union(l.bounds)) {
                parts.push(vec![]);
                r = Rect::null()
            }
            parts.last_mut().unwrap().push(l.clone());
            r = r.union(l.bounds)
        }
        for lines in parts {
            let ids: Ids = lines
                .iter()
                .flat_map(|l| l.stroke_ids.iter().copied())
                .collect();
            units.push(InkBlock {
                kind: b.kind,
                bounds: lines.iter().fold(Rect::null(), |r, l| r.union(l.bounds)),
                stroke_ids: b
                    .stroke_ids
                    .iter()
                    .filter(|id| ids.contains(id))
                    .chain(&extra)
                    .copied()
                    .collect(),
                image_ids: vec![],
                children: vec![],
                lines,
            })
        }
    }
    let mut result = vec![];
    let mut current = vec![];
    let mut area = Rect::null();
    let finish = |current: &mut Vec<InkBlock>, area: Rect| {
        let mut rect = area.inset_by(-pad, -pad);
        if let Some((x, end)) = shared {
            rect.x = x;
            rect.width = end - x
        }
        InkPage {
            rect: rect.integral(),
            ids: current.iter().flat_map(InkBlock::ids).collect(),
            blocks: std::mem::take(current),
        }
    };
    for unit in units {
        if !current.is_empty() && !fits(area.union(unit.bounds)) {
            result.push(finish(&mut current, area));
            area = Rect::null()
        }
        area = area.union(unit.bounds);
        current.push(unit)
    }
    if !current.is_empty() {
        result.push(finish(&mut current, area))
    }
    result
}
#[derive(Clone, Debug)]
pub struct PdfLayoutOptions {
    pub overlay_images: Vec<BoardImage>,
    pub title: Option<String>,
    pub page_size: Size,
    pub margin: f64,
    pub min_width: f64,
    pub padding: f64,
}
impl Default for PdfLayoutOptions {
    fn default() -> Self {
        Self {
            title: None,
            overlay_images: Vec::new(),
            page_size: Size {
                width: 595.28,
                height: 841.89,
            },
            margin: 36.,
            min_width: 720.,
            padding: 8.,
        }
    }
}
#[derive(Debug, Serialize)]
pub struct PdfPage {
    pub rect: Rect,
    pub scale: f64,
    pub ids: Ids,
}
pub fn pdf_layout(board: &Board, o: PdfLayoutOptions) -> Vec<PdfPage> {
    pdf_layout_with_options(board, &o)
}

pub(crate) fn pdf_layout_with_options(board: &Board, o: &PdfLayoutOptions) -> Vec<PdfPage> {
    let layout_board;
    let board = if o.overlay_images.is_empty() {
        board
    } else {
        // Pagination needs image frames and identities only.
        layout_board = Board {
            images: board
                .images
                .iter()
                .chain(&o.overlay_images)
                .map(|image| BoardImage {
                    id: image.id,
                    frame: image.frame,
                    data: vec![],
                })
                .collect(),
            strokes: board.strokes.clone(),
            labels: board.labels.clone(),
            groups: board.groups.clone(),
        };
        &layout_board
    };
    let w = o.page_size.width - 2. * o.margin;
    let h = o.page_size.height - 2. * o.margin;
    let packing = PageOptions {
        aspect: h / w,
        min_width: o.min_width,
        max_side: f64::MAX,
        padding: o.padding,
    };
    pages(&analyze(board, LayoutOptions::default()).blocks, packing)
        .into_iter()
        .map(|p| PdfPage {
            scale: (w / p.rect.width.max(o.min_width)).min(h / p.rect.height),
            rect: p.rect,
            ids: p.ids,
        })
        .collect()
}
