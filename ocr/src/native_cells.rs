use image::RgbImage;

use crate::{
    OcrLine, OcrPage,
    geometry::{Quad, is_horizontal},
    labels::cyrillic_twin,
    model::Models,
    native_crop::{CellReading, read_cell, read_ruled_cell},
    rules::{joined_number_parts, split_at_rule},
};

mod joined;
mod preliminary;
mod stamp;

pub(crate) use joined::repair_joined_quantities;
pub(crate) use stamp::recover_price_behind_stamp;

const SCALE: i128 = 1_000_000;

#[derive(Clone, Copy)]
struct Cell<'a> {
    line: &'a OcrLine,
    index: usize,
    x0: f64,
    y0: f64,
    x1: f64,
    y1: f64,
    x: f64,
    y: f64,
}

impl Cell<'_> {
    fn width(self) -> f64 {
        self.x1 - self.x0
    }
    fn height(self) -> f64 {
        self.y1 - self.y0
    }
}

struct Row<'a> {
    description: Cell<'a>,
    ordinal: Option<Cell<'a>>,
    quantity: i128,
    unit: Option<Cell<'a>>,
    price: i128,
    amount: Cell<'a>,
}

struct Table<'a> {
    rows: Vec<Row<'a>>,
    slope: f64,
    header: Cell<'a>,
    ordinal_header: Cell<'a>,
    subtotal: i128,
}

enum Evidence {
    Ordinal(u32),
    PrintedGross(i128),
    Amount {
        quantity: i128,
        price: i128,
        subtotal: i128,
        other_total: i128,
    },
}

struct Retry {
    bounds: [u32; 4],
    existing: Option<usize>,
    before: usize,
    evidence: Evidence,
}

pub(crate) fn repair_native_cells(models: &mut Models, source: &RgbImage, page: &mut OcrPage) {
    let retries = match locate_table(page) {
        Some(table) => plan_retries(page, &table),
        None => preliminary::plan_gross_retry(page).into_iter().collect(),
    };
    let mut insertions = Vec::new();
    let mut changed = false;
    for retry in retries {
        let Ok(Some(crop)) = read_cell(models, source, retry.bounds) else {
            continue;
        };
        let Some(reading) = confirmed(&retry.evidence, &crop.readings) else {
            continue;
        };
        let text = strip(&reading.text).to_owned();
        if let Some(existing) = retry.existing {
            page.lines[existing].text = text;
            page.lines[existing].confidence = reading.confidence;
        } else {
            let [x0, y0, x1, y1] = centered_bounds(retry.bounds, crop.ink);
            insertions.push((
                retry.before,
                OcrLine {
                    text,
                    confidence: reading.confidence,
                    quad: [[x0, y0], [x1, y0], [x1, y1], [x0, y1]],
                },
            ));
        }
        if matches!(retry.evidence, Evidence::PrintedGross(_)) {
            page.warnings.push("preliminary_gross_rechecked".into());
        }
        changed = true;
    }
    insertions.sort_by_key(|(index, _)| std::cmp::Reverse(*index));
    for (index, line) in insertions {
        page.lines.insert(index, line);
    }
    if changed {
        refresh_repaired_page(page);
    }
}

