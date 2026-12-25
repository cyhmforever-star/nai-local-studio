use super::{cell_count, invalid, label};
use crate::error::StudioResult;
use font8x8::{UnicodeFonts, BASIC_FONTS};
use image::{imageops, ImageFormat, ImageReader, Rgba, RgbaImage};
use std::{fmt::Write, io::Cursor};

const BACKGROUND: Rgba<u8> = Rgba([0x13, 0x15, 0x1c, 255]);
const BORDER: Rgba<u8> = Rgba([0x2a, 0x2f, 0x3d, 255]);
const INK: Rgba<u8> = Rgba([0xe6, 0xe9, 0xf2, 255]);
const SCALE: u32 = 2;
const GLYPH: u32 = 8 * SCALE;
const GAP: u32 = 12;
const HEADER: u32 = GLYPH * 2 + GAP * 3;

// Leave room for all 40 generation-size (3 MP) cells plus captions. Bound
// both the decoded inputs and the cross-product of very different aspect ratios.
const MAX_CELL_PIXELS: u64 = 16_777_216;
const MAX_CANVAS_PIXELS: u64 = 160 * 1024 * 1024;

/// Get the common bounding box without retaining a second grid of decoded pixels.
fn cell_size(pngs: &[Vec<u8>]) -> StudioResult<(u32, u32)> {
    let (mut width, mut height) = (0, 0);
    for bytes in pngs {
        let (w, h) = ImageReader::with_format(Cursor::new(bytes), ImageFormat::Png)
            .into_dimensions()
            .map_err(|_| invalid("Invalid XY cell PNG"))?;
        width = width.max(w);
        height = height.max(h);
        if w == 0 || h == 0 || u64::from(width) * u64::from(height) > MAX_CELL_PIXELS {
            return Err(invalid("Unsupported XY cell dimensions"));
        }
    }
    Ok((width, height))
}

// Show code points for unsupported glyphs so distinct non-Latin labels remain
// distinguishable with the bundled bitmap font, including on headless systems.
fn caption(text: &str) -> String {
    let mut ascii = String::new();
    for ch in label(text.trim()).chars() {
        match ch {
            '…' => ascii.push_str("..."),
            c if c.is_ascii_graphic() => ascii.push(c),
            c if c.is_whitespace() => ascii.push(' '),
            c => {
                if !ascii.is_empty() && !ascii.ends_with(' ') {
                    ascii.push(' ');
                }
                write!(ascii, "U+{:04X}", c as u32).expect("writing to String");
            }
        }
    }
    if ascii.len() > 40 {
        ascii.truncate(39);
        ascii.push_str("...");
    }
    ascii
}

fn text_width(ascii: &str) -> u32 {
    ascii.len() as u32 * GLYPH
}

fn draw_text(canvas: &mut RgbaImage, left: u32, top: u32, width: u32, text: &str) {
    let mut x = left + width.saturating_sub(text_width(text)) / 2;
    for ch in text.chars() {
        if let Some(glyph) = BASIC_FONTS.get(ch) {
            for (row, bits) in glyph.into_iter().enumerate() {
                for col in 0..8 {
                    if bits & (1 << col) == 0 {
                        continue;
                    }
                    for dy in 0..SCALE {
                        for dx in 0..SCALE {
                            canvas.put_pixel(
                                x + SCALE * col + dx,
                                top + SCALE * row as u32 + dy,
                                INK,
                            );
                        }
                    }
                }
            }
        }
        x += GLYPH;
    }
}

fn frame(canvas: &mut RgbaImage, x: u32, y: u32, w: u32, h: u32) {
    for col in x..x + w {
        canvas.put_pixel(col, y, BORDER);
        canvas.put_pixel(col, y + h - 1, BORDER);
    }
    for row in y..y + h {
        canvas.put_pixel(x, row, BORDER);
        canvas.put_pixel(x + w - 1, row, BORDER);
    }
}

