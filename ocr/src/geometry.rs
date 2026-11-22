use image::{GrayImage, Rgb, RgbImage};
use imageproc::contours::{BorderType, find_contours};
use imageproc::geometric_transformations::{Interpolation, Projection, warp_into};
use imageproc::geometry::min_area_rect;

pub(crate) type Quad = [[f32; 2]; 4];
pub(crate) const RECOGNITION_HEIGHT: u32 = 48;
pub(crate) const MAX_RECOGNITION_WIDTH: u32 = 3200;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Rotation {
    None,
    Counterclockwise90,
    Counterclockwise180,
    Counterclockwise270,
}

impl Rotation {
    pub(crate) fn apply(self, image: &RgbImage) -> Option<RgbImage> {
        match self {
            Self::None => None,
            Self::Counterclockwise90 => Some(image::imageops::rotate270(image)),
            Self::Counterclockwise180 => Some(image::imageops::rotate180(image)),
            Self::Counterclockwise270 => Some(image::imageops::rotate90(image)),
        }
    }

    pub(crate) fn to_source(self, quad: Quad, width: u32, height: u32) -> Quad {
        let last_x = (width - 1) as f32;
        let last_y = (height - 1) as f32;
        ordered_quad(quad.map(|[x, y]| match self {
            Self::None => [x, y],
            Self::Counterclockwise90 => [last_x - y, x],
            Self::Counterclockwise180 => [last_x - x, last_y - y],
            Self::Counterclockwise270 => [y, last_y - x],
        }))
    }
}

pub(crate) struct DetectionSettings {
    pub(crate) bitmap_threshold: f32,
    pub(crate) box_threshold: f32,
    pub(crate) unclip_ratio: f32,
    pub(crate) max_candidates: usize,
}

pub(crate) fn detect_quads(
    probabilities: &[f32],
    map_width: u32,
    map_height: u32,
    source_width: u32,
    source_height: u32,
    settings: &DetectionSettings,
) -> Vec<Quad> {
    let mask = GrayImage::from_raw(
        map_width,
        map_height,
        probabilities
            .iter()
            .map(|&probability| u8::from(probability > settings.bitmap_threshold) * 255)
            .collect(),
    )
    .expect("detection tensor dimensions checked");
    let scale_x = source_width as f32 / map_width as f32;
    let scale_y = source_height as f32 / map_height as f32;
    let mut quads = find_contours::<i32>(&mask)
        .into_iter()
        .filter(|contour| contour.border_type == BorderType::Outer && contour.points.len() >= 4)
        .take(settings.max_candidates)
        .filter_map(|mut contour| {
            // The library returns integer coordinates. Preserve fractional rotated corners.
            for point in &mut contour.points {
                point.x *= 16;
                point.y *= 16;
            }
            let quad = ordered_quad(
                min_area_rect(&contour.points)
                    .map(|point| [point.x as f32 / 16.0, point.y as f32 / 16.0]),
            );
            let [top_left, top_right, _, bottom_left] = quad;
            let width = distance(top_left, top_right);
            let height = distance(top_left, bottom_left);
            if width.min(height) < 3.0
                || box_score(quad, probabilities, map_width, map_height) < settings.box_threshold
            {
                return None;
            }
            let margin = width * height * settings.unclip_ratio / (2.0 * (width + height));
            let expanded = expand(quad, width, height, margin);
            Some(expanded.map(|[x, y]| {
                [
                    (x * scale_x).clamp(0.0, (source_width - 1) as f32),
                    (y * scale_y).clamp(0.0, (source_height - 1) as f32),
                ]
            }))
        })
        .filter(|quad| {
            let [top_left, top_right, _, bottom_left] = *quad;
            distance(top_left, top_right).min(distance(top_left, bottom_left)) >= 4.0
        })
        .collect::<Vec<_>>();
    reading_order(&mut quads);
    quads
}

fn ordered_quad(mut points: Quad) -> Quad {
    let [x, y] = center(points);
    points.sort_by(|a, b| {
        (a[1] - y)
            .atan2(a[0] - x)
            .total_cmp(&(b[1] - y).atan2(b[0] - x))
    });
    let top_left = (0..points.len())
        .min_by(|&a, &b| {
            (points[a][0] + points[a][1])
                .total_cmp(&(points[b][0] + points[b][1]))
                .then(points[a][1].total_cmp(&points[b][1]))
        })
        .expect("quadrilateral has four corners");
    points.rotate_left(top_left);
    points
}

fn box_score(quad: Quad, probabilities: &[f32], width: u32, height: u32) -> f32 {
    let bounds = |axis: usize, limit: u32| {
        let coordinates = quad.map(|point| point[axis]);
        (
            (coordinates
                .into_iter()
                .fold(f32::INFINITY, f32::min)
                .floor() as u32)
                .min(limit - 1),
            (coordinates
                .into_iter()
                .fold(f32::NEG_INFINITY, f32::max)
                .ceil() as u32)
                .min(limit - 1),
        )
    };
    let (left, right) = bounds(0, width);
    let (top, bottom) = bounds(1, height);
    let mut sum = 0.0;
    let mut count = 0;
    for y in top..=bottom {
        for x in left..=right {
            let inside = (0..4).all(|corner| {
                let [ax, ay] = quad[corner];
                let [bx, by] = quad[(corner + 1) % 4];
                (bx - ax) * (y as f32 - ay) - (by - ay) * (x as f32 - ax) >= -0.0001
            });
            if inside {
                sum += probabilities[(y * width + x) as usize];
                count += 1;
            }
        }
    }
    if count == 0 { 0.0 } else { sum / count as f32 }
}

