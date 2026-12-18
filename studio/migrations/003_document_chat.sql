begin;
alter table public.chat_messages
  add column if not exists reply_language text check(reply_language in ('english','hinglish')),
  add column if not exists speech_url text,
  add column if not exists speech_duration double precision;
create index if not exists chat_generation_link on public.chat_messages(attached_generation_job_id);
-- Convert the append-only Expo history into a branch once, without rewriting existing trees.
with ordered as (
  select m.id,lag(m.id) over(partition by m.session_id order by m.created_at,m.id) as previous
  from public.chat_messages m join public.chat_sessions s on s.id=m.session_id
  where s.active_branch_leaf_id is null and not exists (
    select from public.chat_messages b where b.session_id=s.id and b.parent_message_id is not null)
)
update public.chat_messages m set parent_message_id=o.previous from ordered o
where m.id=o.id and o.previous is not null;
update public.chat_sessions s set active_branch_leaf_id=(
  select m.id from public.chat_messages m where m.session_id=s.id and m.user_id=s.user_id
  order by m.created_at desc,m.id desc limit 1
) where s.active_branch_leaf_id is null;
commit;
