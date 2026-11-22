use image::RgbImage;

use crate::{
    OcrLine, OcrPage,
    model::Models,
    native_crop::{CellReading, read_cell},
};

use super::{
    Cell, crop_bounds, is_amount_heading, money, only, ordinal, page_cells, printed_count,
    quantity, refresh_repaired_page, row_amount_matches, split_at_rule, strip,
};

struct Joined<'a> {
    cell: Cell<'a>,
    count: &'a str,
    unit: &'a str,
    price: i128,
    amount: i128,
    row_right: f64,
}

struct Retry<'a> {
    joined: Joined<'a>,
    count_bounds: [u32; 4],
    unit_bounds: [u32; 4],
}

pub(crate) fn repair_joined_quantities(models: &mut Models, source: &RgbImage, page: &mut OcrPage) {
    let repairs = plan(source, page)
        .into_iter()
        .filter_map(|retry| reread(models, source, retry))
        .collect::<Vec<_>>();
    if repairs.is_empty() {
        return;
    }
    for (index, lines) in repairs.into_iter().rev() {
        page.lines.splice(index..index + 1, lines);
    }
    refresh_repaired_page(page);
}

pub(super) fn joined_parts(text: &str) -> Option<(&str, &str)> {
    let text = strip(text);
    let (number, unit) = text.split_at(text.find(char::is_alphabetic)?);
    let number = number.trim_end();
    let letters = unit.strip_suffix('.').unwrap_or(unit);
    (quantity(number)? > 0
        && (1..=6).contains(&letters.chars().count())
        && letters.chars().all(char::is_alphabetic))
    .then_some((number, unit))
}

pub(super) fn same_row(a: Cell<'_>, b: Cell<'_>) -> bool {
    (a.y - b.y).abs() <= 0.45 * a.height().min(b.height())
}

fn plan<'a>(source: &RgbImage, page: &'a OcrPage) -> Vec<Retry<'a>> {
    let Some(merged) = locate_joined_rows(page) else {
        return vec![];
    };
    if merged.len() > 6 {
        return vec![];
    }
    let dotted_rule = repeated_dotted_rule(source, &merged);
    let mut retries = merged
        .into_iter()
        .filter_map(|joined| {
            let cell = joined.cell;
            let (left, right) = split_at_rule(source, cell.line.quad)
                .map(|[left, right]| (f64::from(left[1][0]), f64::from(right[0][0])))
                .or(dotted_rule)?;
            let [top, bottom] = inset_row(source, &joined);
            let count_bounds = crop_bounds(page, [cell.x0, top, left, bottom])?;
            let unit_bounds =
                crop_bounds(page, [right, top, cell.x1 + 0.20 * cell.height(), bottom])?;
            Some(Retry {
                joined,
                count_bounds,
                unit_bounds,
            })
        })
        .collect::<Vec<_>>();
    retries.sort_unstable_by_key(|retry| retry.joined.cell.index);
    retries
}

