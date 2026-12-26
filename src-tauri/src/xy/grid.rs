use super::{cell_count, invalid, label};
use crate::{
    domain::{GenerationRecipe, ResolvedPrompt},
    error::StudioResult,
};
use font8x8::{UnicodeFonts, BASIC_FONTS};
use image::{imageops, ImageFormat, ImageReader, Rgba, RgbaImage};
use std::{fmt::Write as _, io::Cursor, io::Write as _};

const BACKGROUND: Rgba<u8> = Rgba([0x13, 0x15, 0x1c, 255]);
const BORDER: Rgba<u8> = Rgba([0x2a, 0x2f, 0x3d, 255]);
const INK: Rgba<u8> = Rgba([0xe6, 0xe9, 0xf2, 255]);
const SCALE: u32 = 2;
const GLYPH: u32 = 8 * SCALE;
const GAP: u32 = 12;
const HEADER: u32 = GLYPH * 2 + GAP * 3;

const MAX_CELL_PIXELS: u64 = 16_777_216;
/// Total sheet budget (including labels and borders): 28 Mi pixels / 112 MiB
/// of RGBA. Larger layouts uniformly shrink the cells, never their originals.
/// This leaves 16 MiB of headroom for PNG scanlines, compression and metadata.
pub const MAX_GRID_PIXELS: u64 = 28 * 1024 * 1024;
// Match the gallery's per-PNG limit for reading, previewing and re-indexing.
pub(crate) const MAX_GRID_PNG_BYTES: usize = 128 * 1024 * 1024;

fn check_png_size(png: Vec<u8>) -> StudioResult<Vec<u8>> {
    if png.len() > MAX_GRID_PNG_BYTES {
        return Err(invalid("XY grid PNG exceeds the 128 MiB archive limit"));
    }
    Ok(png)
}

fn fit_cells((w, h): (u32, u32), area: impl Fn(u32, u32) -> u64) -> StudioResult<(u32, u32)> {
    if area(w, h) <= MAX_GRID_PIXELS {
        return Ok((w, h));
    }
    if area(1, 1) > MAX_GRID_PIXELS {
        return Err(invalid("XY captions exceed the canvas limit"));
    }
    // Find the largest uniform scale that fits after including fixed-size
    // captions, gaps and borders. Integer math makes retries deterministic.
    let edge = w.max(h);
    let scaled = |n| {
        let scale = |dim| ((u64::from(dim) * u64::from(n)) / u64::from(edge)).max(1) as u32;
        (scale(w), scale(h))
    };
    let (mut lo, mut hi) = (1, edge);
    while lo < hi {
        let mid = lo + (hi - lo).div_ceil(2);
        let (w, h) = scaled(mid);
        if area(w, h) <= MAX_GRID_PIXELS {
            lo = mid;
        } else {
            hi = mid - 1;
        }
    }
    Ok(scaled(lo))
}

