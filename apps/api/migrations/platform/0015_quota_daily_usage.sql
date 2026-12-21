-- Denní čítače kvót (ADR-163). Denní strop citlivé operace (in:<operace>) a denní spotřeba odchozích volání
-- (out:<systém>). Čítač se zvyšuje v transakci operace, takže rollback ho vrátí, a nezaniká s restartem Redisu.
-- subject je id uživatele CRM, id účtu zdroje nebo '-', nikdy e-mail ani jiný osobní údaj (ADR-142).
-- Den je kalendářní den v pásmu politiky company_timezone. limited_at je první odmítnutí stropem v daném dni,
-- podle něj se audituje jen první překročení za den. Dny starší než 400 dnů maže platform.housekeeping.
CREATE TABLE platform.quota_daily_usage (
  quota_key text NOT NULL CONSTRAINT quota_daily_usage_key_format CHECK (quota_key ~ '^(in|out):[A-Za-z0-9_.-]{1,100}$'),
  subject text NOT NULL CONSTRAINT quota_daily_usage_subject_format CHECK (subject ~ '^[A-Za-z0-9_.:-]{1,200}$'),
  day date NOT NULL,
  count bigint NOT NULL CONSTRAINT quota_daily_usage_count_nonnegative CHECK (count >= 0),
  limited_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (quota_key, subject, day)
);
CREATE INDEX quota_daily_usage_day ON platform.quota_daily_usage (day);