fn locate_joined_rows(page: &OcrPage) -> Option<Vec<Joined<'_>>> {
    if !page
        .lines
        .iter()
        .any(|line| joined_parts(&line.text).is_some())
    {
        return None;
    }
    let cells = page_cells(page);
    let headings = cells
        .iter()
        .copied()
        .map(|cell| (cell, strip(&cell.line.text).to_lowercase()))
        .collect::<Vec<_>>();
    let by_text = |test: fn(&str) -> bool| {
        only(
            headings
                .iter()
                .filter_map(move |(cell, text)| test(text).then_some(*cell)),
        )
    };
    let count_header = by_text(|text| matches!(text, "количество" | "кол-во"))?;
    let nearby = |test: fn(&str) -> bool| {
        only(headings.iter().filter_map(move |(cell, text)| {
            (same_row(*cell, count_header) && test(text)).then_some(*cell)
        }))
    };
    let ordinal_header = nearby(|text| matches!(text, "№" | "nº" | "n°"))?;
    let description =
        nearby(|text| matches!(text, "товар" | "наименование") || text.starts_with("товары"))?;
    let price_header = nearby(|text| text == "цена")?;
    let amount_header = nearby(is_amount_heading)?;
    if !(ordinal_header.x < description.x
        && description.x1 < count_header.x
        && count_header.x < price_header.x
        && price_header.x < amount_header.x)
    {
        return None;
    }
    let (count, count_y) = only(
        headings
            .iter()
            .filter_map(|(cell, text)| printed_count(text).map(|count| (count as usize, cell.y))),
    )?;
    if !(1..=40).contains(&count) {
        return None;
    }
    let footer = only(headings.iter().filter_map(|(cell, text)| {
        (text == "итого:" && cell.y > count_header.y + count_header.height() && cell.y < count_y)
            .then_some(*cell)
    }))?;
    let left_price = (count_header.x + price_header.x) / 2.0;
    let left_amount = (price_header.x + amount_header.x) / 2.0;
    let right_amount = amount_header.x + (amount_header.x - left_amount) * 1.10;
    let in_amount = |cell: Cell<'_>| (left_amount..right_amount).contains(&cell.x);
    let read_money = |cell: Cell<'_>| {
        (cell.line.confidence >= 0.70)
            .then(|| money(&cell.line.text, false))
            .flatten()
    };
    let subtotal = only(cells.iter().copied().filter_map(|cell| {
        (in_amount(cell) && same_row(cell, footer)).then(|| read_money(cell))?
    }))?;
    let mut rows = cells
        .iter()
        .copied()
        .filter(|cell| {
            in_amount(*cell)
                && cell.y > count_header.y + 0.5 * count_header.height()
                && cell.y < footer.y - 0.5 * footer.height()
        })
        .filter_map(|cell| read_money(cell).map(|value| (cell, value)))
        .collect::<Vec<_>>();
    rows.sort_unstable_by(|(a, _), (b, _)| a.y.total_cmp(&b.y));
    if rows.len() != count || rows.iter().map(|(_, value)| value).sum::<i128>() != subtotal {
        return None;
    }
    let mut joined = Vec::new();
    for (index, (amount, value)) in rows.into_iter().enumerate() {
        let neighbors = || cells.iter().copied().filter(|cell| same_row(*cell, amount));
        let marker = only(neighbors().filter_map(|cell| {
            ((cell.x - ordinal_header.x).abs() < ordinal_header.height())
                .then(|| ordinal(&cell.line.text))?
        }))?;
        if marker != index as u32 + 1 {
            return None;
        }
        let price = only(neighbors().filter_map(|cell| {
            ((left_price..left_amount).contains(&cell.x)).then(|| read_money(cell))?
        }))?;
        let candidate = only(neighbors().filter(|cell| {
            cell.x0 > description.x1
                && cell.x1 < left_price
                && cell.x > count_header.x0
                && (joined_parts(&cell.line.text).is_some() || quantity(&cell.line.text).is_some())
        }));
        let Some(cell) = candidate else { continue };
        let Some((count, unit)) = joined_parts(&cell.line.text) else {
            continue;
        };
        let occupied_unit = neighbors().any(|other| {
            other.index != cell.index
                && other.x > cell.x
                && other.x0 < cell.x1 + 0.2 * cell.height()
                && other.x1 > cell.x1 - 0.4 * cell.height()
        });
        if occupied_unit {
            continue;
        }
        joined.push(Joined {
            cell,
            count,
            unit,
            price,
            amount: value,
            row_right: amount.x1,
        });
    }
    Some(joined)
}

fn dark(source: &RgbImage, x: u32, y: u32) -> bool {
    source
        .get_pixel(x, y)
        .0
        .into_iter()
        .map(u16::from)
        .sum::<u16>()
        < 510
}

