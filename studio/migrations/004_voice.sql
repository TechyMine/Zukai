begin;
alter table public.chat_messages add column if not exists saved_as_note boolean not null default false;
create index if not exists studio_saved_turns on public.chat_messages(user_id,session_id,created_at)
where saved_as_note;
commit;
