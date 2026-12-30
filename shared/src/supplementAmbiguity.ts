/**
 * Why a cross-source supplement candidate is held back from the automatic insert. The backend
 * reports one per ambiguity; the library's supplement panel has a zh-Hant label for each, so a
 * new reason fails tsc in frontend until it gets one.
 */
export type SupplementAmbiguityReason =
  | 'renamed_or_variant'
  | 'unbracketed'
  | 'mixed_with_supplement'
  | 'name_elsewhere'
  | 'no_name'
  | 'superseded_version'
  | 'conflicting_donors'
  | 'pending_supplement'
