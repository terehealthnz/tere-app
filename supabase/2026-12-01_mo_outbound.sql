-- Medical-Objects outbound rail (task #705-style, pivot to GP PMS Phase 6 prep).
--
-- Tere publishes consult notes (and future artefacts: discharge summaries,
-- GP-handover letters, etc.) to the patient's regular GP so the record
-- stays coherent. The initial path goes via the existing MO rail using
-- REF^I12 messages with a PDF OBX payload (what the receiving Medtech /
-- MyPractice PMS renders by default) alongside a TXT OBX for future
-- structured consumption. See email thread Medical-Objects helpdesk
-- 2026-11-30 and the MO outbound plan in the GP PMS roadmap.
--
-- Two tables:
--   1. mo_destinations   — directory of receiving practices. Populated
--      initially from the MO-supplied spreadsheet (one-off import), later
--      refreshed from the MO directory API when it lands.
--   2. mo_outbound_messages — queue + audit trail. Every outbound REF^I12
--      lands here as 'queued' → 'sent' → 'ack_received' (or 'failed').
--      The payload column stores the raw HL7 for replay + audit.

BEGIN;

-- ── Destinations directory ─────────────────────────────────────────────
-- source: 'mo_spreadsheet' (initial manual import), 'mo_api' (future
-- directory fetch), 'manual' (hand-added, e.g. during PMS commissioning).
-- active=false lets us soft-disable a practice without losing history.

CREATE TABLE IF NOT EXISTS mo_destinations (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),

  practice_name      text NOT NULL,
  hpi_fac            text,              -- facility HPI-FAC (G-number) when known
  mo_address         text NOT NULL,     -- the MO-routable address (e.g. T.FACILITYCODE)
  medtech_user_id    text,              -- optional Medtech-specific receiver code
  pms_vendor         text,              -- 'medtech_evolution' | 'medtech32' | 'mypractice' | 'other' | NULL

  city               text,
  address_line       text,

  source             text NOT NULL DEFAULT 'manual',  -- 'mo_spreadsheet' | 'mo_api' | 'manual'
  active             boolean NOT NULL DEFAULT true,

  notes              text,              -- freeform admin notes

  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);

-- Fast lookup by HPI-FAC (when the sending flow has the receiving GP's
-- facility code from triage) and by MO address (for dedup on import).
CREATE INDEX IF NOT EXISTS mo_destinations_hpi_fac_idx
  ON mo_destinations (hpi_fac) WHERE hpi_fac IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS mo_destinations_mo_address_unique_idx
  ON mo_destinations (mo_address) WHERE active = true;
CREATE INDEX IF NOT EXISTS mo_destinations_active_name_idx
  ON mo_destinations (active, practice_name);

COMMENT ON COLUMN mo_destinations.source IS
  'Where this row came from. mo_spreadsheet = one-off manual import of the directory MO supplied 2026-11/12. mo_api = future directory fetch once MO ships the API. manual = hand-entered during PMS commissioning.';
COMMENT ON COLUMN mo_destinations.mo_address IS
  'The MO-routable receiver address (MSH-6 / RGS-3 target). Format e.g. T.XYZ for Medtech. Supplied by MO in the addressing spreadsheet.';

-- ── Outbound messages queue + audit ────────────────────────────────────
-- Every outbound HL7 message. status transitions:
--   queued → sending → sent → ack_received  (happy path)
--   queued → sending → failed                (transport error, retryable)
--   queued → cancelled                       (admin cancelled before send)
--
-- payload is the raw HL7 text (segments joined with \r). Stored so we
-- can replay, audit, and show the raw message in the admin UI. PHI
-- lives here — treat as the same sensitivity as the consult note itself.

CREATE TABLE IF NOT EXISTS mo_outbound_messages (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),

  -- what this message is about
  consultation_id    uuid REFERENCES consultations(id) ON DELETE SET NULL,
  patient_id         uuid REFERENCES patients(id)      ON DELETE SET NULL,
  destination_id    uuid REFERENCES mo_destinations(id) ON DELETE SET NULL,

  -- HL7 particulars
  message_type       text NOT NULL,                 -- 'REF^I12' | future: 'MDM^T02' etc.
  message_control_id text NOT NULL,                 -- MSH-10, unique per message
  payload            text NOT NULL,                 -- raw HL7 (segments joined with \r)

  -- lifecycle
  status             text NOT NULL DEFAULT 'queued', -- 'queued'|'sending'|'sent'|'ack_received'|'failed'|'cancelled'
  queued_at          timestamptz NOT NULL DEFAULT now(),
  sent_at            timestamptz,
  ack_at             timestamptz,
  ack_code           text,                          -- 'AA'|'AE'|'AR' per HL7 MSA-1
  ack_payload        text,                          -- raw ACK text for diagnostics
  retry_count        integer NOT NULL DEFAULT 0,
  last_error         text,

  -- audit
  created_by_provider_id uuid REFERENCES providers(id) ON DELETE SET NULL,
  cancelled_at       timestamptz,
  cancelled_by_provider_id uuid REFERENCES providers(id) ON DELETE SET NULL,

  is_practice        boolean NOT NULL DEFAULT false
);

CREATE UNIQUE INDEX IF NOT EXISTS mo_outbound_messages_control_id_unique_idx
  ON mo_outbound_messages (message_control_id);
CREATE INDEX IF NOT EXISTS mo_outbound_messages_status_queued_at_idx
  ON mo_outbound_messages (status, queued_at);
CREATE INDEX IF NOT EXISTS mo_outbound_messages_consultation_idx
  ON mo_outbound_messages (consultation_id) WHERE consultation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS mo_outbound_messages_patient_idx
  ON mo_outbound_messages (patient_id) WHERE patient_id IS NOT NULL;

COMMENT ON COLUMN mo_outbound_messages.payload IS
  'Raw HL7 message text. Segments joined with carriage return (\r) per HL7 v2 spec. Contains PHI — treat as same sensitivity as the consult note itself.';
COMMENT ON COLUMN mo_outbound_messages.ack_code IS
  'HL7 MSA-1 application acknowledgement code. AA = Accepted, AE = Error (retry won''t help, usually schema), AR = Rejected (transport-level, may retry).';

COMMIT;
