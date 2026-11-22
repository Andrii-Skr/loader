use super::{Cell, Evidence, OcrPage, Retry, crop_bounds, decimal, money, only, page_cells, strip};

fn amount(cell: Cell<'_>) -> Option<i128> {
    money(&cell.line.text, false)
}

fn integer(text: &str) -> Option<i128> {
    decimal(text, 0, false, false).filter(|&value| value > 0)
}

fn copies(text: &str) -> Option<i128> {
    let (runs, copies) = strip(text).split_once(['X', 'x', 'Х', 'х', '×'])?;
    integer(runs)?.checked_mul(integer(copies)?)
}

pub(super) fn plan_gross_retry(page: &OcrPage) -> Option<Retry> {
    let cells = page_cells(page);
    let labels = page
        .lines
        .iter()
        .map(|line| strip(&line.text).to_lowercase().replace('ё', "е"))
        .collect::<Vec<_>>();
    let label = |cell: Cell<'_>| labels[cell.index].as_str();
    let title = only(
        cells
            .iter()
            .copied()
            .filter(|&cell| label(cell).starts_with("предварительный счет")),
    )?;
    let description = only(
        cells
            .iter()
            .copied()
            .filter(|&cell| cell.y > title.y && label(cell).starts_with("наименование")),
    )?;
    let height = description.height();
    let header_band = |cell: Cell<'_>| (cell.y - description.y).abs() <= height * 1.4;
    let gross_header =
        only(cells.iter().copied().filter(|&cell| {
            cell.x > description.x && header_band(cell) && label(cell) == "всего"
        }))?;
    let print_run = cells.iter().copied().any(|cell| {
        cell.x > description.x
            && cell.x < gross_header.x
            && header_band(cell)
            && label(cell).contains("тираж")
    });
    if !print_run {
        return None;
    }
    let footer = only(cells.iter().copied().filter(|&cell| {
        cell.y > description.y + 2.0 * height && label(cell).starts_with("всего к оплате:")
    }))?;
    let mut totals = cells
        .iter()
        .copied()
        .filter_map(|cell| {
            (cell.x > footer.x1 && (cell.y - footer.y).abs() <= 0.85 * height)
                .then(|| amount(cell).map(|value| (cell, value)))
                .flatten()
        })
        .collect::<Vec<_>>();
    totals.sort_by(|(a, _), (b, _)| a.x.total_cmp(&b.x));
    let [(base, subtotal), (vat, tax), (gross, expected)] = totals.as_slice() else {
        return None;
    };
    if subtotal + tax != *expected
        || gross.x <= gross_header.x0
        || (gross.x - gross_header.x).abs() > gross_header.width()
    {
        return None;
    }

    // One physical order only. Require the order code, description, run and
    // quantity before matching its own amount cells to the printed footer.
    let scope =
        |cell: Cell<'_>| cell.y > description.y + 0.9 * height && cell.y < footer.y - 0.8 * height;
    let order = only(cells.iter().copied().filter(|&cell| {
        let text = strip(&cell.line.text);
        scope(cell)
            && cell.x < description.x0
            && (5..=8).contains(&text.len())
            && text.bytes().all(|ch| ch.is_ascii_digit())
    }))?;
    let row = |cell: Cell<'_>| (cell.y - order.y).abs() <= 0.7 * height;
    let (run_cell, count) = only(cells.iter().copied().filter_map(|cell| {
        (row(cell) && cell.x > description.x && cell.x < base.x0)
            .then(|| copies(&cell.line.text).map(|value| (cell, value)))
            .flatten()
    }))?;
    let same_count = only(cells.iter().copied().filter(|&cell| {
        row(cell)
            && cell.x > run_cell.x
            && cell.x < base.x0
            && integer(&cell.line.text) == Some(count)
    }))?;
    if !cells.iter().copied().any(|cell| {
        row(cell)
            && cell.x0 > order.x1
            && cell.x1 < run_cell.x
            && cell
                .line
                .text
                .chars()
                .filter(|ch| ch.is_alphabetic())
                .take(4)
                .count()
                == 4
    }) {
        return None;
    }

    let base_right = (base.x + vat.x) / 2.0;
    let vat_right = (vat.x + gross.x) / 2.0;
    let cell_in_column = |left, right| {
        only(
            cells
                .iter()
                .copied()
                .filter(|&cell| row(cell) && cell.x > left && cell.x < right),
        )
    };
    let row_base = cell_in_column((same_count.x + base.x) / 2.0, base_right)?;
    let row_vat = cell_in_column(base_right, vat_right)?;
    let row_gross = cell_in_column(vat_right, gross.x1 + gross.width() * 0.35)?;
    if amount(row_base) != Some(*subtotal)
        || amount(row_vat) != Some(*tax)
        || amount(row_gross).is_some()
        || integer(&row_gross.line.text).is_none()
    {
        return None;
    }

    let bounds = crop_bounds(
        page,
        [
            row_gross.x0 - 1.0,
            row_gross.y0 - 1.0,
            row_gross.x1 + 1.0,
            row_gross.y1 + 1.0,
        ],
    )?;
    Some(Retry {
        bounds,
        existing: Some(row_gross.index),
        before: row_gross.index,
        evidence: Evidence::PrintedGross(*expected),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::OcrLine;

    fn page() -> OcrPage {
        let cell = |text: &str, x: f32, y: f32, width: f32| OcrLine {
            text: text.into(),
            confidence: 0.95,
            quad: [[x, y], [x + width, y], [x + width, y + 20.0], [x, y + 20.0]],
        };
        OcrPage {
            page_number: 1,
            width: 1200,
            height: 1500,
            text: String::new(),
            warnings: Vec::new(),
            lines: vec![
                cell("Предварительный счет № ТЕСТ", 20.0, 45.0, 230.0),
                cell("Наименование заказа", 110.0, 100.0, 175.0),
                cell("Тираж", 385.0, 100.0, 75.0),
                cell("Всего", 900.0, 100.0, 85.0),
                cell("12345", 25.0, 145.0, 65.0),
                cell("Пробный выпуск", 118.0, 145.0, 172.0),
                cell("40x2", 385.0, 145.0, 57.0),
                cell("80", 480.0, 145.0, 40.0),
                cell("100,00", 610.0, 145.0, 80.0),
                cell("20,00", 740.0, 145.0, 65.0),
                cell("12000", 910.0, 145.0, 62.0),
                cell("Всего к оплате:", 365.0, 185.0, 175.0),
                cell("100,00", 610.0, 185.0, 80.0),
                cell("20,00", 740.0, 185.0, 65.0),
                cell("120,00", 910.0, 185.0, 77.0),
            ],
        }
    }

    #[test]
    fn plans_only_the_missing_gross_separator_of_a_reconciled_order() {
        let retry = plan_gross_retry(&page()).expect("localized gross reread");
        assert_eq!(retry.existing, Some(10));
        assert!(matches!(retry.evidence, Evidence::PrintedGross(12000)));
        assert_eq!(retry.bounds, [909, 144, 973, 166]);
    }

    #[test]
    fn abstains_on_a_valid_gross_or_conflicting_printed_order() {
        for (index, conflicting) in [
            (10, "120,01"),
            (8, "100,01"),
            (7, "81"),
            (14, "120,01"),
            (3, "Стоимость"),
        ] {
            let mut document = page();
            document.lines[index].text = conflicting.into();
            assert!(plan_gross_retry(&document).is_none(), "{index}");
        }
        let mut second_order = page();
        second_order.lines.push(OcrLine {
            text: "12346".into(),
            confidence: second_order.lines[4].confidence,
            quad: second_order.lines[4].quad,
        });
        assert!(plan_gross_retry(&second_order).is_none());
    }
}
