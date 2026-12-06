use crate::*;
use serde::{Deserialize, Serialize};
use serde_json::Value;

// Persisted extension records are constructed by the validating decoder. Their fields
// stay private so an encode cannot reintroduce pending requests or unrounded coordinates.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct BoardExtensions {
    #[serde(deserialize_with = "records", skip_serializing_if = "Vec::is_empty")]
    pub asks: Vec<AskRecord>,
    #[serde(deserialize_with = "records", skip_serializing_if = "Vec::is_empty")]
    pub notes: Vec<PinnedNoteRecord>,
    #[serde(
        deserialize_with = "context_record",
        skip_serializing_if = "empty_context"
    )]
    pub context: Option<BoardContextRecord>,
}

fn empty_context(context: &Option<BoardContextRecord>) -> bool {
    context
        .as_ref()
        .is_none_or(|c| c == &BoardContextRecord::default())
}

fn records<'de, D, T>(d: D) -> Result<Vec<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: serde::de::DeserializeOwned,
{
    Ok(match Value::deserialize(d)? {
        Value::Array(items) => valid_records(items),
        _ => {
            eprintln!("已跳过无效扩展列表");
            Vec::new()
        }
    })
}

fn valid_records<T: serde::de::DeserializeOwned>(items: Vec<Value>) -> Vec<T> {
    items
        .into_iter()
        .filter_map(|item| {
            let record = item
                .is_object()
                .then(|| serde_json::from_value(item).ok())
                .flatten();
            if record.is_none() {
                eprintln!("已跳过无效扩展记录");
            }
            record
        })
        .collect()
}

fn context_record<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Option<BoardContextRecord>, D::Error> {
    let v = Value::deserialize(d)?;
    if !v.is_object() {
        return Ok(None);
    }
    Ok(serde_json::from_value::<BoardContextRecord>(v)
        .map_err(|_| eprintln!("已跳过无效资料上下文"))
        .ok()
        .filter(|c| c != &BoardContextRecord::default()))
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(transparent)]
struct Identifier(String);

impl<'de> Deserialize<'de> for Identifier {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let mut s = String::deserialize(d)?;
        if s.trim().is_empty() {
            return Err(serde::de::Error::custom("标识不能为空"));
        }
        if s.len() == 36 && uuid::Uuid::parse_str(&s).is_ok() {
            s.make_ascii_uppercase();
        }
        Ok(Self(s))
    }
}

fn coordinate<'de, D: serde::Deserializer<'de>>(d: D) -> Result<f64, D::Error> {
    let v = f64::deserialize(d)?;
    Ok(round_coordinate(v))
}

fn round_coordinate(v: f64) -> f64 {
    if (v * 100.).is_finite() {
        round(v)
    } else {
        v
    }
}

fn bounds<'de, D: serde::Deserializer<'de>>(d: D) -> Result<[f64; 4], D::Error> {
    Ok(<[f64; 4]>::deserialize(d)?.map(round_coordinate))
}

fn turn_list<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Vec<AskTurnRecord>, D::Error> {
    Ok(valid_records(Vec::<Value>::deserialize(d)?))
}

