// Keep the site's existing audit contract and import path; Core owns the pure diff.
export {
  changedFields, diffEvents, diffHeads, diffPage, eventsOrder, headsOrder, pageOrder,
  movesBetween, isMoveOnly, type AuditChange, type AuditOrder, type BlockRef,
} from '@cloudkid-labs/sda-church-site-core/cms-audit-diff';
