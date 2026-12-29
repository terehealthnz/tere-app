-- Per-provider WhatsApp opt-in for on-call alerts.
--
-- Context: Rachel (NZ 2degrees) and Justin (US T-Mobile) silently drop a
-- fraction of AWS SNS transactional SMS. WhatsApp Business via Telnyx is
-- the reliable fallback for providers who prefer it. Some providers use a
-- different number for WhatsApp than for SMS (personal vs work line) so
-- we need a separate column rather than a single opt-in toggle.
--
-- _notify-on-call.js reads these two columns and passes whatsappTo +
-- whatsappTemplate to sendSms() when whatsapp_enabled=true. sendSms falls
-- back to the SMS chain if the WhatsApp send fails.

ALTER TABLE providers
  ADD COLUMN IF NOT EXISTS whatsapp_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS whatsapp_phone   text;

COMMENT ON COLUMN providers.whatsapp_enabled IS
  'Provider has opted in to receive on-call alerts via WhatsApp (Telnyx WABA). When true, _notify-on-call.js routes WhatsApp first and falls back to SMS.';

COMMENT ON COLUMN providers.whatsapp_phone IS
  'E.164 number registered on WhatsApp. If NULL and whatsapp_enabled=true, reuse mobile_phone.';