/// Get the common bounding box with only one archived PNG in memory at a time.
fn cell_size<B: AsRef<[u8]>>(
    total: usize,
    read_cell: &mut impl FnMut(usize) -> StudioResult<B>,
) -> StudioResult<(u32, u32)> {
    let (mut width, mut height) = (0, 0);
    for index in 0..total {
        let bytes = read_cell(index)?;
        let (w, h) = ImageReader::with_format(Cursor::new(bytes.as_ref()), ImageFormat::Png)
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

/// A row-major PNG comparison sheet. Cells are letterboxed and only resampled
/// when sizes differ or the full layout would exceed [`MAX_GRID_PIXELS`].
pub fn compose_xy_grid_png(
    cols: usize,
    rows: usize,
    x_title: &str,
    y_title: Option<&str>,
    x_labels: &[String],
    y_labels: &[String],
    cell_pngs: &[Vec<u8>],
) -> StudioResult<Vec<u8>> {
    if cell_count(cols, rows)? != cell_pngs.len() {
        return Err(invalid("XY images must match the grid"));
    }
    let canvas = render_xy_grid(
        (cols, rows),
        x_title,
        y_title,
        x_labels,
        y_labels,
        |index| Ok(&cell_pngs[index]),
    )?;
    let mut png = Cursor::new(Vec::new());
    canvas
        .write_to(&mut png, ImageFormat::Png)
        .map_err(|_| invalid("Could not encode XY grid"))?;
    check_png_size(png.into_inner())
}

pub(crate) fn render_xy_grid<B: AsRef<[u8]>>(
    (cols, rows): (usize, usize),
    x_title: &str,
    y_title: Option<&str>,
    x_labels: &[String],
    y_labels: &[String],
    mut read_cell: impl FnMut(usize) -> StudioResult<B>,
) -> StudioResult<RgbaImage> {
    let total = cell_count(cols, rows)?;
    let valid_y_labels = if y_title.is_some() || rows > 1 {
        y_labels.len() == rows
    } else {
        y_labels.len() <= 1
    };
    if x_labels.len() != cols || !valid_y_labels {
        return Err(invalid("XY labels must match the grid"));
    }
    let (cell_w, cell_h) = cell_size(total, &mut read_cell)?;
    let x = caption(x_title);
    let x_labels: Vec<_> = x_labels.iter().map(|s| caption(s)).collect();
    let y = y_title.map(caption);
    let y_labels: Vec<_> = y_labels.iter().map(|s| caption(s)).collect();
    let has_y = y.is_some() || y_labels.iter().any(|s| !s.is_empty());

    // One pixel of border around each image. Give even tiny thumbnails
    // enough space for their captions without scaling up the actual PNG.
    let caption_w = x_labels
        .iter()
        .map(|s| text_width(s))
        .max()
        .unwrap_or_default()
        .max(text_width(&x).div_ceil(cols as u32));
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
    let layout = |w, h| {
        let slot_w = caption_w.max(w + 2);
        let slot_h = GLYPH.max(h + 2);
        let width = left + cols as u32 * (slot_w + GAP);
        let height = HEADER + rows as u32 * (slot_h + GAP);
        (slot_w, slot_h, width, height)
    };
    let area = |w, h| {
        let (_, _, width, height) = layout(w, h);
        u64::from(width) * u64::from(height)
    };
    let (cell_w, cell_h) = fit_cells((cell_w, cell_h), area)?;
    let (slot_w, slot_h, width, height) = layout(cell_w, cell_h);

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
    for row in 0..rows {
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
        for col in 0..cols {
            let png = read_cell(row * cols + col)?;
            let image = image::load_from_memory_with_format(png.as_ref(), ImageFormat::Png)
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
    Ok(canvas)
}

/// Use the existing reverse-import contract, with representative cell settings
/// (not the oversized sheet dimensions). Allow-list text and scalar fields;
/// neither the cell's PNG chunks nor serialized conditioning data is copied.
pub(crate) fn encode_archival_grid(
    mut canvas: RgbaImage,
    recipe: &GenerationRecipe,
    resolved: &ResolvedPrompt,
) -> StudioResult<Vec<u8>> {
    use serde_json::json;

    // Remove the original alpha LSBs too, so a crop cannot recover a cell's
    // stealth metadata. Preserve opaque and fully transparent pixels exactly.
    for pixel in canvas.pixels_mut() {
        let alpha = &mut pixel[3];
        *alpha = (*alpha & !1) | (*alpha >> 7);
    }
    let characters: Vec<_> = resolved
        .characters
        .iter()
        .map(|c| {
            json!({
                "prompt": c.prompt, "uc": c.uc, "center": c.position, "enabled": c.enabled,
            })
        })
        .collect();
    let source = recipe.model.as_str();
    let comment = json!({
        "model": source,
        "prompt": resolved.prompt,
        "uc": resolved.negative_prompt,
        "characterPrompts": characters,
        "use_coords": recipe.use_coords,
        "seed": resolved.seed,
        "width": recipe.width,
        "height": recipe.height,
        "steps": recipe.steps,
        "scale": recipe.scale,
        "cfg_rescale": recipe.cfg_rescale,
        "sampler": recipe.sampler,
        "noise_schedule": recipe.noise_schedule,
        "n_samples": 1,
        "straight_alpha": recipe.straight_alpha,
        "tag_hint_qt": 0,
        "tag_hint_uc_preset": 0,
    });
    let err = |_| invalid("Could not encode XY grid");
    let mut png = Vec::new();
    let mut encoder = png::Encoder::new(&mut png, canvas.width(), canvas.height());
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_compression(png::Compression::Balanced);
    encoder
        .add_itxt_chunk("Software".into(), "NAI Desktop Studio".into())
        .map_err(err)?;
    encoder
        .add_itxt_chunk("Source".into(), source.into())
        .map_err(err)?;
    encoder
        .add_itxt_chunk("Description".into(), "xy-grid".into())
        .map_err(err)?;
    encoder
        .add_itxt_chunk("Comment".into(), comment.to_string())
        .map_err(err)?;
    let mut writer = encoder.write_header().map_err(err)?;
    let mut stream = writer.stream_writer_with_size(64 * 1024).map_err(err)?;
    stream
        .write_all(canvas.as_raw())
        .map_err(|_| invalid("Could not encode XY grid"))?;
    stream.finish().map_err(err)?;
    writer.finish().map_err(err)?;
    check_png_size(png)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        archive::{archive_generated_png, reindex_archive_directory},
        db::StudioDb,
        domain::StudioSettings,
        gateway::FakeNovelAiGateway,
        vault::MemoryCredentialVault,
        StudioCore,
    };
    use rand::{rngs::StdRng, RngCore, SeedableRng};
    use std::sync::Arc;

    #[test]
    fn xy_cell_scale_keeps_normal_size_and_uses_the_full_large_layout_budget() {
        let area = |w, h| u64::from(40 + 5 * (w + GAP + 2)) * u64::from(HEADER + 8 * (h + GAP + 2));
        assert_eq!(fit_cells((512, 768), area).unwrap(), (512, 768));
        let (w, h) = fit_cells((1536, 2048), area).unwrap();
        assert_eq!(w, 3 * h / 4);
        assert!(area(w, h) <= MAX_GRID_PIXELS);
        assert!(area(3 * (h + 1) / 4, h + 1) > MAX_GRID_PIXELS);
    }

    #[test]
    #[ignore = "full-resolution 5×8 stress regression; run explicitly"]
    fn high_entropy_xy_sheet_fits_archive_and_can_be_previewed_and_reindexed() {
        let (w, h) = (1536, 2048);
        let mut noise = vec![0; (w * h * 4) as usize];
        StdRng::seed_from_u64(231).fill_bytes(&mut noise);
        let cell = RgbaImage::from_raw(w, h, noise).unwrap();
        let mut png = Cursor::new(Vec::new());
        cell.write_to(&mut png, ImageFormat::Png).unwrap();
        let png = png.into_inner();
        let canvas = render_xy_grid(
            (5, 8),
            "X",
            Some("Y"),
            &vec!["X".into(); 5],
            &vec!["Y".into(); 8],
            |_| Ok(&png),
        )
        .unwrap();
        let (width, height) = canvas.dimensions();
        let area = u64::from(width) * u64::from(height);
        assert!(area <= MAX_GRID_PIXELS && area > MAX_GRID_PIXELS * 99 / 100);
        let cell_w = (width - GAP * 2 - GLYPH) / 5 - GAP - 2;
        let cell_h = (height - HEADER) / 8 - GAP - 2;
        assert!((4 * cell_w).abs_diff(3 * cell_h) <= 4);
        assert!(cell_w < w && cell_h < h);

        let recipe = GenerationRecipe {
            width: w,
            height: h,
            ..Default::default()
        };
        let resolved = ResolvedPrompt {
            prompt: "xy-grid".into(),
            seed: 42,
            ..Default::default()
        };
        let sheet = encode_archival_grid(canvas, &recipe, &resolved).unwrap();
        assert!(sheet.len() <= MAX_GRID_PNG_BYTES);
        let dir = tempfile::tempdir().unwrap();
        let db = StudioDb::in_memory().unwrap();
        let image =
            archive_generated_png(&db, dir.path(), &sheet, &recipe, &resolved, None).unwrap();
        drop(sheet);
        let core = StudioCore::new(
            db,
            Arc::new(MemoryCredentialVault::default()),
            Arc::new(FakeNovelAiGateway::default()),
        )
        .unwrap();
        core.update_settings(StudioSettings {
            archive_dir: dir.path().to_str().unwrap().into(),
            ..Default::default()
        })
        .unwrap();
        assert!(core
            .archive_thumbnail(&image.id)
            .unwrap()
            .starts_with("data:image/png;base64,"));
        let rebuilt = StudioDb::in_memory().unwrap();
        assert_eq!(reindex_archive_directory(&rebuilt, dir.path()).unwrap(), 1);
    }
}
