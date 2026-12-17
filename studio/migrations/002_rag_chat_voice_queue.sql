-- Apply after the repository Supabase migrations through 20261218000022_studio.sql.
begin;
create extension if not exists vector;
set local search_path = pg_catalog, extensions, public;
alter table public.documents
  add column if not exists starter_prompts jsonb not null default '[]',
  add column if not exists embedding_status varchar(20) default 'pending';

-- Compatibility columns for migration 021. Keep one copy of each embedding.
alter table public.document_chunks
  add column if not exists user_id uuid generated always as (owner_id) stored,
  add column if not exists chunk_index int generated always as (ordinal) stored,
  add column if not exists page_number int generated always as (page_start) stored,
  add column if not exists section_title text generated always as (heading_path[array_upper(heading_path,1)]) stored,
  add column if not exists content text generated always as (text) stored,
  add column if not exists search_tsv tsvector generated always as
    (to_tsvector('english',coalesce(heading_path[array_upper(heading_path,1)],'') || ' ' || text)) stored;
create unique index if not exists studio_chunk_number on public.document_chunks(document_id,chunk_index);
create index if not exists studio_chunk_search on public.document_chunks using gin(search_tsv);
create index if not exists idx_document_chunks_embedding on public.document_chunks using hnsw(embedding vector_cosine_ops);
drop policy if exists "Users can view own or org document chunks" on public.document_chunks;
drop policy if exists studio_owner on public.document_chunks;
create policy studio_owner on public.document_chunks for select to authenticated using(user_id=(select auth.uid()));
-- The old definer RPC must also obey the stricter ownership policy.
alter function public.match_document_chunks security invoker;

alter table public.chat_sessions add column if not exists active_branch_leaf_id uuid;
alter table public.chat_messages
  add column if not exists parent_message_id uuid references public.chat_messages(id) on delete set null,
  add column if not exists attached_generation_job_id uuid references public.generation_jobs(id) on delete set null,
  add column if not exists is_interrupted boolean not null default false,
  add column if not exists is_partial boolean not null default false,
  add column if not exists latency_ms int;
create index if not exists studio_parents on public.chat_messages(session_id,parent_message_id);

alter table public.generation_jobs
  add column if not exists attempts int not null default 0,
  add column if not exists engine text not null default 'legacy',
  drop constraint if exists generation_jobs_status_check;
alter table public.generation_jobs add constraint generation_jobs_status_check check
 (status in ('queued','processing','scripting','synthesizing','stitching','uploading',
 'paused_rate_limit','paused_daily_quota','ready','cancelled','failed'));
alter table public.generation_chunks add column if not exists user_id uuid references public.profiles(id);
update public.generation_chunks c set user_id=j.user_id from public.generation_jobs j
where j.id=c.job_id and c.user_id is null;
create or replace function private.chunk_owner() returns trigger language plpgsql set search_path='' as $$
begin
  select j.user_id into strict new.user_id from public.generation_jobs j where j.id=new.job_id;
  return new;
end $$;
drop trigger if exists ensure_chunk_owner on public.generation_chunks;
create trigger ensure_chunk_owner before insert or update of job_id,user_id on public.generation_chunks
for each row execute function private.chunk_owner();
alter table public.generation_chunks alter column user_id set not null;
drop policy if exists studio_owner on public.generation_chunks;
create policy studio_owner on public.generation_chunks for select to authenticated using(user_id=(select auth.uid()));
create table if not exists private.studio_audio_parts(
  chunk_id uuid primary key references public.generation_chunks(id) on delete cascade,
  mp3 bytea not null check(octet_length(mp3)>0)
);
alter table private.studio_audio_parts enable row level security;
revoke all on private.studio_audio_parts from public,anon,authenticated;
grant usage on schema private to service_role;
grant all on private.studio_audio_parts to service_role;
alter table public.audio_jobs add column if not exists secure_url text,
  add column if not exists duration_seconds double precision;
drop trigger if exists sync_studio_job on public.audio_jobs;
create trigger sync_studio_job after insert or update of status,pipeline_version on public.audio_jobs
for each row when (new.pipeline_version <> 'studio-kotlin') execute function private.sync_studio_job();

