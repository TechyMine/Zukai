-- 2. Durable Generation Jobs & Pause/Resume State
CREATE TABLE IF NOT EXISTS public.generation_jobs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    document_id UUID NOT NULL REFERENCES public.documents(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    mode VARCHAR(20) NOT NULL CHECK (mode IN ('podcast_duo', 'solo_explainer', 'quick_summary', 'bullet_brief')),
    language VARCHAR(12) NOT NULL CHECK (language IN ('english', 'hinglish')),
    tts_provider VARCHAR(30) NOT NULL,
    voice_profile JSONB NOT NULL DEFAULT '{}'::jsonb,
    status VARCHAR(30) NOT NULL DEFAULT 'queued' CHECK (status IN (
        'queued', 'scripting', 'synthesizing', 'stitching', 'uploading',
        'paused_rate_limit', 'paused_daily_quota', 'ready', 'cancelled', 'failed'
    )),
    total_chunks INT NOT NULL DEFAULT 0,
    completed_chunks INT NOT NULL DEFAULT 0,
    pause_reason TEXT,
    resume_at TIMESTAMPTZ,
    pause_count INT NOT NULL DEFAULT 0,
    audio_job_id UUID REFERENCES public.audio_jobs(id) ON DELETE CASCADE,
    error_message TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.generation_chunks (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    job_id UUID NOT NULL REFERENCES public.generation_jobs(id) ON DELETE CASCADE,
    chunk_index INT NOT NULL,
    source_text TEXT NOT NULL,
    script_text TEXT,
    tts_provider_used TEXT,
    temp_audio_url TEXT,
    duration_seconds DOUBLE PRECISION DEFAULT 0.0,
    status VARCHAR(25) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'scripting', 'synthesizing', 'paused_rate_limit', 'completed', 'failed')),
    attempts INT NOT NULL DEFAULT 0,
    last_error TEXT,
    updated_at TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(job_id, chunk_index)
);

