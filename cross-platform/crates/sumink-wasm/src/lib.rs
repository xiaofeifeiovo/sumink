//! `wasm-bindgen` bridge between `sumink-core` and the Web client.
//!
//! The TypeScript facade (`web/src/wasm/wasmAdapter.ts`) turns these raw bindings into the frozen
//! `InkEngineApi` contract. Boards cross the boundary in a packed form ([`BoardHandle`]): stroke
//! points travel as one `Float64Array` instead of one JS object per sample, which keeps the copy
//! proportional to the ink and avoids per-point reflection. Structured, comparatively small results
//! (layout blocks, pages, erase fragments, decoded files) come back through `serde-wasm-bindgen`.
//!
//! Stage 2 (vector PDF, LaTeX → MathML, AI reply parsing, 自动检查 helpers, frozen prompts) uses
//! the same scheme: the core's serde shapes already match the frozen contract
//! (`BlockCheck.ids` ↔ `strokes`, `FixedPage.rect` ↔ `[x, y, w, h]`, `BlockGroup.ids` ↔ `strokes`,
//! `LabelingUnit.isLine`, `CheckUnitStatus` tagged by `kind`), so records travel through
//! `serde-wasm-bindgen` unchanged; only PDF options and the prompt bundle have their own DTOs.
//!
//! Every computation is delegated to `sumink-core`; this crate only converts data.

use base64::{engine::general_purpose::STANDARD, Engine};
use sumink_core::{
    self as core, AutoCheckError, AutoCheckState, BlockCheck, BlockGroup, Board, BoardImage,
    CheckUnit, Corner, FixedPage, Id, Ids, InkBlock, InkPoint, LabelingUnit, LayoutOptions,
    PageOptions, PathCommand, PdfLayoutOptions, Point, Rect, Size, Stamper, Stroke, StrokeColor,
    StrokeSmoother,
};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use uuid::Uuid;
use wasm_bindgen::prelude::*;

type JsResult<T> = Result<T, JsError>;

// MARK: - Conversions

fn parse_id(s: &str) -> JsResult<Id> {
    Uuid::parse_str(s)
        .map(Id)
        .map_err(|e| JsError::new(&format!("invalid id {s:?}: {e}")))
}

fn parse_ids(ids: &[String]) -> JsResult<Ids> {
    ids.iter().map(|s| parse_id(s)).collect()
}

fn id_string(id: Id) -> String {
    id.0.as_hyphenated()
        .encode_upper(&mut Uuid::encode_buffer())
        .to_owned()
}

fn id_strings(ids: &Ids) -> Vec<String> {
    ids.iter().copied().map(id_string).collect()
}

/// Flat `[x, y, pressure, …]` → points (a trailing partial triple is ignored).
fn unpack_points(flat: &[f64]) -> Vec<InkPoint> {
    flat.chunks_exact(3)
        .map(|p| InkPoint {
            x: p[0],
            y: p[1],
            pressure: p[2],
        })
        .collect()
}

fn pack_points(points: &[InkPoint]) -> Vec<f64> {
    points.iter().flat_map(|p| [p.x, p.y, p.pressure]).collect()
}

fn unpack_rect(v: &[f64]) -> JsResult<Rect> {
    match v {
        [x, y, w, h] => Ok(Rect::new(*x, *y, *w, *h)),
        _ => Err(JsError::new("a rectangle needs exactly 4 numbers")),
    }
}

/// `Rect::null()` maps to an empty array (→ JS `null` in the facade).
fn pack_rect(r: Rect) -> Vec<f64> {
    if r.is_null() {
        vec![]
    } else {
        vec![r.x, r.y, r.width, r.height]
    }
}

fn unpack_polygon(flat: &[f64]) -> Vec<Point> {
    flat.chunks_exact(2)
        .map(|p| Point::new(p[0], p[1]))
        .collect()
}

fn color_from_rgba(v: u32) -> StrokeColor {
    let [red, green, blue, alpha] = v.to_be_bytes();
    StrokeColor {
        red,
        green,
        blue,
        alpha,
    }
}

/// Empty (or absent) payloads stand for "bytes not needed" (geometry views strip them).
fn decode_base64(s: &str) -> JsResult<Vec<u8>> {
    if s.is_empty() {
        return Ok(Vec::new());
    }
    STANDARD
        .decode(s.trim())
        .map_err(|e| JsError::new(&format!("invalid image base64: {e}")))
}

fn serializer() -> serde_wasm_bindgen::Serializer {
    serde_wasm_bindgen::Serializer::new().serialize_maps_as_objects(true)
}

fn to_js<T: Serialize + ?Sized>(value: &T) -> JsResult<JsValue> {
    value
        .serialize(&serializer())
        .map_err(|e| JsError::new(&e.to_string()))
}

fn from_js<T: for<'de> Deserialize<'de>>(value: JsValue) -> JsResult<T> {
    serde_wasm_bindgen::from_value(value).map_err(|e| JsError::new(&e.to_string()))
}

