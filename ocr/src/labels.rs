/// Restore visually equivalent Cyrillic glyphs in printed invoice vocabulary.
/// Mixed-script evidence is required, and values and arbitrary words are kept verbatim.
pub(crate) fn normalize_invoice_terms(text: &str) -> Option<String> {
    let mut corrected = String::new();
    let mut start = 0;
    let mut copied = 0;
    for segment in text.split_inclusive(|ch| !term_character(ch)) {
        let term = segment.trim_end_matches(|ch| !term_character(ch));
        if term.chars().any(|ch| matches!(ch, 'А'..='я' | 'Ё' | 'ё'))
            && term.chars().any(|ch| ch.is_ascii_alphabetic())
        {
            let restored: String = term.chars().map(cyrillic_twin).collect();
            if restored != term && is_invoice_term(&restored.to_lowercase()) {
                corrected.push_str(&text[copied..start]);
                corrected.push_str(&restored);
                copied = start + term.len();
            }
        }
        start += segment.len();
    }
    (copied > 0).then(|| {
        corrected.push_str(&text[copied..]);
        corrected
    })
}

fn term_character(ch: char) -> bool {
    matches!(ch, 'A'..='Z' | 'a'..='z' | 'А'..='я' | 'Ё' | 'ё' | '-')
}

pub(crate) fn cyrillic_twin(ch: char) -> char {
    match ch {
        'A' => 'А',
        'B' => 'В',
        'C' => 'С',
        'E' => 'Е',
        'H' => 'Н',
        'K' => 'К',
        'M' => 'М',
        'O' => 'О',
        'P' => 'Р',
        'T' => 'Т',
        'X' => 'Х',
        'Y' => 'У',
        'a' => 'а',
        'c' => 'с',
        'e' => 'е',
        'k' => 'к',
        'o' => 'о',
        'p' => 'р',
        'x' => 'х',
        'y' => 'у',
        _ => ch,
    }
}

pub(crate) fn is_invoice_term(term: &str) -> bool {
    matches!(
        term,
        "счет"
            | "счёт"
            | "предварительный"
            | "дата"
            | "покупатель"
            | "поставщик"
            | "продавец"
            | "продавца"
            | "покупателя"
            | "плательщик"
            | "товары"
            | "услуги"
            | "количество"
            | "цена"
            | "сумма"
            | "итого"
            | "всего"
            | "оплата"
            | "оплате"
            | "ндс"
            | "кол-во"
            | "ед"
            | "руб"
            | "основание"
            | "предмет"
            | "счета"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_only_mixed_script_invoice_terms() {
        assert_eq!(
            normalize_invoice_terms("Cчет № 123; Всeго к oплате: 1 000,00 HДC; ABC"),
            Some("Счет № 123; Всего к оплате: 1 000,00 НДС; ABC".into())
        );
        assert!(normalize_invoice_terms("Итого 123,45; QWЕRTY; ABC; Cчeтчик").is_none());
    }
}