/// A row-major lossless comparison sheet. Only differently sized cells need
/// resampling; letterbox them instead of changing the subject's aspect ratio.
pub fn compose_xy_grid_png(
    cols: usize,
    rows: usize,
    x_title: &str,
    y_title: Option<&str>,
    x_labels: &[String],
    y_labels: &[String],
    cell_pngs: &[Vec<u8>],
) -> StudioResult<Vec<u8>> {
    let total = cell_count(cols, rows)?;
    let valid_y_labels = if y_title.is_some() || rows > 1 {
        y_labels.len() == rows
    } else {
        y_labels.len() <= 1
    };
    if total != cell_pngs.len() || x_labels.len() != cols || !valid_y_labels {
        return Err(invalid("XY labels and images must match the grid"));
    }
    let (cell_w, cell_h) = cell_size(cell_pngs)?;
    let x = caption(x_title);
    let x_labels: Vec<_> = x_labels.iter().map(|s| caption(s)).collect();
    let y = y_title.map(caption);
    let y_labels: Vec<_> = y_labels.iter().map(|s| caption(s)).collect();
    let has_y = y.is_some() || y_labels.iter().any(|s| !s.is_empty());

    // One pixel of border around each image. Give even tiny thumbnails
    // enough space for their captions without scaling up the actual PNG.
    let slot_w = x_labels
        .iter()
        .map(|s| text_width(s))
        .fold(cell_w + 2, u32::max)
        .max(text_width(&x).div_ceil(cols as u32));
    let slot_h = (cell_h + 2).max(GLYPH);
    let side = if has_y {
        let title_w = y.as_deref().map_or(0, text_width);
        y_labels
            .iter()
            .map(|s| text_width(s))
            .fold(title_w, u32::max)
            + GAP
    } else {
        0
    };
    let left = GAP + side;
    let width = left + cols as u32 * (slot_w + GAP);
    let height = HEADER + rows as u32 * (slot_h + GAP);
    if u64::from(width) * u64::from(height) > MAX_CANVAS_PIXELS {
        return Err(invalid("XY canvas too large"));
    }

    let mut canvas = RgbaImage::from_pixel(width, height, BACKGROUND);
    draw_text(&mut canvas, left, GAP, width - left - GAP, &x);
    let label_y = GAP * 2 + GLYPH;
    if let Some(title) = &y {
        draw_text(&mut canvas, GAP, label_y, side - GAP, title);
    }
    for (col, text) in x_labels.iter().enumerate() {
        let start = left + col as u32 * (slot_w + GAP);
        draw_text(&mut canvas, start, label_y, slot_w, text);
    }
    for (row, pngs) in cell_pngs.chunks_exact(cols).enumerate() {
        let top = HEADER + row as u32 * (slot_h + GAP);
        if has_y && row < y_labels.len() {
            draw_text(
                &mut canvas,
                GAP,
                top + (slot_h - GLYPH) / 2,
                side - GAP,
                &y_labels[row],
            );
        }
        for (col, png) in pngs.iter().enumerate() {
            let image = image::load_from_memory_with_format(png, ImageFormat::Png)
                .map_err(|_| invalid("Invalid XY cell PNG"))?;
            let image = if image.width() != cell_w || image.height() != cell_h {
                image.resize(cell_w, cell_h, imageops::FilterType::Lanczos3)
            } else {
                image
            }
            .into_rgba8();
            let x = left + col as u32 * (slot_w + GAP) + (slot_w - cell_w - 2) / 2;
            let y = top + (slot_h - cell_h - 2) / 2;
            frame(&mut canvas, x, y, cell_w + 2, cell_h + 2);
            // replace preserves straight-alpha RGB, even in fully transparent pixels.
            imageops::replace(
                &mut canvas,
                &image,
                (x + 1 + (cell_w - image.width()) / 2).into(),
                (y + 1 + (cell_h - image.height()) / 2).into(),
            );
        }
    }
    let mut png = Cursor::new(Vec::new());
    canvas
        .write_to(&mut png, ImageFormat::Png)
        .map_err(|_| invalid("Could not encode XY grid"))?;
    Ok(png.into_inner())
}