/// `undefined` / `null` → `T::default()`.
fn from_js_or_default<T: for<'de> Deserialize<'de> + Default>(value: JsValue) -> JsResult<T> {
    if value.is_undefined() || value.is_null() {
        Ok(T::default())
    } else {
        from_js(value)
    }
}

fn unpack_strokes(
    ids: &[String],
    widths: &[f64],
    colors: &[u32],
    point_counts: &[u32],
    points: &[f64],
    bounds: &[f64],
) -> JsResult<Vec<Stroke>> {
    let n = ids.len();
    if widths.len() != n || colors.len() != n || point_counts.len() != n || bounds.len() != 4 * n {
        return Err(JsError::new(
            "packed stroke arrays have inconsistent lengths",
        ));
    }
    let total: usize = point_counts.iter().map(|&c| c as usize).sum();
    if points.len() != 3 * total {
        return Err(JsError::new(
            "packed stroke points do not match the point counts",
        ));
    }
    let mut start = 0;
    let mut strokes = Vec::with_capacity(n);
    for i in 0..n {
        let end = start + 3 * point_counts[i] as usize;
        strokes.push(Stroke {
            id: parse_id(&ids[i])?,
            width: widths[i],
            color: color_from_rgba(colors[i]),
            points: unpack_points(&points[start..end]),
            bounds: unpack_rect(&bounds[4 * i..4 * i + 4])?,
        });
        start = end;
    }
    Ok(strokes)
}

// MARK: - Packed board

/// A board unpacked into `sumink-core` types. Built per call by the facade and freed right after.
#[wasm_bindgen]
pub struct BoardHandle {
    board: Board,
}

#[wasm_bindgen]
impl BoardHandle {
    /// Strokes are packed column-wise: `points` holds `[x, y, pressure]` triples for all strokes
    /// back to back (`pointCounts[i]` triples for stroke `i`), `bounds` holds 4 numbers per stroke
    /// and `colors` one `0xRRGGBBAA` word per stroke. Image frames hold 4 numbers per image; image
    /// bytes are left empty (see [`BoardHandle::set_image_data`]). `labels` / `groups` are arrays of
    /// `{ strokes: string[], kind }` (or `undefined`).
    #[wasm_bindgen(constructor)]
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        stroke_ids: Vec<String>,
        widths: &[f64],
        colors: &[u32],
        point_counts: &[u32],
        points: &[f64],
        bounds: &[f64],
        image_ids: Vec<String>,
        image_frames: &[f64],
        labels: JsValue,
        groups: JsValue,
    ) -> JsResult<BoardHandle> {
        let strokes = unpack_strokes(&stroke_ids, widths, colors, point_counts, points, bounds)?;
        if image_frames.len() != 4 * image_ids.len() {
            return Err(JsError::new(
                "packed image frames do not match the image ids",
            ));
        }
        let images = image_ids
            .iter()
            .zip(image_frames.chunks_exact(4))
            .map(|(id, f)| {
                Ok(BoardImage {
                    id: parse_id(id)?,
                    frame: unpack_rect(f)?,
                    data: Vec::new(),
                })
            })
            .collect::<JsResult<Vec<_>>>()?;
        Ok(BoardHandle {
            board: Board {
                strokes,
                images,
                labels: from_js_or_default::<Vec<BlockGroup>>(labels)?,
                groups: from_js_or_default::<Vec<BlockGroup>>(groups)?,
            },
        })
    }

    /// Base64 payload per image, in image order (empty string = no bytes). Needed only to encode.
    #[wasm_bindgen(js_name = setImageData)]
    pub fn set_image_data(&mut self, data: Vec<String>) -> JsResult<()> {
        if data.len() != self.board.images.len() {
            return Err(JsError::new("image data count does not match the images"));
        }
        for (im, s) in self.board.images.iter_mut().zip(&data) {
            im.data = decode_base64(s)?;
        }
        Ok(())
    }
}

// MARK: - Stroke geometry

#[wasm_bindgen(js_name = strokeRadius)]
pub fn stroke_radius(pressure: f64, width: f64) -> f64 {
    core::radius(pressure, width)
}

/// `[x, y, width, height]`, or an empty array for no points.
#[wasm_bindgen(js_name = strokeBounds)]
pub fn stroke_bounds(points: &[f64], width: f64) -> Vec<f64> {
    pack_rect(core::bounds(&unpack_points(points), width))
}

#[wasm_bindgen(js_name = strokeOutlineCommands)]
pub fn stroke_outline_commands(points: &[f64], width: f64) -> Vec<f64> {
    core::encode_path_commands(&core::path_commands(&unpack_points(points), width))
}

// MARK: - Live smoothing

/// Encoded outline of the finalized prefix, extended incrementally as the smoother emits points.
struct LiveOutline {
    width: f64,
    stamper: Stamper,
    stamped: usize,
    encoded: Vec<f64>,
}

