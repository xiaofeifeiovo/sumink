use crate::{
    pages::pdf_layout_with_options, path_commands, Board, BoardImage, Ids, PathCommand,
    PdfLayoutOptions, StrokeColor,
};
use flate2::{write::ZlibEncoder, Compression};
use std::collections::BTreeMap;
use std::fmt::Write as FmtWrite;
use std::io::{Cursor, Write};

#[derive(Default)]
struct Objects(Vec<Vec<u8>>);
impl Objects {
    fn add(&mut self, bytes: impl Into<Vec<u8>>) -> usize {
        self.0.push(bytes.into());
        self.0.len()
    }
    fn stream(&mut self, dict: &str, bytes: &[u8]) -> usize {
        let mut obj = format!("<< {dict} /Length {} >>\nstream\n", bytes.len()).into_bytes();
        obj.extend_from_slice(bytes);
        obj.extend_from_slice(b"\nendstream");
        self.add(obj)
    }
    fn finish(self, root: usize, info: usize) -> Vec<u8> {
        let mut pdf = b"%PDF-1.4\n%\xE2\xE3\xCF\xD3\n".to_vec();
        let mut offsets = vec![];
        for (i, object) in self.0.into_iter().enumerate() {
            offsets.push(pdf.len());
            writeln!(pdf, "{} 0 obj", i + 1).unwrap();
            pdf.extend(object);
            pdf.extend_from_slice(b"\nendobj\n");
        }
        let start = pdf.len();
        let count = offsets.len() + 1;
        writeln!(pdf, "xref\n0 {count}\n0000000000 65535 f ").unwrap();
        for offset in offsets {
            writeln!(pdf, "{offset:010} 00000 n ").unwrap()
        }
        writeln!(pdf,"trailer\n<< /Size {count} /Root {root} 0 R /Info {info} 0 R >>\nstartxref\n{start}\n%%EOF").unwrap();
        pdf
    }
}
fn deflate(bytes: &[u8]) -> Vec<u8> {
    let mut encoder = ZlibEncoder::new(Vec::new(), Compression::fast());
    encoder.write_all(bytes).unwrap();
    encoder.finish().unwrap()
}
// Validate the marker boundaries before reading dimensions; scan data remains compressed.
fn jpeg(data: &[u8]) -> Option<(u16, u16, &'static str)> {
    if !data.starts_with(b"\xff\xd8") {
        return None;
    }
    let mut i = 2;
    let mut frame = None;
    while i < data.len() {
        if data[i] != 0xff {
            return None;
        }
        while data.get(i) == Some(&0xff) {
            i += 1
        }
        let marker = *data.get(i)?;
        i += 1;
        if matches!(marker, 0 | 0xd8 | 0xd9) {
            return None;
        }
        if matches!(marker, 1 | 0xd0..=0xd7) {
            continue;
        }
        let len = u16::from_be_bytes(data.get(i..i + 2)?.try_into().ok()?) as usize;
        if len < 2 {
            return None;
        }
        let body = data.get(i + 2..i + len)?;
        i += len;
        if matches!(marker, 0xc0..=0xc3) {
            let count = *body.get(5)?;
            if body.len() != 6 + 3 * count as usize || body[0] != 8 {
                return None;
            }
            let h = u16::from_be_bytes([body[1], body[2]]);
            let w = u16::from_be_bytes([body[3], body[4]]);
            if w == 0 || h == 0 {
                return None;
            }
            frame = Some((
                w,
                h,
                match count {
                    1 => "DeviceGray",
                    3 => "DeviceRGB",
                    4 => "DeviceCMYK",
                    _ => return None,
                },
            ));
        }
        if marker == 0xda {
            if body.len() != 4 + 2 * usize::from(*body.first()?)
                || !data[i..].windows(2).any(|s| s == [0xff, 0xd9])
            {
                return None;
            }
            return frame;
        }
    }
    None
}
fn embed_image(objects: &mut Objects, data: &[u8]) -> Option<usize> {
    let base = "/Type /XObject /Subtype /Image /BitsPerComponent 8";
    if let Some((w, h, space)) = jpeg(data) {
        return Some(objects.stream(
            &format!("{base} /Width {w} /Height {h} /ColorSpace /{space} /Filter /DCTDecode"),
            data,
        ));
    }
    if !data.starts_with(b"\x89PNG\r\n\x1a\n") {
        return None;
    }
    let mut decoder = png::Decoder::new(Cursor::new(data));
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = decoder.read_info().ok()?;
    let size = reader.output_buffer_size();
    if size > 128 * 1024 * 1024 {
        return None;
    }
    let mut buf = vec![0; size];
    let image = reader.next_frame(&mut buf).ok()?;
    reader.finish().ok()?;
    let (channels, space, alpha) = match image.color_type {
        png::ColorType::Grayscale => (1, "DeviceGray", false),
        png::ColorType::GrayscaleAlpha => (2, "DeviceGray", true),
        png::ColorType::Rgb => (3, "DeviceRGB", false),
        png::ColorType::Rgba => (4, "DeviceRGB", true),
        _ => return None,
    };
    let base = format!(
        "{base} /Width {} /Height {} /Filter /FlateDecode",
        image.width, image.height
    );
    let samples = &buf[..image.buffer_size()];
    let mut mask = String::new();
    let bytes = if alpha {
        let mut colors = Vec::new();
        let mut alphas = Vec::new();
        for px in samples.chunks_exact(channels) {
            colors.extend_from_slice(&px[..channels - 1]);
            alphas.push(px[channels - 1])
        }
        if alphas.iter().any(|&a| a != 255) {
            let id = objects.stream(
                &format!("{base} /ColorSpace /DeviceGray"),
                &deflate(&alphas),
            );
            mask = format!(" /SMask {id} 0 R")
        }
        deflate(&colors)
    } else {
        deflate(samples)
    };
    Some(objects.stream(&format!("{base} /ColorSpace /{space}{mask}"), &bytes))
}
fn pdf_string(s: &str) -> String {
    if s.bytes().all(|c| (32..=126).contains(&c)) {
        let mut out = String::from("(");
        for c in s.chars() {
            if matches!(c, '(' | ')' | '\\') {
                out.push('\\')
            }
            out.push(c)
        }
        out.push(')');
        out
    } else {
        let mut out = String::from("<FEFF");
        for u in s.encode_utf16() {
            write!(out, "{u:04X}").unwrap()
        }
        out.push('>');
        out
    }
}
fn rgb(s: &mut String, c: StrokeColor) {
    writeln!(
        s,
        "{} {} {} rg",
        f64::from(c.red) / 255.,
        f64::from(c.green) / 255.,
        f64::from(c.blue) / 255.
    )
    .unwrap()
}
fn draw_images(
    layer: &[BoardImage],
    offset: usize,
    page_ids: &Ids,
    objects: &mut Objects,
    images: &mut BTreeMap<usize, Option<usize>>,
    content: &mut String,
    xobjects: &mut String,
) {
    for (index, img) in layer
        .iter()
        .enumerate()
        .filter(|(_, img)| page_ids.contains(&img.id))
    {
        let i = offset + index;
        if let Some(obj) = *images
            .entry(i)
            .or_insert_with(|| embed_image(objects, &img.data))
        {
            let frame = img.frame;
            writeln!(
                content,
                "q {} 0 0 {} {} {} cm /Im{i} Do Q",
                frame.width,
                -frame.height,
                frame.x,
                frame.max_y()
            )
            .unwrap();
            write!(xobjects, " /Im{i} {obj} 0 R").unwrap()
        }
    }
}
pub fn export_pdf(board: &Board, options: PdfLayoutOptions) -> Option<Vec<u8>> {
    let pages = pdf_layout_with_options(board, &options);
    if pages.is_empty() {
        return None;
    }
    let mut objects = Objects::default();
    let root = objects.add("<< /Type /Catalog /Pages 2 0 R >>");
    let tree = objects.add("");
    let title = options
        .title
        .as_deref()
        .map(|s| format!(" /Title {}", pdf_string(s)))
        .unwrap_or_default();
    let info = objects.add(format!("<< /Creator (Sumink){title} >>"));
    let mut kids = vec![];
    let mut images = BTreeMap::new();
    let mut states = BTreeMap::new();
    for page in pages {
        let r = page.rect;
        let scale = page.scale;
        let margin = options.margin;
        let mut content=format!("q\n1 0 0 1 {margin} {} cm\n{scale} 0 0 {} 0 0 cm\n1 0 0 1 {} {} cm\n{} {} {} {} re W n\n",options.page_size.height-margin,-scale,-r.x,-r.y,r.x,r.y,r.width,r.height);
        let mut xobjects = String::new();
        let mut graphics = BTreeMap::new();
        draw_images(
            &board.images,
            0,
            &page.ids,
            &mut objects,
            &mut images,
            &mut content,
            &mut xobjects,
        );
        let has_overlay = options
            .overlay_images
            .iter()
            .any(|im| page.ids.contains(&im.id));
        if has_overlay {
            content.push_str("q\n");
        }
        let mut prev: Option<StrokeColor> = None;
        for stroke in board.strokes.iter().filter(|s| page.ids.contains(&s.id)) {
            let color = stroke.color;
            if prev != Some(color) {
                if prev.is_some() {
                    content.push_str("f\n")
                }
                if prev.map_or(255, |c| c.alpha) != color.alpha {
                    let alpha = color.alpha;
                    let name = if alpha == 255 {
                        String::from("GS1")
                    } else {
                        format!("GSa{alpha}")
                    };
                    let obj = *states.entry(alpha).or_insert_with(|| {
                        objects.add(format!(
                            "<< /Type /ExtGState /ca {} >>",
                            f64::from(alpha) / 255.
                        ))
                    });
                    writeln!(content, "/{name} gs").unwrap();
                    graphics.insert(name, obj);
                }
                rgb(&mut content, color);
                prev = Some(color);
            }
            for cmd in path_commands(&stroke.points, stroke.width) {
                match cmd {
                    PathCommand::MoveTo(p) => writeln!(content, "{} {} m", p.x, p.y),
                    PathCommand::LineTo(p) => writeln!(content, "{} {} l", p.x, p.y),
                    PathCommand::CubicTo { c1, c2, to } => writeln!(
                        content,
                        "{} {} {} {} {} {} c",
                        c1.x, c1.y, c2.x, c2.y, to.x, to.y
                    ),
                    PathCommand::Close => writeln!(content, "h"),
                }
                .unwrap()
            }
        }
        if prev.is_some() {
            content.push_str("f\n")
        }
        if has_overlay {
            // Restore the original opacity before painting notes over translucent ink.
            content.push_str("Q\n");
            draw_images(
                &options.overlay_images,
                board.images.len(),
                &page.ids,
                &mut objects,
                &mut images,
                &mut content,
                &mut xobjects,
            );
        }
        content.push_str("Q\n");
        let stream = objects.stream("/Filter /FlateDecode", &deflate(content.as_bytes()));
        let mut gs = String::new();
        for (name, id) in graphics {
            write!(gs, " /{name} {id} 0 R").unwrap()
        }
        let id=objects.add(format!("<< /Type /Page /Parent {tree} 0 R /MediaBox [0 0 {} {}] /Resources << /XObject <<{xobjects} >> /ExtGState <<{gs} >> >> /Contents {stream} 0 R >>",options.page_size.width,options.page_size.height));
        kids.push(format!("{id} 0 R"));
    }
    objects.0[tree - 1] = format!(
        "<< /Type /Pages /Count {} /Kids [{}] >>",
        kids.len(),
        kids.join(" ")
    )
    .into_bytes();
    Some(objects.finish(root, info))
}