/// Retry the existing physical split with border-inset crops only for known item units.
pub(crate) fn repair_joined_units(models: &mut Models, source: &RgbImage, page: &mut OcrPage) {
    let candidates = page.lines.iter().enumerate().filter_map(|(index, line)| {
        let (number, unit) = joined_number_parts(&line.text)?;
        if !is_horizontal(line.quad)
            || quantity(number).is_none()
            || !matches!(unit.to_lowercase().as_str(), "шт" | "экз")
        {
            return None;
        }
        let cells = split_at_rule(source, line.quad)?;
        let [left, right] = cells;
        Some((
            index,
            number,
            unit,
            cells,
            quad_bounds(page, left)?,
            quad_bounds(page, right)?,
        ))
    });
    let mut splits = Vec::new();
    for (index, number, unit, [left, right], left_bounds, right_bounds) in candidates.take(4) {
        let (Ok(Some(numeral)), Ok(Some(unit_crop))) = (
            read_cell(models, source, left_bounds),
            read_cell(models, source, right_bounds),
        ) else {
            continue;
        };
        let agrees_number = |read: &str| {
            read.chars()
                .filter(|ch| !ch.is_whitespace())
                .eq(number.chars().filter(|ch| !ch.is_whitespace()))
        };
        let unit_label = unit.to_lowercase();
        let agrees_unit = |read: &str| read.trim().to_lowercase() == unit_label;
        let (Some(number_score), Some(unit_score)) = (
            confirming_score(&numeral.readings, agrees_number),
            confirming_score(&unit_crop.readings, agrees_unit),
        ) else {
            continue;
        };
        splits.push((
            index,
            [
                OcrLine {
                    text: number.to_owned(),
                    confidence: number_score,
                    quad: left,
                },
                OcrLine {
                    text: unit.to_owned(),
                    confidence: unit_score,
                    quad: right,
                },
            ],
        ));
    }
    if splits.is_empty() {
        return;
    }
    for (index, lines) in splits.into_iter().rev() {
        page.lines.splice(index..index + 1, lines);
    }
    refresh_repaired_page(page);
}

/// Retry an isolated mixed-script unit only inside its physical table cell.
pub(crate) fn repair_ruled_units(models: &mut Models, source: &RgbImage, page: &mut OcrPage) {
    if !page
        .lines
        .iter()
        .any(|line| mixed_unit(&line.text).is_some())
    {
        return;
    }
    let Some(table) = locate_table(page) else {
        return;
    };
    let candidates = table
        .rows
        .iter()
        .filter_map(|row| {
            let unit = row.unit?;
            let expected = mixed_unit(&unit.line.text)?;
            let bounds = quad_bounds(page, unit.line.quad)?;
            Some((unit.index, expected, bounds))
        })
        .take(3)
        .collect::<Vec<_>>();
    let mut changed = false;
    for (index, expected, bounds) in candidates {
        let Ok(readings) = read_ruled_cell(models, source, bounds) else {
            continue;
        };
        if let Some(confidence) = ruled_unit_score(&readings, expected) {
            page.lines[index].text = expected.to_owned();
            page.lines[index].confidence = confidence;
            changed = true;
        }
    }
    if changed {
        refresh_repaired_page(page);
    }
}

fn mixed_unit(text: &str) -> Option<&'static str> {
    match strip(text) {
        "шT" | "шt" | "wт" | "Wт" => Some("шт"),
        "ШT" | "Шt" | "wТ" | "WТ" => Some("ШТ"),
        _ => None,
    }
}

fn ruled_unit_score(readings: &[CellReading], expected: &str) -> Option<f32> {
    let agrees = |text: &str| strip(text) == expected;
    let score = confirming_score(readings, agrees)?;
    // An alternative is conflicting only when both pinned recognizers read it.
    let conflict = readings
        .iter()
        .map(|reading| strip(&reading.text))
        .any(|text| {
            !agrees(text)
                && (matches!(text, "шт" | "ШТ" | "экз" | "ЭКЗ") || mixed_unit(text).is_some())
                && confirming_score(readings, |other| strip(other) == text).is_some()
        });
    (!conflict).then_some(score)
}

fn confirming_score(readings: &[CellReading], agrees: impl Fn(&str) -> bool) -> Option<f32> {
    let score = |alternate| {
        readings
            .iter()
            .filter(|reading| {
                reading.alternate == alternate
                    && reading.confidence >= 0.70
                    && agrees(&reading.text)
            })
            .map(|reading| reading.confidence)
            .max_by(f32::total_cmp)
    };
    Some(score(false)?.min(score(true)?))
}