impl LiveOutline {
    fn new(width: f64) -> Self {
        Self {
            width,
            stamper: Stamper::new(width),
            stamped: 0,
            encoded: Vec::new(),
        }
    }
}

#[wasm_bindgen]
pub struct WasmSmoother {
    inner: StrokeSmoother,
    live: Option<LiveOutline>,
}

#[wasm_bindgen]
impl WasmSmoother {
    #[wasm_bindgen(constructor)]
    pub fn new(spacing: f64, min_input_distance: f64, pressure_smoothing: f64) -> WasmSmoother {
        WasmSmoother {
            inner: StrokeSmoother::new(spacing, min_input_distance, pressure_smoothing),
            live: None,
        }
    }

    /// Adds a raw sample; returns the newly finalized points as flat triples.
    pub fn add(&mut self, x: f64, y: f64, pressure: f64) -> Vec<f64> {
        pack_points(self.inner.add(InkPoint { x, y, pressure }))
    }

    pub fn output(&self) -> Vec<f64> {
        pack_points(self.inner.output())
    }

    pub fn tail(&self) -> Vec<f64> {
        pack_points(self.inner.tail())
    }

    /// Outline of `output` + provisional `tail`: the finalized part is stamped once and cached,
    /// the tail is stamped on a copy of the stamper so it never disturbs the cached prefix.
    #[wasm_bindgen(js_name = livePathCommands)]
    pub fn live_path_commands(&mut self, width: f64) -> Vec<f64> {
        let live = match &mut self.live {
            Some(live) if live.width == width => live,
            slot => slot.insert(LiveOutline::new(width)),
        };
        let output = self.inner.output();
        if live.stamped < output.len() {
            let mut cmds: Vec<PathCommand> = Vec::new();
            for p in &output[live.stamped..] {
                live.stamper.append(*p, &mut cmds);
            }
            live.encoded.extend(core::encode_path_commands(&cmds));
            live.stamped = output.len();
        }
        let mut stamper = live.stamper.clone();
        let mut tail: Vec<PathCommand> = Vec::new();
        for p in self.inner.tail() {
            stamper.append(*p, &mut tail);
        }
        stamper.finish(&mut tail);
        let mut result = Vec::with_capacity(live.encoded.len() + 16 * tail.len());
        result.extend_from_slice(&live.encoded);
        result.extend(core::encode_path_commands(&tail));
        result
    }

    /// Finalizes the remaining segments; returns every dense point as flat triples.
    pub fn finish(&mut self) -> Vec<f64> {
        pack_points(self.inner.finish())
    }
}

// MARK: - Editing operations

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct EraseReply {
    dirty: Rect,
    /// One entry per resulting stroke: `>= 0` keeps input stroke `i`, `-1 - j` takes fragment `j`.
    order: Vec<i64>,
    fragments: Vec<Stroke>,
}

/// `undefined` when nothing was erased, otherwise an [`EraseReply`].
#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn erase(
    stroke_ids: Vec<String>,
    widths: &[f64],
    colors: &[u32],
    point_counts: &[u32],
    points: &[f64],
    bounds: &[f64],
    from_x: f64,
    from_y: f64,
    to_x: f64,
    to_y: f64,
    radius: f64,
) -> JsResult<JsValue> {
    let strokes = unpack_strokes(&stroke_ids, widths, colors, point_counts, points, bounds)?;
    let Some(res) = core::erase(
        &strokes,
        Point::new(from_x, from_y),
        Point::new(to_x, to_y),
        radius,
    ) else {
        return Ok(JsValue::UNDEFINED);
    };
    let index: HashMap<Id, usize> = strokes.iter().enumerate().map(|(i, s)| (s.id, i)).collect();
    let mut reply = EraseReply {
        dirty: res.dirty,
        order: Vec::with_capacity(res.strokes.len()),
        fragments: Vec::new(),
    };
    for s in res.strokes {
        match index.get(&s.id) {
            Some(&i) => reply.order.push(i as i64),
            None => {
                reply.order.push(-1 - reply.fragments.len() as i64);
                reply.fragments.push(s);
            }
        }
    }
    to_js(&reply)
}

#[wasm_bindgen(js_name = selectLasso)]
pub fn select_lasso(board: &BoardHandle, polygon: &[f64], threshold: f64) -> Vec<String> {
    id_strings(&core::selection_in_lasso(
        &unpack_polygon(polygon),
        &board.board,
        threshold,
    ))
}

#[wasm_bindgen(js_name = selectRect)]
pub fn select_rect(board: &BoardHandle, rect: &[f64], threshold: f64) -> JsResult<Vec<String>> {
    Ok(id_strings(&core::selection_in_rect(
        unpack_rect(rect)?,
        &board.board,
        threshold,
    )))
}

