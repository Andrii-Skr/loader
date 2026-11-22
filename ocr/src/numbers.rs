/// Keep signs, decimal punctuation, date separators and percentages when
/// comparing two readings. Whitespace inside thousands and decimal style are normalized.
pub(crate) fn printed_numbers(text: &str) -> Vec<String> {
    let chars: Vec<_> = text.chars().collect();
    let mut numbers = Vec::new();
    let mut position = 0;
    while let Some(&first) = chars.get(position) {
        let signed = matches!(first, '+' | '-' | '−') && is_digit(chars.get(position + 1));
        if !first.is_ascii_digit() && !signed {
            position += 1;
            continue;
        }
        let mut number = String::new();
        if signed {
            number.push(if first == '−' { '-' } else { first });
            position += 1;
        }
        take_digits(&chars, &mut position, &mut number);
        while let Some(&separator) = chars.get(position) {
            if matches!(separator, ' ' | '\u{a0}' | '\u{202f}')
                && chars.get(position + 1..position + 4).is_some_and(|group| {
                    group.iter().all(char::is_ascii_digit) && !is_digit(chars.get(position + 4))
                })
            {
                position += 1;
                take_digits(&chars, &mut position, &mut number);
            } else {
                break;
            }
        }
        while let Some(&separator) = chars.get(position) {
            if !matches!(separator, '.' | ',' | '/' | '-') || !is_digit(chars.get(position + 1)) {
                break;
            }
            number.push(if separator == ',' { '.' } else { separator });
            position += 1;
            take_digits(&chars, &mut position, &mut number);
        }
        if chars.get(position) == Some(&'%') {
            number.push('%');
            position += 1;
        } else if matches!(chars.get(position), Some(' ' | '\u{a0}'))
            && chars.get(position + 1) == Some(&'%')
        {
            number.push('%');
            position += 2;
        }
        numbers.push(number);
    }
    numbers
}

fn is_digit(value: Option<&char>) -> bool {
    value.is_some_and(char::is_ascii_digit)
}

fn take_digits(chars: &[char], position: &mut usize, number: &mut String) {
    while let Some(&ch) = chars.get(*position).filter(|ch| ch.is_ascii_digit()) {
        number.push(ch);
        *position += 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_amount_semantics_and_ignores_unrelated_punctuation() {
        assert_eq!(
            printed_numbers("Итого: -1 234,56; НДС 20 %; дата 01.02.2026."),
            ["-1234.56", "20%", "01.02.2026"]
        );
        assert_eq!(printed_numbers("Счет 2, 20261-12"), ["2", "20261-12"]);
        assert_ne!(printed_numbers("-32,0"), printed_numbers("32,0"));
        assert_eq!(printed_numbers("−32,0"), printed_numbers("-32.0"));
        assert_ne!(printed_numbers("1,20"), printed_numbers("120"));
    }
}