#[cfg(test)]
mod overlay_tests {
    use super::*;
    use crate::{decode_json, Id, Rect};
    use std::io::Read;

    fn ink() -> Board {
        decode_json(r#"{"version":2,"strokes":[{"id":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","width":2,"points":[4,5,1]}]}"#).unwrap()
    }

    fn picture(y: f64) -> BoardImage {
        let mut data = Vec::new();
        let mut writer = png::Encoder::new(&mut data, 1, 1).write_header().unwrap();
        writer.write_image_data(&[127]).unwrap();
        writer.finish().unwrap();
        BoardImage {
            id: Id::fresh(),
            frame: Rect::new(0., y, 24., 30.),
            data,
        }
    }

    fn page_streams(pdf: &[u8]) -> Vec<String> {
        // Color samples are also compressed. Only page streams start with the saved CTM.
        pdf.windows(8)
            .enumerate()
            .filter(|(_, w)| *w == b"\nstream\n")
            .filter_map(|(at, _)| {
                let mut s = String::new();
                flate2::read::ZlibDecoder::new(&pdf[at + 8..])
                    .read_to_string(&mut s)
                    .ok()?;
                s.starts_with("q\n").then_some(s)
            })
            .collect()
    }

    #[test]
    fn notes_alone_paginate() {
        let options = PdfLayoutOptions {
            overlay_images: vec![picture(0.), picture(5000.)],
            ..Default::default()
        };
        let pages = page_streams(&export_pdf(&Board::default(), options).unwrap());
        assert_eq!(pages.len(), 2);
        assert!(pages[0].contains("/Im0 Do"));
        assert!(pages[1].contains("/Im1 Do"));
    }

    #[test]
    fn notes_paint_after_ink_with_original_opacity() {
        let mut board = ink();
        board.strokes[0].color.alpha = 127;
        board.images.push(picture(0.));
        let options = PdfLayoutOptions {
            overlay_images: vec![picture(0.)],
            ..Default::default()
        };
        let pages = page_streams(&export_pdf(&board, options).unwrap());
        let page = &pages[0];
        let fill = page.find("\nf\nQ\n").unwrap();
        assert!(page.find("/Im0 Do").unwrap() < fill);
        assert!(fill < page.find("/Im1 Do").unwrap());
    }

    #[test]
    fn empty_overlay_matches_legacy_pdf_bytes() {
        let bytes = export_pdf(&ink(), PdfLayoutOptions::default()).unwrap();
        // FNV-1a of this document from the original exporter (locked flate2).
        assert_eq!(bytes.len(), 725);
        let hash = bytes.iter().fold(0xcbf29ce484222325u64, |h, b| {
            (h ^ u64::from(*b)).wrapping_mul(0x100000001b3)
        });
        assert_eq!(hash, 0xde237fe3860c572f);
    }
}
