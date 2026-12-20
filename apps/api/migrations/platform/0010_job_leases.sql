-- Lease úloh plánovače, které si řídí transakce samy (ADR-103, ADR-138). Úloha s lease neběží v jedné obalující
-- transakci s advisory zámkem, takže exkluzivitu mezi pody drží řádek s držitelem a koncem lease. Lease se bere
-- krátkou transakcí, každá zapisující transakce úlohy ověří, že lease ještě drží, a po běhu se uvolní.
CREATE TABLE platform.job_leases (
  name text PRIMARY KEY,
  holder uuid NOT NULL,
  lease_until timestamptz NOT NULL,
  acquired_at timestamptz NOT NULL DEFAULT now()
);
