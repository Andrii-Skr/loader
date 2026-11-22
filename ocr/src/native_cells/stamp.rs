use image::{Rgb, RgbImage};

use crate::{
    OcrLine, OcrPage,
    model::Models,
    native_crop::{read_ink_cell, solid_rules},
};

use super::{
    Cell, is_amount_heading,
    joined::{joined_parts, same_row},
    money, only, page_cells, printed_count, quantity, refresh_repaired_page, row_amount_matches,
    strip,
};

struct PriceCell<'a> {
    bounds: [u32; 4],
    next: Cell<'a>,
}

struct PriceColumn<'a> {
    heading: PriceCell<'a>,
    price: PriceCell<'a>,
    count: i128,
    amount: i128,
}

pub(crate) fn recover_price_behind_stamp(
    models: &mut Models,
    source: &RgbImage,
    page: &mut OcrPage,
) {
    let Some(column) = locate_stamp_price(source, page) else {
        return;
    };
    let Some(heading) = confirmed_read(models, source, &column.heading, 0.80, |text| {
        text.to_lowercase() == "цена"
    }) else {
        return;
    };
    let Some(price) = confirmed_read(models, source, &column.price, 0.95, |text| {
        money(text, false)
            .is_some_and(|price| row_amount_matches(column.count, price, column.amount))
    }) else {
        return;
    };
    page.lines.insert(price.0, price.1);
    page.lines.insert(heading.0, heading.1);
    refresh_repaired_page(page);
}

fn locate_stamp_price<'a>(source: &RgbImage, page: &'a OcrPage) -> Option<PriceColumn<'a>> {
    let printed = only(
        page.lines
            .iter()
            .filter_map(|line| printed_count(&strip(&line.text).to_lowercase())),
    )?;
    if printed != 1 {
        return None;
    }
    let cells = page_cells(page);
    let headings = cells
        .iter()
        .copied()
        .map(|cell| (cell, strip(&cell.line.text).to_lowercase()))
        .collect::<Vec<_>>();
    let qty = only(headings.iter().filter_map(|(cell, text)| {
        matches!(
            text.replace(' ', "").as_str(),
            "кол-воед." | "количествоед."
        )
        .then_some(*cell)
    }))?;
    let amount_header = only(headings.iter().filter_map(|(cell, text)| {
        (is_amount_heading(text) && same_row(*cell, qty) && cell.x0 > qty.x1).then_some(*cell)
    }))?;
    let _description = only(headings.iter().filter_map(|(cell, text)| {
        (text.starts_with("товары") && same_row(*cell, qty) && cell.x1 < qty.x0).then_some(*cell)
    }))?;
    let footer = only(headings.iter().filter_map(|(cell, text)| {
        (text == "итого:" && cell.y > amount_header.y + amount_header.height()).then_some(*cell)
    }))?;
    let read_amount = |cell: Cell<'a>| {
        (cell.x >= amount_header.x && cell.line.confidence >= 0.80)
            .then(|| money(&cell.line.text, false))?
    };
    let subtotal = only(cells.iter().copied().filter_map(|cell| {
        if !same_row(cell, footer) {
            return None;
        }
        read_amount(cell)
    }))?;
    let (amount_cell, amount) = only(cells.iter().copied().filter_map(|cell| {
        let in_table = cell.y > amount_header.y + 0.5 * amount_header.height()
            && cell.y < footer.y - 0.5 * footer.height();
        in_table.then(|| read_amount(cell).map(|amount| (cell, amount)))?
    }))?;
    if amount <= 0 || amount != subtotal || amount_cell.index <= amount_header.index {
        return None;
    }
    let count = only(cells.iter().copied().filter_map(|cell| {
        if !same_row(cell, amount_cell) || !(qty.x0..qty.x1).contains(&cell.x) {
            return None;
        }
        let text = strip(&cell.line.text);
        quantity(text).or_else(|| quantity(joined_parts(text)?.0))
    }))?;
    if count <= 0 {
        return None;
    }
    let header_height = amount_header.height();
    let left = qty.x1.ceil() as u32;
    let right = amount_header.x0.floor() as u32;
    let top = (amount_header.y - 0.35 * header_height).round() as u32;
    let bottom = (amount_cell.y + 0.35 * amount_cell.height()).round() as u32;
    let vertical = solid_rules(source, false, left, right, top, bottom);
    let [(_, left), (right, _)] = vertical.as_slice() else {
        return None;
    };
    let (left, right) = (left + 2, right.saturating_sub(2));
    if !(35..=450).contains(&right.saturating_sub(left)) {
        return None;
    }
    let horizontals = solid_rules(
        source,
        true,
        (amount_header.y0 - header_height * 0.35).floor() as u32,
        footer.y0.ceil() as u32,
        left,
        right,
    );
    let [(_, header_top), (header_bottom, row_top), (row_bottom, _)] = horizontals.as_slice()
    else {
        return None;
    };
    let cell = |top: u32, bottom: u32, next: Cell<'a>| {
        if !(12..=100).contains(&bottom.saturating_sub(top))
            || next.y < f64::from(top)
            || next.y > f64::from(bottom)
            || cells.iter().any(|cell| {
                (f64::from(left)..f64::from(right)).contains(&cell.x)
                    && (f64::from(top)..f64::from(bottom)).contains(&cell.y)
            })
            || !has_blue_ink(source, [left, top, right, bottom])
        {
            return None;
        }
        Some(PriceCell {
            bounds: [left, top, right, bottom],
            next,
        })
    };
    Some(PriceColumn {
        heading: cell(
            header_top + 3,
            header_bottom.saturating_sub(2),
            amount_header,
        )?,
        price: cell(row_top + 3, row_bottom.saturating_sub(2), amount_cell)?,
        count,
        amount,
    })
}

