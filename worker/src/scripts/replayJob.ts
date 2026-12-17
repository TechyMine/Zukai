import dotenv from 'dotenv';
import { supabaseAdmin } from '../supabase/client.js';
import { DurableOrchestrator } from '../pipelines/orchestrator.js';
import { logger } from '../logger.js';
import type { PipelineStageName } from '../pipelines/types.js';

dotenv.config();

async function replayJob() {
  const args = process.argv.slice(2);
  const jobId = args.find((a) => !a.startsWith('--'));
  const fromArg = args.find((a) => a.startsWith('--from='));
  const fromStage = (fromArg ? fromArg.split('=')[1] : 'reading') as PipelineStageName;

  if (!jobId) {
    console.error('Usage: npm run job:replay -- <job_id> [--from=stage]');
    console.error('Valid stages: reading, understanding, writing, recording, final_touches');
    process.exit(1);
  }

  console.log(`\n============================================================`);
  console.log(`                ZUKAI JOB REPLAY HARNESS                    `);
  console.log(`============================================================`);
  console.log(`Replaying Job ID: ${jobId} from stage: ${fromStage.toUpperCase()}`);

  // Fetch job record
  const { data: job, error: jobErr } = await supabaseAdmin
    .from('audio_jobs')
    .select('*, documents(*)')
    .eq('id', jobId)
    .single();

  if (jobErr || !job) {
    console.error(`Error: Job not found: ${jobErr?.message || 'Unknown'}`);
    process.exit(1);
  }

  if (job.status !== 'failed' || !['reading','understanding','writing','recording','final_touches'].includes(fromStage)) {
    throw new Error('Replay requires a failed job and a valid stage');
  }
  const { data: existing } = await supabaseAdmin.from('audio_tracks').select('id')
    .eq('job_id', jobId).limit(1).throwOnError();
  if (existing?.length) throw new Error('Track already published');

  let buffer: Buffer = Buffer.alloc(0);
  if (fromStage === 'reading') {
    const { data, error } = await supabaseAdmin.storage.from('uploads').download(job.documents.storage_path);
    if (error || !data) throw error || new Error('Missing original upload');
    buffer = Buffer.from(await data.arrayBuffer());
  }
  if (fromStage === 'final_touches') {
    const { data } = await supabaseAdmin.from('job_artifacts').select('step')
      .eq('job_id', jobId).in('step',['writing_output','recording_output']).eq('chunk_index',0).throwOnError();
    if (data?.length !== 2) throw new Error('Missing writing or recording checkpoint');
    const { error } = await supabaseAdmin.storage.getBucket('audio');
    if (error) throw error;
  }

  await supabaseAdmin.from('audio_jobs').update({
    status: fromStage === 'final_touches' ? 'assembling' : 'extracting',
    failed_stage: null, error_code: null, error_message: null, finished_at: null,
    current_step: 'Replaying from ' + fromStage,
  }).eq('id', jobId).eq('status','failed').select('id').single().throwOnError();

  await DurableOrchestrator.executeJob({
    jobId: job.id,
    documentId: job.document_id,
    ownerId: job.owner_id,
    orgId: job.org_id || undefined,
    documentBuffer: buffer,
    language: job.language === 'hinglish' ? 'hinglish' : 'en',
    depth: job.depth,
    voiceId: job.voice,
    pipelineVersion: 'v2',
    promptVersion: 'v2.0-agentic-rag',
    supabase: supabaseAdmin,
    logger,
    fromStage,
  });

  console.log(`Replay completed successfully for job ${jobId}!`);
}

replayJob().catch((err) => {
  console.error('Fatal replay error:', err);
  process.exit(1);
});
