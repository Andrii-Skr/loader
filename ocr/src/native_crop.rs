use anyhow::Result;
use image::{
    Rgb, RgbImage,
    imageops::{FilterType, crop_imm, grayscale, overlay, resize},
};
use imageproc::contrast::otsu_level;

use crate::model::Models;

pub(crate) fn solid_rules(
    source: &RgbImage,
    horizontal: bool,
    start: u32,
    end: u32,
    lo: u32,
    hi: u32,
) -> Vec<(u32, u32)> {
    let (fixed_limit, variable_limit) = if horizontal {
        (source.height(), source.width())
    } else {
        (source.width(), source.height())
    };
    if end <= start || hi <= lo || end > fixed_limit || hi > variable_limit {
        return vec![];
    }
    let mut rules = Vec::new();
    for fixed in start..end {
        let dark = (lo..hi)
            .filter(|&position| {
                let pixel = if horizontal {
                    source.get_pixel(position, fixed)
                } else {
                    source.get_pixel(fixed, position)
                };
                pixel.0.into_iter().map(u32::from).sum::<u32>() < 510
            })
            .count();
        if dark * 100 >= (hi - lo) as usize * 80 {
            match rules.last_mut() {
                Some((_, last)) if *last + 1 == fixed => *last = fixed,
                _ => rules.push((fixed, fixed)),
            }
        }
    }
    rules
}

pub(crate) struct CellReading {
    pub(crate) alternate: bool,
    pub(crate) text: String,
    pub(crate) confidence: f32,
}

fn variant(source: &RgbImage, side_padding: u32, vertical_padding: u32) -> RgbImage {
    let inner_height = 48 - 2 * vertical_padding;
    let inner_width = (source.width() * inner_height)
        .div_ceil(source.height())
        .clamp(2, 3200 - 2 * side_padding);
    let scaled = resize(source, inner_width, inner_height, FilterType::Triangle);
    let mut canvas = RgbImage::from_pixel(inner_width + 2 * side_padding, 48, Rgb([255, 255, 255]));
    overlay(
        &mut canvas,
        &scaled,
        i64::from(side_padding),
        i64::from(vertical_padding),
    );
    canvas
}

fn normalize_ink(source: &RgbImage) -> Option<(RgbImage, [u32; 4])> {
    let gray = grayscale(source);
    let (width, height) = gray.dimensions();
    let threshold = otsu_level(&gray).clamp(90, 185);
    let mut xs = vec![0_u32; width as usize];
    let mut ys = vec![0_u32; height as usize];
    for (x, y, value) in gray.enumerate_pixels() {
        if value[0] <= threshold {
            xs[x as usize] += 1;
            ys[y as usize] += 1;
        }
    }
    let mut x0 = xs.iter().position(|&count| count >= 2)? as u32;
    let mut x1 = xs.iter().rposition(|&count| count >= 2)? as u32 + 1;
    let mut y0 = ys.iter().position(|&count| count >= 2)? as u32;
    let mut y1 = ys.iter().rposition(|&count| count >= 2)? as u32 + 1;
    if x1 - x0 < 2 || y1 - y0 < 4 {
        return None;
    }
    let ink = [x0, y0, x1, y1];
    x0 = x0.saturating_sub(3);
    x1 = (x1 + 3).min(width);
    y0 = y0.saturating_sub(3);
    y1 = (y1 + 3).min(height);
    let contrast = RgbImage::from_fn(x1 - x0, y1 - y0, |x, y| {
        let value = u32::from(gray[(x0 + x, y0 + y)][0]);
        let level = u32::from(threshold);
        let pixel = ((value.saturating_sub(level / 3) * 255) / (level + 30)).min(255);
        Rgb([pixel as u8; 3])
    });
    Some((contrast, ink))
}

fn is_dark(source: &RgbImage, x: u32, y: u32) -> bool {
    source
        .get_pixel(x, y)
        .0
        .into_iter()
        .map(u32::from)
        .sum::<u32>()
        < 3 * 165
}

fn continued_rule(source: &RgbImage, horizontal: bool, fixed: u32, start: u32, end: u32) -> bool {
    let span = end - start;
    let limit = if horizontal {
        source.width()
    } else {
        source.height()
    };
    let across = if horizontal {
        source.height()
    } else {
        source.width()
    };
    let dark = |variable: u32, offset: u32| {
        if horizontal {
            is_dark(source, variable, offset)
        } else {
            is_dark(source, offset, variable)
        }
    };
    if (start..end)
        .filter(|&position| dark(position, fixed))
        .count()
        * 10
        < span as usize * 7
    {
        return false;
    }
    let probe = (span / 7).clamp(5, 22);
    [
        (start.saturating_sub(probe), start),
        (end, (end + probe).min(limit)),
    ]
    .into_iter()
    .any(|(first, last)| {
        last - first >= 4
            && (first..last)
                .filter(|&position| {
                    (fixed.saturating_sub(2)..=(fixed + 2).min(across - 1))
                        .any(|offset| dark(position, offset))
                })
                .count()
                * 5
                >= (last - first) as usize * 3
    })
}

