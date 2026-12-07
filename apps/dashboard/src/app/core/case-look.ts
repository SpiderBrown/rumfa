/**
 * How a case looks in lists: an icon for its kind of problem, on a colour for how serious it is (closed: grey),
 * so a busy room sees the violence before the late materials.
 */
const CATEGORY_ICONS: Record<string, string> = {
  sos: 'sos', violence: 'local_fire_department', ballot_snatching: 'how_to_vote', thugs: 'dangerous', agent_denied: 'block',
  vote_buying: 'payments', materials_late: 'hourglass_bottom', bvas_failure: 'fingerprint', voters_turned_away: 'person_off',
  result_not_posted: 'feed', result_dispute: 'gavel', upload_failed: 'cloud_off', app_problem: 'phone_android', other: 'more_horiz',
  // the automatic checks
  irev_mismatch: 'compare_arrows', result_changed: 'published_with_changes', sheet_replaced: 'find_replace', wrong_unit_sheet: 'wrong_location',
  duplicate_sheet: 'content_copy', arithmetic_fail: 'calculate', ballots_unbalanced: 'balance', used_mismatch: 'rule',
  over_accredited: 'group_add', over_registered: 'group_add', accreditation_dropped: 'trending_down', no_accreditation_figures: 'pending_actions',
  low_turnout: 'trending_down', stronghold_low_turnout: 'trending_down', very_high_turnout: 'trending_up', trend_outlier: 'insights',
  no_upload: 'cloud_upload', callback_unanswered: 'phone_callback',
};
export const caseIcon = (code: string | null | undefined) => CATEGORY_ICONS[code ?? ''] ?? 'report';
/** sev-critical, sev-high, sev-medium, sev-low, or closed */
export const caseTone = (severity: string | null | undefined, closed: boolean) => (closed ? 'closed' : `sev-${severity ?? 'medium'}`);
export const SEVERITY_NAME: Record<string, string> = { critical: 'Critical', high: 'High', medium: 'Medium', low: 'Low' };
