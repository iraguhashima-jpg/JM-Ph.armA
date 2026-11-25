CREATE TABLE IF NOT EXISTS patient_conversations (
  id SERIAL PRIMARY KEY,
  pharmacy_id INTEGER NOT NULL REFERENCES pharmacies(id) ON DELETE CASCADE,
  patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (pharmacy_id, patient_id)
);

CREATE TABLE IF NOT EXISTS patient_conversation_messages (
  id BIGSERIAL PRIMARY KEY,
  conversation_id INTEGER NOT NULL REFERENCES patient_conversations(id) ON DELETE CASCADE,
  pharmacy_id INTEGER NOT NULL REFERENCES pharmacies(id) ON DELETE CASCADE,
  patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  sender_kind TEXT NOT NULL CHECK (sender_kind IN ('PATIENT', 'STAFF')),
  sender_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  body TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  read_at TIMESTAMPTZ,
  read_by INTEGER REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_patient_conversation_messages_conversation
  ON patient_conversation_messages(conversation_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_patient_conversation_messages_unread
  ON patient_conversation_messages(patient_id, read_at) WHERE read_at IS NULL;

CREATE TABLE IF NOT EXISTS medication_adherence_reports (
  id SERIAL PRIMARY KEY,
  patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  pharmacy_id INTEGER NOT NULL REFERENCES pharmacies(id) ON DELETE CASCADE,
  prescription_id INTEGER NOT NULL REFERENCES prescriptions(id) ON DELETE CASCADE,
  prescription_item_id INTEGER NOT NULL REFERENCES prescription_items(id) ON DELETE CASCADE,
  medicine_id INTEGER REFERENCES medicines(id) ON DELETE SET NULL,
  medicine_name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN (
    'TAKING_AS_PRESCRIBED',
    'MISSED_DOSE',
    'STOPPED_TAKING',
    'DIFFICULTY_TAKING',
    'NEEDS_ASSISTANCE'
  )),
  is_taking BOOLEAN,
  took_scheduled_dose BOOLEAN,
  missed_dose BOOLEAN,
  missed_dose_reason TEXT,
  comments TEXT,
  follow_up_status TEXT NOT NULL DEFAULT 'NEW'
    CHECK (follow_up_status IN ('NEW','ACKNOWLEDGED','FOLLOW_UP','REVIEWED','RESOLVED')),
  requires_attention BOOLEAN NOT NULL DEFAULT false,
  reviewed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at TIMESTAMPTZ,
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_adherence_pharmacy_status
  ON medication_adherence_reports(pharmacy_id, follow_up_status, submitted_at DESC);
CREATE INDEX IF NOT EXISTS idx_adherence_patient
  ON medication_adherence_reports(patient_id, submitted_at DESC);

ALTER TABLE patient_feedback
  ADD COLUMN IF NOT EXISTS severity TEXT,
  ADD COLUMN IF NOT EXISTS occurred_after_taking BOOLEAN,
  ADD COLUMN IF NOT EXISTS effect_ongoing BOOLEAN,
  ADD COLUMN IF NOT EXISTS contacted_healthcare_professional BOOLEAN,
  ADD COLUMN IF NOT EXISTS additional_comments TEXT,
  ADD COLUMN IF NOT EXISTS requires_attention BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS follow_up_status TEXT,
  ADD COLUMN IF NOT EXISTS follow_up_action TEXT,
  ADD COLUMN IF NOT EXISTS follow_up_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS follow_up_by INTEGER REFERENCES users(id) ON DELETE SET NULL;

UPDATE patient_feedback
   SET severity = 'UNSPECIFIED'
 WHERE severity IS NULL;

UPDATE patient_feedback
   SET follow_up_status = status
 WHERE follow_up_status IS NULL;

CREATE TABLE IF NOT EXISTS medication_follow_up_actions (
  id SERIAL PRIMARY KEY,
  pharmacy_id INTEGER NOT NULL REFERENCES pharmacies(id) ON DELETE CASCADE,
  patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  report_type TEXT NOT NULL CHECK (report_type IN ('ADHERENCE','EFFECT')),
  report_id INTEGER NOT NULL,
  action TEXT NOT NULL,
  requires_attention BOOLEAN NOT NULL DEFAULT false,
  follow_up_status TEXT NOT NULL CHECK (follow_up_status IN (
    'NEW','ACKNOWLEDGED','FOLLOW_UP','REVIEWED','RESOLVED'
  )),
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_follow_up_report
  ON medication_follow_up_actions(report_type, report_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_follow_up_pharmacy
  ON medication_follow_up_actions(pharmacy_id, created_at DESC);

CREATE TABLE IF NOT EXISTS patient_notifications (
  id SERIAL PRIMARY KEY,
  pharmacy_id INTEGER NOT NULL REFERENCES pharmacies(id) ON DELETE CASCADE,
  patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  read_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_patient_notifications_unread
  ON patient_notifications(patient_id, created_at DESC) WHERE read_at IS NULL;