create or replace function public.hybrid_search_doc_chunks(
 p_document_id uuid,p_user_id uuid,p_query_text text,p_query_embedding vector(768),
 p_match_count int default 6,p_rrf_k int default 60
) returns table(chunk_id uuid,page_number int,section_title text,content text,score float8)
language sql stable security invoker set search_path=pg_catalog,extensions,public as $$
 with eligible as not materialized (
   select c.* from public.document_chunks c join public.documents d on d.id=c.document_id
   where c.document_id=p_document_id and c.user_id=p_user_id and d.owner_id=p_user_id
     and d.deleted_at is null and (auth.uid()=p_user_id or auth.role()='service_role')
 ), v as (
   select id,row_number() over(order by embedding <=> p_query_embedding) r from eligible
   where embedding is not null and p_query_embedding is not null
   order by embedding <=> p_query_embedding limit 100
 ), f as (
   select id,row_number() over(order by ts_rank_cd(search_tsv,q) desc,id) r
   from eligible,websearch_to_tsquery('english',p_query_text) q where search_tsv @@ q
   order by ts_rank_cd(search_tsv,q) desc,id limit 100
 )
 select e.id,e.page_number,e.section_title,e.content,
   coalesce(1::float8/(greatest(1,p_rrf_k)+v.r),0)+coalesce(1::float8/(greatest(1,p_rrf_k)+f.r),0) as score
 from v full join f using(id) join eligible e on e.id=coalesce(v.id,f.id)
 order by score desc,e.chunk_index limit greatest(1,least(50,p_match_count))
$$;
revoke all on function public.hybrid_search_doc_chunks(uuid,uuid,text,vector,int,int) from public,anon;
grant execute on function public.hybrid_search_doc_chunks(uuid,uuid,text,vector,int,int) to authenticated,service_role;

-- Generate titles without another model call when the parser inserts its first indexed passage.
create or replace function private.studio_starters() returns trigger language plpgsql set search_path='' as $$
begin
  update public.documents set starter_prompts=jsonb_build_array(
    'Summarize '||title||' in 60 seconds',
    'Explain '||coalesce(nullif(new.section_title,''),title)||' for a beginner',
    'Quiz me on '||title,
    'Generate a Hinglish podcast about '||title)
  where id=new.document_id and owner_id=new.user_id and starter_prompts='[]'::jsonb;
  return new;
end $$;
drop trigger if exists studio_starters on public.document_chunks;
create trigger studio_starters after insert on public.document_chunks for each row execute function private.studio_starters();
do $$
declare tab text;
begin
  foreach tab in array array['generation_jobs','chat_messages'] loop
    if exists(select from pg_publication where pubname='supabase_realtime') and not exists(
      select from pg_publication_tables where pubname='supabase_realtime' and schemaname='public' and tablename=tab
    ) then execute format('alter publication supabase_realtime add table public.%I',tab); end if;
  end loop;
end $$;
-- Called by a trusted backend after authentication. The request UUID makes retries idempotent.
create or replace function public.enqueue_studio_audio(
  p_request_id uuid, p_document_id uuid, p_user_id uuid, p_mode text,
  p_language text, p_provider text, p_voice jsonb default '{}'
) returns uuid language plpgsql security invoker set search_path='' as $$
declare n int;
begin
  if not exists (select from public.documents where id=p_document_id
      and owner_id=p_user_id and deleted_at is null) then
    raise exception 'Document unavailable' using errcode='42501';
  end if;
  if upper(p_provider) not in ('GEMINI','SARVAM') or jsonb_typeof(p_voice)<>'object'
    or coalesce((p_voice->>'pace')::numeric,1) not between 0.5 and 2 then
    raise exception 'Invalid voice configuration';
  end if;
  insert into public.generation_jobs(id,document_id,user_id,mode,language,tts_provider,voice_profile,engine)
  values(p_request_id,p_document_id,p_user_id,p_mode,p_language,upper(p_provider),p_voice,'kotlin')
  on conflict(id) do nothing;
  if not found then
    if exists(select from public.generation_jobs where id=p_request_id and engine='kotlin'
        and user_id=p_user_id and document_id=p_document_id and mode=p_mode and language=p_language
        and tts_provider=upper(p_provider) and voice_profile=p_voice) then
      return p_request_id;
    end if;
    raise exception 'Request ID already used';
  end if;
  insert into public.generation_chunks(job_id,chunk_index,source_text)
    select p_request_id,row_number() over(order by ordinal)-1,text
    from public.document_chunks where document_id=p_document_id and owner_id=p_user_id and btrim(text)<>'';
  get diagnostics n=row_count;
  if n=0 then raise exception 'No indexed passages'; end if;
  update public.generation_jobs set total_chunks=n where id=p_request_id;
  return p_request_id;
end $$;
revoke all on function public.enqueue_studio_audio from public,anon,authenticated;
grant execute on function public.enqueue_studio_audio to service_role;
commit;
