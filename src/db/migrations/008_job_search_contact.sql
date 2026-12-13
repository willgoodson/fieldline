-- Find any job: one searchable text per job (number, title, address and external ref ids such as SO-88231),
-- kept current by triggers and indexed with trigrams so `ILIKE '%…%'` stays fast as the table grows.
-- Also the job's site contact (who to call on site, and how to get in).

CREATE EXTENSION IF NOT EXISTS pg_trgm;

ALTER TABLE jobs ADD COLUMN search_text text NOT NULL DEFAULT '';
ALTER TABLE jobs ADD COLUMN site_contact jsonb;

-- Address values are flattened to text (nested objects come out as their JSON text, which still matches).
CREATE FUNCTION job_search_text(p_id text, p_number text, p_title text, p_address jsonb) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT concat_ws(' ',
    p_number,
    p_title,
    CASE WHEN jsonb_typeof(p_address) = 'object'
         THEN (SELECT string_agg(value, ' ') FROM jsonb_each_text(p_address)) END,
    (SELECT string_agg(r.external_id, ' ' ORDER BY r.system, r.external_id) FROM job_external_refs r WHERE r.job_id = p_id))
$$;

CREATE FUNCTION jobs_search_text_trg() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.search_text := job_search_text(NEW.id, NEW.number, NEW.title, NEW.address);
  RETURN NEW;
END $$;

CREATE TRIGGER jobs_search_text BEFORE INSERT OR UPDATE OF number, title, address ON jobs
  FOR EACH ROW EXECUTE FUNCTION jobs_search_text_trg();

-- A linked, re-linked or removed external ref refreshes its job's text (only that column changes).
CREATE FUNCTION job_refs_search_text_trg() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- A snapshot refresh changes neither the job nor the id: nothing to do.
  IF TG_OP = 'UPDATE' AND NEW.job_id = OLD.job_id AND NEW.external_id = OLD.external_id THEN
    RETURN NULL;
  END IF;
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    UPDATE jobs SET search_text = job_search_text(id, number, title, address) WHERE id = OLD.job_id;
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    UPDATE jobs SET search_text = job_search_text(id, number, title, address) WHERE id = NEW.job_id;
  END IF;
  RETURN NULL;
END $$;

CREATE TRIGGER job_refs_search_text AFTER INSERT OR UPDATE OR DELETE ON job_external_refs
  FOR EACH ROW EXECUTE FUNCTION job_refs_search_text_trg();

UPDATE jobs SET search_text = job_search_text(id, number, title, address);

CREATE INDEX jobs_search_text_trgm_idx ON jobs USING gin (search_text gin_trgm_ops);

-- Keyset sorts for the job list.
CREATE INDEX jobs_updated_at_idx ON jobs (updated_at, id);
CREATE INDEX jobs_sla_due_idx ON jobs (sla_due_at, id) WHERE stage_category IN ('open', 'active');
