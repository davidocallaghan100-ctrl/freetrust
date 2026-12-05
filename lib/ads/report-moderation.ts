export type AdCampaignReportStatus = 'open' | 'reviewing' | 'resolved' | 'dismissed'
export type AdCampaignReportAction = 'start_review' | 'resolve' | 'dismiss' | 'reopen'

export type AdCampaignReportTransition =
  | { ok: true; status: AdCampaignReportStatus; clearReview: boolean }
  | { ok: false; reason: 'invalid_status' | 'invalid_action' | 'transition_not_allowed' }

const REPORT_STATUSES = new Set<AdCampaignReportStatus>(['open', 'reviewing', 'resolved', 'dismissed'])
const REPORT_ACTIONS = new Set<AdCampaignReportAction>(['start_review', 'resolve', 'dismiss', 'reopen'])

/** Apply an explicit moderation transition; closed reports only reopen deliberately. */
export function transitionAdCampaignReport(
  currentStatus: unknown,
  action: unknown,
): AdCampaignReportTransition {
  if (typeof currentStatus !== 'string' || !REPORT_STATUSES.has(currentStatus as AdCampaignReportStatus)) {
    return { ok: false, reason: 'invalid_status' }
  }
  if (typeof action !== 'string' || !REPORT_ACTIONS.has(action as AdCampaignReportAction)) {
    return { ok: false, reason: 'invalid_action' }
  }

  const status = currentStatus as AdCampaignReportStatus
  const nextAction = action as AdCampaignReportAction

  if (nextAction === 'start_review' && status === 'open') {
    return { ok: true, status: 'reviewing', clearReview: false }
  }
  if (nextAction === 'resolve' && (status === 'open' || status === 'reviewing')) {
    return { ok: true, status: 'resolved', clearReview: false }
  }
  if (nextAction === 'dismiss' && (status === 'open' || status === 'reviewing')) {
    return { ok: true, status: 'dismissed', clearReview: false }
  }
  if (nextAction === 'reopen' && (status === 'resolved' || status === 'dismissed')) {
    return { ok: true, status: 'open', clearReview: true }
  }

  return { ok: false, reason: 'transition_not_allowed' }
}
