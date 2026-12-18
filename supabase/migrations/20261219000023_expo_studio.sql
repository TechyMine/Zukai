-- Requires migration 022. Keep the Expo worker as the sole audio claimant.
begin;
alter table public.documents add column if not exists starter_prompts jsonb not null default '[]';
alter table public.chat_sessions add column if not exists active_branch_leaf_id uuid;
alter table public.chat_messages
 add column if not exists parent_message_id uuid references public.chat_messages(id) on delete set null,
 add column if not exists attached_generation_job_id uuid references public.generation_jobs(id) on delete set null,
 add column if not exists is_partial boolean not null default false,
 add column if not exists is_interrupted boolean not null default false,
 add column if not exists saved_as_note boolean not null default false,
 add column if not exists reply_language text,
 add column if not exists latency_ms int;
create index if not exists chat_tree on public.chat_messages(session_id,parent_message_id);
with old as (
 select m.id,lag(m.id) over(partition by m.session_id order by m.created_at,m.id) as prev
 from public.chat_messages m join public.chat_sessions s on s.id=m.session_id
 where s.active_branch_leaf_id is null and not exists(select from public.chat_messages b
   where b.session_id=s.id and b.parent_message_id is not null)
)
update public.chat_messages m set parent_message_id=old.prev from old where old.id=m.id and old.prev is not null;
update public.chat_sessions s set active_branch_leaf_id=(select id from public.chat_messages m
 where m.session_id=s.id and m.user_id=s.user_id order by m.created_at desc,m.id desc limit 1)
where active_branch_leaf_id is null;

create or replace function public.create_chat_audio(p_session uuid,p_request uuid,p_mode text,p_language public.audio_language,
 p_voice text,p_pace numeric) returns uuid
language plpgsql security definer set search_path='' as $$
declare
 s public.chat_sessions;
 j public.audio_jobs;
 gid uuid;
begin
 select * into strict s from public.chat_sessions where id=p_session and user_id=auth.uid() for update;
 if not exists(select from public.documents d where d.id=s.document_id and d.owner_id=auth.uid() and d.deleted_at is null)
 then raise exception 'Document unavailable'; end if;
 select attached_audio_job_id into gid from public.chat_messages where id=p_request and user_id=s.user_id and session_id=s.id;
 if gid is not null then return gid; end if;
 if p_mode not in ('podcast_duo','solo_explainer','quick_summary') or p_voice not in ('Puck','Kore','Aoede','Charon')
   or p_pace not between 0.8 and 1.4 then raise exception 'Unsupported configuration'; end if;
 j:=public.create_audio_job(s.document_id,p_language,
   (case when p_mode='quick_summary' then 'quick' else 'standard' end)::public.depth_mode,
   concat('chat:',p_mode,':',p_voice,':',round(p_pace,1)));
 update public.generation_jobs set mode=p_mode,voice_profile=jsonb_build_object('voice',p_voice,'pace',p_pace)
 where audio_job_id=j.id returning id into strict gid;
 insert into public.chat_messages(id,session_id,user_id,parent_message_id,role,modality,content,
    attached_audio_job_id,attached_generation_job_id,reply_language)
 values(p_request,s.id,s.user_id,s.active_branch_leaf_id,'assistant','audio_card',p_mode,j.id,gid,p_language::text);
 update public.chat_sessions set active_branch_leaf_id=p_request,updated_at=now() where id=s.id;
 return j.id;
end $$;
revoke all on function public.create_chat_audio from public,anon;
grant execute on function public.create_chat_audio to authenticated;
commit;
