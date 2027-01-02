//! What to embed for one entry, so every client indexes the same text.

use svastha_core::event::{Event, EventKind, EventValue};

use crate::rank::{date_only, render_value, status_tag};
use crate::ConceptStatus;

/// Words per passage of a long text, and how many each shares with the one
/// before, so a sentence cut by a boundary is still whole in one of them.
const WINDOW: usize = 40;
const OVERLAP: usize = 10;

/// The passages that stand for one entry: a line with its name, value, date, kind
/// and status, or, for a note or transcript too long for one line, its text in
/// overlapping windows. An entry is as close to a question as its closest passage.
///
/// The name comes first because the model weighs the whole line: the ranker's
/// own rendering opens with a wire kind and a date, which pull unrelated entries
/// of one kind together.
pub fn passages(event: &Event, name: &str, status: ConceptStatus) -> Vec<String> {
    let name = name.trim();
    let text = match &event.value {
        Some(EventValue::Text(t)) => Some(t.trim()),
        _ => None,
    };
    let long = text.filter(|t| t.split_whitespace().count() > WINDOW);

    let mut out = Vec::new();
    // An uncoded text entry is named by its own text; the windows cover it.
    if long != Some(name) {
        let value = match long {
            Some(_) => None,
            None => render_value(event).filter(|v| v.trim() != name),
        };
        let line = [
            Some(name.to_string()),
            value,
            event.effective_at.as_deref().map(date_only),
            Some(kind_words(&event.kind).to_string()),
            status_tag(&event.kind, status).map(str::to_string),
        ];
        out.push(
            line.into_iter()
                .flatten()
                .filter(|p| !p.is_empty())
                .collect::<Vec<_>>()
                .join(" "),
        );
    }
    if let Some(text) = long {
        let words: Vec<&str> = text.split_whitespace().collect();
        let mut start = 0;
        loop {
            let end = (start + WINDOW).min(words.len());
            out.push(words[start..end].join(" "));
            if end == words.len() {
                break;
            }
            start = end - OVERLAP;
        }
    }
    out
}

/// The kind in the words a person would use, or nothing where the name already
/// says it.
fn kind_words(kind: &EventKind) -> &'static str {
    match kind {
        EventKind::Observation => "",
        EventKind::Condition => "condition",
        EventKind::MedicationStatement => "medication",
        EventKind::MedicationDose => "medication taken",
        EventKind::AllergyIntolerance => "allergy",
        EventKind::Immunization => "vaccine",
        EventKind::Procedure => "procedure",
        EventKind::Encounter => "visit",
        EventKind::NutritionIntake => "food",
        EventKind::Document => "note",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use svastha_core::event::{Code, Provenance};

    fn event(kind: EventKind, value: Option<EventValue>) -> Event {
        Event::new(
            kind,
            None,
            Some("2026-07-21T09:00:00Z".into()),
            value,
            Provenance {
                source: "test".into(),
                source_doc: None,
            },
        )
    }

    fn numbered(n: usize) -> String {
        (0..n)
            .map(|i| format!("w{i}"))
            .collect::<Vec<_>>()
            .join(" ")
    }

    #[test]
    fn a_coded_entry_is_one_line_with_its_name_first() {
        let a1c = event(
            EventKind::Observation,
            Some(EventValue::Quantity {
                value: "5.6".into(),
                unit: Some(Code {
                    system: "http://unitsofmeasure.org".into(),
                    code: "%".into(),
                    display: None,
                }),
            }),
        );
        assert_eq!(
            passages(&a1c, "Hemoglobin A1c", ConceptStatus::Active),
            ["Hemoglobin A1c 5.6 % 2026-07-21"]
        );
        let med = event(EventKind::MedicationStatement, None);
        assert_eq!(
            passages(&med, "Metformin", ConceptStatus::Inactive),
            ["Metformin 2026-07-21 medication past"]
        );
    }

    #[test]
    fn a_short_note_is_not_repeated_as_its_own_value() {
        let note = event(
            EventKind::Document,
            Some(EventValue::Text("slept well".into())),
        );
        assert_eq!(
            passages(&note, "slept well", ConceptStatus::Active),
            ["slept well 2026-07-21 note"]
        );
    }

    /// Every word of a long text has to be in some passage, or the end of a
    /// transcript is silently unsearchable.
    #[test]
    fn every_word_of_a_long_text_is_in_a_passage() {
        for n in [
            WINDOW + 1,
            2 * WINDOW - OVERLAP,
            2 * WINDOW - OVERLAP + 1,
            500,
        ] {
            let text = numbered(n);
            let note = event(EventKind::Document, Some(EventValue::Text(text.clone())));
            let out = passages(&note, &text, ConceptStatus::Active);
            assert!(out.iter().all(|p| p.split(' ').count() <= WINDOW));
            let seen: std::collections::BTreeSet<&str> =
                out.iter().flat_map(|p| p.split(' ')).collect();
            assert_eq!(seen.len(), n);
        }
    }

    #[test]
    fn a_named_document_keeps_its_name_beside_its_text() {
        let note = event(EventKind::Document, Some(EventValue::Text(numbered(60))));
        let out = passages(&note, "Discharge letter", ConceptStatus::Active);
        assert_eq!(out[0], "Discharge letter 2026-07-21 note");
        assert_eq!(out.len(), 3);
    }
}