fn quad_bounds(page: &OcrPage, quad: Quad) -> Option<[u32; 4]> {
    let xs = quad.map(|point| f64::from(point[0]));
    let ys = quad.map(|point| f64::from(point[1]));
    crop_bounds(
        page,
        [
            xs.into_iter().fold(f64::INFINITY, f64::min),
            ys.into_iter().fold(f64::INFINITY, f64::min),
            xs.into_iter().fold(f64::NEG_INFINITY, f64::max),
            ys.into_iter().fold(f64::NEG_INFINITY, f64::max),
        ],
    )
}

fn refresh_repaired_page(page: &mut OcrPage) {
    if page.lines.iter().all(|line| line.confidence >= 0.50) {
        page.warnings
            .retain(|warning| warning != "low_confidence_text");
    }
    page.text = page
        .lines
        .iter()
        .map(|line| line.text.as_str())
        .collect::<Vec<_>>()
        .join("\n");
}

fn page_cells(page: &OcrPage) -> Vec<Cell<'_>> {
    page.lines
        .iter()
        .enumerate()
        .filter_map(|(index, line)| {
            let bounds = |axis: usize| {
                let values = line.quad.map(|point| f64::from(point[axis]));
                (
                    values.into_iter().fold(f64::INFINITY, f64::min),
                    values.into_iter().fold(f64::NEG_INFINITY, f64::max),
                )
            };
            let (x0, x1) = bounds(0);
            let (y0, y1) = bounds(1);
            (x1 - x0 >= 3.0 && y1 - y0 >= 3.0).then_some(Cell {
                line,
                index,
                x0,
                x1,
                y0,
                y1,
                x: (x0 + x1) / 2.0,
                y: (y0 + y1) / 2.0,
            })
        })
        .collect()
}