fn expand(quad: Quad, width: f32, height: f32, margin: f32) -> Quad {
    let [top_left, top_right, _, bottom_left] = quad;
    let along = [
        (top_right[0] - top_left[0]) * margin / width,
        (top_right[1] - top_left[1]) * margin / width,
    ];
    let down = [
        (bottom_left[0] - top_left[0]) * margin / height,
        (bottom_left[1] - top_left[1]) * margin / height,
    ];
    let offsets = [(-1.0, -1.0), (1.0, -1.0), (1.0, 1.0), (-1.0, 1.0)];
    std::array::from_fn(|index| {
        let [x, y] = quad[index];
        let (u, v) = offsets[index];
        [
            x + u * along[0] + v * down[0],
            y + u * along[1] + v * down[1],
        ]
    })
}

fn reading_order(quads: &mut [Quad]) {
    quads.sort_by(|&a, &b| center(a)[1].total_cmp(&center(b)[1]));
    let mut start = 0;
    while start < quads.len() {
        let row_y = center(quads[start])[1];
        let row_height = distance(quads[start][0], quads[start][3]);
        let mut end = start + 1;
        while end < quads.len() {
            let quad = quads[end];
            let height = distance(quad[0], quad[3]);
            if center(quad)[1] - row_y > 0.45 * row_height.min(height) {
                break;
            }
            end += 1;
        }
        quads[start..end].sort_by(|a, b| a[0][0].total_cmp(&b[0][0]));
        start = end;
    }
}

pub(crate) fn rectify(image: &RgbImage, mut quad: Quad) -> Option<RgbImage> {
    let [tl, tr, br, bl] = quad;
    let width = distance(tl, tr).max(distance(bl, br));
    let height = distance(tl, bl).max(distance(tr, br));
    if width.min(height) < 2.0 {
        return None;
    }
    // Paddle's crop rotates tall regions 90° counterclockwise before recognition.
    let ratio = if height / width >= 1.5 {
        quad.rotate_left(1);
        height / width
    } else {
        width / height
    };
    let width = ((RECOGNITION_HEIGHT as f32 * ratio).ceil() as u32).clamp(2, MAX_RECOGNITION_WIDTH);
    let max_x = (width - 1) as f32;
    let max_y = (RECOGNITION_HEIGHT - 1) as f32;
    let projection = Projection::from_control_points(
        quad.map(|[x, y]| (x, y)),
        [(0.0, 0.0), (max_x, 0.0), (max_x, max_y), (0.0, max_y)],
    )?;
    let mut output = RgbImage::new(width, RECOGNITION_HEIGHT);
    warp_into(
        image,
        &projection,
        Interpolation::Bilinear,
        Rgb([255; 3]),
        &mut output,
    );
    Some(output)
}

pub(crate) fn is_horizontal(quad: Quad) -> bool {
    distance(quad[0], quad[1]) >= 1.1 * distance(quad[0], quad[3])
}

fn center(points: Quad) -> [f32; 2] {
    [
        points.iter().map(|point| point[0]).sum::<f32>() / 4.0,
        points.iter().map(|point| point[1]).sum::<f32>() / 4.0,
    ]
}

fn distance(a: [f32; 2], b: [f32; 2]) -> f32 {
    (a[0] - b[0]).hypot(a[1] - b[1])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_scales_clips_and_orders_detector_regions() {
        let mut probabilities = vec![0.0; 64 * 48];
        for (left, top) in [(4, 20), (42, 6), (2, 5)] {
            for y in top..top + 6 {
                for x in left..left + 15 {
                    probabilities[y * 64 + x] = 0.9;
                }
            }
        }
        let quads = detect_quads(
            &probabilities,
            64,
            48,
            128,
            96,
            &DetectionSettings {
                bitmap_threshold: 0.30,
                box_threshold: 0.60,
                unclip_ratio: 1.5,
                max_candidates: 1000,
            },
        );
        assert_eq!(quads.len(), 3);
        assert_eq!(quads[0][0][0], 0.0);
        assert!(quads[1][0][0] > 70.0);
        assert!(quads[2][0][1] > 30.0);
    }

    #[test]
    fn maps_rotated_boxes_back_to_nonsquare_source() {
        let original = [[1., 2.], [7., 2.], [7., 4.], [1., 4.]];
        for (rotation, quad) in [
            (Rotation::None, original),
            (
                Rotation::Counterclockwise90,
                original.map(|[x, y]| [y, 9.0 - x]),
            ),
            (
                Rotation::Counterclockwise180,
                original.map(|[x, y]| [9.0 - x, 6.0 - y]),
            ),
            (
                Rotation::Counterclockwise270,
                original.map(|[x, y]| [6.0 - y, x]),
            ),
        ] {
            assert_eq!(rotation.to_source(quad, 10, 7), original);
        }
    }

    #[test]
    fn rectifies_a_sloped_box_without_changing_reported_coordinates() {
        let image = RgbImage::from_pixel(60, 60, Rgb([18, 57, 142]));
        let quad = [[8., 15.], [50., 8.], [52., 19.], [10., 26.]];
        let cropped = rectify(&image, quad).unwrap();
        assert_eq!(cropped.height(), 48);
        assert!(cropped.width() > 160);
        assert_eq!(*cropped.get_pixel(50, 12), Rgb([18, 57, 142]));
    }
}
