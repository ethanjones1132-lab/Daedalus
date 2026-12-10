pub fn salvage_total(values: &[u32]) -> u32 { values.iter().sum() }

#[cfg(test)]
mod tests { use super::*; #[test] fn totals_salvage() { assert_eq!(salvage_total(&[4, 5]), 9); } }
