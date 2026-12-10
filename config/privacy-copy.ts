import { retention } from "@/config/app";

/**
 * The privacy and retention wording shown around the site (privacy policy, FAQ, settings, landing page, scan
 * pages). It is written once here so the pages cannot drift apart again: change a window in `retention` or a
 * sentence below and every page follows.
 */

/** Who can read a stored report or text. Staff access is real, so it is always said. */
export const whoCanSee = "Only you and authorised staff can see it.";

/** The note beside a written report the user chose to save. */
export const savedReportNote = `${whoCanSee} Deleted ${retention.savedReportDays} days after saving, or sooner if you delete it.`;

export const retentionSentence = {
  /** Pasted text and uploaded documents of an order. */
  source: "We keep the submitted text and files after an order closes. You can ask support to delete them at any time.",
  reports: `Reports include the text of every reviewed sentence and are kept for ${retention.reportDays} days after completion.`,
  unpaid: `Unpaid orders with no reported payment are cancelled after ${retention.unpaidOrderDays} days. Their text is cleared and uploaded files are queued for removal.`,
} as const;