fn repeated_dotted_rule(source: &RgbImage, rows: &[Joined<'_>]) -> Option<(f64, f64)> {
    let first = rows.first()?.cell;
    let last = rows.last()?.cell;
    if rows.len() < 2 || last.y - first.y < first.height() {
        return None;
    }
    let left = rows
        .iter()
        .map(|row| row.cell.x0 + 0.55 * row.cell.height())
        .fold(0.0, f64::max)
        .ceil() as u32;
    let right = rows
        .iter()
        .map(|row| row.cell.x1 - 0.60 * row.cell.height())
        .fold(f64::INFINITY, f64::min)
        .floor() as u32;
    let top = (first.y - 0.25 * first.height()).ceil() as u32;
    let bottom = (last.y + 0.25 * last.height()).floor() as u32;
    let gap_limit = (first.height() * 0.17).round().clamp(4.0, 10.0) as u32;
    let columns = (left..right)
        .filter(|&x| {
            (top..bottom)
                .step_by(gap_limit as usize)
                .all(|y| (y..(y + gap_limit).min(bottom)).any(|row| dark(source, x, row)))
        })
        .filter(|&x| {
            let hits = (top..bottom).filter(|&y| dark(source, x, y)).count() as u32;
            ((bottom - top) * 25..=(bottom - top) * 78).contains(&(hits * 100))
        })
        .collect::<Vec<_>>();
    let (&first, &last) = (columns.first()?, columns.last()?);
    (columns.len() == (last - first + 1) as usize && last - first <= 8)
        .then_some((f64::from(first) - 2.0, f64::from(last) + 3.0))
}

fn inset_row(source: &RgbImage, joined: &Joined<'_>) -> [f64; 2] {
    let cell = joined.cell;
    let left = cell.x0.ceil() as u32;
    let right = joined.row_right.floor() as u32;
    let middle = cell.y.round() as u32;
    let rule = |y| {
        (left..right).filter(|&x| dark(source, x, y)).count() * 100 >= (right - left) as usize * 42
    };
    let top = (cell.y0.ceil() as u32..middle)
        .rfind(|&row| rule(row))
        .map_or(cell.y0, |row| f64::from(row + 2));
    let bottom = (middle..cell.y1.floor() as u32)
        .find(|&row| rule(row))
        .map_or(cell.y1, |row| f64::from(row) - 1.0);
    [top, bottom]
}

fn reread(
    models: &mut Models,
    source: &RgbImage,
    retry: Retry<'_>,
) -> Option<(usize, [OcrLine; 2])> {
    let count = read_cell(models, source, retry.count_bounds).ok()??;
    let original_count = quantity(retry.joined.count)?;
    let (value, mut count_score) = confirmed_pair(&count.readings, 0.90, |text| {
        let value = quantity(text)?;
        (row_amount_matches(value, retry.joined.price, retry.joined.amount)).then_some(value)
    })?;
    // Reuse the digits exactly as initially read when the physical cell confirms their value.
    let count_text = if original_count == value {
        retry.joined.count.to_owned()
    } else {
        let (text, score) = confirmed_pair(&count.readings, 0.95, |text| {
            (quantity(text) == Some(value)).then(|| text.trim().to_owned())
        })?;
        count_score = score;
        text
    };
    let original_unit = retry.joined.unit;
    let initial = unit_glyphs(original_unit);
    // A joined box can mistake the first letter of "бут" for a trailing quantity digit.
    // The exception requires that exact digit and suffix to be accounted for by both crops.
    let displaced_bottle_glyph = original_count != value
        && initial == "ут"
        && retry.joined.count.strip_suffix('6') == Some(&count_text);
    let read_unit = |models: &mut Models, bounds| {
        let unit = read_cell(models, source, bounds).ok()??;
        confirmed_pair(&unit.readings, 0.60, |text| {
            let value = unit_glyphs(text);
            if displaced_bottle_glyph && matches!(value.as_str(), "6ут" | "бут") {
                return Some("бут".into());
            }
            (value == initial
                || (matches!(value.as_str(), "шт" | "кг" | "экз" | "бут" | "дес.")
                    && (value.starts_with(&initial) || value.ends_with(&initial))))
            .then_some(value)
        })
    };
    let [left, top, right, bottom] = retry.unit_bounds;
    let (unit, unit_score) = read_unit(models, retry.unit_bounds)
        .or_else(|| {
            (bottom - top >= 20).then(|| read_unit(models, [left, top, right, bottom - 3]))?
        })
        .or_else(|| {
            let original = retry.joined.cell;
            displaced_bottle_glyph.then(|| {
                read_unit(
                    models,
                    [
                        left,
                        original.y0.floor() as u32,
                        original.x1.ceil() as u32,
                        bottom,
                    ],
                )
            })?
        })?;
    let (unit, unit_score) = if unit == original_unit.to_lowercase() {
        (original_unit.into(), unit_score)
    } else {
        (unit, unit_score)
    };
    let box_line = |text, confidence, bounds: [u32; 4]| {
        let [x0, _, x1, _] = bounds.map(|p| p as f32);
        // Recognition insets avoid rules. Keep the original vertical band for reading order.
        let y0 = retry.joined.cell.y0 as f32;
        let y1 = retry.joined.cell.y1 as f32;
        OcrLine {
            text,
            confidence,
            quad: [[x0, y0], [x1, y0], [x1, y1], [x0, y1]],
        }
    };
    Some((
        retry.joined.cell.index,
        [
            box_line(count_text, count_score, retry.count_bounds),
            box_line(
                unit,
                unit_score.min(retry.joined.cell.line.confidence),
                retry.unit_bounds,
            ),
        ],
    ))
}

fn unit_glyphs(text: &str) -> String {
    let value = text.trim().to_lowercase();
    // Normalize visually interchangeable letters only within these isolated unit readings.
    match value.as_str() {
        "шt" | "wт" | "wt" => "шт".into(),
        "kг" | "kγ" | "кγ" => "кг".into(),
        "yt" | "yт" | "уt" => "ут".into(),
        "6yt" | "6yт" | "6уt" => "6ут".into(),
        _ => value,
    }
}

fn confirmed_pair<T: PartialEq>(
    readings: &[CellReading],
    minimum: f32,
    candidate: impl Fn(&str) -> Option<T>,
) -> Option<(T, f32)> {
    let mut confirmed = None;
    for reading in readings
        .iter()
        .filter(|reading| !reading.alternate && reading.confidence >= minimum)
    {
        let Some(value) = candidate(&reading.text) else {
            continue;
        };
        let alternate = readings
            .iter()
            .filter(|other| other.alternate && other.confidence >= minimum)
            .filter(|other| candidate(&other.text).as_ref() == Some(&value))
            .max_by(|a, b| a.confidence.total_cmp(&b.confidence));
        let Some(alternate) = alternate else {
            continue;
        };
        let score = reading.confidence.min(alternate.confidence);
        match &mut confirmed {
            Some((previous, best)) if *previous == value => *best = f32::max(*best, score),
            Some(_) => return None,
            None => confirmed = Some((value, score)),
        }
    }
    confirmed
}

#[cfg(test)]
mod tests {
    use image::Rgb;

    use super::*;

    fn line(text: &str, x: f32, y: f32, width: f32) -> OcrLine {
        OcrLine {
            text: text.into(),
            confidence: 0.98,
            quad: [[x, y], [x + width, y], [x + width, y + 34.0], [x, y + 34.0]],
        }
    }

    #[test]
    fn requires_a_repeated_physical_rule_and_independent_table_rows() {
        let mut source = RgbImage::from_pixel(640, 370, Rgb([255; 3]));
        for y in 100..247 {
            if y % 6 < 3 {
                source.put_pixel(339, y, Rgb([0; 3]));
                source.put_pixel(340, y, Rgb([0; 3]));
            }
        }
        let mut page = OcrPage {
            page_number: 1,
            width: source.width(),
            height: source.height(),
            text: String::new(),
            warnings: vec![],
            lines: vec![
                line("№", 19.0, 50.0, 28.0),
                line("Товар", 60.0, 50.0, 100.0),
                line("Количество", 220.0, 50.0, 130.0),
                line("Цена", 430.0, 50.0, 75.0),
                line("Сумма", 550.0, 50.0, 75.0),
                line("Итого:", 425.0, 270.0, 75.0),
                line("60,00", 553.0, 270.0, 60.0),
                line("Всего наименований 3", 20.0, 317.0, 260.0),
            ],
        };
        for i in 0..3 {
            let y = 110.0 + 47.0 * i as f32;
            page.lines.extend([
                line(&(i + 1).to_string(), 23.0, y, 18.0),
                line("Описание товара", 60.0, y, 155.0),
                line("2шт", 287.0, y, 88.0),
                line("10,00", 430.0, y, 80.0),
                line("20,00", 553.0, y, 60.0),
            ]);
        }
        let plans = plan(&source, &page);
        assert_eq!(plans.len(), 3);
        assert_eq!(plans[0].count_bounds[2], 337);
        assert_eq!(plans[0].unit_bounds[0], 343);

        let original = std::mem::replace(&mut page.lines[6].text, "61,00".into());
        assert!(plan(&source, &page).is_empty());
        page.lines[6].text = original;
        let original = std::mem::replace(&mut page.lines[13].text, "3".into());
        assert!(plan(&source, &page).is_empty());
        page.lines[13].text = original;

        for y in 161..192 {
            source.put_pixel(339, y, Rgb([255; 3]));
            source.put_pixel(340, y, Rgb([255; 3]));
        }
        assert!(plan(&source, &page).is_empty());
    }

    #[test]
    fn model_agreement_does_not_choose_between_competing_readings() {
        let read = |text: &str, alternate| CellReading {
            text: text.into(),
            confidence: 0.99,
            alternate,
        };
        let mut readings = vec![read("15,000", false), read("15.000", true)];
        assert_eq!(
            confirmed_pair(&readings, 0.90, quantity).map(|(value, _)| value),
            quantity("15")
        );
        readings.push(read("15,001", false));
        readings.push(read("15,001", true));
        assert!(confirmed_pair(&readings, 0.90, quantity).is_none());
    }
}
