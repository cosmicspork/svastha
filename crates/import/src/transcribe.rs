//! Reading a page with a vision model: the prompts, and turning the reply into
//! numbered lines.
//!
//! The model only transcribes. Coding stays the separate second step in
//! [`crate::extract`], over lines the owner has checked, under the same
//! source-line guard. What this module adds to that guard is the unread mark: a
//! line holding one is withheld from coding ([`codable`]), because `[can't read]
//! 5 mg` is a dose of nobody knows what.

/// How a part of a line that could not be read is written, in the review screen
/// and in the saved transcript.
pub const UNREAD: &str = "[can't read]";

/// System instruction for transcribing one page image.
pub const SYSTEM_PROMPT: &str = "\
You transcribe one page of a handwritten or printed medical document. Copy what \
is written, exactly as it is written. Do not interpret, translate, correct, \
complete, expand abbreviations, summarize or explain. A wrong word or number on \
a medical page is dangerous, so never guess: mark what you cannot read.";

/// User instruction for the page. Sent with the image and nothing else.
pub const USER_PROMPT: &str = "\
Transcribe this page. Write one line for each line on the page, top to bottom, \
and number each one in square brackets:
[1] first line
[2] second line
Keep a table row on one line, with its cells in order from left to right.
Write [illegible] in place of any word, name or number you cannot read with \
certainty. Do not write your best guess, beside it or instead of it.
If nothing on the page can be read, answer with the single line: [1] [illegible]
Answer with the numbered lines only.";

/// Words models use, inside brackets, for a part they could not read.
const MARK_WORDS: &[&str] = &[
    "illegible",
    "unreadable",
    "unclear",
    "indecipherable",
    "undecipherable",
    "not legible",
    "can't read",
    "cannot read",
    "can not read",
];

/// Parse a model's reply into the page's lines, with every unread mark in the
/// one form [`UNREAD`].
///
/// `None` when no line is numbered: the reply is an apology or a description,
/// not a transcript. Once it is a transcript nothing in it is dropped, numbered
/// or not. The owner checks these lines against the page, and a line missing
/// from that screen is one they cannot know to look for.
pub fn parse(answer: &str) -> Option<Vec<String>> {
    let mut numbered = false;
    let mut lines = Vec::new();
    for raw in answer.lines() {
        let raw = raw.trim();
        if raw.starts_with("```") {
            continue;
        }
        let text = match strip_number(raw) {
            Some(text) => {
                numbered = true;
                text
            }
            None => raw,
        };
        lines.push(text.to_string());
    }
    numbered.then(|| clean(&lines))
}

/// Strip a leading `[12]`. Only the bracketed form the prompt asks for counts:
/// reading a bare `500 mg` as line 500 would eat the dose.
fn strip_number(line: &str) -> Option<&str> {
    let (number, text) = line.strip_prefix('[')?.split_once(']')?;
    (!number.is_empty() && number.bytes().all(|b| b.is_ascii_digit())).then(|| text.trim())
}

/// Lines as they are saved: one row each, blanks gone, whitespace collapsed and
/// unread marks in one form. Runs over the model's reply and again over what the
/// owner typed, where a phone keyboard may have curled the mark's apostrophe.
pub fn clean(lines: &[String]) -> Vec<String> {
    lines
        .iter()
        .flat_map(|line| line.lines())
        .map(|line| {
            normalize_marks(line)
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
        })
        .filter(|line| !line.is_empty())
        .collect()
}

/// Whether part of this line could not be read.
pub fn is_unread(line: &str) -> bool {
    normalize_marks(line).contains(UNREAD)
}

/// The lines as coding may see them: an unread line becomes empty.
///
/// Emptied rather than removed, so the numbers still match the transcript. The
/// numbered rendering skips an empty line, and a finding that cites one fails
/// [`crate::extract::parse_lines`], which can find nothing on it.
pub fn codable(lines: &[String]) -> Vec<String> {
    lines
        .iter()
        .map(|line| {
            if is_unread(line) {
                String::new()
            } else {
                line.clone()
            }
        })
        .collect()
}

/// The transcript as the coding prompt carries it, numbered for a finding to
/// cite. Unread lines are left out and the others keep their numbers.
///
/// There is no column view here, as there is for a recognized page: a transcript
/// has one string per line and no positions to lay out.
pub fn render(lines: &[String]) -> String {
    let numbered: Vec<String> = codable(lines)
        .iter()
        .enumerate()
        .filter(|(_, line)| !line.is_empty())
        .map(|(i, line)| format!("[{}] {line}", i + 1))
        .collect();
    format!(
        "The page, one numbered line per row — cite these numbers:\n{}",
        numbered.join("\n")
    )
}

/// Rewrite every way a model marks an unread part as [`UNREAD`]. A guess written
/// inside the mark (`[illegible: Amlodipine?]`) goes with it.
fn normalize_marks(line: &str) -> String {
    let mut out = String::new();
    let mut rest = line;
    while let Some(c) = rest.chars().next() {
        if let Some(len) = mark_len(rest) {
            out.push_str(UNREAD);
            rest = &rest[len..];
        } else {
            out.push(c);
            rest = &rest[c.len_utf8()..];
        }
    }
    out
}

