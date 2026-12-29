//! Coordinates stay in source pixels. A crop is context for NovelAI, never
//! permission to replace the whole rectangle when putting the result back.

use crate::{
    domain::CharacterPosition, imaging::MAX_PIXELS, retouch::Selection, StudioError, StudioResult,
};
use image::{GrayImage, Luma};

const MAX_AREA: u64 = 16_777_216;
const MAX_SIDE: u32 = 65_536;
const MAX_RUNS: usize = 262_144;
const FOCUS_AREA: u32 = 1_048_576;
const GRID: u32 = 64;
const CELL: u32 = 8;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Crop {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PixelPlan {
    /// Generation dimensions used by both the quote and the wire request.
    pub width: u32,
    pub height: u32,
    pub(super) crop: Crop,
    canvas: (u32, u32),
}

impl PixelPlan {
    pub fn map_position(&self, p: CharacterPosition) -> CharacterPosition {
        let project = |value: f64, size, offset, length| {
            ((value * f64::from(size) - f64::from(offset)) / f64::from(length)).clamp(0., 1.)
        };
        CharacterPosition {
            x: project(p.x, self.canvas.0, self.crop.x, self.crop.width),
            y: project(p.y, self.canvas.1, self.crop.y, self.crop.height),
        }
    }
}

// Fit a small focus crop into 1 MP. Oversized images (including previous
// upscales) can be edited without downsampling the local original.
fn generation_size(crop: Crop, focus: bool) -> (u32, u32) {
    let (w, h) = (crop.width, crop.height);
    let aligned = (w.div_ceil(GRID) * GRID, h.div_ceil(GRID) * GRID);
    let budget = if focus && w * h * 5 < FOCUS_AREA * 4 {
        FOCUS_AREA
    } else if aligned.0.saturating_mul(aligned.1) > MAX_PIXELS {
        MAX_PIXELS
    } else {
        return aligned;
    };
    let fit = |side: u32, other: u32| {
        let scaled = (u64::from(budget) * u64::from(side) / u64::from(other)).isqrt() as u32;
        (scaled / GRID * GRID).clamp(GRID, budget / GRID)
    };
    (fit(w, h), fit(h, w))
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Mark {
    Clear,
    Paint,
    Protect,
}

fn paint_runs(pixels: &mut [Mark], runs: &[[u32; 2]], mark: Mark) -> StudioResult<()> {
    if runs.len() > MAX_RUNS {
        return Err(StudioError::Validation(
            "选区过于零碎，请简化后再试。".into(),
        ));
    }
    let mut cursor = 0;
    for &[start, length] in runs {
        let end = start
            .checked_add(length)
            .filter(|&end| start >= cursor && length != 0 && end as usize <= pixels.len());
        let Some(end) = end else {
            return Err(StudioError::Validation("选区含越界或重叠的像素。".into()));
        };
        pixels[start as usize..end as usize].fill(mark);
        cursor = end;
    }
    Ok(())
}

fn focus_crop(marks: &[Mark], width: u32, height: u32) -> Crop {
    let (mut left, mut top, mut right, mut bottom) = (width, height, 0, 0);
    for (y, row) in marks.chunks_exact(width as usize).enumerate() {
        if let Some(first) = row.iter().position(|&p| p == Mark::Paint) {
            let last = row.iter().rposition(|&p| p == Mark::Paint).unwrap();
            left = left.min(first as u32);
            right = right.max(last as u32 + 1);
            top = top.min(y as u32);
            bottom = y as u32 + 1;
        }
    }
    let padding = (right - left).max(bottom - top).div_ceil(4).max(32);
    let axis = |lo: u32, hi: u32, canvas: u32| {
        let size = ((hi - lo + 2 * padding).div_ceil(GRID) * GRID).min(canvas);
        let start = ((lo + hi).saturating_sub(size) / 2).min(canvas - size);
        (start, size)
    };
    let (x, width) = axis(left, right, width);
    let (y, height) = axis(top, bottom, height);
    Crop {
        x,
        y,
        width,
        height,
    }
}

pub(super) struct Mask {
    pub plan: PixelPlan,
    pub marks: Vec<Mark>,
    cells: GrayImage,
}

impl Mask {
    pub fn new(selection: &Selection, focus: bool) -> StudioResult<Self> {
        let (width, height) = (selection.width, selection.height);
        let area = u64::from(width) * u64::from(height);
        if !(1..=MAX_AREA).contains(&area) || width > MAX_SIDE || height > MAX_SIDE {
            return Err(StudioError::Validation("选区画布为空或尺寸过大。".into()));
        }
        let mut marks = vec![Mark::Clear; area as usize];
        paint_runs(&mut marks, &selection.paint, Mark::Paint)?;
        paint_runs(&mut marks, &selection.protect, Mark::Protect)?;
        if !marks.contains(&Mark::Paint) {
            return Err(StudioError::Validation(
                "请先选择允许修改的区域，避开保护笔范围。".into(),
            ));
        }
        let crop = if focus {
            focus_crop(&marks, width, height)
        } else {
            Crop {
                x: 0,
                y: 0,
                width,
                height,
            }
        };
        let (w, h) = generation_size(crop, focus);
        let plan = PixelPlan {
            width: w,
            height: h,
            crop,
            canvas: (width, height),
        };

        // Sample at the centre of each latent cell with integer arithmetic.
        // A nonempty brush stroke can still disappear on this grid. Never pay
        // for an empty mask or silently turn that into a whole-image edit.
        let (cols, rows) = (w / CELL, h / CELL);
        let centre = |cell: u32, size: u32, n: u32| (2 * cell + 1) * size / (2 * n);
        let cells = GrayImage::from_fn(cols, rows, |x, y| {
            let sx = crop.x + centre(x, crop.width, cols);
            let sy = crop.y + centre(y, crop.height, rows);
            Luma([if marks[(sy * width + sx) as usize] == Mark::Paint {
                255
            } else {
                0
            }])
        });
        if !cells.as_raw().contains(&255) {
            return Err(StudioError::Validation(
                "选区缩放后为空，请扩大选区或使用聚焦重绘。".into(),
            ));
        }
        Ok(Self { plan, marks, cells })
    }

    pub fn wire_mask(&self) -> GrayImage {
        GrayImage::from_fn(self.plan.width, self.plan.height, |x, y| {
            *self.cells.get_pixel(x / CELL, y / CELL)
        })
    }
}

pub fn plan(selection: &Selection, focus: bool) -> StudioResult<PixelPlan> {
    Ok(Mask::new(selection, focus)?.plan)
}