fn inset_bounds(source: &RgbImage, original: [u32; 4]) -> Option<[u32; 4]> {
    let [x0, y0, x1, y1] = original;
    let clip_axis = |horizontal, low, high, start, end| {
        let edge = (high - low) / 3;
        let first = (low..low + edge)
            .rfind(|&fixed| continued_rule(source, horizontal, fixed, start, end))
            .map_or(low, |fixed| fixed + 2);
        let last = (high - edge..high)
            .find(|&fixed| continued_rule(source, horizontal, fixed, start, end))
            .map_or(high, |fixed| fixed.saturating_sub(1));
        (first, last)
    };
    let (top, bottom) = clip_axis(true, y0, y1, x0, x1);
    let (left, right) = clip_axis(false, x0, x1, y0, y1);
    let result = [left, top, right, bottom];
    (result != original && right > left + 6 && bottom > top + 7).then_some(result)
}

pub(crate) struct CropReadings {
    pub(crate) ink: [u32; 4],
    pub(crate) readings: Vec<CellReading>,
}

pub(crate) fn read_cell(
    models: &mut Models,
    source: &RgbImage,
    bounds: [u32; 4],
) -> Result<Option<CropReadings>> {
    let [left, top, right, bottom] = bounds;
    let patch = crop_imm(source, left, top, right - left, bottom - top).to_image();
    let Some((normalized, raw_ink)) = normalize_ink(&patch) else {
        return Ok(None);
    };
    let interior = inset_bounds(source, bounds).map(|[x0, y0, x1, y1]| {
        (
            crop_imm(source, x0, y0, x1 - x0, y1 - y0).to_image(),
            x0,
            y0,
        )
    });
    let interior_ink = interior.as_ref().and_then(|(patch, x, y)| {
        normalize_ink(patch).map(|(ink, [x0, y0, x1, y1])| (ink, [x + x0, y + y0, x + x1, y + y1]))
    });
    let ink = interior_ink
        .as_ref()
        .map(|(_, bounds)| *bounds)
        .unwrap_or_else(|| {
            let [x0, y0, x1, y1] = raw_ink;
            [left + x0, top + y0, left + x1, top + y1]
        });
    let variants = [
        Some(variant(&patch, 4, 3)),
        Some(variant(&normalized, 8, 6)),
        interior.map(|(crop, _, _)| variant(&crop, 8, 4)),
        interior_ink.map(|(crop, _)| variant(&crop, 8, 6)),
    ];

    let readings = read_variants(models, variants.into_iter().flatten())?;
    Ok(Some(CropReadings { ink, readings }))
}

pub(crate) fn read_ruled_cell(
    models: &mut Models,
    source: &RgbImage,
    bounds: [u32; 4],
) -> Result<Vec<CellReading>> {
    let Some([left, top, right, bottom]) = inset_bounds(source, bounds) else {
        return Ok(Vec::new());
    };
    let crop = crop_imm(source, left, top, right - left, bottom - top).to_image();
    let variants = [
        Some(variant(&crop, 8, 4)),
        normalize_ink(&crop).map(|(ink, _)| variant(&ink, 8, 6)),
    ];
    read_variants(models, variants.into_iter().flatten())
}

pub(crate) fn read_ink_cell(
    models: &mut Models,
    source: &RgbImage,
    bounds: [u32; 4],
) -> Result<Vec<CellReading>> {
    let [left, top, right, bottom] = bounds;
    let patch = crop_imm(source, left, top, right - left, bottom - top).to_image();
    let Some((ink, _)) = normalize_ink(&patch) else {
        return Ok(Vec::new());
    };
    read_variants(models, std::iter::once(variant(&ink, 8, 6)))
}

fn read_variants(
    models: &mut Models,
    variants: impl Iterator<Item = RgbImage>,
) -> Result<Vec<CellReading>> {
    let mut readings = Vec::new();
    for crop in variants {
        for alternate in [false, true] {
            let (text, confidence) = if alternate {
                models.recognize_header_line(&crop)?
            } else {
                models.recognize_line(&crop)?
            };
            readings.push(CellReading {
                alternate,
                text,
                confidence,
            });
        }
    }
    Ok(readings)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn insets_only_rules_that_continue_beyond_the_crop() {
        let mut raster = RgbImage::from_pixel(80, 80, Rgb([255; 3]));
        for x in 20..60 {
            raster.put_pixel(x, 24, Rgb([0; 3]));
        }
        assert_eq!(inset_bounds(&raster, [20, 20, 60, 60]), None);
        for x in 0..80 {
            raster.put_pixel(x, 24, Rgb([0; 3]));
            raster.put_pixel(x, 55, Rgb([0; 3]));
        }
        for y in 0..80 {
            raster.put_pixel(54, y, Rgb([0; 3]));
        }
        assert_eq!(
            inset_bounds(&raster, [20, 20, 60, 60]),
            Some([20, 26, 53, 54])
        );
    }
}
