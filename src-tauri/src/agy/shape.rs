//! Coordinates refer to the entire uncropped source, regardless of preview zoom.
use super::invalid;
use crate::StudioResult;
use serde::{Deserialize, Serialize};

type Point = [f64; 2];

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct LocatePoint {
    pub x: f64,
    pub y: f64,
    pub exclude: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Region {
    #[serde(rename = "box")]
    pub bounds: [f64; 4],
    pub polygon: Option<Vec<Point>>,
}

fn unit(n: f64) -> bool {
    (0.0..=1.0).contains(&n)
}

fn cross(a: Point, b: Point, p: Point) -> f64 {
    (b[0] - a[0]) * (p[1] - a[1]) - (p[0] - a[0]) * (b[1] - a[1])
}

fn on_edge(a: Point, b: Point, p: Point) -> bool {
    cross(a, b, p).abs() <= 1e-12
        && (0..2).all(|i| p[i] >= a[i].min(b[i]) && p[i] <= a[i].max(b[i]))
}

fn intersect(a: Point, b: Point, c: Point, d: Point) -> bool {
    (cross(a, b, c) * cross(a, b, d) < 0.0 && cross(c, d, a) * cross(c, d, b) < 0.0)
        || on_edge(a, b, c)
        || on_edge(a, b, d)
        || on_edge(c, d, a)
        || on_edge(c, d, b)
}

fn edges(poly: &[Point]) -> impl Iterator<Item = (Point, Point)> + '_ {
    poly.iter()
        .copied()
        .zip(poly.iter().copied().cycle().skip(1))
}

fn simple_polygon(poly: &[Point]) -> bool {
    let mut area = 0.0;
    for (i, (a, b)) in edges(poly).enumerate() {
        let next = poly[(i + 2) % poly.len()];
        if a == b || on_edge(a, b, next) || on_edge(b, next, a) {
            return false;
        }
        area += cross([0., 0.], a, b);
        for (j, (c, d)) in edges(poly).enumerate().skip(i + 2) {
            if (i > 0 || j + 1 < poly.len()) && intersect(a, b, c, d) {
                return false;
            }
        }
    }
    area.abs() > 1e-12
}

impl LocatePoint {
    pub fn valid(&self) -> bool {
        unit(self.x) && unit(self.y)
    }

    // Check the pixel the user actually clicked, including the last row and column.
    fn center(&self, [w, h]: [u32; 2]) -> Point {
        let center = |p: f64, size: u32| {
            let size = f64::from(size);
            (p * size).floor().min(size - 1.) + 0.5
        };
        [center(self.x, w), center(self.y, h)]
    }
}

impl Region {
    pub fn normalize(&mut self) -> StudioResult<()> {
        let [left, top, right, bottom] = self.bounds;
        if !self.bounds.into_iter().all(unit) || left >= right || top >= bottom {
            return Err(invalid("选框超出画面或为空，请调整范围或手动涂抹。"));
        }
        if let Some(poly) = &mut self.polygon {
            if poly.first() == poly.last() {
                poly.pop();
            }
            if !(3..=512).contains(&poly.len())
                || !poly.iter().all(|&[x, y]| unit(x) && unit(y))
                || !simple_polygon(poly)
            {
                return Err(invalid("轮廓无效，请尝试重新定位或手动涂抹。"));
            }
            self.bounds = poly.iter().fold([1., 1., 0., 0.], |[l, t, r, b], &[x, y]| {
                [x.min(l), y.min(t), x.max(r), y.max(b)]
            });
        }
        Ok(())
    }

    pub fn validate(&mut self, points: &[LocatePoint], size: [u32; 2]) -> StudioResult<()> {
        self.normalize()?;
        let [w, h] = size.map(f64::from);
        let [left, top, right, bottom] = self.bounds;
        let first = |v: f64| (v - 0.5).ceil();
        if first(left * w) >= first(right * w) || first(top * h) >= first(bottom * h) {
            return Err(invalid("建议范围未包含任何像素，请重新定位或手动涂抹。"));
        }
        if points
            .iter()
            .any(|p| self.contains(p.center(size), w, h) == p.exclude)
        {
            return Err(invalid(
                "建议范围与目标点或排除点不符，请重新定位或手动涂抹。",
            ));
        }
        Ok(())
    }

    // Match the editor's half-open pixel-centre scan conversion. Right and
    // bottom edges are excluded; points on a shared edge count exactly once.
    fn contains(&self, [x, y]: Point, w: f64, h: f64) -> bool {
        let [left, top, right, bottom] = self.bounds;
        if x < left * w || x >= right * w || y < top * h || y >= bottom * h {
            return false;
        }
        let Some(poly) = &self.polygon else {
            return true;
        };
        let mut inside = false;
        for ([ax, ay], [bx, by]) in edges(poly) {
            let (a, b) = ([ax * w, ay * h], [bx * w, by * h]);
            if (a[1] > y) != (b[1] > y) && x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0] {
                inside = !inside;
            }
        }
        inside
    }
}