fn locate_table(page: &OcrPage) -> Option<Table<'_>> {
    let all = page_cells(page);
    let labels = page
        .lines
        .iter()
        .map(|line| strip(&line.text).to_lowercase())
        .collect::<Vec<_>>();
    let label = |cell: Cell<'_>| labels[cell.index].as_str();
    let heading = only(all.iter().copied().filter(|&cell| {
        let value = label(cell);
        value == "наименование"
            || value == "товары"
            || value.starts_with("товары ")
            || value.starts_with("товары(")
    }))?;
    let (count, count_y) = only(all.iter().copied().filter_map(|cell| {
        let count = printed_count(label(cell))?;
        (1..=40)
            .contains(&count)
            .then_some((count as usize, cell.y))
    }))?;
    let height = heading.height();
    if heading.width() < 2.5 * height {
        return None;
    }
    let band = |cell: Cell<'_>| (cell.y - heading.y).abs() <= 1.1 * height;
    let ordinal_header = all.iter().copied().find(|&cell| {
        cell.x < heading.x
            && band(cell)
            && label(cell).strip_prefix('№').is_some_and(|suffix| {
                suffix.chars().count() <= 2 && suffix.chars().all(char::is_alphabetic)
            })
    })?;
    let heading_cell = |matches: fn(&str) -> bool| {
        all.iter()
            .copied()
            .find(|&cell| band(cell) && cell.x > heading.x && matches(label(cell)))
    };
    let quantity_header = heading_cell(|text| {
        text == "кол-во"
            || text.starts_with("кол-во ")
            || text == "количество"
            || text.starts_with("количество ")
            || text.starts_with("коли-")
    })?;
    let price_header = heading_cell(|text| text == "цена")?;
    let amount_header = heading_cell(is_amount_heading)?;
    let unit_header = only(all.iter().copied().filter(|&cell| {
        band(cell)
            && quantity_header.x < cell.x
            && cell.x < price_header.x
            && matches!(label(cell), "ед." | "ед" | "ед. изм.")
    }));
    if !(heading.x1 < quantity_header.x
        && quantity_header.x < price_header.x
        && price_header.x < amount_header.x)
    {
        return None;
    }
    let footer = all.iter().copied().find(|&cell| {
        label(cell)
            .strip_prefix("итого")
            .is_some_and(|tail| tail.trim_start().starts_with(':'))
            && cell.y > heading.y + height
            && cell.y < count_y
    })?;
    if footer.x < price_header.x - 1.5 * height {
        return None;
    }
    let row_scope = all
        .iter()
        .copied()
        .filter(|cell| cell.y > heading.y + 0.45 * height && cell.y < footer.y - 0.45 * height)
        .collect::<Vec<_>>();
    let descriptions = row_scope
        .iter()
        .copied()
        .filter(|cell| {
            cell.x0 >= ordinal_header.x1 - height * 0.1
                && cell.x1 < quantity_header.x - height * 0.4
                && cell.width() >= 1.6 * cell.height()
                && cell
                    .line
                    .text
                    .chars()
                    .filter(|ch| ch.is_alphabetic())
                    .take(4)
                    .count()
                    == 4
        })
        .collect::<Vec<_>>();
    let slope = median(
        std::iter::once(heading)
            .chain(descriptions.iter().copied())
            .filter_map(|cell| {
                let [[x0, y0], [x1, y1], ..] = cell.line.quad;
                let slope = f64::from(y1 - y0) / f64::from(x1 - x0);
                (slope.is_finite() && slope.abs() <= 0.08).then_some(slope)
            }),
    )
    .unwrap_or(0.0);
    let row_y = |cell: Cell<'_>| cell.y - cell.x * slope;
    let price_split = (price_header.x + amount_header.x) / 2.0 + 0.20 * height;
    let min_price = (quantity_header.x + price_header.x) / 2.0;
    let min_quantity = quantity_header.x - height * 1.08;
    let max_quantity =
        quantity_header.x + ((price_header.x - quantity_header.x) * 0.35).min(height * 1.45);
    let amount_end =
        amount_header.x + ((amount_header.x - price_header.x) * 0.85).min(height * 2.1);
    let close = |a, b| (row_y(a) - row_y(b)).abs() <= 0.45 * height;
    let in_amount = |cell: Cell<'_>| cell.x >= price_split && cell.x < amount_end;
    let subtotal = only(all.iter().copied().filter_map(|cell| {
        (in_amount(cell) && close(cell, footer))
            .then(|| money(&cell.line.text, true))
            .flatten()
    }))?;
    let mut rows = descriptions
        .into_iter()
        .filter_map(|description| {
            let neighbors = row_scope
                .iter()
                .copied()
                .filter(|&cell| close(cell, description));
            let (quantity_cell, quantity) = only(neighbors.clone().filter_map(|cell| {
                (cell.x >= min_quantity && cell.x <= max_quantity)
                    .then(|| quantity(&cell.line.text).map(|value| (cell, value)))
                    .flatten()
            }))?;
            let unit =
                unit_header.and_then(|unit_header| {
                    let left = (quantity_header.x + unit_header.x) / 2.0;
                    let right = (unit_header.x + price_header.x) / 2.0;
                    only(neighbors.clone().filter(|cell| {
                        cell.x >= left && cell.x < right && cell.x0 >= quantity_cell.x1
                    }))
                });
            let price = only(neighbors.clone().filter_map(|cell| {
                (cell.x > min_price && cell.x < price_split)
                    .then(|| money(&cell.line.text, true))
                    .flatten()
            }))?;
            let amount = only(
                neighbors
                    .clone()
                    .filter(|&cell| in_amount(cell) && numeral_like(&cell.line.text)),
            )?;
            let mut ordinals = neighbors.filter(|cell| {
                ordinal(&cell.line.text).is_some()
                    && cell.x < description.x0
                    && (cell.x - ordinal_header.x).abs() < height
            });
            let ordinal = ordinals.next();
            if ordinals.next().is_some() {
                return None;
            }
            Some(Row {
                description,
                ordinal,
                quantity,
                unit,
                price,
                amount,
            })
        })
        .collect::<Vec<_>>();
    rows.sort_by(|a, b| row_y(a.description).total_cmp(&row_y(b.description)));
    let distinct_amounts = rows
        .iter()
        .map(|row| row.amount.index)
        .collect::<std::collections::BTreeSet<_>>();
    (rows.len() == count && distinct_amounts.len() == rows.len()).then_some(Table {
        rows,
        slope,
        header: heading,
        ordinal_header,
        subtotal,
    })
}