#[wasm_bindgen(js_name = hitTest)]
pub fn hit_test(board: &BoardHandle, x: f64, y: f64, tolerance: f64) -> Option<String> {
    core::hit_test_board(Point::new(x, y), &board.board, tolerance).map(id_string)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TranslateReply {
    /// Indices (board order) of the strokes that moved, parallel to `strokes`.
    moved: Vec<u32>,
    strokes: Vec<Stroke>,
    /// Every image frame after the move, in board order.
    image_frames: Vec<Rect>,
}

/// Runs `translate_board`; only the moved strokes are sent back (the rest are unchanged by
/// construction, so the facade keeps the caller's records). Labels / groups are cleared by the
/// core operation (matching Swift `InkOps.translate`).
#[wasm_bindgen(js_name = translateBoard)]
pub fn translate_board(
    board: &BoardHandle,
    ids: Vec<String>,
    dx: f64,
    dy: f64,
) -> JsResult<JsValue> {
    let ids = parse_ids(&ids)?;
    let moved = core::translate_board(&board.board, &ids, dx, dy);
    let mut reply = TranslateReply {
        moved: Vec::new(),
        strokes: Vec::new(),
        image_frames: moved.images.iter().map(|im| im.frame).collect(),
    };
    for (i, s) in moved.strokes.into_iter().enumerate() {
        if ids.contains(&s.id) {
            reply.moved.push(i as u32);
            reply.strokes.push(s);
        }
    }
    to_js(&reply)
}

#[wasm_bindgen(js_name = resizeRect)]
pub fn resize_rect(
    frame: &[f64],
    corner: &str,
    to_x: f64,
    to_y: f64,
    min_side: f64,
) -> JsResult<Vec<f64>> {
    let corner = match corner {
        "topLeft" => Corner::TopLeft,
        "topRight" => Corner::TopRight,
        "bottomLeft" => Corner::BottomLeft,
        "bottomRight" => Corner::BottomRight,
        other => return Err(JsError::new(&format!("unknown corner {other:?}"))),
    };
    let r = core::resize(
        unpack_rect(frame)?,
        corner,
        Point::new(to_x, to_y),
        min_side,
    );
    Ok(vec![r.x, r.y, r.width, r.height])
}

#[wasm_bindgen(js_name = itemsBelow)]
pub fn items_below(board: &BoardHandle, y: f64) -> Vec<String> {
    id_strings(&core::items_below(y, &board.board))
}

#[wasm_bindgen(js_name = minimumSpaceDelta)]
pub fn minimum_space_delta(
    board: &BoardHandle,
    line_y: f64,
    moving_ids: Vec<String>,
) -> JsResult<f64> {
    Ok(core::minimum_space_delta(
        line_y,
        &parse_ids(&moving_ids)?,
        &board.board,
    ))
}

// MARK: - Layout & pagination

#[wasm_bindgen(js_name = analyzeLayout)]
pub fn analyze_layout(board: &BoardHandle, options: JsValue) -> JsResult<JsValue> {
    let options: LayoutOptions = from_js_or_default(options)?;
    to_js(&core::analyze(&board.board, options))
}

#[wasm_bindgen(js_name = assemblePages)]
pub fn assemble_pages(blocks: JsValue, options: JsValue) -> JsResult<JsValue> {
    let blocks: Vec<InkBlock> = from_js(blocks)?;
    let options: PageOptions = from_js_or_default(options)?;
    to_js(&core::pages(&blocks, options))
}

// MARK: - `.sumink` persistence

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DecodedBoard<'a> {
    strokes: &'a [Stroke],
    images: &'a [BoardImage],
    labels: &'a [BlockGroup],
    groups: &'a [BlockGroup],
    #[serde(skip_serializing_if = "Option::is_none")]
    auto_check: Option<&'a AutoCheckState>,
    #[serde(flatten)]
    extensions: core::BoardExtensions,
}

fn has_auto_check(s: &AutoCheckState) -> bool {
    s.enabled || !s.checks.is_empty() || !s.pages.is_empty()
}

/// Decodes `.sumink` v1/v2 JSON into a `BoardState`. An empty auto-check state is omitted.
#[wasm_bindgen(js_name = decodeSuminkJson)]
pub fn decode_sumink_json(json: &str) -> JsResult<JsValue> {
    let (board, state, extensions) =
        core::decode_full(json).map_err(|e| JsError::new(&e.to_string()))?;
    to_js(&DecodedBoard {
        strokes: &board.strokes,
        images: &board.images,
        labels: &board.labels,
        groups: &board.groups,
        auto_check: has_auto_check(&state).then_some(&state),
        extensions,
    })
}

/// Encodes the board (with image bytes set via [`BoardHandle::set_image_data`]) and the optional
/// auto-check state (`undefined` = none) as `.sumink` v2 JSON.
#[wasm_bindgen(js_name = encodeSuminkJson)]
pub fn encode_sumink_json(
    board: &BoardHandle,
    auto_check: JsValue,
    extensions: Option<JsValue>,
) -> JsResult<String> {
    let state = from_js_or_default(auto_check)?;
    let extensions = from_js_or_default(extensions.unwrap_or(JsValue::UNDEFINED))?;
    core::encode_full(&board.board, &state, &extensions).map_err(|e| JsError::new(&e.to_string()))
}