fn target_ids<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Vec<Id>, D::Error> {
    Vec::<String>::deserialize(d)?
        .into_iter()
        .map(|s| {
            if s.len() != 36 {
                return Err(serde::de::Error::custom("无效的目标 UUID"));
            }
            uuid::Uuid::parse_str(&s)
                .map(Id)
                .map_err(serde::de::Error::custom)
        })
        .collect()
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum AskStatus {
    Ready,
    Error,
    #[serde(alias = "pending")]
    Interrupted,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Role {
    User,
    Assistant,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum ReferenceKind {
    Pdf,
    Markdown,
    Text,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum ReferenceSourceKind {
    File,
    Folder,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum PanelSide {
    Left,
    Right,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Citation {
    ref_id: Identifier,
    #[serde(skip_serializing_if = "Option::is_none")]
    page: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    section: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AskTurnRecord {
    role: Role,
    content: String,
    created_at: f64,
    #[serde(
        default,
        deserialize_with = "records",
        skip_serializing_if = "Vec::is_empty"
    )]
    citations: Vec<Citation>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AskRecord {
    id: Identifier,
    #[serde(deserialize_with = "target_ids")]
    stroke_ids: Vec<Id>,
    #[serde(deserialize_with = "target_ids")]
    image_ids: Vec<Id>,
    #[serde(deserialize_with = "bounds")]
    last_complete_bounds: [f64; 4],
    status: AskStatus,
    dismissed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    unread: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error_message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<String>,
    #[serde(deserialize_with = "turn_list")]
    turns: Vec<AskTurnRecord>,
    created_at: f64,
    updated_at: f64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PinnedNoteRecord {
    id: Identifier,
    #[serde(skip_serializing_if = "Option::is_none")]
    ask_id: Option<Identifier>,
    #[serde(deserialize_with = "coordinate")]
    x: f64,
    #[serde(deserialize_with = "coordinate")]
    y: f64,
    #[serde(deserialize_with = "coordinate")]
    width: f64,
    title: String,
    markdown: String,
    collapsed: bool,
    created_at: f64,
    updated_at: f64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReferenceOutline {
    title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    page: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    line: Option<f64>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReferenceItemRecord {
    id: Identifier,
    name: String,
    kind: ReferenceKind,
    source_kind: ReferenceSourceKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    relative_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    size: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    page_count: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    char_count: Option<f64>,
    #[serde(
        default,
        deserialize_with = "records",
        skip_serializing_if = "Vec::is_empty"
    )]
    outline: Vec<ReferenceOutline>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReferenceRoot {
    id: Identifier,
    kind: ReferenceSourceKind,
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    path: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct BoardContextRecord {
    #[serde(default, deserialize_with = "records")]
    roots: Vec<ReferenceRoot>,
    #[serde(default, deserialize_with = "records")]
    items: Vec<ReferenceItemRecord>,
    #[serde(skip_serializing_if = "Option::is_none")]
    active_ref_id: Option<Identifier>,
    #[serde(skip_serializing_if = "Option::is_none")]
    active_page: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    active_anchor: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    panel_open: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    panel_side: Option<PanelSide>,
    #[serde(skip_serializing_if = "Option::is_none")]
    panel_width: Option<f64>,
}

#[derive(Serialize, Deserialize)]
struct File<E = BoardExtensions> {
    version: i64,
    strokes: Vec<Record>,
    images: Option<Vec<ImageRecord>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    labels: Option<Vec<Label>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    groups: Option<Vec<Label>>,
    #[serde(rename = "autoCheck", skip_serializing_if = "Option::is_none")]
    auto_check: Option<Value>,
    #[serde(flatten)]
    extensions: E,
}
#[derive(Serialize, Deserialize)]
struct Record {
    id: Id,
    width: f64,
    points: Vec<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    color: Option<String>,
}
#[derive(Serialize, Deserialize)]
struct ImageRecord {
    id: Id,
    frame: Vec<f64>,
    #[serde(with = "crate::types::bytes")]
    data: Vec<u8>,
}
#[derive(Serialize, Deserialize)]
struct Label {
    strokes: Ids,
    kind: String,
}
fn pruned(mut s: AutoCheckState, b: &Board) -> AutoCheckState {
    let strokes = b.strokes.iter().map(|s| s.id).collect();
    let all = b.ids();
    s.checks.retain(|c| !c.ids.is_disjoint(&strokes));
    s.pages.retain(|p| !p.ids.is_disjoint(&all));
    s
}
pub fn decode_json(json: &str) -> serde_json::Result<Board> {
    Ok(decode_with_auto_check(json)?.0)
}
pub fn decode_with_auto_check(json: &str) -> serde_json::Result<(Board, AutoCheckState)> {
    let (board, state, _) = decode_full(json)?;
    Ok((board, state))
}

pub fn decode_full(json: &str) -> serde_json::Result<(Board, AutoCheckState, BoardExtensions)> {
    let file: File = serde_json::from_str(json)?;
    let strokes: Vec<_> = file
        .strokes
        .into_iter()
        .filter(|s| s.points.len() >= 3)
        .map(|s| {
            Stroke::new(
                s.id,
                s.points
                    .chunks_exact(3)
                    .map(|p| InkPoint {
                        x: p[0],
                        y: p[1],
                        pressure: p[2],
                    })
                    .collect(),
                s.width,
                s.color
                    .as_deref()
                    .and_then(StrokeColor::from_hex)
                    .unwrap_or(StrokeColor::BLACK),
            )
        })
        .collect();
    let present: Ids = strokes.iter().map(|s| s.id).collect();
    let images = file
        .images
        .unwrap_or_default()
        .into_iter()
        .filter_map(|im| {
            let [x, y, w, h] = im.frame[..] else {
                return None;
            };
            (w > 0. && h > 0.).then_some(BoardImage {
                id: im.id,
                frame: Rect::new(x, y, w, h),
                data: im.data,
            })
        })
        .collect();
    let convert = |l: Label| {
        Some(BlockGroup {
            ids: l.strokes,
            kind: serde_json::from_value(Value::String(l.kind)).ok()?,
        })
    };
    let mut labels = Vec::<BlockGroup>::new();
    for l in file
        .labels
        .unwrap_or_default()
        .into_iter()
        .filter_map(convert)
        .filter(|l| !l.ids.is_empty() && l.ids.is_subset(&present))
    {
        labels.retain(|old| old.ids != l.ids);
        labels.push(l)
    }
    let groups = file
        .groups
        .unwrap_or_default()
        .into_iter()
        .filter_map(convert)
        .filter(|g| !matches!(g.kind, InkBlockKind::Image | InkBlockKind::Figure))
        .filter_map(|mut g| {
            g.ids.retain(|id| present.contains(id));
            (!g.ids.is_empty()).then_some(g)
        })
        .collect();
    let b = Board {
        strokes,
        images,
        labels,
        groups,
    };
    let state = file
        .auto_check
        .and_then(|v| decode_state(v).ok())
        .filter(|s| s.next_tag > 0 && s.next_tag < i64::MAX)
        .unwrap_or_default();
    let s = pruned(state, &b);
    Ok((b, s, file.extensions))
}
// Decode the optional envelope independently. A numeric rectangle with the wrong
// length invalidates its page only, as in Swift's StoredPage -> FixedPage pass.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredState {
    enabled: bool,
    next_tag: i64,
    checks: Vec<BlockCheck>,
    pages: Vec<StoredPage>,
}
#[derive(Deserialize)]
struct StoredPage {
    ids: Ids,
    rect: Vec<f64>,
    tags: Vec<String>,
    markdown: String,
}
fn decode_state(v: Value) -> serde_json::Result<AutoCheckState> {
    let state: StoredState = serde_json::from_value(v)?;
    let pages = state
        .pages
        .into_iter()
        .filter_map(|p| {
            let rect: [f64; 4] = p.rect.try_into().ok()?;
            (rect[2] > 0. && rect[3] > 0.).then_some(FixedPage {
                rect,
                ids: p.ids,
                tags: p.tags,
                markdown: p.markdown,
            })
        })
        .collect();
    Ok(AutoCheckState {
        enabled: state.enabled,
        next_tag: state.next_tag,
        checks: state.checks,
        pages,
    })
}
fn round(v: f64) -> f64 {
    (v * 100.).round() / 100.
}
pub fn encode_json(b: &Board) -> serde_json::Result<String> {
    encode_with_auto_check(b, &AutoCheckState::default())
}
pub fn encode_with_auto_check(b: &Board, s: &AutoCheckState) -> serde_json::Result<String> {
    encode_full(b, s, &BoardExtensions::default())
}

pub fn encode_full(
    b: &Board,
    s: &AutoCheckState,
    extensions: &BoardExtensions,
) -> serde_json::Result<String> {
    let present: Ids = b.strokes.iter().map(|s| s.id).collect();
    let strokes = b
        .strokes
        .iter()
        .map(|s| Record {
            id: s.id,
            width: s.width,
            points: s
                .points
                .iter()
                .flat_map(|p| [round(p.x), round(p.y), round(p.pressure)])
                .collect(),
            color: (s.color != StrokeColor::BLACK).then(|| s.color.hex_string()),
        })
        .collect();
    let images = b
        .images
        .iter()
        .map(|im| ImageRecord {
            id: im.id,
            data: im.data.clone(),
            frame: [
                im.frame.min_x(),
                im.frame.min_y(),
                im.frame.width.abs(),
                im.frame.height.abs(),
            ]
            .map(round)
            .to_vec(),
        })
        .collect();
    let label = |g: &BlockGroup, ids: Ids| Label {
        strokes: ids,
        kind: g.kind.as_str().into(),
    };
    let mut labels: Vec<_> = b
        .labels
        .iter()
        .filter(|g| g.ids.is_subset(&present))
        .map(|g| label(g, g.ids.clone()))
        .collect();
    labels.sort_by(|a, b| a.strokes.cmp(&b.strokes));
    let groups: Vec<_> = b
        .groups
        .iter()
        .map(|g| label(g, &g.ids & &present))
        .filter(|g| !g.strokes.is_empty())
        .collect();
    let s = pruned(s.clone(), b);
    let auto_check = if s.enabled || !s.checks.is_empty() || !s.pages.is_empty() {
        Some(serde_json::to_value(s)?)
    } else {
        None
    };
    serde_json::to_string(&File {
        version: 2,
        strokes,
        images: Some(images),
        labels: (!labels.is_empty()).then_some(labels),
        groups: (!groups.is_empty()).then_some(groups),
        auto_check,
        extensions,
    })
}

#[cfg(test)]
mod extension_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn full_codec_normalizes_and_isolates_extension_records() {
        let id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        let ask = json!({
            "id":id,"strokeIds":[id],"imageIds":[],"lastCompleteBounds":[-1.125,2.126,3,4],
            "status":"pending","dismissed":false,"model":"test","unread":true,
            "turns":[false,{"role":"assistant","content":"$x$","createdAt":1,"citations":[{},{"refId":"ref_1"}]}],
            "createdAt":1,"updatedAt":2
        });
        let note = json!({"id":id,"askId":id,"x":-1.125,"y":12.124,"width":33.125,"title":"title",
            "markdown":"$x$","collapsed":false,"createdAt":1,"updatedAt":2});
        let ext = json!({"asks":[ask,false],"notes":[null,note],"context":{
            "panelOpen":false,"activeRefId":"ref_1","items":[{"kind":"bad"},{
                "id":"ref_1","name":"a.pdf","kind":"pdf","sourceKind":"folder","size":25,"outline":[false,{"title":"Section","page":1}]
            }],"roots":[{"id":id,"kind":"folder","name":"refs"}]
        }});
        let b = Board::default();
        let state = AutoCheckState::default();
        let e: BoardExtensions = serde_json::from_value(ext.clone()).unwrap();
        let encoded = encode_full(&b, &state, &e).unwrap();
        let mut raw = ext;
        raw["strokes"] = json!([]);
        raw["version"] = json!(2);
        let (board, state, ext) = decode_full(&raw.to_string()).unwrap();
        assert_eq!(encoded, encode_full(&board, &state, &ext).unwrap());
        let file: Value = serde_json::from_str(&encoded).unwrap();
        let ask = &file["asks"][0];
        assert_eq!(file["asks"].as_array().unwrap().len(), 1);
        assert_eq!(ask["status"], "interrupted");
        assert_eq!(ask["strokeIds"], json!([id.to_uppercase()]));
        assert_eq!(ask["lastCompleteBounds"], json!([-1.13, 2.13, 3.0, 4.0]));
        assert_eq!(ask["turns"][0]["citations"], json!([{"refId":"ref_1"}]));
        assert_eq!(file["notes"][0]["askId"], id.to_uppercase());
        assert_eq!(file["notes"][0]["width"], 33.13);
        assert_eq!(file["context"]["items"][0]["size"], 25.0);
        assert_eq!(file["context"]["roots"][0]["id"], id.to_uppercase());
        assert_eq!(
            file["context"]["items"][0]["outline"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
    }

    #[test]
    fn empty_or_damaged_extensions_leave_legacy_encoding_unchanged() {
        for raw in [
            json!({}),
            json!({"asks":[],"notes":[],"context":{"roots":[],"items":[]}}),
            json!({"asks":[false],"notes":{},"context":"invalid"}),
        ] {
            let e = serde_json::from_value(raw).unwrap();
            assert_eq!(
                encode_full(&Board::default(), &AutoCheckState::default(), &e).unwrap(),
                r#"{"version":2,"strokes":[],"images":[]}"#
            );
        }
    }
}
