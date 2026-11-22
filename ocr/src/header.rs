/// Normalize Cyrillic/Latin glyph twins only in an evidenced Russian INN label.
/// A checksum validates the observed digit run. It never supplies or changes a digit.
pub(crate) fn normalize_inn_label(text: &str) -> Option<String> {
    let mut corrected = String::new();
    let mut copied = 0;
    for (start, first) in text.char_indices() {
        if !matches!(first, 'И' | 'и')
            || text[..start]
                .chars()
                .next_back()
                .is_some_and(char::is_alphanumeric)
        {
            continue;
        }
        let mut chars = text[start + first.len_utf8()..].chars();
        let (Some(second @ ('Н' | 'н' | 'H')), Some(third @ ('Н' | 'н' | 'H'))) =
            (chars.next(), chars.next())
        else {
            continue;
        };
        if second != 'H' && third != 'H' {
            continue;
        }
        let end = text.len() - chars.as_str().len();
        if !printed_inn_after_label(chars.as_str()) {
            continue;
        }
        corrected.push_str(&text[copied..start]);
        corrected.push_str("ИНН");
        copied = end;
    }
    (copied != 0).then(|| {
        corrected.push_str(&text[copied..]);
        corrected
    })
}

fn printed_inn_after_label(tail: &str) -> bool {
    let tail = tail.trim_start();
    let tail = match tail.strip_prefix('/') {
        Some(paired) => {
            let paired = paired.trim_start();
            let Some(after_kpp) = paired
                .strip_prefix("КПП")
                .or_else(|| paired.strip_prefix("KПП"))
            else {
                return false;
            };
            after_kpp
        }
        None => tail,
    };
    let tail = tail.trim_start();
    let tail = tail.strip_prefix([':', '：']).unwrap_or(tail).trim_start();
    let count = tail.bytes().take_while(u8::is_ascii_digit).count();
    let (digits, after) = tail.split_at(count);
    !after.starts_with(char::is_alphanumeric) && valid_inn(digits)
}

pub(crate) fn valid_inn(digits: &str) -> bool {
    if !matches!(digits.len(), 10 | 12)
        || !digits.bytes().all(|digit| digit.is_ascii_digit())
        || digits.bytes().all(|digit| digit == b'0')
    {
        return false;
    }
    let check = |weights: &[u32]| {
        digits
            .bytes()
            .zip(weights)
            .map(|(digit, weight)| u32::from(digit - b'0') * weight)
            .sum::<u32>()
            % 11
            % 10
    };
    let digit = |index: usize| u32::from(digits.as_bytes()[index] - b'0');
    match digits.len() {
        10 => digit(9) == check(&[2, 4, 10, 3, 5, 9, 4, 6, 8]),
        12 => {
            digit(10) == check(&[7, 2, 4, 10, 3, 5, 9, 4, 6, 8])
                && digit(11) == check(&[3, 7, 2, 4, 10, 3, 5, 9, 4, 6, 8])
        }
        _ => unreachable!("validated INN digit count"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restores_only_the_label_beside_a_literal_checksummed_id() {
        assert_eq!(
            normalize_inn_label("ИHH 1234567894; ИHН/КПП: 123456789047/123456789"),
            Some("ИНН 1234567894; ИНН/КПП: 123456789047/123456789".into())
        );
        assert_eq!(normalize_inn_label("ИHН 1234567890"), None);
        assert_eq!(normalize_inn_label("ИHН 12345678940"), None);
        assert_eq!(normalize_inn_label("ИHН 0000000000"), None);
        assert_eq!(normalize_inn_label("ПРИHН 1234567894"), None);
        assert_eq!(normalize_inn_label("ИНН 1234567894"), None);
        assert_eq!(normalize_inn_label("MHH 1234567894"), None);
    }
}

pub(crate) fn suspicious_compact_label(text: &str) -> Option<&str> {
    let (label, digits) = compact_label(text)?;
    (matches!(label[0], 'M' | 'М')
        && label[1..].iter().all(|letter| matches!(letter, 'H' | 'Н'))
        && label[1..].contains(&'H'))
    .then_some(digits)
}

pub(crate) fn independently_read_label(text: &str, expected_digits: &str) -> bool {
    compact_label(text).is_some_and(|(label, digits)| {
        label[0] == 'И'
            && label[1..].iter().all(|letter| matches!(letter, 'H' | 'Н'))
            && digits == expected_digits
    })
}

fn compact_label(text: &str) -> Option<([char; 3], &str)> {
    let mut chars = text.chars();
    let label = [chars.next()?, chars.next()?, chars.next()?];
    let remainder = chars.as_str();
    if !remainder.starts_with(char::is_whitespace) {
        return None;
    }
    let digits = remainder.trim();
    valid_inn(digits).then_some((label, digits))
}

pub(crate) fn recover_compact_label(text: &str) -> String {
    let end = text
        .char_indices()
        .nth(3)
        .map_or(text.len(), |(index, _)| index);
    format!("ИНН{}", &text[end..])
}

#[cfg(test)]
mod retry_tests {
    use super::*;

    #[test]
    fn corroborates_only_the_same_complete_valid_number() {
        let ambiguous = "MHH 1234567894";
        let digits = suspicious_compact_label(ambiguous).unwrap();
        assert!(independently_read_label("ИHН 1234567894", digits));
        assert!(!independently_read_label("МНН 1234567894", digits));
        assert!(!independently_read_label("ИНН 123456789047", digits));
        assert!(suspicious_compact_label("МНН 1234567894").is_none());
        assert_eq!(recover_compact_label(ambiguous), "ИНН 1234567894");
    }
}