// MARK: - Stage 2: vector PDF

/// Contract `PdfExportOptions`: every field optional; omitted (or `null`) fields keep
/// [`PdfLayoutOptions::default`] (A4 portrait 595.28 × 841.89, margin 36, min width 720, padding 8).
#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct PdfExportOptions {
    #[serde(default)]
    pub overlay_images: Vec<BoardImage>,
    page_width: Option<f64>,
    page_height: Option<f64>,
    margin: Option<f64>,
    min_width: Option<f64>,
    padding: Option<f64>,
    title: Option<String>,
}

impl From<PdfExportOptions> for PdfLayoutOptions {
    fn from(o: PdfExportOptions) -> Self {
        let d = PdfLayoutOptions::default();
        PdfLayoutOptions {
            title: o.title,
            overlay_images: o.overlay_images,
            page_size: Size {
                width: o.page_width.unwrap_or(d.page_size.width),
                height: o.page_height.unwrap_or(d.page_size.height),
            },
            margin: o.margin.unwrap_or(d.margin),
            min_width: o.min_width.unwrap_or(d.min_width),
            padding: o.padding.unwrap_or(d.padding),
        }
    }
}

/// PDF 1.4 bytes, or `undefined` for an empty board. Image bytes must have been set with
/// [`BoardHandle::set_image_data`] so pictures are embedded (`/DCTDecode`, `/FlateDecode`, `/SMask`).
#[wasm_bindgen(js_name = exportPdf)]
pub fn export_pdf(board: &BoardHandle, options: JsValue) -> JsResult<Option<Vec<u8>>> {
    let options: PdfExportOptions = from_js_or_default(options)?;
    Ok(core::export_pdf(&board.board, options.into()))
}

// MARK: - Stage 2: LaTeX → MathML & transcript cleanup

#[wasm_bindgen(js_name = renderLatexHtml)]
pub fn render_latex_html(text: &str) -> String {
    core::render_latex_html(text)
}

#[wasm_bindgen(js_name = latexToMathMl)]
pub fn latex_to_mathml(latex: &str, display: bool) -> String {
    core::latex_to_mathml(latex, display)
}

#[wasm_bindgen(js_name = cleanLatex)]
pub fn clean_latex(reply: &str) -> String {
    core::clean_latex(reply)
}

#[wasm_bindgen(js_name = cleanMarkdown)]
pub fn clean_markdown(reply: &str) -> String {
    core::clean_markdown(reply)
}

#[wasm_bindgen(js_name = stripBlockComments)]
pub fn strip_block_comments(markdown: &str) -> String {
    core::strip_block_comments(markdown)
}

// MARK: - Stage 2: block labeling & AI segmentation

fn reply_error(e: AutoCheckError) -> JsError {
    JsError::new(&e.to_string())
}

#[wasm_bindgen(js_name = labelingUnits)]
pub fn labeling_units(blocks: JsValue) -> JsResult<JsValue> {
    let blocks: Vec<InkBlock> = from_js(blocks)?;
    to_js(&core::labeling_units(&blocks))
}

/// `{ strokes, kind }[]`; throws the core's 「模型的回答不是预期的 JSON 格式」 error.
#[wasm_bindgen(js_name = parseBlockLabels)]
pub fn parse_block_labels(reply: &str, units: JsValue) -> JsResult<JsValue> {
    let units: Vec<LabelingUnit> = from_js(units)?;
    to_js(&core::parse_block_labels(reply, &units).map_err(reply_error)?)
}

#[wasm_bindgen(js_name = parseBlockSegmentation)]
pub fn parse_block_segmentation(reply: &str, units: JsValue) -> JsResult<JsValue> {
    let units: Vec<LabelingUnit> = from_js(units)?;
    to_js(&core::parse_block_segmentation(reply, &units).map_err(reply_error)?)
}

// MARK: - Stage 2: auto-check tracking, pages & reply parsing

#[wasm_bindgen(js_name = autoCheckUnits)]
pub fn auto_check_units(blocks: JsValue) -> JsResult<JsValue> {
    let blocks: Vec<InkBlock> = from_js(blocks)?;
    to_js(&core::auto_check_units(&blocks))
}

/// `{ kind: 'unchecked' } | { kind: 'checked' | 'modified', tag }`.
#[wasm_bindgen(js_name = autoCheckStatus)]
pub fn auto_check_status(unit: JsValue, checks: JsValue) -> JsResult<JsValue> {
    let unit: CheckUnit = from_js(unit)?;
    let checks: Vec<BlockCheck> = from_js(checks)?;
    to_js(&core::auto_check_status(&unit, &checks))
}

