#!/usr/bin/env node
// taskset -c 1 node --import tsx scripts/verify-memory-switch.mjs "$MODEL_DIR"
import { startChatPair } from './fixtures/memory-model-llama.mjs';
import { switchStudy } from './fixtures/memory-model-switch.mjs';
import { runStudy } from './fixtures/memory-model-worker.mjs';

await runStudy({ title: 'Cooling trial', persona: true, outputLimit: 256, launch: startChatPair, study: switchStudy });
