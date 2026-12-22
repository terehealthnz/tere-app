-- Directory-lookup provenance fields on outbound MO messages.
--
-- Added 2026-12-22 when _mo-outbound.js wired to _mo-fhir-directory.js. Tony
-- Cruice (MO helpdesk 2026-12-21) confirmed the MO FHIR directory is designed
-- to be called "at message-authoring time" — i.e. at queue/send time, not
-- pre-synced into mo_destinations. Each outbound message now records which
-- directory candidate drove its MSH-6 addressing (or notes the fallback path)
-- so the audit trail answers: "where did this MSH-6 value come from?"
--
-- msh6_source:
--   'directory'  — MO FHIR directory returned an addressable candidate and
--                  its namespace-id / universal-id / id-type drove MSH-6.
--   'fallback'   — directory lookup failed (network/TLS/5xx); fell back to
--                  the manually-seeded destination.mo_address value.
--   'manual'     — directory not consulted (e.g. legacy pre-wiring message).
--
-- directory_correlation_id — the X-Correlation-Id we sent to MO for the lookup
--   that drove this message. Matches the correlation_id in the mo.directory.lookup
--   audit_logs row.
--
-- directory_matched_hpi_fac — the HPI-FAC of the directory candidate we chose,
--   when known. Lets us cross-check that we sent to the facility we think we
--   did if a receiving PMS reports a mis-routed message.
--
-- directory_fallback_reason — populated when msh6_source='fallback'. Short
--   human-readable reason string from the lookup result.
--
-- All nullable, no backfill needed — existing rows were sent before this
-- wiring and are known to have msh6_source='manual' implicitly.

BEGIN;

ALTER TABLE mo_outbound_messages
  ADD COLUMN IF NOT EXISTS msh6_source               text,
  ADD COLUMN IF NOT EXISTS directory_correlation_id  text,
  ADD COLUMN IF NOT EXISTS directory_matched_hpi_fac text,
  ADD COLUMN IF NOT EXISTS directory_fallback_reason text;

COMMENT ON COLUMN mo_outbound_messages.msh6_source IS
  'Where the MSH-6 (Receiving Facility) value on this message came from. "directory" = MO FHIR directory lookup at queue time. "fallback" = directory unavailable, used destination.mo_address. "manual" = directory not consulted.';
COMMENT ON COLUMN mo_outbound_messages.directory_correlation_id IS
  'X-Correlation-Id sent to the MO FHIR directory for the lookup that drove this message. Joins to audit_logs rows with event_type=mo.directory.lookup for traceability.';
COMMENT ON COLUMN mo_outbound_messages.directory_matched_hpi_fac IS
  'HPI-FAC of the directory candidate chosen for MSH-6 addressing, when the candidate carried one.';
COMMENT ON COLUMN mo_outbound_messages.directory_fallback_reason IS
  'Populated when msh6_source=''fallback''. Short reason string (HTTP status / error message) from the failed directory lookup.';

COMMIT;