/// The checks the unit grew from (by tag number), or `null`.
#[wasm_bindgen(js_name = autoCheckGrownFrom)]
pub fn auto_check_grown_from(unit: JsValue, checks: JsValue) -> JsResult<JsValue> {
    let unit: CheckUnit = from_js(unit)?;
    let checks: Vec<BlockCheck> = from_js(checks)?;
    match core::grown_from(&unit, &checks) {
        Some(grown) => to_js(&grown),
        None => Ok(JsValue::NULL),
    }
}

/// Index of the fixed page the block belongs to, or `undefined`.
#[wasm_bindgen(js_name = autoCheckFixedPageIndex)]
pub fn auto_check_fixed_page_index(block: JsValue, fixed: JsValue) -> JsResult<Option<u32>> {
    let block: InkBlock = from_js(block)?;
    let fixed: Vec<FixedPage> = from_js(fixed)?;
    Ok(core::fixed_page_index(&block, &fixed).map(|i| i as u32))
}

#[wasm_bindgen(js_name = autoCheckOpenPages)]
pub fn auto_check_open_pages(
    blocks: JsValue,
    fixed: JsValue,
    options: JsValue,
) -> JsResult<JsValue> {
    let blocks: Vec<InkBlock> = from_js(blocks)?;
    let fixed: Vec<FixedPage> = from_js(fixed)?;
    let options: PageOptions = from_js_or_default(options)?;
    to_js(&core::open_pages(&blocks, &fixed, options))
}

#[wasm_bindgen(js_name = autoCheckIsFixedPageModified)]
pub fn auto_check_is_fixed_page_modified(
    page: JsValue,
    index: u32,
    blocks: JsValue,
    fixed: JsValue,
) -> JsResult<bool> {
    let page: FixedPage = from_js(page)?;
    let blocks: Vec<InkBlock> = from_js(blocks)?;
    let fixed: Vec<FixedPage> = from_js(fixed)?;
    Ok(core::is_fixed_page_modified(
        &page,
        index as usize,
        &blocks,
        &fixed,
    ))
}

#[wasm_bindgen(js_name = autoCheckParseChecks)]
pub fn auto_check_parse_checks(reply: &str, expected_tags: Vec<String>) -> JsResult<JsValue> {
    to_js(&core::parse_checks(reply, &expected_tags).map_err(reply_error)?)
}

#[wasm_bindgen(js_name = autoCheckParsePageCheck)]
pub fn auto_check_parse_page_check(reply: &str, expected_tags: Vec<String>) -> JsResult<JsValue> {
    to_js(&core::parse_page_check(reply, &expected_tags).map_err(reply_error)?)
}

// MARK: - Stage 2: frozen prompts

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AutoCheckPrompts {
    rules: &'static str,
    check_answer_format: &'static str,
    conversation_intro: &'static str,
    previous_pages_heading: &'static str,
    checked_blocks_heading: &'static str,
    no_verdict_note: &'static str,
    page_request_intro: &'static str,
    transcription_requirements: &'static str,
    recheck_later_intro: &'static str,
    readings_heading: &'static str,
}

/// Contract `AiPromptBundle`: the Swift-parity prompt constants of `sumink-core`, verbatim.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AiPromptBundle {
    default_formula: &'static str,
    default_document: &'static str,
    block_labeling: &'static str,
    block_segmentation: &'static str,
    page_marker: &'static str,
    auto_check: AutoCheckPrompts,
}

fn prompt_bundle() -> AiPromptBundle {
    AiPromptBundle {
        default_formula: core::DEFAULT_FORMULA_PROMPT,
        default_document: core::DEFAULT_DOCUMENT_PROMPT,
        block_labeling: core::BLOCK_LABELING_PROMPT,
        block_segmentation: core::BLOCK_SEGMENTATION_PROMPT,
        page_marker: core::PAGE_MARKER,
        auto_check: AutoCheckPrompts {
            rules: core::AUTO_CHECK_RULES,
            check_answer_format: core::AUTO_CHECK_ANSWER_FORMAT,
            conversation_intro: core::CONVERSATION_INTRO,
            previous_pages_heading: core::PREVIOUS_PAGES_HEADING,
            checked_blocks_heading: core::CHECKED_BLOCKS_HEADING,
            no_verdict_note: core::NO_VERDICT_NOTE,
            page_request_intro: core::PAGE_REQUEST_INTRO,
            transcription_requirements: core::TRANSCRIPTION_REQUIREMENTS,
            recheck_later_intro: core::RECHECK_LATER_INTRO,
            readings_heading: core::READINGS_HEADING,
        },
    }
}