-- 3. Document-Grounded Chat Sessions & Messages
CREATE TABLE IF NOT EXISTS public.chat_sessions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    document_id UUID NOT NULL REFERENCES public.documents(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    preferred_language VARCHAR(12) NOT NULL DEFAULT 'hinglish' CHECK (preferred_language IN ('english', 'hinglish')),
    pinned_message_ids UUID[] DEFAULT '{}',
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.chat_messages (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    session_id UUID NOT NULL REFERENCES public.chat_sessions(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    role VARCHAR(15) NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
    modality VARCHAR(12) NOT NULL DEFAULT 'text' CHECK (modality IN ('text', 'voice', 'audio_card')),
    content TEXT NOT NULL,
    citations JSONB NOT NULL DEFAULT '[]'::jsonb, -- [{chunk_id, page_number, section_title, quote}]
    attached_audio_job_id UUID REFERENCES public.audio_jobs(id) ON DELETE SET NULL,
    model_used TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW()
);


-- Keep writes on the authenticated worker, including generated citations.
do $$
declare t text;
begin
  foreach t in array array['generation_jobs','generation_chunks','chat_sessions','chat_messages'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('grant select on public.%I to authenticated', t);
    execute format('grant all on public.%I to service_role', t);
    execute format('drop policy if exists studio_owner on public.%I', t);
    if t = 'generation_chunks' then
      create policy studio_owner on public.generation_chunks for select to authenticated
        using (exists (select 1 from public.generation_jobs j where j.id = job_id and j.user_id = auth.uid()));
    else
      execute format('create policy studio_owner on public.%I for select to authenticated using (user_id = (select auth.uid()))', t);
    end if;
    if t in ('generation_jobs','chat_messages') and exists (
      select 1 from pg_publication where pubname='supabase_realtime'
    ) and not exists (
      select 1 from pg_publication_tables where pubname='supabase_realtime' and schemaname='public' and tablename=t
    ) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;

create index if not exists studio_history on public.chat_messages(session_id,created_at);
create index if not exists studio_due on public.generation_jobs(status,resume_at);
create unique index if not exists studio_audio on public.generation_jobs(audio_job_id);

-- Migration 021's definer RPC previously allowed anonymous execution.
revoke execute on function public.match_document_chunks from public, anon;
alter function public.match_document_chunks set search_path = pg_catalog, extensions, public;

create or replace function public.hybrid_search_doc_chunks(
  doc uuid, query_text text, query_vector vector(768) default null, result_limit int default 6
) returns table(chunk_id uuid,page_number int,section_title text,content text,score float8)
language sql stable security invoker set search_path=pg_catalog,extensions,public as $$
  with semantic as (
    select id, row_number() over(order by embedding <=> query_vector) r
    from public.document_chunks where document_id=doc and owner_id=auth.uid()
      and query_vector is not null and embedding is not null
    order by embedding <=> query_vector limit 60
  ), lexical as (
    select id, row_number() over(order by ts_rank_cd(tsv,q) desc) r
    from public.document_chunks, websearch_to_tsquery('english',query_text) q
    where document_id=doc and owner_id=auth.uid() and tsv @@ q
    order by ts_rank_cd(tsv,q) desc limit 60
  )
  select c.id,c.page_start,array_to_string(c.heading_path,' / '),c.text,
    coalesce(1::float8/(60+s.r),0)+coalesce(1::float8/(60+l.r),0) as score
  from semantic s full join lexical l using(id)
  join public.document_chunks c on c.id=coalesce(s.id,l.id)
  join public.documents d on d.id=c.document_id and d.deleted_at is null and d.owner_id=auth.uid()
  order by score desc,c.ordinal limit greatest(1,least(result_limit,20))
$$;
revoke execute on function public.hybrid_search_doc_chunks from public,anon;
grant execute on function public.hybrid_search_doc_chunks to authenticated;

-- Waiting for a permit does not consume a failure attempt.
create or replace function private.count_capacity_pause() returns trigger
language plpgsql set search_path='' as $$
begin
  new.capacity_waits := coalesce(old.capacity_waits,0)+1;
  new.attempt_count := greatest(0,old.attempt_count-1);
  return new;
end $$;
drop trigger if exists count_capacity_pause on public.audio_jobs;
create trigger count_capacity_pause before update of status on public.audio_jobs
for each row when (new.status='waiting_for_capacity' and old.status in ('extracting','scripting','voicing','assembling'))
execute function private.count_capacity_pause();
create unique index if not exists studio_thread on public.chat_sessions(user_id,document_id);
-- Mirror the authoritative audio queue without a second claimant.
create or replace function private.sync_studio_job() returns trigger
language plpgsql security definer set search_path='' as $$
declare stage text;
begin
  stage := case new.status::text
    when 'waiting_for_capacity' then case when new.waiting_reason='rpd' then 'paused_daily_quota' else 'paused_rate_limit' end
    when 'ready' then 'ready' when 'failed' then 'failed' when 'canceled' then 'cancelled'
    when 'queued' then 'queued' when 'assembling' then 'stitching'
    when 'voicing' then 'synthesizing' else 'scripting' end;
  insert into public.generation_jobs(document_id,user_id,audio_job_id,mode,language,tts_provider,voice_profile,
    status,pause_reason,resume_at,pause_count)
  values(new.document_id,new.owner_id,new.id,case when new.depth='quick' then 'quick_summary' else 'solo_explainer' end,
    new.language::text,'gemini',jsonb_build_object('voice',new.voice),stage,new.waiting_reason,new.resume_at,coalesce(new.capacity_waits,0))
  on conflict(audio_job_id) do update set status=excluded.status,pause_reason=excluded.pause_reason,
    resume_at=excluded.resume_at,pause_count=excluded.pause_count,updated_at=now();
  return new;
end $$;
drop trigger if exists sync_studio_job on public.audio_jobs;
create trigger sync_studio_job after insert or update of status,pipeline_version on public.audio_jobs
for each row execute function private.sync_studio_job();

create or replace function private.sync_studio_chunk() returns trigger
language plpgsql security definer set search_path='' as $$
declare jid uuid;
begin
  select id into jid from public.generation_jobs where audio_job_id=new.job_id;
  if jid is null then return new; end if;
  if new.step='writing_output' then
    insert into public.generation_chunks(job_id,chunk_index,source_text,script_text)
    select jid,idx,chapter->>'fullSpokenText',chapter->>'fullSpokenText'
      from jsonb_array_elements(new.payload->'chapters') with ordinality as chapters(chapter,idx)
      where chapter->>'fullSpokenText' is not null
    on conflict(job_id,chunk_index) do nothing;
    update public.generation_jobs set total_chunks=(select count(*) from public.generation_chunks where job_id=jid),
      status='synthesizing',updated_at=now() where id=jid;
  elsif new.step='audio_chunk' then
    update public.generation_chunks set status='completed',updated_at=now(),
      duration_seconds=(new.payload#>>'{meta,durationSeconds}')::float8,
      tts_provider_used=new.payload#>>'{meta,provider}'
      where job_id=jid and chunk_index=new.chunk_index;
    update public.generation_jobs set completed_chunks=(select count(*) from public.generation_chunks where job_id=jid and status='completed'),
      status='synthesizing',updated_at=now() where id=jid;
  end if;
  return new;
end $$;
drop trigger if exists sync_studio_chunk on public.job_artifacts;
create trigger sync_studio_chunk after insert or update on public.job_artifacts
for each row when (new.step in ('writing_output','audio_chunk')) execute function private.sync_studio_chunk();
