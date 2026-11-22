use image::RgbImage;

use crate::geometry::Quad;

pub(crate) fn joined_number_parts(text: &str) -> Option<(&str, &str)> {
    let index = text.find(char::is_alphabetic)?;
    let (number, suffix) = text.split_at(index);
    if number.ends_with(|character: char| character.is_ascii_digit())
        && number
            .trim_start_matches(['+', '-'])
            .chars()
            .all(|character| {
                character.is_ascii_digit()
                    || character.is_whitespace()
                    || matches!(character, '.' | ',')
            })
        && suffix.chars().all(char::is_alphabetic)
        && suffix.chars().count() <= 8
    {
        Some((number, suffix))
    } else {
        None
    }
}

pub(crate) fn agrees_with_cells(original: (&str, &str), number: &str, suffix: &str) -> bool {
    original
        .0
        .chars()
        .filter(|character| !character.is_whitespace())
        .eq(number
            .chars()
            .filter(|character| !character.is_whitespace()))
        && suffix.chars().all(char::is_alphabetic)
        && original.1.chars().count() == suffix.chars().count()
}

pub(crate) fn split_at_rule(image: &RgbImage, [tl, tr, br, bl]: Quad) -> Option<[Quad; 2]> {
    let left = tl[0].max(bl[0]).ceil() as u32;
    let right = tr[0].min(br[0]).floor() as u32;
    let top = tl[1].max(tr[1]).ceil() as u32;
    let bottom = bl[1].min(br[1]).floor() as u32;
    let height = bottom.checked_sub(top)?;
    if height < 12 {
        return None;
    }

    let outer_top = tl[1].min(tr[1]).floor() as u32;
    let outer_bottom = bl[1].max(br[1]).ceil() as u32;
    let extension = (height / 6).max(3);
    let margin = (height * 2 / 3).max(5);
    let start = left + margin;
    let end = right.checked_sub(margin)?;
    if start >= end {
        return None;
    }

    let coverage = |x, first: u32, last: u32| {
        (first..last)
            .filter(|&y| {
                let [r, g, b] = image.get_pixel(x, y).0.map(u16::from);
                r + g + b < 3 * 170
            })
            .count() as u32
    };
    let is_rule = |x| {
        let above = outer_top
            .checked_sub(extension)
            .is_some_and(|first| coverage(x, first, outer_top) * 4 >= extension * 3);
        let below = outer_bottom + extension < image.height()
            && coverage(x, outer_bottom + 1, outer_bottom + 1 + extension) * 4 >= extension * 3;
        (above || below) && coverage(x, top, bottom) * 100 >= height * 85
    };
    let first = (start..end).find(|&x| is_rule(x))?;
    let last = (first + 1..end).find(|&x| !is_rule(x)).unwrap_or(end);
    if last - first > (height / 6).max(4) || (last + 1..end).any(is_rule) {
        return None;
    }

    // Keep both cells and leave out the separator pixels, including antialiasing.
    let interpolate = |a: [f32; 2], b: [f32; 2], x: u32| {
        let x = x as f32;
        [x, a[1] + (b[1] - a[1]) * (x - a[0]) / (b[0] - a[0])]
    };
    let inner_left = first - 2;
    let inner_right = last + 1;
    Some([
        [
            tl,
            interpolate(tl, tr, inner_left),
            interpolate(bl, br, inner_left),
            bl,
        ],
        [
            interpolate(tl, tr, inner_right),
            tr,
            br,
            interpolate(bl, br, inner_right),
        ],
    ])
}

#[cfg(test)]
mod tests {
    use image::Rgb;

    use super::*;

    #[test]
    fn splits_only_on_a_thin_rule_extending_beyond_the_detected_box() {
        let mut image = RgbImage::from_pixel(160, 100, Rgb([255; 3]));
        let quad = [[10., 25.], [150., 26.], [150., 72.], [10., 72.]];
        for y in 28..70 {
            image.put_pixel(70, y, Rgb([0; 3]));
        }
        assert_eq!(split_at_rule(&image, quad), None);
        for y in 10..76 {
            image.put_pixel(80, y, Rgb([0; 3]));
        }
        let [left, right] = split_at_rule(&image, quad).unwrap();
        assert_eq!(left[1][0], 78.);
        assert_eq!(right[0][0], 82.);
    }

    #[test]
    fn confirms_the_number_and_the_shape_of_the_neighbor() {
        let parts = joined_number_parts("1234шт").unwrap();
        assert!(agrees_with_cells(parts, "1 234", "ШТ"));
        assert!(!agrees_with_cells(parts, "123", "шт"));
        assert!(!agrees_with_cells(parts, "1234", "к"));
        assert!(!agrees_with_cells(parts, "1234", "1т"));
        assert!(joined_number_parts("1234 шт").is_none());
        assert!(joined_number_parts("ИНН1234").is_none());
    }
}
