-- ===================================================================================================================
-- ROLLBACK of the Language Dash migration:  DROP SCHEMA language_dash CASCADE.
--
-- WHAT IT DELETES: every Language Dash table, view, function, policy and ROW: all Language Dash players' profiles, scores,
-- friends, cloud saves, Pro entitlements, analytics... and the membership list. There is no undo (restore from a backup).
-- WHAT IT NEVER TOUCHES: the "public" schema (Dx Dash and any other app), the shared sign-in table auth.users, and every
-- other schema. The Language Dash objects in the supabase_realtime publication go away with their tables.
-- WHY THE WORDING IS CAREFUL: DROP ... CASCADE also drops anything in ANOTHER schema that depends on a language_dash
-- object (a view that reads it, a foreign key that points at it). The migration creates no such thing, but someone could
-- have added one since, so the script counts them first and refuses to run if there is any (it lists the count).
--
-- TO RUN IT: change NO to YES on the line marked <<<, then run the whole file (psql or the SQL editor). As shipped it
-- only prints the warning and refuses. Everything happens in ONE statement, so there is no half-run.
-- ===================================================================================================================
DO $rollback$
DECLARE
  confirm text := 'NO';  -- <<< change 'NO' to 'YES' to allow the drop
  members bigint := 0;
  tables bigint := 0;
  outside bigint := 0;
BEGIN
  IF to_regclass('language_dash.members') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM language_dash.members' INTO members;
  END IF;
  SELECT count(*) INTO tables FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'language_dash' AND c.relkind IN ('r', 'p');
  SELECT count(*) INTO outside FROM (
    SELECT c.oid FROM pg_constraint c JOIN pg_class t ON t.oid = c.confrelid JOIN pg_namespace tn ON tn.oid = t.relnamespace
      WHERE tn.nspname = 'language_dash' AND c.connamespace <> tn.oid
    UNION ALL
    SELECT v.oid FROM pg_depend d JOIN pg_rewrite r ON r.oid = d.objid AND d.classid = 'pg_rewrite'::regclass
      JOIN pg_class v ON v.oid = r.ev_class JOIN pg_namespace vn ON vn.oid = v.relnamespace
      JOIN pg_class s ON s.oid = d.refobjid AND d.refclassid = 'pg_class'::regclass JOIN pg_namespace sn ON sn.oid = s.relnamespace
      WHERE sn.nspname = 'language_dash' AND vn.nspname <> 'language_dash'
  ) q;
  IF outside > 0 THEN
    RAISE EXCEPTION 'rollback refused: % object(s) outside language_dash depend on it (a view or foreign key); CASCADE would drop them too. Remove them first.', outside;
  END IF;
  RAISE WARNING 'ROLLBACK: this drops schema language_dash with % tables and % Language Dash members, and all their data. It does not touch public or auth.', tables, members;
  IF confirm <> 'YES' THEN
    RAISE EXCEPTION 'rollback refused: set confirm to YES in this script to drop language_dash';
  END IF;
  EXECUTE 'DROP SCHEMA IF EXISTS language_dash CASCADE';
  RAISE WARNING 'language_dash dropped. public and auth were not touched.';
END
$rollback$;