/// The byte length of the unread mark `text` starts with, if it starts with one.
fn mark_len(text: &str) -> Option<usize> {
    // A bare run of question marks. One alone is punctuation.
    let run = text.len() - text.trim_start_matches('?').len();
    if run >= 2 {
        return Some(run);
    }

    let open = text.chars().next()?;
    let close = match open {
        '[' => ']',
        '<' => '>',
        '{' => '}',
        '(' => ')',
        _ => return None,
    };
    // An unclosed mark runs to the end of the line: what follows it may be the
    // guess it was meant to replace.
    let (inner, len) = match text[1..].find(close) {
        Some(end) => (&text[1..1 + end], end + 2),
        None => (&text[1..], text.len()),
    };
    let inner = inner.trim().replace('\u{2019}', "'").to_lowercase();
    let is_mark = if open == '(' {
        // Parentheses are ordinary prose, so only a mark with nothing else in it.
        MARK_WORDS.contains(&inner.as_str())
    } else {
        MARK_WORDS.iter().any(|word| inner.starts_with(word))
    };
    let questions = !inner.is_empty() && inner.chars().all(|c| c == '?');
    (is_mark || questions).then_some(len)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::extract::parse_lines;

    fn owned(lines: &[&str]) -> Vec<String> {
        lines.iter().map(|l| l.to_string()).collect()
    }

    #[test]
    fn a_numbered_reply_becomes_its_lines() {
        let answer = "```\n[1] Tab Metformin 500 mg 1-0-1\n\n[2]  Tab  [illegible] 5 mg\n```";
        assert_eq!(
            parse(answer),
            Some(owned(&[
                "Tab Metformin 500 mg 1-0-1",
                "Tab [can't read] 5 mg"
            ]))
        );
    }

    #[test]
    fn a_reply_with_no_numbered_line_is_not_a_transcript() {
        assert_eq!(parse("I'm sorry, I can't read medical documents."), None);
        assert_eq!(parse(""), None);
        // A bare number is the page's own text, not a line number.
        assert_eq!(parse("500 mg Metformin\n1. Aspirin"), None);
    }

    #[test]
    fn an_unnumbered_line_in_a_transcript_is_kept_for_the_owner_to_see() {
        assert_eq!(
            parse("[1] Tab Metformin 500 mg\n500 mg twice daily"),
            Some(owned(&["Tab Metformin 500 mg", "500 mg twice daily"]))
        );
    }

    #[test]
    fn every_way_of_marking_an_unread_part_is_one_mark() {
        for line in [
            "Tab [illegible] 5 mg",
            "Tab [Illegible] 5 mg",
            "Tab [can\u{2019}t read] 5 mg",
            "Tab [unclear] 5 mg",
            "Tab [illegible: Amlodipine?] 5 mg",
            "Tab [unreadable word, maybe Amlodipine] 5 mg",
            "Tab <illegible> 5 mg",
            "Tab (illegible) 5 mg",
            "Tab [?] 5 mg",
            "Tab [???] 5 mg",
            "Tab ??? 5 mg",
        ] {
            assert_eq!(
                clean(&owned(&[line])),
                owned(&["Tab [can't read] 5 mg"]),
                "{line}"
            );
            assert!(is_unread(line), "{line}");
        }
        assert_eq!(
            clean(&owned(&["Tab [illegible Amlodipine 5 mg"])),
            owned(&["Tab [can't read]"])
        );
    }

    #[test]
    fn ordinary_brackets_and_questions_are_left_alone() {
        for line in [
            "Glucose 105 mg/dL [70-99]",
            "Diabetes? Review in 4 weeks",
            "Etiology (unclear at this visit)",
            "BP < 140/90",
            "Tab Metformin (500 mg)",
        ] {
            assert_eq!(clean(&owned(&[line])), owned(&[line]));
            assert!(!is_unread(line), "{line}");
        }
    }

    #[test]
    fn a_line_the_owner_split_becomes_two_and_a_cleared_one_goes() {
        assert_eq!(
            clean(&owned(&["Metformin 500 mg\nTelmisartan 40 mg", "  ", "BP"])),
            owned(&["Metformin 500 mg", "Telmisartan 40 mg", "BP"])
        );
    }

    fn finding(line: usize, display: &str, value: &str) -> String {
        format!(
            r#"{{"findings":[{{"kind":"medication_statement","source_line":{line},"display":"{display}","system":"http://www.nlm.nih.gov/research/umls/rxnorm","code":"1","value_quantity":"{value}","unit":"mg"}}]}}"#
        )
    }

    /// The adversarial case: each claim quotes its line word for word, so only
    /// withholding the line stops it.
    #[test]
    fn nothing_is_coded_from_a_line_with_an_unread_part() {
        for (line, display, value) in [
            ("Tab [can't read] 5 mg", "Tab", "5"),
            ("Amlodipine [can't read] mg 5 tablets", "Amlodipine", "5"),
            ("Amlodipine [?] 5 mg", "Amlodipine", "5"),
        ] {
            let lines = owned(&["Tab Metformin 500 mg", line]);
            let answer = finding(2, display, value);
            assert_eq!(
                parse_lines(&answer, &lines).drafts.len(),
                1,
                "the fixture must be one the line guard alone lets through: {line}"
            );
            let guarded = parse_lines(&answer, &codable(&lines));
            assert_eq!((guarded.drafts.len(), guarded.dropped), (0, 1), "{line}");
        }
    }

    #[test]
    fn an_unread_line_is_not_rendered_for_coding() {
        let rendered = render(&owned(&[
            "Tab [can't read] 5 mg",
            "Tab Metformin 500 mg",
            "Amlodipine ??? 10 mg",
        ]));
        assert!(rendered.ends_with("numbers:\n[2] Tab Metformin 500 mg"));
    }

    #[test]
    fn withholding_a_line_keeps_the_numbers_of_the_others() {
        let lines = owned(&["Tab [can't read] 5 mg", "Tab Metformin 500 mg"]);
        let coded = parse_lines(&finding(2, "Metformin", "500"), &codable(&lines));
        assert_eq!(coded.drafts.len(), 1);
    }
}