fn plan_retries(page: &OcrPage, table: &Table<'_>) -> Vec<Retry> {
    let Table {
        rows,
        slope,
        header,
        ordinal_header,
        subtotal,
    } = table;
    let height = header.height();
    let printed = rows
        .iter()
        .map(|row| row.ordinal.and_then(|cell| ordinal(&cell.line.text)))
        .collect::<Vec<_>>();
    let established = rows
        .iter()
        .enumerate()
        .filter_map(|(index, row)| {
            let cell = row.ordinal?;
            (printed[index] == Some(index as u32 + 1) && cell.line.confidence >= 0.8)
                .then_some((row.description, cell))
        })
        .collect::<Vec<_>>();
    let offset = median(
        established
            .iter()
            .map(|(description, cell)| cell.y - description.y - slope * (cell.x - description.x)),
    )
    .unwrap_or(0.0);
    let mut retries = Vec::new();
    for (index, row) in rows.iter().enumerate() {
        let expected = index as u32 + 1;
        if printed[index] == Some(expected) {
            continue;
        }
        let current = row.ordinal;
        let target = if let Some(cell) = current {
            if cell.line.confidence >= 0.60
                && printed.iter().filter(|&&n| n == printed[index]).count() < 2
            {
                continue;
            }
            cell
        } else if let Some(&(_, cell)) = established.first() {
            cell
        } else {
            continue;
        };
        let y = current.map_or(
            row.description.y + slope * (target.x - row.description.x) + offset,
            |cell| cell.y,
        );
        let padding = (height * 0.12).min(8.0);
        let half_height = (target.height() + height * 0.16).min(height * 0.88) / 2.0;
        let left = (target.x0 - padding).max(ordinal_header.x0 - height * 0.35);
        let right = (target.x1 + padding).min(row.description.x0 - 1.0);
        if let Some(bounds) = crop_bounds(page, [left, y - half_height, right, y + half_height]) {
            retries.push(Retry {
                bounds,
                existing: current.map(|cell| cell.index),
                before: row.description.index,
                evidence: Evidence::Ordinal(expected),
            });
            if retries.len() == 3 {
                break;
            }
        }
    }
    let amounts = rows
        .iter()
        .map(|row| money(&row.amount.line.text, true))
        .collect::<Vec<_>>();
    if let Some(index) = only(
        amounts
            .iter()
            .enumerate()
            .filter_map(|(i, amount)| amount.is_none().then_some(i)),
    ) {
        let row = &rows[index];
        let amount = row.amount;
        let pad = height * 0.09;
        if let Some(bounds) = crop_bounds(
            page,
            [
                amount.x0 - pad,
                amount.y0 - pad,
                amount.x1 + pad,
                amount.y1 + pad,
            ],
        ) {
            retries.push(Retry {
                bounds,
                existing: Some(amount.index),
                before: amount.index,
                evidence: Evidence::Amount {
                    quantity: row.quantity,
                    price: row.price,
                    subtotal: *subtotal,
                    other_total: amounts.into_iter().flatten().sum(),
                },
            });
        }
    }
    retries
}

