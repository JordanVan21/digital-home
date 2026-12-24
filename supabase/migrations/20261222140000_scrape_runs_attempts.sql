-- One scrape_runs row per attempt, not per day. With one row per (search, source, day),
-- a failed retry overwrote that day's ok run, erasing the baseline the worker uses to
-- spot suspiciously small result sets before marking listings possibly_gone.
alter table public.scrape_runs
  drop constraint scrape_runs_search_id_source_run_date_key;

-- The worker reads the latest ok attempt for a search and source (lastOkRun), and
-- whether one finished ok today (ranOkToday): both lead with search_id, source.
create index scrape_runs_search_source_started_idx
  on public.scrape_runs (search_id, source, started_at desc);