fn blue_ink(pixel: Rgb<u8>) -> u8 {
    let [red, _, blue] = pixel.0;
    blue.saturating_sub(red)
}

fn has_blue_ink(source: &RgbImage, [left, top, right, bottom]: [u32; 4]) -> bool {
    let marked = (top..bottom)
        .flat_map(|y| (left..right).map(move |x| (x, y)))
        .filter(|&(x, y)| blue_ink(*source.get_pixel(x, y)) >= 10)
        .count();
    marked * 100 >= ((right - left) * (bottom - top)) as usize * 2
}

fn confirmed_read(
    models: &mut Models,
    source: &RgbImage,
    cell: &PriceCell<'_>,
    minimum: f32,
    accept: impl Fn(&str) -> bool,
) -> Option<(usize, OcrLine)> {
    let [left, top, right, bottom] = cell.bounds;
    let mut reads = Vec::new();
    for suppress_blue in [false, true] {
        let crop = RgbImage::from_fn(right - left, bottom - top, |x, y| {
            let pixel = *source.get_pixel(left + x, top + y);
            let brightest = pixel.0.into_iter().max().expect("three RGB channels");
            let blue = blue_ink(pixel);
            let gray = if suppress_blue && blue >= 10 {
                brightest.saturating_add(blue.saturating_mul(2))
            } else {
                brightest
            };
            Rgb([gray; 3])
        });
        let mut readings = read_ink_cell(models, &crop, [0, 0, right - left, bottom - top]).ok()?;
        if readings.len() != 2 {
            return None;
        }
        reads.append(&mut readings);
    }
    let text = reads.first()?.text.trim();
    if !accept(text)
        || reads
            .iter()
            .any(|read| read.confidence < minimum || read.text.trim() != text)
    {
        return None;
    }
    let (x0, x1) = (left as f32, right as f32);
    let (y0, y1) = (cell.next.y0 as f32, cell.next.y1 as f32);
    Some((
        cell.next.index,
        OcrLine {
            text: text.to_owned(),
            confidence: reads.iter().map(|read| read.confidence).fold(1.0, f32::min),
            quad: [[x0, y0], [x1, y0], [x1, y1], [x0, y1]],
        },
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plans_only_two_empty_cells_in_a_ruled_single_row_price_column() {
        let mut source = RgbImage::from_pixel(640, 370, Rgb([255; 3]));
        for x in [345, 430] {
            for y in 64..165 {
                source.put_pixel(x, y, Rgb([0; 3]));
            }
        }
        for y in [64, 115, 164] {
            for x in 345..431 {
                source.put_pixel(x, y, Rgb([0; 3]));
            }
        }
        for top in [78, 131] {
            for y in top..top + 10 {
                for x in 380..407 {
                    source.put_pixel(x, y, Rgb([150, 181, 210]));
                }
            }
        }
        let line = |text: &str, x: f32, y: f32, width: f32| OcrLine {
            text: text.into(),
            confidence: 0.98,
            quad: [[x, y], [x + width, y], [x + width, y + 34.], [x, y + 34.]],
        };
        let mut page = OcrPage {
            page_number: 1,
            width: source.width(),
            height: source.height(),
            text: String::new(),
            warnings: vec![],
            lines: vec![
                line("Товары", 53., 58., 95.),
                line("Кол-воЕд.", 220., 58., 105.),
                line("Сумма", 450., 58., 80.),
                line("1шт", 277., 123., 45.),
                line("74,00", 478., 123., 65.),
                line("Итого:", 353., 200., 70.),
                line("74,00", 478., 200., 65.),
                line("Всего наименований 1", 25., 270., 260.),
            ],
        };
        let plan = locate_stamp_price(&source, &page).unwrap();
        assert_eq!(plan.heading.bounds, [347, 67, 428, 113]);
        assert_eq!(plan.price.bounds, [347, 118, 428, 162]);
        assert_eq!((plan.heading.next.index, plan.price.next.index), (2, 4));
        page.lines.push(line("75,00", 367., 125., 57.));
        assert!(locate_stamp_price(&source, &page).is_none());
        page.lines.pop();

        for y in 131..141 {
            for x in 380..407 {
                source.put_pixel(x, y, Rgb([152; 3]));
            }
        }
        assert!(locate_stamp_price(&source, &page).is_none());
    }
}