fn confirmed<'a>(evidence: &Evidence, readings: &'a [CellReading]) -> Option<&'a CellReading> {
    let accepts = |reading: &CellReading| {
        if reading.confidence < 0.70 {
            return None;
        }
        match *evidence {
            Evidence::Ordinal(_) => ordinal(&reading.text)
                .filter(|&value| value > 0)
                .map(i128::from),
            Evidence::PrintedGross(_) => money(&reading.text, false),
            Evidence::Amount {
                quantity,
                price,
                subtotal,
                other_total,
            } => {
                let amount = money(&reading.text, false)?;
                let within_price_rounding =
                    2 * (quantity * price - amount * SCALE).abs() <= quantity + 2 * SCALE;
                (within_price_rounding && (other_total + amount - subtotal).abs() <= 1)
                    .then_some(amount)
            }
        }
    };
    let usable = readings
        .iter()
        .filter_map(|reading| accepts(reading).map(|value| (reading, value)))
        .collect::<Vec<_>>();
    let corroborated = usable
        .iter()
        .copied()
        .filter(|&(reading, value)| {
            usable.iter().any(|&(other, other_value)| {
                other.alternate != reading.alternate && other_value == value
            })
        })
        .collect::<Vec<_>>();
    let (_, value) = *corroborated.first()?;
    if corroborated.iter().any(|&(_, other)| other != value)
        || matches!(*evidence, Evidence::Ordinal(expected) if value != i128::from(expected))
        || matches!(*evidence, Evidence::PrintedGross(expected) if value != expected)
    {
        return None;
    }
    corroborated
        .into_iter()
        .max_by(|(a, _), (b, _)| a.confidence.total_cmp(&b.confidence))
        .map(|(reading, _)| reading)
}

fn centered_bounds(bounds: [u32; 4], ink: [u32; 4]) -> [f32; 4] {
    let [x0, y0, x1, y1] = bounds.map(|value| value as f32);
    let [ink_x0, ink_y0, ink_x1, ink_y1] = ink.map(|value| value as f32);
    let (x, y) = ((ink_x0 + ink_x1) / 2.0, (ink_y0 + ink_y1) / 2.0);
    let (half_width, half_height) = ((x1 - x0) / 2.0, (y1 - y0) / 2.0);
    [
        x0.max(x - half_width),
        y0.max(y - half_height),
        x1.min(x + half_width),
        y1.min(y + half_height),
    ]
}

fn crop_bounds(page: &OcrPage, [left, top, right, bottom]: [f64; 4]) -> Option<[u32; 4]> {
    let [left, top, right, bottom] = [
        left.floor().max(0.0) as u32,
        top.floor().max(0.0) as u32,
        (right.ceil() as u32).min(page.width),
        (bottom.ceil() as u32).min(page.height),
    ];
    ((7..=1500).contains(&right.saturating_sub(left))
        && (9..=250).contains(&bottom.saturating_sub(top)))
    .then_some([left, top, right, bottom])
}

fn only<T>(mut choices: impl Iterator<Item = T>) -> Option<T> {
    let first = choices.next()?;
    choices.next().is_none().then_some(first)
}

fn median(values: impl Iterator<Item = f64>) -> Option<f64> {
    let mut values = values.collect::<Vec<_>>();
    values.sort_by(f64::total_cmp);
    values.get(values.len() / 2).copied()
}

fn strip(text: &str) -> &str {
    text.trim().trim_matches(['|', '[', ']']).trim()
}

fn ordinal(text: &str) -> Option<u32> {
    let text = strip(text);
    (text.len() <= 3 && text.bytes().all(|c| c.is_ascii_digit()))
        .then(|| text.parse().ok())
        .flatten()
}

// Scope lowercase Latin m to this exact column label. It is not a global
// character replacement and never changes the emitted OCR text.
fn is_amount_heading(text: &str) -> bool {
    text.chars()
        .map(|ch| if ch == 'm' { 'м' } else { cyrillic_twin(ch) })
        .eq("сумма".chars())
}

pub(crate) fn printed_count(text: &str) -> Option<u32> {
    let mut words = text.split_whitespace();
    if words.next()? != "всего" || words.next()? != "наименований" {
        return None;
    }
    let digits = words.next()?.trim_end_matches([',', ':', '.']);
    ordinal(digits)
}

