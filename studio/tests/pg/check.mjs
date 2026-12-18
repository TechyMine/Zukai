import assert from 'node:assert/strict'
import {PGlite} from '@electric-sql/pglite'
import {vector} from '@electric-sql/pglite-pgvector'
import fs from 'node:fs'
const db=new PGlite({extensions:{vector}})
const read=p=>fs.readFileSync(p,'utf8')
try{
await db.exec(`
create role anon;create role authenticated;create role service_role;
create schema auth;create schema private;
create function auth.uid() returns uuid language sql as $$ select '00000000-0000-0000-0000-000000000001'::uuid $$;
create function auth.role() returns text language sql as $$ select 'authenticated' $$;
create function private.is_org_member(uuid) returns boolean language sql as $$ select false $$;
create table auth.users(id uuid primary key);
create table profiles(id uuid primary key);
create table organizations(id uuid primary key);
create table documents(id uuid primary key,owner_id uuid,org_id uuid,title text,deleted_at timestamptz);
create table audio_jobs(id uuid primary key,status text,capacity_waits int,attempt_count int);
create table job_events(id uuid);
create table job_artifacts(step text);
create publication supabase_realtime;
`)
const base='../../../supabase/migrations/'
await db.exec(read(base+'20261120000021_document_chunks_and_pgvector.sql').split('-- 8. Upgrade')[0])
await db.exec(read(base+'20261218000022_studio.sql'))
const sql=read('../../migrations/002_rag_chat_voice_queue.sql')
await db.exec(sql)
await db.exec(sql)
const chat=read('../../migrations/003_document_chat.sql')
await db.exec(`
insert into auth.users values(auth.uid());
insert into profiles values(auth.uid());
insert into documents(id,owner_id,title) values(auth.uid(),auth.uid(),'Book');
insert into document_chunks(document_id,owner_id,ordinal,text,token_count,content_hash,embedding)
values(auth.uid(),auth.uid(),0,'Thermodynamics and energy',3,'hash',array_fill(1::real,array[768])::vector);
insert into generation_jobs(id,document_id,user_id,mode,language,tts_provider,engine) values(auth.uid(),auth.uid(),auth.uid(),'quick_summary','english','gemini','kotlin');
insert into generation_chunks(job_id,chunk_index,source_text) values(auth.uid(),0,'text');
select public.enqueue_studio_audio('00000000-0000-0000-0000-000000000002',auth.uid(),auth.uid(),'solo_explainer','english','GEMINI');
select public.enqueue_studio_audio('00000000-0000-0000-0000-000000000002',auth.uid(),auth.uid(),'solo_explainer','english','GEMINI');
insert into chat_sessions(id,user_id,document_id,title) values(auth.uid(),auth.uid(),auth.uid(),'Book');
insert into chat_messages(id,session_id,user_id,role,content,created_at) values
 (auth.uid(),auth.uid(),auth.uid(),'user','question',now()-interval '1 second'),
 ('00000000-0000-0000-0000-000000000003',auth.uid(),auth.uid(),'assistant','answer',now());
`)
await db.exec(chat)
await db.exec(chat)
await db.exec(`
grant usage on schema auth to authenticated;
grant select on documents to authenticated;
set role authenticated;
`)
const branch=(await db.query('select parent_message_id from chat_messages m join chat_sessions s on s.active_branch_leaf_id=m.id')).rows
assert.equal(branch.length,1)
assert.equal(branch[0].parent_message_id,'00000000-0000-0000-0000-000000000001')
const result=(await db.query(`select (select count(*) from generation_chunks) chunks,
(select jsonb_array_length(starter_prompts) from documents) prompts,
(select score from hybrid_search_doc_chunks(auth.uid(),auth.uid(),'energy',array_fill(1::real,array[768])::vector)) score,
(select count(*) from hybrid_search_doc_chunks(auth.uid(),gen_random_uuid(),'energy',null)) denied`)).rows[0]
assert.equal(Number(result.chunks),2)
assert.equal(result.prompts,4)
assert.equal(Number(result.denied),0)
assert.equal(result.score,2/61)
console.log('Migration, RLS, enqueue and RRF checks passed')
}catch(e){ console.error(e.message,e.position,e.where);process.exitCode=1 }
await db.close()