#[wasm_bindgen(js_name = aiPrompts)]
pub fn ai_prompts() -> JsResult<JsValue> {
    to_js(&prompt_bundle())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rgba_words_round_trip() {
        let c = color_from_rgba(0x1D4ED880);
        assert_eq!((c.red, c.green, c.blue, c.alpha), (0x1D, 0x4E, 0xD8, 0x80));
    }

    #[test]
    fn empty_base64_is_no_bytes() {
        assert!(decode_base64("").unwrap().is_empty());
        assert_eq!(decode_base64("aGVsbG8=").unwrap(), b"hello");
    }

    #[test]
    fn null_rect_packs_empty() {
        assert!(pack_rect(Rect::null()).is_empty());
        assert_eq!(pack_rect(Rect::new(1., 2., 3., 4.)), vec![1., 2., 3., 4.]);
    }

    #[test]
    fn live_outline_matches_full_stamp() {
        let mut s = WasmSmoother::new(1., 0.5, 0.45);
        for i in 0..40 {
            let t = i as f64 * 0.3;
            s.add(10. * t, 20. * t.sin(), 0.5 + 0.01 * i as f64);
            if i % 7 == 0 {
                let mut points = s.inner.output().to_vec();
                points.extend_from_slice(s.inner.tail());
                let full = core::encode_path_commands(&core::path_commands(&points, 2.6));
                assert_eq!(s.live_path_commands(2.6), full);
            }
        }
        s.finish();
        let full = core::encode_path_commands(&core::path_commands(s.inner.output(), 2.6));
        assert_eq!(s.live_path_commands(2.6), full);
    }

    #[test]
    fn ids_are_uppercase() {
        let id = parse_id("eddf84b1-2490-4545-811f-f4ee6379e29c").unwrap();
        assert_eq!(id_string(id), "EDDF84B1-2490-4545-811F-F4EE6379E29C");
    }

    // MARK: Stage 2 DTOs (serde_json uses the same field names serde-wasm-bindgen produces)

    use serde_json::{json, Value};

    const A: &str = "00000000-0000-4000-8000-000000000001";
    const B: &str = "00000000-0000-4000-8000-000000000002";
    const C: &str = "00000000-0000-4000-8000-000000000003";

    fn unit(ids: &[&str]) -> CheckUnit {
        serde_json::from_value(json!({
            "strokeIds": ids,
            "bounds": {"x": 0., "y": 0., "width": 10., "height": 10.},
            "kind": "text",
            "imageIds": [],
            "blockIndex": 0,
        }))
        .unwrap()
    }

    #[test]
    fn block_check_records_round_trip_with_strokes_key() {
        let record = json!({
            "tag": "B1",
            "strokes": [A, B],
            "reading": "x^2",
            "dismissed": true,
            "issues": [{"severity": "error", "summary": "s", "detail": "d", "related": ["B2"]}],
        });
        let check: BlockCheck = serde_json::from_value(record.clone()).unwrap();
        assert_eq!(check.ids.len(), 2);
        assert_eq!(serde_json::to_value(&check).unwrap(), record);

        let checks = vec![
            check,
            serde_json::from_value(json!({
                "tag": "B2", "strokes": [C], "reading": "", "dismissed": false, "issues": [],
            }))
            .unwrap(),
        ];
        let grown = core::grown_from(&unit(&[A, B, C]), &checks).unwrap();
        let tags: Vec<_> = grown.iter().map(|c| c.tag.as_str()).collect();
        assert_eq!(tags, ["B1", "B2"]);
        assert_eq!(
            serde_json::to_value(core::auto_check_status(&unit(&[A, B]), &checks)).unwrap(),
            json!({"kind": "checked", "tag": "B1"})
        );
        assert_eq!(
            serde_json::to_value(core::auto_check_status(
                &unit(&["00000000-0000-4000-8000-0000000000ff"]),
                &checks
            ))
            .unwrap(),
            json!({"kind": "unchecked"})
        );
    }

    #[test]
    fn fixed_page_records_keep_rect_tuple() {
        let record = json!({"ids": [A], "rect": [0., 0., 200., 100.], "tags": ["B1"], "markdown": "<!-- B1 -->\n# T\n"});
        let page: FixedPage = serde_json::from_value(record.clone()).unwrap();
        assert_eq!(page.rect, [0., 0., 200., 100.]);
        assert_eq!(serde_json::to_value(&page).unwrap(), record);
        let block: InkBlock = serde_json::from_value(json!({
            "kind": "text",
            "bounds": {"x": 0., "y": 10., "width": 100., "height": 20.},
            "strokeIds": [B],
            "imageIds": [],
            "lines": [],
            "children": [],
        }))
        .unwrap();
        // No shared ids, but the block lies inside the page rect.
        assert_eq!(core::fixed_page_index(&block, &[page]), Some(0));
    }

    #[test]
    fn labeling_units_and_groups_use_contract_keys() {
        let block: InkBlock = serde_json::from_value(json!({
            "kind": "text",
            "bounds": {"x": 0., "y": 0., "width": 100., "height": 20.},
            "strokeIds": [B, A],
            "imageIds": [],
            "lines": [{"bounds": {"x": 0., "y": 0., "width": 100., "height": 20.}, "strokeIds": [B, A], "kind": "text", "hasFraction": false, "hasEquals": false}],
            "children": [],
        }))
        .unwrap();
        let units = core::labeling_units(&[block]);
        let v = serde_json::to_value(&units).unwrap();
        assert_eq!(v[0]["tag"], "L1");
        assert_eq!(v[0]["isLine"], true);
        assert_eq!(v[0]["ids"], json!([A, B]));
        let labels = core::parse_block_labels(r#"{"L1": "formula"}"#, &units).unwrap();
        assert_eq!(
            serde_json::to_value(labels).unwrap(),
            json!([{"strokes": [A, B], "kind": "formula"}])
        );
        let err = core::parse_block_segmentation("nothing", &units).unwrap_err();
        assert!(err
            .to_string()
            .starts_with("模型的回答不是预期的 JSON 格式"));
    }

    #[test]
    fn pdf_options_fill_defaults() {
        let o: PdfLayoutOptions = serde_json::from_value::<PdfExportOptions>(json!({}))
            .unwrap()
            .into();
        let d = PdfLayoutOptions::default();
        assert_eq!(
            (o.page_size, o.margin, o.min_width, o.padding, o.title),
            (d.page_size, d.margin, d.min_width, d.padding, None)
        );
        let o: PdfLayoutOptions = serde_json::from_value::<PdfExportOptions>(json!({
            "pageWidth": 612., "pageHeight": null, "margin": 20., "title": "中文",
        }))
        .unwrap()
        .into();
        assert_eq!(
            o.page_size,
            Size {
                width: 612.,
                height: d.page_size.height
            }
        );
        assert_eq!(
            (o.margin, o.min_width, o.padding),
            (20., d.min_width, d.padding)
        );
        assert_eq!(o.title.as_deref(), Some("中文"));
    }

    #[test]
    fn pdf_export_embeds_base64_images() {
        const PNG_RGBA: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
        const JPEG: &str = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAADAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABgf/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCtASg0f//Z";
        let images = [PNG_RGBA, JPEG]
            .iter()
            .enumerate()
            .map(|(i, b64)| BoardImage {
                id: Id::fresh(),
                frame: Rect::new(10. + 60. * i as f64, 10., 40., 40.),
                data: decode_base64(b64).unwrap(),
            })
            .collect();
        let points: Vec<_> = (0..20)
            .map(|i| InkPoint {
                x: 10. + 4. * i as f64,
                y: 80.,
                pressure: 0.6,
            })
            .collect();
        let board = Board {
            strokes: vec![Stroke::new(
                Id::fresh(),
                points,
                2.6,
                color_from_rgba(0x1D4ED8FF),
            )],
            images,
            ..Board::default()
        };
        let options: PdfExportOptions = serde_json::from_value(json!({"title": "中文"})).unwrap();
        let pdf = core::export_pdf(&board, options.into()).unwrap();
        let text = String::from_utf8_lossy(&pdf);
        assert!(text.starts_with("%PDF-1.4"));
        assert!(text.contains("/Title <FEFF4E2D6587>"));
        assert!(text.contains("/SMask"));
        assert!(text.contains("/Filter /DCTDecode"));
        assert_eq!(
            text.matches("/Subtype /Image").count(),
            3,
            "RGB + alpha mask + JPEG"
        );
        let overlays: PdfExportOptions = serde_json::from_value(json!({
            "overlayImages": [{
                "id": A, "frame": {"x": 10., "y": 20., "width": 30., "height": 40.}, "dataBase64": PNG_RGBA
            }]
        })).unwrap();
        let notes_only = core::export_pdf(&Board::default(), overlays.into()).unwrap();
        assert!(String::from_utf8_lossy(&notes_only).contains("/Subtype /Image"));
        assert!(core::export_pdf(&Board::default(), PdfExportOptions::default().into()).is_none());
    }

    #[test]
    fn prompt_bundle_matches_golden_constants() {
        let golden: Value = serde_json::from_str(include_str!(
            "../../../golden/fixtures/stage2-vectors-golden.json"
        ))
        .unwrap();
        let b = serde_json::to_value(prompt_bundle()).unwrap();
        let ac = &b["autoCheck"];
        let ordered = json!([
            b["defaultFormula"],
            b["defaultDocument"],
            b["blockLabeling"],
            b["blockSegmentation"],
            b["pageMarker"],
            ac["rules"],
            ac["checkAnswerFormat"],
            ac["conversationIntro"],
            ac["previousPagesHeading"],
            ac["checkedBlocksHeading"],
            ac["noVerdictNote"],
            ac["pageRequestIntro"],
            ac["transcriptionRequirements"],
            ac["recheckLaterIntro"],
            ac["readingsHeading"],
        ]);
        assert_eq!(ordered, golden["prompts"]);
        assert_eq!(b.as_object().unwrap().len(), 6);
        assert_eq!(ac.as_object().unwrap().len(), 10);
    }
}