fn numeral_like(text: &str) -> bool {
    let text = strip(text);
    text.len() >= 2
        && text.starts_with(|ch: char| ch.is_ascii_digit())
        && text
            .chars()
            .all(|ch| ch.is_ascii_digit() || matches!(ch, ' ' | '\u{a0}' | '.' | ',' | '-'))
}

pub(crate) fn money(text: &str, allow_dash: bool) -> Option<i128> {
    decimal(text, 2, true, allow_dash)
}

pub(crate) fn quantity(text: &str) -> Option<i128> {
    decimal(text, 6, false, false)
}

/// Corroborate already read values; never derive a replacement from arithmetic.
pub(crate) fn row_amount_matches(count: i128, price: i128, amount: i128) -> bool {
    let consistent = || {
        if count <= 0 || price <= 0 || amount < 0 {
            return None;
        }
        let difference = count
            .checked_mul(price)?
            .checked_sub(amount.checked_mul(SCALE)?)?
            .checked_abs()?
            .checked_mul(2)?;
        Some(difference <= count.checked_add(2 * SCALE)?)
    };
    consistent().unwrap_or(false)
}

// Return a nonnegative scaled integer decimal. Arithmetic never produces a substitute reading.
fn decimal(text: &str, scale: u32, requires_fraction: bool, allow_dash: bool) -> Option<i128> {
    let text = strip(text);
    if text.len() > 27 {
        return None;
    }
    let mut parts = text.split(|ch| matches!(ch, '.' | ',') || (allow_dash && ch == '-'));
    let integer = parts.next()?;
    let fraction = parts.next();
    if parts.next().is_some() {
        return None;
    }
    let mut groups = integer.split([' ', '\u{a0}']);
    let first = groups.next()?;
    if first.is_empty() || !first.bytes().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let mut value = first.parse::<i128>().ok()?;
    for (index, group) in groups.enumerate() {
        if (index == 0 && first.len() > 3)
            || group.len() != 3
            || !group.bytes().all(|c| c.is_ascii_digit())
        {
            return None;
        }
        value = value.checked_mul(1000)?.checked_add(group.parse().ok()?)?;
    }
    let mut fractional = 0;
    if let Some(fraction) = fraction {
        let digits = fraction.len() as u32;
        if digits == 0
            || digits > scale
            || (requires_fraction && digits != scale)
            || !fraction.bytes().all(|c| c.is_ascii_digit())
        {
            return None;
        }
        fractional = fraction.parse::<i128>().ok()? * 10_i128.pow(scale - digits);
    } else if requires_fraction {
        return None;
    }
    // Keeps all products and sums below i128 even for malformed scan data.
    let scaled = value
        .checked_mul(10_i128.pow(scale))?
        .checked_add(fractional)?;
    (scaled <= 1_000_000_000_000_000_000).then_some(scaled)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reading(text: &str, alternate: bool) -> CellReading {
        CellReading {
            alternate,
            text: text.into(),
            confidence: 0.95,
        }
    }

    #[test]
    fn recognizes_mixed_script_only_for_the_exact_amount_heading() {
        assert!(is_amount_heading("сумма"));
        assert!(is_amount_heading("cymma"));
        assert!(is_amount_heading("cумma"));
        assert!(!is_amount_heading("сумма ндс"));
        assert!(!is_amount_heading("суммы"));
        assert!(!is_amount_heading("цена"));
    }

    #[test]
    fn requires_actual_matching_ordinal_readings() {
        let evidence = Evidence::Ordinal(1);
        assert!(confirmed(&evidence, &[reading("7", false), reading("7", true)]).is_none());
        assert!(confirmed(&evidence, &[reading("1", false), reading("1", false)]).is_none());
        assert!(confirmed(&evidence, &[reading("1", false), reading("1", true)]).is_some());
        assert!(
            confirmed(
                &evidence,
                &[
                    reading("1", false),
                    reading("1", true),
                    reading("7", false),
                    reading("7", true),
                ],
            )
            .is_none()
        );
    }

    #[test]
    fn split_evidence_requires_exact_text_from_both_recognizers() {
        let matches = |text: &str| text.trim().eq("шт");
        assert!(confirming_score(&[reading("шт", false), reading("шг", true)], matches).is_none());
        assert!(confirming_score(&[reading("шт", false), reading("шт", false)], matches).is_none());
        assert!(confirming_score(&[reading("шт", false), reading("шт", true)], matches).is_some());
    }

    #[test]
    fn unit_retry_requires_an_isolated_alias_and_unambiguous_dual_reads() {
        assert_eq!(mixed_unit("шT"), Some("шт"));
        assert_eq!(mixed_unit("4 шT"), None);
        assert_eq!(mixed_unit("шт"), None);
        assert!(ruled_unit_score(&[reading("шт", false), reading("шг", true)], "шт").is_none());
        assert!(ruled_unit_score(&[reading("шт", false), reading("шт", true)], "шт").is_some());
        assert!(
            ruled_unit_score(
                &[
                    reading("шт", false),
                    reading("шт", true),
                    reading("экз", false),
                    reading("экз", true),
                ],
                "шт"
            )
            .is_none()
        );
    }

    #[test]
    fn clears_warning_only_after_the_last_low_confidence_region_is_corrected() {
        let mut page = OcrPage {
            page_number: 1,
            width: 30,
            height: 30,
            text: String::new(),
            lines: vec![OcrLine {
                text: "1".into(),
                confidence: 0.45,
                quad: [[1.0, 1.0], [7.0, 1.0], [7.0, 9.0], [1.0, 9.0]],
            }],
            warnings: vec!["orientation_uncertain".into(), "low_confidence_text".into()],
        };
        refresh_repaired_page(&mut page);
        assert_eq!(
            page.warnings,
            ["orientation_uncertain", "low_confidence_text"]
        );
        page.lines[0].confidence = 0.95;
        refresh_repaired_page(&mut page);
        assert_eq!(page.warnings, ["orientation_uncertain"]);
        assert_eq!(page.text, "1");
    }

    #[test]
    fn corroborates_the_printed_gross_and_abstains_on_competing_amounts() {
        let evidence = Evidence::PrintedGross(12000);
        assert!(
            confirmed(
                &evidence,
                &[reading("120,00", false), reading("120.00", true)]
            )
            .is_some()
        );
        assert!(
            confirmed(
                &evidence,
                &[reading("120,00", false), reading("120.01", true)]
            )
            .is_none()
        );
        assert!(
            confirmed(
                &evidence,
                &[
                    reading("120,00", false),
                    reading("120.00", true),
                    reading("120,01", false),
                    reading("120.01", true),
                ]
            )
            .is_none()
        );
    }

    #[test]
    fn new_row_corroboration_rejects_overflow_and_nonpositive_inputs() {
        assert!(row_amount_matches(2 * SCALE, 1000, 2000));
        assert!(!row_amount_matches(i128::MAX, 2, 1));
        assert!(!row_amount_matches(1, 1, i128::MAX));
        assert!(!row_amount_matches(0, 1000, 0));
        assert!(!row_amount_matches(SCALE, 0, 0));
        assert!(!row_amount_matches(SCALE, 1000, -1000));
    }

    #[test]
    fn independently_validates_literal_amount_with_decimal_arithmetic() {
        let evidence = Evidence::Amount {
            quantity: 3 * SCALE,
            price: 172,
            subtotal: 1016,
            other_total: 500,
        };
        assert!(confirmed(&evidence, &[reading("5,16", false), reading("5.16", true)]).is_some());
        assert!(confirmed(&evidence, &[reading("516", false), reading("516", true)]).is_none());
        assert!(
            confirmed(
                &evidence,
                &[reading("5,160", false), reading("5,160", true)]
            )
            .is_none()
        );
        assert!(confirmed(&evidence, &[reading("5,17", false), reading("5.17", true)]).is_some());
        assert!(confirmed(&evidence, &[reading("5,18", false), reading("5.18", true)]).is_none());
    }
}
