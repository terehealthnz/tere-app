-- Per-attempt call log, replacing the opaque call_attempts counter with a
-- full timeline. consultations.call_attempts / last_attempt_at stay as a
-- fast read + for payroll/analytics that already depend on them.
--
-- Each row is one provider attempt to reach a patient during a consult:
-- what channel, what outcome, when, and by whom. Lets the chart render a
-- "Call attempts" timeline and gives HDC/ACC/PHO an auditable paper trail
-- of contact attempts for clinical defensibility.
--
-- Shipped 2026-12-03 after Nadjela Salimi's 2h55m queue sit at 04:00 NZT
-- exposed the need to distinguish "we never tried" from "we tried, they
-- didn't answer" in audit evidence.

CREATE TABLE IF NOT EXISTS consult_call_attempts (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  consultation_id         uuid NOT NULL REFERENCES consultations(id) ON DELETE CASCADE,
  provider_id             uuid REFERENCES providers(id) ON DELETE SET NULL,
  provider_display_name   text,
  attempted_at            timestamptz NOT NULL DEFAULT now(),
  channel                 text NOT NULL DEFAULT 'unknown',
  outcome                 text NOT NULL DEFAULT 'attempted',
  outcome_at              timestamptz,
  duration_sec            integer,
  reason                  text,
  created_at              timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_consult_call_attempts_consult
  ON consult_call_attempts (consultation_id, attempted_at DESC);

CREATE INDEX IF NOT EXISTS idx_consult_call_attempts_provider
  ON consult_call_attempts (provider_id, attempted_at DESC);

ALTER TABLE consult_call_attempts ENABLE ROW LEVEL SECURITY;

-- No anon access. Server-mediated reads + writes via /api/call-attempts +
-- /api/encounter-action (service-role bypasses RLS).
REVOKE ALL ON consult_call_attempts FROM anon;
REVOKE ALL ON consult_call_attempts FROM authenticated;

COMMENT ON TABLE consult_call_attempts IS
  'One row per provider attempt to reach a patient during a consult. Written by /api/encounter-action on Call + No Answer presses, by /api/end-call when a call ends. Read by ClinicianPatient CallAttemptsSection for the chart timeline.';
COMMENT ON COLUMN consult_call_attempts.channel IS 'video | phone | sip | unknown';
COMMENT ON COLUMN consult_call_attempts.outcome IS 'attempted | no_answer | connected | failed | dismissed_no_show';
